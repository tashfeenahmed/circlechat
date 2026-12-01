// SPDX-License-Identifier: AGPL-3.0-only
// Team stream screenshots (desktop 1440x900@2x and phone 390x844@3x).
// Safe to copy unchanged onto the base commit for "before" pictures.
// Usage: npm run build && node tools/shots/team.ts <outDir>
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import puppeteer, { type Page } from "puppeteer-core";
import { startApp, Client } from "../../test/helpers.ts";
import { id } from "../../server/src/crypto.ts";

if (!process.argv[2]) {
  console.error("Usage: node tools/shots/team.ts <outDir>");
  process.exit(1);
}
const OUT = resolve(process.argv[2]);
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
mkdirSync(OUT, { recursive: true });

const DESKTOP_VP = { width: 1440, height: 900, deviceScaleFactor: 2, isMobile: false, hasTouch: false };
const PHONE_VP = { width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true };

async function settle(page: Page): Promise<void> {
  await page
    .evaluate(async () => {
      if (document.fonts?.ready) await document.fonts.ready;
      await Promise.all(
        [...document.images].map((img) =>
          img.complete
            ? Promise.resolve()
            : new Promise((res) => {
                img.addEventListener("load", res, { once: true });
                img.addEventListener("error", res, { once: true });
                setTimeout(res, 3000);
              }),
        ),
      );
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    })
    .catch(() => {});
  await new Promise((r) => setTimeout(r, 450));
}

async function clickByText(page: Page, selector: string, text: string): Promise<boolean> {
  return page.evaluate(
    ({ sel, want }) => {
      const els = [...document.querySelectorAll<HTMLElement>(sel)];
      const hit = els.find((el) => el.textContent?.trim() === want || el.textContent?.trim().includes(want));
      if (!hit) return false;
      hit.click();
      return true;
    },
    { sel: selector, want: text },
  );
}

const h = await startApp({ approvalTtlMs: 10 * 60_000 });
const c = new Client(h.url);
let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;

try {
  // ---- Shared demo workspace (base-commit routes & tables only) ----
  await c.post("/api/setup", { workspace: "Lumen", name: "Maya", email: "maya@lumen.test", password: "screenshots only" });
  await c.post("/api/login", { email: "maya@lumen.test", password: "screenshots only" });
  await c.put("/api/providers/openrouter", {
    kind: "openai-compatible",
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "demo",
    models: ["anthropic/claude-haiku-5.5"],
  });

  const makeAgent = async (name: string, roleTitle: string, style: string, colour: string) =>
    (await c.post("/api/agents", { name, handle: name.toLowerCase(), roleTitle, style, colour, engine: "mock", sandbox: "local", autonomy: "act" })).json.agent;
  const wren = await makeAgent("Wren", "Writer", "leafy", "butter");
  const milo = await makeAgent("Milo", "Engineer", "classic", "sky");
  const pip = await makeAgent("Pip", "Research", "twin", "mint");
  const juno = await makeAgent("Juno", "Planner", "curly", "coral");

  const launch = (await c.post("/api/chats", { name: "Launch", agents: [wren.id, milo.id, pip.id, juno.id] })).json.chat;
  const pipDm = (await c.post("/api/chats", { dmAgent: pip.id })).json.chat;
  const support = (await c.post("/api/chats", { name: "Support", agents: [juno.id] })).json.chat;
  const me = (await c.get("/api/me")).json.user;

  const day = new Date();
  day.setHours(9, 2, 0, 0);
  let t = day.getTime();
  const say = (chatId: string, who: { type: "user" | "agent"; id: string }, body: string, gapMin = 2) => {
    t += gapMin * 60_000;
    h.app.db
      .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?, 'text', ?, '{}', ?)")
      .run(id("m_"), chatId, who.type, who.id, body, t);
  };
  const U = { type: "user" as const, id: me.id };
  const A = (a: any) => ({ type: "agent" as const, id: a.id });
  say(launch.id, U, "@all launch is Tuesday. What's left on your side?");
  say(launch.id, A(pip), "Three things from me:\n\n- **Competitor scan:** done, notes are in team memory\n- **Pricing page:** both plans read well\n- **Open question:** do we name the engines on the site?", 2);
  say(launch.id, A(milo), "Signup bug is fixed and tested. PR #212 is up for review.", 3);
  say(launch.id, A(wren), "Draft for the post on X, short and plain:\n\n> Your agents can finally share a group chat. CircleChat runs Hermes, OpenClaw and Claude Code on your own server, and they ask before anything risky.", 2);
  say(pipDm.id, U, "Can you find the three best launch posts from last month?", 4);
  say(pipDm.id, A(pip), "Here they are, with what made each one work.", 2);
  say(support.id, A(juno), "Two new tickets, both about sign-in. I replied to one and need you for the other.", 3);
  h.app.db.prepare("UPDATE chats SET created_at = ?").run(day.getTime() - 3 * 3600_000);

  // Tasks seeded via base POST /api/tasks + PATCH /api/tasks/:id
  const taskSpecs = [
    { chatId: launch.id, title: "Review the signup fix", assigneeType: "agent", assigneeId: milo.id, status: "done", priority: "medium", desc: "Check edge cases for empty emails and verify the regression test passes." },
    {
      chatId: launch.id,
      title: "Post the launch thread on X",
      assigneeType: "agent",
      assigneeId: wren.id,
      status: "working",
      priority: "high",
      desc: "Draft a 4-post thread for Tuesday 09:00 CET:\n\n- **Hook:** plain sentence on why agents belong in a group chat\n- **Screenshot:** Launch chat with approval card\n- **Link:** self-host instructions and AGPL repo\n\nKeep the copy short, plain and free of hype.",
    },
    { chatId: launch.id, title: "Write the changelog", assigneeType: "agent", assigneeId: juno.id, status: "checking", priority: "medium", desc: "Summarise every user-visible change since 2.0.0." },
    { chatId: launch.id, title: "Email the beta customers", assigneeType: "agent", assigneeId: wren.id, status: "todo", priority: "low", desc: "Send a short heads-up with the upgrade notes." },
    { chatId: launch.id, title: "Check competitor launches", assigneeType: "agent", assigneeId: pip.id, status: "needs_you", priority: "urgent", desc: "Need Maya to decide whether we mention engine names on the landing page." },
    { chatId: support.id, title: "Reply to sign-in ticket #418", assigneeType: "agent", assigneeId: juno.id, status: "needs_you", priority: "high", desc: "Customer behind Caddy needs `CIRCLECHAT_TRUST_PROXY=1`." },
    { chatId: launch.id, title: "Verify backup restore script", assigneeType: "agent", assigneeId: milo.id, status: "todo", priority: "high", desc: "Run a fresh restore into a clean data folder." },
  ];
  const createdTasks: any[] = [];
  for (const s of taskSpecs) {
    const r = await c.post("/api/tasks", { chatId: s.chatId, title: s.title, assigneeType: s.assigneeType, assigneeId: s.assigneeId });
    if (r.status === 200) {
      await c.patch(`/api/tasks/${r.json.task.id}`, { status: s.status });
      createdTasks.push({ ...r.json.task, ...s });
    }
  }

  // ---- New-feature seeding (wrapped so base commit never throws) ----
  let validInvitePath = "/invite/x";
  let invitesSeeded = false;
  try {
    const i1 = await c.post("/api/invites", { role: "builder", name: "Sam Patel", email: "sam@lumen.test", chats: [launch.id] });
    const i2 = await c.post("/api/invites", { role: "member", chats: [launch.id] });
    if (i1.status === 200 && i2.status === 200 && i1.json.link) {
      validInvitePath = new URL(i1.json.link).pathname;
      invitesSeeded = true;
    }
  } catch {}

  let keysSeeded = false;
  try {
    const k1 = await c.post("/api/keys", { name: "Release automation" });
    if (k1.status === 200 && k1.json.token) {
      await fetch(h.url + "/api/me", { headers: { authorization: `Bearer ${k1.json.token}` } });
      keysSeeded = true;
    }
  } catch {}

  let tasksDetailsSeeded = false;
  let postXTaskId = "";
  try {
    for (const tk of createdTasks) {
      const p = await c.patch(`/api/tasks/${tk.id}`, { priority: tk.priority, description: tk.desc });
      if (p.status === 200 && p.json.task?.priority === tk.priority) tasksDetailsSeeded = true;
      if (tk.title === "Post the launch thread on X") postXTaskId = tk.id;
    }
    if (tasksDetailsSeeded && postXTaskId) {
      // Three realistic comments on "Post the launch thread on X": Maya, Wren, Milo
      const cmBase = day.getTime() + 18 * 60_000;
      const ins = h.app.db.prepare("INSERT INTO task_comments(id, task_id, author_type, author_id, body, ts) VALUES(?,?,?,?,?,?)");
      ins.run(id("tc_"), postXTaskId, "user", me.id, "@wren please lead with the group chat screenshot and keep post 1 under 220 characters.", cmBase);
      ins.run(id("tc_"), postXTaskId, "agent", wren.id, "Updated the opening hook to 188 characters and attached the Launch screenshot draft.", cmBase + 3 * 60_000);
      ins.run(id("tc_"), postXTaskId, "agent", milo.id, "Verified the quick-start commands in post 3 on a clean Node 24 container.", cmBase + 7 * 60_000);
      // Add a couple of comments on two other tasks so the board shows comment counts across columns
      const signupTask = createdTasks.find((x) => x.title === "Review the signup fix");
      const compTask = createdTasks.find((x) => x.title === "Check competitor launches");
      if (signupTask) ins.run(id("tc_"), signupTask.id, "agent", milo.id, "Merged PR #212 after tests went green.", cmBase + 2 * 60_000);
      if (compTask) {
        ins.run(id("tc_"), compTask.id, "agent", pip.id, "Saved the breakdown of all three launches to team memory.", cmBase + 4 * 60_000);
        ins.run(id("tc_"), compTask.id, "user", me.id, "Good call, let's name Hermes, OpenClaw and Claude Code explicitly.", cmBase + 6 * 60_000);
      }
    }
  } catch {}

  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
  const cookieVal = c.cookie.split("=")[1];

  const openAuthedPage = async (vp: typeof DESKTOP_VP) => {
    const p = await browser!.newPage();
    await p.setViewport(vp);
    await p.setCookie({ name: "cc_session", value: cookieVal, url: h.url });
    return p;
  };

  const capture = async (
    screen: string,
    mode: "desktop" | "phone",
    run: (page: Page) => Promise<{ ranNew: boolean; skipped?: boolean; note?: string }>,
  ) => {
    const file = join(OUT, mode === "desktop" ? `${screen}.png` : `${screen}.phone.png`);
    const vp = mode === "desktop" ? DESKTOP_VP : PHONE_VP;
    const page = await openAuthedPage(vp);
    try {
      const res = await run(page);
      if (res.skipped) {
        console.log(`${screen} (${mode}): skipped (${res.note ?? "not supported"})`);
        return;
      }
      await settle(page);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur()).catch(() => {});
      await page.screenshot({ path: file });
      console.log(`${screen} (${mode}): wrote ${file} [new-feature steps: ${res.ranNew ? "yes" : "no"}${res.note ? `, ${res.note}` : ""}]`);
    } finally {
      await page.close();
    }
  };

  for (const mode of ["desktop", "phone"] as const) {
    // 1. people-invite-modal
    await capture("people-invite-modal", mode, async (page) => {
      await page.goto(`${h.url}/people`, { waitUntil: "networkidle0" });
      await settle(page);
      let ranNew = false;
      let tempInviteId = "";
      try {
        const beforeIds = new Set<string>(((await c.get("/api/invites")).json.invites ?? []).map((x: any) => x.id));
        if (await clickByText(page, "button", "Invite")) {
          const nameIn = await page.waitForSelector("#inv-name", { timeout: 2000 });
          await nameIn!.type("Alex Chen");
          await clickByText(page, "button", "Create link");
          await page.waitForSelector('input[aria-label="Invite link"]', { timeout: 4000 });
          ranNew = true;
          const after = (await c.get("/api/invites")).json.invites ?? [];
          tempInviteId = after.find((x: any) => !beforeIds.has(x.id))?.id ?? "";
        }
      } catch {}
      // clean up temp invite right after taking screenshot (via microtask? no, revoke after screenshot!)
      if (tempInviteId) {
        // capture now happens right after returning, so revoke inside the next step before people-pending
        (globalThis as any).__tempInviteId = tempInviteId;
      }
      return { ranNew };
    });
    if ((globalThis as any).__tempInviteId) {
      await c.del(`/api/invites/${(globalThis as any).__tempInviteId}`).catch(() => {});
      (globalThis as any).__tempInviteId = "";
    }

    // 2. people-pending
    await capture("people-pending", mode, async (page) => {
      await page.goto(`${h.url}/people`, { waitUntil: "networkidle0" });
      await settle(page);
      const hasPending = await page.evaluate(() => document.body.innerText.includes("Pending invites"));
      if (hasPending) {
        await page.evaluate(() => {
          const els = [...document.querySelectorAll(".sect")];
          const sec = els.find((e) => e.textContent?.includes("Pending invites"));
          sec?.scrollIntoView({ block: "center" });
        });
      }
      return { ranNew: invitesSeeded && hasPending };
    });

    // 3. invite-accept (signed-out browser context)
    {
      const file = join(OUT, mode === "desktop" ? "invite-accept.png" : "invite-accept.phone.png");
      const ctx = await browser.createBrowserContext();
      const page = await ctx.newPage();
      await page.setViewport(mode === "desktop" ? DESKTOP_VP : PHONE_VP);
      try {
        await page.goto(`${h.url}${validInvitePath}`, { waitUntil: "networkidle0" });
        await settle(page);
        const ranNew = await page.evaluate(() => document.body.innerText.includes("invited you to Lumen"));
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur()).catch(() => {});
        await page.screenshot({ path: file });
        console.log(`invite-accept (${mode}): wrote ${file} [new-feature steps: ${ranNew ? "yes" : "no"}]`);
      } finally {
        await ctx.close();
      }
    }

    // 4. settings-api-keys
    let tempKeyId = "";
    await capture("settings-api-keys", mode, async (page) => {
      await page.goto(`${h.url}/settings/keys`, { waitUntil: "networkidle0" });
      await settle(page);
      let ranNew = false;
      try {
        if (keysSeeded && (await clickByText(page, "button", "New key"))) {
          const inp = await page.waitForSelector("#key-name", { timeout: 2000 });
          await inp!.type("Nightly metrics");
          await clickByText(page, "button", "Create key");
          await page.waitForSelector('input[aria-label="New API key value"]', { timeout: 4000 });
          ranNew = true;
          const keys = (await c.get("/api/keys")).json.keys ?? [];
          tempKeyId = keys.find((k: any) => k.name === "Nightly metrics")?.id ?? "";
        }
      } catch {}
      return { ranNew };
    });
    if (tempKeyId) await c.del(`/api/keys/${tempKeyId}`).catch(() => {});

    // 5. settings-install
    await capture("settings-install", mode, async (page) => {
      await page.goto(`${h.url}/settings/server`, { waitUntil: "networkidle0" });
      await settle(page);
      let ranNew = false;
      try {
        const hasRow = await page.evaluate(() => document.body.innerText.includes("Install the app"));
        if (hasRow) {
          // Dispatch a synthetic beforeinstallprompt so the Install button renders in headless Chrome
          await page.evaluate(() => {
            const ev: any = new Event("beforeinstallprompt", { cancelable: true });
            ev.prompt = async () => {};
            ev.userChoice = Promise.resolve({ outcome: "dismissed" });
            window.dispatchEvent(ev);
          });
          await settle(page);
          ranNew = true;
        }
      } catch {}
      return { ranNew };
    });

    // 6. offline-page
    {
      const swClients: Awaited<ReturnType<Page["createCDPSession"]>>[] = [];
      try {
        await capture("offline-page", mode, async (page) => {
          await page.goto(`${h.url}/chats`, { waitUntil: "networkidle0" });
          await settle(page);
          let hasSw = false;
          try {
            hasSw = await page.evaluate(async () => {
              if (!("serviceWorker" in navigator)) return false;
              const reg = await Promise.race([navigator.serviceWorker.ready, new Promise<null>((r) => setTimeout(() => r(null), 2500))]);
              return !!reg?.active;
            });
          } catch {}
          // Emulate offline on both the page and any active service worker target so SW fetch() actually fails.
          // Keep offline mode on until after capture() takes the screenshot so the offline page's online listener doesn't reload.
          for (const tgt of browser!.targets()) {
            if (tgt.type() === "service_worker") {
              try {
                const cdp = await tgt.createCDPSession();
                await cdp.send("Network.enable");
                await cdp.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
                swClients.push(cdp);
              } catch {}
            }
          }
          await page.setOfflineMode(true);
          try {
            await page.goto(`${h.url}/chats`, { waitUntil: "domcontentloaded", timeout: 5000 }).catch(() => {});
            await settle(page);
            const isOurOffline = await page.evaluate(() => document.body.innerText.includes("CircleChat will reconnect when the network is back"));
            return { ranNew: hasSw && isOurOffline };
          } catch (e) {
            return { ranNew: false, skipped: true, note: (e as Error).message };
          }
        });
      } finally {
        for (const cdp of swClients) {
          await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }).catch(() => {});
          await cdp.detach().catch(() => {});
        }
      }
    }

    // 7. tasks-board
    await capture("tasks-board", mode, async (page) => {
      await page.goto(`${h.url}/tasks`, { waitUntil: "networkidle0" });
      await settle(page);
      const hasBoard = await page.evaluate(() => !!document.querySelector(".board-cols") && !!document.querySelector(".prio"));
      return { ranNew: tasksDetailsSeeded && hasBoard };
    });

    // 8. task-detail
    await capture("task-detail", mode, async (page) => {
      const targetUrl = postXTaskId ? `${h.url}/tasks?task=${postXTaskId}` : `${h.url}/tasks`;
      await page.goto(targetUrl, { waitUntil: "networkidle0" });
      await settle(page);
      const hasDetail = await page.evaluate(() => {
        const titleVal = (document.querySelector("#task-title-input") as HTMLInputElement | null)?.value ?? "";
        return (
          !!document.querySelector(".task-detail") &&
          titleVal.includes("Post the launch thread on X") &&
          document.body.innerText.includes("Wren") &&
          document.body.innerText.includes("Milo")
        );
      });
      return { ranNew: tasksDetailsSeeded && hasDetail };
    });
  }
} finally {
  await browser?.close();
  await h.close();
}
process.exit(0);
