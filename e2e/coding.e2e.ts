// SPDX-License-Identifier: AGPL-3.0-only
// Browser tests for work with code: open a web page from the chat, stop the work, copy code.
// Run: npm run build && node --test e2e/coding.e2e.ts
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { startApp, setupOwner, mockAgent, waitFor, type Client, type Harness } from "../test/helpers.ts";

const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SHOTS = process.env.SHOTS_DIR ?? "";
let h: Harness, browser: Browser, page: Page, api: Client, pip: any, chat: string;
let outside: Server,
  hits = 0;
const errors: string[] = [];
const text = () => page.evaluate(() => document.body.innerText);
const waitText = (re: RegExp, what: string) => waitFor(async () => re.test(await text()), what, 10_000, 100);
const shot = async (name: string) => void (SHOTS && (await page.screenshot({ path: `${SHOTS}/${name}.png` as `${string}.png` })));
const say = (body: string, meta: object = {}) => h.app.svc.insertMessage({ chatId: chat, authorType: "agent", authorId: pip.id, kind: "text", body, meta });

before(async () => {
  outside = createServer((_, res) => (hits++, res.end("outside"))).listen(0, "127.0.0.1");
  h = await startApp();
  api = await setupOwner(h);
  pip = await mockAgent(api, "pip");
  chat = (await api.post("/api/chats", { dmAgent: pip.id })).json.chat.id;
  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
  page = await browser.newPage();
  await page.setViewport({ width: 1360, height: 850 });
  page.on("pageerror", (e) => errors.push((e as Error).message));
  await page.setCookie({ name: "cc_session", value: api.cookie.split("=")[1], url: h.url });
});
after(async () => {
  await browser?.close();
  await h?.close();
  outside?.close();
  assert.deepEqual(errors, [], "no page errors");
});

test("a web page opens in the chat and works, but can't reach the workspace or another site", async () => {
  const away = `http://127.0.0.1:${(outside.address() as AddressInfo).port}/`;
  const html = `<!doctype html><meta name="viewport" content="width=device-width"><style>body{font:16px system-ui;padding:24px}</style><h1>Book a table</h1><button id="b">Book</button><p id="c"></p>
<img src="${away}img"><script>
b.onclick = () => { b.textContent = "Booked"; };
try { c.textContent = "cookies: " + document.cookie; } catch { c.textContent = "no cookies"; }
fetch("${away}fetch").catch(() => {}); fetch("${h.url}/api/me").then(() => (c.textContent = "got in")).catch(() => {});
setTimeout(() => (location.href = "${away}?go"), 1500);
</script>`;
  const up = await fetch(`${h.url}/api/chats/${chat}/files`, {
    method: "POST",
    headers: { cookie: api.cookie, "content-type": "application/octet-stream", "x-file-name": "booking.html" },
    body: html,
  });
  const file = (await up.json()).file;
  await api.post(`/api/chats/${chat}/messages`, { body: "here is the page", files: [file.id] });

  await page.goto(`${h.url}/chats/${chat}`, { waitUntil: "networkidle0" });
  await page.click('button[aria-label="Open booking.html"]');
  const inner = await (await page.waitForSelector(".page-view iframe"))!.contentFrame();
  await inner.waitForFunction(() => document.querySelector("#c")?.textContent === "no cookies");
  await inner.click("#b");
  assert.equal(await inner.$eval("#b", (e) => e.textContent), "Booked");
  await shot("page-desk");
  await new Promise((r) => setTimeout(r, 2200));
  assert.equal(hits, 0, "nothing was sent to another site");
  await page.click('.page-view button[aria-label="Close"]');
  await waitFor(async () => !(await page.$(".page-view")), "it closes");

  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await page.goto(`${h.url}/chats/${chat}`, { waitUntil: "networkidle0" });
  await page.tap('button[aria-label="Open booking.html"]');
  await page.waitForSelector(".page-view iframe");
  await new Promise((r) => setTimeout(r, 500));
  await shot("page-phone");
  await page.setViewport({ width: 1360, height: 850 });

  await page.goto(`${h.url}/files`, { waitUntil: "networkidle0" });
  const [row] = await page.$$("xpath/.//*[self::button or self::tr or self::div][contains(., 'booking.html')][not(.//*[contains(., 'booking.html')]/*)]");
  await (row ?? (await page.$$("xpath/.//*[text()='booking.html']"))[0]).click();
  const [open] = await waitFor(async () => ((b) => b.length && b)(await page.$$("xpath/.//button[contains(., 'Open page')]")), "Open page in Files");
  await open.click();
  await page.waitForSelector(".page-view iframe");
});

test("Stop is next to what the agent does, and the chat says it stopped", async () => {
  await page.goto(`${h.url}/chats/${chat}`, { waitUntil: "networkidle0" });
  await api.post(`/api/chats/${chat}/messages`, { body: "!slow 30000\n!say finished" });
  await page.waitForSelector('.now button[aria-label="Stop Pip"]');
  await shot("stop-desk");
  await page.click('.now button[aria-label="Stop Pip"]');
  await waitText(/Pip was stopped and did not finish\./i, "the note");
  await waitFor(async () => !(await page.$(".now-stop")), "the button goes");
  await shot("stopped-desk");
});

test("code has a copy button, and steps of the work are folded under the answer", async () => {
  const code = `def a():\n    return "${"long ".repeat(40)}"`;
  say(`Here it is:\n\n\`\`\`python\n${code}\n\`\`\`\n\nDone.`, { steps: ["The first run stopped after 127 cases. I'll go on from there."] });
  await page.goto(`${h.url}/chats/${chat}`, { waitUntil: "networkidle0" });
  await page.waitForSelector(".md-code-copy");
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: { writeText: async (t: string) => void ((window as any).copied = t) } }));
  await page.click(".md-code-copy");
  await waitText(/Copied/, "copied");
  assert.equal(await page.evaluate(() => (window as any).copied), code);
  const folded = () => page.$eval(".msg-steps", (d) => (d as HTMLDetailsElement).open);
  assert.equal(await folded(), false);
  await shot("code-desk");
  await page.click(".msg-steps summary");
  await waitText(/127 cases/, "the steps");
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "long code doesn't widen the page");
  await shot("code-phone");
});

test("turning a tablet in a long chat works: the phone view comes and goes without an error", async () => {
  for (let i = 0; i < 80; i++) say(`Message number ${i}`);
  await page.goto(`${h.url}/chats/${chat}`, { waitUntil: "networkidle0" });
  for (const width of [390, 1360]) {
    await page.setViewport({ width, height: 850 });
    await new Promise((r) => setTimeout(r, 400));
  }
  assert.deepEqual(errors, []);
});
