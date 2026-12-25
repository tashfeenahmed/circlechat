// SPDX-License-Identifier: AGPL-3.0-only
// The agents' only way out: an HTTP proxy that lets through CircleChat itself and the
// hosts on the allow list, and nothing else. Agent containers sit on a Docker network
// with no route out, so traffic that ignores the proxy simply fails.
//   ALWAYS  host:port pairs that are always allowed (CircleChat's tool gateway and model proxy)
//   ALLOW   comma-separated hosts; "*.example.com" matches subdomains; ports 80 and 443 only
import http from "node:http";
import net from "node:net";

const always = new Set((process.env.ALWAYS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
const allow = (process.env.ALLOW ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const PORT = Number(process.env.PORT ?? 3128);

function allowed(host, port) {
  host = String(host).toLowerCase().replace(/^\[|\]$/g, "");
  if (always.has(`${host}:${port}`)) return true;
  if (port !== 80 && port !== 443) return false;
  return allow.some((a) => (a.startsWith("*.") ? host.endsWith(a.slice(1)) || host === a.slice(2) : host === a));
}
const deny = (what) => console.log(`${new Date().toISOString()} blocked ${what}`);

const server = http.createServer((req, res) => {
  let up = null;
  req.on("error", () => up?.destroy());
  res.on("close", () => {
    if (!res.writableEnded) up?.destroy();
  });
  // plain HTTP: the client sends an absolute URL
  let url;
  try {
    url = new URL(req.url);
  } catch {
    return void res.writeHead(400).end("absolute URL expected\n");
  }
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  if (url.protocol !== "http:" || !allowed(url.hostname, port)) {
    deny(`${req.method} ${url.hostname}:${port}`);
    return void res.writeHead(403, { "content-type": "text/plain" }).end(`CircleChat blocked ${url.hostname}: not on this workspace's allow list\n`);
  }
  const headers = { ...req.headers };
  delete headers["proxy-connection"];
  delete headers["proxy-authorization"];
  up = http.request({ host: url.hostname, port, method: req.method, path: url.pathname + url.search, headers }, (r) => {
    if (res.destroyed) {
      r.destroy();
      return;
    }
    res.writeHead(r.statusCode ?? 502, r.headers);
    r.pipe(res);
  });
  up.on("error", (e) => {
    if (res.destroyed) return;
    if (res.headersSent) res.end();
    else res.writeHead(502).end(`${e.message}\n`);
  });
  req.pipe(up);
});

// HTTPS and other TLS: CONNECT host:port, then a raw tunnel
server.on("connect", (req, socket, head) => {
  let up = null;
  socket.on("error", () => up?.destroy());
  socket.on("close", () => up?.destroy());
  const raw = String(req.url ?? "");
  const m = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(raw);
  if (!m) {
    if (!socket.destroyed) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    return;
  }
  const host = m[1].replace(/^\[|\]$/g, "");
  const port = Number(m[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !allowed(host, port)) {
    deny(`CONNECT ${host}:${port}`);
    if (!socket.destroyed) socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    return;
  }
  up = net.connect(port, host, () => {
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
});

server.listen(PORT, () => console.log(`egress filter on :${PORT}; always ${[...always].join(" ") || "-"}; allow ${allow.join(" ") || "-"}`));
