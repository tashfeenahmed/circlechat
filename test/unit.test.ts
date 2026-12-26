// SPDX-License-Identifier: AGPL-3.0-only
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashPassword, verifyPassword, Vault, hmac, safeEqual } from "../server/src/crypto.ts";
import { openDb } from "../server/src/db.ts";
import { appendToolCall, verifyChain, redact } from "../server/src/toollog.ts";
import {
  parseCron,
  cronMatches,
  matches,
  render,
  isValidTimeZone,
  nextRun,
  describeCron,
  formatInZone,
  minIntervalMinutes,
  parseIsoInZone,
  normalizeAgentTimeZone,
  normalizeAgentCron,
  parseAgentAt,
} from "../server/src/triggers.ts";
import { mentions, looksSecret } from "../server/src/services.ts";
import { inspectAgentFolder } from "../server/src/importer.ts";
import { newMasterKey } from "../server/src/app.ts";

test("passwords hash and verify", () => {
  const h = hashPassword("hunter22 is long");
  assert.ok(verifyPassword("hunter22 is long", h));
  assert.ok(!verifyPassword("wrong", h));
  assert.ok(!verifyPassword("x", "garbage"));
});

test("vault seals and refuses tampered data", () => {
  const v = new Vault(newMasterKey());
  const box = v.seal("ghp_supersecrettoken");
  assert.notEqual(box.data, "ghp_supersecrettoken");
  assert.equal(v.open(box), "ghp_supersecrettoken");
  const bad = { ...box, data: box.data.slice(0, -2) + (box.data.endsWith("A") ? "BB" : "AA") };
  assert.throws(() => v.open(bad));
  assert.throws(() => new Vault("short"));
  const other = new Vault(newMasterKey());
  assert.throws(() => other.open(box));
});

test("hmac + constant-time compare", () => {
  assert.ok(safeEqual(hmac("s", "body"), hmac("s", "body")));
  assert.ok(!safeEqual(hmac("s", "body"), hmac("t", "body")));
  assert.ok(!safeEqual("a", "ab"));
});

test("tool log is a hash chain and detects tampering", () => {
  const db = openDb(":memory:");
  for (let i = 0; i < 5; i++) appendToolCall(db, { agentId: "a", tool: `t${i}`, args: { i }, status: "ok" });
  assert.deepEqual(verifyChain(db), { ok: true, count: 5 });
  db.prepare("UPDATE tool_calls SET result = 'edited' WHERE seq = 3").run();
  const v = verifyChain(db);
  assert.equal(v.ok, false);
  assert.ok(v.brokenAt);
});

test("log never stores credentials", () => {
  const s = redact('{"token":"abc123","authorization":"Bearer abcdefghijklmnop", "x":"ghp_' + "a".repeat(36) + '"} sk-' + "b".repeat(30));
  assert.ok(!s.includes("abc123"));
  assert.ok(!s.includes("abcdefghijklmnop"));
  assert.ok(!s.includes("ghp_aaaa"));
  assert.ok(!s.includes("bbbbbbbb"));
});

test("cron parsing and matching", () => {
  const c = parseCron("30 8 * * 1-5");
  assert.ok(cronMatches(c, new Date(2026, 10, 16, 8, 30))); // Monday
  assert.ok(!cronMatches(c, new Date(2026, 10, 15, 8, 30))); // Sunday
  assert.ok(!cronMatches(c, new Date(2026, 10, 16, 8, 31)));
  assert.ok(cronMatches(parseCron("*/15 * * * *"), new Date(2026, 0, 1, 3, 45)));
  assert.ok(cronMatches(parseCron("0 0 * * 7"), new Date(2026, 10, 15, 0, 0))); // 7 = Sunday
  assert.throws(() => parseCron("* * *"));
  assert.throws(() => parseCron("60 * * * *"));
  assert.throws(() => parseCron("*/0 * * * *"));
});

test("time zones: validation, cron matching, DST transitions and month ends", () => {
  assert.ok(isValidTimeZone(""));
  assert.ok(isValidTimeZone("UTC"));
  assert.ok(isValidTimeZone("Europe/Dublin"));
  assert.ok(isValidTimeZone("America/New_York"));
  assert.ok(isValidTimeZone("Asia/Kolkata"));
  assert.ok(!isValidTimeZone("Mars/Olympus"));
  assert.ok(!isValidTimeZone("+05:00"));
  assert.ok(!isValidTimeZone("not a zone"));

  // Europe/Dublin: winter (GMT = UTC+0) vs summer (IST = UTC+1)
  const weekdays8 = parseCron("0 8 * * 1-5");
  assert.ok(cronMatches(weekdays8, new Date("2026-03-27T08:00:00Z"), "Europe/Dublin")); // Fri before DST
  assert.ok(!cronMatches(weekdays8, new Date("2026-03-30T08:00:00Z"), "Europe/Dublin")); // Mon after DST (09:00 IST)
  assert.ok(cronMatches(weekdays8, new Date("2026-03-30T07:00:00Z"), "Europe/Dublin")); // Mon after DST (08:00 IST)

  // Europe/Dublin spring forward (Sun 29 Mar 2026: 01:00 GMT -> 02:00 IST)
  assert.equal(
    nextRun("30 1 * * *", "Europe/Dublin", new Date("2026-03-29T00:00:00Z"))?.toISOString(),
    "2026-03-30T00:30:00.000Z",
    "skipped 01:30 on Dublin spring-forward does not run",
  );
  assert.equal(
    nextRun("0 8 * * 1-5", "Europe/Dublin", new Date("2026-03-27T08:00:00Z"))?.toISOString(),
    "2026-03-30T07:00:00.000Z",
    "weekday 08:00 shifts UTC instant across Dublin spring-forward",
  );

  // Europe/Dublin fall back (Sun 25 Oct 2026: 02:00 IST -> 01:00 GMT)
  assert.equal(
    nextRun("30 1 * * *", "Europe/Dublin", new Date("2026-10-25T00:00:00Z"))?.toISOString(),
    "2026-10-25T00:30:00.000Z",
    "first occurrence of 01:30 runs",
  );
  assert.equal(
    nextRun("30 1 * * *", "Europe/Dublin", new Date("2026-10-25T00:30:00Z"))?.toISOString(),
    "2026-10-26T01:30:00.000Z",
    "second occurrence of 01:30 is skipped",
  );

  // America/New_York spring forward (Sun 8 Mar 2026: 02:00 EST -> 03:00 EDT)
  assert.equal(
    nextRun("30 2 * * *", "America/New_York", new Date("2026-03-08T06:00:00Z"))?.toISOString(),
    "2026-03-09T06:30:00.000Z",
    "skipped 02:30 on New York spring-forward does not run",
  );
  assert.equal(
    nextRun("0 8 * * 1-5", "America/New_York", new Date("2026-03-06T13:00:00Z"))?.toISOString(),
    "2026-03-09T12:00:00.000Z",
    "weekday 08:00 shifts from 13:00Z to 12:00Z across New York spring-forward",
  );

  // America/New_York fall back (Sun 1 Nov 2026: 02:00 EDT -> 01:00 EST)
  assert.equal(
    nextRun("30 1 * * *", "America/New_York", new Date("2026-11-01T05:00:00Z"))?.toISOString(),
    "2026-11-01T05:30:00.000Z",
    "first 01:30 EDT runs",
  );
  assert.equal(
    nextRun("30 1 * * *", "America/New_York", new Date("2026-11-01T05:30:00Z"))?.toISOString(),
    "2026-11-02T06:30:00.000Z",
    "second 01:30 EST is skipped",
  );

  // Month ends & leap year & day-of-month AND weekday
  assert.equal(nextRun("0 9 31 * *", "UTC", new Date("2026-01-31T09:00:00Z"))?.toISOString(), "2026-03-31T09:00:00.000Z");
  assert.equal(nextRun("0 9 29 2 *", "UTC", new Date("2026-01-01T00:00:00Z"))?.toISOString(), "2028-02-29T09:00:00.000Z");
  assert.equal(nextRun("0 9 13 * 5", "UTC", new Date("2026-01-01T00:00:00Z"))?.toISOString(), "2026-02-13T09:00:00.000Z");

  // Human-readable descriptions
  assert.equal(describeCron("0 8 * * 1-5", "Europe/Dublin"), "Weekdays at 08:00, Europe/Dublin");
  assert.equal(describeCron("15 * * * *", "UTC"), "Every hour at :15, UTC");
  assert.equal(describeCron("30 9 * * *", ""), "Every day at 09:30, server time");
  assert.equal(describeCron("0 10 * * 1,3,5", "America/New_York"), "Mon, Wed, Fri at 10:00, America/New_York");
  assert.equal(describeCron("0 9 1 * *", "Europe/Dublin"), "Monthly on day 1 at 09:00, Europe/Dublin");
  assert.equal(formatInZone(new Date("2026-12-02T08:00:00Z").getTime(), "Europe/Dublin"), "Wed 2 Dec, 08:00");

  // Minimum repeat interval & ISO parsing in a zone
  assert.equal(minIntervalMinutes(parseCron("* * * * *")), 1);
  assert.equal(minIntervalMinutes(parseCron("*/4 * * * *")), 4);
  assert.equal(minIntervalMinutes(parseCron("*/5 * * * *")), 5);
  assert.equal(minIntervalMinutes(parseCron("0,3 9 * * *")), 3);
  assert.equal(minIntervalMinutes(parseCron("2,58 8-9 * * *")), 4);
  assert.equal(minIntervalMinutes(parseCron("0 8 * * 1-5")), Infinity);
  assert.equal(new Date(parseIsoInZone("2026-07-01T09:00:00", "Europe/Dublin")).toISOString(), "2026-07-01T08:00:00.000Z");
  assert.equal(new Date(parseIsoInZone("2026-12-01T09:00:00", "Europe/Dublin")).toISOString(), "2026-12-01T09:00:00.000Z");
  assert.equal(new Date(parseIsoInZone("2026-12-01T09:00:00Z", "America/New_York")).toISOString(), "2026-12-01T09:00:00.000Z");
});

test("webhook filters and prompt templates", () => {
  const p = { event: "issues", action: "opened", issue: { number: 7, title: "Footer broken", labels: [{ name: "ui" }, { name: "bug" }] } };
  assert.ok(matches({ event: "issues", action: "opened" }, p));
  assert.ok(matches({ "issue.labels.*.name": "bug" }, p));
  assert.ok(!matches({ "issue.labels.*.name": "docs" }, p));
  assert.ok(!matches({ action: "closed" }, p));
  assert.equal(render("Fix #{{issue.number}}: {{issue.title}} {{missing}}", p), "Fix #7: Footer broken ");
});

test("mentions and secret detection", () => {
  assert.deepEqual(mentions("hey @Pip and @wren-2, not email a@b.com"), ["pip", "wren-2"]);
  assert.ok(looksSecret("my key is ghp_" + "x".repeat(30)));
  assert.ok(looksSecret("password: hunter2!"));
  assert.ok(!looksSecret("we launch at 00:01 PT"));
});

test("importer reads OpenClaw workspaces and Hermes homes", () => {
  const base = mkdtempSync(join(tmpdir(), "cc-imp-"));
  const oc = join(base, "oc");
  mkdirSync(join(oc, "skills", "launch-research"), { recursive: true });
  writeFileSync(join(oc, "IDENTITY.md"), "# Identity\n- **Name:** Clawdia\n");
  writeFileSync(join(oc, "SOUL.md"), "You are calm and precise.");
  writeFileSync(join(oc, "AGENTS.md"), "Always cite sources.");
  writeFileSync(join(oc, "MEMORY.md"), "# Memory\n- Tash likes short answers\n- Launch is on Tuesday\n");
  writeFileSync(join(oc, "skills", "launch-research", "SKILL.md"), "---\nname: launch-research\n---\nSteps");
  const a = inspectAgentFolder(oc);
  assert.equal(a.kind, "openclaw");
  assert.equal(a.name, "Clawdia");
  assert.match(a.instructions, /calm and precise[\s\S]*cite sources/);
  assert.deepEqual(a.memories, ["Tash likes short answers", "Launch is on Tuesday"]);
  assert.deepEqual(a.skills, ["launch-research"]);

  const he = join(base, "he", ".hermes");
  mkdirSync(join(he, "memories"), { recursive: true });
  writeFileSync(join(he, "config.yaml"), "model: x\n");
  writeFileSync(join(he, "SOUL.md"), "# Hermy\nFriendly helper.");
  writeFileSync(join(he, "memories", "MEMORY.md"), "- Uses Linear for issues\n");
  const b = inspectAgentFolder(join(base, "he"));
  assert.equal(b.kind, "hermes");
  assert.equal(b.name, "Hermy");
  assert.deepEqual(b.memories, ["Uses Linear for issues"]);
  assert.throws(() => inspectAgentFolder(base), /doesn't look like/);
});

test("engine memory floor: the setting can raise it, never lower it", async () => {
  const { sandboxMemory, memBytes, engineById } = await import("../server/src/agents/engines.ts");
  assert.equal(memBytes("2g"), 2 * 1024 ** 3);
  assert.equal(memBytes("512m"), 512 * 1024 ** 2);
  assert.equal(memBytes("nonsense"), 0);
  const oc = engineById("openclaw")!;
  assert.equal(sandboxMemory(oc, undefined), "4g");
  assert.equal(sandboxMemory(oc, "2g"), "4g");
  assert.equal(sandboxMemory(oc, "8g"), "8g");
  assert.equal(sandboxMemory(engineById("hermes")!, undefined), "2g");
});

test("app catalog: configs, auth headers, form bodies and no host tricks", async () => {
  const { APP_CATALOG, preset, presetConfig, connectionHeaders, formEncode } = await import("../server/src/apps.ts");
  assert.ok(APP_CATALOG.length >= 20);
  assert.equal(new Set(APP_CATALOG.map((p) => p.id)).size, APP_CATALOG.length, "ids are unique");
  // header auth
  const slack = presetConfig(preset("slack")!, {}, "xoxb-1");
  assert.equal(slack.baseUrl, "https://slack.com/api");
  assert.deepEqual(connectionHeaders(slack, "xoxb-1"), { Authorization: "Bearer xoxb-1" });
  // extra headers
  assert.equal(connectionHeaders(presetConfig(preset("notion")!, {}, "s"), "s")["Notion-Version"], "2022-06-28");
  // basic auth with a field in the user name and the host
  const zd = presetConfig(preset("zendesk")!, { subdomain: "acme", email: "a@acme.com" }, "tok");
  assert.equal(zd.baseUrl, "https://acme.zendesk.com/api/v2");
  assert.equal(connectionHeaders(zd, "tok").Authorization, "Basic " + Buffer.from("a@acme.com/token:tok").toString("base64"));
  // fields can't move the request to another host
  for (const bad of ["evil.com/x", "acme.zendesk.com#", "a b", "", "x@y"]) assert.throws(() => presetConfig(preset("zendesk")!, { subdomain: bad, email: "a@acme.com" }, "t"));
  assert.throws(() => presetConfig(preset("twilio")!, { sid: "AC123/../../x" }, "t"));
  // Mailchimp's data centre comes from the key
  assert.equal(presetConfig(preset("mailchimp")!, {}, "abc-us21").baseUrl, "https://us21.api.mailchimp.com/3.0");
  assert.throws(() => presetConfig(preset("mailchimp")!, {}, "abc"), /data centre/);
  // Stripe and Twilio take form bodies
  assert.equal(presetConfig(preset("stripe")!, {}, "rk").bodyFormat, "form");
  assert.equal(decodeURIComponent(formEncode({ email: "a@b.com", metadata: { order: 1 }, items: [{ price: "p_1" }] })), "email=a@b.com&metadata[order]=1&items[0][price]=p_1");
});

test("app catalog: the Test button reads each API's answer", async () => {
  const { preset, presetConfig, checkPreset } = await import("../server/src/apps.ts");
  const fake = (status: number, body: unknown, seen?: (url: string, init: any) => void) =>
    (async (url: any, init: any) => {
      seen?.(String(url), init);
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
  const slack = preset("slack")!;
  const cfg = presetConfig(slack, {}, "xoxb-1");
  let hit = "";
  assert.deepEqual(await checkPreset(slack, cfg, "xoxb-1", fake(200, { ok: true, user: "nova", team: "Neu" }, (u) => (hit = u))), { ok: true, detail: "Connected: nova in Neu" });
  assert.equal(hit, "https://slack.com/api/auth.test");
  assert.equal((await checkPreset(slack, cfg, "x", fake(200, { ok: false, error: "invalid_auth" }))).ok, false, "Slack's 200 + ok:false is a failure");
  const linear = preset("linear")!;
  let sent: any;
  const r = await checkPreset(linear, presetConfig(linear, {}, "lin_api_1"), "lin_api_1", fake(200, { data: { viewer: { name: "Tash" } } }, (_u, i) => (sent = i)));
  assert.deepEqual(r, { ok: true, detail: "Connected: Tash" });
  assert.equal(sent.headers.Authorization, "lin_api_1", "Linear takes the key with no Bearer");
  const resend = preset("resend")!;
  assert.equal((await checkPreset(resend, presetConfig(resend, {}, "re_1"), "re_1", fake(401, { name: "restricted_api_key" }))).ok, true, "a sending-only key is fine");
  const cf = preset("cloudflare")!;
  assert.match((await checkPreset(cf, presetConfig(cf, {}, "x"), "x", fake(400, { success: false, errors: [{ message: "Invalid format for Authorization header" }] }))).detail, /didn't accept/);
  const shop = preset("shopify")!;
  assert.match((await checkPreset(shop, presetConfig(shop, { shop: "nope" }, "x"), "x", fake(404, {}))).detail, /couldn't find that store/);
});

test("login limiter: per address and per account, sliding window", async () => {
  const { FailureLimiter } = await import("../server/src/api.ts");
  const l = new FailureLimiter({ ip: 3, acct: 2 }, 1000);
  const k = (ip: string, a: string) => [`ip:${ip}`, `acct:${a}`];
  l.fail(k("1.1.1.1", "a"), 0);
  assert.equal(l.blocked(k("1.1.1.1", "a"), 10), 0);
  l.fail(k("2.2.2.2", "a"), 10);
  assert.ok(l.blocked(k("3.3.3.3", "a"), 20) > 0, "one account from many addresses is still limited");
  assert.equal(l.blocked(k("3.3.3.3", "b"), 20), 0, "other accounts are fine");
  assert.equal(l.blocked(k("3.3.3.3", "a"), 1011), 0, "the window slides");
  l.clear("acct:a");
  l.fail(k("9.9.9.9", "x"), 2000); l.fail(k("9.9.9.9", "y"), 2001); l.fail(k("9.9.9.9", "z"), 2002);
  assert.ok(l.blocked(k("9.9.9.9", "new"), 2003) > 0, "one address guessing many accounts is limited");
});

test("model proxy: engines get a stand-in token, the proxy adds the real key and stays on the provider", async () => {
  const { ModelProxy } = await import("../server/src/agents/modelproxy.ts");
  const { ENGINES } = await import("../server/src/agents/engines.ts");
  const { createServer } = await import("node:http");
  const { readFileSync } = await import("node:fs");
  const seen: any[] = [];
  const upstream = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ url: req.url, auth: req.headers.authorization, xkey: req.headers["x-api-key"], body });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: one\n\n");
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const up = `http://127.0.0.1:${(upstream.address() as any).port}`;
  const proxy = new ModelProxy((id) => `secret-of-the-agent-${id}`);
  const front = createServer(async (req, res) => {
    if (!(await proxy.handle(req, res))) res.writeHead(404).end();
  });
  await new Promise<void>((r) => front.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(front.address() as any).port}`;
  try {
    const real = { id: "or", kind: "openai-compatible" as const, baseUrl: `${up}/api/v1`, apiKey: "sk-real-secret", models: ["m"] };
    const w = proxy.wrap("a_1", real, base);
    assert.notEqual(w.provider.apiKey, real.apiKey);
    assert.equal(w.provider.baseUrl, `${base}/llm/${w.token}/v1`);
    // a streamed chat call goes through with the real key and back unchanged
    const r = await fetch(`${w.provider.baseUrl}/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${w.provider.apiKey}`, "content-type": "application/json" }, body: '{"model":"m"}' });
    assert.equal(r.status, 200);
    assert.equal(await r.text(), "data: one\n\ndata: [DONE]\n\n");
    assert.deepEqual(seen.at(-1), { url: "/api/v1/chat/completions", auth: "Bearer sk-real-secret", xkey: undefined, body: '{"model":"m"}' });
    // Anthropic: x-api-key, and the SDK's own /v1 prefix is kept
    const an = proxy.wrap("a_1", { id: "an", kind: "anthropic", baseUrl: up, apiKey: "sk-ant-real", models: [] }, base);
    await fetch(`${an.provider.baseUrl}/v1/messages`, { method: "POST", headers: { "x-api-key": an.provider.apiKey }, body: "{}" });
    assert.equal(seen.at(-1).url, "/v1/messages");
    assert.equal(seen.at(-1).xkey, "sk-ant-real");
    // the path can't leave the provider or escape its base path prefix (including URL-encoded dot segments)
    assert.throws(() => proxy.upstream(real, "v1", "/../../etc"), /bad path/);
    assert.throws(() => proxy.upstream(real, "v1", "/%2e%2e/admin"), /bad path/);
    assert.throws(() => proxy.upstream(real, "v1", "/.%2e/admin"), /bad path/);
    assert.throws(() => proxy.upstream(real, "v1", "/foo%2f..%2fadmin"), /bad path/);
    assert.throws(() => proxy.upstream(real, "v1", "/\\..\\admin"), /bad path/);
    assert.throws(() => proxy.upstream(real, "v1", "-other/chat"), /bad path/);
    assert.equal(new URL(proxy.upstream(real, "v1", "/@evil.example.com/x")).host, new URL(up).host, "an @ in the path stays on the provider");
    // a revoked or unknown token gets nothing
    proxy.revokeAgent("a_1");
    assert.equal((await fetch(`${w.provider.baseUrl}/chat/completions`, { method: "POST", body: "{}" })).status, 401);
    // engine config written to the agent's home holds the stand-in token, never the key
    const home = mkdtempSync(join(tmpdir(), "cc-eng-"));
    const w2 = proxy.wrap("a_2", real, base);
    for (const id of ["hermes", "openclaw", "opencode", "goose", "codex"]) {
      const e = ENGINES.find((x) => x.id === id)!;
      const spec = e.launch({ agentId: "a_2", handle: "pip", home, work: join(home, "work"), model: "m", provider: w2.provider, sandbox: "docker" });
      assert.ok(!JSON.stringify(spec.env).includes("sk-real-secret"), `${id} env`);
    }
    for (const f of [".hermes/config.yaml", ".hermes/.env", ".openclaw/openclaw.json", ".config/opencode/opencode.json"])
      assert.ok(!readFileSync(join(home, f), "utf8").includes("sk-real-secret"), f);
    assert.match(readFileSync(join(home, ".hermes/config.yaml"), "utf8"), /\/llm\/ccm_/);
  } finally {
    front.close();
    upstream.close();
  }
});

test("hermes and openclaw start with the launch script of this version, whatever their image holds", async () => {
  const { ENGINES } = await import("../server/src/agents/engines.ts");
  for (const [id, file] of [["hermes", "cc-hermes-acp"], ["openclaw", "cc-openclaw-acp"]]) {
    const home = mkdtempSync(join(tmpdir(), "cc-launcher-"));
    const spec = ENGINES.find((e) => e.id === id)!.launch({ agentId: "a", handle: "a", home, work: join(home, "work"), model: "m", sandbox: "docker" });
    assert.deepEqual([spec.command, ...spec.args], ["sh", "-c", readFileSync(new URL(`../engines/${id}/${file}`, import.meta.url), "utf8")]);
    rmSync(home, { recursive: true, force: true });
  }
});

test("engine config is never written through a link the agent planted in its home", async () => {
  const { ENGINES, agentDirs } = await import("../server/src/agents/engines.ts");
  const { symlinkSync, writeFileSync, readFileSync, lstatSync, statSync } = await import("node:fs");
  const data = mkdtempSync(join(tmpdir(), "cc-home-"));
  const outside = join(data, "master.key");
  writeFileSync(outside, "VAULT KEY\n");
  const { home, work } = agentDirs(data, "a_x");
  assert.equal(statSync(home).mode & 0o777, 0o700, "home is private");
  const hermes = ENGINES.find((e) => e.id === "hermes")!;
  const opencode = ENGINES.find((e) => e.id === "opencode")!;
  const ctx = { agentId: "a_x", handle: "x", home, work, model: "m", sandbox: "docker" as const, provider: { id: "p", kind: "openai-compatible" as const, baseUrl: "http://x/v1", apiKey: "t", models: ["m"] } };
  // a file swapped for a link
  mkdirSync(join(home, ".hermes"), { recursive: true });
  symlinkSync(outside, join(home, ".hermes", "config.yaml"));
  hermes.launch(ctx);
  assert.equal(readFileSync(outside, "utf8"), "VAULT KEY\n", "target untouched");
  assert.ok(!lstatSync(join(home, ".hermes", "config.yaml")).isSymbolicLink(), "the link was replaced by a real file");
  // a whole folder swapped for a link
  const elsewhere = mkdtempSync(join(tmpdir(), "cc-elsewhere-"));
  mkdirSync(join(home, ".config"), { recursive: true });
  symlinkSync(elsewhere, join(home, ".config", "opencode"));
  opencode.launch(ctx);
  assert.throws(() => readFileSync(join(elsewhere, "opencode.json")), "nothing written through the folder link");
  assert.ok(lstatSync(join(home, ".config", "opencode")).isDirectory());
});

test("agent network limits: settings, docker arguments, and the filter's allow rules", async () => {
  const { egressConfigFromEnv, egressDockerArgs } = await import("../server/src/agents/egress.ts");
  assert.deepEqual(egressConfigFromEnv({}), { mode: "open", allow: [] });
  assert.deepEqual(egressConfigFromEnv({ CIRCLECHAT_AGENT_EGRESS: "none", CIRCLECHAT_AGENT_EGRESS_ALLOW: "github.com" }), { mode: "none", allow: [] });
  assert.deepEqual(egressConfigFromEnv({ CIRCLECHAT_AGENT_EGRESS: "allowlist", CIRCLECHAT_AGENT_EGRESS_ALLOW: "GitHub.com, *.npmjs.org" }).allow, ["github.com", "*.npmjs.org"]);
  assert.throws(() => egressConfigFromEnv({ CIRCLECHAT_AGENT_EGRESS: "allowlist" }), /needs CIRCLECHAT_AGENT_EGRESS_ALLOW/);
  assert.throws(() => egressConfigFromEnv({ CIRCLECHAT_AGENT_EGRESS: "allowlist", CIRCLECHAT_AGENT_EGRESS_ALLOW: "evil.com/x" }), /isn't a host name/);
  assert.deepEqual(egressDockerArgs(null), []);
  const args = egressDockerArgs({ network: "cc-agents-x", proxyUrl: "http://egress:3128" }).join(" ");
  assert.match(args, /--network cc-agents-x --dns 127\.0\.0\.1/);
  assert.match(args, /HTTPS_PROXY=http:\/\/egress:3128/);

  // the filter itself, run for real: CircleChat's own address always, listed hosts on 80/443 only
  const { spawn } = await import("node:child_process");
  const { createServer } = await import("node:http");
  const target = createServer((_q, r) => r.end("hello from circlechat")).listen(0, "127.0.0.1");
  await new Promise((r) => target.once("listening", r));
  const tport = (target.address() as any).port;
  const pport = 20000 + Math.floor(Math.random() * 20000);
  const proc = spawn(process.execPath, [join(import.meta.dirname, "..", "egress", "proxy.mjs")], { env: { PORT: String(pport), ALWAYS: `127.0.0.1:${tport}`, ALLOW: "*.example.com" }, stdio: "pipe" });
  await new Promise((r) => proc.stdout.once("data", r));
  const viaProxy = (url: string) =>
    new Promise<number>((resolve) => {
      const u = new URL(url);
      import("node:http").then(({ request }) =>
        request({ host: "127.0.0.1", port: pport, path: url, headers: { host: u.host } }, (r) => (r.resume(), resolve(r.statusCode!))).on("error", () => resolve(0)).end(),
      );
    });
  const connect = (hostport: string) =>
    new Promise<number>((resolve) => {
      import("node:http").then(({ request }) =>
        request({ host: "127.0.0.1", port: pport, method: "CONNECT", path: hostport })
          .on("connect", (r, sock) => (sock.destroy(), resolve(r.statusCode!)))
          .on("response", (r) => resolve(r.statusCode!))
          .on("error", () => resolve(0))
          .end(),
      );
    });
  try {
    assert.equal(await viaProxy(`http://127.0.0.1:${tport}/mcp/x`), 200, "CircleChat itself");
    assert.equal(await viaProxy(`http://127.0.0.1:${tport + 1}/`), 403, "another port on the same host");
    assert.equal(await viaProxy("http://evil.test/"), 403, "a host not on the list");
    assert.equal(await connect("evil.test:443"), 403);
    assert.equal(await connect("www.example.com:22"), 403, "listed host, wrong port");
    assert.equal(await connect("example.com.evil.test:443"), 403, "suffix trick");
  } finally {
    proc.kill();
    target.close();
  }
});

test("a tool call written as text is spotted; example code for a person is not", async () => {
  const { looksLikeTextToolCall: t } = await import("../server/src/agents/textcall.ts");
  // written-out calls
  assert.ok(t('<tool_call>\n{"name": "remember", "arguments": {"text": "x"}}\n</tool_call>'));
  assert.ok(t("Let me look.\n\n<actions>\n<function=mcp__docs__lookup>\n<parameter=slugs>\n[\"a\"]\n</parameter>"));
  assert.ok(t('<function_calls><invoke name="search"><parameter name="q">x</parameter></invoke></function_calls>'));
  assert.ok(t('[TOOL_CALLS] [{"name": "search", "arguments": {"q": "x"}}]'));
  assert.ok(t('{"name": "remember", "arguments": {"text": "launch is Tuesday"}}'));
  assert.ok(t('```json\n{"name": "github_list_issues", "parameters": {"repo": "a/b"}}\n```'));
  assert.ok(t('I will save that now.\n\n{"name": "remember", "input": {"text": "x"}}'));
  // real answers
  assert.ok(!t("Done. I saved it to team memory."));
  assert.ok(!t('Here is the payload format:\n\n```json\n{"name": "remember", "arguments": {"text": "x"}}\n```\n\nSend that to the API.'));
  assert.ok(!t('Use `<tool_call>` tags in Hermes configs, inside code:\n\n```\n<tool_call>{}</tool_call>\n```'));
  assert.ok(!t('{"plan": "launch", "owner": "maya"}'));
  assert.ok(!t(""));
});

test("head script: off by default, injected first in head without defer or async when set", async () => {
  const { loadHeadScript, withHeadScript } = await import("../server/src/server.ts");
  assert.equal(loadHeadScript(undefined), null);
  assert.equal(loadHeadScript(join(tmpdir(), "no-such-head-script.js")), null);
  const dir = mkdtempSync(join(tmpdir(), "cc-head-"));
  writeFileSync(join(dir, "head.js"), "window.x = 1;");
  assert.equal(String(loadHeadScript(join(dir, "head.js"))), "window.x = 1;");
  const html = String(
    withHeadScript(
      Buffer.from('<html><head><meta charset="utf-8"><script type="module" src="/assets/app.js"></script></head><body></body></html>'),
    ),
  );
  assert.match(html, /<head>\n<script src="\/head\.js"><\/script><meta charset="utf-8">/);
  assert.doesNotMatch(html, /<script[^>]*\/head\.js[^>]*\b(defer|async)\b/i);
  assert.ok(html.indexOf('<script src="/head.js"></script>') < html.indexOf('<script type="module"'));
});

test("the open-source app ships no telemetry", async () => {
  const { readFileSync, existsSync } = await import("node:fs");
  const root = join(import.meta.dirname, "..");
  for (const f of ["web/index.html", "desktop/main.cjs"]) {
    assert.doesNotMatch(readFileSync(join(root, f), "utf8"), /neu\.so|openpanel|glitchtip|sentry_key/i, f);
  }
  assert.equal(existsSync(join(root, "web/public/monitoring.js")), false);
});

test("drafts: keyed by user and chat, capped at 20000 chars, debounced, cleared per user", async () => {
  const { DraftWriter, loadUserDrafts, MAX_DRAFT_LEN } = await import("../web/src/drafts.ts");
  const data = new Map<string, string>();
  const storage = {
    get length() {
      return data.size;
    },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
  const w = new DraftWriter(30, storage);
  w.schedule("u_1", "c_a", "hello");
  w.schedule("u_1", "c_a", "hello world");
  assert.equal(data.size, 0, "write is debounced");
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(loadUserDrafts("u_1", storage), { c_a: "hello world" });
  assert.deepEqual(loadUserDrafts("u_2", storage), {}, "other user does not see drafts");
  // cap at 20,000 characters
  w.schedule("u_1", "c_b", "x".repeat(MAX_DRAFT_LEN + 500));
  w.flushAll();
  assert.equal(loadUserDrafts("u_1", storage).c_b.length, MAX_DRAFT_LEN);
  // user 2 draft stays separate
  w.schedule("u_2", "c_a", "other account draft");
  w.flushAll();
  // clear single chat
  w.clear("u_1", "c_a");
  assert.equal(loadUserDrafts("u_1", storage).c_a, undefined);
  assert.equal(loadUserDrafts("u_1", storage).c_b.length, MAX_DRAFT_LEN);
  // clear all for user 1 on sign-out, leaving user 2 intact
  w.clearUser("u_1");
  assert.deepEqual(loadUserDrafts("u_1", storage), {});
  assert.deepEqual(loadUserDrafts("u_2", storage), { c_a: "other account draft" });
});

test("agent schedule helpers: natural at, cron variants, time zone aliases and actionable errors", () => {
  // Time zone normalization
  assert.equal(normalizeAgentTimeZone(""), "");
  assert.equal(normalizeAgentTimeZone("Europe/Dublin"), "Europe/Dublin");
  assert.equal(normalizeAgentTimeZone("america/new_york"), "America/New_York");
  assert.equal(normalizeAgentTimeZone("EST"), "America/New_York");
  assert.equal(normalizeAgentTimeZone("pst"), "America/Los_Angeles");
  assert.equal(normalizeAgentTimeZone("gmt"), "UTC");
  assert.throws(() => normalizeAgentTimeZone("Mars/Olympus"), /Omit tz.*Europe\/Dublin/);

  // Cron normalization
  assert.equal(normalizeAgentCron("0 9 * * MON-FRI"), "0 9 * * 1-5");
  assert.equal(normalizeAgentCron("30 8 * * mon,wed,fri"), "30 8 * * 1,3,5");
  assert.equal(normalizeAgentCron("0 9 1 JAN *"), "0 9 1 1 *");
  assert.equal(normalizeAgentCron("0 0 9 * * 1-5"), "0 9 * * 1-5");
  assert.equal(normalizeAgentCron("@daily"), "0 0 * * *");
  assert.equal(normalizeAgentCron("@weekly"), "0 0 * * 0");
  assert.throws(() => normalizeAgentCron("09:00"), /Use 5 fields.*0 9 \* \* 1-5/);

  // Natural one-off 'at' parsing relative to Tue 1 Dec 2026 16:00 America/New_York (21:00Z)
  const ref = Date.parse("2026-12-01T21:00:00Z");
  assert.equal(new Date(parseAgentAt("2026-12-02T15:30:00", "America/New_York", ref)).toISOString(), "2026-12-02T20:30:00.000Z");
  assert.equal(new Date(parseAgentAt("2026-12-02 15:30", "America/New_York", ref)).toISOString(), "2026-12-02T20:30:00.000Z");
  assert.equal(new Date(parseAgentAt("2026-12-02 3:30pm", "America/New_York", ref)).toISOString(), "2026-12-02T20:30:00.000Z");
  assert.equal(new Date(parseAgentAt("tomorrow 15:30", "America/New_York", ref)).toISOString(), "2026-12-02T20:30:00.000Z");
  assert.equal(new Date(parseAgentAt("tomorrow at 9am", "America/New_York", ref)).toISOString(), "2026-12-02T14:00:00.000Z");
  assert.equal(new Date(parseAgentAt("17:30", "America/New_York", ref)).toISOString(), "2026-12-01T22:30:00.000Z", "future time today stays today");
  assert.equal(new Date(parseAgentAt("09:00", "America/New_York", ref)).toISOString(), "2026-12-02T14:00:00.000Z", "past time today rolls to tomorrow");
  assert.equal(new Date(parseAgentAt("9am", "America/New_York", ref)).toISOString(), "2026-12-02T14:00:00.000Z");
  assert.equal(parseAgentAt("in 30 minutes", "America/New_York", ref), ref + 30 * 60_000);
  assert.equal(parseAgentAt("+2h", "America/New_York", ref), ref + 2 * 3600_000);
  assert.ok(Number.isNaN(parseAgentAt("25:00", "America/New_York", ref)));
  assert.ok(Number.isNaN(parseAgentAt("2026-02-31T10:00:00", "America/New_York", ref)));
  assert.ok(Number.isNaN(parseAgentAt("sometime next week", "America/New_York", ref)));
});

test("engine configs advertise image input for opencode and openclaw custom providers", async () => {
  const { ENGINES } = await import("../server/src/agents/engines.ts");
  const { readFileSync } = await import("node:fs");
  const home = mkdtempSync(join(tmpdir(), "cc-vision-"));
  const provider = { id: "local", kind: "openai-compatible" as const, baseUrl: "http://127.0.0.1:1/v1", apiKey: "tok", models: ["my-vl-model"] };
  const ctx = { agentId: "a_v", handle: "vis", home, work: join(home, "work"), model: "my-vl-model", provider, sandbox: "local" as const };

  ENGINES.find((e) => e.id === "opencode")!.launch(ctx);
  const ocCfg = JSON.parse(readFileSync(join(home, ".config/opencode/opencode.json"), "utf8"));
  assert.equal(ocCfg.provider.circlechat.models["my-vl-model"].attachment, true);
  assert.deepEqual(ocCfg.provider.circlechat.models["my-vl-model"].modalities.input, ["text", "image"]);

  ENGINES.find((e) => e.id === "openclaw")!.launch(ctx);
  const clawCfg = JSON.parse(readFileSync(join(home, ".openclaw/openclaw.json"), "utf8"));
  assert.deepEqual(clawCfg.models.providers.circlechat.models[0].input, ["text", "image"]);
});

test("voice: feature detection hides dictation in Firefox and Electron", async () => {
  const { isSpeechRecognitionSupported, isSpeechSynthesisSupported, isElectronDesktop } = await import("../web/src/ui/voice.ts");
  class FakeRec {}
  class FakeUtt {}
  assert.equal(isSpeechRecognitionSupported({ SpeechRecognition: FakeRec, navigator: { userAgent: "Chrome/130" } }), true);
  assert.equal(isSpeechRecognitionSupported({ webkitSpeechRecognition: FakeRec, navigator: { userAgent: "Chrome/130" } }), true);
  assert.equal(isSpeechRecognitionSupported({ navigator: { userAgent: "Firefox/130" } }), false);
  assert.equal(isElectronDesktop({ circlechatDesktop: {}, navigator: { userAgent: "Chrome/130" } }), true);
  assert.equal(isSpeechRecognitionSupported({ webkitSpeechRecognition: FakeRec, circlechatDesktop: {} }), false);
  assert.equal(isSpeechRecognitionSupported({ webkitSpeechRecognition: FakeRec, navigator: { userAgent: "Mozilla/5.0 Electron/34.0" } }), false);
  assert.equal(isSpeechSynthesisSupported({ speechSynthesis: { speak() {} }, SpeechSynthesisUtterance: FakeUtt }), true);
  assert.equal(isSpeechSynthesisSupported({}), false);
});

test("voice: settings storage, rate clamping, cursor insertion and voice grouping", async () => {
  const { loadVoiceSettings, saveVoiceSettings, clampSpeechRate, hasSeenMicNotice, markMicNoticeSeen, insertAtCursor, groupVoicesByLanguage } =
    await import("../web/src/ui/voice.ts");
  const map = new Map<string, string>();
  const storage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
  assert.deepEqual(loadVoiceSettings("u1", storage), { recognitionLang: "", voiceUri: "", rate: 1, autoRead: false });
  assert.equal(clampSpeechRate(0.2), 0.8);
  assert.equal(clampSpeechRate(2.4), 1.5);
  assert.equal(clampSpeechRate(1.24), 1.2);
  assert.equal(clampSpeechRate(Number.NaN), 1);

  const saved = saveVoiceSettings("u1", { recognitionLang: "fr-FR", voiceUri: "v1", rate: 1.3, autoRead: true }, storage);
  assert.deepEqual(saved, { recognitionLang: "fr-FR", voiceUri: "v1", rate: 1.3, autoRead: true });
  assert.deepEqual(loadVoiceSettings("u1", storage), saved);
  assert.deepEqual(loadVoiceSettings("u2", storage), { recognitionLang: "", voiceUri: "", rate: 1, autoRead: false });

  assert.equal(hasSeenMicNotice("u1", storage), false);
  markMicNoticeSeen("u1", storage);
  assert.equal(hasSeenMicNotice("u1", storage), true);

  assert.deepEqual(insertAtCursor("hello world", "warm", 6, 6), { text: "hello warm world", caret: 10 });
  assert.deepEqual(insertAtCursor("hello", "world", 5, 5), { text: "hello world", caret: 11 });
  assert.deepEqual(insertAtCursor("hello world", "there", 6, 11), { text: "hello there", caret: 11 });
  assert.deepEqual(insertAtCursor("hello", "!", 5, 5), { text: "hello!", caret: 6 });

  const groups = groupVoicesByLanguage([
    { voiceURI: "a", name: "Zoe", lang: "en-US" },
    { voiceURI: "b", name: "Amelie", lang: "fr-FR" },
    { voiceURI: "c", name: "Alice", lang: "en-GB" },
  ]);
  assert.equal(groups.length, 2);
  assert.deepEqual(
    groups.find((g) => g.lang === "en")?.voices.map((v) => v.name),
    ["Alice", "Zoe"],
  );
});

test("voice: markdownToSpeech table tests", async () => {
  const { markdownToSpeech } = await import("../web/src/ui/voice.ts");
  const cases: [string, string, string][] = [
    ["strips bold, italic, strike and keeps snake_case", "Use **bold**, *italic*, ~~old~~ and `chat_search` now.", "Use bold, italic, old and chat_search now."],
    ["reads link text not URL and drops bare URLs", "See [the pricing page](https://example.com/pricing) or https://example.com/raw today.", "See the pricing page or today."],
    ["keeps image alt text and drops URL", "Look at ![Weekly chart](/api/files/f1) here.", "Look at Weekly chart here."],
    ["skips fenced code blocks", "Here is the fix:\n```ts\nconst x = 1;\n```\nDone.", "Here is the fix:\nCode block skipped.\nDone."],
    ["skips mermaid and chart blocks", "Rollout:\n```mermaid\nflowchart LR\nA-->B\n```\nNext step.", "Rollout:\nDiagram skipped.\nNext step."],
    ["skips chart blocks too", "```chart\nbar 1 2 3\n```", "Diagram skipped."],
    ["reads callout blocks without the leading tone keyword", "```callout\ngood Friday closed **strong**.\n```", "Friday closed strong."],
    [
      "reads small tables row by row",
      "| Plan | Price |\n| --- | --- |\n| Hosted | 29 euros |\n| Plus | 79 euros |",
      "Plan: Hosted, Price: 29 euros. Plan: Plus, Price: 79 euros.",
    ],
    [
      "skips large tables with a note",
      "| A | B |\n| - | - |\n| 1 | a |\n| 2 | b |\n| 3 | c |\n| 4 | d |\n| 5 | e |\n| 6 | f |",
      "Table skipped.",
    ],
    ["drops emoji shortcodes but keeps timestamps", "Launch at 09:00:00 :rocket: :thumbs_up: :+1: ready.", "Launch at 09:00:00 ready."],
    ["turns headings and lists into spoken sentences", "## Status\n- **Signup:** fixed\n- [x] Ship Tuesday", "Status.\nSignup: fixed.\nShip Tuesday."],
    ["strips @ on mentions while keeping emails", "Ask @wren or email maya@lumen.test.", "Ask wren or email maya@lumen.test."],
  ];
  for (const [name, input, expected] of cases) {
    assert.equal(markdownToSpeech(input), expected, name);
  }
});

test("voice: splitIntoSentences keeps abbreviations and caps long chunks", async () => {
  const { splitIntoSentences } = await import("../web/src/ui/voice.ts");
  assert.deepEqual(splitIntoSentences("First sentence. Second one! Is Dr. Smith here? Yes, at 3.14 pm."), [
    "First sentence.",
    "Second one!",
    "Is Dr. Smith here?",
    "Yes, at 3.14 pm.",
  ]);
  const long = "We checked the signup flow, updated the error copy, ran the integration suite, verified the mobile layout, and confirmed the build passes on Node twenty four.";
  const parts = splitIntoSentences(long, 65);
  assert.ok(parts.length >= 3, "splits long sentence into smaller chunks");
  for (const p of parts) assert.ok(p.length <= 65, `chunk within limit: ${p}`);
  assert.equal(parts.join(" ").replace(/\s+/g, " "), long);
});

test("voice: DictationController records in background, Done inserts, Cancel discards, Transcribing caps at 2s", async () => {
  const { DictationController, computeRmsLevel, formatElapsedShort, formatCallTimer } = await import("../web/src/ui/voice.ts");
  assert.equal(formatElapsedShort(0), "0:00");
  assert.equal(formatElapsedShort(7_400), "0:07");
  assert.equal(formatElapsedShort(72_000), "1:12");
  assert.equal(formatCallTimer(0), "00:00");
  assert.equal(formatCallTimer(42_000), "00:42");
  assert.equal(formatCallTimer(72_000), "01:12");

  // Silent audio buffer (all 128) -> 0; loud oscillating buffer -> high normalised level
  assert.equal(computeRmsLevel(new Uint8Array(64).fill(128)), 0);
  const loud = new Uint8Array(64).map((_, i) => (i % 2 === 0 ? 196 : 60));
  assert.ok(computeRmsLevel(loud) > 0.7, "loud buffer yields strong waveform level");

  let now = 0;
  let nextTimer = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const advance = (ms: number) => {
    now += ms;
    while (true) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= now).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      due[1].fn();
    }
  };
  let lastRec: any = null;
  let asyncStop = false;
  const driver: any = {
    createRecognition() {
      lastRec = {
        lang: "",
        continuous: false,
        interimResults: false,
        onstart: null,
        onend: null,
        onerror: null,
        onresult: null,
        stopped: false,
        aborted: false,
        start() {
          this.onstart?.();
        },
        stop() {
          this.stopped = true;
          if (!asyncStop) this.onend?.();
        },
        abort() {
          this.aborted = true;
        },
      };
      return lastRec;
    },
    createUtterance: (t: string) => ({ text: t, lang: "", rate: 1, voice: null, onstart: null, onend: null, onerror: null }),
    synthesis: null,
    setTimeout(fn: () => void, ms: number) {
      const id = nextTimer++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout(id: number) {
      timers.delete(id);
    },
    now: () => now,
  };

  const completed: string[] = [];
  const ctrl = new DictationController({
    driver,
    lang: "en-US",
    onComplete: (t) => completed.push(t),
    onChange: () => {},
  });

  // 1. Background recognition accumulates speech without showing interim or emitting until Done
  ctrl.start();
  assert.equal(ctrl.snapshot.phase, "recording");
  assert.equal(ctrl.snapshot.listening, true);
  advance(3_000);
  assert.ok(ctrl.snapshot.elapsedMs >= 2_500, "elapsed time updates while recording");
  lastRec.onresult({ resultIndex: 0, results: [{ isFinal: false, length: 1, 0: { transcript: "launch is" } }] });
  assert.equal(ctrl.snapshot.interim, "", "no interim transcript exposed during recording");
  assert.deepEqual(completed, [], "nothing inserted before Done");
  lastRec.onresult({ resultIndex: 0, results: [{ isFinal: true, length: 1, 0: { transcript: "launch is Tuesday" } }] });
  assert.deepEqual(completed, [], "still buffered until Done");
  ctrl.finish();
  assert.equal(ctrl.snapshot.phase, "idle");
  assert.deepEqual(completed, ["launch is Tuesday"]);

  // 2. Async finalisation shows Transcribing state for at most 2 seconds
  asyncStop = true;
  ctrl.start();
  lastRec.onresult({ resultIndex: 0, results: [{ isFinal: false, length: 1, 0: { transcript: "ship right after review" } }] });
  ctrl.finish();
  assert.equal(ctrl.snapshot.phase, "transcribing");
  assert.equal(ctrl.snapshot.transcribing, true);
  advance(1_900);
  assert.equal(ctrl.snapshot.phase, "transcribing", "still waiting under 2s");
  advance(200);
  assert.equal(ctrl.snapshot.phase, "idle", "caps transcribing wait at 2s");
  assert.deepEqual(completed, ["launch is Tuesday", "ship right after review"]);
  asyncStop = false;

  // 3. Cancel discards everything heard
  ctrl.start();
  lastRec.onresult({ resultIndex: 0, results: [{ isFinal: true, length: 1, 0: { transcript: "discard me" } }] });
  ctrl.cancel();
  assert.equal(ctrl.snapshot.phase, "idle");
  assert.equal(ctrl.snapshot.error, "");
  assert.equal(completed.length, 2, "cancelled transcript discarded");

  // 4. Done with nothing heard restores composer with short hint
  ctrl.start();
  ctrl.finish();
  assert.equal(ctrl.snapshot.phase, "idle");
  assert.equal(ctrl.snapshot.error, "No speech heard.");

  // 5. 8s of silence with no speech stops quietly with note
  ctrl.start();
  advance(8_000);
  assert.equal(ctrl.snapshot.phase, "idle");
  assert.equal(ctrl.snapshot.error, "No speech heard.");

  // 6. Permission error shows clear guidance
  ctrl.start();
  lastRec.onerror({ error: "not-allowed" });
  assert.equal(ctrl.snapshot.phase, "idle");
  assert.match(ctrl.snapshot.error, /Microphone is blocked/);
});

test("voice: VoiceModeSession state machine transitions, calling, timer, minimise, interrupt, approval and timeouts", async () => {
  const { VoiceModeSession } = await import("../web/src/ui/voice.ts");
  let now = 0;
  let nextTimer = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const advance = async (ms: number) => {
    now += ms;
    while (true) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= now).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      due[1].fn();
      await Promise.resolve();
    }
  };

  let activeRec: any = null;
  let recCount = 0;
  let wakeLocksAcquired = 0;
  let wakeLocksReleased = 0;
  const spoken: any[] = [];
  let cancelCount = 0;

  const driver: any = {
    createRecognition() {
      recCount++;
      const r: any = {
        id: recCount,
        lang: "",
        continuous: false,
        interimResults: false,
        onstart: null,
        onend: null,
        onerror: null,
        onresult: null,
        aborted: false,
        start() {},
        stop() {
          this.onend?.();
        },
        abort() {
          this.aborted = true;
        },
      };
      activeRec = r;
      return r;
    },
    createUtterance(text: string) {
      return { text, lang: "", rate: 1, voice: null, onstart: null, onend: null, onerror: null };
    },
    synthesis: {
      speak(u: any) {
        spoken.push(u);
      },
      cancel() {
        cancelCount++;
      },
      getVoices: () => [{ voiceURI: "v_en", name: "Alex", lang: "en-US" }],
    },
    async requestWakeLock() {
      wakeLocksAcquired++;
      const s = {
        released: false,
        async release() {
          if (!this.released) {
            this.released = true;
            wakeLocksReleased++;
          }
        },
      };
      return s;
    },
    setTimeout(fn: () => void, ms: number) {
      const id = nextTimer++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout(id: number) {
      timers.delete(id);
    },
    now: () => now,
  };

  const sent: string[] = [];
  const states: string[] = [];
  const endedReasons: string[] = [];
  const session = new VoiceModeSession({
    driver,
    agentName: "Wren",
    lang: "en-US",
    voiceUri: "v_en",
    rate: 1.2,
    onSend: async (t) => {
      sent.push(t);
    },
    onChange: (s) => {
      if (states.at(-1) !== s.state) states.push(s.state);
    },
    onEnd: (r) => endedReasons.push(r),
  });

  // Start -> brief Calling state -> Listening + wake lock + call timer
  session.start();
  await Promise.resolve();
  assert.equal(session.snapshot.state, "calling");
  assert.equal(wakeLocksAcquired, 1);
  assert.equal(session.snapshot.minimised, false);
  await advance(700);
  assert.equal(session.snapshot.state, "listening");
  await advance(3_000);
  assert.ok(session.snapshot.elapsedMs >= 3_000, "call timer ticks every second");

  // Minimise and restore keep the call active and timer running
  session.minimise();
  assert.equal(session.snapshot.minimised, true);
  assert.equal(session.snapshot.state, "listening");
  await advance(2_000);
  assert.ok(session.snapshot.elapsedMs >= 5_000, "call timer keeps running while minimised");
  session.restore();
  assert.equal(session.snapshot.minimised, false);

  // Final result + 1.2s silence -> thinking -> sends message and stops recognition
  const firstRec = activeRec;
  firstRec.onresult({ resultIndex: 0, results: [{ isFinal: true, length: 1, 0: { transcript: "What is left for launch?" } }] });
  assert.equal(session.snapshot.userCaption, "What is left for launch?");
  await advance(1_100);
  assert.equal(session.snapshot.state, "listening", "waits full 1.2s");
  await advance(150);
  assert.equal(session.snapshot.state, "thinking");
  assert.deepEqual(sent, ["What is left for launch?"]);
  assert.equal(firstRec.aborted, true, "recognition stopped while thinking");

  // Agent reply arrives -> speaking (recognition paused) -> chunks spoken -> returns to listening
  session.onAgentReply("Two items left. **Signup** is fixed.");
  assert.equal(session.snapshot.state, "speaking");
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].text, "Two items left.");
  assert.equal(spoken[0].rate, 1.2);
  spoken[0].onend?.();
  assert.equal(spoken.length, 2);
  assert.equal(spoken[1].text, "Signup is fixed.");
  const recCountBeforeEnd = recCount;
  spoken[1].onend?.();
  assert.equal(session.snapshot.state, "listening", "resumes listening after speech ends");
  assert.equal(recCount, recCountBeforeEnd + 1);

  // Interrupt during speaking immediately cancels synthesis and listens again
  activeRec.onresult({ resultIndex: 0, results: [{ isFinal: true, length: 1, 0: { transcript: "Tell me more" } }] });
  await advance(1_200);
  session.onAgentReply("Sentence one. Sentence two.");
  assert.equal(session.snapshot.state, "speaking");
  const cancelsBefore = cancelCount;
  session.interrupt();
  assert.ok(cancelCount > cancelsBefore, "interrupt cancels synthesis");
  assert.equal(session.snapshot.state, "listening");

  // Mute and unmute
  session.toggleMute();
  assert.equal(session.snapshot.state, "muted");
  session.toggleMute();
  assert.equal(session.snapshot.state, "listening");

  // Approval card transitions to approval state, speaks notice, and minimising lets user read chat while call stays open
  activeRec.onresult({ resultIndex: 0, results: [{ isFinal: true, length: 1, 0: { transcript: "Post the tweet" } }] });
  await advance(1_200);
  session.onAgentNeedsApproval();
  assert.equal(session.snapshot.state, "approval");
  assert.equal(session.snapshot.approvalNote, "Wren needs your approval in the chat.");
  assert.equal(spoken.at(-1).text, "Wren needs your approval in the chat.");
  spoken.at(-1).onend?.();
  assert.equal(session.snapshot.state, "approval", "stays on approval screen until user acts");
  session.minimise();
  assert.equal(session.snapshot.minimised, true);
  session.onAgentReply("Posted to X.");
  assert.equal(session.snapshot.state, "speaking", "agent reply after minimised approval resumes speech");
  spoken.at(-1).onend?.();
  assert.equal(session.snapshot.state, "listening");

  // Tab hidden > 30s ends cleanly, preserves final elapsedMs and releases wake lock
  session.onVisibilityChange(true);
  await advance(29_000);
  assert.equal(session.snapshot.state, "listening");
  session.onVisibilityChange(false); // came back in time
  await advance(5_000);
  assert.equal(session.snapshot.state, "listening");
  session.onVisibilityChange(true);
  await advance(30_000);
  assert.equal(session.snapshot.state, "ended");
  assert.equal(session.snapshot.endReason, "tab_hidden");
  assert.equal(session.snapshot.minimised, false);
  assert.ok(session.snapshot.elapsedMs >= 60_000, "preserves final call duration");
  assert.deepEqual(endedReasons, ["tab_hidden"]);
  assert.equal(wakeLocksReleased, wakeLocksAcquired);

  // Separate session: 2 minutes with no speech ends cleanly
  const s2 = new VoiceModeSession({
    driver,
    agentName: "Wren",
    lang: "en-US",
    onSend: async () => {},
    onChange: () => {},
  });
  s2.start();
  await advance(700);
  assert.equal(s2.snapshot.state, "listening");
  await advance(119_000);
  assert.equal(s2.snapshot.state, "listening");
  await advance(1_500);
  assert.equal(s2.snapshot.state, "ended");
  assert.equal(s2.snapshot.endReason, "no_speech");
});

test("push subscription validation blocks internal, loopback, metadata and credentialed endpoints", async () => {
  const { validatePushSubscription } = await import("../server/src/push.ts");
  const keys = { p256dh: "A".repeat(40), auth: "B".repeat(20) };

  // Public push service endpoints remain valid
  for (const good of [
    "https://fcm.googleapis.com/fcm/send/abc123",
    "https://updates.push.services.mozilla.com/wpush/v2/xyz",
    "https://push.test/sub/1",
  ]) {
    const out = validatePushSubscription({ endpoint: good, keys });
    assert.equal(out.endpoint, good);
  }

  // Loopback, private, link-local/metadata, local/internal hostnames, single-label names, and credentials are rejected
  for (const bad of [
    "https://localhost/push",
    "https://sub.localhost/push",
    "https://127.0.0.1/push",
    "https://[::1]/push",
    "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.1/push",
    "https://172.16.0.1/push",
    "https://192.168.1.1/push",
    "https://metadata.google.internal/computeMetadata/v1",
    "https://host.docker.internal/push",
    "https://printer.local/push",
    "https://bproxy/push",
    "https://user:pass@fcm.googleapis.com/fcm/send/abc",
  ]) {
    assert.throws(() => validatePushSubscription({ endpoint: bad, keys }), /public internet host|credentials/i, `should reject ${bad}`);
  }
});

test("github connection tool rejects repo path traversal and invalid issue numbers", async () => {
  const { openDb } = await import("../server/src/db.ts");
  const { Vault } = await import("../server/src/crypto.ts");
  const { Bus } = await import("../server/src/bus.ts");
  const { Services } = await import("../server/src/services.ts");
  const { Gateway } = await import("../server/src/gateway.ts");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { randomBytes } = await import("node:crypto");

  const dir = mkdtempSync(join(tmpdir(), "cc-gh-unit-"));
  const db = openDb(join(dir, "test.db"));
  try {
    const bus = new Bus();
    const svc = new Services(db, bus);
    const vault = new Vault(randomBytes(32).toString("base64url"));
    const gw = new Gateway(db, svc, vault, { dataDir: dir });
    db.prepare(
      `INSERT INTO agents(id, handle, name, role_title, style, colour, engine, model, instructions, autonomy, sandbox, email, budget_cents, created_by, created_at)
       VALUES('a_1','pip','Pip','Helper','classic','coral','hermes','','','act','local','pip@agents.local',0,'u_1',1)`,
    ).run();
    const chatId = svc.createChat("group", "Dev", "u_1", [{ type: "agent", id: "a_1" }]);
    const sid = gw.putSecret("gh", "ghp_" + "x".repeat(36));
    db.prepare(
      `INSERT INTO connections(id, app, name, identity, owner_user_id, secret_id, config, status, created_at)
       VALUES('conn_gh','github','GitHub','agent','',?,'{"apiBase":"http://127.0.0.1:1"}','ok',1)`,
    ).run(sid);
    gw.setGrants("connection", "conn_gh", [{ type: "workspace" }]);

    const ctx = { agent: svc.agent("a_1")!, chatId, requester: { type: "user", id: "u_1" } };
    for (const badRepo of ["../user", "../..", "owner/..", "./repo", "owner/."]) {
      const res = await gw.call("github_list_issues", { repo: badRepo }, ctx);
      assert.equal(res.isError, true, `should reject repo ${badRepo}`);
      assert.match(res.text, /owner\/name/);
    }
    const badNum = await gw.call("github_get_issue", { repo: "lumen/site", number: "not-a-number" }, ctx);
    assert.equal(badNum.isError, true);
    assert.match(badNum.text, /positive integer/);
    await gw.closeAll();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
