// SPDX-License-Identifier: AGPL-3.0-only
// Tests for Agent Approvals ("Ask first" vs "Work on its own"), workspace switch,
// admin always-ask list, audit logging, chat auto-action notes, and role checks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { startApp, setupOwner, Client, mockAgent, agentReply, waitFor } from "./helpers.ts";
import {
  DEFAULT_ALWAYS_ASK_RULES,
  matchesAlwaysAsk,
  resolveToolApproval,
  type AlwaysAskRule,
  type ToolDecision,
} from "../server/src/approvals.ts";

test("approval decision table: rule x mode x workspace toggle x always-ask list x block", () => {
  const cases: {
    name: string;
    rule: ToolDecision;
    autonomy: "ask" | "act" | "auto";
    autoEnabled: boolean;
    alwaysAskMatched: boolean;
    wantAction: ToolDecision;
    wantAutoBypassed: boolean;
  }[] = [
    // Block always wins regardless of mode or always-ask
    { name: "block in ask", rule: "block", autonomy: "ask", autoEnabled: true, alwaysAskMatched: false, wantAction: "block", wantAutoBypassed: false },
    { name: "block in act", rule: "block", autonomy: "act", autoEnabled: true, alwaysAskMatched: false, wantAction: "block", wantAutoBypassed: false },
    { name: "block in auto", rule: "block", autonomy: "auto", autoEnabled: true, alwaysAskMatched: false, wantAction: "block", wantAutoBypassed: false },
    { name: "block in auto + alwaysAsk", rule: "block", autonomy: "auto", autoEnabled: true, alwaysAskMatched: true, wantAction: "block", wantAutoBypassed: false },
    // Off stays off
    { name: "off in auto", rule: "off", autonomy: "auto", autoEnabled: true, alwaysAskMatched: false, wantAction: "off", wantAutoBypassed: false },
    // Allow stays allow (not marked autoBypassed)
    { name: "allow in ask", rule: "allow", autonomy: "ask", autoEnabled: true, alwaysAskMatched: false, wantAction: "allow", wantAutoBypassed: false },
    { name: "allow in auto", rule: "allow", autonomy: "auto", autoEnabled: true, alwaysAskMatched: false, wantAction: "allow", wantAutoBypassed: false },
    // Ask in ask/act still asks
    { name: "ask in ask", rule: "ask", autonomy: "ask", autoEnabled: true, alwaysAskMatched: false, wantAction: "ask", wantAutoBypassed: false },
    { name: "ask in act", rule: "ask", autonomy: "act", autoEnabled: true, alwaysAskMatched: false, wantAction: "ask", wantAutoBypassed: false },
    // Ask in auto bypasses ONLY when autoEnabled && !alwaysAskMatched
    { name: "ask in auto -> runs without asking", rule: "ask", autonomy: "auto", autoEnabled: true, alwaysAskMatched: false, wantAction: "allow", wantAutoBypassed: true },
    { name: "ask in auto + workspace off -> still asks", rule: "ask", autonomy: "auto", autoEnabled: false, alwaysAskMatched: false, wantAction: "ask", wantAutoBypassed: false },
    { name: "ask in auto + alwaysAsk -> still asks", rule: "ask", autonomy: "auto", autoEnabled: true, alwaysAskMatched: true, wantAction: "ask", wantAutoBypassed: false },
  ];

  for (const tc of cases) {
    const got = resolveToolApproval({
      rule: tc.rule,
      autonomy: tc.autonomy,
      autoEnabled: tc.autoEnabled,
      alwaysAskMatched: tc.alwaysAskMatched,
    });
    assert.deepEqual(got, { action: tc.wantAction, autoBypassed: tc.wantAutoBypassed }, tc.name);
  }
});

test("always-ask preset matching: tools, destructive tag, payment tag, custom tags, reads unaffected", () => {
  assert.ok(matchesAlwaysAsk({ name: "email_send", category: "write" }, DEFAULT_ALWAYS_ASK_RULES));
  // a connected Gmail or Outlook sends as a person, so the same rule holds. A draft goes nowhere.
  for (const name of ["gmail_send_message", "gmail_send_email", "gmail_send_draft", "gmail_reply_to_thread", "gmail_forward_message", "outlook_send_email", "outlook_reply_email", "outlook_mail_send_message"])
    assert.ok(matchesAlwaysAsk({ name, category: "write" }, DEFAULT_ALWAYS_ASK_RULES), name);
  for (const name of ["gmail_create_email_draft", "gmail_add_label_to_email", "outlook_send_teams_chat_message", "slack_send_message"])
    assert.equal(matchesAlwaysAsk({ name, category: "write" }, DEFAULT_ALWAYS_ASK_RULES), null, name);
  assert.equal(matchesAlwaysAsk({ name: "gmail_list_send_as", category: "read" }, DEFAULT_ALWAYS_ASK_RULES), null);
  assert.ok(matchesAlwaysAsk({ name: "browser_fill_login", category: "core" }, DEFAULT_ALWAYS_ASK_RULES));
  assert.ok(matchesAlwaysAsk({ name: "browser_fill_code", category: "core" }, DEFAULT_ALWAYS_ASK_RULES));
  assert.ok(matchesAlwaysAsk({ name: "browser_upload", category: "core" }, DEFAULT_ALWAYS_ASK_RULES));
  assert.ok(matchesAlwaysAsk({ name: "pipedrive_delete_deal", category: "write", tags: ["destructiveHint"] }, DEFAULT_ALWAYS_ASK_RULES));
  assert.ok(matchesAlwaysAsk({ name: "acme_remove_record", category: "write", tags: [] }, DEFAULT_ALWAYS_ASK_RULES));
  assert.ok(matchesAlwaysAsk({ name: "stripe_create_refund", category: "write", tags: [] }, DEFAULT_ALWAYS_ASK_RULES));
  assert.ok(matchesAlwaysAsk({ name: "stripe_post", category: "write", tags: [] }, DEFAULT_ALWAYS_ASK_RULES));
  // Non-matching write tool (e.g. create deal) is NOT on the default always-ask list
  assert.equal(matchesAlwaysAsk({ name: "pipedrive_create_deal", category: "write", tags: ["createHint"] }, DEFAULT_ALWAYS_ASK_RULES), null);
  // Read tools are NOT gated by tag presets
  assert.equal(matchesAlwaysAsk({ name: "stripe_get", category: "read", tags: ["payment"] }, DEFAULT_ALWAYS_ASK_RULES), null);
  // Custom tag rule matches tag or name
  const custom: AlwaysAskRule[] = [{ id: "c1", kind: "tag", value: "billing" }];
  assert.ok(matchesAlwaysAsk({ name: "crm_sync", category: "write", tags: ["billing"] }, custom));
});

test("Work on its own end to end: auto-run chat note, audit log, always-ask & block guard rails, workspace toggle, roles", async () => {
  // Tiny local HTTP API to serve as a connected app (POST = write/Ask, DELETE = danger/Block, GET = read/Allow)
  const calls: string[] = [];
  const apiServer: Server = createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, method: req.method, path: req.url }));
  });
  await new Promise<void>((r) => apiServer.listen(0, "127.0.0.1", r));
  const port = (apiServer.address() as AddressInfo).port;

  const h = await startApp({ approvalTtlMs: 30_000 });
  try {
    const owner = await setupOwner(h);
    await owner.post("/api/users", { email: "builder@t.co", name: "Builder", role: "builder", password: "password123" });
    await owner.post("/api/users", { email: "member@t.co", name: "Member", role: "member", password: "password123" });
    const builder = new Client(h.url);
    const member = new Client(h.url);
    await builder.post("/api/login", { email: "builder@t.co", password: "password123" });
    await member.post("/api/login", { email: "member@t.co", password: "password123" });

    const pip = await mockAgent(owner, "pip", { name: "Pip" });
    const chat = (await owner.post("/api/chats", { name: "Ops", users: [], agents: [pip.id] })).json.chat;

    // Connect two HTTP apps: Acme CRM (acme_post = Ask, acme_delete = Block) and Stripe (stripe_post = Ask + matches payment tag!)
    const acme = (
      await owner.post("/api/connections", {
        app: "http",
        name: "Acme",
        baseUrl: `http://127.0.0.1:${port}`,
        secret: "tok",
        identity: "agent",
      })
    ).json.connection;
    await owner.put(`/api/connections/${acme.id}/grants`, { grants: [{ type: "chat", id: chat.id }] });

    const stripe = (
      await owner.post("/api/connections", {
        app: "http",
        name: "Stripe",
        baseUrl: `http://127.0.0.1:${port}`,
        secret: "tok",
        identity: "agent",
      })
    ).json.connection;
    await owner.put(`/api/connections/${stripe.id}/grants`, { grants: [{ type: "chat", id: chat.id }] });

    // 1. Default settings: autoApprovalsEnabled = true, 6 preset alwaysAskRules
    const initSet = await owner.get("/api/settings");
    assert.equal(initSet.json.autoApprovalsEnabled, true);
    assert.equal(initSet.json.alwaysAskRules.length, DEFAULT_ALWAYS_ASK_RULES.length);

    // 2. Role checks: member cannot switch agent autonomy or change settings; builder cannot change workspace approval settings
    assert.equal((await member.patch(`/api/agents/${pip.id}`, { autonomy: "auto" })).status, 403);
    assert.equal((await member.put("/api/settings", { autoApprovalsEnabled: false })).status, 403);
    assert.equal((await builder.put("/api/settings", { autoApprovalsEnabled: false })).status, 403);

    // 3. Builder switches Pip to Work on its own -> recorded in tool log + agent activity with who did it
    const sw = await builder.patch(`/api/agents/${pip.id}`, { autonomy: "auto" });
    assert.equal(sw.status, 200);
    assert.equal(sw.json.agent.autonomy, "auto");

    const logAfterSwitch = (await owner.get("/api/toollog")).json.calls;
    const auditEntry = logAfterSwitch.find((x: any) => x.tool === "agent.approvals" && x.agentId === pip.id);
    assert.ok(auditEntry, "switching to Work on its own recorded in tool log");
    assert.equal(auditEntry.asIdentity, "Builder");
    assert.match(auditEntry.approval, /Builder set Work on its own/);

    const actAfterSwitch = (await builder.get(`/api/agents/${pip.id}/activity`)).json.activity;
    assert.ok(actAfterSwitch.some((e: any) => /Builder changed approvals/.test(e.text)), "change recorded in agent activity");

    // 4. Pip (auto) runs acme_post (rule: Ask, NOT on always-ask) -> runs WITHOUT approval card, posts one-line auto_action note!
    const m1 = (await owner.post(`/api/chats/${chat.id}/messages`, { body: '!tool acme_post {"path":"/deals","body":{"title":"New"}}' })).json.message;
    const r1 = await agentReply(owner, chat.id, pip.id, m1.ts);
    assert.match(r1.body, /"ok":true/);
    assert.equal((await owner.get("/api/approvals?state=pending")).json.approvals.length, 0, "no approval card created");

    const msgs1 = (await owner.get(`/api/chats/${chat.id}/messages`)).json.messages;
    const autoNote = msgs1.find((m: any) => m.kind === "auto_action" && m.meta?.tool === "acme_post");
    assert.ok(autoNote, "chat has one-line auto_action note");
    assert.equal(autoNote.body, "Pip did this without asking: add or send something in Acme");

    const logAfterRun = (await owner.get("/api/toollog")).json.calls;
    assert.ok(logAfterRun.some((x: any) => x.tool === "acme_post" && x.approval === "auto (works on its own)"));

    // 5. Block ALWAYS holds even for auto agent (acme_delete is danger -> Block)
    const mBlock = (await owner.post(`/api/chats/${chat.id}/messages`, { body: '!tool acme_delete {"path":"/deals/1"}' })).json.message;
    const rBlock = await agentReply(owner, chat.id, pip.id, mBlock.ts);
    assert.match(rBlock.body, /Blocked/);
    assert.ok(!calls.some((c) => c.startsWith("DELETE ")), "blocked tool never executed");

    // 6. Always-ask list ALWAYS holds even for auto agent (stripe_post matches payment tag preset!)
    const mPay = (await owner.post(`/api/chats/${chat.id}/messages`, { body: '!tool stripe_post {"path":"/v1/charges","body":{"amount":500}}' })).json.message;
    const apPay = await waitFor(
      async () => (await owner.get("/api/approvals?state=pending")).json.approvals.find((a: any) => a.detail?.tool === "stripe_post"),
      "always-ask approval card for payment tool",
    );
    assert.match(apPay.detail.alwaysAskReason, /Payment/i);
    await owner.post(`/api/approvals/${apPay.id}/decide`, { decision: "deny", reason: "check amount" });
    await agentReply(owner, chat.id, pip.id, mPay.ts);

    // 7. Admin adds custom tool rule ("acme_post") to always-ask list -> now acme_post ALSO shows approval card even for auto Pip!
    const nextRules = [...initSet.json.alwaysAskRules, { id: "custom_acme", kind: "tool", value: "acme_post", label: "Acme writes" }];
    const updRules = await owner.put("/api/settings", { alwaysAskRules: nextRules });
    assert.equal(updRules.status, 200);
    assert.ok(updRules.json.alwaysAskRules.some((r: any) => r.value === "acme_post"));

    const mCustom = (await owner.post(`/api/chats/${chat.id}/messages`, { body: '!tool acme_post {"path":"/deals","body":{"title":"Gated"}}' })).json.message;
    const apCustom = await waitFor(
      async () => (await owner.get("/api/approvals?state=pending")).json.approvals.find((a: any) => a.detail?.tool === "acme_post"),
      "custom always-ask approval card",
    );
    await owner.post(`/api/approvals/${apCustom.id}/decide`, { decision: "allow_once" });
    await agentReply(owner, chat.id, pip.id, mCustom.ts);

    // Restore defaults (removes acme_post)
    const rst = await owner.put("/api/settings", { resetAlwaysAskRules: true });
    assert.equal(rst.json.alwaysAskRules.length, DEFAULT_ALWAYS_ASK_RULES.length);

    // 8. Admin turns workspace switch OFF -> existing auto agent asks again, and builders cannot switch another agent to auto
    await owner.put("/api/settings", { autoApprovalsEnabled: false });
    const w2 = await mockAgent(owner, "wren", { name: "Wren" });
    assert.equal((await builder.patch(`/api/agents/${w2.id}`, { autonomy: "auto" })).status, 400);

    const mOff = (await owner.post(`/api/chats/${chat.id}/messages`, { body: '!tool acme_post {"path":"/deals","body":{"title":"Paused auto"}}' })).json.message;
    const apOff = await waitFor(
      async () => (await owner.get("/api/approvals?state=pending")).json.approvals.find((a: any) => a.detail?.tool === "acme_post"),
      "approval card when workspace auto toggle is off",
    );
    await owner.post(`/api/approvals/${apOff.id}/decide`, { decision: "deny" });
    await agentReply(owner, chat.id, pip.id, mOff.ts);
  } finally {
    await h.close();
    await new Promise<void>((r) => {
      apiServer.closeAllConnections?.();
      apiServer.close(() => r());
    });
  }
});
