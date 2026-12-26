// SPDX-License-Identifier: AGPL-3.0-only
// A new hosted workspace runs one starter task for its owner on first open, once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { startApp, setupOwner, mockAgent, agentReply, Client } from "./helpers.ts";
import { applySeedFile } from "../server/src/hosting.ts";
import { FIRST_TASK_KEY, firstTaskBody } from "../server/src/firstTask.ts";
import { getSetting } from "../server/src/db.ts";
import { hashPassword } from "../server/src/crypto.ts";
import { STARTER_TASKS, startersToShow, isOwnWords } from "../web/src/starters.ts";

const seedWith = (extra: Record<string, unknown>) => ({
  workspace: "Acme Studio",
  owner: { email: "sam@acme.test", name: "Sam Rivera", passwordHash: hashPassword("a long secret pw") },
  agents: [{ name: "Pip", handle: "pip", engine: "mock", sandbox: "local" }],
  chat: "dm",
  ...extra,
});

const login = async (url: string) => {
  const c = new Client(url);
  const r = await c.post("/api/login", { email: "sam@acme.test", password: "a long secret pw" });
  assert.equal(r.status, 200);
  return c;
};

test("first task text: uses the workspace name, short, no dashes; unknown ids give nothing", () => {
  const body = firstTaskBody("plan-week", "Acme Studio")!;
  assert.match(body, /^Plan my week at Acme Studio\./);
  assert.ok(!/[—–]/.test(body));
  assert.match(firstTaskBody("plan-week", "")!, /^Plan my week\. /);
  assert.equal(firstTaskBody("nope", "Acme"), null);
});

test("starter helpers: a started task leaves the list, and does not count as the person's own words", () => {
  assert.deepEqual(STARTER_TASKS.map((t) => t.title), ["Plan my week", "Summarise a link", "Draft a reply"]);
  assert.deepEqual(startersToShow(["plan-week"]).map((t) => t.id), ["summarise-link", "draft-reply"]);
  assert.equal(startersToShow([]).length, 3);
  assert.equal(isOwnWords({ authorType: "user", authorId: "u1", meta: { firstTask: "plan-week" } }, "u1"), false);
  assert.equal(isOwnWords({ authorType: "user", authorId: "u1", meta: { firstTask: "own", setupId: "m-1" } }, "u1"), true, "written on the setup page");
  assert.equal(isOwnWords({ authorType: "user", authorId: "u1", meta: {} }, "u1"), true);
  assert.equal(isOwnWords({ authorType: "user", authorId: "u2", meta: {} }, "u1"), false);
});

test("seeded hosted workspace: hello says the task started, it runs once on first open, the agent answers", async () => {
  const h = await startApp();
  try {
    const seedPath = join(h.dir, "seed.json");
    writeFileSync(seedPath, JSON.stringify(seedWith({ firstTask: "plan-week" })));
    assert.equal(applySeedFile(h.app, seedPath), "applied");
    assert.ok(getSetting(h.app.db, FIRST_TASK_KEY), "a pending first task is queued");

    // nothing is posted before anyone opens the workspace
    const before = h.app.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE author_type = 'user'").get() as any;
    assert.equal(before.n, 0);

    const c = await login(h.url);
    const list = (await c.get("/api/chats")).json;
    assert.equal(getSetting(h.app.db, FIRST_TASK_KEY), undefined, "claimed on first open");
    assert.equal(list.hasSentMessages, false, "the started task is not the owner's own message");
    const dm = list.chats.find((x: any) => x.kind === "dm");
    assert.ok(dm);

    const msgs = (await c.get(`/api/chats/${dm.id}/messages`)).json.messages as any[];
    const hello = msgs.find((m) => m.authorType === "agent" && m.meta?.onboarding);
    assert.match(hello.body, /^Hi Sam! I'm Pip, your first agent in Acme Studio\./);
    assert.match(hello.body, /I started a plan for your week below\./);
    assert.ok(!/[—–]/.test(hello.body));
    const task = msgs.filter((m) => m.meta?.firstTask);
    assert.equal(task.length, 1);
    assert.equal(task[0].meta.firstTask, "plan-week");
    assert.equal(task[0].authorType, "user");
    assert.match(task[0].body, /^Plan my week at Acme Studio\./);

    // the agent really answers it, through the normal message path
    const pip = (await c.get("/api/agents")).json.agents[0];
    const reply = await agentReply(c, dm.id, pip.id, task[0].ts - 1);
    assert.match(reply.body, /^pip got: Plan my week/);

    const info = (await c.get(`/api/chats/${dm.id}`)).json;
    assert.equal(info.hasSentMessage, false, "starters stay on offer after the started task");

    // later opens, other routes and a second session never start it again
    await c.get("/api/chats");
    await c.get(`/api/chats/${dm.id}`);
    const c2 = await login(h.url);
    await c2.get("/api/chats");
    const again = (await c.get(`/api/chats/${dm.id}/messages`)).json.messages as any[];
    assert.equal(again.filter((m) => m.meta?.firstTask).length, 1, "runs only once");

    // the owner's own message still counts as usual
    await c.post(`/api/chats/${dm.id}/messages`, { body: "thanks" });
    assert.equal((await c.get("/api/chats")).json.hasSentMessages, true);
  } finally {
    await h.close();
  }
});

test("first task: only the owner starts it, and a seed without it keeps the old hello", async () => {
  const h = await startApp();
  try {
    const seedPath = join(h.dir, "seed.json");
    writeFileSync(seedPath, JSON.stringify(seedWith({ firstTask: "plan-week" })));
    assert.equal(applySeedFile(h.app, seedPath), "applied");
    const owner = await login(h.url);
    await owner.post("/api/users", { email: "mo@acme.test", name: "Mo", role: "member", password: "member password" });
    // the owner has not opened anything yet: a member's visit does not start it
    const member = new Client(h.url);
    assert.equal((await member.post("/api/login", { email: "mo@acme.test", password: "member password" })).status, 200);
    await member.get("/api/chats");
    assert.ok(getSetting(h.app.db, FIRST_TASK_KEY), "still pending after a member's visit");
    await owner.get("/api/chats");
    assert.equal(getSetting(h.app.db, FIRST_TASK_KEY), undefined);
  } finally {
    await h.close();
  }

  const plain = await startApp();
  try {
    const seedPath = join(plain.dir, "seed.json");
    writeFileSync(seedPath, JSON.stringify(seedWith({})));
    assert.equal(applySeedFile(plain.app, seedPath), "applied");
    assert.equal(getSetting(plain.app.db, FIRST_TASK_KEY), undefined, "no first task without the seed field");
    const c = await login(plain.url);
    const dm = (await c.get("/api/chats")).json.chats.find((x: any) => x.kind === "dm");
    const msgs = (await c.get(`/api/chats/${dm.id}/messages`)).json.messages as any[];
    assert.equal(msgs.length, 1);
    assert.match(msgs[0].body, /Pick one of the ideas below\./);
  } finally {
    await plain.close();
  }
});

test("existing workspace: a seed file with a first task is skipped, nothing runs", async () => {
  const h = await startApp();
  try {
    const owner = await setupOwner(h);
    await mockAgent(owner, "pip");
    const seedPath = join(h.dir, "seed.json");
    writeFileSync(seedPath, JSON.stringify(seedWith({ firstTask: "plan-week" })));
    assert.equal(applySeedFile(h.app, seedPath), "skipped");
    assert.equal(getSetting(h.app.db, FIRST_TASK_KEY), undefined);
    await owner.get("/api/chats");
    const n = h.app.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE json_extract(meta, '$.firstTask') IS NOT NULL").get() as any;
    assert.equal(n.n, 0);
  } finally {
    await h.close();
  }
});
