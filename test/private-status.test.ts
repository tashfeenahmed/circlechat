// SPDX-License-Identifier: AGPL-3.0-only
// What an agent works on stays in the chat it works in. People outside that chat, whatever
// their role, only learn that the agent is busy.
import test from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { Client, mockAgent, setupOwner, startApp, waitFor, type Harness } from "./helpers.ts";

const SECRET = "thinking of letting T go in march";
const QUERY = "employer notice period dismissal";
const SITE = "workplacerelations.example";

async function person(h: Harness, owner: Client, name: string, role: string) {
  const email = `${name.toLowerCase()}@lumen.test`;
  const user = (await owner.post("/api/users", { email, name, role, password: "long-enough-pass" })).json.user;
  const c = new Client(h.url);
  assert.equal((await c.post("/api/login", { email, password: "long-enough-pass" })).status, 200);
  return { c, id: user.id as string };
}
async function listen(h: Harness, c: Client) {
  const events: any[] = [];
  const ws = new WebSocket(`${h.url.replace("http", "ws")}/ws`, { headers: { cookie: c.cookie } });
  await new Promise<void>((resolve, reject) => {
    ws.on("message", (d) => {
      const e = JSON.parse(String(d));
      if (e.type === "hello") resolve();
      else events.push(e);
    });
    ws.on("error", reject);
  });
  return { ws, events };
}

test("a private chat with an agent: people outside it learn that the agent works, and nothing else", async () => {
  const h = await startApp();
  const sockets: WebSocket[] = [];
  try {
    const owner = await setupOwner(h);
    const pip = await mockAgent(owner, "pip");
    const writer = await person(h, owner, "Wren", "builder");
    const outsiders = {
      member: (await person(h, owner, "Tom", "member")).c,
      builder: (await person(h, owner, "Bea", "builder")).c,
      admin: (await person(h, owner, "Ada", "admin")).c,
      owner,
    };
    const ids = (await owner.get("/api/users")).json.users.map((u: any) => u.id);
    const team = (await owner.post("/api/chats", { name: "Team", users: ids, agents: [pip.id] })).json.chat;
    const dm = (await writer.c.post("/api/chats", { dmAgent: pip.id })).json.chat;

    const inside = await listen(h, writer.c);
    sockets.push(inside.ws);
    const outside: Record<string, any[]> = {};
    for (const [name, c] of Object.entries(outsiders)) {
      const s = await listen(h, c);
      sockets.push(s.ws);
      outside[name] = s.events;
    }

    // a turn in the private chat, long enough to look at it from outside
    await writer.c.post(`/api/chats/${dm.id}/messages`, { body: `!slow 2500\n${SECRET}\n!say The notice is four weeks.` });
    await writer.c.post(`/api/chats/${dm.id}/messages`, { body: `and a second question, ${SECRET}` }); // waits in the queue
    await waitFor(() => h.app.runtime.statusOf(pip.id).state === "working", "the agent to work");
    h.app.gateway.onToolStart(pip.id, "web_search", { query: QUERY });
    h.app.gateway.onToolStart(pip.id, "web_read", { url: `https://${SITE}/notice` });

    const status = (await writer.c.get("/api/agents")).json.agents[0].status;
    assert.equal(status.detail, `Reading ${SITE}`, "the person in the chat sees what it does");
    assert.equal(status.chatId, dm.id);

    const clean = (x: unknown, where: string) => {
      const text = JSON.stringify(x);
      for (const word of [SECRET, QUERY, SITE, dm.id, "notice is four weeks"]) assert.ok(!text.includes(word), `${where} says "${word}": ${text.slice(0, 600)}`);
    };
    for (const [name, c] of Object.entries(outsiders)) {
      const list = (await c.get("/api/agents")).json.agents;
      assert.equal(list[0].status.state, "working", `${name} still sees that it works`);
      assert.equal(list[0].status.detail, "");
      clean(list, `${name}: GET /api/agents`);
      clean((await c.get(`/api/agents/${pip.id}`)).json.agent, `${name}: GET /api/agents/:id`);
      clean((await c.get(`/api/agents/${pip.id}/activity`)).json, `${name}: activity`);
      clean((await c.get(`/api/chats/${team.id}`)).json, `${name}: a chat they share with the agent`);
      clean((await c.get("/api/search?q=pip")).json.agents, `${name}: search`);
      const key = (await c.post("/api/keys", { name: "script" })).json;
      const r = await fetch(`${h.url}/api/agents`, { headers: { authorization: `Bearer ${key.token}` } });
      assert.equal(r.status, 200);
      clean(await r.json(), `${name}: with an API key`);
    }

    await waitFor(async () => (await writer.c.get(`/api/chats/${dm.id}/messages`)).json.messages.filter((m: any) => m.authorType === "agent").length === 2, "both answers");
    for (const [name, events] of Object.entries(outside)) {
      assert.ok(events.some((e) => e.type === "agent_status" && e.status.state === "working" && e.status.elsewhere), `${name} gets the state`);
      clean(events, `${name}: websocket`);
      clean((await outsiders[name as "member"].get(`/api/agents/${pip.id}/activity`)).json, `${name}: activity after the turn`);
    }
    assert.ok(inside.events.some((e) => e.type === "agent_status" && e.status.detail.includes(QUERY)), "the person in the chat gets it live");
    assert.ok(inside.events.some((e) => e.type === "typing" && e.doing?.site === SITE));
    const log = JSON.stringify((await writer.c.get(`/api/agents/${pip.id}/activity`)).json.activity);
    assert.ok(log.includes(SECRET), "their own activity log keeps everything");

    // nobody's message is ever the status, not even inside the chat
    const details = inside.events.filter((e) => e.type === "agent_status").map((e) => e.status.detail);
    assert.ok(details.includes("Reading your message"));
    assert.ok(!details.some((d) => d.includes(SECRET)));
  } finally {
    for (const ws of sockets) ws.close();
    await h.close();
  }
});

test("the next turn in a shared chat is visible again: the status is checked for each person at each step", async () => {
  const h = await startApp();
  let ws: WebSocket | undefined;
  try {
    const owner = await setupOwner(h);
    const pip = await mockAgent(owner, "pip");
    const tom = await person(h, owner, "Tom", "member");
    const team = (await owner.post("/api/chats", { name: "Team", users: [tom.id], agents: [pip.id] })).json.chat;
    const dm = (await owner.post("/api/chats", { dmAgent: pip.id })).json.chat;
    const s = await listen(h, tom.c);
    ws = s.ws;
    for (const [chat, query] of [[dm, "private words"], [team, "shared words"], [dm, "private words"]] as const) {
      await owner.post(`/api/chats/${chat.id}/messages`, { body: "!slow 400" });
      await waitFor(() => h.app.runtime.statusOf(pip.id).chatId === chat.id, "the agent to work");
      h.app.gateway.onToolStart(pip.id, "web_search", { query });
      await waitFor(() => h.app.runtime.statusOf(pip.id).state === "idle", "the turn to end");
    }
    await waitFor(() => s.events.filter((e) => e.type === "agent_status" && e.status.state === "idle").length >= 3, "all events");
    const seen = s.events.filter((e) => e.type === "agent_status" && e.status.state === "working");
    assert.ok(seen.some((e) => e.status.chatId === team.id && /shared words/.test(e.status.detail)));
    assert.ok(!JSON.stringify(s.events).includes("private words"));
    assert.ok(!JSON.stringify(s.events).includes(dm.id));
  } finally {
    ws?.close();
    await h.close();
  }
});

test("the page an agent has open for a private chat is not named in lists and events", async () => {
  const h = await startApp();
  const sockets: WebSocket[] = [];
  try {
    const owner = await setupOwner(h);
    const pip = await mockAgent(owner, "pip");
    const tom = await person(h, owner, "Tom", "member");
    const bea = await person(h, owner, "Bea", "builder");
    await owner.post("/api/chats", { name: "Team", users: [tom.id, bea.id], agents: [pip.id] });
    const dm = (await owner.post("/api/chats", { dmAgent: pip.id })).json.chat;
    const status: any = { state: "idle", url: `https://${SITE}/dismissal`, title: "Dismissal", chatId: dm.id, controlBy: null, viewers: 0, lastActiveAt: 1 };
    h.app.browser.statusOf = () => status;
    const all: Record<string, any[]> = {};
    for (const [name, c] of Object.entries({ owner, tom: tom.c, bea: bea.c })) {
      const s = await listen(h, c);
      sockets.push(s.ws);
      all[name] = s.events;
    }
    h.app.bus.emitEvent({ type: "browser_action", agentId: pip.id, chatId: dm.id, action: { id: "ba_1", ts: 1, kind: "click", text: `Clicked Dismissal`, host: SITE } as any });
    h.app.bus.emitEvent({ type: "browser_status", agentId: pip.id, chatId: dm.id, status });
    await waitFor(() => all.owner.some((e) => e.type === "browser_status") && all.bea.some((e) => e.type === "browser_status"), "the events");
    assert.equal(all.owner.find((e) => e.type === "browser_status").status.url, status.url);
    for (const c of [tom.c, bea.c]) {
      const text = JSON.stringify((await c.get("/api/agents")).json);
      assert.ok(!/Dismissal|dismissal/.test(text) && !text.includes(dm.id), text);
    }
    for (const events of [all.tom, all.bea]) {
      const text = JSON.stringify(events);
      assert.ok(!/Dismissal|dismissal/.test(text) && !text.includes(dm.id), text);
    }
  } finally {
    for (const ws of sockets) ws.close();
    await h.close();
  }
});
