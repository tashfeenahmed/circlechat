// SPDX-License-Identifier: AGPL-3.0-only
// Chats, messages, routing, approvals, memory, tasks, usage. Pure data + events;
// the agent runtime and the tool gateway build on top of this.
import type { DB } from "./db.ts";
import { foldText, json, now, getSetting, isActiveUser } from "./db.ts";
import { id } from "./crypto.ts";
import type { Bus } from "./bus.ts";
import {
  MAX_FILES_PER_MESSAGE,
  ORPHAN_FILE_TTL_MS,
  classifyFileKind,
  classifyFileType,
  parseAvatarField,
  removeFileOnDisk,
  type FileKind,
  type FileSortField,
  type FileTypeBucket,
  type SortDir,
} from "./files.ts";

export const MAX_HOPS = 5;
export const TASK_PRIORITIES = ["", "low", "medium", "high", "urgent"] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];
export const TASK_STATUSES = ["todo", "working", "needs_you", "checking", "done"] as const;

export function isValidPriority(p: unknown): p is TaskPriority {
  return typeof p === "string" && (TASK_PRIORITIES as readonly string[]).includes(p);
}

export const MAX_PINS = 20;
export const REACTION_EMOJIS = ["👍", "❤️", "😂", "🎉", "👀", "✅"] as const;
export const REACTION_SET = new Set<string>(REACTION_EMOJIS);

export interface ReactionSummary {
  emoji: string;
  count: number;
  mine: boolean;
  names: string[];
}

export interface MessageFileMeta {
  id: string;
  name: string;
  mime: string;
  size: number;
  width?: number;
  height?: number;
}

export interface FileRecord extends MessageFileMeta {
  chatId: string;
  messageId: string;
  uploaderType: "user" | "agent";
  uploaderId: string;
  sha256: string;
  createdAt: number;
}

export function rowToFile(r: any): FileRecord {
  return {
    id: r.id,
    chatId: r.chat_id,
    messageId: r.message_id ?? "",
    uploaderType: r.uploader_type,
    uploaderId: r.uploader_id,
    name: r.name,
    mime: r.mime,
    size: r.size,
    ...(r.width && r.height ? { width: r.width, height: r.height } : {}),
    sha256: r.sha256,
    createdAt: r.created_at,
  };
}

export function toMessageFileMeta(f: FileRecord): MessageFileMeta {
  return {
    id: f.id,
    name: f.name,
    mime: f.mime,
    size: f.size,
    ...(f.width && f.height ? { width: f.width, height: f.height } : {}),
  };
}

export interface ReplyMeta {
  id: string;
  authorType: "user" | "agent" | "system";
  authorId: string;
  authorName: string;
  excerpt: string;
}

export interface Message {
  id: string;
  chatId: string;
  authorType: "user" | "agent" | "system";
  authorId: string;
  kind: "text" | "plan" | "approval" | "handoff" | "memory" | "system" | "error" | "trigger" | "schedule" | "page" | "email" | "email_sent" | "browser_help" | "auto_action" | "connect" | "agent_setup";
  body: string;
  meta: Record<string, any>;
  ts: number;
  reactions?: ReactionSummary[];
}

export function rowToMessage(r: any): Message {
  return { id: r.id, chatId: r.chat_id, authorType: r.author_type, authorId: r.author_id, kind: r.kind, body: r.body, meta: json(r.meta, {}), ts: r.ts };
}

export interface Agent {
  id: string;
  handle: string;
  name: string;
  roleTitle: string;
  style: string;
  colour: string;
  avatarUrl: string | null;
  engine: string;
  model: string;
  instructions: string;
  autonomy: "ask" | "act" | "auto";
  sandbox: "docker" | "local";
  email: string;
  budgetCents: number;
  createdBy: string;
  archived: boolean;
  templateId: string;
  createdAt: number;
}
export function rowToAgent(r: any): Agent {
  const av = parseAvatarField(r.avatar);
  return {
    id: r.id,
    handle: r.handle,
    name: r.name,
    roleTitle: r.role_title,
    style: r.style,
    colour: r.colour,
    avatarUrl: av ? `/api/agents/${r.id}/avatar?v=${av.version}` : null,
    engine: r.engine,
    model: r.model,
    instructions: r.instructions,
    autonomy: r.autonomy,
    sandbox: r.sandbox,
    email: r.email,
    budgetCents: r.budget_cents,
    createdBy: r.created_by ?? "",
    archived: !!r.archived,
    templateId: r.template_id ?? "",
    createdAt: r.created_at,
  };
}

export interface Delivery {
  id: string;
  agentId: string;
  chatId: string;
  fromType: "user" | "agent" | "trigger" | "system";
  fromId: string;
  text: string;
  hop: number;
  goalId: string;
  sourceMessageId: string;
  state: string;
  error: string;
  createdAt: number;
}
export function rowToDelivery(r: any): Delivery {
  return {
    id: r.id,
    agentId: r.agent_id,
    chatId: r.chat_id,
    fromType: r.from_type,
    fromId: r.from_id,
    text: r.text,
    hop: r.hop,
    goalId: r.goal_id,
    sourceMessageId: r.source_message_id ?? "",
    state: r.state,
    error: r.error ?? "",
    createdAt: r.created_at,
  };
}

/** Called whenever a delivery is queued, so the runtime can wake the agent. */
/** An agent with this readiness or more would not answer: it could not start, or its budget is spent. */
export const CANT_ANSWER = 10;

export type DeliveryListener = (d: Delivery) => void;

/** A person who left may still have a row in chat_members, so they find their own chats when they come back. */
/**
 * SQL: may this person read chat `c`? Two agents talk in a chat of their own, and what they say comes from
 * the chat where the work started, so only the people of that chat read it. Agents chats from before that
 * was kept have no origin, and everybody in the workspace could always read those.
 */
const CAN_READ = `((c.kind = 'agents' AND c.origin = '') OR EXISTS (SELECT 1 FROM chat_members cm WHERE cm.chat_id = CASE WHEN c.kind = 'agents' THEN c.origin ELSE c.id END AND cm.member_type = 'user' AND cm.member_id = ?))`;
const STILL_HERE = "NOT EXISTS (SELECT 1 FROM users u WHERE m.member_type = 'user' AND u.id = m.member_id AND u.left_at IS NOT NULL)";

export class Services {
  private deliveryListeners: DeliveryListener[] = [];
  /** How ready an agent is to answer, set by the runtime: lower is better, CANT_ANSWER and up can't. */
  readiness: (a: Agent) => number = () => 0;
  db: DB;
  bus: Bus;
  constructor(db: DB, bus: Bus) {
    this.db = db;
    this.bus = bus;
  }

  onDelivery(fn: DeliveryListener): void {
    this.deliveryListeners.push(fn);
  }

  // ---------------------------------------------------------------- agents
  agent(idOrHandle: string): Agent | undefined {
    const r = this.db.prepare("SELECT * FROM agents WHERE (id = ? OR handle = ?) AND archived = 0").get(idOrHandle, idOrHandle.toLowerCase());
    return r ? rowToAgent(r) : undefined;
  }
  agents(): Agent[] {
    return (this.db.prepare("SELECT * FROM agents WHERE archived = 0 ORDER BY created_at").all() as any[]).map(rowToAgent);
  }

  // ---------------------------------------------------------------- instruction history
  saveInstructionVersion(agentId: string, prevInstructions: string, savedBy: string): string {
    const vid = id("iv_");
    const last = this.db.prepare("SELECT MAX(ts) AS t FROM agent_instruction_versions WHERE agent_id = ?").get(agentId) as any;
    let ts = now();
    if (last?.t && ts <= last.t) ts = last.t + 1;
    this.db
      .prepare("INSERT INTO agent_instruction_versions(id, agent_id, instructions, saved_by, ts) VALUES(?,?,?,?,?)")
      .run(vid, agentId, prevInstructions, savedBy, ts);
    // Keep only the newest 50 versions per agent
    this.db
      .prepare(
        `DELETE FROM agent_instruction_versions
          WHERE agent_id = ?
            AND id NOT IN (SELECT id FROM agent_instruction_versions WHERE agent_id = ? ORDER BY ts DESC LIMIT 50)`,
      )
      .run(agentId, agentId);
    return vid;
  }
  instructionVersions(agentId: string): { id: string; ts: number; savedBy: string; savedByName: string; length: number; preview: string }[] {
    const rows = this.db
      .prepare(
        `SELECT v.id, v.ts, v.saved_by, v.instructions, u.name AS user_name
           FROM agent_instruction_versions v
           LEFT JOIN users u ON u.id = v.saved_by
          WHERE v.agent_id = ?
          ORDER BY v.ts DESC
          LIMIT 50`,
      )
      .all(agentId) as any[];
    return rows.map((r) => ({
      id: r.id,
      ts: r.ts,
      savedBy: r.saved_by,
      savedByName: r.user_name || (r.saved_by ? "Former member" : "System"),
      length: r.instructions.length,
      preview: r.instructions.slice(0, 200),
    }));
  }
  instructionVersion(agentId: string, versionId: string): { id: string; agentId: string; ts: number; savedBy: string; savedByName: string; instructions: string } | undefined {
    const r = this.db
      .prepare(
        `SELECT v.id, v.agent_id, v.ts, v.saved_by, v.instructions, u.name AS user_name
           FROM agent_instruction_versions v
           LEFT JOIN users u ON u.id = v.saved_by
          WHERE v.agent_id = ? AND v.id = ?`,
      )
      .get(agentId, versionId) as any;
    if (!r) return undefined;
    return {
      id: r.id,
      agentId: r.agent_id,
      ts: r.ts,
      savedBy: r.saved_by,
      savedByName: r.user_name || (r.saved_by ? "Former member" : "System"),
      instructions: r.instructions,
    };
  }
  restoreInstructionVersion(agentId: string, versionId: string, byUserId: string): Agent | undefined {
    const a = this.agent(agentId);
    if (!a) return undefined;
    const ver = this.instructionVersion(a.id, versionId);
    if (!ver) return undefined;
    if (ver.instructions !== a.instructions) {
      this.saveInstructionVersion(a.id, a.instructions, byUserId);
      this.db.prepare("UPDATE agents SET instructions = ? WHERE id = ?").run(ver.instructions, a.id);
    }
    return this.agent(a.id);
  }

  // ---------------------------------------------------------------- chats
  createChat(kind: "group" | "dm" | "agents", name: string, createdBy: string, members: { type: "user" | "agent"; id: string }[], origin = ""): string {
    const cid = id("c_");
    this.db.prepare("INSERT INTO chats(id, kind, name, created_by, created_at, origin) VALUES(?,?,?,?,?,?)").run(cid, kind, name, createdBy, now(), origin);
    const ins = this.db.prepare("INSERT OR IGNORE INTO chat_members(chat_id, member_type, member_id) VALUES(?,?,?)");
    for (const m of members) ins.run(cid, m.type, m.id);
    this.bus.emitEvent({ type: "chat", chat: this.chat(cid) });
    return cid;
  }
  chat(cid: string): any {
    const c = this.db.prepare("SELECT * FROM chats WHERE id = ?").get(cid) as any;
    if (!c) return undefined;
    const members = this.db.prepare(`SELECT m.member_type AS type, m.member_id AS id FROM chat_members m WHERE m.chat_id = ? AND ${STILL_HERE}`).all(cid);
    // "slack" or "teams" when this chat is a thread there (one-click chat apps)
    const source = (this.db.prepare("SELECT app FROM chat_app_threads WHERE chat_id = ?").get(cid) as { app: string } | undefined)?.app;
    return { id: c.id, kind: c.kind, name: c.name, createdAt: c.created_at, members, ...(c.origin ? { origin: c.origin } : {}), ...(source ? { source } : {}) };
  }
  isMember(cid: string, type: "user" | "agent", mid: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM chat_members m WHERE m.chat_id = ? AND m.member_type = ? AND m.member_id = ? AND ${STILL_HERE}`).get(cid, type, mid);
  }
  /** May this person read the chat? See CAN_READ. */
  canRead(uid: string, cid: string): boolean {
    return isActiveUser(this.db, uid) && !!this.db.prepare(`SELECT 1 FROM chats c WHERE c.id = ? AND ${CAN_READ}`).get(cid, uid);
  }
  /** May this person answer for the chat: a member, or a person of the chat where two agents got their work? */
  takesPart(uid: string, cid: string): boolean {
    return this.isMember(cid, "user", uid) || (!!this.chat(cid)?.origin && this.canRead(uid, cid));
  }
  addMember(cid: string, type: "user" | "agent", mid: string): void {
    this.db.prepare("INSERT OR IGNORE INTO chat_members(chat_id, member_type, member_id) VALUES(?,?,?)").run(cid, type, mid);
    this.bus.emitEvent({ type: "chat", chat: this.chat(cid) });
  }
  /** The chat says who came or went. A new person starts reading here: what was said before is not unread. */
  tellMember(cid: string, body: string, joined?: { userId: string }): void {
    if (joined)
      this.db
        .prepare("INSERT INTO chat_reads(chat_id, user_id, ts, marked_unread) VALUES(?,?,?,0) ON CONFLICT(chat_id, user_id) DO UPDATE SET ts = excluded.ts, marked_unread = 0")
        .run(cid, joined.userId, now());
    this.insertMessage({ chatId: cid, authorType: "system", authorId: "", kind: "system", body, meta: { reason: "member" }, ts: now() + 1 });
  }
  removeMember(cid: string, type: "user" | "agent", mid: string): void {
    this.db.prepare("DELETE FROM chat_members WHERE chat_id = ? AND member_type = ? AND member_id = ?").run(cid, type, mid);
    if (type === "user") this.bus.emitEvent({ type: "chat_left", chatId: cid, userId: mid });
    this.bus.emitEvent({ type: "chat", chat: this.chat(cid) });
  }
  chatAgents(cid: string): Agent[] {
    return (
      this.db
        .prepare("SELECT a.* FROM agents a JOIN chat_members m ON m.member_id = a.id AND m.member_type = 'agent' WHERE m.chat_id = ? AND a.archived = 0")
        .all(cid) as any[]
    ).map(rowToAgent);
  }
  agentChatIds(agentId: string): string[] {
    return (this.db.prepare("SELECT chat_id FROM chat_members WHERE member_type = 'agent' AND member_id = ?").all(agentId) as { chat_id: string }[]).map((r) => r.chat_id);
  }
  /**
   * The chats an agent may use for an answer in `chatId`: every person who reads the answer can also
   * read that other chat. So a private chat never comes up in a group, and in a chat where you are the
   * only person, the agent still knows what you told it elsewhere.
   */
  agentChatsOpenIn(agentId: string, chatId: string): string[] {
    const mine = this.agentChatIds(agentId);
    if (!chatId || !mine.includes(chatId)) return [];
    const chat = this.chat(chatId);
    const around = chat?.origin || chatId; // two agents talk for the people of the chat where the work started
    const guests = this.db // Slack, Teams and Telegram: people outside the workspace read along
      .prepare("SELECT 1 FROM bridges WHERE chat_id = ? AND enabled = 1 UNION ALL SELECT 1 FROM messages WHERE chat_id = ? AND author_type = 'user' AND (author_id LIKE 'slack:%' OR author_id LIKE 'teams:%') LIMIT 1")
      .get(around, around);
    if (guests) return [chatId];
    const readers = (
      chat?.kind === "agents" && !chat.origin
        ? this.db.prepare("SELECT id FROM users WHERE left_at IS NULL").all() // everybody can read these
        : this.db.prepare("SELECT m.member_id AS id FROM chat_members m JOIN users u ON u.id = m.member_id WHERE m.chat_id = ? AND m.member_type = 'user' AND u.left_at IS NULL").all(around)
    ) as { id: string }[];
    if (!readers.length) return [chatId];
    return mine.filter((id) => id === chatId || readers.every((r) => this.canRead(r.id, id)));
  }
  /** The one chat an agent sent a file with this name in, or "" when there is none or more than one. */
  chatOfSentFile(agentId: string, name: string): string {
    const r = this.db
      .prepare("SELECT DISTINCT f.chat_id AS id FROM files f JOIN messages m ON m.id = f.message_id WHERE m.author_type = 'agent' AND m.author_id = ? AND f.name = ? LIMIT 2")
      .all(agentId, name) as { id: string }[];
    return r.length === 1 ? r[0].id : "";
  }
  /** The chats a user can see: their own, and the agents-only chats that belong to them. */
  chatsForUser(uid: string): any[] {
    const rows = this.db
      .prepare(
        `SELECT c.* FROM chats c WHERE ${CAN_READ}
       ORDER BY COALESCE((SELECT MAX(ts) FROM messages WHERE chat_id = c.id), c.created_at) DESC`,
      )
      .all(uid) as any[];
    const pinRows = this.db.prepare("SELECT chat_id FROM chat_pins WHERE user_id = ?").all(uid) as { chat_id: string }[];
    const pins = new Set(pinRows.map((p) => p.chat_id));
    const list = rows.map((c) => {
      const last = this.db.prepare("SELECT * FROM messages WHERE chat_id = ? ORDER BY ts DESC LIMIT 1").get(c.id) as any;
      const mem = this.db.prepare("SELECT ts AS last_read_ts, marked_unread FROM chat_reads WHERE chat_id = ? AND user_id = ?").get(c.id, uid) as any;
      const realUnread = (
        this.db
          .prepare("SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND ts > ? AND NOT (author_type = 'user' AND author_id = ?)")
          .get(c.id, mem?.last_read_ts ?? 0, uid) as any
      ).n;
      const markedUnread = !!mem?.marked_unread;
      const unread = markedUnread ? Math.max(1, realUnread) : realUnread;
      const unreadDot = markedUnread && realUnread === 0;
      const pinned = pins.has(c.id);
      return { ...this.chat(c.id), last: last ? rowToMessage(last) : null, unread, markedUnread, unreadDot, pinned };
    });
    return [...list.filter((c) => c.pinned), ...list.filter((c) => !c.pinned)];
  }
  /** Find or create the 1:1 chat between a user and an agent. */
  dmWith(uid: string, agentId: string): string {
    const r = this.db
      .prepare(
        `SELECT c.id FROM chats c WHERE c.kind = 'dm'
       AND EXISTS (SELECT 1 FROM chat_members WHERE chat_id = c.id AND member_type='user' AND member_id = ?)
       AND EXISTS (SELECT 1 FROM chat_members WHERE chat_id = c.id AND member_type='agent' AND member_id = ?)`,
      )
      .get(uid, agentId) as any;
    if (r) return r.id;
    const a = this.agent(agentId)!;
    return this.createChat("dm", a.name, uid, [
      { type: "user", id: uid },
      { type: "agent", id: agentId },
    ]);
  }
  /** The chat where two agents talk to each other about work from the chat `origin`. */
  agentsChat(a: string, b: string, origin = ""): string {
    const r = this.db
      .prepare(
        `SELECT c.id FROM chats c WHERE c.kind = 'agents' AND c.origin = ?
       AND (SELECT COUNT(*) FROM chat_members WHERE chat_id = c.id AND member_type = 'agent') = 2
       AND EXISTS (SELECT 1 FROM chat_members WHERE chat_id = c.id AND member_type='agent' AND member_id = ?)
       AND EXISTS (SELECT 1 FROM chat_members WHERE chat_id = c.id AND member_type='agent' AND member_id = ?)`,
      )
      .get(origin, a, b) as any;
    if (r) return r.id;
    const A = this.agent(a)!,
      B = this.agent(b)!;
    return this.createChat("agents", `${A.name} and ${B.name}`, "", [
      { type: "agent", id: a },
      { type: "agent", id: b },
    ], origin);
  }
  markRead(cid: string, uid: string): void {
    this.db
      .prepare("INSERT INTO chat_reads(chat_id, user_id, ts, marked_unread) VALUES(?,?,?,0) ON CONFLICT(chat_id, user_id) DO UPDATE SET ts = excluded.ts, marked_unread = 0")
      .run(cid, uid, now());
  }
  markUnread(cid: string, uid: string): void {
    this.db
      .prepare("INSERT INTO chat_reads(chat_id, user_id, ts, marked_unread) VALUES(?,?,0,1) ON CONFLICT(chat_id, user_id) DO UPDATE SET marked_unread = 1")
      .run(cid, uid);
  }
  pinChat(cid: string, uid: string): void {
    const already = this.db.prepare("SELECT 1 FROM chat_pins WHERE chat_id = ? AND user_id = ?").get(cid, uid);
    if (already) return;
    const count = (this.db.prepare("SELECT COUNT(*) AS n FROM chat_pins WHERE user_id = ?").get(uid) as any).n;
    if (count >= MAX_PINS) throw new Error(`You can pin up to ${MAX_PINS} chats`);
    this.db.prepare("INSERT INTO chat_pins(chat_id, user_id, ts) VALUES(?,?,?)").run(cid, uid, now());
  }
  unpinChat(cid: string, uid: string): void {
    this.db.prepare("DELETE FROM chat_pins WHERE chat_id = ? AND user_id = ?").run(cid, uid);
  }
  startersEnabled(): boolean {
    return getSetting(this.db, "starters_enabled") !== "0";
  }
  startersHidden(cid: string, uid: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM chat_starters_hidden WHERE chat_id = ? AND user_id = ?").get(cid, uid);
  }
  hideStarters(cid: string, uid: string): void {
    this.db.prepare("INSERT OR IGNORE INTO chat_starters_hidden(chat_id, user_id, ts) VALUES(?,?,?)").run(cid, uid, now());
  }
  userHasSentInChat(cid: string, uid: string): boolean {
    // a first task the workspace started for its owner does not count as the person writing; what they wrote on the setup page does
    return !!this.db
      .prepare(
        "SELECT 1 FROM messages WHERE chat_id = ? AND author_type = 'user' AND author_id = ? AND (json_extract(meta, '$.firstTask') IS NULL OR json_extract(meta, '$.setupId') IS NOT NULL) LIMIT 1",
      )
      .get(cid, uid);
  }
  userHasSentAnywhere(uid: string): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM messages WHERE author_type = 'user' AND author_id = ? AND json_extract(meta, '$.firstTask') IS NULL LIMIT 1")
      .get(uid);
  }

  // ---------------------------------------------------------------- messages
  messages(cid: string, before?: number, limit = 100): Message[] {
    const rows = this.db
      .prepare("SELECT * FROM messages WHERE chat_id = ? AND ts < ? ORDER BY ts DESC LIMIT ?")
      .all(cid, before ?? Number.MAX_SAFE_INTEGER, limit) as any[];
    return rows.reverse().map(rowToMessage);
  }
  messagesWithReactions(cid: string, viewerId: string, before?: number, limit = 100): Message[] {
    const list = this.messages(cid, before, limit);
    const byMsg = this.reactionsForMessages(
      list.map((m) => m.id),
      viewerId,
    );
    return list.map((m) => ({ ...m, reactions: byMsg.get(m.id) ?? [] }));
  }
  /** Load reactions for a page of messages in one query (no N+1). */
  reactionsForMessages(messageIds: string[], viewerId: string): Map<string, ReactionSummary[]> {
    const out = new Map<string, ReactionSummary[]>();
    if (!messageIds.length) return out;
    const placeholders = messageIds.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT r.message_id, r.emoji, r.user_id, u.name
         FROM reactions r
         JOIN users u ON u.id = r.user_id
         WHERE r.message_id IN (${placeholders})
         ORDER BY r.ts ASC`,
      )
      .all(...messageIds) as { message_id: string; emoji: string; user_id: string; name: string }[];
    const byMsg = new Map<string, Map<string, ReactionSummary>>();
    for (const r of rows) {
      let em = byMsg.get(r.message_id);
      if (!em) {
        em = new Map();
        byMsg.set(r.message_id, em);
      }
      let entry = em.get(r.emoji);
      if (!entry) {
        entry = { emoji: r.emoji, count: 0, mine: false, names: [] };
        em.set(r.emoji, entry);
      }
      entry.count++;
      if (r.user_id === viewerId) entry.mine = true;
      if (entry.names.length < 10) entry.names.push(r.name);
    }
    for (const [mid, em] of byMsg) out.set(mid, [...em.values()]);
    return out;
  }
  addReaction(messageId: string, userId: string, emoji: string): ReactionSummary[] {
    const m = this.message(messageId);
    if (!m) return [];
    this.db.prepare("INSERT OR IGNORE INTO reactions(message_id, user_id, emoji, ts) VALUES(?,?,?,?)").run(messageId, userId, emoji, now());
    const reactions = this.reactionsForMessages([messageId], userId).get(messageId) ?? [];
    this.bus.emitEvent({
      type: "reaction",
      chatId: m.chatId,
      messageId,
      emoji,
      userId,
      added: true,
      reactions: reactions.map(({ emoji: e, count, names }) => ({ emoji: e, count, names })),
    });
    return reactions;
  }
  removeReaction(messageId: string, userId: string, emoji: string): ReactionSummary[] {
    const m = this.message(messageId);
    if (!m) return [];
    this.db.prepare("DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?").run(messageId, userId, emoji);
    const reactions = this.reactionsForMessages([messageId], userId).get(messageId) ?? [];
    this.bus.emitEvent({
      type: "reaction",
      chatId: m.chatId,
      messageId,
      emoji,
      userId,
      added: false,
      reactions: reactions.map(({ emoji: e, count, names }) => ({ emoji: e, count, names })),
    });
    return reactions;
  }
  message(mid: string): Message | undefined {
    const r = this.db.prepare("SELECT * FROM messages WHERE id = ?").get(mid);
    return r ? rowToMessage(r) : undefined;
  }
  messagesAround(cid: string, mid: string, limit = 30): Message[] {
    const target = this.db.prepare("SELECT * FROM messages WHERE id = ? AND chat_id = ?").get(mid, cid) as any;
    if (!target) return [];
    const cap = Math.min(100, Math.max(1, limit));
    const beforeCount = Math.floor((cap - 1) / 2);
    const afterCount = cap - 1 - beforeCount;
    const before = (
      this.db.prepare("SELECT * FROM messages WHERE chat_id = ? AND ts < ? ORDER BY ts DESC LIMIT ?").all(cid, target.ts, beforeCount) as any[]
    ).reverse();
    const after = this.db.prepare("SELECT * FROM messages WHERE chat_id = ? AND ts > ? ORDER BY ts ASC LIMIT ?").all(cid, target.ts, afterCount) as any[];
    return [...before, target, ...after].map(rowToMessage);
  }
  /**
   * Multi-word, case-insensitive message search restricted to `chatIds`.
   * Caps the scanned window so a broad query cannot stall SQLite synchronously.
   */
  searchMessages(opts: {
    chatIds: string[];
    query: string;
    kinds?: Message["kind"][];
    fromTs?: number;
    toTs?: number;
    authors?: { type: "user" | "agent"; id: string }[];
    includeFiles?: boolean;
    excludeOwnerOnly?: boolean;
    limit?: number;
    scanCap?: number;
  }): Message[] {
    const terms = searchTerms(opts.query);
    if (!opts.chatIds.length || !terms.length) return [];
    const limit = Math.min(50, Math.max(1, opts.limit ?? 20));
    const scanCap = Math.min(20_000, Math.max(limit, opts.scanCap ?? 5000));

    const innerWhere: string[] = [`chat_id IN (${opts.chatIds.map(() => "?").join(",")})`];
    const innerArgs: any[] = [...opts.chatIds];
    if (opts.excludeOwnerOnly) {
      innerWhere.push("COALESCE(json_extract(meta, '$.ownerOnly'), 0) != 1");
    }
    if (opts.kinds?.length) {
      innerWhere.push(`kind IN (${opts.kinds.map(() => "?").join(",")})`);
      innerArgs.push(...opts.kinds);
    }
    if (opts.fromTs !== undefined) {
      innerWhere.push("ts >= ?");
      innerArgs.push(opts.fromTs);
    }
    if (opts.toTs !== undefined) {
      innerWhere.push("ts <= ?");
      innerArgs.push(opts.toTs);
    }
    if (opts.authors?.length) {
      innerWhere.push(`(${opts.authors.map(() => "(author_type = ? AND author_id = ?)").join(" OR ")})`);
      for (const a of opts.authors) innerArgs.push(a.type, a.id);
    }

    const outerWhere = opts.includeFiles
      ? terms.map(() => "(FOLD(m.body) LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM files f WHERE f.message_id = m.id AND FOLD(f.name) LIKE ? ESCAPE '\\'))")
      : terms.map(() => "FOLD(m.body) LIKE ? ESCAPE '\\'");
    const outerArgs = opts.includeFiles
      ? terms.flatMap((w) => {
          const pat = `%${escapeLike(w)}%`;
          return [pat, pat];
        })
      : terms.map((w) => `%${escapeLike(w)}%`);

    const sql = `SELECT * FROM (
        SELECT * FROM messages WHERE ${innerWhere.join(" AND ")} ORDER BY ts DESC LIMIT ?
      ) m WHERE ${outerWhere.join(" AND ")} ORDER BY m.ts DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...innerArgs, scanCap, ...outerArgs, limit) as any[];
    return rows.map(rowToMessage);
  }
  authorName(authorType: "user" | "agent" | "system", authorId: string, meta?: Record<string, any>): string {
    if (authorType === "agent") {
      const a = this.db.prepare("SELECT name FROM agents WHERE id = ?").get(authorId) as { name: string } | undefined;
      return a?.name ?? "Agent";
    }
    if (authorType === "user") {
      if (meta?.displayName) return String(meta.displayName);
      const u = this.db.prepare("SELECT name FROM users WHERE id = ?").get(authorId) as { name: string } | undefined;
      return u?.name ?? "Someone";
    }
    return "CircleChat";
  }
  buildReplyMeta(chatId: string, replyToId: string): ReplyMeta | undefined {
    const orig = this.message(replyToId);
    if (!orig || orig.chatId !== chatId || orig.kind !== "text") return undefined;
    const files: MessageFileMeta[] = Array.isArray(orig.meta?.files) ? orig.meta.files : [];
    const fallback = files.length ? files.map((f) => f.name).join(", ") : "";
    return {
      id: orig.id,
      authorType: orig.authorType,
      authorId: orig.authorId,
      authorName: this.authorName(orig.authorType, orig.authorId, orig.meta),
      excerpt: plainExcerpt(orig.body || fallback, 140),
    };
  }

  // ---------------------------------------------------------------- files
  insertFile(f: {
    id: string;
    chatId: string;
    messageId?: string;
    uploaderType: "user" | "agent";
    uploaderId: string;
    name: string;
    mime: string;
    size: number;
    width?: number;
    height?: number;
    sha256: string;
    createdAt?: number;
  }): FileRecord {
    const ts = f.createdAt ?? now();
    this.db
      .prepare(
        "INSERT INTO files(id, chat_id, message_id, uploader_type, uploader_id, name, mime, size, width, height, sha256, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(f.id, f.chatId, f.messageId ?? "", f.uploaderType, f.uploaderId, f.name, f.mime, f.size, f.width ?? null, f.height ?? null, f.sha256, ts);
    return this.file(f.id)!;
  }
  file(fid: string): FileRecord | undefined {
    const r = this.db.prepare("SELECT * FROM files WHERE id = ?").get(fid);
    return r ? rowToFile(r) : undefined;
  }
  filesForMessage(messageId: string): FileRecord[] {
    if (!messageId) return [];
    return (this.db.prepare("SELECT * FROM files WHERE message_id = ? ORDER BY created_at, rowid").all(messageId) as any[]).map(rowToFile);
  }
  /** Files sent in a chat, newest first, for an agent that is in it. */
  filesForAgent(agentId: string, chatId: string): FileRecord[] {
    if (!this.isMember(chatId, "agent", agentId)) return [];
    return (
      this.db
        .prepare("SELECT f.* FROM files f JOIN messages m ON m.id = f.message_id WHERE f.chat_id = ? ORDER BY m.ts DESC, f.rowid DESC LIMIT 500")
        .all(chatId) as any[]
    ).map(rowToFile);
  }
  /**
   * List shared files across chats the user is a member of (plus visible agents chats).
   * Admins get no extra access here; files from deleted or unattached messages are excluded.
   */
  listLibraryFiles(opts: {
    userId: string;
    chatId?: string;
    kind?: FileKind;
    type?: FileTypeBucket;
    from?: "user" | "agent";
    senderType?: "user" | "agent";
    senderId?: string;
    sinceTs?: number;
    q?: string;
    sort?: FileSortField;
    dir?: SortDir;
    beforeTs?: number;
    beforeSize?: number;
    beforeName?: string;
    beforeId?: string;
    limit?: number;
  }): {
    files: {
      id: string;
      name: string;
      size: number;
      mime: string;
      kind: FileKind;
      fileType: FileTypeBucket;
      width?: number;
      height?: number;
      chatId: string;
      chatName: string;
      chatKind: "group" | "dm" | "agents";
      messageId: string;
      ts: number;
      sender: {
        type: "user" | "agent";
        id: string;
        name: string;
        handle?: string;
        style?: string;
        colour?: string;
        avatarUrl?: string | null;
      };
    }[];
    nextCursor: string | null;
    chats: { id: string; name: string; kind: "group" | "dm" | "agents" }[];
    senders: {
      type: "user" | "agent";
      id: string;
      name: string;
      handle?: string;
      style?: string;
      colour?: string;
      avatarUrl?: string | null;
    }[];
  } {
    const limit = Math.min(60, Math.max(1, Math.floor(opts.limit ?? 40)));
    const sort: FileSortField = opts.sort ?? "modified";
    const dir: SortDir = opts.dir ?? (sort === "name" ? "asc" : "desc");
    const cmp = dir === "asc" ? ">" : "<";
    const orderDir = dir === "asc" ? "ASC" : "DESC";

    const memberCheck = CAN_READ;
    const where: string[] = ["f.message_id != ''", memberCheck];
    const args: any[] = [opts.userId];

    if (opts.chatId) {
      where.push("f.chat_id = ?");
      args.push(opts.chatId);
    }
    const imgCond = "f.mime IN ('image/png','image/jpeg','image/gif','image/webp')";
    const docCond =
      `(NOT (${imgCond}) AND (f.mime IN ('application/pdf','text/plain','text/csv','application/json')` +
      ` OR LOWER(f.name) LIKE '%.pdf' OR LOWER(f.name) LIKE '%.txt' OR LOWER(f.name) LIKE '%.md'` +
      ` OR LOWER(f.name) LIKE '%.markdown' OR LOWER(f.name) LIKE '%.log' OR LOWER(f.name) LIKE '%.csv'` +
      ` OR LOWER(f.name) LIKE '%.tsv' OR LOWER(f.name) LIKE '%.json' OR LOWER(f.name) LIKE '%.xml'` +
      ` OR LOWER(f.name) LIKE '%.yaml' OR LOWER(f.name) LIKE '%.yml' OR LOWER(f.name) LIKE '%.doc'` +
      ` OR LOWER(f.name) LIKE '%.docx' OR LOWER(f.name) LIKE '%.xls' OR LOWER(f.name) LIKE '%.xlsx'` +
      ` OR LOWER(f.name) LIKE '%.ppt' OR LOWER(f.name) LIKE '%.pptx' OR LOWER(f.name) LIKE '%.rtf'` +
      ` OR LOWER(f.name) LIKE '%.odt' OR LOWER(f.name) LIKE '%.ods' OR LOWER(f.name) LIKE '%.odp'))`;
    if (opts.kind === "image") where.push(imgCond);
    else if (opts.kind === "document") where.push(docCond);
    else if (opts.kind === "other") where.push(`NOT (${imgCond}) AND NOT (${docCond})`);

    const pdfCond = `(NOT (${imgCond}) AND (f.mime = 'application/pdf' OR LOWER(f.name) LIKE '%.pdf'))`;
    const sheetCond =
      `(NOT (${imgCond}) AND NOT (${pdfCond}) AND (f.mime = 'text/csv'` +
      ` OR LOWER(f.name) LIKE '%.csv' OR LOWER(f.name) LIKE '%.tsv' OR LOWER(f.name) LIKE '%.xls'` +
      ` OR LOWER(f.name) LIKE '%.xlsx' OR LOWER(f.name) LIKE '%.ods' OR LOWER(f.name) LIKE '%.numbers'))`;
    const archiveCond =
      `(NOT (${imgCond}) AND NOT (${pdfCond}) AND NOT (${sheetCond}) AND (f.mime = 'application/zip'` +
      ` OR LOWER(f.name) LIKE '%.zip' OR LOWER(f.name) LIKE '%.tar' OR LOWER(f.name) LIKE '%.gz'` +
      ` OR LOWER(f.name) LIKE '%.tgz' OR LOWER(f.name) LIKE '%.7z' OR LOWER(f.name) LIKE '%.rar'` +
      ` OR LOWER(f.name) LIKE '%.bz2' OR LOWER(f.name) LIKE '%.xz'))`;
    const docBucketCond =
      `(NOT (${imgCond}) AND NOT (${pdfCond}) AND NOT (${sheetCond}) AND NOT (${archiveCond}) AND (f.mime IN ('text/plain','application/json')` +
      ` OR LOWER(f.name) LIKE '%.txt' OR LOWER(f.name) LIKE '%.md' OR LOWER(f.name) LIKE '%.markdown'` +
      ` OR LOWER(f.name) LIKE '%.log' OR LOWER(f.name) LIKE '%.json' OR LOWER(f.name) LIKE '%.xml'` +
      ` OR LOWER(f.name) LIKE '%.yaml' OR LOWER(f.name) LIKE '%.yml' OR LOWER(f.name) LIKE '%.doc'` +
      ` OR LOWER(f.name) LIKE '%.docx' OR LOWER(f.name) LIKE '%.ppt' OR LOWER(f.name) LIKE '%.pptx'` +
      ` OR LOWER(f.name) LIKE '%.rtf' OR LOWER(f.name) LIKE '%.odt' OR LOWER(f.name) LIKE '%.odp'` +
      ` OR LOWER(f.name) LIKE '%.pages' OR LOWER(f.name) LIKE '%.key'))`;
    if (opts.type === "image") where.push(imgCond);
    else if (opts.type === "pdf") where.push(pdfCond);
    else if (opts.type === "spreadsheet") where.push(sheetCond);
    else if (opts.type === "archive") where.push(archiveCond);
    else if (opts.type === "document") where.push(docBucketCond);
    else if (opts.type === "other") {
      where.push(`NOT (${imgCond}) AND NOT (${pdfCond}) AND NOT (${sheetCond}) AND NOT (${archiveCond}) AND NOT (${docBucketCond})`);
    }

    if (opts.from) {
      where.push("f.uploader_type = ?");
      args.push(opts.from);
    }
    if (opts.senderType && opts.senderId) {
      where.push("f.uploader_type = ? AND f.uploader_id = ?");
      args.push(opts.senderType, opts.senderId);
    }
    if (opts.sinceTs !== undefined) {
      where.push("m.ts >= ?");
      args.push(opts.sinceTs);
    }
    if (opts.q) {
      for (const term of searchTerms(opts.q)) {
        where.push("FOLD(f.name) LIKE ? ESCAPE '\\'");
        args.push(`%${escapeLike(term)}%`);
      }
    }
    if (sort === "modified" && opts.beforeTs !== undefined) {
      if (opts.beforeId) {
        where.push(`(m.ts ${cmp} ? OR (m.ts = ? AND f.id ${cmp} ?))`);
        args.push(opts.beforeTs, opts.beforeTs, opts.beforeId);
      } else {
        where.push(`m.ts ${cmp} ?`);
        args.push(opts.beforeTs);
      }
    } else if (sort === "size" && opts.beforeSize !== undefined && opts.beforeId) {
      where.push(`(f.size ${cmp} ? OR (f.size = ? AND f.id ${cmp} ?))`);
      args.push(opts.beforeSize, opts.beforeSize, opts.beforeId);
    } else if (sort === "name" && opts.beforeName !== undefined && opts.beforeId) {
      where.push(`(LOWER(f.name) ${cmp} ? OR (LOWER(f.name) = ? AND f.id ${cmp} ?))`);
      args.push(opts.beforeName, opts.beforeName, opts.beforeId);
    }

    const orderBy =
      sort === "name"
        ? `LOWER(f.name) ${orderDir}, f.id ${orderDir}`
        : sort === "size"
          ? `f.size ${orderDir}, f.id ${orderDir}`
          : `m.ts ${orderDir}, f.id ${orderDir}`;

    const sql = `
      SELECT
        f.id, f.chat_id, f.message_id, f.uploader_type, f.uploader_id,
        f.name, LOWER(f.name) AS sort_name, f.mime, f.size, f.width, f.height, f.created_at,
        m.ts AS msg_ts,
        c.name AS chat_name, c.kind AS chat_kind,
        (SELECT a2.name FROM chat_members cm2 JOIN agents a2 ON a2.id = cm2.member_id WHERE cm2.chat_id = c.id AND cm2.member_type = 'agent' LIMIT 1) AS dm_agent_name,
        u.name AS user_name,
        a.name AS agent_name, a.handle AS agent_handle, a.style AS agent_style, a.colour AS agent_colour, a.avatar AS agent_avatar
      FROM files f
      JOIN messages m ON m.id = f.message_id
      JOIN chats c ON c.id = f.chat_id
      LEFT JOIN users u ON f.uploader_type = 'user' AND u.id = f.uploader_id
      LEFT JOIN agents a ON f.uploader_type = 'agent' AND a.id = f.uploader_id
      WHERE ${where.join(" AND ")}
      ORDER BY ${orderBy}
      LIMIT ?
    `;
    const rows = this.db.prepare(sql).all(...args, limit + 1) as any[];
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const files = page.map((r) => {
      const av = r.uploader_type === "agent" ? parseAvatarField(r.agent_avatar) : null;
      return {
        id: r.id as string,
        name: r.name as string,
        size: Number(r.size),
        mime: r.mime as string,
        kind: classifyFileKind(r.mime, r.name),
        fileType: classifyFileType(r.mime, r.name),
        ...(r.width && r.height ? { width: Number(r.width), height: Number(r.height) } : {}),
        chatId: r.chat_id as string,
        chatName: r.chat_kind === "dm" && r.dm_agent_name ? String(r.dm_agent_name) : String(r.chat_name),
        chatKind: r.chat_kind as "group" | "dm" | "agents",
        messageId: r.message_id as string,
        ts: Number(r.msg_ts),
        sender:
          r.uploader_type === "agent"
            ? {
                type: "agent" as const,
                id: r.uploader_id as string,
                name: r.agent_name ? String(r.agent_name) : "Agent",
                handle: r.agent_handle ? String(r.agent_handle) : undefined,
                style: r.agent_style ? String(r.agent_style) : "classic",
                colour: r.agent_colour ? String(r.agent_colour) : "coral",
                avatarUrl: av ? `/api/agents/${r.uploader_id}/avatar?v=${av.version}` : null,
              }
            : {
                type: "user" as const,
                id: r.uploader_id as string,
                name: r.user_name ? String(r.user_name) : "Someone",
              },
      };
    });

    const chatRows = this.db
      .prepare(
        `
        SELECT
          c.id, c.name, c.kind,
          (SELECT a2.name FROM chat_members cm2 JOIN agents a2 ON a2.id = cm2.member_id WHERE cm2.chat_id = c.id AND cm2.member_type = 'agent' LIMIT 1) AS dm_agent_name,
          MAX(m.ts) AS last_ts
        FROM files f
        JOIN messages m ON m.id = f.message_id
        JOIN chats c ON c.id = f.chat_id
        WHERE f.message_id != '' AND ${memberCheck}
        GROUP BY c.id
        ORDER BY last_ts DESC, c.id ASC
      `,
      )
      .all(opts.userId) as any[];
    const chats = chatRows.map((r) => ({
      id: r.id as string,
      name: r.kind === "dm" && r.dm_agent_name ? String(r.dm_agent_name) : String(r.name),
      kind: r.kind as "group" | "dm" | "agents",
    }));

    const senderRows = this.db
      .prepare(
        `
        SELECT DISTINCT
          f.uploader_type, f.uploader_id,
          u.name AS user_name,
          a.name AS agent_name, a.handle AS agent_handle, a.style AS agent_style, a.colour AS agent_colour, a.avatar AS agent_avatar
        FROM files f
        JOIN messages m ON m.id = f.message_id
        JOIN chats c ON c.id = f.chat_id
        LEFT JOIN users u ON f.uploader_type = 'user' AND u.id = f.uploader_id
        LEFT JOIN agents a ON f.uploader_type = 'agent' AND a.id = f.uploader_id
        WHERE f.message_id != '' AND ${memberCheck}
        ORDER BY f.uploader_type DESC, LOWER(COALESCE(u.name, a.name, '')) ASC, f.uploader_id ASC
      `,
      )
      .all(opts.userId) as any[];
    const senders = senderRows.map((r) => {
      const av = r.uploader_type === "agent" ? parseAvatarField(r.agent_avatar) : null;
      return r.uploader_type === "agent"
        ? {
            type: "agent" as const,
            id: r.uploader_id as string,
            name: r.agent_name ? String(r.agent_name) : "Agent",
            handle: r.agent_handle ? String(r.agent_handle) : undefined,
            style: r.agent_style ? String(r.agent_style) : "classic",
            colour: r.agent_colour ? String(r.agent_colour) : "coral",
            avatarUrl: av ? `/api/agents/${r.uploader_id}/avatar?v=${av.version}` : null,
          }
        : {
            type: "user" as const,
            id: r.uploader_id as string,
            name: r.user_name ? String(r.user_name) : "Someone",
          };
    });

    const last = files[files.length - 1];
    const lastRow = page[page.length - 1];
    let nextCursor: string | null = null;
    if (hasMore && last && lastRow) {
      if (sort === "name") nextCursor = `${last.id}:${Buffer.from(String(lastRow.sort_name ?? ""), "utf8").toString("base64url")}`;
      else if (sort === "size") nextCursor = `${last.size}:${last.id}`;
      else nextCursor = `${last.ts}:${last.id}`;
    }
    return { files, nextCursor, chats, senders };
  }
  /** Validate that every file id belongs to this user in this chat and has not been attached yet. */
  validatePendingUserFiles(fileIds: unknown, chatId: string, userId: string): FileRecord[] {
    if (!Array.isArray(fileIds)) throw new Error("files must be a list of file ids");
    if (fileIds.length > MAX_FILES_PER_MESSAGE) throw new Error(`You can attach up to ${MAX_FILES_PER_MESSAGE} files per message`);
    const seen = new Set<string>();
    const out: FileRecord[] = [];
    for (const raw of fileIds) {
      if (typeof raw !== "string" || !raw.trim()) throw new Error("each file id must be a string");
      if (seen.has(raw)) throw new Error("duplicate file id");
      seen.add(raw);
      const f = this.file(raw);
      if (!f || f.chatId !== chatId || f.uploaderType !== "user" || f.uploaderId !== userId || f.messageId !== "") {
        throw new Error("one or more files could not be attached");
      }
      out.push(f);
    }
    return out;
  }
  markFilesAttached(fileIds: string[], messageId: string): void {
    const stmt = this.db.prepare("UPDATE files SET message_id = ? WHERE id = ? AND message_id = ''");
    for (const fid of fileIds) stmt.run(messageId, fid);
  }
  /** Delete a chat along with all of its files on disk. */
  deleteChat(chatId: string, dataDir: string): void {
    const rows = this.db.prepare("SELECT id FROM files WHERE chat_id = ?").all(chatId) as { id: string }[];
    this.db.prepare("DELETE FROM chats WHERE id = ?").run(chatId);
    for (const r of rows) removeFileOnDisk(dataDir, r.id);
  }
  /** Remove uploaded files that were never attached to a message within maxAgeMs (default 24h). */
  cleanupOrphanFiles(dataDir: string, maxAgeMs = ORPHAN_FILE_TTL_MS): number {
    const cutoff = now() - maxAgeMs;
    const rows = this.db.prepare("SELECT id FROM files WHERE message_id = '' AND created_at < ?").all(cutoff) as { id: string }[];
    if (!rows.length) return 0;
    const del = this.db.prepare("DELETE FROM files WHERE id = ? AND message_id = ''");
    for (const r of rows) {
      del.run(r.id);
      removeFileOnDisk(dataDir, r.id);
    }
    return rows.length;
  }
  insertMessage(m: Omit<Message, "id" | "ts"> & { ts?: number }): Message {
    const msg: Message = { id: id("m_"), ts: m.ts ?? now(), ...m } as Message;
    // keep timestamps strictly increasing per chat so ordering is stable
    const last = this.db.prepare("SELECT MAX(ts) AS t FROM messages WHERE chat_id = ?").get(msg.chatId) as any;
    if (last?.t && msg.ts <= last.t) msg.ts = last.t + 1;
    this.db
      .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?,?,?,?,?)")
      .run(msg.id, msg.chatId, msg.authorType, msg.authorId, msg.kind, msg.body, JSON.stringify(msg.meta ?? {}), msg.ts);
    this.bus.emitEvent({ type: "message", chatId: msg.chatId, message: msg });
    return msg;
  }
  updateMessageMeta(mid: string, patch: Record<string, any>): void {
    const m = this.message(mid);
    if (!m) return;
    const meta = { ...m.meta, ...patch };
    this.db.prepare("UPDATE messages SET meta = ? WHERE id = ?").run(JSON.stringify(meta), mid);
    this.bus.emitEvent({ type: "message_updated", chatId: m.chatId, message: { ...m, meta } });
  }

  /**
   * Post a message and route it. Rules (no idle chatter, ever):
   *  - in a DM with an agent, every human message goes to that agent
   *  - in a group, @mentioned agents get it; without a mention one agent does (see oneAgentFor)
   *  - an agent @mentioning another agent is a hand-off: hop + 1, capped at MAX_HOPS per goal
   */
  post(input: {
    chatId: string;
    authorType: "user" | "agent" | "system";
    authorId: string;
    body: string;
    kind?: Message["kind"];
    meta?: Record<string, any>;
    hop?: number;
    goalId?: string;
    attachFileIds?: string[];
    /** An agent that hears of this message in another way: an @mention does not wake it a second time. */
    skipAgent?: string;
  }): Message {
    const msg = this.insertMessage({
      chatId: input.chatId,
      authorType: input.authorType,
      authorId: input.authorId,
      kind: input.kind ?? "text",
      body: input.body,
      meta: input.meta ?? {},
    });
    if (input.attachFileIds?.length) this.markFilesAttached(input.attachFileIds, msg.id);
    if (input.authorType === "system" || (input.kind && input.kind !== "text")) return msg;
    const chat = this.chat(input.chatId);
    if (!chat) return msg;
    const agentsHere = this.chatAgents(input.chatId);
    const targets = new Set<string>();
    if (chat.kind === "dm" && input.authorType === "user") for (const a of agentsHere) targets.add(a.id);
    // a group with just one agent: that agent answers every message from a person, no @ needed
    if (chat.kind === "group" && input.authorType === "user" && agentsHere.length === 1) targets.add(agentsHere[0].id);
    const replyTo = input.meta?.replyTo as ReplyMeta | undefined;
    const named = mentions(input.body);
    // @all (or @everyone, @agents, @here) from a person: every agent in the chat answers.
    // Agents can't use it, so they can't start a pile-on.
    if (input.authorType === "user" && chat.kind !== "dm" && named.some((h) => MENTION_ALL.has(h))) for (const a of agentsHere) targets.add(a.id);
    for (const h of named) {
      const a = agentsHere.find((x) => x.handle === h);
      if (a && !(input.authorType === "agent" && a.id === input.authorId)) targets.add(a.id);
    }
    if (input.skipAgent) targets.delete(input.skipAgent);
    // A person's reply to an agent's message goes to that agent, unless they @mentioned someone else.
    if (!targets.size && !named.length && input.authorType === "user" && replyTo?.authorType === "agent") {
      const a = agentsHere.find((x) => x.id === replyTo.authorId);
      if (a) targets.add(a.id);
    }
    // A group with several agents and no @: one agent answers.
    // A message that @mentions only people (or anyone who isn't an agent here) is for them, not an agent.
    if (!targets.size && !named.length && chat.kind === "group" && input.authorType === "user" && agentsHere.length > 1) {
      const a = this.oneAgentFor(msg, agentsHere);
      if (a) targets.add(a.id);
    }
    const hop = input.authorType === "agent" ? (input.hop ?? 0) + 1 : 0;
    const goalId = input.goalId || (input.authorType === "user" ? msg.id : "");
    // "I asked @bram to check it", after the hand-off to Bram in the same turn: he has the work already
    if (input.authorType === "agent") for (const t of targets) if (this.handedOver(input.chatId, input.authorId, t, hop, goalId)) targets.delete(t);
    const deliveryText = replyTo ? `In reply to ${replyTo.authorName}: "${replyTo.excerpt}"\n${input.body}` : input.body;
    for (const t of targets)
      this.deliver({
        agentId: t,
        chatId: input.chatId,
        fromType: input.authorType,
        fromId: input.authorId,
        text: deliveryText,
        hop,
        goalId: goalId || msg.id,
        sourceMessageId: msg.id,
      });
    return msg;
  }

  private handedOver(chatId: string, from: string, to: string, hop: number, goalId: string): boolean {
    return !!this.db
      .prepare(
        "SELECT 1 FROM deliveries d JOIN messages m ON m.id = d.source_message_id AND m.kind = 'handoff' WHERE d.chat_id = ? AND d.from_type = 'agent' AND d.from_id = ? AND d.agent_id = ? AND d.hop = ? AND d.goal_id = ?",
      )
      .get(chatId, from, to, hop, goalId);
  }

  /**
   * Who answers a group message that names nobody: the agent that spoke last carries on, unless it
   * can't answer now. Then, or when no agent has spoken yet, the readiest one.
   */
  private oneAgentFor(msg: Message, agentsHere: Agent[]): Agent | undefined {
    const last = this.lastAuthor(msg.chatId);
    const speaker = this.lastSpeaker(msg.chatId, agentsHere);
    if (speaker && this.readiness(speaker) < CANT_ANSWER) return speaker;
    // people who talk in a mirrored Slack or Telegram chat don't start an agent until one was called there
    if (!last && msg.authorId.includes(":")) return undefined;
    return this.readiest(agentsHere) ?? speaker ?? agentsHere[0];
  }
  private lastAuthor(chatId: string): string | undefined {
    const r = this.db.prepare("SELECT author_id FROM messages WHERE chat_id = ? AND author_type = 'agent' AND kind = 'text' ORDER BY ts DESC LIMIT 1").get(chatId) as { author_id: string } | undefined;
    return r?.author_id;
  }
  lastSpeaker(chatId: string, agentsHere: Agent[]): Agent | undefined {
    const last = this.lastAuthor(chatId);
    return agentsHere.find((a) => a.id === last);
  }
  private readiest(agents: Agent[], below = CANT_ANSWER): Agent | undefined {
    return agents
      .map((a) => ({ a, n: this.readiness(a) }))
      .filter((x) => x.n < below)
      .sort((x, y) => x.n - y.n)[0]?.a;
  }

  /**
   * The agent could not start, so nothing ran: give a message that named nobody to another agent in
   * the chat. The delivery itself moves, so only one agent can ever answer it.
   */
  handOver(d: Delivery, below = CANT_ANSWER): Agent | undefined {
    const src = d.sourceMessageId ? this.message(d.sourceMessageId) : undefined;
    if (d.fromType !== "user" || !src || this.chat(d.chatId)?.kind !== "group") return undefined;
    if (mentions(src.body).length || src.meta?.replyTo?.authorType === "agent") return undefined;
    const to = this.readiest(this.chatAgents(d.chatId).filter((a) => a.id !== d.agentId), below);
    if (!to) return undefined;
    const r = this.db.prepare("UPDATE deliveries SET agent_id = ?, error = '', updated_at = ? WHERE id = ? AND agent_id = ? AND state = 'queued'").run(to.id, now(), d.id, d.agentId);
    return Number(r.changes) === 1 ? to : undefined;
  }
  /** Tell the listeners about a delivery that waits in the queue. */
  announce(did: string): void {
    const delivery = this.delivery(did)!;
    this.bus.emitEvent({ type: "delivery", delivery });
    for (const fn of this.deliveryListeners) fn(delivery);
  }

  deliver(d: {
    agentId: string;
    chatId: string;
    fromType: Delivery["fromType"];
    fromId: string;
    text: string;
    hop: number;
    goalId: string;
    idem?: string;
    sourceMessageId?: string;
  }): Delivery | null {
    if (d.hop > MAX_HOPS) {
      const guardian = this.agents().find((a) => a.roleTitle.toLowerCase() === "guardian");
      this.insertMessage({
        chatId: this.chat(d.chatId)?.origin || d.chatId, // where people look, not in a chat between agents
        authorType: guardian ? "agent" : "system",
        authorId: guardian?.id ?? "",
        kind: "system",
        body: `Stopped a hand-off chain after ${MAX_HOPS} hops. Someone needs to decide what happens next.`,
        meta: { reason: "hop_limit", goalId: d.goalId },
      });
      return null;
    }
    const did = id("d_");
    try {
      this.db
        .prepare(
          "INSERT INTO deliveries(id, agent_id, chat_id, from_type, from_id, text, hop, goal_id, source_message_id, state, idem, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?, 'queued', ?, ?, ?)",
        )
        .run(did, d.agentId, d.chatId, d.fromType, d.fromId, d.text, d.hop, d.goalId, d.sourceMessageId ?? "", d.idem ?? null, now(), now());
    } catch (e) {
      if (String((e as Error).message).includes("UNIQUE")) return null; // idempotent re-delivery
      throw e;
    }
    this.announce(did);
    return this.delivery(did)!;
  }
  delivery(did: string): Delivery | undefined {
    const r = this.db.prepare("SELECT * FROM deliveries WHERE id = ?").get(did);
    return r ? rowToDelivery(r) : undefined;
  }
  setDeliveryState(did: string, state: Delivery["state"], error = ""): void {
    this.db.prepare("UPDATE deliveries SET state = ?, error = ?, updated_at = ? WHERE id = ?").run(state, error, now(), did);
    const d = this.delivery(did);
    if (d) this.bus.emitEvent({ type: "delivery", delivery: d });
  }
  queued(agentId: string): Delivery[] {
    return (this.db.prepare("SELECT * FROM deliveries WHERE agent_id = ? AND state = 'queued' ORDER BY created_at").all(agentId) as any[]).map(rowToDelivery);
  }

  // ---------------------------------------------------------------- approvals
  createApproval(a: { agentId: string; chatId: string; source: "acp" | "gateway"; title: string; detail: any; options: any[]; ttlMs?: number }): any {
    const aid = id("ap_");
    const ttl = a.ttlMs ?? Number(getSetting(this.db, "approval_ttl_ms") ?? 24 * 3600 * 1000);
    this.db
      .prepare(
        "INSERT INTO approvals(id, agent_id, chat_id, source, title, detail, options, state, created_at, expires_at) VALUES(?,?,?,?,?,?,?, 'pending', ?, ?)",
      )
      .run(aid, a.agentId, a.chatId, a.source, a.title, JSON.stringify(a.detail ?? {}), JSON.stringify(a.options ?? []), now(), now() + ttl);
    const ap = this.approval(aid);
    this.bus.emitEvent({ type: "approval", approval: ap });
    return ap;
  }
  approval(aid: string): any {
    const r = this.db.prepare("SELECT * FROM approvals WHERE id = ?").get(aid) as any;
    if (!r) return undefined;
    return {
      id: r.id,
      agentId: r.agent_id,
      chatId: r.chat_id,
      source: r.source,
      title: r.title,
      detail: json(r.detail, {}),
      options: json(r.options, []),
      state: r.state,
      decision: r.decision,
      decidedBy: r.decided_by,
      reason: r.reason,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
    };
  }
  approvals(state?: string): any[] {
    const rows = state
      ? this.db.prepare("SELECT id FROM approvals WHERE state = ? ORDER BY created_at DESC").all(state)
      : this.db.prepare("SELECT id FROM approvals ORDER BY created_at DESC LIMIT 200").all();
    return (rows as any[]).map((r) => this.approval(r.id));
  }
  decideApproval(aid: string, state: "approved" | "denied" | "expired" | "cancelled", decision: string, by: string, reason = ""): any {
    const res = this.db
      .prepare("UPDATE approvals SET state = ?, decision = ?, decided_by = ?, reason = ? WHERE id = ? AND state = 'pending'")
      .run(state, decision, by, reason, aid);
    const ap = this.approval(aid);
    if (res.changes) {
      // the card in the chat says how it ended, also when nobody answered it
      const card = this.db.prepare("SELECT id FROM messages WHERE kind = 'approval' AND json_extract(meta, '$.approvalId') = ?").get(aid) as any;
      if (card) this.updateMessageMeta(card.id, { state, decidedBy: by, decision, reason });
      this.bus.emitEvent({ type: "approval", approval: ap });
    }
    return ap;
  }
  /** On boot: nobody waits for the answer to these cards any more, so a yes could do nothing. */
  closeOldApprovals(): void {
    for (const ap of this.approvals("pending")) this.decideApproval(ap.id, "cancelled", "", "system", "CircleChat was restarted");
  }

  // ---------------------------------------------------------------- memory
  memoryPaused(): boolean {
    return getSetting(this.db, "memory_paused") === "1";
  }
  remember(m: { scope: "team" | "chat" | "agent"; scopeId: string; text: string; source: string; byType: "user" | "agent"; byId: string }): any {
    if (this.memoryPaused()) throw new Error("Memory is paused by an admin");
    if (looksSecret(m.text)) throw new Error("That looks like a password or key. It was not saved. Use the vault instead.");
    const mid = id("mem_");
    this.db
      .prepare("INSERT INTO memories(id, scope, scope_id, text, source, by_type, by_id, created_at) VALUES(?,?,?,?,?,?,?,?)")
      .run(mid, m.scope, m.scopeId, m.text.slice(0, 2000), m.source, m.byType, m.byId, now());
    const mem = this.memory(mid);
    this.bus.emitEvent({ type: "memory", memory: mem });
    return mem;
  }
  memory(mid: string): any {
    const r = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(mid) as any;
    return (
      r && {
        id: r.id,
        scope: r.scope,
        scopeId: r.scope_id,
        text: r.text,
        source: r.source,
        byType: r.by_type,
        byId: r.by_id,
        createdAt: r.created_at,
        forgottenAt: r.forgotten_at,
        forgottenBy: r.forgotten_by,
      }
    );
  }
  /** What an agent may see while working in a chat: team + that chat + its own notes. */
  memoriesFor(agentId: string, chatId: string, includeForgotten = false): any[] {
    const rows = this.db
      .prepare(
        `SELECT id FROM memories WHERE (scope = 'team' OR (scope = 'chat' AND scope_id = ?) OR (scope = 'agent' AND scope_id = ?)) ${includeForgotten ? "" : "AND forgotten_at IS NULL"} ORDER BY created_at DESC LIMIT 200`,
      )
      .all(chatId, agentId) as any[];
    return rows.map((r) => this.memory(r.id));
  }
  forget(mid: string, by: string): void {
    this.db.prepare("UPDATE memories SET forgotten_at = ?, forgotten_by = ? WHERE id = ?").run(now(), by, mid);
    this.bus.emitEvent({ type: "memory", memory: this.memory(mid) });
  }
  restore(mid: string): void {
    this.db.prepare("UPDATE memories SET forgotten_at = NULL, forgotten_by = NULL WHERE id = ?").run(mid);
    this.bus.emitEvent({ type: "memory", memory: this.memory(mid) });
  }

  // ---------------------------------------------------------------- tasks
  createTask(t: {
    chatId: string;
    title: string;
    assigneeType?: string;
    assigneeId?: string;
    status?: string;
    planId?: string;
    description?: string;
    priority?: string;
    createdBy: string;
  }): any {
    const priority = t.priority ?? "";
    if (!isValidPriority(priority)) throw new Error("priority must be low, medium, high or urgent");
    const description = typeof t.description === "string" ? t.description.slice(0, 10_000) : "";
    const tid = id("t_");
    this.db
      .prepare(
        "INSERT INTO tasks(id, chat_id, title, assignee_type, assignee_id, status, plan_id, description, priority, created_by, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        tid,
        t.chatId,
        t.title.slice(0, 500),
        t.assigneeType ?? "",
        t.assigneeId ?? "",
        t.status ?? "todo",
        t.planId ?? "",
        description,
        priority,
        t.createdBy,
        now(),
        now(),
      );
    const task = this.task(tid);
    this.bus.emitEvent({ type: "task", chatId: t.chatId, task });
    return task;
  }
  task(tid: string): any {
    const r = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(tid) as any;
    if (!r) return undefined;
    const commentCount = (this.db.prepare("SELECT COUNT(*) AS n FROM task_comments WHERE task_id = ?").get(r.id) as any).n;
    return {
      id: r.id,
      chatId: r.chat_id,
      title: r.title,
      description: r.description ?? "",
      priority: (r.priority ?? "") as TaskPriority,
      assigneeType: r.assignee_type,
      assigneeId: r.assignee_id,
      status: r.status,
      planId: r.plan_id,
      createdBy: r.created_by,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      commentCount,
    };
  }
  tasks(chatId?: string): any[] {
    const rows = chatId
      ? this.db.prepare("SELECT id FROM tasks WHERE chat_id = ? ORDER BY created_at, rowid").all(chatId)
      : this.db.prepare("SELECT id FROM tasks ORDER BY created_at, rowid").all();
    return (rows as any[]).map((r) => this.task(r.id));
  }
  updateTask(tid: string, patch: { status?: string; title?: string; assigneeType?: string; assigneeId?: string; description?: string; priority?: string }): any {
    const t = this.task(tid);
    if (!t) throw new Error("no such task");
    if (patch.status !== undefined && !(TASK_STATUSES as readonly string[]).includes(patch.status)) throw new Error("bad status");
    if (patch.priority !== undefined && !isValidPriority(patch.priority)) throw new Error("priority must be low, medium, high or urgent");
    const nextTitle = typeof patch.title === "string" && patch.title.trim() ? patch.title.trim().slice(0, 500) : t.title;
    const nextDesc = patch.description !== undefined ? String(patch.description).slice(0, 10_000) : t.description;
    const nextPriority = patch.priority !== undefined ? patch.priority : t.priority;
    this.db
      .prepare("UPDATE tasks SET status = ?, title = ?, assignee_type = ?, assignee_id = ?, description = ?, priority = ?, updated_at = ? WHERE id = ?")
      .run(
        patch.status ?? t.status,
        nextTitle,
        patch.assigneeType ?? t.assigneeType,
        patch.assigneeId ?? t.assigneeId,
        nextDesc,
        nextPriority,
        now(),
        tid,
      );
    const task = this.task(tid);
    this.bus.emitEvent({ type: "task", chatId: task.chatId, task });
    if (t.planId) this.refreshPlanCard(t.planId);
    return task;
  }
  deleteTask(tid: string): void {
    const t = this.task(tid);
    if (!t) throw new Error("no such task");
    this.db.prepare("DELETE FROM tasks WHERE id = ?").run(tid);
    this.bus.emitEvent({ type: "task_deleted", chatId: t.chatId, taskId: tid });
    if (t.planId) this.refreshPlanCard(t.planId);
  }
  taskComment(cid: string): any {
    const r = this.db.prepare("SELECT * FROM task_comments WHERE id = ?").get(cid) as any;
    return (
      r && {
        id: r.id,
        taskId: r.task_id,
        authorType: r.author_type as "user" | "agent",
        authorId: r.author_id,
        body: r.body,
        ts: r.ts,
      }
    );
  }
  taskComments(taskId: string): any[] {
    const rows = this.db.prepare("SELECT * FROM task_comments WHERE task_id = ? ORDER BY ts ASC, rowid ASC").all(taskId) as any[];
    return rows.map((r) => ({
      id: r.id,
      taskId: r.task_id,
      authorType: r.author_type as "user" | "agent",
      authorId: r.author_id,
      body: r.body,
      ts: r.ts,
    }));
  }
  addTaskComment(input: { taskId: string; authorType: "user" | "agent"; authorId: string; body: string }): any {
    const t = this.task(input.taskId);
    if (!t) throw new Error("no such task");
    const body = String(input.body ?? "").trim().slice(0, 4000);
    if (!body) throw new Error("comment is required");
    const cid = id("tc_");
    let ts = now();
    const last = this.db.prepare("SELECT MAX(ts) AS t FROM task_comments WHERE task_id = ?").get(t.id) as any;
    if (last?.t && ts <= last.t) ts = last.t + 1;
    this.db
      .prepare("INSERT INTO task_comments(id, task_id, author_type, author_id, body, ts) VALUES(?,?,?,?,?,?)")
      .run(cid, t.id, input.authorType, input.authorId, body, ts);
    const comment = this.taskComment(cid);
    const updated = this.task(t.id);
    this.bus.emitEvent({ type: "task_comment", chatId: t.chatId, taskId: t.id, comment });
    this.bus.emitEvent({ type: "task", chatId: t.chatId, task: updated });
    if (t.planId) this.refreshPlanCard(t.planId);
    // Wake the assigned agent only when a person @mentions them on their task.
    if (input.authorType === "user" && t.assigneeType === "agent" && t.assigneeId) {
      const ag = this.agent(t.assigneeId);
      if (ag && this.isMember(t.chatId, "agent", ag.id) && mentions(body).includes(ag.handle)) {
        this.deliver({
          agentId: ag.id,
          chatId: t.chatId,
          fromType: "user",
          fromId: input.authorId,
          text: `Comment on task "${t.title}" (${t.id}):\n${body}`,
          hop: 0,
          goalId: cid,
        });
      }
    }
    return comment;
  }
  deleteTaskComment(cid: string): void {
    const cm = this.taskComment(cid);
    if (!cm) throw new Error("no such comment");
    const t = this.task(cm.taskId);
    this.db.prepare("DELETE FROM task_comments WHERE id = ?").run(cid);
    if (t) {
      const updated = this.task(t.id);
      this.bus.emitEvent({ type: "task_comment", chatId: t.chatId, taskId: t.id, commentId: cid, deleted: true });
      this.bus.emitEvent({ type: "task", chatId: t.chatId, task: updated });
      if (t.planId) this.refreshPlanCard(t.planId);
    }
  }
  /** Plan cards in chat mirror their tasks. */
  refreshPlanCard(planId: string): void {
    const msg = this.db.prepare("SELECT id FROM messages WHERE kind = 'plan' AND json_extract(meta, '$.planId') = ?").get(planId) as any;
    if (!msg) return;
    const steps = (this.db.prepare("SELECT id FROM tasks WHERE plan_id = ? ORDER BY created_at, rowid").all(planId) as any[]).map((r) => this.task(r.id));
    this.updateMessageMeta(msg.id, { steps });
  }

  // ---------------------------------------------------------------- usage + budgets
  addUsage(agentId: string, tokens: number, costMicros: number): void {
    const day = new Date().toISOString().slice(0, 10);
    this.db
      .prepare(
        "INSERT INTO usage(agent_id, day, tokens, cost_micros) VALUES(?,?,?,?) ON CONFLICT(agent_id, day) DO UPDATE SET tokens = tokens + excluded.tokens, cost_micros = cost_micros + excluded.cost_micros",
      )
      .run(agentId, day, tokens, costMicros);
  }
  monthCostMicros(agentId?: string): number {
    const month = new Date().toISOString().slice(0, 7);
    const r = agentId
      ? (this.db.prepare("SELECT COALESCE(SUM(cost_micros),0) AS c FROM usage WHERE agent_id = ? AND day LIKE ?").get(agentId, month + "%") as any)
      : (this.db.prepare("SELECT COALESCE(SUM(cost_micros),0) AS c FROM usage WHERE day LIKE ?").get(month + "%") as any);
    return r.c;
  }
  overBudget(agentId: string): boolean {
    const a = this.agent(agentId);
    const workspaceCap = Number(getSetting(this.db, "monthly_limit_cents") ?? 0);
    if (workspaceCap > 0 && this.monthCostMicros() >= workspaceCap * 10_000) return true;
    return !!a && a.budgetCents > 0 && this.monthCostMicros(agentId) >= a.budgetCents * 10_000;
  }
}

/** Mentions that reach every agent in a chat. Agents can't take these as handles. */
export const MENTION_ALL = new Set(["all", "everyone", "agents", "here"]);

export function mentions(text: string): string[] {
  const out = new Set<string>();
  // "@Łukasz" is one name, and "@bramに" still names Bram: no space follows a name in some languages
  for (const m of text.matchAll(/(^|[^\p{L}\p{N}_@])@([a-z][a-z0-9_-]{1,30}(?!\p{Script=Latin})|\p{L}[\p{L}\p{M}\p{N}_-]{1,30})/giu)) out.add(m[2].normalize("NFC").toLowerCase());
  return [...out];
}

export function plainExcerpt(text: string, max = 140): string {
  const plain =
    text
      .replace(/```[^\n]*\n?([\s\S]*?)(```|$)/g, " $1 ")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
      .replace(/(\*\*|__|\*|_|~~|`)(?=\S)([^\n]*?\S)\1/g, "$2")
      .replace(/^\s*\|?[-:| ]+\|?\s*$/gm, " ")
      .replace(/\|/g, " ")
      .replace(/\s+/g, " ")
      .trim() || text.replace(/\s+/g, " ").trim();
  if (plain.length <= max) return plain;
  const cut = plain.slice(0, max - 1);
  const sp = cut.lastIndexOf(" ");
  return (sp > max * 0.6 ? cut.slice(0, sp) : cut).trimEnd() + "…";
}

export function looksSecret(text: string): boolean {
  return /(gh[pousr]_[A-Za-z0-9]{20,}|(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}|xox[abpr]-|AKIA[0-9A-Z]{16}|\b\d{6,12}:[A-Za-z0-9_-]{30,}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bpassword\s*[:=]\s*\S{4,})/i.test(
    text,
  );
}

/** Escape SQLite LIKE wildcards using backslash as the escape character. */
export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, "\\$&");
}

/** Split a search query into unique folded words (capped at 200 chars, 12 words). */
export function searchTerms(query: string): string[] {
  const clean = query.trim().slice(0, 200);
  if (!clean) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of clean.split(/\s+/)) {
    const w = foldText(part);
    if (!w || seen.has(w)) continue;
    seen.add(w);
    out.push(w);
    if (out.length >= 12) break;
  }
  return out;
}

/** Build a ~240-character single-line snippet centered around the first matching word. */
export function snippetAround(body: string, terms: string[], maxLen = 240): string {
  const flat = body.replace(/\s+/g, " ").trim();
  if (flat.length <= maxLen) return flat;
  const lower = foldText(flat);
  let hit = -1;
  for (const t of terms) {
    const idx = lower.indexOf(foldText(t));
    if (idx >= 0 && (hit < 0 || idx < hit)) hit = idx;
  }
  if (hit < 0) return flat.slice(0, maxLen - 3).trimEnd() + "...";
  let start = Math.max(0, hit - Math.floor(maxLen / 3));
  let end = Math.min(flat.length, start + maxLen);
  if (end - start < maxLen) start = Math.max(0, end - maxLen);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < flat.length ? "..." : "";
  return prefix + flat.slice(start, end).trim() + suffix;
}
