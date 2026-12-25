// SPDX-License-Identifier: AGPL-3.0-only
// Browser test: a self-hosted admin connects their own Slack app, on a desktop and on a phone.
// Set SHOTS=<folder> to keep pictures of each step.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import puppeteer, { type Page } from "puppeteer-core";
import { WebSocketServer } from "ws";
import { startApp, setupOwner, mockAgent, fakeServer, waitFor } from "../test/helpers.ts";

const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SHOTS = process.env.SHOTS ?? "";

test("Add to Slack with your own app: wrong token, connect, choose channels", async () => {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise((ok) => wss.once("listening", ok));
  const slack = await fakeServer((r) => {
    if (r.url === "/auth.test") return { body: r.headers.authorization === "Bearer xoxb-right-token-1" ? { ok: true, team_id: "T1", team: "Lumen", user_id: "UB" } : { ok: false, error: "invalid_auth" } };
    if (r.url === "/apps.connections.open") return { body: { ok: true, url: `ws://127.0.0.1:${(wss.address() as any).port}` } };
    if (r.url === "/conversations.list")
      return { body: { ok: true, channels: [{ id: "C1", name: "support", num_members: 5 }, { id: "C2", name: "general", num_members: 31 }, { id: "C3", name: "founders", num_members: 2, is_private: true }] } };
    return { body: { ok: true } };
  });
  const h = await startApp({ slackApiUrl: slack.url });
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
  try {
    const c = await setupOwner(h);
    await mockAgent(c, "juno");
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    const [name, value] = c.cookie.split("=");
    await browser.setCookie({ name, value, domain: "127.0.0.1", path: "/" });
    const text = () => page.evaluate(() => document.body.innerText);
    const shows = (re: RegExp) => waitFor(async () => re.test(await text()), String(re), 8000, 60);
    const click = async (label: string) => {
      const b = await waitFor(async () => (await page.$$(`xpath/.//button[normalize-space(.)='${label}' and not(@disabled)]`)).at(-1), label, 8000, 60);
      await b.click();
    };
    const look = async (p: Page, step: string) => {
      for (const [end, width, height] of [["d", 1280, 860], ["p", 390, 844]] as const) {
        await p.setViewport({ width, height, deviceScaleFactor: 2 });
        await new Promise((r) => setTimeout(r, 250));
        assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1 && !/[\u2013\u2014]/.test(document.body.innerText)), `${step} at ${width}`);
        if (SHOTS) await p.screenshot({ path: join(SHOTS, `slack-${step}-${end}.png`) as `${string}.png` });
      }
      await p.setViewport({ width: 1280, height: 860, deviceScaleFactor: 2 });
    };
    await page.setViewport({ width: 1280, height: 860, deviceScaleFactor: 2 });
    await page.goto(h.url + "/settings/chat-apps", { waitUntil: "networkidle0" });
    await shows(/Mention @CircleChat in any channel, and Juno answers/);
    await click("Add to Slack");
    const href = await page.$eval(".modal .howto a", (a) => (a as HTMLAnchorElement).href);
    const manifest = JSON.parse(new URL(href).searchParams.get("manifest_json")!);
    assert.ok(manifest.settings.socket_mode_enabled && manifest.oauth_config.scopes.bot.includes("app_mentions:read"));
    assert.ok(!manifest.oauth_config.scopes.bot.includes("channels:history"), "it can't read channels");
    await look(page, "own");
    await page.type("#own-bot", "xoxb-wrong-token-1");
    await page.type("#own-app", "xapp-right-token-1");
    await click("Connect");
    await shows(/Slack did not accept the bot token/);
    await page.click("#own-bot", { count: 3 });
    await page.type("#own-bot", "xoxb-right-token-1");
    await click("Connect");
    await shows(/Slack is connected[\s\S]*# support/);
    await look(page, "channels");
    await (await page.$$("xpath/.//label[contains(., '# support')]"))[0].click();
    await click("Done");
    await shows(/Lumen\. Juno answers in #support and direct messages/);
    await look(page, "on");
    assert.deepEqual((await c.get("/api/chat-apps")).json.slack.link.channels, [{ id: "C1", name: "support" }]);

    // the mirror is still there
    await c.del("/api/chat-apps/slack");
    await click("Add to Slack");
    await click("Mirror one channel instead");
    await shows(/Mirror a Slack channel[\s\S]*Every message in one channel/);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await h.close();
    await slack.close();
    wss.close();
  }
});
