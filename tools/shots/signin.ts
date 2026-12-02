// SPDX-License-Identifier: AGPL-3.0-only
// Before/after screenshots for the signin stream (OAuth providers, Sign in with Google/Microsoft, OAuth app connections).
//   npm run build && node tools/shots/signin.ts <outDir>
// Safe to run unchanged on both the base commit ("before") and the finished branch ("after").
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { startApp, Client } from "../../test/helpers.ts";
import { id } from "../../server/src/crypto.ts";

const outArg = process.argv[2];
if (!outArg) {
  console.error("Usage: node tools/shots/signin.ts <outDir>");
  process.exit(1);
}
const OUT = resolve(outArg);
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
mkdirSync(OUT, { recursive: true });

async function settle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts?.ready;
    const imgs = Array.from(document.images);
    await Promise.all(
      imgs.map((img) => {
        if (img.complete) return img.decode?.().catch(() => {}) ?? Promise.resolve();
        return new Promise<void>((res) => {
          img.addEventListener("load", () => res(), { once: true });
          img.addEventListener("error", () => res(), { once: true });
        });
      }),
    );
    // Pause any CSS animations/transitions so screenshots are deterministic
    const anims = document.getAnimations?.() ?? [];
    for (const a of anims) {
      try {
        a.finish();
      } catch {}
    }
    await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
  });
  await new Promise((r) => setTimeout(r, 250));
}

async function capturePair(
  browser: Browser,
  url: string,
  screen: string,
  cookie: { name: string; value: string; url: string } | null,
  prep: ((page: Page, isPhone: boolean) => Promise<boolean>) | null,
  baseFeatureRan: boolean,
): Promise<void> {
  const configs = [
    { suffix: ".png", phone: false, viewport: { width: 1440, height: 900, deviceScaleFactor: 2, isMobile: false, hasTouch: false } },
    { suffix: ".phone.png", phone: true, viewport: { width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true } },
  ];
  for (const cfg of configs) {
    const ctx = await browser.createBrowserContext();
    try {
      const page = await ctx.newPage();
      await page.setViewport(cfg.viewport);
      if (cookie) await page.setCookie(cookie);
      await page.goto(url, { waitUntil: "networkidle0" });
      await settle(page);
      let featureRan = baseFeatureRan;
      if (prep) {
        try {
          const ok = await prep(page, cfg.phone);
          featureRan = featureRan && ok;
        } catch {
          featureRan = false;
        }
        await settle(page);
      }
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await settle(page);
      const file = join(OUT, `${screen}${cfg.suffix}`);
      await page.screenshot({ path: file });
      console.log(`${screen}${cfg.suffix}: new_feature=${featureRan ? "yes" : "no"} (${file})`);
    } finally {
      await ctx.close();
    }
  }
}

let h: Awaited<ReturnType<typeof startApp>> | undefined;
let browser: Browser | undefined;

try {
  h = await startApp({ approvalTtlMs: 10 * 60_000 });
  const c = new Client(h.url);

  // Shared demo workspace seeded only through base-commit routes and tables
  const setupRes = await c.post("/api/setup", { workspace: "Lumen", name: "Maya", email: "maya@lumen.test", password: "screenshots only" });
  if (setupRes.status !== 200) throw new Error(`setup failed: ${setupRes.status}`);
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
  await c.post("/api/chats", { dmAgent: pip.id });

  // Realistic messages a few minutes apart
  const me = (await c.get("/api/me")).json.user;
  const day = new Date();
  day.setHours(9, 10, 0, 0);
  let ts = day.getTime();
  const say = (chatId: string, who: { type: "user" | "agent"; id: string }, body: string, gapMin = 2) => {
    ts += gapMin * 60_000;
    h!.app.db
      .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?, 'text', ?, '{}', ?)")
      .run(id("m_"), chatId, who.type, who.id, body, ts);
  };
  say(launch.id, { type: "user", id: me.id }, "@all launch is Tuesday. Let's get Gmail and Drive connected for triage.", 0);
  say(launch.id, { type: "agent", id: pip.id }, "Ready on research. Once Drive is connected I can pull the launch brief directly.", 2);
  say(launch.id, { type: "agent", id: milo.id }, "OAuth callback and token refresh are tested and green.", 3);
  say(launch.id, { type: "agent", id: wren.id }, "I drafted the customer note and will send it once you approve.", 2);
  say(launch.id, { type: "agent", id: juno.id }, "All four tasks are on the board for Tuesday morning.", 2);

  const sessionCookie = { name: "cc_session", value: c.cookie.split("=")[1], url: h.url };
  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });

  // Probe whether new OAuth provider routes exist on this commit
  let oauthProvidersSupported = false;
  try {
    const gPut = await c.put("/api/oauth/providers/google", {
      clientId: "482910482910-lumenworkspace.apps.googleusercontent.com",
      clientSecret: "GOCSPX-demo-google-secret",
      enabledLogin: true,
      autoJoin: true,
      allowedDomains: ["lumen.io"],
    });
    const mPut = await c.put("/api/oauth/providers/microsoft", {
      clientId: "8a1b2c3d-4e5f-6789-abcd-ef0123456789",
      clientSecret: "ms-demo-client-secret",
      tenant: "common",
      enabledLogin: true,
      autoJoin: false,
      allowedDomains: [],
    });
    oauthProvidersSupported = gPut.status === 200 && mPut.status === 200;
  } catch {
    oauthProvidersSupported = false;
  }

  // 1. auth-google: sign-in page with "Continue with Google" and "Continue with Microsoft"
  await capturePair(
    browser,
    `${h.url}/`,
    "auth-google",
    null,
    async (page) => {
      const txt = await page.evaluate(() => document.body.innerText);
      return txt.includes("Continue with Google") && txt.includes("Continue with Microsoft");
    },
    oauthProvidersSupported,
  );

  // 2. settings-oauth: Settings > Sign-in and app connections with Google filled in and Microsoft empty
  if (oauthProvidersSupported) {
    try {
      await c.del("/api/oauth/providers/microsoft");
    } catch {}
  }
  await capturePair(
    browser,
    oauthProvidersSupported ? `${h.url}/settings/oauth` : `${h.url}/settings/server`,
    "settings-oauth",
    sessionCookie,
    async (page) => {
      const txt = await page.evaluate(() => document.body.innerText);
      return txt.includes("Sign-in and app connections");
    },
    oauthProvidersSupported,
  );

  // 3. integrations-google: Integrations showing the Google and Microsoft apps with Connect buttons
  await capturePair(
    browser,
    `${h.url}/settings/apps`,
    "integrations-google",
    sessionCookie,
    async (page) => {
      const txt = await page.evaluate(() => document.body.innerText);
      return txt.includes("Gmail") && txt.includes("Outlook mail");
    },
    oauthProvidersSupported,
  );

  // 4. integrations-needs-setup: the Connect explanation when Microsoft is not set up
  await capturePair(
    browser,
    `${h.url}/settings/apps`,
    "integrations-needs-setup",
    sessionCookie,
    async (page) => {
      const clicked = await page.evaluate(() => {
        const tiles = Array.from(document.querySelectorAll(".app-tile"));
        const outlook = tiles.find((el) => (el.textContent ?? "").includes("Outlook mail"));
        const btn = outlook?.querySelector("button");
        if (!btn) return false;
        btn.click();
        return true;
      });
      if (!clicked) return false;
      await page.waitForSelector(".modal", { timeout: 5000 });
      const txt = await page.evaluate(() => document.querySelector(".modal")?.textContent ?? "");
      return txt.includes("Set up Microsoft first");
    },
    oauthProvidersSupported,
  );

  // 5. integrations-connected: connected Gmail (account email, scopes, Disconnect) and Drive that "Needs reconnecting"
  let connectedSeeded = false;
  if (oauthProvidersSupported) {
    try {
      const gmailSid = h.app.gateway.putSecret(
        "connection:conn_shot_gmail",
        JSON.stringify({ accessToken: "ya29.demo_shot_gmail", refreshToken: "1//demo_shot_gmail", expiresAt: Date.now() + 3600_000, tokenType: "Bearer" }),
      );
      h.app.db
        .prepare("INSERT INTO connections(id, app, name, identity, owner_user_id, secret_id, config, status, created_at) VALUES(?,?,?,?,?,?,?,?,?)")
        .run(
          "conn_shot_gmail",
          "oauth",
          "Gmail",
          "agent",
          "",
          gmailSid,
          JSON.stringify({
            preset: "gmail",
            provider: "google",
            baseUrl: "https://gmail.googleapis.com/gmail/v1",
            accountEmail: "maya@lumen.io",
            grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.send"],
            scopeSummary: ["Can read mail", "Can send mail"],
            expiresAt: Date.now() + 3600_000,
          }),
          "ok",
          Date.now(),
        );
      await c.put("/api/connections/conn_shot_gmail/grants", { grants: [{ type: "workspace" }] });

      const driveSid = h.app.gateway.putSecret(
        "connection:conn_shot_drive",
        JSON.stringify({ accessToken: "ya29.demo_shot_drive", refreshToken: "1//demo_shot_drive", expiresAt: Date.now() - 60_000, tokenType: "Bearer" }),
      );
      h.app.db
        .prepare("INSERT INTO connections(id, app, name, identity, owner_user_id, secret_id, config, status, created_at) VALUES(?,?,?,?,?,?,?,?,?)")
        .run(
          "conn_shot_drive",
          "oauth",
          "Google Drive",
          "agent",
          "",
          driveSid,
          JSON.stringify({
            preset: "google_drive",
            provider: "google",
            baseUrl: "https://www.googleapis.com/drive/v3",
            accountEmail: "maya@lumen.io",
            grantedScopes: ["https://www.googleapis.com/auth/drive.readonly", "https://www.googleapis.com/auth/drive.file"],
            scopeSummary: ["Can read Drive files", "Can create and edit Drive files"],
            expiresAt: Date.now() - 60_000,
          }),
          "needs_reconnect",
          Date.now() + 10,
        );
      await c.put("/api/connections/conn_shot_drive/grants", { grants: [{ type: "chat", id: launch.id }] });
      connectedSeeded = true;
    } catch {
      connectedSeeded = false;
    }
  }
  await capturePair(
    browser,
    `${h.url}/settings/apps`,
    "integrations-connected",
    sessionCookie,
    async (page) => {
      const txt = await page.evaluate(() => document.body.innerText);
      return txt.includes("maya@lumen.io") && txt.includes("Needs reconnecting") && txt.includes("Disconnect");
    },
    connectedSeeded,
  );
} finally {
  await browser?.close();
  await h?.close();
}
process.exit(0);
