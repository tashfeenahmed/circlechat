// SPDX-License-Identifier: AGPL-3.0-only
// Slack bridge: mirror one Slack channel and one CircleChat chat both ways.
// Agents keep living in CircleChat (sandbox, approvals, logs); people can talk
// to them from Slack. Uses Socket Mode, so no public URL is needed.
import { SlackSocket, type SocketStatus } from "./slackSocket.ts";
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
  private socket: SlackSocket;
  private off?: () => void;
  private closed = false;
  private names = new Map<string, string>();
  private botUserId = "";
  private authError = "";

  private cfg: SlackBridgeConfig;

  private svc: Services;

  private bus: Bus;

  private agentName: (id: string) => string;

  constructor(cfg: SlackBridgeConfig, svc: Services, bus: Bus, agentName: (id: string) => string) {
    this.cfg = cfg;

    this.svc = svc;

    this.bus = bus;

    this.agentName = agentName;

    this.socket = new SlackSocket({
      open: () => this.api("apps.connections.open", {}, "app"),
      onEvent: (p) => this.onPayload(p),
      reconnectBaseMs: cfg.reconnectBaseMs,
    });
  }
  get status(): SocketStatus {
    return this.authError ? "error" : this.socket.status;
  }
  get lastError(): string {
    return this.authError || this.socket.lastError;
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
    this.authError = "";
    const auth = await this.api("auth.test", {});
    if (!auth.ok) {
      this.authError = String(auth.error ?? "auth failed");
      throw new Error(`Slack auth failed: ${auth.error}`);
    }
    this.botUserId = auth.user_id ?? "";
    await this.socket.start();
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

  private async onPayload(payload: any): Promise<void> {
    const ev = payload?.event;
    if (this.closed || !ev || ev.type !== "message" || ev.subtype || ev.bot_id || ev.user === this.botUserId) return;
    if (ev.channel !== this.cfg.channel) return;
    // Slack writes mentions as plain @handle in our convention; also map "<@U..>" to nothing.
    const text = String(ev.text ?? "")
      .replace(/<@[A-Z0-9]+>/g, "")
      .trim();
    if (!text) return;
    const name = await this.userName(ev.user);
    if (this.closed) return;
    this.svc.post({
      chatId: this.cfg.chatId,
      authorType: "user",
      authorId: `slack:${ev.user}`,
      body: text,
      meta: { source: "slack", displayName: name, slackTs: ev.ts },
    });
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
    this.off?.();
    this.off = undefined;
    this.socket.stop();
  }
}
