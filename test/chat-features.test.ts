// SPDX-License-Identifier: AGPL-3.0-only
// Integration tests for chat stream features: replies (quotes & routing),
// reactions, pinned chats, and mark as unread.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { startApp, setupOwner, mockAgent, agentReply, waitFor, fakeServer, Client, type Harness } from "./helpers.ts";

let h: Harness;
let owner: Client;
let member: Client;
let memberUser: any;
let pip: any;
let wren: any;

before(async () => {
  h = await startApp({ approvalTtlMs: 20_000 });
  owner = await setupOwner(h);
  const inv = await owner.post("/api/users", { email: "sam@lumen.test", name: "Sam", password: "sam-password-1", role: "member" });
  assert.equal(inv.status, 200);
  memberUser = inv.json.user;
  member = new Client(h.url);
  assert.equal((await member.post("/api/login", { email: "sam@lumen.test", password: "sam-password-1" })).status, 200);
  pip = await mockAgent(owner, "pip");
  wren = await mockAgent(owner, "wren");
});

after(async () => {
  await h.close();
});

test("reply to a message: quote meta, routing, validation, permissions, and Slack bridge", async () => {
  const g = (await owner.post("/api/chats", { name: "Launch", agents: [pip.id, wren.id] })).json.chat;
  // Pip speaks first with markdown over 140 chars, then Wren speaks last
  const longText = "**Competitor scan** " + "a".repeat(160);
  const m1 = (await owner.post(`/api/chats/${g.id}/messages`, { body: `@pip\n!say ${longText}` })).json.message;
  const pipMsg = await agentReply(owner, g.id, pip.id, m1.ts);
  const m2 = (await owner.post(`/api/chats/${g.id}/messages`, { body: "@wren\n!say Wren spoke last" })).json.message;
  const wrenMsg = await agentReply(owner, g.id, wren.id, m2.ts);

  // Reply to Pip's earlier message with no @mention: routes to Pip (not Wren) with quoted context
  const rep1 = await owner.post(`/api/chats/${g.id}/messages`, { body: "Can you expand on this?", replyTo: pipMsg.id });
  assert.equal(rep1.status, 200, JSON.stringify(rep1.json));
  const rt = rep1.json.message.meta.replyTo;
  assert.equal(rt.id, pipMsg.id);
  assert.equal(rt.authorType, "agent");
  assert.equal(rt.authorId, pip.id);
  assert.equal(rt.authorName, "Pip");
  assert.equal(rt.excerpt.length, 140, "excerpt capped at 140 chars");
  assert.ok(rt.excerpt.startsWith("Competitor scan "), "markdown stripped in excerpt");
  const pipReply = await agentReply(owner, g.id, pip.id, rep1.json.message.ts);
  assert.match(pipReply.body, /^pip got: In reply to Pip: "Competitor scan /);
  await new Promise((r) => setTimeout(r, 350));
  const afterRep1 = (await owner.get(`/api/chats/${g.id}/messages`)).json.messages.filter((x: any) => x.ts > rep1.json.message.ts && x.authorId === wren.id);
  assert.equal(afterRep1.length, 0, "Wren did not wake for reply to Pip");

  // Replying to Pip's message while @mentioning Wren: normal mention routing wins (Wren answers, Pip stays quiet)
  const rep2 = await owner.post(`/api/chats/${g.id}/messages`, { body: "@wren please review this", replyTo: pipMsg.id });
  assert.equal(rep2.status, 200);
  const wrenReply = await agentReply(owner, g.id, wren.id, rep2.json.message.ts);
  assert.match(wrenReply.body, /^wren got: In reply to Pip: "/);
  await new Promise((r) => setTimeout(r, 350));
  const afterRep2 = (await owner.get(`/api/chats/${g.id}/messages`)).json.messages.filter((x: any) => x.ts > rep2.json.message.ts && x.authorId === pip.id);
  assert.equal(afterRep2.length, 0, "Pip stayed quiet when @wren was mentioned");

  // Replying to an agent while mentioning only a person (@sam) wakes no agent
  const rep3 = await owner.post(`/api/chats/${g.id}/messages`, { body: "@sam take a look", replyTo: wrenMsg.id });
  assert.equal(rep3.status, 200);
  await new Promise((r) => setTimeout(r, 500));
  const afterRep3 = (await owner.get(`/api/chats/${g.id}/messages`)).json.messages.filter((x: any) => x.ts > rep3.json.message.ts && x.authorType === "agent");
  assert.equal(afterRep3.length, 0, "person-only mention wakes no agent");

  // Replying to a person's message follows normal routing (last speaker was Wren)
  const rep4 = await owner.post(`/api/chats/${g.id}/messages`, { body: "Following up on my note", replyTo: rep3.json.message.id });
  assert.equal(rep4.status, 200);
  assert.equal(rep4.json.message.meta.replyTo.authorType, "user");
  const wrenReply2 = await agentReply(owner, g.id, wren.id, rep4.json.message.ts);
  assert.match(wrenReply2.body, /^wren got: In reply to Tash: "@sam take a look"/);

  // Validation: message from another chat, non-text message, unknown id, bad type -> 400
  const other = (await owner.post("/api/chats", { name: "Other", agents: [pip.id] })).json.chat;
  const otherMsg = (await owner.post(`/api/chats/${other.id}/messages`, { body: "in other chat" })).json.message;
  assert.equal((await owner.post(`/api/chats/${g.id}/messages`, { body: "cross chat", replyTo: otherMsg.id })).status, 400);
  const sysMsg = h.app.svc.insertMessage({ chatId: g.id, authorType: "system", authorId: "", kind: "system", body: "notice", meta: {} });
  assert.equal((await owner.post(`/api/chats/${g.id}/messages`, { body: "reply to system", replyTo: sysMsg.id })).status, 400);
  assert.equal((await owner.post(`/api/chats/${g.id}/messages`, { body: "missing", replyTo: "m_doesnotexist" })).status, 400);
  assert.equal((await owner.post(`/api/chats/${g.id}/messages`, { body: "bad type", replyTo: 12345 })).status, 400);

  // Permissions: member not in chat is refused
  assert.equal((await member.post(`/api/chats/${g.id}/messages`, { body: "sneak reply", replyTo: pipMsg.id })).status, 403);

  // Slack bridge mirrors a reply with a quoted excerpt line
  const { WebSocketServer } = await import("ws");
  const wss = new WebSocketServer({ port: 0 });
  const wsPort = (wss.address() as any).port;
  const slack = await fakeServer((r) => {
    if (r.url === "/auth.test") return { body: { ok: true, user_id: "UBOT" } };
    if (r.url === "/apps.connections.open") return { body: { ok: true, url: `ws://127.0.0.1:${wsPort}` } };
    if (r.url === "/chat.postMessage") return { body: { ok: true } };
    return { body: { ok: false } };
  });
  try {
    const bridged = (await owner.post("/api/chats", { name: "SlackReply", agents: [] })).json.chat;
    const br = await owner.post("/api/bridges", { chatId: bridged.id, channel: "C99", botToken: "xoxb-reply-test-1234", appToken: "xapp-test", apiBase: slack.url });
    assert.equal(br.json.started, true);
    const orig = (await owner.post(`/api/chats/${bridged.id}/messages`, { body: "Original launch note" })).json.message;
    await owner.post(`/api/chats/${bridged.id}/messages`, { body: "Sounds good", replyTo: orig.id });
    await waitFor(
      () => slack.calls.some((x) => x.url === "/chat.postMessage" && x.body.text === "> Tash: Original launch note\nSounds good"),
      "reply bridged to slack with quote line",
    );
  } finally {
    for (const b of h.app.bridges.values()) b.stop();
    wss.close();
    await slack.close();
  }
  void memberUser;
  void WebSocket;
});

test("reactions: fixed set, idempotent add/remove, live WS, permissions, no agent wake, cascade delete", async () => {
  const shared = (await owner.post("/api/chats", { name: "SharedRx", users: [memberUser.id], agents: [pip.id] })).json.chat;
  const priv = (await owner.post("/api/chats", { name: "PrivRx", agents: [pip.id] })).json.chat;
  const m = (await owner.post(`/api/chats/${shared.id}/messages`, { body: "@pip\n!say Launch plan ready" })).json.message;
  const pipReply = await agentReply(owner, shared.id, pip.id, m.ts);
  const privMsg = (await owner.post(`/api/chats/${priv.id}/messages`, { body: "!silent" })).json.message;

  // Connect WS for owner (in both chats) and member (only in shared)
  const ownerEvents: any[] = [];
  const memberEvents: any[] = [];
  const ws1 = new WebSocket(h.url.replace("http", "ws") + "/ws", { headers: { cookie: owner.cookie } });
  const ws2 = new WebSocket(h.url.replace("http", "ws") + "/ws", { headers: { cookie: member.cookie } });
  await Promise.all([new Promise((r) => ws1.on("open", r)), new Promise((r) => ws2.on("open", r))]);
  ws1.on("message", (d) => ownerEvents.push(JSON.parse(String(d))));
  ws2.on("message", (d) => memberEvents.push(JSON.parse(String(d))));

  try {
    // Owner adds 👍 twice (idempotent)
    const r1 = await owner.put(`/api/messages/${pipReply.id}/reactions`, { emoji: "👍" });
    assert.equal(r1.status, 200);
    assert.deepEqual(r1.json.reactions, [{ emoji: "👍", count: 1, mine: true, names: ["Tash"] }]);
    const r1b = await owner.put(`/api/messages/${pipReply.id}/reactions`, { emoji: "👍" });
    assert.equal(r1b.status, 200);
    assert.equal(r1b.json.reactions[0].count, 1);

    // Member sees live WS reaction and adds 👍 + 🎉
    await waitFor(() => memberEvents.some((e) => e.type === "reaction" && e.messageId === pipReply.id && e.emoji === "👍"), "member ws reaction");
    const r2 = await member.put(`/api/messages/${pipReply.id}/reactions`, { emoji: "👍" });
    assert.equal(r2.status, 200);
    assert.deepEqual(r2.json.reactions, [{ emoji: "👍", count: 2, mine: true, names: ["Tash", "Sam"] }]);
    await member.put(`/api/messages/${pipReply.id}/reactions`, { emoji: "🎉" });

    // GET /messages returns accurate mine per viewer
    const ownerMsgs = (await owner.get(`/api/chats/${shared.id}/messages`)).json.messages;
    const ownerView = ownerMsgs.find((x: any) => x.id === pipReply.id).reactions;
    assert.deepEqual(ownerView, [
      { emoji: "👍", count: 2, mine: true, names: ["Tash", "Sam"] },
      { emoji: "🎉", count: 1, mine: false, names: ["Sam"] },
    ]);

    // Remove own reaction leaves other user's reaction intact
    const del = await owner.del(`/api/messages/${pipReply.id}/reactions/${encodeURIComponent("👍")}`);
    assert.equal(del.status, 200);
    assert.deepEqual(del.json.reactions, [
      { emoji: "👍", count: 1, mine: false, names: ["Sam"] },
      { emoji: "🎉", count: 1, mine: false, names: ["Sam"] },
    ]);

    // Validation & permissions
    assert.equal((await owner.put(`/api/messages/${pipReply.id}/reactions`, { emoji: "🚀" })).status, 400);
    assert.equal((await owner.put(`/api/messages/${pipReply.id}/reactions`, { emoji: "" })).status, 400);
    assert.equal((await owner.del(`/api/messages/${pipReply.id}/reactions/${encodeURIComponent("🚀")}`)).status, 400);
    assert.equal((await owner.put("/api/messages/m_missing/reactions", { emoji: "👍" })).status, 404);
    assert.equal((await member.put(`/api/messages/${privMsg.id}/reactions`, { emoji: "👍" })).status, 403);
    assert.equal((await member.del(`/api/messages/${privMsg.id}/reactions/${encodeURIComponent("👍")}`)).status, 403);

    // Owner reacting in private chat never leaks WS event to member
    await owner.put(`/api/messages/${privMsg.id}/reactions`, { emoji: "👀" });
    await waitFor(() => ownerEvents.some((e) => e.type === "reaction" && e.messageId === privMsg.id), "owner private reaction");
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(!memberEvents.some((e) => e.type === "reaction" && e.chatId === priv.id), "member sees no private reaction event");

    // Reactions never wake an agent
    const msgsAfter = (await owner.get(`/api/chats/${shared.id}/messages`)).json.messages.filter((x: any) => x.ts > pipReply.ts && x.authorType === "agent");
    assert.equal(msgsAfter.length, 0, "reactions never wake agents");

    // Cascade delete when message is deleted
    h.app.db.prepare("DELETE FROM messages WHERE id = ?").run(privMsg.id);
    const left = h.app.db.prepare("SELECT COUNT(*) AS n FROM reactions WHERE message_id = ?").get(privMsg.id) as any;
    assert.equal(left.n, 0, "reactions cascade on message delete");
  } finally {
    ws1.close();
    ws2.close();
  }
});

test("pin chats and mark as unread: per-user, sorting, 20-pin limit, permissions, DB migration", async () => {
  const c1 = (await owner.post("/api/chats", { name: "Pin One", users: [memberUser.id], agents: [] })).json.chat;
  const c2 = (await owner.post("/api/chats", { name: "Pin Two", users: [memberUser.id], agents: [] })).json.chat;
  const priv = (await owner.post("/api/chats", { name: "Owner Only", agents: [] })).json.chat;
  // Post a newer message in c2 so c2 sorts above c1 normally
  await owner.post(`/api/chats/${c2.id}/messages`, { body: "newer" });

  // Owner pins c1: c1 sorts before c2 for owner, not for member
  assert.equal((await owner.put(`/api/chats/${c1.id}/pin`)).status, 200);
  // Idempotent pin
  assert.equal((await owner.put(`/api/chats/${c1.id}/pin`)).status, 200);
  const ownerChats = (await owner.get("/api/chats")).json.chats;
  const memberChats = (await member.get("/api/chats")).json.chats;
  assert.equal(ownerChats.find((x: any) => x.id === c1.id).pinned, true);
  assert.equal(memberChats.find((x: any) => x.id === c1.id).pinned, false, "pins are per user");
  assert.ok(
    ownerChats.findIndex((x: any) => x.id === c1.id) < ownerChats.findIndex((x: any) => x.id === c2.id),
    "pinned chat sorts before unpinned",
  );

  // Mark as unread: makes a read chat show unread >= 1 (dot) until marked read again
  await owner.post(`/api/chats/${c2.id}/read`);
  assert.equal((await owner.get("/api/chats")).json.chats.find((x: any) => x.id === c2.id).unread, 0);
  assert.equal((await owner.post(`/api/chats/${c2.id}/unread`)).status, 200);
  const afterUnread = (await owner.get("/api/chats")).json.chats.find((x: any) => x.id === c2.id);
  assert.equal(afterUnread.unread, 1);
  assert.equal(afterUnread.markedUnread, true);
  assert.equal(afterUnread.unreadDot, true);
  // Marking read clears it
  await owner.post(`/api/chats/${c2.id}/read`);
  const afterRead = (await owner.get("/api/chats")).json.chats.find((x: any) => x.id === c2.id);
  assert.equal(afterRead.unread, 0);
  assert.equal(afterRead.markedUnread, false);

  // Permissions: member not in priv chat is refused
  assert.equal((await member.put(`/api/chats/${priv.id}/pin`)).status, 403);
  assert.equal((await member.del(`/api/chats/${priv.id}/pin`)).status, 403);
  assert.equal((await member.post(`/api/chats/${priv.id}/unread`)).status, 403);
  assert.equal((await owner.put("/api/chats/c_missing/pin")).status, 404);
  assert.equal((await owner.post("/api/chats/c_missing/unread")).status, 404);

  // 20-pin limit per user
  const created: string[] = [c1.id];
  for (let i = 0; i < 20; i++) {
    const ch = (await owner.post("/api/chats", { name: `Limit ${i}`, agents: [] })).json.chat;
    created.push(ch.id);
  }
  for (let i = 1; i < 20; i++) {
    assert.equal((await owner.put(`/api/chats/${created[i]}/pin`)).status, 200, `pin ${i + 1}`);
  }
  const over = await owner.put(`/api/chats/${created[20]}/pin`);
  assert.equal(over.status, 400);
  assert.match(over.json.error, /20/);
  // Unpin one and pin the 21st succeeds
  assert.equal((await owner.del(`/api/chats/${created[0]}/pin`)).status, 200);
  assert.equal((await owner.put(`/api/chats/${created[20]}/pin`)).status, 200);

  // Existing DB without marked_unread column opens cleanly via ADDED_COLUMNS
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { openDb } = await import("../server/src/db.ts");
  const tmp = mkdtempSync(join(tmpdir(), "cc-mig-"));
  try {
    const p = join(tmp, "old.db");
    const old = new DatabaseSync(p);
    old.exec("CREATE TABLE chat_reads (chat_id TEXT NOT NULL, user_id TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (chat_id, user_id));");
    old.prepare("INSERT INTO chat_reads(chat_id, user_id, ts) VALUES('c1', 'u1', 100)").run();
    old.close();
    const migrated = openDb(p);
    const row = migrated.prepare("SELECT chat_id, marked_unread FROM chat_reads WHERE chat_id = 'c1'").get() as any;
    assert.equal(row.marked_unread, 0);
    migrated.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("agent briefing teaches agents about mermaid diagrams", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { REPO_ROOT } = await import("../server/src/agents/engines.ts");
  const src = readFileSync(join(REPO_ROOT, "server", "src", "agents", "runtime.ts"), "utf8");
  assert.match(src, /```mermaid[\s\S]*diagram/i);
});
