// SPDX-License-Identifier: AGPL-3.0-only
// "Set up by asking": an agent posts a card in the chat, a person decides on it.
//
// Two kinds of message:
//   connect      meta.target = { kind: "app", ... }. Something to connect. Other kinds of target can use
//                the same card: call openCard() with a `key` and a `target`, and finish with connected().
//   agent_setup  meta.target = { kind: "agent_new" | "agent_edit", ... }. A new agent, or a change to one.
//
// The agent only ever asks. Every change happens in setupRoutes.ts, for a signed-in person with the
// builder role or higher, whatever the agent's approval mode or the workspace policies say.
import { isActiveUser, json, now, type DB } from "./db.ts";
import type { Agent, Message, Services } from "./services.ts";
import { MENTION_ALL } from "./services.ts";
import type { CallContext, Gateway, ToolDef } from "./gateway.ts";
import type { ComposioService } from "./composio.ts";
import { preset } from "./apps.ts";
import { abilitiesOf, builtinApp, catalogClosedText, catalogReady, connectWay, connectionAccount, connectionIsApp, findApps, type AppRef, type ConnectWay } from "./connectWay.ts";

export const CARD_TTL_MS = 7 * 24 * 3600_000;
/** One agent, one chat: this many open cards, and this many new cards in an hour. */
export const MAX_OPEN_CARDS = 4;
export const MAX_CARDS_PER_HOUR = 10;

export type CardState = "waiting" | "failed" | "connected" | "done" | "declined" | "expired" | "replaced";
/** Where a connected thing may be used: only in the card's chat, or everywhere the agent works. */
export type CardScope = "chat" | "agent";

export interface SetupCard {
  id: string;
  chatId: string;
  agentId: string;
  key: string;
  state: CardState;
  goalId: string;
  createdAt: number;
  expiresAt: number;
  decidedBy: string;
  decidedAt: number;
}

/** What an OAuth state row remembers about the card that started a sign-in. Never a URL. */
export interface CardRef {
  id: string;
  scope: CardScope;
}

export class SetupCardError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface Conn {
  id: string;
  app: string;
  name: string;
  identity: "agent" | "user";
  owner_user_id: string;
  config: string;
  status: string;
}

const OPEN: CardState[] = ["waiting", "failed"];
const line = (v: unknown, max: number) =>
  String(v ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
const rowToCard = (r: any): SetupCard => ({
  id: r.id,
  chatId: r.chat_id,
  agentId: r.agent_id,
  key: r.target_key,
  state: r.state,
  goalId: r.goal_id,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  decidedBy: r.decided_by,
  decidedAt: r.decided_at,
});

export const FAIL_TEXT: Record<string, string> = {
  cancelled: "The sign-in was cancelled.",
  state_invalid: "The sign-in took too long.",
  provider_disabled: "This sign-in is not set up any more.",
  no_refresh_token: "The sign-in did not give lasting access. Approve offline access when it asks.",
  not_active: "The sign-in did not finish.",
  unauthorized: "Sign in to CircleChat as the person who pressed Connect.",
  failed: "The app could not be connected.",
};

const GITHUB_ABILITIES = ["Can read issues", "Can open issues and comment", "Can open pull requests"];

export class SetupCards {
  private db: DB;
  private svc: Services;
  private gateway: Gateway;
  private composio?: ComposioService;

  constructor(db: DB, svc: Services, gateway: Gateway, composio?: ComposioService) {
    this.db = db;
    this.svc = svc;
    this.gateway = gateway;
    this.composio = composio;
  }

  // ---------------------------------------------------------------- cards
  /** The card, with "expired" worked out when its time is over. */
  card(cardId: string): SetupCard | undefined {
    const r = this.db.prepare("SELECT * FROM setup_cards WHERE id = ?").get(String(cardId ?? "")) as any;
    if (!r) return undefined;
    const c = rowToCard(r);
    if (OPEN.includes(c.state) && c.expiresAt <= now() && this.move(c.id, OPEN, "expired", "")) return { ...c, state: "expired" };
    return c;
  }
  meta(cardId: string): Record<string, any> {
    return this.svc.message(cardId)?.meta ?? {};
  }
  isOpen(cardId: string): boolean {
    const c = this.card(cardId);
    return !!c && OPEN.includes(c.state);
  }
  /** Change the state only from one of `from`. Of two clicks at the same time, one gets true. */
  move(cardId: string, from: CardState[], to: CardState, by: string, patch: Record<string, unknown> = {}): boolean {
    const r = this.db
      .prepare(`UPDATE setup_cards SET state = ?, decided_by = ?, decided_at = ? WHERE id = ? AND state IN (${from.map(() => "?").join(",")})`)
      .run(to, by, now(), cardId, ...from);
    if (Number(r.changes) !== 1) return false;
    this.svc.updateMessageMeta(cardId, { state: to, error: "", ...(by ? { by } : {}), ...patch });
    return true;
  }
  /** The open card for this key in this chat, if there is one. */
  private openFor(chatId: string, key: string): SetupCard | undefined {
    const rows = this.db.prepare("SELECT id FROM setup_cards WHERE chat_id = ? AND target_key = ? AND state IN ('waiting','failed')").all(chatId, key) as { id: string }[];
    return rows.map((r) => this.card(r.id)).find((c) => c && OPEN.includes(c.state));
  }

  /** Post a card. `key` says what it is about: one open card per key in a chat. */
  openCard(ctx: CallContext, o: { kind: "connect" | "agent_setup"; key: string; body: string; target: { kind: string } & Record<string, unknown>; reason?: unknown; meta?: Record<string, unknown> }): Message {
    const t = now();
    const expiresAt = t + CARD_TTL_MS;
    const m = this.svc.insertMessage({
      chatId: ctx.chatId,
      authorType: "agent",
      authorId: ctx.agent.id,
      kind: o.kind,
      body: o.body,
      meta: { agentId: ctx.agent.id, target: o.target, reason: line(o.reason, 240), state: "waiting", expiresAt, ...(o.meta ?? {}) },
    });
    this.db
      .prepare("INSERT INTO setup_cards(id, chat_id, agent_id, target_key, state, goal_id, created_at, expires_at) VALUES(?,?,?,?,'waiting',?,?,?)")
      .run(m.id, ctx.chatId, ctx.agent.id, o.key, this.gateway.currentGoal(ctx), t, expiresAt);
    return m;
  }

  /** The connect card is done: say it on the card and wake the agent, once. */
  connected(cardId: string, user: { id: string; name: string }, o: { what: string; account?: string; patch?: Record<string, unknown> }): boolean {
    const c = this.card(cardId);
    if (!c || !this.move(c.id, OPEN, "connected", user.id, { account: o.account ?? "", ...(o.patch ?? {}) })) return false;
    if (this.svc.agent(c.agentId) && this.svc.isMember(c.chatId, "agent", c.agentId))
      this.svc.deliver({
        agentId: c.agentId,
        chatId: c.chatId,
        fromType: "user",
        fromId: user.id,
        hop: 0,
        goalId: c.goalId || c.id,
        idem: `setup:${c.id}`,
        text:
          `[Note from CircleChat] ${o.what} is connected${o.account ? ` as ${o.account}` : ""}. Carry on with what the person asked, without asking again. ` +
          `If its tools are not in your tool list yet, find them with app_tool_search { query, app } and run them with app_tool_run { tool, arguments }.`,
      });
    return true;
  }
  /** A sign-in went wrong. The card stays open with Try again. */
  failed(cardId: string, code: string): void {
    this.move(cardId, OPEN, "failed", "", { error: FAIL_TEXT[code] ?? FAIL_TEXT.failed });
  }
  /** The way back from a sign-in. Built from the card's own row, so it can only be a chat in this workspace. */
  returnPath(cardId: string): string | null {
    const c = this.card(cardId);
    return c ? `/chats/${encodeURIComponent(c.chatId)}?msg=${encodeURIComponent(c.id)}` : null;
  }

  // ---------------------------------------------------------------- who may ask
  /**
   * Setting things up starts with a person in CircleChat. Guests in Slack, Teams or Telegram, triggers,
   * emails, and agents working for one of these, get this text instead of a card.
   */
  refusal(ctx: CallContext): string {
    const ask = "Tell them that a person must ask for this in a CircleChat chat. Do not try again in this turn.";
    if (this.gateway.startedOutside(ctx)) return `Not possible here: this work was started from Slack or Teams, and guests can't change the workspace. ${ask}`;
    const isPerson = (type: string, uid: string) => type === "user" && isActiveUser(this.db, uid);
    let ok = isPerson(ctx.requester.type, ctx.requester.id);
    if (!ok && ctx.requester.type === "agent") {
      const goal = this.gateway.currentGoal(ctx);
      const first =
        this.svc.message(goal) ??
        (this.db
          .prepare("SELECT author_type AS authorType, author_id AS authorId FROM page_comments WHERE id = ? UNION ALL SELECT author_type, author_id FROM task_comments WHERE id = ?")
          .get(goal, goal) as { authorType: string; authorId: string } | undefined);
      ok = !!first && isPerson(first.authorType, first.authorId);
    }
    if (!ok) return `Not possible here: a person in CircleChat did not start this work. ${ask}`;
    const chat = this.svc.chat(ctx.chatId);
    if (!chat || chat.kind === "agents" || !chat.members.some((m: any) => m.type === "user"))
      return "Not possible here: there is no person in this chat to press the button. Do this in the chat where the person asked.";
    return "";
  }
  /** Stop a confused agent from filling a chat with cards. Empty = go ahead. */
  private tooMany(ctx: CallContext, replaces = false): string {
    const rows = this.db.prepare("SELECT id FROM setup_cards WHERE chat_id = ? AND agent_id = ? AND state IN ('waiting','failed')").all(ctx.chatId, ctx.agent.id) as { id: string }[];
    if (!replaces && rows.filter((r) => this.isOpen(r.id)).length >= MAX_OPEN_CARDS)
      return "There are already several open cards from you in this chat. Ask the person to answer those first. No new card was made.";
    const { n } = this.db.prepare("SELECT COUNT(*) AS n FROM setup_cards WHERE chat_id = ? AND agent_id = ? AND created_at > ?").get(ctx.chatId, ctx.agent.id, now() - 3600_000) as { n: number };
    return n >= MAX_CARDS_PER_HOUR ? "You made many cards in this chat in the last hour. No new card was made. Write to the person instead." : "";
  }
  /** After "Not now", the same question may only come back when a person has written again. */
  private justDeclined(ctx: CallContext, key: string): boolean {
    const r = this.db
      .prepare("SELECT state, decided_at FROM setup_cards WHERE chat_id = ? AND target_key = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(ctx.chatId, key) as { state: string; decided_at: number } | undefined;
    if (r?.state !== "declined") return false;
    return !this.db.prepare("SELECT 1 FROM messages WHERE chat_id = ? AND author_type = 'user' AND ts > ? LIMIT 1").get(ctx.chatId, r.decided_at);
  }

  // ---------------------------------------------------------------- apps
  /** Look again whether the app list is open, when it was closed the last time. */
  async catalogChecked(): Promise<void> {
    await catalogReady(this.composio, 5_000);
  }
  /** Set up the sign-in that asks for less, before the card says what it asks for. */
  async prepareSignIn(app: AppRef | undefined): Promise<void> {
    const w = app && this.wayFor(app);
    if (w?.way === "catalog" && w.slug) await this.composio?.prepareLimitedSignIn(w.slug);
  }
  wayFor(app: AppRef): ConnectWay {
    return connectWay({ db: this.db, composio: this.composio }, app);
  }
  private conns(app: AppRef): Conn[] {
    return (this.db.prepare("SELECT * FROM connections ORDER BY created_at DESC").all() as unknown as Conn[]).filter((r) => connectionIsApp(r, app));
  }
  /** Someone else's personal connection never helps this person. */
  private mine(r: Conn, uid: string): boolean {
    return r.identity !== "user" || (r.owner_user_id === uid && isActiveUser(this.db, uid));
  }
  /** What the agent has of this app, for the person it works for now. */
  private appState(app: AppRef, ctx: CallContext): { state: "here" | "elsewhere" | "reconnect" | "off" | "none"; conn?: Conn } {
    const list = this.conns(app).filter((r) => this.mine(r, ctx.requester.type === "user" ? ctx.requester.id : ""));
    const here = (r: Conn) => this.gateway.granted("connection", r.id, ctx.agent.id, ctx.chatId);
    const ok = list.filter((r) => r.status === "ok");
    const usable = ok.find(here);
    if (usable) return { state: "here", conn: usable };
    const broken = list.filter((r) => r.status === "needs_reconnect");
    const brokenHere = broken.find(here);
    if (brokenHere) return { state: "reconnect", conn: brokenHere };
    if (ok[0]) return { state: "elsewhere", conn: ok[0] };
    if (broken[0]) return { state: "reconnect", conn: broken[0] };
    return list[0] ? { state: "off", conn: list[0] } : { state: "none" };
  }
  private abilities(app: AppRef): string[] {
    const wide = abilitiesOf(this.wayFor(app));
    if (wide.length) return wide;
    if (app.id === "github" && app.source === "builtin") return GITHUB_ABILITIES;
    const p = app.source === "builtin" ? preset(app.id) : undefined;
    if (p?.scopeLabels) return Object.values(p.scopeLabels);
    const text = p?.blurb ?? this.composio?.getCachedApp(app.id)?.description ?? "";
    return text ? [line(text, 140)] : [];
  }

  private async appConnect(a: any, ctx: CallContext): Promise<string> {
    const no = this.refusal(ctx);
    if (no) throw new Error(no);
    await catalogReady(this.composio);
    const query = line(a.app, 80);
    if (!query) throw new Error("app is required");
    const found = findApps({ db: this.db, composio: this.composio }, query);
    if (!found.length) {
      if (this.composio?.isUnavailable()) return `"${query}" is not one of the built-in apps, and the others can't be listed. ${catalogClosedText(this.composio)} Tell the person this in plain words.`;
      const off = !this.composio?.isConfigured() ? " Only the built-in apps are available here: an admin can turn on the catalog with about 2,000 more apps in Settings, App catalog." : "";
      return `No app matches "${query}".${off} Check the name with the person, or call app_connect again with another name.`;
    }
    if (found.length > 1) {
      const says = { here: "connected, you can use it here", elsewhere: "connected, not allowed in this chat yet", reconnect: "needs a new sign-in", off: "turned off by an admin", none: "not connected" };
      return `Several apps fit "${query}". Ask the person which one they use, then call app_connect with its id:\n${found.map((f) => `- ${f.id}: ${f.name} (${says[this.appState(f, ctx).state]})`).join("\n")}`;
    }
    const app = found[0];
    const has = this.appState(app, ctx);
    const more = a.another_account === true && (has.state === "here" || has.state === "elsewhere");
    const { state, conn } = more ? { state: "none" as const, conn: undefined } : has;
    if (state === "here")
      return `${app.name} is already connected${conn && connectionAccount(conn) ? ` as ${connectionAccount(conn)}` : ""} and you can use it in this chat. If its tools are not in your list, use app_tool_search and app_tool_run. Only when the person wants to add a second account: call app_connect again with another_account: true.`;
    if (state === "off") return `${app.name} is connected, but an admin turned it off. Ask an admin to turn it on again in Settings, Apps.`;
    const key = `app:${app.id}`;
    const open = this.openFor(ctx.chatId, key);
    if (open) return `A card for ${app.name} is already open in this chat (card ${open.id}). Ask the person to use it. No new card was made.`;
    if (this.justDeclined(ctx, key)) return `A person just chose "Not now" for ${app.name}. Do not ask again. Carry on without it, or say what you can't do without it.`;
    const many = this.tooMany(ctx);
    if (many) return many;
    const mode = state === "elsewhere" ? "allow" : state === "reconnect" ? "reconnect" : "connect";
    const way = this.wayFor(app);
    const m = this.openCard(ctx, {
      kind: "connect",
      key,
      body: mode === "allow" ? `Let ${ctx.agent.name} use ${app.name} here` : more ? `Connect another ${app.name} account` : `Connect ${app.name}`,
      target: { kind: "app", app: app.id, name: app.name, source: app.source, mode, ...(more ? { another: true } : {}), ...(conn && mode !== "connect" ? { connectionId: conn.id } : {}) },
      reason: a.reason,
      meta: { abilities: this.abilities(app), account: conn && mode === "allow" ? connectionAccount(conn) : "" },
    });
    const next = "Tell the person in one short sentence to use the card, then end your turn. You are called again in this chat as soon as it is done. Never ask for a password, token or key in the chat.";
    if (way.way === "needs_admin" && mode !== "allow") return `A card for ${app.name} is in the chat (card ${m.id}), but it can't be connected yet. ${way.text} Tell the person this in plain words.`;
    return mode === "allow"
      ? `${app.name} is connected in this workspace, but not for you in this chat. A card that asks for this is in the chat now (card ${m.id}). ${next}`
      : `A card to connect ${app.name} is in the chat now (card ${m.id}). A builder or an admin can press Connect. ${next}`;
  }

  private listConnected(ctx: CallContext): string {
    const guest = !!this.refusal(ctx);
    const rows = this.db.prepare("SELECT * FROM connections ORDER BY created_at").all() as unknown as Conn[];
    const uid = ctx.requester.type === "user" ? ctx.requester.id : "";
    const here: string[] = [];
    const not: string[] = [];
    for (const r of rows) {
      const granted = this.gateway.granted("connection", r.id, ctx.agent.id, ctx.chatId);
      if (granted && this.mine(r, uid)) (r.status === "ok" ? here : not).push(`- ${line(r.name, 60)}${r.status === "ok" ? "" : r.status === "needs_reconnect" ? ": needs a new sign-in" : ": turned off by an admin"}`);
      else if (!guest && this.mine(r, uid)) not.push(`- ${line(r.name, 60)}: connected, but not for you in this chat`);
    }
    const parts = [here.length ? `Apps you can use here:\n${here.join("\n")}` : "No connected app can be used here."];
    if (not.length) parts.push(`Not usable here:\n${not.join("\n")}`);
    if (!guest) parts.push("Call app_connect to ask for an app that is missing.");
    return parts.join("\n\n");
  }

  /** Finish an app card with a connection that exists. `fresh`: made for this card, so it gets only this access. */
  finishApp(cardId: string, user: { id: string; name: string }, connId: string, scope: CardScope, fresh: boolean): boolean {
    const c = this.card(cardId);
    const target = this.meta(cardId).target;
    const r = this.db.prepare("SELECT * FROM connections WHERE id = ?").get(connId) as unknown as Conn | undefined;
    if (!c || !r || target?.kind !== "app" || !OPEN.includes(c.state)) return false;
    const grant = scope === "agent" ? { type: "agent" as const, id: c.agentId } : { type: "chat" as const, id: c.chatId };
    if (fresh) this.gateway.setGrants("connection", r.id, [grant]);
    else this.db.prepare("INSERT OR IGNORE INTO grants(resource_type, resource_id, target_type, target_id) VALUES('connection',?,?,?)").run(r.id, grant.type, grant.id);
    return this.connected(cardId, user, { what: String(target.name), account: connectionAccount(r), patch: { target: { ...target, connectionId: r.id }, scope, personal: r.identity === "user" } });
  }
  /** Use an app that is connected already (or was just connected with a form) for this card. */
  allowApp(cardId: string, user: { id: string; name: string }, o: { connectionId?: string; scope: CardScope; fresh?: boolean }): void {
    const target = this.meta(cardId).target ?? {};
    const app = this.appOf(cardId);
    const r = this.db.prepare("SELECT * FROM connections WHERE id = ?").get(o.connectionId || String(target.connectionId ?? "")) as unknown as Conn | undefined;
    if (!r || !app || !connectionIsApp(r, app)) {
      this.svc.updateMessageMeta(cardId, { target: { ...target, mode: "connect", connectionId: undefined }, account: "" });
      throw new SetupCardError(409, `That connection is gone. Connect ${target.name} again.`);
    }
    if (!this.mine(r, user.id)) throw new SetupCardError(403, "Only the person who made a personal connection can share it.");
    if (r.status !== "ok") throw new SetupCardError(409, `${target.name} needs a new sign-in first.`);
    if (!this.finishApp(cardId, user, r.id, o.scope, !!o.fresh)) throw new SetupCardError(409, "This card is not open any more.");
  }
  appOf(cardId: string): AppRef | undefined {
    const t = this.meta(cardId).target;
    if (t?.kind !== "app") return undefined;
    return t.source === "catalog" ? { id: String(t.app), name: String(t.name), source: "catalog" } : builtinApp(String(t.app));
  }
  /** What the Connect button must do now. Worked out at the click, not when the card was made. */
  connectStep(cardId: string): ConnectWay & { app: AppRef; reconnectId: string } {
    const app = this.appOf(cardId);
    if (!app) throw new SetupCardError(400, "This card is not about an app.");
    const target = this.meta(cardId).target;
    const way = this.wayFor(app);
    const old = target.mode === "reconnect" ? (this.db.prepare("SELECT * FROM connections WHERE id = ?").get(String(target.connectionId ?? "")) as unknown as Conn | undefined) : undefined;
    // sign in again on the same connection when it is of the same sort; else make a new one
    if (old?.app === "composio") return { way: "catalog", slug: String(json<any>(old.config, {}).slug), ...(way.note ? { note: way.note } : {}), app, reconnectId: old.id };
    return { ...way, app, reconnectId: old?.app === "oauth" && way.way === "builtin_oauth" ? old.id : "" };
  }
  /** A connection was removed: the cards that point to it say so, and open cards go back to Connect. */
  connectionRemoved(connId: string): void {
    const rows = this.db
      .prepare("SELECT m.id, m.meta FROM setup_cards s JOIN messages m ON m.id = s.id WHERE json_extract(m.meta, '$.target.connectionId') = ?")
      .all(connId) as { id: string; meta: string }[];
    for (const r of rows) {
      const c = this.card(r.id);
      const target = json<any>(r.meta, {}).target;
      if (c?.state === "connected") this.svc.updateMessageMeta(r.id, { removed: true });
      else if (c && OPEN.includes(c.state)) this.svc.updateMessageMeta(r.id, { target: { ...target, mode: "connect", connectionId: undefined }, account: "" });
    }
  }

  // ---------------------------------------------------------------- agents
  private agentFields(a: any, all: boolean): { name?: string; job?: string; instructions?: string } {
    const out: { name?: string; job?: string; instructions?: string } = {};
    if (all || a.name !== undefined) {
      out.name = line(a.name, 40);
      if (!out.name) throw new Error("name is required");
    }
    if (all || a.job !== undefined) out.job = line(a.job, 60);
    if (all || a.instructions !== undefined) {
      out.instructions = String(a.instructions ?? "").replace(/\r\n/g, "\n").trim();
      if (all && !out.instructions) throw new Error("instructions are required");
      if (out.instructions.length > 20_000) throw new Error("instructions are too long. Keep them under 20,000 characters.");
    }
    return out;
  }
  private agentCreate(a: any, ctx: CallContext): string {
    const no = this.refusal(ctx);
    if (no) throw new Error(no);
    const f = this.agentFields(a, true);
    const same = this.svc.agents().find((x) => x.name.toLowerCase() === f.name!.toLowerCase());
    if (same) return `There is already an agent with the name ${same.name} (@${same.handle}). Change that one with agent_update, or choose another name. No card was made.`;
    const key = `agent_new:${f.name!.toLowerCase()}`;
    if (this.justDeclined(ctx, key)) return `A person just chose "Not now" for this agent. Do not ask again until they bring it up.`;
    // the same name again, or the card the agent names: the new card takes its place
    const named = a.replaces ? this.card(String(a.replaces)) : undefined;
    const old = named && named.chatId === ctx.chatId && named.agentId === ctx.agent.id && named.key.startsWith("agent_new:") && OPEN.includes(named.state) ? named : this.openFor(ctx.chatId, key);
    const many = this.tooMany(ctx, !!old);
    if (many) return many;
    if (old) this.move(old.id, OPEN, "replaced", "");
    const m = this.openCard(ctx, { kind: "agent_setup", key, body: `New agent: ${f.name}`, target: { kind: "agent_new" }, reason: a.reason, meta: { after: f } });
    return `A card with the new agent ${f.name} is in the chat (card ${m.id}). The agent does not exist yet: a builder or an admin must press Create. Tell the person to look at the card, in one short sentence, then end your turn. To change the proposal, call agent_create again with replaces: "${m.id}".`;
  }

  private agentUpdate(a: any, ctx: CallContext): string {
    const no = this.refusal(ctx);
    if (no) throw new Error(no);
    const who = line(a.agent, 60).replace(/^@/, "");
    const target = who ? (this.svc.agent(who) ?? this.svc.agents().find((x) => x.name.toLowerCase() === who.toLowerCase())) : this.svc.agent(ctx.agent.id);
    if (!target) return `There is no agent "${who}". Agents: ${this.svc.agents().map((x) => `${x.name} (@${x.handle})`).join(", ")}.`;
    const want = this.agentFields(a, false);
    const cur: Record<string, string> = { name: target.name, job: target.roleTitle, instructions: target.instructions };
    const after = Object.fromEntries(Object.entries(want).filter(([k, v]) => v !== cur[k])) as typeof want;
    if (!Object.keys(after).length)
      return `No card was made: nothing would change. ${target.name} now:\nName: ${cur.name}\nJob: ${cur.job || "(none)"}\nInstructions:\n${cur.instructions || "(none)"}\n\nCall agent_update with what must change. New instructions replace all the old ones.`;
    const key = `agent_edit:${target.id}`;
    if (this.justDeclined(ctx, key)) return `A person just chose "Not now" for this change. Do not ask again until they bring it up.`;
    const old = this.openFor(ctx.chatId, key);
    const many = this.tooMany(ctx, !!old);
    if (many) return many;
    if (old) this.move(old.id, OPEN, "replaced", "");
    const before = Object.fromEntries(Object.keys(after).map((k) => [k, cur[k]]));
    const m = this.openCard(ctx, { kind: "agent_setup", key, body: `Change ${target.name}`, target: { kind: "agent_edit", agentId: target.id, name: target.name }, reason: a.reason, meta: { before, after } });
    return `A card with the change to ${target.name} is in the chat (card ${m.id}). Nothing changed yet: a builder or an admin must press Save. Tell the person to look at the card, in one short sentence, then end your turn. Call agent_update again to replace the proposal.`;
  }

  /** The fields a person accepted: what the card says, plus their own edits. */
  acceptedFields(cardId: string, edits: any): { name?: string; job?: string; instructions?: string } {
    const meta = this.meta(cardId);
    const own = edits && typeof edits === "object" ? edits : {};
    const pick: Record<string, unknown> = { ...(meta.after ?? {}) };
    for (const k of ["name", "job", "instructions"]) if (typeof own[k] === "string") pick[k] = own[k];
    try {
      return this.agentFields(pick, meta.target?.kind === "agent_new");
    } catch (e) {
      throw new SetupCardError(400, (e as Error).message);
    }
  }
  /** A person changed the same text by hand after the card was made: show the new comparison first. */
  refreshBefore(cardId: string, agent: Agent): boolean {
    const before = this.meta(cardId).before ?? {};
    const cur: Record<string, string> = { name: agent.name, job: agent.roleTitle, instructions: agent.instructions };
    const fresh = Object.fromEntries(Object.keys(before).map((k) => [k, cur[k]]));
    if (Object.keys(before).every((k) => before[k] === fresh[k])) return false;
    this.svc.updateMessageMeta(cardId, { before: fresh });
    return true;
  }
  /** A free @handle from a name: "Support Mail" -> supportmail, supportmail2, ... */
  freeHandle(name: string): string {
    let base = name
      .normalize("NFKD")
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "")
      .replace(/^[^a-z]+/, "")
      .slice(0, 26);
    if (base.length < 2 || MENTION_ALL.has(base)) base = "agent";
    const taken = (h: string) => h === "agent" || MENTION_ALL.has(h) || !!this.svc.agent(h);
    if (!taken(base)) return base;
    for (let i = 2; ; i++) if (!taken(`${base}${i}`)) return `${base}${i}`;
  }
  /** The first words of a new agent, in the chat where the person can answer it. */
  hello(agent: Agent, chatId: string, person: string): void {
    const job = agent.roleTitle.replace(/[.!\s]+$/, "");
    const group = this.svc.chat(chatId)?.kind === "group";
    const first = person.trim().split(/\s+/)[0];
    this.svc.insertMessage({
      chatId,
      authorType: "agent",
      authorId: agent.id,
      kind: "text",
      body: `Hi${first && !group ? ` ${first}` : ""}! I'm ${agent.name}.${job ? ` My job: ${job}.` : ""} ${group ? `Write @${agent.handle} when you need me.` : "What should I start with?"}`,
      meta: { hello: true },
    });
  }

  // ---------------------------------------------------------------- what the agent sees at its next turn
  /** Decisions since `ts` that did not wake the agent, as short lines for its next prompt. */
  changesSince(agentId: string, chatId: string, ts: number): string[] {
    const out: string[] = [];
    const rows = this.db
      .prepare(
        `SELECT s.*, m.meta FROM setup_cards s JOIN messages m ON m.id = s.id
          WHERE s.decided_at > ? AND ((s.chat_id = ? AND s.agent_id = ? AND s.state IN ('declined','done')) OR (s.target_key = ? AND s.state = 'done')) ORDER BY s.decided_at LIMIT 10`,
      )
      .all(ts, chatId, agentId, `agent_edit:${agentId}`) as any[];
    for (const r of rows) {
      const meta = json<any>(r.meta, {});
      const by = this.gateway.authorName("user", r.decided_by);
      const what = meta.target?.kind === "app" ? meta.target.name : meta.target?.kind === "agent_new" ? `the new agent ${meta.after?.name}` : `the change to ${meta.target?.name}`;
      if (r.state === "declined") out.push(`${by} chose "Not now" for ${what}. Do not ask again unless they bring it up.`);
      else if (meta.target?.kind === "agent_new") out.push(`${by} created the agent ${meta.after?.name}${meta.newHandle ? ` (@${meta.newHandle})` : ""}.`);
      else if (r.target_key === `agent_edit:${agentId}`) out.push(`${by} changed your setup.${meta.after?.instructions !== undefined ? ` Your instructions are now, in place of the old ones:\n${meta.after.instructions}` : ""}`);
      else out.push(`${by} saved ${what}.`);
    }
    return out;
  }

  // ---------------------------------------------------------------- tools
  tools(): ToolDef[] {
    const str = (description: string) => ({ type: "string", description });
    const S = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
    return [
      {
        name: "app_connect",
        category: "core",
        description:
          "Ask a person to connect an app you need (Gmail, a calendar, Slack, Notion and about 2,000 more). Posts a card with a Connect button in this chat. Use it as soon as a task needs an app you can't use here. Never tell people to open Settings, and never ask for passwords or keys in the chat.",
        inputSchema: S({ app: str('name of the app, for example "Gmail" or "calendar"'), reason: str('one short sentence to the person who reads the card, that starts with "So I can". Say "you" and "your", for example "So I can read your mail and draft replies". Never write a name, he, she, his or her'), another_account: { type: "boolean", description: "true only when the person wants to add a second account of an app that is connected already" } }, ["app"]),
        run: (a, ctx) => this.appConnect(a, ctx),
      },
      {
        name: "app_list_connected",
        category: "core",
        description: "List the connected apps: which ones you can use in this chat, and which ones you can't.",
        inputSchema: S({}),
        run: async (_a, ctx) => this.listConnected(ctx),
      },
      {
        name: "agent_create",
        category: "core",
        description: "Propose a new agent. Posts a card with a preview; the agent exists only after a person presses Create. Use it when a person asks for a new agent. Write the instructions yourself, complete and ready to use.",
        inputSchema: S(
          {
            name: str("short first name for the agent, max 40 characters"),
            job: str('its job in a few words, max 60 characters, for example "Answers support mail"'),
            instructions: str("how it works: what it does, how it writes, when it asks a person. Plain sentences, written to the agent"),
            reason: str("optional short sentence for the person"),
            replaces: str("optional card id of your open proposal that this one replaces"),
          },
          ["name", "job", "instructions"],
        ),
        run: async (a, ctx) => this.agentCreate(a, ctx),
      },
      {
        name: "agent_update",
        category: "core",
        description: "Propose a change to an agent: its name, job or instructions. Posts a card that shows old and new; a person must press Save. Use it when a person wants you or another agent to work differently from now on. Call it with only the agent to read its setup first.",
        inputSchema: S({
          agent: str("name or @handle of the agent. Leave out for yourself"),
          name: str("new name"),
          job: str("new job, max 60 characters"),
          instructions: str("the complete new instructions. They replace the old ones, so keep every part that must stay"),
          reason: str("optional short sentence for the person"),
        }),
        run: async (a, ctx) => this.agentUpdate(a, ctx),
      },
    ];
  }
}
