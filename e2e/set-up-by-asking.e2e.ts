// SPDX-License-Identifier: AGPL-3.0-only
// Browser tests for "set up by asking". Run: npm run build && node --test e2e/set-up-by-asking.e2e.ts
// CC_SHOTS=<folder> also saves pictures of each state (scale 2, 1440 and 390 px).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { startApp, setupOwner, mockAgent, agentReply, waitFor, Client, type Harness } from "../test/helpers.ts";
import { startFakeCatalog, type FakeCatalog } from "../test/fakeCatalog.ts";

const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SHOTS = process.env.CC_SHOTS ?? "";
let h: Harness, cat: FakeCatalog, browser: Browser, page: Page, api: Client, pip: any;
const errors: string[] = [];

const text = (p: Page) => p.evaluate(() => document.body.innerText);
const waitText = (re: RegExp, what: string, p = page) => waitFor(async () => re.test(await text(p)), what, 20_000, 100);
const card = (p = page) => p.$$(".setup-card").then((l) => l[l.length - 1]);
const cardText = async (p = page) => (await card(p))?.evaluate((e) => (e as HTMLElement).innerText) ?? "";
const press = async (label: string, scope = ".setup-card", p = page) => {
  const list = await p.$$(`xpath/.//*[contains(@class,'${scope.slice(1)}')]//button[normalize-space(.)='${label}']`);
  assert.ok(list.length, `button ${label}`);
  await list[list.length - 1].click();
};
const say = async (chatId: string, agentId: string, body: string) => {
  const m = (await api.post(`/api/chats/${chatId}/messages`, { body })).json.message;
  return agentReply(api, chatId, agentId, m.ts);
};
/** The way a real conversation looks: a person asks, the agent uses the tool and answers in plain words. */
const talk = async (chat: any, agent: any, asks: string, tool: string, args: unknown, answer: string) => {
  const { svc, gateway } = h.app;
  const owner = h.app.db.prepare("SELECT id FROM users WHERE role = 'owner'").get() as { id: string };
  svc.insertMessage({ chatId: chat.id, authorType: "user", authorId: owner.id, kind: "text", body: asks, meta: {} });
  const r = await gateway.call(tool, args, { agent: svc.agent(agent.id)!, chatId: chat.id, requester: { type: "user", id: owner.id } });
  assert.equal(r.isError, false, r.text);
  svc.insertMessage({ chatId: chat.id, authorType: "agent", authorId: agent.id, kind: "text", body: answer, meta: {} });
};
const open = (path: string, p = page) => p.goto(h.url + path, { waitUntil: "networkidle0" });
const dm = async (agent: any) => (await api.post("/api/chats", { dmAgent: agent.id })).json.chat;
const shot = async (name: string) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  // the mock agent repeats what it was told: put a real answer there for the pictures
  if (h.app.db.prepare("UPDATE messages SET body = 'Thanks, I can use it now. I am working on it.' WHERE body LIKE 'pip got:%'").run().changes) await page.reload({ waitUntil: "networkidle0" });
  for (const [tag, width, height] of [["d", 1440, 900], ["p", 390, 844]] as const) {
    await page.setViewport({ width, height, deviceScaleFactor: 2 }); // no touch emulation: that would load the page again
    await page.evaluate(() => document.querySelector(".modal") || [...document.querySelectorAll(".setup-card")].pop()?.scrollIntoView({ block: "center" }));
    await new Promise((r) => setTimeout(r, 1700)); // the highlight of the message fades out
    await page.screenshot({ path: join(SHOTS, `ask-${name}-${tag}.png`) as `${string}.png` });
  }
  await page.setViewport({ width: 1440, height: 900 });
  await new Promise((r) => setTimeout(r, 200));
};

before(async () => {
  cat = await startFakeCatalog();
  h = await startApp({ composioBaseUrl: cat.apiBase, composioLogoHost: cat.logoHost, composioEnvKey: () => cat.key });
  await h.app.composio.syncCatalog(false);
  api = await setupOwner(h);
  pip = await mockAgent(api, "pip", { roleTitle: "Your first agent", style: "twin", colour: "mint", instructions: "Be friendly.\nKeep answers short.\nAsk before you send anything." });
  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
  page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  page.on("pageerror", (e) => errors.push(e.message));
  const [name, value] = api.cookie.split("=");
  await browser.setCookie({ name, value, domain: "127.0.0.1", path: "/" });
});
after(async () => {
  await browser?.close();
  await h?.close();
  await cat?.close();
});

test("Connect Gmail: one click, the sign-in, back in the same chat, and the agent carries on", async () => {
  const chat = await dm(pip);
  await open(`/chats/${chat.id}`);
  await talk(chat, pip, "Connect my Gmail and tell me what is urgent today", "app_connect", { app: "gmail", reason: "I will read today's mail and show you what is urgent." }, "Press Connect on the card. I start on your mail as soon as it is connected.");
  await waitText(/Connect Gmail/, "the card arrives live");
  await waitFor(async () => /Not now/.test(await cardText()), "buttons");
  const t = await cardText();
  assert.match(t, /I will read today's mail/);
  assert.match(t, /Pip will be able to read mail, create drafts, send mail and delete mail\./);
  await waitFor(async () => /Google will show the name Composio\. That is the service we use to connect apps\./.test(await cardText()), "what Google will show");
  const gap = await page.evaluate(() => {
    const c = document.querySelector(".setup-card")!.getBoundingClientRect();
    const next = document.querySelector(".setup-card")!.closest(".m")!.nextElementSibling!.querySelector(".bub")!.getBoundingClientRect();
    return next.top - c.bottom;
  });
  assert.ok(gap >= 8, `the card has room below it, not ${gap}px`);
  assert.ok(await page.$('.setup-card img[src="/apps/gmail.svg"]'), "the real logo");
  await shot("connect");

  // keyboard: the picks, then Connect
  await page.focus(".setup-picks select");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement).innerText), "Connect");
  await page.keyboard.press("Enter");
  await waitFor(() => page.url().includes(`/chats/${chat.id}?msg=`), "back in the same chat");
  await waitFor(async () => /Connected/.test(await cardText().catch(() => "")), "the card is done");
  assert.match(await cardText(), /tash@lumen\.test[\s\S]*Pip can use it in this chat\./);
  await waitText(/pip got: \[Note from CircleChat\] Gmail is connected/, "the agent was woken");
  h.app.db.prepare("UPDATE messages SET body = ? WHERE body LIKE 'pip got:%'").run("Done, I can read your mail now. Two messages need an answer today: the invoice from Northwind and the question from Maya.");
  if (SHOTS) await page.reload({ waitUntil: "networkidle0" });
  await shot("connected");
  assert.equal(await page.$(".setup-card button"), null, "no buttons on a finished card");
});

test("a cancelled sign-in shows on the card with Try again; Not now closes it", async () => {
  const wren = await mockAgent(api, "wren", { style: "leafy", colour: "coral", roleTitle: "Planner" });
  const chat = await dm(wren);
  await talk(chat, wren, "Put my week in Notion", "app_connect", { app: "notion", reason: "I will make a page for your week." }, "Please connect Notion on the card first.");
  await open(`/chats/${chat.id}`);
  await waitFor(async () => /Use a token/.test(await cardText()), "the other way is there");
  cat.outcome = "cancelled";
  await press("Connect");
  await waitFor(async () => /The sign-in was cancelled\./.test(await cardText().catch(() => "")), "the reason");
  assert.match(await cardText(), /Try again/);
  await shot("failed");
  cat.outcome = "ok";
  // the token form opens over the chat
  await press("Use a token");
  await page.waitForSelector('.modal input[type="password"]');
  assert.match(await page.$eval(".modal", (e) => (e as HTMLElement).innerText), /Connect Notion[\s\S]*The token stays in the vault/);
  await shot("token");
  await page.keyboard.press("Escape");
  await waitFor(async () => !(await page.$(".modal")), "sheet closed");
  await press("Not now");
  await waitFor(async () => /You chose Not now\./.test(await cardText()), "declined");
  await shot("not-now");
});

test("a key app opens its form over the chat, and the key never shows in the chat", async () => {
  const chat = (await api.post("/api/chats", { name: "Research", agents: [pip.id] })).json.chat;
  await talk(chat, pip, "Search the web for our competitors", "app_connect", { app: "tavily" }, "Connect Tavily on the card, then I search.");
  await open(`/chats/${chat.id}`);
  await waitFor(async () => /Connect/.test(await cardText()), "card");
  await page.select(".setup-picks select", "agent");
  await press("Connect");
  const input = await page.waitForSelector("#ck-api_key");
  await input!.type("tvly-secret-1");
  await press("Connect", ".modal");
  await waitFor(async () => /Pip can use it everywhere Pip works\./.test(await cardText()), "connected everywhere");
  assert.ok(!(await text(page)).includes("tvly-secret-1"));
  const g = h.app.db.prepare("SELECT target_type, target_id FROM grants ORDER BY rowid DESC LIMIT 1").get() as any;
  assert.deepEqual({ ...g }, { target_type: "agent", target_id: pip.id });
});

test("allow an app that is connected already", async () => {
  const chat = (await api.post("/api/chats", { name: "Support", agents: [pip.id] })).json.chat;
  await talk(chat, pip, "Look for the refund mail from Sam", "app_connect", { app: "gmail", reason: "I will look for the mail from Sam." }, "Gmail is connected, but I can't use it in this chat yet.");
  await open(`/chats/${chat.id}`);
  await waitFor(async () => /Let Pip use Gmail here[\s\S]*Allow/.test(await cardText()), "allow card");
  await shot("allow");
  await press("Allow");
  await waitFor(async () => /Connected/.test(await cardText()), "allowed");
});

test("no way to connect yet: it says what an admin must do, with the button for it", async () => {
  const chat = (await api.post("/api/chats", { name: "Files", agents: [pip.id] })).json.chat;
  await talk(chat, pip, "Find the contract in my Drive", "app_connect", { app: "google drive" }, "Google Drive can't be connected yet. The card says what an admin must do.");
  await open(`/chats/${chat.id}`);
  await waitFor(async () => /An admin must set up Google first/.test(await cardText()), "the text");
  await shot("needs-admin");
  await press("Set up Google");
  await waitFor(() => page.url().endsWith("/settings/oauth"), "the right settings page");
});

test("make an agent: preview, edit first, create, and open its chat", async () => {
  const chat = await dm(pip);
  const instructions = [
    "You answer the mail that customers send to support.",
    "",
    "Read every new mail. Answer questions about orders, delivery and returns.",
    "Write short, warm answers in plain English. Use the customer's first name.",
    "Never promise a refund. Ask Tash first when a customer wants money back.",
    "",
    "Show me each answer before you send it. I say yes or change it.",
    "When a customer is angry, say sorry once and give the next step.",
    "At five o'clock, tell me what is still open.",
  ].join("\n");
  await talk(chat, pip, "Make me an agent that answers support mail", "agent_create", { name: "Mia", job: "Answers support mail", instructions }, "Here is Mia. Look at the card and press Create if you like it.");
  await open(`/chats/${chat.id}`);
  await waitFor(async () => /New agent: Mia[\s\S]*Create/.test(await cardText()), "preview");
  assert.ok(await page.$(".setup-text.short"), "a long text is folded");
  await shot("new-agent");
  await press("Show all");
  assert.equal(await page.$(".setup-text.short"), null);
  await press("Edit first");
  const job = await page.waitForSelector("#sa-job");
  await shot("new-agent-edit");
  await job!.click({ count: 3 });
  await job!.type("Answers customer mail");
  await press("Create", ".modal");
  await waitFor(async () => /Created[\s\S]*Open chat with Mia/.test(await cardText()), "created");
  await shot("agent-created");
  await press("Open chat with Mia");
  await waitText(/Hi Tash! I'm Mia\. My job: Answers customer mail\. What should I start with\?/, "hello");
  await shot("agent-hello");
});

test("change an agent: old and new are clear, and Save changes it", async () => {
  const chat = await dm(pip);
  await talk(chat, pip, "From now on, answer in Spanish and stop asking before you send", "agent_update", { job: "Your Spanish-speaking agent", instructions: "Be friendly.\nKeep answers short.\nAnswer in Spanish." }, "This is how I would work from now on. Press Save if it is right.");
  await open(`/chats/${chat.id}`);
  await waitFor(async () => /Change Pip[\s\S]*Save/.test(await cardText()), "change card");
  assert.equal(await (await card()).$$eval(".diff-del", (l) => l.length), 1);
  assert.equal(await (await card()).$$eval(".diff-add", (l) => l.length), 1);
  await shot("change-agent");
  await press("Save");
  await waitFor(async () => /Saved/.test(await cardText()), "saved");
  assert.match((await api.get(`/api/agents/${pip.id}`)).json.agent.instructions, /Spanish/);
});

test("a member sees who to ask, and no buttons; an old card says so", async () => {
  await api.post("/api/users", { email: "sam@lumen.test", name: "Sam", role: "member", password: "member password" });
  const sam = new Client(h.url);
  await sam.post("/api/login", { email: "sam@lumen.test", password: "member password" });
  const samId = (h.app.db.prepare("SELECT id FROM users WHERE name = 'Sam'").get() as any).id;
  const chat = (await api.post("/api/chats", { name: "Shop", agents: [pip.id], users: [samId] })).json.chat;
  await talk(chat, pip, "Post the news in Slack", "app_connect", { app: "slack", reason: "I will post the news in your channel." }, "Someone must connect Slack first.");
  const ctx = await browser.createBrowserContext();
  const p = await ctx.newPage();
  await p.setViewport({ width: 1440, height: 900 });
  const [name, value] = sam.cookie.split("=");
  await ctx.setCookie({ name, value, domain: "127.0.0.1", path: "/" });
  await open(`/chats/${chat.id}`, p);
  await waitFor(async () => /Ask an admin to connect Slack\./.test(await cardText(p)), "member text");
  assert.equal(await p.$(".setup-card button"), null);
  const own = page;
  page = p;
  await shot("member");
  page = own;
  // the owner connects: the member sees it live
  await open(`/chats/${chat.id}`);
  await waitFor(async () => /Not now/.test(await cardText()), "owner card");
  await press("Connect");
  await waitFor(async () => /Connected/.test(await cardText(p)), "live for all in the chat");
  await ctx.close();

  await talk(chat, pip, "And Trello?", "app_connect", { app: "trello" }, "Here is the card.");
  h.app.db.prepare("UPDATE messages SET meta = json_set(meta, '$.expiresAt', 5) WHERE body = 'Connect Trello'").run();
  await open(`/chats/${chat.id}`);
  await waitFor(async () => /Expired[\s\S]*Ask Pip again/.test(await cardText()), "expired");
});

test("Settings, Apps: one tap for Gmail, sign-in or token for Linear and GitHub, no dead ends", async () => {
  cat.setManaged("twilio", false);
  await open("/settings/apps");
  await waitText(/All apps/, "apps");
  const tile = (id: string, p = page) => p.waitForSelector(`#builtin-app-${id}`);
  const tileText = async (id: string) => (await tile(id))!.evaluate((e) => (e as HTMLElement).innerText);
  assert.match(await tileText("gmail"), /Connected/, "connected through the catalog counts too");
  await shot("settings-apps");
  // a sign-in and a token form
  await (await (await tile("github"))!.$("button"))!.click();
  await waitText(/Use a token instead/, "both ways");
  await shot("settings-two-ways");
  await press("Use a token instead", ".modal");
  await waitText(/Repositories/, "the GitHub form");
  await page.keyboard.press("Escape");
  // a token only app goes to its form
  await (await (await tile("twilio"))!.$("button"))!.click();
  await waitText(/Connect Twilio[\s\S]*Get a token/, "token form");
  await page.keyboard.press("Escape");
  // one tap, after a word about what Google shows
  await (await (await tile("google_calendar"))!.$("button"))!.click();
  await waitText(/Google will show the name Composio/, "the name on Google's page");
  assert.ok(!/Use a token instead/.test(await text(page)));
  await shot("settings-google");
  await press("Sign in", ".modal");
  await waitFor(async () => /Connected/.test(await tileText("google_calendar").catch(() => "")), "signed in and back in Settings");
  assert.match(page.url(), /\/settings\/apps/);
});

test("cards fit a phone and stay on the screen, nothing breaks", async () => {
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  for (const c of (await api.get("/api/chats")).json.chats) {
    await open(`/chats/${c.id}`);
    await page.waitForSelector(".composer, .thread, textarea");
    const wide = await page.evaluate(() => [...document.querySelectorAll(".setup-card, .setup-card *")].filter((e) => e.getBoundingClientRect().right > innerWidth + 1).length);
    assert.equal(wide, 0, `chat ${c.name}`);
    const html = await page.evaluate(() => [...document.querySelectorAll(".setup-card")].map((e) => e.innerHTML).join(""));
    assert.ok(!/[\u2013\u2014]/.test(html), "no dashes");
  }
  assert.deepEqual(errors, []);
});
