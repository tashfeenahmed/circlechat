// SPDX-License-Identifier: AGPL-3.0-only
// Unit and integration tests for Pages: chart validation, section replace, visibility,
// conflicts, versions, limits, comments & mention wake-up, agent tools, sharing, and public files.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import WebSocket from "ws";
import { startApp, setupOwner, mockAgent, agentReply, waitFor, Client, type Harness } from "./helpers.ts";
import { REPO_ROOT } from "../server/src/agents/engines.ts";
import { replaceMarkdownSection, extractPageFileIds, normalizePageIcon, MAX_PAGE_VERSIONS, MAX_PAGES_PER_WORKSPACE, VERSION_COALESCE_MS } from "../server/src/pages.ts";
import { parseChartSpec, parseCallout, niceTicks, formatChartValue, MAX_CHART_SERIES, MAX_CHART_POINTS } from "../web/src/ui/chartData.ts";
import {
  parsePageMarkdown,
  serializePageMarkdown,
  isMarkdownSemanticallyEqual,
  isSafeLinkHref,
} from "../web/src/ui/pageMarkdown.ts";
import { splitMarkdownBlocks, threeWayMergeBlocks, threeWayMergePage } from "../web/src/ui/pageMerge.ts";

// ---------------------------------------------------------------- unit tests

test("chart JSON validation: valid specs, formatting, callouts and strict caps", () => {
  const bar = parseChartSpec(
    JSON.stringify({
      type: "bar",
      title: "Weekly sales",
      x: ["Mon", "Tue", "Wed"],
      series: [{ name: "Revenue", data: [120, 180, 210] }],
      unit: "$",
    }),
  );
  assert.equal(bar.ok, true);
  if (bar.ok && bar.spec.type === "bar") {
    assert.equal(bar.spec.title, "Weekly sales");
    assert.equal(bar.spec.unit, "$");
    assert.deepEqual(bar.spec.series[0].data, [120, 180, 210]);
  }

  const line = parseChartSpec(
    JSON.stringify({
      type: "line",
      x: ["W1", "W2"],
      series: [
        { name: "Organic", data: [10, 20] },
        { name: "Paid", data: [5, 15] },
      ],
    }),
  );
  assert.equal(line.ok, true);

  const area = parseChartSpec(JSON.stringify({ type: "area", x: ["A", "B"], series: [{ name: "Users", data: [1, 3] }], stacked: true }));
  assert.equal(area.ok, true);

  const pie = parseChartSpec(JSON.stringify({ type: "pie", x: ["Self-host", "Cloud"], series: [{ name: "Share", data: [60, 40] }] }));
  assert.equal(pie.ok, true);

  const stat = parseChartSpec(
    JSON.stringify({
      type: "stat",
      items: [
        { label: "MRR", value: "$18.4k", delta: "+12%", trend: "up" },
        { label: "Churn", value: 1.2, delta: "-0.3%", trend: "down" },
        { label: "NPS", value: "64", trend: "flat" },
      ],
    }),
  );
  assert.equal(stat.ok, true);

  // Bad JSON & schema errors
  assert.equal(parseChartSpec("").ok, false);
  assert.equal(parseChartSpec("{not json").ok, false);
  assert.equal(parseChartSpec("[]").ok, false);
  assert.equal(parseChartSpec(JSON.stringify({ type: "radar", x: ["A"], series: [{ name: "S", data: [1] }] })).ok, false);
  assert.equal(parseChartSpec(JSON.stringify({ type: "bar", x: [], series: [{ name: "S", data: [] }] })).ok, false);
  assert.equal(parseChartSpec(JSON.stringify({ type: "bar", x: ["A", "B"], series: [{ name: "S", data: [1] }] })).ok, false);
  assert.equal(parseChartSpec(JSON.stringify({ type: "bar", x: ["A"], series: [{ name: "S", data: ["1"] }] })).ok, false);
  assert.equal(parseChartSpec(JSON.stringify({ type: "pie", x: ["A", "B"], series: [{ name: "S", data: [-5, 10] }] })).ok, false);
  assert.equal(parseChartSpec(JSON.stringify({ type: "pie", x: ["A", "B"], series: [{ name: "S", data: [0, 0] }] })).ok, false);
  assert.equal(parseChartSpec(JSON.stringify({ type: "stat", items: [] })).ok, false);
  assert.equal(parseChartSpec(JSON.stringify({ type: "stat", items: [{ label: "A", value: "1", trend: "sideways" }] })).ok, false);

  // Caps: max 12 series, max 200 points
  const tooManySeries = Array.from({ length: MAX_CHART_SERIES + 1 }, (_, i) => ({ name: `S${i}`, data: [1] }));
  const rSeries = parseChartSpec(JSON.stringify({ type: "line", x: ["A"], series: tooManySeries }));
  assert.equal(rSeries.ok, false);
  if (!rSeries.ok) assert.match(rSeries.reason, /Too many series/);

  const tooManyPoints = Array.from({ length: MAX_CHART_POINTS + 1 }, (_, i) => `P${i}`);
  const rPoints = parseChartSpec(JSON.stringify({ type: "line", x: tooManyPoints, series: [{ name: "S", data: tooManyPoints.map((_, i) => i) }] }));
  assert.equal(rPoints.ok, false);
  if (!rPoints.ok) assert.match(rPoints.reason, /Too many data points/);

  // Exact cap passes
  const maxPoints = Array.from({ length: MAX_CHART_POINTS }, (_, i) => `P${i}`);
  const maxSeries = Array.from({ length: MAX_CHART_SERIES }, (_, i) => ({ name: `S${i}`, data: maxPoints.map((_, j) => j) }));
  assert.equal(parseChartSpec(JSON.stringify({ type: "line", x: maxPoints, series: maxSeries })).ok, true);

  // Formatting & ticks
  assert.equal(formatChartValue(1250, "$"), "$1,250");
  assert.equal(formatChartValue(-42, "$"), "-$42");
  assert.equal(formatChartValue(14.5, "%"), "14.5%");
  assert.equal(formatChartValue(250, "ms"), "250 ms");
  const ticks = niceTicks(0, 93, 5);
  assert.equal(ticks[0], 0);
  assert.ok(ticks[ticks.length - 1] >= 93);
  assert.ok(ticks.length >= 3 && ticks.length <= 8);

  // Callout parser
  assert.deepEqual(parseCallout("good All checks passed."), { tone: "good", body: "All checks passed." });
  assert.deepEqual(parseCallout("WARN\nCheck the numbers."), { tone: "warn", body: "Check the numbers." });
  assert.deepEqual(parseCallout("Plain note without keyword"), { tone: "info", body: "Plain note without keyword" });
});

test("replaceMarkdownSection handles nested headings, fenced code, missing and duplicate headings", () => {
  const doc = [
    "# Launch Plan",
    "",
    "Intro text.",
    "",
    "## Metrics",
    "",
    "Old metric line.",
    "",
    "### Breakdown",
    "",
    "Old sub-section.",
    "",
    "```md",
    "## Metrics",
    "not a real heading",
    "```",
    "",
    "## Timeline",
    "",
    "Ships Tuesday.",
  ].join("\n");

  // Replaces Metrics AND its nested ### Breakdown, stops before ## Timeline, ignores ## Metrics inside code fence
  const r1 = replaceMarkdownSection(doc, "Metrics", "New metrics summary.");
  assert.ok(r1.includes("## Metrics\n\nNew metrics summary.\n\n## Timeline"));
  assert.ok(!r1.includes("Old metric line"));
  assert.ok(!r1.includes("Old sub-section"));
  assert.ok(r1.includes("Ships Tuesday."));

  // Replacement starting with its own heading does not duplicate the heading
  const r2 = replaceMarkdownSection(doc, "## Timeline", "## Timeline\nShips Wednesday.");
  assert.equal(r2.match(/## Timeline/g)?.length, 1);
  assert.ok(r2.includes("Ships Wednesday."));

  // Missing heading throws clear error
  assert.throws(() => replaceMarkdownSection(doc, "Budget", "text"), /not found/i);

  // Duplicate heading throws clear error
  const dup = "# A\n\n## Notes\nOne\n\n## Notes\nTwo";
  assert.throws(() => replaceMarkdownSection(dup, "Notes", "Three"), /appears 2 times/i);

  // Helpers: icon & file extraction
  assert.equal(normalizePageIcon("📊🚀"), "📊");
  assert.equal(normalizePageIcon("<script>"), "s");
  assert.equal(normalizePageIcon("   "), "");
  const fids = extractPageFileIds("Hi ![a](/api/files/f_abc123)\n`![b](/api/files/f_inline)`\n```\n![c](/api/files/f_fence)\n```\n![d](/api/files/f_xyz)");
  assert.deepEqual([...fids].sort(), ["f_abc123", "f_xyz"]);
});

test("service worker bypasses /p/* and /api/public/* routes", () => {
  const swCode = readFileSync(join(REPO_ROOT, "web", "public", "sw.js"), "utf8");
  const ctx: any = { globalThis: {} };
  vm.runInNewContext(swCode, ctx);
  const classify = ctx.globalThis.__ccSwClassify as (m: string, p: string, mode: string, same: boolean) => string;
  assert.equal(classify("GET", "/p/secret-token", "navigate", true), "bypass");
  assert.equal(classify("GET", "/p", "navigate", true), "bypass");
  assert.equal(classify("GET", "/api/public/pages/secret-token", "cors", true), "bypass");
  assert.equal(classify("GET", "/pages/pg_123", "navigate", true), "navigate");
});

test("Markdown editor round-trip corpus preserves structure, custom blocks byte-stably, and keeps raw HTML inert", () => {
  const chartBlock = [
    "```chart",
    "{",
    '  "type": "bar",',
    '  "title": "Weekly revenue",',
    '  "x": ["Mon", "Tue", "Wed"],',
    '  "series": [{ "name": "Revenue", "data": [120, 240, 310] }],',
    '  "unit": "$"',
    "}",
    "```",
  ].join("\n");

  const mermaidBlock = ["```mermaid", "flowchart LR", "  A[Draft] --> B[Review]", "  B --> C[Ship]", "```"].join("\n");
  const calloutBlock = ["```callout", "good Friday closed $9,420 after the launch newsletter.", "```"].join("\n");
  const unknownFence = ["```yaml", "service: api", "ports:", "  - 3100", "```"].join("\n");

  const corpus: [string, string][] = [
    ["headings", "# Heading 1\n\n## Heading 2\n\n### Heading 3"],
    ["nested lists", "- outer\n  - middle\n    - inner\n- second\n\n1. step one\n2. step two"],
    ["task lists", "- [ ] open item\n  - [x] nested done\n- [x] done item"],
    ["tables with alignment", "| Left | Center | Right |\n| :--- | :---: | ---: |\n| alpha | beta | 42 |\n| gamma | delta | 99 |"],
    ["links and local images", "Read [the guide](https://circlechat.co) and see ![Chart](/api/files/f_abc123)."],
    ["remote image round-trip", "Placeholder ![Ext](https://example.com/pixel.png) text."],
    ["code fences with lang", "```ts\nexport const answer = 42;\n```"],
    ["custom chart block", chartBlock],
    ["custom mermaid block", mermaidBlock],
    ["custom callout block", calloutBlock],
    ["unknown fenced block", unknownFence],
    ["hard breaks", "Line one  \nLine two"],
    ["escaped characters", "Keep \\*stars\\*, \\_underscores\\_, and \\[brackets\\] literal."],
    ["blockquote and divider", "> Wise quote\n\n---\n\nAfter divider."],
    ["inline marks", "**bold**, *italic*, ~~strike~~, and `code`"],
  ];

  for (const [label, md] of corpus) {
    const doc1 = parsePageMarkdown(md);
    const out1 = serializePageMarkdown(doc1);
    const doc2 = parsePageMarkdown(out1);
    const out2 = serializePageMarkdown(doc2);
    assert.equal(isMarkdownSemanticallyEqual(md, out1), true, `${label}: semantic round-trip mismatch\nIN: ${md}\nOUT: ${out1}`);
    assert.equal(out1, out2, `${label}: second round-trip must be idempotent`);
  }

  // Custom fenced blocks must be byte-identical when unchanged
  assert.equal(serializePageMarkdown(parsePageMarkdown(chartBlock)), chartBlock);
  assert.equal(serializePageMarkdown(parsePageMarkdown(mermaidBlock)), mermaidBlock);
  assert.equal(serializePageMarkdown(parsePageMarkdown(calloutBlock)), calloutBlock);
  assert.equal(serializePageMarkdown(parsePageMarkdown(unknownFence)), unknownFence);

  // Unknown fenced block parses as standard codeBlock with language preserved
  const unknownDoc = parsePageMarkdown(unknownFence);
  assert.equal(unknownDoc.content?.[0]?.type, "codeBlock");
  assert.equal(unknownDoc.content?.[0]?.attrs?.language, "yaml");

  // Custom blocks parse into their dedicated node types
  assert.equal(parsePageMarkdown(chartBlock).content?.[0]?.type, "chartBlock");
  assert.equal(parsePageMarkdown(mermaidBlock).content?.[0]?.type, "mermaidBlock");
  assert.equal(parsePageMarkdown(calloutBlock).content?.[0]?.type, "calloutBlock");

  // Raw HTML stays inert literal text (never parsed into HTML/image/script nodes)
  const rawHtmlInline = 'Before <script>alert(1)</script> and <img src="x" onerror="alert(1)"> after.';
  const htmlDoc = parsePageMarkdown(rawHtmlInline);
  const jsonStr = JSON.stringify(htmlDoc);
  assert.ok(!jsonStr.includes('"type":"image"'), "raw HTML <img> must not parse into an image node");
  assert.equal(htmlDoc.content?.[0]?.type, "paragraph");
  const htmlOut = serializePageMarkdown(htmlDoc);
  assert.ok(!htmlOut.includes("<script>"), "serialized output escapes raw <script> tag");
  assert.ok(htmlOut.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  // Idempotent on second round-trip
  assert.equal(serializePageMarkdown(parsePageMarkdown(htmlOut)), htmlOut);

  const rawHtmlBlock = '<div onclick="evil()">\nhello\n</div>';
  const blockHtmlDoc = parsePageMarkdown(rawHtmlBlock);
  assert.equal(blockHtmlDoc.content?.[0]?.type, "paragraph");
  const blockHtmlOut = serializePageMarkdown(blockHtmlDoc);
  assert.ok(!blockHtmlOut.includes("<div"));
  assert.equal(serializePageMarkdown(parsePageMarkdown(blockHtmlOut)), blockHtmlOut);

  // Safe link URI filter
  assert.equal(isSafeLinkHref("https://circlechat.co"), true);
  assert.equal(isSafeLinkHref("http://localhost:3100/pages/pg_1"), true);
  assert.equal(isSafeLinkHref("mailto:team@lumen.test"), true);
  assert.equal(isSafeLinkHref("/pages/pg_1"), true);
  assert.equal(isSafeLinkHref("javascript:alert(1)"), false);
  assert.equal(isSafeLinkHref("data:text/html,<h1>x</h1>"), false);
  assert.equal(isSafeLinkHref("//evil.example/x"), false);
});

test("block-level three-way merge combines disjoint block edits and detects overlapping conflicts", () => {
  const base = ["# Launch Plan", "", "## Summary", "", "Original summary.", "", "## Metrics", "", "Revenue: $10k."].join("\n");
  assert.equal(splitMarkdownBlocks(base).length, 5);

  // Disjoint edits: person edits Summary, agent edits Metrics -> clean merge
  const local = base.replace("Original summary.", "Updated summary by Maya.");
  const remote = base.replace("Revenue: $10k.", "Revenue: $14k.");
  const merged = threeWayMergeBlocks(base, local, remote);
  assert.equal(merged.ok, true);
  if (merged.ok) {
    assert.ok(merged.merged.includes("Updated summary by Maya."));
    assert.ok(merged.merged.includes("Revenue: $14k."));
  }

  // Person edits top block while agent appends a new section at bottom -> clean merge
  const remoteAppended = base + "\n\n## Next Steps\n\nShip on Tuesday.";
  const mergedAppend = threeWayMergeBlocks(base, local, remoteAppended);
  assert.equal(mergedAppend.ok, true);
  if (mergedAppend.ok) {
    assert.ok(mergedAppend.merged.includes("Updated summary by Maya."));
    assert.ok(mergedAppend.merged.includes("## Next Steps"));
    assert.ok(mergedAppend.merged.includes("Ship on Tuesday."));
  }

  // Overlapping edits to the same block -> returns ok: false so UI offers two-way choice
  const remoteSameBlock = base.replace("Original summary.", "Different summary by Pip.");
  assert.equal(threeWayMergeBlocks(base, local, remoteSameBlock).ok, false);

  // Page-level merge handles title + body together
  const pgMerged = threeWayMergePage(
    { title: "Launch", body: base },
    { title: "Launch Q4", body: local },
    { title: "Launch", body: remote },
  );
  assert.equal(pgMerged.ok, true);
  if (pgMerged.ok) {
    assert.equal(pgMerged.title, "Launch Q4");
    assert.ok(pgMerged.body.includes("Updated summary by Maya."));
    assert.ok(pgMerged.body.includes("Revenue: $14k."));
  }

  // Conflicting title edits fall back to two-way choice
  const pgTitleConflict = threeWayMergePage(
    { title: "Launch", body: base },
    { title: "Launch A", body: base },
    { title: "Launch B", body: base },
  );
  assert.equal(pgTitleConflict.ok, false);
});

// ---------------------------------------------------------------- integration tests

let h: Harness;
let owner: Client;
let memberIn: Client;
let memberOut: Client;
let builderOut: Client;
let pip: any;
let wren: any;
let secretChat: any;
let openChat: any;

before(async () => {
  h = await startApp({ approvalTtlMs: 20_000 });
  owner = await setupOwner(h);
  pip = await mockAgent(owner, "pip");
  wren = await mockAgent(owner, "wren");

  const u1 = (await owner.post("/api/users", { email: "in@lumen.test", name: "Ina", password: "password-in-1", role: "member" })).json.user;
  const u2 = (await owner.post("/api/users", { email: "out@lumen.test", name: "Otis", password: "password-out-1", role: "member" })).json.user;
  const u3 = (await owner.post("/api/users", { email: "bld@lumen.test", name: "Bea", password: "password-bld-1", role: "builder" })).json.user;
  memberIn = new Client(h.url);
  await memberIn.post("/api/login", { email: "in@lumen.test", password: "password-in-1" });
  memberOut = new Client(h.url);
  await memberOut.post("/api/login", { email: "out@lumen.test", password: "password-out-1" });
  builderOut = new Client(h.url);
  await builderOut.post("/api/login", { email: "bld@lumen.test", password: "password-bld-1" });

  secretChat = (await owner.post("/api/chats", { name: "Secret Launch", users: [u1.id], agents: [pip.id] })).json.chat;
  openChat = (await owner.post("/api/chats", { name: "General", users: [u1.id, u2.id, u3.id], agents: [wren.id] })).json.chat;
});

after(async () => {
  await h.close();
});

test("pages visibility, editing rules, conflicts, versions, restore and delete permissions", async () => {
  // Chat-scoped page in secretChat
  const created = await owner.post("/api/pages", {
    title: "Secret Launch Plan",
    icon: "🚀",
    body: "# Plan\n\nVersion 1 content.",
    chatId: secretChat.id,
    scope: "chat",
  });
  assert.equal(created.status, 200);
  const pg = created.json.page;
  assert.equal(pg.version, 1);
  assert.equal(pg.scope, "chat");
  assert.equal(pg.icon, "🚀");

  // Workspace-scoped page visible to everyone
  const wsPage = (await owner.post("/api/pages", { title: "Team Handbook", body: "Welcome.", scope: "workspace" })).json.page;

  // Non-member cannot see secretChat page on ANY route
  assert.ok(!(await memberOut.get("/api/pages")).json.pages.some((p: any) => p.id === pg.id));
  assert.ok((await memberOut.get("/api/pages")).json.pages.some((p: any) => p.id === wsPage.id));
  assert.equal((await memberOut.get(`/api/pages?chat=${secretChat.id}`)).status, 403);
  assert.equal((await memberOut.post("/api/pages", { title: "Intrude", chatId: secretChat.id })).status, 403);
  assert.equal((await memberOut.get(`/api/pages/${pg.id}`)).status, 404);
  assert.equal((await memberOut.patch(`/api/pages/${pg.id}`, { title: "Hack" })).status, 404);
  assert.equal((await memberOut.del(`/api/pages/${pg.id}`)).status, 404);
  assert.equal((await memberOut.get(`/api/pages/${pg.id}/versions`)).status, 404);
  assert.equal((await memberOut.get(`/api/pages/${pg.id}/versions/1`)).status, 404);
  assert.equal((await memberOut.post(`/api/pages/${pg.id}/restore`, { n: 1 })).status, 404);
  assert.equal((await memberOut.post(`/api/pages/${pg.id}/comments`, { body: "hi" })).status, 404);
  assert.equal((await memberOut.post(`/api/pages/${pg.id}/share`)).status, 404);
  assert.equal((await memberOut.del(`/api/pages/${pg.id}/share`)).status, 404);
  // Builder not in secretChat is also refused
  assert.equal((await builderOut.get(`/api/pages/${pg.id}`)).status, 404);

  // Member IN secretChat can read and edit the page
  assert.equal((await memberIn.get(`/api/pages/${pg.id}`)).status, 200);
  const ed1 = await memberIn.patch(`/api/pages/${pg.id}`, { body: "# Plan\n\nVersion 2 by Ina.", baseVersion: 1, note: "Ina update" });
  assert.equal(ed1.status, 200);
  assert.equal(ed1.json.page.version, 2);

  // Stale baseVersion -> 409 with current version
  const conflict = await owner.patch(`/api/pages/${pg.id}`, { body: "# Plan\n\nStale edit.", baseVersion: 1 });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.current.version, 2);
  assert.equal(conflict.json.current.body, "# Plan\n\nVersion 2 by Ina.");

  // Retry with latest baseVersion succeeds
  const ed2 = await owner.patch(`/api/pages/${pg.id}`, { body: "# Plan\n\nVersion 3 by Tash.", baseVersion: 2 });
  assert.equal(ed2.status, 200);
  assert.equal(ed2.json.page.version, 3);

  // Versions list & single version & restore
  const vers = (await memberIn.get(`/api/pages/${pg.id}/versions`)).json.versions;
  assert.equal(vers.length, 3);
  assert.equal(vers[0].n, 3);
  assert.equal(vers[1].note, "Ina update");
  const v1 = (await memberIn.get(`/api/pages/${pg.id}/versions/1`)).json.version;
  assert.equal(v1.body, "# Plan\n\nVersion 1 content.");

  const restored = await memberIn.post(`/api/pages/${pg.id}/restore`, { n: 1 });
  assert.equal(restored.status, 200);
  assert.equal(restored.json.page.version, 4);
  assert.equal(restored.json.page.body, "# Plan\n\nVersion 1 content.");

  // Non-creator member cannot delete, creator/admin can
  assert.equal((await memberIn.del(`/api/pages/${pg.id}`)).status, 403);
  assert.equal((await memberOut.del(`/api/pages/${wsPage.id}`)).status, 403);

  // Member CAN create and delete their own workspace page
  const ownPg = (await memberOut.post("/api/pages", { title: "Otis notes", body: "Mine", scope: "workspace" })).json.page;
  assert.equal((await memberOut.del(`/api/pages/${ownPg.id}`)).status, 200);
  assert.equal((await owner.get(`/api/pages/${ownPg.id}`)).status, 404);
});

test("pages version cap keeps newest 100 and input limits are enforced", async () => {
  const pg = (await owner.post("/api/pages", { title: "Version Cap Test", body: "v1", scope: "workspace" })).json.page;
  for (let i = 2; i <= MAX_PAGE_VERSIONS + 5; i++) {
    const r = await owner.patch(`/api/pages/${pg.id}`, { body: `v${i}`, note: `edit ${i}` });
    assert.equal(r.status, 200);
  }
  const vers = (await owner.get(`/api/pages/${pg.id}/versions`)).json.versions;
  assert.equal(vers.length, MAX_PAGE_VERSIONS);
  assert.equal(vers[0].n, MAX_PAGE_VERSIONS + 5);
  assert.equal(vers[vers.length - 1].n, 6);

  // Limits on title, body, comment
  assert.equal((await owner.post("/api/pages", { title: "x".repeat(201), body: "ok" })).status, 400);
  assert.equal((await owner.post("/api/pages", { title: "Big", body: "x".repeat(200_001) })).status, 400);
  assert.equal((await owner.post(`/api/pages/${pg.id}/comments`, { body: "x".repeat(4001) })).status, 400);

  await owner.del(`/api/pages/${pg.id}`);
});

test("version coalescing: same author within 5 minutes replaces version unless a note is given", async () => {
  const pg = (await owner.post("/api/pages", { title: "Coalesce Test", body: "Initial", scope: "workspace" })).json.page;
  assert.equal(pg.version, 1);

  // First edit after "Created" creates version 2
  const e1 = (await owner.patch(`/api/pages/${pg.id}`, { body: "Draft 1", baseVersion: 1 })).json.page;
  assert.equal(e1.version, 2);

  // Second and third rapid edits by the same author with no note replace version 2 in place
  const e2 = (await owner.patch(`/api/pages/${pg.id}`, { body: "Draft 2", baseVersion: 2 })).json.page;
  assert.equal(e2.version, 2);
  const e3 = (await owner.patch(`/api/pages/${pg.id}`, { body: "Draft 3", baseVersion: 2 })).json.page;
  assert.equal(e3.version, 2);

  let vers = (await owner.get(`/api/pages/${pg.id}/versions`)).json.versions;
  assert.equal(vers.length, 2);
  const v2 = (await owner.get(`/api/pages/${pg.id}/versions/2`)).json.version;
  assert.equal(v2.body, "Draft 3");

  // No-op save with identical content does not create a new version
  const noop = (await owner.patch(`/api/pages/${pg.id}`, { body: "Draft 3", baseVersion: 2 })).json.page;
  assert.equal(noop.version, 2);

  // Explicit note forces a new version even within 5 minutes
  const noted = (await owner.patch(`/api/pages/${pg.id}`, { body: "Draft 4", baseVersion: 2, note: "Checkpoint" })).json.page;
  assert.equal(noted.version, 3);

  // Next unnoted edit after a noted version starts version 4 (never overwrites the checkpoint)
  const afterNote = (await owner.patch(`/api/pages/${pg.id}`, { body: "Draft 5", baseVersion: 3 })).json.page;
  assert.equal(afterNote.version, 4);

  // Another author always creates a new version
  const byOther = (await memberIn.patch(`/api/pages/${pg.id}`, { body: "Draft 6 by Ina", baseVersion: 4 })).json.page;
  assert.equal(byOther.version, 5);

  // Back to owner starts version 6
  const backOwner = (await owner.patch(`/api/pages/${pg.id}`, { body: "Draft 7 by Owner", baseVersion: 5 })).json.page;
  assert.equal(backOwner.version, 6);

  // After 5 minutes have elapsed, the same author starts a new version (version 7)
  h.app.db.prepare("UPDATE page_versions SET ts = ts - ? WHERE page_id = ? AND n = 6").run(VERSION_COALESCE_MS + 1000, pg.id);
  const afterWindow = (await owner.patch(`/api/pages/${pg.id}`, { body: "Draft 8 later", baseVersion: 6 })).json.page;
  assert.equal(afterWindow.version, 7);

  vers = (await owner.get(`/api/pages/${pg.id}/versions`)).json.versions;
  assert.equal(vers.length, 7);
  await owner.del(`/api/pages/${pg.id}`);
});

test("page comments: resolve, reopen, delete permissions, WS isolation, and @mention wakes agent", async () => {
  const pg = (await owner.post("/api/pages", { title: "Launch Dashboard", body: "# Sales", chatId: secretChat.id, scope: "chat" })).json.page;

  // Connect WS for memberIn and memberOut
  const tokIn = memberIn.cookie.split("=")[1];
  const tokOut = memberOut.cookie.split("=")[1];
  const wsIn = new WebSocket(`${h.url.replace("http", "ws")}/ws?token=${tokIn}`);
  const wsOut = new WebSocket(`${h.url.replace("http", "ws")}/ws?token=${tokOut}`);
  const evIn: any[] = [];
  const evOut: any[] = [];
  wsIn.on("message", (d) => evIn.push(JSON.parse(String(d))));
  wsOut.on("message", (d) => evOut.push(JSON.parse(String(d))));
  await waitFor(() => evIn.some((e) => e.type === "hello") && evOut.some((e) => e.type === "hello"), "ws hello");

  try {
    // Comment with @pip wakes Pip in secretChat with page title & comment
    const beforeMsgs = (await owner.get(`/api/chats/${secretChat.id}/messages`)).json.messages;
    const afterTs = beforeMsgs.at(-1)?.ts ?? 0;
    const cmRes = await memberIn.post(`/api/pages/${pg.id}/comments`, { body: "@pip please update the Tuesday numbers" });
    assert.equal(cmRes.status, 200);
    const cm = cmRes.json.comment;

    const reply = await agentReply(owner, secretChat.id, pip.id, afterTs);
    assert.match(reply.body, /Comment on page "Launch Dashboard"/);
    const delRow = h.app.db
      .prepare("SELECT text FROM deliveries WHERE agent_id = ? AND chat_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(pip.id, secretChat.id) as { text: string };
    assert.match(delRow.text, /Launch Dashboard/);
    assert.match(delRow.text, /please update the Tuesday numbers/);

    // WS: memberIn received page_comment, memberOut did NOT
    await waitFor(() => evIn.some((e) => e.type === "page_comment" && e.comment?.id === cm.id), "memberIn WS page_comment");
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(!evOut.some((e) => e.type === "page_comment" && e.pageId === pg.id), "memberOut never gets chat-scoped page_comment");

    // Resolve and reopen
    const res1 = await owner.patch(`/api/pages/${pg.id}/comments/${cm.id}`, { resolved: true });
    assert.equal(res1.status, 200);
    assert.ok(res1.json.comment.resolvedAt > 0);
    const res2 = await memberIn.patch(`/api/pages/${pg.id}/comments/${cm.id}`, { resolved: false });
    assert.equal(res2.status, 200);
    assert.equal(res2.json.comment.resolvedAt, null);

    // Owner (admin) can delete Ina's comment; non-member refused (404)
    assert.equal((await memberOut.del(`/api/pages/${pg.id}/comments/${cm.id}`)).status, 404);
    assert.equal((await owner.del(`/api/pages/${pg.id}/comments/${cm.id}`)).status, 200);
  } finally {
    wsIn.close();
    wsOut.close();
  }
});

test("agent page tools: create (with chat card), update, append, replace_section, get, list, comment and isolation", async () => {
  // Briefing mentions pages and chart block format
  const runtimeSrc = readFileSync(join(REPO_ROOT, "server", "src", "agents", "runtime.ts"), "utf8");
  assert.match(runtimeSrc, /page_create/);
  assert.match(runtimeSrc, /```chart/);

  // Pip creates a page in secretChat
  const m1 = (
    await owner.post(`/api/chats/${secretChat.id}/messages`, {
      body:
        '@pip\n!tool page_create {"title":"Weekly Sales","icon":"📊","body":"# Weekly Sales\\n\\n## Summary\\n\\nStrong week.\\n\\n## Notes\\n\\nFirst note."}',
    })
  ).json.message;
  const r1 = await agentReply(owner, secretChat.id, pip.id, m1.ts);
  const pageId = /pageId (pg_[\w-]+)/.exec(r1.body)?.[1];
  assert.ok(pageId, `expected page id in: ${r1.body}`);
  assert.match(r1.body, new RegExp(`/pages/${pageId}`));

  // Chat received a page card
  const chatMsgs = (await owner.get(`/api/chats/${secretChat.id}/messages`)).json.messages;
  assert.ok(chatMsgs.some((x: any) => x.kind === "page" && x.meta?.pageId === pageId && x.meta?.title === "Weekly Sales"));

  // page_replace_section works and handles missing/duplicate headings
  const m2 = (
    await owner.post(`/api/chats/${secretChat.id}/messages`, {
      body: `@pip\n!tool page_replace_section {"pageId":"${pageId}","heading":"Summary","text":"Revenue rose 18%."}`,
    })
  ).json.message;
  const r2 = await agentReply(owner, secretChat.id, pip.id, m2.ts);
  assert.match(r2.body, /Updated section "Summary"/);
  const afterReplace = (await owner.get(`/api/pages/${pageId}`)).json.page;
  assert.match(afterReplace.body, /Revenue rose 18%/);
  assert.match(afterReplace.body, /## Notes/);

  const mMissing = (
    await owner.post(`/api/chats/${secretChat.id}/messages`, {
      body: `@pip\n!tool page_replace_section {"pageId":"${pageId}","heading":"Nonexistent","text":"x"}`,
    })
  ).json.message;
  const rMissing = await agentReply(owner, secretChat.id, pip.id, mMissing.ts);
  assert.match(rMissing.body, /ERROR:.*not found/i);

  // page_append
  const m3 = (
    await owner.post(`/api/chats/${secretChat.id}/messages`, {
      body: `@pip\n!tool page_append {"pageId":"${pageId}","text":"## Next Steps\\n\\nShip Friday."}`,
    })
  ).json.message;
  await agentReply(owner, secretChat.id, pip.id, m3.ts);
  assert.match((await owner.get(`/api/pages/${pageId}`)).json.page.body, /Ship Friday/);

  // page_comment and page_get
  const m4 = (
    await owner.post(`/api/chats/${secretChat.id}/messages`, {
      body: `@pip\n!tool page_comment {"pageId":"${pageId}","body":"Numbers verified."}\n!tool page_get {"pageId":"${pageId}"}`,
    })
  ).json.message;
  const r4 = await agentReply(owner, secretChat.id, pip.id, m4.ts);
  assert.match(r4.body, /Comment added/);
  assert.match(r4.body, /Numbers verified\./);

  // page_update
  const m5 = (
    await owner.post(`/api/chats/${secretChat.id}/messages`, {
      body: `@pip\n!tool page_update {"pageId":"${pageId}","title":"Weekly Sales Q4","note":"Renamed for Q4"}`,
    })
  ).json.message;
  await agentReply(owner, secretChat.id, pip.id, m5.ts);
  assert.equal((await owner.get(`/api/pages/${pageId}`)).json.page.title, "Weekly Sales Q4");

  // page_list
  const m6 = (
    await owner.post(`/api/chats/${secretChat.id}/messages`, {
      body: '@pip\n!tool page_list {"query":"Q4"}',
    })
  ).json.message;
  const r6 = await agentReply(owner, secretChat.id, pip.id, m6.ts);
  assert.match(r6.body, /Weekly Sales Q4/);

  // Isolation: Wren (NOT in secretChat) cannot page_get or page_list secretChat's chat-scoped page
  const mWren = (
    await owner.post(`/api/chats/${openChat.id}/messages`, {
      body: `@wren\n!tool page_get {"pageId":"${pageId}"}\n!tool page_list {"query":"Q4"}`,
    })
  ).json.message;
  const rWren = await agentReply(owner, openChat.id, wren.id, mWren.ts);
  assert.match(rWren.body, /page_get -> ERROR:.*no such page/);
  assert.ok(!rWren.body.includes("Weekly Sales Q4"), "Wren cannot list secretChat page");
});

test("share link lifecycle, minimal public payload, admin kill switch, archived 404 and scoped public images", async () => {
  // Upload a valid 1x1 PNG and a PDF into secretChat, plus an image into openChat
  const pngBuf = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const up = async (chatId: string, name: string, buf: Buffer) => {
    const res = await fetch(`${h.url}/api/chats/${chatId}/files`, {
      method: "POST",
      headers: { cookie: owner.cookie, "x-file-name": name, "content-type": "application/octet-stream" },
      body: new Uint8Array(buf),
    });
    assert.equal(res.status, 200);
    return (await res.json()).file;
  };
  const imgInBody = await up(secretChat.id, "chart.png", pngBuf);
  const imgNotInBody = await up(secretChat.id, "private.png", pngBuf);
  const pdfInBody = await up(secretChat.id, "doc.pdf", Buffer.from("%PDF-1.7\nsecret"));
  const imgOtherChat = await up(openChat.id, "other.png", pngBuf);

  const pg = (
    await owner.post("/api/pages", {
      title: "Shared Report",
      icon: "📈",
      chatId: secretChat.id,
      scope: "chat",
      body: `Report body.\n\n![Chart](/api/files/${imgInBody.id})\n![PDF](/api/files/${pdfInBody.id})\n![Other](/api/files/${imgOtherChat.id})`,
    })
  ).json.page;
  await owner.post(`/api/pages/${pg.id}/comments`, { body: "Internal comment never shared" });

  // Non-creator member cannot share; owner/creator/builder can
  assert.equal((await memberIn.post(`/api/pages/${pg.id}/share`)).status, 403);
  const sh1 = await owner.post(`/api/pages/${pg.id}/share`);
  assert.equal(sh1.status, 200);
  const tok1: string = sh1.json.token;
  assert.ok(sh1.json.url.endsWith(`/p/${tok1}`));

  // Signed-out client fetches public JSON: strict minimal payload only
  const anon = new Client(h.url);
  const pub1 = await anon.get(`/api/public/pages/${tok1}`);
  assert.equal(pub1.status, 200);
  assert.deepEqual(Object.keys(pub1.json).sort(), ["body", "icon", "title", "updatedAt", "workspace"]);
  assert.equal(pub1.json.title, "Shared Report");
  assert.equal(pub1.json.icon, "📈");
  assert.equal(pub1.json.workspace, "Lumen");
  assert.ok(!JSON.stringify(pub1.json).includes("Internal comment"));
  assert.ok(!JSON.stringify(pub1.json).includes("Secret Launch"));
  assert.ok(!JSON.stringify(pub1.json).includes(pg.id));

  // Public HTML route /p/:token serves noindex & strict headers (when web/dist exists)
  const htmlRes = await fetch(`${h.url}/p/${tok1}`);
  if (htmlRes.status === 200) {
    assert.match(htmlRes.headers.get("x-robots-tag") ?? "", /noindex/);
    assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(htmlRes.headers.get("x-frame-options"), "DENY");
    assert.equal(htmlRes.headers.get("cache-control"), "no-store");
    const html = await htmlRes.text();
    assert.ok(html.includes('<meta name="robots" content="noindex">'));
  }

  // Scoped public image route: serves referenced image from same chat, refuses all others
  const fOk = await fetch(`${h.url}/api/public/pages/${tok1}/files/${imgInBody.id}`);
  assert.equal(fOk.status, 200);
  assert.equal(fOk.headers.get("content-type"), "image/png");
  assert.equal(fOk.headers.get("x-content-type-options"), "nosniff");
  assert.equal(fOk.headers.get("cache-control"), "no-store");

  assert.equal((await fetch(`${h.url}/api/public/pages/${tok1}/files/${imgNotInBody.id}`)).status, 404, "unreferenced file refused");
  assert.equal((await fetch(`${h.url}/api/public/pages/${tok1}/files/${pdfInBody.id}`)).status, 404, "non-image file refused");
  assert.equal((await fetch(`${h.url}/api/public/pages/${tok1}/files/${imgOtherChat.id}`)).status, 404, "image from another chat refused");

  // Re-making link ends the old one immediately
  const sh2 = await owner.post(`/api/pages/${pg.id}/share`);
  assert.equal(sh2.status, 200);
  const tok2: string = sh2.json.token;
  assert.notEqual(tok2, tok1);
  assert.equal((await anon.get(`/api/public/pages/${tok1}`)).status, 404);
  assert.equal((await anon.get(`/api/public/pages/${tok2}`)).status, 200);

  // Archiving the page makes its share link 404; unarchiving restores it
  await owner.patch(`/api/pages/${pg.id}`, { archived: true });
  assert.equal((await anon.get(`/api/public/pages/${tok2}`)).status, 404);
  assert.equal((await owner.post(`/api/pages/${pg.id}/share`)).status, 400);
  await owner.patch(`/api/pages/${pg.id}`, { archived: false });
  assert.equal((await anon.get(`/api/public/pages/${tok2}`)).status, 200);

  // Admin switch off makes every link 404 and blocks new links
  assert.equal((await owner.put("/api/settings", { publicPagesEnabled: false })).status, 200);
  assert.equal((await owner.get("/api/settings")).json.publicPagesEnabled, false);
  assert.equal((await anon.get(`/api/public/pages/${tok2}`)).status, 404);
  assert.equal((await owner.post(`/api/pages/${pg.id}/share`)).status, 403);
  await owner.put("/api/settings", { publicPagesEnabled: true });
  assert.equal((await anon.get(`/api/public/pages/${tok2}`)).status, 200);

  // Turning off sharing on the page ends the link
  assert.equal((await owner.del(`/api/pages/${pg.id}/share`)).status, 200);
  assert.equal((await anon.get(`/api/public/pages/${tok2}`)).status, 404);
});

test("workspace 500-page limit counts archived pages too", async () => {
  const h2 = await startApp();
  try {
    const c2 = await setupOwner(h2);
    const me = (await c2.get("/api/me")).json.user;
    const ins = h2.app.db.prepare(
      `INSERT INTO pages(id, title, icon, body, chat_id, scope, version, created_by_type, created_by_id, updated_by_type, updated_by_id, created_at, updated_at, archived_at)
       VALUES(?, ?, '', '', NULL, 'workspace', 1, 'user', ?, 'user', ?, ?, ?, ?)`,
    );
    const t = Date.now();
    for (let i = 0; i < MAX_PAGES_PER_WORKSPACE; i++) {
      ins.run(`pg_seed_${i}`, `Page ${i}`, me.id, me.id, t, t, i < 10 ? t : null);
    }
    const over = await c2.post("/api/pages", { title: "One too many", body: "nope" });
    assert.equal(over.status, 400);
    assert.match(over.json.error, /500 pages/);
  } finally {
    await h2.close();
  }
});
