// SPDX-License-Identifier: AGPL-3.0-only
// Round 3 customer-impact regression tests:
//   P0: Agent turn timeout unhandled rejection & wedged process recovery (server/src/agents/runtime.ts)
//   P0: Slack bridge unhandled rejection, reconnect exhaustion & listener leak (server/src/bridges/slack.ts)
//   P1: Shared browser/egress proxy crash on client socket reset / malformed CONNECT (browser/proxy.mjs, egress/proxy.mjs)
//   P1: Concurrent browser startup container leak & maxBrowsers slot bypass (server/src/browser/manager.ts)
//   P1: Telegram outbound message drops on crossed Markdown tags, mid-entity splits, long cards & entity parse errors (server/src/bridges/telegram.ts)
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import net, { type AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { startApp, setupOwner, mockAgent, agentReply, fakeServer, waitFor } from "./helpers.ts";
import { REPO_ROOT } from "../server/src/agents/engines.ts";
import { SlackBridge } from "../server/src/bridges/slack.ts";
import { FakeBrowserBackend } from "../server/src/browser/fake.ts";
import type { BrowserBackend, BrowserInstance, BrowserStartOptions } from "../server/src/browser/types.ts";
import {
  markdownToTelegramHtml,
  splitTelegramHtml,
  TELEGRAM_MAX_MESSAGE_LEN,
} from "../server/src/bridges/telegram.ts";

// ---------------------------------------------------------------- P0: Agent runtime turn timeout

const HANG_ONCE_ENGINE_SRC = `
const shouldHang = process.env.HANG_PROMPT === "1";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let buf = "";
let pendingPromptId = null;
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
      send({
        jsonrpc: "2.0",
        id: m.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: false },
          agentInfo: { name: "hang-engine", version: "1.0.0" },
        },
      });
    } else if (m.method === "session/new") {
      send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s_" + process.pid } });
    } else if (m.method === "session/prompt") {
      if (shouldHang) {
        pendingPromptId = m.id;
        return; // deliberately wedge until cancelled/killed
      }
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: m.params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recovered answer" } },
        },
      });
      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    } else if (m.method === "session/cancel" && pendingPromptId !== null) {
      // Simulate an engine that rejects the prompt with an error right after timeout fires
      const pid = pendingPromptId;
      pendingPromptId = null;
      setTimeout(() => {
        send({ jsonrpc: "2.0", id: pid, error: { code: -32000, message: "cancelled after timeout" } });
      }, 20);
    }
  }
});
`;

test("P0 runtime: turn timeout does not cause unhandled rejection and resets wedged process for next turn", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "cc-r3-timeout-"));
  const script = join(tmp, "hang-engine.mjs");
  writeFileSync(script, HANG_ONCE_ENGINE_SRC, "utf8");

  let launches = 0;
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", onRejection);

  const h = await startApp({
    turnTimeoutMs: 120,
    engineLaunchOverride: (engineId, ctx) => {
      if (engineId !== "mock") return undefined;
      launches++;
      return {
        command: process.execPath,
        args: [script],
        env: { HANG_PROMPT: launches === 1 ? "1" : "0" },
        cwd: ctx.work,
      };
    },
  });

  try {
    const owner = await setupOwner(h);
    const agent = await mockAgent(owner, "wren");
    const chat = (await owner.post("/api/chats", { kind: "dm", name: "Wren", agents: [agent.id] })).json.chat;

    // First turn hangs and hits turnTimeoutMs; engine then errors on the cancelled prompt.
    const t0 = Date.now();
    await owner.post(`/api/chats/${chat.id}/messages`, { body: "first slow prompt" });
    const errMsg = await waitFor(async () => {
      const msgs = (await owner.get(`/api/chats/${chat.id}/messages`)).json.messages as any[];
      return msgs.find((m) => m.ts >= t0 && m.kind === "error" && /took too long/i.test(m.body));
    }, "timeout error message");
    assert.ok(errMsg, "user sees clear timeout error in chat");

    // Give the cancelled engine's delayed rejection / process exit time to surface if unhandled.
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(rejections.length, 0, `expected zero unhandled rejections, got: ${rejections.map(String).join("; ")}`);

    // Next turn starts a fresh engine process and answers cleanly instead of staying wedged.
    const t1 = Date.now();
    await owner.post(`/api/chats/${chat.id}/messages`, { body: "second prompt" });
    const reply = await agentReply(owner, chat.id, agent.id, t1);
    assert.equal(reply.body, "recovered answer");
    assert.ok(launches >= 2, "timed-out engine process was replaced on the next turn");
  } finally {
    process.off("unhandledRejection", onRejection);
    await h.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- P0: Slack bridge crash, reconnect & listener leak

test("P0 slack: onFrame errors never trigger unhandled rejection, reconnect retries past repeated failures, and failed start does not leak bus listeners", async () => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", onRejection);

  const h = await startApp();
  const wss = new WebSocketServer({ port: 0 });
  const wsPort = (wss.address() as AddressInfo).port;
  const sockets: any[] = [];
  wss.on("connection", (s) => sockets.push(s));

  let openCalls = 0;
  let failOpensUntil = 0;
  const slack = await fakeServer((r) => {
    if (r.url === "/auth.test") return { body: { ok: true, user_id: "UBOT" } };
    if (r.url === "/apps.connections.open") {
      openCalls++;
      if (openCalls <= failOpensUntil) return { status: 503, body: { ok: false, error: "service_unavailable" } };
      return { body: { ok: true, url: `ws://127.0.0.1:${wsPort}` } };
    }
    if (r.url === "/users.info") return { body: { ok: true, user: { profile: { display_name: "Ada" } } } };
    if (r.url === "/chat.postMessage") return { body: { ok: true } };
    return { body: { ok: false, error: "unknown" } };
  });

  const bridges: SlackBridge[] = [];
  try {
    const owner = await setupOwner(h);
    const chat = (await owner.post("/api/chats", { name: "SlackOps", agents: [] })).json.chat;

    // 1. Failed start() must NOT leak a bus listener that fires outbound posts later.
    failOpensUntil = 1;
    const failedBridge = new SlackBridge(
      { id: "br_fail", chatId: chat.id, channel: "C_FAIL", botToken: "xoxb-1", appToken: "xapp-1", apiBase: slack.url, reconnectBaseMs: 25 },
      h.app.svc,
      h.app.bus,
      () => "Agent",
    );
    bridges.push(failedBridge);
    await assert.rejects(() => failedBridge.start(), /Socket Mode failed/i);
    await owner.post(`/api/chats/${chat.id}/messages`, { body: "should not post to failed bridge" });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      slack.calls.filter((x) => x.url === "/chat.postMessage" && x.body?.channel === "C_FAIL").length,
      0,
      "failed start() must not leave an active bus listener",
    );

    // 2. Start a healthy bridge, verify empty mention-only Slack frame is ignored & deleted-chat post does not cause unhandled rejection.
    failOpensUntil = 0;
    openCalls = 0;
    const deletedChat = (await owner.post("/api/chats", { name: "Temp", agents: [] })).json.chat;
    const deadChatBridge = new SlackBridge(
      { id: "br_deadchat", chatId: deletedChat.id, channel: "C_DEAD", botToken: "xoxb-2", appToken: "xapp-2", apiBase: slack.url, reconnectBaseMs: 25 },
      h.app.svc,
      h.app.bus,
      () => "Agent",
    );
    bridges.push(deadChatBridge);
    await deadChatBridge.start();
    await waitFor(() => sockets.length >= 1, "initial socket");
    const sock1 = sockets[0];

    // Delete the bridged chat directly so svc.post hits a SQLite FK error.
    h.app.db.prepare("DELETE FROM chats WHERE id = ?").run(deletedChat.id);

    // Empty after mention strip -> ignored cleanly
    sock1.send(JSON.stringify({ envelope_id: "e_empty", type: "events_api", payload: { event: { type: "message", channel: "C_DEAD", user: "U1", text: "<@UBOT>   ", ts: "1.0" } } }));
    // Non-empty into deleted chat -> svc.post throws, must be caught (no unhandled rejection!)
    sock1.send(JSON.stringify({ envelope_id: "e_fk", type: "events_api", payload: { event: { type: "message", channel: "C_DEAD", user: "U1", text: "hello deleted chat", ts: "1.1" } } }));
    await waitFor(() => deadChatBridge.lastError.length > 0, "bridge records post error cleanly");
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(rejections.length, 0, `expected zero unhandled rejections from Slack onFrame, got: ${rejections.map(String).join("; ")}`);

    // 3. Drop the WebSocket AND fail the next 2 apps.connections.open calls -> bridge MUST keep retrying and reconnect on attempt 3!
    const opensBeforeDrop = openCalls;
    failOpensUntil = opensBeforeDrop + 2;
    sock1.close();
    await waitFor(() => sockets.length >= 2 && deadChatBridge.status === "connected", "bridge retries past transient failures and reconnects", 5_000);
    assert.ok(openCalls >= opensBeforeDrop + 3, "bridge retried after transient reconnect errors");
  } finally {
    for (const b of bridges) b.stop();
    wss.close();
    await slack.close();
    await h.close();
    process.off("unhandledRejection", onRejection);
  }
});

// ---------------------------------------------------------------- P1: Browser & egress proxy socket crash guards

async function reserveFreePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as AddressInfo).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

test("P1 proxies: browser/proxy.mjs and egress/proxy.mjs survive early client resets and malformed CONNECT targets without crashing", async () => {
  // --- browser/proxy.mjs ---
  const bProxyPort = await reserveFreePort();
  const bCtlPort = await reserveFreePort();
  const bProc = spawn(process.execPath, [join(REPO_ROOT, "browser", "proxy.mjs")], {
    env: {
      ...process.env,
      PROXY_PORT: String(bProxyPort),
      CTL_PORT: String(bCtlPort),
      CTL_TOKEN: "test-ctl-tok",
      MODE: "open",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let bExited: number | null = null;
  let bStderr = "";
  bProc.stderr.on("data", (c) => (bStderr += String(c)));
  bProc.on("exit", (code) => (bExited = code));

  try {
    await waitFor(async () => {
      const r = await fetch(`http://127.0.0.1:${bCtlPort}/healthz`).catch(() => null);
      return r?.ok ? true : false;
    }, "browser proxy healthz");

    // 1. Malformed CONNECT
    const malformedResp = await new Promise<string>((resolve, reject) => {
      const s = net.connect(bProxyPort, "127.0.0.1", () => {
        s.write("CONNECT badtarget HTTP/1.1\r\nHost: badtarget\r\n\r\n");
      });
      let out = "";
      s.on("data", (d) => (out += d.toString()));
      s.on("end", () => resolve(out));
      s.on("error", reject);
    });
    assert.match(malformedResp, /400 Bad Request/);

    // 2. Client abruptly resets socket right after sending CONNECT (while DNS resolution is in flight)
    await new Promise<void>((resolve) => {
      const s = net.connect(bProxyPort, "127.0.0.1", () => {
        s.write("CONNECT non-existent-r3-probe.invalid:443 HTTP/1.1\r\nHost: non-existent-r3-probe.invalid:443\r\n\r\n", () => {
          s.resetAndDestroy();
          resolve();
        });
      });
      s.on("error", () => resolve());
    });

    await new Promise((r) => setTimeout(r, 150));
    assert.equal(bExited, null, `browser/proxy.mjs crashed after client reset: ${bStderr}`);
    const healthAfter = await fetch(`http://127.0.0.1:${bCtlPort}/healthz`);
    assert.equal(healthAfter.status, 200, "browser/proxy.mjs still healthy after abrupt client reset");
  } finally {
    bProc.kill("SIGTERM");
    await new Promise<void>((r) => bProc.once("exit", () => r()));
  }

  // --- egress/proxy.mjs ---
  const eProxyPort = await reserveFreePort();
  const eProc = spawn(process.execPath, [join(REPO_ROOT, "egress", "proxy.mjs")], {
    env: {
      ...process.env,
      PORT: String(eProxyPort),
      ALLOW: "example.com",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let eExited: number | null = null;
  let eStderr = "";
  eProc.stderr.on("data", (c) => (eStderr += String(c)));
  eProc.on("exit", (code) => (eExited = code));

  try {
    await waitFor(async () => {
      return await new Promise<boolean>((resolve) => {
        const s = net.connect(eProxyPort, "127.0.0.1", () => {
          s.end();
          resolve(true);
        });
        s.on("error", () => resolve(false));
      });
    }, "egress proxy listening");

    // Malformed CONNECT target (:443 with empty host) must return 400 and never crash
    const badRes = await new Promise<string>((resolve, reject) => {
      const s = net.connect(eProxyPort, "127.0.0.1", () => {
        s.write("CONNECT :443 HTTP/1.1\r\nHost: :443\r\n\r\n");
      });
      let out = "";
      s.on("data", (d) => (out += d.toString()));
      s.on("end", () => resolve(out));
      s.on("error", reject);
    });
    assert.match(badRes, /400 Bad Request/);

    // Abrupt client reset on CONNECT
    await new Promise<void>((resolve) => {
      const s = net.connect(eProxyPort, "127.0.0.1", () => {
        s.write("CONNECT forbidden.example.org:443 HTTP/1.1\r\nHost: forbidden.example.org:443\r\n\r\n", () => {
          s.resetAndDestroy();
          resolve();
        });
      });
      s.on("error", () => resolve());
    });

    await new Promise((r) => setTimeout(r, 150));
    assert.equal(eExited, null, `egress/proxy.mjs crashed: ${eStderr}`);
  } finally {
    eProc.kill("SIGTERM");
    await new Promise<void>((r) => eProc.once("exit", () => r()));
  }
});

// ---------------------------------------------------------------- P1: BrowserManager concurrent start race & maxBrowsers enforcement

class SlowCountingBrowserBackend implements BrowserBackend {
  private inner = new FakeBrowserBackend();
  startCalls = 0;
  activeNow = 0;
  peakActive = 0;
  delayMs: number;

  constructor(delayMs = 80) {
    this.delayMs = delayMs;
  }

  async isAvailable(): Promise<{ ok: boolean; reason?: string }> {
    await new Promise((r) => setTimeout(r, 15));
    return { ok: true };
  }

  async start(opts: BrowserStartOptions): Promise<BrowserInstance> {
    this.startCalls++;
    this.activeNow++;
    if (this.activeNow > this.peakActive) this.peakActive = this.activeNow;
    await new Promise((r) => setTimeout(r, this.delayMs));
    const inst = await this.inner.start(opts);
    const origClose = inst.close.bind(inst);
    inst.close = async () => {
      this.activeNow = Math.max(0, this.activeNow - 1);
      await origClose();
    };
    return inst;
  }

  clearData(agentId: string): Promise<void> {
    return this.inner.clearData(agentId);
  }
}

test("P1 browser: concurrent ensureStarted deduplicates per agent (no orphan container leak) and enforces maxBrowsers atomically", async () => {
  const backend = new SlowCountingBrowserBackend(80);
  const h = await startApp({ browserBackend: backend, browserSlotWaitMs: 120 });
  try {
    const owner = await setupOwner(h);
    const a1 = await mockAgent(owner, "alpha");
    const a2 = await mockAgent(owner, "beta");

    // 1. Three concurrent starts for the SAME agent must share one backend.start() call (zero orphan leak).
    const [s1, s2, s3] = await Promise.all([
      h.app.browser.ensureStarted(a1.id),
      h.app.browser.ensureStarted(a1.id),
      h.app.browser.ensureStarted(a1.id),
    ]);
    assert.equal(backend.startCalls, 1, "concurrent starts for same agent must invoke backend.start() only once");
    assert.strictEqual(s1, s2);
    assert.strictEqual(s2, s3);

    await h.app.browser.stop(a1.id);
    assert.equal(backend.activeNow, 0, "no leaked browser instances after stop");

    // 2. With maxBrowsers = 1, two DIFFERENT agents racing ensureStarted concurrently must NEVER both launch at once.
    h.app.browser.updateSettings({ maxBrowsers: 1 });
    backend.startCalls = 0;
    backend.peakActive = 0;

    const results = await Promise.allSettled([
      h.app.browser.ensureStarted(a1.id),
      h.app.browser.ensureStarted(a2.id),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    assert.equal(fulfilled.length, 1, "exactly one agent acquires the single slot");
    assert.equal(rejected.length, 1, "second concurrent agent is blocked by the busy slot limit");
    assert.match(String(rejected[0].reason?.message ?? rejected[0].reason), /slots are busy/i);
    assert.equal(backend.peakActive, 1, "peak active browser instances never exceeds maxBrowsers=1");
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------- P1: Telegram HTML nesting, split safety, long cards & entity fallback

function assertBalancedTelegramHtml(html: string): void {
  const stack: string[] = [];
  const tagRe = /<\/?(b|i|code|pre|a)(?:\s[^>]*)?>/g;
  for (const m of html.matchAll(tagRe)) {
    const full = m[0];
    const tag = m[1];
    if (full.startsWith("</")) {
      const top = stack.pop();
      assert.equal(top, tag, `misnested/unexpected closing tag </${tag}> (expected </${top}>) in: ${html}`);
    } else {
      stack.push(tag);
    }
  }
  assert.equal(stack.length, 0, `unclosed HTML tags [${stack.join(", ")}] in: ${html}`);
  // No truncated tag at the end (e.g. "<b" or "<a href=")
  const stripped = html.replace(/<\/?(?:b|i|code|pre|a)(?:\s[^>]*)?>/g, "");
  assert.ok(!stripped.includes("<") && !stripped.includes(">"), `stray or truncated angle bracket in: ${html}`);
  // No truncated HTML entity at the end (e.g. "&am" or "&quo")
  assert.ok(!/&[a-zA-Z]{1,6}$/.test(stripped), `truncated HTML entity at end of chunk: ${html.slice(-20)}`);
}

test("P1 telegram: markdownToTelegramHtml never produces crossed tags and splitTelegramHtml never slices mid-tag or mid-entity", () => {
  // Crossed bold/italic markers must produce valid balanced HTML (no <b>...<i>...</b>...</i>)
  const crossed1 = markdownToTelegramHtml("**bold _italic** end_");
  assertBalancedTelegramHtml(crossed1);
  assert.ok(crossed1.includes("<b>bold _italic</b>"));

  const crossed2 = markdownToTelegramHtml("**foo *bar** baz*");
  assertBalancedTelegramHtml(crossed2);

  // Valid nested bold + italic continues to work
  const nested = markdownToTelegramHtml("**bold _italic_ bold**");
  assertBalancedTelegramHtml(nested);
  assert.equal(nested, "<b>bold <i>italic</i> bold</b>");
  assertBalancedTelegramHtml(markdownToTelegramHtml("**bold *italic* bold**"));

  // Dense escapable characters (&, <, >, ") inside an unclosed fenced block with tight maxLen
  const dense = "```js\n" + '<a&"b">'.repeat(400);
  const chunks = splitTelegramHtml("<b>Wren</b>\n", dense, 160);
  assert.ok(chunks.length >= 2);
  for (const ch of chunks) {
    assert.ok(ch.length <= 160, `chunk exceeded maxLen (${ch.length} > 160)`);
    assertBalancedTelegramHtml(ch);
  }
});

test("P1 telegram: long notification cards stay within 4096 chars and HTML entity parse errors fall back to plain text", async () => {
  const sentMessages: any[] = [];
  let rejectFirstHtml = true;

  const tgServer = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: any = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {}
      const method = (req.url || "").split("/").pop() || "";
      if (method === "getMe") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result: { id: 998877, username: "r3_test_bot", first_name: "R3Bot" } }));
        return;
      }
      if (method === "getUpdates") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result: [] }));
        return;
      }
      if (method === "sendMessage") {
        if (String(body.text ?? "").length > TELEGRAM_MAX_MESSAGE_LEN) {
          res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: message is too long" }));
          return;
        }
        if (rejectFirstHtml && body.parse_mode === "HTML" && String(body.text).includes("fallback-probe")) {
          rejectFirstHtml = false;
          res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: can't parse entities: Unexpected end tag" }));
          return;
        }
        sentMessages.push(body);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result: { message_id: sentMessages.length } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result: {} }));
    });
  });
  await new Promise<void>((r) => tgServer.listen(0, "127.0.0.1", r));
  const tgUrl = `http://127.0.0.1:${(tgServer.address() as AddressInfo).port}`;

  const h = await startApp({ telegramPollTimeoutSec: 1, telegramBackoffBaseMs: 25 });
  try {
    const owner = await setupOwner(h);
    const chat = (await owner.post("/api/chats", { name: "Alerts", agents: [] })).json.chat;
    const bot = (await owner.post("/api/telegram/bots", { token: "998877:AAFakeR3TelegramToken_ABCDEF", apiBase: tgUrl })).json.bot;
    const code = (await owner.post(`/api/telegram/bots/${bot.id}/link-code`, { chatId: chat.id })).json.code;
    const claimed = h.app.telegram.claimLinkCode(bot.id, code, "tg-chat-1", "Ops Group", "group");
    assert.equal(claimed.linked, true);

    // 1. Oversized notification card (> 5000 chars with HTML-escapable chars) must be truncated cleanly to <= 4096 and delivered.
    const hugeBody = "Line <item & alert> ".repeat(300);
    h.app.svc.insertMessage({ chatId: chat.id, authorType: "system", authorId: "", kind: "plan", body: hugeBody, meta: {} });
    await waitFor(() => sentMessages.some((m) => String(m.text).startsWith("<b>Plan</b>:")), "oversized plan card delivered");
    const planMsg = sentMessages.find((m) => String(m.text).startsWith("<b>Plan</b>:"));
    assert.ok(planMsg.text.length <= TELEGRAM_MAX_MESSAGE_LEN, `card length ${planMsg.text.length} <= 4096`);
    assertBalancedTelegramHtml(planMsg.text);

    // 2. If Telegram rejects HTML with "can't parse entities", outbound sender retries as plain text instead of silently dropping the message.
    await owner.post(`/api/chats/${chat.id}/messages`, { body: "Hello **fallback-probe** team" });
    await waitFor(() => sentMessages.some((m) => !m.parse_mode && String(m.text).includes("fallback-probe")), "plain-text fallback message delivered");
    const fallbackMsg = sentMessages.find((m) => !m.parse_mode && String(m.text).includes("fallback-probe"));
    assert.ok(fallbackMsg.text.includes("fallback-probe"));
  } finally {
    await h.close();
    await new Promise<void>((r) => {
      tgServer.closeAllConnections?.();
      tgServer.close(() => r());
    });
  }
});
