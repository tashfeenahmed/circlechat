// SPDX-License-Identifier: AGPL-3.0-only
// Before/after screenshots for the agents feature stream:
//   npm run build && node tools/shots/agents.ts <outDir>
// Writes desktop (1440x900 @2x) and phone (390x844 @3x) PNGs for every screen.
// Designed to run unchanged on both this branch and the base commit.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { startApp, Client, agentReply, waitFor } from "../../test/helpers.ts";
import { id } from "../../server/src/crypto.ts";
import { agentDirs } from "../../server/src/agents/engines.ts";

const OUT = resolve(process.argv[2] ?? join(import.meta.dirname, "..", "..", "tmp-shots-agents"));
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
mkdirSync(OUT, { recursive: true });

const DESKTOP = { width: 1440, height: 900, deviceScaleFactor: 2, isMobile: false, hasTouch: false };
const PHONE = { width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true };

async function settle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts.ready;
    const imgs = [...document.querySelectorAll("img")];
    await Promise.all(
      imgs.map((img) =>
        img.complete
          ? Promise.resolve()
          : new Promise<void>((res) => {
              img.addEventListener("load", () => res(), { once: true });
              img.addEventListener("error", () => res(), { once: true });
              setTimeout(res, 2000);
            }),
      ),
    );
    const anims = document.getAnimations?.() ?? [];
    await Promise.all(
      anims
        .filter((a) => {
          const eff = a.effect as KeyframeEffect | null;
          const timing = eff?.getTiming?.();
          return timing && timing.iterations !== Infinity;
        })
        .map((a) => a.finished.catch(() => {})),
    );
  });
  await new Promise((r) => setTimeout(r, 350));
}

async function clickButtonByText(page: Page, re: RegExp): Promise<boolean> {
  return page.evaluate((src) => {
    const rx = new RegExp(src, "i");
    const btns = [...document.querySelectorAll("button")];
    const target = btns.find((b) => rx.test((b.textContent ?? "").trim()) && b.offsetParent !== null);
    if (!target) return false;
    target.click();
    return true;
  }, re.source);
}

const h = await startApp({ approvalTtlMs: 10 * 60_000 });
let browser: Browser | undefined;

try {
  const c = new Client(h.url);
  await c.post("/api/setup", { workspace: "Lumen", name: "Maya", email: "maya@lumen.test", password: "screenshots only" });
  await c.post("/api/login", { email: "maya@lumen.test", password: "screenshots only" });
  await c.put("/api/providers/openrouter", {
    kind: "openai-compatible",
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "demo",
    models: ["anthropic/claude-haiku-5.5"],
  });

  // Shared demo agents (base commit routes only)
  const makeAgent = async (name: string, roleTitle: string, style: string, colour: string, instructions = "") =>
    (await c.post("/api/agents", { name, handle: name.toLowerCase(), roleTitle, style, colour, engine: "mock", sandbox: "local", autonomy: "act", instructions })).json.agent;

  const wrenV1 = [
    "Draft short, friendly product announcements for Lumen.",
    "Keep every paragraph under three sentences.",
    "Always ask Maya before publishing anything public.",
  ].join("\n");
  const wrenV2 = [
    "Write clear copy for posts, emails, docs and release notes.",
    "Keep every paragraph under three sentences.",
    "Avoid marketing buzzwords and filler.",
    "Always ask Maya before publishing anything public.",
  ].join("\n");
  const wrenV3 = [
    "You are Wren, the team's writer.",
    "Write clear copy for posts, emails, docs and release notes.",
    "Lead with the main point in the first sentence.",
    "Avoid marketing buzzwords and filler.",
    "Use plain British English and never use em dashes.",
    "Always ask Maya before publishing anything public.",
  ].join("\n");
  const wrenCurrent = [
    "You are Wren, the team's writer and editor.",
    "Write clear copy for posts, emails, docs and release notes.",
    "Lead with the main point in the first sentence.",
    "Avoid marketing buzzwords and filler.",
    "Use plain English, short headings and concrete examples.",
    "Check team memory for brand voice rules before drafting.",
    "Always ask Maya before publishing anything public.",
  ].join("\n");

  const wren = await makeAgent("Wren", "Writer", "leafy", "butter", wrenV1);
  const milo = await makeAgent("Milo", "Engineer", "classic", "sky", "Review code carefully and keep fixes small and well tested.");
  const pip = await makeAgent("Pip", "Research", "twin", "mint", "Check past conversations and team memory before answering questions.");
  const juno = await makeAgent("Juno", "Planner", "curly", "coral", "Break projects into clear steps with one owner per step.");

  // Build 3 saved instruction versions on Wren via existing PATCH route
  await c.patch(`/api/agents/${wren.id}`, { instructions: wrenV2 });
  await c.patch(`/api/agents/${wren.id}`, { instructions: wrenV3 });
  await c.patch(`/api/agents/${wren.id}`, { instructions: wrenCurrent });
  // Give the 3 versions realistic dates when the table exists
  try {
    const rows = h.app.db.prepare("SELECT id FROM agent_instruction_versions WHERE agent_id = ? ORDER BY ts ASC").all(wren.id) as { id: string }[];
    const nowMs = Date.now();
    const offsets = [3 * 86_400_000, 86_400_000 + 3 * 3600_000, 2 * 3600_000];
    rows.forEach((r, idx) => {
      h.app.db.prepare("UPDATE agent_instruction_versions SET ts = ? WHERE id = ?").run(nowMs - (offsets[idx] ?? 3600_000), r.id);
    });
  } catch {}

  // Give Wren agent memories and a skill file so export preview has rich data
  await c.post("/api/memories", { scope: "agent", scopeId: wren.id, text: "Maya prefers plain sentences with no hype" });
  await c.post("/api/memories", { scope: "agent", scopeId: wren.id, text: "Release notes always open with what changed for users" });
  try {
    const { home } = agentDirs(h.app.cfg.dataDir, wren.id);
    mkdirSync(join(home, ".hermes", "skills", "release-notes"), { recursive: true });
    writeFileSync(
      join(home, ".hermes", "skills", "release-notes", "SKILL.md"),
      "---\nname: release-notes\n---\nSummarise merged PRs into plain user-facing bullets.\n",
    );
  } catch {}

  const launch = (await c.post("/api/chats", { name: "Launch", agents: [wren.id, milo.id, pip.id, juno.id] })).json.chat;
  await c.post("/api/chats", { dmAgent: pip.id });
  await c.post("/api/chats", { name: "Support", agents: [juno.id] });

  const me = (await c.get("/api/me")).json.user;
  const nowDay = new Date();
  nowDay.setHours(9, 10, 0, 0);
  const lastWeek = new Date(nowDay.getTime() - 4 * 86_400_000);
  const yesterdayIso = new Date(nowDay.getTime() - 86_400_000).toISOString().slice(0, 10);

  let t = lastWeek.getTime();
  const say = (chatId: string, who: { type: "user" | "agent"; id: string }, body: string, gapMin = 2) => {
    t += gapMin * 60_000;
    h.app.db
      .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?, 'text', ?, '{}', ?)")
      .run(id("m_"), chatId, who.type, who.id, body, t);
  };
  const U = { type: "user" as const, id: me.id };
  const A = (a: any) => ({ type: "agent" as const, id: a.id });

  // Earlier pricing messages from last week
  say(launch.id, U, "Let's lock in pricing before we publish the landing page.", 0);
  say(launch.id, A(pip), "Competitor scan is done. Most hosted plans sit between 25 and 40 euros per month.", 3);
  say(launch.id, U, "Agreed on pricing: Hosted is 29 euros a month and Hosted Plus is 79 euros, with a 3-day free trial.", 4);
  say(launch.id, A(wren), "Got it. I will update the pricing page copy to reflect 29 and 79 euros.", 2);

  // Recent messages today
  t = nowDay.getTime();
  say(launch.id, U, "@all launch is Tuesday. What is left on your side?", 0);
  say(launch.id, A(milo), "Signup bug is fixed and tested. PR #212 is ready for review.", 2);
  say(launch.id, A(juno), "Checklist is up to date. Only the final pricing page review is left.", 2);

  // Prepare an exported .circlechat-agent.json file on disk for the Import modal screenshots
  const exportFilePath = join(h.dir, "wren.circlechat-agent.json");
  let exportRouteWorked = false;
  try {
    const expRes = await fetch(`${h.url}/api/agents/${wren.id}/export`, { headers: { cookie: c.cookie } });
    if (expRes.ok) {
      writeFileSync(exportFilePath, await expRes.text());
      exportRouteWorked = true;
    }
  } catch {}
  if (!exportRouteWorked) {
    writeFileSync(
      exportFilePath,
      JSON.stringify(
        {
          format: "circlechat-agent",
          version: 1,
          exportedAt: new Date().toISOString(),
          skipped: 0,
          agent: {
            name: wren.name,
            handle: wren.handle,
            roleTitle: wren.roleTitle,
            style: wren.style,
            colour: wren.colour,
            engine: wren.engine,
            model: wren.model,
            autonomy: wren.autonomy,
            instructions: wrenCurrent,
          },
          memories: [{ text: "Maya prefers plain sentences with no hype", createdAt: Date.now() }],
          skills: [{ path: "release-notes/SKILL.md", content: "Summarise merged PRs into bullets.\n" }],
        },
        null,
        2,
      ),
    );
  }

  // Ask Pip about pricing so Pip's Watch screen shows chat_search and its result line
  let watchSearchRan = false;
  try {
    const ask = (
      await c.post(`/api/chats/${launch.id}/messages`, {
        body: `@pip what did we decide about pricing?\n!tool chat_search {"query":"pricing","scope":"this","to":"${yesterdayIso}"}\n!say We agreed on two plans: Hosted at 29 euros a month and Hosted Plus at 79 euros, with a 3-day free trial.`,
      })
    ).json.message;
    const rep = await agentReply(c, launch.id, pip.id, ask.ts, 15_000);
    if (rep && !/not available/.test(rep.body)) watchSearchRan = true;
    // Also check Watch activity directly
    const act = (await c.get(`/api/agents/${pip.id}/activity`)).json.activity as any[];
    if (act.some((e) => e.kind === "tool" && /chat_search "pricing"/.test(e.text))) watchSearchRan = true;
  } catch {}

  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
  const cookie = { name: "cc_session", value: c.cookie.split("=")[1], url: h.url };

  const capture = async (
    screen: string,
    path: string,
    prep: (page: Page, isPhone: boolean) => Promise<boolean>,
  ) => {
    for (const [suffix, vp, isPhone] of [
      ["", DESKTOP, false],
      [".phone", PHONE, true],
    ] as const) {
      const page = await browser!.newPage();
      try {
        await page.setViewport(vp);
        await page.setCookie(cookie);
        await page.goto(h.url + path, { waitUntil: "networkidle0" });
        await settle(page);
        let ran = false;
        try {
          ran = await prep(page, isPhone);
        } catch {
          ran = false;
        }
        await settle(page);
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await new Promise((r) => setTimeout(r, 100));
        const outPath = join(OUT, `${screen}${suffix}.png`);
        await page.screenshot({ path: outPath });
        console.log(`${screen}${suffix}.png -> new-feature steps: ${ran ? "ran" : "not present (base fallback)"}`);
      } finally {
        await page.close();
      }
    }
  };

  // 1. agent-add-templates
  await capture("agent-add-templates", "/agents/new", async (page) => {
    const hasGrid = !!(await page.$(".tpl-grid"));
    return hasGrid;
  });

  // 2. agent-add-from-template
  await capture("agent-add-from-template", "/agents/new", async (page) => {
    const clicked = await clickButtonByText(page, /Morning briefing/);
    if (!clicked) return false;
    await waitFor(async () => !!(await page.$(".tpl-banner")), "template banner", 5_000).catch(() => {});
    // Scroll the "From template" banner neatly into view
    await page.evaluate(() => {
      document.querySelector(".tpl-banner")?.scrollIntoView({ behavior: "instant", block: "start" });
    });
    return !!(await page.$(".tpl-banner"));
  });

  // Now create Sunny from the Morning briefing template so agent-add-from-template showed @sunny cleanly
  let sunnyHasTemplate = false;
  let sunny: any;
  try {
    const tr = await c.get("/api/agent-templates");
    const mb = tr.status === 200 ? (tr.json.templates as any[]).find((x) => x.id === "morning-briefing") : null;
    if (mb) {
      const cr = await c.post("/api/agents", {
        name: mb.name,
        handle: mb.name.toLowerCase(),
        roleTitle: mb.roleTitle,
        style: mb.style,
        colour: mb.colour,
        autonomy: mb.autonomy,
        instructions: mb.instructions,
        templateId: mb.id,
        engine: "mock",
        sandbox: "local",
      });
      if (cr.status === 200) {
        sunny = cr.json.agent;
        sunnyHasTemplate = true;
      }
    }
  } catch {}
  if (!sunny) {
    sunny = await makeAgent("Sunny", "Daily briefing", "halo", "butter", "Give a short morning briefing each weekday.");
  }
  const sunnyDm = (await c.post("/api/chats", { dmAgent: sunny.id })).json.chat;

  // 3. agent-try-asking
  await capture("agent-try-asking", `/chats/${sunnyDm.id}`, async (page) => {
    await waitFor(async () => !!(await page.$(".start-here")), "start card", 5_000).catch(() => {});
    const txt = await page.evaluate(() => document.body.innerText);
    return sunnyHasTemplate && /morning briefing/i.test(txt);
  });

  // 4. agent-history
  await capture("agent-history", `/agents/${wren.id}`, async (page, isPhone) => {
    const opened = await clickButtonByText(page, /^History$/);
    if (!opened) return false;
    await waitFor(async () => !!(await page.$(".hist-layout")), "history modal", 5_000).catch(() => {});
    if (isPhone) {
      // On phone, tap the first version to show the diff comparison step
      const item = await page.$(".hist-item");
      if (item) await item.click();
    }
    await waitFor(async () => !!(await page.$(".diff-add, .diff-del")), "diff lines", 5_000).catch(() => {});
    return !!(await page.$(".hist-layout"));
  });

  // 5. agent-export-import
  await capture("agent-export-import", "/agents/new", async (page) => {
    const opened = await clickButtonByText(page, /^Import/);
    if (!opened) return false;
    await waitFor(async () => !!(await page.$(".modal")), "import modal", 5_000).catch(() => {});
    const input = await page.$('.modal input[type="file"]');
    if (!input) return false;
    await input.uploadFile(exportFilePath);
    await waitFor(async () => !!(await page.$(".import-card")), "file preview", 5_000).catch(() => {});
    return !!(await page.$(".import-card"));
  });

  // 6. agent-import-done
  await capture("agent-import-done", "/agents/new", async (page) => {
    const opened = await clickButtonByText(page, /^Import/);
    if (!opened) return false;
    await waitFor(async () => !!(await page.$(".modal")), "import modal", 5_000).catch(() => {});
    const input = await page.$('.modal input[type="file"]');
    if (!input) return false;
    await input.uploadFile(exportFilePath);
    await waitFor(async () => !!(await page.$(".import-card")), "file preview", 5_000).catch(() => {});
    const impClicked = await clickButtonByText(page, /^Import Wren$/);
    if (!impClicked) return false;
    await waitFor(async () => /Open Wren/.test(await page.evaluate(() => document.body.innerText)), "import done summary", 8_000).catch(() => {});
    return /Open Wren/.test(await page.evaluate(() => document.body.innerText));
  });

  // 7. agent-watch-search
  await capture("agent-watch-search", `/agents/${pip.id}/watch`, async (page, isPhone) => {
    await waitFor(async () => !!(await page.$(".term")), "watch terminal", 5_000).catch(() => {});
    if (isPhone) {
      // Scroll the terminal so the chat_search call and its result line sit clearly in view
      await page.evaluate(() => {
        const term = document.querySelector(".term");
        const lines = [...document.querySelectorAll(".term .tl")];
        const hit = lines.find((el) => /chat_search/.test(el.textContent ?? ""));
        if (term && hit) (hit as HTMLElement).scrollIntoView({ behavior: "instant", block: "start" });
      });
    }
    return watchSearchRan;
  });

  console.log("All screenshots written to", OUT);
} finally {
  await browser?.close();
  await h.close();
}
process.exit(0);
