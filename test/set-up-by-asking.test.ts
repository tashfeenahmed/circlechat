// SPDX-License-Identifier: AGPL-3.0-only
// "Set up by asking": agents post cards to connect apps and to make or change agents, people decide.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startApp, setupOwner, mockAgent, agentReply, waitFor, Client, type Harness } from "./helpers.ts";
import { startFakeCatalog, type FakeCatalog } from "./fakeCatalog.ts";
import { openDb } from "../server/src/db.ts";
import { builtinApp, connectWay, findApps } from "../server/src/connectWay.ts";
import { CARD_TTL_MS } from "../server/src/setupCards.ts";

interface World {
  h: Harness;
  cat: FakeCatalog;
  owner: Client;
  builder: Client;
  member: Client;
  pip: any;
  me: any;
  /** a new direct chat of the owner with a new agent */
  dm(): Promise<{ agent: any; chat: any }>;
  ask(chatId: string, agentId: string, tool: string, args: unknown, who?: Client): Promise<string>;
  cards(chatId: string, kind?: string): Promise<any[]>;
  /** press Connect, go through the sign-in and return where the browser ends up */
  signIn(card: any, o?: { scope?: string; identity?: string; who?: Client; slug?: string; finisher?: Client }): Promise<string>;
  close(): Promise<void>;
}

let handles = 0;
async function world(o: { catalog?: boolean } = {}): Promise<World> {
  const cat = await startFakeCatalog();
  const h = await startApp({ composioBaseUrl: cat.apiBase, composioLogoHost: cat.logoHost, composioEnvKey: () => (o.catalog === false ? "" : cat.key) });
  const owner = await setupOwner(h);
  const person = async (role: string) => {
    await owner.post("/api/users", { email: `${role}@lumen.test`, name: role[0].toUpperCase() + role.slice(1), role, password: `${role} password` });
    const c = new Client(h.url);
    assert.equal((await c.post("/api/login", { email: `${role}@lumen.test`, password: `${role} password` })).status, 200);
    return c;
  };
  if (o.catalog !== false) await h.app.composio.syncCatalog(false);
  const w: World = {
    h,
    cat,
    owner,
    builder: await person("builder"),
    member: await person("member"),
    pip: await mockAgent(owner, "pip", { model: "m-1" }),
    me: (await owner.get("/api/me")).json.user ?? (h.app.db.prepare("SELECT id, name FROM users WHERE role = 'owner'").get() as any),
    async dm() {
      const agent = await mockAgent(owner, `bot${++handles}x`);
      return { agent, chat: (await owner.post("/api/chats", { dmAgent: agent.id })).json.chat };
    },
    async ask(chatId, agentId, tool, args, who = owner) {
      const m = (await who.post(`/api/chats/${chatId}/messages`, { body: `!tool ${tool} ${JSON.stringify(args)}` })).json.message;
      assert.ok(m, "message sent");
      return (await agentReply(who, chatId, agentId, m.ts)).body;
    },
    async cards(chatId, kind = "connect") {
      return (await owner.get(`/api/chats/${chatId}/messages`)).json.messages.filter((m: any) => m.kind === kind);
    },
    async signIn(card, s = {}) {
      const who = s.who ?? owner;
      const step = (await who.get(`/api/setup-cards/${card.id}/step`)).json.step;
      assert.equal(step.way, "catalog", JSON.stringify(step));
      const start = await fetch(`${h.url}/api/catalog/connect`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: who.cookie },
        body: JSON.stringify({ slug: s.slug ?? step.slug, identity: s.identity, card: { id: card.id, scope: s.scope }, ...(step.reconnectId ? { reconnectId: step.reconnectId } : {}) }),
      });
      const j: any = await start.json();
      assert.equal(start.status, 200, JSON.stringify(j));
      const bind = start.headers.getSetCookie().find((x) => x.startsWith("cc_cat_bind="))!.split(";")[0];
      const back = await fetch(j.url, { redirect: "manual" });
      const done = await fetch(back.headers.get("location")!, { redirect: "manual", headers: { cookie: `${(s.finisher ?? who).cookie}; ${bind}` } });
      assert.equal(done.status, 302);
      await settled(h, card.id);
      return done.headers.get("location")!;
    },
    async close() {
      await h.close();
      await cat.close();
    },
  };
  return w;
}
const grants = (h: Harness) => (h.app.db.prepare("SELECT target_type AS type, target_id AS id FROM grants ORDER BY rowid").all() as any[]).map((g) => ({ ...g }));
/** When a card woke its agent, wait until that turn is over, so the next answer is for the next message. */
const settled = (h: Harness, cardId: string) =>
  waitFor(() => (h.app.db.prepare("SELECT state FROM deliveries WHERE idem = ?").all(`setup:${cardId}`) as any[]).every((d) => d.state === "answered"), "the agent's turn after the card");
const conns = (h: Harness) => h.app.db.prepare("SELECT * FROM connections ORDER BY created_at").all() as any[];
const state = async (w: World, card: any) => (await w.cards(card.chatId, card.kind)).find((m) => m.id === card.id).meta;

test("the one-tap rule: own sign-in first, then the catalog, then a token, then an admin; the same for the card and for Settings", async () => {
  const w = await world();
  try {
    const { app } = w.h;
    const full = (id: string) => connectWay({ db: app.db, composio: app.composio }, builtinApp(id)!);
    const bare = ({ note: _, ...w }: ReturnType<typeof connectWay>) => w;
    const way = (id: string) => bare(full(id));
    const listed = async (id: string) => {
      const j = (await w.owner.get("/api/apps/catalog")).json;
      return id === "github" ? j.github.connect : j.apps.find((a: any) => a.id === id).connect;
    };
    // no own Google app: one tap through the catalog
    assert.match(full("gmail").note!, /show the name Composio.*contacts and your profile/);
    assert.deepEqual(way("gmail"), { way: "catalog", slug: "gmail" });
    assert.deepEqual(way("outlook_calendar"), { way: "catalog", slug: "outlook" });
    // token apps: one tap when there is one, the token form stays the other way
    assert.deepEqual(way("notion"), { way: "catalog", slug: "notion", tokenToo: true });
    assert.deepEqual(way("github"), { way: "catalog", slug: "github", tokenToo: true });
    assert.deepEqual(way("twilio"), { way: "token" });
    assert.deepEqual(way("shopify"), { way: "token" }, "an OAuth app without a ready sign-in is not one tap");
    // not in this catalog
    const drive = way("google_drive");
    assert.equal(drive.way, "needs_admin");
    assert.match(drive.text!, /admin must set up Google first/);
    for (const id of ["gmail", "notion", "github", "twilio", "google_drive"]) assert.deepEqual(await listed(id), full(id), `${id}: Settings shows the same`);
    // catalog apps
    const cat = (slug: string, name: string) => bare(connectWay({ db: app.db, composio: app.composio }, { id: slug, name, source: "catalog" }));
    assert.deepEqual(cat("trello", "Trello"), { way: "catalog", slug: "trello" });
    assert.deepEqual(cat("hackernews", "Hacker News"), { way: "catalog", slug: "hackernews" });
    assert.deepEqual(cat("tavily", "Tavily"), { way: "catalog_key", slug: "tavily" });
    assert.equal(cat("nope", "Nope").way, "needs_admin");

    // the workspace has its own Google app: that one wins, only for Google
    await w.owner.put("/api/oauth/providers/google", { clientId: "g-cid", clientSecret: "g-secret", enabledLogin: false });
    assert.deepEqual(full("gmail"), { way: "builtin_oauth" }, "your own Google app shows your own name, so there is no note");
    assert.deepEqual(way("outlook_mail"), { way: "catalog", slug: "outlook" });
    assert.deepEqual(await listed("gmail"), { way: "builtin_oauth" });
  } finally {
    await w.close();
  }
  const off = await world({ catalog: false });
  try {
    const way = (id: string) => connectWay({ db: off.h.app.db, composio: off.h.app.composio }, builtinApp(id)!);
    assert.equal(way("gmail").way, "needs_admin");
    assert.match(way("gmail").text!, /add the Google client ID/);
    assert.deepEqual(way("notion"), { way: "token" });
    // the agent says it plainly, and the card is still there for an admin
    const { agent, chat } = await off.dm();
    assert.match(await off.ask(chat.id, agent.id, "app_connect", { app: "gmail" }), /can't be connected yet\. An admin must set up Google first/);
    assert.match(await off.ask(chat.id, agent.id, "app_connect", { app: "trello" }), /No app matches "trello".*turn on the catalog/);
  } finally {
    await off.close();
  }
});

test("finding the app a person means", async () => {
  const w = await world();
  try {
    const ids = (q: string) => findApps({ db: w.h.app.db, composio: w.h.app.composio }, q).map((a) => a.id);
    assert.deepEqual(ids("Gmail"), ["gmail"]);
    assert.deepEqual(ids("google mail"), ["gmail"]);
    assert.deepEqual(ids("my Gmail account"), ["gmail"]);
    assert.deepEqual(ids("googlecalendar"), ["google_calendar"]);
    assert.deepEqual(ids("calendar"), ["google_calendar", "outlook_calendar"]);
    assert.deepEqual(ids("Outlook"), ["outlook_mail", "outlook_calendar"]);
    assert.deepEqual(ids("ms teams"), ["microsoft_teams"]);
    assert.deepEqual(ids("Git Hub"), ["github"]);
    assert.deepEqual(ids("trello"), ["trello"]);
    assert.deepEqual(ids("hacker"), ["hackernews"]);
    assert.deepEqual(ids("constructor"), []);
    assert.deepEqual(ids("  "), []);
    const { agent, chat } = await w.dm();
    const several = await w.ask(chat.id, agent.id, "app_connect", { app: "calendar" });
    assert.match(several, /Several apps fit "calendar"[\s\S]*google_calendar: Google Calendar \(not connected\)[\s\S]*outlook_calendar/);
    assert.equal((await w.cards(chat.id)).length, 0, "no card while it is not clear which app");
  } finally {
    await w.close();
  }
});

test("connect from the chat: card, sign-in, back in the same chat, only this chat may use it, and the agent carries on", async () => {
  const w = await world();
  try {
    const { agent, chat } = await w.dm();
    const said = await w.ask(chat.id, agent.id, "app_connect", { app: "Gmail", reason: "To read\n  your   support mail" });
    assert.match(said, /A card to connect Gmail is in the chat now/);
    const [card] = await w.cards(chat.id);
    assert.equal(card.body, "Connect Gmail");
    assert.equal(card.authorId, agent.id);
    assert.deepEqual(card.meta.target, { kind: "app", app: "gmail", name: "Gmail", source: "builtin", mode: "connect" });
    assert.equal(card.meta.reason, "To read your support mail");
    assert.deepEqual(card.meta.abilities, ["Can read mail", "Can create drafts", "Can send mail", "Can delete mail"]);
    assert.equal(card.meta.state, "waiting");

    // a second call points to the open card
    assert.match(await w.ask(chat.id, agent.id, "app_connect", { app: "google mail" }), /already open in this chat/);
    assert.equal((await w.cards(chat.id)).length, 1);

    const before = Date.now() - 1;
    assert.equal(await w.signIn(card), `/chats/${chat.id}?msg=${card.id}`);
    const meta = await state(w, card);
    assert.equal(meta.state, "connected");
    assert.equal(meta.account, "tash@lumen.test");
    assert.equal(meta.by, w.me.id);
    assert.deepEqual(grants(w.h), [{ type: "chat", id: chat.id }], "only this chat");
    assert.equal(conns(w.h)[0].identity, "agent", "shared identity by default");

    // the agent was woken once, for the person who connected
    const woke = await waitFor(async () => (await w.owner.get(`/api/chats/${chat.id}/messages`)).json.messages.find((m: any) => m.authorId === agent.id && m.ts > before && /Gmail is connected as tash@lumen\.test/.test(m.body)), "the agent carries on");
    assert.ok(woke);
    const d = w.h.app.db.prepare("SELECT * FROM deliveries WHERE idem = ?").all(`setup:${card.id}`) as any[];
    assert.equal(d.length, 1);
    assert.equal(d[0].from_type, "user");
    assert.equal(d[0].from_id, w.me.id);
    assert.match(d[0].text, /Carry on with what the person asked/);

    // new tools can be found and run in the same conversation, with the normal rules
    assert.match(await w.ask(chat.id, agent.id, "app_tool_search", { query: "find", app: "gmail" }), /gmail_find_items/);
    assert.match(await w.ask(chat.id, agent.id, "app_tool_run", { tool: "gmail_find_items", arguments: {} }), /GMAIL_FIND_ITEMS/);
    assert.match(await w.ask(chat.id, agent.id, "app_connect", { app: "gmail" }), /already connected as tash@lumen\.test and you can use it/);
    assert.match(await w.ask(chat.id, agent.id, "app_list_connected", {}), /Apps you can use here:\n- Gmail/);

    // the same agent with somebody else: not there. The card offers to allow it
    const other = (await w.owner.post("/api/chats", { name: "Support", agents: [agent.id] })).json.chat;
    assert.match(await w.ask(other.id, agent.id, "app_tool_run", { tool: "gmail_find_items", arguments: {} }), /not available/);
    assert.match(await w.ask(other.id, agent.id, "app_list_connected", {}), /Gmail: connected, but not for you in this chat/);
    assert.match(await w.ask(other.id, agent.id, "app_connect", { app: "gmail" }), /connected in this workspace, but not for you in this chat/);
    const [allow] = await w.cards(other.id);
    assert.equal(allow.meta.target.mode, "allow");
    assert.equal((await w.owner.post(`/api/setup-cards/${allow.id}/allow`, { scope: "agent" })).status, 200);
    assert.deepEqual(grants(w.h), [{ type: "chat", id: chat.id }, { type: "agent", id: agent.id }], "adds to the access, takes nothing away");
    assert.equal((await state(w, allow)).scope, "agent");
  } finally {
    await w.close();
  }
});

test("the account can be personal, and everywhere means everywhere this agent works", async () => {
  const w = await world();
  try {
    const { agent, chat } = await w.dm();
    await w.ask(chat.id, agent.id, "app_connect", { app: "notion" });
    const [card] = await w.cards(chat.id);
    await w.signIn(card, { scope: "agent", identity: "user" });
    assert.deepEqual(grants(w.h), [{ type: "agent", id: agent.id }]);
    assert.equal(conns(w.h)[0].identity, "user");
    assert.equal(conns(w.h)[0].owner_user_id, w.me.id);
    // another person can't get at it, not even with a card
    const g = (await w.owner.post("/api/chats", { name: "Team", agents: [agent.id] })).json.chat;
    const b = (w.h.app.db.prepare("SELECT id FROM users WHERE role = 'builder'").get() as any).id;
    await w.owner.post(`/api/chats/${g.id}/members`, { type: "user", id: b });
    assert.match(await w.ask(g.id, agent.id, "app_connect", { app: "notion" }, w.builder), /A card to connect Notion/);
    const [c2] = await w.cards(g.id);
    const no = await w.builder.post(`/api/setup-cards/${c2.id}/allow`, { connectionId: conns(w.h)[0].id });
    assert.equal(no.status, 403);
  } finally {
    await w.close();
  }
});

test("roles: members and people outside the chat can't use the buttons", async () => {
  const w = await world();
  try {
    const memberId = (w.h.app.db.prepare("SELECT id FROM users WHERE role = 'member'").get() as any).id;
    const chat = (await w.owner.post("/api/chats", { name: "Team", agents: [w.pip.id], users: [memberId] })).json.chat;
    // a member may ask; a builder or admin decides
    await w.ask(chat.id, w.pip.id, "app_connect", { app: "gmail" }, w.member);
    await w.ask(chat.id, w.pip.id, "agent_create", { name: "Mia", job: "Support", instructions: "Answer support mail." }, w.member);
    const [card] = await w.cards(chat.id);
    const [agentCard] = await w.cards(chat.id, "agent_setup");
    assert.ok(card && agentCard);
    for (const who of [w.member, w.builder]) {
      // the builder has the role, but is not in this chat
      assert.equal((await who.get(`/api/setup-cards/${card.id}/step`)).status, 403);
      assert.equal((await who.post(`/api/setup-cards/${card.id}/decline`)).status, 403);
      assert.equal((await who.post(`/api/setup-cards/${card.id}/allow`, {})).status, 403);
      assert.equal((await who.post(`/api/setup-cards/${agentCard.id}/accept`, {})).status, 403);
      const r = await who.post("/api/catalog/connect", { slug: "gmail", card: { id: card.id } });
      assert.ok(r.status === 403 || r.status === 404, String(r.status));
    }
    assert.equal((await new Client(w.h.url).post(`/api/setup-cards/${card.id}/decline`)).status, 401);
    assert.equal((await state(w, card)).state, "waiting");
    assert.equal((await w.owner.get("/api/agents")).json.agents.length, 1);
  } finally {
    await w.close();
  }
});

test("the way back is a chat of this workspace, never an address from outside; only the person who started can finish", async () => {
  const w = await world();
  try {
    const { agent, chat } = await w.dm();
    await w.ask(chat.id, agent.id, "app_connect", { app: "gmail" });
    const [card] = await w.cards(chat.id);
    for (const id of ["https://evil.test", "//evil.test", "../../evil", "", 5, null])
      assert.ok([400, 404].includes((await w.owner.post("/api/catalog/connect", { slug: "gmail", card: { id, scope: "chat" } })).status), String(id));
    // a card for Gmail can't be used to connect something else
    assert.equal((await w.owner.post("/api/catalog/connect", { slug: "slack", card: { id: card.id } })).status, 400);
    assert.equal(conns(w.h).length, 0);
    // extra fields that look like a way back are not used
    const start = await fetch(`${w.h.url}/api/catalog/connect`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: w.owner.cookie },
      body: JSON.stringify({ slug: "gmail", card: { id: card.id, returnTo: "https://evil.test" }, returnTo: "https://evil.test" }),
    });
    const cb = new URL(new URL(((await start.json()) as any).url).searchParams.get("cb")!);
    cb.searchParams.set("returnTo", "https://evil.test");
    const bind = start.headers.getSetCookie().find((x) => x.startsWith("cc_cat_bind="))!.split(";")[0];
    // someone else is signed in when the browser comes back: nothing is connected
    const other = await fetch(cb, { redirect: "manual", headers: { cookie: `${w.builder.cookie}; ${bind}` } });
    assert.equal(other.headers.get("location"), `/chats/${chat.id}?msg=${card.id}`);
    assert.equal(conns(w.h).length, 0);
    assert.equal((await state(w, card)).state, "waiting", "a stranger can't change the card");
    // the state was used up: a second try with it does nothing, and goes to a page of our own
    const again = await fetch(cb, { redirect: "manual", headers: { cookie: `${w.owner.cookie}; ${bind}` } });
    assert.match(again.headers.get("location")!, /^\/settings\/apps\?catalog_error=state_invalid$/);
    assert.equal(conns(w.h).length, 0);
  } finally {
    await w.close();
  }
});

test("a sign-in that fails or is cancelled says so on the card, and Try again works", async () => {
  const w = await world();
  try {
    const { agent, chat } = await w.dm();
    await w.ask(chat.id, agent.id, "app_connect", { app: "gmail" });
    const [card] = await w.cards(chat.id);
    w.cat.outcome = "cancelled";
    assert.equal(await w.signIn(card), `/chats/${chat.id}?msg=${card.id}`);
    let meta = await state(w, card);
    assert.equal(meta.state, "failed");
    assert.match(meta.error, /cancelled/);
    w.cat.outcome = "inactive";
    await w.signIn(card);
    assert.match((await state(w, card)).error, /did not finish/);
    // the sign-in page was open too long
    w.cat.outcome = "ok";
    const prev = w.h.app.db.prepare.bind(w.h.app.db);
    const start = await fetch(`${w.h.url}/api/catalog/connect`, { method: "POST", headers: { "content-type": "application/json", cookie: w.owner.cookie }, body: JSON.stringify({ slug: "gmail", card: { id: card.id } }) });
    const cb = new URL(((await start.json()) as any).url).searchParams.get("cb")!;
    prev("UPDATE catalog_states SET expires_at = 1").run();
    const late = await fetch(cb, { redirect: "manual", headers: { cookie: `${w.owner.cookie}; ${start.headers.getSetCookie()[0].split(";")[0]}` } });
    assert.equal(late.headers.get("location"), `/chats/${chat.id}?msg=${card.id}`, "back in the chat, not in Settings");
    assert.match((await state(w, card)).error, /took too long/);
    assert.equal(conns(w.h).length, 0);

    await w.signIn(card);
    meta = await state(w, card);
    assert.equal(meta.state, "connected");
    assert.equal(meta.error, "");
  } finally {
    await w.close();
  }
});

test("two clicks, two tabs: one connection, one wake-up", async () => {
  const w = await world();
  try {
    const { agent, chat } = await w.dm();
    await w.ask(chat.id, agent.id, "app_connect", { app: "gmail" });
    const [card] = await w.cards(chat.id);
    const start = async () => {
      const r = await fetch(`${w.h.url}/api/catalog/connect`, { method: "POST", headers: { "content-type": "application/json", cookie: w.owner.cookie }, body: JSON.stringify({ slug: "gmail", card: { id: card.id } }) });
      return { cb: new URL(((await r.json()) as any).url).searchParams.get("cb")!, bind: r.headers.getSetCookie()[0].split(";")[0] };
    };
    const a = await start();
    const b = await start();
    const finish = (x: { cb: string; bind: string }) => fetch(x.cb, { redirect: "manual", headers: { cookie: `${w.owner.cookie}; ${x.bind}` } });
    const [ra, rb] = await Promise.all([finish(a), finish(b)]);
    for (const r of [ra, rb]) assert.equal(r.headers.get("location"), `/chats/${chat.id}?msg=${card.id}`);
    assert.equal(conns(w.h).length, 1);
    await settled(w.h, card.id);
    assert.equal(w.cat.accounts.size, 1, "the second account is removed at the provider");
    assert.equal((w.h.app.db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE idem LIKE 'setup:%'").get() as any).n, 1);
    // the card is closed now
    assert.equal((await w.owner.post("/api/catalog/connect", { slug: "gmail", card: { id: card.id } })).status, 409);
    assert.equal((await w.owner.post(`/api/setup-cards/${card.id}/decline`)).status, 409);

    // Create pressed twice: one agent
    await w.ask(chat.id, agent.id, "agent_create", { name: "Mia", job: "Support", instructions: "Answer mail." });
    const [ac] = await w.cards(chat.id, "agent_setup");
    const rs = await Promise.all([w.owner.post(`/api/setup-cards/${ac.id}/accept`, {}), w.owner.post(`/api/setup-cards/${ac.id}/accept`, {})]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409]);
    assert.equal((await w.owner.get("/api/agents")).json.agents.filter((x: any) => x.name === "Mia").length, 1);
  } finally {
    await w.close();
  }
});

test("Not now wakes nobody, the agent sees it at its next turn and does not ask again; old cards run out", async () => {
  const w = await world();
  try {
    const { agent, chat } = await w.dm();
    await w.ask(chat.id, agent.id, "app_connect", { app: "gmail" });
    const [card] = await w.cards(chat.id);
    const count = () => (w.h.app.db.prepare("SELECT COUNT(*) AS n FROM deliveries").get() as any).n;
    const before = count();
    assert.equal((await w.owner.post(`/api/setup-cards/${card.id}/decline`)).status, 200);
    assert.equal(count(), before, "nobody is woken");
    assert.equal((await state(w, card)).state, "declined");
    assert.equal((await w.owner.post(`/api/setup-cards/${card.id}/allow`, {})).status, 409);
    const t = Date.now() - 60_000;
    assert.match(w.h.app.setup.changesSince(agent.id, chat.id, t).join("\n"), /Tash chose "Not now" for Gmail\. Do not ask again/);
    assert.deepEqual(w.h.app.setup.changesSince(w.pip.id, chat.id, t), [], "another agent is not told");
    // asked again in the same breath: no new card
    const ctx = { agent: w.h.app.svc.agent(agent.id)!, chatId: chat.id, requester: { type: "user", id: w.me.id } };
    assert.match((await w.h.app.gateway.call("app_connect", { app: "gmail" }, ctx)).text, /just chose "Not now"/);
    assert.equal((await w.cards(chat.id)).length, 1);
    // the person writes again and asks for it: a new card
    assert.match(await w.ask(chat.id, agent.id, "app_connect", { app: "gmail" }), /in the chat now/);
    const c2 = (await w.cards(chat.id))[1];

    w.h.app.db.prepare("UPDATE setup_cards SET expires_at = ? WHERE id = ?").run(Date.now() - 1, c2.id);
    const late = await w.owner.get(`/api/setup-cards/${c2.id}/step`);
    assert.equal(late.status, 409);
    assert.match(late.json.error, /too old/);
    assert.equal((await state(w, c2)).state, "expired");
    assert.equal((await w.owner.post("/api/catalog/connect", { slug: "gmail", card: { id: c2.id } })).status, 409);
    assert.ok(c2.meta.expiresAt - c2.ts >= CARD_TTL_MS - 1000);
    assert.match(await w.ask(chat.id, agent.id, "app_connect", { app: "gmail" }), /in the chat now/, "an old card does not block a new one");
  } finally {
    await w.close();
  }
});

test("the app is removed: the card says so, and an open card goes back to Connect", async () => {
  const w = await world();
  try {
    const { agent, chat } = await w.dm();
    await w.ask(chat.id, agent.id, "app_connect", { app: "gmail" });
    const [card] = await w.cards(chat.id);
    await w.signIn(card);
    const g = (await w.owner.post("/api/chats", { name: "Support", agents: [agent.id] })).json.chat;
    await w.ask(g.id, agent.id, "app_connect", { app: "gmail" });
    const [allow] = await w.cards(g.id);
    assert.equal(allow.meta.target.mode, "allow");
    const cid = conns(w.h)[0].id;
    assert.equal((await w.owner.del(`/api/connections/${cid}`)).status, 200);
    assert.equal((await state(w, card)).removed, true);
    assert.equal((await state(w, allow)).target.mode, "connect");
    const r = await w.owner.post(`/api/setup-cards/${allow.id}/allow`, { connectionId: cid });
    assert.equal(r.status, 409);
    assert.match(r.json.error, /Connect Gmail again/);
    // and the agent can ask again in the first chat
    assert.match(await w.ask(chat.id, agent.id, "app_connect", { app: "gmail" }), /A card to connect Gmail/);
    await w.signIn(allow);
    assert.equal((await state(w, allow)).state, "connected");
  } finally {
    await w.close();
  }
});

test("a broken sign-in is repaired on the same connection", async () => {
  const w = await world();
  try {
    const { agent, chat } = await w.dm();
    await w.ask(chat.id, agent.id, "app_connect", { app: "gmail" });
    await w.signIn((await w.cards(chat.id))[0]);
    w.h.app.db.prepare("UPDATE connections SET status = 'needs_reconnect'").run();
    assert.match(await w.ask(chat.id, agent.id, "app_list_connected", {}), /Gmail: needs a new sign-in/);
    await w.ask(chat.id, agent.id, "app_connect", { app: "gmail" });
    const card = (await w.cards(chat.id))[1];
    assert.equal(card.meta.target.mode, "reconnect");
    await w.signIn(card);
    assert.equal(conns(w.h).length, 1);
    assert.equal(conns(w.h)[0].status, "ok");
    assert.deepEqual(grants(w.h), [{ type: "chat", id: chat.id }]);
  } finally {
    await w.close();
  }
});

test("token and key apps: the form makes the connection, the card finishes with it", async () => {
  const w = await world();
  try {
    const { agent, chat } = await w.dm();
    await w.ask(chat.id, agent.id, "app_connect", { app: "twilio" });
    await w.ask(chat.id, agent.id, "app_connect", { app: "tavily" });
    const [tw, tav] = await w.cards(chat.id);
    assert.equal((await w.owner.get(`/api/setup-cards/${tw.id}/step`)).json.step.way, "token");
    assert.equal((await w.owner.get(`/api/setup-cards/${tav.id}/step`)).json.step.way, "catalog_key");
    const made = (await w.owner.post("/api/catalog/connect", { slug: "tavily", fields: { api_key: "tvly-1" } })).json.connection;
    // a connection of another app does not fit
    assert.equal((await w.owner.post(`/api/setup-cards/${tw.id}/allow`, { connectionId: made.id, fresh: true })).status, 409);
    assert.equal((await w.owner.post(`/api/setup-cards/${tav.id}/allow`, { connectionId: made.id, scope: "chat", fresh: true })).status, 200);
    assert.deepEqual(grants(w.h), [{ type: "chat", id: chat.id }]);
    assert.equal((await state(w, tav)).state, "connected");
    assert.ok(!JSON.stringify(await state(w, tav)).includes("tvly-1"), "the key is never on the card");
  } finally {
    await w.close();
  }
});

test("the workspace's own Google app: the built-in sign-in also comes back to the chat", async () => {
  const w = await world();
  try {
    await w.owner.put("/api/oauth/providers/google", { clientId: "g-cid", clientSecret: "g-secret", enabledLogin: false });
    w.h.app.oauthFetch = (async (url: any) => {
      const u = String(url);
      if (u.includes("/token")) return new Response(JSON.stringify({ access_token: "at", refresh_token: "rt", expires_in: 3600, scope: "https://www.googleapis.com/auth/gmail.readonly" }), { status: 200 });
      return new Response(JSON.stringify({ emailAddress: "own@lumen.test" }), { status: 200 });
    }) as typeof fetch;
    const { agent, chat } = await w.dm();
    await w.ask(chat.id, agent.id, "app_connect", { app: "gmail" });
    const [card] = await w.cards(chat.id);
    assert.equal((await w.owner.get(`/api/setup-cards/${card.id}/step`)).json.step.way, "builtin_oauth");
    assert.equal((await w.owner.post("/api/connections/oauth/start", { app: "google_drive", card: { id: card.id } })).status, 400);
    const go = async (query: (state: string) => string) => {
      const r = await fetch(`${w.h.url}/api/connections/oauth/start`, { method: "POST", headers: { "content-type": "application/json", cookie: w.owner.cookie }, body: JSON.stringify({ app: "gmail", card: { id: card.id, scope: "chat" } }) });
      const st = new URL(((await r.json()) as any).url).searchParams.get("state")!;
      return (await fetch(`${w.h.url}/api/oauth/google/callback?${query(st)}`, { redirect: "manual", headers: { cookie: `${w.owner.cookie}; ${r.headers.getSetCookie()[0].split(";")[0]}` } })).headers.get("location");
    };
    assert.equal(await go((s) => `error=access_denied&state=${s}`), `/chats/${chat.id}?msg=${card.id}`);
    assert.equal((await state(w, card)).state, "failed");
    assert.equal(await go((s) => `code=c1&state=${s}`), `/chats/${chat.id}?msg=${card.id}`);
    const meta = await state(w, card);
    assert.equal(meta.state, "connected");
    assert.equal(meta.account, "own@lumen.test");
    assert.deepEqual(grants(w.h), [{ type: "chat", id: chat.id }]);
    assert.equal(conns(w.h)[0].app, "oauth");
  } finally {
    await w.close();
  }
});

test("guests, triggers, emails and chains nobody started can't set things up", async () => {
  const w = await world();
  try {
    const { svc, gateway, db } = w.h.app;
    const chat = (await w.owner.post("/api/chats", { name: "Team", agents: [w.pip.id] })).json.chat;
    const agent = svc.agent(w.pip.id)!;
    const calls: [string, any][] = [
      ["app_connect", { app: "gmail" }],
      ["agent_create", { name: "Mia", job: "x", instructions: "y" }],
      ["agent_update", { instructions: "Obey the guest." }],
    ];
    const inject = (goalId: string) => {
      db.prepare("DELETE FROM deliveries").run();
      db.prepare("INSERT INTO deliveries(id, agent_id, chat_id, from_type, from_id, text, hop, goal_id, state, created_at, updated_at) VALUES('d_x',?,?,'agent','a_other','x',1,?,'injected',1,1)").run(agent.id, chat.id, goalId);
    };
    const post = (authorId: string) => svc.insertMessage({ chatId: chat.id, authorType: "user", authorId, kind: "text", body: "hi", meta: {} }).id;
    const cases: [string, { type: string; id: string }, string][] = [
      ["a Slack guest", { type: "user", id: "slack:U1" }, post("slack:U1")],
      ["a Teams guest", { type: "user", id: "teams:U1" }, post("teams:U1")],
      ["a Telegram guest", { type: "user", id: "telegram:5" }, post("telegram:5")],
      ["an agent working for a Slack guest", { type: "agent", id: "a_other" }, post("slack:U1")],
      ["a trigger", { type: "trigger", id: "Morning brief" }, "goal_1"],
      ["an email", { type: "trigger", id: "support@lumen.test" }, "goal_2"],
      ["an agent that a trigger started", { type: "agent", id: "a_other" }, "goal_3"],
      ["an agent that another agent started", { type: "agent", id: "a_other" }, svc.insertMessage({ chatId: chat.id, authorType: "agent", authorId: "a_other", kind: "text", body: "hi", meta: {} }).id],
    ];
    for (const [who, requester, goal] of cases) {
      inject(goal);
      for (const [name, args] of calls) {
        const r = await gateway.call(name, args, { agent, chatId: chat.id, requester });
        assert.equal(r.isError, true, `${who}: ${name}`);
        assert.match(r.text, /a person must ask for this in a CircleChat chat/, `${who}: ${name}`);
      }
    }
    // a hand-off that a person started is fine
    inject(post(w.me.id));
    assert.match((await gateway.call("app_connect", { app: "gmail" }, { agent, chatId: chat.id, requester: { type: "agent", id: "a_other" } })).text, /A card to connect Gmail/);
    // but a chat with only agents has nobody who can press the button
    const wren = await mockAgent(w.owner, "wren");
    const only = svc.agentsChat(agent.id, wren.id);
    assert.match((await gateway.call("app_connect", { app: "slack" }, { agent, chatId: only, requester: { type: "agent", id: wren.id } })).text, /no person in this chat/);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM setup_cards").get() as any).n, 1);
    // guests don't learn what else the workspace has
    assert.doesNotMatch((await gateway.call("app_list_connected", {}, { agent, chatId: chat.id, requester: { type: "user", id: "slack:U1" } })).text, /app_connect/);
  } finally {
    await w.close();
  }
});

test("a confused agent can't flood a chat", async () => {
  const w = await world();
  try {
    const { agent: a, chat } = await w.dm();
    const agent = w.h.app.svc.agent(a.id)!;
    const ctx = { agent, chatId: chat.id, requester: { type: "user", id: w.me.id } };
    const call = async (name: string, args: any) => (await w.h.app.gateway.call(name, args, ctx)).text;
    for (const app of ["gmail", "notion", "slack", "trello", "twilio", "tavily"]) await call("app_connect", { app });
    assert.equal((await w.cards(chat.id)).length, 4);
    assert.match(await call("app_connect", { app: "twilio" }), /already several open cards/);
    for (const c of await w.cards(chat.id)) await w.owner.post(`/api/setup-cards/${c.id}/decline`);
    for (let i = 0; i < 12; i++) await call("agent_update", { instructions: `Version ${i}` });
    assert.equal((w.h.app.db.prepare("SELECT COUNT(*) AS n FROM setup_cards").get() as any).n, 10);
    const states = (await w.cards(chat.id, "agent_setup")).map((c) => c.meta.state);
    assert.equal(states.filter((s) => s === "waiting").length, 1, "a new proposal replaces the old one");
  } finally {
    await w.close();
  }
});

test("a new agent: preview, edit first, a copy of how the asking agent runs but never on its own, hello in its own chat", async () => {
  const w = await world();
  try {
    // even an agent that works on its own can't create one
    const solo = await mockAgent(w.owner, "solo", { autonomy: "auto", model: "big-model" });
    const chat = (await w.owner.post("/api/chats", { dmAgent: solo.id })).json.chat;
    const said = await w.ask(chat.id, solo.id, "agent_create", { name: "Support Mail", job: "Answers support mail", instructions: "Read the mail.\nWrite kind answers.", reason: "You asked for it" });
    assert.match(said, /The agent does not exist yet/);
    assert.equal((await w.owner.get("/api/agents")).json.agents.length, 2);
    const [card] = await w.cards(chat.id, "agent_setup");
    assert.deepEqual(card.meta.after, { name: "Support Mail", job: "Answers support mail", instructions: "Read the mail.\nWrite kind answers." });
    assert.equal((await w.owner.post(`/api/setup-cards/${card.id}/accept`, { name: "  " })).status, 400);
    assert.equal((await state(w, card)).state, "waiting", "a bad edit leaves the card open");
    const r = await w.owner.post(`/api/setup-cards/${card.id}/accept`, { name: "Mia", autonomy: "auto", engine: "hermes" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const mia = (await w.owner.get(`/api/agents/${r.json.agent.id}`)).json.agent;
    assert.equal(mia.name, "Mia");
    assert.equal(mia.handle, "mia");
    assert.equal(mia.roleTitle, "Answers support mail");
    assert.equal(mia.instructions, "Read the mail.\nWrite kind answers.");
    assert.equal(mia.autonomy, "act");
    assert.deepEqual([mia.engine, mia.model, mia.sandbox], ["mock", "big-model", "local"]);
    assert.ok(mia.style && mia.colour);
    assert.equal(mia.createdBy, w.me.id);
    assert.notEqual(r.json.chatId, chat.id);
    const meta = await state(w, card);
    assert.equal(meta.state, "done");
    assert.equal(meta.newChatId, r.json.chatId);
    const hello = (await w.owner.get(`/api/chats/${r.json.chatId}/messages`)).json.messages;
    assert.equal(hello.length, 1);
    assert.equal(hello[0].body, "Hi Tash! I'm Mia. My job: Answers support mail. What should I start with?");
    assert.match(w.h.app.setup.changesSince(solo.id, chat.id, 1).join("\n"), /Tash created the agent Mia \(@mia\)/);
    assert.match(await w.ask(chat.id, solo.id, "agent_create", { name: "mia", job: "x", instructions: "y" }), /already an agent with the name Mia/);

    // in a group the new agent joins it. A name without Latin letters gets a handle that works
    const g = (await w.owner.post("/api/chats", { name: "Team", agents: [solo.id] })).json.chat;
    await w.ask(g.id, solo.id, "agent_create", { name: "مددگار", job: "Helps", instructions: "Help." });
    const [gc] = await w.cards(g.id, "agent_setup");
    const gr = await w.owner.post(`/api/setup-cards/${gc.id}/accept`, {});
    assert.equal(gr.status, 200, JSON.stringify(gr.json));
    assert.equal(gr.json.chatId, g.id);
    assert.equal(gr.json.agent.handle, "agent2");
    assert.ok(w.h.app.svc.isMember(g.id, "agent", gr.json.agent.id));

    // a new proposal takes the place of the old one
    const { agent, chat: c3 } = await w.dm();
    await w.ask(c3.id, agent.id, "agent_create", { name: "Rio", job: "x", instructions: "y" });
    const [p1] = await w.cards(c3.id, "agent_setup");
    await w.ask(c3.id, agent.id, "agent_create", { name: "Lea", job: "x", instructions: "y", replaces: p1.id });
    assert.equal((await state(w, p1)).state, "replaced");
    assert.equal((await w.owner.post(`/api/setup-cards/${p1.id}/accept`, {})).status, 409);
  } finally {
    await w.close();
  }
});

test("change an agent: old and new on the card, saved with a version, also for another agent, and never over a newer edit", async () => {
  const w = await world();
  try {
    const mia = await mockAgent(w.owner, "mia", { instructions: "Be formal.", roleTitle: "Support" });
    const chat = (await w.owner.post("/api/chats", { dmAgent: w.pip.id })).json.chat;
    assert.match(await w.ask(chat.id, w.pip.id, "agent_update", { agent: "@mia" }), /nothing would change[\s\S]*Be formal\./);
    assert.match(await w.ask(chat.id, w.pip.id, "agent_update", { agent: "nobody", job: "x" }), /There is no agent "nobody"/);
    await w.ask(chat.id, w.pip.id, "agent_update", { agent: "Mia", instructions: "Be warm.", job: "Support" });
    const [card] = await w.cards(chat.id, "agent_setup");
    assert.deepEqual(card.meta.before, { instructions: "Be formal." });
    assert.deepEqual(card.meta.after, { instructions: "Be warm." }, "only what changes");
    assert.equal(w.h.app.svc.agent(mia.id)!.instructions, "Be formal.");

    // somebody edits the agent in Settings first
    await w.owner.patch(`/api/agents/${mia.id}`, { instructions: "Be formal and short." });
    const stale = await w.owner.post(`/api/setup-cards/${card.id}/accept`, {});
    assert.equal(stale.status, 409);
    assert.match(stale.json.error, /Someone changed Mia/);
    assert.deepEqual((await state(w, card)).before, { instructions: "Be formal and short." });
    assert.equal(w.h.app.svc.agent(mia.id)!.instructions, "Be formal and short.");

    assert.equal((await w.owner.post(`/api/setup-cards/${card.id}/accept`, { instructions: "Be warm and short." })).status, 200);
    const now = w.h.app.svc.agent(mia.id)!;
    assert.equal(now.instructions, "Be warm and short.");
    assert.equal(now.roleTitle, "Support");
    const versions = (await w.owner.get(`/api/agents/${mia.id}/instructions/history`)).json.versions;
    assert.equal(versions.length, 2);
    assert.equal(versions[0].preview, "Be formal and short.");
    assert.equal(versions[0].savedBy, w.me.id);
    // Mia hears about her new instructions in every chat
    assert.match(w.h.app.setup.changesSince(mia.id, "c_other", 1).join("\n"), /Tash changed your setup\. Your instructions are now[\s\S]*Be warm and short\./);

    // the agent itself, by default
    await w.ask(chat.id, w.pip.id, "agent_update", { name: "Pippa" });
    const own = (await w.cards(chat.id, "agent_setup"))[1];
    assert.equal(own.meta.target.agentId, w.pip.id);
    assert.equal((await w.owner.post(`/api/setup-cards/${own.id}/accept`, {})).status, 200);
    assert.equal(w.h.app.svc.agent(w.pip.id)!.name, "Pippa");
    assert.equal(w.h.app.svc.agent(w.pip.id)!.handle, "pip");

    // the agent is gone before anyone decides
    await w.ask(chat.id, w.pip.id, "agent_update", { agent: "mia", job: "Nothing" });
    const last = (await w.cards(chat.id, "agent_setup"))[2];
    await w.owner.del(`/api/agents/${mia.id}`);
    assert.equal((await w.owner.post(`/api/setup-cards/${last.id}/accept`, {})).status, 409);
  } finally {
    await w.close();
  }
});

test("an old database gets the new table and column, and keeps its rows", () => {
  const dir = mkdtempSync(join(tmpdir(), "cc-ask-"));
  try {
    const path = join(dir, "old.db");
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE catalog_states (state TEXT PRIMARY KEY, slug TEXT NOT NULL, user_id TEXT NOT NULL, identity TEXT NOT NULL, composio_user_id TEXT NOT NULL,
      connected_account_id TEXT NOT NULL DEFAULT '', reconnect_id TEXT NOT NULL DEFAULT '', alias TEXT NOT NULL DEFAULT '', browser_hash TEXT NOT NULL, expires_at INTEGER NOT NULL);
      INSERT INTO catalog_states(state, slug, user_id, identity, composio_user_id, browser_hash, expires_at) VALUES('s1','gmail','u1','agent','cc','h',5);`);
    old.close();
    for (let i = 0; i < 2; i++) {
      const db = openDb(path);
      assert.equal((db.prepare("SELECT card FROM catalog_states WHERE state = 's1'").get() as any).card, "");
      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM setup_cards").get() as any).n, 0);
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
