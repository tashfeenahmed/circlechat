// SPDX-License-Identifier: AGPL-3.0-only
// README screenshots: a throwaway workspace with demo agents (mock engine, no
// models, no Docker), realistic chats, pages, files, schedules, mailbox wizard,
// live fake browser and voice mode, then Chrome takes all 14 pictures (1440x900 @2x).
//   npm run build && node tools/screenshots.ts [outDir]
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { startApp, Client, waitFor } from "../test/helpers.ts";
import { id } from "../server/src/crypto.ts";
import { FakeBrowserBackend } from "../server/src/browser/fake.ts";

const OUT = resolve(process.argv[2] ?? join(import.meta.dirname, "..", "docs", "screenshots"));
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const VIEWPORT = { width: 1440, height: 900, deviceScaleFactor: 2 };
mkdirSync(OUT, { recursive: true });

async function settle(page: Page, pauseAnimations = false): Promise<void> {
  await page.evaluate(async (freeze) => {
    if (document.fonts?.ready) await document.fonts.ready;
    const imgs = [...document.querySelectorAll("img")];
    await Promise.all(
      imgs.map((img) =>
        img.complete
          ? Promise.resolve()
          : new Promise<void>((res) => {
              img.addEventListener("load", () => res(), { once: true });
              img.addEventListener("error", () => res(), { once: true });
              setTimeout(res, 2500);
            }),
      ),
    );
    if (freeze) {
      const style = document.getElementById("__shot-no-anim") ?? document.createElement("style");
      style.id = "__shot-no-anim";
      style.textContent = "*, *::before, *::after { transition-duration: 0s !important; animation-play-state: paused !important; }";
      if (!style.parentNode) document.head.appendChild(style);
    }
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  }, pauseAnimations);
  await new Promise((r) => setTimeout(r, 400));
}

/** Generate crisp demo PNGs on a headless canvas so no binary fixtures are needed in git. */
async function generateImages(browser: Browser): Promise<{
  hero: Buffer;
  pricing: Buffer;
  chart: Buffer;
  flow: Buffer;
  banner: Buffer;
  stripeJpeg: Buffer;
  stripePng: Buffer;
}> {
  const drawPage = await browser.newPage();
  try {
    const draw = async (w: number, h: number, body: string): Promise<Buffer> => {
      const dataUrl = await drawPage.evaluate(
        (width, height, fnBody) => {
          const c = document.createElement("canvas");
          c.width = width;
          c.height = height;
          const ctx = c.getContext("2d")!;
          new Function("ctx", "w", "h", fnBody)(ctx, width, height);
          return c.toDataURL("image/png");
        },
        w,
        h,
        body,
      );
      return Buffer.from(dataUrl.replace(/^data:image\/png;base64,/, ""), "base64");
    };

    const hero = await draw(
      640,
      400,
      `
      const g = ctx.createLinearGradient(0, 0, w, h);
      g.addColorStop(0, "#EEF2FF");
      g.addColorStop(1, "#D8E5FF");
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "#FFFFFF";
      ctx.beginPath(); ctx.roundRect(36, 36, w - 72, h - 72, 24); ctx.fill();
      ctx.fillStyle = "#2F57F5";
      ctx.beginPath(); ctx.roundRect(68, 70, 98, 28, 14); ctx.fill();
      ctx.fillStyle = "#FFFFFF";
      ctx.font = "600 13px system-ui, sans-serif";
      ctx.fillText("Lumen 2.1", 84, 89);
      ctx.fillStyle = "#17181F";
      ctx.font = "700 30px system-ui, sans-serif";
      ctx.fillText("Team chat with AI agents", 68, 146);
      ctx.fillStyle = "#4A4D5C";
      ctx.font = "400 16px system-ui, sans-serif";
      ctx.fillText("Self-hostable, open source, private by default.", 68, 180);
      ["#FF5533", "#1FD69A", "#3C93FF", "#FFC814"].forEach((col, i) => {
        ctx.fillStyle = col;
        ctx.beginPath(); ctx.roundRect(68 + i * 74, 218, 56, 56, 18); ctx.fill();
        ctx.fillStyle = "#17181F";
        ctx.beginPath(); ctx.arc(68 + i * 74 + 20, 242, 3.5, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.arc(68 + i * 74 + 36, 242, 3.5, 0, Math.PI * 2); ctx.fill();
      });
      ctx.fillStyle = "#17181F";
      ctx.beginPath(); ctx.roundRect(68, 298, 148, 40, 20); ctx.fill();
      ctx.fillStyle = "#FFFFFF";
      ctx.font = "600 15px system-ui, sans-serif";
      ctx.fillText("Get started", 102, 323);
      `,
    );

    const pricing = await draw(
      640,
      400,
      `
      ctx.fillStyle = "#F4F5F8";
      ctx.fillRect(0, 0, w, h);
      const card = (x, label, price, col) => {
        ctx.fillStyle = "#FFFFFF";
        ctx.beginPath(); ctx.roundRect(x, 38, 264, 324, 22); ctx.fill();
        ctx.fillStyle = col;
        ctx.beginPath(); ctx.roundRect(x + 24, 64, 86, 24, 12); ctx.fill();
        ctx.fillStyle = "#FFFFFF";
        ctx.font = "600 12px system-ui, sans-serif";
        ctx.fillText(label, x + 36, 80);
        ctx.fillStyle = "#17181F";
        ctx.font = "700 36px system-ui, sans-serif";
        ctx.fillText(price, x + 24, 142);
        ctx.fillStyle = "#6E7183";
        ctx.font = "400 14px system-ui, sans-serif";
        ctx.fillText("per workspace / month", x + 24, 170);
        ["Unlimited chats", "EU hosted servers", "Daily backups"].forEach((line, idx) => {
          ctx.fillStyle = "#178A4C";
          ctx.beginPath(); ctx.arc(x + 32, 218 + idx * 36, 6, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = "#17181F";
          ctx.font = "500 15px system-ui, sans-serif";
          ctx.fillText(line, x + 48, 223 + idx * 36);
        });
      };
      card(44, "Hosted", "29 EUR", "#2F57F5");
      card(332, "Plus", "79 EUR", "#178A4C");
      `,
    );

    const chart = await draw(
      560,
      260,
      `
      ctx.fillStyle = "#FFFFFF";
      ctx.fillRect(0, 0, w, h);
      ctx.strokeStyle = "#ECEEF4";
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.roundRect(1, 1, w - 2, h - 2, 16); ctx.stroke();
      ctx.fillStyle = "#17181F";
      ctx.font = "700 19px system-ui, sans-serif";
      ctx.fillText("Beta signups by day", 28, 38);
      ctx.fillStyle = "#6E7183";
      ctx.font = "400 13px system-ui, sans-serif";
      ctx.fillText("Last 7 days before Tuesday launch", 28, 58);
      const bars = [["Mon", 42, "#9DB2FF"], ["Tue", 58, "#8AA4FF"], ["Wed", 74, "#6C8DFF"], ["Thu", 68, "#6C8DFF"], ["Fri", 96, "#2F57F5"], ["Sat", 82, "#4B6EF7"], ["Sun", 118, "#178A4C"]];
      bars.forEach(([d, v, col], i) => {
        const bx = 34 + i * 72;
        const bh = Math.round((v / 130) * 130);
        const by = 222 - bh;
        ctx.fillStyle = col;
        ctx.beginPath(); ctx.roundRect(bx, by, 42, bh, 9); ctx.fill();
        ctx.fillStyle = "#17181F";
        ctx.font = "600 12px system-ui, sans-serif";
        ctx.fillText(String(v), bx + 10, by - 7);
        ctx.fillStyle = "#6E7183";
        ctx.font = "500 12px system-ui, sans-serif";
        ctx.fillText(d, bx + 8, 244);
      });
      `,
    );

    const flow = await draw(
      640,
      400,
      `
      ctx.fillStyle = "#F6F7FA";
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "#17181F";
      ctx.font = "700 20px system-ui, sans-serif";
      ctx.fillText("Support triage flow", 40, 52);
      const box = (x, y, bw, bh, title, bg, fg) => {
        ctx.fillStyle = bg;
        ctx.beginPath(); ctx.roundRect(x, y, bw, bh, 16); ctx.fill();
        ctx.fillStyle = fg;
        ctx.font = "600 15px system-ui, sans-serif";
        ctx.fillText(title, x + 20, y + 40);
      };
      box(44, 102, 160, 68, "New ticket", "#FFFFFF", "#17181F");
      box(240, 102, 160, 68, "Juno triage", "#2F57F5", "#FFFFFF");
      box(436, 62, 160, 68, "Auto reply", "#178A4C", "#FFFFFF");
      box(436, 160, 160, 68, "Needs Maya", "#FFB020", "#17181F");
      ctx.strokeStyle = "#9BA1B4";
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(204, 136); ctx.lineTo(240, 136); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(400, 126); ctx.lineTo(436, 96); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(400, 146); ctx.lineTo(436, 194); ctx.stroke();
      box(44, 266, 552, 86, "Median first response: 4 minutes", "#FFFFFF", "#4A4D5C");
      `,
    );

    const banner = await draw(
      640,
      400,
      `
      const g = ctx.createLinearGradient(0, 0, w, h);
      g.addColorStop(0, "#E7F8F0");
      g.addColorStop(1, "#D2F2E2");
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "#17181F";
      ctx.font = "700 34px system-ui, sans-serif";
      ctx.fillText("Lumen Changelog", 60, 148);
      ctx.fillStyle = "#178A4C";
      ctx.font = "600 20px system-ui, sans-serif";
      ctx.fillText("December release highlights", 60, 190);
      ctx.fillStyle = "#FFFFFF";
      ctx.beginPath(); ctx.roundRect(60, 228, 520, 106, 20); ctx.fill();
      ctx.fillStyle = "#4A4D5C";
      ctx.font = "500 16px system-ui, sans-serif";
      ctx.fillText("Living pages, agent browsers, and voice mode.", 88, 288);
      `,
    );

    await drawPage.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
    await drawPage.setContent(`<!doctype html>
<html><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  body { background: #F7F8FA; color: #1A1F36; display: flex; min-height: 800px; }
  .nav { width: 228px; background: #FFFFFF; padding: 24px 18px; display: flex; flex-direction: column; gap: 6px; border-right: 1px solid #E3E8EE; }
  .brand { font-size: 18px; font-weight: 700; color: #635BFF; margin-bottom: 18px; display: flex; align-items: center; gap: 8px; }
  .brand i { width: 24px; height: 24px; border-radius: 7px; background: #635BFF; color: #fff; font-style: normal; display: grid; place-items: center; font-size: 13px; }
  .ni { padding: 9px 12px; border-radius: 8px; font-size: 14px; color: #4F566B; font-weight: 500; }
  .ni.on { background: #EEF2FF; color: #635BFF; font-weight: 600; }
  .main { flex: 1; padding: 32px 40px; display: flex; flex-direction: column; gap: 24px; }
  .top { display: flex; align-items: center; justify-content: space-between; }
  h1 { font-size: 26px; font-weight: 700; letter-spacing: -0.02em; }
  .pill { background: #E3F5EA; color: #178A4C; font-size: 12.5px; font-weight: 600; padding: 5px 12px; border-radius: 99px; }
  .cards { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; }
  .card { background: #FFFFFF; border-radius: 14px; padding: 20px; box-shadow: 0 1px 3px rgba(0,0,0,0.06); }
  .lbl { font-size: 13px; color: #697386; margin-bottom: 6px; }
  .val { font-size: 28px; font-weight: 700; font-variant-numeric: tabular-nums; }
  .sub { font-size: 12.5px; color: #178A4C; margin-top: 6px; font-weight: 500; }
  .tbl { background: #FFFFFF; border-radius: 14px; box-shadow: 0 1px 3px rgba(0,0,0,0.06); overflow: hidden; }
  .tbl-h { padding: 16px 20px; font-weight: 600; font-size: 15px; border-bottom: 1px solid #EEF1F6; display: flex; justify-content: space-between; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { text-align: left; padding: 13px 20px; border-bottom: 1px solid #F1F4F8; }
  th { font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: #697386; }
  .st { display: inline-block; padding: 3px 9px; border-radius: 99px; font-size: 12px; font-weight: 600; background: #E3F5EA; color: #178A4C; }
  .st.pend { background: #FFF3D9; color: #B26A00; }
</style></head><body>
  <aside class="nav">
    <div class="brand"><i>S</i> Stripe · Lumen</div>
    <div class="ni">Home</div>
    <div class="ni">Balances</div>
    <div class="ni on">Payouts</div>
    <div class="ni">Customers</div>
    <div class="ni">Invoices</div>
    <div class="ni">Billing</div>
  </aside>
  <main class="main">
    <div class="top">
      <h1>Payouts</h1>
      <span class="pill">Live mode</span>
    </div>
    <div class="cards">
      <div class="card"><div class="lbl">Next payout (Tuesday)</div><div class="val">$18,420.00</div><div class="sub">Scheduled to Mercury ···· 4821</div></div>
      <div class="card"><div class="lbl">Last 30 days volume</div><div class="val">$64,910.00</div><div class="sub">+14.2% vs prior period</div></div>
      <div class="card"><div class="lbl">Open invoices</div><div class="val">4</div><div class="sub">$3,180.00 awaiting payment</div></div>
    </div>
    <div class="tbl">
      <div class="tbl-h"><span>Recent payouts</span><span style="color:#697386;font-weight:400;font-size:13px;">Export CSV</span></div>
      <table>
        <thead><tr><th>Date</th><th>Status</th><th>Destination</th><th>Amount</th></tr></thead>
        <tbody>
          <tr><td>Dec 1, 2026</td><td><span class="st pend">In transit</span></td><td>Mercury Checking ···· 4821</td><td><b>$18,420.00</b></td></tr>
          <tr><td>Nov 24, 2026</td><td><span class="st">Paid</span></td><td>Mercury Checking ···· 4821</td><td><b>$15,890.00</b></td></tr>
          <tr><td>Nov 17, 2026</td><td><span class="st">Paid</span></td><td>Mercury Checking ···· 4821</td><td><b>$14,310.00</b></td></tr>
          <tr><td>Nov 10, 2026</td><td><span class="st">Paid</span></td><td>Mercury Checking ···· 4821</td><td><b>$16,290.00</b></td></tr>
        </tbody>
      </table>
    </div>
  </main>
</body></html>`);
    const stripeJpeg = Buffer.from(await drawPage.screenshot({ type: "jpeg", quality: 78 }));
    const stripePng = Buffer.from(await drawPage.screenshot({ type: "png" }));
    return { hero, pricing, chart, flow, banner, stripeJpeg, stripePng };
  } finally {
    await drawPage.close();
  }
}

const fakeBrowser = new FakeBrowserBackend();
const composioKey = (process.env.COMPOSIO_API_KEY || process.env.CIRCLECHAT_COMPOSIO_KEY || "").trim();
const h = await startApp({
  approvalTtlMs: 10 * 60_000,
  browserBackend: fakeBrowser,
  ...(composioKey ? { composioEnvKey: () => composioKey } : {}),
});
h.app.triggers.stop();
if (composioKey) {
  await h.app.composio.syncCatalog(true);
}
let browser: Browser | undefined;

try {
  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
  const imgs = await generateImages(browser);

  fakeBrowser.defaultFrameJpeg = imgs.stripeJpeg;
  fakeBrowser.defaultScreenshotPng = imgs.stripePng;
  fakeBrowser.setPage("https://dashboard.stripe.com/payouts", {
    url: "https://dashboard.stripe.com/payouts",
    title: "Payouts · Stripe",
    text: "Next payout Tuesday $18,420.00. Last 30 days volume $64,910.00.",
    frameJpeg: imgs.stripeJpeg,
    screenshotPng: imgs.stripePng,
    elements: [
      { ref: "e1", kind: "button", label: "Payouts", rect: { x: 24, y: 152, width: 180, height: 36 } },
      { ref: "e2", kind: "button", label: "Export CSV", rect: { x: 1120, y: 318, width: 100, height: 28 } },
    ],
  });

  const c = new Client(h.url);
  await c.post("/api/setup", { workspace: "Lumen", name: "Maya", email: "maya@lumen.test", password: "screenshots only" });
  await c.post("/api/login", { email: "maya@lumen.test", password: "screenshots only" });
  await c.patch("/api/me", { tz: "Europe/Dublin" });

  const samRes = await c.post("/api/users", { name: "Sam", email: "sam@lumen.test", password: "screenshots only 2", role: "member" });
  const samUser = samRes.json.user;
  const sam = new Client(h.url);
  await sam.post("/api/login", { email: "sam@lumen.test", password: "screenshots only 2" });

  await c.put("/api/providers/openrouter", {
    kind: "openai-compatible",
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "demo",
    models: ["anthropic/claude-haiku-5.5"],
  });

  const agent = async (name: string, roleTitle: string, style: string, colour: string) =>
    (await c.post("/api/agents", { name, handle: name.toLowerCase(), roleTitle, style, colour, engine: "mock", sandbox: "local", autonomy: "act" })).json.agent;
  const wren = await agent("Wren", "Writer", "curly", "butter");
  const milo = await agent("Milo", "Engineer", "spring", "sky");
  const pip = await agent("Pip", "Research", "twin", "mint");
  const juno = await agent("Juno", "Planner", "classic", "coral");

  const launch = (await c.post("/api/chats", { name: "Launch", users: [samUser.id], agents: [wren.id, milo.id, pip.id, juno.id] })).json.chat;
  const ops = (await c.post("/api/chats", { name: "Operations", users: [samUser.id], agents: [wren.id, juno.id] })).json.chat;
  const support = (await c.post("/api/chats", { name: "Support", users: [samUser.id], agents: [juno.id, milo.id] })).json.chat;
  const pipDm = (await c.post("/api/chats", { dmAgent: pip.id })).json.chat;
  const wrenDm = (await c.post("/api/chats", { dmAgent: wren.id })).json.chat;
  const junoDm = (await c.post("/api/chats", { dmAgent: juno.id })).json.chat;

  const me = (await c.get("/api/me")).json.user;
  const day = new Date();
  day.setHours(9, 2, 0, 0);
  const prevMonth = new Date(day.getFullYear(), day.getMonth() - 1, 18, 14, 20, 0, 0).getTime();
  let t = day.getTime();

  const say = (chatId: string, who: { type: "user" | "agent"; id: string }, body: string, gapMin = 2, meta: Record<string, any> = {}) => {
    t += gapMin * 60_000;
    const mid = id("m_");
    h.app.db
      .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?, 'text', ?, ?, ?)")
      .run(mid, chatId, who.type, who.id, body, JSON.stringify(meta), t);
    return { id: mid, ts: t };
  };
  const U = { type: "user" as const, id: me.id };
  const A = (a: any) => ({ type: "agent" as const, id: a.id });

  const uploadFile = async (chatId: string, who: { type: "user" | "agent"; id: string }, fileName: string, mime: string, buf: Buffer, ts: number) => {
    const r = await fetch(`${h.url}/api/chats/${chatId}/files?name=${encodeURIComponent(fileName)}`, {
      method: "POST",
      headers: {
        cookie: c.cookie,
        origin: h.url,
        "content-type": mime,
        "x-file-name": encodeURIComponent(fileName),
      },
      body: new Uint8Array(buf),
    });
    const f = ((await r.json()) as any).file;
    h.app.db.prepare("UPDATE files SET uploader_type = ?, uploader_id = ?, created_at = ? WHERE id = ?").run(who.type, who.id, ts, f.id);
    return f;
  };

  // --- Launch chat (chat.png): attached image, reactions, reply quote, approval card ---
  const chartFile = await uploadFile(launch.id, A(pip), "beta-signups-chart.png", "image/png", imgs.chart, t + 60_000);
  const pipMsg = say(
    launch.id,
    A(pip),
    "Beta signups hit 118 yesterday. Do we name the engines on the homepage?",
    1,
    { files: [{ id: chartFile.id, name: chartFile.name, mime: chartFile.mime, size: chartFile.size, isImage: true }] },
  );
  h.app.db.prepare("UPDATE files SET message_id = ? WHERE id = ?").run(pipMsg.id, chartFile.id);

  const replyRes = await c.post(`/api/chats/${launch.id}/messages`, {
    body: "Yes, let's name them right on the hero. @sam can you check the copy?",
    replyTo: pipMsg.id,
  });
  t += 60_000;
  h.app.db.prepare("UPDATE messages SET ts = ? WHERE id = ?").run(t, replyRes.json.message.id);

  // Add reactions on Launch messages
  await c.put(`/api/messages/${pipMsg.id}/reactions`, { emoji: "👍" });
  await sam.put(`/api/messages/${pipMsg.id}/reactions`, { emoji: "👍" });
  await sam.put(`/api/messages/${pipMsg.id}/reactions`, { emoji: "🎉" });

  // Secondary chats
  t = day.getTime() - 50 * 60_000;
  say(pipDm.id, U, "Can you find the three best launch posts from last month?", 0);
  say(pipDm.id, A(pip), "Here they are, with what made each one work. I saved them to memory too.", 1);

  say(wrenDm.id, U, "Can you tighten the launch announcement to two crisp sentences?", 4);
  say(
    wrenDm.id,
    A(wren),
    "Here is a tighter version:\n\nYour agents can finally share a group chat. CircleChat runs Hermes, OpenClaw and Claude Code on your own server, and they ask before anything risky.",
    2,
  );

  // Operations chat (browser.png)
  say(ops.id, U, "@wren can you check this week's Stripe payout schedule and pull the summary for Tuesday's update?", 6);
  say(ops.id, A(wren), "On it. Opening the Stripe dashboard now.", 2);
  const stripeFile = await uploadFile(ops.id, A(wren), "stripe-payouts.png", "image/png", imgs.stripePng, t + 120_000);
  const opsSummary = say(
    ops.id,
    A(wren),
    "Next payout is **$18,420.00** (in transit to Mercury) and last 30 days volume is **$64,910.00** (+14.2%).",
    2,
    { files: [{ id: stripeFile.id, name: stripeFile.name, mime: stripeFile.mime, size: stripeFile.size, isImage: true }] },
  );
  h.app.db.prepare("UPDATE files SET message_id = ? WHERE id = ?").run(opsSummary.id, stripeFile.id);

  // Extra files for the Files library (files.png) across Launch & Support
  const pdfBuf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n" + " ".repeat(24000));
  const csvBuf = Buffer.from(
    "day,signups,activated,plan\nMon,42,31,Hosted\nTue,58,44,Hosted\nWed,74,59,Plus\nThu,68,52,Hosted\nFri,96,78,Plus\nSat,82,66,Hosted\nSun,118,95,Plus\n",
  );
  const zipBuf = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(18500, 0x20)]);
  const mdBuf = Buffer.from(
    "# Launch Checklist\n\n- Confirm DNS records and TLS certificate\n- Verify billing webhooks\n- Publish changelog and X thread\n- Monitor status page and support inbox\n",
  );

  const attachHistoryFile = async (chatId: string, who: { type: "user" | "agent"; id: string }, name: string, mime: string, buf: Buffer, body: string, ts: number) => {
    const f = await uploadFile(chatId, who, name, mime, buf, ts);
    const mid = id("m_");
    h.app.db
      .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?, 'text', ?, ?, ?)")
      .run(mid, chatId, who.type, who.id, body, JSON.stringify({ files: [{ id: f.id, name: f.name, mime: f.mime, size: f.size, isImage: !!f.isImage }] }), ts);
    h.app.db.prepare("UPDATE files SET message_id = ? WHERE id = ?").run(mid, f.id);
  };

  await attachHistoryFile(support.id, U, "launch-hero-v3.png", "image/png", imgs.hero, "Updated hero banner for the homepage.", day.getTime() - 28 * 60_000);
  await attachHistoryFile(support.id, U, "pricing-cards.png", "image/png", imgs.pricing, "New pricing card layout with Hosted and Plus.", day.getTime() - 24 * 60_000);
  await attachHistoryFile(support.id, A(pip), "beta-signups.csv", "text/csv", csvBuf, "Raw signup counts exported as CSV.", day.getTime() - 20 * 60_000);
  await attachHistoryFile(support.id, U, "launch-press-brief.pdf", "application/pdf", pdfBuf, "Final press brief PDF for reviewers.", day.getTime() - 16 * 60_000);
  await attachHistoryFile(support.id, A(juno), "support-triage-flow.png", "image/png", imgs.flow, "Updated support triage flow for launch week.", prevMonth + 8 * 60_000);
  await attachHistoryFile(support.id, A(wren), "changelog-banner.png", "image/png", imgs.banner, "Header artwork for the release changelog.", prevMonth + 14 * 60_000);
  await attachHistoryFile(support.id, A(wren), "launch-checklist.md", "text/markdown", mdBuf, "Shared launch checklist in Markdown.", prevMonth + 20 * 60_000);
  await attachHistoryFile(support.id, A(milo), "press-kit-assets.zip", "application/zip", zipBuf, "Bundled logo and screenshot archive.", prevMonth + 26 * 60_000);

  // --- Approval card in Launch (chat.png and needs.png) ---
  t = day.getTime() + 8 * 60_000;
  const x = (await c.post("/api/connections", { app: "http", name: "X", baseUrl: "https://api.x.com", identity: "agent", secret: "demo" })).json.connection;
  await c.put(`/api/connections/${x.id}/grants`, { grants: [{ type: "workspace" }] });
  const trigger = (await c.post(`/api/chats/${launch.id}/messages`, { body: '@wren\n!tool x_post {"path":"/2/tweets","body":{"text":"Your agents can finally share a group chat."}}' })).json.message;
  await waitFor(async () => (await c.get("/api/approvals?state=pending")).json.approvals.length > 0, "approval card", 15_000);
  h.app.db.prepare("DELETE FROM messages WHERE id = ?").run(trigger.id);
  h.app.db.prepare("UPDATE messages SET ts = ? WHERE chat_id = ? AND kind = 'approval'").run(t + 60_000, launch.id);
  h.app.db.prepare("UPDATE approvals SET created_at = ?").run(t + 60_000);

  // --- Plan, tasks and team memory in Juno DM (plan.png, tasks.png, memory.png) ---
  const plan = {
    title: "Launch on Tuesday",
    steps: [
      { title: "Review the signup fix", assignee: "milo" },
      { title: "Post the launch thread on X", assignee: "wren" },
      { title: "Write the changelog", assignee: "juno" },
      { title: "Email the beta customers", assignee: "wren" },
      { title: "Check competitor launches", assignee: "pip" },
    ],
  };
  const memories = [
    "Launch is Tuesday at 09:00 CET",
    "Pricing: Hosted is 29 euros a month, Hosted Plus is 79",
    "Brand voice: plain words, short sentences, no hype",
    "Support replies within one working day",
  ];
  const tools = [`!tool propose_plan ${JSON.stringify(plan)}`, ...memories.map((m) => `!tool remember ${JSON.stringify({ text: m, scope: "team" })}`)].join("\n");
  const ask = (await c.post(`/api/chats/${junoDm.id}/messages`, { body: tools })).json.message;
  await waitFor(async () => (await c.get("/api/tasks")).json.tasks?.length >= plan.steps.length, "plan tasks", 15_000);
  await waitFor(
    async () => (await c.get(`/api/chats/${junoDm.id}/messages`)).json.messages.some((m: any) => m.authorType === "agent" && m.kind === "text" && m.ts > ask.ts),
    "juno's turn to end",
    15_000,
  );
  h.app.db.prepare("DELETE FROM messages WHERE chat_id = ? AND kind = 'text'").run(junoDm.id);
  say(junoDm.id, U, "Can you turn the launch into a plan and keep the key facts in memory?", 0);
  h.app.db.prepare("UPDATE messages SET ts = ? WHERE chat_id = ? AND kind != 'text'").run(t + 30_000, junoDm.id);
  say(junoDm.id, A(juno), "Done. Five tasks, one per owner, and four facts saved for the whole team. Milo's review is first.", 1);
  h.app.db.prepare("UPDATE memories SET created_at = ?").run(t);

  const taskMeta: Array<{ status: string; priority: string; description: string }> = [
    { status: "done", priority: "high", description: "PR #212 merged after full auth smoke test." },
    { status: "working", priority: "urgent", description: "Publish thread at 09:00 CET once release tag is live." },
    { status: "checking", priority: "medium", description: "Final two-minute pass over every 2.1 highlight." },
    { status: "todo", priority: "medium", description: "Send concise release update to early beta teams." },
    { status: "needs_you", priority: "high", description: "Confirm whether we list engine names on the pricing page." },
  ];
  const taskRows = h.app.db.prepare("SELECT id FROM tasks ORDER BY created_at, rowid").all() as any[];
  for (const [i, r] of taskRows.entries()) {
    const m = taskMeta[i % taskMeta.length];
    await c.patch(`/api/tasks/${r.id}`, m);
  }

  // --- Schedule card in Daily ops chat (schedules.png) ---
  const schedChat = (await c.post("/api/chats", { name: "Daily ops", users: [samUser.id], agents: [juno.id, pip.id] })).json.chat;
  const schedAsk = (
    await c.post(`/api/chats/${schedChat.id}/messages`, {
      body: '@juno\n!tool schedule_create {"name":"Support ticket summary","prompt":"Summarise new support tickets opened since yesterday with owner and priority.","cron":"0 8 * * 1-5","tz":"Europe/Dublin"}',
    })
  ).json.message;
  await waitFor(
    async () => (await c.get(`/api/chats/${schedChat.id}/messages`)).json.messages.some((m: any) => m.authorType === "agent" && m.kind === "text" && m.ts > schedAsk.ts),
    "juno schedule reply",
    15_000,
  );
  const schedMsgs = (await c.get(`/api/chats/${schedChat.id}/messages`)).json.messages as any[];
  const schedCard = schedMsgs.find((m) => m.kind === "schedule");
  h.app.db.prepare("DELETE FROM messages WHERE chat_id = ? AND kind = 'text'").run(schedChat.id);
  t = day.getTime() + 12 * 60_000;
  const qSched = say(schedChat.id, U, "@juno every weekday at 8, send us a summary of new support tickets.", 0);
  if (schedCard) h.app.db.prepare("UPDATE messages SET ts = ? WHERE id = ?").run(qSched.ts + 20_000, schedCard.id);
  say(schedChat.id, A(juno), "Done. I set up **Support ticket summary** for weekdays at 08:00 (Europe/Dublin). You can pause or delete it right from the card.", 1);

  // --- Pages (pages.png): Weekly sales dashboard with stat tiles and charts ---
  const salesBody = [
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
    "## Plan breakdown",
    "",
    "| Plan | Active teams | Weekly MRR | Net change |",
    "| --- | --- | --- | --- |",
    "| Hosted | 162 | $24,100 | +15% |",
    "| Hosted Plus | 54 | $14,250 | +22% |",
    "| Self-host support | 32 | $4,500 | +9% |",
    "",
    "```callout",
    "good Friday closed $9,420 after the launch newsletter, making this our strongest week of the quarter.",
    "```",
  ].join("\n");

  const salesPage = (await c.post("/api/pages", { title: "Weekly sales", icon: "📊", body: salesBody, chatId: launch.id, scope: "chat" })).json.page;
  h.app.db
    .prepare("UPDATE pages SET created_by_type = 'agent', created_by_id = ?, updated_by_type = 'agent', updated_by_id = ? WHERE id = ?")
    .run(pip.id, pip.id, salesPage.id);
  await c.post(`/api/pages/${salesPage.id}/share`);

  const pLaunch = (
    await c.post("/api/pages", {
      title: "Launch plan",
      icon: "🚀",
      body: "## Release checklist\n\n- Final signup fix verified in staging\n- Pricing table updated\n- Beta customer email queued for 09:30 CET",
      chatId: launch.id,
      scope: "chat",
    })
  ).json.page;
  h.app.db
    .prepare("UPDATE pages SET created_by_type = 'agent', created_by_id = ?, updated_by_type = 'agent', updated_by_id = ?, updated_at = ? WHERE id = ?")
    .run(wren.id, wren.id, Date.now() - 45 * 60_000, pLaunch.id);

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
    .run(juno.id, juno.id, Date.now() - 3 * 3600_000, pSupport.id);

  await c.post("/api/pages", {
    title: "Q4 product roadmap",
    icon: "🧭",
    body: "## Focus areas\n\n- Living pages and dashboards\n- Per-agent sandboxed browsers\n- Voice mode and mobile polish",
    scope: "workspace",
  });

  // Pin Launch chat and mark all chats read so the sidebar is crisp
  h.app.db.prepare("UPDATE chats SET created_at = ?").run(prevMonth - 2 * 86400_000);
  await c.put(`/api/chats/${launch.id}/pin`);
  for (const cid of [launch.id, ops.id, support.id, pipDm.id, wrenDm.id, junoDm.id, schedChat.id]) {
    await c.post(`/api/chats/${cid}/read`);
  }

  // --- Capture screenshots ---
  const cookieVal = c.cookie.split("=")[1];
  const makePage = async (withVoiceStub = false): Promise<Page> => {
    const page = await browser!.newPage();
    await page.setViewport(VIEWPORT);
    await page.setCookie({ name: "cc_session", value: cookieVal, url: h.url });
    await page.evaluateOnNewDocument(
      (userId: string, stubVoice: boolean) => {
        try {
          localStorage.removeItem("cc_files_view_v1");
          for (const k of Object.keys(localStorage)) {
            if (k.startsWith("cc:draft:")) localStorage.removeItem(k);
          }
        } catch {}
        if (!stubVoice) return;
        const recs: any[] = [];
        const spoken: any[] = [];
        const voices = [
          { voiceURI: "voice-samantha", name: "Samantha", lang: "en-US", default: true, localService: true },
          { voiceURI: "voice-daniel", name: "Daniel", lang: "en-GB", default: false, localService: true },
        ];
        (window as any).__shotVoice = { recs, spoken };
        (window as any).__shotMicLevel = 0.68;
        class FakeRecognition {
          lang = "en-US";
          continuous = false;
          interimResults = false;
          onstart: any = null;
          onend: any = null;
          onerror: any = null;
          onresult: any = null;
          constructor() {
            recs.push(this);
          }
          start() {
            this.onstart?.();
          }
          stop() {
            this.onend?.();
          }
          abort() {}
        }
        class FakeUtterance {
          text: string;
          lang = "en-US";
          rate = 1;
          voice: any = null;
          onstart: any = null;
          onend: any = null;
          onerror: any = null;
          constructor(txt: string) {
            this.text = txt;
          }
        }
        (window as any).SpeechRecognition = FakeRecognition;
        (window as any).webkitSpeechRecognition = FakeRecognition;
        (window as any).SpeechSynthesisUtterance = FakeUtterance;
        Object.defineProperty(window, "speechSynthesis", {
          configurable: true,
          value: {
            speaking: false,
            pending: false,
            speak(u: any) {
              this.speaking = true;
              spoken.push(u);
            },
            cancel() {
              this.speaking = false;
            },
            getVoices: () => voices,
            addEventListener() {},
            removeEventListener() {},
          },
        });
        try {
          localStorage.setItem(`cc:voice:notice:${userId}`, "1");
          localStorage.setItem(
            `cc:voice:settings:${userId}`,
            JSON.stringify({ recognitionLang: "en-US", voiceUri: "voice-samantha", rate: 1.1, autoRead: false }),
          );
        } catch {}
      },
      me.id,
      withVoiceStub,
    );
    return page;
  };

  const shot = async (
    path: string,
    name: string,
    opts: { prep?: (page: Page) => Promise<void>; voiceStub?: boolean; freeze?: boolean; domOnly?: boolean } = {},
  ) => {
    const page = await makePage(!!opts.voiceStub);
    try {
      await page.goto(h.url + path, { waitUntil: opts.domOnly ? "domcontentloaded" : "networkidle0" });
      await page.waitForSelector(".app-root", { timeout: 10_000 });
      await settle(page);
      if (opts.prep) await opts.prep(page);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.mouse.move(0, 0).catch(() => {});
      await settle(page, !!opts.freeze);
      const outPath = join(OUT, name);
      await page.screenshot({ path: outPath });
      console.log("wrote", outPath);
    } finally {
      await page.close();
    }
  };

  // Existing 8 (refreshed)
  await shot(`/chats/${launch.id}`, "chat.png", {
    prep: async (page) => {
      await page.evaluate(() => {
        const th = document.querySelector(".thread");
        if (th) th.scrollTop = th.scrollHeight;
      });
    },
  });
  await shot(`/chats/${junoDm.id}`, "plan.png");
  await shot("/tasks", "tasks.png");
  await shot("/memory", "memory.png");
  await shot("/needs", "needs.png");
  await shot("/settings/apps", "apps.png", {
    prep: async (page) => {
      if (!composioKey) return;
      await page.waitForSelector(".cat-section .cat-card", { timeout: 10_000 });
      await page.evaluate(() => {
        const sec = document.querySelector(".cat-section");
        if (sec) sec.scrollIntoView({ behavior: "instant", block: "start" });
      });
      // Wait for real app logos proxied from Composio to finish loading
      await page.evaluate(async () => {
        const imgs = [...document.querySelectorAll<HTMLImageElement>(".cat-section .cat-logo img")];
        await Promise.all(
          imgs.map(
            (img) =>
              img.complete
                ? Promise.resolve()
                : new Promise<void>((res) => {
                    const done = () => res();
                    img.addEventListener("load", done, { once: true });
                    img.addEventListener("error", done, { once: true });
                    setTimeout(done, 5000);
                  }),
          ),
        );
      });
      await new Promise((r) => setTimeout(r, 250));
    },
  });
  await shot("/settings/engines", "engines.png");
  await shot("/agents/new", "add-agent.png", {
    prep: async (page) => {
      await page.type('input[placeholder="Kit"]', "Biscuit");
      await page.type('input[placeholder="Sales"]', "Sales");
    },
  });

  // New 6
  await shot(`/pages/${salesPage.id}`, "pages.png");

  await shot("/files", "files.png", {
    prep: async (page) => {
      const [row] = await page.$$("xpath/.//tr[contains(@class,'files-tr') and contains(., 'beta-signups.csv')]");
      if (row) {
        await row.click();
        await page.waitForSelector(".files-detail .files-preview-pre", { timeout: 4000 }).catch(() => {});
      }
    },
  });

  await shot(`/chats/${schedChat.id}`, "schedules.png", {
    prep: async (page) => {
      await page.evaluate(() => {
        const th = document.querySelector(".thread");
        if (th) th.scrollTop = th.scrollHeight;
      });
    },
  });

  await shot(`/agents/${juno.id}`, "mailbox.png", {
    prep: async (page) => {
      const [btn] = await page.$$("xpath/.//button[contains(., 'Connect a mailbox')]");
      if (btn) {
        await btn.click();
        await settle(page);
      }
      const [gmailBtn] = await page.$$("xpath/.//button[contains(., 'Gmail / Google Workspace')]");
      if (gmailBtn) await gmailBtn.click();
      const [nextBtn] = await page.$$("xpath/.//div[contains(@class,'mb-wiz-foot')]//button[normalize-space(.)='Next']");
      if (nextBtn) {
        await nextBtn.click();
        await page.waitForSelector(".mb-guide-shot, .mb-guide-svg", { timeout: 4000 }).catch(() => {});
      }
    },
  });

  await shot(`/chats/${wrenDm.id}`, "voice.png", {
    voiceStub: true,
    freeze: true,
    prep: async (page) => {
      const btn = await page.$('button[aria-label="Voice mode"]');
      if (btn) {
        await btn.click();
        await page.waitForSelector(".vm-sheet.st-listening", { timeout: 4000 });
        await new Promise((r) => setTimeout(r, 1100));
        await page.evaluate(() => {
          const rec = (window as any).__shotVoice.recs.at(-1);
          rec?.onresult?.({
            resultIndex: 0,
            results: [{ isFinal: false, length: 1, 0: { transcript: "Can you read the launch post draft once more?" } }],
          });
        });
        await new Promise((r) => setTimeout(r, 200));
      }
    },
  });

  // Start Wren's fake browser session right before browser.png so it doesn't appear in earlier chat shots
  const brMgr = (h.app as any).browser;
  await brMgr.open(wren.id, ops.id, "https://dashboard.stripe.com/payouts");
  await brMgr.read(wren.id, ops.id, "outline");
  await brMgr.click(wren.id, ops.id, "e1");
  await brMgr.click(wren.id, ops.id, "e2");
  const slot = brMgr.slots?.get(wren.id);
  if (slot) {
    slot.status.state = "browsing";
    slot.status.chatId = ops.id;
    brMgr.emitStatus?.(slot);
  }
  await shot(`/chats/${ops.id}?browser=${encodeURIComponent(wren.id)}`, "browser.png", {
    domOnly: true,
    prep: async (page) => {
      await page.waitForSelector(".browser-panel-col .browser-shell.in-chat", { timeout: 8000 });
      await new Promise((r) => setTimeout(r, 600));
      await page.evaluate(() => {
        const th = document.querySelector(".thread");
        if (th) th.scrollTop = th.scrollHeight;
      });
    },
  });

  // All 14 screenshots written
} finally {
  if (browser) await browser.close();
  await h.close();
}
process.exit(0);
