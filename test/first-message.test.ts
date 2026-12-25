// SPDX-License-Identifier: AGPL-3.0-only
// Hosted: the message the owner wrote during setup reaches the first agent, once.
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
  const post = (text: unknown, secret = SECRET) =>
    fetch(`${h.url}/api/hosted/first-message`, { method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, body: JSON.stringify({ text }) });
  const login = async () => {
    const c = new Client(h.url);
    assert.equal((await c.post("/api/login", { email: "sam@acme.test", password: "a long secret pw" })).status, 200);
    return c;
  };
  return { h, post, login };
};

test("first message: only the control plane can hand one over", async () => {
  const { h, post } = await seeded();
  try {
    assert.equal((await post("hello")).status, 401, "a workspace that is not hosted takes none");
    setHosting(h.app, { consoleUrl: "https://cloud.example", instanceId: "abc", secret: SECRET });
    assert.equal((await post("hello", "wrong")).status, 401);
    assert.equal((await post("hello", "")).status, 401);
    const n = h.app.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE author_type = 'user'").get() as any;
    assert.equal(n.n, 0);
  } finally {
    await h.close();
  }
});

test("first message: posted as the owner's, answered before they open the workspace, never twice", async () => {
  const { h, post, login } = await seeded({ firstTask: "plan-week" });
  try {
    setHosting(h.app, { consoleUrl: "https://cloud.example", instanceId: "abc", secret: SECRET });
    assert.deepEqual(await (await post("  ")).json(), { ok: true, posted: false });
    const text = "Write a welcome email for new customers";
    assert.deepEqual(await (await post(text)).json(), { ok: true, posted: true });
    assert.deepEqual(await (await post(text)).json(), { ok: true, posted: false }, "a retry changes nothing");
    assert.deepEqual(await (await post("Keep it short")).json(), { ok: true, posted: true }, "something they added later still arrives");

    const c = await login();
    const dm = (await c.get("/api/chats")).json.chats.find((x: any) => x.kind === "dm");
    const msgs = (await c.get(`/api/chats/${dm.id}/messages`)).json.messages as any[];
    assert.match(msgs.find((m) => m.meta?.onboarding).body, /^Hi Sam! I'm Pip, your first agent\. I'm starting on your message now\.$/);
    assert.deepEqual(msgs.filter((m) => m.authorType === "user").map((m) => m.body), [text, "Keep it short"], "and no automatic week plan");
    const pip = (await c.get("/api/agents")).json.agents[0];
    assert.match((await agentReply(c, dm.id, pip.id, msgs.find((m) => m.body === text).ts - 1)).body, /^pip got: Write a welcome email/);

    await c.post(`/api/chats/${dm.id}/messages`, { body: "thanks" });
    assert.deepEqual(await (await post("too late")).json(), { ok: true, posted: false }, "never after the owner typed here");
  } finally {
    await h.close();
  }
});
