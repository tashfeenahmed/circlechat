// SPDX-License-Identifier: AGPL-3.0-only
// Integration tests for agent templates, instruction history, file export/import, and chat_search.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp, setupOwner, mockAgent, agentReply, Client, type Harness } from "./helpers.ts";
import { AGENT_TEMPLATES, isKnownAppId } from "../server/src/templates.ts";
import { agentDirs } from "../server/src/agents/engines.ts";

const VALID_STYLES = new Set(["classic", "twin", "curly", "spring", "heart", "leafy", "bulb", "trio", "stubby", "halo", "nightlight", "huggy", "feelers"]);
const VALID_COLOURS = new Set(["coral", "peach", "butter", "mint", "green", "sky", "lilac", "pink", "cloud", "midnight"]);
const MODEL_BRANDS = /\b(claude|gpt-?\d|chatgpt|openai|anthropic|gemini|llama|qwen|deepseek|mistral|sonnet|opus|haiku)\b/i;

let h: Harness;
let owner: Client;
let member: Client;

before(async () => {
  h = await startApp({ approvalTtlMs: 20_000 });
  owner = await setupOwner(h);
  const inv = await owner.post("/api/users", { email: "member@lumen.test", name: "Sam", password: "member-password-1", role: "member" });
  assert.equal(inv.status, 200);
  member = new Client(h.url);
  assert.equal((await member.post("/api/login", { email: "member@lumen.test", password: "member-password-1" })).status, 200);
});

after(async () => {
  await h.close();
});

test("agent templates: route shape, constraints, permissions and creating from every template", async () => {
  // unauthenticated refused
  assert.equal((await new Client(h.url).get("/api/agent-templates")).status, 401);
  // any signed-in user can read templates
  const mr = await member.get("/api/agent-templates");
  assert.equal(mr.status, 200);
  const r = await owner.get("/api/agent-templates");
  assert.equal(r.status, 200);
  const list = r.json.templates as any[];
  assert.equal(list.length, 6);
  assert.deepEqual(
    list.map((t) => t.id),
    ["morning-briefing", "inbox-triage", "pr-reviewer", "weekly-digest", "support-triage", "research-assistant"],
  );

  const styles = new Set<string>();
  const colours = new Set<string>();
  for (const t of list) {
    assert.ok(typeof t.id === "string" && t.id.length > 0);
    assert.ok(typeof t.title === "string" && t.title.length > 0);
    assert.ok(typeof t.name === "string" && t.name.length > 0);
    assert.ok(typeof t.roleTitle === "string" && t.roleTitle.length > 0);
    assert.ok(typeof t.description === "string" && t.description.length > 0);
    assert.ok(["ask", "act", "auto"].includes(t.autonomy));
    assert.equal(t.engine, undefined, "templates must not set engine");
    assert.equal(t.model, undefined, "templates must not set model");
    assert.ok(VALID_STYLES.has(t.style), `valid style ${t.style}`);
    assert.ok(VALID_COLOURS.has(t.colour), `valid colour ${t.colour}`);
    styles.add(t.style);
    colours.add(t.colour);

    const words = t.instructions.trim().split(/\s+/).length;
    assert.ok(words >= 150 && words <= 300, `${t.id} instructions should be 150-300 words, got ${words}`);
    assert.ok(t.instructions.length <= 20000);
    assert.ok(!/[—–]/.test(t.instructions + t.description + t.title), `${t.id} has no em/en dashes`);
    assert.ok(!MODEL_BRANDS.test(t.instructions), `${t.id} has no model product names`);

    assert.ok(Array.isArray(t.apps) && t.apps.length > 0);
    for (const appId of t.apps) assert.ok(isKnownAppId(appId), `${t.id} app ${appId} exists in catalog`);

    assert.ok(Array.isArray(t.tryAsking) && t.tryAsking.length === 3);
    for (const line of t.tryAsking) assert.ok(typeof line === "string" && line.length > 5 && !/[—–]/.test(line));
    assert.ok(typeof t.scheduleHint === "string" && t.scheduleHint.length > 0);
  }
  assert.equal(styles.size, AGENT_TEMPLATES.length, "every template uses a different style");
  assert.equal(colours.size, AGENT_TEMPLATES.length, "every template uses a different colour");

  // unknown template id is rejected
  const bad = await owner.post("/api/agents", { name: "Bad", handle: "badtpl", engine: "mock", sandbox: "local", templateId: "does-not-exist" });
  assert.equal(bad.status, 400);

  // creating an agent from every template works and keeps templateId
  for (const t of list) {
    const cr = await owner.post("/api/agents", {
      name: t.name,
      handle: `tpl_${t.id.replace(/-/g, "_")}`,
      roleTitle: t.roleTitle,
      style: t.style,
      colour: t.colour,
      autonomy: t.autonomy,
      instructions: t.instructions,
      templateId: t.id,
      engine: "mock",
      sandbox: "local",
    });
    assert.equal(cr.status, 200, JSON.stringify(cr.json));
    assert.equal(cr.json.agent.templateId, t.id);
    assert.equal(cr.json.agent.instructions, t.instructions);
    assert.equal(cr.json.agent.style, t.style);
    assert.equal(cr.json.agent.colour, t.colour);
    assert.equal(cr.json.agent.autonomy, t.autonomy);
  }
});

test("instruction history: records changes, restores, caps at 50, checks roles, archive keeps and delete cascades, included in export", async () => {
  const a = await mockAgent(owner, "histbot", { instructions: "Version one: short rules.\nLine two." });
  const other = await mockAgent(owner, "otherhist", { instructions: "Other instructions" });

  // No history initially
  assert.deepEqual((await owner.get(`/api/agents/${a.id}/instructions/history`)).json.versions, []);

  // Unchanged save does NOT create a version
  assert.equal((await owner.patch(`/api/agents/${a.id}`, { instructions: "Version one: short rules.\nLine two." })).status, 200);
  assert.equal((await owner.patch(`/api/agents/${a.id}`, { roleTitle: "Editor" })).status, 200);
  assert.equal((await owner.get(`/api/agents/${a.id}/instructions/history`)).json.versions.length, 0);

  // First edit saves Version one
  const longV2 = "Version two: " + "x".repeat(250);
  assert.equal((await owner.patch(`/api/agents/${a.id}`, { instructions: longV2 })).status, 200);
  // Second edit saves Version two
  assert.equal((await owner.patch(`/api/agents/${a.id}`, { instructions: "Version three: final draft." })).status, 200);

  const hist = (await owner.get(`/api/agents/${a.id}/instructions/history`)).json.versions as any[];
  assert.equal(hist.length, 2);
  // Newest first
  assert.equal(hist[0].length, longV2.length);
  assert.equal(hist[0].preview.length, 200);
  assert.equal(hist[0].savedByName, "Tash");
  assert.equal(hist[1].preview, "Version one: short rules.\nLine two.");

  // Full text route
  const full = await owner.get(`/api/agents/${a.id}/instructions/history/${hist[0].id}`);
  assert.equal(full.status, 200);
  assert.equal(full.json.version.instructions, longV2);

  // Version belonging to another agent gets 404
  assert.equal((await owner.get(`/api/agents/${other.id}/instructions/history/${hist[0].id}`)).status, 404);
  assert.equal((await owner.post(`/api/agents/${other.id}/instructions/history/${hist[0].id}/restore`)).status, 404);

  // Member role is refused on all history routes
  assert.equal((await member.get(`/api/agents/${a.id}/instructions/history`)).status, 403);
  assert.equal((await member.get(`/api/agents/${a.id}/instructions/history/${hist[0].id}`)).status, 403);
  assert.equal((await member.post(`/api/agents/${a.id}/instructions/history/${hist[0].id}/restore`)).status, 403);

  // Restore Version one: sets instructions and saves Version three as a new version
  const res = await owner.post(`/api/agents/${a.id}/instructions/history/${hist[1].id}/restore`);
  assert.equal(res.status, 200);
  assert.equal(res.json.agent.instructions, "Version one: short rules.\nLine two.");
  const afterRestore = (await owner.get(`/api/agents/${a.id}/instructions/history`)).json.versions as any[];
  assert.equal(afterRestore.length, 3);
  assert.equal(afterRestore[0].preview, "Version three: final draft.");

  // Cap at newest 50 versions
  for (let i = 1; i <= 55; i++) {
    assert.equal((await owner.patch(`/api/agents/${a.id}`, { instructions: `Iteration ${i}` })).status, 200);
  }
  const capped = (await owner.get(`/api/agents/${a.id}/instructions/history`)).json.versions as any[];
  assert.equal(capped.length, 50);
  assert.equal(capped[0].preview, "Iteration 54");
  assert.equal(capped[49].preview, "Iteration 5");

  // Workspace export includes agent_instruction_versions
  const expRes = await fetch(h.url + "/api/workspace/export", { headers: { cookie: owner.cookie } });
  assert.equal(expRes.status, 200);
  const tarBuf = Buffer.from(await expRes.arrayBuffer());
  const tmp = mkdtempSync(join(tmpdir(), "cc-hist-exp-"));
  try {
    const tarPath = join(tmp, "export.tar.gz");
    writeFileSync(tarPath, tarBuf);
    const jsonText = execFileSync("tar", ["-xOzf", tarPath, "circlechat-export/workspace.json"], { encoding: "utf8" });
    const parsed = JSON.parse(jsonText);
    assert.ok(Array.isArray(parsed.tables.agent_instruction_versions));
    assert.equal(parsed.tables.agent_instruction_versions.filter((v: any) => v.agent_id === a.id).length, 50);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // Archive keeps versions; deleting agent row removes them
  assert.equal((await owner.del(`/api/agents/${a.id}`)).status, 200);
  const afterArchive = (h.app.db.prepare("SELECT COUNT(*) AS n FROM agent_instruction_versions WHERE agent_id = ?").get(a.id) as any).n;
  assert.equal(afterArchive, 50, "archiving keeps instruction versions");
  h.app.db.prepare("DELETE FROM agents WHERE id = ?").run(a.id);
  const afterDelete = (h.app.db.prepare("SELECT COUNT(*) AS n FROM agent_instruction_versions WHERE agent_id = ?").get(a.id) as any).n;
  assert.equal(afterDelete, 0, "deleting agent row cascades to instruction versions");
});

test("agent file export and import: round trip, secret stripping, symlink safety, handle clash, hostile input, roles", async () => {
  const secretToken = "ghp_" + "a".repeat(36);
  const src = await mockAgent(owner, "exportbot", {
    name: "Export Bot",
    roleTitle: "Release Helper",
    style: "trio",
    colour: "mint",
    autonomy: "ask",
    budgetCents: 2500,
    templateId: "pr-reviewer",
    instructions: `Always check tests.\nLeaked token: ${secretToken}\nBe polite.`,
  });

  // Add agent memory, forgotten agent memory, team memory, chat memory
  const chat = (await owner.post("/api/chats", { dmAgent: src.id })).json.chat;
  await owner.post("/api/memories", { scope: "agent", scopeId: src.id, text: "Agent note: keep diffs tiny" });
  const forgotten = (await owner.post("/api/memories", { scope: "agent", scopeId: src.id, text: "Forgotten note" })).json.memory;
  await owner.patch(`/api/memories/${forgotten.id}`, { forget: true });
  await owner.post("/api/memories", { scope: "team", text: "Team note should not export" });
  await owner.post("/api/memories", { scope: "chat", scopeId: chat.id, text: "Chat note should not export" });

  // Add skill files, a .env file, and a symlink pointing outside agent home
  const { home } = agentDirs(h.app.cfg.dataDir, src.id);
  mkdirSync(join(home, ".hermes", "skills", "triage"), { recursive: true });
  writeFileSync(join(home, ".hermes", "skills", "triage", "SKILL.md"), `# Triage\nCheck issues.\npassword: supersecret123\nReport bugs.`);
  writeFileSync(join(home, ".hermes", "skills", "triage", ".env"), "SECRET=nope");
  const outsideFile = join(h.dir, "outside-secret.txt");
  writeFileSync(outsideFile, "TOP SECRET HOST FILE");
  symlinkSync(outsideFile, join(home, ".hermes", "skills", "triage", "escape.md"));

  // Member is refused export
  assert.equal((await member.get(`/api/agents/${src.id}/export`)).status, 403);

  // Export as owner
  const expRes = await fetch(`${h.url}/api/agents/${src.id}/export`, { headers: { cookie: owner.cookie } });
  assert.equal(expRes.status, 200);
  assert.match(expRes.headers.get("content-disposition") ?? "", /exportbot\.circlechat-agent\.json/);
  assert.equal(expRes.headers.get("x-circlechat-skipped"), "2");
  const exported = await expRes.json();
  assert.equal(exported.format, "circlechat-agent");
  assert.equal(exported.version, 1);
  assert.equal(exported.skipped, 2);
  assert.equal(exported.agent.name, "Export Bot");
  assert.equal(exported.agent.handle, "exportbot");
  assert.equal(exported.agent.templateId, "pr-reviewer");
  assert.equal(exported.agent.budgetCents, undefined, "budget must not be exported");
  assert.equal(exported.agent.instructions, "Always check tests.\nBe polite.");
  assert.ok(!JSON.stringify(exported).includes(secretToken), "secret token stripped");
  assert.ok(!JSON.stringify(exported).includes("supersecret123"), "skill password stripped");
  assert.ok(!JSON.stringify(exported).includes("TOP SECRET HOST FILE"), "symlink outside home not followed");
  assert.ok(!JSON.stringify(exported).includes("SECRET=nope"), ".env skipped");
  assert.equal(exported.memories.length, 1);
  assert.equal(exported.memories[0].text, "Agent note: keep diffs tiny");
  assert.equal(exported.skills.length, 1);
  assert.equal(exported.skills[0].path, "triage/SKILL.md");
  assert.equal(exported.skills[0].content, "# Triage\nCheck issues.\nReport bugs.");

  // Member is refused import-file
  assert.equal((await member.post("/api/agents/import-file", exported)).status, 403);

  // Round-trip import with handle clash -> gets exportbot2 + warning
  const imp = await owner.post("/api/agents/import-file", exported);
  assert.equal(imp.status, 200, JSON.stringify(imp.json));
  assert.equal(imp.json.agent.handle, "exportbot2");
  assert.equal(imp.json.agent.instructions, exported.agent.instructions);
  assert.equal(imp.json.agent.templateId, "pr-reviewer");
  assert.equal(imp.json.summary.memories, 1);
  assert.equal(imp.json.summary.skills, 1);
  assert.equal(imp.json.summary.skipped, 0);
  assert.ok(imp.json.summary.warnings.some((w: string) => /@exportbot2/.test(w)), "handle clash warning");

  // Verify memories and skill files landed on disk for the imported agent
  const impDetail = (await owner.get(`/api/agents/${imp.json.agent.id}`)).json;
  assert.ok(impDetail.memories.some((m: any) => m.scope === "agent" && m.text === "Agent note: keep diffs tiny"));
  const impHome = agentDirs(h.app.cfg.dataDir, imp.json.agent.id).home;
  assert.equal(readFileSync(join(impHome, ".hermes", "skills", "triage", "SKILL.md"), "utf8"), "# Triage\nCheck issues.\nReport bugs.");
  assert.equal(readFileSync(join(impHome, "work", "skills", "triage", "SKILL.md"), "utf8"), "# Triage\nCheck issues.\nReport bugs.");

  // Unknown version, bad format, invalid fields -> 400
  assert.equal((await owner.post("/api/agents/import-file", { ...exported, version: 2 })).status, 400);
  assert.equal((await owner.post("/api/agents/import-file", { ...exported, format: "other" })).status, 400);
  assert.equal((await owner.post("/api/agents/import-file", { ...exported, agent: { ...exported.agent, engine: "nope" } })).status, 400);

  // Hostile skill paths must be refused with 400
  for (const badPath of ["../escape.txt", "/etc/passwd", "a/../../b.md", "triage/.env", "a\\b.md", ""]) {
    const r = await owner.post("/api/agents/import-file", { ...exported, skills: [{ path: badPath, content: "hi" }] });
    assert.equal(r.status, 400, `hostile path ${JSON.stringify(badPath)} must be refused`);
  }

  // Oversized skill file (> 100 kB) refused
  const bigSkill = await owner.post("/api/agents/import-file", { ...exported, skills: [{ path: "big/SKILL.md", content: "a".repeat(101 * 1024) }] });
  assert.equal(bigSkill.status, 400);

  // Oversized body (> 5 MB) refused
  const hugeRes = await fetch(`${h.url}/api/agents/import-file`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: owner.cookie },
    body: JSON.stringify({ ...exported, pad: "x".repeat(5 * 1024 * 1024 + 100) }),
  });
  assert.equal(hugeRes.status, 400);
});

test("chat_search tool: membership isolation, multi-word, LIKE escaping, kinds, filters, chat_history around, Watch activity", async () => {
  const searcher = await mockAgent(owner, "finder", { name: "Finder" });
  const otherAgent = await mockAgent(owner, "otherbot", { name: "Other" });

  // Chat A and Chat B include finder; Secret Chat does NOT include finder
  const chatA = (await owner.post("/api/chats", { name: "Pricing Talk", agents: [searcher.id] })).json.chat;
  const chatB = (await owner.post("/api/chats", { name: "Launch Notes", agents: [searcher.id] })).json.chat;
  const secretChat = (await owner.post("/api/chats", { name: "Board Confidential", agents: [otherAgent.id] })).json.chat;

  const baseTs = Date.UTC(2026, 10, 10, 10, 0, 0);
  const putMsg = (chatId: string, kind: string, body: string, ts: number, authorType: "user" | "agent" | "system" = "user", authorId?: string) => {
    const mid = `m_srch_${Math.random().toString(36).slice(2, 10)}`;
    const ownerRow = h.app.db.prepare("SELECT id FROM users ORDER BY created_at LIMIT 1").get() as any;
    h.app.db
      .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?,?,?, '{}', ?)")
      .run(mid, chatId, authorType, authorId ?? (authorType === "user" ? ownerRow.id : ""), kind, body, ts);
    return mid;
  };

  putMsg(chatA.id, "text", "Earlier message before pricing discussion.", baseTs - 60_000);
  const pricingId = putMsg(chatA.id, "text", "We decided on pricing: Hosted is 29 euros and Hosted Plus is 79 with 100% uptime target.", baseTs);
  putMsg(chatA.id, "text", "Follow-up message right after pricing decision.", baseTs + 60_000);
  putMsg(chatA.id, "text", "Unrelated discount 1000 percent should not match literal 100%.", baseTs + 120_000);
  putMsg(chatA.id, "plan", "Pricing rollout plan for November", baseTs + 180_000, "agent", searcher.id);
  putMsg(chatA.id, "handoff", "Finder asked Other: double check pricing copy", baseTs + 240_000, "system", "");
  putMsg(chatA.id, "approval", "Finder wants to use pricing_secret_approval", baseTs + 300_000, "system", "");
  putMsg(chatA.id, "memory", "Pricing memory card should not appear in chat_search", baseTs + 360_000, "system", "");
  putMsg(chatB.id, "text", "Cross-chat note about pricing tiers in Launch Notes.", baseTs + 420_000);
  const secretMsgId = putMsg(secretChat.id, "text", "SECRET BOARD PRICING: acquisition price is 99M.", baseTs + 480_000);

  // 1. Default scope "this" searches only current chat, includes text/plan/handoff, excludes approval & memory
  const ask1 = (await owner.post(`/api/chats/${chatA.id}/messages`, { body: '!tool chat_search {"query":"pricing"}' })).json.message;
  const r1 = await agentReply(owner, chatA.id, searcher.id, ask1.ts);
  assert.match(r1.body, /Hosted is 29 euros/);
  assert.match(r1.body, /Pricing rollout plan/);
  assert.match(r1.body, /double check pricing copy/);
  assert.ok(!r1.body.includes("pricing_secret_approval"), "never returns approval cards");
  assert.ok(!r1.body.includes("Pricing memory card"), "never returns memory cards");
  assert.ok(!r1.body.includes("Cross-chat note"), "scope this stays in current chat");
  assert.ok(!r1.body.includes("SECRET BOARD PRICING"), "never leaks non-member chat");

  // 2. Scope "mine" finds across chats the agent IS a member of, NEVER a non-member chat
  const ask2 = (await owner.post(`/api/chats/${chatA.id}/messages`, { body: '!tool chat_search {"query":"pricing","scope":"mine"}' })).json.message;
  const r2 = await agentReply(owner, chatA.id, searcher.id, ask2.ts);
  assert.match(r2.body, /Cross-chat note about pricing tiers/);
  assert.match(r2.body, /Hosted is 29 euros/);
  assert.ok(!r2.body.includes("SECRET BOARD PRICING"), "scope mine must never leak non-member chat");

  // 3. Direct search for words ONLY in secretChat returns 0 hits (and never leaks secretChat)
  const ask3 = (await owner.post(`/api/chats/${chatA.id}/messages`, { body: '!tool chat_search {"query":"acquisition 99M","scope":"mine","to":"2026-11-11"}' })).json.message;
  const r3 = await agentReply(owner, chatA.id, searcher.id, ask3.ts);
  assert.match(r3.body, /Found 0 messages/);
  assert.ok(!r3.body.includes("SECRET BOARD PRICING"));

  // Also verify via direct gateway call with ctx.chatId pointing at a chat the agent is NOT a member of
  const directNotMember = await h.app.gateway.call(
    "chat_search",
    { query: "acquisition 99M", scope: "this" },
    { agent: h.app.svc.agent(searcher.id)!, chatId: secretChat.id, requester: { type: "user", id: "u_test" } },
  );
  assert.equal(directNotMember.isError, false);
  assert.match(directNotMember.text, /Found 0 messages/);
  assert.ok(!directNotMember.text.includes("SECRET BOARD PRICING"), "even with non-member ctx.chatId, returns nothing");

  // 4. Multi-word AND + literal LIKE escaping of %
  const ask4 = (await owner.post(`/api/chats/${chatA.id}/messages`, { body: '!tool chat_search {"query":"100% uptime","to":"2026-11-11"}' })).json.message;
  const r4 = await agentReply(owner, chatA.id, searcher.id, ask4.ts);
  assert.match(r4.body, /Found 1 message/);
  assert.match(r4.body, /100% uptime target/);
  assert.ok(!r4.body.includes("1000 percent"), "% must be escaped, not a wildcard");

  // 5. Author and date range filters
  const ask5 = (await owner.post(`/api/chats/${chatA.id}/messages`, { body: '!tool chat_search {"query":"pricing","author":"finder","from":"2026-11-10","to":"2026-11-10"}' })).json.message;
  const r5 = await agentReply(owner, chatA.id, searcher.id, ask5.ts);
  assert.match(r5.body, /Pricing rollout plan/);
  assert.ok(!r5.body.includes("Hosted is 29 euros"), "filtered to author finder only");

  // 6. chat_history(around) works for member chat, refuses non-member chat message id
  const ask6 = (await owner.post(`/api/chats/${chatA.id}/messages`, { body: `!tool chat_history {"around":"${pricingId}","limit":3}` })).json.message;
  const r6 = await agentReply(owner, chatA.id, searcher.id, ask6.ts);
  assert.match(r6.body, /Earlier message before pricing/);
  assert.match(r6.body, /Hosted is 29 euros/);
  assert.match(r6.body, /Follow-up message right after/);

  const ask7 = (await owner.post(`/api/chats/${chatA.id}/messages`, { body: `!tool chat_history {"around":"${secretMsgId}","limit":3}` })).json.message;
  const r7 = await agentReply(owner, chatA.id, searcher.id, ask7.ts);
  assert.match(r7.body, /\(message not found\)/);
  assert.ok(!r7.body.includes("SECRET BOARD PRICING"), "chat_history around must never leak non-member chat");

  // 7. Bad input: empty query returns ERROR
  const ask8 = (await owner.post(`/api/chats/${chatA.id}/messages`, { body: '!tool chat_search {"query":"   "}' })).json.message;
  const r8 = await agentReply(owner, chatA.id, searcher.id, ask8.ts);
  assert.match(r8.body, /ERROR:.*query is required/);

  // 8. Tool log and Watch activity recorded cleanly
  const toolCalls = (await owner.get(`/api/toollog?agent=${searcher.id}`)).json.calls;
  assert.ok(toolCalls.some((x: any) => x.tool === "chat_search" && x.status === "ok"), "chat_search logged in tool log");
  const act = (await owner.get(`/api/agents/${searcher.id}/activity`)).json.activity;
  assert.ok(
    act.some((e: any) => e.kind === "tool" && /chat_search "pricing"/.test(e.text) && /hits?/.test(e.text)),
    "Watch activity shows readable query and hit count",
  );
});
