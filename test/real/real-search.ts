// SPDX-License-Identifier: AGPL-3.0-only
// Real web search check (not part of `npm test`: needs Docker and the internet, and model calls if an engine is named).
//   node test/real/real-search.ts            the SearXNG container and real pages
//   node test/real/real-search.ts opencode   also a real agent that has to look things up
// Env: LOCAL_MODEL_URL, LOCAL_MODEL, LOCAL_MODEL_KEY as in real-engines.ts, SANDBOX=docker|local
import assert from "node:assert/strict";
import { agentReply, setupOwner, startApp } from "../helpers.ts";
import { SearxngContainer } from "../../server/src/websearch.ts";

const engine = process.argv[2] ?? "";
const docker = process.env.SANDBOX === "docker" || ["hermes", "openclaw"].includes(engine);
const builtin = new SearxngContainer(`real-search-${process.pid}`);
const h = await startApp({
  turnTimeoutMs: 300_000,
  searchBuiltin: builtin,
  baseDir: docker ? new URL("../../.test-data", import.meta.url).pathname : undefined,
});
const took = (t: number) => `${((performance.now() - t) / 1000).toFixed(1)} s`;
let failed = false;
try {
  const c = await setupOwner(h);
  let t = performance.now();
  const cold = await c.post("/api/web-search/try", { query: "node.js LTS release schedule" });
  assert.equal(cold.status, 200, JSON.stringify(cold.json));
  console.log(`first search, container start included: ${took(t)}, ${cold.json.results.length} results via ${cold.json.via}`);
  assert.ok(cold.json.results.some((r: any) => /nodejs\.org/.test(r.url)), "nodejs.org is in the first results");
  for (const q of ["weather in Dublin tomorrow", "EU VAT rate Ireland 2026", "how to write a payment reminder email"]) {
    t = performance.now();
    const r = await c.post("/api/web-search/try", { query: q });
    assert.ok(r.json.results?.length >= 3, `${q}: ${JSON.stringify(r.json)}`);
    console.log(`"${q}": ${took(t)}, first: ${r.json.results[0].url}`);
  }
  for (const u of ["https://en.wikipedia.org/wiki/Dublin", "https://nodejs.org/en/about/previous-releases", "https://news.ycombinator.com/"]) {
    t = performance.now();
    const r = await h.app.web.read(u);
    assert.ok(r.text.length > 1000, u);
    console.log(`read ${u}: ${took(t)}, "${r.title}", ${r.pages} part(s)`);
  }
  if (engine) {
    h.app.upsertProvider({ id: "local", kind: "openai-compatible", baseUrl: process.env.LOCAL_MODEL_URL!, apiKey: process.env.LOCAL_MODEL_KEY ?? "", models: [process.env.LOCAL_MODEL!], label: "Local model" });
    h.app.gateway.agentReachableUrl = h.url.replace("127.0.0.1", "host.docker.internal");
    const made = await c.post("/api/agents", { name: "Scout", handle: "scout", engine, sandbox: docker ? "docker" : "local", model: process.env.LOCAL_MODEL, modelProvider: "local", provider: "local", roleTitle: "Researcher" });
    assert.equal(made.status, 200, JSON.stringify(made.json));
    const agent = made.json.agent;
    const chatId = (await c.post("/api/chats", { dmAgent: agent.id })).json.chat.id;
    for (const [q, want] of [
      ["What is the newest Node.js LTS version right now? One line, with the link you used.", /https?:\/\//],
      ["Who won the 2026 Champions League final, and what was the score? One line with a link.", /https?:\/\//],
    ] as [string, RegExp][]) {
      t = performance.now();
      const at = Date.now() - 1;
      await c.post(`/api/chats/${chatId}/messages`, { body: q });
      const reply = await agentReply(c, chatId, agent.id, at, 280_000);
      const log = await c.get(`/api/toollog?agent=${agent.id}`);
      const used = (log.json.calls ?? log.json.toolCalls ?? log.json.entries ?? []).filter((x: any) => Number(x.ts) >= at).map((x: any) => x.tool ?? x.name);
      console.log(`\n${engine}, ${took(t)}, tools: ${used.join(", ")}\n  Q: ${q}\n  A: ${reply.body}`);
      assert.ok(used.includes("web_search"), "the agent used web_search");
      assert.match(reply.body, want);
    }
  }
  console.log("\nPASS");
} catch (e) {
  failed = true;
  console.error("\nFAIL", e);
} finally {
  await h.close();
  assert.notEqual((await builtin.status()).state, "running");
}
process.exit(failed ? 1 : 0);
