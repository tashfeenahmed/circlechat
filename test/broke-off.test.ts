// SPDX-License-Identifier: AGPL-3.0-only
// OpenClaw reports a normal end when the model's answer broke off. The agent then goes on once by itself.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mockAgent, setupOwner, startApp, waitFor } from "./helpers.ts";

/** Breaks off as many times as the message says ("break 1"), with the line that OpenClaw writes to its log. */
const ENGINE = `import { appendFileSync, mkdirSync } from "node:fs";
const home = process.argv[2];
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
let left = 0, buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  for (let i; (i = buf.indexOf("\\n")) >= 0; ) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    if (m.method === "session/new") send({ id: m.id, result: { sessionId: "s1" } });
    if (m.method === "session/prompt") {
      const text = m.params.prompt[0].text, says = (t) => send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } } } });
      left = Number(/break (\\d)/.exec(text)?.[1] ?? left);
      const broken = left-- > 0;
      mkdirSync(home + "/.openclaw", { recursive: true });
      appendFileSync(home + "/.openclaw/gateway.log", new Date().toISOString() + " [agent/embedded] embedded run agent end: runId=x isError=" + broken + " model=m\\n");
      says(broken ? "I'll fix both. " : "All four tests pass now.");
      send({ id: m.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;

test("an answer that broke off goes on by itself once, and the chat says so when that fails too", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cc-broke-"));
  writeFileSync(join(dir, "engine.mjs"), ENGINE);
  const h = await startApp({ engineLaunchOverride: (_id, ctx) => ({ command: process.execPath, args: [join(dir, "engine.mjs"), ctx.home], env: {}, cwd: ctx.work }) });
  try {
    const c = await setupOwner(h);
    const pip = await mockAgent(c, "pip");
    h.app.db.prepare("UPDATE agents SET engine = 'openclaw' WHERE id = ?").run(pip.id);
    const chat = (await c.post("/api/chats", { dmAgent: pip.id })).json.chat.id;
    const ask = async (text: string) => {
      const before = (await c.get(`/api/chats/${chat}/messages`)).json.messages.length;
      await c.post(`/api/chats/${chat}/messages`, { body: text });
      await waitFor(async () => (await c.get(`/api/chats/${chat}/messages`)).json.messages.length > before + 1 && h.app.runtime.statusOf(pip.id).state === "idle", text);
      return (await c.get(`/api/chats/${chat}/messages`)).json.messages.slice(before + 1).map((m: any) => `${m.kind}: ${m.body}`);
    };
    assert.deepEqual(await ask("break 0"), ["text: All four tests pass now."]);
    const once = await ask("break 1");
    assert.equal(once.length, 1);
    assert.match(once[0], /All four tests pass now\.$/);
    const twice = await ask("break 2");
    assert.match(twice.at(-1), /^error: Pip stopped before finishing.*"go on"/);
    // the old error lines in the log don't count for the next turn
    assert.deepEqual(await ask("break 0"), ["text: All four tests pass now."]);
  } finally {
    await h.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
