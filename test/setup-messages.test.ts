// SPDX-License-Identifier: AGPL-3.0-only
// Hosted: what the owner wrote during setup reaches the first agent: every message, in order, once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { startApp, agentReply, Client } from "./helpers.ts";
import { applySeedFile, setHosting } from "../server/src/hosting.ts";
import { hashPassword } from "../server/src/crypto.ts";

const SECRET = "hosting-secret-for-tests";
const seeded = async (extra = {}) => {
  const h = await startApp();
  const seed = join(h.dir, "seed.json");
  writeFileSync(seed, JSON.stringify({
    workspace: "Acme Studio",
    owner: { email: "sam@acme.test", name: "Sam Rivera", passwordHash: hashPassword("a long secret pw") },
    agents: [{ name: "Pip", handle: "pip", engine: "mock", sandbox: "local" }],
    chat: "dm",
    ...extra,
  }));
  assert.equal(applySeedFile(h.app, seed), "applied");
  const post = (messages: unknown, secret = SECRET) =>
    fetch(`${h.url}/api/hosted/setup-messages`, { method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, body: JSON.stringify({ messages }) });
  const login = async () => {
    const c = new Client(h.url);
    assert.equal((await c.post("/api/login", { email: "sam@acme.test", password: "a long secret pw" })).status, 200);
    return c;
  };
  return { h, post, login };
};

const one = [{ id: "m-1", text: "hello" }];

test("setup messages: only the control plane can hand them over", async () => {
  const { h, post } = await seeded();
  try {
    assert.equal((await post(one)).status, 401, "a workspace that is not hosted takes none");
    setHosting(h.app, { consoleUrl: "https://cloud.example", instanceId: "abc", secret: SECRET });
    assert.equal((await post(one, "wrong")).status, 401);
    assert.equal((await post(one, "")).status, 401);
    const n = h.app.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE author_type = 'user'").get() as any;
    assert.equal(n.n, 0);
  } finally {
    await h.close();
  }
});

test("setup messages: ten in a row are ten bubbles and one agent turn, answered before the owner opens", async () => {
  const { h, post, login } = await seeded({ firstTask: "plan-week" });
  try {
    setHosting(h.app, { consoleUrl: "https://cloud.example", instanceId: "abc", secret: SECRET });
    const ten = Array.from({ length: 10 }, (_, n) => ({ id: `m-${n + 1}`, text: `Point ${n + 1}` }));
    assert.deepEqual(await (await post(ten)).json(), { ok: true, posted: 10 });
    assert.deepEqual(await (await post(ten)).json(), { ok: true, posted: 0 }, "a retry changes nothing");
    const jobs = h.app.db.prepare("SELECT text FROM deliveries").all() as any[];
    assert.equal(jobs.length, 1, "one turn, not ten");
    assert.match(jobs[0].text, /^These 10 messages were sent one after another/);
    assert.ok(ten.every((m, n) => jobs[0].text.includes(`Message ${n + 1}:\n${m.text}`)));

    const c = await login();
    const dm = (await c.get("/api/chats")).json.chats.find((x: any) => x.kind === "dm");
    const msgs = (await c.get(`/api/chats/${dm.id}/messages`)).json.messages as any[];
    assert.match(msgs.find((m) => m.meta?.onboarding).body, /^Hi Sam! I'm Pip, your first agent\. I'm starting on your messages now\.$/);
    assert.deepEqual(msgs.filter((m) => m.authorType === "user").map((m) => m.body), ten.map((m) => m.text), "in order, and no automatic week plan");
    assert.equal((await c.get(`/api/chats/${dm.id}`)).json.hasSentMessage, true, "they wrote it themselves, so no starter tasks under it");
    const pip = (await c.get("/api/agents")).json.agents[0];
    assert.match((await agentReply(c, dm.id, pip.id, msgs.find((m) => m.body === "Point 10").ts - 1)).body, /^pip got: These 10 messages/);

    // one that arrives late (they typed it as the workspace opened) is not lost
    assert.deepEqual(await (await post([ten[9], { id: "m-11", text: "Keep it short" }])).json(), { ok: true, posted: 1 });
    assert.equal((h.app.db.prepare("SELECT text FROM deliveries ORDER BY rowid DESC LIMIT 1").get() as any).text, "Keep it short");
  } finally {
    await h.close();
  }
});

test("setup messages: bad input is skipped, long input is cut", async () => {
  const { h, post } = await seeded();
  try {
    setHosting(h.app, { consoleUrl: "https://cloud.example", instanceId: "abc", secret: SECRET });
    for (const bad of [undefined, "x", [], [null], [{ id: "a", text: "  " }], [{ text: "no id" }]]) assert.deepEqual(await (await post(bad)).json(), { ok: true, posted: 0 });
    const many = Array.from({ length: 60 }, (_, n) => ({ id: `k-${n}`, text: "y".repeat(3000) }));
    assert.deepEqual(await (await post(many)).json(), { ok: true, posted: 50 });
    assert.equal((h.app.db.prepare("SELECT MAX(length(body)) AS n FROM messages WHERE author_type = 'user'").get() as any).n, 2000);
  } finally {
    await h.close();
  }
});
