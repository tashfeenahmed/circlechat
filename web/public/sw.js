// SPDX-License-Identifier: AGPL-3.0-only
// CircleChat service worker: cache-first for hashed /assets/*, network-first with
// an offline fallback for navigations. Never touches API, websocket, hooks, MCP,
// SSO, model proxy, invite or non-GET requests.
const CACHE_NAME = "circlechat-v1";

const BYPASS_PREFIXES = ["/api", "/api/oauth", "/ws", "/hooks", "/mcp", "/sso", "/llm", "/invite", "/reset", "/p", "/head.js", "/sw.js", "/healthz"];

function matchesPrefix(pathname, prefix) {
  return pathname === prefix || pathname.startsWith(prefix + "/");
}

/** Decide how the worker handles a request: "asset", "navigate", or "bypass". */
function classifyRequest(method, pathname, mode, sameOrigin) {
  if (method !== "GET" || !sameOrigin) return "bypass";
  for (let i = 0; i < BYPASS_PREFIXES.length; i++) {
    if (matchesPrefix(pathname, BYPASS_PREFIXES[i])) return "bypass";
  }
  if (pathname.startsWith("/assets/")) return "asset";
  if (mode === "navigate" || pathname === "/" || pathname === "/index.html") return "navigate";
  return "bypass";
}

const OFFLINE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#F4F5F8">
<title>CircleChat</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    min-height: 100dvh;
    display: grid;
    place-items: center;
    padding: 24px;
    background: #F4F5F8;
    color: #17181F;
    font: 15px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .card {
    width: 100%;
    max-width: 380px;
    background: #FFFFFF;
    border-radius: 22px;
    padding: 32px 28px;
    text-align: center;
    box-shadow: 0 2px 4px rgba(20, 22, 40, .04), 0 18px 40px -18px rgba(20, 22, 40, .18);
  }
  .mark {
    width: 44px;
    height: 44px;
    margin: 0 auto 18px;
    display: block;
  }
  h1 {
    font-size: 22px;
    font-weight: 700;
    letter-spacing: -.02em;
    margin-bottom: 8px;
  }
  p {
    color: #4A4D5C;
    margin-bottom: 22px;
  }
  button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 44px;
    padding: 0 24px;
    border: 0;
    border-radius: 99px;
    background: #17181F;
    color: #FFFFFF;
    font: inherit;
    font-weight: 500;
    cursor: pointer;
  }
  a { color: inherit; }
  button:focus-visible { outline: 2px solid #2F57F5; outline-offset: 2px; }
</style>
</head>
<body>
  <main class="card">
    <svg class="mark" xmlns="http://www.w3.org/2000/svg" viewBox="1 1 62 62" aria-hidden="true">
      <circle cx="32" cy="32" r="30" fill="#17181F"/>
      <path d="M30.06 25.55A11 11 0 1 0 30.06 36.45A5.72 5.72 0 1 1 30.06 25.55ZM54.56 25.55A11 11 0 1 0 54.56 36.45A5.72 5.72 0 1 1 54.56 25.55Z" fill="#fff"/>
    </svg>
    <h1>You are offline.</h1>
    <p>CircleChat will reconnect when the network is back.</p>
    <button type="button" onclick="location.reload()">Retry</button>
  </main>
  <script>
    // The network is fine, so it is the server: it restarts, or a hosted workspace is closed.
    if (navigator.onLine) {
      document.querySelector("h1").textContent = "This workspace doesn't answer.";
      var p = document.querySelector("p");
      p.textContent = "It may be restarting. This page opens it when it is back.";
      if (/\\.circlechat\\.co$/.test(location.hostname)) {
        p.append(" Is it closed? See ");
        var a = document.createElement("a");
        a.href = "https://cloud.circlechat.co/dashboard";
        a.textContent = "your workspace page";
        p.append(a, ".");
      }
    }
    window.addEventListener("online", function () { location.reload(); });
    setInterval(function () {
      fetch("/healthz").then(function (r) { if (r.ok) location.reload(); }, function () {});
    }, 5000);
  </script>
</body>
</html>`;

if (typeof self !== "undefined" && typeof self.addEventListener === "function") {
  self.addEventListener("install", () => {
    self.skipWaiting();
  });

  self.addEventListener("activate", (event) => {
    event.waitUntil(
      caches
        .keys()
        .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
        .then(() => self.clients.claim()),
    );
  });

  self.addEventListener("fetch", (event) => {
    const req = event.request;
    let url;
    try {
      url = new URL(req.url);
    } catch {
      return;
    }
    const kind = classifyRequest(req.method, url.pathname, req.mode, url.origin === self.location.origin);
    if (kind === "bypass") return;

    if (kind === "asset") {
      event.respondWith(
        caches.open(CACHE_NAME).then((cache) =>
          cache.match(req).then((hit) => {
            if (hit) return hit;
            return fetch(req).then((res) => {
              if (res && res.ok && res.type === "basic") cache.put(req, res.clone());
              return res;
            });
          }),
        ),
      );
      return;
    }

    if (kind === "navigate") {
      event.respondWith(
        fetch(req).catch(
          () =>
            new Response(OFFLINE_HTML, {
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
            }),
        ),
      );
    }
  });

  self.addEventListener("push", (event) => {
    let data = {};
    if (event.data) {
      try {
        data = event.data.json();
      } catch {
        try {
          data = { body: event.data.text() };
        } catch {
          data = {};
        }
      }
    }
    const title = typeof data.title === "string" && data.title.trim() ? data.title.trim() : "CircleChat";
    const body = typeof data.body === "string" ? data.body : "";
    const tag = typeof data.chatId === "string" && data.chatId ? data.chatId : "circlechat";
    const rawUrl = typeof data.url === "string" ? data.url : "/";
    const url = rawUrl.startsWith("/") && !rawUrl.startsWith("//") ? rawUrl : "/";
    event.waitUntil(
      self.registration.showNotification(title, {
        body,
        icon: "/icons/icon-192.png",
        badge: "/icons/icon-192.png",
        tag,
        data: { url },
      }),
    );
  });

  self.addEventListener("notificationclick", (event) => {
    event.notification.close();
    const rawUrl = event.notification && event.notification.data && typeof event.notification.data.url === "string" ? event.notification.data.url : "/";
    const targetPath = rawUrl.startsWith("/") && !rawUrl.startsWith("//") ? rawUrl : "/";
    const targetUrl = new URL(targetPath, self.location.origin).href;
    event.waitUntil(
      self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
        for (let i = 0; i < list.length; i++) {
          const client = list[i];
          if (client.url && client.url.startsWith(self.location.origin)) {
            client.postMessage({ type: "cc:navigate", url: targetPath });
            if (typeof client.focus === "function") return client.focus();
            return;
          }
        }
        if (typeof self.clients.openWindow === "function") return self.clients.openWindow(targetUrl);
      }),
    );
  });
}

if (typeof globalThis !== "undefined") {
  globalThis.__ccSwClassify = classifyRequest;
}
