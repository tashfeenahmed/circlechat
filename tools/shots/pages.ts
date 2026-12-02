// SPDX-License-Identifier: AGPL-3.0-only
// Before/after screenshots for Pages (desktop 1440x900@2x and phone 390x844@3x).
// Usage: npm run build && node tools/shots/pages.ts <outDir>
// Also runs cleanly on the base commit before Pages existed (falls back to Chats for new screens).
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import puppeteer, { type Page as BrowserPage } from "puppeteer-core";
import { startApp, Client, waitFor } from "../../test/helpers.ts";
import { id } from "../../server/src/crypto.ts";

const OUT = resolve(process.argv[2] ?? join(import.meta.dirname, "..", "..", "tmp-shots-pages"));
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
mkdirSync(OUT, { recursive: true });

const h = await startApp({ approvalTtlMs: 10 * 60_000 });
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

const agent = async (name: string, roleTitle: string, style: string, colour: string) =>
  (await c.post("/api/agents", { name, handle: name.toLowerCase(), roleTitle, style, colour, engine: "mock", sandbox: "local", autonomy: "act" })).json.agent;

const wren = await agent("Wren", "Writer", "leafy", "butter");
const milo = await agent("Milo", "Engineer", "classic", "sky");
const pip = await agent("Pip", "Research", "twin", "mint");
const juno = await agent("Juno", "Planner", "curly", "coral");

const launch = (await c.post("/api/chats", { name: "Launch", agents: [wren.id, milo.id, pip.id, juno.id] })).json.chat;
const sales = (await c.post("/api/chats", { name: "Sales", agents: [pip.id, wren.id] })).json.chat;
await c.post("/api/chats", { dmAgent: pip.id });
const support = (await c.post("/api/chats", { name: "Support", agents: [juno.id] })).json.chat;

const me = (await c.get("/api/me")).json.user;
const nowMs = Date.now();
let t = nowMs - 28 * 60_000;
const say = (chatId: string, who: { type: "user" | "agent"; id: string }, body: string, gapMin = 3) => {
  t += gapMin * 60_000;
  h.app.db
    .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?, 'text', ?, '{}', ?)")
    .run(id("m_"), chatId, who.type, who.id, body, t);
};
const U = { type: "user" as const, id: me.id };
const A = (a: any) => ({ type: "agent" as const, id: a.id });

// Shared base-commit demo messages in Launch and Support
say(launch.id, U, "@all launch is Tuesday. What is left on your side?", 0);
say(launch.id, A(pip), "Three things from me:\n\n- **Competitor scan:** done, notes are in team memory\n- **Pricing page:** both plans read well\n- **Open question:** do we name the engines on the site?", 2);
say(launch.id, A(milo), "Signup fix is merged and tested. Ready for the release build.", 2);
say(launch.id, A(wren), "Draft post is ready in the Launch plan page for final review.", 2);
say(support.id, A(juno), "Two new tickets this morning, both about sign-in. Replied to one and flagged the other.", 1);

// Sales chat: message with inline chart block (works on old code as code fence, renders as SVG chart on new code)
const inlineChartMsg = [
  "Here is the quick breakdown of this week's new trials by day:",
  "",
  "```chart",
  JSON.stringify(
    {
      type: "bar",
      title: "New trials this week",
      x: ["Mon", "Tue", "Wed", "Thu", "Fri"],
      series: [{ name: "Trials", data: [38, 52, 47, 64, 71] }],
    },
    null,
    2,
  ),
  "```",
  "",
  "Friday hit a new high after the newsletter went out.",
].join("\n");

say(sales.id, U, "@pip can you build a weekly sales dashboard page and share the trial trend here?", 2);
say(sales.id, A(pip), inlineChartMsg, 2);

// Rich Markdown content for the five demo pages
const salesBodyV1 = [
  "```chart",
  JSON.stringify(
    {
      type: "stat",
      items: [
        { label: "Weekly revenue", value: "$38,400", delta: "+11%", trend: "up" },
        { label: "New customers", value: "214", delta: "+8%", trend: "up" },
        { label: "Trial conversion", value: "16.8%", delta: "+1.1%", trend: "up" },
        { label: "Churned accounts", value: "4", delta: "0%", trend: "flat" },
      ],
    },
    null,
    2,
  ),
  "```",
  "",
  "## Daily revenue",
  "",
  "```chart",
  JSON.stringify(
    {
      type: "bar",
      title: "Revenue by day",
      x: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
      series: [{ name: "Revenue", data: [5200, 6100, 5800, 6900, 7900, 3400, 3100] }],
      unit: "$",
    },
    null,
    2,
  ),
  "```",
  "",
  "## Notes",
  "",
  "Waiting on final Friday enterprise renewals before locking the weekly summary.",
].join("\n");

const salesBodyV2 = [
  "```chart",
  JSON.stringify(
    {
      type: "stat",
      items: [
        { label: "Weekly revenue", value: "$42,850", delta: "+18%", trend: "up" },
        { label: "New customers", value: "248", delta: "+14%", trend: "up" },
        { label: "Trial conversion", value: "18.4%", delta: "+2.3%", trend: "up" },
        { label: "Churned accounts", value: "3", delta: "-1", trend: "down" },
      ],
    },
    null,
    2,
  ),
  "```",
  "",
  "```callout",
  "good Friday closed $9,420 after the launch newsletter, making this our strongest week of the quarter.",
  "```",
  "",
  "## Daily revenue",
  "",
  "```chart",
  JSON.stringify(
    {
      type: "bar",
      title: "Revenue by day",
      x: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
      series: [{ name: "Revenue", data: [5400, 6350, 6100, 7480, 9420, 4200, 3900] }],
      unit: "$",
    },
    null,
    2,
  ),
  "```",
  "",
  "## Signups by channel",
  "",
  "```chart",
  JSON.stringify(
    {
      type: "line",
      title: "Organic vs partner signups",
      x: ["W1", "W2", "W3", "W4", "W5", "W6"],
      series: [
        { name: "Organic", data: [120, 145, 162, 188, 210, 248] },
        { name: "Partner", data: [48, 56, 61, 79, 86, 104] },
      ],
    },
    null,
    2,
  ),
  "```",
  "",
  "## Plan breakdown",
  "",
  "| Plan | Active teams | Weekly MRR | Net change |",
  "| --- | --- | --- | --- |",
  "| Hosted | 162 | $24,100 | +15% |",
  "| Hosted Plus | 54 | $14,250 | +22% |",
  "| Self-host support | 32 | $4,500 | +9% |",
].join("\n");

const launchDocBody = [
  "Everything the team needs for Tuesday's 09:00 release, kept up to date as each owner signs off.",
  "",
  "## Release flow",
  "",
  "```mermaid",
  "flowchart LR",
  "  A[Freeze branch] --> B[QA checklist]",
  "  B --> C[Deploy EU cluster]",
  "  C --> D[Publish announcement]",
  "  D --> E[Monitor support]",
  "```",
  "",
  "## Checklist",
  "",
  "- Final signup fix verified in staging",
  "- Pricing table updated for Hosted and Hosted Plus",
  "- Beta customer email queued for 09:30 CET",
  "- On-call rotation confirmed for launch day",
  "",
  "## Owners",
  "",
  "| Workstream | Owner | Target | Status |",
  "| --- | --- | --- | --- |",
  "| Release build and smoke test | Milo | Monday 17:00 | Ready |",
  "| Launch thread and changelog | Wren | Tuesday 09:00 | In review |",
  "| Competitor pricing check | Pip | Complete | Done |",
  "| Support triage playbook | Juno | Monday 16:00 | Ready |",
].join("\n");

// Seed Pages data only when the new feature exists (wrapped in try/catch for base-commit compatibility)
let hasPages = false;
let salesPageId = "";
let launchPageId = "";
let shareUrl = "";

try {
  const probe = await c.get("/api/pages");
  if (probe.status === 200) {
    hasPages = true;

    // 1. Agent-made Weekly sales page via real MCP page_create tool so the Sales chat gets a real page card!
    const createMsg = (
      await c.post(`/api/chats/${sales.id}/messages`, {
        body: `@pip\n!tool page_create ${JSON.stringify({ title: "Weekly sales", icon: "📊", body: salesBodyV1, scope: "chat" })}`,
      })
    ).json.message;
    const reply = await waitFor(async () => {
      const msgs = (await c.get(`/api/chats/${sales.id}/messages`)).json.messages as any[];
      return msgs.find((m) => m.authorType === "agent" && m.authorId === pip.id && m.kind === "text" && m.ts > createMsg.ts);
    }, "pip page_create reply", 15_000);
    salesPageId = /\((pg_[\w-]+)\)/.exec(reply.body)?.[1] ?? "";
    // Remove the synthetic !tool command and raw mock tool echo, keep the real page card neatly placed
    h.app.db.prepare("DELETE FROM messages WHERE id IN (?, ?)").run(createMsg.id, reply.id);
    if (salesPageId) {
      // Update Weekly sales to v2 so History has a crisp diff (by Pip)
      const upMsg = (
        await c.post(`/api/chats/${sales.id}/messages`, {
          body: `@pip\n!tool page_update ${JSON.stringify({ pageId: salesPageId, body: salesBodyV2, note: "Added Friday renewals and channel chart" })}`,
        })
      ).json.message;
      const upReply = await waitFor(async () => {
        const msgs = (await c.get(`/api/chats/${sales.id}/messages`)).json.messages as any[];
        return msgs.find((m) => m.authorType === "agent" && m.authorId === pip.id && m.kind === "text" && m.ts > upMsg.ts);
      }, "pip page_update reply", 15_000);
      h.app.db.prepare("DELETE FROM messages WHERE id IN (?, ?)").run(upMsg.id, upReply.id);
      // Keep only the latest page card in Sales chat so the thread is tidy
      const cards = h.app.db.prepare("SELECT id FROM messages WHERE chat_id = ? AND kind = 'page' ORDER BY ts ASC").all(sales.id) as { id: string }[];
      for (const old of cards.slice(0, -1)) h.app.db.prepare("DELETE FROM messages WHERE id = ?").run(old.id);
      h.app.db.prepare("UPDATE messages SET ts = ? WHERE chat_id = ? AND kind = 'page'").run(t + 60_000, sales.id);

      // Add two comments (one resolved, one open) on Weekly sales
      const cm1 = (await c.post(`/api/pages/${salesPageId}/comments`, { body: "Can we include Saturday and Sunday revenue in the bar chart too?" })).json.comment;
      if (cm1?.id) await c.patch(`/api/pages/${salesPageId}/comments/${cm1.id}`, { resolved: true });
      await c.post(`/api/pages/${salesPageId}/comments`, { body: "@pip looks great! Let us keep this updated every Friday morning." });
      // Wait briefly for the mock agent wake-up from the @pip comment, then remove the synthetic mock echo so Sales chat stays realistic
      await new Promise((r) => setTimeout(r, 400));
      h.app.db.prepare("DELETE FROM messages WHERE chat_id = ? AND body LIKE 'pip got: Comment on page%'").run(sales.id);

      // Share Weekly sales
      const sh = await c.post(`/api/pages/${salesPageId}/share`);
      if (sh.status === 200) shareUrl = sh.json.url;
    }

    // 2. Launch plan page (by Wren, shared)
    const pLaunch = (await c.post("/api/pages", { title: "Launch plan", icon: "🚀", body: launchDocBody, chatId: launch.id, scope: "chat" })).json.page;
    launchPageId = pLaunch.id;
    h.app.db
      .prepare("UPDATE pages SET created_by_type = 'agent', created_by_id = ?, updated_by_type = 'agent', updated_by_id = ?, updated_at = ? WHERE id = ?")
      .run(wren.id, wren.id, nowMs - 45 * 60_000, launchPageId);
    await c.post(`/api/pages/${launchPageId}/share`);

    // 3. Support triage handbook (by Juno)
    const pSupport = (
      await c.post("/api/pages", {
        title: "Support triage handbook",
        icon: "🛠️",
        body: "## Response targets\n\nReply to all sign-in and billing tickets within 2 hours.",
        chatId: support.id,
        scope: "chat",
      })
    ).json.page;
    h.app.db
      .prepare("UPDATE pages SET created_by_type = 'agent', created_by_id = ?, updated_by_type = 'agent', updated_by_id = ?, updated_at = ? WHERE id = ?")
      .run(juno.id, juno.id, nowMs - 3 * 3600_000, pSupport.id);

    // 4. Q4 Engineering roadmap (by Maya, a person, workspace-wide)
    const pRoad = (
      await c.post("/api/pages", {
        title: "Q4 product roadmap",
        icon: "🧭",
        body: "## Focus areas\n\n- Living pages and dashboards\n- Faster agent cold starts\n- Mobile polish",
        scope: "workspace",
      })
    ).json.page;
    h.app.db.prepare("UPDATE pages SET updated_at = ? WHERE id = ?").run(nowMs - 6 * 3600_000, pRoad.id);

    // 5. Competitor notes (by Pip)
    const pComp = (
      await c.post("/api/pages", {
        title: "Competitor pricing notes",
        icon: "📋",
        body: "## Summary\n\nTeam chat tools charge per seat; flat workspace pricing stands out.",
        chatId: launch.id,
        scope: "chat",
      })
    ).json.page;
    h.app.db
      .prepare("UPDATE pages SET created_by_type = 'agent', created_by_id = ?, updated_by_type = 'agent', updated_by_id = ?, updated_at = ? WHERE id = ?")
      .run(pip.id, pip.id, nowMs - 26 * 3600_000, pComp.id);
  }
} catch {
  hasPages = false;
}

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
let failed = false;

async function waitStable(p: BrowserPage, expectMermaid = false, skipBlur = false) {
  await p.evaluate(() => document.fonts.ready);
  await p.evaluate(async () => {
    const imgs = [...document.querySelectorAll("img")];
    await Promise.all(
      imgs.map((img) => (img.complete ? Promise.resolve() : new Promise((r) => { img.addEventListener("load", r, { once: true }); img.addEventListener("error", r, { once: true }); }))),
    );
  });
  if (expectMermaid) {
    await p.waitForSelector(".mermaid-svg svg", { timeout: 12_000 }).catch(() => {});
  }
  if (!skipBlur) {
    await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  }
  await new Promise((r) => setTimeout(r, 450));
}

async function capturePair(
  name: string,
  desktopUrl: string,
  opts: {
    ranNew: boolean;
    signedOut?: boolean;
    expectMermaid?: boolean;
    skipBlurAfterPrep?: boolean;
    prep?: (p: BrowserPage, phone: boolean) => Promise<boolean | void>;
    afterEach?: () => void;
  },
) {
  const variants: { suffix: string; phone: boolean; viewport: { width: number; height: number; deviceScaleFactor: number; isMobile?: boolean; hasTouch?: boolean } }[] = [
    { suffix: "", phone: false, viewport: { width: 1440, height: 900, deviceScaleFactor: 2 } },
    { suffix: ".phone", phone: true, viewport: { width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true } },
  ];

  for (const v of variants) {
    const ctx = opts.signedOut ? await browser.createBrowserContext() : null;
    const p = ctx ? await ctx.newPage() : await browser.newPage();
    try {
      await p.setViewport(v.viewport);
      if (!opts.signedOut) {
        await p.setCookie({ name: "cc_session", value: c.cookie.split("=")[1], url: h.url });
      }
      await p.goto(desktopUrl, { waitUntil: "networkidle0" });
      await waitStable(p, opts.expectMermaid, false);
      let stepRan = opts.ranNew;
      if (opts.prep) {
        const res = await opts.prep(p, v.phone);
        if (typeof res === "boolean") stepRan = res;
        await waitStable(p, opts.expectMermaid, !!opts.skipBlurAfterPrep);
      }
      const file = join(OUT, `${name}${v.suffix}.png`);
      await p.screenshot({ path: file });
      console.log(`${name}${v.suffix}.png: ${stepRan ? "new-feature steps ran" : "base fallback"}`);
    } catch (e) {
      failed = true;
      console.error(`FAILED ${name}${v.suffix}.png:`, (e as Error).message);
    } finally {
      await p.close().catch(() => {});
      if (ctx) await ctx.close().catch(() => {});
      opts.afterEach?.();
    }
  }
}

function resetLaunchPage() {
  if (!hasPages || !launchPageId) return;
  try {
    h.app.db
      .prepare("UPDATE pages SET body = ?, updated_by_type = 'agent', updated_by_id = ?, updated_at = ? WHERE id = ?")
      .run(launchDocBody, wren.id, nowMs - 45 * 60_000, launchPageId);
  } catch {}
}

const fallbackUrl = `${h.url}/chats/${launch.id}`;

// 1. pages-list
await capturePair("pages-list", hasPages ? `${h.url}/pages` : fallbackUrl, { ranNew: hasPages });

// 2. page-dashboard
await capturePair("page-dashboard", hasPages && salesPageId ? `${h.url}/pages/${salesPageId}` : fallbackUrl, {
  ranNew: hasPages && !!salesPageId,
});

// 3. page-doc
await capturePair("page-doc", hasPages && launchPageId ? `${h.url}/pages/${launchPageId}` : fallbackUrl, {
  ranNew: hasPages && !!launchPageId,
  expectMermaid: hasPages && !!launchPageId,
});

// 4. page-edit (Notion-style in-place editor with `/` block menu open)
await capturePair("page-edit", hasPages && launchPageId ? `${h.url}/pages/${launchPageId}?edit=1` : fallbackUrl, {
  ranNew: hasPages && !!launchPageId,
  expectMermaid: hasPages && !!launchPageId,
  skipBlurAfterPrep: true,
  afterEach: resetLaunchPage,
  prep: async (p) => {
    if (!hasPages) return false;
    try {
      const pm = await p.waitForSelector(".pg-prosemirror", { timeout: 6_000 });
      if (!pm) return false;
      const firstP = await p.$(".pg-prosemirror > p");
      if (firstP) {
        await firstP.click();
        await p.keyboard.press("End");
        await p.keyboard.press("Enter");
        await p.keyboard.type("/");
        await p.waitForSelector(".pg-slash-menu", { timeout: 4_000 });
      }
      return true;
    } catch {
      return false;
    }
  },
});

// 5. page-edit-chart (Chart data form open inside the in-place editor)
await capturePair("page-edit-chart", hasPages && salesPageId ? `${h.url}/pages/${salesPageId}?edit=1` : fallbackUrl, {
  ranNew: hasPages && !!salesPageId,
  skipBlurAfterPrep: true,
  prep: async (p) => {
    if (!hasPages) return false;
    try {
      await p.waitForSelector(".pg-prosemirror .pg-node-chart", { timeout: 6_000 });
      // Open the second chart (Daily revenue bar chart) so the label + series grid is shown
      const editBtns = await p.$$("xpath/.//div[contains(@class,'pg-node-chart')]//button[contains(., 'Edit data')]");
      const targetBtn = editBtns[1] ?? editBtns[0];
      if (!targetBtn) return false;
      await targetBtn.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await new Promise((r) => setTimeout(r, 150));
      await targetBtn.click();
      const form = await p.waitForSelector(".pg-chart-form", { timeout: 4_000 });
      if (form) {
        await form.evaluate((el) => {
          const block = el.closest(".pg-node-chart") ?? el;
          block.scrollIntoView({ block: "start" });
        });
      }
      return true;
    } catch {
      return false;
    }
  },
});

// 6. page-edit-phone-toolbar (Phone keyboard toolbar & focused block menu; desktop shows selection toolbar)
await capturePair("page-edit-phone-toolbar", hasPages && launchPageId ? `${h.url}/pages/${launchPageId}?edit=1` : fallbackUrl, {
  ranNew: hasPages && !!launchPageId,
  expectMermaid: hasPages && !!launchPageId,
  skipBlurAfterPrep: true,
  prep: async (p, phone) => {
    if (!hasPages) return false;
    try {
      await p.waitForSelector(".pg-prosemirror", { timeout: 6_000 });
      const firstP = await p.$(".pg-prosemirror > p");
      if (firstP) {
        await firstP.click();
        if (!phone) {
          // On desktop, select a phrase so the floating selection toolbar is clearly visible
          await p.evaluate(() => {
            const para = document.querySelector(".pg-prosemirror > p");
            const tn = para?.firstChild;
            if (tn && tn.nodeType === Node.TEXT_NODE) {
              const range = document.createRange();
              range.setStart(tn, 0);
              range.setEnd(tn, Math.min(20, (tn.textContent ?? "").length));
              const sel = window.getSelection();
              sel?.removeAllRanges();
              sel?.addRange(range);
            }
          });
          await new Promise((r) => setTimeout(r, 200));
        } else {
          await p.waitForSelector(".pg-phone-toolbar", { timeout: 4_000 });
        }
      }
      return true;
    } catch {
      return false;
    }
  },
});

// 7. page-history
await capturePair("page-history", hasPages && salesPageId ? `${h.url}/pages/${salesPageId}?history=1` : fallbackUrl, {
  ranNew: hasPages && !!salesPageId,
  prep: async (p, phone) => {
    if (!hasPages || !phone) return;
    // On phone, select Version 1 so the diff view is visible
    try {
      const [v1Btn] = await p.$$("xpath/.//button[contains(., 'Version 1')]");
      if (v1Btn) await v1Btn.click();
    } catch {}
  },
});

// 8. page-comments
await capturePair("page-comments", hasPages && salesPageId ? `${h.url}/pages/${salesPageId}?comments=1` : fallbackUrl, {
  ranNew: hasPages && !!salesPageId,
});

// 9. page-share (open Share dialog and generate a fresh visible link so the screenshot shows the link clearly)
await capturePair("page-share", hasPages && salesPageId ? `${h.url}/pages/${salesPageId}?share=1` : fallbackUrl, {
  ranNew: hasPages && !!salesPageId,
  prep: async (p) => {
    if (!hasPages) return;
    try {
      const [btn] = await p.$$("xpath/.//div[contains(@class,'modal')]//button[contains(., 'Create a new link') or contains(., 'Create share link')]");
      if (btn) {
        await btn.click();
        await p.waitForSelector('input[aria-label="Public share link"]', { timeout: 5000 });
        shareUrl = await p.$eval('input[aria-label="Public share link"]', (el) => (el as HTMLInputElement).value);
        // Hide transient toast so the modal screenshot is clean
        await p.evaluate(() => document.querySelectorAll(".toast").forEach((el) => el.remove()));
      }
    } catch {}
  },
});

// 10. page-public (signed-out browser context)
await capturePair("page-public", hasPages && shareUrl ? shareUrl : fallbackUrl, {
  ranNew: hasPages && !!shareUrl,
  signedOut: hasPages && !!shareUrl,
});

// 11. chat-page-card (Sales chat: chart rendered inline + page card on new code; chart as code on old code)
await capturePair("chat-page-card", `${h.url}/chats/${sales.id}`, {
  ranNew: hasPages,
});

await browser.close();
await h.close();
process.exit(failed ? 1 : 0);
