// SPDX-License-Identifier: AGPL-3.0-only
// An agent goes on with its conversation after a restart. Hermes refuses that when the key or the
// address of its model has changed since the conversation began, so both stay the same for an agent.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelProxy } from "../server/src/agents/modelproxy.ts";
import { mockAgent, setupOwner, startApp, waitFor } from "./helpers.ts";

/** An engine that keeps its sessions in a file, repeats the conversation while it loads one, and notes all it is asked. */
const ENGINE = `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const dir = process.argv[2];
const plan = () => JSON.parse(readFileSync(dir + "/plan.json", "utf8"));
const note = (o) => appendFileSync(dir + "/asked", JSON.stringify(o) + "\\n");
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
const says = (sessionId, text) => send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
let n = 0, buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  for (let i; (i = buf.indexOf("\\n")) >= 0; ) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    const p = m.params ?? {}, { why, model, modelWhy, helloMs = 0 } = plan();
    if (m.method !== "initialize") note({ method: m.method, session: p.sessionId, text: p.prompt?.[0]?.text, model: p.modelId });
    if (m.method === "initialize") setTimeout(() => send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }), helloMs);
    if (m.method === "session/new") send({ id: m.id, result: { sessionId: "s" + process.pid + "-" + ++n } });
    if (m.method === "session/load") {
      if (why) send({ id: m.id, error: { code: -32603, message: "Internal error", data: { details: why } } });
      else { says(p.sessionId, "the old secret talk"); send({ id: m.id, result: { models: { currentModelId: model } } }); }
    }
    if (m.method === "session/set_model") send(modelWhy ? { id: m.id, error: { code: -32603, message: modelWhy } } : { id: m.id, result: {} });
    if (m.method === "session/prompt") { says(p.sessionId, "answer " + p.prompt[0].text.trim().split("\\n").at(-2)); send({ id: m.id, result: { stopReason: "end_turn" } }); }
  }
});
`;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), "cc-resume-"));
  writeFileSync(join(dir, "engine.mjs"), ENGINE);
  writeFileSync(join(dir, "asked"), "");
  const plan = (p: { why?: string; model?: string; modelWhy?: string; helloMs?: number }) => writeFileSync(join(dir, "plan.json"), JSON.stringify(p));
  plan({ model: "custom:m1" });
  const models: { apiKey: string; baseUrl: string }[] = [];
  const h = await startApp({
    engineLaunchOverride: (_id, ctx) => {
      models.push({ apiKey: ctx.provider!.apiKey, baseUrl: ctx.provider!.baseUrl });
      return { command: process.execPath, args: [join(dir, "engine.mjs"), dir], env: {}, cwd: ctx.work };
    },
  });
  const c = await setupOwner(h);
  h.app.upsertProvider({ id: "p1", kind: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", apiKey: "sk-1", models: ["m1", "m2"], label: "One" });
  const pip = await mockAgent(c, "pip");
  h.app.db.prepare("UPDATE agents SET engine = 'hermes', model = 'p1:m1' WHERE id = ?").run(pip.id);
  const chat = (await c.post("/api/chats", { dmAgent: pip.id })).json.chat.id as string;
  const ask = async (text: string) => {
    await c.post(`/api/chats/${chat}/messages`, { body: text });
    await waitFor(async () => (await c.get(`/api/chats/${chat}/messages`)).json.messages.some((m: any) => m.authorType === "agent" && m.body.endsWith(text)), `the answer to ${text}`);
    await waitFor(() => h.app.runtime.statusOf(pip.id).state === "idle", "idle");
  };
  /** what the engine was asked since the last time */
  let read = 0;
  const asked = (): any[] => {
    const all = readFileSync(join(dir, "asked"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    return all.slice(read, (read = all.length));
  };
  const worker = () => h.app.runtime.worker(pip.id);
  const log = () => worker().recentActivity().map((e) => `${e.chatId ? "chat" : "-"} ${e.kind}: ${e.text}`);
  return { h, c, pip, chat, ask, asked, plan, models, worker, log, close: async () => (await h.close(), rmSync(dir, { recursive: true, force: true })) };
}

test("model token: the same for an agent at every start, valid only while it runs", async () => {
  const proxy = new ModelProxy((id) => `secret-of-the-agent-${id}`);
  const provider = { id: "p", kind: "openai-compatible" as const, baseUrl: "http://127.0.0.1:9/v1", apiKey: "sk-real", models: [] };
  const valid = async (token: string) => {
    let status = 0;
    const res: any = { writeHead: (s: number) => ((status = s), res), end: () => res };
    await proxy.handle({ url: `/llm/${token}/v1/models`, method: "GET", headers: {}, on: () => {} } as any, res);
    return status !== 401;
  };
  const first = proxy.wrap("a_1", provider, "http://cc");
  const second = proxy.wrap("a_1", { ...provider, apiKey: "sk-new" }, "http://cc");
  assert.deepEqual([second.token, second.provider.baseUrl], [first.token, first.provider.baseUrl]);
  assert.notEqual(proxy.wrap("a_2", provider, "http://cc").token, first.token);
  first.release(); // the old process ends after the new one has started
  assert.ok(await valid(second.token));
  second.release();
  assert.ok(!(await valid(second.token)));
});

test("a conversation goes on after a restart: same key and address, no second briefing, nothing repeated", async () => {
  const w = await world();
  try {
    await w.ask("one");
    const [, first] = w.asked();
    assert.match(first.text, /^You are Pip/);
    await w.worker().stop();
    await w.ask("two");
    assert.deepEqual(w.models[1], w.models[0]);
    assert.match(w.models[0].apiKey, /^ccm_[\w-]{40,}$/);
    const again = w.asked();
    assert.deepEqual(again.map((x) => [x.method, x.session]), [["session/load", first.session], ["session/prompt", first.session]]);
    assert.doesNotMatch(again[1].text, /You are Pip|\bone\b/, "it has read that already");
    assert.ok(w.log().some((l) => l === "chat lifecycle: resumed earlier session"));
    assert.ok(!w.log().some((l) => /old secret talk/.test(l)), "the engine repeats the conversation, the activity log doesn't");

    // the rules of a conversation that goes on are not frozen
    await w.c.patch(`/api/agents/${w.pip.id}`, { instructions: "Answer in rhymes." });
    await w.ask("three");
    assert.match(w.asked()[0].text, /^Your setup has changed\.[^]*Answer in rhymes\./);
    await w.ask("four");
    assert.doesNotMatch(w.asked()[0].text, /rhymes/);
  } finally {
    await w.close();
  }
});

test("a session that was opened but never used gets its briefing after a restart", async () => {
  const w = await world();
  try {
    await w.worker().warm(w.chat);
    await w.worker().stop();
    await w.ask("one");
    const all = w.asked();
    assert.deepEqual(all.map((x) => x.method), ["session/new", "session/load", "session/prompt"]);
    assert.match(all[2].text, /^You are Pip/);
  } finally {
    await w.close();
  }
});

test("the engine refuses to go on: the log says why, without the token", async () => {
  const w = await world();
  try {
    await w.ask("one");
    await w.worker().stop();
    w.asked();
    w.plan({ why: `launch_credentials_unavailable for ${w.models[0].baseUrl}` });
    await w.ask("two");
    const all = w.asked();
    assert.deepEqual(all.map((x) => x.method), ["session/load", "session/new", "session/prompt"]);
    assert.match(all[2].text, /^You are Pip/);
    const line = w.log().find((l) => /could not resume/.test(l))!;
    assert.match(line, /could not resume \(Internal error: launch_credentials_unavailable for .*\/llm\/ccm_\.\.\.\/v1\), started a fresh session/);
    assert.ok(!w.log().join().includes(w.models[0].apiKey));
  } finally {
    await w.close();
  }
});

test("another model since the last start: the conversation goes on with the new one, or a fresh one begins", async () => {
  const w = await world();
  try {
    await w.ask("one");
    await w.c.patch(`/api/agents/${w.pip.id}`, { model: "p1:m2" });
    w.asked();
    await w.ask("two");
    assert.deepEqual(w.asked().map((x) => [x.method, x.model]), [["session/load", undefined], ["session/set_model", "m2"], ["session/prompt", undefined]]);
    await w.worker().stop();
    w.plan({ model: "custom:m1", modelWhy: "model_resolution_failed" });
    await w.ask("three");
    assert.deepEqual(w.asked().map((x) => x.method), ["session/load", "session/set_model", "session/new", "session/prompt"]);
    assert.ok(w.log().some((l) => /could not resume \(the model is now m2: model_resolution_failed\)/.test(l)));
  } finally {
    await w.close();
  }
});

test("a message in the first seconds after a restart waits for the engine, then the conversation goes on", async () => {
  const w = await world();
  try {
    await w.ask("one");
    await w.worker().stop();
    w.asked();
    w.plan({ model: "custom:m1", helloMs: 600 });
    void w.worker().ensureStarted(); // what the start of the server does
    await new Promise((r) => setTimeout(r, 200)); // the process runs, its first answer is not there yet
    await w.ask("two");
    assert.deepEqual(w.asked().map((a) => a.method), ["session/load", "session/prompt"]);
    assert.ok(!w.log().some((l) => l.includes("could not resume")), w.log().join("\n"));
  } finally {
    await w.close();
  }
});
