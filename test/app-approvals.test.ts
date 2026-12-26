// SPDX-License-Identifier: AGPL-3.0-only
// A connected app acts as a person. What the card says before it does, who may say yes, and what
// happens after yes, no, a change, no answer and a restart. The catalog here is a fake one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { startApp, setupOwner, mockAgent, agentReply, waitFor, Client } from "./helpers.ts";
import { startFakeCatalog } from "./fakeCatalog.ts";
import { DEFAULT_ALWAYS_ASK_RULES, matchesAlwaysAsk } from "../server/src/approvals.ts";
import { getChanges, postReads } from "../server/src/outward.ts";
import { cardWords, htmlToText, phraseOf, readableTime } from "../server/src/toolWords.ts";
import { preset } from "../server/src/apps.ts";

const P = (props: string[]) => ({ type: "object", properties: Object.fromEntries(props.map((p) => [p, {}])) });
const T = (slug: string, name: string, tags: string[], props: string[]) => ({ slug, name, description: name, tags: ["important", ...tags], input_parameters: P(props) });
const GMAIL = [
  T("GMAIL_FETCH_EMAILS", "Fetch Emails", ["readOnlyHint"], ["query"]),
  T("GMAIL_SEND_EMAIL", "Send Email", ["createHint"], ["recipient_email", "extra_recipients", "cc", "bcc", "subject", "body", "is_html"]),
  T("GMAIL_CREATE_EMAIL_DRAFT", "Create Email Draft", ["createHint"], ["recipient_email", "subject", "body"]),
  T("GMAIL_SEND_DRAFT", "Send Draft", ["createHint"], ["draft_id"]),
];
const CALENDAR = [T("GOOGLECALENDAR_CREATE_EVENT", "Create Event", ["createHint"], ["summary", "start_datetime", "attendees", "calendar_id"])];
const DRAFT = { id: "r-1", message: { id: "m1", payload: { mimeType: "text/plain", headers: [{ name: "To", value: "Ana <ana@shop.test>" }, { name: "Cc", value: "boss@shop.test" }, { name: "Subject", value: "Your order" }], body: { data: Buffer.from("Hi Ana,\nit left today.").toString("base64url") } } } };

async function world(o: { approvalPatienceMs?: number; approvalTtlMs?: number; autonomy?: string; identity?: string } = {}) {
  const cat = await startFakeCatalog();
  cat.tools = { gmail: GMAIL, googlecalendar: CALENDAR };
  cat.results = { GMAIL_GET_DRAFT: () => DRAFT, GMAIL_SEND_EMAIL: () => ({ id: "sent-1" }), GMAIL_SEND_DRAFT: () => ({ id: "sent-2" }) };
  const h = await startApp({ ...o, composioBaseUrl: cat.apiBase, composioLogoHost: cat.logoHost, composioEnvKey: () => cat.key });
  const owner = await setupOwner(h);
  await owner.post("/api/users", { email: "sam@lumen.test", name: "Sam", role: "admin", password: "sam password" });
  const sam = new Client(h.url);
  await sam.post("/api/login", { email: "sam@lumen.test", password: "sam password" });
  await h.app.composio.syncCatalog(false);
  const samId = (h.app.db.prepare("SELECT id FROM users WHERE name = 'Sam'").get() as any).id;
  const pip = await mockAgent(owner, "pip", { name: "Pip" });
  if (o.autonomy) await owner.patch(`/api/agents/${pip.id}`, { autonomy: o.autonomy });
  const chat = (await owner.post("/api/chats", { name: "Shop", users: [samId], agents: [pip.id] })).json.chat;
  const connect = async (slug: string, identity = o.identity ?? "agent") => {
    const start = await fetch(`${h.url}/api/catalog/connect`, { method: "POST", headers: { "content-type": "application/json", cookie: owner.cookie }, body: JSON.stringify({ slug, identity }) });
    const bind = start.headers.getSetCookie().find((x) => x.startsWith("cc_cat_bind="))!.split(";")[0];
    const back = await fetch(((await start.json()) as any).url, { redirect: "manual" });
    await fetch(back.headers.get("location")!, { redirect: "manual", headers: { cookie: `${owner.cookie}; ${bind}` } });
    const c = h.app.db.prepare("SELECT id FROM connections ORDER BY created_at DESC, rowid DESC").get() as any;
    await owner.put(`/api/connections/${c.id}/grants`, { grants: [{ type: "chat", id: chat.id }] });
    return c.id as string;
  };
  const say = async (body: string, who = owner) => (await who.post(`/api/chats/${chat.id}/messages`, { body })).json.message;
  const pending = async (n = 1) =>
    waitFor(async () => {
      const l = (await owner.get("/api/approvals?state=pending")).json.approvals;
      return l.length >= n ? l : undefined;
    }, "a card");
  const messages = async () => (await owner.get(`/api/chats/${chat.id}/messages`)).json.messages as any[];
  const reply = async (after: any) => (await agentReply(owner, chat.id, pip.id, after.ts)).body as string;
  const sent = () => cat.runs.filter((r) => /SEND/.test(r.slug));
  return { h, cat, owner, sam, pip, chat, connect, say, pending, messages, reply, sent, close: async () => (await h.close(), await cat.close()) };
}
const MAIL = { recipient_email: "ana@shop.test", cc: ["boss@shop.test"], bcc: ["me@lumen.test"], subject: "Your order", body: `<p>Hi Ana,</p><p>${"It left today. ".repeat(12)}</p><p>See <a href="https://track.test/9">this page</a></p>`, is_html: true };

test("what reaches other people always asks, by its real name and by what a raw request does; the rest stays quiet", () => {
  const ask = (name: string, args?: any, http?: any, category: any = "write") => !!matchesAlwaysAsk({ name, category, args, http }, DEFAULT_ALWAYS_ASK_RULES);
  const post = (host: string, path: string, body?: any) => ask("app_post", { path, body }, { method: "POST", host });
  for (const n of ["gmail_reply_to_thread", "outlook_send_draft", "gmail_update_vacation_settings", "googledrive_create_permission", "sendgrid_send_email", "twilio_send_message", "files__sendEmail", "mailchimp_send_campaign"]) assert.ok(ask(n), n);
  assert.ok(ask("googlecalendar_create_event", { summary: "Call", attendees: ["ana@shop.test"] }), "an invite goes to a guest");
  assert.ok(ask("gcal_create_event", { summary: "Call", attendees: "ana@shop.test" }));
  assert.ok(post("api.resend.com", "/emails", { to: "ana@shop.test" }));
  assert.ok(post("api.twilio.com", "/2010-04-01/Accounts/AC1/Messages.json", { To: "+353" }));
  assert.ok(ask("composio_multi_execute_tool", { tools: [{ tool_slug: "GMAIL_SEND_EMAIL", arguments: {} }] }), "a send inside a batch");
  for (const n of ["gmail_create_email_draft", "outlook_create_draft_reply", "gmail_add_label_to_email", "github_create_issue", "notion_create_page"]) assert.ok(!ask(n), n);
  assert.ok(!ask("googlecalendar_create_event", { summary: "Focus" }), "an event for yourself");
  assert.ok(!ask("composio_multi_execute_tool", { tools: [{ tool_slug: "GMAIL_CREATE_EMAIL_DRAFT", arguments: {} }] }));
  assert.equal(getChanges("/chat.postMessage?channel=C1&text=hi"), true);
  assert.equal(getChanges("/conversations.list"), false);
  assert.equal(postReads("notion", "/search", { query: "x" }), true);
  assert.equal(postReads("notion", "/pages", {}), false);
});

test("words for people: no tool names, readable dates, and links in a mail keep their address", () => {
  assert.equal(phraseOf({ name: "gmail_send_email", app: "Gmail", label: "Send Email" }), "send an email with Gmail");
  assert.equal(phraseOf({ name: "gmail_send_email_ab12", policyTool: "gmail_send_email", app: "Gmail" }), "send an email with Gmail");
  assert.equal(phraseOf({ name: "github_create_issue", app: "GitHub" }), "open an issue in GitHub");
  assert.equal(phraseOf({ name: "files__write_note", app: "Files" }), "write note in Files");
  assert.equal(readableTime("2026-12-05T10:00:00Z"), "Sat 5 Dec 2026, 10:00 (UTC)");
  assert.equal(htmlToText('<style>x</style><p>A &amp; B</p><a href="https://evil.test">https://bank.test</a>'), "A & B\nhttps://bank.test (https://evil.test)");
  const e = cardWords({ name: "googlecalendar_create_event", app: "Google Calendar" }, { summary: "Call", start_datetime: "2026-12-05T10:00:00", attendees: ["ana@shop.test"], calendar_id: "primary" });
  assert.deepEqual(e.fields, [{ label: "Title", value: "Call" }, { label: "Starts", value: "Sat 5 Dec 2026, 10:00" }, { label: "Guests", value: "ana@shop.test" }]);
});

test("a send asks even when the agent works on its own; the card shows everybody and the full text; a draft does not ask", async () => {
  const w = await world({ autonomy: "auto" });
  try {
    await w.connect("gmail");
    const d = await w.say(`!tool gmail_create_email_draft ${JSON.stringify({ recipient_email: "ana@shop.test", subject: "Hi", body: "Hello" })}`);
    await w.reply(d);
    assert.equal(w.cat.runs.at(-1)!.slug, "GMAIL_CREATE_EMAIL_DRAFT");
    const note = (await w.messages()).find((m) => m.kind === "auto_action");
    assert.equal(note.body, "Pip did this without asking: write a draft with Gmail");

    const m = await w.say(`!tool gmail_send_email ${JSON.stringify(MAIL)}`);
    const [ap] = await w.pending();
    assert.equal(ap.title, "Pip wants to send an email with Gmail");
    const e = ap.detail.emailPreview;
    assert.deepEqual([e.from, e.to, e.cc, e.bcc, e.subject], ["tash@lumen.test", ["ana@shop.test"], ["boss@shop.test"], ["me@lumen.test"], "Your order"]);
    assert.ok(e.body.includes("It left today. ".repeat(11)), "the full text");
    assert.match(e.body, /this page \(https:\/\/track\.test\/9\)/);
    assert.equal(w.sent().length, 0, "nothing is sent before the yes");
    await w.owner.post(`/api/approvals/${ap.id}/decide`, { decision: "allow_once" });
    await w.reply(m);
    assert.equal(w.sent().length, 1);

    // a draft that is sent by its id: the card gets the draft
    const s = await w.say('!tool gmail_send_draft {"draft_id":"r-1"}');
    const [ap2] = await w.pending();
    assert.deepEqual(ap2.detail.emailPreview, { from: "tash@lumen.test", to: ["Ana <ana@shop.test>"], cc: ["boss@shop.test"], subject: "Your order", body: "Hi Ana,\nit left today." });
    // no: the agent hears it in words, and the card says it
    await w.owner.post(`/api/approvals/${ap2.id}/decide`, { decision: "deny" });
    const no = await w.reply(s);
    assert.match(no, /Tash said no, so you did not send a draft with Gmail\. Nothing was done or sent/);
    assert.equal(w.sent().length, 1);

    // the draft can't be read: the card says so
    w.cat.results.GMAIL_GET_DRAFT = () => {
      throw new Error("not found");
    };
    const s3 = await w.say('!tool gmail_send_draft {"draft_id":"r-2"}');
    const [ap3] = await w.pending();
    assert.match(ap3.detail.words.note, /could not be loaded/);
    await w.owner.post(`/api/approvals/${ap3.id}/decide`, { decision: "deny" });
    await w.reply(s3);
  } finally {
    await w.close();
  }
});

test("no answer: the agent goes on, a late yes sends once and is told, a change makes a new card in place of the old one", async () => {
  const w = await world({ approvalPatienceMs: 300 });
  try {
    const conn = await w.connect("gmail");
    const m = await w.say(`!tool gmail_send_email ${JSON.stringify(MAIL)}`);
    const [ap] = await w.pending();
    const first = await w.reply(m);
    assert.match(first, /waits for a person\. You did not send an email with Gmail yet/);
    const at = (await w.messages()).at(-1);
    await w.owner.post(`/api/approvals/${ap.id}/decide`, { decision: "allow_once" });
    assert.match(await w.reply(at), /said yes on your card, and it is done now/);
    assert.equal(w.sent().length, 1, "sent once");

    // "change it" while a card waits
    const m2 = await w.say(`!tool gmail_send_email ${JSON.stringify(MAIL)}`);
    const [old] = await w.pending();
    await w.reply(m2);
    const m3 = await w.say(`!tool gmail_send_email ${JSON.stringify({ ...MAIL, subject: "Your order is on its way" })}`);
    const [now] = await waitFor(async () => {
      const l = (await w.owner.get("/api/approvals?state=pending")).json.approvals;
      return l[0]?.id !== old.id ? l : undefined;
    }, "the new card");
    assert.equal(now.detail.emailPreview.subject, "Your order is on its way");
    assert.equal((await w.owner.post(`/api/approvals/${old.id}/decide`, { decision: "allow_once" })).status, 409, "the old card can't send any more");
    const card = (await w.messages()).find((x) => x.meta?.approvalId === old.id);
    assert.equal(card.meta.state, "cancelled");
    assert.match(card.meta.reason, /newer card/);
    await w.reply(m3);

    // disconnected before the yes: nothing goes out
    const last = (await w.messages()).at(-1);
    await w.owner.del(`/api/connections/${conn}`);
    await w.owner.post(`/api/approvals/${now.id}/decide`, { decision: "allow_once" });
    assert.match(await w.reply(last), /not connected for you any more/);
    assert.equal(w.sent().length, 1);
  } finally {
    await w.close();
  }
});

test("someone writes while a card waits: the agent goes on with them at once", async () => {
  const w = await world({ approvalPatienceMs: 60_000 });
  try {
    await w.connect("gmail");
    const m = await w.say(`!tool gmail_send_email ${JSON.stringify(MAIL)}`);
    await w.pending();
    const m2 = await w.say("!say on it");
    assert.match(await w.reply(m), /waits for a person/);
    assert.match(await w.reply(m2), /on it|waits for a person/);
    await waitFor(async () => (await w.messages()).some((x) => x.body === "on it"), "the second answer");
  } finally {
    await w.close();
  }
});

test("time runs out: the agent says it was not sent, and the card is closed for everybody, also after a restart", async () => {
  const w = await world({ approvalTtlMs: 700 });
  try {
    await w.connect("gmail");
    const m = await w.say(`!tool gmail_send_email ${JSON.stringify(MAIL)}`);
    const [ap] = await w.pending();
    assert.match(await w.reply(m), /No one answered in time, so you did not send an email with Gmail\. Nothing was done or sent/);
    const card = (await w.messages()).find((x) => x.meta?.approvalId === ap.id);
    assert.equal(card.meta.state, "expired", "the card in the chat must not keep its buttons");
    assert.equal(w.sent().length, 0);

    const left = w.h.app.svc.createApproval({ agentId: w.pip.id, chatId: w.chat.id, source: "gateway", title: "x", detail: {}, options: [] });
    w.h.app.runtime.resume();
    assert.equal(w.h.app.svc.approval(left.id).state, "cancelled", "nobody waits for this answer after a restart");
  } finally {
    await w.close();
  }
});

test("a personal account: only its owner can say yes, others can stop it; nobody else can sign it in again", async () => {
  const w = await world({ identity: "user" });
  try {
    const conn = await w.connect("gmail");
    await w.owner.put(`/api/connections/${conn}/grants`, { grants: [{ type: "chat", id: w.chat.id }] });
    const m = await w.say(`!tool gmail_send_email ${JSON.stringify(MAIL)}`);
    const [ap] = await w.pending();
    const no = await w.sam.post(`/api/approvals/${ap.id}/decide`, { decision: "allow_once" });
    assert.equal(no.status, 403);
    assert.match(no.json.error, /own account\. Only they can approve it/);
    assert.equal(w.sent().length, 0);
    assert.equal((await w.sam.post(`/api/approvals/${ap.id}/decide`, { decision: "deny" })).status, 200);
    assert.match(await w.reply(m), /Sam said no/);
    assert.equal((await w.sam.post("/api/catalog/connect", { slug: "gmail", reconnectId: conn })).status, 403);
  } finally {
    await w.close();
  }
});

test("a second account keeps its own tools and says which account; an expired one asks for a new sign-in by card", async () => {
  const w = await world();
  try {
    await w.connect("gmail");
    const m = await w.say('!tool app_connect {"app":"gmail","another_account":true,"reason":"So I can read both"}');
    await w.reply(m);
    assert.ok((await w.messages()).some((x) => x.kind === "connect" && x.body === "Connect another Gmail account"));
    w.cat.results.GMAIL_FETCH_EMAILS = () => {
      throw new Error("invalid_grant: token expired");
    };
    const e = await w.say('!tool gmail_fetch_emails {"query":"x"}');
    const said = await w.reply(e);
    assert.match(said, /Call app_connect for this app now/);
    assert.doesNotMatch(said, /in Settings, Apps/);
  } finally {
    await w.close();
  }
});

test("the Gmail sign-in asks for mail only, and the card says what Google will show", async () => {
  const w = await world();
  try {
    const m = await w.say('!tool app_connect {"app":"gmail","reason":"So I can read your mail"}');
    await w.reply(m);
    const card = (await w.messages()).find((x) => x.kind === "connect")!;
    assert.deepEqual(card.meta.abilities, ["Can read mail", "Can create drafts", "Can send mail", "Can delete mail"]);
    const step = (await w.owner.get(`/api/setup-cards/${card.id}/step`)).json.step;
    assert.equal(step.note, "Google will show the name Composio. That is the service we use to connect apps.");
    assert.deepEqual(w.cat.authConfigs[0].auth_config, { type: "use_composio_managed_auth", name: "CircleChat gmail limited", credentials: { scopes: "https://mail.google.com/" } });
    await w.connect("gmail");
    assert.deepEqual(w.cat.sessions.at(-1).auth_configs, { gmail: "ac_1" });
    await w.connect("googlecalendar");
    assert.equal(w.cat.sessions.at(-1).auth_configs, undefined);
  } finally {
    await w.close();
  }
});

test("own Google app: a mail is readable, two accounts have different tools, a subject with accents is coded", async () => {
  const raw = (preset("gmail") as any).actions.find((a: any) => a.tool === "gmail_send_message").buildRequest({ to: "a@b.test", subject: "Café für alle", body: "x" }).body.raw;
  const head = Buffer.from(raw, "base64url").toString("utf8").split("\r\n\r\n")[0];
  assert.match(head, /^[\x20-\x7e\r\n]*$/);
  assert.equal(Buffer.from(/=\?UTF-8\?B\?(.+?)\?=/.exec(head)![1], "base64").toString("utf8"), "Café für alle");

  const google = createServer((_q, r) => r.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...DRAFT.message, filler: "x".repeat(9000) })));
  await new Promise<void>((r) => google.listen(0, "127.0.0.1", r));
  const w = await world();
  try {
    const gw = w.h.app.gateway;
    for (const n of [1, 2]) {
      const sec = gw.putSecret(`t${n}`, JSON.stringify({ accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3600_000 }));
      w.h.app.db
        .prepare("INSERT INTO connections(id, app, name, identity, owner_user_id, secret_id, config, status, created_at) VALUES(?,?,?,?,?,?,?,?,?)")
        .run(`conn_ab${n}xyz`, "oauth", n === 1 ? "Gmail" : "Gmail (2)", "agent", "", sec, JSON.stringify({ preset: "gmail", provider: "google", accountEmail: `me${n}@lumen.test`, baseUrl: `http://127.0.0.1:${(google.address() as AddressInfo).port}` }), "ok", n);
      gw.setGrants("connection", `conn_ab${n}xyz`, [{ type: "chat", id: w.chat.id }]);
    }
    gw.getOAuthAccessToken = async () => "a";
    const ctx = { agent: w.h.app.svc.agent(w.pip.id)!, chatId: w.chat.id, requester: { type: "user", id: "" } };
    const names = (await gw.toolsFor(ctx)).map((t) => t.name).filter((n) => n.startsWith("gmail_send_message"));
    assert.deepEqual(names, ["gmail_send_message", "gmail_send_message_ab2x"]);
    const m = await w.say('!tool gmail_get_message {"id":"m1"}');
    const said = await w.reply(m);
    assert.match(said, /To: Ana <ana@shop\.test>/);
    assert.match(said, /it left today/);
  } finally {
    await w.close();
    google.close();
  }
});
