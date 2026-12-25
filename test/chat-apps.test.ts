// SPDX-License-Identifier: AGPL-3.0-only
// One-click Slack and Microsoft Teams on a hosted workspace: a fake control plane and a
// fake Slack Web API, no network. The control plane's own checks are tested in its repo.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { WebSocketServer } from "ws";
import { startApp, setupOwner, mockAgent, waitFor, fakeServer, Client, type Harness } from "./helpers.ts";
import { setHosting } from "../server/src/hosting.ts";
import { setAutoApprovalsEnabled } from "../server/src/approvals.ts";
import { slackToText, markdownToSlack, splitText } from "../server/src/bridges/chatApps.ts";

const SECRET = "shared-hosting-secret";

interface World {
  h: Harness;
  c: Client;
  agent: any;
  /** chat.postMessage calls that reached Slack */
  posts: any[];
  /** replies sent through the control plane to Teams */
  teams: any[];
  slack: { calls: any[]; answer: Record<string, any> };
  cloud: { calls: any[]; answer: Record<string, any> };
  event(e: any, opts?: { ts?: number; secret?: string }): Promise<number>;
  say(over?: any): Promise<number>;
  close(): Promise<void>;
}

async function world(): Promise<World> {
  const slackAnswer: Record<string, any> = {
    "users.info": { ok: true, user: { real_name: "Mia Stone", profile: { display_name: "Mia" } } },
    "conversations.list": {
      ok: true,
      channels: [
        { id: "C1", name: "support", num_members: 5, is_private: false },
        { id: "C2", name: "secret", num_members: 2, is_private: true },
        { id: "C3", name: "general", num_members: 31, is_private: false },
      ],
    },
  };
  const slack = await fakeServer((r) => ({ body: slackAnswer[r.url.slice(1)] ?? { ok: true } }));
  const cloudAnswer: Record<string, any> = {
    "GET ": { body: { slack: true, teams: { appUrl: "https://teams.microsoft.com/l/app/bot", packageUrl: "https://cloud.test/app.zip" } } },
    "POST /slack/start": { body: { url: "https://slack.com/oauth/v2/authorize?state=s" } },
    "POST /slack/claim": { body: { token: "xoxb-secret-token", teamId: "T1", teamName: "Lumen", botUserId: "UBOT" } },
    "POST /teams/code": { body: { command: "link ABCD2345", expiresAt: Date.now() + 900_000 } },
  };
  const cloud = await fakeServer((r) => cloudAnswer[`${r.method} ${r.url.replace("/api/hosted/inst1/chat-apps", "")}`] ?? { body: { ok: true } });
  const h = await startApp({ slackApiUrl: slack.url });
  const c = await setupOwner(h);
  const agent = await mockAgent(c, "juno");
  setHosting(h.app, { consoleUrl: cloud.url, instanceId: "inst1", secret: SECRET });
  let n = 0;
  const w: World = {
    h,
    c,
    agent,
    slack: { calls: slack.calls, answer: slackAnswer },
    cloud: { calls: cloud.calls, answer: cloudAnswer },
    get posts() {
      return slack.calls.filter((x) => x.url === "/chat.postMessage").map((x) => Object.fromEntries(new URLSearchParams(x.body)));
    },
    get teams() {
      return cloud.calls.filter((x) => x.url.endsWith("/teams/send")).map((x) => x.body);
    },
    async event(e, { ts = Math.floor(Date.now() / 1000), secret = SECRET } = {}) {
      const body = JSON.stringify(e);
      const sig = createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex");
      const r = await fetch(h.url + "/api/chat-apps/events", {
        method: "POST",
        body,
        headers: { "x-circlechat-timestamp": String(ts), "x-circlechat-signature": `v0=${sig}` },
      });
      return r.status;
    },
    say: (over = {}) =>
      w.event({
        id: `slack:E${++n}`,
        app: "slack",
        type: "message",
        teamId: "T1",
        channel: "C1",
        dm: false,
        user: "U1",
        text: "<@UBOT> hello",
        ts: `${1000 + n}.1`,
        threadTs: "",
        files: false,
        ...over,
      }),
    async close() {
      await h.close();
      await slack.close();
      await cloud.close();
    },
  };
  return w;
}
const finish = async (w: World, client = w.c) => {
  const r = await fetch(`${w.h.url}/api/chat-apps/slack/finish?ticket=t1`, { redirect: "manual", headers: { cookie: client.cookie } });
  return r.headers.get("location");
};
async function slackOn(w: World, choice: any = { channels: ["C1"], dm: true }) {
  assert.equal(await finish(w), "/settings/chat-apps?slack=connected");
  const r = await w.c.put("/api/chat-apps/slack", choice);
  assert.equal(r.status, 200, JSON.stringify(r.json));
}
const threads = (w: World) => w.h.app.db.prepare("SELECT * FROM chat_app_threads ORDER BY created_at, rowid").all() as any[];
const replies = async (w: World, n: number): Promise<any[]> => {
  await waitFor(() => w.posts.length >= n, `${n} messages in Slack`);
  return w.posts;
};
const quiet = () => new Promise((r) => setTimeout(r, 250));

async function member(w: World, email: string, role: string): Promise<Client> {
  const inv = await w.c.post("/api/invites", { role });
  const tok = String(inv.json.url ?? inv.json.link ?? "").split("/invite/")[1] ?? inv.json.token;
  const m = new Client(w.h.url);
  const r = await m.post(`/api/invites/accept/${tok}`, { name: role, email, password: "correct horse battery" });
  assert.equal(r.status, 200, JSON.stringify([inv.json, r.json]));
  return m;
}

test("self-hosted: your own Slack app gives the same threads, channels and direct messages, with no cloud", async () => {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise((ok) => wss.once("listening", ok));
  const socks: any[] = [];
  const acks: string[] = [];
  wss.on("connection", (s) => {
    socks.push(s);
    s.on("message", (d) => acks.push(JSON.parse(String(d)).envelope_id));
  });
  let refuse = "";
  let scopes = "app_mentions:read,chat:write";
  const slack = await fakeServer((r) => {
    if (r.url === "/auth.test") {
      if (r.headers.authorization !== "Bearer xoxb-own-bot-token-1") return { body: { ok: false, error: "invalid_auth" } };
      return { body: { ok: true, team_id: "T9", team: "Home", user_id: "UBOT" }, headers: { "x-oauth-scopes": scopes } };
    }
    if (r.url === "/apps.connections.open") {
      if (r.headers.authorization !== "Bearer xapp-own-app-token-1") return { body: { ok: false, error: "not_allowed_token_type" } };
      return { body: refuse ? { ok: false, error: refuse } : { ok: true, url: `ws://127.0.0.1:${(wss.address() as any).port}` } };
    }
    if (r.url === "/conversations.list") return { body: { ok: true, channels: [{ id: "C1", name: "support", num_members: 5 }] } };
    if (r.url === "/users.info") return { body: { ok: true, user: { profile: { display_name: "Mia" } } } };
    return { body: { ok: true } };
  });
  const h = await startApp({ slackApiUrl: slack.url, slackReconnectMs: 20 });
  try {
    const c = await setupOwner(h);
    await mockAgent(c, "juno");
    const own = (botToken: string, appToken: string) => c.post("/api/chat-apps/slack/own", { botToken, appToken });
    assert.match((await own("nope", "xapp-own-app-token-1")).json.error, /starts with xoxb-/);
    assert.match((await own("xoxb-wrong-token-12", "xapp-own-app-token-1")).json.error, /did not accept the bot token/);
    assert.match((await own("xoxb-own-bot-token-1", "xapp-wrong-token-12")).json.error, /connections:write/);
    scopes = "channels:history,chat:write";
    assert.match((await own("xoxb-own-bot-token-1", "xapp-own-app-token-1")).json.error, /can't see mentions/, "an app made for the mirror");
    scopes = "app_mentions:read,chat:write";
    const r = await own("xoxb-own-bot-token-1", "xapp-own-app-token-1");
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual([r.json.hosted, r.json.slack.link.own, r.json.slack.link.name, r.json.slack.link.state], [false, true, "Home", "setup"]);
    assert.doesNotMatch(JSON.stringify(r.json), /own-bot-token|own-app-token/);
    assert.equal((await c.put("/api/chat-apps/slack", { channels: ["C1"], dm: true })).status, 200);
    await waitFor(() => socks.length === 1, "the connection to Slack");

    let n = 0;
    const event = (ev: any, over: any = {}) =>
      socks.at(-1).send(JSON.stringify({ type: "events_api", envelope_id: `env${++n}`, payload: { team_id: "T9", event_id: `Ev${n}`, event_time: Date.now() / 1000, event: { user: "U1", ts: `${n}.1`, channel: "C1", ...ev }, ...over } }));
    const posts = () => slack.calls.filter((x) => x.url === "/chat.postMessage").map((x) => Object.fromEntries(new URLSearchParams(x.body as string)) as any);
    event({ type: "app_mention", text: "<@UBOT> hello" });
    await waitFor(() => posts().length === 1, "an answer in the thread");
    assert.deepEqual([posts()[0].channel, posts()[0].thread_ts], ["C1", "1.1"]);
    assert.ok(acks.includes("env1"));
    event({ type: "message", channel_type: "im", channel: "D1", text: "hi" });
    await waitFor(() => posts().length === 2, "an answer to the direct message");
    assert.equal(posts()[1].channel, "D1");
    // not for the agent: talk without a mention, bots, another company, another channel (gets one note, no chat)
    event({ type: "message", channel_type: "channel", text: "just talking" });
    event({ type: "app_mention", text: "<@UBOT> x", bot_id: "B1" });
    event({ type: "app_mention", text: "<@UBOT> x", team: "T5" }, { is_ext_shared_channel: true });
    await quiet();
    assert.equal(posts().length, 2);
    assert.equal((h.app.db.prepare("SELECT COUNT(*) AS n FROM chat_app_threads").get() as any).n, 2);

    // Slack asks for a new connection, and an outage shows in Settings until it is over
    refuse = "internal_error";
    socks[0].send(JSON.stringify({ type: "disconnect" }));
    await waitFor(async () => /internal_error/.test((await c.get("/api/chat-apps")).json.slack.link.error), "the outage in Settings");
    refuse = "";
    await waitFor(() => socks.length === 2, "connected again");
    await waitFor(async () => (await c.get("/api/chat-apps")).json.slack.link.error === "", "no error any more");
    event({ type: "app_mention", text: "<@UBOT> again" });
    await waitFor(() => posts().length === 3, "answers after the new connection");

    assert.match((await c.post("/api/bridges", { chatId: (await c.get("/api/chats")).json.chats[0].id, channel: "C1", botToken: "xoxb-own-bot-token-1", appToken: "xapp-own-app-token-1" })).json.error, /second Slack app/);
    assert.equal((await c.del("/api/chat-apps/slack")).status, 200);
    assert.ok(!slack.calls.some((x) => x.url === "/auth.revoke"), "your own app keeps its token");
    assert.equal((h.app.db.prepare("SELECT COUNT(*) AS n FROM secrets WHERE name LIKE 'chat-app:%'").get() as any).n, 0);
    await waitFor(() => socks[1].readyState === 3, "the connection is closed");
  } finally {
    await h.close();
    await slack.close();
    wss.close();
  }
});

test("nothing is offered when self-hosted or when the control plane has no keys, and every door is closed", async () => {
  const w = await world();
  try {
    w.cloud.answer["GET "] = { body: { slack: false, teams: false } };
    let v = (await w.c.get("/api/chat-apps")).json;
    assert.deepEqual([v.hosted, v.slack, v.teams], [true, { available: false, link: null }, { available: false, link: null }]);
    w.h.app.db.prepare("DELETE FROM settings WHERE key = 'hosting'").run();
    v = (await w.c.get("/api/chat-apps")).json;
    assert.deepEqual([v.hosted, v.slack.available, v.teams.available], [false, false, false]);
    assert.equal(await w.say(), 404);
    assert.equal((await fetch(`${w.h.url}/api/chat-apps/slack/finish?ticket=t1`, { headers: { cookie: w.c.cookie } })).status, 404);
    assert.equal(threads(w).length, 0);
  } finally {
    await w.close();
  }
});

test("only our control plane can send events: signature, time window, repeats, other teams", async () => {
  const w = await world();
  try {
    await slackOn(w);
    const e = {
      id: "slack:X1",
      app: "slack",
      type: "message",
      teamId: "T1",
      channel: "C1",
      dm: false,
      user: "U1",
      text: "one",
      ts: "1.1",
      threadTs: "",
      files: false,
    };
    assert.equal(await w.event(e, { secret: "wrong" }), 401);
    assert.equal(await w.event(e, { ts: Math.floor(Date.now() / 1000) - 400 }), 401);
    assert.equal((await fetch(w.h.url + "/api/chat-apps/events", { method: "POST", body: "{}" })).status, 401);
    assert.equal(await w.event({ ...e, id: "slack:X2", teamId: "T_OTHER" }), 200);
    assert.equal(threads(w).length, 0, "nothing from another Slack team");
    assert.equal(await w.event(e), 200);
    assert.equal(await w.event(e), 200, "a repeat is accepted and ignored");
    await replies(w, 1);
    await quiet();
    assert.equal(w.posts.length, 1);
    assert.equal(threads(w).length, 1);
  } finally {
    await w.close();
  }
});

test("Slack install: only for a signed-in admin, the token goes to the vault and is never shown", async () => {
  const w = await world();
  try {
    const builder = await member(w, "b@lumen.test", "builder");
    assert.equal((await builder.post("/api/chat-apps/slack/connect")).status, 403);
    assert.equal((await builder.post("/api/chat-apps/teams/code")).status, 403);
    assert.equal((await builder.put("/api/chat-apps/slack", {})).status, 403);
    assert.equal((await builder.del("/api/chat-apps/slack")).status, 403);
    const start = await w.c.post("/api/chat-apps/slack/connect");
    assert.equal(start.json.url, "https://slack.com/oauth/v2/authorize?state=s");
    const me = (await w.c.get("/api/state")).json.user;
    assert.deepEqual(w.cloud.calls.at(-1).body, { userId: me.id, origin: w.h.url });

    assert.equal(await finish(w, builder), "/settings/chat-apps?chat_app_error=signin");
    assert.equal(await finish(w, new Client(w.h.url)), "/settings/chat-apps?chat_app_error=signin");
    assert.ok(!w.cloud.calls.some((x) => x.url.endsWith("/claim")), "the ticket is not used by the wrong person");

    assert.equal(await finish(w), "/settings/chat-apps?slack=connected");
    assert.deepEqual(w.cloud.calls.at(-1).body, { ticket: "t1", userId: me.id });
    const v = await w.c.get("/api/chat-apps");
    assert.deepEqual([v.json.slack.link.name, v.json.slack.link.state], ["Lumen", "setup"]);
    assert.ok(!JSON.stringify(v.json).includes("xoxb"));
    assert.ok(!JSON.stringify(w.h.app.db.prepare("SELECT * FROM chat_app_links").all()).includes("xoxb"));
    assert.equal((await builder.get("/api/chat-apps")).json.slack.link.channels, undefined, "channels are for admins");
    // the browser proxy for Settings, Hosting must not reach these routes: they answer with tokens
    const before = w.cloud.calls.length;
    for (const p of ["chat-apps/slack/claim", "chat-apps", "Chat-Apps/slack/claim", "/chat-apps/slack/claim"])
      assert.equal((await w.c.post(`/api/hosting/${p}`, { ticket: "t1", userId: me.id })).status, 404);
    assert.equal(w.cloud.calls.length, before);

    w.cloud.answer["POST /slack/claim"] = { status: 409, body: { error: "taken" } };
    assert.equal(await finish(w), "/settings/chat-apps?chat_app_error=taken");
    w.cloud.answer["POST /slack/claim"] = { status: 404, body: { error: "expired" } };
    assert.equal(await finish(w), "/settings/chat-apps?chat_app_error=expired");
  } finally {
    await w.close();
  }
});

test("Slack is closed until an admin chooses; then only the chosen channels and direct messages", async () => {
  const w = await world();
  try {
    await finish(w);
    await w.say();
    await w.say({ channel: "D1", dm: true, text: "hi" });
    await replies(w, 2);
    assert.ok(
      w.posts.every((p) => /can't answer|can't .*direct messages/.test(p.text)),
      JSON.stringify(w.posts),
    );
    await w.say();
    await quiet();
    assert.equal(w.posts.length, 2, "one notice, not one for each message");
    assert.equal(threads(w).length, 0, "the agent never saw it");

    const list = (await w.c.get("/api/chat-apps/slack/channels")).json.channels;
    assert.deepEqual(
      list.map((x: any) => [x.name, x.private, x.people]),
      [
        ["general", false, 31],
        ["secret", true, 2],
        ["support", false, 5],
      ],
    );
    assert.equal((await w.c.put("/api/chat-apps/slack", { channels: ["C_UNKNOWN"] })).status, 400);
    const r = await w.c.put("/api/chat-apps/slack", { channels: ["C1", "C2"], dm: false });
    assert.deepEqual(r.json.slack.link.channels, [
      { id: "C1", name: "support" },
      { id: "C2", name: "secret" },
    ]);
    assert.deepEqual(
      w.slack.calls.filter((x) => x.url === "/conversations.join").map((x) => x.body),
      ["channel=C1"],
      "joins the public one; it is in the private one already",
    );

    await w.say({ channel: "C3" });
    await w.say({ channel: "D2", dm: true });
    await quiet();
    assert.equal(threads(w).length, 0);
    await w.say({ channel: "C2" });
    await waitFor(() => threads(w).length === 1, "a thread");
  } finally {
    await w.close();
  }
});

test("a Slack thread keeps its own context, and the agent answers in that thread by name", async () => {
  const w = await world();
  try {
    await slackOn(w);
    await w.say({ ts: "50.1", text: "<@UBOT> first question from <@U7>" });
    const [a] = await replies(w, 1);
    assert.deepEqual([a.channel, a.thread_ts, a.username], ["C1", "50.1", "Juno"]);
    await w.say({ ts: "51.1", threadTs: "50.1", text: "<@UBOT> a follow-up" });
    await w.say({ ts: "60.1", text: "<@UBOT> something else" });
    await replies(w, 3);
    assert.deepEqual(w.posts.map((p) => p.thread_ts).sort(), ["50.1", "50.1", "60.1"]);
    const t = threads(w);
    assert.equal(t.length, 2, "two threads, two chats");
    const msgs = (await w.c.get(`/api/chats/${t[0].chat_id}/messages`)).json.messages;
    assert.deepEqual(
      msgs.filter((m: any) => m.authorType === "user").map((m: any) => [m.body, m.authorId, m.meta.displayName, m.meta.source]),
      [
        ["first question from @Mia", "slack:U1", "Mia", "slack"],
        ["a follow-up", "slack:U1", "Mia", "slack"],
      ],
    );
    const chat = (await w.c.get("/api/chats")).json.chats.find((x: any) => x.id === t[0].chat_id);
    assert.equal(chat.source, "slack");
    assert.match(chat.name, /^#support: first question/);

    // a person can step in from CircleChat; the Slack thread sees both
    await w.c.post(`/api/chats/${t[0].chat_id}/messages`, { body: "I can help" });
    await replies(w, 5);
    assert.ok(w.posts.some((p) => p.thread_ts === "50.1" && p.text === "*Tash:* I can help"));

    // a direct message conversation is one chat, answered without a thread
    await w.say({ channel: "D1", dm: true, text: "one" });
    await w.say({ channel: "D1", dm: true, text: "two" });
    await replies(w, 7);
    assert.equal(threads(w).length, 3);
    assert.ok(w.posts.slice(-2).every((p) => p.channel === "D1" && !("thread_ts" in p)));

    // turning the channel off also stops messages from old threads
    await w.c.put("/api/chat-apps/slack", { channels: [], dm: true });
    const n = w.posts.length;
    await w.c.post(`/api/chats/${t[0].chat_id}/messages`, { body: "not for Slack" });
    await quiet();
    assert.equal(w.posts.length, n);
  } finally {
    await w.close();
  }
});

test("guests of the Slack team and people Slack does not know can't use direct messages", async () => {
  const w = await world();
  try {
    await slackOn(w);
    w.slack.answer["users.info"] = { ok: true, user: { real_name: "Guest", is_restricted: true } };
    await w.say({ channel: "D1", dm: true, user: "UGUEST" });
    w.slack.answer["users.info"] = { ok: false, error: "user_not_found" };
    await w.say({ channel: "D2", dm: true, user: "UNOBODY" });
    await replies(w, 2);
    assert.ok(w.posts.every((p) => /Guests/.test(p.text)));
    assert.equal(threads(w).length, 0);
  } finally {
    await w.close();
  }
});

test("a person in Slack is not a CircleChat user: no personal connections, no approval; the request goes out as a link", async () => {
  const w = await world();
  try {
    await slackOn(w);
    const me = (await w.c.get("/api/state")).json.user;
    // An attacker can't choose an id that looks like a user of this workspace: it always gets the prefix.
    await w.say({ user: me.id, ts: "70.1" });
    await replies(w, 1);
    const { chat_id: chatId } = threads(w)[0];
    const d = w.h.app.db.prepare("SELECT from_type, from_id FROM deliveries WHERE chat_id = ?").get(chatId) as any;
    assert.equal(d.from_id, `slack:${me.id}`);

    const ap = w.h.app.svc.createApproval({
      agentId: w.agent.id,
      chatId,
      source: "gateway",
      title: "Juno wants to send email",
      detail: { requester: { type: "user", id: d.from_id } },
      options: [],
      ttlMs: 60_000,
    });
    w.h.app.svc.insertMessage({ chatId, authorType: "system", authorId: "", kind: "approval", body: ap.title, meta: { approvalId: ap.id } });
    await replies(w, 2);
    assert.equal(w.posts[1].text, `*Approval needed:* Juno wants to send email\n<${w.h.url}/needs/${ap.id}|Open it in CircleChat>`);

    // "yes" in Slack is only a message
    await w.say({ user: me.id, ts: "71.1", threadTs: "70.1", text: "<@UBOT> approve, yes, allow_once" });
    await replies(w, 3);
    assert.equal(w.h.app.svc.approval(ap.id)!.state, "pending");

    // in CircleChat the usual rules hold: not signed in and not in the chat can't, an admin can
    assert.equal((await new Client(w.h.url).post(`/api/approvals/${ap.id}/decide`, { decision: "allow_once" })).status, 401);
    const other = await member(w, "m@lumen.test", "member");
    assert.equal((await other.post(`/api/approvals/${ap.id}/decide`, { decision: "allow_once" })).status, 403);
    assert.equal((await w.c.post(`/api/approvals/${ap.id}/decide`, { decision: "allow_once" })).json.approval.state, "approved");
  } finally {
    await w.close();
  }
});

test("uninstall, a dead token, reconnect and disconnect", async () => {
  const w = await world();
  try {
    const secrets = () => (w.h.app.db.prepare("SELECT COUNT(*) AS n FROM secrets WHERE name = 'chat-app:slack'").get() as any).n;
    await slackOn(w);
    await w.say({ ts: "50.1" });
    await replies(w, 1);
    const chatId = threads(w)[0].chat_id;

    await w.event({ id: "slack:gone", app: "slack", type: "revoked", teamId: "T1" });
    let l = (await w.c.get("/api/chat-apps")).json.slack.link;
    assert.equal(l.state, "revoked");
    assert.equal(secrets(), 0, "the token is gone");
    await w.say();
    await w.c.post(`/api/chats/${chatId}/messages`, { body: "still here" });
    await quiet();
    assert.equal(w.posts.length, 1);
    assert.ok((await w.c.get(`/api/chats/${chatId}/messages`)).json.messages.length >= 2, "the chat stays");

    // the same team again keeps the choices and the old thread
    assert.equal(await finish(w), "/settings/chat-apps?slack=connected");
    l = (await w.c.get("/api/chat-apps")).json.slack.link;
    assert.deepEqual([l.state, l.dm, l.channels], ["on", true, [{ id: "C1", name: "support" }]]);
    await w.say({ ts: "52.1", threadTs: "50.1" });
    await replies(w, 2);
    assert.equal(threads(w).length, 1);

    // Slack says the token is dead on a normal call
    w.slack.answer["chat.postMessage"] = { ok: false, error: "account_inactive" };
    await w.say({ ts: "53.1", threadTs: "50.1" });
    await waitFor(async () => (await w.c.get("/api/chat-apps")).json.slack.link.state === "revoked", "revoked");
    assert.equal(secrets(), 0);
    delete w.slack.answer["chat.postMessage"];

    // another team starts closed
    w.cloud.answer["POST /slack/claim"] = { body: { token: "xoxb-2", teamId: "T2", teamName: "New", botUserId: "UBOT" } };
    await finish(w);
    l = (await w.c.get("/api/chat-apps")).json.slack.link;
    assert.deepEqual([l.name, l.state, l.channels, l.dm], ["New", "setup", [], false]);

    w.cloud.answer["DELETE /slack"] = { status: 500, body: {} };
    assert.equal((await w.c.del("/api/chat-apps/slack")).status, 400, "not half disconnected");
    delete w.cloud.answer["DELETE /slack"];
    assert.equal((await w.c.del("/api/chat-apps/slack")).status, 200);
    assert.equal((await w.c.get("/api/chat-apps")).json.slack.link, null);
    assert.ok(w.slack.calls.some((x) => x.url === "/auth.revoke"));
    assert.equal(secrets(), 0);
  } finally {
    await w.close();
  }
});

test("Teams: the code links it for an admin only, then answers go back to the same conversation", async () => {
  const w = await world();
  try {
    const code = await w.c.post("/api/chat-apps/teams/code");
    assert.equal(code.json.command, "link ABCD2345");
    const me = (await w.c.get("/api/state")).json.user;
    const builder = await member(w, "b@lumen.test", "builder");
    const bid = (await builder.get("/api/state")).json.user.id;
    await w.event({ id: "teams:l0", app: "teams", type: "connected", tenantId: "ten1", userId: bid });
    assert.equal((await w.c.get("/api/chat-apps")).json.teams.link, null, "no longer an admin: not linked");
    assert.ok(w.cloud.calls.some((x) => x.method === "DELETE" && x.url.endsWith("/teams")));

    await w.event({ id: "teams:l1", app: "teams", type: "connected", tenantId: "ten1", userId: me.id });
    assert.equal((await w.c.get("/api/chat-apps")).json.teams.link.state, "on");
    const conv = "19:abc@thread.tacv2;messageid=17";
    const msg = {
      app: "teams",
      type: "message",
      tenantId: "ten1",
      conversationId: conv,
      dm: false,
      place: "channel",
      user: "29:x",
      userName: "Bo",
      text: "hello",
    };
    await w.event({ ...msg, id: "teams:1" });
    await w.event({ ...msg, id: "teams:1" });
    await w.event({ ...msg, id: "teams:2", tenantId: "ten2", text: "from another company" });
    await waitFor(() => w.teams.length === 1, "an answer in Teams");
    assert.equal(w.teams[0].conversationId, conv);
    await w.event({ ...msg, id: "teams:3", text: "again" });
    await waitFor(() => w.teams.length === 2, "a second answer");
    assert.equal(threads(w).length, 1);
    const users = w.h.app.db.prepare("SELECT author_id, body FROM messages WHERE chat_id = ? AND author_type = 'user'").all(threads(w)[0].chat_id) as any[];
    assert.deepEqual(
      users.map((u) => [u.author_id, u.body]),
      [
        ["teams:29:x", "hello"],
        ["teams:29:x", "again"],
      ],
    );

    w.cloud.answer["POST /teams/send"] = { status: 502, body: { error: "Microsoft Teams said no (403)" } };
    await w.event({ ...msg, id: "teams:4", text: "more" });
    await waitFor(async () => /said no/.test((await w.c.get("/api/chat-apps")).json.teams.link.error), "the admin sees why");
  } finally {
    await w.close();
  }
});

test("a chosen agent answers new threads; a deleted chat is made again", async () => {
  const w = await world();
  try {
    const otto = await mockAgent(w.c, "otto");
    await slackOn(w, { channels: ["C1"], dm: true, agentId: otto.id });
    await w.say({ ts: "50.1" });
    assert.equal((await replies(w, 1))[0].username, "Otto");
    w.h.app.db.prepare("DELETE FROM chats WHERE id = ?").run(threads(w)[0].chat_id);
    await w.say({ ts: "51.1", threadTs: "50.1" });
    assert.equal((await replies(w, 2))[1].thread_ts, "50.1");
    assert.equal((await w.c.put("/api/chat-apps/slack", { agentId: "nobody" })).status, 400);
  } finally {
    await w.close();
  }
});

test("manual bridge help: lists the channels of a pasted token and stores nothing", async () => {
  const w = await world();
  try {
    const n = () => (w.h.app.db.prepare("SELECT COUNT(*) AS n FROM secrets").get() as any).n;
    const before = n();
    const r = await w.c.post("/api/bridges/slack/channels", { botToken: "xoxb-mine" });
    assert.equal(r.json.channels.length, 3);
    assert.equal(w.slack.calls.at(-1).headers.authorization, "Bearer xoxb-mine");
    assert.equal(n(), before);
    w.slack.answer["conversations.list"] = { ok: false, error: "missing_scope" };
    const bad = await w.c.post("/api/bridges/slack/channels", { botToken: "xoxb-mine" });
    assert.equal(bad.status, 400);
    assert.ok(!JSON.stringify(bad.json).includes("xoxb"));
    const builder = await member(w, "b@lumen.test", "builder");
    assert.equal((await builder.post("/api/bridges/slack/channels", { botToken: "x" })).status, 403);
  } finally {
    await w.close();
  }
});

test("text: Slack marks to plain text, Markdown to Slack marks, long text in parts", () => {
  assert.equal(
    slackToText("<@UBOT> see <https://a.test/x|the page> in <#C1|ops>, <@U2> &lt;b&gt; <!here>", "UBOT", new Map([["U2", "Bo"]])),
    "see the page (https://a.test/x) in #ops, @Bo <b> @here",
  );
  assert.equal(
    markdownToSlack("# Title\n**bold** and [a link](https://a.test/?a=1&b=2)\n- one\n* two"),
    "*Title*\n*bold* and <https://a.test/?a=1&amp;b=2|a link>\n• one\n• two",
  );
  assert.equal(markdownToSlack("hello <!channel> <@U1>"), "hello &lt;!channel&gt; &lt;@U1&gt;", "an answer can't ping people");
  assert.equal(markdownToSlack("`**x**` and\n```js\na < b\n```"), "`**x**` and\n```\na &lt; b\n```");
  const parts = splitText("```\n" + "line\n".repeat(2000) + "```", 3800);
  assert.ok(parts.length > 2 && parts.every((p) => p.length <= 3800 && p.match(/```/g)!.length % 2 === 0));
});

test("an agent that works on its own still asks first when the work started in Slack, also after a hand-off", async () => {
  const w = await world();
  try {
    await slackOn(w);
    const pip = await mockAgent(w.c, "pip");
    setAutoApprovalsEnabled(w.h.app.db, true);
    for (const a of [w.agent, pip]) assert.equal((await w.c.patch(`/api/agents/${a.id}`, { autonomy: "auto" })).status, 200);
    const plan = (name: string) => `!tool schedule_create ${JSON.stringify({ name, cron: "0 9 * * 1", prompt: "Say hi" })}`;
    const count = (table: string) => (w.h.app.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as any).n;

    const dm = (await w.c.post("/api/chats", { dmAgent: w.agent.id })).json.chat;
    await w.c.post(`/api/chats/${dm.id}/messages`, { body: plan("Owner") });
    await waitFor(() => count("triggers") === 1, "the owner's schedule");
    assert.equal(count("approvals"), 0, "for the owner it works on its own");

    await w.say({ ts: "80.1", text: `<@UBOT> ${plan("Slack")}` });
    await waitFor(() => count("approvals") === 1, "an approval for the person in Slack");
    await w.c.post(`/api/approvals/${(w.h.app.db.prepare("SELECT id FROM approvals").get() as any).id}/decide`, { decision: "deny" });

    await w.say({ ts: "81.1", text: `<@UBOT> !tool handoff ${JSON.stringify({ agent: "pip", message: plan("Passed on") })}` });
    await waitFor(() => count("approvals") === 2, "an approval after the hand-off");
    assert.equal((w.h.app.db.prepare("SELECT agent_id FROM approvals WHERE state = 'pending'").get() as any).agent_id, pip.id);
    assert.equal(count("triggers"), 1, "nothing from Slack was scheduled");
  } finally {
    await w.close();
  }
});
