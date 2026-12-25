// SPDX-License-Identifier: AGPL-3.0-only
// One whole story with a real agent and a fake app catalog (not part of `npm test`: it makes model calls):
// ask for something, sign in from the card, the agent goes on by itself, mail comes in, make a new agent.
//   node test/real/real-setup.ts opencode
// Env: LOCAL_MODEL_URL, LOCAL_MODEL, LOCAL_MODEL_KEY as in real-engines.ts
import assert from "node:assert/strict";
import { setupOwner, startApp, waitFor } from "../helpers.ts";
import { startFakeCatalog } from "../fakeCatalog.ts";

const engine = process.argv[2] ?? "opencode";
const cat = await startFakeCatalog();
process.env.CIRCLECHAT_PUBLIC_URL = "https://chat.lumen.test";
const docker = process.env.SANDBOX === "docker" || ["hermes", "openclaw"].includes(engine);
const h = await startApp({ baseDir: docker ? new URL("../../.test-data", import.meta.url).pathname : undefined, turnTimeoutMs: 180_000, composioBaseUrl: cat.apiBase, composioLogoHost: cat.logoHost, composioEnvKey: () => cat.key, eventBatchMs: 300, eventTickMs: 1000 });
let failed = false;
try {
  const c = await setupOwner(h);
  await h.app.composio.syncCatalog(false);
  h.app.gateway.agentReachableUrl = docker ? h.url.replace("127.0.0.1", "host.docker.internal") : h.app.gateway.agentReachableUrl;
  h.app.upsertProvider({ id: "local", kind: "openai-compatible", baseUrl: process.env.LOCAL_MODEL_URL!, apiKey: process.env.LOCAL_MODEL_KEY ?? "", models: [process.env.LOCAL_MODEL!], label: "Local model" });
  const agent = (await c.post("/api/agents", { name: "Mira", handle: "mira", engine, sandbox: docker ? "docker" : "local", model: process.env.LOCAL_MODEL, modelProvider: "local", provider: "local", roleTitle: "Assistant" })).json.agent;
  const chatId = (await c.post("/api/chats", { dmAgent: agent.id })).json.chat.id;
  const msgs = async () => (await c.get(`/api/chats/${chatId}/messages`)).json.messages as any[];
  const idle = () => waitFor(() => !h.app.db.prepare("SELECT 1 FROM deliveries WHERE state IN ('queued','injected')").get(), "the agent is done", 170_000);
  let shown = 0;
  const show = async (title: string) => {
    const all = await msgs();
    console.log(`\n== ${title}`);
    for (const m of all.slice(shown)) console.log(`  [${m.authorType}/${m.kind}] ${String(m.body).slice(0, 700)}`);
    const added = all.slice(shown);
    shown = all.length;
    return added;
  };
  await show("start");

  await c.post(`/api/chats/${chatId}/messages`, { body: "I keep missing invoices in my Gmail. Can you watch it and tell me the amount and the due date when one comes in?" });
  await idle();
  const first = await show("a person asks");
  const card = first.find((m) => m.kind === "connect");
  assert.ok(card, "the agent posted a connect card");
  assert.ok(!first.some((m) => /Settings/.test(m.body) && m.authorType === "agent" && m.kind === "text"), "it does not send people to Settings");

  const step = (await c.get(`/api/setup-cards/${card.id}/step`)).json.step;
  const start = await fetch(`${h.url}/api/catalog/connect`, { method: "POST", headers: { "content-type": "application/json", cookie: c.cookie }, body: JSON.stringify({ slug: step.slug, card: { id: card.id } }) });
  const j: any = await start.json();
  assert.equal(start.status, 200, JSON.stringify(j));
  const bind = start.headers.getSetCookie().find((x) => x.startsWith("cc_cat_bind="))!.split(";")[0];
  const back = (await fetch(j.url, { redirect: "manual" })).headers.get("location")!.replace("https://chat.lumen.test", h.url);
  await fetch(back, { redirect: "manual", headers: { cookie: `${c.cookie}; ${bind}` } });
  await new Promise((r) => setTimeout(r, 500));
  await idle();
  await show("after the sign-in, nobody typed anything");
  const t = h.app.triggers.list().find((x) => x.event);
  assert.ok(t, "the agent went on and made the event by itself");
  console.log(`  -> event "${t.name}" ${JSON.stringify(t.event!.settings)}`);

  h.app.events.receiveCatalog({ id: "m1", triggerId: t.eventRemote, data: { sender: "Ana Reyes <ana@reyes.test>", subject: "Invoice 88", message_text: "Invoice 88. Total EUR 1,250.00, due on 15 January 2027." } });
  await waitFor(() => h.app.triggers.isRunning(t.id), "started");
  await idle();
  const mail = await show("an invoice comes in");
  assert.match(mail.map((m) => m.body).join(" "), /1[,.]?250/);

  await c.post(`/api/chats/${chatId}/messages`, { body: "Great. Now make me a second agent that answers customer questions in a friendly way, in short sentences." });
  await idle();
  const made = (await show("ask for a new agent")).find((m) => m.kind !== "text" && m.kind !== "connect" && m.meta?.state === "waiting");
  assert.ok(made, "the agent posted a card for the new agent");
  console.log("  -> card", made.kind, JSON.stringify(made.meta).slice(0, 900));
  console.log("\nPASS");
} catch (e) {
  failed = true;
  console.error("FAIL", e);
} finally {
  await h.close();
  await cat.close();
  process.exit(failed ? 1 : 0);
}
