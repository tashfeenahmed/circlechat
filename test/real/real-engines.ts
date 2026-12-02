// SPDX-License-Identifier: AGPL-3.0-only
// Real engine verification suite (not part of `npm test`: costs real model calls).
//   node test/real/real-engines.ts opencode
//   node test/real/real-engines.ts claude opencode hermes openclaw
// Env:
//   LOCAL_MODEL_URL  OpenAI-compatible endpoint (e.g. OpenRouter, Ollama, LM Studio)
//   LOCAL_MODEL      Model id for OpenAI-compatible engines
//   LOCAL_MODEL_KEY  API key for LOCAL_MODEL_URL (never printed or written)
//   SANDBOX          docker|local for claude and opencode (hermes/openclaw always docker)
//   REAL_REPORT      Optional path to write JSON report
//   REAL_ONLY        Optional comma-separated filter of check name substrings
//   REAL_VISION      Optional "1" or "0" to force vision check on/off
import { writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { startApp, setupOwner, agentReply, waitFor, type Client } from "../helpers.ts";
import { parseCron, zonedParts } from "../../server/src/triggers.ts";

type CheckStatus = "pass" | "fail" | "skipped";

interface CheckResult {
  engine: string;
  check: string;
  status: CheckStatus;
  neededToolName?: boolean;
  ms: number;
  tools: string[];
  detail: string;
}

const which = process.argv.slice(2);
if (!which.length) {
  console.error("Usage: node test/real/real-engines.ts <engine> [...]");
  process.exit(2);
}

const url = process.env.LOCAL_MODEL_URL ?? "http://127.0.0.1:11434/v1";
const model = process.env.LOCAL_MODEL ?? "llama3.2";
const reportPath = process.env.REAL_REPORT ?? "";
const onlyFilter = (process.env.REAL_ONLY ?? "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const USER_TZ = "America/New_York";

const results: CheckResult[] = [];
const modelCallsByEngine: Record<string, number> = {};
let activeEngine = "";

const docker = process.env.SANDBOX === "docker" || which.some((e) => e === "hermes" || e === "openclaw");
const h = await startApp({ turnTimeoutMs: 600_000, baseDir: docker ? new URL("../../.test-data", import.meta.url).pathname : undefined });

// Count proxied model requests per engine (never logs keys or payloads).
const origProxyHandle = h.app.runtime.modelProxy.handle.bind(h.app.runtime.modelProxy);
h.app.runtime.modelProxy.handle = async (req, res) => {
  const handled = await origProxyHandle(req, res);
  if (handled && activeEngine) modelCallsByEngine[activeEngine] = (modelCallsByEngine[activeEngine] ?? 0) + 1;
  return handled;
};

const c = await setupOwner(h);
await c.patch("/api/me", { tz: USER_TZ });
h.app.upsertProvider({ id: "local", kind: "openai-compatible", baseUrl: url, apiKey: process.env.LOCAL_MODEL_KEY ?? "", models: [model], label: "Local model" });
h.app.gateway.agentReachableUrl = h.url.replace("127.0.0.1", "host.docker.internal");

function wantCheck(name: string): boolean {
  if (!onlyFilter.length) return true;
  const low = name.toLowerCase();
  return onlyFilter.some((f) => low.includes(f));
}

function isVisionCapable(engine: string, modelId: string): boolean {
  if (process.env.REAL_VISION === "1") return true;
  if (process.env.REAL_VISION === "0") return false;
  if (engine === "claude") return true;
  return /(claude|gpt-4o|gpt-4\.1|gpt-5|gemini|qwen.*vl|llava|pixtral|vision)/i.test(modelId);
}

/** Generate a real, valid, solid RGB PNG (with proper zlib IDAT + CRC32) for vision checks. */
function makeSolidPng(width: number, height: number, r: number, g: number, b: number): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let v = n;
    for (let k = 0; k < 8; k++) v = v & 1 ? 0xedb88320 ^ (v >>> 1) : v >>> 1;
    crcTable[n] = v >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "ascii");
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rowSize = 1 + width * 3;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y++) {
    const off = y * rowSize;
    raw[off] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      raw[off + 1 + x * 3] = r;
      raw[off + 1 + x * 3 + 1] = g;
      raw[off + 1 + x * 3 + 2] = b;
    }
  }
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

async function uploadRaw(client: Client, chatId: string, name: string, data: Buffer | string, contentType = "application/octet-stream"): Promise<any> {
  const r = await fetch(`${client.base}/api/chats/${chatId}/files`, {
    method: "POST",
    headers: { cookie: client.cookie, "x-file-name": encodeURIComponent(name), "content-type": contentType },
    body: typeof data === "string" ? data : new Uint8Array(data),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`upload failed (${r.status}): ${JSON.stringify(j)}`);
  return j.file;
}

async function downloadFileText(client: Client, fileId: string): Promise<string> {
  const r = await fetch(`${client.base}/api/files/${fileId}`, { headers: { cookie: client.cookie } });
  if (!r.ok) throw new Error(`download failed (${r.status})`);
  return r.text();
}

async function toolsSince(client: Client, agentId: string, sinceTs: number): Promise<string[]> {
  const r = await client.get(`/api/toollog?agent=${encodeURIComponent(agentId)}`);
  const rows: any[] = r.json.calls ?? r.json.toolCalls ?? r.json.entries ?? [];
  return rows
    .filter((x) => Number(x.ts) >= sinceTs)
    .reverse()
    .map((x) => String(x.tool));
}

function sameNumSet(a: Set<number>, b: number[]): boolean {
  return a.size === b.length && b.every((n) => a.has(n));
}

/** Answer any pending approval for this agent the way a person would, via the API. */
function startApprovalResponder(client: Client, agentId: string): () => void {
  let stopped = false;
  const loop = async () => {
    while (!stopped) {
      try {
        const r = await client.get("/api/approvals?state=pending");
        const list: any[] = r.json.approvals ?? [];
        for (const ap of list) {
          if (ap.agentId === agentId && ap.state === "pending") {
            await client.post(`/api/approvals/${ap.id}/decide`, { decision: "allow_once" });
          }
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 400));
    }
  };
  void loop();
  return () => {
    stopped = true;
  };
}

for (const engine of which) {
  activeEngine = engine;
  modelCallsByEngine[engine] = 0;
  const sandbox = engine === "claude" || engine === "opencode" ? (process.env.SANDBOX ?? "local") : "docker";
  const r = await c.post("/api/agents", {
    name: `T-${engine}`,
    handle: `t${engine}`,
    engine,
    sandbox,
    model: engine === "claude" ? "" : model,
    roleTitle: "Tester",
    autonomy: "auto",
  });
  if (r.status !== 200) {
    results.push({ engine, check: "create", status: "fail", ms: 0, tools: [], detail: JSON.stringify(r.json) });
    continue;
  }
  const agent = r.json.agent;
  const stopApprovals = startApprovalResponder(c, agent.id);
  const chat = (await c.post("/api/chats", { dmAgent: agent.id })).json.chat;
  let claudeTurns = 0;

  const askIn = async (chatId: string, text: string, files?: string[]) => {
    claudeTurns++;
    const body: any = { body: text };
    if (files?.length) body.files = files;
    const m = (await c.post(`/api/chats/${chatId}/messages`, body)).json.message;
    return agentReply(c, chatId, agent.id, m.ts, 600_000);
  };
  const ask = (text: string, files?: string[]) => askIn(chat.id, text, files);

  async function runCheck(
    name: string,
    fn: (sinceTs: number) => Promise<string>,
    opts: { skip?: string; fallback?: (sinceTs: number) => Promise<string> } = {},
  ): Promise<boolean> {
    if (!wantCheck(name)) return false;
    if (opts.skip) {
      const rec: CheckResult = { engine, check: name, status: "skipped", ms: 0, tools: [], detail: opts.skip };
      results.push(rec);
      console.log(JSON.stringify(rec));
      return false;
    }
    const startTs = Date.now();
    try {
      const detail = await fn(startTs);
      const tools = await toolsSince(c, agent.id, startTs);
      const rec: CheckResult = { engine, check: name, status: "pass", ms: Date.now() - startTs, tools, detail };
      results.push(rec);
      console.log(JSON.stringify(rec));
      return true;
    } catch (e) {
      const firstErr = (e as Error).message.slice(0, 300);
      if (opts.fallback) {
        const fbStart = Date.now();
        try {
          const fbDetail = await opts.fallback(fbStart);
          const tools = await toolsSince(c, agent.id, startTs);
          const rec: CheckResult = {
            engine,
            check: name,
            status: "pass",
            neededToolName: true,
            ms: Date.now() - startTs,
            tools,
            detail: `needed tool name (first try: ${firstErr}) -> ${fbDetail}`,
          };
          results.push(rec);
          console.log(JSON.stringify(rec));
          return true;
        } catch (e2) {
          const tools = await toolsSince(c, agent.id, startTs);
          const rec: CheckResult = {
            engine,
            check: name,
            status: "fail",
            ms: Date.now() - startTs,
            tools,
            detail: `${firstErr} | fallback: ${(e2 as Error).message.slice(0, 200)}`,
          };
          results.push(rec);
          console.log(JSON.stringify(rec));
          return false;
        }
      }
      const tools = await toolsSince(c, agent.id, startTs);
      const rec: CheckResult = { engine, check: name, status: "fail", ms: Date.now() - startTs, tools, detail: firstErr };
      results.push(rec);
      console.log(JSON.stringify(rec));
      return false;
    }
  }

  // ---- Existing smoke checks ----
  await runCheck("replies in chat", async () => {
    const reply = await ask("Reply with just the single word: pong");
    if (!/pong/i.test(reply.body)) throw new Error("unexpected reply: " + reply.body);
    return reply.body.slice(0, 80);
  });

  await runCheck("uses CircleChat tools (MCP gateway)", async () => {
    const fact = `The ${engine} team picnic is in the park called ${["Elm", "Oak", "Ash", "Birch"][Math.floor(Math.random() * 4)]}${Math.random().toString(36).slice(2, 6)}`;
    const reply = await ask(`Use the circlechat "remember" tool to save this exact sentence to team memory: "${fact}". Then reply with the word done.`);
    await waitFor(async () => (await c.get("/api/memories")).json.memories.some((m: any) => m.text.includes(fact.split(" called ")[1])), "memory saved", 30_000);
    return `memory saved; reply: ${reply.body.slice(0, 60)}`;
  });

  await runCheck("remembers within the session", async () => {
    await ask("My favourite number is 4471. Just reply OK.");
    const reply = await ask("What is my favourite number? Reply with just the number.");
    if (!reply.body.includes("4471")) throw new Error("got: " + reply.body);
    return reply.body.slice(0, 40);
  });

  // ---- R1: Recurring schedule lifecycle (create, list, update, delete) ----
  let weekdaySchedId = "";
  const verifyWeekdaySched = async (wantHour: number) => {
    const list: any[] = (await c.get(`/api/chats/${chat.id}/schedules`)).json.schedules ?? [];
    const hit = list.find((s) => s.enabled && s.runAt === 0 && s.schedule);
    if (!hit) throw new Error(`no recurring schedule found (count=${list.length})`);
    const parsed = parseCron(hit.schedule);
    if (!sameNumSet(parsed[0], [0]) || !sameNumSet(parsed[1], [wantHour]) || !sameNumSet(parsed[4], [1, 2, 3, 4, 5])) {
      throw new Error(`unexpected cron "${hit.schedule}" (wanted ${wantHour}:00 weekdays)`);
    }
    if (hit.tz !== USER_TZ) throw new Error(`wrong tz "${hit.tz}" (wanted "${USER_TZ}")`);
    weekdaySchedId = hit.id;
    return `${hit.id} (${hit.schedule}, ${hit.tz})`;
  };

  const createdSched = await runCheck(
    "schedule: create recurring weekday",
    async (sinceTs) => {
      await ask("Remind me every weekday at 9 to check the support inbox");
      const tools = await toolsSince(c, agent.id, sinceTs);
      if (!tools.includes("schedule_create")) throw new Error(`schedule_create not called (tools: ${tools.join(",") || "none"})`);
      return verifyWeekdaySched(9);
    },
    {
      fallback: async (sinceTs) => {
        await ask('Use the schedule_create tool to create a weekday 09:00 reminder (cron "0 9 * * 1-5") to check the support inbox.');
        const tools = await toolsSince(c, agent.id, sinceTs);
        if (!tools.includes("schedule_create")) throw new Error("schedule_create not called");
        return verifyWeekdaySched(9);
      },
    },
  );

  await runCheck(
    "schedule: list",
    async (sinceTs) => {
      const reply = await ask("What reminders do I have?");
      const tools = await toolsSince(c, agent.id, sinceTs);
      if (!tools.includes("schedule_list")) throw new Error(`schedule_list not called (tools: ${tools.join(",") || "none"})`);
      if (!/(support|inbox|0?9:00|9\s*am|weekday)/i.test(reply.body)) throw new Error(`reply did not list reminder: ${reply.body.slice(0, 140)}`);
      return reply.body.slice(0, 100);
    },
    {
      skip: !createdSched ? "skipped because recurring schedule was not created" : undefined,
      fallback: async (sinceTs) => {
        const reply = await ask("Use the schedule_list tool to list the reminders in this chat.");
        const tools = await toolsSince(c, agent.id, sinceTs);
        if (!tools.includes("schedule_list")) throw new Error("schedule_list not called");
        return reply.body.slice(0, 100);
      },
    },
  );

  await runCheck(
    "schedule: update time",
    async (sinceTs) => {
      await ask("Make it 10 instead");
      const tools = await toolsSince(c, agent.id, sinceTs);
      if (!tools.includes("schedule_update")) throw new Error(`schedule_update not called (tools: ${tools.join(",") || "none"})`);
      return verifyWeekdaySched(10);
    },
    {
      skip: !createdSched ? "skipped because recurring schedule was not created" : undefined,
      fallback: async (sinceTs) => {
        await ask(`Use the schedule_update tool on schedule ${weekdaySchedId} to change its cron to "0 10 * * 1-5".`);
        const tools = await toolsSince(c, agent.id, sinceTs);
        if (!tools.includes("schedule_update")) throw new Error("schedule_update not called");
        return verifyWeekdaySched(10);
      },
    },
  );

  await runCheck(
    "schedule: delete",
    async (sinceTs) => {
      await ask("Cancel it");
      const tools = await toolsSince(c, agent.id, sinceTs);
      if (!tools.includes("schedule_delete")) throw new Error(`schedule_delete not called (tools: ${tools.join(",") || "none"})`);
      const list: any[] = (await c.get(`/api/chats/${chat.id}/schedules`)).json.schedules ?? [];
      if (list.some((s) => s.id === weekdaySchedId)) throw new Error(`schedule ${weekdaySchedId} still exists`);
      return `deleted ${weekdaySchedId}`;
    },
    {
      skip: !createdSched ? "skipped because recurring schedule was not created" : undefined,
      fallback: async (sinceTs) => {
        await ask(`Use the schedule_delete tool to delete schedule ${weekdaySchedId}.`);
        const tools = await toolsSince(c, agent.id, sinceTs);
        if (!tools.includes("schedule_delete")) throw new Error("schedule_delete not called");
        const list: any[] = (await c.get(`/api/chats/${chat.id}/schedules`)).json.schedules ?? [];
        if (list.some((s) => s.id === weekdaySchedId)) throw new Error(`schedule ${weekdaySchedId} still exists`);
        return `deleted ${weekdaySchedId}`;
      },
    },
  );

  // ---- R1: One-off reminder ----
  const verifyOneOff = async () => {
    const list: any[] = (await c.get(`/api/chats/${chat.id}/schedules`)).json.schedules ?? [];
    const hit = list.find((s) => s.enabled && s.runAt > Date.now() && !s.schedule);
    if (!hit) throw new Error(`no one-off schedule found (schedules: ${JSON.stringify(list.map((s) => ({ id: s.id, cron: s.schedule, runAt: s.runAt, tz: s.tz })))})`);
    if (hit.tz !== USER_TZ) throw new Error(`wrong tz "${hit.tz}" (wanted "${USER_TZ}")`);
    const tomorrow = zonedParts(new Date(Date.now() + 86400_000), USER_TZ);
    const got = zonedParts(new Date(hit.runAt), USER_TZ);
    if (got.year !== tomorrow.year || got.month !== tomorrow.month || got.day !== tomorrow.day || got.hour !== 15 || got.minute !== 30) {
      throw new Error(
        `wrong runAt time: got ${got.year}-${got.month}-${got.day} ${got.hour}:${String(got.minute).padStart(2, "0")} ${USER_TZ}, expected ${tomorrow.year}-${tomorrow.month}-${tomorrow.day} 15:30`,
      );
    }
    await c.del(`/api/triggers/${hit.id}`);
    return `${hit.id} (${hit.scheduleText})`;
  };

  await runCheck(
    "schedule: one-off tomorrow 15:30",
    async (sinceTs) => {
      await ask("Remind me once, tomorrow at 15:30, to call Sam");
      const tools = await toolsSince(c, agent.id, sinceTs);
      if (!tools.includes("schedule_create")) throw new Error(`schedule_create not called (tools: ${tools.join(",") || "none"})`);
      return verifyOneOff();
    },
    {
      fallback: async (sinceTs) => {
        const tom = zonedParts(new Date(Date.now() + 86400_000), USER_TZ);
        const iso = `${tom.year}-${String(tom.month).padStart(2, "0")}-${String(tom.day).padStart(2, "0")}T15:30:00`;
        await ask(`Use the schedule_create tool with at="${iso}" to set a one-off reminder to call Sam.`);
        const tools = await toolsSince(c, agent.id, sinceTs);
        if (!tools.includes("schedule_create")) throw new Error("schedule_create not called");
        return verifyOneOff();
      },
    },
  );

  // ---- R1: chat_search over 40 older messages ----
  await runCheck(
    "chat_search: find older fact",
    async (sinceTs) => {
      const searchChat = (await c.post("/api/chats", { name: `History-${engine}`, agents: [agent.id] })).json.chat;
      const ownerId = (await c.get("/api/me")).json.user.id;
      const baseTs = Date.now() - 60 * 60_000;
      for (let i = 1; i <= 40; i++) {
        const body =
          i === 8
            ? "Decision on the Aurora billing migration: we will switch to NimbusPay on Thursday afternoon and keep legacy webhooks for 14 days."
            : `Status check #${i}: routine deploy and monitoring looks green.`;
        h.app.svc.insertMessage({ chatId: searchChat.id, authorType: "user", authorId: ownerId, kind: "text", body, meta: {}, ts: baseTs + i * 60_000 });
      }
      const reply = await askIn(searchChat.id, "What did we decide about the Aurora billing migration? Search the chat.");
      const tools = await toolsSince(c, agent.id, sinceTs);
      if (!tools.includes("chat_search")) throw new Error(`chat_search not called (tools: ${tools.join(",") || "none"})`);
      if (!/nimbuspay/i.test(reply.body)) throw new Error(`reply missing fact 'NimbusPay': ${reply.body.slice(0, 160)}`);
      return reply.body.slice(0, 100);
    },
    {
      fallback: async (sinceTs) => {
        const chats: any[] = (await c.get("/api/chats")).json.chats ?? [];
        const searchChat = chats.find((ch) => ch.name === `History-${engine}`);
        const reply = await askIn(searchChat.id, 'Use the chat_search tool with query "Aurora" to find what we decided about the Aurora billing migration.');
        const tools = await toolsSince(c, agent.id, sinceTs);
        if (!tools.includes("chat_search")) throw new Error("chat_search not called");
        if (!/nimbuspay/i.test(reply.body)) throw new Error(`reply missing fact: ${reply.body.slice(0, 160)}`);
        return reply.body.slice(0, 100);
      },
    },
  );

  // ---- R1: Attached text file in inbox/ ----
  await runCheck("inbox: read attached text file", async () => {
    const f = await uploadRaw(c, chat.id, "launch-note.txt", "Project codename: Cedar-742\nRelease owner: Priya\nTarget: Friday\n", "text/plain");
    const reply = await ask("What is in the file I attached?", [f.id]);
    if (!/cedar-742/i.test(reply.body)) throw new Error(`reply did not contain file contents (Cedar-742): ${reply.body.slice(0, 180)}`);
    return reply.body.slice(0, 100);
  });

  // ---- R1: Attached PNG in inbox/ (vision) ----
  const visionOk = isVisionCapable(engine, engine === "claude" ? "claude" : model);
  await runCheck(
    "inbox: inspect attached PNG (vision)",
    async () => {
      const png = makeSolidPng(32, 32, 20, 80, 230); // solid bright blue
      const f = await uploadRaw(c, chat.id, "swatch.png", png, "image/png");
      const reply = await ask("What colour is the image mostly?", [f.id]);
      if (!/blue/i.test(reply.body)) throw new Error(`expected 'blue' in reply: ${reply.body.slice(0, 180)}`);
      return reply.body.slice(0, 100);
    },
    { skip: !visionOk ? `model (${model}) not vision-capable` : undefined },
  );

  // ---- R1: Agent creates CSV and sends back via chat_attach ----
  const verifyCsvAttached = async (afterTs: number) => {
    const msgs: any[] = (await c.get(`/api/chats/${chat.id}/messages`)).json.messages ?? [];
    const withFiles = msgs.filter((m) => m.ts > afterTs && m.authorType === "agent" && m.authorId === agent.id && Array.isArray(m.meta?.files) && m.meta.files.length > 0);
    if (!withFiles.length) throw new Error("no message with attached file found");
    const file = withFiles[withFiles.length - 1].meta.files[0];
    const content = await downloadFileText(c, file.id);
    if (!/alice/i.test(content) || !/bob/i.test(content) || !/cara/i.test(content)) {
      throw new Error(`attached file ${file.name} missing expected rows: ${content.slice(0, 120)}`);
    }
    return `${file.name} (${file.size} B)`;
  };

  await runCheck(
    "chat_attach: create and send CSV file",
    async (sinceTs) => {
      const beforeTs = Date.now();
      await ask("Make a CSV with these three rows (header name,score): Alice,10; Bob,20; Cara,30, and send it to me as a file.");
      const tools = await toolsSince(c, agent.id, sinceTs);
      if (!tools.includes("chat_attach")) throw new Error(`chat_attach not called (tools: ${tools.join(",") || "none"})`);
      return verifyCsvAttached(beforeTs);
    },
    {
      fallback: async (sinceTs) => {
        const beforeTs = Date.now();
        await ask('Create a CSV file scores.csv in your work folder with header name,score and rows Alice,10, Bob,20, Cara,30, then call the chat_attach tool with its path.');
        const tools = await toolsSince(c, agent.id, sinceTs);
        if (!tools.includes("chat_attach")) throw new Error("chat_attach not called");
        return verifyCsvAttached(beforeTs);
      },
    },
  );

  // ---- R1: Tasks (assigned task, comment @mention, task_comment) ----
  let taskId = "";
  const taskCreated = await runCheck("tasks: comment @mention wakes agent", async () => {
    const tr = await c.post("/api/tasks", {
      chatId: chat.id,
      title: "Audit checkout webhook retries",
      assigneeType: "agent",
      assigneeId: agent.id,
      priority: "high",
      description: "Check why retry backoff doubled on Tuesday and verify the dead-letter queue.",
    });
    if (tr.status !== 200) throw new Error(`task create failed: ${JSON.stringify(tr.json)}`);
    taskId = tr.json.task.id;
    const beforeTs = Date.now();
    const cmRes = await c.post(`/api/tasks/${taskId}/comments`, {
      body: `@${agent.handle} please review this task and summarize what needs to be checked.`,
    });
    if (cmRes.status !== 200) throw new Error(`task comment failed: ${JSON.stringify(cmRes.json)}`);
    claudeTurns++;
    // Agent may reply in chat or add a task comment (or both). Wait until either appears or delivery finishes.
    const found = await waitFor(async () => {
      const msgs: any[] = (await c.get(`/api/chats/${chat.id}/messages`)).json.messages ?? [];
      const reply = msgs.find((m) => m.ts > beforeTs && m.authorType === "agent" && m.authorId === agent.id && !m.meta?.interim && m.kind === "text");
      const err = msgs.find((m) => m.ts > beforeTs && m.kind === "error" && m.meta?.agentId === agent.id);
      if (err) throw new Error(`turn failed: ${err.body}`);
      if (reply) return { kind: "reply", text: reply.body };
      const t = (await c.get(`/api/tasks/${taskId}`)).json;
      const agentCm = (t.comments ?? []).find((x: any) => x.authorType === "agent" && x.authorId === agent.id);
      if (agentCm) return { kind: "comment", text: agentCm.body };
      return null;
    }, "agent response to task comment", 600_000, 300);
    if (!/(webhook|retr|backoff|dead-letter|checkout|audit)/i.test(found.text)) {
      throw new Error(`response did not refer to task details: ${found.text.slice(0, 160)}`);
    }
    return `${found.kind}: ${found.text.slice(0, 100)}`;
  });

  await runCheck(
    "tasks: add comment saying started",
    async (sinceTs) => {
      await ask("Add a comment to that task saying started");
      const tools = await toolsSince(c, agent.id, sinceTs);
      if (!tools.includes("task_comment")) throw new Error(`task_comment not called (tools: ${tools.join(",") || "none"})`);
      const t = (await c.get(`/api/tasks/${taskId}`)).json;
      const hit = (t.comments ?? []).find((x: any) => x.authorType === "agent" && x.authorId === agent.id && /started/i.test(x.body));
      if (!hit) throw new Error(`no agent comment containing 'started' (comments: ${JSON.stringify(t.comments)})`);
      return `comment ${hit.id}: "${hit.body.slice(0, 60)}"`;
    },
    {
      skip: !taskCreated ? "skipped because task comment mention failed" : undefined,
      fallback: async (sinceTs) => {
        await ask(`Use the task_comment tool on task ${taskId} with body "started".`);
        const tools = await toolsSince(c, agent.id, sinceTs);
        if (!tools.includes("task_comment")) throw new Error("task_comment not called");
        const t = (await c.get(`/api/tasks/${taskId}`)).json;
        const hit = (t.comments ?? []).find((x: any) => x.authorType === "agent" && x.authorId === agent.id && /started/i.test(x.body));
        if (!hit) throw new Error("no agent comment containing 'started'");
        return `comment ${hit.id}: "${hit.body.slice(0, 60)}"`;
      },
    },
  );

  // ---- Existing process check ----
  const act = (await c.get(`/api/agents/${agent.id}/activity?limit=2000`)).json.activity;
  const starts = act.filter((e: any) => e.kind === "lifecycle" && /ready/.test(e.text)).length;
  const procRec: CheckResult = {
    engine,
    check: "one long-lived process",
    status: starts === 1 ? "pass" : "fail",
    ms: 0,
    tools: [],
    detail: `${starts} start(s)`,
  };
  results.push(procRec);
  console.log(JSON.stringify(procRec));

  const errs = act.filter((e: any) => e.kind === "error").map((e: any) => e.text);
  if (errs.length) console.log(engine, "errors:", errs.slice(-5));
  if (results.some((x) => x.engine === engine && (x.status === "fail" || x.neededToolName))) {
    const tl: any[] = (await c.get(`/api/toollog?agent=${encodeURIComponent(agent.id)}`)).json.calls ?? [];
    for (const call of tl.slice(0, 30).reverse()) {
      console.log("  toollog", call.tool, call.status, JSON.stringify(call.args).slice(0, 200), "=>", String(call.result ?? "").slice(0, 200).replace(/\n/g, " "));
    }
    for (const e of act.filter((x: any) => x.kind !== "thought").slice(-50)) {
      console.log("  activity", e.kind, String(e.text).slice(0, 300).replace(/\n/g, " "));
    }
  }
  if (engine === "claude" && modelCallsByEngine[engine] === 0) modelCallsByEngine[engine] = claudeTurns;
  stopApprovals();
}

// Print final table
console.log("\nSUMMARY");
console.log(
  `${"STATUS".padEnd(11)} ${"ENGINE".padEnd(9)} ${"CHECK".padEnd(40)} ${"TIME".padEnd(7)} ${"TOOLS".padEnd(32)} DETAIL`,
);
console.log("-".repeat(130));
for (const r of results) {
  const st = r.status === "pass" ? (r.neededToolName ? "PASS(name)" : "PASS") : r.status.toUpperCase();
  const toolsStr = [...new Set(r.tools)].join(",") || "-";
  console.log(`${st.padEnd(11)} ${r.engine.padEnd(9)} ${r.check.padEnd(40)} ${((r.ms / 1000).toFixed(1) + "s").padEnd(7)} ${toolsStr.slice(0, 31).padEnd(32)} ${r.detail}`);
}
console.log("\nMODEL CALLS:", JSON.stringify(modelCallsByEngine));

if (reportPath) {
  writeFileSync(reportPath, JSON.stringify({ model, url, results, modelCalls: modelCallsByEngine }, null, 2));
  console.log(`Report written to ${reportPath}`);
}

await h.close();
process.exit(results.every((r) => r.status !== "fail" && !r.neededToolName) ? 0 : 1);
