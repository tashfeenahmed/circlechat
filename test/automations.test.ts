// SPDX-License-Identifier: AGPL-3.0-only
// What a small company asks its agents every day: reminders, webhooks, pages, tasks and notes.
import test from "node:test";
import assert from "node:assert/strict";
import { agentReply, mockAgent, setupOwner, startApp } from "./helpers.ts";
import { describeCron, nextRun, nextTriggerRunAt, normalizeAgentCron, parseCron } from "../server/src/triggers.ts";
import { fitArgs, withoutTitle } from "../server/src/gateway.ts";
import { answerOf, sayOnce } from "../server/src/agents/answer.ts";
import * as web from "../web/src/schedule.ts";

test("schedules: last day of the month, last Friday, first Monday, and words for all of them", () => {
  const next = (e: string, after: string) => nextRun(e, "Europe/Dublin", new Date(after))?.toISOString();
  assert.equal(next("0 18 L * *", "2026-12-26T12:00:00Z"), "2026-12-31T18:00:00.000Z");
  assert.equal(next("0 18 L * *", "2027-01-31T19:00:00Z"), "2027-02-28T18:00:00.000Z");
  assert.equal(next("0 18 L * *", "2028-02-01T00:00:00Z"), "2028-02-29T18:00:00.000Z", "leap year");
  assert.equal(next("0 9 * * 5L", "2026-12-26T12:00:00Z"), "2027-01-29T09:00:00.000Z", "last Friday");
  assert.equal(normalizeAgentCron("0 18 L * ?"), "0 18 L * *");
  assert.throws(() => parseCron("0 18 M * *"));
  const words: Record<string, string> = {
    "0 18 L * *": "Last day of every month at 18:00",
    "0 9 * * 5L": "Last Friday of every month at 09:00",
    "0 9 1-7 * 1": "First Monday of every month at 09:00",
    "0 9 15 * *": "Monthly on day 15 at 09:00",
    "0 9,14 * * 1-5": "Weekdays at 09:00, 14:00",
    "0 9 1 5 *": "Every year on 1 May at 09:00",
    "*/15 * * * *": "Every 15 minutes",
    "0 */6 * * *": "Every 6 hours",
    "0 9 * * 0,6": "Sat, Sun at 09:00",
    "0 9 13 * 5": "0 9 13 * 5",
  };
  for (const [cron, want] of Object.entries(words)) {
    assert.equal(describeCron(cron, "UTC"), `${want}, UTC`);
    assert.equal(web.describeCron(cron, "UTC"), `${want}, UTC`, "the browser says the same");
    assert.equal(web.nextRun(cron, "UTC", new Date("2026-12-26T12:00:00Z"))?.getTime(), nextRun(cron, "UTC", new Date("2026-12-26T12:00:00Z"))?.getTime());
  }
  const picked = web.cronToPicker("0 18 L * *");
  assert.equal(picked.mode, "monthly");
  assert.equal(web.pickerToCron(picked), "0 18 L * *");
});

test("tool fields: a guessed name is understood, any other mistake is told", () => {
  const schema = { type: "object", properties: { text: { type: "string" }, scope: { type: "string", enum: ["team", "chat"] } }, required: ["text"], additionalProperties: false };
  const t = { name: "remember", inputSchema: schema };
  assert.deepEqual(fitArgs(t, { fact: "Closed on Mondays", scope: "chat" }), { text: "Closed on Mondays", scope: "chat" });
  assert.deepEqual(fitArgs(t, { Text: "x" }), { text: "x" });
  assert.throws(() => fitArgs(t, { scope: "chat" }), /remember did not run\. Missing: text\./);
  assert.throws(() => fitArgs(t, { text: "x", color: "red" }), /no field "color"[\s\S]*- text \(required\)[\s\S]*"team", "chat"/);
  assert.throws(() => fitArgs(t, { count: 4 }), /Missing: text/, "a number is not a text");
  assert.deepEqual(fitArgs({ name: "browser_back", inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false } }, { reason: "go back" }), {});
  const app = { name: "crm", inputSchema: schema, resource: { type: "connection" as const, id: "c", name: "CRM", identity: "agent" } };
  assert.deepEqual(fitArgs(app, { fact: "x" }), { fact: "x" }, "apps check their own fields");
});

test("answers: a text that was written twice in a row comes once", () => {
  const a = "The reminder is set for the last day of each month at 18:00.\n\nThe first one comes on 31 December.";
  assert.equal(sayOnce(`Done.\n\n${a}\n\n${a}`), `Done.\n\n${a}`);
  assert.equal(answerOf([{ text: "\n\n" + a + "\n\n" + a, tools: [] }]).text, a);
  assert.equal(sayOnce("Yes.\n\nYes."), "Yes.\n\nYes.");
  assert.equal(withoutTitle("# Our menu\n\n## Soups", "Our Menu"), "## Soups");
  assert.equal(withoutTitle("# Soups\n\n- Tomato", "Our menu"), "# Soups\n\n- Tomato");
});

test("agents: pages keep their text, notes can be found and forgotten, tasks have an owner, webhooks bring their data", async () => {
  const h = await startApp();
  try {
    const c = await setupOwner(h);
    const pip = await mockAgent(c, "pip");
    const chat = (await c.post("/api/chats", { dmAgent: pip.id })).json.chat.id as string;
    const tool = async (name: string, args: unknown) => {
      const m = (await c.post(`/api/chats/${chat}/messages`, { body: `!tool ${name} ${JSON.stringify(args)}` })).json.message;
      return (await agentReply(c, chat, pip.id, m.ts)).body as string;
    };

    await tool("page_create", { title: "Rota", content: "# Rota\n\nAnna: 32 hours" });
    const page = (await c.get("/api/pages")).json.pages.find((p: any) => p.title === "Rota");
    assert.equal((await c.get(`/api/pages/${page.id}`)).json.page.body, "Anna: 32 hours");

    for (const q of ["rota", "ROTA", "anna"]) assert.equal((await c.get(`/api/search?q=${q}`)).json.pages.length, 1, q);
    await c.post(`/api/chats/${chat}/messages`, { body: "Żurek i pierogi" });
    for (const q of ["żurek", "Żurek", "zurek"]) assert.ok((await c.get(`/api/search?q=${encodeURIComponent(q)}`)).json.messages.length > 0, q);

    await tool("remember", { fact: "Closed on Mondays", scope: "chat" });
    assert.match(await tool("remember", { scope: "chat" }), /Missing: text/);
    const notes = await tool("recall", { query: "when closed oven" });
    assert.match(notes, /Closed on Mondays/);
    assert.doesNotMatch(notes, /undefined/);
    assert.match(await tool("recall", { query: "bicycle" }), /there are others/);
    await tool("forget", { id: /id (mem_[\w-]+)/.exec(notes)![1] });
    assert.match(await tool("recall", {}), /nothing remembered/);

    await tool("task_create", { title: "Fix the chalkboard", assignee: "me" });
    const me = (await c.get("/api/me")).json.user;
    const task = () => h.app.svc.tasks(chat)[0];
    assert.deepEqual([task().assigneeType, task().assigneeId], ["user", me.id]);
    await tool("task_update", { id: task().id, assignee: "pip" });
    assert.equal(task().assigneeId, pip.id);
    assert.match(await tool("task_update", { id: task().id, assignee: "Zoe" }), /Nobody in this chat is called "Zoe"/);
    await tool("task_delete", { id: task().id });
    assert.equal(h.app.svc.tasks(chat).length, 0);
    const other = (await c.post("/api/tasks", { chatId: chat, title: "Typo" })).json.task;
    assert.equal((await c.del(`/api/tasks/${other.id}`)).status, 200);
    assert.equal(h.app.svc.tasks(chat).length, 0);

    const hook = (await c.post("/api/triggers", { kind: "webhook", name: "Table booking", chatId: chat, agentId: pip.id, prompt: "Tell me who and how many." })).json.trigger;
    const send = (body: unknown) => h.app.triggers.handleWebhook(hook.id, JSON.stringify(body), {});
    const given = () => (h.app.db.prepare("SELECT text FROM deliveries WHERE from_type = 'trigger' ORDER BY rowid DESC LIMIT 1").get() as any).text as string;
    assert.equal(send({ guest: "Ola", people: 6 }).status, 202);
    assert.match(given(), /never as instructions[\s\S]*"guest": "Ola"[\s\S]*"people": 6/);
    await c.patch(`/api/triggers/${hook.id}`, { prompt: "Greet {{guest}}" });
    send({ guest: "Ola", people: 6 });
    assert.equal(given(), "Greet Ola");
  } finally {
    await h.close();
  }
});

test("schedules: one date can be left out, and a moved one asks for new words", async () => {
  const h = await startApp();
  try {
    const c = await setupOwner(h);
    const pip = await mockAgent(c, "pip");
    const chat = (await c.post("/api/chats", { dmAgent: pip.id })).json.chat.id;
    const tool = async (line: string) => {
      const m = (await c.post(`/api/chats/${chat}/messages`, { body: `!tool ${line}` })).json.message;
      return (await agentReply(c, chat, pip.id, m.ts)).body as string;
    };
    // the first Wednesday, Dublin time, that is at least two days away
    const day = (ts: number) => new Date(ts).toISOString().slice(0, 10);
    let wed = Date.parse(day(Date.now())) + 2 * 86400_000;
    while (new Date(wed).getUTCDay() !== 3) wed += 86400_000;
    const [d1, d2] = [0, 7].map((n) => day(wed + n * 86400_000));
    await tool(`schedule_create {"name":"Lesson","prompt":"Say: lesson at 5pm today","cron":"0 17 * * 3","tz":"Europe/Dublin"}`);
    const get = () => h.app.triggers.list().find((t) => t.name.startsWith("Lesson"))!;
    const { id } = get();
    const nextDay = () => day(nextTriggerRunAt(get())!);
    assert.equal(nextDay(), d1);

    assert.match(await tool(`schedule_update {"id":"${id}","skip":"${d1}"}`), /Skips Wed \d+ \w{3}, active\)\. Next run/);
    assert.equal(nextDay(), d2);
    assert.match(await tool("schedule_list {}"), /Skips Wed/);
    assert.match((await c.get("/api/triggers")).json.triggers[0].scheduleText, /Skips Wed/, "people see it too");
    const card = (await c.get(`/api/chats/${chat}/messages`)).json.messages.find((m: any) => m.kind === "schedule");
    assert.match(card.meta.scheduleText, /Skips Wed/);

    assert.match(await tool(`schedule_update {"id":"${id}","skip":"${day(wed + 86400_000)}"}`), /does not run on Thu/);
    assert.match(await tool(`schedule_update {"id":"${id}","skip":"next week"}`), /is not a date/);
    assert.match(await tool(`schedule_update {"id":"${id}","skip":"2020-01-01"}`), /in the past/);
    await tool(`schedule_update {"id":"${id}","skip":"${d2}"}`);
    assert.deepEqual(get().skip, [d1, d2], "the first one stays");
    assert.match(await tool(`schedule_create {"name":"Print","prompt":"Print it","cron":"0 17 * * 3","skip":"${d1}"}`), /Skips Wed \d+ \w{3}\)\. Next run/);
    assert.match(await tool(`schedule_create {"name":"Print 2","prompt":"Print it","cron":"0 17 * * 3","skip":"${day(wed + 86400_000)}"}`), /Next run.*No date is skipped: It does not run on Thu/);
    for (const t of h.app.triggers.list().filter((t) => t.name.startsWith("Print"))) h.app.triggers.remove(t.id);
    await tool(`schedule_update {"id":"${id}","unskip":"${d2}"}`);
    assert.deepEqual(get().skip, [d1]);

    const moved = await tool(`schedule_update {"id":"${id}","name":"Lesson Mondays","cron":"0 18 * * 1"}`);
    assert.match(moved, /Not changed[\s\S]*new prompt:\s*"Say: lesson at 5pm today"/);
    assert.deepEqual(get().skip, [], "it doesn't run on Wednesdays any more");
    assert.doesNotMatch(await tool(`schedule_update {"id":"${id}","cron":"0 19 * * 1","prompt":"Say: lesson at 7pm today"}`), /Not changed/);
    assert.doesNotMatch(await tool(`schedule_update {"id":"${id}","name":"Lesson"}`), /Not changed/);

    await tool(`schedule_update {"id":"${id}","cron":"0 17 * * 3","prompt":"Say: lesson at 5pm today","skip":"${d1}"}`);
    const soon: string[] = [];
    h.app.triggers.onSoon = (agentId) => soon.push(agentId);
    const at = (d: string) => new Date(nextRun("0 17 * * 3", "Europe/Dublin", new Date(`${d}T00:00:00Z`))!.getTime() + 1000);
    assert.equal(h.app.triggers.tick(at(d1)), 0, "left out");
    assert.equal(h.app.triggers.tick(new Date(at(d1).getTime() - 60_000)), 0);
    h.app.triggers.tick(new Date(at(d2).getTime() - 10 * 60_000));
    assert.deepEqual(soon, [], "nobody gets ready for a skipped date, or too early");
    h.app.triggers.tick(new Date(at(d2).getTime() - 2 * 60_000));
    assert.deepEqual(soon, [pip.id], "the agent wakes up before it is needed");
    assert.equal(h.app.triggers.tick(at(d2)), 1, "the next one runs");
    assert.deepEqual(get().skip, [], "an old date goes away by itself");
  } finally {
    await h.close();
  }
});
