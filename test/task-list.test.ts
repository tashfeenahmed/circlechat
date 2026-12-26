// SPDX-License-Identifier: AGPL-3.0-only
// "What is on my list?": an agent lists the tasks, and only those that the person who asks may see.
import test from "node:test";
import assert from "node:assert/strict";
import { Client, agentReply, mockAgent, setupOwner, startApp } from "./helpers.ts";

test("task_list: open tasks of the chat, other chats only when the person is in them", async () => {
  const h = await startApp();
  try {
    const c = await setupOwner(h);
    const pip = await mockAgent(c, "pip");
    await c.post("/api/users", { email: "mo@lumen.test", name: "Mo", role: "member", password: "member password 1" });
    const mo = new Client(h.url);
    await mo.post("/api/login", { email: "mo@lumen.test", password: "member password 1" });
    const dm = async (who: Client) => (await who.post("/api/chats", { dmAgent: pip.id })).json.chat.id as string;
    const [mine, his] = [await dm(c), await dm(mo)];
    const ask = async (who: Client, chat: string, line: string) => {
      const m = (await who.post(`/api/chats/${chat}/messages`, { body: line })).json.message;
      return (await agentReply(who, chat, pip.id, m.ts)).body as string;
    };
    assert.match(await ask(c, mine, "!tool task_list {}"), /No open tasks/);
    await ask(c, mine, '!tool task_create {"title":"Secret price list","priority":"high"}');
    const list = await ask(c, mine, "!tool task_list {}");
    assert.match(list, /Secret price list \(id t_[\w-]+, todo, high, for nobody\)/);
    const id = /id (t_[\w-]+)/.exec(list)![1];
    for (const scope of ["this", "mine"]) assert.doesNotMatch(await ask(mo, his, `!tool task_list {"scope":"${scope}"}`), /Secret/, "Mo is not in that chat");
    await ask(c, mine, `!tool task_update {"id":"${id}","status":"done"}`);
    assert.match(await ask(c, mine, "!tool task_list {}"), /No open tasks\.\s+1 finished task is not shown/);
    assert.match(await ask(c, mine, '!tool task_list {"done":true}'), /Secret price list .*done/);
  } finally {
    await h.close();
  }
});
