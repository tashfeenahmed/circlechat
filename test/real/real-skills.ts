// SPDX-License-Identifier: AGPL-3.0-only
// Real agent with the skills library (not part of `npm test`: it makes model calls).
//   node test/real/real-skills.ts opencode
// Env: LOCAL_MODEL_URL, LOCAL_MODEL, LOCAL_MODEL_KEY as in real-engines.ts
import assert from "node:assert/strict";
import { setupOwner, startApp, waitFor } from "../helpers.ts";

const engine = process.argv[2] ?? "opencode";
const docker = process.env.SANDBOX === "docker" || ["hermes", "openclaw"].includes(engine);
const h = await startApp({ baseDir: docker ? new URL("../../.test-data", import.meta.url).pathname : undefined, turnTimeoutMs: 180_000 });
let failed = false;
try {
  const c = await setupOwner(h);
  h.app.gateway.agentReachableUrl = docker ? h.url.replace("127.0.0.1", "host.docker.internal") : h.app.gateway.agentReachableUrl;
  h.app.upsertProvider({ id: "local", kind: "openai-compatible", baseUrl: process.env.LOCAL_MODEL_URL!, apiKey: process.env.LOCAL_MODEL_KEY ?? "", models: [process.env.LOCAL_MODEL!], label: "Local model" });
  const agent = (await c.post("/api/agents", { name: "Mira", handle: "mira", engine, sandbox: docker ? "docker" : "local", model: process.env.LOCAL_MODEL, modelProvider: "local", provider: "local", roleTitle: "Support" })).json.agent;
  const chatId = (await c.post("/api/chats", { dmAgent: agent.id })).json.chat.id;
  const idle = () => waitFor(() => !h.app.db.prepare("SELECT 1 FROM deliveries WHERE state IN ('queued','injected')").get(), "the agent is done", 170_000);
  const last = async () => (await c.get(`/api/chats/${chatId}/messages`)).json.messages.filter((m: any) => m.authorType === "agent" && m.kind === "text").at(-1);
  const made = await c.post("/api/skills", {
    name: "refund-replies",
    title: "Refund replies",
    description: "Use when a customer asks for a refund.",
    body: "1. Thank them by first name.\n2. Say that refunds take 5 working days.\n3. Always add the reference line: `REF-LUMEN-77`.\n4. End with: Warm wishes, the Lumen team.",
  });
  assert.equal(made.status, 200, JSON.stringify(made.json));

  await c.post(`/api/chats/${chatId}/messages`, { body: "Bea Olsen wants her money back for order 12. Write the reply for me." });
  await idle();
  const a = await last();
  console.log("Nobody named the skill. Answer:\n" + a.body + "\n  used:", JSON.stringify(a.meta.skills));
  assert.match(a.body, /REF-LUMEN-77/);
  assert.match(a.body, /5 working days/);
  assert.equal(a.meta.skills?.[0]?.title, "Refund replies");

  await c.post(`/api/chats/${chatId}/messages`, { body: "Good. Save this as a team skill: when a parcel is late, say sorry, ask for the order number, and promise an answer within one day." });
  const ap = await waitFor(async () => ((await c.get("/api/approvals")).json.approvals ?? []).find((x: any) => x.state === "pending" && x.detail?.skill), "the save card", 170_000);
  console.log(`\nCard: ${ap.title}\n  ${ap.detail.skill.name}: ${ap.detail.skill.description}\n${ap.detail.skill.body}`);
  assert.equal(h.app.skills.list().length, 1, "nothing is saved before a person says yes");
  const yes = await c.post(`/api/approvals/${ap.id}/decide`, { decision: "allow_once" });
  assert.equal(yes.status, 200, JSON.stringify(yes.json));
  await idle();
  assert.equal(h.app.skills.list().length, 2);
  if (process.env.DEBUG) console.log(JSON.stringify(h.app.db.prepare("SELECT * FROM tool_calls WHERE tool LIKE 'skill%'").all(), null, 1), JSON.stringify((await c.get(`/api/chats/${chatId}/messages`)).json.messages.slice(-5).map((m: any) => [m.ts, m.authorType, m.kind, m.body.slice(0, 200)]), null, 1));
  console.log("\nAfter Save:", (await last()).body, "\n\nPASS");
} catch (e) {
  failed = true;
  console.error("FAIL", e);
} finally {
  await h.close();
  process.exit(failed ? 1 : 0);
}
