// SPDX-License-Identifier: AGPL-3.0-only
// An agent has one home folder for all its chats. A file from a private chat is out of reach in a chat
// with other people, and it is back in a chat where every reader could open it.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HomeFiles } from "../server/src/agents/homefiles.ts";
import { Client, agentReply, mockAgent, setupOwner, startApp } from "./helpers.ts";

function home(guess?: (name: string) => string) {
  const data = mkdtempSync(join(tmpdir(), "cc-home-"));
  const at = join(data, "agents", "a_1", "home");
  const files = new HomeFiles(data, "a_1", guess);
  const put = (p: string, text = p) => {
    mkdirSync(dirname(join(at, p)), { recursive: true });
    writeFileSync(join(at, p), text);
  };
  return { data, at, files, put, has: (p: string) => existsSync(join(at, p)), read: (p: string) => readFileSync(join(at, p), "utf8"), done: () => rmSync(data, { recursive: true, force: true }) };
}

test("files go away with their chat and come back unchanged", () => {
  const h = home();
  try {
    h.files.open("dm", ["dm", "team"]);
    h.put("work/salaries.csv");
    h.put("work/2026 pay/december/table.xlsx");
    h.put("downloads/contract.pdf");
    h.put("notes.txt");
    h.put("inbox/dm/f_1-letter.pdf");
    h.put("work/team-skills/refund/v1/steps.md");
    h.put(".hermes/config.yaml");
    h.files.close("dm");

    h.files.open("team", ["team"]);
    for (const p of ["work/salaries.csv", "work/2026 pay", "downloads/contract.pdf", "notes.txt", "inbox/dm"]) assert.equal(h.has(p), false, p);
    for (const p of ["work/team-skills/refund/v1/steps.md", ".hermes/config.yaml"]) assert.ok(h.has(p), p);
    h.put("work/plan.md");
    h.put("work/salaries.csv", "the team's own file");
    h.files.close("team");
    h.put("inbox/dm/f_2-new.pdf"); // another agent hands a file over while the folder is away

    h.files.open("dm", ["dm", "team"]);
    assert.equal(h.read("work/salaries.csv"), "the team's own file");
    assert.equal(h.read("work/salaries (2).csv"), "work/salaries.csv");
    for (const p of ["work/2026 pay/december/table.xlsx", "downloads/contract.pdf", "notes.txt", "work/plan.md", "inbox/dm/f_2-new.pdf"]) assert.equal(h.read(p), p);
    assert.ok(h.has("inbox/dm/f_1-letter.pdf"));
    h.files.close("dm");

    h.files.open("team", ["team"]);
    assert.equal(h.read("work/salaries.csv"), "the team's own file");
    assert.deepEqual(readdirSync(join(h.at, "work")).sort(), ["plan.md", "salaries.csv", "team-skills"]);
  } finally {
    h.done();
  }
});

test("a project moves as a whole, and a private file next to it stays private", () => {
  const h = home();
  try {
    h.files.open("team", ["team"]);
    h.put("work/shop/index.js");
    h.files.close("team");
    h.files.open("dm", ["dm", "team"]);
    h.put("work/shop/package.json"); // the team's folder becomes a project in the private chat
    h.put("work/shop/node_modules/x/index.js");
    h.put("work/mine/.git/HEAD");
    h.put("work/mine/a.js");
    h.files.close("dm");
    h.files.open("team", ["team"]);
    assert.ok(h.has("work/shop/index.js") && h.has("work/shop/node_modules/x/index.js"));
    assert.equal(h.has("work/mine"), false);
    h.files.open("dm", ["dm", "team"]);
    assert.ok(h.has("work/mine/.git/HEAD") && h.has("work/mine/a.js"));
  } finally {
    h.done();
  }
});

test("a file made after the turn ended belongs to that chat, older files follow the chat they were sent in", () => {
  const h = home((name) => (name === "old-report.pdf" ? "dm" : ""));
  try {
    h.put("work/old-report.pdf");
    h.put("work/unknown.txt");
    h.files.open("team", ["team"]);
    assert.equal(h.has("work/old-report.pdf"), false);
    assert.ok(h.has("work/unknown.txt"));
    h.files.close("team");
    h.files.open("dm", ["dm", "team"]);
    h.files.close("dm");
    h.put("work/late.csv");
    h.files.open("team", ["team"]);
    assert.equal(h.has("work/late.csv"), false);
  } finally {
    h.done();
  }
});

test("a link the agent made never moves a file outside its home", () => {
  const h = home();
  const outside = mkdtempSync(join(tmpdir(), "cc-out-"));
  try {
    writeFileSync(join(outside, "keep.txt"), "keep");
    h.files.open("dm", ["dm", "team"]);
    h.put("work/box/a.txt");
    h.files.close("dm");
    h.files.open("team", ["team"]);
    symlinkSync(outside, join(h.at, "work", "box")); // where the held file would come back
    h.files.close("team");
    h.files.open("dm", ["dm", "team"]);
    assert.deepEqual(readdirSync(outside), ["keep.txt"]);
    assert.equal(h.read("work/a.txt"), "work/box/a.txt");
    h.files.close("dm");
    h.files.open("other", ["other"]);
    assert.deepEqual(readdirSync(outside), ["keep.txt"]);
    assert.equal(h.has("work/box"), false);
  } finally {
    h.done();
    rmSync(outside, { recursive: true, force: true });
  }
});

test("in a group the agent cannot send a file from a private chat", async () => {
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
    const names = async (chat: string) => ((await dana.get(`/api/chats/${chat}/messages`)).json.messages as any[]).flatMap((m) => (m.meta?.files ?? []).map((f: any) => f.name));
    await ask(dana, dm, "!say hello");
    const work = join(h.app.cfg.dataDir, "agents", pip.id, "home", "work");
    writeFileSync(join(work, "salaries.csv"), "Mo,31500\n");

    for (const who of [tom, dana]) await ask(who, team, '!tool chat_attach {"path":"work/salaries.csv"}');
    assert.deepEqual(await names(team), []);
    assert.equal(existsSync(join(work, "salaries.csv")), false);
    await ask(dana, alone, '!tool chat_attach {"path":"work/salaries.csv"}');
    assert.deepEqual(await names(alone), ["salaries.csv"]);
    await ask(dana, dm, '!tool chat_attach {"path":"work/salaries.csv"}');
    assert.deepEqual(await names(dm), ["salaries.csv"]);
  } finally {
    await h.close();
  }
});
