// SPDX-License-Identifier: AGPL-3.0-only
// Before/after screenshots for the browser feature stream:
//   npm run build && node tools/shots/browser.ts <outDir>
// Writes desktop (1440x900 @2x) and phone (390x844 @3x) PNGs for every screen.
// Designed to run unchanged on both this branch and the base commit.
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { startApp, Client } from "../../test/helpers.ts";
import { id } from "../../server/src/crypto.ts";

const OUT = resolve(process.argv[2] ?? join(import.meta.dirname, "..", "..", "tmp-shots-browser"));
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
              setTimeout(res, 2500);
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
  await new Promise((r) => setTimeout(r, 400));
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

/** Render a crisp 1280x800 web page mockup in Chrome so the demo browser seam serves realistic frames. */
async function renderDemoWebPage(browser: Browser): Promise<{ jpeg: Buffer; png: Buffer }> {
  const p = await browser.newPage();
  try {
    await p.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
    await p.setContent(`<!doctype html>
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
    const jpeg = Buffer.from(await p.screenshot({ type: "jpeg", quality: 75 }));
    const png = Buffer.from(await p.screenshot({ type: "png" }));
    return { jpeg, png };
  } finally {
    await p.close();
  }
}

// Dynamically load the test-only demo browser seam (missing on base commit -> null)
let fakeBrowser: any = null;
try {
  const mod = await import("../../server/src/browser/fake.ts");
  fakeBrowser = new mod.FakeBrowserBackend();
} catch {}

const startOpts: any = { approvalTtlMs: 10 * 60_000 };
if (fakeBrowser) startOpts.browserBackend = fakeBrowser;

const h = await startApp(startOpts);
let browser: Browser | undefined;

try {
  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
  const demoMedia = await renderDemoWebPage(browser);
  if (fakeBrowser) {
    fakeBrowser.defaultFrameJpeg = demoMedia.jpeg;
    fakeBrowser.defaultScreenshotPng = demoMedia.png;
    fakeBrowser.setPage("https://dashboard.stripe.com/payouts", {
      url: "https://dashboard.stripe.com/payouts",
      title: "Payouts · Stripe",
      text: "Next payout Tuesday $18,420.00. Last 30 days volume $64,910.00.",
      frameJpeg: demoMedia.jpeg,
      screenshotPng: demoMedia.png,
      elements: [
        { ref: "e1", kind: "button", label: "Payouts", rect: { x: 24, y: 152, width: 180, height: 36 } },
        { ref: "e2", kind: "button", label: "Export CSV", rect: { x: 1120, y: 318, width: 100, height: 28 } },
        { ref: "e3", kind: "link", label: "Invoices", href: "https://dashboard.stripe.com/invoices", rect: { x: 24, y: 232, width: 180, height: 36 } },
      ],
    });
  }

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
  day.setHours(9, 12, 0, 0);
  let t = day.getTime() - 45 * 60_000;
  const say = (chatId: string, who: { type: "user" | "agent"; id: string }, body: string, gapMin = 2) => {
    t += gapMin * 60_000;
    h.app.db
      .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?, 'text', ?, '{}', ?)")
      .run(id("m_"), chatId, who.type, who.id, body, t);
  };
  const U = { type: "user" as const, id: me.id };
  const A = (a: any) => ({ type: "agent" as const, id: a.id });

  say(pipDm.id, U, "Can you check competitor pricing pages?", 0);
  say(pipDm.id, A(pip), "Done. Saved the comparison table to team memory.", 2);
  say(support.id, A(juno), "Two billing tickets answered; one waiting on VAT details.", 6);
  t = day.getTime();
  say(launch.id, U, "@wren can you check this week's Stripe payout schedule and pull the summary for Tuesday's update?", 0);
  say(launch.id, A(wren), "On it. Opening the Stripe dashboard now.", 2);

  // Seed new-feature data inside try/catch so base commit never throws
  let loginsSeeded = false;
  try {
    const r1 = await c.post("/api/logins", {
      name: "Stripe dashboard",
      host: "dashboard.stripe.com",
      username: "ops@lumen.test",
      password: "demo-password-stripe",
      totpSecret: "JBSWY3DPEHPK3PXP",
      notes: "Payouts and billing reports",
      agents: [wren.id, juno.id],
    });
    const r2 = await c.post("/api/logins", {
      name: "Cloudflare",
      host: "dash.cloudflare.com",
      username: "infra@lumen.test",
      password: "demo-password-cf",
      totpSecret: "KRSXG5CTMVRXEZLU",
      notes: "DNS and edge rules",
      agents: [milo.id],
    });
    const r3 = await c.post("/api/logins", {
      name: "Statuspage",
      host: "manage.statuspage.io",
      username: "support@lumen.test",
      password: "demo-password-sp",
      notes: "Incident updates",
      agents: [wren.id, pip.id],
    });
    if (r1.status === 200 && r2.status === 200 && r3.status === 200) {
      loginsSeeded = true;
      // Give Stripe and Statuspage realistic last-used times
      h.app.db.prepare("UPDATE logins SET last_used_at = ?, last_used_by = ? WHERE id = ?").run(Date.now() - 8 * 60_000, wren.id, r1.json.login.id);
      h.app.db.prepare("UPDATE logins SET last_used_at = ?, last_used_by = ? WHERE id = ?").run(Date.now() - 2 * 3600_000, pip.id, r3.json.login.id);
    }
  } catch {}

  // Attach a real screenshot PNG to Launch chat + post a browser_help card
  let chatBrowserSeeded = false;
  try {
    const uploadRes = await fetch(`${h.url}/api/chats/${launch.id}/files`, {
      method: "POST",
      headers: {
        cookie: c.cookie,
        "content-type": "application/octet-stream",
        "x-file-name": encodeURIComponent("stripe-payouts.png"),
      },
      body: new Uint8Array(demoMedia.png),
    });
    if (uploadRes.ok) {
      const uploaded: any = await uploadRes.json();
      t += 2 * 60_000;
      const msgId = id("m_");
      h.app.db
        .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?, 'agent', ?, 'text', ?, ?, ?)")
        .run(
          msgId,
          launch.id,
          wren.id,
          "Next payout is **$18,420.00** (in transit to Mercury) and last 30 days volume is **$64,910.00** (+14.2%).",
          JSON.stringify({ files: [{ id: uploaded.file.id, name: uploaded.file.name, mime: uploaded.file.mime, size: uploaded.file.size, width: uploaded.file.width, height: uploaded.file.height }] }),
          t,
        );
      h.app.db.prepare("UPDATE files SET message_id = ? WHERE id = ?").run(msgId, uploaded.file.id);
    }
    const brMgr = (h.app as any).browser;
    if (brMgr) {
      await brMgr.open(wren.id, launch.id, "https://dashboard.stripe.com/payouts");
      try {
        await brMgr.read(wren.id, launch.id, "outline");
        await brMgr.click(wren.id, launch.id, "e1");
        await brMgr.click(wren.id, launch.id, "e2");
      } catch {}
      // Put Wren's browser into active "browsing" state for the live, panel, thumbnail and chat-chip shots
      const slot = brMgr.slots?.get(wren.id);
      if (slot) {
        slot.status.state = "browsing";
        slot.status.chatId = launch.id;
        brMgr.emitStatus?.(slot);
      }
      t += 2 * 60_000;
      h.app.db
        .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?, 'agent', ?, 'browser_help', ?, ?, ?)")
        .run(
          id("m_"),
          launch.id,
          wren.id,
          "Approve the hardware security key prompt in Stripe to download the VAT invoice.",
          JSON.stringify({ agentId: wren.id, agentName: wren.name, reason: "Approve the hardware security key prompt in Stripe to download the VAT invoice.", resolved: false }),
          t,
        );
      chatBrowserSeeded = true;
    }
  } catch {}

  const sessionVal = c.cookie.split("=")[1];

  const takePair = async (
    name: string,
    route: string,
    opts: { fallbackRoute?: string; prep?: (page: Page, isPhone: boolean) => Promise<boolean> } = {},
  ) => {
    let featureRan = false;
    for (const [suffix, vp] of [
      ["", DESKTOP],
      [".phone", PHONE],
    ] as const) {
      const page = await browser!.newPage();
      try {
        await page.setViewport(vp);
        await page.setCookie({ name: "cc_session", value: sessionVal, url: h.url });
        await page.goto(h.url + route, { waitUntil: "domcontentloaded" });
        await page.waitForSelector(".app-root", { timeout: 10_000 });
        await new Promise((r) => setTimeout(r, 500));
        await settle(page);
        let ran = false;
        if (opts.prep) {
          try {
            ran = await opts.prep(page, suffix === ".phone");
          } catch {
            ran = false;
          }
        }
        if (!ran && opts.fallbackRoute) {
          await page.goto(h.url + opts.fallbackRoute, { waitUntil: "domcontentloaded" });
          await page.waitForSelector(".app-root", { timeout: 10_000 });
          await new Promise((r) => setTimeout(r, 500));
          await settle(page);
        }
        if (suffix === "") featureRan = ran;
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await settle(page);
        const outPath = join(OUT, `${name}${suffix}.png`);
        await page.screenshot({ path: outPath });
      } finally {
        await page.close();
      }
    }
    console.log(`${name}: new-feature steps ${featureRan ? "ran" : "skipped (base commit fallback)"}`);
  };

  // 1. agent-browser-live ("Agent is browsing")
  await takePair("agent-browser-live", `/agents/${wren.id}/browser`, {
    fallbackRoute: `/agents/${wren.id}`,
    prep: async (page) => {
      const hasShell = await page.$(".browser-shell");
      if (!hasShell) return false;
      // Ensure state is "browsing"
      try {
        const brMgr = (h.app as any).browser;
        const slot = brMgr?.slots?.get(wren.id);
        if (slot) {
          slot.status.state = "browsing";
          slot.status.controlBy = null;
          brMgr.emitStatus?.(slot);
        }
      } catch {}
      await settle(page);
      return true;
    },
  });

  // 2. agent-browser-control ("You are in control")
  await takePair("agent-browser-control", `/agents/${wren.id}/browser`, {
    fallbackRoute: `/agents/${wren.id}`,
    prep: async (page) => {
      const hasShell = await page.$(".browser-shell");
      if (!hasShell) return false;
      try {
        await c.post(`/api/agents/${wren.id}/browser/control`, { action: "take" });
      } catch {}
      await settle(page);
      return !!(await page.evaluate(() => /You are in control/.test(document.body.innerText)));
    },
  });

  // Return control to "browsing" for chat-browser-chip
  try {
    await c.post(`/api/agents/${wren.id}/browser/control`, { action: "release" });
    const brMgr = (h.app as any).browser;
    const slot = brMgr?.slots?.get(wren.id);
    if (slot) {
      slot.status.state = "browsing";
      slot.status.chatId = launch.id;
      brMgr.emitStatus?.(slot);
    }
  } catch {}

  // 3. agent-browser-off (empty state on Milo whose browser is stopped)
  await takePair("agent-browser-off", `/agents/${milo.id}/browser`, {
    fallbackRoute: `/agents/${milo.id}`,
    prep: async (page) => {
      return !!(await page.$(".browser-empty"));
    },
  });

  // 4. chat-browser-chip (chat with Browser chip, attached screenshot, and browser_help card)
  await takePair("chat-browser-chip", `/chats/${launch.id}`, {
    prep: async (page) => {
      await page.evaluate(() => {
        const th = document.querySelector(".thread");
        if (th) th.scrollTop = th.scrollHeight;
      });
      await settle(page);
      const hasChip = !!(await page.$(".browser-chip"));
      const hasCard = !!(await page.$(".browser-help-card"));
      return chatBrowserSeeded && hasChip && hasCard;
    },
  });

  // 4b. chat-browser-thumbnail (pinned live thumbnail card at top of thread)
  await takePair("chat-browser-thumbnail", `/chats/${launch.id}`, {
    prep: async (page) => {
      await page.evaluate(() => {
        const th = document.querySelector(".thread");
        if (th) th.scrollTop = th.scrollHeight;
      });
      await settle(page);
      const hasThumb = !!(await page.$(".browser-thumb-card"));
      return chatBrowserSeeded && hasThumb;
    },
  });

  // 4c. chat-browser-panel (chat with the live browser panel open beside it, agent browsing, activity strip visible)
  await takePair("chat-browser-panel", `/chats/${launch.id}?browser=${encodeURIComponent(wren.id)}`, {
    prep: async (page) => {
      try {
        const brMgr = (h.app as any).browser;
        const slot = brMgr?.slots?.get(wren.id);
        if (slot) {
          slot.status.state = "browsing";
          slot.status.controlBy = null;
          slot.status.chatId = launch.id;
          brMgr.emitStatus?.(slot);
        }
      } catch {}
      await page.evaluate(() => {
        const th = document.querySelector(".thread");
        if (th) th.scrollTop = th.scrollHeight;
      });
      await settle(page);
      const hasPanel = !!(await page.$(".browser-panel-col .browser-shell.in-chat"));
      const hasActivity = !!(await page.$(".browser-activity"));
      return chatBrowserSeeded && hasPanel && hasActivity;
    },
  });

  // 4d. chat-browser-control (in-chat browser panel, you in control)
  await takePair("chat-browser-control", `/chats/${launch.id}?browser=${encodeURIComponent(wren.id)}`, {
    prep: async (page) => {
      const hasPanel = !!(await page.$(".browser-panel-col .browser-shell.in-chat"));
      if (!hasPanel) return false;
      try {
        await c.post(`/api/agents/${wren.id}/browser/control`, { action: "take" });
      } catch {}
      await page.evaluate(() => {
        const th = document.querySelector(".thread");
        if (th) th.scrollTop = th.scrollHeight;
      });
      await settle(page);
      return !!(await page.evaluate(() => /You are in control/.test(document.body.innerText)));
    },
  });

  // Return control to browsing state after chat-browser-control
  try {
    await c.post(`/api/agents/${wren.id}/browser/control`, { action: "release" });
    const brMgr = (h.app as any).browser;
    const slot = brMgr?.slots?.get(wren.id);
    if (slot) {
      slot.status.state = "browsing";
      slot.status.chatId = launch.id;
      brMgr.emitStatus?.(slot);
    }
  } catch {}

  // 5. logins-list (3 logins, 2 with 2FA)
  await takePair("logins-list", "/settings/logins", {
    fallbackRoute: "/settings/apps",
    prep: async (page) => {
      const hasLogins = await page.evaluate(() => /Website logins/.test(document.body.innerText) && /Stripe dashboard/.test(document.body.innerText));
      return loginsSeeded && hasLogins;
    },
  });

  // 6. logins-form (Add login modal open)
  await takePair("logins-form", "/settings/logins", {
    fallbackRoute: "/settings/apps",
    prep: async (page) => {
      const clicked = await clickButtonByText(page, /^Add login$/);
      if (!clicked) return false;
      await page.waitForSelector("#lgn-name", { timeout: 3000 });
      await page.type("#lgn-name", "Linear");
      await page.type("#lgn-host", "linear.app");
      await page.type("#lgn-user", "ops@lumen.test");
      await page.evaluate(() => {
        const chips = [...document.querySelectorAll(".modal .chip")];
        const wrenChip = chips.find((el) => /Wren/.test(el.textContent ?? ""));
        if (wrenChip) (wrenChip as HTMLElement).click();
      });
      await settle(page);
      return true;
    },
  });

  // 7. settings-browser (Agent browser settings row)
  await takePair("settings-browser", "/settings/server", {
    prep: async (page) => {
      const hasRow = await page.evaluate(() => /Agent browser/.test(document.body.innerText));
      if (!hasRow) return false;
      await page.evaluate(() => {
        const sects = [...document.querySelectorAll(".sect")];
        const target = sects.find((s) => /Agent browser/.test(s.textContent ?? ""));
        target?.scrollIntoView({ block: "center" });
      });
      await settle(page);
      return true;
    },
  });
} finally {
  await browser?.close().catch(() => {});
  await h.close().catch(() => {});
}
process.exit(0);
