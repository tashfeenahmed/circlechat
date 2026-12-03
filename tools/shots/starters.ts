// SPDX-License-Identifier: AGPL-3.0-only
// Before/after screenshots for first-message starters and hosting notices:
//   first-chat, first-chat-sent, hosting-notice
// Usage: npm run build && node tools/shots/starters.ts <outDir>
// Must run on both the new branch and the base commit without throwing on missing features.
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { startApp, Client, fakeServer, waitFor } from "../../test/helpers.ts";
import { applySeed, setHosting } from "../../server/src/hosting.ts";
import { hashPassword, id } from "../../server/src/crypto.ts";

const outArg = process.argv[2];
if (!outArg) {
  console.error("Usage: node tools/shots/starters.ts <outDir>");
  process.exit(1);
}
const OUT = resolve(outArg);
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
mkdirSync(OUT, { recursive: true });

async function settle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    if (document.fonts?.ready) await document.fonts.ready;
    const imgs = [...document.images];
    await Promise.all(
      imgs.map((img) =>
        img.complete
          ? Promise.resolve()
          : new Promise<void>((r) => {
              img.addEventListener("load", () => r(), { once: true });
              img.addEventListener("error", () => r(), { once: true });
              setTimeout(r, 2500);
            }),
      ),
    );
    const style = document.getElementById("__shot-no-anim") ?? document.createElement("style");
    style.id = "__shot-no-anim";
    style.textContent = "*, *::before, *::after { transition-duration: 0s !important; animation-play-state: paused !important; }";
    if (!style.parentNode) document.head.appendChild(style);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  await new Promise((r) => setTimeout(r, 350));
}

async function openPage(browser: Browser, url: string, cookieVal: string, phone: boolean): Promise<Page> {
  const page = await browser.newPage();
  if (phone) {
    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
  } else {
    await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  }
  await page.setCookie({ name: "cc_session", value: cookieVal, url });
  return page;
}

const SECRET = "shots-hosting-secret-0123456789ab";
const cp = await fakeServer((req) => {
  if (req.headers.authorization !== `Bearer ${SECRET}`) return { status: 401, body: { error: "unauthorized" } };
  if (req.url === "/api/hosted/inst_lumen/" && req.method === "GET") {
    return {
      body: {
        workspace: "Lumen",
        url: "https://lumen.circlechat.co",
        status: "active",
        plan: "hosted",
        planLabel: "Hosted",
        monthly: 29,
        plans: [
          { id: "hosted", label: "Hosted", monthly: 29, maxAgents: 4, vcpu: 2, memoryGb: 4 },
          { id: "plus", label: "Hosted Plus", monthly: 79, maxAgents: 10, vcpu: 4, memoryGb: 8 },
        ],
        trialEndsAt: null,
        region: "Frankfurt",
        customDomain: "chat.lumen.test",
        lastBackupAt: "2026-12-03T03:00:00Z",
        backups: [
          { file: "2026-12-03T03-00.tar.gz", size: 4_820_000 },
          { file: "2026-12-02T03-00.tar.gz", size: 4_610_000 },
        ],
        gateway: false,
        local: false,
        busy: null,
        payment_failed_until: "2026-12-10T23:59:59Z",
      },
    };
  }
  if (req.url === "/api/hosted/inst_lumen/credits" && req.method === "GET") {
    return {
      body: {
        balanceEur: 8.5,
        usedPct: 15,
        low: false,
        empty: false,
        packs: [10, 25, 50],
      },
    };
  }
  if (req.url === "/api/hosted/inst_lumen/portal" && req.method === "POST") {
    return { body: { url: "https://billing.circlechat.test/portal" } };
  }
  return { status: 404, body: { error: "not found" } };
});

const hFresh = await startApp({ approvalTtlMs: 10 * 60_000 });
const hHosted = await startApp({ approvalTtlMs: 10 * 60_000 });
hFresh.app.triggers.stop();
hHosted.app.triggers.stop();

let browser: Browser | undefined;

try {
  // --- Workspace 1: brand-new workspace, one agent (Pip), only the hello ---
  const seeded = applySeed(hFresh.app, {
    workspace: "Lumen",
    owner: { email: "maya@lumen.test", name: "Maya", passwordHash: hashPassword("screenshots only") },
    agents: [{ name: "Pip", handle: "pip", engine: "mock", sandbox: "local", roleTitle: "Research" }],
    chat: "dm",
  });
  const pipId = seeded.agentIds[0];
  const dmId = seeded.chatId;
  hFresh.app.db.prepare("UPDATE agents SET style = 'twin', colour = 'mint' WHERE id = ?").run(pipId);
  const morning = new Date();
  morning.setHours(9, 10, 0, 0);
  const helloTs = morning.getTime();
  hFresh.app.db.prepare("UPDATE chats SET created_at = ? WHERE id = ?").run(helloTs - 60_000, dmId);
  hFresh.app.db.prepare("UPDATE messages SET ts = ? WHERE chat_id = ?").run(helloTs, dmId);

  const mayaFresh = new Client(hFresh.url);
  await mayaFresh.post("/api/login", { email: "maya@lumen.test", password: "screenshots only" });
  const freshCookie = mayaFresh.cookie.split("=")[1];

  // --- Workspace 2: Lumen with Maya, Wren, Milo, Pip, Juno and hosted control plane ---
  const mayaHosted = new Client(hHosted.url);
  await mayaHosted.post("/api/setup", { workspace: "Lumen", name: "Maya", email: "maya@lumen.test", password: "screenshots only" });
  await mayaHosted.post("/api/login", { email: "maya@lumen.test", password: "screenshots only" });
  const meHosted = (await mayaHosted.get("/api/me")).json.user;
  setHosting(hHosted.app, { consoleUrl: cp.url, instanceId: "inst_lumen", secret: SECRET });

  const mkAgent = async (name: string, roleTitle: string, style: string, colour: string) =>
    (await mayaHosted.post("/api/agents", { name, handle: name.toLowerCase(), roleTitle, style, colour, engine: "mock", sandbox: "local", autonomy: "act" })).json.agent;
  const wren = await mkAgent("Wren", "Writer", "leafy", "butter");
  const milo = await mkAgent("Milo", "Engineer", "classic", "sky");
  const pip = await mkAgent("Pip", "Research", "twin", "mint");
  const juno = await mkAgent("Juno", "Planner", "curly", "coral");
  const launch = (await mayaHosted.post("/api/chats", { name: "Launch", agents: [wren.id, milo.id, pip.id, juno.id] })).json.chat;

  let t = morning.getTime();
  const sayHosted = (who: { type: "user" | "agent"; id: string }, body: string, gapMin = 3) => {
    t += gapMin * 60_000;
    hHosted.app.db
      .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?, 'text', ?, '{}', ?)")
      .run(id("m_"), launch.id, who.type, who.id, body, t);
  };
  sayHosted({ type: "user", id: meHosted.id }, "@all launch is Tuesday. What's left on your side?", 0);
  sayHosted({ type: "agent", id: pip.id }, "Competitor notes are in team memory and the pricing table is checked.", 3);
  sayHosted({ type: "agent", id: milo.id }, "Signup fix is merged and verified in staging.", 4);
  sayHosted({ type: "agent", id: wren.id }, "Release note draft is ready whenever you want to review it.", 2);
  sayHosted({ type: "agent", id: juno.id }, "All five launch tasks are on the board with owners.", 3);
  await mayaHosted.post(`/api/chats/${launch.id}/read`);
  const hostedCookie = mayaHosted.cookie.split("=")[1];

  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });

  const shoot = async (
    name: string,
    baseUrl: string,
    cookieVal: string,
    desktopPath: string,
    phonePath: string,
    check: (page: Page, phone: boolean) => Promise<boolean>,
  ) => {
    for (const phone of [false, true]) {
      const page = await openPage(browser!, baseUrl, cookieVal, phone);
      try {
        await page.goto(baseUrl + (phone ? phonePath : desktopPath), { waitUntil: "networkidle0" });
        await page.waitForSelector(".app-root", { timeout: 10_000 });
        await settle(page);
        const ran = await check(page, phone);
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await page.mouse.move(0, 0).catch(() => {});
        await settle(page);
        const file = join(OUT, `${name}${phone ? ".phone" : ""}.png`);
        await page.screenshot({ path: file });
        console.log(`${name}${phone ? ".phone" : ""}.png: new-feature=${ran ? "yes" : "no"} (${file})`);
      } finally {
        await page.close();
      }
    }
  };

  // 1. first-chat: brand-new workspace, one agent, only the hello, starters visible
  await shoot("first-chat", hFresh.url, freshCookie, `/chats/${dmId}`, `/chats/${dmId}`, async (page) => {
    let hasStarters = false;
    try {
      hasStarters = (await page.$$(".starters .starter-row")).length === 3;
    } catch {}
    return hasStarters;
  });

  // 2. Tap the first starter row on a browser page and wait for Pip's reply (falls back on base commit)
  let starterSentRan = false;
  {
    const page = await openPage(browser, hFresh.url, freshCookie, false);
    try {
      await page.goto(`${hFresh.url}/chats/${dmId}`, { waitUntil: "networkidle0" });
      await page.waitForSelector(".app-root", { timeout: 10_000 });
      await settle(page);
      const starterBtn = await page.$(".starters .starter-row");
      if (starterBtn) {
        await starterBtn.click();
        await waitFor(
          async () => {
            const msgs = (await mayaFresh.get(`/api/chats/${dmId}/messages`)).json.messages as any[];
            const userMsg = msgs.find((m) => m.authorType === "user");
            return userMsg && msgs.find((m) => m.authorType === "agent" && m.ts > userMsg.ts && m.kind === "text");
          },
          "agent reply to starter",
          15_000,
        );
        starterSentRan = true;
      } else {
        const oldBtn = await page.$(".start-idea");
        if (oldBtn) {
          await oldBtn.click();
          await waitFor(
            async () => {
              const msgs = (await mayaFresh.get(`/api/chats/${dmId}/messages`)).json.messages as any[];
              const userMsg = msgs.find((m) => m.authorType === "user");
              return userMsg && msgs.find((m) => m.authorType === "agent" && m.ts > userMsg.ts && m.kind === "text");
            },
            "agent reply to legacy starter",
            15_000,
          );
        }
      }
    } catch {
    } finally {
      await page.close();
    }
  }

  // Space the timestamps cleanly and polish the mock reply text for the screenshot
  const afterMsgs = (await mayaFresh.get(`/api/chats/${dmId}/messages`)).json.messages as any[];
  const sentUserMsg = afterMsgs.find((m) => m.authorType === "user");
  const agentReplyMsg = sentUserMsg ? afterMsgs.find((m) => m.authorType === "agent" && m.ts > sentUserMsg.ts) : undefined;
  if (sentUserMsg) {
    hFresh.app.db.prepare("UPDATE messages SET ts = ? WHERE id = ?").run(helloTs + 2 * 60_000, sentUserMsg.id);
  }
  if (agentReplyMsg) {
    hFresh.app.db
      .prepare("UPDATE messages SET body = ?, ts = ? WHERE id = ?")
      .run(
        "Happy to help. What topic would you like me to research, and who is the brief for?\n\nOnce you tell me, I will pull together the main options, compare the trade-offs, and save a clean brief as a page here.",
        helloTs + 3 * 60_000,
        agentReplyMsg.id,
      );
  }
  await mayaFresh.post(`/api/chats/${dmId}/read`);

  await shoot("first-chat-sent", hFresh.url, freshCookie, `/chats/${dmId}`, `/chats/${dmId}`, async (page) => {
    let startersGone = false;
    try {
      startersGone = starterSentRan && !(await page.$(".starters"));
    } catch {}
    return startersGone;
  });

  // 3. hosting-notice: Hosting settings with payment_failed_until notice
  await shoot("hosting-notice", hHosted.url, hostedCookie, "/settings/hosting", "/settings/hosting", async (page) => {
    let hasNotice = false;
    try {
      await waitFor(
        async () => {
          const t = await page.evaluate(() => document.body.innerText);
          return t.includes("Plan and billing");
        },
        "Hosting settings rendered",
        10_000,
      );
      hasNotice = !!(await page.$(".hosting-notice.warn")) && !!(await page.$(".hosting-bar.warn"));
    } catch {}
    return hasNotice;
  });
} finally {
  await browser?.close();
  await hFresh.close();
  await hHosted.close();
  await cp.close();
}
process.exit(0);
