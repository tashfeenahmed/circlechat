// SPDX-License-Identifier: AGPL-3.0-only
// Filtering forward proxy + authenticated control relay for agent browser containers.
// Runs in a dedicated proxy container attached to the default bridge (for public internet)
// and to each active browser container's --internal Docker network.
//
// Port PROXY_PORT (3128): HTTP + CONNECT proxy for Chromium. Resolves DNS itself, refuses
//   every private/loopback/link-local/CGNAT/multicast/metadata/internal address on every
//   connection, and connects directly to the validated IP (preventing DNS rebinding).
// Port CTL_PORT (3129): Authenticated reverse proxy (bound to 127.0.0.1 on the host)
//   that forwards CircleChat server control requests to browser containers on the internal network.
import http from "node:http";
import net from "node:net";
import { lookup } from "node:dns/promises";
import { timingSafeEqual } from "node:crypto";
import { isBlockedHost, isBlockedIp, matchesAllowlist, normalizeHost } from "./ipfilter.mjs";

const PROXY_PORT = Number(process.env.PROXY_PORT ?? 3128);
const CTL_PORT = Number(process.env.CTL_PORT ?? 3129);
const CTL_TOKEN = String(process.env.CTL_TOKEN ?? "");
const MODE = (process.env.MODE ?? "open").trim().toLowerCase(); // open | allowlist | none
const ALLOW = (process.env.ALLOW ?? "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

// Test-only hooks (never set by CircleChat config or API; used only by test/real/real-browser.ts)
const TEST_DNS_MAP = (() => {
  const m = new Map();
  for (const entry of (process.env.TEST_DNS_MAP ?? "").split(",").filter(Boolean)) {
    const idx = entry.indexOf("=");
    if (idx > 0) m.set(normalizeHost(entry.slice(0, idx)), entry.slice(idx + 1).trim());
  }
  return m;
})();
const TEST_ALLOW_PRIVATE = new Set(
  (process.env.TEST_ALLOW_PRIVATE ?? "")
    .split(",")
    .map(normalizeHost)
    .filter(Boolean),
);
const ALLOWED_PORTS = new Set([
  80,
  443,
  ...(process.env.TEST_ALLOW_PORTS ?? "")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0 && n < 65536),
]);

function safeEq(a, b) {
  if (!a || !b) return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const denyLog = (what, reason) => console.log(`${new Date().toISOString()} blocked ${what} (${reason})`);

/** Resolve a host and verify every resulting IP is on the public internet (unless test-exempted). */
async function resolveAndValidate(rawHost, port) {
  const host = normalizeHost(rawHost);
  if (!host) return { ok: false, reason: "empty host" };
  if (MODE === "none") return { ok: false, reason: "egress is set to none" };
  if (!ALLOWED_PORTS.has(port)) return { ok: false, reason: `port ${port} is not allowed` };

  const testPrivateAllowed = TEST_ALLOW_PRIVATE.has(host);
  if (!testPrivateAllowed && isBlockedHost(host)) {
    return { ok: false, reason: "forbidden host" };
  }
  if (MODE === "allowlist" && !testPrivateAllowed && !matchesAllowlist(host, ALLOW)) {
    return { ok: false, reason: "not on workspace allow list" };
  }

  let addrs;
  if (TEST_DNS_MAP.has(host)) {
    const mapped = TEST_DNS_MAP.get(host);
    addrs = [{ address: mapped, family: mapped.includes(":") ? 6 : 4 }];
  } else if (net.isIP(host)) {
    addrs = [{ address: host, family: net.isIP(host) }];
  } else {
    try {
      addrs = await lookup(host, { all: true, verbatim: true });
    } catch {
      return { ok: false, reason: "DNS lookup failed" };
    }
  }
  if (!addrs?.length) return { ok: false, reason: "no DNS records" };

  if (!testPrivateAllowed) {
    for (const a of addrs) {
      if (isBlockedIp(a.address)) {
        return { ok: false, reason: `resolved to forbidden IP ${a.address}` };
      }
    }
  }
  // Prefer IPv4 when available for reliability inside Docker bridge networks
  const picked = addrs.find((a) => a.family === 4) ?? addrs[0];
  return { ok: true, ip: picked.address, family: picked.family, host };
}

// ---------------------------------------------------------------- Forward Proxy (for Chromium)
const proxyServer = http.createServer(async (req, res) => {
  let clientAborted = false;
  let up = null;
  req.on("error", () => {
    clientAborted = true;
    up?.destroy();
  });
  res.on("close", () => {
    if (!res.writableEnded) {
      clientAborted = true;
      up?.destroy();
    }
  });
  try {
    let url;
    try {
      url = new URL(req.url ?? "");
    } catch {
      return void res.writeHead(400, { "content-type": "text/plain" }).end("absolute URL expected\n");
    }
    if (url.protocol !== "http:") {
      denyLog(`${req.method} ${url.protocol}//${url.hostname}`, "unsupported protocol");
      return void res.writeHead(403, { "content-type": "text/plain" }).end("CircleChat blocked this protocol\n");
    }
    const port = Number(url.port || 80);
    const check = await resolveAndValidate(url.hostname, port);
    if (clientAborted || req.destroyed || res.destroyed) return;
    if (!check.ok) {
      denyLog(`${req.method} ${url.hostname}:${port}`, check.reason);
      return void res.writeHead(403, { "content-type": "text/plain" }).end(`CircleChat blocked ${url.hostname}: ${check.reason}\n`);
    }
    const headers = { ...req.headers };
    delete headers["proxy-connection"];
    delete headers["proxy-authorization"];
    headers.host = url.host;
    up = http.request(
      {
        hostname: url.hostname,
        port,
        method: req.method,
        path: url.pathname + url.search,
        headers,
        // Connect strictly to the validated IP (prevents DNS rebinding)
        lookup: (_h, opts, cb) => {
          if (typeof opts === "function") return opts(null, check.ip, check.family);
          if (opts && opts.all) return cb(null, [{ address: check.ip, family: check.family }]);
          cb(null, check.ip, check.family);
        },
      },
      (r) => {
        if (res.destroyed) {
          r.destroy();
          return;
        }
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      },
    );
    up.on("error", (e) => {
      if (res.destroyed) return;
      if (res.headersSent) res.end();
      else res.writeHead(502, { "content-type": "text/plain" }).end(`${e.message}\n`);
    });
    req.pipe(up);
  } catch (e) {
    up?.destroy();
    if (!res.destroyed && !res.headersSent) {
      res.writeHead(502, { "content-type": "text/plain" }).end(`${e?.message || "proxy error"}\n`);
    }
  }
});

proxyServer.on("connect", async (req, socket, head) => {
  let up = null;
  socket.on("error", () => {
    up?.destroy();
  });
  socket.on("close", () => {
    up?.destroy();
  });
  try {
    const raw = String(req.url ?? "");
    const m = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(raw);
    if (!m) {
      if (!socket.destroyed) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }
    const host = m[1];
    const port = Number(m[2]);
    const check = await resolveAndValidate(host, port);
    if (socket.destroyed) return;
    if (!check.ok) {
      denyLog(`CONNECT ${host}:${port}`, check.reason);
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    up = net.connect({ host: check.ip, port, family: check.family }, () => {
      if (socket.destroyed) {
        up.destroy();
        return;
      }
      socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
      if (head?.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on("error", () => {
      if (!socket.destroyed) socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    });
  } catch {
    up?.destroy();
    if (!socket.destroyed) socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
  }
});

proxyServer.listen(PROXY_PORT, "0.0.0.0", () => {
  console.log(`browser egress proxy on :${PROXY_PORT}; mode=${MODE}; allow=${ALLOW.join(",") || "-"}`);
});

// ---------------------------------------------------------------- Control Relay (for CircleChat server)
const SAFE_CONTAINER = /^cc-browser-[a-z0-9-]+$/;

const ctlServer = http.createServer((req, res) => {
  let up = null;
  req.on("error", () => {
    up?.destroy();
  });
  if (req.url === "/healthz") {
    return void res.writeHead(200, { "content-type": "text/plain" }).end("ok");
  }
  const tok = String(req.headers["x-cc-proxy-token"] ?? "");
  if (!CTL_TOKEN || !safeEq(tok, CTL_TOKEN)) {
    return void res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "forbidden" }));
  }
  const m = /^\/ctl\/([^/]+)(\/.*)?$/.exec(req.url ?? "");
  if (!m || !SAFE_CONTAINER.test(m[1])) {
    return void res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "unknown target" }));
  }
  const target = m[1];
  const path = m[2] || "/";
  const headers = { ...req.headers };
  delete headers["x-cc-proxy-token"];
  headers.host = `${target}:9223`;

  up = http.request({ hostname: target, port: 9223, method: req.method, path, headers }, (r) => {
    res.writeHead(r.statusCode ?? 502, r.headers);
    r.pipe(res);
  });
  up.on("error", (e) => {
    if (res.destroyed) return;
    if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: e.message }));
  });
  res.on("close", () => {
    if (!res.writableEnded) up.destroy();
  });
  req.pipe(up);
});

ctlServer.listen(CTL_PORT, "0.0.0.0", () => {
  console.log(`browser control relay on :${CTL_PORT}`);
});
