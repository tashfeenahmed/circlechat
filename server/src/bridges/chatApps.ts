// SPDX-License-Identifier: AGPL-3.0-only
// Slack and Microsoft Teams: agents answer mentions and direct messages there.
//
// Self-hosted: the workspace has its own Slack app. Slack sends the events over a connection
// that this server opens (slackSocket.ts), and nothing goes through CircleChat Cloud.
//
// Hosted: the control plane owns the Slack app and the Teams bot. It checks where each
// event comes from and passes on the ones for this workspace, signed with the
// secret the two servers share. Here:
//
//   - One Slack or Teams thread is one CircleChat group chat with one agent. An
//     agent's memory of a conversation belongs to a chat, so each thread keeps its
//     own context, and a chat with one agent needs no @ in CircleChat. A direct
//     message conversation is one ongoing chat.
//   - Everybody who writes from outside is a guest, as in the Telegram bridge: the
//     message shows their name, but they are not a CircleChat user. So they can't use
//     anyone's personal connections and can't approve anything. An approval goes out
//     as a link; the decision is made in CircleChat, by the usual rules.
//   - The Slack bot token is in the vault. Teams has one secret for all customers, so
//     it stays on the control plane and replies go through there.
import type { Bus } from "../bus.ts";
import { now, json, type DB } from "../db.ts";
import type { Gateway } from "../gateway.ts";
import type { Agent, Message, Services } from "../services.ts";
import { hmac, safeEqual } from "../crypto.ts";
import { SlackSocket, slackEvent } from "./slackSocket.ts";

export type ChatAppId = "slack" | "teams";
export const isChatAppId = (v: unknown): v is ChatAppId => v === "slack" || v === "teams";

export const SLACK_API = "https://slack.com/api";
const EVENT_WINDOW_SEC = 5 * 60;
const KEEP_EVENT_IDS_MS = 7 * 24 * 3600_000;
const NOTICE_EVERY_MS = 3600_000;
const SLACK_MAX_TEXT = 3800;
const TEAMS_MAX_TEXT = 18_000;
/** Slack errors that mean the token is dead, not that this one call was wrong. */
const DEAD_TOKEN = new Set(["account_inactive", "invalid_auth", "token_revoked", "token_expired", "not_authed"]);

export interface SlackChannel {
  id: string;
  name: string;
  private: boolean;
  people: number;
}
interface LinkRow {
  app: ChatAppId;
  external_id: string;
  name: string;
  secret_id: string;
  /** your own Slack app: its app-level token. Empty for CircleChat's app. */
  app_secret_id: string;
  bot_user_id: string;
  agent_id: string;
  channels: string;
  dm: number;
  state: "setup" | "on" | "revoked";
  last_error: string;
  created_by: string;
  created_at: number;
}
interface ThreadRow {
  app: ChatAppId;
  external_id: string;
  thread_key: string;
  chat_id: string;
}
export interface ChatAppsOptions {
  /** This workspace's control plane, or null when self-hosted. */
  hosting: () => { secret: string } | null;
  /** Authenticated call to the control plane, path under /api/hosted/<id>/. */
  call: (path: string, init: { method: string; body?: string }) => Promise<Response>;
  publicBaseUrl: () => string;
  /** Test seam. */
  slackApiUrl?: string;
  slackReconnectMs?: number;
}

/** An error whose text is safe and useful to show to an admin. */
export class ChatAppError extends Error {}

// ---------------------------------------------------------------- text

/** Slack writes people, channels and links as <...>, and escapes & < >. */
export function slackToText(raw: string, botUserId: string, names: Map<string, string> = new Map()): string {
  return raw
    .replace(/<([^<>]+)>/g, (_all, inner: string) => {
      const [target, label] = inner.split("|");
      if (target.startsWith("@")) return target.slice(1) === botUserId ? "" : `@${label || names.get(target.slice(1)) || "someone"}`;
      if (target.startsWith("#")) return `#${label || "channel"}`;
      if (target.startsWith("!")) return label || `@${target.slice(1).split("^")[0]}`;
      return label && label !== target ? `${label} (${target})` : target;
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
}

const escapeSlack = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Markdown to Slack's own format. Everything is escaped, so an answer can't ping @channel. */
export function markdownToSlack(md: string): string {
  return md
    .split(/(```[\s\S]*?(?:```|$)|`[^`\n]+`)/)
    .map((part, i) => {
      if (i % 2) return escapeSlack(part.replace(/^```[\w+-]*\n/, "```\n"));
      return escapeSlack(part)
        .replace(/!?\[([^\]\n]+)\]\((https?:\/\/[^\s()|]+)\)/g, "<$2|$1>")
        .replace(/^#{1,6}\s+(.+?)\s*#*$/gm, (_all, t: string) => `*${t.replace(/\*\*/g, "")}*`)
        .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, "*$2*")
        .replace(/~~(.+?)~~/g, "~$1~")
        .replace(/^(\s*)[-*]\s+/gm, "$1• ");
    })
    .join("");
}

/** Cut long text at line ends. A code block that is cut is closed and opened again. */
export function splitText(text: string, max: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const nl = rest.lastIndexOf("\n", max - 8);
    let part = rest.slice(0, nl > max / 2 ? nl : max - 8);
    rest = rest.slice(part.length).replace(/^\n/, "");
    if ((part.match(/```/g)?.length ?? 0) % 2) {
      part += "\n```";
      rest = "```\n" + rest;
    }
    out.push(part);
  }
  if (rest.trim()) out.push(rest);
  return out;
}

const firstWords = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 48).trim();

// ---------------------------------------------------------------- manager

export class ChatApps {
  private db: DB;
  private svc: Services;
  private bus: Bus;
  private gateway: Gateway;
  private opts: ChatAppsOptions;
  private off?: () => void;
  private closed = true;
  private queues = new Map<string, Promise<void>>();
  private notices = new Map<string, number>();
  private people = new Map<string, { name: string; guest: boolean; at: number }>();
  private socket?: SlackSocket;
  private recent = new Map<string, number[]>();
  private offer?: { value: { slack: boolean; teams: { appUrl: string; packageUrl: string } | false }; until: number };

  constructor(db: DB, svc: Services, bus: Bus, gateway: Gateway, opts: ChatAppsOptions) {
    this.db = db;
    this.svc = svc;
    this.bus = bus;
    this.gateway = gateway;
    this.opts = opts;
  }

  start(): void {
    this.closed = false;
    this.off?.();
    this.off = this.bus.onEvent((e) => {
      if (e.type === "message") this.onLocalMessage(e.message as Message);
    });
    const l = this.link("slack");
    if (l?.app_secret_id && l.state !== "revoked") void this.listen().catch(() => this.socket?.retry());
  }

  async stop(): Promise<void> {
    this.closed = true;
    this.off?.();
    this.off = undefined;
    this.socket?.stop();
    await Promise.allSettled([...this.queues.values()]);
  }

  // ---------------------------------------------------------------- state for the settings page

  link(app: ChatAppId): LinkRow | undefined {
    return this.db.prepare("SELECT * FROM chat_app_links WHERE app = ?").get(app) as unknown as LinkRow | undefined;
  }
  private update(app: ChatAppId, fields: Partial<LinkRow>): void {
    const keys = Object.keys(fields) as (keyof LinkRow)[];
    this.db
      .prepare(`UPDATE chat_app_links SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE app = ?`)
      .run(...keys.map((k) => fields[k] as string | number), app);
    this.bus.emitEvent({ type: "chat_app", app });
  }

  private async cloud<T>(path: string, method: string, body?: unknown): Promise<{ status: number; data: T }> {
    let r: Response;
    try {
      r = await this.opts.call(`chat-apps${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch {
      throw new ChatAppError("Could not reach CircleChat Cloud. Try again in a minute.");
    }
    return { status: r.status, data: (await r.json().catch(() => ({}))) as T };
  }

  /** What the control plane offers. Anything unclear means: offer nothing. */
  private async offered(): Promise<NonNullable<ChatApps["offer"]>["value"]> {
    const none = { slack: false, teams: false as const };
    if (!this.opts.hosting()) return none;
    if (this.offer && this.offer.until > now()) return this.offer.value;
    let value: NonNullable<ChatApps["offer"]>["value"] = none;
    try {
      const { status, data } = await this.cloud<any>("", "GET");
      if (status === 200) value = { slack: data.slack === true, teams: data.teams && typeof data.teams.appUrl === "string" ? data.teams : false };
    } catch {}
    this.offer = { value, until: now() + (value === none ? 30_000 : 5 * 60_000) };
    return value;
  }

  async view(admin: boolean): Promise<Record<string, unknown>> {
    const offer = await this.offered();
    const one = (app: ChatAppId) => {
      const l = this.link(app);
      if (!l) return null;
      const base = { name: l.name, state: l.state, agentId: this.agentFor(l)?.id ?? "", own: !!l.app_secret_id };
      return admin ? { ...base, dm: !!l.dm, channels: this.channelsOf(l), error: l.last_error } : base;
    };
    return {
      hosted: !!this.opts.hosting(),
      slack: { available: offer.slack, link: one("slack") },
      teams: {
        available: !!offer.teams,
        link: one("teams"),
        ...(admin && offer.teams ? { appUrl: offer.teams.appUrl, packageUrl: offer.teams.packageUrl } : {}),
      },
    };
  }

  private channelsOf(l: LinkRow): { id: string; name: string }[] {
    return json<{ id: string; name: string }[]>(l.channels, []);
  }
  private agentFor(l: LinkRow): Agent | undefined {
    return this.svc.agent(l.agent_id) ?? this.svc.agents()[0];
  }

  // ---------------------------------------------------------------- connect, choose, disconnect

  async startSlack(userId: string, origin: string): Promise<string> {
    const { status, data } = await this.cloud<{ url?: string; error?: string }>("/slack/start", "POST", { userId, origin });
    if (status !== 200 || !data.url) throw new ChatAppError(data.error && status === 400 ? data.error : "Slack is not available now. Try again later.");
    return data.url;
  }

  /** The admin is back from Slack. Returns "" or an error word for the settings page. */
  async finishSlack(ticket: string, userId: string): Promise<string> {
    const { status, data } = await this.cloud<any>("/slack/claim", "POST", { ticket, userId });
    if (status === 409 && (data.error === "taken" || data.error === "other")) return data.error;
    if (status !== 200 || !data.token || !data.teamId) return "expired";
    const old = this.link("slack");
    const secretId = this.gateway.putSecret("chat-app:slack", String(data.token));
    this.save({
      app: "slack",
      external_id: String(data.teamId),
      name: String(data.teamName || "Slack"),
      secret_id: secretId,
      bot_user_id: String(data.botUserId ?? ""),
      created_by: userId,
    });
    if (old?.secret_id) this.gateway.deleteSecret(old.secret_id);
    return "";
  }

  /** Insert or replace a link. The same team or tenant keeps its choices; a new one starts closed. */
  private save(l: Pick<LinkRow, "app" | "external_id" | "name" | "secret_id" | "bot_user_id" | "created_by"> & { app_secret_id?: string }): void {
    const old = this.link(l.app);
    const same = old?.external_id === l.external_id ? old : undefined;
    // Slack answers nowhere until an admin has chosen. A Teams admin chose by sending the code.
    const state = l.app === "teams" || (same && (same.dm || this.channelsOf(same).length)) ? "on" : "setup";
    this.db
      .prepare(
        "INSERT OR REPLACE INTO chat_app_links(app, external_id, name, secret_id, app_secret_id, bot_user_id, agent_id, channels, dm, state, last_error, created_by, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,'',?,?)",
      )
      .run(
        l.app,
        l.external_id,
        l.name,
        l.secret_id,
        l.app_secret_id ?? "",
        l.bot_user_id,
        old?.agent_id ?? "",
        same?.channels ?? "[]",
        l.app === "teams" ? 1 : (same?.dm ?? 0),
        state,
        l.created_by,
        now(),
      );
    this.bus.emitEvent({ type: "chat_app", app: l.app });
  }

  /** Self-hosted: connect the workspace's own Slack app with its two tokens. */
  async connectOwnSlack(botToken: string, appToken: string, userId: string): Promise<void> {
    if (this.opts.hosting()) throw new ChatAppError("Choose Add to Slack. This workspace needs no Slack app of its own.");
    if (!/^xoxb-\S{10,}$/.test(botToken)) throw new ChatAppError("The bot token starts with xoxb-. You find it in Slack under Install App.");
    if (!/^xapp-\S{10,}$/.test(appToken)) throw new ChatAppError("The app token starts with xapp-. You make it in Slack under Basic Information.");
    // Slack shares the events of one app between its connections, so each would miss some.
    for (const b of this.db.prepare("SELECT secret_id FROM bridges WHERE kind = 'slack'").all() as { secret_id: string }[])
      if (json<{ appToken?: string }>(this.gateway.getSecret(b.secret_id), {}).appToken === appToken)
        throw new ChatAppError("This Slack app already mirrors a channel here. Make a new Slack app, or remove the mirror first.");
    const base = this.opts.slackApiUrl ?? SLACK_API;
    const away = () => {
      throw new ChatAppError("Could not reach Slack. Try again in a minute.");
    };
    const auth = await slackApi(base, botToken, "auth.test", {}).catch(away);
    if (!auth.ok || !auth.team_id) throw new ChatAppError(`Slack did not accept the bot token (${String(auth.error ?? "no team").slice(0, 60)})`);
    if (auth.scopes && !/\bapp_mentions:read\b/.test(auth.scopes))
      throw new ChatAppError("This Slack app can't see mentions. Make a new one with the button above, so all settings are right.");
    const open = await slackApi(base, appToken, "apps.connections.open", {}).catch(away);
    if (!open.ok) throw new ChatAppError(`Slack did not accept the app token (${String(open.error).slice(0, 60)}). It needs the scope connections:write.`);
    const old = this.link("slack");
    this.socket?.stop();
    this.save({
      app: "slack",
      external_id: String(auth.team_id),
      name: String(auth.team || "Slack"),
      secret_id: this.gateway.putSecret("chat-app:slack", botToken),
      app_secret_id: this.gateway.putSecret("chat-app:slack-app", appToken),
      bot_user_id: String(auth.user_id ?? ""),
      created_by: userId,
    });
    for (const s of [old?.secret_id, old?.app_secret_id]) if (s) this.gateway.deleteSecret(s);
    await this.listen().catch(() => this.socket?.retry());
  }

  usesAppToken(appToken: string): boolean {
    const sid = this.link("slack")?.app_secret_id;
    return !!sid && this.gateway.getSecret(sid) === appToken;
  }

  /** Open the connection that Slack sends events over, and keep it open. */
  private async listen(): Promise<void> {
    this.socket?.stop();
    const prefix = "No connection to Slack: ";
    const socket: SlackSocket = new SlackSocket({
      open: async () => {
        const sid = this.link("slack")?.app_secret_id;
        return sid ? slackApi(this.opts.slackApiUrl ?? SLACK_API, this.gateway.getSecret(sid), "apps.connections.open", {}) : { error: "not_connected" };
      },
      onEvent: async (p) => {
        const e = slackEvent(p);
        if (!e || this.closed || this.socket !== socket) return;
        const l = this.link("slack");
        // an old "removed" event must not end a newer connection
        if (e.type === "revoked" && l && Number(e.at) < l.created_at - 1000) return;
        if (e.type === "message" && this.tooFast(`${e.user}`)) return;
        await this.onEvent(e);
      },
      onState: (status, error) => {
        const l = this.link("slack");
        if (this.closed || this.socket !== socket || !l || l.state === "revoked") return;
        if (status === "error" && l.last_error !== prefix + error) this.update("slack", { last_error: prefix + error });
        if (status === "connected" && l.last_error.startsWith(prefix)) this.update("slack", { last_error: "" });
      },
      reconnectBaseMs: this.opts.slackReconnectMs,
    });
    this.socket = socket;
    await socket.start();
  }

  /** One person: 20 messages a minute, so nobody in Slack can use up the model budget at speed. */
  private tooFast(user: string): boolean {
    const t = now();
    const times = (this.recent.get(user) ?? []).filter((x) => x > t - 60_000);
    if (this.recent.size > 2000) this.recent.clear();
    if (times.length < 20) times.push(t);
    else return true;
    this.recent.set(user, times);
    return false;
  }

  async slackChannels(): Promise<SlackChannel[]> {
    const l = this.link("slack");
    if (!l?.secret_id) throw new ChatAppError("Slack is not connected");
    return listSlackChannels((method, body) => this.slackCall(l, method, body));
  }

  async choose(app: ChatAppId, b: { agentId?: string; channels?: string[]; dm?: boolean }): Promise<void> {
    const l = this.link(app);
    if (!l || l.state === "revoked") throw new ChatAppError(`${app === "slack" ? "Slack" : "Microsoft Teams"} is not connected`);
    const next: Partial<LinkRow> = {};
    if (b.agentId !== undefined) {
      if (!this.svc.agent(b.agentId)) throw new ChatAppError("Pick an agent");
      next.agent_id = b.agentId;
    }
    if (app === "slack" && b.channels) {
      const have = new Map(this.channelsOf(l).map((c) => [c.id, c]));
      const wanted = [...new Set(b.channels)].slice(0, 200);
      const fresh = wanted.filter((cid) => !have.has(cid));
      const all = fresh.length ? new Map((await this.slackChannels()).map((c) => [c.id, c])) : new Map<string, SlackChannel>();
      for (const cid of fresh) {
        const c = all.get(cid);
        if (!c) throw new ChatAppError("That channel is not in the list. Open the list again.");
        // Slack only tells a bot about mentions in channels it is in. Private ones are listed only when it is in already.
        if (!c.private) {
          const r = await this.slackCall(l, "conversations.join", { channel: cid });
          if (!r.ok) throw new ChatAppError(`Slack did not let CircleChat join #${c.name} (${String(r.error).slice(0, 60)})`);
        }
        have.set(cid, { id: cid, name: c.name });
      }
      next.channels = JSON.stringify(wanted.map((cid) => have.get(cid)));
    }
    if (app === "slack" && b.dm !== undefined) next.dm = b.dm ? 1 : 0;
    this.update(app, { ...next, state: "on", last_error: "" });
  }

  async teamsCode(userId: string): Promise<{ command: string; expiresAt: number }> {
    const { status, data } = await this.cloud<any>("/teams/code", "POST", { userId });
    if (status !== 200 || !data.command) throw new ChatAppError("Microsoft Teams is not available now. Try again later.");
    return { command: String(data.command), expiresAt: Number(data.expiresAt) };
  }

  /** Stops both ways. Chats that were made stay. */
  async disconnect(app: ChatAppId): Promise<void> {
    const l = this.link(app);
    if (!l) return;
    // First: the control plane must let go, or this Slack team could not be connected anywhere else.
    if (l.state !== "revoked" && !l.app_secret_id) {
      const { status } = await this.cloud(`/${app}`, "DELETE");
      if (status !== 200) throw new ChatAppError("Could not disconnect now. Try again in a minute.");
    }
    if (l.app_secret_id) this.closeOwn(l);
    if (l.secret_id) {
      // your own app stays installed in Slack: you may want to use its token again
      if (!l.app_secret_id) await this.slackCall(l, "auth.revoke", {}).catch(() => {});
      this.gateway.deleteSecret(l.secret_id);
    }
    this.db.prepare("DELETE FROM chat_app_links WHERE app = ?").run(app);
    this.bus.emitEvent({ type: "chat_app", app });
  }

  private closeOwn(l: LinkRow): void {
    this.socket?.stop();
    this.socket = undefined;
    if (l.app_secret_id) this.gateway.deleteSecret(l.app_secret_id);
  }
  private revoked(l: LinkRow, why: string): void {
    this.closeOwn(l);
    if (l.secret_id) this.gateway.deleteSecret(l.secret_id);
    this.update(l.app, { secret_id: "", app_secret_id: "", state: "revoked", last_error: why });
  }

  // ---------------------------------------------------------------- incoming

  /** Did our control plane send exactly these bytes, just now? */
  verify(timestamp: string, signature: string, rawBody: string): boolean {
    const h = this.opts.hosting();
    if (!h || !/^\d{1,12}$/.test(timestamp) || Math.abs(now() / 1000 - Number(timestamp)) > EVENT_WINDOW_SEC) return false;
    return safeEqual(signature, `v0=${hmac(h.secret, `v0:${timestamp}:${rawBody}`)}`);
  }

  async onEvent(e: any): Promise<void> {
    const eventId = String(e?.id ?? "");
    if (!eventId || !isChatAppId(e.app)) return;
    this.db.prepare("DELETE FROM chat_app_events WHERE ts < ?").run(now() - KEEP_EVENT_IDS_MS);
    if (!this.db.prepare("INSERT OR IGNORE INTO chat_app_events(id, ts) VALUES(?, ?)").run(eventId, now()).changes) return;
    try {
      if (e.app === "teams" && e.type === "connected") return await this.teamsConnected(String(e.tenantId), String(e.userId));
      const l = this.link(e.app);
      if (!l || l.external_id !== String(e.teamId ?? e.tenantId ?? "")) return;
      if (e.type === "revoked") return this.revoked(l, "Slack removed CircleChat. Add it again to go on.");
      if (e.type === "message" && l.state !== "revoked") await (e.app === "slack" ? this.fromSlack(l, e) : this.fromTeams(l, e));
    } catch (err) {
      this.db.prepare("DELETE FROM chat_app_events WHERE id = ?").run(eventId); // the control plane sends it again
      throw err;
    }
  }

  private async teamsConnected(tenantId: string, userId: string): Promise<void> {
    const admin = this.db.prepare("SELECT 1 FROM users WHERE id = ? AND role IN ('owner','admin') AND left_at IS NULL").get(userId);
    if (!admin) return void (await this.cloud("/teams", "DELETE"));
    this.save({ app: "teams", external_id: tenantId, name: "Microsoft Teams", secret_id: "", bot_user_id: "", created_by: userId });
  }

  private async fromSlack(l: LinkRow, e: any): Promise<void> {
    const channel = String(e.channel);
    const thread = e.threadTs || (e.dm ? "" : e.ts); // a new mention starts its own thread; a DM is one conversation
    const key = thread ? `${channel}:${thread}` : channel;
    const allowed = this.channelsOf(l).find((c) => c.id === channel);
    if (e.dm ? !l.dm : !allowed) {
      const where = e.dm ? "answer direct messages" : "answer in this channel";
      return this.notice(l, key, channel, `I can't ${where} yet. A CircleChat admin can turn it on in Settings, Chat apps.`);
    }
    const who = await this.slackPerson(l, String(e.user));
    if (e.dm && who.guest) return this.notice(l, key, channel, "Guests of this Slack can't write to me directly. Mention me in a channel.");
    const names = new Map<string, string>();
    for (const m of [...String(e.text).matchAll(/<@([A-Z0-9]+)>/g)].slice(0, 5))
      if (m[1] !== l.bot_user_id) names.set(m[1], (await this.slackPerson(l, m[1])).name);
    const text = slackToText(String(e.text), l.bot_user_id, names);
    if (!text)
      return this.notice(l, key, key, e.files ? "I can't open files from Slack yet. Write your question as text." : "Write your question after my name.");
    this.post(l, key, { place: e.dm ? who.name : `#${allowed!.name}`, user: `slack:${e.user}`, name: who.name, text });
  }

  private fromTeams(l: LinkRow, e: any): void {
    const name = String(e.userName || "Teams user");
    const place = e.dm ? name : e.place === "channel" ? "Teams channel" : "Teams group chat";
    this.post(l, String(e.conversationId), { place, user: `teams:${e.user}`, name, text: String(e.text) });
  }

  private post(l: LinkRow, key: string, m: { place: string; user: string; name: string; text: string }): void {
    const chatId = this.threadChat(l, key, `${m.place}: ${firstWords(m.text)}`);
    if (!chatId) return this.send(l, key, "No agent is ready to answer. A CircleChat admin can add one.");
    this.svc.post({ chatId, authorType: "user", authorId: m.user, body: m.text, meta: { source: l.app, displayName: m.name.slice(0, 80) } });
  }

  /** The chat for a thread; made on its first message, or again when someone deleted it or took the agent out. */
  private threadChat(l: LinkRow, key: string, title: string): string {
    const t = this.db.prepare("SELECT chat_id FROM chat_app_threads WHERE app = ? AND external_id = ? AND thread_key = ?").get(l.app, l.external_id, key) as
      { chat_id: string } | undefined;
    if (t && this.svc.chat(t.chat_id) && this.svc.chatAgents(t.chat_id).length) return t.chat_id;
    const agent = this.agentFor(l);
    if (!agent) return "";
    // The admin who connected the app sees the chat; more people can be added there.
    const owner = this.db.prepare("SELECT id FROM users WHERE id = ? AND left_at IS NULL").get(l.created_by) ?? this.db.prepare("SELECT id FROM users WHERE role = 'owner'").get();
    const ownerId = String((owner as { id?: string } | undefined)?.id ?? "");
    const members: { type: "user" | "agent"; id: string }[] = [{ type: "agent", id: agent.id }];
    if (ownerId) members.push({ type: "user", id: ownerId });
    const chatId = this.svc.createChat("group", title.slice(0, 80), ownerId, members);
    this.db
      .prepare("INSERT OR REPLACE INTO chat_app_threads(app, external_id, thread_key, chat_id, created_at) VALUES(?,?,?,?,?)")
      .run(l.app, l.external_id, key, chatId, now());
    this.bus.emitEvent({ type: "chat", chat: this.svc.chat(chatId) }); // now that it is known as a Slack or Teams chat
    return chatId;
  }

  /** A short line from CircleChat itself, at most once an hour about the same thing. */
  private notice(l: LinkRow, key: string, about: string, text: string): void {
    const id = `${l.app}:${about}:${text}`;
    if ((this.notices.get(id) ?? 0) > now() - NOTICE_EVERY_MS) return;
    if (this.notices.size > 2000) this.notices.clear();
    this.notices.set(id, now());
    this.send(l, key, text);
  }

  private async slackPerson(l: LinkRow, uid: string): Promise<{ name: string; guest: boolean }> {
    const hit = this.people.get(uid);
    if (hit && hit.at > now() - 3600_000) return hit;
    const u = (await this.slackCall(l, "users.info", { user: uid }).catch(() => ({}) as any)).user;
    // Not known is treated as a guest: it closes direct messages, never opens them.
    const p = {
      name: String(u?.profile?.display_name || u?.real_name || "Slack user").slice(0, 80),
      guest: !u || !!u.is_restricted || !!u.is_stranger || !!u.is_bot,
      at: u ? now() : 0,
    };
    if (this.people.size > 5000) this.people.clear();
    this.people.set(uid, p);
    return p;
  }

  // ---------------------------------------------------------------- outgoing

  private onLocalMessage(m: Message): void {
    if (this.closed || m.meta?.source === "slack" || m.meta?.source === "teams" || m.meta?.ownerOnly) return;
    const t = this.db.prepare("SELECT * FROM chat_app_threads WHERE chat_id = ?").get(m.chatId) as unknown as ThreadRow | undefined;
    const l = t && this.link(t.app);
    if (!l || l.state !== "on" || l.external_id !== t.external_id) return;
    if (t.app === "slack" && !this.slackAllowed(l, t.thread_key)) return; // the channel was turned off after the thread began
    const text = this.outgoingText(m);
    if (text) this.send(l, t.thread_key, text, m.authorType === "agent" ? this.svc.agent(m.authorId)?.name : undefined);
  }
  private slackAllowed(l: LinkRow, key: string): boolean {
    const channel = key.split(":")[0];
    return channel.startsWith("D") ? !!l.dm : this.channelsOf(l).some((c) => c.id === channel);
  }

  private outgoingText(m: Message): string {
    const base = this.opts.publicBaseUrl().replace(/\/+$/, "");
    const chatUrl = `${base}/chats/${m.chatId}`;
    const card = { plan: "Plan", schedule: "Schedule", email: "Email", email_sent: "Email sent", trigger: "Trigger" }[String(m.kind)];
    if (m.kind === "approval") return `**Approval needed:** ${m.body}\n[Open it in CircleChat](${base}/needs/${m.meta?.approvalId ?? ""})`;
    if (card) return `**${card}:** ${m.body || card}\n[Open it in CircleChat](${chatUrl})`;
    // The reason can hold names of tools or models, so it stays in CircleChat.
    if (m.kind === "error" || m.meta?.reason === "budget") return "I could not finish this. Ask me again. If it goes on, a CircleChat admin can see why.";
    if (m.kind !== "text") return "";
    const files = Array.isArray(m.meta?.files) ? (m.meta.files as { name: string }[]) : [];
    const body = [m.body.trim(), ...files.map((f) => `File: ${f.name} ([open it in CircleChat](${chatUrl}))`)].filter(Boolean).join("\n");
    // A person who answers from CircleChat is named; the agent is the bot itself.
    return m.authorType === "user" && body ? `**${this.svc.authorName("user", m.authorId, m.meta)}:** ${body}` : body;
  }

  /** Messages of one thread go out one after the other. */
  private send(l: LinkRow, key: string, text: string, agentName?: string): void {
    const qid = `${l.app}:${key}`;
    const run = async () => {
      try {
        if (l.app === "slack") await this.sendSlack(l, key, text, agentName);
        else await this.sendTeams(key, text);
      } catch (err) {
        if (!this.closed && this.link(l.app)?.state === "on")
          this.update(l.app, { last_error: `A message was not sent: ${(err as Error).message}`.slice(0, 200) });
      }
    };
    const p: Promise<void> = (this.queues.get(qid) ?? Promise.resolve()).then(run).finally(() => {
      if (this.queues.get(qid) === p) this.queues.delete(qid);
    });
    this.queues.set(qid, p);
  }

  private async sendSlack(l: LinkRow, key: string, text: string, agentName?: string): Promise<void> {
    const [channel, threadTs] = key.split(":");
    for (const part of splitText(markdownToSlack(text), SLACK_MAX_TEXT)) {
      const r = await this.slackCall(l, "chat.postMessage", {
        channel,
        text: part,
        unfurl_links: false,
        unfurl_media: false,
        ...(threadTs ? { thread_ts: threadTs } : {}),
        ...(agentName ? { username: agentName } : {}),
      });
      if (!r.ok) throw new Error(`Slack said ${String(r.error).slice(0, 60)}`);
    }
  }

  private async sendTeams(conversationId: string, text: string): Promise<void> {
    for (const part of splitText(text, TEAMS_MAX_TEXT)) {
      const { status, data } = await this.cloud<{ error?: string }>("/teams/send", "POST", { conversationId, text: part });
      if (status !== 200) throw new Error(String(data.error ?? `HTTP ${status}`).slice(0, 100));
    }
  }

  private async slackCall(l: LinkRow, method: string, body: Record<string, unknown>): Promise<any> {
    const secretId = this.link("slack")?.secret_id; // the newest token, also for a message that waited
    if (!secretId) return { ok: false, error: "not_connected" };
    const r = await slackApi(this.opts.slackApiUrl ?? SLACK_API, this.gateway.getSecret(secretId), method, body);
    const live = this.link("slack");
    if (!r.ok && DEAD_TOKEN.has(r.error) && method !== "auth.revoke" && live?.secret_id === secretId && !this.closed)
      this.revoked(live, "Slack removed CircleChat. Add it again to go on.");
    return r;
  }
}

// ---------------------------------------------------------------- Slack Web API

/** One Slack call. Waits when Slack asks for it. Never throws with the token in the text. */
export async function slackApi(base: string, token: string, method: string, body: Record<string, unknown>): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(`${base.replace(/\/+$/, "")}/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)])),
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (r.status === 429 && attempt < 3) {
      await r.body?.cancel();
      const wait = Number(r.headers.get("retry-after")) || 1;
      await new Promise((ok) => setTimeout(ok, Math.min(wait, 30) * 1000));
      continue;
    }
    const data = (await r.json().catch(() => null)) as any;
    if (method === "auth.test" && data) data.scopes = r.headers.get("x-oauth-scopes") ?? "";
    return data && typeof data === "object" ? data : { ok: false, error: `http_${r.status}` };
  }
}

/** Public channels, and private ones the bot is in. */
export async function listSlackChannels(call: (method: string, body: Record<string, unknown>) => Promise<any>): Promise<SlackChannel[]> {
  const out: SlackChannel[] = [];
  let cursor = "";
  for (let i = 0; i < 10; i++) {
    const r = await call("conversations.list", { types: "public_channel,private_channel", exclude_archived: true, limit: 200, ...(cursor ? { cursor } : {}) });
    if (!r.ok) throw new ChatAppError(`Slack did not show its channels (${String(r.error).slice(0, 60)})`);
    for (const c of r.channels ?? []) out.push({ id: String(c.id), name: String(c.name), private: !!c.is_private, people: Number(c.num_members) || 0 });
    cursor = r.response_metadata?.next_cursor ?? "";
    if (!cursor) break;
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
