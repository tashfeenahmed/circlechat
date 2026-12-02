// SPDX-License-Identifier: AGPL-3.0-only
// Real Docker end-to-end verification for per-agent browsers (not part of `npm test`).
// Run: node test/real/real-browser.ts
// Proves:
//   1. Builds browser/ and browser-proxy images on demand; Chromium runs with sandbox ON.
//   2. Mock agent opens https://example.com, reads outline, clicks link, attaches screenshot to chat.
//   3. Network rules refuse host.docker.internal:<port>/healthz, 127.0.0.1, 169.254.169.254,
//      and a public-looking name overridden to resolve to a private IP via test DNS hook.
//   4. Local HTTPS login + 2FA container proves browser_fill_login and browser_fill_code (TOTP)
//      and vault leak guards (masked read, screenshot refused when password revealed).
//   5. Live WebSocket viewer (/ws/browser/:agentId) receives real JPEG frames.
//   6. Measures container memory (docker stats --no-stream) idle and with a page open.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import WebSocket from "ws";
import { startApp, setupOwner, mockAgent, agentReply, waitFor } from "../helpers.ts";
import { DockerBrowserBackend } from "../../server/src/browser/docker.ts";
import { generateTotp } from "../../server/src/totp.ts";

const execFileP = promisify(execFile);
const docker = (args: string[], timeout = 60_000) =>
  execFileP("docker", args, { timeout, maxBuffer: 20 * 1024 * 1024 }).then((r) => r.stdout.trim());

const TEST_NET = `cc-real-login-net-${Date.now().toString(36)}`;
const TEST_LOGIN_CTR = `cc-real-login-srv-${Date.now().toString(36)}`;
const TEST_LOGIN_HOST = "portal.lumen-real-test.example";
const TEST_TOTP_SECRET = "JBSWY3DPEHPK3PXP";

/** Start a tiny Node HTTPS login + 2FA test server in a second container on TEST_NET. */
async function startTestLoginServer(): Promise<{ ip: string; stop(): Promise<void> }> {
  // Generate self-signed cert on the host (node:24-slim does not ship openssl)
  const tmp = mkdtempSync(join(tmpdir(), "cc-real-cert-"));
  let keyPem = "";
  let certPem = "";
  try {
    await execFileP("openssl", [
      "req", "-x509", "-newkey", "rsa:2048",
      "-keyout", join(tmp, "k.pem"),
      "-out", join(tmp, "c.pem"),
      "-days", "1", "-nodes",
      "-subj", `/CN=${TEST_LOGIN_HOST}`,
    ]);
    keyPem = readFileSync(join(tmp, "k.pem"), "utf8");
    certPem = readFileSync(join(tmp, "c.pem"), "utf8");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  await docker(["network", "create", TEST_NET]);
  const script = `
    const https = require("node:https");
    const opts = { key: process.env.KEY_PEM, cert: process.env.CERT_PEM };
    const html = \`<!doctype html><html><head><title>Lumen Portal Sign In</title></head><body>
      <h1>Sign in to Lumen Portal</h1>
      <form id="f" onsubmit="event.preventDefault(); document.getElementById('status').textContent = 'Signed in: ' + document.getElementById('u').value + ' / pwlen=' + document.getElementById('p').value.length + ' / otp=' + document.getElementById('otp').value;">
        <label for="u">Email</label><input id="u" name="email" type="email" autocomplete="username" />
        <label for="p">Password</label><input id="p" name="password" type="password" autocomplete="current-password" />
        <label for="otp">2FA Code</label><input id="otp" name="totp" type="text" autocomplete="one-time-code" />
        <button type="submit">Sign in</button>
      </form>
      <button id="showpw" type="button" onclick="document.getElementById('p').type='text'">Show password</button>
      <p id="status">Waiting</p>
    </body></html>\`;
    https.createServer(opts, (_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
    }).listen(443, "0.0.0.0", () => console.log("login server listening on :443"));
  `;
  await docker([
    "run", "-d", "--rm",
    "--name", TEST_LOGIN_CTR,
    "--network", TEST_NET,
    "-e", `KEY_PEM=${keyPem}`,
    "-e", `CERT_PEM=${certPem}`,
    "node:24-slim",
    "node", "-e", script,
  ]);
  const ip = await docker(["inspect", "-f", `{{(index .NetworkSettings.Networks "${TEST_NET}").IPAddress}}`, TEST_LOGIN_CTR]);
  await new Promise((r) => setTimeout(r, 800));
  return {
    ip,
    stop: async () => {
      await docker(["rm", "-f", TEST_LOGIN_CTR]).catch(() => {});
      await docker(["network", "rm", TEST_NET]).catch(() => {});
    },
  };
}

async function memStats(containerName: string): Promise<string> {
  return docker(["stats", "--no-stream", "--format", "{{.MemUsage}} ({{.MemPerc}})", containerName]);
}

async function main() {
  console.log("Checking Docker...");
  const ver = await docker(["info", "--format", "{{.ServerVersion}} {{.OSType}} {{.Architecture}}"]);
  console.log("Docker:", ver);

  console.log("Starting local HTTPS login test container...");
  const loginSrv = await startTestLoginServer();
  console.log(`Test login container IP: ${loginSrv.ip}`);

  const scope = `real-browser-${Date.now()}`;
  const dockerBackend = new DockerBrowserBackend({
    scope,
    egressMode: "open",
    testHooks: {
      dnsMap: {
        "rebind-private.example.com": "10.0.0.1",
        [TEST_LOGIN_HOST]: loginSrv.ip,
      },
      allowPrivateHosts: [TEST_LOGIN_HOST],
      ignoreHttpsErrors: true,
      extraProxyNetwork: TEST_NET,
    },
  });

  const h = await startApp({ browserBackend: dockerBackend, approvalTtlMs: 60_000, turnTimeoutMs: 120_000 });
  const ccPort = new URL(h.url).port;

  try {
    const c = await setupOwner(h);
    const wren = await mockAgent(c, "wren", { autonomy: "act" });
    const chat = (await c.post("/api/chats", { dmAgent: wren.id })).json.chat;

    // 1. Start browser idle and measure idle memory + verify Chromium sandbox ON
    console.log("Starting real browser container (builds images on first run)...");
    const started = await h.app.browser.startForPerson(wren.id);
    console.log("Started browser status:", started);
    assert.equal(started.sandbox, true, "Chromium MUST run with its own sandbox enabled (not --no-sandbox)");

    const ctrLine = await docker(["ps", "--filter", `label=circlechat.agent=${wren.id}`, "--filter", "label=circlechat.browser=1", "--format", "{{.Names}}"]);
    assert.ok(ctrLine, "browser container running");
    const idleMem = await memStats(ctrLine);
    console.log(`Memory (idle): ${idleMem}`);

    // 2. Open https://example.com, read outline, click link, take screenshot to chat
    console.log("Running mock agent browser tools on https://example.com...");
    let m = (await c.post(`/api/chats/${chat.id}/messages`, {
      body: '!tool browser_open {"url":"https://example.com/"}\n!tool browser_read {"mode":"outline"}',
    })).json.message;
    let reply = await agentReply(c, chat.id, wren.id, m.ts, 60_000);
    assert.match(reply.body, /Example Domain/);
    assert.match(reply.body, /\[e1\] link/);
    console.log("Opened and read https://example.com successfully.");

    const openMem = await memStats(ctrLine);
    console.log(`Memory (with https://example.com open): ${openMem}`);

    // Click link + screenshot into chat
    m = (await c.post(`/api/chats/${chat.id}/messages`, {
      body: '!tool browser_click {"ref":"e1"}\n!tool browser_screenshot {"toChat":true}',
    })).json.message;
    reply = await agentReply(c, chat.id, wren.id, m.ts, 60_000);
    assert.match(reply.body, /Attached to chat as browser-/);
    const msgs = (await c.get(`/api/chats/${chat.id}/messages`)).json.messages as any[];
    const shotMsg = msgs.find((x) => Array.isArray(x.meta?.files) && x.meta.files.some((f: any) => f.mime === "image/png"));
    assert.ok(shotMsg, "PNG screenshot attached to chat");
    console.log("Clicked link and attached real screenshot to chat.");

    // 3. Watch live stream over authenticated WebSocket and count real JPEG frames
    console.log("Connecting live screencast viewer WebSocket...");
    const wsUrl = h.url.replace(/^http/, "ws") + `/ws/browser/${wren.id}`;
    let frameCount = 0;
    let firstFrameBytes = 0;
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl, { headers: { cookie: c.cookie } });
      const timer = setTimeout(() => {
        ws.close();
        resolve();
      }, 3000);
      ws.on("message", (data, isBinary) => {
        if (isBinary) {
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
          // Verify JPEG magic bytes FF D8 FF
          assert.equal(buf[0], 0xff);
          assert.equal(buf[1], 0xd8);
          assert.equal(buf[2], 0xff);
          if (frameCount === 0) firstFrameBytes = buf.length;
          frameCount++;
          if (frameCount >= 3) {
            clearTimeout(timer);
            ws.close();
            resolve();
          }
        }
      });
      ws.on("open", () => {
        // Trigger a scroll so Chromium emits fresh screencast frames
        void h.app.browser.scroll(wren.id, chat.id, "down", 200).catch(() => {});
        setTimeout(() => void h.app.browser.scroll(wren.id, chat.id, "up", 200).catch(() => {}), 400);
      });
      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    assert.ok(frameCount >= 1, `expected live JPEG frames, got ${frameCount}`);
    console.log(`Screencast WebSocket received ${frameCount} real JPEG frames (first frame ${firstFrameBytes} bytes).`);

    // 4. Network isolation tests: all forbidden targets MUST FAIL
    console.log("Testing network isolation rules...");
    const forbidden = [
      `http://host.docker.internal:${ccPort}/healthz`,
      "http://127.0.0.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://rebind-private.example.com/",
      "file:///etc/passwd",
      "chrome://settings",
    ];
    for (const target of forbidden) {
      let failed = false;
      let errMsg = "";
      try {
        const res = await h.app.browser.open(wren.id, chat.id, target);
        // If Chromium showed an error page (ERR_TUNNEL_CONNECTION_FAILED / 403), or open threw:
        if (/403|blocked|err_/i.test(res)) failed = true;
        else {
          const read = await h.app.browser.read(wren.id, chat.id, "text");
          if (/CircleChat blocked|not on|forbidden|ERR_/i.test(read)) failed = true;
          else errMsg = `UNEXPECTED SUCCESS reading ${target}: ${read.slice(0, 200)}`;
        }
      } catch (e) {
        failed = true;
        errMsg = (e as Error).message;
      }
      assert.equal(failed, true, `Expected ${target} to be blocked! ${errMsg}`);
      console.log(`  BLOCKED OK: ${target} -> ${errMsg.slice(0, 120)}`);
    }

    // 5. Prove browser_fill_login + browser_fill_code (TOTP) + leak guard against real HTTPS container
    console.log("Testing browser_fill_login and browser_fill_code (TOTP) against real HTTPS container...");
    const login = (
      await c.post("/api/logins", {
        name: "Lumen Portal",
        host: TEST_LOGIN_HOST,
        username: "ops@lumen.test",
        password: "real-docker-vault-secret",
        totpSecret: TEST_TOTP_SECRET,
        agents: [wren.id],
      })
    ).json.login;

    // Open portal, fill login (approve allow_always), fill TOTP code, read outline (masked), reveal password (screenshot refused)
    const mFill = (
      await c.post(`/api/chats/${chat.id}/messages`, {
        body: `!tool browser_open {"url":"https://${TEST_LOGIN_HOST}/"}\n!tool browser_fill_login {"loginId":"${login.id}"}`,
      })
    ).json.message;
    const ap = await waitFor(async () => (await c.get("/api/approvals?state=pending")).json.approvals.find((a: any) => a.detail?.tool === "browser_fill_login"), "fill_login approval");
    await c.post(`/api/approvals/${ap.id}/decide`, { decision: "allow_always" });
    const rFill = await agentReply(c, chat.id, wren.id, mFill.ts, 60_000);
    assert.match(rFill.body, /Filled the username and password/);
    assert.ok(!rFill.body.includes("real-docker-vault-secret"));

    const expectedTotp = generateTotp({ key: TEST_TOTP_SECRET });
    const mCode = (
      await c.post(`/api/chats/${chat.id}/messages`, {
        body: `!tool browser_fill_code {"loginId":"${login.id}"}\n!tool browser_read {"mode":"outline"}`,
      })
    ).json.message;
    const rCode = await agentReply(c, chat.id, wren.id, mCode.ts, 60_000);
    assert.match(rCode.body, /Filled the 2FA code/);
    assert.ok(!rCode.body.includes(expectedTotp), "2FA code must not be returned to agent");
    assert.ok(!rCode.body.includes("real-docker-vault-secret"), "vault password must not appear in browser_read");
    assert.match(rCode.body, /\[filled from vault\]/);

    // Click "Show password" button and verify screenshot refuses!
    const showBtnMatch = /\[(e\d+)\] button "Show password"/.exec(rCode.body);
    assert.ok(showBtnMatch, `expected Show password button in outline:\n${rCode.body}`);
    const mLeak = (
      await c.post(`/api/chats/${chat.id}/messages`, {
        body: `!tool browser_click {"ref":"${showBtnMatch[1]}"}\n!tool browser_screenshot {}`,
      })
    ).json.message;
    const rLeak = await agentReply(c, chat.id, wren.id, mLeak.ts, 60_000);
    assert.match(rLeak.body, /vault-filled password is visible as plain text/i);
    console.log("Verified browser_fill_login, browser_fill_code (TOTP), read masking, and revealed-password screenshot guard!");

    console.log("\n=== REAL DOCKER BROWSER VERIFICATION PASSED ===");
    console.log(`Chromium sandbox: ON`);
    console.log(`Memory idle: ${idleMem}`);
    console.log(`Memory with example.com open: ${openMem}`);
    console.log(`Live WS JPEG frames received: ${frameCount} (first frame: ${firstFrameBytes} bytes)`);
  } finally {
    await h.close();
    await loginSrv.stop();
  }
}

main().catch((err) => {
  console.error("REAL BROWSER TEST FAILED:", err);
  process.exit(1);
});
