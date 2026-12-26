// SPDX-License-Identifier: AGPL-3.0-only
// The first message in a new workspace: it reaches an agent that can answer, also when another
// agent in the group can't start. Nobody answers twice and nothing is lost.
import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SESSION_OPEN_TIMEOUT_MS } from "../server/src/agents/runtime.ts";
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
    await w.say("@claw hello");
    await w.answer("@claw hello");
    await w.quiet();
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
