// SPDX-License-Identifier: AGPL-3.0-only
// First-boot reliability tests: wedged/failing ACP session opening, agent gateway startup order, and recovery.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp, setupOwner, mockAgent, agentReply, waitFor } from "./helpers.ts";
import { DEFAULT_SESSION_OPEN_TIMEOUT_MS } from "../server/src/agents/runtime.ts";
import {
  createAgentServer,
  listenAgentServer,
  DEFAULT_AGENT_LISTEN_MAX_WAIT_MS,
  DEFAULT_AGENT_LISTEN_RETRY_MS,
} from "../server/src/server.ts";

/**
 * Tiny real child-process ACP engine controlled by FAKE_MODE:
 *   hang-new-session   answers initialize, never answers session/new
 *   reject-new-session answers initialize, returns JSON-RPC error on session/new
 *   die-initialize     exits with code 1 when initialize arrives
 *   healthy            answers initialize, session/new, and session/prompt
 */
const FAKE_ENGINE_SRC = `
import { appendFileSync } from "node:fs";
const mode = process.env.FAKE_MODE || "healthy";
const logFile = process.env.FAKE_LOG || "";
const record = (ev) => { if (logFile) appendFileSync(logFile, JSON.stringify({ pid: process.pid, mode, ev }) + "\\n"); };
record("spawn");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.method === "initialize") {
      record("initialize");
      if (mode === "die-initialize") process.exit(1);
      send({
        jsonrpc: "2.0",
        id: m.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: false, mcpCapabilities: { http: true } },
          agentInfo: { name: "fake-engine", version: "1.0.0" },
        },
      });
    } else if (m.method === "session/new") {
      record("session/new");
      if (mode === "hang-new-session") return;
      if (mode === "reject-new-session") {
        send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "session init failed" } });
        return;
      }
      send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s_" + process.pid } });
    } else if (m.method === "session/prompt") {
      record("session/prompt");
      const full = (m.params.prompt || []).map((b) => b.text || "").join("\\n");
      const idx = full.lastIndexOf("<<<MESSAGE>>>");
      const msg = (idx >= 0 ? full.slice(idx + 13) : full).replace(/<<<END>>>[\\s\\S]*$/, "").trim();
      const body = msg.replace(/^From [^\\n]*:\\n/, "");
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "fake got: " + body } } },
      });
      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;

const COULD_NOT_START = "Pip could not start, so there is no answer yet. The message is kept. Write again in a minute, or ask an admin to restart Pip in Agents.";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readLog(path: string): { pid: number; mode: string; ev: string }[] {
  try {
    return readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

function makeFakeLauncher(modes: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "cc-fake-eng-"));
  const script = join(dir, "fake-engine.mjs");
  const logFile = join(dir, "events.jsonl");
  writeFileSync(script, FAKE_ENGINE_SRC);
  let idx = 0;
  let fallback = "healthy";
  return {
    logFile,
    setFallback(m: string) {
      fallback = m;
    },
    launch: (_engineId: string, ctx: { work: string }) => {
      const mode = idx < modes.length ? modes[idx++] : fallback;
      return { command: process.execPath, args: [script], env: { FAKE_MODE: mode, FAKE_LOG: logFile }, cwd: ctx.work };
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("session open default timeout constant is 45 seconds", () => {
  assert.equal(DEFAULT_SESSION_OPEN_TIMEOUT_MS, 45_000);
});

test("wedged session/new during warm-up is killed, retried on a fresh process, and never blocks a delivery", async () => {
  const fake = makeFakeLauncher(["hang-new-session", "healthy"]);
  const h = await startApp({ sessionOpenTimeoutMs: 400, engineLaunchOverride: fake.launch });
  try {
    const c = await setupOwner(h);
    const pip = await mockAgent(c, "pip");
    const chat = (await c.post("/api/chats", { dmAgent: pip.id })).json.chat;

    // Start warm-up so the first process wedges inside session/new before the person writes
    void h.app.runtime.worker(pip.id).warm(chat.id);
    await waitFor(() => readLog(fake.logFile).some((e) => e.ev === "session/new"), "warm reached session/new");
    const wedgedPid = readLog(fake.logFile)[0].pid;

    const startedAt = Date.now();
    const sent = (await c.post(`/api/chats/${chat.id}/messages`, { body: "hello after hang" })).json.message;
    const reply = await agentReply(c, chat.id, pip.id, sent.ts, 10_000);
    const elapsed = Date.now() - startedAt;

    assert.equal(reply.body, "fake got: hello after hang");
    assert.ok(elapsed < 5_000, `bounded wait (took ${elapsed} ms)`);
    await waitFor(() => !isPidAlive(wedgedPid), "wedged first process was killed", 3_000);

    const msgs = (await c.get(`/api/chats/${chat.id}/messages`)).json.messages as any[];
    assert.ok(
      msgs.some((m) => m.kind === "system" && m.body === "Pip could not start. Trying again."),
      "person sees retry notice",
    );
    const spawns = readLog(fake.logFile).filter((e) => e.ev === "spawn");
    assert.equal(spawns.length, 2, "retried once on a fresh process");
    assert.notEqual(spawns[0].pid, spawns[1].pid);
  } finally {
    await h.close();
    fake.cleanup();
  }
});

test("rejected session/new kills the broken process and succeeds on automatic retry", async () => {
  const fake = makeFakeLauncher(["reject-new-session", "healthy"]);
  const h = await startApp({ sessionOpenTimeoutMs: 1_000, engineLaunchOverride: fake.launch });
  try {
    const c = await setupOwner(h);
    const pip = await mockAgent(c, "pip");
    const chat = (await c.post("/api/chats", { dmAgent: pip.id })).json.chat;

    const sent = (await c.post(`/api/chats/${chat.id}/messages`, { body: "hello after reject" })).json.message;
    const reply = await agentReply(c, chat.id, pip.id, sent.ts, 10_000);
    assert.equal(reply.body, "fake got: hello after reject");

    const spawns = readLog(fake.logFile).filter((e) => e.ev === "spawn");
    assert.equal(spawns.length, 2);
    await waitFor(() => !isPidAlive(spawns[0].pid), "rejected first process was killed", 3_000);
    const msgs = (await c.get(`/api/chats/${chat.id}/messages`)).json.messages as any[];
    assert.ok(msgs.some((m) => m.kind === "system" && m.body === "Pip could not start. Trying again."));
  } finally {
    await h.close();
    fake.cleanup();
  }
});

test("process dying during initialize recovers automatically on retry when the next process is healthy", async () => {
  const fake = makeFakeLauncher(["die-initialize", "healthy"]);
  const h = await startApp({ sessionOpenTimeoutMs: 1_000, engineLaunchOverride: fake.launch });
  try {
    const c = await setupOwner(h);
    const pip = await mockAgent(c, "pip");
    const chat = (await c.post("/api/chats", { dmAgent: pip.id })).json.chat;

    const sent = (await c.post(`/api/chats/${chat.id}/messages`, { body: "hello after init crash" })).json.message;
    const reply = await agentReply(c, chat.id, pip.id, sent.ts, 10_000);
    assert.equal(reply.body, "fake got: hello after init crash");
    const msgs = (await c.get(`/api/chats/${chat.id}/messages`)).json.messages as any[];
    assert.ok(msgs.some((m) => m.kind === "system" && m.body === "Pip could not start. Trying again."));
    assert.equal(readLog(fake.logFile).filter((e) => e.ev === "spawn").length, 2);
  } finally {
    await h.close();
    fake.cleanup();
  }
});

test("process dying during initialize does not wedge worker, retries cleanly, and recovers after final failure on restart", async () => {
  // First two launches die during initialize (exhausting the automatic retry); third launch is healthy on admin Restart.
  const fake = makeFakeLauncher(["die-initialize", "die-initialize"]);
  fake.setFallback("healthy");
  const h = await startApp({ sessionOpenTimeoutMs: 1_000, engineLaunchOverride: fake.launch });
  try {
    const c = await setupOwner(h);
    const pip = await mockAgent(c, "pip");
    const chat = (await c.post("/api/chats", { dmAgent: pip.id })).json.chat;

    const sent = (await c.post(`/api/chats/${chat.id}/messages`, { body: "answer me after restart" })).json.message;
    await waitFor(
      async () => {
        const msgs = (await c.get(`/api/chats/${chat.id}/messages`)).json.messages as any[];
        return msgs.some((m) => m.body === COULD_NOT_START);
      },
      "final failure notice in chat",
      10_000,
    );

    const msgsAfterFail = (await c.get(`/api/chats/${chat.id}/messages`)).json.messages as any[];
    assert.ok(msgsAfterFail.some((m) => m.kind === "system" && m.body === "Pip could not start. Trying again."));
    assert.ok(msgsAfterFail.some((m) => m.kind === "error" && m.body === COULD_NOT_START));

    // Delivery stays queued (never ran) and does not spin
    const queued = h.app.svc.queued(pip.id);
    assert.equal(queued.length, 1, "unstarted delivery kept queued for next healthy start");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(readLog(fake.logFile).filter((e) => e.ev === "spawn").length, 2, "no runaway restart loop");

    // Admin restarts the agent once the engine is healthy -> queued delivery is answered automatically
    const restartRes = await c.post(`/api/agents/${pip.id}/restart`);
    assert.equal(restartRes.status, 200);
    const reply = await waitFor(
      async () => {
        const msgs = (await c.get(`/api/chats/${chat.id}/messages`)).json.messages as any[];
        return msgs.find((m) => m.authorType === "agent" && m.authorId === pip.id && m.ts > sent.ts);
      },
      "queued delivery answered after restart",
      10_000,
    );
    assert.equal(reply.body, "fake got: answer me after restart");
    assert.equal(h.app.svc.queued(pip.id).length, 0);
  } finally {
    await h.close();
    fake.cleanup();
  }
});

test("repeated session/new hangs post both notices, kill both wedged processes, and answer queued delivery once healthy", async () => {
  const fake = makeFakeLauncher(["hang-new-session", "hang-new-session"]);
  fake.setFallback("healthy");
  const h = await startApp({ sessionOpenTimeoutMs: 350, engineLaunchOverride: fake.launch });
  try {
    const c = await setupOwner(h);
    const pip = await mockAgent(c, "pip");
    const chat = (await c.post("/api/chats", { dmAgent: pip.id })).json.chat;

    const sent = (await c.post(`/api/chats/${chat.id}/messages`, { body: "still waiting" })).json.message;
    await waitFor(
      async () => {
        const msgs = (await c.get(`/api/chats/${chat.id}/messages`)).json.messages as any[];
        return msgs.some((m) => m.body === COULD_NOT_START);
      },
      "final failure notice after two hangs",
      10_000,
    );

    const spawns = readLog(fake.logFile).filter((e) => e.ev === "spawn");
    assert.equal(spawns.length, 2);
    for (const s of spawns) await waitFor(() => !isPidAlive(s.pid), `wedged pid ${s.pid} killed`, 3_000);
    assert.equal(h.app.svc.queued(pip.id).length, 1);

    // Engine becomes healthy and admin wakes/restarts -> queued message gets answered
    assert.equal((await c.post(`/api/agents/${pip.id}/restart`)).status, 200);
    const reply = await waitFor(
      async () => {
        const msgs = (await c.get(`/api/chats/${chat.id}/messages`)).json.messages as any[];
        return msgs.find((m) => m.authorType === "agent" && m.authorId === pip.id && m.ts > sent.ts);
      },
      "reply after restart",
      10_000,
    );
    assert.equal(reply.body, "fake got: still waiting");
  } finally {
    await h.close();
    fake.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Fix B: Agent gateway server must be listening before app.start() warms agents
// ---------------------------------------------------------------------------

test("first-boot: listenAgentServer retries delayed interface and listens before agents start", async () => {
  assert.equal(DEFAULT_AGENT_LISTEN_RETRY_MS, 5_000);
  assert.equal(DEFAULT_AGENT_LISTEN_MAX_WAIT_MS, 60_000);

  const h = await startApp();
  const agentServer = createAgentServer(h.app);
  const logs: string[] = [];
  const warns: string[] = [];
  let attempts = 0;
  const listener = listenAgentServer(agentServer, {
    spec: "docker0",
    port: 0,
    retryMs: 30,
    maxWaitMs: 2_000,
    resolveAddress: () => (++attempts < 3 ? null : "127.0.0.1"),
    log: (m) => logs.push(m),
    warn: (m) => warns.push(m),
  });
  try {
    assert.equal(agentServer.listening, false, "not listening yet on first missing-interface check");
    const result = await listener.ready;
    assert.equal(result.listening, true);
    assert.equal(result.address, "127.0.0.1");
    assert.ok((result.port ?? 0) > 0);
    assert.equal(agentServer.listening, true);
    assert.equal(warns.length, 0);
    assert.ok(logs.some((l) => l.includes("Waiting for docker0")), "logs waiting for interface");
    assert.ok(logs.some((l) => l.includes(`http://127.0.0.1:${result.port}/mcp/`)), "logs bound gateway url");

    const health = await fetch(`http://127.0.0.1:${result.port}/healthz`);
    assert.equal(health.status, 200);
    assert.equal(await health.text(), "ok");

    // Now point agents at this newly bound agent server and verify MCP tool calls work immediately
    h.app.gateway.agentReachableUrl = `http://127.0.0.1:${result.port}`;
    const c = await setupOwner(h);
    const wren = await mockAgent(c, "wren");
    const chat = (await c.post("/api/chats", { dmAgent: wren.id })).json.chat;
    const sent = (await c.post(`/api/chats/${chat.id}/messages`, {
      body: '!tool remember {"text":"agent gateway ready before start","scope":"team"}',
    })).json.message;
    await agentReply(c, chat.id, wren.id, sent.ts);
    const mem = (await c.get("/api/memories")).json.memories as Array<{ text: string }>;
    assert.ok(mem.some((m) => m.text.includes("agent gateway ready before start")));
  } finally {
    listener.stop();
    await new Promise<void>((r) => agentServer.close(() => r()));
    await h.close();
  }
});

test("first-boot: listenAgentServer retries when the agent port is temporarily busy", async () => {
  const blocker = createServer((_, res) => res.end("busy"));
  await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", () => r()));
  const port = (blocker.address() as AddressInfo).port;

  const h = await startApp();
  const agentServer = createAgentServer(h.app);
  const logs: string[] = [];
  const warns: string[] = [];
  const releaseTimer = setTimeout(() => blocker.close(), 90);
  const listener = listenAgentServer(agentServer, {
    spec: "127.0.0.1",
    port,
    retryMs: 40,
    maxWaitMs: 3_000,
    resolveAddress: () => "127.0.0.1",
    log: (m) => logs.push(m),
    warn: (m) => warns.push(m),
  });
  try {
    const result = await listener.ready;
    assert.equal(result.listening, true);
    assert.equal(result.port, port);
    assert.equal(agentServer.listening, true);
    assert.ok(warns.some((w) => w.includes("failed:") && w.includes("Retrying")), "logs bind error and retry");
    assert.ok(logs.some((l) => l.includes(`http://127.0.0.1:${port}/mcp/`)));
  } finally {
    clearTimeout(releaseTimer);
    listener.stop();
    await new Promise<void>((r) => blocker.close(() => r()));
    await new Promise<void>((r) => agentServer.close(() => r()));
    await h.close();
  }
});

test("first-boot: listenAgentServer resolves after bounded wait if interface never appears", async () => {
  const h = await startApp();
  const agentServer = createAgentServer(h.app);
  const warns: string[] = [];
  const t0 = Date.now();
  const listener = listenAgentServer(agentServer, {
    spec: "docker99",
    port: 0,
    retryMs: 30,
    maxWaitMs: 120,
    resolveAddress: () => null,
    log: () => {},
    warn: (m) => warns.push(m),
  });
  try {
    const result = await listener.ready;
    const elapsed = Date.now() - t0;
    assert.equal(result.listening, false);
    assert.ok(elapsed >= 90 && elapsed < 1_000, `bounded wait took ${elapsed}ms`);
    assert.ok(warns.some((w) => w.includes("not listening") && w.includes("continuing start-up")));
  } finally {
    listener.stop();
    await new Promise<void>((r) => agentServer.close(() => r()));
    await h.close();
  }
});

test("first-boot: server/src/index.ts waits for CIRCLECHAT_AGENT_LISTEN before finishing startup", async () => {
  const getFreePort = async (): Promise<number> => {
    const s = createServer();
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
    const p = (s.address() as AddressInfo).port;
    await new Promise<void>((r) => s.close(() => r()));
    return p;
  };
  const mainPort = await getFreePort();
  // Hold the agent port briefly so index.ts hits an initial EADDRINUSE and must wait for the retry
  const blocker = createServer((_, res) => res.end("busy"));
  await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", () => r()));
  const agentPort = (blocker.address() as AddressInfo).port;

  const dataDir = mkdtempSync(join(tmpdir(), "cc-index-boot-"));
  let blockerReleased = false;
  const releaseBlocker = () => {
    if (blockerReleased) return;
    blockerReleased = true;
    blocker.close();
  };
  const child = spawn(process.execPath, [join(import.meta.dirname, "..", "server", "src", "index.ts")], {
    env: {
      ...process.env,
      CIRCLECHAT_DATA: dataDir,
      CIRCLECHAT_HOST: "127.0.0.1",
      CIRCLECHAT_PORT: String(mainPort),
      CIRCLECHAT_AGENT_LISTEN: "127.0.0.1",
      CIRCLECHAT_AGENT_PORT: String(agentPort),
      CIRCLECHAT_AGENT_URL: `http://127.0.0.1:${agentPort}`,
      CIRCLECHAT_WARM_ON_BOOT: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
  child.stderr.on("data", (d: Buffer) => {
    stderr += d.toString("utf8");
    // Release the port only after index.ts actually hit EADDRINUSE so the retry + wait path runs deterministically.
    if (stderr.includes("Retrying")) releaseBlocker();
  });

  try {
    await waitFor(
      () => stdout.includes(`CircleChat is running on http://127.0.0.1:${mainPort}`),
      "server startup complete",
      15_000,
    );
    const waitIdx = stdout.indexOf(`Waiting for agent gateway on 127.0.0.1:${agentPort}`);
    const boundIdx = stdout.indexOf(`Agent gateway (tools only) on http://127.0.0.1:${agentPort}/mcp/`);
    const runningIdx = stdout.indexOf(`CircleChat is running on http://127.0.0.1:${mainPort}`);
    assert.ok(waitIdx >= 0, `expected wait log in stdout:\n${stdout}`);
    assert.ok(boundIdx > waitIdx, `expected bound log after wait log:\n${stdout}`);
    assert.ok(runningIdx > boundIdx, `expected app.start/running log after agent gateway bound:\n${stdout}`);
    assert.ok(stderr.includes("failed:") && stderr.includes("Retrying"), `expected retry warning in stderr:\n${stderr}`);

    const health = await fetch(`http://127.0.0.1:${agentPort}/healthz`);
    assert.equal(health.status, 200);
    assert.equal(await health.text(), "ok");
  } finally {
    releaseBlocker();
    child.kill("SIGTERM");
    await new Promise<void>((r) => child.once("exit", () => r()));
    rmSync(dataDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Fix C: Hosted head script runs first inside <head> before the app bundle
// ---------------------------------------------------------------------------

test("first-boot: CIRCLECHAT_HEAD_SCRIPT is injected first in <head> without defer/async and runs before the app bundle", async () => {
  const prev = process.env.CIRCLECHAT_HEAD_SCRIPT;
  const dir = mkdtempSync(join(tmpdir(), "cc-head-http-"));
  const webDistDir = join(dir, "dist");
  const scriptPath = join(dir, "head.js");
  mkdirSync(webDistDir, { recursive: true });
  writeFileSync(
    join(webDistDir, "index.html"),
    '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>CircleChat</title>\n  <script type="module" crossorigin src="/assets/index-test.js"></script>\n</head>\n<body><div id="root"></div></body>\n</html>\n',
  );
  writeFileSync(scriptPath, "window.__ccHeadLoaded = true;\n");

  try {
    // 1. Unset: HTML is unchanged and /head.js is not served as JS
    delete process.env.CIRCLECHAT_HEAD_SCRIPT;
    const hOff = await startApp({ webDistDir });
    try {
      const res = await fetch(`${hOff.url}/`);
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.doesNotMatch(html, /\/head\.js/);
      const jsRes = await fetch(`${hOff.url}/head.js`);
      assert.ok(!(jsRes.headers.get("content-type") ?? "").startsWith("text/javascript"));
    } finally {
      await hOff.close();
    }

    // 2. Set: <script src="/head.js"></script> is first inside <head>, no defer/async, before <script type="module">
    process.env.CIRCLECHAT_HEAD_SCRIPT = scriptPath;
    const hOn = await startApp({ webDistDir });
    try {
      const res = await fetch(`${hOn.url}/`);
      assert.equal(res.status, 200);
      const csp = res.headers.get("content-security-policy");
      if (csp) {
        assert.match(csp, /script-src[^;]*'self'/);
      }
      const html = await res.text();
      const headMatch = html.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i);
      assert.ok(headMatch, "served HTML has a <head>");
      const headInner = headMatch[1].trimStart();
      assert.ok(
        headInner.startsWith('<script src="/head.js"></script>'),
        `expected <script src="/head.js"></script> first in <head>, got:\n${headInner.slice(0, 200)}`,
      );
      const tag = html.match(/<script[^>]*\/head\.js[^>]*><\/script>/i)?.[0] ?? "";
      assert.equal(tag, '<script src="/head.js"></script>');
      assert.doesNotMatch(tag, /\b(defer|async)\b/i);

      const headScriptIdx = html.indexOf('<script src="/head.js"></script>');
      const moduleScriptIdx = html.indexOf('<script type="module"');
      assert.ok(moduleScriptIdx > 0, "built HTML includes app module script");
      assert.ok(
        headScriptIdx < moduleScriptIdx,
        `expected /head.js (${headScriptIdx}) before module script (${moduleScriptIdx})`,
      );

      const jsRes = await fetch(`${hOn.url}/head.js`);
      assert.equal(jsRes.status, 200);
      assert.match(jsRes.headers.get("content-type") ?? "", /^text\/javascript/);
      assert.equal(await jsRes.text(), "window.__ccHeadLoaded = true;\n");
    } finally {
      await hOn.close();
    }
  } finally {
    if (prev === undefined) delete process.env.CIRCLECHAT_HEAD_SCRIPT;
    else process.env.CIRCLECHAT_HEAD_SCRIPT = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});
