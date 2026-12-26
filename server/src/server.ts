// SPDX-License-Identifier: AGPL-3.0-only
// HTTP server: JSON API, the agents' MCP endpoint, webhooks, websocket events, the web app.
import { createServer, type IncomingMessage, type ServerResponse, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { getRequestListener } from "@hono/node-server";
import { WebSocketServer, WebSocket } from "ws";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import type { App } from "./app.ts";
import { buildApi, staticHandler, authenticateApiKey, browserStatusFor, canViewAgentBrowser, HIDDEN_BROWSER, inChat, statusFor, type Role } from "./api.ts";
import { REPO_ROOT } from "./agents/engines.ts";
import { resolveListenAddress } from "./hosting.ts";
import type { BrowserInputEvent, BrowserScreencastMode } from "./browser/types.ts";

function readBody(req: IncomingMessage, limit = 2_000_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** Close code for a person who was removed. The web app then shows the sign-in page. */
const WS_SIGNED_OUT = 4001;
const MCP_ROUTE = /^\/mcp\/([A-Za-z0-9_-]+)\/?(\?.*)?$/;

/** Serve the agents' MCP endpoint. Returns false when the url is not an MCP url. */
async function handleMcpRoute(app: App, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const mcp = (req.url ?? "/").match(MCP_ROUTE);
  if (!mcp) return false;
  let body: unknown = undefined;
  if (req.method === "POST") {
    const raw = await readBody(req);
    body = raw ? JSON.parse(raw) : undefined;
  }
  await app.gateway.handleMcp(req, res, mcp[1], body);
  return true;
}

/**
 * A second, narrow server for agent containers: only /mcp/* and /llm/* (each url
 * carries a per-agent token) and /healthz. Bound to the docker bridge address so
 * containers on Linux can reach it while the full API stays on loopback.
 */
export function createAgentServer(app: App): HttpServer {
  return createServer(async (req, res) => {
    try {
      if (await handleMcpRoute(app, req, res)) return;
      if (await app.runtime.modelProxy.handle(req, res)) return;
      if (req.url === "/healthz") return void res.writeHead(200, { "content-type": "text/plain" }).end("ok");
      res.writeHead(404, { "content-type": "text/plain" }).end("not found");
    } catch (e) {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: (e as Error).message }));
    }
  });
}

export const DEFAULT_AGENT_LISTEN_RETRY_MS = 5_000;
export const DEFAULT_AGENT_LISTEN_MAX_WAIT_MS = 60_000;

export interface AgentListenOptions {
  spec: string;
  port: number;
  resolveAddress?: (spec: string) => string | null;
  retryMs?: number;
  maxWaitMs?: number;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
}

export interface AgentListenHandle {
  ready: Promise<{ listening: boolean; address?: string; port?: number }>;
  stop(): void;
}

/**
 * Bind the narrow agent-facing server with retries (e.g. while docker0 comes up or a
 * port finishes releasing on restart) and return a bounded `ready` promise so start-up
 * can wait for the listener before warming or resuming agents.
 */
export function listenAgentServer(agentServer: HttpServer, opts: AgentListenOptions): AgentListenHandle {
  const resolveAddr = opts.resolveAddress ?? resolveListenAddress;
  const retryMs = opts.retryMs ?? DEFAULT_AGENT_LISTEN_RETRY_MS;
  const maxWaitMs = opts.maxWaitMs ?? DEFAULT_AGENT_LISTEN_MAX_WAIT_MS;
  const log = opts.log ?? ((m: string) => console.log(m));
  const warn = opts.warn ?? ((m: string) => console.error(m));

  let stopped = false;
  let settled = false;
  let retryTimer: NodeJS.Timeout | undefined;
  let waitTimer: NodeJS.Timeout | undefined;
  let resolveReady!: (r: { listening: boolean; address?: string; port?: number }) => void;

  const ready = new Promise<{ listening: boolean; address?: string; port?: number }>((resolve) => {
    resolveReady = resolve;
  });

  const finish = (r: { listening: boolean; address?: string; port?: number }) => {
    if (settled) return;
    settled = true;
    clearTimeout(waitTimer);
    waitTimer = undefined;
    resolveReady(r);
  };

  if (maxWaitMs > 0) {
    waitTimer = setTimeout(() => {
      waitTimer = undefined;
      if (stopped || settled) return;
      warn(`Agent gateway on ${opts.spec}:${opts.port} is not listening after ${Math.round(maxWaitMs / 1000)}s; continuing start-up while retrying in background.`);
      finish({ listening: false });
    }, maxWaitMs);
    waitTimer.unref?.();
  }

  const scheduleRetry = () => {
    if (stopped) return;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(tryListen, retryMs);
    retryTimer.unref?.();
  };

  const tryListen = () => {
    if (stopped || agentServer.listening) return;
    const addr = resolveAddr(opts.spec);
    if (!addr) {
      // docker0 appears when docker starts; keep trying rather than failing the whole server
      log(`Waiting for ${opts.spec} to have an address for the agent gateway...`);
      scheduleRetry();
      return;
    }
    const onError = (e: Error) => {
      agentServer.off("listening", onListening);
      if (stopped) return;
      warn(`Agent gateway listener on ${addr}:${opts.port} failed: ${e.message}. Retrying.`);
      scheduleRetry();
    };
    const onListening = () => {
      agentServer.off("error", onError);
      if (stopped) {
        agentServer.close();
        return;
      }
      const info = agentServer.address() as AddressInfo | null;
      const boundPort = info?.port ?? opts.port;
      log(`Agent gateway (tools only) on http://${addr}:${boundPort}/mcp/`);
      finish({ listening: true, address: addr, port: boundPort });
    };
    agentServer.once("error", onError);
    agentServer.once("listening", onListening);
    agentServer.listen(opts.port, addr);
  };

  tryListen();

  return {
    ready,
    stop() {
      stopped = true;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      clearTimeout(waitTimer);
      waitTimer = undefined;
      finish({ listening: agentServer.listening });
    },
  };
}

/**
 * CIRCLECHAT_HEAD_SCRIPT: an operator's own script file (for example their
 * analytics), served at /head.js and loaded by every page. Unset by default:
 * CircleChat itself sends nothing anywhere.
 */
export function loadHeadScript(path: string | undefined): Buffer | null {
  if (!path) return null;
  if (!existsSync(path)) {
    console.warn(`CIRCLECHAT_HEAD_SCRIPT ${path} not found; no head script`);
    return null;
  }
  return readFileSync(path);
}

export function withHeadScript(html: Buffer): Buffer {
  return Buffer.from(html.toString("utf8").replace(/<head\b[^>]*>/i, '$&\n<script src="/head.js"></script>'));
}

export function withNoIndex(html: Buffer): Buffer {
  return Buffer.from(html.toString("utf8").replace("</head>", '<meta name="robots" content="noindex">\n</head>'));
}

export function createHttpServer(app: App, opts?: { webDistDir?: string }): HttpServer {
  const api = buildApi(app);
  const apiListener = getRequestListener(api.fetch);
  const serveStatic = staticHandler(opts?.webDistDir ?? join(REPO_ROOT, "web", "dist"));
  const headScript = loadHeadScript(process.env.CIRCLECHAT_HEAD_SCRIPT);

  const server = createServer(async (req, res) => {
    const url = req.url ?? "/";
    try {
      // agents' tool endpoint and model proxy
      if (await handleMcpRoute(app, req, res)) return;
      if (await app.runtime.modelProxy.handle(req, res)) return;
      // incoming webhooks
      const hook = url.match(/^\/hooks\/([A-Za-z0-9_-]+)\/?$/);
      if (hook) {
        if (req.method !== "POST") return void res.writeHead(405).end();
        const raw = await readBody(req);
        const headers: Record<string, string | undefined> = {};
        for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v[0] : v;
        const r = app.triggers.handleWebhook(hook[1], raw, headers);
        res.writeHead(r.status, { "content-type": "text/plain" }).end(r.body);
        return;
      }
      if (url.startsWith("/api/") || url === "/sso" || url.startsWith("/sso?")) return apiListener(req, res);
      if (url === "/healthz") return void res.writeHead(200, { "content-type": "text/plain" }).end("ok");
      if (headScript && url.split("?")[0] === "/head.js") {
        return void res.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-cache" }).end(headScript);
      }
      const f = serveStatic(url);
      if (!f) return void res.writeHead(404, { "content-type": "text/plain" }).end("Web app not built. Run: npm run build");
      const pathname = url.split("?")[0];
      const isPublicPage = pathname === "/p" || pathname.startsWith("/p/");
      if (isPublicPage && f.type.startsWith("text/html")) {
        res
          .writeHead(200, {
            "content-type": f.type,
            "cache-control": "no-store",
            "x-robots-tag": "noindex, nofollow",
            "x-content-type-options": "nosniff",
            "x-frame-options": "DENY",
            "referrer-policy": "no-referrer",
            "content-security-policy":
              "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
          })
          .end(withNoIndex(f.body));
        return;
      }
      res
        .writeHead(200, {
          "content-type": f.type,
          "cache-control": url.includes("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
          // a page shown in the chat (GET /api/files/:id/view) can't take its frame to another site
          ...(f.type.startsWith("text/html") ? { "content-security-policy": "frame-src 'self'" } : {}),
        })
        .end(headScript && f.type.startsWith("text/html") ? withHeadScript(f.body) : f.body);
    } catch (e) {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: (e as Error).message }));
    }
  });

  // websocket: push events to signed-in browsers, filtered to what each user may see,
  // plus /ws/browser/:agentId for live binary JPEG screencast frames and human control.
  const wss = new WebSocketServer({ noServer: true });
  const browserViewersByUser = new Map<string, number>(); // `${agentId}:${userId}` -> open WS count
  const BROWSER_WS_ROUTE = /^\/ws\/browser\/([A-Za-z0-9_-]+)(?:\?.*)?$/;

  const authUpgradeUser = (req: IncomingMessage): { id: string; name: string; role: Role } | null => {
    const cookie = req.headers.cookie ?? "";
    const auth = typeof req.headers.authorization === "string" && /^Bearer\s+/i.test(req.headers.authorization) ? req.headers.authorization.replace(/^Bearer\s+/i, "").trim() : "";
    const tok = /(?:^|;\s*)cc_session=([^;]+)/.exec(cookie)?.[1] ?? new URL(req.url ?? "/", "http://x").searchParams.get("token") ?? auth;
    if (!tok) return null;
    let userId = "";
    if (tok.startsWith("cc_")) {
      const k = authenticateApiKey(app.db, tok);
      if (k) userId = k.userId;
    } else {
      const s = app.db.prepare("SELECT user_id, expires_at FROM sessions WHERE token = ?").get(tok) as any;
      if (s && s.expires_at >= Date.now()) userId = s.user_id;
    }
    if (!userId) return null;
    const u = app.db.prepare("SELECT id, name, role FROM users WHERE id = ? AND left_at IS NULL").get(userId) as { id: string; name: string; role: Role } | undefined;
    return u ?? null;
  };

  server.on("upgrade", (req, socket, head) => {
    const url = req.url ?? "";
    const brMatch = BROWSER_WS_ROUTE.exec(url);
    const isMainWs = url === "/ws" || url.startsWith("/ws?");
    if (!isMainWs && !brMatch) return socket.destroy();

    const user = authUpgradeUser(req);
    if (!user) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return socket.destroy();
    }
    if (brMatch) {
      const agent = app.svc.agent(brMatch[1]);
      if (!agent) {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        return socket.destroy();
      }
      if (!canViewAgentBrowser(app, user, agent.id)) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        return socket.destroy();
      }
      const wsMode: BrowserScreencastMode = new URL(url, "http://x").searchParams.get("mode") === "thumb" ? "thumb" : "panel";
      wss.handleUpgrade(req, socket, head, (ws) => attachBrowser(ws, user, agent.id, wsMode, () => !!authUpgradeUser(req)));
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => attach(ws, user, () => !!authUpgradeUser(req)));
  });

  /** Somebody was removed: say so and hang up, and do not wait for an answer. */
  const hangUp = (ws: WebSocket) => {
    ws.close(WS_SIGNED_OUT, "signed out");
    setTimeout(() => ws.terminate(), 1000).unref();
  };
  let nextConnId = 1;
  const attach = (ws: WebSocket, user: { id: string; name: string; role: Role }, stillSignedIn: () => boolean) => {
    const connId = `ws_${nextConnId++}`;
    const uid = user.id;
    const visible = (chatId: string) => inChat(app, uid, chatId);
    const currentRole = (): Role | null => {
      const r = app.db.prepare("SELECT role FROM users WHERE id = ? AND left_at IS NULL").get(uid) as { role: Role } | undefined;
      return r?.role ?? null;
    };
    const off = app.bus.onEvent((e) => {
      if (app.isStopped || ws.readyState !== WebSocket.OPEN) return;
      if (e.type === "person" && e.left && e.userId === uid) return hangUp(ws);
      if (e.type === "signed_out") return e.userId === uid && !stillSignedIn() ? hangUp(ws) : undefined;
      if (e.type === "chat_left") return e.userId === uid ? ws.send(JSON.stringify(e)) : undefined;
      const role = currentRole();
      if (!role) return;
      const admin = role === "owner" || role === "admin";
      const builder = admin || role === "builder";
      const seesChat = (chatId: string | undefined) => admin || (!!chatId && visible(chatId));

      if (e.type === "page" || e.type === "page_comment") {
        if (e.scope !== "workspace" && !seesChat(e.chatId)) return;
        ws.send(JSON.stringify(e));
        return;
      }
      if (e.type === "browser_image") {
        ws.send(JSON.stringify(e));
        return;
      }
      if (e.type === "agent_status") {
        ws.send(JSON.stringify({ ...e, status: statusFor(app, { id: uid, role }, e.status) }));
        return;
      }
      if (e.type === "browser_status" || e.type === "browser_action") {
        if (e.chatId ? visible(e.chatId) : canViewAgentBrowser(app, { id: uid, role }, e.agentId)) ws.send(JSON.stringify(e));
        else if (e.type === "browser_status" && builder) ws.send(JSON.stringify({ type: e.type, agentId: e.agentId, status: browserStatusFor(app, { id: uid, role }, e.agentId, { ...e.status, chatId: e.chatId }) }));
        return;
      }
      if (e.type === "approval") {
        const ap = e.approval as { chatId?: string; detail?: { requester?: { type?: string; id?: string } } } | undefined;
        const mine = ap?.detail?.requester?.type === "user" && ap.detail.requester.id === uid;
        if (!seesChat(ap?.chatId) && !mine) return;
        ws.send(JSON.stringify(e));
        return;
      }
      if (e.type === "memory") {
        const mem = e.memory as { scope?: string; scopeId?: string } | undefined;
        if (mem?.scope === "chat" && !seesChat(mem.scopeId)) return;
        ws.send(JSON.stringify(e));
        return;
      }
      if (e.type === "delivery") {
        const d = e.delivery as { chatId?: string } | undefined;
        if (d?.chatId ? !visible(d.chatId) : !builder) return;
        ws.send(JSON.stringify(e));
        return;
      }
      if (e.type === "agent_activity") {
        if (e.chatId ? !visible(e.chatId) : !builder) return;
        ws.send(JSON.stringify(e));
        return;
      }
      if (e.type === "trigger" || e.type === "trigger_deleted") {
        if (!seesChat(e.chatId)) return;
        if (e.type === "trigger" && e.trigger && typeof e.trigger === "object") {
          const { secret: _s, watchUrl: _wu, watchConfig: _wc, watchState: _ws, ...safe } = e.trigger as Record<string, unknown>;
          ws.send(JSON.stringify({ ...e, trigger: safe }));
          return;
        }
        ws.send(JSON.stringify(e));
        return;
      }
      if ((e.type === "message" || e.type === "message_updated") && (e.message as any)?.meta?.ownerOnly && !admin) return;
      if ("chatId" in e && e.chatId && !visible(e.chatId)) return;
      if (e.type === "chat" && !visible((e.chat as any).id)) return;
      ws.send(JSON.stringify(e));
    });
    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (msg && msg.type === "presence" && typeof msg.visible === "boolean") {
          app.push.setSocketVisible(connId, uid, msg.visible);
        }
      } catch {}
    });
    const ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.ping(), 25_000);
    ping.unref();
    ws.on("close", () => {
      app.push.removeSocket(connId);
      off();
      clearInterval(ping);
    });
    ws.send(JSON.stringify({ type: "hello" }));
  };

  const MAX_WS_BUFFER = 256 * 1024;
  const attachBrowser = (ws: WebSocket, user: { id: string; name: string; role: Role }, agentId: string, initialMode: BrowserScreencastMode, stillSignedIn: () => boolean) => {
    const key = `${agentId}:${user.id}`;
    browserViewersByUser.set(key, (browserViewersByUser.get(key) ?? 0) + 1);

    let mode: BrowserScreencastMode = initialMode;
    // asked again for everything that is sent or done: the agent may go on in another chat while this is open
    const may = () => canViewAgentBrowser(app, user, agentId);
    let viewerSub: { unsubscribe: () => void; setMode: (next: BrowserScreencastMode) => void } | null = null;
    let subscribing = false;
    const ensureSub = () => {
      if (viewerSub || subscribing) return;
      const st = app.browser.statusOf(agentId);
      if (st.state === "stopped" || st.state === "starting") return;
      subscribing = true;
      try {
        viewerSub = app.browser.subscribeViewer(
          agentId,
          (jpeg) => {
            if (ws.readyState !== WebSocket.OPEN || !may()) return;
            if (!app.browser.statusOf(agentId).url) return; // it still shows a page from another chat
            // Drop frames for slow viewers rather than queueing memory
            if (ws.bufferedAmount > MAX_WS_BUFFER) return;
            ws.send(jpeg, { binary: true });
          },
          mode,
        );
      } finally {
        subscribing = false;
      }
    };

    ensureSub();
    const offBus = app.bus.onEvent((e) => {
      if (app.isStopped || ws.readyState !== WebSocket.OPEN) return;
      if (e.type === "person" && e.left && e.userId === user.id) return hangUp(ws);
      if (e.type === "signed_out" && e.userId === user.id && !stillSignedIn()) return hangUp(ws);
      if (e.type === "browser_image") {
        ws.send(JSON.stringify({ type: "image", image: e.image }));
        return;
      }
      if (e.type === "browser_action" && e.agentId === agentId) {
        if (!may()) return;
        ws.send(JSON.stringify({ type: "action", action: e.action }));
        return;
      }
      if (e.type !== "browser_status" || e.agentId !== agentId) return;
      if (e.status.state !== "stopped" && !may()) {
        ws.send(JSON.stringify({ type: "status", status: HIDDEN_BROWSER }));
        return;
      }
      if (e.status.state === "stopped") {
        viewerSub?.unsubscribe();
        viewerSub = null;
      } else if (e.status.state !== "starting") {
        ensureSub();
      }
      ws.send(JSON.stringify({ type: "status", status: e.status }));
    });

    ws.on("message", async (raw, isBinary) => {
      if (isBinary) return;
      let msg: any;
      try {
        msg = JSON.parse(raw.toString("utf8"));
      } catch {
        return;
      }
      try {
        if (msg.type === "mode") {
          mode = msg.mode === "thumb" ? "thumb" : "panel";
          viewerSub?.setMode(mode);
        } else if (msg.type !== "release_control" && !may()) {
          throw new Error("Only people in the chat where this browser was last used can control it.");
        } else if (msg.type === "take_control") {
          const st = app.browser.takeControl(agentId, user.id, user.name);
          ws.send(JSON.stringify({ type: "status", status: st }));
        } else if (msg.type === "release_control") {
          const st = app.browser.releaseControl(agentId, user.id);
          ws.send(JSON.stringify({ type: "status", status: may() ? st : HIDDEN_BROWSER }));
        } else if (msg.type === "input" && msg.event && typeof msg.event === "object") {
          const ev = sanitizeInputEvent(msg.event);
          if (ev) await app.browser.sendPersonInput(agentId, user.id, ev);
        }
      } catch (e) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "error", error: (e as Error).message }));
        }
      }
    });

    const ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.ping(), 25_000);
    ping.unref();
    ws.on("close", () => {
      viewerSub?.unsubscribe();
      viewerSub = null;
      offBus();
      clearInterval(ping);
      const nextCount = (browserViewersByUser.get(key) ?? 1) - 1;
      if (nextCount <= 0) {
        browserViewersByUser.delete(key);
        // Release control lock automatically when the controlling viewer disconnects
        const st = app.browser.statusOf(agentId);
        if (st.controlBy?.userId === user.id) {
          try {
            app.browser.releaseControl(agentId, user.id);
          } catch {}
        }
      } else {
        browserViewersByUser.set(key, nextCount);
      }
    });

    ws.send(JSON.stringify({ type: "status", status: app.browser.statusOf(agentId) }));
    ws.send(JSON.stringify({ type: "image", image: app.browser.imageStatus() }));
    ws.send(JSON.stringify({ type: "actions", actions: app.browser.recentActionsOf(agentId) }));
  };
  server.on("close", () => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  });
  return server;
}

function sanitizeInputEvent(raw: any): BrowserInputEvent | null {
  const kind = String(raw.kind ?? "");
  if (kind === "mouse") {
    const type = String(raw.type ?? "");
    if (!["mouseMoved", "mousePressed", "mouseReleased", "mouseWheel"].includes(type)) return null;
    const button = ["left", "middle", "right", "none"].includes(raw.button) ? raw.button : "none";
    return {
      kind: "mouse",
      type: type as any,
      x: Math.max(0, Math.min(2560, Number(raw.x) || 0)),
      y: Math.max(0, Math.min(1600, Number(raw.y) || 0)),
      button,
      clickCount: Math.max(0, Math.min(3, Number(raw.clickCount) || 0)),
      deltaX: Math.max(-2000, Math.min(2000, Number(raw.deltaX) || 0)),
      deltaY: Math.max(-2000, Math.min(2000, Number(raw.deltaY) || 0)),
      modifiers: Number(raw.modifiers) || 0,
    };
  }
  if (kind === "touch") {
    const type = String(raw.type ?? "");
    if (!["touchStart", "touchMove", "touchEnd"].includes(type)) return null;
    const pts = Array.isArray(raw.touchPoints)
      ? raw.touchPoints.slice(0, 5).map((p: any) => ({
          x: Math.max(0, Math.min(2560, Number(p?.x) || 0)),
          y: Math.max(0, Math.min(1600, Number(p?.y) || 0)),
          id: Number(p?.id) || 0,
        }))
      : [];
    return { kind: "touch", type: type as any, touchPoints: pts };
  }
  if (kind === "key") {
    const type = String(raw.type ?? "");
    if (!["keyDown", "keyUp", "char"].includes(type)) return null;
    return {
      kind: "key",
      type: type as any,
      key: typeof raw.key === "string" ? raw.key.slice(0, 32) : undefined,
      code: typeof raw.code === "string" ? raw.code.slice(0, 32) : undefined,
      text: typeof raw.text === "string" ? raw.text.slice(0, 16) : undefined,
      keyCode: Number(raw.keyCode) || 0,
      modifiers: Number(raw.modifiers) || 0,
    };
  }
  if (kind === "paste") {
    const text = typeof raw.text === "string" ? raw.text.slice(0, 20_000) : "";
    return text ? { kind: "paste", text } : null;
  }
  if (kind === "back" || kind === "reload") return { kind };
  return null;
}
