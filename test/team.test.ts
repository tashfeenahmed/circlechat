// SPDX-License-Identifier: AGPL-3.0-only
// Integration tests for team features: invite links, personal API keys, PWA headers, task details & comments.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { DatabaseSync } from "node:sqlite";
import WebSocket from "ws";
import { startApp, setupOwner, mockAgent, agentReply, Client } from "./helpers.ts";
import { openDb } from "../server/src/db.ts";
import { requestOrigin } from "../server/src/hosting.ts";
import { sha256 } from "../server/src/crypto.ts";
import { staticHandler } from "../server/src/api.ts";
import { REPO_ROOT } from "../server/src/agents/engines.ts";

test("invites: create, list, accept, chat join, locked email, single-use race, revoke, limits, permissions, rate limit", async () => {
  const h = await startApp({ trustProxy: true });
  try {
    const owner = await setupOwner(h);
    const launch = (await owner.post("/api/chats", { name: "Launch" })).json.chat;

    // proxy origin building
    assert.equal(
      requestOrigin("http://127.0.0.1:3100/api/invites", (n) => ({ "x-forwarded-proto": "https", "x-forwarded-host": "lumen.circlechat.co" })[n], true),
      "https://lumen.circlechat.co",
    );
    assert.equal(
      requestOrigin("http://127.0.0.1:3100/api/invites", (n) => ({ "x-forwarded-proto": "https", "x-forwarded-host": "evil.test/foo" })[n], true),
      "https://127.0.0.1:3100",
      "malformed forwarded host falls back to request URL host",
    );
    assert.equal(
      requestOrigin("http://127.0.0.1:3100/api/invites", (n) => ({ "x-forwarded-proto": "https", "x-forwarded-host": "evil.test" })[n], false),
      "http://127.0.0.1:3100",
      "forwarded headers ignored without trustProxy",
    );

    // cannot invite owner or bad role
    assert.equal((await owner.post("/api/invites", { role: "owner" })).status, 400);
    assert.equal((await owner.post("/api/invites", { role: "superadmin" })).status, 400);
    assert.equal((await owner.post("/api/invites", { email: "not-an-email" })).status, 400);

    // create invite with locked email and chat
    const created = await owner.post("/api/invites", { role: "builder", name: "Sam", email: "Sam@Lumen.test", chats: [launch.id] });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    assert.ok(created.json.link.startsWith(`${h.url}/invite/`));
    const tok = created.json.link.split("/invite/")[1];
    assert.ok(tok.length >= 40);

    // only SHA-256 hash stored in DB; list never returns raw token or hash
    const dbRow = h.app.db.prepare("SELECT token_hash FROM invites WHERE id = ?").get(created.json.invite.id) as any;
    assert.equal(dbRow.token_hash, sha256(tok));
    const listed = await owner.get("/api/invites");
    assert.equal(listed.status, 200);
    assert.equal(listed.json.invites.length, 1);
    assert.equal(JSON.stringify(listed.json).includes(tok), false, "token never listed");
    assert.equal(JSON.stringify(listed.json).includes(dbRow.token_hash), false, "token_hash never listed");

    // public GET returns only safe fields
    const anon = new Client(h.url);
    const preview = await anon.get(`/api/invites/accept/${tok}`);
    assert.equal(preview.status, 200);
    assert.deepEqual(Object.keys(preview.json).sort(), ["email", "invitedBy", "name", "role", "workspace"]);
    assert.equal(preview.json.workspace, "Lumen");
    assert.equal(preview.json.invitedBy, "Tash");
    assert.equal(preview.json.role, "builder");
    assert.equal(preview.json.email, "sam@lumen.test");

    // locked email enforcement + password validation
    assert.equal((await anon.post(`/api/invites/accept/${tok}`, { name: "Sam", email: "other@lumen.test", password: "a good password" })).status, 400);
    assert.equal((await anon.post(`/api/invites/accept/${tok}`, { name: "Sam", email: "sam@lumen.test", password: "short" })).status, 400);

    // accept succeeds, signs user in, joins chat
    const joined = await anon.post(`/api/invites/accept/${tok}`, { name: "Sam", email: "sam@lumen.test", password: "sam secret pass" });
    assert.equal(joined.status, 200, JSON.stringify(joined.json));
    assert.equal(joined.json.user.role, "builder");
    assert.ok(anon.cookie.startsWith("cc_session="), "signed in via cookie");
    const samChats = (await anon.get("/api/chats")).json.chats;
    assert.ok(samChats.some((c: any) => c.id === launch.id), "joined invited chat");

    // builder cannot manage invites
    assert.equal((await anon.get("/api/invites")).status, 403);
    assert.equal((await anon.post("/api/invites", { role: "member" })).status, 403);
    assert.equal((await anon.del(`/api/invites/${created.json.invite.id}`)).status, 403);

    // cannot revoke already-used invite
    assert.equal((await owner.del(`/api/invites/${created.json.invite.id}`)).status, 409);

    // race: two people accepting one open invite simultaneously -> exactly one wins
    const open = (await owner.post("/api/invites", { role: "member" })).json;
    const openTok = open.link.split("/invite/")[1];
    const [r1, r2] = await Promise.all([
      new Client(h.url).post(`/api/invites/accept/${openTok}`, { name: "A", email: "a@lumen.test", password: "password-one" }),
      new Client(h.url).post(`/api/invites/accept/${openTok}`, { name: "B", email: "b@lumen.test", password: "password-two" }),
    ]);
    assert.deepEqual([r1.status, r2.status].sort(), [200, 404], "exactly one wins the race");

    // generic identical 404 for unknown, used, revoked, expired
    const toRevoke = (await owner.post("/api/invites", { role: "member" })).json;
    const revTok = toRevoke.link.split("/invite/")[1];
    assert.equal((await owner.del(`/api/invites/${toRevoke.invite.id}`)).status, 200);

    const toExpire = (await owner.post("/api/invites", { role: "member" })).json;
    const expTok = toExpire.link.split("/invite/")[1];
    h.app.db.prepare("UPDATE invites SET expires_at = ? WHERE id = ?").run(Date.now() - 1000, toExpire.invite.id);

    const deadResponses = await Promise.all([
      new Client(h.url).get("/api/invites/accept/does-not-exist-token"),
      new Client(h.url).get(`/api/invites/accept/${tok}`),
      new Client(h.url).get(`/api/invites/accept/${revTok}`),
      new Client(h.url).get(`/api/invites/accept/${expTok}`),
    ]);
    for (const r of deadResponses) {
      assert.equal(r.status, 404);
      assert.equal(r.json.error, deadResponses[0].json.error, "identical generic 404 message");
    }

    // 50 pending cap
    const pendingIds: string[] = [];
    for (let i = 0; i < 50; i++) {
      const r = await owner.post("/api/invites", { role: "member", name: `Guest ${i}` });
      assert.equal(r.status, 200);
      pendingIds.push(r.json.invite.id);
    }
    assert.equal((await owner.post("/api/invites", { role: "member" })).status, 400, "51st pending invite refused");
    assert.equal((await owner.del(`/api/invites/${pendingIds[0]}`)).status, 200);
    assert.equal((await owner.post("/api/invites", { role: "member" })).status, 200, "allowed again after revoke");

    // rate limit on public invite routes per IP
    const guesser = (path: string, method = "GET") =>
      fetch(h.url + path, {
        method,
        headers: { "x-forwarded-for": "198.51.100.42", "content-type": "application/json" },
        body: method === "POST" ? JSON.stringify({ name: "X", email: "x@x.test", password: "password123" }) : undefined,
      });
    for (let i = 0; i < 20; i++) {
      const r = await guesser(`/api/invites/accept/bad-${i}`);
      assert.equal(r.status, 404);
    }
    assert.equal((await guesser("/api/invites/accept/bad-21")).status, 429, "GET rate limited");
    assert.equal((await guesser("/api/invites/accept/bad-22", "POST")).status, 429, "POST rate limited");
  } finally {
    await h.close();
  }
});

test("personal API keys: create, auth, restrictions, last_used_at throttle, role change, password change, admin revoke, limits, websocket", async () => {
  const h = await startApp();
  try {
    const owner = await setupOwner(h);
    const created = await owner.post("/api/keys", { name: "CI script" });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const tok: string = created.json.token;
    assert.match(tok, /^cc_[A-Za-z0-9_-]{40}$/, "cc_ + 40 url-safe chars");
    assert.equal(created.json.key.prefix, tok.slice(0, 7));

    // only SHA-256 stored; list never exposes token or hash
    const dbKey = h.app.db.prepare("SELECT key_hash FROM api_keys WHERE id = ?").get(created.json.key.id) as any;
    assert.equal(dbKey.key_hash, sha256(tok));
    const list = await owner.get("/api/keys");
    assert.equal(list.status, 200);
    assert.equal(list.json.keys.length, 1);
    assert.equal(JSON.stringify(list.json).includes(tok), false);
    assert.equal(JSON.stringify(list.json).includes(dbKey.key_hash), false);

    // bearer helper
    const bearer = (path: string, method = "GET", body?: unknown, key = tok) =>
      fetch(h.url + path, {
        method,
        headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });

    // works on normal API routes and updates last_used_at
    const meRes = await bearer("/api/me");
    assert.equal(meRes.status, 200);
    assert.equal((await meRes.json()).user.email, "tash@lumen.test");
    const firstUsed = (await owner.get("/api/keys")).json.keys[0].lastUsedAt;
    assert.ok(firstUsed > 0);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal((await bearer("/api/chats")).status, 200);
    assert.equal((await owner.get("/api/keys")).json.keys[0].lastUsedAt, firstUsed, "last_used_at throttled within 1 minute");
    h.app.db.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").run(Date.now() - 65_000, created.json.key.id);
    assert.equal((await bearer("/api/chats")).status, 200);
    assert.ok((await owner.get("/api/keys")).json.keys[0].lastUsedAt > firstUsed, "last_used_at updates after 1 minute");

    // works on WebSocket (same as session token)
    const wsOk = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`${h.url.replace("http", "ws")}/ws?token=${encodeURIComponent(tok)}`);
      ws.on("message", (d) => {
        if (JSON.parse(String(d)).type === "hello") {
          ws.close();
          resolve(true);
        }
      });
      ws.on("error", () => resolve(false));
      ws.on("close", () => resolve(false));
    });
    assert.equal(wsOk, true, "API key works on websocket");

    // restricted operations return 403 when called with an API key
    assert.equal((await bearer("/api/keys")).status, 403);
    assert.equal((await bearer("/api/keys", "POST", { name: "x" })).status, 403);
    assert.equal((await bearer(`/api/keys/${created.json.key.id}`, "DELETE")).status, 403);
    assert.equal((await bearer("/api/invites")).status, 403);
    assert.equal((await bearer("/api/invites", "POST", { role: "member" })).status, 403);
    assert.equal((await bearer("/api/me", "PATCH", { currentPassword: "correct horse battery", password: "another-password" })).status, 403);
    assert.equal((await bearer("/sso?token=abc")).status, 403);

    // member key respects role changes and chat visibility immediately
    const u = (await owner.post("/api/users", { email: "dev@lumen.test", name: "Dev", role: "member", password: "dev-password-1" })).json.user;
    const dev = new Client(h.url);
    await dev.post("/api/login", { email: "dev@lumen.test", password: "dev-password-1" });
    const devKey = (await dev.post("/api/keys", { name: "Dev script" })).json;
    assert.equal((await bearer("/api/agents", "POST", { name: "Bot", engine: "mock" }, devKey.token)).status, 403);
    // promote dev to builder -> key gets builder permissions immediately
    await owner.patch(`/api/users/${u.id}`, { role: "builder" });
    assert.equal((await bearer("/api/agents", "POST", { name: "Bot", engine: "mock", sandbox: "local" }, devKey.token)).status, 200);
    // non-admin cannot inspect other users' keys
    assert.equal((await dev.get(`/api/users/${u.id}/keys`)).status, 403);

    // password change keeps keys by default, revokes when revokeKeys: true
    assert.equal((await dev.patch("/api/me", { currentPassword: "dev-password-1", password: "dev-password-2" })).status, 200);
    assert.equal((await bearer("/api/me", "GET", undefined, devKey.token)).status, 200, "keys kept by default on password change");
    assert.equal((await dev.patch("/api/me", { currentPassword: "dev-password-2", password: "dev-password-3", revokeKeys: true })).status, 200);
    assert.equal((await bearer("/api/me", "GET", undefined, devKey.token)).status, 401, "keys revoked when requested");

    // admin can list and revoke another user's keys from People
    const devKey2 = (await dev.post("/api/keys", { name: "Backup" })).json;
    const adminList = await owner.get(`/api/users/${u.id}/keys`);
    assert.equal(adminList.status, 200);
    assert.equal(adminList.json.keys.length, 1);
    assert.equal(JSON.stringify(adminList.json).includes(devKey2.token), false);
    assert.equal((await owner.del(`/api/users/${u.id}/keys/${devKey2.key.id}`)).status, 200);
    assert.equal((await bearer("/api/me", "GET", undefined, devKey2.token)).status, 401);

    // removing a user deletes their keys via cascade
    const devKey3 = (await dev.post("/api/keys", { name: "Temp" })).json;
    h.app.db.prepare("DELETE FROM users WHERE id = ?").run(u.id);
    assert.equal((await bearer("/api/me", "GET", undefined, devKey3.token)).status, 401);

    // 10 active keys cap per user
    for (let i = 0; i < 9; i++) assert.equal((await owner.post("/api/keys", { name: `Key ${i}` })).status, 200);
    assert.equal((await owner.post("/api/keys", { name: "Eleventh" })).status, 400, "11th active key refused");
    assert.equal((await owner.del(`/api/keys/${created.json.key.id}`)).status, 200);
    assert.equal((await bearer("/api/me")).status, 401, "revoked key rejected immediately");
    assert.equal((await owner.post("/api/keys", { name: "Replacement" })).status, 200);
  } finally {
    await h.close();
  }
});

test("PWA: manifest, icons, service worker headers and route rules", async () => {
  const pubDir = join(REPO_ROOT, "web", "public");
  const serve = staticHandler(pubDir);

  const manifestFile = serve("/manifest.webmanifest");
  assert.ok(manifestFile, "manifest exists");
  assert.equal(manifestFile.type, "application/manifest+json");
  const manifest = JSON.parse(manifestFile.body.toString("utf8"));
  assert.equal(manifest.name, "CircleChat");
  assert.equal(manifest.short_name, "CircleChat");
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.start_url, "/");
  assert.equal(manifest.scope, "/");
  const sizes = manifest.icons.map((i: any) => `${i.sizes}:${i.purpose}`);
  assert.ok(sizes.includes("192x192:any"));
  assert.ok(sizes.includes("512x512:any"));
  assert.ok(sizes.includes("512x512:maskable"));
  for (const icon of manifest.icons) {
    const f = serve(icon.src);
    assert.ok(f, `icon ${icon.src} exists`);
    assert.equal(f.type, "image/png");
    assert.equal(f.body.subarray(0, 4).toString("hex"), "89504e47", `${icon.src} is a real PNG`);
  }
  const appleIcon = serve("/icons/apple-touch-icon.png");
  assert.ok(appleIcon && appleIcon.type === "image/png");
  assert.equal(appleIcon.body.subarray(0, 4).toString("hex"), "89504e47");

  // service worker route classification: run the actual sw.js in a sandbox
  const swFile = serve("/sw.js");
  assert.ok(swFile && swFile.type === "text/javascript");
  const swSrc = swFile.body.toString("utf8");
  const sandbox: any = { globalThis: {} };
  vm.runInNewContext(swSrc, sandbox);
  const classify: (m: string, p: string, mode: string, sameOrigin: boolean) => string = sandbox.globalThis.__ccSwClassify;
  assert.equal(typeof classify, "function");

  for (const p of ["/api/chats", "/api/state", "/api", "/ws", "/hooks/h_1", "/mcp/tok", "/sso", "/llm/tok/v1", "/invite/abc", "/head.js", "/sw.js", "/healthz"]) {
    assert.equal(classify("GET", p, "cors", true), "bypass", `GET ${p} bypassed`);
    assert.equal(classify("GET", p, "navigate", true), "bypass", `navigate ${p} bypassed`);
  }
  for (const m of ["POST", "PUT", "PATCH", "DELETE"]) {
    assert.equal(classify(m, "/assets/app.js", "cors", true), "bypass", `${m} bypassed`);
    assert.equal(classify(m, "/", "navigate", true), "bypass", `${m} / bypassed`);
  }
  assert.equal(classify("GET", "/assets/index-abc.js", "cors", false), "bypass", "cross-origin bypassed");
  assert.equal(classify("GET", "/assets/index-abc.js", "cors", true), "asset", "hashed asset cache-first");
  assert.equal(classify("GET", "/", "navigate", true), "navigate", "root navigation network-first");
  assert.equal(classify("GET", "/chats/c_123", "navigate", true), "navigate", "SPA navigation network-first");
  assert.equal(classify("GET", "/index.html", "cors", true), "navigate", "index.html network-first");

  // verify live HTTP headers if web/dist has been built
  if (existsSync(join(REPO_ROOT, "web", "dist", "sw.js"))) {
    const h = await startApp();
    try {
      const swRes = await fetch(h.url + "/sw.js");
      assert.equal(swRes.status, 200);
      assert.equal(swRes.headers.get("cache-control"), "no-cache");
      assert.match(swRes.headers.get("content-type") ?? "", /javascript/);
      const manRes = await fetch(h.url + "/manifest.webmanifest");
      assert.equal(manRes.status, 200);
      assert.equal(manRes.headers.get("content-type"), "application/manifest+json");
      const icRes = await fetch(h.url + "/icons/icon-192.png");
      assert.equal(icRes.status, 200);
      assert.equal(icRes.headers.get("content-type"), "image/png");
    } finally {
      await h.close();
    }
  }
});

test("tasks: description, priority, comments, privacy, websocket, DB migration and agent tools", async () => {
  // 1. Existing database without description/priority columns upgrades automatically
  const tmpDir = mkdtempSync(join(tmpdir(), "cc-mig-"));
  try {
    const dbPath = join(tmpDir, "old.db");
    const oldDb = new DatabaseSync(dbPath);
    oldDb.exec(`
      CREATE TABLE chats (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, created_by TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE, title TEXT NOT NULL,
        assignee_type TEXT NOT NULL DEFAULT '', assignee_id TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','working','needs_you','checking','done')),
        plan_id TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      INSERT INTO chats VALUES('c_1', 'group', 'General', 'u_1', 1);
      INSERT INTO tasks VALUES('t_old', 'c_1', 'Old task', '', '', 'todo', '', 'u_1', 1, 1);
    `);
    oldDb.close();
    const migrated = openDb(dbPath);
    const cols = (migrated.prepare("PRAGMA table_info(tasks)").all() as any[]).map((c) => c.name);
    assert.ok(cols.includes("description"), "description column added");
    assert.ok(cols.includes("priority"), "priority column added");
    const row = migrated.prepare("SELECT description, priority FROM tasks WHERE id = 't_old'").get() as any;
    assert.equal(row.description, "");
    assert.equal(row.priority, "");
    migrated.close();
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // 2. Full API, privacy, websocket, comments, agent tools and wake rules
  const h = await startApp();
  try {
    const owner = await setupOwner(h);
    const pip = await mockAgent(owner, "pip");
    const wren = await mockAgent(owner, "wren");

    // member A in the chat, member B outside the chat
    const uA = (await owner.post("/api/users", { email: "a@lumen.test", name: "Alice", role: "member", password: "alice-password-1" })).json.user;
    await owner.post("/api/users", { email: "b@lumen.test", name: "Bob", role: "member", password: "bob-password-123" });
    const alice = new Client(h.url);
    await alice.post("/api/login", { email: "a@lumen.test", password: "alice-password-1" });
    const bob = new Client(h.url);
    await bob.post("/api/login", { email: "b@lumen.test", password: "bob-password-123" });

    const chat = (await owner.post("/api/chats", { name: "Launch", users: [uA.id], agents: [pip.id, wren.id] })).json.chat;
    const otherChat = (await owner.post("/api/chats", { name: "Private", agents: [wren.id] })).json.chat;

    // validation: bad priority rejected; long description capped at 10,000
    assert.equal((await owner.post("/api/tasks", { chatId: chat.id, title: "Bad", priority: "critical" })).status, 400);
    const tRes = await owner.post("/api/tasks", {
      chatId: chat.id,
      title: "Ship release",
      description: "D".repeat(10_500),
      priority: "high",
      assigneeType: "agent",
      assigneeId: pip.id,
    });
    assert.equal(tRes.status, 200);
    const task = tRes.json.task;
    assert.equal(task.priority, "high");
    assert.equal(task.description.length, 10_000, "description capped at 10,000");
    assert.equal(task.commentCount, 0);

    // bad priority on PATCH rejected
    assert.equal((await owner.patch(`/api/tasks/${task.id}`, { priority: "super" })).status, 400);

    // websocket: alice receives task_comment, bob does not
    const aliceEvents: any[] = [];
    const bobEvents: any[] = [];
    const wsA = new WebSocket(`${h.url.replace("http", "ws")}/ws`, { headers: { cookie: alice.cookie } });
    const wsB = new WebSocket(`${h.url.replace("http", "ws")}/ws`, { headers: { cookie: bob.cookie } });
    await Promise.all([
      new Promise<void>((r) => wsA.on("message", (d) => { const e = JSON.parse(String(d)); aliceEvents.push(e); if (e.type === "hello") r(); })),
      new Promise<void>((r) => wsB.on("message", (d) => { const e = JSON.parse(String(d)); bobEvents.push(e); if (e.type === "hello") r(); })),
    ]);

    // comments: create, oldest-first order, cap 4000, delete permissions, privacy
    assert.equal((await owner.post(`/api/tasks/${task.id}/comments`, { body: "   " })).status, 400);
    const c1 = (await alice.post(`/api/tasks/${task.id}/comments`, { body: "First note " + "x".repeat(4100) })).json.comment;
    assert.equal(c1.body.length, 4000, "comment capped at 4000");
    const c2 = (await owner.post(`/api/tasks/${task.id}/comments`, { body: "Second note" })).json.comment;

    const detail = await alice.get(`/api/tasks/${task.id}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.json.task.commentCount, 2);
    assert.deepEqual(detail.json.comments.map((x: any) => x.id), [c1.id, c2.id], "oldest first");

    // privacy: Bob (not in chat) cannot read, update, comment or delete
    assert.equal((await bob.get(`/api/tasks/${task.id}`)).status, 404);
    assert.equal((await bob.patch(`/api/tasks/${task.id}`, { priority: "low" })).status, 404);
    assert.equal((await bob.post(`/api/tasks/${task.id}/comments`, { body: "sneaky" })).status, 404);
    assert.equal((await bob.del(`/api/tasks/${task.id}/comments/${c1.id}`)).status, 404);

    // delete permissions: Alice cannot delete owner's comment, can delete her own; owner (admin) can delete any
    assert.equal((await alice.del(`/api/tasks/${task.id}/comments/${c2.id}`)).status, 403);
    assert.equal((await alice.del(`/api/tasks/${task.id}/comments/${c1.id}`)).status, 200);
    const c3 = (await alice.post(`/api/tasks/${task.id}/comments`, { body: "Another by Alice" })).json.comment;
    assert.equal((await owner.del(`/api/tasks/${task.id}/comments/${c3.id}`)).status, 200, "admin can delete any comment");

    await new Promise((r) => setTimeout(r, 100));
    wsA.close();
    wsB.close();
    assert.ok(aliceEvents.some((e) => e.type === "task_comment" && e.taskId === task.id), "member got task_comment over ws");
    assert.ok(!bobEvents.some((e) => e.type === "task_comment"), "non-member got no task_comment over ws");

    // wake rule: comment mentioning non-assignee (@wren) or no mention wakes nobody; mentioning assignee (@pip) wakes pip with task title
    const beforeWren = (await owner.get(`/api/chats/${chat.id}/messages`)).json.messages.length;
    await owner.post(`/api/tasks/${task.id}/comments`, { body: "Just a note without mention" });
    await owner.post(`/api/tasks/${task.id}/comments`, { body: "Hey @wren what do you think?" });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal((await owner.get(`/api/chats/${chat.id}/messages`)).json.messages.length, beforeWren, "non-assignee/plain comments wake nobody");

    const tBefore = Date.now();
    await owner.post(`/api/tasks/${task.id}/comments`, { body: "@pip please verify the checklist" });
    const wakeReply = await agentReply(owner, chat.id, pip.id, tBefore);
    assert.match(wakeReply.body, /Ship release/, "assigned agent woken with task title as context");

    // agent tools: task_create, task_update, task_comment, task_get, and cross-chat isolation
    const mCreate = (await owner.post(`/api/chats/${chat.id}/messages`, {
      body: '@pip\n!tool task_create {"title":"Audit docs","description":"Check **API** docs","priority":"urgent","assignee":"pip"}',
    })).json.message;
    const rCreate = await agentReply(owner, chat.id, pip.id, mCreate.ts);
    const createdId = /Task (t_[\w-]+) created/.exec(rCreate.body)?.[1];
    assert.ok(createdId, rCreate.body);

    const mTools = (await owner.post(`/api/chats/${chat.id}/messages`, {
      body: `@pip\n!tool task_update {"id":"${createdId}","priority":"high","description":"Updated **API** docs"}\n!tool task_comment {"taskId":"${createdId}","body":"Looks solid"}\n!tool task_get {"taskId":"${createdId}"}`,
    })).json.message;
    const rTools = await agentReply(owner, chat.id, pip.id, mTools.ts);
    assert.match(rTools.body, /priority: high/);
    assert.match(rTools.body, /Comment added/);
    assert.match(rTools.body, /Updated \*\*API\*\* docs/);
    assert.match(rTools.body, /Looks solid/);

    // pip is NOT in otherChat -> cannot task_get or task_comment on a task in otherChat
    const secretTask = (await owner.post("/api/tasks", { chatId: otherChat.id, title: "Top secret" })).json.task;
    const mDeny = (await owner.post(`/api/chats/${chat.id}/messages`, {
      body: `@pip\n!tool task_get {"taskId":"${secretTask.id}"}\n!tool task_comment {"taskId":"${secretTask.id}","body":"nope"}`,
    })).json.message;
    const rDeny = await agentReply(owner, chat.id, pip.id, mDeny.ts);
    assert.match(rDeny.body, /task_get -> ERROR:.*no such task/);
    assert.match(rDeny.body, /task_comment -> ERROR:.*no such task/);
  } finally {
    await h.close();
  }
});
