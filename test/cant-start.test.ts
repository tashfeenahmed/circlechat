// SPDX-License-Identifier: AGPL-3.0-only
// The first message in a new workspace: it reaches an agent that can answer, also when another
// agent in the group can't start. Nobody answers twice and nothing is lost.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SESSION_OPEN_TIMEOUT_MS } from "../server/src/agents/runtime.ts";
import { PREPARING } from "../server/src/agents/acp.ts";
import { statusFor } from "../server/src/api.ts";
import { ENGINES } from "../server/src/agents/engines.ts";
import { mockAgent, setupOwner, startApp, waitFor, type Client, type Harness } from "./helpers.ts";

/** Agents in `broken` exit as soon as they start; the others are the normal test engine. */
async function world() {
  const broken = new Set<string>();
  const starts: string[] = [];
  const h = await startApp({
    sessionOpenTimeoutMs: 5_000,
    engineLaunchOverride: (_id, ctx) => {
      starts.push(ctx.handle);
      return broken.has(ctx.handle) ? { command: process.execPath, args: ["-e", "process.exit(1)"], env: {}, cwd: ctx.work } : undefined;
    },
  });
  const c = await setupOwner(h);
  const claw = await mockAgent(c, "claw");
  const pip = await mockAgent(c, "pip");
  const nova = await mockAgent(c, "nova");
  const group = (await c.post("/api/chats", { name: "Garden", agents: [claw.id, pip.id, nova.id] })).json.chat.id as string;
  const say = async (body: string, chat = group) => (await c.post(`/api/chats/${chat}/messages`, { body })).json.message;
  const all = async (chat = group): Promise<any[]> => (await c.get(`/api/chats/${chat}/messages`)).json.messages;
  const answers = async (text: string, chat = group) => (await all(chat)).filter((m) => m.authorType === "agent" && m.body.endsWith(`got: ${text}`));
  const answer = async (text: string, chat = group) => (await waitFor(async () => (await answers(text, chat))[0], `an answer to "${text}"`)) as any;
  const quiet = () => waitFor(() => !h.app.db.prepare("SELECT 1 FROM deliveries WHERE state = 'injected'").get(), "all turns to end").then(() => new Promise((r) => setTimeout(r, 300)));
  return { h, c, broken, starts, claw, pip, nova, group, say, all, answers, answer, quiet };
}
const notes = (msgs: any[]) => msgs.filter((m) => m.authorType === "system").map((m) => m.body);
const restart = (c: Client, id: string) => c.post(`/api/agents/${id}/restart`);
/** Everything an agent's status said since the start of the test. */
function statuses(h: Harness, agentId: string) {
  const seen: { state: string; detail: string }[] = [];
  h.app.bus.onEvent((e: any) => {
    if (e.type === "agent_status" && e.agentId === agentId) seen.push(e.status);
  });
  return seen;
}
const log = (h: Harness, id: string) => h.app.runtime.worker(id).recentActivity().map((e) => `${e.kind}: ${e.text}`).join("\n");
const sleep = (h: Harness, id: string) => h.app.runtime.worker(id).stop("sleeping");

test("each engine gets the time it needs to start", async () => {
  const w = await world();
  try {
    const limit = (engine: string) => {
      w.h.app.db.prepare("UPDATE agents SET engine = ? WHERE id = ?").run(engine, w.pip.id);
      return (w.h.app.runtime.worker(w.pip.id) as any).sessionOpenTimeoutMs();
    };
    assert.equal(limit("openclaw"), 5_000, "the test setting wins");
    delete w.h.app.runtime.opts.sessionOpenTimeoutMs;
    assert.ok(limit("openclaw") >= 120_000, "OpenClaw needed 48 s on a small server");
    for (const e of ENGINES.filter((x) => x.id !== "openclaw")) assert.equal(limit(e.id), DEFAULT_SESSION_OPEN_TIMEOUT_MS, e.id);
  } finally {
    await w.h.close();
  }
});

test("a first message to a group goes to one agent that is ready, not to one that never started", async () => {
  const w = await world();
  try {
    w.broken.add("claw");
    await w.h.app.runtime.worker(w.nova.id).ensureStarted();
    await w.say("hi all! who does what?");
    assert.equal((await w.answer("hi all! who does what?")).authorId, w.nova.id);
    await w.quiet();
    assert.equal((await w.answers("hi all! who does what?")).length, 1);
    assert.ok(!w.starts.includes("claw"));
    assert.deepEqual(notes(await w.all()), []);
    // from now on it is the last speaker, also when another one is ready too
    await w.h.app.runtime.worker(w.pip.id).ensureStarted();
    await w.say("and tomorrow?");
    assert.equal((await w.answer("and tomorrow?")).authorId, w.nova.id);
  } finally {
    await w.h.close();
  }
});

test("the last speaker can't start any more: a ready agent answers instead, exactly once", async () => {
  const w = await world();
  try {
    await w.say("@claw hello");
    await w.answer("@claw hello");
    await w.quiet();
    await sleep(w.h, w.claw.id);
    await w.h.app.runtime.worker(w.pip.id).ensureStarted();
    w.broken.add("claw");
    await w.say("what about the hedge?");
    assert.equal((await w.answer("what about the hedge?")).authorId, w.pip.id);
    assert.deepEqual(notes(await w.all()), ["Claw could not start, so Pip answers instead."]);

    // Claw works again: it does not answer the old message too
    w.broken.clear();
    assert.equal((await restart(w.c, w.claw.id)).status, 200);
    await w.quiet();
    assert.equal((await w.answers("what about the hedge?")).length, 1);
    assert.equal(w.h.app.svc.queued(w.claw.id).length, 0);
  } finally {
    await w.h.close();
  }
});

test("nobody runs: the start is tried twice, then an agent that sleeps is woken", async () => {
  const w = await world();
  try {
    await w.say("@pip hello"); // an agent that ran before is asked before one that never did
    await w.answer("@pip hello");
    await w.say("@claw hello");
    await w.answer("@claw hello");
    await w.quiet();
    await sleep(w.h, w.pip.id);
    await sleep(w.h, w.claw.id);
    w.broken.add("claw").add("pip");
    w.starts.length = 0;
    await w.say("what about the hedge?");
    assert.equal((await w.answer("what about the hedge?")).authorId, w.nova.id);
    await w.quiet();
    assert.equal((await w.answers("what about the hedge?")).length, 1);
    assert.deepEqual(w.starts, ["claw", "claw", "pip", "pip", "nova"], "each start is tried once more");
  } finally {
    await w.h.close();
  }
});

test("no agent can start: one clear line, the message is kept and answered once after a restart", async () => {
  const w = await world();
  try {
    for (const x of ["claw", "pip", "nova"]) w.broken.add(x);
    await w.say("anybody?");
    const line = (await waitFor(async () => (await w.all()).find((m) => m.kind === "error"), "the line in the chat")) as any;
    assert.match(line.body, /^(Claw|Pip|Nova) could not start, so there is no answer yet\. The message is kept\. Write again in a minute, or ask an admin to restart \1 in Agents\.$/);
    await w.quiet();
    assert.equal((await w.all()).filter((m) => m.kind === "error").length, 1);
    w.broken.clear();
    for (const a of [w.claw, w.pip, w.nova]) await restart(w.c, a.id);
    await w.answer("anybody?");
    await w.quiet();
    assert.equal((await w.answers("anybody?")).length, 1);
  } finally {
    await w.h.close();
  }
});

test("a message for one agent stays with that agent, and every chat that waits for it is told", async () => {
  const w = await world();
  try {
    await w.h.app.runtime.worker(w.pip.id).ensureStarted();
    w.broken.add("claw");
    const dm = (await w.c.post("/api/chats", { dmAgent: w.claw.id })).json.chat.id;
    await w.say("@claw only you");
    await w.say("a private question", dm);
    for (const chat of [w.group, dm]) await waitFor(async () => (await w.all(chat)).some((m) => m.kind === "error" && /Claw could not start/.test(m.body)), "the line in each chat");
    await w.quiet();
    assert.equal(w.h.app.svc.queued(w.claw.id).length, 2, "both are kept");
    for (const chat of [w.group, dm]) assert.equal((await w.all(chat)).filter((m) => m.kind === "error").length, 1, "said once in each chat");
    assert.equal((await w.all()).filter((m) => m.authorType === "agent").length, 0);
    w.broken.clear();
    await restart(w.c, w.claw.id);
    await w.answer("@claw only you");
    await w.answer("a private question", dm);
  } finally {
    await w.h.close();
  }
});

test("a turn that had begun is never given to another agent", async () => {
  const w = await world();
  try {
    await w.h.app.runtime.worker(w.pip.id).ensureStarted();
    await w.say("@claw hello");
    await w.answer("@claw hello");
    await w.say("!crash");
    await waitFor(async () => (await w.all()).some((m) => m.kind === "error" && /Claw stopped before finishing/.test(m.body)), "the error");
    await w.quiet();
    assert.equal((await w.all()).filter((m) => m.authorType === "agent").length, 1);
    // it died in a turn but it can start, so it is still the one that carries on
    await w.say("still there?");
    assert.equal((await w.answer("still there?")).authorId, w.claw.id);
  } finally {
    await w.h.close();
  }
});

test("people who talk in a mirrored Slack chat don't start an agent that nobody called", async () => {
  const w = await world();
  try {
    w.h.app.svc.post({ chatId: w.group, authorType: "user", authorId: "slack:U1", body: "lunch?", meta: { source: "slack" } });
    assert.equal(w.h.app.db.prepare("SELECT COUNT(*) AS n FROM deliveries").get()!.n, 0);
  } finally {
    await w.h.close();
  }
});

/** A small engine whose behaviour is a script: what it does at its first, second, ... start and prompt. */
function scripted(plan: { exits?: number; refusals?: number; openMs?: number; error?: { code: number; message: string; data?: unknown } }) {
  const dir = mkdtempSync(join(tmpdir(), "cc-scripted-"));
  const file = join(dir, "engine.mjs");
  const count = join(dir, "prompts");
  writeFileSync(
    file,
    `import { appendFileSync, readFileSync, existsSync } from "node:fs";
const plan = ${JSON.stringify(plan)}, dir = ${JSON.stringify(dir)};
const times = (n) => (appendFileSync(dir + "/" + n, "x"), readFileSync(dir + "/" + n).length);
if (times("starts") <= (plan.exits ?? 0)) { console.error("the lock of the old one is fresh"); process.exit(1); }
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  for (let i; (i = buf.indexOf("\\n")) >= 0; ) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    if (m.method === "session/new") setTimeout(() => send({ id: m.id, result: { sessionId: "s1" } }), plan.openMs ?? 0);
    if (m.method === "session/prompt") {
      const n = times("prompts");
      if (n <= (plan.refusals ?? 0)) send({ id: m.id, error: { code: -32603, message: "Internal error", data: { details: "Agent main has not completed startup inspection and preparation. Sessions remain unavailable until then." } } });
      else if (plan.error) send({ id: m.id, error: plan.error });
      else {
        send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "here I am" } } } });
        send({ id: m.id, result: { stopReason: "end_turn" } });
      }
    }
  }
});
`,
  );
  return {
    launch: (_id: string, ctx: { work: string }) => ({ command: process.execPath, args: [file], env: {}, cwd: ctx.work }),
    prompts: () => (existsSync(count) ? readFileSync(count).length : 0),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
async function dmWith(plan: Parameters<typeof scripted>[0]) {
  const engine = scripted(plan);
  const h = await startApp({ sessionOpenTimeoutMs: 5_000, engineLaunchOverride: engine.launch });
  const c = await setupOwner(h);
  const pip = await mockAgent(c, "pip");
  const chat = (await c.post("/api/chats", { dmAgent: pip.id })).json.chat.id as string;
  const all = async (): Promise<any[]> => (await c.get(`/api/chats/${chat}/messages`)).json.messages;
  return { h, c, pip, chat, engine, all, seen: statuses(h, pip.id), close: async () => (await h.close(), engine.cleanup()) };
}

test("a start that fails once is tried again before anybody sees it, also when nobody wrote", async () => {
  const w = await dmWith({ exits: 1 });
  try {
    await w.h.app.runtime.worker(w.pip.id).warm(w.chat);
    assert.equal(w.h.app.runtime.statusOf(w.pip.id).state, "idle");
    assert.deepEqual(w.seen.filter((s) => s.state === "crashed"), []);
    assert.equal((await w.all()).length, 0);
    assert.match(log(w.h, w.pip.id), /exited \(code 1/, "the technical line is in the activity log");
  } finally {
    await w.close();
  }
});

test("people read plain words when it can't start, never the exit code", async () => {
  const w = await dmWith({ exits: 9 });
  try {
    await w.c.post(`/api/chats/${w.chat}/messages`, { body: "hello?" });
    await waitFor(async () => (await w.all()).some((m) => m.kind === "error"), "the line in the chat");
    assert.equal(w.seen.at(-1)!.state, "crashed");
    assert.doesNotMatch(JSON.stringify([w.seen, await w.all()]), /exited|code 1|signal/);
    const r = await w.c.post(`/api/agents/${w.pip.id}/restart`);
    assert.equal(r.status, 502);
    assert.doesNotMatch(r.json.error, /exited|signal/);
  } finally {
    await w.close();
  }
});

test("an engine that says it is still preparing gets the same prompt again, once it can take it", async () => {
  const w = await dmWith({ refusals: 2 });
  try {
    await w.c.post(`/api/chats/${w.chat}/messages`, { body: "hello?" });
    await waitFor(async () => (await w.all()).some((m) => m.body === "here I am"), "the answer", 10_000);
    assert.equal(w.engine.prompts(), 3);
    assert.ok(!(await w.all()).some((m) => m.authorType === "system"));
    assert.ok(w.seen.some((s) => s.state === "starting" && s.detail === "Getting ready"));
    assert.match(log(w.h, w.pip.id), /has not completed startup inspection/);
  } finally {
    await w.close();
  }
});

test("an engine that never gets ready: people are told, and the message is kept", async () => {
  const before = { ...PREPARING };
  Object.assign(PREPARING, { maxMs: 100, retryMs: 60 });
  const w = await dmWith({ refusals: 4 });
  try {
    await w.c.post(`/api/chats/${w.chat}/messages`, { body: "hello?" });
    const line = (await waitFor(async () => (await w.all()).find((m) => m.kind === "error"), "the line in the chat")) as any;
    assert.match(line.body, /^Pip could not start, so there is no answer yet/);
    assert.equal(w.h.app.svc.queued(w.pip.id).length, 1);
    Object.assign(PREPARING, before);
    await restart(w.c, w.pip.id);
    await waitFor(async () => (await w.all()).some((m) => m.body === "here I am"), "the answer", 10_000);
  } finally {
    Object.assign(PREPARING, before);
    await w.close();
  }
});

test("any other error ends the turn: nothing is sent twice, and the log has the engine's reason", async () => {
  const w = await dmWith({ error: { code: -32603, message: "Internal error", data: { details: "the model refused the request" } } });
  try {
    await w.c.post(`/api/chats/${w.chat}/messages`, { body: "hello?" });
    const line = (await waitFor(async () => (await w.all()).find((m) => m.kind === "error"), "the error line")) as any;
    assert.equal(line.body, "Pip stopped before finishing. Nothing was retried automatically. Ask again to retry.");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(w.engine.prompts(), 1);
    assert.match(log(w.h, w.pip.id), /Internal error: the model refused the request/);
  } finally {
    await w.close();
  }
});

test("agents get ready one after another, and after the one that has a message waiting", async () => {
  const w = await world();
  try {
    w.h.app.db.prepare("INSERT INTO deliveries(id, agent_id, chat_id, from_type, from_id, text, state, created_at, updated_at) VALUES('d1', ?, ?, 'user', 'u1', 'waiting', 'queued', 1, 1)").run(w.nova.id, w.group);
    w.h.app.runtime.resume();
    w.h.app.runtime.warmChat(w.group);
    assert.deepEqual(w.starts, ["nova"]);
    await waitFor(() => w.starts.length === 3, "the others");
    assert.equal(w.starts[0], "nova");
  } finally {
    await w.h.close();
  }
});

/** What a person in the chat sees of the agent, in order: its state, and whether it is typing. */
function signs(h: Harness, agentId: string, chat: string) {
  const seen: string[] = [];
  h.app.bus.onEvent((e: any) => {
    if (e.agentId !== agentId) return;
    if (e.type === "agent_status") seen.push([e.status.state, e.status.detail, e.status.chatId === chat ? "here" : ""].filter(Boolean).join(" | "));
    if (e.type === "typing" && e.chatId === chat) seen.push(e.on ? "typing" : "not typing");
  });
  return seen;
}
const GETTING_READY = "working | Getting ready | here";

test("people see at once that their message was taken, while the engine and the session get ready", async () => {
  const w = await dmWith({ openMs: 600 });
  try {
    const tom = (await w.c.post("/api/users", { email: "tom@lumen.test", name: "Tom", role: "admin", password: "long-enough-pass" })).json.user;
    const outside: any[] = [];
    w.h.app.bus.onEvent((e: any) => e.type === "agent_status" && outside.push(statusFor(w.h.app, tom, e.status)));
    const seen = signs(w.h, w.pip.id, w.chat);
    await w.c.post(`/api/chats/${w.chat}/messages`, { body: "hello?" });
    await waitFor(() => seen.length >= 2, "the first signs", 200);
    assert.deepEqual(seen.slice(0, 2), [GETTING_READY, "typing"]);
    assert.equal(w.h.app.svc.queued(w.pip.id).length, 1, "no turn runs yet");
    await waitFor(() => seen.at(-1) === "idle", "the end of the turn");
    assert.ok((await w.all()).some((m) => m.body === "here I am"));
    assert.deepEqual([...new Set(seen)], [GETTING_READY, "typing", "working | Reading your message | here", "not typing", "idle"]);
    assert.equal(seen.filter((x) => x === "idle" || x === "typing").length, 2, "never idle before the answer");
    for (const s of outside.filter((x) => x.state === "working")) assert.ok(s.elsewhere && !s.chatId && !s.detail, JSON.stringify(s));
  } finally {
    await w.close();
  }
});

test("a message that gets no turn ends the typing sign: failed, given to another agent, stopped, cancelled", async () => {
  const w = await dmWith({ exits: 2 });
  try {
    const seen = signs(w.h, w.pip.id, w.chat);
    await w.c.post(`/api/chats/${w.chat}/messages`, { body: "hello?" });
    await waitFor(() => seen.includes("not typing"), "the end of typing");
    assert.match(seen.at(-1) === "not typing" ? seen.at(-2)! : seen.at(-1)!, /^crashed \| Could not start/);
    assert.equal(w.h.app.svc.queued(w.pip.id).length, 1);
  } finally {
    await w.close();
  }

  const g = await world();
  try {
    await g.say("@claw hello");
    await g.answer("@claw hello");
    await g.quiet();
    await sleep(g.h, g.claw.id);
    await g.h.app.runtime.worker(g.pip.id).ensureStarted();
    g.broken.add("claw");
    const [claw, pip] = [signs(g.h, g.claw.id, g.group), signs(g.h, g.pip.id, g.group)];
    await g.say("what about the hedge?");
    await g.answer("what about the hedge?");
    await g.quiet();
    assert.deepEqual(claw.filter((x) => x.endsWith("typing")), ["typing", "not typing"]);
    assert.match(g.h.app.runtime.statusOf(g.claw.id).state, /crashed/);
    assert.deepEqual(pip.filter((x) => x.endsWith("typing")), ["typing", "not typing"]);
    assert.equal(pip.at(-1), "idle");
  } finally {
    await g.h.close();
  }

  const s = await dmWith({ openMs: 1_500 });
  try {
    const seen = signs(s.h, s.pip.id, s.chat);
    await s.c.post(`/api/chats/${s.chat}/messages`, { body: "hello?" });
    await waitFor(() => (s.h.app.runtime.worker(s.pip.id) as any).opening.size, "the session to open");
    await s.c.post(`/api/agents/${s.pip.id}/pause`);
    assert.deepEqual(seen.slice(-2), ["not typing", "stopped"]);
    assert.equal(s.h.app.svc.queued(s.pip.id).length, 1, "the message is kept");

    seen.length = 0;
    void s.h.app.runtime.worker(s.pip.id).pump();
    await waitFor(() => (s.h.app.runtime.worker(s.pip.id) as any).opening.size, "the session to open again");
    assert.equal((await s.c.post(`/api/agents/${s.pip.id}/cancel`)).status, 200);
    assert.equal(seen.at(-2), "not typing");
    assert.equal(s.h.app.svc.queued(s.pip.id).length, 0);
    await waitFor(() => seen.at(-1) === "idle", "the engine to be ready");
    assert.equal(s.engine.prompts(), 0, "nothing ran");
    await s.c.post(`/api/chats/${s.chat}/messages`, { body: "again" });
    await waitFor(async () => (await s.all()).some((m) => m.body === "here I am"), "the answer to the next message");
    assert.equal(s.engine.prompts(), 1);
  } finally {
    await s.close();
  }
});

test("a session that opens too slowly: another agent answers, and the slow one doesn't look busy", async () => {
  const slow = scripted({ openMs: 60_000 });
  const h = await startApp({ sessionOpenTimeoutMs: 1_500, engineLaunchOverride: (id, ctx) => (ctx.handle === "claw" ? slow.launch(id, ctx) : undefined) });
  try {
    const c = await setupOwner(h);
    const [claw, pip] = [await mockAgent(c, "claw"), await mockAgent(c, "pip")];
    const group = (await c.post("/api/chats", { name: "Garden", agents: [claw.id, pip.id] })).json.chat.id as string;
    await h.app.runtime.worker(pip.id).ensureStarted();
    h.app.svc.post({ chatId: group, authorType: "agent", authorId: claw.id, body: "hi" }); // so it is the last speaker
    const seen = signs(h, claw.id, group);
    await c.post(`/api/chats/${group}/messages`, { body: "what about the hedge?" });
    await waitFor(async () => (await c.get(`/api/chats/${group}/messages`)).json.messages.some((m: any) => m.authorId === pip.id), "the other agent's answer");
    assert.deepEqual(seen.filter((x) => x.endsWith("typing")), ["typing", "not typing"]);
    assert.equal(h.app.runtime.statusOf(claw.id).state, "crashed");
  } finally {
    await h.close();
    slow.cleanup();
  }
});
