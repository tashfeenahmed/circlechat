// SPDX-License-Identifier: AGPL-3.0-only
// Browser tests for the card an agent shows before it does something with a connected app.
// Run: npm run build && node --test e2e/app-approvals.e2e.ts   (CC_SHOTS=<folder> saves pictures)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { startApp, setupOwner, mockAgent, waitFor, Client, type Harness } from "../test/helpers.ts";
import { startFakeCatalog, type FakeCatalog } from "../test/fakeCatalog.ts";

const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SHOTS = process.env.CC_SHOTS ?? "";
let h: Harness, cat: FakeCatalog, browser: Browser, page: Page, api: Client, mia: any, chat: any, ownerId = "", samId = "";
const errors: string[] = [];
const posts: any[] = [];
const github = createServer((q, r) => {
  let raw = "";
  q.on("data", (c) => (raw += c));
  q.on("end", () => {
    if (q.method === "POST") posts.push({ path: q.url, body: JSON.parse(raw) });
    r.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(q.method === "POST" ? { number: 8, html_url: "https://github.test/8" } : { login: "shop", number: 7, title: "Basket is empty after sign-in", body: "Steps: add, sign in." }));
  });
});

const P = (props: string[]) => ({ type: "object", properties: Object.fromEntries(props.map((p) => [p, {}])) });
const T = (slug: string, name: string, tag: string, props: string[]) => ({ slug, name, description: name, tags: ["important", tag], input_parameters: P(props) });
const text = (p = page) => p.evaluate(() => document.body.innerText);
const cardText = (p = page) => p.evaluate(() => ([...document.querySelectorAll(".ap-card")].pop() as HTMLElement | undefined)?.innerText ?? "");
const cardSays = (re: RegExp, what: string, p = page) => waitFor(async () => re.test(await cardText(p)), what, 15_000, 100);
const press = async (label: string, p = page) => {
  const list = await p.$$(`xpath/.//*[contains(@class,'ap-card')]//button[normalize-space(.)='${label}']`);
  assert.ok(list.length, `button ${label}`);
  await list[list.length - 1].click();
};
/** The agent uses a tool for the owner. The answer comes when the card is answered. */
const use = (tool: string, args: unknown, ask?: string) => {
  if (ask) h.app.svc.insertMessage({ chatId: chat.id, authorType: "user", authorId: ownerId, kind: "text", body: ask, meta: {} });
  return h.app.gateway.call(tool, args, { agent: h.app.svc.agent(mia.id)!, chatId: chat.id, requester: { type: "user", id: ownerId } });
};
const says = (body: string) => h.app.svc.insertMessage({ chatId: chat.id, authorType: "agent", authorId: mia.id, kind: "text", body, meta: {} });
const shot = async (name: string, p = page) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  for (const [tag, width, height] of [["d", 1440, 900], ["p", 390, 844]] as const) {
    await p.setViewport({ width, height, deviceScaleFactor: 2 });
    await p.evaluate(() => [...document.querySelectorAll(".ap-card")].pop()?.scrollIntoView({ block: "center" }));
    await new Promise((r) => setTimeout(r, 500));
    await p.screenshot({ path: join(SHOTS, `ap-${name}-${tag}.png`) as `${string}.png` });
  }
  await p.setViewport({ width: 1440, height: 900 });
};
const connect = async (slug: string, identity = "agent") => {
  const start = await fetch(`${h.url}/api/catalog/connect`, { method: "POST", headers: { "content-type": "application/json", cookie: api.cookie }, body: JSON.stringify({ slug, identity }) });
  const bind = start.headers.getSetCookie().find((x) => x.startsWith("cc_cat_bind="))!.split(";")[0];
  const back = await fetch(((await start.json()) as any).url, { redirect: "manual" });
  await fetch(back.headers.get("location")!, { redirect: "manual", headers: { cookie: `${api.cookie}; ${bind}` } });
  const c = h.app.db.prepare("SELECT id FROM connections ORDER BY created_at DESC, rowid DESC").get() as any;
  await api.put(`/api/connections/${c.id}/grants`, { grants: [{ type: "chat", id: chat.id }] });
};

before(async () => {
  cat = await startFakeCatalog();
  cat.tools = {
    gmail: [T("GMAIL_SEND_EMAIL", "Send Email", "createHint", ["recipient_email", "cc", "bcc", "subject", "body", "is_html"]), T("GMAIL_CREATE_EMAIL_DRAFT", "Create Email Draft", "createHint", ["recipient_email", "subject", "body"])],
    googlecalendar: [T("GOOGLECALENDAR_CREATE_EVENT", "Create Event", "createHint", ["summary", "start_datetime", "end_datetime", "attendees", "location", "calendar_id"])],
  };
  await new Promise<void>((r) => github.listen(0, "127.0.0.1", r));
  h = await startApp({ composioBaseUrl: cat.apiBase, composioLogoHost: cat.logoHost, composioEnvKey: () => cat.key, approvalPatienceMs: 60_000 });
  await h.app.composio.syncCatalog(false);
  api = await setupOwner(h);
  ownerId = (h.app.db.prepare("SELECT id FROM users WHERE role = 'owner'").get() as any).id;
  await api.post("/api/users", { email: "sam@lumen.test", name: "Sam", role: "admin", password: "sam password" });
  samId = (h.app.db.prepare("SELECT id FROM users WHERE name = 'Sam'").get() as any).id;
  mia = await mockAgent(api, "mia", { name: "Mia", roleTitle: "Shop assistant", style: "leafy", colour: "coral" });
  chat = (await api.post("/api/chats", { name: "Shop", agents: [mia.id], users: [samId] })).json.chat;
  await connect("gmail", "user");
  await connect("googlecalendar");
  const gh = await api.post("/api/connections", { app: "github", name: "GitHub", secret: "t", identity: "agent", apiBase: `http://127.0.0.1:${(github.address() as AddressInfo).port}` });
  await api.put(`/api/connections/${gh.json.connection.id}/grants`, { grants: [{ type: "chat", id: chat.id }] });
  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
  page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  page.on("pageerror", (e) => errors.push(e.message));
  const [name, value] = api.cookie.split("=");
  await browser.setCookie({ name, value, domain: "127.0.0.1", path: "/" });
  await page.goto(`${h.url}/chats/${chat.id}`, { waitUntil: "networkidle0" });
});
after(async () => {
  await browser?.close();
  await h?.close();
  await cat?.close();
  github.close();
});

const BODY = "Hi Ana,\n\nyour order left our shop today. It should be with you on Tuesday, before noon.\n\nIf the box is too big for your letter box, the driver leaves it with a neighbour and puts a note on your door. You can change the day on the page of the delivery company until Monday evening.\n\nWrite to me if something is missing.\n\nWarm wishes\nTash";

test("a mail: the card shows from, to, cc, bcc, subject and the full text; only the owner of the account can approve", async () => {
  const run = use("gmail_send_email", { recipient_email: "ana@shop.test", cc: ["boss@shop.test"], bcc: ["me@lumen.test"], subject: "Your order is on its way", body: BODY }, "Write to Ana that her order left today");
  await cardSays(/Mia wants to send an email with Gmail/, "the card");
  const t = await cardText();
  for (const re of [/From: tash@lumen\.test/, /To: ana@shop\.test/, /Cc: boss@shop\.test/, /Bcc: me@lumen\.test/, /Subject: Your order is on its way/, /Warm wishes/, /Want a change\? Write it in the chat\./]) assert.match(t, re);
  assert.doesNotMatch(await text(), /gmail_send_email/);
  await shot("mail");

  // Sam is an admin in the same chat
  const sam = new Client(h.url);
  await sam.post("/api/login", { email: "sam@lumen.test", password: "sam password" });
  const ctx = await browser.createBrowserContext();
  const p = await ctx.newPage();
  await p.setViewport({ width: 1440, height: 900 });
  const [name, value] = sam.cookie.split("=");
  await ctx.setCookie({ name, value, domain: "127.0.0.1", path: "/" });
  await p.goto(`${h.url}/chats/${chat.id}`, { waitUntil: "networkidle0" });
  await cardSays(/This uses Tash's own account\. Only they can approve it\./, "Sam sees why", p);
  assert.doesNotMatch(await cardText(p), /Approve once/);
  assert.match(await cardText(p), /Deny/);
  await shot("mail-other-person", p);
  await ctx.close();

  await page.goto(`${h.url}/needs`, { waitUntil: "networkidle0" });
  await waitFor(async () => /Send an email[\s\S]*Warm wishes/.test(await text()), "Needs you");
  await shot("needs");
  await page.goto(`${h.url}/chats/${chat.id}`, { waitUntil: "networkidle0" });
  await cardSays(/Approve once/, "the card again");
  await press("Approve once");
  assert.equal((await run).isError, false);
  assert.equal(cat.runs.filter((r) => r.slug === "GMAIL_SEND_EMAIL").length, 1);
  says("Sent. Ana knows it now.");
  await cardSays(/Approved once by Tash/, "approved");
  await shot("mail-sent");
});

test("no: nothing is sent, and the card says who said no", async () => {
  const run = use("gmail_send_email", { recipient_email: "ana@shop.test", subject: "A gift", body: "Hello" }, "Offer Ana a gift");
  await cardSays(/A gift/, "the card");
  await press("Deny");
  assert.match((await run).text, /Tash said no, so you did not send an email with Gmail/);
  await cardSays(/Denied by Tash/, "denied");
  assert.equal(cat.runs.filter((r) => r.slug === "GMAIL_SEND_EMAIL").length, 1);
});

test("a closed card has no buttons after a reload", async () => {
  const run = use("gmail_send_email", { recipient_email: "ana@shop.test", subject: "Too late", body: "Hello" });
  await cardSays(/Too late/, "the card");
  const [ap] = (await api.get("/api/approvals?state=pending")).json.approvals;
  h.app.svc.decideApproval(ap.id, "expired", "", "system");
  assert.match((await run).text, /No one answered in time/);
  await page.reload({ waitUntil: "networkidle0" });
  await cardSays(/No answer in time, so no/, "it says how it ended");
  assert.doesNotMatch(await cardText(), /Approve once/);
  await shot("expired");
});

test("an event and an issue: plain fields, no ids", async () => {
  const run = use("googlecalendar_create_event", { summary: "Call with Ana", start_datetime: "2026-12-05T10:00:00", end_datetime: "2026-12-05T10:30:00", attendees: ["ana@shop.test"], location: "Phone", calendar_id: "primary" }, "Plan a call with Ana on Saturday at ten");
  await cardSays(/Mia wants to create an event in Google Calendar[\s\S]*Title: Call with Ana[\s\S]*Starts: Sat 5 Dec 2026, 10:00[\s\S]*Guests: ana@shop\.test/, "event");
  assert.doesNotMatch(await cardText(), /primary/);
  await shot("event");
  await press("Approve once");
  assert.equal((await run).isError, false);

  assert.match((await use("github_get_issue", { repo: "shop/web", number: 7 })).text, /Basket is empty/, "reading asks nothing");
  const issue = use("github_create_issue", { repo: "shop/web", title: "Basket is empty after sign-in", body: "1. Add a mug\n2. Sign in\n3. The basket is empty" }, "Report the basket problem on GitHub");
  await cardSays(/Mia wants to open an issue in GitHub[\s\S]*Repository: shop\/web[\s\S]*The basket is empty/, "issue");
  await shot("issue");
  await press("Approve once");
  assert.equal((await issue).isError, false);
  assert.equal(posts[0].body.title, "Basket is empty after sign-in");
});

test("works on its own: a draft runs with a note in plain words, a mail still asks", async () => {
  await api.patch(`/api/agents/${mia.id}`, { autonomy: "auto" });
  assert.equal((await use("gmail_create_email_draft", { recipient_email: "ana@shop.test", subject: "Hi", body: "Hi" }, "Prepare a mail to Ana, I send it myself")).isError, false);
  await waitFor(async () => /Mia did this without asking: write a draft with Gmail/.test(await text()), "the note");
  const run = use("gmail_send_email", { recipient_email: "ana@shop.test", subject: "Ask me", body: "Hello" });
  await cardSays(/Ask me[\s\S]*Always asks/, "still asks");
  await shot("own-mode");
  await press("Deny");
  await run;
  const html = await page.evaluate(() => [...document.querySelectorAll(".ap-card, .auto-note")].map((e) => (e as HTMLElement).innerText).join("\n"));
  assert.doesNotMatch(html, /[a-z]+_[a-z]+_[a-z]+|[\u2013\u2014]/, "no tool names, no dashes");
  assert.deepEqual(errors, []);
});
