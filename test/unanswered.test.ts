// SPDX-License-Identifier: AGPL-3.0-only
// Nobody waits for an answer that will never come: a turn that a restart or a settings change
// ends is reported in the chat, and agents work again after the workspace was deleted and set up new.
import test from "node:test";
import assert from "node:assert/strict";
import { App } from "../server/src/app.ts";
import { agentReply, mockAgent, setupOwner, startApp, waitFor, type Client } from "./helpers.ts";

const working = (h: { app: App }, agentId: string) =>
  waitFor(() => h.app.db.prepare("SELECT 1 FROM deliveries WHERE agent_id = ? AND state = 'injected'").get(agentId), "the agent to start");
const dmOf = async (c: Client, agentId: string) => (await c.post("/api/chats", { dmAgent: agentId })).json.chat.id as string;

test("a restart in the middle of a turn is reported in the chat, once", async () => {
  const h = await startApp();
  let next: App | undefined;
  try {
    const c = await setupOwner(h);
    const pip = await mockAgent(c, "pip");
    const nova = await mockAgent(c, "nova");
    const [a, b] = [await dmOf(c, pip.id), await dmOf(c, nova.id)];
    await c.post(`/api/chats/${a}/messages`, { body: "!slow 20000" });
    await c.post(`/api/chats/${a}/messages`, { body: "second question" });
    await c.post(`/api/chats/${b}/messages`, { body: "!permission" });
    await working(h, pip.id);
    const ap = await waitFor(() => h.app.svc.approvals("pending")[0], "the approval card");
    await h.app.stop();

    next = new App({ ...h.app.cfg });
    next.start();
    const errors = (chatId: string) => next!.svc.messages(chatId).filter((m) => m.kind === "error");
    await waitFor(() => next!.svc.messages(a).some((m) => m.authorType === "agent" && /second question/.test(m.body)), "the waiting message is answered");
    assert.equal(errors(a).length, 1);
    assert.match(errors(a)[0].body, /Pip stopped before finishing \(the server restarted\).*Ask again/);
    assert.equal(errors(b).length, 1, "also when it waited for an approval");

    // Nobody listens to that approval any more: it must not look as if "Approve" still did something.
    assert.equal(next.svc.approval(ap.id).state, "cancelled");
    const card = next.svc.messages(b).find((m) => m.kind === "approval")!;
    assert.equal(card.meta.state, "cancelled");

    // a second restart says nothing new
    await next.stop();
    next = new App({ ...h.app.cfg });
    next.start();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(errors(a).length, 1);
  } finally {
    await next?.stop();
    await h.close();
  }
});

test("a scheduled run that a restart ended counts as a failed run", async () => {
  const h = await startApp();
  let next: App | undefined;
  try {
    const c = await setupOwner(h);
    const pip = await mockAgent(c, "pip");
    const chat = await dmOf(c, pip.id);
    const t = h.app.triggers.create({ kind: "schedule", name: "Report", secret: "", schedule: "0 9 * * *", filter: {}, chatId: chat, agentId: pip.id, prompt: "!slow 20000" } as any);
    h.app.triggers.fire(t, {}, false, false);
    await working(h, pip.id);
    await h.app.stop();
    next = new App({ ...h.app.cfg });
    next.start();
    const run = await waitFor(() => next!.db.prepare("SELECT status, error FROM trigger_runs WHERE trigger_id = ? AND status = 'failed'").get(t.id) as any, "the failed run");
    assert.match(run.error, /restarted/);
  } finally {
    await next?.stop();
    await h.close();
  }
});

test("a new model in the middle of a turn: the turn is reported and the waiting message is answered", async () => {
  const h = await startApp();
  try {
    const c = await setupOwner(h);
    const pip = await mockAgent(c, "pip");
    const chat = await dmOf(c, pip.id);
    const typing: boolean[] = [];
    h.app.bus.onEvent((e: any) => e.type === "typing" && typing.push(e.on));
    await c.post(`/api/chats/${chat}/messages`, { body: "!slow 20000" });
    await working(h, pip.id);
    await c.post(`/api/chats/${chat}/messages`, { body: "second question" });
    assert.equal((await c.patch(`/api/agents/${pip.id}`, { model: "other-model" })).status, 200);
    const msgs = await waitFor(async () => {
      const all = (await c.get(`/api/chats/${chat}/messages`)).json.messages as any[];
      return all.some((m) => m.authorType === "agent" && /second question/.test(m.body)) ? all : null;
    }, "the waiting message is answered");
    const errors = msgs.filter((m: any) => m.kind === "error");
    assert.equal(errors.length, 1);
    assert.match(errors[0].body, /Pip was stopped before finishing/);
    assert.equal(h.app.db.prepare("SELECT 1 FROM deliveries WHERE state = 'injected'").get(), undefined);
    assert.equal(typing.at(-1), false, "the chat does not show it as typing for ever");
  } finally {
    await h.close();
  }
});

test("stopping an agent that waits for an approval cancels the card, only for that agent", async () => {
  const h = await startApp();
  try {
    const c = await setupOwner(h);
    const pip = await mockAgent(c, "pip");
    const nova = await mockAgent(c, "nova");
    for (const a of [pip, nova]) await c.post(`/api/chats/${await dmOf(c, a.id)}/messages`, { body: "!permission" });
    await waitFor(() => h.app.svc.approvals("pending").length === 2, "two approval cards");
    assert.equal((await c.patch(`/api/agents/${pip.id}`, { model: "other-model" })).status, 200);
    const left = h.app.svc.approvals();
    assert.equal(left.find((a) => a.agentId === pip.id).state, "cancelled");
    assert.equal(left.find((a) => a.agentId === nova.id).state, "pending");
  } finally {
    await h.close();
  }
});

test("after Delete workspace and a new setup, agents answer and can ask for approval", async () => {
  const h = await startApp();
  try {
    const c = await setupOwner(h);
    const old = await mockAgent(c, "pip");
    await c.post(`/api/chats/${await dmOf(c, old.id)}/messages`, { body: "hello" });
    assert.equal((await c.post("/api/workspace/delete", { confirm: "Lumen", password: "correct horse battery" })).status, 200);

    const again = await setupOwner(h);
    const nova = await mockAgent(again, "nova");
    const chat = await dmOf(again, nova.id);
    const sent = (await again.post(`/api/chats/${chat}/messages`, { body: "!say back at work" })).json.message;
    assert.equal((await agentReply(again, chat, nova.id, sent.ts)).body, "back at work");

    const ask = (await again.post(`/api/chats/${chat}/messages`, { body: "!permission" })).json.message;
    const ap = await waitFor(() => h.app.svc.approvals("pending")[0], "the approval card");
    await again.post(`/api/approvals/${ap.id}/decide`, { decision: "allow_once" });
    assert.equal((await agentReply(again, chat, nova.id, ask.ts)).body, "permission: yes");
  } finally {
    await h.close();
  }
});
