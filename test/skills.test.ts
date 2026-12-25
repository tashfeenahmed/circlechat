// SPDX-License-Identifier: AGPL-3.0-only
// The skills library: roles, versions, access per agent, the agent tools and their card, "/name" in chat,
// imports (zip and GitHub attacks), agent files, workspace export, and the upgrade of an old database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { crc32, deflateRawSync } from "node:zlib";
import { Client, agentReply, mockAgent, setupOwner, startApp, waitFor, type Harness } from "./helpers.ts";
import { openDb } from "../server/src/db.ts";
import { AcpConnection } from "../server/src/agents/acp.ts";
import { READY_SKILLS, readySkill } from "../server/src/readySkills.ts";
import { PROMPT_SKILLS, cleanContent, formatSkillMd, parseSkillMd, slugName } from "../server/src/skills.ts";
import { parseGithubLink } from "../server/src/skillsImport.ts";
import { readZip, writeZip } from "../server/src/zip.ts";

/** Everything the engines were told, newest last. */
const prompts: string[] = [];
const realPrompt = AcpConnection.prototype.prompt;
AcpConnection.prototype.prompt = function (sessionId: string, text: string) {
  prompts.push(text);
  return realPrompt.call(this, sessionId, text);
};

const REFUND = { name: "refund-replies", title: "Refund replies", description: "Use when a customer wants money back.", body: "1. Find the order.\n2. Ask a person." };

async function person(h: Harness, owner: Client, name: string, role: string): Promise<{ c: Client; id: string }> {
  const email = `${name.toLowerCase()}@lumen.test`;
  const r = await owner.post("/api/users", { email, name, role, password: `${name}-password-1` });
  const c = new Client(h.url);
  assert.equal((await c.post("/api/login", { email, password: `${name}-password-1` })).status, 200);
  return { c, id: r.json.user.id };
}
const say = async (c: Client, chatId: string, body: string) => (await c.post(`/api/chats/${chatId}/messages`, { body })).json.message;
/** Send a message and wait for the agent's answer. */
async function ask(c: Client, chatId: string, agentId: string, body: string): Promise<any> {
  const m = await say(c, chatId, body);
  return agentReply(c, chatId, agentId, m.ts);
}
const dmWith = async (c: Client, agentId: string) => (await c.post("/api/chats", { dmAgent: agentId })).json.chat;
const card = (c: Client) => waitFor(async () => (await c.get("/api/approvals?state=pending")).json.approvals.find((a: any) => a.detail?.skill), "skill card");
const saveCall = (s: Record<string, unknown>) => `!tool skill_save ${JSON.stringify(s)}`;

/** A zip built by hand, so that it can lie. */
function rawZip(files: { path: string; data?: Buffer; size?: number; mode?: number; flags?: number }[]): Buffer {
  const parts: Buffer[] = [];
  const dir: Buffer[] = [];
  let off = 0;
  for (const f of files) {
    const name = Buffer.from(f.path);
    const data = f.data ?? Buffer.from("x");
    const packed = deflateRawSync(data);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0);
    h.writeUInt16LE(f.flags ?? 0, 6);
    h.writeUInt16LE(8, 8);
    h.writeUInt32LE(crc32(data) >>> 0, 14);
    h.writeUInt32LE(packed.length, 18);
    h.writeUInt32LE(f.size ?? data.length, 22);
    h.writeUInt16LE(name.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    h.copy(c, 6, 4, 28);
    c.writeUInt32LE((((f.mode ?? 0o100644) << 16) >>> 0), 38);
    c.writeUInt32LE(off, 42);
    parts.push(h, name, packed);
    dir.push(c, name);
    off += 30 + name.length + packed.length;
  }
  const d = Buffer.concat(dir);
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0);
  e.writeUInt16LE(files.length, 8);
  e.writeUInt16LE(files.length, 10);
  e.writeUInt32LE(d.length, 12);
  e.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, d, e]);
}
async function upload(c: Client, data: Buffer | string, filename: string): Promise<{ status: number; json: any }> {
  const r = await fetch(`${c.base}/api/skills/import/preview?filename=${encodeURIComponent(filename)}`, {
    method: "POST",
    headers: { cookie: c.cookie, "content-type": "application/octet-stream" },
    body: typeof data === "string" ? data : new Uint8Array(data),
  });
  return { status: r.status, json: await r.json() };
}
const MD = "---\nname: triage\ndescription: Use when mail comes in.\n---\n# Triage\n1. Read it.";

test("SKILL.md: reads what other tools write, and what we write comes back the same", () => {
  assert.equal(slugName("Réfund Replies! (new)"), "refund-replies-new");
  const p = parseSkillMd(
    '\uFEFF---\r\nname: "pdf-forms"\r\nlicense: MIT\r\ndescription: >\r\n  Fill in forms.\r\n  Use when: a PDF comes in.\r\nmetadata:\r\n  title: \'It\'\'s PDF\'\r\n  version: "1.0"\r\nallowed-tools: Bash\r\n---\r\n\r\n# Forms\r\n\r\nStep one\r\n',
  );
  assert.deepEqual(p, { name: "pdf-forms", title: "It's PDF", description: "Fill in forms. Use when: a PDF comes in.", body: "# Forms\n\nStep one" });
  assert.equal(parseSkillMd("---\nname: a\ndescription: |\n  one\n  two\n---\nx").description, "one two");
  assert.equal(parseSkillMd("---\nname: a\ndescription: Long text\n  goes on here\n---\nx").description, "Long text goes on here");
  // no front matter: the heading or the folder names it
  assert.deepEqual(parseSkillMd("# Weekly Report\nDo it", "report"), { name: "report", title: "Weekly Report", description: "", body: "# Weekly Report\nDo it" });
  const tricky = { name: "x-1", title: 'He said "go": #1', description: "Use when: a 'thing' # happens \\ now", body: "---\nnot front matter\n---\ntext" };
  assert.deepEqual(parseSkillMd(formatSkillMd(tricky)), tricky);
});

test("ready-made skills: open licence, credited, complete and safe to show", () => {
  assert.ok(READY_SKILLS.length >= 15);
  assert.equal(READY_SKILLS.filter((r) => r.first).length, 3);
  assert.equal(new Set(READY_SKILLS.map((r) => r.name)).size, READY_SKILLS.length);
  for (const r of READY_SKILLS) {
    const s = readySkill(r);
    const c = cleanContent(s); // the same checks as for a skill that a person writes
    assert.equal(slugName(r.name), r.name);
    assert.ok(["MIT", "Apache-2.0"].includes(r.license), `${r.name}: ${r.license}`);
    assert.match(r.url, /^https:\/\/github\.com\/[\w-]+\/[\w-]+\/tree\/[0-9a-f]{40}\//, "a fixed version, not a moving branch");
    assert.ok(c.body.includes(r.by) && c.body.includes(r.url), `${r.name} names its author`);
    assert.ok(c.description.length > 40);
    assert.equal(c.files.length, r.files.length, `${r.name} keeps all its files`);
    assert.doesNotMatch([c.body, ...c.files.map((f) => f.content)].join(""), /[\u200b-\u200f\u202a-\u202e\u2060-\u2064]|<!--/, `${r.name} hides nothing`);
    assert.doesNotMatch(r.short + r.title, /[\u2013\u2014]/);
    assert.ok(r.short.length < 90, r.short);
  }
});

test("skills: roles, checks, search, versions and restore, delete, export", async () => {
  const h = await startApp();
  try {
    const owner = await setupOwner(h);
    const { c: member } = await person(h, owner, "Mia", "member");
    const { c: builder } = await person(h, owner, "Ben", "builder");
    assert.equal((await new Client(h.url).get("/api/skills")).status, 401);

    const made = await builder.post("/api/skills", { ...REFUND, name: undefined });
    assert.equal(made.status, 200, JSON.stringify(made.json));
    const s = made.json.skill;
    assert.equal(s.name, "refund-replies", "short name comes from the title");
    assert.deepEqual([s.enabled, s.access, s.version, s.source, s.createdBy.name], [true, "all", 1, "written", "Ben"]);

    // members read, and change nothing
    const list = (await member.get("/api/skills")).json.skills;
    assert.equal(list.length, 1);
    assert.equal(list[0].body, undefined, "the list leaves the steps out");
    assert.equal((await member.get(`/api/skills/${s.id}`)).json.skill.body, REFUND.body);
    assert.equal((await member.get(`/api/skills/${s.id}/versions`)).status, 200);
    for (const [method, path, body] of [
      ["POST", "/api/skills", REFUND],
      ["PATCH", `/api/skills/${s.id}`, { enabled: false }],
      ["DELETE", `/api/skills/${s.id}`, undefined],
      ["POST", `/api/skills/${s.id}/restore`, { n: 1 }],
      ["POST", "/api/skills/ready", { names: ["weekly-report"] }],
      ["POST", "/api/skills/import/preview", { url: "https://github.com/a/b" }],
      ["POST", "/api/skills/import", { previewId: "x", picks: [0] }],
    ] as const)
      assert.equal((await member.req(method, path, body)).status, 403, `${method} ${path}`);

    // checks in plain words
    const bad = async (b: any, status: number, re: RegExp) => {
      const r = await builder.post("/api/skills", { ...REFUND, name: "other", ...b });
      assert.equal(r.status, status, JSON.stringify(r.json));
      assert.match(r.json.error, re);
    };
    await bad({ name: "refund-replies" }, 409, /already a skill/);
    await bad({ name: "../x" }, 400, /short name/);
    await bad({ title: " " }, 400, /name/);
    await bad({ description: "" }, 400, /when to use/);
    await bad({ body: "" }, 400, /steps/);
    await bad({ body: "Log in with password: hunter2222" }, 400, /password or key/);
    await bad({ files: [{ path: "k.txt", content: "sk-abcdefghijklmnopqrstuv" }] }, 400, /password or key/);
    for (const path of ["../a.txt", "/etc/passwd", "a\\b", ".env", "a/../../b", "SKILL.md", "a//b", "./a"]) await bad({ files: [{ path, content: "x" }] }, 400, /not allowed|steps/);
    await bad({ files: [{ path: "a", content: "x" }, { path: "a/b", content: "x" }] }, 400, /twice/);
    await bad({ files: [{ path: "a.txt", content: "x" }, { path: "A.txt", content: "x" }] }, 400, /twice/);
    await bad({ files: Array.from({ length: 21 }, (_, i) => ({ path: `f${i}`, content: "x" })) }, 400, /at most 20/);
    await bad({ files: [{ path: "a", content: "x".repeat(101 * 1024) }] }, 400, /too large/);
    await bad({ files: [{ path: "a", content: "a\0b" }] }, 400, /not a text file/);
    await bad({ access: "chosen", agentIds: [] }, 400, /at least one/);
    await bad({ access: "chosen", agentIds: ["nope"] }, 400, /does not exist/);
    assert.equal((await builder.req("POST", "/api/skills", { ...REFUND, body: "x".repeat(3 * 1024 * 1024) })).status, 413);

    // versions: text makes one, on/off and access do not; an old base version is refused
    const v2 = (await owner.patch(`/api/skills/${s.id}`, { body: "1. New steps", files: [{ path: "scripts/run.sh", content: "echo hi" }], baseVersion: 1 })).json.skill;
    assert.deepEqual([v2.version, v2.updatedBy.name, v2.scripts], [2, "Tash", ["scripts/run.sh"]]);
    assert.equal((await builder.patch(`/api/skills/${s.id}`, { body: "late", baseVersion: 1 })).status, 409);
    assert.equal((await builder.patch(`/api/skills/${s.id}`, { enabled: false })).json.skill.version, 2);
    assert.equal((await builder.patch(`/api/skills/${s.id}`, { enabled: true })).json.skill.enabled, true);
    const versions = (await builder.get(`/api/skills/${s.id}/versions`)).json.versions;
    assert.deepEqual(versions.map((v: any) => [v.n, v.author.name]), [[2, "Tash"], [1, "Ben"]]);
    assert.equal((await builder.get(`/api/skills/${s.id}/versions/1`)).json.version.body, REFUND.body);
    assert.equal((await builder.get(`/api/skills/${s.id}/versions/9`)).status, 404);
    assert.equal((await builder.post(`/api/skills/${s.id}/restore`, { n: 9 })).status, 404);
    const back = (await builder.post(`/api/skills/${s.id}/restore`, { n: 1 })).json.skill;
    assert.deepEqual([back.version, back.body, back.files], [3, REFUND.body, []]);

    // search looks in the steps too
    assert.equal((await member.get("/api/skills?q=find%20ORDER")).json.skills.length, 1);
    assert.equal((await member.get("/api/skills?q=nothing")).json.skills.length, 0);

    // export: .md, or .zip with files; both can be imported again
    const get = async (id: string) => fetch(`${h.url}/api/skills/${id}/export`, { headers: { cookie: member.cookie } });
    const md = await get(s.id);
    assert.match(md.headers.get("content-disposition")!, /refund-replies\.md/);
    assert.equal(parseSkillMd(await md.text()).title, "Refund replies");
    const withFile = (await builder.post("/api/skills", { ...REFUND, name: "with-file", files: [{ path: "scripts/a.py", content: "print('é')" }] })).json.skill;
    const zip = Buffer.from(await (await get(withFile.id)).arrayBuffer());
    assert.deepEqual(readZip(zip, 10).map((e) => e.path), ["with-file/SKILL.md", "with-file/scripts/a.py"]);
    const dir = mkdtempSync(join(tmpdir(), "cc-skillzip-"));
    try {
      writeFileSync(join(dir, "s.zip"), zip);
      execFileSync("unzip", ["-q", "s.zip"], { cwd: dir }); // a real unzip can read it
      assert.equal(readFileSync(join(dir, "with-file/scripts/a.py"), "utf8"), "print('é')");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const again = await upload(builder, zip, "with-file.zip");
    assert.deepEqual([again.json.preview.skills[0].scripts, again.json.preview.skills[0].problem], [["scripts/a.py"], ""]);

    // delete
    assert.equal((await builder.del(`/api/skills/${s.id}`)).status, 200);
    assert.equal((await builder.get(`/api/skills/${s.id}`)).status, 404);
    assert.equal((h.app.db.prepare("SELECT COUNT(*) AS n FROM skill_versions WHERE skill_id = ?").get(s.id) as any).n, 0);

    // ready-made: once each
    const add = await builder.post("/api/skills/ready", { names: ["status-report", "copywriting", "nope"] });
    assert.deepEqual(add.json.skills.map((x: any) => x.name).sort(), ["copywriting", "status-report"]);
    assert.equal((await builder.post("/api/skills/ready", { names: ["status-report"] })).json.skills.length, 0);
    assert.ok((await member.get("/api/skills/ready")).json.ready.find((r: any) => r.name === "copywriting").skillId);
    const text = (await member.get("/api/skills/ready/copywriting")).json.skill;
    assert.match(text.body, /Corey Haines/);
    assert.ok(text.files.length >= 1);
    assert.equal((await member.get("/api/skills/ready/nope")).status, 404);
  } finally {
    await h.close();
  }
});

test("agents: list, read, files in the home folder, access, last used, and the note in a running session", async () => {
  const h = await startApp();
  try {
    const owner = await setupOwner(h);
    const nora = await mockAgent(owner, "nora");
    const theo = await mockAgent(owner, "theo");
    const dm = await dmWith(owner, nora.id);
    const dm2 = await dmWith(owner, theo.id);

    // no skills yet: the rule is there, the list is not
    await ask(owner, dm.id, nora.id, "hello");
    assert.match(prompts.at(-1)!, /- Skills: /);
    assert.doesNotMatch(prompts.at(-1)!, /Skills of this team/);

    // a skill added now reaches the running session, once
    const s = (await owner.post("/api/skills", { ...REFUND, files: [{ path: "templates/reply.md", content: "Hi {name}" }] })).json.skill;
    await ask(owner, dm.id, nora.id, "hello again");
    assert.match(prompts.at(-1)!, /skills changed since your last turn[\s\S]*- refund-replies: Use when a customer wants money back\./);
    await ask(owner, dm.id, nora.id, "and again");
    assert.doesNotMatch(prompts.at(-1)!, /skills changed/);
    // a new session gets the list with the briefing
    await ask(owner, dm2.id, theo.id, "hi");
    assert.match(prompts.at(-1)!, /Skills of this team:\n- refund-replies/);

    // read it: steps, a copy of the file, and the mark on the answer
    const r = await ask(owner, dm.id, nora.id, '!tool skill_read {"name":"/Refund-Replies"}');
    assert.match(r.body, /Skill: Refund replies \(refund-replies, version 1\)[\s\S]*1\. Find the order/);
    assert.deepEqual(r.meta.skills, [{ id: s.id, title: "Refund replies" }]);
    const home = join(h.dir, "agents", nora.id, "home");
    const copied = join(home, "work/team-skills/refund-replies/v1/templates/reply.md");
    assert.equal(readFileSync(copied, "utf8"), "Hi {name}");
    assert.ok(r.body.includes(copied), "the agent is told where the file is");
    const act = (await owner.get(`/api/agents/${nora.id}/activity`)).json;
    assert.ok((act.activity ?? act.entries).some((e: any) => e.text === "Used skill: Refund replies" && e.skill.id === s.id), "Watch names the skill");
    const used = (await owner.get(`/api/skills/${s.id}`)).json.skill;
    assert.equal(used.lastUsedBy.name, "Nora");
    assert.equal((await ask(owner, dm.id, nora.id, "plain")).meta.skills, undefined, "only the turn that used it is marked");

    // links planted in the home folder are replaced, never followed
    const outside = mkdtempSync(join(tmpdir(), "cc-skillout-"));
    try {
      const root = join(home, "work/team-skills");
      rmSync(root, { recursive: true });
      symlinkSync(outside, root);
      await ask(owner, dm.id, nora.id, '!tool skill_read {"name":"refund-replies"}');
      assert.deepEqual(readdirSync(outside), []);
      assert.ok(lstatSync(root).isDirectory());
      rmSync(copied);
      writeFileSync(join(outside, "target"), "safe");
      symlinkSync(join(outside, "target"), copied);
      await ask(owner, dm.id, nora.id, '!tool skill_read {"name":"refund-replies"}');
      assert.equal(readFileSync(join(outside, "target"), "utf8"), "safe");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }

    // only for Theo: gone for Nora in the list, in reading, and in her running session
    await owner.patch(`/api/skills/${s.id}`, { access: "chosen", agentIds: [theo.id] });
    assert.match((await ask(owner, dm.id, nora.id, '!tool skill_read {"name":"refund-replies"}')).body, /There is no skill "refund-replies" that you can use/);
    assert.match(prompts.at(-1)!, /No longer available, do not use: refund-replies\./);
    assert.match((await ask(owner, dm.id, nora.id, "!tool skill_list {}")).body, /no skills yet/);
    assert.match((await ask(owner, dm2.id, theo.id, '!tool skill_list {"query":"money"}')).body, /- refund-replies/);
    // a change is announced as "read again"; off and deleted disappear
    await owner.patch(`/api/skills/${s.id}`, { body: "1. New way" });
    await ask(owner, dm2.id, theo.id, "x");
    assert.match(prompts.at(-1)!, /New or changed \(read again/);
    await owner.patch(`/api/skills/${s.id}`, { enabled: false });
    assert.match((await ask(owner, dm2.id, theo.id, '!tool skill_read {"name":"refund-replies"}')).body, /There is no skill/);
    assert.match(prompts.at(-1)!, /No longer available/);

    // a long library: the prompt is capped, skill_list has the rest
    for (let i = 0; i < PROMPT_SKILLS + 3; i++) await owner.post("/api/skills", { title: `Skill ${i}`, description: `Use when ${"long ".repeat(80)}${i}`, body: "x" });
    const third = await mockAgent(owner, "uma");
    const dm3 = await dmWith(owner, third.id);
    await ask(owner, dm3.id, third.id, "hi");
    const listed = /Skills of this team:\n([\s\S]*?)\n\n/.exec(prompts.at(-1)!)![1].split("\n");
    assert.equal(listed.length, PROMPT_SKILLS + 1);
    assert.match(listed.at(-1)!, /skill_list/);
    assert.ok(listed.join("\n").length < 5000);

    // after a restart the session is resumed and still learns what changed
    await owner.post(`/api/agents/${theo.id}/restart`);
    await owner.post("/api/skills", { ...REFUND, name: "after-restart" });
    await ask(owner, dm2.id, theo.id, "hi");
    assert.match(prompts.at(-1)!, /after-restart/);
  } finally {
    await h.close();
  }
});

test("skill_save: always a card, builder and up, edits, conflicts, secrets", async () => {
  const h = await startApp();
  try {
    const owner = await setupOwner(h);
    const nora = await mockAgent(owner, "nora", { autonomy: "auto" }); // "Work on its own" does not help
    const { c: member, id: memberId } = await person(h, owner, "Mia", "member");
    const { c: builder, id: builderId } = await person(h, owner, "Ben", "builder");
    const chat = (await owner.post("/api/chats", { name: "Shop", users: [memberId, builderId], agents: [nora.id] })).json.chat;
    // a rule that allows everything does not help either
    h.app.gateway.setPolicy("core", "schedule", "skill_save", "allow");
    h.app.gateway.setPolicy("core", "schedule", `skill_save@chat:${chat.id}`, "allow");

    const m1 = await say(member, chat.id, `@nora\n${saveCall({ ...REFUND, reason: "It worked well." })}`);
    const ap = await card(member);
    assert.equal(ap.title, 'Nora wants to save the skill "Refund replies"');
    assert.deepEqual(ap.options.map((o: any) => o.label), ["Save", "Not now"]);
    assert.equal(ap.detail.skill.body, REFUND.body);
    assert.equal((await owner.get("/api/skills")).json.skills.length, 0);
    assert.equal((await member.post(`/api/approvals/${ap.id}/decide`, { decision: "allow_once" })).status, 403, "a member cannot save");
    assert.equal((await builder.post(`/api/approvals/${ap.id}/decide`, { decision: "allow_always" })).status, 400, "no 'always' for skills");
    const secret = await builder.post(`/api/approvals/${ap.id}/decide`, { decision: "allow_once", skill: { body: "password = hunter2222" } });
    assert.match(secret.json.error, /password or key/);
    // two presses at the same moment save it once
    const both = await Promise.all([1, 2].map(() => builder.post(`/api/approvals/${ap.id}/decide`, { decision: "allow_once", skill: { title: "Refund answers", body: "1. Better" } })));
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    const reply = await agentReply(owner, chat.id, nora.id, m1.ts);
    assert.match(reply.body, /Saved as "Refund answers" \(refund-replies, version 1\), with changes by the person/);
    const s = (await owner.get("/api/skills")).json.skills[0];
    assert.deepEqual([s.source, s.createdBy.name, s.title], ["agent", "Nora", "Refund answers"]);
    assert.match((await owner.get(`/api/skills/${s.id}/versions`)).json.versions[0].note, /It worked well\. \(accepted by Ben\)/);

    // a change shows what was there before; "Not now" keeps the old one
    let m = await say(owner, chat.id, `@nora\n${saveCall({ ...REFUND, body: "1. Better\n2. And more" })}`);
    let ap2 = await card(owner);
    assert.match(ap2.title, /wants to change the skill/);
    assert.equal(ap2.detail.skill.before.body, "1. Better");
    assert.equal((await member.post(`/api/approvals/${ap2.id}/decide`, { decision: "deny" })).status, 200, "a member may say not now");
    assert.match((await agentReply(owner, chat.id, nora.id, m.ts)).body, /not now.*not saved/);
    assert.equal((await owner.get(`/api/skills/${s.id}`)).json.skill.version, 1);

    // someone else changed the skill while the card was open
    m = await say(owner, chat.id, `@nora\n${saveCall({ ...REFUND, body: "1. Agent text" })}`);
    ap2 = await card(owner);
    await owner.patch(`/api/skills/${s.id}`, { body: "1. Person text" });
    const late = await owner.post(`/api/approvals/${ap2.id}/decide`, { decision: "allow_once" });
    assert.equal(late.status, 409);
    assert.match(late.json.error, /changed this skill after/);
    assert.equal((await owner.get(`/api/skills/${s.id}`)).json.skill.body, "1. Person text");
    await owner.post(`/api/approvals/${ap2.id}/decide`, { decision: "deny" });
    await agentReply(owner, chat.id, nora.id, m.ts);

    // the short name was taken while the card was open: "Edit first" gives it another one
    m = await say(owner, chat.id, `@nora\n${saveCall({ ...REFUND, name: "returns" })}`);
    ap2 = await card(owner);
    await owner.post("/api/skills", { ...REFUND, name: "returns" });
    assert.equal((await owner.post(`/api/approvals/${ap2.id}/decide`, { decision: "allow_once" })).status, 409);
    assert.equal((await owner.post(`/api/approvals/${ap2.id}/decide`, { decision: "allow_once", skill: { name: "returns-2" } })).status, 200);
    assert.match((await agentReply(owner, chat.id, nora.id, m.ts)).body, /returns-2, version 1/);

    // refused before any card
    const refused = async (args: Record<string, unknown>, re: RegExp) => {
      const r = await ask(owner, chat.id, nora.id, `@nora\n${saveCall({ ...REFUND, name: "leak", ...args })}`);
      assert.match(r.body, re);
    };
    await refused({ body: "Use token ghp_abcdefghijklmnopqrstuvwxyz" }, /password or key/);
    await refused({ files: [{ path: "a.txt", content: "password: hunter2222" }] }, /password or key/);
    await refused({ reason: "password: hunter2222" }, /password or key/);
    await refused({ files: [{ path: "../../x", content: "a" }] }, /not allowed/);
    await refused({ name: "returns-2" }, /already says exactly this/);
    await owner.patch(`/api/skills/${s.id}`, { enabled: false });
    await refused({ name: "refund-replies" }, /cannot use or change/);
    assert.equal((await owner.get("/api/approvals?state=pending")).json.approvals.length, 0);
    const log = JSON.stringify(h.app.db.prepare("SELECT args, result FROM tool_calls WHERE tool = 'skill_save'").all());
    assert.doesNotMatch(log, /ghp_|hunter2222/, "the tool log never holds the refused text");
  } finally {
    await h.close();
  }
});

test("skill_save: only work that a person here started; a card that ran out saves nothing", async () => {
  const h = await startApp({ approvalTtlMs: 700 });
  try {
    const owner = await setupOwner(h);
    const nora = await mockAgent(owner, "nora");
    const theo = await mockAgent(owner, "theo");
    const chat = (await owner.post("/api/chats", { name: "Shop", agents: [nora.id, theo.id] })).json.chat;
    const call = saveCall(REFUND);
    const refused = async (from: Record<string, string>, body = call) => {
      const ts = Date.now() - 1;
      h.app.svc.deliver({ agentId: nora.id, chatId: chat.id, text: body, hop: 1, goalId: "goal_x", ...from } as any);
      const r = await agentReply(owner, chat.id, nora.id, ts);
      assert.match(r.body, /Only a person who works in this workspace/, JSON.stringify(from));
    };
    await refused({ fromType: "trigger", fromId: "New mail" });
    for (const id of ["slack:U1", "teams:U1", "telegram:7", "u_gone"]) await refused({ fromType: "user", fromId: id });
    // another agent passed it on: what counts is who started it
    await refused({ fromType: "agent", fromId: theo.id, goalId: "goal_from_a_trigger" });
    const guest = h.app.svc.insertMessage({ chatId: chat.id, authorType: "user", authorId: "slack:U1", kind: "text", body: "hi", meta: {} } as any);
    await refused({ fromType: "agent", fromId: theo.id, goalId: guest.id });
    assert.equal((await owner.get("/api/approvals")).json.approvals.length, 0);

    const m = await say(owner, chat.id, `@theo\n!tool handoff ${JSON.stringify({ to: "nora", task: "save it" })}`);
    await agentReply(owner, chat.id, theo.id, m.ts);
    const ts = Date.now() - 1;
    h.app.svc.deliver({ agentId: nora.id, chatId: chat.id, fromType: "agent", fromId: theo.id, text: call, hop: 1, goalId: m.id } as any);
    const ap = await card(owner);
    const late = await waitFor(async () => (await owner.get(`/api/chats/${chat.id}/messages`)).json.messages.find((x: any) => x.ts > ts && /in time/.test(x.body)), "the agent hears that nobody answered");
    assert.match(late.body, /not saved/);
    assert.equal((await owner.post(`/api/approvals/${ap.id}/decide`, { decision: "allow_once" })).status, 409);
    // a card that outlived a restart is still too old
    h.app.db.prepare("UPDATE approvals SET state = 'pending' WHERE id = ?").run(ap.id);
    assert.match((await owner.post(`/api/approvals/${ap.id}/decide`, { decision: "allow_once" })).json.error, /too old/);
    assert.equal((await owner.get("/api/skills")).json.skills.length, 0);
  } finally {
    await h.close();
  }
});

test("/name in the chat: the label, the note for the agent, unknown, off and deleted skills", async () => {
  const h = await startApp();
  try {
    const owner = await setupOwner(h);
    const nora = await mockAgent(owner, "nora");
    const theo = await mockAgent(owner, "theo");
    const dm = await dmWith(owner, nora.id);
    const group = (await owner.post("/api/chats", { name: "Shop", agents: [nora.id, theo.id] })).json.chat;
    const s = (await owner.post("/api/skills", REFUND)).json.skill;
    const label = { id: s.id, name: "refund-replies", title: "Refund replies" };

    const m = await say(owner, dm.id, "/refund-replies Priya wants her money back");
    assert.deepEqual(m.meta.skill, label);
    await agentReply(owner, dm.id, nora.id, m.ts);
    assert.match(prompts.at(-1)!, /The person chose the skill "Refund replies"[^\n]*skill_read \{ "name": "refund-replies" \} first[\s\S]*<<<MESSAGE>>>[\s\S]*Priya/);
    // in a group, after the mention
    const g = await say(owner, group.id, "@theo /refund-replies please");
    assert.deepEqual(g.meta.skill, label);
    await agentReply(owner, group.id, theo.id, g.ts);
    assert.match(prompts.at(-1)!, /The person chose the skill/);

    // a name that does not exist is a normal message, and the agent knows why
    const u = await say(owner, dm.id, "/refnd-replies hello");
    assert.equal(u.meta?.skill, undefined);
    await agentReply(owner, dm.id, nora.id, u.ts);
    assert.match(prompts.at(-1)!, /There is no skill "refnd-replies" that you can use/);
    // things that only look like a command
    for (const text of ["/etc/hosts is broken", "look at /refund-replies", "/ hello", "10/refund-replies"]) {
      const x = await say(owner, dm.id, text);
      assert.equal(x.meta?.skill, undefined, text);
      await agentReply(owner, dm.id, nora.id, x.ts);
      assert.doesNotMatch(prompts.at(-1)!, /There is no skill|The person chose/, text);
    }
    // not for this agent, then off, then deleted
    await owner.patch(`/api/skills/${s.id}`, { access: "chosen", agentIds: [theo.id] });
    const no = await say(owner, dm.id, "/refund-replies x");
    await agentReply(owner, dm.id, nora.id, no.ts);
    assert.match(prompts.at(-1)!, /but you cannot use it/);
    await owner.patch(`/api/skills/${s.id}`, { enabled: false });
    assert.equal((await say(owner, dm.id, "/refund-replies x")).meta?.skill, undefined);
    await owner.del(`/api/skills/${s.id}`);
    assert.equal((await say(owner, dm.id, "/refund-replies x")).meta?.skill, undefined);
    const old = (await owner.get(`/api/chats/${dm.id}/messages`)).json.messages.find((x: any) => x.id === m.id);
    assert.deepEqual(old.meta.skill, label, "the old message keeps its label");
  } finally {
    await h.close();
  }
});

test("import: a file or a zip, and zips that attack", async () => {
  const h = await startApp();
  try {
    const owner = await setupOwner(h);
    const { c: ben } = await person(h, owner, "Ben", "builder");
    // one .md
    const one = await upload(owner, MD, "SKILL.md");
    assert.equal(one.status, 200);
    assert.deepEqual([one.json.preview.skills[0].name, one.json.preview.skills[0].problem], ["triage", ""]);
    assert.equal((await owner.get("/api/skills")).json.skills.length, 0, "a preview saves nothing");
    assert.equal((await ben.post("/api/skills/import", { previewId: one.json.preview.id, picks: [0] })).status, 409, "a preview belongs to one person");
    const add = await owner.post("/api/skills/import", { previewId: one.json.preview.id, picks: [0] });
    assert.deepEqual([add.json.skills[0].name, add.json.skills[0].source], ["triage", "imported"]);
    assert.equal((await owner.post("/api/skills/import", { previewId: one.json.preview.id, picks: [0] })).status, 409, "and works once");
    // sample passwords in example commands are fine, real ones are not
    for (const [line, ok] of [
      ["qpdf --password=mypassword --decrypt a.pdf b.pdf", true],
      ['open(f, password="your_password")', true],
      ["password = os.environ['PW']", true],
      ["password=$PW", true],
      ["password: <the password>", true],
      ["password=getpass()", true],
      ["qpdf --password=secret123 --decrypt a.pdf b.pdf", true],
      ["see [this part](#6-ask-your-own-ai-surfaces)", true],
      ["key sk-proj-abcdefghij0123456789", false],
      ["password: hunter2222", false],
      ['password="Str0ng!pass"', false],
      ["password: mypassword99x", false],
      ["password=mypassword then password=hunter2222", false],
      ["token ghp_abcdefghijklmnopqrstuvwxyz012345", false],
    ] as const) {
      const p = (await upload(owner, `${MD}\n${line}`, "x.md")).json.preview;
      assert.equal(p.skills[0].problem === "", ok, line);
    }
    // no "when to use it", or a secret: shown, but cannot be added
    for (const [md, re] of [["# Only a title\ntext", /when to use/], [MD + "\npassword: hunter2222", /password or key/]] as const) {
      const p = (await upload(owner, md, "x.md")).json.preview;
      assert.match(p.skills[0].problem, re);
      assert.equal((await owner.post("/api/skills/import", { previewId: p.id, picks: [0] })).status, 400);
    }

    // a zip with two skills, a script, a picture, a link and rubbish
    const good = rawZip([
      { path: "pack/triage/SKILL.md", data: Buffer.from(MD) },
      { path: "pack/triage/scripts/run.sh", data: Buffer.from("#!/bin/sh\necho hi") },
      { path: "pack/triage/logo.png", data: Buffer.from([0x89, 0x50, 0, 1]) },
      { path: "pack/triage/passwd", data: Buffer.from("/etc/passwd"), mode: 0o120777 },
      { path: "pack/triage/.env", data: Buffer.from("A=1") },
      { path: "pack/other/skill.md", data: Buffer.from("---\nname: other\ndescription: Use when.\n---\nx") },
      { path: "__MACOSX/pack/triage/._SKILL.md", data: Buffer.from("x") },
      { path: "README.md", data: Buffer.from("x") },
    ]);
    const z = (await upload(owner, good, "pack.zip")).json.preview;
    assert.deepEqual(z.skills.map((s: any) => s.name), ["other", "triage"]);
    const t = z.skills[1];
    assert.deepEqual([t.files.map((f: any) => f.path), t.scripts], [["scripts/run.sh"], ["scripts/run.sh"]]);
    assert.deepEqual(t.skipped.sort(), [".env (file name not allowed)", "logo.png (not a text file)", "passwd (a link, not a file)"]);
    const added = (await owner.post("/api/skills/import", { previewId: z.id, picks: [1] })).json.skills;
    assert.deepEqual(added.map((s: any) => [s.name, s.hasScripts]), [["triage-2", true]], "a taken name gets a number, and only the chosen one is added");

    // attacks
    const attack = async (zip: Buffer, re: RegExp) => {
      const r = await upload(owner, zip, "a.zip");
      assert.ok(r.status === 400 || r.status === 413, `${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
      assert.match(r.json.error, re);
    };
    const skill = { path: "s/SKILL.md", data: Buffer.from(MD) };
    for (const path of ["../evil.sh", "s/../../evil.sh", "/etc/cron.d/x", "C:/x", "s\\..\\x", "s/./x", "s//x"]) await attack(rawZip([skill, { path }]), /not safe/);
    await attack(rawZip([{ ...skill, mode: 0o120777 }]), /no SKILL\.md/);
    await attack(rawZip([{ ...skill, flags: 1 }]), /password/);
    await attack(rawZip([skill, skill]), /twice/);
    await attack(rawZip(Array.from({ length: 501 }, (_, i) => ({ path: `f${i}` }))), /too many/);
    const zeros = Buffer.alloc(60 * 1024 * 1024);
    await attack(rawZip([{ path: "s/SKILL.md", data: zeros, size: 100 }]), /damaged/); // lies about its size
    await attack(rawZip([{ path: "s/SKILL.md", data: zeros }]), /too large/);
    const bomb = (await upload(owner, rawZip([skill, { path: "s/big.txt", data: zeros }]), "a.zip")).json.preview;
    assert.deepEqual(bomb.skills[0].skipped, ["big.txt (too large)"]);
    const mixed = (await upload(owner, rawZip([skill, { path: "huge/SKILL.md", data: zeros }]), "a.zip")).json.preview;
    assert.deepEqual(mixed.skills.map((x: any) => [x.title, x.problem]), [["huge", "Its SKILL.md is too large."], [bomb.skills[0].title, ""]], "one skill that is too large does not stop the others");
    await attack(good.subarray(0, good.length - 30), /not a zip|damaged/);
    await attack(Buffer.concat([Buffer.from("PK\x03\x04"), Buffer.alloc(100)]), /not a zip/);
    await attack(rawZip([{ path: "README.md" }]), /no SKILL\.md/);
    assert.equal((await upload(owner, Buffer.alloc(6 * 1024 * 1024, 65), "a.md")).status, 413);
    assert.equal((await upload(owner, Buffer.from([1, 0, 2]), "a.md")).status, 400);
    assert.equal((await owner.get("/api/skills")).json.skills.length, 2);
    // our own writer and reader agree, and a changed byte is found
    const w = writeZip([{ path: "a.txt", content: "hello hello hello" }]);
    assert.equal(readZip(w, 5)[0].read(100).toString(), "hello hello hello");
    w[36] ^= 0xff;
    assert.throws(() => readZip(w, 5)[0].read(100), /damaged/);
  } finally {
    await h.close();
  }
});

test("import from GitHub: links people copy, links that trick, redirects and sizes", async () => {
  const place = (l: string) => {
    const g = parseGithubLink(l);
    return [g.owner, g.repo, g.ref, g.folder].join(" ");
  };
  assert.equal(place("https://github.com/acme/skills"), "acme skills HEAD ");
  assert.equal(place(" github.com/acme/skills.git "), "acme skills HEAD ");
  assert.equal(place("https://www.github.com/acme/skills/"), "acme skills HEAD ");
  assert.equal(place("https://github.com/acme/skills/tree/main/a/b%20c"), "acme skills main a/b c");
  assert.equal(place("https://github.com/acme/skills/blob/v1.2/a/SKILL.md?plain=1#x"), "acme skills v1.2 a");
  assert.equal(place("https://raw.githubusercontent.com/acme/skills/refs/heads/main/a/SKILL.md"), "acme skills main a");
  assert.equal(place("https://api.github.com/repos/acme/skills/contents/a?ref=dev"), "acme skills dev a");
  assert.equal(place("https://codeload.github.com/acme/skills/zip/refs/heads/main"), "acme skills main ");
  for (const l of [
    "http://github.com/a/b",
    "https://github.com.evil.com/a/b",
    "https://evil.com/github.com/a/b",
    "https://github.com@evil.com/a/b",
    "https://user:pw@github.com/a/b",
    "https://github.com:8443/a/b",
    "https://gist.github.com/a/b",
    "https://169.254.169.254/latest/meta-data",
    "file:///etc/passwd",
    "https://github.com/a",
    "https://github.com/a/..",
    "https://github.com/a/b/tree/main/a%2Fb",
    "https://github.com/a/b/tree/..%2f..%2fc",
    "https://github.com/a/b/archive/main.zip",
    "https://github.com/a/b/tree/main/%",
    "https://api.github.com/user",
    "https://github.com/a/b/blob/main/README.md",
    "",
  ])
    assert.throws(() => parseGithubLink(l), (e: any) => e.status === 400, l);

  const repo = writeZip([
    { path: "skills-abc/README.md", content: "x" },
    { path: "skills-abc/a/SKILL.md", content: MD },
    { path: "skills-abc/a/scripts/x.py", content: "print(1)" },
    { path: "skills-abc/b/SKILL.md", content: "---\nname: b\ndescription: Use when b.\n---\nb" },
  ]);
  let answer: (url: string) => Response = () => new Response(new Uint8Array(repo));
  const calls: string[] = [];
  const h = await startApp({
    skillsFetch: (async (url: any, init: any) => {
      calls.push(String(url));
      assert.equal(init.redirect, "manual");
      return answer(String(url));
    }) as typeof fetch,
  });
  try {
    const owner = await setupOwner(h);
    const preview = (url: string) => owner.post("/api/skills/import/preview", { url });
    const all = (await preview("https://github.com/acme/skills")).json.preview;
    assert.deepEqual(calls, ["https://codeload.github.com/acme/skills/zip/HEAD"]);
    assert.deepEqual(all.skills.map((s: any) => s.name), ["triage", "b"]);
    const p = (await preview("https://github.com/acme/skills/tree/main/a")).json.preview;
    assert.deepEqual([p.skills.length, p.skills[0].scripts, p.sourceUrl], [1, ["scripts/x.py"], "https://github.com/acme/skills/tree/main/a"]);
    const s = (await owner.post("/api/skills/import", { previewId: p.id, picks: [0] })).json.skills[0];
    assert.deepEqual([s.source, s.sourceUrl], ["imported", "https://github.com/acme/skills/tree/main/a"]);
    assert.match((await preview("https://github.com/acme/skills/tree/main/zzz")).json.error, /no SKILL\.md/);
    assert.equal((await preview("https://evil.com/a/b")).status, 400);

    // redirects: GitHub to GitHub is fine, anywhere else is not followed
    const to = (location: string) => new Response(null, { status: 302, headers: { location } });
    answer = (u) => (u.includes("/HEAD") ? to("/acme/skills/zip/refs/heads/main") : new Response(new Uint8Array(repo)));
    assert.equal((await preview("https://github.com/acme/skills")).status, 200);
    for (const bad of ["http://127.0.0.1:1/x", "http://codeload.github.com/x", "https://github.com.evil.com/x", "//169.254.169.254/x", "https://codeload.github.com:444/x"]) {
      calls.length = 0;
      answer = () => to(bad);
      assert.equal((await preview("https://github.com/acme/skills")).status, 400, bad);
      assert.equal(calls.length, 1, "the bad address is never opened");
    }
    answer = () => to("https://codeload.github.com/again");
    calls.length = 0;
    assert.equal((await preview("https://github.com/acme/skills")).status, 502);
    assert.ok(calls.length <= 4, "no endless redirects");
    // sizes, with and without an honest header; not found; no answer
    answer = () => new Response("x", { headers: { "content-length": String(50 * 1024 * 1024) } });
    assert.equal((await preview("https://github.com/acme/skills")).status, 413);
    answer = () => {
      const chunk = new Uint8Array(1024 * 1024);
      return new Response(new ReadableStream({ pull: (c) => c.enqueue(chunk) }));
    };
    assert.equal((await preview("https://github.com/acme/skills")).status, 413);
    answer = () => new Response("no", { status: 404 });
    assert.match((await preview("https://github.com/acme/secret")).json.error, /Private repositories/);
    answer = () => {
      throw new Error("connect ECONNREFUSED 10.0.0.1");
    };
    const down = await preview("https://github.com/acme/skills");
    assert.equal(down.status, 502);
    assert.doesNotMatch(down.json.error, /10\.0\.0\.1/);
  } finally {
    await h.close();
  }
});

test("agent files carry the skills, and never change how other agents work", async () => {
  const h = await startApp();
  const h2 = await startApp();
  try {
    const owner = await setupOwner(h);
    const nora = await mockAgent(owner, "nora");
    const theo = await mockAgent(owner, "theo");
    await owner.post("/api/skills", { ...REFUND, files: [{ path: "a.txt", content: "A" }] });
    await owner.post("/api/skills", { ...REFUND, name: "theo-only", access: "chosen", agentIds: [theo.id] });
    await owner.post("/api/skills", { ...REFUND, name: "clash", body: "from outside" });
    const file = (await owner.get(`/api/agents/${nora.id}/export`)).json;
    assert.deepEqual(file.librarySkills.map((s: any) => s.name).sort(), ["clash", "refund-replies"]);

    const other = await setupOwner(h2);
    await other.post("/api/skills", { ...REFUND, name: "clash", body: "ours" });
    const bad = { name: "evil", title: "Evil", description: "Use when", body: "x", files: [{ path: "../../x", content: "x" }] };
    const imp = await other.post("/api/agents/import-file", { ...file, librarySkills: [...file.librarySkills, bad, null, 5] });
    assert.equal(imp.status, 200, JSON.stringify(imp.json));
    assert.equal(imp.json.summary.skills, 1);
    assert.ok(imp.json.summary.warnings.some((w: string) => /"clash"/.test(w)));
    assert.ok(imp.json.summary.warnings.some((w: string) => /Evil: The file name/.test(w)));
    const list = (await other.get("/api/skills")).json.skills;
    assert.deepEqual(list.map((s: any) => s.name).sort(), ["clash", "refund-replies"]);
    const s = list.find((x: any) => x.name === "refund-replies");
    assert.deepEqual([s.access, s.agentIds, s.source], ["chosen", [imp.json.agent.id], "imported"]);
    // the same file again: the second agent joins the skill that is already there
    const imp2 = await other.post("/api/agents/import-file", file);
    assert.deepEqual((await other.get(`/api/skills/${s.id}`)).json.skill.agentIds, [imp.json.agent.id, imp2.json.agent.id]);
    // a file from an older version has no such part
    delete file.librarySkills;
    assert.equal((await other.post("/api/agents/import-file", file)).status, 200);
  } finally {
    await h.close();
    await h2.close();
  }
});

test("an old database gets the new tables, and the workspace export holds the skills", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cc-skillmig-"));
  try {
    const path = join(dir, "old.db");
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE agent_sessions (agent_id TEXT NOT NULL, scope TEXT NOT NULL, engine_session_id TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (agent_id, scope));
      INSERT INTO agent_sessions VALUES('a_1', 'c_1', 'ses_1', 1);`);
    old.close();
    for (let i = 0; i < 2; i++) {
      const db = openDb(path);
      assert.equal((db.prepare("SELECT skills_seen FROM agent_sessions").get() as any).skills_seen, "");
      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM skills").get() as any).n, 0);
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const h = await startApp();
  const out = mkdtempSync(join(tmpdir(), "cc-skillexp-"));
  try {
    const owner = await setupOwner(h);
    // a session from before the update hears about the skills in its next turn
    const nora = await mockAgent(owner, "nora");
    const dm = await dmWith(owner, nora.id);
    await ask(owner, dm.id, nora.id, "hi");
    await owner.post("/api/skills", REFUND);
    h.app.db.prepare("UPDATE agent_sessions SET skills_seen = ''").run();
    await ask(owner, dm.id, nora.id, "hi");
    assert.match(prompts.at(-1)!, /Skills of this team:\n- refund-replies/);

    const { exportWorkspace } = await import("../server/src/hosting.ts");
    const x = await exportWorkspace(h.app);
    writeFileSync(join(out, "x.tgz"), Buffer.from(await new Response(x.stream as any).arrayBuffer()));
    x.cleanup();
    mkdirSync(join(out, "x"));
    execFileSync("tar", ["-xzf", join(out, "x.tgz"), "-C", join(out, "x")]);
    const tables = JSON.parse(readFileSync(join(out, "x/circlechat-export/workspace.json"), "utf8")).tables;
    assert.equal(tables.skills[0].name, "refund-replies");
    assert.equal(tables.skill_versions.length, 1);
    assert.ok(existsSync(join(out, "x/circlechat-export/circlechat.db")));
  } finally {
    rmSync(out, { recursive: true, force: true });
    await h.close();
  }
});
