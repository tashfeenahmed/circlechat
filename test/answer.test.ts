// SPDX-License-Identifier: AGPL-3.0-only
// Which part of a turn is the answer. Losing content is worse than keeping a note.
import test from "node:test";
import assert from "node:assert/strict";
import { answerOf, isWorkingNote, tidyAnswer, toolName, type Part } from "../server/src/agents/answer.ts";
import { agentReply, mockAgent, setupOwner, startApp, waitFor } from "./helpers.ts";

/** "text" and ["tool", ...] in the order they came. */
function turn(...steps: (string | string[])[]): Part[] {
  const parts: Part[] = [];
  for (const s of steps) {
    if (typeof s === "string") parts.push({ text: s, tools: [] });
    else if (parts.length) parts.at(-1)!.tools.push(...s);
  }
  return parts;
}
const POSTER = "The poster is ready. It has the date, the place and the price on one A4 page.";

const LEFT_OUT: [string, Part[]][] = [
  [
    "the reply from the report",
    turn(
      "WeasyPrint needs a system library that isn't installed. I'll try rendering the PDF through the browser instead.",
      ["terminal"],
      "The screenshot only shows the browser viewport, so I'll check the PDF itself.",
      ["vision_analyze"],
      POSTER,
    ),
  ],
  ["a stray call", turn("That browser call was an unnecessary stray; I'll search the chat and memory properly.", ["chat_search"], POSTER)],
  ["a script that is gone", turn("The helper script I wrote earlier is gone, so I'll recreate it in the workspace and read the file.", ["terminal"], POSTER)],
  ["pages that would not open", turn("Both pages returned errors in the browser. I'll check whether the current page reads, and search for other operators.", ["browser_read"], POSTER)],
  ["one short announcement", turn("Let me check the file first.", ["read_file"], POSTER)],
  ["several in a row", turn("Let me look at the page.", ["browser_open"], "Good. Now I'll take a screenshot.", ["browser_screenshot"], "That worked.", ["terminal"], POSTER)],
  ["a file name in it", turn("I'll read `poster.html` first.", ["read_file"], POSTER)],
  ["a curly apostrophe", turn("I\u2019ll search the web.", ["web_search"], POSTER)],
  ["it makes a file", turn("I'll write a small script for the layout.", ["write_file"], POSTER)],
  ["names of the tools behind Hermes' own bridge", turn("I'll look at the page.", ["tool_call", "browser_open"], POSTER)],
  ["a missing tool for tests", turn("pytest isn't available here, so I'll run the test functions directly.", ["terminal"], POSTER)],
  ["the closing tool call comes after the answer", turn("Let me check the file.", ["read_file"], POSTER, ["remember"], "I saved that for next time.")],
];
for (const [name, parts] of LEFT_OUT)
  test(`left out: ${name}`, () => {
    const r = answerOf(parts);
    assert.ok(r.text.startsWith(POSTER), r.text);
    assert.ok(r.notes.length >= 1);
  });

const KEPT: [string, string, string[], string][] = [
  ["the answer comes first, then memory", "Your rent is due on the first. I'll keep that in mind.", ["remember"], "Saved it for next time, so nobody has to ask again."],
  ["the answer comes first, then a reminder", "The meeting is at the office on Friday.", ["schedule_create"], "I also set a reminder, it comes one hour before the meeting."],
  ["even a note stays when only bookkeeping follows", "I'll check the list.", ["remember"], POSTER],
  ["a result between two tools", "The shop closes at 18:00.", ["web_search"], "The bakery next to it is open until late, and it has the same bread."],
  ["a reason that people need", "The PDF library is missing. The poster has no background.", ["terminal"], POSTER],
  ["a decision", "I'll use the blue logo.", ["write_file"], POSTER],
  ["a promise", "I'll check the prices every morning.", ["web_read"], POSTER],
  ["an action for others", "I'll delete the old version.", ["terminal"], POSTER],
  ["a message to somebody", "I'll write to the printer about the file.", ["terminal"], POSTER],
  ["a word to the person", "Let me check that for you, it may take a while.", ["terminal"], POSTER],
  ["a question", "Let me look. Is it the red one?", ["terminal"], POSTER],
  ["a number that the answer doesn't have", "Let me check the 37 invoices.", ["terminal"], POSTER],
  ["a path that the answer doesn't have", "Let me read /etc/hosts first.", ["terminal"], POSTER],
  ["a list", "- Let me check the file", ["terminal"], POSTER],
  ["a link", "Let me read https://example.com first.", ["web_read"], POSTER],
  ["a site that did not open, with news about it", "The booking site won't load until Monday. Let me check the other one.", ["web_read"], POSTER],
  ["one sentence of content among the talk", "The hall is free in May. Let me check the price.", ["web_read"], POSTER],
  ["another language", "Najpierw sprawdzę plik.", ["read_file"], POSTER],
  ["tools with no known name", "Let me look.", ["tool_call"], POSTER],
  ["only a closing word after it", "Let me render the poster file.", ["terminal"], "Done."],
  ["the turn ends in a note", "Let me check the file.", ["read_file"], "Let me check the other file and the script as well now."],
];
for (const [name, first, tools, last] of KEPT)
  test(`kept: ${name}`, () => {
    assert.deepEqual(answerOf(turn(first, tools, last)), { text: `${first}\n\n${last}`, notes: [] });
  });

const LONG = "All 400 random bookings ran and all 400 passed. None broke. The test used 312 valid bookings and 88 that the page has to refuse, such as Mondays, a missing name and dates in the past. The list of all cases is attached.";
test("reports about the work go under a full answer, folded: nothing is lost, and the answer comes first", () => {
  const r = answerOf(
    turn(
      "I'll build a copy of the booking page that sends no mail. First, one booking to try it.",
      ["terminal"],
      "The test page loads and the fields are there. Next I'll make the 400 cases.",
      ["terminal"],
      "The connection dropped after 127 cases. I'll go on from where it stopped.",
      ["browser_exec"],
      LONG,
    ),
  );
  assert.equal(r.text, LONG);
  assert.equal(r.steps?.length, 3);
  assert.match(r.steps![2], /127 cases/);
  assert.equal(answerOf(turn("Tests pass (141 passed). Now I'll look for a small improvement.", ["terminal"], LONG)).text, LONG);
});

test("a part stays in the answer when it speaks to people, says no next step, or a short answer follows", () => {
  for (const [first, tools, last] of [
    ["The hall is free in May. Let me check the price.", ["web_read"], POSTER],
    ["The hall is free in May.", ["web_read"], LONG],
    ["You need a licence for that. Let me check the price.", ["web_read"], LONG],
    ["Is it the red one? Let me check.", ["terminal"], LONG],
    ["The rent is 900 euro. I'll note that down.", ["remember"], LONG],
  ] as [string, string[], string][])
    assert.deepEqual(answerOf(turn(first, tools, last)), { text: `${first}\n\n${last}`, notes: [] });
});

test("an answer that the agent gave twice comes once", () => {
  const code = "```python\ndef add(first, second):\n    \"\"\"Add two numbers and give the sum back to the caller.\"\"\"\n    return first + second\n```\n\nRun it with:\n\n```\npython3 add.py 2 3\npython3 add.py 20 30\npython3 add.py 200 300\n```";
  const last = `Here it is again.\n\n${code}\n\nThe file is attached.`;
  assert.equal(answerOf(turn(`${code}\n\nI ran it.`, ["chat_attach", "terminal"], last)).text, last);
  const other = `${LONG}\n\nThe price list is a different thing.`;
  assert.equal(answerOf(turn(other, ["chat_attach"], POSTER)).text, `${other}\n\n${POSTER}`);
});

test("the text is only what was said, when the turn ends with a tool call or has none", () => {
  assert.equal(answerOf(turn("Let me check the file.", ["terminal"])).text, "Let me check the file.");
  assert.equal(answerOf(turn(POSTER, ["remember"], "\n")).text, POSTER);
  assert.equal(answerOf(turn(POSTER)).text, POSTER);
  assert.equal(answerOf([]).text, "");
});

test("a sentence or a code block that a tool call cuts in two is joined again", () => {
  assert.equal(answerOf(turn("The total is", ["terminal"], " forty euro for the two of them, tax included.")).text, "The total is forty euro for the two of them, tax included.");
  assert.equal(answerOf(turn("```sh\nls", ["terminal"], "\npwd\n```")).text, "```sh\nls\npwd\n```");
});

test("long talk is never a note", () => {
  assert.equal(isWorkingNote("Let me check the file. ".repeat(3)), true);
  assert.equal(isWorkingNote("Let me check the file. ".repeat(30)), false);
});

test("tool names as the engines write them", () => {
  assert.equal(toolName("mcp__editor_circlechat_1a2b__web_search: words"), "web_search");
  assert.equal(toolName("mcp__circlechat__web_search"), "web_search");
  assert.equal(toolName("circlechat_web_read"), "web_read");
  assert.equal(toolName("terminal: mkdir -p /home/agent/work"), "terminal");
  assert.equal(toolName("`ls -la`"), "");
});

test("no internal ids and no folders of the agent's computer in the chat", () => {
  assert.equal(tidyAnswer('I made the page "Plan" (pg_ayJqeKJD2CQJng).'), 'I made the page "Plan".');
  assert.equal(tidyAnswer("It's saved as `/home/agent/work/poster/new_year_A4.pdf`."), "It's saved as `new_year_A4.pdf`.");
  assert.equal(tidyAnswer("See [Plan](/pages/pg_ayJqeKJD2CQJng)."), "See [Plan](/pages/pg_ayJqeKJD2CQJng).");
  assert.equal(tidyAnswer("```\ncat /home/agent/work/a.txt\n```"), "```\ncat /home/agent/work/a.txt\n```");
  for (const same of ["the variable (my_variable)", "see https://x.test/home/agent/a.txt", "the folder /home/agent/work", "I (a_b) agree"]) assert.equal(tidyAnswer(same), same);
});

test("in the chat: the note is not in the answer, and the activity log still has it", async () => {
  const h = await startApp();
  try {
    const c = await setupOwner(h);
    const pip = await mockAgent(c, "pip");
    const chat = (await c.post("/api/chats", { dmAgent: pip.id })).json.chat;
    const ask = async (body: string) => {
      const m = (await c.post(`/api/chats/${chat.id}/messages`, { body })).json.message;
      return (await agentReply(c, chat.id, pip.id, m.ts)).body as string;
    };
    const note = "WeasyPrint needs a system library that isn't installed. I'll try rendering the PDF through the browser instead.";
    assert.equal(await ask(`!note ${note}\n!work terminal: chromium --print-to-pdf\n!say ${POSTER}`), POSTER);
    const log = (await c.get(`/api/agents/${pip.id}/activity`)).json.activity.map((e: any) => e.text).join("\n");
    assert.ok(log.includes(note));
    assert.match(log, /1 working note was left out of the answer/);
    assert.equal(await ask(`!note ${POSTER}\n!work remember\n!say Saved.`), `${POSTER}\n\nSaved.`);
  } finally {
    await h.close();
  }
});

test("while it works, people read short plain words, and the log keeps the technical text", async () => {
  const h = await startApp();
  try {
    const c = await setupOwner(h);
    const pip = await mockAgent(c, "pip");
    const chat = (await c.post("/api/chats", { dmAgent: pip.id })).json.chat;
    const seen: string[] = [];
    h.app.bus.onEvent((e: any) => {
      if (e.type === "agent_status" && e.status.state === "working") seen.push(e.status.detail);
    });
    const titles = ["terminal: mkdir -p /home/agent/work/poster", "tool_search: Searching tools · circlechat web_search", "tool_call: Unnamed call", "browser_exec: document.title", "vision_analyze: what is on it", "mystery_tool: x"];
    const m = (await c.post(`/api/chats/${chat.id}/messages`, { body: `${titles.map((t) => `!work ${t}`).join("\n")}\n!tool recall {}\n!say ok` })).json.message;
    await agentReply(c, chat.id, pip.id, m.ts);
    await waitFor(() => h.app.runtime.statusOf(pip.id).state === "idle", "idle");
    assert.deepEqual(seen, ["Getting ready", "Reading your message", "Working on files", "Working", "Looking at the page", "Working", "Looking in its memory"]);
    const log = (await c.get(`/api/agents/${pip.id}/activity`)).json.activity.map((e: any) => e.text);
    for (const t of titles) assert.ok(log.includes(t), t);
  } finally {
    await h.close();
  }
});
