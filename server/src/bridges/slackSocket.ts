// SPDX-License-Identifier: AGPL-3.0-only
// Slack Socket Mode: Slack sends events over a connection that this server opens, so no public
// address is needed. Used with your own Slack app (self-hosted).
import WebSocket from "ws";

export type SocketStatus = "connecting" | "connected" | "error" | "stopped";
export interface SlackSocketOptions {
  /** apps.connections.open with the app-level token */
  open: () => Promise<any>;
  /** One events_api payload. Slack has its answer already, so an error here is only noted. */
  onEvent: (payload: any) => Promise<void>;
  onState?: (status: SocketStatus, error: string) => void;
  reconnectBaseMs?: number;
  pingMs?: number;
}

export class SlackSocket {
  status: SocketStatus = "stopped";
  lastError = "";
  private ws?: WebSocket;
  private timer?: NodeJS.Timeout;
  private attempts = 0;
  private closed = true;
  private opts: SlackSocketOptions;

  constructor(opts: SlackSocketOptions) {
    this.opts = opts;
  }

  /** Throws when Slack refuses the first connection. After that it reconnects by itself. */
  async start(): Promise<void> {
    this.closed = false;
    this.attempts = 0;
    await this.connect();
  }

  stop(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.set("stopped");
    this.ws?.close();
    this.ws = undefined;
  }

  /** Try again later, for a start that failed because the network was away. */
  retry(): void {
    if (this.closed || this.timer) return;
    const delay = Math.min(30_000, Math.max(10, this.opts.reconnectBaseMs ?? 3000) * 2 ** Math.min(this.attempts++, 5));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.closed) void this.connect().catch(() => this.retry());
    }, delay);
    this.timer.unref();
  }

  private set(status: SocketStatus, error = this.lastError): void {
    if (this.status === status && this.lastError === error) return;
    this.status = status;
    this.lastError = error;
    this.opts.onState?.(status, error);
  }

  private async connect(): Promise<void> {
    if (this.closed) return;
    this.set("connecting");
    const r = await this.opts.open().catch(() => ({ error: "Slack can't be reached" }));
    if (this.closed) return;
    if (!r?.ok || typeof r.url !== "string" || !r.url) {
      this.set("error", String(r?.error ?? "missing socket url").slice(0, 100));
      throw new Error(`Socket Mode failed: ${this.lastError}`);
    }
    const ws = new WebSocket(r.url);
    this.ws = ws;
    // A computer that slept or lost its network gets no "close": ask, and hang up without an answer.
    let alive = true;
    const ping = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, this.opts.pingMs ?? 30_000);
    ping.unref();
    ws.on("pong", () => (alive = true));
    ws.on("open", () => {
      if (this.closed) return ws.close();
      this.attempts = 0;
      this.set("connected", "");
    });
    ws.on("message", (raw) => {
      alive = true;
      this.frame(ws, String(raw));
    });
    ws.on("error", (e) => {
      if (!this.closed) this.lastError = e.message.slice(0, 100);
    });
    ws.on("close", () => {
      clearInterval(ping);
      if (this.ws === ws) this.ws = undefined;
      if (this.closed) return;
      this.set("connecting");
      this.retry();
    });
  }

  private frame(ws: WebSocket, raw: string): void {
    if (this.closed) return;
    let f: any;
    try {
      f = JSON.parse(raw);
    } catch {
      return;
    }
    // Slack wants an answer within 3 seconds, or it sends the event again
    if (f.envelope_id && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ envelope_id: f.envelope_id }), () => {});
    if (f.type === "disconnect") return ws.close();
    if (f.type === "events_api" && f.payload) void this.opts.onEvent(f.payload).catch((e) => (this.lastError = String((e as Error)?.message ?? e).slice(0, 200)));
  }
}

/** One Slack event in the form ChatApps.onEvent takes, or null when it is not for the agent. */
export function slackEvent(p: any): Record<string, unknown> | null {
  const ev = p?.event;
  const teamId = String(p?.authorizations?.[0]?.team_id || p?.team_id || "");
  if (!ev || !teamId || !p.event_id) return null;
  const base = { id: `slack:${p.event_id}`, app: "slack", teamId };
  if (ev.type === "app_uninstalled" || (ev.type === "tokens_revoked" && ev.tokens?.bot?.length)) return { ...base, type: "revoked", at: Number(p.event_time) * 1000 || 0 };
  const dm = ev.type === "message" && ev.channel_type === "im";
  if (!dm && ev.type !== "app_mention") return null;
  if (ev.bot_id || !ev.user || !ev.channel || !ev.ts || (ev.subtype && ev.subtype !== "file_share")) return null;
  // People from another company in a shared channel can't use this company's agents.
  if (p.is_ext_shared_channel && (ev.user_team || ev.team) !== teamId) return null;
  return {
    ...base,
    type: "message",
    channel: String(ev.channel),
    dm,
    user: String(ev.user),
    text: String(ev.text ?? "").slice(0, 20_000),
    ts: String(ev.ts),
    threadTs: ev.thread_ts ? String(ev.thread_ts) : "",
    files: !!ev.files?.length,
  };
}
