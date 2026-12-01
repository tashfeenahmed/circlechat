// SPDX-License-Identifier: AGPL-3.0-only
// Before/after screenshots for the files stream features:
//   files-composer, files-thread, files-lightbox, files-drop, agent-picture, agent-picture-chat
// Usage: npm run build && node tools/shots/files.ts <outDir>
// Must run on both the new branch and the base commit without throwing on missing features.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { startApp, Client, waitFor } from "../../test/helpers.ts";
import { id } from "../../server/src/crypto.ts";

const outArg = process.argv[2];
if (!outArg) {
  console.error("Usage: node tools/shots/files.ts <outDir>");
  process.exit(1);
}
const OUT = resolve(outArg);
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
mkdirSync(OUT, { recursive: true });

async function settle(page: Page) {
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
  await new Promise((r) => setTimeout(r, 350));
}

/** Generate crisp demo PNGs inside a headless page canvas (no binary fixtures in git). */
async function generateDemoAssets(browser: Browser, dir: string): Promise<{
  heroPath: string;
  cardPath: string;
  chartPath: string;
  avatarPath: string;
  pdfPath: string;
  pressKitPath: string;
  heroBuf: Buffer;
  cardBuf: Buffer;
  chartBuf: Buffer;
  avatarBuf: Buffer;
}> {
  const page = await browser.newPage();
  try {
    const draw = async (w: number, h: number, fn: string): Promise<Buffer> => {
      const dataUrl = await page.evaluate(
        (width, height, body) => {
          const c = document.createElement("canvas");
          c.width = width;
          c.height = height;
          const ctx = c.getContext("2d")!;
          new Function("ctx", "w", "h", body)(ctx, width, height);
          return c.toDataURL("image/png");
        },
        w,
        h,
        fn,
      );
      return Buffer.from(dataUrl.replace(/^data:image\/png;base64,/, ""), "base64");
    };

    // 1. Launch hero banner mockup
    const heroBuf = await draw(
      640,
      400,
      `
      const g = ctx.createLinearGradient(0, 0, w, h);
      g.addColorStop(0, "#EEF2FF");
      g.addColorStop(1, "#DCE7FF");
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "#FFFFFF";
      ctx.beginPath(); ctx.roundRect(36, 36, w - 72, h - 72, 24); ctx.fill();
      ctx.fillStyle = "#2F57F5";
      ctx.beginPath(); ctx.roundRect(68, 72, 92, 28, 14); ctx.fill();
      ctx.fillStyle = "#FFFFFF";
      ctx.font = "600 13px system-ui, sans-serif";
      ctx.fillText("Lumen 2.0", 84, 91);
      ctx.fillStyle = "#17181F";
      ctx.font = "700 32px system-ui, sans-serif";
      ctx.fillText("Team chat with AI agents", 68, 148);
      ctx.fillStyle = "#4A4D5C";
      ctx.font = "400 17px system-ui, sans-serif";
      ctx.fillText("Self-hostable, open source, and private by default.", 68, 184);
      const cols = ["#FF5533", "#1FD69A", "#3C93FF", "#FFC814"];
      cols.forEach((c, i) => {
        ctx.fillStyle = c;
        ctx.beginPath(); ctx.roundRect(68 + i * 74, 226, 56, 56, 18); ctx.fill();
        ctx.fillStyle = "#17181F";
        ctx.beginPath(); ctx.arc(68 + i * 74 + 20, 250, 3.5, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.arc(68 + i * 74 + 36, 250, 3.5, 0, Math.PI * 2); ctx.fill();
      });
      ctx.fillStyle = "#17181F";
      ctx.beginPath(); ctx.roundRect(68, 304, 152, 40, 20); ctx.fill();
      ctx.fillStyle = "#FFFFFF";
      ctx.font = "600 15px system-ui, sans-serif";
      ctx.fillText("Get started", 104, 329);
      `,
    );

    // 2. Pricing card screenshot mockup
    const cardBuf = await draw(
      640,
      400,
      `
      ctx.fillStyle = "#F4F5F8";
      ctx.fillRect(0, 0, w, h);
      const drawCard = (x, title, price, accent) => {
        ctx.fillStyle = "#FFFFFF";
        ctx.beginPath(); ctx.roundRect(x, 42, 264, 316, 22); ctx.fill();
        ctx.fillStyle = accent;
        ctx.beginPath(); ctx.roundRect(x + 24, 68, 86, 24, 12); ctx.fill();
        ctx.fillStyle = "#FFFFFF";
        ctx.font = "600 12px system-ui, sans-serif";
        ctx.fillText(title, x + 36, 84);
        ctx.fillStyle = "#17181F";
        ctx.font = "700 36px system-ui, sans-serif";
        ctx.fillText(price, x + 24, 142);
        ctx.fillStyle = "#6E7183";
        ctx.font = "400 14px system-ui, sans-serif";
        ctx.fillText("per workspace / month", x + 24, 168);
        ["Unlimited chats", "EU hosted servers", "Daily backups"].forEach((line, idx) => {
          ctx.fillStyle = "#178A4C";
          ctx.beginPath(); ctx.arc(x + 32, 212 + idx * 34, 6, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = "#17181F";
          ctx.font = "500 15px system-ui, sans-serif";
          ctx.fillText(line, x + 48, 217 + idx * 34);
        });
      };
      drawCard(44, "Hosted", "29 EUR", "#2F57F5");
      drawCard(332, "Plus", "79 EUR", "#178A4C");
      `,
    );

    // 3. Pip's signup bar chart (attached via chat_attach)
    const chartBuf = await draw(
      640,
      380,
      `
      ctx.fillStyle = "#FFFFFF";
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "#17181F";
      ctx.font = "700 22px system-ui, sans-serif";
      ctx.fillText("Beta signups by day", 36, 52);
      ctx.fillStyle = "#6E7183";
      ctx.font = "400 14px system-ui, sans-serif";
      ctx.fillText("Last 7 days before Tuesday launch", 36, 76);
      const bars = [
        ["Mon", 42, "#9DB2FF"],
        ["Tue", 58, "#9DB2FF"],
        ["Wed", 64, "#9DB2FF"],
        ["Thu", 81, "#3C93FF"],
        ["Fri", 96, "#3C93FF"],
        ["Sat", 112, "#2F57F5"],
        ["Sun", 138, "#1FD69A"],
      ];
      ctx.strokeStyle = "#ECEEF2";
      ctx.lineWidth = 1.5;
      for (let y = 120; y <= 310; y += 47.5) {
        ctx.beginPath(); ctx.moveTo(36, y); ctx.lineTo(604, y); ctx.stroke();
      }
      bars.forEach(([label, val, col], i) => {
        const bw = 54;
        const gap = 24;
        const x = 54 + i * (bw + gap);
        const bh = Math.round((val / 150) * 185);
        const y = 310 - bh;
        ctx.fillStyle = col;
        ctx.beginPath(); ctx.roundRect(x, y, bw, bh, [10, 10, 4, 4]); ctx.fill();
        ctx.fillStyle = "#17181F";
        ctx.font = "600 13px system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.fillText(String(val), x + bw / 2, y - 8);
        ctx.fillStyle = "#6E7183";
        ctx.font = "500 13px system-ui, sans-serif";
        ctx.fillText(label, x + bw / 2, 336);
      });
      `,
    );

    // 4. Custom picture for Wren (warm botanical emblem portrait, 256x256)
    const avatarBuf = await draw(
      256,
      256,
      `
      const g = ctx.createLinearGradient(0, 0, w, h);
      g.addColorStop(0, "#FF9433");
      g.addColorStop(1, "#FF5533");
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "rgba(255,255,255,0.18)";
      ctx.beginPath(); ctx.arc(204, 52, 64, 0, Math.PI * 2); ctx.fill();
      ctx.beginPath(); ctx.arc(46, 214, 54, 0, Math.PI * 2); ctx.fill();
      // Stylized bird / quill emblem for Wren the Writer
      ctx.fillStyle = "#FFF8EB";
      ctx.beginPath(); ctx.arc(128, 128, 72, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = "#17181F";
      ctx.beginPath();
      ctx.moveTo(86, 166);
      ctx.quadraticCurveTo(106, 94, 174, 84);
      ctx.quadraticCurveTo(156, 148, 104, 162);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = "#FFF8EB";
      ctx.lineWidth = 5;
      ctx.lineCap = "round";
      ctx.beginPath(); ctx.moveTo(96, 160); ctx.quadraticCurveTo(126, 128, 162, 96); ctx.stroke();
      `,
    );

    const heroPath = join(dir, "launch-hero.png");
    const cardPath = join(dir, "pricing-cards.png");
    const chartPath = join(dir, "beta-signups.png");
    const avatarPath = join(dir, "wren-avatar.png");
    const pdfPath = join(dir, "launch-brief.pdf");
    const pressKitPath = join(dir, "press-kit.pdf");

    writeFileSync(heroPath, heroBuf);
    writeFileSync(cardPath, cardBuf);
    writeFileSync(chartPath, chartBuf);
    writeFileSync(avatarPath, avatarBuf);
    writeFileSync(pdfPath, "%PDF-1.7\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n" + " ".repeat(48_000));
    writeFileSync(pressKitPath, "%PDF-1.7\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n" + " ".repeat(92_000));

    return { heroPath, cardPath, chartPath, avatarPath, pdfPath, pressKitPath, heroBuf, cardBuf, chartBuf, avatarBuf };
  } finally {
    await page.close();
  }
}

const h = await startApp({ approvalTtlMs: 10 * 60_000 });
const tmpAssets = mkdtempSync(join(tmpdir(), "cc-shots-files-"));
let browser: Browser | undefined;

try {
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
  const mkAgent = async (name: string, roleTitle: string, style: string, colour: string) =>
    (await maya.post("/api/agents", { name, handle: name.toLowerCase(), roleTitle, style, colour, engine: "mock", sandbox: "local", autonomy: "act" })).json.agent;
  const wren = await mkAgent("Wren", "Writer", "leafy", "butter");
  const milo = await mkAgent("Milo", "Engineer", "classic", "sky");
  const pip = await mkAgent("Pip", "Research", "twin", "mint");
  const juno = await mkAgent("Juno", "Planner", "curly", "coral");

  const launch = (await maya.post("/api/chats", { name: "Launch", agents: [wren.id, milo.id, pip.id, juno.id] })).json.chat;
  const wrenDm = (await maya.post("/api/chats", { dmAgent: wren.id })).json.chat;
  const pipDm = (await maya.post("/api/chats", { dmAgent: pip.id })).json.chat;
  const support = (await maya.post("/api/chats", { name: "Support", agents: [juno.id] })).json.chat;

  const day = new Date();
  day.setHours(9, 10, 0, 0);
  let t = day.getTime();
  const say = (chatId: string, who: { type: "user" | "agent"; id: string }, body: string, gapMin = 2) => {
    t += gapMin * 60_000;
    const mid = id("m_");
    h.app.db
      .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?, 'text', ?, '{}', ?)")
      .run(mid, chatId, who.type, who.id, body, t);
    return mid;
  };
  const U = { type: "user" as const, id: me.id };
  const A = (a: any) => ({ type: "agent" as const, id: a.id });

  // Secondary chats
  t = day.getTime() - 60 * 60_000;
  say(wrenDm.id, U, "Can you polish the Tuesday launch headline?", 0);
  say(wrenDm.id, A(wren), "Tightened it to six plain words and checked mobile line breaks.", 2);
  say(pipDm.id, U, "How are beta signups looking this week?", 4);
  say(pipDm.id, A(pip), "Up 38% since Thursday. Pulling the daily chart for Launch now.", 2);
  say(support.id, A(juno), "Two new tickets, both about sign-in. I replied to one and need you for the other.", 6);

  // Launch group conversation (base messages that work on both base and new branch)
  t = day.getTime();
  say(launch.id, U, "@all launch is Tuesday. What's left on your side?", 0);
  say(launch.id, A(wren), "Draft for the launch post is ready and checked against our brand voice.", 2);
  say(launch.id, A(milo), "Signup bug is fixed and tested. PR #212 is ready to merge.", 2);
  h.app.db.prepare("UPDATE chats SET created_at = ?").run(day.getTime() - 3 * 3600_000);

  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
  const assets = await generateDemoAssets(browser, tmpAssets);

  // Seed files-thread messages via the new routes + chat_attach (guarded so base commit never throws)
  let filesThreadSeeded = false;
  let pipChartMsgId = "";
  try {
    const upload = async (name: string, buf: Buffer) => {
      const r = await fetch(`${h.url}/api/chats/${launch.id}/files`, {
        method: "POST",
        headers: { cookie: maya.cookie, "x-file-name": encodeURIComponent(name), "content-type": "application/octet-stream" },
        body: new Uint8Array(buf),
      });
      if (!r.ok) return null;
      return (await r.json()).file;
    };
    const fHero = await upload("launch-hero.png", assets.heroBuf);
    const fCards = await upload("pricing-cards.png", assets.cardBuf);
    const fBrief = await upload("launch-brief.pdf", Buffer.from("%PDF-1.7\n" + " ".repeat(48_000)));
    if (fHero && fCards && fBrief) {
      // Write Pip's chart into Pip's home/work folder and have Pip attach it via real chat_attach tool
      const pipWork = join(h.dir, "agents", pip.id, "home", "work");
      mkdirSync(pipWork, { recursive: true });
      writeFileSync(join(pipWork, "beta-signups.png"), assets.chartBuf);

      // Post Maya's message with 2 images + PDF (mention no agent by seeding directly or posting after pip)
      // First trigger Pip's chat_attach cleanly, then arrange timestamps nicely
      const trig = await maya.post(`/api/chats/${launch.id}/messages`, {
        body: '@pip\n!tool chat_attach {"path":"work/beta-signups.png","caption":"Here is the beta signup chart from this week."}\n!silent',
      });
      if (trig.status === 200) {
        const pipMsg = await waitFor(async () => {
          const msgs = (await maya.get(`/api/chats/${launch.id}/messages`)).json.messages as any[];
          return msgs.find((x) => x.ts > trig.json.message.ts && x.authorType === "agent" && x.authorId === pip.id && x.meta?.files?.length);
        }, "pip chat_attach message", 15_000);
        // Remove the mock directive trigger message
        h.app.db.prepare("DELETE FROM messages WHERE id = ?").run(trig.json.message.id);
        pipChartMsgId = pipMsg.id;

        // Post Maya's message with 2 images + PDF chip (put its ts just before Pip's reply)
        const mayaMsgRes = await maya.post(`/api/chats/${launch.id}/messages`, {
          body: "Here are the updated hero, pricing cards, and the launch brief.",
          files: [fHero.id, fCards.id, fBrief.id],
        });
        if (mayaMsgRes.status === 200 && mayaMsgRes.json.message?.meta?.files?.length === 3) {
          // Wait briefly if Pip woke for Maya's message, then remove any extra mock echo so thread stays realistic
          await new Promise((r) => setTimeout(r, 400));
          const allMsgs = (await maya.get(`/api/chats/${launch.id}/messages`)).json.messages as any[];
          for (const extra of allMsgs) {
            if (extra.id !== pipChartMsgId && extra.id !== mayaMsgRes.json.message.id && extra.ts > t) {
              h.app.db.prepare("DELETE FROM messages WHERE id = ?").run(extra.id);
            }
          }
          h.app.db.prepare("UPDATE messages SET ts = ? WHERE id = ?").run(t + 2 * 60_000, mayaMsgRes.json.message.id);
          h.app.db.prepare("UPDATE messages SET ts = ? WHERE id = ?").run(t + 4 * 60_000, pipChartMsgId);
          filesThreadSeeded = true;
        }
      }
    }
  } catch {}

  for (const cid of [launch.id, wrenDm.id, pipDm.id, support.id]) {
    await maya.post(`/api/chats/${cid}/read`);
  }

  const cookieVal = maya.cookie.split("=")[1];
  const makePage = async (phone: boolean) => {
    const page = await browser!.newPage();
    if (phone) {
      await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
    } else {
      await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
    }
    await page.setCookie({ name: "cc_session", value: cookieVal, url: h.url });
    await page.evaluateOnNewDocument(() => {
      try {
        localStorage.clear();
      } catch {}
    });
    return page;
  };

  const shoot = async (name: string, desktopPath: string, phonePath: string, prep: (page: Page, phone: boolean) => Promise<boolean>) => {
    for (const phone of [false, true]) {
      const page = await makePage(phone);
      try {
        await page.goto(h.url + (phone ? phonePath : desktopPath), { waitUntil: "networkidle0" });
        await settle(page);
        const ran = await prep(page, phone);
        await settle(page);
        const file = join(OUT, `${name}${phone ? ".phone" : ""}.png`);
        await page.screenshot({ path: file });
        console.log(`${name}${phone ? ".phone" : ""}.png: new-feature=${ran ? "yes" : "no"} (${file})`);
      } finally {
        await page.close();
      }
    }
  };

  // 1. files-composer: Launch with two attachments ready to send (1 image, 1 PDF) and typed text
  await shoot("files-composer", `/chats/${launch.id}`, `/chats/${launch.id}`, async (page) => {
    let attached = false;
    try {
      const input = await page.$('input[type="file"][aria-label="Choose files"]');
      if (input) {
        await input.uploadFile(assets.heroPath, assets.pressKitPath);
        await page.waitForFunction(() => document.querySelectorAll(".attach-bar .attach-item").length === 2, { timeout: 5000 });
        await page.waitForFunction(() => !(document.querySelector('button[aria-label="Send"]') as HTMLButtonElement | null)?.disabled, { timeout: 5000 });
        attached = true;
      }
    } catch {}
    const ta = await page.$('textarea[aria-label="Message"]');
    if (ta) await ta.type("Sharing the final hero and press kit for Tuesday.");
    await page.evaluate(() => {
      const th = document.querySelector(".thread");
      if (th) th.scrollTop = th.scrollHeight;
      (document.activeElement as HTMLElement | null)?.blur();
    });
    return attached;
  });

  // 2. files-thread: Launch showing Maya's message (2 images + PDF) and Pip's chart reply
  await shoot("files-thread", `/chats/${launch.id}`, `/chats/${launch.id}`, async (page) => {
    await page.evaluate(() => {
      const th = document.querySelector(".thread");
      if (th) th.scrollTop = th.scrollHeight;
      (document.activeElement as HTMLElement | null)?.blur();
    });
    return filesThreadSeeded;
  });

  // 3. files-lightbox: Lightbox open on one of Maya's images (shows Download + prev/next navigation)
  await shoot("files-lightbox", `/chats/${launch.id}`, `/chats/${launch.id}`, async (page) => {
    let opened = false;
    try {
      const btns = await page.$$(".att-imgs .att-img-btn");
      if (btns.length) {
        await btns[0].click();
        await page.waitForSelector(".lightbox .lightbox-img", { timeout: 5000 });
        opened = true;
      }
    } catch {}
    return opened;
  });

  // 4. files-drop: Drop overlay shown while dragging a file over the open chat
  await shoot("files-drop", `/chats/${launch.id}`, `/chats/${launch.id}`, async (page) => {
    let shown = false;
    try {
      await page.evaluate(() => {
        const el = document.querySelector(".convo");
        if (!el) return;
        const dt = new DataTransfer();
        dt.items.add(new File(["demo"], "release-notes.pdf", { type: "application/pdf" }));
        el.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: dt }));
        el.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
      });
      await page.waitForSelector(".drop-overlay", { timeout: 2000 });
      shown = true;
    } catch {}
    return shown;
  });

  // Upload Wren's custom picture for screens 5 and 6
  let avatarUploaded = false;
  try {
    const r = await fetch(`${h.url}/api/agents/${wren.id}/avatar`, {
      method: "PUT",
      headers: { cookie: maya.cookie, "content-type": "image/png" },
      body: new Uint8Array(assets.avatarBuf),
    });
    avatarUploaded = r.status === 200;
  } catch {}

  // 5. agent-picture: Edit agent screen for Wren with uploaded picture and Upload/Remove controls visible
  await shoot("agent-picture", `/agents/${wren.id}`, `/agents/${wren.id}`, async (page) => {
    let controlsVisible = false;
    try {
      controlsVisible = await page.evaluate(() => {
        const txt = document.body.innerText;
        return txt.includes("Upload picture") && txt.includes("Remove picture");
      });
    } catch {}
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    return avatarUploaded && controlsVisible;
  });

  // 6. agent-picture-chat: Chats screen where Wren shows its uploaded picture in the list, Now strip and messages
  await shoot("agent-picture-chat", `/chats/${launch.id}`, `/chats/${launch.id}`, async (page) => {
    // Scroll to show Wren's message in Launch alongside the Now strip (and chat list on desktop)
    await page.evaluate(() => {
      const th = document.querySelector(".thread");
      if (th) th.scrollTop = 0;
      (document.activeElement as HTMLElement | null)?.blur();
    });
    let shown = false;
    try {
      shown = (await page.$$(`img[src^="/api/agents/${wren.id}/avatar"]`)).length > 0;
    } catch {}
    return avatarUploaded && shown;
  });
} finally {
  await browser?.close();
  rmSync(tmpAssets, { recursive: true, force: true });
  await h.close();
}
process.exit(0);
