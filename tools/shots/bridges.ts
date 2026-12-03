// SPDX-License-Identifier: AGPL-3.0-only
// Before/after screenshots for the bridges & mailbox stream:
//   integrations-chat-apps, telegram-link, chat-telegram,
//   agent-mailbox-empty, agent-mailbox-providers, agent-mailbox-form, agent-mailbox-guide-yahoo, agent-mailbox-guide-icloud,
//   agent-mailbox-outlook-setup, agent-mailbox-outlook, agent-mailbox-test, agent-mailbox-connected,
//   agent-mailbox-outlook-connected, agent-mailbox-outlook-reauth, chat-email
// Usage: npm run build && node tools/shots/bridges.ts <outDir>
// Must run on both the new branch and the base commit without throwing on missing features.
import { mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { WebSocketServer } from "ws";
import { startApp, Client, waitFor } from "../../test/helpers.ts";
import { id } from "../../server/src/crypto.ts";

const outArg = process.argv[2];
if (!outArg) {
  console.error("Usage: node tools/shots/bridges.ts <outDir>");
  process.exit(1);
}
const OUT = resolve(outArg);
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
mkdirSync(OUT, { recursive: true });

async function settle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts.ready;
    const imgs = [...document.images];
    await Promise.all(
      imgs.map((img) =>
        img.complete
          ? Promise.resolve()
          : new Promise<void>((r) => {
              img.addEventListener("load", () => r(), { once: true });
              img.addEventListener("error", () => r(), { once: true });
            }),
      ),
    );
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  await new Promise((r) => setTimeout(r, 400));
}

async function generateDemoPhoto(browser: Browser): Promise<Buffer> {
  const page = await browser.newPage();
  try {
    const dataUrl = await page.evaluate(() => {
      const c = document.createElement("canvas");
      c.width = 560;
      c.height = 340;
      const ctx = c.getContext("2d")!;
      const g = ctx.createLinearGradient(0, 0, 560, 340);
      g.addColorStop(0, "#E3F3FC");
      g.addColorStop(1, "#D8E8FF");
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, 560, 340);
      ctx.fillStyle = "#FFFFFF";
      ctx.beginPath();
      ctx.roundRect(28, 28, 504, 284, 20);
      ctx.fill();
      ctx.fillStyle = "#229ED9";
      ctx.beginPath();
      ctx.roundRect(52, 54, 118, 28, 14);
      ctx.fill();
      ctx.fillStyle = "#FFFFFF";
      ctx.font = "600 13px system-ui, sans-serif";
      ctx.fillText("Field check-in", 68, 72);
      ctx.fillStyle = "#17181F";
      ctx.font = "700 24px system-ui, sans-serif";
      ctx.fillText("Booth setup ready for Tuesday", 52, 122);
      ctx.fillStyle = "#4A4D5C";
      ctx.font = "400 15px system-ui, sans-serif";
      ctx.fillText("Banner hung, Wi-Fi tested (240 Mbps), QR stand live.", 52, 152);
      const bars = [
        ["Wi-Fi", "#178A4C", 0.92],
        ["Demo TV", "#2F57F5", 0.85],
        ["Badges", "#FF9433", 0.78],
      ] as const;
      bars.forEach(([label, col, pct], i) => {
        const y = 194 + i * 34;
        ctx.fillStyle = "#4A4D5C";
        ctx.font = "600 13px system-ui, sans-serif";
        ctx.fillText(label, 52, y + 14);
        ctx.fillStyle = "#ECEEF2";
        ctx.beginPath();
        ctx.roundRect(128, y + 2, 360, 14, 7);
        ctx.fill();
        ctx.fillStyle = col;
        ctx.beginPath();
        ctx.roundRect(128, y + 2, Math.round(360 * pct), 14, 7);
        ctx.fill();
      });
      return c.toDataURL("image/png");
    });
    return Buffer.from(dataUrl.replace(/^data:image\/png;base64,/, ""), "base64");
  } finally {
    await page.close();
  }
}

async function startFakeSlack(): Promise<{ url: string; close(): Promise<void> }> {
  const wss = new WebSocketServer({ port: 0 });
  const wsPort = (wss.address() as AddressInfo).port;
  const server: Server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url === "/auth.test") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, user_id: "UBOT" }));
      if (req.url === "/apps.connections.open")
        return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, url: `ws://127.0.0.1:${wsPort}` }));
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    async close() {
      wss.close();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

async function startFakeTelegram(): Promise<{ url: string; close(): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url?.endsWith("/getMe")) {
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ ok: true, result: { id: 81001, is_bot: true, username: "lumen_team_bot", first_name: "Lumen Bot" } }));
        return;
      }
      if (req.url?.endsWith("/getUpdates")) {
        const t = setTimeout(() => {
          if (!res.writableEnded) res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result: [] }));
        }, 50);
        res.on("close", () => clearTimeout(t));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result: { message_id: 1 } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

const h = await startApp({ approvalTtlMs: 10 * 60_000 });
const fakeSlack = await startFakeSlack();
const fakeTg = await startFakeTelegram();
let browser: Browser | undefined;

try {
  // Inject fake in-process mail factory if the new mailbox manager exists on this commit.
  try {
    const mbMgr = (h.app as any).mailboxes;
    if (mbMgr) {
      mbMgr.clientFactory = {
        async resolveHost() {
          return ["93.184.216.34"];
        },
        createImap() {
          return {
            async connect() {},
            async mailboxOpen() {
              return { uidValidity: 10, uidNext: 1, exists: 0 };
            },
            async fetchSince() {
              return [];
            },
            async markSeen() {},
            supportsIdle() {
              return false;
            },
            async idle() {},
            async logout() {},
            close() {},
          };
        },
        createSmtp() {
          return {
            async verify() {},
            async sendMail(msg: any) {
              return { messageId: msg.messageId };
            },
            close() {},
          };
        },
      };
    }
  } catch {}

  const maya = new Client(h.url);
  await maya.post("/api/setup", { workspace: "Lumen", name: "Maya", email: "maya@lumen.test", password: "screenshots only" });
  await maya.post("/api/login", { email: "maya@lumen.test", password: "screenshots only" });
  const me = (await maya.get("/api/me")).json.user;

  await maya.put("/api/providers/openrouter", {
    kind: "openai-compatible",
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "demo",
    models: ["anthropic/claude-haiku-5.5"],
  });

  const makeAgent = async (name: string, roleTitle: string, style: string, colour: string) =>
    (await maya.post("/api/agents", { name, handle: name.toLowerCase(), roleTitle, style, colour, engine: "mock", sandbox: "local", autonomy: "act" })).json.agent;

  const wren = await makeAgent("Wren", "Writer", "leafy", "butter");
  const milo = await makeAgent("Milo", "Engineer", "classic", "sky");
  const pip = await makeAgent("Pip", "Research", "twin", "mint");
  const juno = await makeAgent("Juno", "Planner", "curly", "coral");

  const launch = (await maya.post("/api/chats", { name: "Launch", agents: [wren.id, milo.id, pip.id, juno.id] })).json.chat;
  const fieldOps = (await maya.post("/api/chats", { name: "Field Ops", agents: [milo.id, pip.id] })).json.chat;
  const support = (await maya.post("/api/chats", { name: "Support", agents: [juno.id, wren.id] })).json.chat;

  const day = new Date();
  day.setHours(9, 15, 0, 0);
  let t = day.getTime();
  const nextTs = (gapMin = 2) => {
    t += gapMin * 60_000;
    return t;
  };
  const insertMsg = (chatId: string, authorType: "user" | "agent" | "system", authorId: string, kind: string, body: string, meta: Record<string, any> = {}, gapMin = 2) => {
    const mid = id("m_");
    h.app.db
      .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?,?,?,?,?)")
      .run(mid, chatId, authorType, authorId, kind, body, JSON.stringify(meta), nextTs(gapMin));
    return mid;
  };

  insertMsg(launch.id, "user", me.id, "text", "@all launch is Tuesday. Let's keep field notes in Field Ops and customer mail in Support.");
  insertMsg(launch.id, "agent", wren.id, "text", "Got it. Drafts are ready whenever you want to review them.", {}, 2);

  // Slack bridge (works on both base commit and new branch).
  try {
    await maya.post("/api/bridges", { chatId: launch.id, channel: "C07LAUNCH", botToken: "xoxb-demo-1234", appToken: "xapp-demo-1234", apiBase: fakeSlack.url });
  } catch {}

  // Telegram bot + two linked chats (new feature, wrapped in try/catch).
  let hasTelegram = false;
  let tgBotId = "";
  try {
    const res = await maya.post("/api/telegram/bots", { token: "810010000:AAFakeShotBotToken_XYZ123", apiBase: fakeTg.url });
    if (res.status === 200 && res.json?.bot?.id) {
      hasTelegram = true;
      tgBotId = res.json.bot.id;
      await waitFor(async () => (await maya.get("/api/telegram/bots")).json.bots?.[0]?.status === "connected", "telegram connected", 5000).catch(() => {});
      const c1 = (await maya.post(`/api/telegram/bots/${tgBotId}/link-code`, { chatId: fieldOps.id })).json;
      const c2 = (await maya.post(`/api/telegram/bots/${tgBotId}/link-code`, { chatId: launch.id })).json;
      if (c1?.code) (h.app as any).telegram.claimLinkCode(tgBotId, c1.code, "-100221", "Field Team (Berlin)", "group");
      if (c2?.code) (h.app as any).telegram.claimLinkCode(tgBotId, c2.code, "-100222", "Launch War Room", "group");
    }
  } catch {}

  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
  const photoBuf = await generateDemoPhoto(browser);

  // Seed Field Ops chat with two Telegram guests, a photo, and an agent reply.
  let photoMeta: any = null;
  try {
    const up = await fetch(`${h.url}/api/chats/${fieldOps.id}/files`, {
      method: "POST",
      headers: { cookie: maya.cookie, "x-file-name": "booth-setup.png", "content-type": "application/octet-stream" },
      body: new Uint8Array(photoBuf),
    });
    if (up.ok) {
      const f = (await up.json()).file;
      photoMeta = { id: f.id, name: f.name, mime: f.mime, size: f.size, width: f.width, height: f.height };
    }
  } catch {}

  insertMsg(
    fieldOps.id,
    "user",
    "telegram:501",
    "text",
    "Just landed at the venue. Booth is up and Wi-Fi is solid.",
    { source: "telegram", displayName: "Nadia Lind" },
    2,
  );
  const photoMsgId = insertMsg(
    fieldOps.id,
    "user",
    "telegram:502",
    "text",
    "Here is a quick shot of the setup. @milo can you double-check the demo QR redirect?",
    { source: "telegram", displayName: "Omar Haddad", ...(photoMeta ? { files: [photoMeta] } : {}) },
    2,
  );
  if (photoMeta) {
    try {
      h.app.db.prepare("UPDATE files SET message_id = ? WHERE id = ?").run(photoMsgId, photoMeta.id);
    } catch {}
  }
  insertMsg(
    fieldOps.id,
    "agent",
    milo.id,
    "text",
    "Checked the redirect: `https://lumen.test/go` returns `302` to the live launch page in 42 ms. You are good to go.",
    {},
    2,
  );

  // Seed Support chat with incoming email card (one attachment), agent draft, approval card for email_reply, and Email sent card.
  let hasMailbox = false;
  let pdfMeta: any = null;
  try {
    const up = await fetch(`${h.url}/api/chats/${support.id}/files`, {
      method: "POST",
      headers: { cookie: maya.cookie, "x-file-name": "login-error-log.txt", "content-type": "application/octet-stream" },
      body: Buffer.from("2026-12-01T09:12:04Z POST /api/login 401 session expired after reset\n"),
    });
    if (up.ok) {
      const f = (await up.json()).file;
      pdfMeta = { id: f.id, name: f.name, mime: f.mime, size: f.size };
    }
  } catch {}

  try {
    const mbCheck = await maya.get(`/api/agents/${juno.id}/mailbox`);
    if (mbCheck.status === 200) {
      hasMailbox = true;
      // Earlier resolved email sent card
      insertMsg(
        support.id,
        "agent",
        juno.id,
        "email_sent",
        "Re: Annual invoice copy",
        {
          emailId: "em_demo_sent",
          from: "support@lumen.test",
          to: ["priya@northstar.io"],
          subject: "Re: Annual invoice copy",
          body: "Hi Priya, I sent over your paid invoice #2026-114 for the Hosted Plus plan. Let us know if accounting needs anything else.",
          sentAt: nextTs(3),
        },
        0,
      );

      // Incoming email card with 1 attachment
      const emailMsgId = insertMsg(
        support.id,
        "user",
        "email:alex@acme.test",
        "email",
        "Cannot sign in after password reset",
        {
          source: "email",
          displayName: "Alex Rivera",
          emailId: "em_demo_in",
          from: "alex@acme.test",
          fromName: "Alex Rivera",
          subject: "Cannot sign in after password reset",
          preview:
            "Hi support, I changed my password this morning and now my browser loops back to sign-in. Console error log is attached. Can you check before our noon demo?",
          fullText:
            "Hi support, I changed my password this morning and now my browser loops back to sign-in. Console error log is attached. Can you check before our noon demo?",
          truncated: false,
          receivedAt: nextTs(4),
          ...(pdfMeta ? { files: [pdfMeta] } : {}),
        },
        0,
      );
      if (pdfMeta) {
        try {
          h.app.db.prepare("UPDATE files SET message_id = ? WHERE id = ?").run(emailMsgId, pdfMeta.id);
        } catch {}
      }

      // Pending approval card for email_reply showing To, Subject and full body
      const apId = id("ap_");
      const apTs = nextTs(1);
      const replyText =
        "Hi Alex, your new password is active. Clear cookies for your workspace URL (or open a private window) and sign in once to clear the old session.\n\nBest, Juno at Lumen Support";
      h.app.db
        .prepare(
          "INSERT INTO approvals(id, agent_id, chat_id, source, title, detail, options, state, created_at, expires_at) VALUES(?,?,?,?,?,?,?, 'pending', ?, ?)",
        )
        .run(
          apId,
          juno.id,
          support.id,
          "gateway",
          "Juno wants to use email_reply",
          JSON.stringify({
            tool: "email_reply",
            args: { emailId: "em_demo_in", body: replyText },
            identity: "support@lumen.test (agent identity)",
            resource: "support@lumen.test",
            category: "write",
            emailPreview: {
              to: ["alex@acme.test"],
              subject: "Re: Cannot sign in after password reset",
              body: replyText,
              inReplyTo: "em_demo_in",
              attachments: [],
            },
          }),
          JSON.stringify([
            { id: "allow_once", label: "Approve once" },
            { id: "allow_always", label: "Always in this chat" },
            { id: "deny", label: "Deny" },
          ]),
          apTs,
          apTs + 10 * 60_000,
        );
      insertMsg(support.id, "system", "", "approval", "Juno wants to use email_reply", { approvalId: apId }, 0);
    } else {
      insertMsg(support.id, "agent", juno.id, "text", "Two new tickets, both about sign-in. I replied to one and need you for the other.", {}, 2);
    }
  } catch {}

  const sessionCookie = maya.cookie.split("=")[1];

  const takePair = async (
    name: string,
    path: string,
    ranNewFeature: boolean,
    note: string,
    prep?: (page: Page, isPhone: boolean) => Promise<boolean | void>,
  ) => {
    let featureRan = ranNewFeature;
    for (const mode of ["desktop", "phone"] as const) {
      const page = await browser!.newPage();
      try {
        if (mode === "desktop") {
          await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
        } else {
          await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
        }
        await page.setCookie({ name: "cc_session", value: sessionCookie, url: h.url });
        await page.goto(h.url + path, { waitUntil: "networkidle0" });
        await settle(page);
        if (prep) {
          const res = await prep(page, mode === "phone");
          if (typeof res === "boolean") featureRan = res;
          await settle(page);
        }
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await settle(page);
        const file = join(OUT, mode === "desktop" ? `${name}.png` : `${name}.phone.png`);
        await page.screenshot({ path: file });
      } finally {
        await page.close();
      }
    }
    console.log(`${name}: ${featureRan ? "new-feature" : "base-fallback"} (${note})`);
  };

  // 1. integrations-chat-apps
  await takePair(
    "integrations-chat-apps",
    hasTelegram ? "/settings/chat-apps" : "/settings/slack",
    hasTelegram,
    hasTelegram ? "Slack + connected Telegram bot with 2 linked chats" : "base Slack bridge screen",
  );

  // 2. telegram-link
  await takePair(
    "telegram-link",
    hasTelegram ? "/settings/chat-apps" : "/settings/slack",
    hasTelegram,
    hasTelegram ? "Link a chat modal showing code and /link command" : "base Slack bridge screen",
    async (page) => {
      if (!hasTelegram) return false;
      try {
        const [linkBtn] = await page.$$("xpath/.//button[contains(., 'Link a chat')]");
        if (!linkBtn) return false;
        await linkBtn.click();
        await page.waitForSelector("#tg-link-chat", { timeout: 3000 });
        await page.select("#tg-link-chat", support.id);
        const [createBtn] = await page.$$("xpath/.//button[contains(., 'Create link code')]");
        if (createBtn) await createBtn.click();
        await page.waitForSelector('input[aria-label="Telegram link command"]', { timeout: 3000 });
        return true;
      } catch {
        return false;
      }
    },
  );

  // 3. chat-telegram
  await takePair(
    "chat-telegram",
    `/chats/${fieldOps.id}`,
    hasTelegram,
    hasTelegram ? "Two Telegram guests with badges, photo and agent reply" : "Field Ops chat on base code",
    async (page) => {
      await page.evaluate(() => {
        const th = document.querySelector(".thread");
        if (th) th.scrollTop = th.scrollHeight;
      });
    },
  );

  const clickWizardNext = async (page: Page) => {
    const [nextBtn] = await page.$$("xpath/.//div[contains(@class,'mb-wiz-foot')]//button[normalize-space(.)='Next']");
    if (nextBtn) {
      await nextBtn.click();
      await settle(page);
    }
  };

  // 4. agent-mailbox-empty (not connected panel)
  await takePair(
    "agent-mailbox-empty",
    `/agents/${juno.id}`,
    false,
    "Agent profile Mailbox not-connected panel",
    async (page) => {
      await page.evaluate(() => {
        const el = document.querySelector(".mb-card") ?? document.querySelector(".convo.pane");
        if (el && el.classList.contains("mb-card")) el.scrollIntoView({ block: "center", behavior: "instant" });
        else if (el) el.scrollTop = el.scrollHeight;
      });
      return !!(await page.$(".mb-empty-card"));
    },
  );

  // 5. agent-mailbox-providers (wizard step 1)
  await takePair(
    "agent-mailbox-providers",
    `/agents/${juno.id}`,
    false,
    "Mailbox setup wizard step 1 (real provider logos)",
    async (page) => {
      if (!hasMailbox) return false;
      try {
        const [btn] = await page.$$("xpath/.//button[contains(., 'Connect a mailbox')]");
        if (!btn) return false;
        await btn.click();
        await settle(page);
        if (await page.$(".mb-wizard")) {
          return true;
        }
        await page.evaluate(() => {
          document.querySelector(".mb-card")?.scrollIntoView({ block: "start", behavior: "instant" });
        });
        return false;
      } catch {
        return false;
      }
    },
  );

  // 6. agent-mailbox-form (wizard step 2 for Gmail: real screenshots when present in manifest, else illustrations; fallback to old Gmail form on base)
  await takePair(
    "agent-mailbox-form",
    `/agents/${juno.id}`,
    false,
    "Mailbox setup wizard step 2 for Gmail (real screenshots)",
    async (page) => {
      if (!hasMailbox) {
        await page.evaluate(() => {
          const pane = document.querySelector(".convo.pane");
          if (pane) pane.scrollTop = pane.scrollHeight;
        });
        return false;
      }
      try {
        const [btn] = await page.$$("xpath/.//button[contains(., 'Connect a mailbox')]");
        if (!btn) return false;
        await btn.click();
        await settle(page);
        if (await page.$(".mb-wizard")) {
          const [gmailBtn] = await page.$$("xpath/.//button[contains(., 'Gmail / Google Workspace')]");
          if (gmailBtn) await gmailBtn.click();
          await clickWizardNext(page);
          await page.waitForSelector(".mb-guide-svg, .mb-guide-shot", { timeout: 3000 });
          return true;
        }
        // Base commit fallback: old inline Gmail form
        await page.waitForSelector("#mb-addr", { timeout: 3000 });
        await page.type("#mb-addr", "support@lumen.test");
        await page.select("#mb-chat", support.id);
        await page.evaluate(() => {
          document.querySelector(".mb-card")?.scrollIntoView({ block: "start", behavior: "instant" });
        });
        return false;
      } catch {
        return false;
      }
    },
  );

  // 6b. agent-mailbox-guide-yahoo (wizard step 2 for Yahoo Mail)
  await takePair(
    "agent-mailbox-guide-yahoo",
    `/agents/${juno.id}`,
    false,
    "Mailbox setup wizard step 2 for Yahoo Mail (real screenshots)",
    async (page) => {
      if (!hasMailbox) return false;
      try {
        const [btn] = await page.$$("xpath/.//button[contains(., 'Connect a mailbox')]");
        if (!btn) return false;
        await btn.click();
        await settle(page);
        if (await page.$(".mb-wizard")) {
          const [yahooBtn] = await page.$$("xpath/.//button[contains(., 'Yahoo Mail')]");
          if (yahooBtn) await yahooBtn.click();
          await clickWizardNext(page);
          await page.waitForSelector(".mb-guide-svg, .mb-guide-shot", { timeout: 3000 });
          return true;
        }
        return false;
      } catch {
        return false;
      }
    },
  );

  // 6c. agent-mailbox-guide-icloud (wizard step 2 for iCloud Mail)
  await takePair(
    "agent-mailbox-guide-icloud",
    `/agents/${juno.id}`,
    false,
    "Mailbox setup wizard step 2 for iCloud Mail (real screenshots)",
    async (page) => {
      if (!hasMailbox) return false;
      try {
        const [btn] = await page.$$("xpath/.//button[contains(., 'Connect a mailbox')]");
        if (!btn) return false;
        await btn.click();
        await settle(page);
        if (await page.$(".mb-wizard")) {
          const [icloudBtn] = await page.$$("xpath/.//button[contains(., 'iCloud Mail')]");
          if (icloudBtn) await icloudBtn.click();
          await clickWizardNext(page);
          await page.waitForSelector(".mb-guide-svg, .mb-guide-shot", { timeout: 3000 });
          return true;
        }
        return false;
      } catch {
        return false;
      }
    },
  );

  const openOutlookStep = async (page: Page): Promise<boolean> => {
    try {
      const [btn] = await page.$$("xpath/.//button[contains(., 'Connect a mailbox')]");
      if (!btn) return false;
      await btn.click();
      await settle(page);
      if (!(await page.$(".mb-wizard"))) return false;
      const [outlookBtn] = await page.$$("xpath/.//button[contains(., 'Outlook / Microsoft 365')]");
      if (!outlookBtn) return false;
      await outlookBtn.click();
      await clickWizardNext(page);
      await page.waitForSelector(".mb-guide-svg, .mb-ms-btn, .mb-oauth-setup-box", { timeout: 3000 });
      return true;
    } catch {
      return false;
    }
  };

  // 6d. agent-mailbox-outlook-setup (Outlook wizard step when Microsoft OAuth is not configured)
  await takePair(
    "agent-mailbox-outlook-setup",
    `/agents/${juno.id}`,
    false,
    "Outlook wizard step when Microsoft OAuth is not set up (fallback: old Outlook guide)",
    async (page) => {
      if (!hasMailbox) return false;
      await openOutlookStep(page);
      return !!(await page.$(".mb-oauth-setup-box"));
    },
  );

  // Configure Microsoft OAuth so the Outlook wizard shows the single Sign in with Microsoft button.
  try {
    await maya.put("/api/oauth/providers/microsoft", {
      clientId: "lumen-ms-demo-client-id",
      clientSecret: "lumen-ms-demo-client-secret",
      tenant: "common",
      enabledLogin: false,
    });
  } catch {}

  // 6e. agent-mailbox-outlook (Outlook wizard step with Sign in with Microsoft button)
  await takePair(
    "agent-mailbox-outlook",
    `/agents/${juno.id}`,
    false,
    "Outlook wizard step with Sign in with Microsoft button (fallback: old Outlook guide)",
    async (page) => {
      if (!hasMailbox) return false;
      await openOutlookStep(page);
      try {
        const chatSel = await page.$("#mb-chat");
        if (chatSel) await page.select("#mb-chat", support.id);
      } catch {}
      return !!(await page.$(".mb-ms-btn"));
    },
  );

  // 7. agent-mailbox-test (wizard step 5 with Receiving and Sending ticks; fallback to old Test connection on base)
  await takePair(
    "agent-mailbox-test",
    `/agents/${juno.id}`,
    false,
    "Mailbox setup wizard step 5 (Receiving and Sending ticks)",
    async (page) => {
      if (!hasMailbox) return false;
      try {
        const [btn] = await page.$$("xpath/.//button[contains(., 'Connect a mailbox')]");
        if (!btn) return false;
        await btn.click();
        await settle(page);
        if (await page.$(".mb-wizard")) {
          await clickWizardNext(page); // Step 1 -> 2
          await clickWizardNext(page); // Step 2 -> 3
          await page.waitForSelector("#mb-addr", { timeout: 3000 });
          await page.type("#mb-addr", "support@lumen.test");
          await page.type("#mb-pass", "demo abcd efgh ijkl");
          await clickWizardNext(page); // Step 3 -> 4
          await page.waitForSelector("#mb-chat", { timeout: 3000 });
          await page.select("#mb-chat", support.id);
          await clickWizardNext(page); // Step 4 -> 5
          await page.waitForFunction(() => document.querySelectorAll(".mb-test-ic.ok").length === 2, { timeout: 5000 });
          return true;
        }
        // Base commit fallback: old inline Test connection
        await page.waitForSelector("#mb-addr", { timeout: 3000 });
        await page.type("#mb-addr", "support@lumen.test");
        await page.select("#mb-chat", support.id);
        await page.type("#mb-pass", "demo-app-password-1234");
        const [testBtn] = await page.$$("xpath/.//button[contains(., 'Test connection')]");
        if (testBtn) await testBtn.click();
        await page.waitForSelector(".mb-test-box", { timeout: 5000 });
        await page.evaluate(() => {
          document.querySelector(".mb-test-box")?.scrollIntoView({ block: "center", behavior: "instant" });
        });
        return false;
      } catch {
        return false;
      }
    },
  );

  // Now connect Juno's mailbox for screenshot 8!
  let connectedMailbox = false;
  if (hasMailbox) {
    try {
      const r = await maya.put(`/api/agents/${juno.id}/mailbox`, {
        chatId: support.id,
        address: "support@lumen.test",
        username: "support@lumen.test",
        password: "demo-app-password-1234",
        imapHost: "imap.gmail.com",
        imapPort: 993,
        imapSecure: true,
        smtpHost: "smtp.gmail.com",
        smtpPort: 465,
        smtpSecure: true,
      });
      if (r.status === 200) {
        connectedMailbox = true;
        const mbId = r.json.mailbox?.id;
        await waitFor(async () => (await maya.get(`/api/agents/${juno.id}/mailbox`)).json.mailbox?.state === "connected", "juno mailbox connected", 5000).catch(() => {});
        h.app.db.prepare("UPDATE mailboxes SET last_email_at = ?, last_checked_at = ? WHERE agent_id = ?").run(Date.now() - 4 * 60_000, Date.now() - 30_000, juno.id);
        // Seed today's received/sent rows so the status card shows realistic daily counts.
        if (mbId) {
          try {
            const ins = h.app.db.prepare(
              "INSERT INTO mail_messages(id, mailbox_id, direction, message_id_header, in_reply_to, references_header, thread_key, from_addr, from_name, to_addrs, subject, body_text, chat_message_id, uid, ts) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            );
            ins.run("em_shot_1", mbId, "in", "<shot1@acme.test>", "", "", "<shot1@acme.test>", "alex@acme.test", "Alex Rivera", "support@lumen.test", "Cannot sign in after password reset", "Hi support", "", 1, Date.now() - 18 * 60_000);
            ins.run("em_shot_2", mbId, "in", "<shot2@northstar.io>", "", "", "<shot2@northstar.io>", "priya@northstar.io", "Priya Nair", "support@lumen.test", "Annual invoice copy", "Please resend", "", 2, Date.now() - 9 * 60_000);
            ins.run("em_shot_3", mbId, "out", "<shot3@lumen.test>", "<shot2@northstar.io>", "<shot2@northstar.io>", "<shot2@northstar.io>", "support@lumen.test", "Juno", "priya@northstar.io", "Re: Annual invoice copy", "Sent!", "", 0, Date.now() - 4 * 60_000);
          } catch {}
        }
      }
    } catch {}
  }

  // 8. agent-mailbox-connected
  await takePair(
    "agent-mailbox-connected",
    `/agents/${juno.id}`,
    connectedMailbox,
    connectedMailbox ? "Agent profile connected mailbox status card and plain-English rules" : "Agent profile on base code",
    async (page) => {
      await page.evaluate(() => {
        const el = document.querySelector(".mb-card") ?? document.querySelector(".convo.pane");
        if (el && el.classList.contains("mb-card")) el.scrollIntoView({ block: "center", behavior: "instant" });
        else if (el) el.scrollTop = el.scrollHeight;
      });
      return !!(await page.$(".mb-connected-card"));
    },
  );

  // 8b & 8c. Outlook OAuth connected card and reauth state on Wren (old code falls back to the Outlook guide step).
  let wrenOutlookMbId = "";
  let hasOutlookOAuth = false;
  try {
    const mbMgr = (h.app as any).mailboxes;
    if (mbMgr && typeof mbMgr.upsertOAuth === "function") {
      const res = await mbMgr.upsertOAuth({
        agentId: wren.id,
        chatId: support.id,
        authKind: "oauth_microsoft",
        action: "connect",
        address: "wren@outlook.com",
        imapHost: "outlook.office365.com",
        imapPort: 993,
        imapSecure: true,
        smtpHost: "smtp-mail.outlook.com",
        smtpPort: 587,
        smtpSecure: false,
        accessToken: "demo-outlook-access-token-1234",
        refreshToken: "demo-outlook-refresh-token-1234",
        expiresAt: Date.now() + 3600_000,
        scopes: ["offline_access", "https://outlook.office.com/IMAP.AccessAsUser.All", "https://outlook.office.com/SMTP.Send"],
        createdBy: me.id,
      });
      wrenOutlookMbId = res?.mailbox?.id ?? "";
      if (wrenOutlookMbId) {
        hasOutlookOAuth = true;
        await waitFor(async () => (await maya.get(`/api/agents/${wren.id}/mailbox`)).json.mailbox?.state === "connected", "wren outlook connected", 5000).catch(() => {});
        h.app.db.prepare("UPDATE mailboxes SET last_email_at = ?, last_checked_at = ? WHERE id = ?").run(Date.now() - 6 * 60_000, Date.now() - 20_000, wrenOutlookMbId);
        try {
          const ins = h.app.db.prepare(
            "INSERT INTO mail_messages(id, mailbox_id, direction, message_id_header, in_reply_to, references_header, thread_key, from_addr, from_name, to_addrs, subject, body_text, chat_message_id, uid, ts) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          );
          ins.run("em_shot_ms_1", wrenOutlookMbId, "in", "<ms1@acme.test>", "", "", "<ms1@acme.test>", "sam@acme.test", "Sam Cho", "wren@outlook.com", "Press release draft", "Looks great", "", 1, Date.now() - 25 * 60_000);
          ins.run("em_shot_ms_2", wrenOutlookMbId, "out", "<ms2@outlook.com>", "<ms1@acme.test>", "<ms1@acme.test>", "<ms1@acme.test>", "wren@outlook.com", "Wren", "sam@acme.test", "Re: Press release draft", "Thanks!", "", 0, Date.now() - 6 * 60_000);
        } catch {}
      }
    }
  } catch {}

  await takePair(
    "agent-mailbox-outlook-connected",
    `/agents/${wren.id}`,
    hasOutlookOAuth,
    hasOutlookOAuth ? "Connected Outlook OAuth mailbox card (Microsoft logo, address, Signed in with Microsoft)" : "Old code fallback: existing Outlook guide step",
    async (page) => {
      if (!hasOutlookOAuth) {
        await openOutlookStep(page);
        return false;
      }
      await page.evaluate(() => {
        const el = document.querySelector(".mb-card") ?? document.querySelector(".convo.pane");
        if (el && el.classList.contains("mb-card")) el.scrollIntoView({ block: "center", behavior: "instant" });
        else if (el) el.scrollTop = el.scrollHeight;
      });
      return !!(await page.$(".mb-oauth-pill"));
    },
  );

  let hasOutlookReauth = false;
  try {
    const mbMgr = (h.app as any).mailboxes;
    if (wrenOutlookMbId && mbMgr && typeof mbMgr.markOAuthReauthRequired === "function") {
      mbMgr.markOAuthReauthRequired(wrenOutlookMbId);
      hasOutlookReauth = true;
    }
  } catch {}

  await takePair(
    "agent-mailbox-outlook-reauth",
    `/agents/${wren.id}`,
    hasOutlookReauth,
    hasOutlookReauth ? "Outlook mailbox in Needs attention: sign in again state" : "Old code fallback: existing Outlook guide step",
    async (page, isPhone) => {
      if (!hasOutlookReauth) {
        await openOutlookStep(page);
        return false;
      }
      await page.evaluate((phone) => {
        const card = document.querySelector(".mb-card");
        const pane = document.querySelector(".convo.pane");
        if (card) {
          const target = phone && card.previousElementSibling?.classList.contains("sect") ? card.previousElementSibling : card;
          target.scrollIntoView({ block: phone ? "start" : "center", behavior: "instant" });
        } else if (pane) {
          pane.scrollTop = pane.scrollHeight;
        }
      }, isPhone);
      return await page.evaluate(() => (document.body.textContent ?? "").includes("Needs attention: sign in again"));
    },
  );

  // 9. chat-email
  await takePair(
    "chat-email",
    `/chats/${support.id}`,
    hasMailbox,
    hasMailbox ? "Incoming email card with attachment, draft, email_reply approval and Email sent card" : "Support chat on base code",
    async (page) => {
      await page.evaluate(() => {
        const th = document.querySelector(".thread");
        if (th) th.scrollTop = th.scrollHeight;
      });
    },
  );
} finally {
  await browser?.close();
  await h.close();
  await fakeSlack.close();
  await fakeTg.close();
}
process.exit(0);
