// SPDX-License-Identifier: AGPL-3.0-only
// Before/after screenshots for stream "library" (desktop 1440x900 @2x and phone 390x844 @3x).
// Screens:
//   files-all, files-list, files-grid, files-filters, files-images, files-empty, chat-info-files,
//   settings-watch-new, settings-watch-list, chat-watch-card
// Usage: npm run build && node tools/shots/library.ts <outDir>
// Must run on both the finished branch and the base commit without throwing on missing features.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { startApp, Client, waitFor } from "../../test/helpers.ts";
import { id } from "../../server/src/crypto.ts";

const outArg = process.argv[2];
if (!outArg) {
  console.error("Usage: node tools/shots/library.ts <outDir>");
  process.exit(1);
}
const OUT = resolve(outArg);
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
mkdirSync(OUT, { recursive: true });

async function waitSettled(page: Page): Promise<void> {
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
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  await new Promise((r) => setTimeout(r, 350));
}

/** Generate crisp demo PNGs on a headless canvas so no binary fixtures are needed in git. */
async function generateImages(browser: Browser): Promise<Record<string, Buffer>> {
  const page = await browser.newPage();
  try {
    const draw = async (w: number, h: number, body: string): Promise<Buffer> => {
      const dataUrl = await page.evaluate(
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
      420,
      `
      const g = ctx.createLinearGradient(0, 0, w, h);
      g.addColorStop(0, "#EEF2FF");
      g.addColorStop(1, "#D8E5FF");
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "#FFFFFF";
      ctx.beginPath(); ctx.roundRect(36, 36, w - 72, h - 72, 24); ctx.fill();
      ctx.fillStyle = "#2F57F5";
      ctx.beginPath(); ctx.roundRect(68, 72, 98, 28, 14); ctx.fill();
      ctx.fillStyle = "#FFFFFF";
      ctx.font = "600 13px system-ui, sans-serif";
      ctx.fillText("Lumen 2.0", 84, 91);
      ctx.fillStyle = "#17181F";
      ctx.font = "700 30px system-ui, sans-serif";
      ctx.fillText("Team chat with AI agents", 68, 150);
      ctx.fillStyle = "#4A4D5C";
      ctx.font = "400 16px system-ui, sans-serif";
      ctx.fillText("Self-hostable, open source, private by default.", 68, 184);
      ["#FF5533", "#1FD69A", "#3C93FF", "#FFC814"].forEach((col, i) => {
        ctx.fillStyle = col;
        ctx.beginPath(); ctx.roundRect(68 + i * 74, 224, 56, 56, 18); ctx.fill();
        ctx.fillStyle = "#17181F";
        ctx.beginPath(); ctx.arc(68 + i * 74 + 20, 248, 3.5, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.arc(68 + i * 74 + 36, 248, 3.5, 0, Math.PI * 2); ctx.fill();
      });
      ctx.fillStyle = "#17181F";
      ctx.beginPath(); ctx.roundRect(68, 306, 148, 40, 20); ctx.fill();
      ctx.fillStyle = "#FFFFFF";
      ctx.font = "600 15px system-ui, sans-serif";
      ctx.fillText("Get started", 102, 331);
      `,
    );

    const pricing = await draw(
      640,
      420,
      `
      ctx.fillStyle = "#F4F5F8";
      ctx.fillRect(0, 0, w, h);
      const card = (x, label, price, col) => {
        ctx.fillStyle = "#FFFFFF";
        ctx.beginPath(); ctx.roundRect(x, 42, 264, 336, 22); ctx.fill();
        ctx.fillStyle = col;
        ctx.beginPath(); ctx.roundRect(x + 24, 68, 86, 24, 12); ctx.fill();
        ctx.fillStyle = "#FFFFFF";
        ctx.font = "600 12px system-ui, sans-serif";
        ctx.fillText(label, x + 36, 84);
        ctx.fillStyle = "#17181F";
        ctx.font = "700 36px system-ui, sans-serif";
        ctx.fillText(price, x + 24, 146);
        ctx.fillStyle = "#6E7183";
        ctx.font = "400 14px system-ui, sans-serif";
        ctx.fillText("per workspace / month", x + 24, 174);
        ["Unlimited chats", "EU hosted servers", "Daily backups"].forEach((line, idx) => {
          ctx.fillStyle = "#178A4C";
          ctx.beginPath(); ctx.arc(x + 32, 222 + idx * 36, 6, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = "#17181F";
          ctx.font = "500 15px system-ui, sans-serif";
          ctx.fillText(line, x + 48, 227 + idx * 36);
        });
      };
      card(44, "Hosted", "29 EUR", "#2F57F5");
      card(332, "Plus", "79 EUR", "#178A4C");
      `,
    );

    const chart = await draw(
      640,
      420,
      `
      ctx.fillStyle = "#FFFFFF";
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "#17181F";
      ctx.font = "700 22px system-ui, sans-serif";
      ctx.fillText("Beta signups by day", 38, 56);
      ctx.fillStyle = "#6E7183";
      ctx.font = "400 14px system-ui, sans-serif";
      ctx.fillText("Last 7 days before Tuesday launch", 38, 80);
      const bars = [["Mon", 42, "#9DB2FF"], ["Tue", 58, "#8AA4FF"], ["Wed", 74, "#6C8DFF"], ["Thu", 68, "#6C8DFF"], ["Fri", 96, "#2F57F5"], ["Sat", 82, "#4B6EF7"], ["Sun", 118, "#178A4C"]];
      bars.forEach(([d, v, col], i) => {
        const bx = 48 + i * 80;
        const bh = Math.round((v / 130) * 230);
        const by = 340 - bh;
        ctx.fillStyle = col;
        ctx.beginPath(); ctx.roundRect(bx, by, 48, bh, 12); ctx.fill();
        ctx.fillStyle = "#17181F";
        ctx.font = "600 13px system-ui, sans-serif";
        ctx.fillText(String(v), bx + 12, by - 10);
        ctx.fillStyle = "#6E7183";
        ctx.font = "500 13px system-ui, sans-serif";
        ctx.fillText(d, bx + 10, 368);
      });
      `,
    );

    const mobile = await draw(
      640,
      420,
      `
      const g = ctx.createLinearGradient(0, 0, w, h);
      g.addColorStop(0, "#FFF4EC");
      g.addColorStop(1, "#FDE4D2");
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "#17181F";
      ctx.beginPath(); ctx.roundRect(210, 26, 220, 368, 34); ctx.fill();
      ctx.fillStyle = "#FFFFFF";
      ctx.beginPath(); ctx.roundRect(222, 42, 196, 336, 24); ctx.fill();
      ctx.fillStyle = "#2F57F5";
      ctx.beginPath(); ctx.roundRect(240, 82, 160, 44, 14); ctx.fill();
      ctx.fillStyle = "#F0F2F7";
      ctx.beginPath(); ctx.roundRect(240, 140, 140, 56, 14); ctx.fill();
      ctx.fillStyle = "#E8F6EE";
      ctx.beginPath(); ctx.roundRect(256, 210, 144, 52, 14); ctx.fill();
      ctx.fillStyle = "#F4F5F8";
      ctx.beginPath(); ctx.roundRect(240, 320, 160, 34, 17); ctx.fill();
      `,
    );

    const flow = await draw(
      640,
      420,
      `
      ctx.fillStyle = "#F6F7FA";
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "#17181F";
      ctx.font = "700 20px system-ui, sans-serif";
      ctx.fillText("Support triage flow", 40, 56);
      const box = (x, y, bw, bh, title, bg, fg) => {
        ctx.fillStyle = bg;
        ctx.beginPath(); ctx.roundRect(x, y, bw, bh, 16); ctx.fill();
        ctx.fillStyle = fg;
        ctx.font = "600 15px system-ui, sans-serif";
        ctx.fillText(title, x + 20, y + 40);
      };
      box(44, 110, 160, 68, "New ticket", "#FFFFFF", "#17181F");
      box(240, 110, 160, 68, "Juno triage", "#2F57F5", "#FFFFFF");
      box(436, 70, 160, 68, "Auto reply", "#178A4C", "#FFFFFF");
      box(436, 168, 160, 68, "Needs Maya", "#FFB020", "#17181F");
      ctx.strokeStyle = "#9BA1B4";
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(204, 144); ctx.lineTo(240, 144); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(400, 134); ctx.lineTo(436, 104); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(400, 154); ctx.lineTo(436, 202); ctx.stroke();
      box(44, 276, 552, 92, "Median first response: 4 minutes", "#FFFFFF", "#4A4D5C");
      `,
    );

    const banner = await draw(
      640,
      420,
      `
      const g = ctx.createLinearGradient(0, 0, w, h);
      g.addColorStop(0, "#E7F8F0");
      g.addColorStop(1, "#D2F2E2");
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "#17181F";
      ctx.font = "700 34px system-ui, sans-serif";
      ctx.fillText("Lumen Changelog", 60, 160);
      ctx.fillStyle = "#178A4C";
      ctx.font = "600 20px system-ui, sans-serif";
      ctx.fillText("November release highlights", 60, 202);
      ctx.fillStyle = "#FFFFFF";
      ctx.beginPath(); ctx.roundRect(60, 240, 520, 110, 20); ctx.fill();
      ctx.fillStyle = "#4A4D5C";
      ctx.font = "500 16px system-ui, sans-serif";
      ctx.fillText("Files library, page watches, and faster search.", 88, 302);
      `,
    );

    return { hero, pricing, chart, mobile, flow, banner };
  } finally {
    await page.close();
  }
}

const h = await startApp({ approvalTtlMs: 10 * 60_000 });
try {
  h.app.triggers.stop();
} catch {}
const tmpDir = mkdtempSync(join(tmpdir(), "cc-shots-library-"));
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });

try {
  const c = new Client(h.url);
  await c.post("/api/setup", { workspace: "Lumen", name: "Maya", email: "maya@lumen.test", password: "screenshots only" });
  await c.post("/api/login", { email: "maya@lumen.test", password: "screenshots only" });
  try {
    await c.patch("/api/me", { tz: "Europe/Dublin" });
  } catch {}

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
  const support = (await c.post("/api/chats", { name: "Support", agents: [juno.id, milo.id] })).json.chat;
  const pipDm = (await c.post("/api/chats", { dmAgent: pip.id })).json.chat;

  const me = (await c.get("/api/me")).json.user;
  const nowTs = Date.now();
  const baseDay = new Date(nowTs);
  baseDay.setHours(9, 10, 0, 0);
  const prevMonth = new Date(baseDay.getFullYear(), baseDay.getMonth() - 1, 18, 14, 20, 0, 0).getTime();
  let clock = baseDay.getTime();

  const U = { type: "user" as const, id: me.id };
  const A = (a: any) => ({ type: "agent" as const, id: a.id });

  const insertMsg = (chatId: string, who: { type: "user" | "agent"; id: string }, body: string, ts?: number, meta: Record<string, any> = {}) => {
    const t = ts ?? (clock += 2 * 60_000);
    const mid = id("m_");
    h.app.db
      .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?, 'text', ?, ?, ?)")
      .run(mid, chatId, who.type, who.id, body, JSON.stringify(meta), t);
    return { id: mid, ts: t };
  };

  // Seed realistic conversation messages
  insertMsg(launch.id, U, "@all launch is Tuesday. Let's drop the final assets and checklists here.", clock);
  insertMsg(launch.id, A(wren), "Release notes and landing page copy are ready for a final read.");
  insertMsg(launch.id, A(milo), "Signup fix is merged and tested. Ready for the release cut.");
  insertMsg(support.id, U, "Sharing the updated support triage diagram and export from last week.");
  insertMsg(support.id, A(juno), "Got it. Two new sign-in tickets came in this morning, both resolved.");
  h.app.db.prepare("UPDATE chats SET created_at = ?").run(prevMonth - 2 * 86400_000);

  // Generate 6 crisp images + 4 non-image files (PDF, CSV, ZIP, Markdown) = 10 files across Launch and Support
  const imgs = await generateImages(browser);
  const pdfBuf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n" + " ".repeat(24000));
  const csvBuf = Buffer.from("day,signups,activated,plan\nMon,42,31,Hosted\nTue,58,44,Hosted\nWed,74,59,Plus\nThu,68,52,Hosted\nFri,96,78,Plus\n" + "Sat,82,66,Hosted\nSun,118,95,Plus\n".repeat(120));
  const zipBuf = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(18500, 0x20)]);
  const mdBuf = Buffer.from("# Launch Checklist\n\n- Confirm DNS records and TLS certificate\n- Verify billing webhooks\n- Publish changelog and X thread\n- Monitor status page and support inbox\n".repeat(18));

  const uploadAndAttach = async (
    chatId: string,
    who: { type: "user" | "agent"; id: string },
    fileName: string,
    mime: string,
    buf: Buffer,
    body: string,
    ts: number,
  ) => {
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
    if (!r.ok) return;
    const f = ((await r.json()) as any).file;
    if (!f) return;
    const msg = insertMsg(chatId, who, body, ts, {
      files: [{ id: f.id, name: f.name, mime: f.mime, size: f.size, isImage: !!f.isImage }],
    });
    h.app.db
      .prepare("UPDATE files SET message_id = ?, uploader_type = ?, uploader_id = ?, created_at = ? WHERE id = ?")
      .run(msg.id, who.type, who.id, ts, f.id);
  };

  try {
    // Current month (5 files: 3 images + PDF + CSV) -> 1 full 3-col image row + document rows visible together
    await uploadAndAttach(launch.id, U, "launch-hero-v3.png", "image/png", imgs.hero, "Updated hero banner for the homepage.", baseDay.getTime() + 10 * 60_000);
    await uploadAndAttach(launch.id, U, "pricing-cards.png", "image/png", imgs.pricing, "New pricing card layout with Hosted and Plus.", baseDay.getTime() + 14 * 60_000);
    await uploadAndAttach(launch.id, A(pip), "beta-signups-chart.png", "image/png", imgs.chart, "Here is the 7-day beta signup trend before launch.", baseDay.getTime() + 18 * 60_000);
    await uploadAndAttach(launch.id, U, "launch-press-brief.pdf", "application/pdf", pdfBuf, "Final press brief PDF for reviewers.", baseDay.getTime() + 22 * 60_000);
    await uploadAndAttach(launch.id, A(pip), "beta-signups.csv", "text/csv", csvBuf, "Raw signup counts exported as CSV.", baseDay.getTime() + 26 * 60_000);

    // Previous month (5 files: 3 images + Markdown + ZIP) -> 2 full 3-col image rows across 2 months
    await uploadAndAttach(support.id, A(juno), "support-triage-flow.png", "image/png", imgs.flow, "Updated support triage flow for launch week.", prevMonth + 8 * 60_000);
    await uploadAndAttach(launch.id, U, "mobile-preview.png", "image/png", imgs.mobile, "Phone chat layout check from last month.", prevMonth + 14 * 60_000);
    await uploadAndAttach(support.id, A(wren), "changelog-banner.png", "image/png", imgs.banner, "Header artwork for the release changelog.", prevMonth + 20 * 60_000);
    await uploadAndAttach(launch.id, A(wren), "launch-checklist.md", "text/markdown", mdBuf, "Shared launch checklist in Markdown.", prevMonth + 26 * 60_000);
    await uploadAndAttach(support.id, A(milo), "press-kit-assets.zip", "application/zip", zipBuf, "Bundled logo and screenshot archive.", prevMonth + 32 * 60_000);
  } catch {}

  // Seed chat-watch-card in Pip's DM using real schedule_create with watch (degrades gracefully on base commit)
  let hasWatchCard = false;
  let hasWatchTriggers = false;
  let pipWatchId = "";
  try {
    const ask = (
      await c.post(`/api/chats/${pipDm.id}/messages`, {
        body: `!tool schedule_create ${JSON.stringify({
          name: "Competitor pricing",
          prompt: "Tell me what changed in one short message.",
          watch: { url: "https://acme-cloud.example/pricing", every: "1h", ignoreNumbers: false },
        })}`,
      })
    ).json.message;
    await waitFor(
      async () => (await c.get(`/api/chats/${pipDm.id}/messages`)).json.messages.some((m: any) => m.authorType === "agent" && m.kind === "text" && m.ts > ask.ts),
      "pip watch reply",
      15_000,
    );
    const dmMsgs = (await c.get(`/api/chats/${pipDm.id}/messages`)).json.messages;
    const card = dmMsgs.find((m: any) => m.kind === "schedule" && m.meta?.watch?.url);
    h.app.db.prepare("DELETE FROM messages WHERE chat_id = ? AND kind = 'text'").run(pipDm.id);
    const q = insertMsg(pipDm.id, U, "Watch acme-cloud.example/pricing every hour and tell me when the plans change.", baseDay.getTime() + 40 * 60_000);
    if (card) {
      hasWatchCard = true;
      pipWatchId = card.meta?.triggerId ?? "";
      const twoHoursAgo = Date.now() - 2 * 3600_000;
      const tenMinAgo = Date.now() - 10 * 60_000;
      try {
        h.app.db
          .prepare("UPDATE triggers SET watch_state = ? WHERE id = ?")
          .run(JSON.stringify({ lastHash: "demo1", lastText: "Pricing", lastCheckedAt: tenMinAgo, lastChangedAt: twoHoursAgo, lastError: "" }), pipWatchId);
      } catch {}
      const updatedMeta = {
        ...card.meta,
        watch: { ...card.meta.watch, lastCheckedAt: tenMinAgo, lastChangedAt: twoHoursAgo, lastError: "" },
      };
      h.app.db.prepare("UPDATE messages SET ts = ?, meta = ? WHERE id = ?").run(q.ts + 20_000, JSON.stringify(updatedMeta), card.id);
      insertMsg(
        pipDm.id,
        A(pip),
        "Heads up: **acme-cloud.example/pricing** changed just now:\n\n- **Team plan** increased from 49 EUR to 59 EUR/month\n- Added a new **EU hosting add-on** under security\n\nWant me to update our comparison table in team memory?",
        q.ts + 125 * 60_000,
      );
      try {
        h.app.db
          .prepare("INSERT INTO trigger_runs(id, trigger_id, status, summary, payload, delivery_id, error, ts) VALUES(?,?,?,?,?,?,?,?)")
          .run(id("run_"), pipWatchId, "delivered", "acme-cloud.example changed (+2 / -1 lines)", "{}", "", "", twoHoursAgo);
        h.app.db
          .prepare("INSERT INTO trigger_runs(id, trigger_id, status, summary, payload, delivery_id, error, ts) VALUES(?,?,?,?,?,?,?,?)")
          .run(id("run_"), pipWatchId, "unchanged", "No change (acme-cloud.example)", "{}", "", "", tenMinAgo);
      } catch {}
    } else {
      insertMsg(pipDm.id, A(pip), "I cannot watch web pages directly yet. Ask a builder to add a webhook or schedule in Settings.", q.ts + 40_000);
    }
  } catch {
    const q = insertMsg(pipDm.id, U, "Watch acme-cloud.example/pricing every hour and tell me when the plans change.", baseDay.getTime() + 40 * 60_000);
    insertMsg(pipDm.id, A(pip), "I cannot watch web pages directly yet. Ask a builder to add a webhook or schedule in Settings.", q.ts + 40_000);
  }

  // Seed triggers for settings-watch-list: 2 watches (1 Changed 2 hours ago, 1 Paused with error) + 1 time schedule
  try {
    // 1. Time schedule
    await c.post("/api/triggers", {
      kind: "schedule",
      name: "Morning launch brief",
      schedule: "0 8 * * 1-5",
      tz: "Europe/Dublin",
      chatId: launch.id,
      agentId: wren.id,
      prompt: "Post a short morning brief of open launch blockers.",
    });

    // 2. Second watch (paused with an error) — first watch is pipWatchId if already created, else create it
    if (!pipWatchId) {
      const w1 = await c.post("/api/triggers", {
        kind: "schedule",
        name: "Competitor pricing",
        chatId: pipDm.id,
        agentId: pip.id,
        prompt: "Tell me what changed in one short message.",
        watch: { url: "https://acme-cloud.example/pricing", every: "1h" },
      });
      if (w1.status === 200 && w1.json?.trigger?.watch?.url) {
        pipWatchId = w1.json.trigger.id;
        const twoHoursAgo = Date.now() - 2 * 3600_000;
        const tenMinAgo = Date.now() - 10 * 60_000;
        h.app.db
          .prepare("UPDATE triggers SET watch_state = ? WHERE id = ?")
          .run(JSON.stringify({ lastHash: "demo1", lastText: "Pricing", lastCheckedAt: tenMinAgo, lastChangedAt: twoHoursAgo, lastError: "" }), pipWatchId);
      }
    }

    const w2 = await c.post("/api/triggers", {
      kind: "schedule",
      name: "Status page outages",
      chatId: support.id,
      agentId: juno.id,
      prompt: "Alert the support chat if an incident opens.",
      watch: { url: "https://status.vendor.example/incidents", every: "15m", after: "Active incidents" },
    });
    if (w2.status === 200 && w2.json?.trigger?.watch?.url) {
      hasWatchTriggers = true;
      const w2Id = w2.json.trigger.id;
      const thirtyMinAgo = Date.now() - 30 * 60_000;
      h.app.db
        .prepare("UPDATE triggers SET enabled = 0, paused_reason = 'failures', fail_streak = 5, watch_state = ? WHERE id = ?")
        .run(JSON.stringify({ lastHash: "", lastText: "", lastCheckedAt: thirtyMinAgo, lastChangedAt: 0, lastError: "HTTP 503" }), w2Id);
    }
  } catch {}

  // Ensure a small unused temp file exists only if needed; clean up at end
  writeFileSync(join(tmpDir, "ready.txt"), "ok");

  const cookieVal = c.cookie.split("=")[1];
  const takePair = async (
    name: string,
    path: string,
    prep?: (page: Page, phone: boolean) => Promise<boolean>,
  ) => {
    for (const [suffix, vp] of [
      ["", { width: 1440, height: 900, deviceScaleFactor: 2, isMobile: false, hasTouch: false }],
      [".phone", { width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true }],
    ] as const) {
      const page = await browser.newPage();
      try {
        await page.evaluateOnNewDocument(() => {
          try {
            localStorage.removeItem("cc_files_view_v1");
          } catch {}
        });
        await page.setViewport(vp);
        await page.setCookie({ name: "cc_session", value: cookieVal, url: h.url });
        await page.goto(h.url + path, { waitUntil: "networkidle0" });
        await waitSettled(page);
        let ran = false;
        if (prep) {
          try {
            ran = await prep(page, suffix === ".phone");
          } catch {}
          await waitSettled(page);
        }
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await page.mouse.move(0, 0).catch(() => {});
        await waitSettled(page);
        const file = join(OUT, `${name}${suffix}.png`);
        await page.screenshot({ path: file });
        console.log(`${name}${suffix}.png: new-feature=${ran ? "yes" : "no"} (${file})`);
      } finally {
        await page.close();
      }
    }
  };

  // 1. files-all: Files screen default view (Drive layout with Suggested + List on desktop)
  await takePair("files-all", "/files", async (page) => {
    return Boolean(await page.$(".files-shell"));
  });

  // 2. files-list: List view with a row selected and the details pane (desktop) / sheet (phone) open
  await takePair("files-list", "/files", async (page, phone) => {
    if (!(await page.$(".files-shell"))) return false;
    const sel = phone
      ? "xpath/.//div[contains(@class,'files-phone-row') and contains(., 'beta-signups.csv')]"
      : "xpath/.//tr[contains(@class,'files-tr') and contains(., 'beta-signups.csv')]";
    const [row] = await page.$$(sel);
    if (!row) return false;
    await row.click();
    await page.waitForSelector(".files-detail", { timeout: 4000 });
    await page.waitForSelector(".files-detail .files-preview-pre", { timeout: 4000 }).catch(() => {});
    await waitSettled(page);
    return true;
  });

  // 3. files-grid: Grid view with cards
  await takePair("files-grid", "/files", async (page) => {
    if (!(await page.$(".files-shell"))) return false;
    const gridBtn = await page.$('button[aria-label="Grid view"]');
    if (!gridBtn) return false;
    await gridBtn.click();
    await page.waitForSelector(".files-grid .files-card", { timeout: 4000 });
    await waitSettled(page);
    return true;
  });

  // 4. files-filters: Type dropdown open with one filter active (Chat: Launch)
  await takePair("files-filters", "/files", async (page) => {
    if (!(await page.$(".files-shell"))) return false;
    const [chatBtn] = await page.$$("xpath/.//button[contains(@class,'files-fchip-btn') and contains(., 'Chat')]");
    if (!chatBtn) return false;
    await chatBtn.click();
    await page.waitForSelector(".files-popover", { timeout: 3000 });
    const [launchOpt] = await page.$$("xpath/.//div[contains(@class,'files-popover')]//button[contains(., 'Launch')]");
    if (!launchOpt) return false;
    await launchOpt.click();
    await new Promise((r) => setTimeout(r, 250));
    const [typeBtn] = await page.$$("xpath/.//button[contains(@class,'files-fchip-btn') and contains(., 'Type')]");
    if (!typeBtn) return false;
    await typeBtn.click();
    await page.waitForSelector(".files-popover", { timeout: 3000 });
    await waitSettled(page);
    return true;
  });

  // 5. files-images: Files screen with Images filter active
  await takePair("files-images", "/files", async (page, phone) => {
    if (await page.$(".files-shell")) {
      if (!phone) {
        const [imgNav] = await page.$$("xpath/.//nav[contains(@class,'files-nav')]//button[contains(., 'Images')]");
        if (imgNav) {
          await imgNav.click();
          await new Promise((r) => setTimeout(r, 300));
          await waitSettled(page);
          return true;
        }
      }
      const [typeBtn] = await page.$$("xpath/.//button[contains(@class,'files-fchip-btn') and contains(., 'Type')]");
      if (typeBtn) {
        await typeBtn.click();
        await page.waitForSelector(".files-popover", { timeout: 3000 });
        const [imgOpt] = await page.$$("xpath/.//div[contains(@class,'files-popover')]//button[contains(., 'Images')]");
        if (imgOpt) {
          await imgOpt.click();
          await new Promise((r) => setTimeout(r, 300));
          await waitSettled(page);
          return true;
        }
      }
      return false;
    }
    // Base commit fallback
    const [imgChip] = await page.$$("xpath/.//button[contains(@class,'files-chip') and normalize-space(.)='Images']");
    if (imgChip) {
      await imgChip.click();
      await new Promise((r) => setTimeout(r, 300));
      await waitSettled(page);
    }
    return false;
  });

  // 6. files-empty: Files screen for a search with no results
  await takePair("files-empty", "/files", async (page) => {
    const isNew = Boolean(await page.$(".files-shell"));
    const searchInput = await page.$('input[aria-label="Search files"]');
    if (searchInput) {
      await searchInput.click();
      await searchInput.type("quarterly-video");
      await new Promise((r) => setTimeout(r, 450));
      await waitSettled(page);
      return isNew;
    }
    return false;
  });

  // 4. chat-info-files: Chat info panel showing the Files row
  await takePair("chat-info-files", `/chats/${launch.id}?info=1`, async (page) => {
    const hasRow = await page.evaluate(() => {
      const row = [...document.querySelectorAll(".drawer-p .it")].find((el) => el.textContent?.trim() === "Files");
      if (row) {
        row.scrollIntoView({ block: "center" });
        return true;
      }
      return false;
    });
    return hasRow;
  });

  // 5. settings-watch-new: New trigger modal with "When a page changes" chosen and filled in
  await takePair("settings-watch-new", "/settings/triggers", async (page) => {
    const [newBtn] = await page.$$("xpath/.//button[contains(., 'New trigger')]");
    if (!newBtn) return false;
    await newBtn.click();
    await page.waitForSelector(".modal", { timeout: 5000 });
    await new Promise((r) => setTimeout(r, 150));

    const [watchSeg] = await page.$$("xpath/.//div[contains(@class,'modal')]//span[@role='radio' and contains(., 'When a page changes')]");
    if (!watchSeg) {
      // Base commit fallback: select Schedule and fill basic fields
      const [schedSeg] = await page.$$("xpath/.//div[contains(@class,'modal')]//span[@role='radio' and contains(., 'Schedule')]");
      if (schedSeg) await schedSeg.click();
      const nameIn = await page.$('.modal input[type="text"]');
      if (nameIn) await nameIn.type("Status page monitor");
      return false;
    }

    await watchSeg.click();
    await new Promise((r) => setTimeout(r, 150));

    const urlInput = await page.$('.modal input[aria-label="Web address"]');
    if (urlInput) await urlInput.type("https://acme-cloud.example/changelog");

    const nameInput = await page.$('.modal input[placeholder="Pricing page"]');
    if (nameInput) await nameInput.type("Competitor changelog");

    const everySel = await page.$('.modal select[aria-label="How often"]');
    if (everySel) await everySel.select("1h");

    const afterInput = await page.$('.modal input[aria-label="Only watch the part after"]');
    if (afterInput) await afterInput.type("Latest releases");

    const selects = await page.$$(".modal select");
    // Select Launch chat and Pip agent
    for (const sel of selects) {
      const opts = await sel.evaluate((el) => [...(el as HTMLSelectElement).options].map((o) => o.value));
      if (opts.includes(launch.id)) {
        await sel.select(launch.id);
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    const selectsAfter = await page.$$(".modal select");
    for (const sel of selectsAfter) {
      const opts = await sel.evaluate((el) => [...(el as HTMLSelectElement).options].map((o) => o.value));
      if (opts.includes(pip.id)) {
        await sel.select(pip.id);
      }
    }

    const promptTa = await page.$(".modal textarea");
    if (promptTa) await promptTa.type("Tell me what changed in one short message.");
    await page.evaluate(() => {
      const body = document.querySelector(".modal-b");
      if (body) body.scrollTop = 0;
    });
    return true;
  });

  // 6. settings-watch-list: Trigger list with 2 watches (1 Changed 2h ago, 1 Paused with error) + 1 time schedule
  await takePair("settings-watch-list", "/settings/triggers", async () => hasWatchTriggers);

  // 7. chat-watch-card: Chat where agent created a watch (card visible) + later message reporting a change
  await takePair("chat-watch-card", `/chats/${pipDm.id}`, async (page) => {
    await page.evaluate(() => {
      const scroller = document.querySelector(".msgs");
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
    });
    return hasWatchCard;
  });
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
  await browser.close();
  await h.close();
}
process.exit(0);
