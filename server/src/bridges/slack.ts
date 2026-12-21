// SPDX-License-Identifier: AGPL-3.0-only
// Slack bridge: mirror one Slack channel and one CircleChat chat both ways.
// Agents keep living in CircleChat (sandbox, approvals, logs); people can talk
// to them from Slack. Uses Socket Mode, so no public URL is needed.
import WebSocket from "ws";
import type { Services } from "../services.ts";
import type { Bus } from "../bus.ts";

export interface SlackBridgeConfig {
  id: string;
  chatId: string;
  channel: string; // Slack channel id, e.g. C0123
  botToken: string; // xoxb-...
  appToken: string; // xapp-... (Socket Mode)
  apiBase?: string; // for tests
  reconnectBaseMs?: number; // for tests (default 3000)
}

export class SlackBridge {
  private ws?: WebSocket;
  private off?: () => void;
  private reconnectTimer?: NodeJS.Timeout;
  private reconnectAttempts = 0;
  private closed = false;
  private names = new Map<string, string>();
  private botUserId = "";
  status: "connecting" | "connected" | "error" | "stopped" = "stopped";
  lastError = "";

  private cfg: SlackBridgeConfig;

  private svc: Services;

  private bus: Bus;

  private agentName: (id: string) => string;

  constructor(cfg: SlackBridgeConfig, svc: Services, bus: Bus, agentName: (id: string) => string) {
    this.cfg = cfg;

    this.svc = svc;

    this.bus = bus;

    this.agentName = agentName;
  }

  private async api(method: string, body: any, tokenKind: "bot" | "app" = "bot"): Promise<any> {
    const base = (this.cfg.apiBase ?? "https://slack.com/api").replace(/\/+$/, "");
    const r = await fetch(`${base}/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokenKind === "bot" ? this.cfg.botToken : this.cfg.appToken}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await r.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!data || typeof data !== "object") {
      return { ok: false, error: `HTTP ${r.status}` };
    }
    return data;
  }

  async start(): Promise<void> {
    this.closed = false;
    this.reconnectAttempts = 0;
    this.status = "connecting";
    const auth = await this.api("auth.test", {});
    if (!auth.ok) {
      this.status = "error";
      this.lastError = String(auth.error ?? "auth failed");
      throw new Error(`Slack auth failed: ${auth.error}`);
    }
    this.botUserId = auth.user_id ?? "";
    await this.connect();
    if (this.closed) return;
    // outbound: CircleChat -> Slack (skip anything that came from Slack)
    this.off?.();
    this.off = this.bus.onEvent((e) => {
      if (this.closed || e.type !== "message" || e.chatId !== this.cfg.chatId) return;
      const m: any = e.message;
      if (m.meta?.source === "slack" || m.kind === "approval") return;
      const name = m.authorType === "agent" ? this.agentName(m.authorId) : m.authorType === "system" ? "CircleChat" : (m.meta?.displayName ?? "CircleChat");
      const rt = m.meta?.replyTo;
      const files: { name: string }[] = Array.isArray(m.meta?.files) ? m.meta.files : [];
      const bodyParts = [rt ? `> ${rt.authorName}: ${rt.excerpt}\n${m.body}` : m.body, ...files.map((f) => `[file: ${f.name}]`)].filter((p) => p && p.trim());
      const text = bodyParts.join("\n");
      if (!text) return;
      void this.api("chat.postMessage", { channel: this.cfg.channel, text, username: name, unfurl_links: false }).catch(() => {});
    });
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    this.status = "connecting";
    const base = Math.max(10, this.cfg.reconnectBaseMs ?? 3000);
    const delay = Math.min(30_000, base * 2 ** Math.min(this.reconnectAttempts, 5));
    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.closed) return;
      void this.connect().catch((e) => {
        this.lastError = (e as Error)?.message ?? String(e);
        this.status = "error";
        this.scheduleReconnect();
      });
    }, delay);
    this.reconnectTimer.unref();
  }

  private async connect(): Promise<void> {
    if (this.closed) return;
    const open = await this.api("apps.connections.open", {}, "app");
    if (this.closed) return;
    if (!open.ok || typeof open.url !== "string" || !open.url) {
      this.status = "error";
      this.lastError = String(open.error ?? "missing socket url");
      throw new Error(`Socket Mode failed: ${this.lastError}`);
    }
    const ws = new WebSocket(open.url);
    this.ws = ws;
    ws.on("open", () => {
      if (this.closed) {
        ws.close();
        return;
      }
      this.reconnectAttempts = 0;
      this.lastError = "";
      this.status = "connected";
    });
    ws.on("message", (raw) => {
      void this.onFrame(String(raw)).catch((e) => {
        this.lastError = (e as Error)?.message ?? String(e);
      });
    });
    ws.on("close", () => {
      if (this.ws === ws) this.ws = undefined;
      if (this.closed) return;
      this.scheduleReconnect();
    });
    ws.on("error", (e) => {
      this.lastError = e.message;
    });
  }

  private async onFrame(raw: string): Promise<void> {
    if (this.closed) return;
    let f: any;
    try {
      f = JSON.parse(raw);
    } catch {
      return;
    }
    if (f.envelope_id && this.ws?.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ envelope_id: f.envelope_id })); // ack within 3 s
      } catch {}
    }
    if (f.type === "disconnect") {
      try {
        this.ws?.close();
      } catch {}
      return;
    }
    if (f.type !== "events_api") return;
    const ev = f.payload?.event;
    if (!ev || ev.type !== "message" || ev.subtype || ev.bot_id || ev.user === this.botUserId) return;
    if (ev.channel !== this.cfg.channel) return;
    // Slack writes mentions as plain @handle in our convention; also map "<@U..>" to nothing.
    const text = String(ev.text ?? "")
      .replace(/<@[A-Z0-9]+>/g, "")
      .trim();
    if (!text) return;
    const name = await this.userName(ev.user);
    if (this.closed) return;
    try {
      this.svc.post({
        chatId: this.cfg.chatId,
        authorType: "user",
        authorId: `slack:${ev.user}`,
        body: text,
        meta: { source: "slack", displayName: name, slackTs: ev.ts },
      });
    } catch (e) {
      this.lastError = (e as Error)?.message ?? String(e);
    }
  }

  private async userName(uid: string): Promise<string> {
    if (this.names.has(uid)) return this.names.get(uid)!;
    const r = await this.api("users.info", { user: uid }).catch(() => ({}));
    const n = r?.user?.profile?.display_name || r?.user?.real_name || "Slack user";
    this.names.set(uid, n);
    return n;
  }

  stop(): void {
    this.closed = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.status = "stopped";
    this.off?.();
    this.off = undefined;
    this.ws?.close();
    this.ws = undefined;
  }
}
