// SPDX-License-Identifier: AGPL-3.0-only
// Real Composio API verification script (not part of `npm test`).
// Requires COMPOSIO_API_KEY in the environment. Never prints or logs the key.
// Usage: node test/real/real-composio.ts
import assert from "node:assert/strict";
import { startApp, setupOwner, mockAgent, agentReply } from "../helpers.ts";

const apiKey = (process.env.COMPOSIO_API_KEY ?? "").trim();
if (!apiKey) {
  console.error("COMPOSIO_API_KEY is required in the environment.");
  process.exit(1);
}

let composioCalls = 0;
const countingFetch: typeof fetch = async (input, init) => {
  composioCalls++;
  return fetch(input, init);
};

const h = await startApp({ composioFetch: countingFetch });
let pendingOAuthCaId = "";

try {
  const c = await setupOwner(h);

  // 1. Save the real Composio key and refresh the full catalog
  const saveRes = await c.put("/api/catalog/key", { apiKey });
  assert.equal(saveRes.status, 200, `save key failed: ${JSON.stringify(saveRes.json)}`);
  assert.ok(!JSON.stringify(saveRes.json).includes(apiKey), "API key must never appear in response");

  const refRes = await c.post("/api/catalog/refresh");
  assert.equal(refRes.status, 200, `catalog refresh failed: ${JSON.stringify(refRes.json)}`);
  const count = Number(refRes.json.count ?? 0);
  console.log(`Catalog refreshed: ${count} visible apps`);
  assert.ok(count > 1000, `expected > 1000 apps, got ${count}`);

  // 2. Find a real no-auth toolkit (prefer hackernews) and connect it
  const searchNoAuth = await c.get("/api/catalog?q=hacker");
  let noAuthApp = (searchNoAuth.json.apps as any[]).find((a) => a.slug === "hackernews" && a.noAuth);
  if (!noAuthApp) {
    const fallbackRow = h.app.db
      .prepare("SELECT slug, name FROM catalog_apps WHERE deprecated = 0 AND no_auth = 1 AND tools_count > 0 ORDER BY rank ASC LIMIT 1")
      .get() as { slug: string; name: string } | undefined;
    assert.ok(fallbackRow, "expected at least one no-auth toolkit with tools in the catalog");
    noAuthApp = { slug: fallbackRow.slug, name: fallbackRow.name };
  }

  const connRes = await c.post("/api/catalog/connect", { slug: noAuthApp.slug, identity: "agent" });
  assert.equal(connRes.status, 200, `connect ${noAuthApp.slug} failed: ${JSON.stringify(connRes.json)}`);
  assert.equal(connRes.json.mode, "connected");
  const conn = connRes.json.connection;
  const tools: any[] = conn.config?.tools ?? [];
  const enabled: string[] = conn.config?.enabledTools ?? [];
  assert.ok(tools.length > 0 && enabled.length > 0, `expected tools on ${noAuthApp.slug}`);

  // Pick a read tool with no required arguments (e.g. hackernews_get_best_stories or hackernews_get_top_stories)
  const fullRow = h.app.db.prepare("SELECT config FROM connections WHERE id = ?").get(conn.id) as { config: string };
  const fullTools: any[] = JSON.parse(fullRow.config).tools ?? [];
  const readTool =
    fullTools.find(
      (t) =>
        enabled.includes(t.toolName) &&
        t.category === "read" &&
        (!Array.isArray(t.inputSchema?.required) || t.inputSchema.required.length === 0),
    ) ?? fullTools.find((t) => enabled.includes(t.toolName) && t.category === "read");
  assert.ok(readTool, `expected a read tool on ${noAuthApp.slug}`);

  // Run the read tool end-to-end through a real mock-engine agent and the MCP gateway
  const pip = await mockAgent(c, "pip");
  const chat = (await c.post("/api/chats", { dmAgent: pip.id })).json.chat;
  await c.put(`/api/connections/${conn.id}/grants`, { grants: [{ type: "chat", id: chat.id }] });

  const ask = (await c.post(`/api/chats/${chat.id}/messages`, { body: `!tool ${readTool.toolName} {}` })).json.message;
  const reply = await agentReply(c, chat.id, pip.id, ask.ts, 30_000);
  assert.match(reply.body, /BEGIN UNTRUSTED APP DATA/, "agent received untrusted-wrapped tool output");
  assert.ok(!/Error:/i.test(reply.body), `tool execution returned error: ${reply.body.slice(0, 300)}`);

  const log = (await c.get("/api/toollog")).json.calls as any[];
  const entry = log.find((e) => e.tool === readTool.toolName && e.status === "ok");
  assert.ok(entry, "tool call recorded in tool log");
  assert.ok(entry.requestId, "Composio request id recorded in tool log");
  console.log(`Executed no-auth read tool ${readTool.toolName} (${noAuthApp.name}) via mock agent: OK (requestId=${entry.requestId})`);

  // 3. Start a real Connect Link for a managed OAuth toolkit (do not complete it)
  const oauthRow = h.app.db
    .prepare(
      "SELECT slug, name FROM catalog_apps WHERE deprecated = 0 AND no_auth = 0 AND managed_auth_schemes LIKE '%OAUTH2%' AND slug NOT IN ('gmail','googlecalendar','googledrive','googlesheets','googledocs','github','slack','notion','linear','hubspot') ORDER BY rank ASC LIMIT 1",
    )
    .get() as { slug: string; name: string } | undefined;
  assert.ok(oauthRow, "expected a managed OAuth toolkit in the catalog");

  const savedCookie = c.cookie;
  const linkRes = await c.post("/api/catalog/connect", { slug: oauthRow.slug, identity: "agent" });
  c.cookie = savedCookie; // restore cc_session after connect sets cc_cat_bind cookie
  assert.equal(linkRes.status, 200, `start Connect Link for ${oauthRow.slug} failed: ${JSON.stringify(linkRes.json)}`);
  assert.equal(linkRes.json.mode, "redirect");
  const redirectUrl = new URL(linkRes.json.url);
  assert.equal(redirectUrl.protocol, "https:", "Connect Link must be https");
  console.log(`Started Connect Link for ${oauthRow.name} (${oauthRow.slug}): ${redirectUrl.origin}${redirectUrl.pathname}`);

  // Clean up the pending INITIALIZING connected account at Composio so the project stays tidy
  const stateRow = h.app.db.prepare("SELECT connected_account_id FROM catalog_states ORDER BY expires_at DESC LIMIT 1").get() as { connected_account_id?: string } | undefined;
  pendingOAuthCaId = stateRow?.connected_account_id ?? "";
  if (pendingOAuthCaId) {
    await h.app.composio.deleteConnectedAccount(pendingOAuthCaId).catch(() => {});
  }

  // Verify call counters & secret hygiene
  const status = (await c.get("/api/catalog/status")).json;
  assert.ok(status.callsToday >= 1, "daily call counter incremented");
  assert.ok(!JSON.stringify(status).includes(apiKey), "API key not in status");
  console.log(`Catalog tool calls counted today: ${status.callsToday} (this month: ${status.callsMonth})`);
  console.log(`Total Composio API calls made: ${composioCalls}`);
} finally {
  await h.close();
}
