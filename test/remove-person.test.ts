// SPDX-License-Identifier: AGPL-3.0-only
// Somebody leaves the company. Every way in is tried after that, one by one: a place that was
// forgotten is a hole. What they made stays, and an invite brings the same person back.
import test from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { createHash, createHmac, createSign, generateKeyPairSync } from "node:crypto";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import WebSocket from "ws";
import { FakeBrowserBackend } from "../server/src/browser/fake.ts";
import { personWhoLeft } from "../server/src/people.ts";
import { agentReply, Client, fakeServer, mockAgent, setupOwner, startApp, waitFor, type Harness } from "./helpers.ts";

const PASSWORD = "long-enough-pass";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function makeTestRsa(kid: string) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const part = (x: unknown) => Buffer.from(JSON.stringify(x)).toString("base64url");
  const signJwt = (payload: Record<string, unknown>) => {
    const text = `${part({ alg: "RS256", typ: "JWT", kid })}.${part(payload)}`;
    return `${text}.${createSign("RSA-SHA256").update(text).sign(privateKey).toString("base64url")}`;
  };
  return { jwks: { keys: [{ ...publicKey.export({ format: "jwk" }), kid, use: "sig", alg: "RS256" }] }, signJwt };
}
async function person(h: Harness, owner: Client, name: string, role: string) {
  const email = `${name.toLowerCase()}@lumen.test`;
  const user = (await owner.post("/api/users", { email, name, role, password: PASSWORD })).json.user;
  const c = new Client(h.url);
  assert.equal((await c.post("/api/login", { email, password: PASSWORD })).status, 200);
  return { c, id: user.id as string, email };
}
function open(h: Harness, path: string, headers: Record<string, string>) {
  const ws = new WebSocket(h.url.replace("http", "ws") + path, { headers });
  const s = { ws, events: [] as any[], closed: 0, refused: 0, frames: 0 };
  ws.on("message", (d, bin) => (bin ? s.frames++ : s.events.push(JSON.parse(String(d)))));
  ws.on("close", (code) => (s.closed = code));
  ws.on("unexpected-response", (_q, r) => (s.refused = r.statusCode!));
  ws.on("error", () => {});
  return waitFor(() => s.refused || s.events.length, `an answer on ${path}`).then(() => s);
}
const messages = async (c: Client, chatId: string) => (await c.get(`/api/chats/${chatId}/messages`)).json.messages as any[];

test("after a person is removed, every way in is closed at once, and what they made stays", async () => {
  const api = await fakeServer(() => ({ body: { ok: true } }));
  const h = await startApp({ browserBackend: new FakeBrowserBackend() });
  const db = h.app.db;
  const sockets: WebSocket[] = [];
  try {
    const owner = await setupOwner(h);
    const pip = await mockAgent(owner, "pip");
    const sam = await person(h, owner, "Sam", "admin");
    const bea = await person(h, owner, "Bea", "builder");
    const team = (await owner.post("/api/chats", { name: "Team", users: [sam.id, bea.id], agents: [pip.id] })).json.chat;
    const own = (await sam.c.post("/api/chats", { dmAgent: pip.id })).json.chat;

    // ---- everything Sam has
    const said = (await sam.c.post(`/api/chats/${team.id}/messages`, { body: "The offer is ready" })).json.message;
    const task = (await sam.c.post("/api/tasks", { chatId: team.id, title: "Call the printer", assigneeType: "user", assigneeId: sam.id })).json.task;
    const page = (await sam.c.post("/api/pages", { chatId: team.id, title: "Notes", body: "Hello" })).json.page;
    const up = await fetch(`${h.url}/api/chats/${team.id}/files`, { method: "POST", headers: { cookie: sam.c.cookie, "x-file-name": "offer.txt", "content-type": "text/plain" }, body: "offer" });
    const file = ((await up.json()) as any).file;
    const key = (await sam.c.post("/api/keys", { name: "laptop" })).json.token as string;
    const cookie = sam.c.cookie;
    const session = cookie.split("=")[1];
    const as = (path: string, headers: Record<string, string>) => fetch(h.url + path, { headers }).then((r) => r.status);
    assert.deepEqual([await as("/api/me", { cookie }), await as("/api/me", { authorization: `Bearer ${key}` })], [200, 200]);
    db.prepare("INSERT INTO push_subscriptions(id, user_id, endpoint, p256dh, auth, created_at) VALUES('ps1', ?, 'https://push.example/1', 'x', 'x', 1)").run(sam.id);
    const resetOwn = (await owner.post(`/api/users/${sam.id}/reset-link`)).json.link.split("/reset/")[1];
    const resetBea = (await sam.c.post(`/api/users/${bea.id}/reset-link`)).json.link.split("/reset/")[1];
    const invite = (await sam.c.post("/api/invites", { role: "admin" })).json.link.split("/invite/")[1];
    const live = {
      main: await open(h, "/ws", { cookie }),
      key: await open(h, "/ws", { authorization: `Bearer ${key}` }),
      browser: (await h.app.browser.open(pip.id, team.id, "https://example.com/"), await open(h, `/ws/browser/${pip.id}`, { cookie })),
      bea: await open(h, "/ws", { cookie: bea.c.cookie }),
    };
    sockets.push(live.main.ws, live.key.ws, live.browser.ws, live.bea.ws);
    live.browser.ws.send(JSON.stringify({ type: "take_control" }));
    await waitFor(() => h.app.browser.statusOf(pip.id).controlBy?.userId === sam.id, "Sam to control the browser");

    const conn = (await sam.c.post("/api/connections", { app: "http", name: "My Mail", identity: "user", baseUrl: api.url, secret: "personal-key-123456" })).json.connection;
    const shared = (await sam.c.post("/api/connections", { app: "http", name: "Team Shop", baseUrl: api.url, secret: "shared-key-123456" })).json.connection;
    const ask = { agent: h.app.svc.agent(pip.id)!, chatId: own.id, requester: { type: "user" as const, id: sam.id } };
    const names = async () => (await h.app.gateway.toolsFor(ask)).map((t) => t.name);
    assert.ok((await names()).includes("my_mail_get"));
    const login = (await sam.c.post("/api/logins", { name: "Shop", host: "shop.example", username: "sam", password: "pw-of-the-shop", agents: [pip.id] })).json.login;
    assert.equal(h.app.logins.listForAgent(pip.id).length, 1);

    const make = (c: Client, b: Record<string, unknown>) => c.post("/api/triggers", { chatId: team.id, agentId: pip.id, prompt: "!say done", ...b });
    const daily = (await make(sam.c, { kind: "schedule", name: "Daily", schedule: "30 8 * * *" })).json.trigger;
    const hook = (await make(sam.c, { kind: "webhook", name: "Hook", secret: "whsec_1234567890" })).json.trigger;
    const beas = (await make(bea.c, { kind: "schedule", name: "Hers", schedule: "30 8 * * *" })).json.trigger;
    const ring = () => fetch(`${h.url}/hooks/${hook.id}`, { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", "whsec_1234567890").update("{}").digest("hex")}` }, body: "{}" }).then((r) => r.status);
    const runsOf = (id: string) => (db.prepare("SELECT COUNT(*) AS n FROM trigger_runs WHERE trigger_id = ? AND delivery_id != ''").get(id) as any).n;
    await ring();
    const rung = runsOf(hook.id);
    assert.equal(rung, 1);
    const asked = h.app.triggers.createByAgent({ agentId: pip.id, chatId: team.id, name: "Asked in chat", cron: "30 8 * * *", tz: "UTC", prompt: "!say asked", requestedBy: sam.id } as any);
    // sign-ins that did not come back yet
    db.prepare("INSERT INTO oauth_states(state, provider, purpose, verifier, browser_hash, meta, expires_at) VALUES('st1','google','connect','v','b',?,?)").run(JSON.stringify({ userId: sam.id }), Date.now() + 60_000);
    db.prepare("INSERT INTO catalog_states(state, slug, user_id, identity, composio_user_id, browser_hash, expires_at) VALUES('st2','gmail',?,'user','x','b',?)").run(sam.id, Date.now() + 60_000);

    // Telegram on his own phone, a group he linked, and a code he did not use yet
    db.prepare("INSERT INTO telegram_bots(id, name, username, secret_id, created_at) VALUES('tb', 'Bot', 'bot', 'none', 1)").run();
    for (const type of ["private", "group"]) {
      db.prepare("INSERT INTO bridges(id, kind, chat_id, external_id, secret_id, config, created_at) VALUES(?, 'telegram', ?, ?, '', ?, 1)").run(`br_${type}`, own.id, type, JSON.stringify({ botId: "tb", type }));
      db.prepare("INSERT INTO telegram_link_codes(code, bot_id, chat_id, created_by, created_at, expires_at, used_at, linked_bridge_id) VALUES(?, 'tb', ?, ?, 1, 2, 2, ?)").run(type, own.id, sam.id, `br_${type}`);
    }
    db.prepare("INSERT INTO telegram_link_codes(code, bot_id, chat_id, created_by, created_at, expires_at) VALUES('OPEN', 'tb', ?, ?, 1, ?)").run(own.id, sam.id, Date.now() + 60_000);

    // ---- an agent works for Sam, waits for an OK, and has more of his work and Bea's in line
    await sam.c.post(`/api/chats/${own.id}/messages`, { body: '!tool my_mail_post {"path":"/send","body":{}}' });
    const waiting = await waitFor(async () => (await owner.get("/api/approvals?state=pending")).json.approvals[0], "the approval");
    const mailed = api.calls.length;
    // a new message lets the agent go on; the card stays open, and the long job keeps the next one in line
    await sam.c.post(`/api/chats/${own.id}/messages`, { body: "!slow 8000" });
    await waitFor(() => h.app.runtime.worker(pip.id).current?.text === "!slow 8000", "the long job");
    await sam.c.post(`/api/chats/${own.id}/messages`, { body: "!say second" });
    await bea.c.post(`/api/chats/${team.id}/messages`, { body: "@pip\n!say for Bea" });

    // a request that is on its way while he is removed: the headers are in, the text is not
    const slow = httpRequest(`${h.url}/api/chats/${team.id}/messages`, { method: "POST", headers: { cookie, "content-type": "application/json" } });
    const slowDone = new Promise<number>((resolve) => slow.on("response", (r) => resolve(r.statusCode!)));
    slow.write('{"body":"too ');
    await new Promise((r) => setTimeout(r, 80));

    // ---- he is removed
    const out = await owner.del(`/api/users/${sam.id}`);
    assert.deepEqual([out.status, out.json], [200, { ok: true, paused: 3 }]);

    // signed in, keys, sockets
    slow.end('late"}');
    assert.equal(await slowDone, 401, "a request on its way does nothing");
    assert.ok(!(await messages(owner, team.id)).some((m) => m.body === "too late"));
    for (const [what, headers] of Object.entries({ cookie: { cookie }, bearer: { authorization: `Bearer ${session}` }, key: { authorization: `Bearer ${key}` } }))
      for (const path of ["/api/me", "/api/chats", `/api/chats/${team.id}/messages`, `/api/files/${file.id}`, "/api/users"]) assert.equal(await as(path, headers as any), 401, `${what} ${path}`);
    await waitFor(() => live.main.closed && live.key.closed && live.browser.closed, "his connections to close", 3000);
    assert.deepEqual([live.main.closed, live.key.closed, live.browser.closed, live.bea.closed], [4001, 4001, 4001, 0]);
    assert.ok(!h.app.browser.statusOf(pip.id).controlBy, "nobody controls the browser");
    for (const path of ["/ws", `/ws/browser/${pip.id}`])
      for (const headers of [{ cookie }, { authorization: `Bearer ${key}` }] as any[]) assert.equal((await open(h, path, headers)).refused, 401);
    assert.equal((await open(h, `/ws?token=${session}`, {})).refused, 401);
    // rows alone would not help either
    db.prepare("INSERT INTO sessions(token, user_id, expires_at) VALUES('left-over', ?, ?)").run(sam.id, Date.now() + 60_000);
    db.prepare("UPDATE api_keys SET revoked_at = NULL WHERE user_id = ?").run(sam.id);
    assert.deepEqual([await as("/api/me", { cookie: "cc_session=left-over" }), await as("/api/me", { authorization: `Bearer ${key}` })], [401, 401]);
    assert.equal((await open(h, "/ws", { cookie: "cc_session=left-over" })).refused, 401);
    db.prepare("DELETE FROM sessions WHERE token = 'left-over'").run();
    db.prepare("UPDATE api_keys SET revoked_at = 1 WHERE user_id = ?").run(sam.id);

    // password, reset, invites, links he made
    const anon = new Client(h.url);
    assert.equal((await anon.post("/api/login", { email: sam.email, password: PASSWORD })).status, 401);
    await anon.post("/api/auth/forgot", { email: sam.email });
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM password_resets WHERE user_id = ? AND expires_at > ?").get(sam.id, Date.now()) as any).n, 0);
    for (const tok of [resetOwn, resetBea]) assert.equal((await anon.post(`/api/auth/reset/${tok}`, { password: "another-long-pass" })).status, 404);
    db.prepare("UPDATE password_resets SET expires_at = ? WHERE token_hash = ?").run(Date.now() + 60_000, sha(resetOwn));
    assert.equal((await anon.post(`/api/auth/reset/${resetOwn}`, { password: "another-long-pass" })).status, 404);
    assert.equal((await owner.post(`/api/users/${sam.id}/reset-link`)).status, 404);
    assert.equal((await anon.post(`/api/invites/accept/${invite}`, { name: "X", email: "x@lumen.test", password: PASSWORD })).status, 404);
    const cli = JSON.parse(execFileSync(process.execPath, ["server/src/cli.ts", "state"], { cwd: join(import.meta.dirname, ".."), env: { ...process.env, CIRCLECHAT_DATA: h.dir, CIRCLECHAT_MASTER_KEY: h.app.cfg.masterKey }, encoding: "utf8" }).trim().split("\n").at(-1)!);
    assert.equal(cli.users, 2);

    // notifications, sign-ins that come back late
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM push_subscriptions").get() as any).n, 0);
    db.prepare("INSERT INTO push_subscriptions(id, user_id, endpoint, p256dh, auth, created_at) VALUES('ps2', ?, 'https://push.example/2', 'x', 'x', 1)").run(sam.id);
    assert.deepEqual(await h.app.push.sendToUser(sam.id, { title: "t", body: "b" } as any), { sent: 0, failed: 0 });
    assert.equal((db.prepare("SELECT (SELECT COUNT(*) FROM oauth_states) + (SELECT COUNT(*) FROM catalog_states) AS n").get() as any).n, 0);

    assert.deepEqual((db.prepare("SELECT id FROM bridges").all() as any[]).map((b) => b.id), ["br_group"]);
    assert.ok(!db.prepare("SELECT 1 FROM telegram_link_codes WHERE code = 'OPEN'").get());

    // his own app and login: no agent, also not when it says he asked
    assert.equal(h.app.svc.approval(waiting.id).state, "cancelled");
    assert.ok(!(await names()).includes("my_mail_get"));
    assert.match((await h.app.gateway.call("my_mail_get", { path: "/inbox" }, ask)).text, /not available/);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(api.calls.length, mailed, "nothing was sent with his account");
    assert.equal((await bea.c.post(`/api/connections/${conn.id}/test`)).status, 403, "a test would use his account too");
    assert.equal(api.calls.length, mailed);
    assert.ok(db.prepare("SELECT 1 FROM connections WHERE id = ?").get(shared.id), "the team's app stays");
    assert.deepEqual(h.app.logins.listForAgent(pip.id), []);
    assert.throws(() => h.app.logins.openForAgent(login.id, pip.id), /has left/);
    assert.equal((await bea.c.get("/api/logins")).json.logins[0].leftBy, "Sam");
    await bea.c.patch(`/api/logins/${login.id}`, { name: "Web shop" });
    assert.throws(() => h.app.logins.openForAgent(login.id, pip.id), /has left/, "a new name is not enough");

    // work: his is gone, hers goes on
    await agentReply(owner, team.id, pip.id, said.ts);
    const works = db.prepare("SELECT from_id, state, error FROM deliveries WHERE from_type = 'user'").all() as any[];
    assert.ok(works.filter((d) => d.from_id === sam.id).every((d) => ["answered", "dropped"].includes(d.state) || d.error === "cancelled"), JSON.stringify(works));
    assert.ok(!db.prepare("SELECT 1 FROM messages WHERE body = 'second' AND author_type = 'agent'").get());

    // schedules: paused with the reason, and nothing starts them but a person who takes them over
    for (const t of [daily, hook, asked]) assert.deepEqual([h.app.triggers.get(t.id)!.enabled, h.app.triggers.get(t.id)!.pausedReason], [false, "left"], t.name);
    assert.equal(h.app.triggers.get(beas.id)!.enabled, true);
    assert.equal((await messages(bea.c, team.id)).filter((m) => m.meta?.reason === "trigger_paused" && /because Sam left/.test(m.body)).length, 3);
    db.prepare("UPDATE triggers SET enabled = 1 WHERE id IN (?, ?, ?)").run(daily.id, asked.id, hook.id); // even if something switched it on
    h.app.triggers.tick(new Date("2026-11-16T08:30:00Z"));
    await ring();
    assert.deepEqual([runsOf(daily.id), runsOf(asked.id), runsOf(hook.id)], [0, 0, rung]);
    const oldRun = (db.prepare("SELECT id FROM trigger_runs WHERE trigger_id = ? AND delivery_id != ''").get(hook.id) as any).id;
    const again = await bea.c.post(`/api/trigger-runs/${oldRun}/replay`);
    assert.ok(again.status >= 400 && /has left/.test(again.json.error), JSON.stringify(again.json));
    db.prepare("UPDATE triggers SET enabled = 0 WHERE id IN (?, ?, ?)").run(daily.id, asked.id, hook.id);
    assert.throws(() => h.app.triggers.update(asked.id, { enabled: true }), /has left/);
    assert.throws(() => h.app.triggers.createByAgent({ agentId: pip.id, chatId: team.id, name: "New", cron: "30 8 * * *", tz: "UTC", prompt: "x", requestedBy: sam.id } as any), /has left/);
    assert.equal((await bea.c.patch(`/api/chats/${team.id}/schedules/${asked.id}`, { enabled: true })).status, 200);
    assert.deepEqual([h.app.triggers.get(asked.id)!.requestedBy, h.app.triggers.get(asked.id)!.enabled], [bea.id, true]);
    assert.equal((await bea.c.patch(`/api/triggers/${daily.id}`, { enabled: true })).status, 200);
    assert.equal(h.app.triggers.get(daily.id)!.createdById, bea.id);

    // lists: not a choice any more, still a name
    const list = (await bea.c.get("/api/users")).json;
    assert.deepEqual(list.users.map((u: any) => u.name).sort(), ["Bea", "Tash"]);
    assert.deepEqual(list.former.map((u: any) => [u.name, u.leftAt > 0]), [["Sam", true]]);
    assert.ok(!h.app.svc.chat(team.id)!.members.some((m: any) => m.id === sam.id));
    assert.equal(h.app.svc.isMember(own.id, "user", sam.id), false);
    await owner.post(`/api/chats/${team.id}/members`, { type: "user", id: sam.id });
    assert.ok(!h.app.svc.chat(team.id)!.members.some((m: any) => m.id === sam.id), "can't be added to a chat");
    assert.ok(!(await owner.post("/api/chats", { name: "New", users: [sam.id] })).json.chat.members.some((m: any) => m.id === sam.id));
    assert.ok((await messages(bea.c, team.id)).some((m) => m.id === said.id && m.authorId === sam.id));
    assert.ok((await messages(bea.c, team.id)).some((m) => m.body === "Sam left the workspace."));
    assert.equal(h.app.svc.authorName("user", sam.id), "Sam");
    assert.ok(h.app.svc.file(file.id));
    assert.equal(h.app.svc.task(task.id).assigneeId, sam.id);
    assert.equal((await bea.c.get(`/api/pages/${page.id}`)).status, 200);

    // twice is not an error in the data
    assert.equal((await owner.del(`/api/users/${sam.id}`)).status, 404);
  } finally {
    for (const ws of sockets) ws.terminate();
    await h.close();
    await api.close();
  }
});

test("who may remove whom", async () => {
  const h = await startApp();
  try {
    const owner = await setupOwner(h);
    const ownerId = (await owner.get("/api/me")).json.user.id;
    const ada = await person(h, owner, "Ada", "admin");
    const cy = await person(h, owner, "Cy", "admin");
    const bea = await person(h, owner, "Bea", "builder");
    const mo = await person(h, owner, "Mo", "member");
    const key = (await ada.c.post("/api/keys", { name: "k" })).json.token;
    const del = async (c: Client, id: string) => (await c.del(`/api/users/${id}`)).status;
    assert.deepEqual([await del(bea.c, mo.id), await del(mo.c, bea.id)], [403, 403], "builders and members can't");
    assert.equal((await fetch(`${h.url}/api/users/${mo.id}`, { method: "DELETE", headers: { authorization: `Bearer ${key}` } })).status, 403, "not with an API key");
    assert.deepEqual([await del(ada.c, ownerId), await del(ada.c, ada.id), await del(owner, ownerId)], [403, 400, 400], "not the owner, not yourself");
    assert.equal(await del(owner, "u_nobody"), 404);
    assert.deepEqual([await del(ada.c, mo.id), await del(ada.c, cy.id)], [200, 200], "admins like reset links");
    assert.equal((await owner.patch(`/api/users/${mo.id}`, { role: "admin" })).status, 404, "a role can't be given to somebody who left");
    assert.equal((await owner.get("/api/me")).status, 200);
  } finally {
    await h.close();
  }
});

test("the same email brings the same person back, without the old keys and sessions", async () => {
  const h = await startApp();
  try {
    const owner = await setupOwner(h);
    const pip = await mockAgent(owner, "pip");
    const sam = await person(h, owner, "Sam", "admin");
    const team = (await owner.post("/api/chats", { name: "Team", users: [sam.id], agents: [pip.id] })).json.chat;
    const own = (await sam.c.post("/api/chats", { dmAgent: pip.id })).json.chat;
    const key = (await sam.c.post("/api/keys", { name: "k" })).json.token;
    const oldCookie = sam.c.cookie;
    const conn = (await sam.c.post("/api/connections", { app: "http", name: "My Mail", identity: "user", baseUrl: "https://mail.example", secret: "personal-key-123456" })).json.connection;
    await owner.del(`/api/users/${sam.id}`);
    assert.equal(personWhoLeft(h.app.db, sam.email), sam.id);

    // a link for anyone does not prove the address
    const anyone = (await owner.post("/api/invites", { role: "member" })).json.link.split("/invite/")[1];
    const no = await new Client(h.url).post(`/api/invites/accept/${anyone}`, { name: "Sam", email: sam.email, password: "brand-new-pass-1" });
    assert.equal(no.status, 400);
    assert.match(no.json.error, /someone who left/);
    assert.ok(personWhoLeft(h.app.db, sam.email));

    const made = await owner.post("/api/invites", { role: "member", email: sam.email, name: "Sam", chats: [team.id] });
    assert.equal(made.status, 200, JSON.stringify(made.json));
    const back = new Client(h.url);
    const r = await back.post(`/api/invites/accept/${made.json.link.split("/invite/")[1]}`, { name: "Sam", email: sam.email, password: "brand-new-pass-1" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual([r.json.user.id, r.json.user.role], [sam.id, "member"]);
    const old = (headers: Record<string, string>) => fetch(`${h.url}/api/me`, { headers }).then((x) => x.status);
    assert.deepEqual([await old({ cookie: oldCookie }), await old({ authorization: `Bearer ${key}` })], [401, 401]);
    assert.equal((await new Client(h.url).post("/api/login", { email: sam.email, password: PASSWORD })).status, 401, "the old password is gone");
    assert.deepEqual((await back.get("/api/chats")).json.chats.map((c: any) => c.id).sort(), [team.id, own.id].sort());
    assert.deepEqual((await owner.get("/api/users")).json.former, []);
    assert.ok(h.app.db.prepare("SELECT 1 FROM connections WHERE id = ?").get(conn.id));

    // and with a temporary password from an admin
    await owner.del(`/api/users/${sam.id}`);
    const again = await owner.post("/api/users", { email: sam.email, name: "Sam", role: "builder", password: "third-long-pass" });
    assert.deepEqual([again.json.user?.id, again.json.user?.role], [sam.id, "builder"]);
    assert.equal((await new Client(h.url).post("/api/login", { email: sam.email, password: "third-long-pass" })).status, 200);
  } finally {
    await h.close();
  }
});

test("Google: a person who left is refused by account, by address and by auto-join; an invite brings them back", async () => {
  const rsa = makeTestRsa("left-kid");
  let claims: Record<string, unknown> = {};
  let nonce = "";
  let gate: Promise<void> | null = null;
  const h = await startApp();
  h.app.oauthFetch = (async (url: any) => {
    const u = String(url);
    if (u.includes("/certs")) return new Response(JSON.stringify(rsa.jwks));
    if (gate) await gate;
    const id_token = rsa.signJwt({ iss: "https://accounts.google.com", aud: "google-client", exp: Math.floor(Date.now() / 1000) + 600, nonce, email_verified: true, name: "Sam", ...claims });
    return new Response(JSON.stringify({ access_token: "at", refresh_token: "rt", expires_in: 3600, id_token, scope: "openid email" }));
  }) as typeof fetch;
  try {
    const owner = await setupOwner(h);
    await owner.put("/api/oauth/providers/google", { clientId: "google-client", clientSecret: "s", enabledLogin: true, autoJoin: true, allowedDomains: ["lumen.test"] });
    const start = async (path: string, cookie = "", post?: unknown) => {
      const r = await fetch(h.url + path, { redirect: "manual", method: post ? "POST" : "GET", headers: { cookie, "content-type": "application/json" }, body: post ? JSON.stringify(post) : undefined });
      const to = new URL(r.headers.get("location") ?? ((await r.json()) as any).url);
      nonce = to.searchParams.get("nonce") ?? "";
      const bind = r.headers.getSetCookie().find((x) => x.startsWith("cc_oauth_bind="))!.split(";")[0];
      return () => fetch(`${h.url}/api/oauth/google/callback?code=c&state=${to.searchParams.get("state")}`, { redirect: "manual", headers: { cookie: `${bind}; ${cookie}` } });
    };
    const google = async (who: Record<string, unknown>, invite = "") => {
      const finish = await start(`/api/oauth/google/login${invite ? `?invite=${invite}` : ""}`);
      claims = who;
      const r = await finish();
      return { to: r.headers.get("location"), cookie: r.headers.getSetCookie().find((x) => x.startsWith("cc_session="))?.split(";")[0] ?? "" };
    };
    const me = { sub: "g-sam", email: "sam@lumen.test" };
    const first = await google(me);
    assert.equal(first.to, "/chats");
    const c = new Client(h.url);
    c.cookie = first.cookie;
    const sam = (await c.get("/api/me")).json.user;
    await owner.patch(`/api/users/${sam.id}`, { role: "builder" });

    // he is connecting an app when he is removed: the callback is already past its first checks
    const finish = await start("/api/connections/oauth/start", first.cookie, { app: "gmail", identity: "user" });
    let go = () => {};
    gate = new Promise<void>((r) => (go = r));
    const late = finish();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await owner.del(`/api/users/${sam.id}`)).status, 200);
    go();
    gate = null;
    assert.match((await late).headers.get("location")!, /oauth_error=/);
    assert.equal((h.app.db.prepare("SELECT COUNT(*) AS n FROM connections").get() as any).n, 0);

    for (const [what, who] of Object.entries({ "same account": me, "new address": { ...me, email: "sam.new@lumen.test" }, "other account, same address": { ...me, sub: "g-other" } })) {
      const r = await google(who);
      assert.deepEqual([r.to, r.cookie], ["/?oauth_error=left", ""], what);
    }
    assert.equal((await owner.get("/api/users")).json.users.length, 1, "nobody joined");

    const invite = (await owner.post("/api/invites", { role: "member", email: me.email })).json.link.split("/invite/")[1];
    const back = await google(me, invite);
    assert.equal(back.to, "/chats");
    c.cookie = back.cookie;
    assert.equal((await c.get("/api/me")).json.user.id, sam.id);
    assert.equal((await google(me)).to, "/chats");
  } finally {
    await h.close();
  }
});

test("a trigger that listens to the own account of a person who left stops, and nobody else can turn it on", async () => {
  const h = await startApp();
  try {
    const owner = await setupOwner(h);
    const pip = await mockAgent(owner, "pip");
    const sam = await person(h, owner, "Sam", "builder");
    const team = (await owner.post("/api/chats", { name: "Team", users: [sam.id], agents: [pip.id] })).json.chat;
    h.app.db.prepare("INSERT INTO connections(id, app, name, identity, owner_user_id, config, status, created_at) VALUES('conn_s','composio','Gmail','user',?,'{}','ok',1)").run(sam.id);
    h.app.gateway.setGrants("connection", "conn_s", [{ type: "workspace" }]);
    const event = { connectionId: "conn_s", appName: "Gmail", type: "X", label: "New email", source: "catalog", slug: "gmail", settings: {}, accountId: "ca" };
    const t = h.app.triggers.create({ kind: "webhook", name: "Mail", chatId: team.id, agentId: pip.id, prompt: "!say hi", requestedBy: sam.id, createdById: sam.id, event } as any);
    assert.equal((await owner.del(`/api/users/${sam.id}`)).json.paused, 1);
    const on = await owner.patch(`/api/chats/${team.id}/schedules/${t.id}`, { enabled: true });
    assert.equal(on.status, 400);
    assert.match(on.json.error, /Sam's own Gmail account/);
    assert.equal(h.app.triggers.get(t.id)!.enabled, false);
  } finally {
    await h.close();
  }
});
