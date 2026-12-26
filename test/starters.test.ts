// SPDX-License-Identifier: AGPL-3.0-only
// Unit and integration tests for first-message starter tasks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { startApp, setupOwner, mockAgent, agentReply, Client } from "./helpers.ts";
import { STARTER_TASKS, agentGreeting, firstPhoneChat, pickInitialChat } from "../web/src/starters.ts";
import { plainMd } from "../web/src/ui/plainMd.ts";
import { AGENT_TEMPLATES } from "../server/src/templates.ts";

test("starter task definitions: three built-in tasks with valid icons and plain copy", () => {
  assert.equal(STARTER_TASKS.length, 3);
  const sprite = readFileSync(join(import.meta.dirname, "..", "web", "src", "ui", "Sprite.tsx"), "utf8");
  const ids = new Set<string>();
  for (const t of STARTER_TASKS) {
    assert.ok(t.id && !ids.has(t.id), `unique id: ${t.id}`);
    ids.add(t.id);
    assert.ok(sprite.includes(`id="i-${t.icon}"`), `icon exists in Sprite.tsx: ${t.icon}`);
    assert.ok(t.title.length >= 6 && t.title.length <= 45, `short title: ${t.title}`);
    assert.ok(t.description.length >= 15 && t.description.length <= 100, `one-line description: ${t.description}`);
    assert.ok(t.message.length >= 40, `full prompt message: ${t.id}`);
    assert.ok(!/[—–]/.test(t.title + t.description + t.message), `no em or en dashes in ${t.id}`);
  }
});

test("pickInitialChat: leads brand-new users to their agent DM without changing active users", () => {
  const peopleGroup = { id: "c_grp", kind: "group", members: [{ type: "user", id: "u1" }] };
  const agentGroup = { id: "c_agrp", kind: "group", members: [{ type: "user", id: "u1" }, { type: "agent", id: "a1" }] };
  const agentDm = { id: "c_dm", kind: "dm", members: [{ type: "user", id: "u1" }, { type: "agent", id: "a1" }] };
  const agentsOnly = { id: "c_aa", kind: "agents", members: [{ type: "agent", id: "a1" }, { type: "agent", id: "a2" }] };

  assert.equal(pickInitialChat([], false), undefined);
  assert.equal(pickInitialChat([peopleGroup, agentGroup, agentDm], false)?.id, "c_dm");
  assert.equal(pickInitialChat([peopleGroup, agentsOnly, agentGroup], false)?.id, "c_agrp");
  assert.equal(pickInitialChat([peopleGroup, agentDm], true)?.id, "c_grp", "active users keep chats[0]");
});

test("firstPhoneChat: only a person with one chat and nothing sent goes straight into it", () => {
  const dm = { id: "c_dm", kind: "dm", members: [{ type: "user", id: "u1" }, { type: "agent", id: "a1" }] };
  assert.equal(firstPhoneChat([dm], false)?.id, "c_dm");
  assert.equal(firstPhoneChat([dm], true), undefined);
  assert.equal(firstPhoneChat([dm, { ...dm, id: "c_2" }], false), undefined);
  assert.equal(firstPhoneChat([], false), undefined);
  assert.equal(firstPhoneChat([{ id: "c_g", kind: "group", members: [{ type: "user", id: "u1" }] }], false), undefined);
});

test("agentGreeting: a correct sentence for every template and for a job people type", () => {
  for (const t of AGENT_TEMPLATES) assert.ok(agentGreeting(t.name, t.roleTitle, t.autonomy).startsWith(`Hi everyone, I'm ${t.name}! My job: ${t.roleTitle}. I'll `), t.id);
  assert.equal(agentGreeting("Mia", " answers customer mail. ", "ask"), "Hi everyone, I'm Mia! My job: answers customer mail. I'll ask before I change anything.");
  assert.equal(agentGreeting("", "", "act"), "Hi everyone, I'm your new agent! I'll get on with it and tell you what I did.");
});

test("plainMd: previews lose Markdown marks, not the underscores in names", () => {
  assert.equal(plainMd("Saved new_year_at_zubr_A4.pdf for you"), "Saved new_year_at_zubr_A4.pdf for you");
  assert.equal(plainMd("_Done_, **bold** and __strong__, `code`, (_yes_) and żółty_plan_2.pdf"), "Done, bold and strong, code, (yes) and żółty_plan_2.pdf");
  assert.equal(plainMd("## Plan\n- *one*\n- [two](https://x.test/a_b_c)"), "Plan\none\ntwo");
});

test("starters API: settings switch, per-person per-chat hide, permissions, and normal send path", async () => {
  const h = await startApp();
  try {
    const owner = await setupOwner(h);
    const pip = await mockAgent(owner, "pip");
    const wren = await mockAgent(owner, "wren");

    // Create builder and member users
    await owner.post("/api/users", { email: "builder@lumen.test", name: "Bo", role: "builder", password: "builder password" });
    await owner.post("/api/users", { email: "member@lumen.test", name: "Mo", role: "member", password: "member password" });
    const builder = new Client(h.url);
    await builder.post("/api/login", { email: "builder@lumen.test", password: "builder password" });
    const member = new Client(h.url);
    await member.post("/api/login", { email: "member@lumen.test", password: "member password" });
    const anon = new Client(h.url);

    // 1. Default setting is on; only admins may change it
    assert.equal((await owner.get("/api/settings")).json.startersEnabled, true);
    assert.equal((await member.get("/api/settings")).json.startersEnabled, true);
    assert.equal((await member.put("/api/settings", { startersEnabled: false })).status, 403);
    assert.equal((await builder.put("/api/settings", { startersEnabled: false })).status, 403);
    const off = await owner.put("/api/settings", { startersEnabled: false });
    assert.equal(off.status, 200);
    assert.equal(off.json.startersEnabled, false);
    assert.equal((await member.get("/api/settings")).json.startersEnabled, false);
    assert.equal((await owner.put("/api/settings", { startersEnabled: true })).json.startersEnabled, true);

    // 2. Fresh DM with Pip and Wren for owner
    const pipDm = (await owner.post("/api/chats", { dmAgent: pip.id })).json.chat;
    const wrenDm = (await owner.post("/api/chats", { dmAgent: wren.id })).json.chat;

    // Owner has not sent any messages yet
    assert.equal((await owner.get("/api/chats")).json.hasSentMessages, false);
    const pipInfo = (await owner.get(`/api/chats/${pipDm.id}`)).json;
    assert.equal(pipInfo.startersHidden, false);
    assert.equal(pipInfo.hasSentMessage, false);

    // 3. Permissions & bad input on /starters/hide
    assert.equal((await anon.post(`/api/chats/${pipDm.id}/starters/hide`)).status, 401);
    assert.equal((await member.post(`/api/chats/${pipDm.id}/starters/hide`)).status, 403, "member not in owner's DM is refused");
    assert.equal((await owner.post("/api/chats/c_missing/starters/hide")).status, 404);

    // 4. Hiding starters is remembered per person and chat on the server (idempotent)
    const hid1 = await owner.post(`/api/chats/${pipDm.id}/starters/hide`);
    assert.equal(hid1.status, 200);
    assert.equal(hid1.json.startersHidden, true);
    assert.equal((await owner.post(`/api/chats/${pipDm.id}/starters/hide`)).status, 200, "idempotent");
    assert.equal((await owner.get(`/api/chats/${pipDm.id}`)).json.startersHidden, true);
    assert.equal((await owner.get(`/api/chats/${wrenDm.id}`)).json.startersHidden, false, "other chat unaffected");

    // Member's own DM with Pip is unaffected
    const memberPipDm = (await member.post("/api/chats", { dmAgent: pip.id })).json.chat;
    assert.equal((await member.get(`/api/chats/${memberPipDm.id}`)).json.startersHidden, false);

    // 5. Sending a starter task goes through the normal message path and wakes the agent
    const sent = await owner.post(`/api/chats/${wrenDm.id}/messages`, { body: STARTER_TASKS[0].message });
    assert.equal(sent.status, 200);
    const reply = await agentReply(owner, wrenDm.id, wren.id, sent.json.message.ts);
    assert.match(reply.body, /^wren got:/);
    assert.equal((await owner.get(`/api/chats/${wrenDm.id}`)).json.hasSentMessage, true);
    assert.equal((await owner.get("/api/chats")).json.hasSentMessages, true);
    assert.equal((await member.get("/api/chats")).json.hasSentMessages, false, "per-user flag");
  } finally {
    await h.close();
  }
});
