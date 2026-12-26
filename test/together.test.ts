// SPDX-License-Identifier: AGPL-3.0-only
// Several people and several agents in one workspace: hand-offs, talk between people, who joins and leaves.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";
import { Client, agentReply, mockAgent, setupOwner, startApp, waitFor, type Harness } from "./helpers.ts";
import { agentDirs } from "../server/src/agents/engines.ts";
import { mentions } from "../server/src/services.ts";
import { userMentionHandles } from "../server/src/push.ts";
import { mentionPeople } from "../web/src/mentionPeople.ts";

async function person(h: Harness, owner: Client, name: string, role = "member"): Promise<Client & { id: string }> {
  const email = `${name.toLowerCase()}@example.com`;
  const u = (await owner.post("/api/users", { name, email, password: "password123", role })).json.user;
  const c = new Client(h.url);
  assert.equal((await c.post("/api/login", { email, password: "password123" })).status, 200);
  return Object.assign(c, { id: u.id as string });
}
const all = async (c: Client, chatId: string): Promise<any[]> => (await c.get(`/api/chats/${chatId}/messages`)).json.messages ?? [];
const say = async (c: Client, chatId: string, body: string) => (await c.post(`/api/chats/${chatId}/messages`, { body })).json.message;
const handoff = (agent: string, message: string, files?: string[]) => `!tool handoff ${JSON.stringify({ agent, message, ...(files ? { files } : {}) })}`;
const quiet = (h: Harness) => waitFor(() => (h.app.db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE state IN ('queued','injected')").get() as any).n === 0, "all agents done");

async function socket(h: Harness, c: Client) {
  const events: any[] = [];
  let code = 0;
  const ws = new WebSocket(`${h.url.replace("http", "ws")}/ws`, { headers: { cookie: c.cookie } });
  ws.on("message", (m) => events.push(JSON.parse(String(m))));
  ws.on("close", (n) => (code = n));
  await waitFor(() => events.length > 0, "hello");
  return { events, closed: () => code, close: () => ws.close() };
}

test("a hand-off to an agent of the same group is answered in the group, once", async () => {
  const h = await startApp();
  try {
    const owner = await setupOwner(h);
    const pip = await mockAgent(owner, "pip");
    const wren = await mockAgent(owner, "wren");
    const chat = (await owner.post("/api/chats", { name: "Garden", agents: [pip.id, wren.id] })).json.chat;
    // what pip gets: written here so that the person's own message does not name wren
    h.app.svc.deliver({ agentId: pip.id, chatId: chat.id, fromType: "user", fromId: "u_1", text: `${handoff("wren", "check the table")}\n!say I asked @wren to check it.`, hop: 0, goalId: "g1" });
    const r = await agentReply(owner, chat.id, wren.id, 0);
    assert.equal(r.body, "wren got: check the table");
    await quiet(h);
    const list = await all(owner, chat.id);
    assert.equal(list.filter((m) => m.authorId === wren.id).length, 1, "the @mention next to the hand-off does not start the work twice");
    assert.ok(list.some((m) => m.kind === "handoff" && !m.meta.agentsChat));
    assert.equal((await owner.get("/api/chats")).json.chats.filter((c: any) => c.kind === "agents").length, 0);
  } finally {
    await h.close();
  }
});

test("a hand-off from a private chat: the answer and its files come back there, and nobody else can read it", async () => {
  const h = await startApp();
  try {
    const owner = await setupOwner(h);
    const pat = await person(h, owner, "Pat");
    const pip = await mockAgent(owner, "pip");
    const wren = await mockAgent(owner, "wren");
    writeFileSync(join(agentDirs(h.dir, wren.id).work, "plan.txt"), "Plant in May.");
    const dm = (await pat.post("/api/chats", { dmAgent: pip.id })).json.chat;
    const m = await say(pat, dm.id, handoff("wren", 'my salary is 100\n!tool chat_attach {"path":"work/plan.txt"}\n!say Here it is.'));
    const back = await waitFor(async () => (await all(pat, dm.id)).find((x) => x.authorId === pip.id && /Wren answers/.test(x.body)), "the answer back in the private chat");
    assert.ok(back.ts > m.ts);
    const inbox = h.app.db.prepare("SELECT text FROM deliveries WHERE agent_id = ? AND from_type = 'agent'").get(pip.id) as any;
    assert.match(inbox.text, /Here it is\.[\s\S]*Attached files[\s\S]*plan\.txt/);

    const between = (await pat.get("/api/chats")).json.chats.find((c: any) => c.kind === "agents");
    assert.ok(between, "the person who asked can read what the agents said");
    assert.match((await all(pat, between.id))[0].body, /salary/);
    const nosy = await person(h, owner, "Sam", "builder");
    for (const c of [nosy, owner]) {
      assert.equal((await c.get("/api/chats")).json.chats.some((x: any) => x.id === between.id), false);
      assert.equal((await c.get(`/api/chats/${between.id}/messages`)).status, 403);
      assert.deepEqual((await c.get("/api/search?q=salary")).json.messages, []);
      assert.equal((await c.get("/api/files")).json.files.length, 0);
    }
    // the same two agents for another person: another chat
    const dm2 = (await owner.post("/api/chats", { dmAgent: pip.id })).json.chat;
    await say(owner, dm2.id, handoff("wren", "something else"));
    const mine = await waitFor(async () => (await owner.get("/api/chats")).json.chats.find((c: any) => c.kind === "agents"), "the owner's own one");
    assert.notEqual(mine.id, between.id);
    await quiet(h);
  } finally {
    await h.close();
  }
});

test("a hand-off that goes on to a third agent, and one that fails, both end where the person is", async () => {
  const h = await startApp();
  try {
    const owner = await setupOwner(h);
    const pip = await mockAgent(owner, "pip");
    await mockAgent(owner, "wren");
    await mockAgent(owner, "theo");
    const dm = (await owner.post("/api/chats", { dmAgent: pip.id })).json.chat;
    await say(owner, dm.id, handoff("wren", handoff("theo", "count the pots")));
    await waitFor(async () => (await all(owner, dm.id)).find((x) => x.authorId === pip.id && /Wren answers/.test(x.body)), "the answer");
    await quiet(h);
    const got = h.app.db.prepare("SELECT text FROM deliveries WHERE from_type = 'agent' ORDER BY created_at").all().map((r: any) => r.text);
    assert.ok(got.some((t) => /^Theo answers what you asked for:\ntheo got: count the pots$/.test(t)), JSON.stringify(got));
    assert.ok(got.some((t) => /^Wren answers what you asked for:\nwren got: Theo answers/.test(t)), JSON.stringify(got));
    assert.equal((await all(owner, dm.id)).filter((x) => x.authorId === pip.id).length, 2, "'I asked theo' is not an answer yet");

    await say(owner, dm.id, handoff("wren", "!crash"));
    await waitFor(async () => (await all(owner, dm.id)).find((x) => x.authorId === pip.id && /Wren could not finish/.test(x.body)), "the bad news");
  } finally {
    await h.close();
  }
});

test("an agent does not tell a group about the tasks of a private chat", async () => {
  const h = await startApp();
  try {
    const owner = await setupOwner(h);
    const pat = await person(h, owner, "Pat");
    const pip = await mockAgent(owner, "pip");
    const dm = (await owner.post("/api/chats", { dmAgent: pip.id })).json.chat;
    const group = (await owner.post("/api/chats", { name: "Garden", agents: [pip.id], users: [pat.id] })).json.chat;
    const alone = (await owner.post("/api/chats", { name: "Notes", agents: [pip.id] })).json.chat;
    const t = (await owner.post("/api/tasks", { chatId: dm.id, title: "Ask for a loan" })).json.task;
    const agent = h.app.svc.agent(pip.id)!;
    const uid = (await owner.get("/api/me")).json.user.id;
    const call = (name: string, args: any, chatId: string) => h.app.gateway.call(name, args, { agent, chatId, requester: { type: "user", id: uid } });
    assert.match((await call("task_list", { scope: "mine" }, group.id)).text, /No open tasks/);
    assert.match((await call("task_get", { taskId: t.id }, group.id)).text, /no such task/);
    assert.match((await call("task_update", { id: t.id, status: "done" }, group.id)).text, /no such task/);
    // where only the same person reads it, it works
    for (const c of [dm.id, alone.id]) assert.match((await call("task_list", { scope: "mine" }, c)).text, /Ask for a loan/);
    assert.match((await call("task_get", { taskId: t.id }, alone.id)).text, /Ask for a loan/);
    // what two agents said for a private chat is private in the group too
    const wren = await mockAgent(owner, "wren");
    await say(owner, dm.id, handoff("wren", "price of the loan"));
    await quiet(h);
    const search = (chatId: string) => call("chat_search", { query: "price", scope: "mine" }, chatId);
    assert.match((await search(alone.id)).text, /price of the loan/);
    assert.match((await search(group.id)).text, /Found 0/);
    const between = (await owner.get("/api/chats")).json.chats.find((c: any) => c.kind === "agents");
    const w = (await h.app.gateway.call("chat_search", { query: "loan", scope: "mine" }, { agent: h.app.svc.agent(wren.id)!, chatId: between.id, requester: { type: "agent", id: pip.id } })).text;
    assert.match(w, /price of the loan/);
  } finally {
    await h.close();
  }
});

test("when people talk to each other an agent can keep out of it", async () => {
  const h = await startApp();
  try {
    const owner = await setupOwner(h);
    const pat = await person(h, owner, "Pat");
    const pip = await mockAgent(owner, "pip");
    const chat = (await owner.post("/api/chats", { name: "Garden", agents: [pip.id], users: [pat.id] })).json.chat;
    await say(owner, chat.id, "!say NOTHING_TO_REPORT");
    await quiet(h);
    assert.equal((await all(owner, chat.id)).filter((m) => m.authorId === pip.id).length, 0);
    // a question to the group still gets its answer
    const q = await say(pat, chat.id, "how deep?");
    assert.equal((await agentReply(pat, chat.id, pip.id, q.ts)).body, "pip got: how deep?");
    // named, or alone with the agent: no way out
    const named = await say(owner, chat.id, "@pip\n!say NOTHING_TO_REPORT");
    await agentReply(owner, chat.id, pip.id, named.ts);
  } finally {
    await h.close();
  }
});

test("a group says who comes and goes, and it is live for them", async () => {
  const h = await startApp();
  try {
    const owner = await setupOwner(h);
    const pat = await person(h, owner, "Pat");
    const pip = await mockAgent(owner, "pip");
    const chat = (await owner.post("/api/chats", { name: "Garden" })).json.chat;
    for (const t of ["one", "two", "three"]) await say(owner, chat.id, t);
    const s = await socket(h, pat);
    const members = (b: object) => owner.post(`/api/chats/${chat.id}/members`, b);
    await members({ type: "user", id: pat.id });
    await members({ type: "user", id: pat.id }); // twice is once
    const mine = (await pat.get("/api/chats")).json.chats.find((c: any) => c.id === chat.id);
    assert.equal(mine.unread, 1, "only the line that says so is new, not what was said before");
    assert.equal(mine.last.body, "Tash added Pat.");

    await owner.patch(`/api/chats/${chat.id}`, { name: "Patio" });
    await waitFor(() => s.events.some((e) => e.type === "chat" && e.chat.name === "Patio"), "the new name");
    await members({ type: "agent", id: pip.id });
    await members({ type: "user", id: pat.id, remove: true });
    await waitFor(() => s.events.some((e) => e.type === "chat_left" && e.chatId === chat.id), "the removed person hears it");
    assert.equal(s.events.some((e) => /removed Pat/.test(e.message?.body ?? "")), false);
    await members({ type: "user", id: pat.id });
    await pat.post(`/api/chats/${chat.id}/members`, { type: "user", id: pat.id, remove: true });
    assert.deepEqual((await all(owner, chat.id)).filter((m) => m.kind === "system").map((m) => m.body), ["Tash added Pat.", "Tash added Pip.", "Tash removed Pat.", "Tash added Pat.", "Pat left."]);
    s.close();
  } finally {
    await h.close();
  }
});

test("a new role or name is live, and signing out ends the open connections of that sign-in", async () => {
  const h = await startApp();
  try {
    const owner = await setupOwner(h);
    const pat = await person(h, owner, "Pat");
    const again = async () => {
      const c = new Client(h.url);
      await c.post("/api/login", { email: "pat@example.com", password: "password123" });
      return c;
    };
    const s = await socket(h, pat);
    const news = () => s.events.filter((e) => e.type === "person" && e.userId === pat.id).length;
    await owner.patch(`/api/users/${pat.id}`, { role: "builder" });
    await waitFor(() => news() === 1, "the role");
    await pat.patch("/api/me", { name: "  Patricia " });
    await waitFor(() => news() === 2, "the name");
    assert.equal((await pat.get("/api/me")).json.user.name, "Patricia");
    await pat.patch("/api/me", { name: "   " });
    assert.equal((await pat.get("/api/me")).json.user.name, "Patricia");

    const phone = await again();
    const p = await socket(h, phone);
    assert.deepEqual((await pat.post("/api/me/sign-out-others")).json, { ok: true, signedOut: 1 });
    await waitFor(() => p.closed() === 4001, "the phone is cut off");
    assert.equal((await phone.get("/api/me")).status, 401);
    assert.equal(s.closed(), 0, "this one stays");

    const lost = await socket(h, await again());
    await pat.patch("/api/me", { currentPassword: "password123", password: "password456" });
    await waitFor(() => lost.closed() === 4001, "a new password ends the others");
    await pat.post("/api/logout");
    await waitFor(() => s.closed() === 4001, "signing out ends the other tabs");
  } finally {
    await h.close();
  }
});

test("names and words in every alphabet", async () => {
  assert.deepEqual(mentions("hey @Łukasz and @Zoë, @bramに頼む, @sage's plan, me@example.com"), ["łukasz", "zoë", "bram", "sage"]);
  const handles = userMentionHandles({ name: "Łukasz Żak", email: "lz@example.com" });
  assert.ok(handles.has("łukasz") && handles.has("łukasz-żak") && handles.has("lz"));
  const people = [{ id: "1", name: "Łukasz Żak" }, { id: "2", name: "Liam Byrne" }, { id: "3", name: "Liam Fox" }, { id: "4", name: "Sage Moss" }] as any[];
  const agents = [{ handle: "sage" }] as any[];
  assert.deepEqual(mentionPeople(people, agents).map((p) => p.handle), ["Łukasz", "Liam-Byrne", "Liam-Fox", "Sage-Moss"]);
  assert.deepEqual(mentionPeople(people, agents, "ż").map((p) => p.user.id), ["1"]);

  const h = await startApp();
  try {
    const owner = await setupOwner(h);
    const chat = (await owner.post("/api/chats", { name: "Ogród" })).json.chat;
    await say(owner, chat.id, "Żwir i ŁAWKA");
    for (const q of ["żwir", "ŻWIR", "ławka"]) assert.equal((await owner.get(`/api/search?q=${encodeURIComponent(q)}`)).json.messages.length, 1, q);
  } finally {
    await h.close();
  }
});
