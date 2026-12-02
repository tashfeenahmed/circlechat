// SPDX-License-Identifier: AGPL-3.0-only
// Access stream screenshots (desktop 1440x900@2x and phone 390x844@3x).
// Safe to copy unchanged onto the base commit for "before" pictures.
// Usage: npm run build && node tools/shots/access.ts <outDir>
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import puppeteer, { type Page } from "puppeteer-core";
import { startApp, Client } from "../../test/helpers.ts";
import { id } from "../../server/src/crypto.ts";

if (!process.argv[2]) {
  console.error("Usage: node tools/shots/access.ts <outDir>");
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

  const sam = (
    await c.post("/api/users", {
      name: "Sam Patel",
      email: "sam@lumen.test",
      role: "builder",
      password: "screenshots only 2",
    })
  ).json.user;
  const devon = (
    await c.post("/api/users", {
      name: "Devon Brooks",
      email: "devon@lumen.test",
      role: "member",
      password: "screenshots only 3",
    })
  ).json.user;

  const launch = (await c.post("/api/chats", { name: "Launch", users: [sam.id, devon.id], agents: [wren.id, milo.id, pip.id, juno.id] })).json.chat;
  const pipDm = (await c.post("/api/chats", { dmAgent: pip.id })).json.chat;
  const support = (await c.post("/api/chats", { name: "Support", users: [sam.id], agents: [juno.id] })).json.chat;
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

  // ---- New-feature seeding (wrapped so base commit never throws) ----
  let mailSeeded = false;
  try {
    const r = await c.put("/api/mail", {
      host: "smtp.postmarkapp.com",
      port: 587,
      secure: false,
      username: "lumen-mailer",
      password: "demo-smtp-password",
      fromName: "Lumen Team",
      fromEmail: "noreply@lumen.test",
    });
    if (r.status === 200 && r.json?.configured) mailSeeded = true;
  } catch {}

  let validResetPath = "/reset/x";
  let resetSeeded = false;
  try {
    const r = await c.post(`/api/users/${sam.id}/reset-link`);
    if (r.status === 200 && typeof r.json?.link === "string") {
      validResetPath = new URL(r.json.link).pathname;
      resetSeeded = true;
    }
  } catch {}

  let pushSeeded = false;
  let localPushDeviceId = "";
  try {
    const sub1 = await fetch(`${h.url}/api/push/subscribe`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: c.cookie,
        "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
      },
      body: JSON.stringify({
        endpoint: "https://push.lumen.test/shots-mac-chrome",
        keys: { p256dh: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U", auth: "tBHItJI5svbpez7KI4CCXg" },
      }),
    });
    const sub2 = await fetch(`${h.url}/api/push/subscribe`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: c.cookie,
        "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1",
      },
      body: JSON.stringify({
        endpoint: "https://push.lumen.test/shots-iphone-safari",
        keys: { p256dh: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8V", auth: "uBHItJI5svbpez7KI4CCXh" },
      }),
    });
    if (sub1.status === 200 && sub2.status === 200) {
      const j1: any = await sub1.json();
      const j2: any = await sub2.json();
      localPushDeviceId = j1.device?.id ?? "";
      // Give the devices realistic last_ok_at timestamps for the screenshot
      try {
        h.app.db.prepare("UPDATE push_subscriptions SET last_ok_at = ? WHERE id = ?").run(Date.now() - 4 * 60_000, j1.device?.id);
        h.app.db.prepare("UPDATE push_subscriptions SET last_ok_at = ? WHERE id = ?").run(Date.now() - 38 * 60_000, j2.device?.id);
      } catch {}
      pushSeeded = true;
    }
  } catch {}

  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
  await browser.defaultBrowserContext().overridePermissions(h.url, ["notifications"]).catch(() => {});
  const cookieVal = c.cookie.split("=")[1];

  const openAuthedPage = async (vp: typeof DESKTOP_VP) => {
    const p = await browser!.newPage();
    await p.setViewport(vp);
    await p.setCookie({ name: "cc_session", value: cookieVal, url: h.url });
    return p;
  };

  const captureAuthed = async (
    screen: string,
    mode: "desktop" | "phone",
    run: (page: Page) => Promise<{ ranNew: boolean; note?: string }>,
  ) => {
    const file = join(OUT, mode === "desktop" ? `${screen}.png` : `${screen}.phone.png`);
    const vp = mode === "desktop" ? DESKTOP_VP : PHONE_VP;
    const page = await openAuthedPage(vp);
    try {
      const res = await run(page);
      await settle(page);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur()).catch(() => {});
      await page.screenshot({ path: file });
      console.log(`${screen} (${mode}): wrote ${file} [new-feature steps: ${res.ranNew ? "yes" : "no"}${res.note ? `, ${res.note}` : ""}]`);
    } finally {
      await page.close();
    }
  };

  const captureSignedOut = async (
    screen: string,
    mode: "desktop" | "phone",
    run: (page: Page) => Promise<{ ranNew: boolean; note?: string }>,
  ) => {
    const file = join(OUT, mode === "desktop" ? `${screen}.png` : `${screen}.phone.png`);
    const ctx = await browser!.createBrowserContext();
    const page = await ctx.newPage();
    await page.setViewport(mode === "desktop" ? DESKTOP_VP : PHONE_VP);
    try {
      const res = await run(page);
      await settle(page);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur()).catch(() => {});
      await page.screenshot({ path: file });
      console.log(`${screen} (${mode}): wrote ${file} [new-feature steps: ${res.ranNew ? "yes" : "no"}${res.note ? `, ${res.note}` : ""}]`);
    } finally {
      await ctx.close();
    }
  };

  for (const mode of ["desktop", "phone"] as const) {
    // 1. auth-forgot
    await captureSignedOut("auth-forgot", mode, async (page) => {
      await page.goto(`${h.url}/`, { waitUntil: "networkidle0" });
      await settle(page);
      let ranNew = false;
      try {
        if (await clickByText(page, "button", "Forgot password?")) {
          await settle(page);
          const em = await page.$("#forgot-em");
          if (em) await em.type("sam@lumen.test");
          ranNew = await page.evaluate(() => document.body.innerText.includes("Reset your password"));
        }
      } catch {}
      return { ranNew, note: mailSeeded ? "email configured" : "no email" };
    });

    // 2. auth-reset
    await captureSignedOut("auth-reset", mode, async (page) => {
      await page.goto(`${h.url}${validResetPath}`, { waitUntil: "networkidle0" });
      await settle(page);
      const ranNew = await page.evaluate(() => document.body.innerText.includes("Set a new password for Sam Patel"));
      return { ranNew: resetSeeded && ranNew };
    });

    // 3. people-reset-link
    await captureAuthed("people-reset-link", mode, async (page) => {
      await page.goto(`${h.url}/people`, { waitUntil: "networkidle0" });
      await settle(page);
      let ranNew = false;
      try {
        const menuBtn = await page.$('button[aria-label="Actions for Sam Patel"]');
        if (menuBtn) {
          await menuBtn.click();
          await settle(page);
          if (await clickByText(page, '[role="menu"] button', "Create reset link")) {
            await page.waitForSelector('input[aria-label="Password reset link"]', { timeout: 4000 });
            ranNew = true;
          }
        }
      } catch {}
      return { ranNew };
    });
    // Refresh Sam's validResetPath after people-reset-link created a newer token (so phone auth-reset stays valid if order changes)
    try {
      const r = await c.post(`/api/users/${sam.id}/reset-link`);
      if (r.status === 200 && typeof r.json?.link === "string") {
        validResetPath = new URL(r.json.link).pathname;
      }
    } catch {}

    // 4. people-invite-email
    await captureAuthed("people-invite-email", mode, async (page) => {
      await page.goto(`${h.url}/people`, { waitUntil: "networkidle0" });
      await settle(page);
      let ranNew = false;
      try {
        if (await clickByText(page, "button", "Invite")) {
          const nameIn = await page.waitForSelector("#inv-name", { timeout: 2000 });
          await nameIn!.type("Nora Lin");
          const emailIn = await page.waitForSelector("#inv-email", { timeout: 2000 });
          await emailIn!.type("nora@lumen.test");
          await settle(page);
          const sendCheck = await page.$("#inv-send");
          if (sendCheck) {
            await sendCheck.click();
            ranNew = true;
          }
        }
      } catch {}
      return { ranNew };
    });

    // 5. settings-email
    await captureAuthed("settings-email", mode, async (page) => {
      await page.goto(`${h.url}/settings/email`, { waitUntil: "networkidle0" });
      await settle(page);
      const ranNew = await page.evaluate(() => {
        const host = (document.querySelector("#mail-host") as HTMLInputElement | null)?.value ?? "";
        return host.includes("smtp.postmarkapp.com");
      });
      return { ranNew: mailSeeded && ranNew };
    });

    // 6. settings-push
    await captureAuthed("settings-push", mode, async (page) => {
      if (localPushDeviceId) {
        await page.goto(`${h.url}/settings/server`, { waitUntil: "domcontentloaded" });
        await page.evaluate(
          ({ uid, devId }) => {
            try {
              localStorage.setItem(`cc:push:device:${uid}`, devId);
            } catch {}
          },
          { uid: me.id, devId: localPushDeviceId },
        );
      }
      await page.goto(`${h.url}/settings/server`, { waitUntil: "networkidle0" });
      await settle(page);
      let ranNew = false;
      try {
        const hasPush = await page.evaluate(() => document.body.innerText.includes("Phone and desktop alerts"));
        if (hasPush) {
          await page.evaluate(() => {
            const block = document.querySelector(".push-block");
            block?.scrollIntoView({ block: "center" });
          });
          await settle(page);
          ranNew = await page.evaluate(
            () =>
              document.body.innerText.includes("Chrome on macOS") &&
              document.body.innerText.includes("Safari on iPhone") &&
              !!document.querySelector('button[aria-label="On this device"].on'),
          );
        }
      } catch {}
      return { ranNew: pushSeeded && ranNew };
    });
  }
} finally {
  await browser?.close();
  await h.close();
}
process.exit(0);
