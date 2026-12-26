// SPDX-License-Identifier: AGPL-3.0-only
// What somebody told an agent in a private chat never comes up in a chat with other people,
// and the agent does know it in a chat where only that person reads along.
import test from "node:test";
import assert from "node:assert/strict";
import { Client, agentReply, mockAgent, setupOwner, startApp } from "./helpers.ts";

test("search, history, pages and tasks from another chat need every reader here to be in it", async () => {
  const h = await startApp();
  try {
    const dana = await setupOwner(h);
    const pip = await mockAgent(dana, "pip");
    const mo = (await dana.post("/api/users", { email: "mo@lumen.test", name: "Mo", role: "member", password: "member password 1" })).json.user;
    const tom = new Client(h.url);
    await tom.post("/api/login", { email: "mo@lumen.test", password: "member password 1" });
    const dm = (await dana.post("/api/chats", { dmAgent: pip.id })).json.chat.id as string;
    const alone = (await dana.post("/api/chats", { name: "Only me", agents: [pip.id] })).json.chat.id as string;
    const team = (await dana.post("/api/chats", { name: "Team", agents: [pip.id], users: [mo.id] })).json.chat.id as string;
    const ask = async (who: Client, chat: string, line: string) => {
      const m = (await who.post(`/api/chats/${chat}/messages`, { body: chat === dm ? line : `@pip\n${line}` })).json.message;
      return (await agentReply(who, chat, pip.id, m.ts)).body as string;
    };
    const secret = (await dana.post(`/api/chats/${dm}/messages`, { body: "Salaries: Mo gets 31500" })).json.message;
    await agentReply(dana, dm, pip.id, secret.ts);
    const made = await ask(dana, dm, '!tool page_create {"title":"Salary table","body":"Mo 31500"}');
    const page = /pg_[\w-]+/.exec(made)![0];

    for (const who of [tom, dana]) {
      for (const scope of ["this", "mine"]) assert.doesNotMatch(await ask(who, team, `!tool chat_search {"query":"salaries","scope":"${scope}"}`), /31500/, scope);
      assert.doesNotMatch(await ask(who, team, `!tool chat_history {"around":"${secret.id}"}`), /31500/);
      assert.doesNotMatch(await ask(who, team, "!tool page_list {}"), /Salary/);
      assert.doesNotMatch(await ask(who, team, `!tool page_get {"pageId":"${page}"}`), /31500/);
    }

    // Dana alone with the agent: it finds what Dana said in the private chat, without being told where to look
    assert.match(await ask(dana, alone, '!tool chat_search {"query":"gets"}'), /other chats that everyone here can read:[\s\S]*31500/);
    assert.match(await ask(dana, alone, "!tool page_list {}"), /Salary table/);
    assert.match(await ask(dana, alone, `!tool page_get {"pageId":"${page}"}`), /31500/);

    assert.match(await ask(dana, alone, `!tool chat_history {"around":"${secret.id}","limit":1}`), /31500/);

    // As soon as Mo joins, it stops
    await dana.post(`/api/chats/${alone}/members`, { type: "user", id: mo.id });
    assert.doesNotMatch(await ask(dana, alone, "!tool page_list {}"), /Salary/);
    assert.match(await ask(dana, alone, `!tool chat_history {"around":"${secret.id}","limit":1}`), /message not found/);
  } finally {
    await h.close();
  }
});
