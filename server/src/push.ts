// SPDX-License-Identifier: AGPL-3.0-only
// Web Push notifications: VAPID key management (private key in vault),
// per-user subscriptions (max 10), send-rule decision logic, and fire-and-forget delivery.
import * as webpush from "web-push";
import type { DB } from "./db.ts";
import { getSetting, isActiveUser, setSetting, json, now } from "./db.ts";
import { id } from "./crypto.ts";
import type { Gateway } from "./gateway.ts";
import { mentions, plainExcerpt, type Services } from "./services.ts";
import { isBlockedHost } from "./browser/ipfilter.ts";
import { resolvePinnedHost } from "./watch.ts";

export const MAX_PUSH_SUBS_PER_USER = 10;
export const MAX_PUSH_FAILS = 10;
export const PUSH_TIMEOUT_MS = 10_000;
export const PUSH_SHUTDOWN_WAIT_MS = 2_000;

export interface PushPayload {
  chatId: string;
  title: string;
  body: string;
  url: string;
}

export interface PushDevice {
  id: string;
  label: string;
  createdAt: number;
  lastOkAt: number | null;
}

export interface PushDelivery {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  payload: PushPayload;
  vapid: { subject: string; publicKey: string; privateKey: string };
  signal?: AbortSignal;
}

export type PushSender = (delivery: PushDelivery) => Promise<void>;

let testPushSender: PushSender | null = null;

/** Test seam: intercept outgoing Web Push requests without touching the network. */
export function setPushSenderForTests(fn: PushSender | null): void {
  testPushSender = fn;
}

/** Short human-readable device label built from a browser User-Agent string. */
export function deviceLabel(ua: string): string {
  const s = String(ua ?? "");
  if (!s.trim()) return "Browser";

  let browser = "Browser";
  if (/\b(Edg|EdgiOS|EdgA)\//.test(s)) browser = "Edge";
  else if (/\b(OPR|OPiOS)\//.test(s)) browser = "Opera";
  else if (/\b(Firefox|FxiOS)\//.test(s)) browser = "Firefox";
  else if (/\b(Chrome|CriOS)\//.test(s)) browser = "Chrome";
  else if (/\bSafari\//.test(s)) browser = "Safari";

  let os = "";
  if (/\biPhone\b/.test(s)) os = "iPhone";
  else if (/\biPad\b/.test(s)) os = "iPad";
  else if (/\bAndroid\b/.test(s)) os = "Android";
  else if (/\b(Macintosh|Mac OS X)\b/.test(s)) os = "macOS";
  else if (/\bWindows\b/.test(s)) os = "Windows";
  else if (/\bLinux\b/.test(s)) os = "Linux";

  return os ? `${browser} on ${os}` : browser;
}

/** Handles by which a person can be @mentioned (first name, slugged name, email local part). */
export function userMentionHandles(u: { name: string; email: string }): Set<string> {
  const out = new Set<string>();
  const clean = (raw: string) => raw.toLowerCase().replace(/[^a-z0-9_-]/g, "");
  const name = (u.name ?? "").trim();
  if (name) {
    const first = clean(name.split(/\s+/)[0] ?? "");
    if (first.length >= 2) out.add(first);
    const joined = clean(name.replace(/\s+/g, "-"));
    if (joined.length >= 2) out.add(joined);
    const compact = clean(name.replace(/\s+/g, ""));
    if (compact.length >= 2) out.add(compact);
  }
  const local = clean((u.email ?? "").split("@")[0] ?? "");
  if (local.length >= 2) out.add(local);
  return out;
}

export type PushEventInput =
  | {
      kind: "message";
      chatId: string;
      chatKind: "group" | "dm" | "agents";
      chatName: string;
      msgKind: string;
      authorType: "user" | "agent" | "system";
      authorId: string;
      authorName: string;
      body: string;
      hasFiles?: boolean;
      meta?: Record<string, any>;
    }
  | {
      kind: "approval";
      approvalId: string;
      chatId: string;
      chatName: string;
      agentName: string;
      title: string;
      state: string;
      requesterUserId?: string;
    };

export interface PushDecisionInput {
  event: PushEventInput;
  chatUsers: { id: string; name: string; email: string }[];
  adminUserIds?: string[];
  visibleUserIds: Set<string>;
  mutedUserIds?: Set<string>;
}

export interface PushTarget {
  userId: string;
  payload: PushPayload;
}

/**
 * Pure push decision rule: decides which users receive a push notification and
 * what minimal payload is sent for messages, @mentions, approvals and auto-pause notices.
 */
export function decidePushTargets(input: PushDecisionInput): PushTarget[] {
  const { event, chatUsers, visibleUserIds, mutedUserIds } = input;
  const muted = mutedUserIds ?? new Set<string>();

  if (event.kind === "approval") {
    if (event.state !== "pending") return [];
    const recipients = new Set<string>();
    for (const u of chatUsers) recipients.add(u.id);
    if (event.requesterUserId) recipients.add(event.requesterUserId);
    if (recipients.size === 0 && input.adminUserIds) {
      for (const uid of input.adminUserIds) recipients.add(uid);
    }
    const sender = event.agentName || "Agent";
    const title = event.agentName ? `${event.agentName} needs your OK` : "An agent needs your OK";
    const summary = plainExcerpt(event.title || "Approval needed", 120);
    const payload: PushPayload = {
      chatId: event.chatId || event.approvalId,
      title,
      body: `${sender}: ${summary}`,
      url: `/needs/${event.approvalId}`,
    };
    const out: PushTarget[] = [];
    for (const uid of recipients) {
      if (muted.has(uid) || visibleUserIds.has(uid)) continue;
      out.push({ userId: uid, payload });
    }
    return out;
  }

  // Schedule auto-pause notice in a chat I am in
  if (event.msgKind === "system" && event.meta?.reason === "trigger_paused") {
    const summary = plainExcerpt(event.body || "A schedule was paused.", 120);
    const payload: PushPayload = {
      chatId: event.chatId,
      title: event.chatName || "CircleChat",
      body: `CircleChat: ${summary}`,
      url: `/chats/${event.chatId}`,
    };
    const out: PushTarget[] = [];
    for (const u of chatUsers) {
      if (muted.has(u.id) || visibleUserIds.has(u.id)) continue;
      out.push({ userId: u.id, payload });
    }
    return out;
  }

  // Only regular text messages trigger message pushes
  if (event.msgKind !== "text") return [];
  if (event.authorType !== "user" && event.authorType !== "agent") return [];

  const mentioned = new Set(mentions(event.body));
  const snippet = plainExcerpt(event.body, 120) || (event.hasFiles ? "Sent a file" : "");
  const sender = event.authorName || (event.authorType === "agent" ? "Agent" : "Someone");
  const title = event.chatKind === "dm" ? sender : event.chatName || sender;
  const payload: PushPayload = {
    chatId: event.chatId,
    title,
    body: snippet ? `${sender}: ${snippet}` : sender,
    url: `/chats/${event.chatId}`,
  };

  const out: PushTarget[] = [];
  for (const u of chatUsers) {
    if (event.authorType === "user" && event.authorId === u.id) continue;
    if (muted.has(u.id) || visibleUserIds.has(u.id)) continue;

    const isDm = event.chatKind === "dm";
    let isMentioned = false;
    if (!isDm && mentioned.size > 0) {
      for (const h of userMentionHandles(u)) {
        if (mentioned.has(h)) {
          isMentioned = true;
          break;
        }
      }
    }
    if (isDm || isMentioned) out.push({ userId: u.id, payload });
  }
  return out;
}

const KEY_B64_RE = /^[A-Za-z0-9+/_-]+=*$/;

export function validatePushSubscription(input: { endpoint?: unknown; keys?: unknown }): {
  endpoint: string;
  p256dh: string;
  auth: string;
} {
  const endpoint = typeof input.endpoint === "string" ? input.endpoint.trim() : "";
  if (!endpoint || endpoint.length > 2048 || /[\s\r\n\x00-\x1f]/.test(endpoint)) {
    throw new Error("Push endpoint is required");
  }
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    throw new Error("Push endpoint must be a valid URL");
  }
  if (u.protocol !== "https:") throw new Error("Push endpoint must use https");
  if (u.username || u.password) throw new Error("Push endpoint must not include credentials");
  if (isBlockedHost(u.hostname)) throw new Error("Push endpoint must be a public internet host");

  const keys = input.keys && typeof input.keys === "object" ? (input.keys as Record<string, unknown>) : null;
  const p256dh = typeof keys?.p256dh === "string" ? keys.p256dh.trim() : "";
  const auth = typeof keys?.auth === "string" ? keys.auth.trim() : "";
  if (p256dh.length < 16 || p256dh.length > 256 || !KEY_B64_RE.test(p256dh)) {
    throw new Error("Push p256dh key is not valid");
  }
  if (auth.length < 8 || auth.length > 128 || !KEY_B64_RE.test(auth)) {
    throw new Error("Push auth key is not valid");
  }
  return { endpoint, p256dh, auth };
}

export class PushService {
  private db: DB;
  private svc: Services;
  private gateway: Gateway;
  private sockets = new Map<string, { userId: string; visible: boolean }>();
  private unsub?: () => void;
  private stopped = false;
  private inFlight = new Set<Promise<void>>();
  private controllers = new Set<AbortController>();

  constructor(db: DB, svc: Services, gateway: Gateway) {
    this.db = db;
    this.svc = svc;
    this.gateway = gateway;
  }

  start(): void {
    this.stopped = false;
    if (this.unsub) return;
    this.unsub = this.svc.bus.onEvent((e) => {
      if (this.stopped) return;
      if (e.type === "message") {
        const msg = e.message as any;
        const chat = this.svc.chat(e.chatId);
        if (!chat) return;
        const chatUsers = this.chatHumanMembers(e.chatId);
        if (!chatUsers.length) return;
        const targets = decidePushTargets({
          event: {
            kind: "message",
            chatId: e.chatId,
            chatKind: chat.kind,
            chatName: chat.name,
            msgKind: msg.kind,
            authorType: msg.authorType,
            authorId: msg.authorId,
            authorName: this.svc.authorName(msg.authorType, msg.authorId, msg.meta),
            body: msg.body ?? "",
            hasFiles: Array.isArray(msg.meta?.files) && msg.meta.files.length > 0,
            meta: msg.meta,
          },
          chatUsers,
          visibleUserIds: this.visibleUserIds(),
        });
        for (const t of targets) void this.sendToUser(t.userId, t.payload).catch(() => {});
      } else if (e.type === "approval") {
        const ap = e.approval as any;
        if (ap.state !== "pending") return;
        const chat = ap.chatId ? this.svc.chat(ap.chatId) : undefined;
        const chatUsers = ap.chatId ? this.chatHumanMembers(ap.chatId) : [];
        const adminRows = this.db.prepare("SELECT id FROM users WHERE role IN ('owner','admin') AND left_at IS NULL").all() as { id: string }[];
        const agent = ap.agentId ? this.svc.agent(ap.agentId) : undefined;
        const requesterUserId = ap.detail?.requester?.type === "user" ? String(ap.detail.requester.id) : undefined;
        const targets = decidePushTargets({
          event: {
            kind: "approval",
            approvalId: ap.id,
            chatId: ap.chatId ?? "",
            chatName: chat?.name ?? "",
            agentName: agent?.name ?? "",
            title: ap.title ?? "",
            state: ap.state,
            requesterUserId,
          },
          chatUsers,
          adminUserIds: adminRows.map((r) => r.id),
          visibleUserIds: this.visibleUserIds(),
        });
        for (const t of targets) void this.sendToUser(t.userId, t.payload).catch(() => {});
      }
    });
  }

  /** Stop accepting new push events and abort any in-flight sends without waiting yet. */
  beginStop(): void {
    this.stopped = true;
    this.unsub?.();
    this.unsub = undefined;
    this.sockets.clear();
    for (const ctrl of this.controllers) ctrl.abort(new Error("push service stopped"));
    this.controllers.clear();
  }

  async stop(waitMs = PUSH_SHUTDOWN_WAIT_MS): Promise<void> {
    this.beginStop();
    if (this.inFlight.size === 0) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      const pending = Promise.allSettled([...this.inFlight]).then(() => undefined);
      const bounded = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
        timer.unref();
      });
      await Promise.race([pending, bounded]);
    } finally {
      clearTimeout(timer);
    }
  }

  // ---------------------------------------------------------------- live presence
  setSocketVisible(connId: string, userId: string, visible: boolean): void {
    this.sockets.set(connId, { userId, visible });
  }
  removeSocket(connId: string): void {
    this.sockets.delete(connId);
  }
  isUserVisible(userId: string): boolean {
    for (const s of this.sockets.values()) {
      if (s.userId === userId && s.visible) return true;
    }
    return false;
  }
  visibleUserIds(): Set<string> {
    const out = new Set<string>();
    for (const s of this.sockets.values()) {
      if (s.visible) out.add(s.userId);
    }
    return out;
  }

  private chatHumanMembers(chatId: string): { id: string; name: string; email: string }[] {
    return this.db
      .prepare(
        `SELECT u.id, u.name, u.email
           FROM chat_members m
           JOIN users u ON u.id = m.member_id
          WHERE m.chat_id = ? AND m.member_type = 'user' AND u.left_at IS NULL`,
      )
      .all(chatId) as { id: string; name: string; email: string }[];
  }

  // ---------------------------------------------------------------- VAPID keys (private key in vault)
  private ensureVapidKeys(): { publicKey: string; privateKey: string; subject: string } {
    const owner = this.db.prepare("SELECT email FROM users WHERE role = 'owner' ORDER BY created_at LIMIT 1").get() as { email: string } | undefined;
    const subject = owner?.email ? `mailto:${owner.email}` : "mailto:admin@localhost";

    const stored = json<{ publicKey?: string; secretId?: string } | null>(getSetting(this.db, "push_vapid"), null);
    if (stored?.publicKey && stored?.secretId) {
      try {
        const privateKey = this.gateway.getSecret(stored.secretId);
        if (privateKey) return { publicKey: stored.publicKey, privateKey, subject };
      } catch {
        /* regenerate if missing or unreadable */
      }
    }

    const keys = webpush.generateVAPIDKeys();
    const secretId = this.gateway.putSecret("push:vapid", keys.privateKey);
    setSetting(this.db, "push_vapid", JSON.stringify({ publicKey: keys.publicKey, secretId }));
    return { publicKey: keys.publicKey, privateKey: keys.privateKey, subject };
  }

  publicKey(): string {
    return this.ensureVapidKeys().publicKey;
  }

  // ---------------------------------------------------------------- subscriptions
  listDevices(userId: string): PushDevice[] {
    const rows = this.db
      .prepare("SELECT id, user_agent, created_at, last_ok_at FROM push_subscriptions WHERE user_id = ? ORDER BY created_at DESC, rowid DESC")
      .all(userId) as any[];
    return rows.map((r) => ({
      id: r.id,
      label: deviceLabel(r.user_agent),
      createdAt: r.created_at,
      lastOkAt: r.last_ok_at ?? null,
    }));
  }

  subscribe(userId: string, input: { endpoint?: unknown; keys?: unknown }, userAgent: string): PushDevice {
    const { endpoint, p256dh, auth } = validatePushSubscription(input);
    const ua = String(userAgent ?? "").slice(0, 500);
    const ts = now();
    const existing = this.db.prepare("SELECT id FROM push_subscriptions WHERE endpoint = ?").get(endpoint) as { id: string } | undefined;
    let subId: string;
    if (existing) {
      subId = existing.id;
      this.db
        .prepare("UPDATE push_subscriptions SET user_id = ?, p256dh = ?, auth = ?, user_agent = ?, fail_count = 0, created_at = ? WHERE id = ?")
        .run(userId, p256dh, auth, ua, ts, subId);
    } else {
      subId = id("ps_");
      this.db
        .prepare("INSERT INTO push_subscriptions(id, user_id, endpoint, p256dh, auth, user_agent, fail_count, created_at) VALUES(?,?,?,?,?,?,0,?)")
        .run(subId, userId, endpoint, p256dh, auth, ua, ts);
    }
    // Keep at most 10 subscriptions per user (drop oldest).
    this.db
      .prepare(
        `DELETE FROM push_subscriptions
          WHERE user_id = ?
            AND id NOT IN (
              SELECT id FROM push_subscriptions WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
            )`,
      )
      .run(userId, userId, MAX_PUSH_SUBS_PER_USER);

    const row = this.db.prepare("SELECT id, user_agent, created_at, last_ok_at FROM push_subscriptions WHERE id = ?").get(subId) as any;
    return {
      id: row.id,
      label: deviceLabel(row.user_agent),
      createdAt: row.created_at,
      lastOkAt: row.last_ok_at ?? null,
    };
  }

  unsubscribe(userId: string, subId: string): boolean {
    const res = this.db.prepare("DELETE FROM push_subscriptions WHERE id = ? AND user_id = ?").run(subId, userId);
    return res.changes > 0;
  }

  // ---------------------------------------------------------------- delivery
  async sendToUser(userId: string, payload: PushPayload): Promise<{ sent: number; failed: number }> {
    if (this.stopped || !isActiveUser(this.db, userId)) return { sent: 0, failed: 0 };
    const rows = this.db
      .prepare("SELECT id, endpoint, p256dh, auth, fail_count FROM push_subscriptions WHERE user_id = ?")
      .all(userId) as { id: string; endpoint: string; p256dh: string; auth: string; fail_count: number }[];
    if (!rows.length || this.stopped) return { sent: 0, failed: 0 };

    const vapid = this.ensureVapidKeys();
    const safePayload: PushPayload = {
      chatId: String(payload.chatId ?? ""),
      title: String(payload.title ?? "CircleChat").slice(0, 120),
      body: String(payload.body ?? "").slice(0, 200),
      url: typeof payload.url === "string" && payload.url.startsWith("/") && !payload.url.startsWith("//") ? payload.url : "/",
    };

    let sent = 0;
    let failed = 0;
    const tasks = rows.map((r) => {
      const task = (async () => {
        if (this.stopped) return;
        const ctrl = new AbortController();
        this.controllers.add(ctrl);
        let timer: NodeJS.Timeout | undefined;
        let onAbort: (() => void) | undefined;
        const aborted = new Promise<never>((_, reject) => {
          onAbort = () => reject(ctrl.signal.reason instanceof Error ? ctrl.signal.reason : new Error("push aborted"));
          ctrl.signal.addEventListener("abort", onAbort, { once: true });
        });
        timer = setTimeout(() => ctrl.abort(new Error("push timed out")), PUSH_TIMEOUT_MS);
        timer.unref();
        try {
          const delivery: PushDelivery = {
            endpoint: r.endpoint,
            keys: { p256dh: r.p256dh, auth: r.auth },
            payload: safePayload,
            vapid,
            signal: ctrl.signal,
          };
          const work = testPushSender
            ? Promise.resolve().then(() => testPushSender!(delivery))
            : (async () => {
                const u = new URL(r.endpoint);
                if (u.protocol !== "https:" || u.username || u.password || isBlockedHost(u.hostname)) {
                  throw new Error("Blocked push endpoint");
                }
                await resolvePinnedHost(u.hostname, { allowPrivate: false, requireResolved: true });
                await webpush.sendNotification(
                  { endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth } },
                  JSON.stringify(safePayload),
                  { timeout: PUSH_TIMEOUT_MS, vapidDetails: vapid },
                );
              })();
          // Prevent late rejection if abort/timeout settles the race first.
          void work.catch(() => {});
          await Promise.race([work, aborted]);
          if (this.stopped) return;
          this.db.prepare("UPDATE push_subscriptions SET last_ok_at = ?, fail_count = 0 WHERE id = ?").run(now(), r.id);
          sent++;
        } catch (err) {
          if (this.stopped) return;
          failed++;
          const status = err && typeof err === "object" && "statusCode" in err ? Number((err as any).statusCode) : 0;
          if (status === 404 || status === 410) {
            this.db.prepare("DELETE FROM push_subscriptions WHERE id = ?").run(r.id);
          } else {
            const nextFails = (r.fail_count ?? 0) + 1;
            if (nextFails >= MAX_PUSH_FAILS) {
              this.db.prepare("DELETE FROM push_subscriptions WHERE id = ?").run(r.id);
            } else {
              this.db.prepare("UPDATE push_subscriptions SET fail_count = ? WHERE id = ?").run(nextFails, r.id);
            }
          }
        } finally {
          clearTimeout(timer);
          if (onAbort) ctrl.signal.removeEventListener("abort", onAbort);
          this.controllers.delete(ctrl);
        }
      })();
      this.inFlight.add(task);
      void task.finally(() => this.inFlight.delete(task));
      return task;
    });
    await Promise.all(tasks);
    return { sent, failed };
  }
}
