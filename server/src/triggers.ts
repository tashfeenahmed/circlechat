// SPDX-License-Identifier: AGPL-3.0-only
// Triggers: things outside CircleChat that wake an agent.
//  - webhook: POST /hooks/<id>, optional HMAC signature (GitHub-style), optional filter
//  - schedule: 5-field cron ("30 8 * * 1-5")
import type { DB } from "./db.ts";
import { json, now } from "./db.ts";
import { id, hmac, safeEqual } from "./crypto.ts";
import type { Services, Delivery } from "./services.ts";

export type PausedReason = "" | "failures" | "ended" | "user";
export const MAX_FAIL_STREAK = 5;
export const MAX_AGENT_SCHEDULES_PER_CHAT = 20;
export const MAX_AGENT_SCHEDULES_PER_WORKSPACE = 100;
export const MIN_AGENT_CRON_MINUTES = 5;
export const MAX_ONE_OFF_MS = 366 * 86400_000;

export interface Trigger {
  id: string;
  kind: "webhook" | "schedule";
  name: string;
  secret: string;
  schedule: string;
  tz: string;
  filter: Record<string, any>;
  chatId: string;
  agentId: string;
  prompt: string;
  enabled: boolean;
  untilTs: number;
  pausedReason: PausedReason;
  failStreak: number;
  runAt: number;
  createdByType: "user" | "agent";
  createdById: string;
  requestedBy: string;
  createdAt: number;
}
function row(r: any): Trigger {
  return {
    id: r.id,
    kind: r.kind,
    name: r.name,
    secret: r.secret,
    schedule: r.schedule,
    tz: r.tz ?? "",
    filter: json(r.filter, {}),
    chatId: r.chat_id,
    agentId: r.agent_id,
    prompt: r.prompt,
    enabled: !!r.enabled,
    untilTs: Number(r.until_ts ?? 0),
    pausedReason: (r.paused_reason ?? "") as PausedReason,
    failStreak: Number(r.fail_streak ?? 0),
    runAt: Number(r.run_at ?? 0),
    createdByType: r.created_by_type === "agent" ? "agent" : "user",
    createdById: r.created_by_id ?? "",
    requestedBy: r.requested_by ?? "",
    createdAt: r.created_at,
  };
}

export class Triggers {
  private timer?: NodeJS.Timeout;
  private unsub?: () => void;
  private db: DB;
  private svc: Services;
  constructor(db: DB, svc: Services) {
    this.db = db;
    this.svc = svc;
    this.unsub = this.svc.bus.onEvent((e) => {
      if (e.type !== "delivery") return;
      const d = e.delivery as Delivery;
      if (d.state !== "answered" && d.state !== "failed" && d.state !== "dropped") return;
      const run = this.db.prepare("SELECT id, trigger_id FROM trigger_runs WHERE delivery_id = ?").get(d.id) as { id: string; trigger_id: string } | undefined;
      if (!run) return;
      this.onRunOutcome(run.id, run.trigger_id, d.state === "answered", d.error || "turn failed");
    });
  }

  list(): Trigger[] {
    return (this.db.prepare("SELECT * FROM triggers ORDER BY created_at").all() as any[]).map(row);
  }
  listByChat(chatId: string): Trigger[] {
    return (this.db.prepare("SELECT * FROM triggers WHERE chat_id = ? ORDER BY created_at").all(chatId) as any[]).map(row);
  }
  get(tid: string): Trigger | undefined {
    const r = this.db.prepare("SELECT * FROM triggers WHERE id = ?").get(tid);
    return r ? row(r) : undefined;
  }
  create(
    t: Omit<Trigger, "id" | "createdAt" | "enabled" | "tz" | "untilTs" | "pausedReason" | "failStreak" | "runAt" | "createdByType" | "createdById" | "requestedBy"> & {
      enabled?: boolean;
      tz?: string;
      untilTs?: number;
      pausedReason?: PausedReason;
      runAt?: number;
      createdByType?: "user" | "agent";
      createdById?: string;
      requestedBy?: string;
    },
  ): Trigger {
    const tz = (t.tz ?? "").trim();
    if (!isValidTimeZone(tz)) throw new Error(`unknown time zone "${tz}"`);
    const untilTs = t.untilTs ? Math.round(Number(t.untilTs)) : 0;
    if (!Number.isFinite(untilTs) || untilTs < 0) throw new Error("invalid end date");
    const runAt = t.runAt ? Math.round(Number(t.runAt)) : 0;
    if (!Number.isFinite(runAt) || runAt < 0) throw new Error("invalid run time");
    if (t.kind === "schedule") {
      if (runAt > 0 && t.schedule?.trim()) throw new Error("provide either a cron schedule or a one-off time, not both");
      if (runAt > 0) {
        if (untilTs > 0) throw new Error("end date cannot be combined with a one-off time");
        const current = now();
        if (runAt <= current) throw new Error("one-off time must be in the future");
        if (runAt > current + MAX_ONE_OFF_MS) throw new Error("one-off time must be within 1 year from now");
      } else {
        parseCron(t.schedule); // throws if invalid
      }
    }
    if (!this.svc.agent(t.agentId)) throw new Error("unknown agent");
    if (!this.svc.chat(t.chatId)) throw new Error("unknown chat");
    if (!this.svc.isMember(t.chatId, "agent", t.agentId)) throw new Error("that agent is not in that chat");
    const enabled = t.enabled !== false;
    const pausedReason: PausedReason = t.pausedReason ?? (enabled ? "" : "user");
    const createdByType = t.createdByType === "agent" ? "agent" : "user";
    const createdById = t.createdById ?? "";
    const requestedBy = t.requestedBy ?? "";
    const tid = id("trg_");
    this.db
      .prepare(
        "INSERT INTO triggers(id, kind, name, secret, schedule, tz, filter, chat_id, agent_id, prompt, enabled, until_ts, paused_reason, fail_streak, run_at, created_by_type, created_by_id, requested_by, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?)",
      )
      .run(
        tid,
        t.kind,
        t.name,
        t.secret ?? "",
        t.kind === "schedule" && runAt > 0 ? "" : (t.schedule ?? ""),
        tz,
        JSON.stringify(t.filter ?? {}),
        t.chatId,
        t.agentId,
        t.prompt,
        enabled ? 1 : 0,
        t.kind === "schedule" && runAt === 0 ? untilTs : 0,
        pausedReason,
        t.kind === "schedule" ? runAt : 0,
        createdByType,
        createdById,
        requestedBy,
        now(),
      );
    const created = this.get(tid)!;
    this.svc.bus.emitEvent({ type: "trigger", chatId: created.chatId, trigger: created });
    return created;
  }
  update(tid: string, patch: Partial<Trigger>): Trigger {
    const t = this.get(tid);
    if (!t) throw new Error("no such trigger");
    const tz = patch.tz !== undefined ? String(patch.tz).trim() : t.tz;
    if (!isValidTimeZone(tz)) throw new Error(`unknown time zone "${tz}"`);
    const untilTs = patch.untilTs !== undefined ? Math.round(Number(patch.untilTs) || 0) : t.untilTs;
    if (!Number.isFinite(untilTs) || untilTs < 0) throw new Error("invalid end date");
    const runAt = patch.runAt !== undefined ? Math.round(Number(patch.runAt) || 0) : t.runAt;
    if (!Number.isFinite(runAt) || runAt < 0) throw new Error("invalid run time");
    if (t.kind === "schedule" && patch.runAt !== undefined && runAt > 0) {
      if (patch.schedule !== undefined && String(patch.schedule).trim()) throw new Error("provide either a cron schedule or a one-off time, not both");
      if (patch.untilTs !== undefined && untilTs > 0) throw new Error("end date cannot be combined with a one-off time");
      const current = now();
      if (runAt <= current) throw new Error("one-off time must be in the future");
      if (runAt > current + MAX_ONE_OFF_MS) throw new Error("one-off time must be within 1 year from now");
    }
    let schedule = patch.schedule !== undefined ? String(patch.schedule) : t.schedule;
    if (runAt > 0) schedule = "";
    let enabled = patch.enabled !== undefined ? !!patch.enabled : t.enabled;
    let pausedReason: PausedReason = patch.pausedReason !== undefined ? patch.pausedReason : t.pausedReason;
    let failStreak = patch.failStreak !== undefined ? patch.failStreak : t.failStreak;
    // Extending the end date on an ended schedule re-enables it unless explicitly disabled.
    if (t.pausedReason === "ended" && runAt === 0 && patch.untilTs !== undefined && (untilTs === 0 || untilTs > now()) && patch.enabled !== false) {
      enabled = true;
      pausedReason = "";
      failStreak = 0;
    } else if (t.pausedReason === "ended" && runAt > now() && patch.runAt !== undefined && patch.enabled !== false) {
      enabled = true;
      pausedReason = "";
      failStreak = 0;
    } else if (patch.enabled === true) {
      if (runAt > 0 && runAt <= now() && t.pausedReason === "ended") throw new Error("this one-off reminder has already ended; set a new future time");
      pausedReason = "";
      failStreak = 0;
    } else if (patch.enabled === false && patch.pausedReason === undefined) {
      pausedReason = "user";
    }
    const n = { ...t, ...patch, tz, schedule, runAt: t.kind === "schedule" ? runAt : 0, untilTs: t.kind === "schedule" && runAt === 0 ? untilTs : 0, enabled, pausedReason, failStreak };
    if (n.kind === "schedule" && n.runAt === 0) parseCron(n.schedule);
    if (patch.chatId !== undefined || patch.agentId !== undefined) {
      if (!this.svc.agent(n.agentId)) throw new Error("unknown agent");
      if (!this.svc.chat(n.chatId)) throw new Error("unknown chat");
      if (!this.svc.isMember(n.chatId, "agent", n.agentId)) throw new Error("that agent is not in that chat");
    }
    const clearLast = patch.schedule !== undefined || patch.tz !== undefined || patch.runAt !== undefined;
    this.db
      .prepare(
        `UPDATE triggers SET name = ?, secret = ?, schedule = ?, tz = ?, filter = ?, chat_id = ?, agent_id = ?, prompt = ?, enabled = ?, until_ts = ?, paused_reason = ?, fail_streak = ?, run_at = ?${clearLast ? ", last_run_minute = ''" : ""} WHERE id = ?`,
      )
      .run(n.name, n.secret, n.schedule, n.tz, JSON.stringify(n.filter ?? {}), n.chatId, n.agentId, n.prompt, n.enabled ? 1 : 0, n.untilTs, n.pausedReason, n.failStreak, n.runAt, tid);
    const updated = this.get(tid)!;
    if (!t.enabled && updated.enabled) this.markPauseNoticesResumed(updated.id, updated.chatId);
    this.refreshScheduleCards(updated.id);
    this.svc.bus.emitEvent({ type: "trigger", chatId: updated.chatId, trigger: updated });
    return updated;
  }
  remove(tid: string): void {
    const t = this.get(tid);
    this.db.prepare("DELETE FROM triggers WHERE id = ?").run(tid);
    if (t) {
      this.markScheduleCardsDeleted(tid, t.chatId);
      this.svc.bus.emitEvent({ type: "trigger_deleted", chatId: t.chatId, triggerId: tid });
    }
  }

  // ---------------------------------------------------------------- agent-created schedules
  private checkAgentQuota(chatId: string, excludeId = ""): void {
    const inChat = (
      this.db
        .prepare("SELECT COUNT(*) AS n FROM triggers WHERE chat_id = ? AND created_by_type = 'agent' AND enabled = 1 AND id != ?")
        .get(chatId, excludeId) as { n: number }
    ).n;
    if (inChat >= MAX_AGENT_SCHEDULES_PER_CHAT) {
      throw new Error(`This chat already has ${MAX_AGENT_SCHEDULES_PER_CHAT} active agent schedules. Pause or delete one first.`);
    }
    const inWs = (
      this.db.prepare("SELECT COUNT(*) AS n FROM triggers WHERE created_by_type = 'agent' AND enabled = 1 AND id != ?").get(excludeId) as { n: number }
    ).n;
    if (inWs >= MAX_AGENT_SCHEDULES_PER_WORKSPACE) {
      throw new Error(`This workspace already has ${MAX_AGENT_SCHEDULES_PER_WORKSPACE} active agent schedules. Pause or delete one first.`);
    }
  }

  createByAgent(input: {
    agentId: string;
    chatId: string;
    requestedBy: string;
    name: string;
    prompt: string;
    cron?: string;
    at?: string;
    tz?: string;
    until?: string;
  }): Trigger {
    if (!input.chatId) throw new Error("schedules can only be created inside a chat");
    const name = String(input.name ?? "").trim();
    if (!name) throw new Error("name is required");
    if (name.length > 80) throw new Error("name must be at most 80 characters");
    const prompt = String(input.prompt ?? "").trim();
    if (!prompt) throw new Error("prompt is required");
    if (prompt.length > 4000) throw new Error("prompt must be at most 4000 characters");
    const cron = String(input.cron ?? "").trim();
    const atStr = String(input.at ?? "").trim();
    if ((cron && atStr) || (!cron && !atStr)) throw new Error("provide exactly one of cron (repeating) or at (one-off ISO date-time)");
    const tz = String(input.tz ?? "").trim();
    if (!isValidTimeZone(tz)) throw new Error(`unknown time zone "${tz}". Use an IANA name like Europe/Dublin or America/New_York.`);
    let runAt = 0;
    let untilTs = 0;
    if (cron) {
      const parsed = parseCron(cron);
      if (minIntervalMinutes(parsed) < MIN_AGENT_CRON_MINUTES) {
        throw new Error(`Schedule repeats too often. The shortest allowed interval is ${MIN_AGENT_CRON_MINUTES} minutes.`);
      }
      if (input.until && String(input.until).trim()) {
        untilTs = parseIsoInZone(String(input.until), tz);
        if (!Number.isFinite(untilTs) || untilTs <= now()) throw new Error("until must be a valid future ISO date-time");
      }
    } else {
      if (input.until && String(input.until).trim()) throw new Error("until cannot be combined with a one-off at reminder");
      runAt = parseIsoInZone(atStr, tz);
      if (!Number.isFinite(runAt)) throw new Error("at must be a valid ISO date-time, e.g. 2026-12-01T17:00:00Z");
      const current = now();
      if (runAt <= current) throw new Error("at must be in the future");
      if (runAt > current + MAX_ONE_OFF_MS) throw new Error("at must be within 1 year from now");
    }
    this.checkAgentQuota(input.chatId);
    const t = this.create({
      kind: "schedule",
      name,
      secret: "",
      schedule: cron,
      tz,
      filter: {},
      chatId: input.chatId,
      agentId: input.agentId,
      prompt,
      enabled: true,
      untilTs,
      runAt,
      createdByType: "agent",
      createdById: input.agentId,
      requestedBy: input.requestedBy,
    });
    this.svc.insertMessage({
      chatId: t.chatId,
      authorType: "agent",
      authorId: input.agentId,
      kind: "schedule",
      body: t.name,
      meta: this.scheduleCardMeta(t),
    });
    return t;
  }

  updateByAgent(
    agentId: string,
    chatId: string,
    tid: string,
    input: { name?: string; prompt?: string; cron?: string; at?: string; tz?: string; until?: string; enabled?: boolean },
  ): Trigger {
    const t = this.get(tid);
    if (!t || t.chatId !== chatId || t.createdByType !== "agent" || t.createdById !== agentId) {
      throw new Error("You can only change schedules you created in this chat.");
    }
    const patch: Partial<Trigger> = {};
    const tz = input.tz !== undefined ? String(input.tz).trim() : t.tz;
    if (input.tz !== undefined) {
      if (!isValidTimeZone(tz)) throw new Error(`unknown time zone "${tz}"`);
      patch.tz = tz;
    }
    if (input.name !== undefined) {
      const name = String(input.name).trim();
      if (!name) throw new Error("name cannot be empty");
      if (name.length > 80) throw new Error("name must be at most 80 characters");
      patch.name = name;
    }
    if (input.prompt !== undefined) {
      const prompt = String(input.prompt).trim();
      if (!prompt) throw new Error("prompt cannot be empty");
      if (prompt.length > 4000) throw new Error("prompt must be at most 4000 characters");
      patch.prompt = prompt;
    }
    if (input.cron !== undefined && input.at !== undefined && String(input.cron).trim() && String(input.at).trim()) {
      throw new Error("provide either cron or at, not both");
    }
    if (input.cron !== undefined && String(input.cron).trim()) {
      const cron = String(input.cron).trim();
      const parsed = parseCron(cron);
      if (minIntervalMinutes(parsed) < MIN_AGENT_CRON_MINUTES) {
        throw new Error(`Schedule repeats too often. The shortest allowed interval is ${MIN_AGENT_CRON_MINUTES} minutes.`);
      }
      patch.schedule = cron;
      patch.runAt = 0;
    }
    if (input.at !== undefined && String(input.at).trim()) {
      const runAt = parseIsoInZone(String(input.at), tz);
      const current = now();
      if (!Number.isFinite(runAt) || runAt <= current) throw new Error("at must be a valid future ISO date-time");
      if (runAt > current + MAX_ONE_OFF_MS) throw new Error("at must be within 1 year from now");
      patch.runAt = runAt;
      patch.schedule = "";
      patch.untilTs = 0;
    }
    if (input.until !== undefined) {
      const u = String(input.until).trim();
      if (!u) patch.untilTs = 0;
      else {
        const untilTs = parseIsoInZone(u, tz);
        if (!Number.isFinite(untilTs) || untilTs <= now()) throw new Error("until must be a valid future ISO date-time");
        patch.untilTs = untilTs;
      }
    }
    if (input.enabled !== undefined) {
      patch.enabled = !!input.enabled;
      if (patch.enabled && !t.enabled) this.checkAgentQuota(chatId, tid);
    }
    return this.update(tid, patch);
  }

  deleteByAgent(agentId: string, chatId: string, tid: string): Trigger {
    const t = this.get(tid);
    if (!t || t.chatId !== chatId || t.createdByType !== "agent" || t.createdById !== agentId) {
      throw new Error("You can only delete schedules you created in this chat.");
    }
    this.remove(tid);
    return t;
  }

  scheduleCardMeta(t: Trigger): Record<string, any> {
    const lastRun = this.runs(t.id, 1)[0];
    return {
      triggerId: t.id,
      agentId: t.agentId,
      name: t.name,
      schedule: t.schedule,
      tz: t.tz,
      runAt: t.runAt,
      untilTs: t.untilTs,
      prompt: t.prompt,
      enabled: t.enabled,
      pausedReason: t.pausedReason,
      failStreak: t.failStreak,
      requestedBy: t.requestedBy,
      createdByType: t.createdByType,
      createdById: t.createdById,
      scheduleText: describeTriggerSchedule(t),
      nextRunAt: nextTriggerRunAt(t),
      lastRunAt: lastRun?.ts ?? 0,
      deleted: false,
    };
  }

  refreshScheduleCards(tid: string): void {
    const t = this.get(tid);
    if (!t) return;
    const rows = this.db
      .prepare("SELECT id FROM messages WHERE chat_id = ? AND kind = 'schedule' AND json_extract(meta, '$.triggerId') = ?")
      .all(t.chatId, tid) as { id: string }[];
    if (!rows.length) return;
    const meta = this.scheduleCardMeta(t);
    for (const r of rows) this.svc.updateMessageMeta(r.id, meta);
  }

  private markScheduleCardsDeleted(tid: string, chatId: string): void {
    const rows = this.db
      .prepare("SELECT id FROM messages WHERE chat_id = ? AND kind = 'schedule' AND json_extract(meta, '$.triggerId') = ?")
      .all(chatId, tid) as { id: string }[];
    for (const r of rows) this.svc.updateMessageMeta(r.id, { deleted: true, enabled: false, nextRunAt: null });
  }
  runs(tid: string, limit = 20): any[] {
    return (this.db.prepare("SELECT * FROM trigger_runs WHERE trigger_id = ? ORDER BY ts DESC, rowid DESC LIMIT ?").all(tid, limit) as any[]).map((r) => ({
      id: r.id,
      status: r.status,
      summary: r.summary,
      error: r.error ?? "",
      ts: r.ts,
      payload: json(r.payload, null),
    }));
  }

  /** Verify + filter + fire. Returns an HTTP-ish status. */
  handleWebhook(tid: string, rawBody: string, headers: Record<string, string | undefined>): { status: number; body: string } {
    const t = this.get(tid);
    if (!t || t.kind !== "webhook") return { status: 404, body: "not found" };
    if (!t.enabled) return { status: 409, body: "trigger is off" };
    if (t.secret) {
      const sig = headers["x-hub-signature-256"] ?? headers["x-circlechat-signature"] ?? "";
      const want = "sha256=" + hmac(t.secret, rawBody);
      if (!sig || !safeEqual(sig, want)) {
        this.record(tid, "rejected", "bad signature", null);
        return { status: 401, body: "bad signature" };
      }
    }
    let payload: any = null;
    try {
      payload = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      payload = { text: rawBody };
    }
    const event = headers["x-github-event"];
    if (event) payload = { event, ...payload };
    if (!matches(t.filter, payload)) {
      this.record(tid, "skipped", "did not match the filter", payload);
      return { status: 202, body: "skipped" };
    }
    this.fire(t, payload);
    return { status: 202, body: "delivered" };
  }

  replay(runId: string): void {
    const r = this.db.prepare("SELECT * FROM trigger_runs WHERE id = ?").get(runId) as any;
    if (!r) throw new Error("no such run");
    const t = this.get(r.trigger_id);
    if (!t) throw new Error("trigger is gone");
    this.fire(t, json(r.payload, {}), true);
  }

  fire(t: Trigger, payload: any, replay = false, isFinal = false): boolean {
    const baseText = render(t.prompt, payload);
    const text = isFinal ? `${baseText}\n\nNote: This is the final scheduled run for "${t.name}".` : baseText;
    const summary = summarize(payload);
    // Check target chat and agent before queueing so broken targets fail cleanly with a reason.
    const preErr = !this.svc.chat(t.chatId)
      ? "chat not found"
      : !this.svc.agent(t.agentId)
        ? "agent missing or archived"
        : !this.svc.isMember(t.chatId, "agent", t.agentId)
          ? "agent is not in the chat"
          : "";
    if (preErr) {
      const rid = this.record(t.id, "failed", summary || text.slice(0, 120), payload, "", preErr);
      this.onRunOutcome(rid, t.id, false, preErr);
      return false;
    }
    this.svc.insertMessage({
      chatId: t.chatId,
      authorType: "system",
      authorId: "",
      kind: "trigger",
      body: `${t.name}${summary ? ": " + summary : ""}`,
      meta: { triggerId: t.id, replay, final: isFinal || undefined },
    });
    const d = this.svc.deliver({ agentId: t.agentId, chatId: t.chatId, fromType: "trigger", fromId: t.name, text, hop: 0, goalId: id("goal_") });
    if (!d) {
      const rid = this.record(t.id, "failed", summary || text.slice(0, 120), payload, "", "delivery failed");
      this.onRunOutcome(rid, t.id, false, "delivery failed");
      return false;
    }
    const rid = this.record(t.id, "delivered", summary || text.slice(0, 120), payload, d.id, "");
    // A delivery can settle synchronously inside deliver() (for example budget reached).
    const settled = this.svc.delivery(d.id);
    if (settled && (settled.state === "answered" || settled.state === "failed" || settled.state === "dropped")) {
      this.onRunOutcome(rid, t.id, settled.state === "answered", settled.error || "turn failed");
    }
    return true;
  }

  private record(tid: string, status: string, summary: string, payload: any, deliveryId = "", error = ""): string {
    const rid = id("run_");
    this.db
      .prepare("INSERT INTO trigger_runs(id, trigger_id, status, summary, payload, delivery_id, error, ts) VALUES(?,?,?,?,?,?,?,?)")
      .run(rid, tid, status, summary.slice(0, 300), JSON.stringify(payload ?? null).slice(0, 20000), deliveryId, error.slice(0, 200), now());
    return rid;
  }

  private onRunOutcome(runId: string, tid: string, ok: boolean, error: string): void {
    const t = this.get(tid);
    if (!t) return;
    if (ok) {
      this.db.prepare("UPDATE trigger_runs SET status = 'delivered', error = '' WHERE id = ?").run(runId);
      if (t.failStreak !== 0) this.db.prepare("UPDATE triggers SET fail_streak = 0 WHERE id = ?").run(tid);
      this.refreshScheduleCards(tid);
      this.svc.bus.emitEvent({ type: "trigger", chatId: t.chatId, trigger: this.get(tid) });
      return;
    }
    const reason = (error || "delivery failed").trim().slice(0, 200);
    this.db.prepare("UPDATE trigger_runs SET status = 'failed', error = ? WHERE id = ?").run(reason, runId);
    const streak = t.failStreak + 1;
    this.db.prepare("UPDATE triggers SET fail_streak = ? WHERE id = ?").run(streak, tid);
    if (t.enabled && streak >= MAX_FAIL_STREAK) {
      this.db.prepare("UPDATE triggers SET enabled = 0, paused_reason = 'failures' WHERE id = ?").run(tid);
      if (this.svc.chat(t.chatId)) {
        this.svc.insertMessage({
          chatId: t.chatId,
          authorType: "system",
          authorId: "",
          kind: "system",
          body: `Paused ${t.name} after ${MAX_FAIL_STREAK} failed runs. Last error: ${reason}.`,
          meta: { reason: "trigger_paused", triggerId: t.id, triggerName: t.name, lastError: reason, requestedBy: t.requestedBy, resumed: false },
        });
      }
    }
    this.refreshScheduleCards(tid);
    this.svc.bus.emitEvent({ type: "trigger", chatId: t.chatId, trigger: this.get(tid) });
  }

  private markPauseNoticesResumed(tid: string, chatId: string): void {
    const rows = this.db
      .prepare("SELECT id FROM messages WHERE chat_id = ? AND kind = 'system' AND json_extract(meta, '$.reason') = 'trigger_paused' AND json_extract(meta, '$.triggerId') = ?")
      .all(chatId, tid) as { id: string }[];
    for (const r of rows) this.svc.updateMessageMeta(r.id, { resumed: true });
  }

  /** Called every 20 s; fires each schedule at most once per wall-clock minute in its zone. */
  tick(at = new Date()): number {
    let fired = 0;
    for (const t of this.list()) {
      if (t.kind !== "schedule" || !t.enabled) continue;
      // One-off reminder: fires once at or after runAt, then marks itself ended.
      if (t.runAt > 0) {
        if (at.getTime() < t.runAt) continue;
        this.db.prepare("UPDATE triggers SET enabled = 0, paused_reason = 'ended' WHERE id = ?").run(t.id);
        this.refreshScheduleCards(t.id);
        this.svc.bus.emitEvent({ type: "trigger", chatId: t.chatId, trigger: this.get(t.id) });
        this.fire(t, { at: at.toISOString() }, false, false);
        fired++;
        continue;
      }
      if (t.untilTs > 0 && at.getTime() > t.untilTs) {
        this.db.prepare("UPDATE triggers SET enabled = 0, paused_reason = 'ended' WHERE id = ?").run(t.id);
        this.refreshScheduleCards(t.id);
        this.svc.bus.emitEvent({ type: "trigger", chatId: t.chatId, trigger: this.get(t.id) });
        continue;
      }
      const minute = wallMinuteKey(at, t.tz);
      const lr = this.db.prepare("SELECT last_run_minute FROM triggers WHERE id = ?").get(t.id) as any;
      if (alreadyRanMinute(lr?.last_run_minute ?? "", minute)) continue;
      if (!cronMatches(parseCron(t.schedule), at, t.tz)) continue;
      this.db.prepare("UPDATE triggers SET last_run_minute = ? WHERE id = ?").run(minute, t.id);
      const isFinal = t.untilTs > 0 && nextRun(t.schedule, t.tz, at, t.untilTs) === null;
      this.fire(t, { at: at.toISOString() }, false, isFinal);
      this.refreshScheduleCards(t.id);
      fired++;
    }
    return fired;
  }
  start(): void {
    this.timer = setInterval(() => this.tick(), 20_000);
    this.timer.unref();
  }
  stop(): void {
    clearInterval(this.timer);
    this.unsub?.();
  }
}

// ---------------------------------------------------------------- helpers
export function get(obj: any, path: string): any {
  return path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
}
/** filter: {"event": "issues", "action": "opened", "issue.labels.*.name": "bug"} — all must match. */
export function matches(filter: Record<string, any>, payload: any): boolean {
  for (const [path, want] of Object.entries(filter ?? {})) {
    if (path.includes(".*.")) {
      const [arr, rest] = path.split(".*.");
      const list = get(payload, arr);
      if (!Array.isArray(list) || !list.some((x) => String(get(x, rest)) === String(want))) return false;
    } else if (String(get(payload, path)) !== String(want)) return false;
  }
  return true;
}
/** "Look into {{issue.title}} ({{issue.html_url}})" */
export function render(tpl: string, payload: any): string {
  const out = tpl.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, p) => {
    const v = get(payload, p);
    return v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
  });
  return out.includes("{{") ? out : out;
}
function summarize(p: any): string {
  if (!p || typeof p !== "object") return "";
  const title = p.issue?.title ?? p.pull_request?.title ?? p.title ?? p.subject ?? p.text ?? "";
  const num = p.issue?.number ?? p.pull_request?.number;
  return (num ? `#${num} ` : "") + String(title).slice(0, 140);
}

export type Cron = [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
export function parseCron(expr: string): Cron {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) throw new Error("schedule needs 5 fields: minute hour day month weekday");
  const ranges: [number, number][] = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 7],
  ];
  return f.map((field, i) => {
    const [lo, hi] = ranges[i];
    const set = new Set<number>();
    for (const part of field.split(",")) {
      const [base, stepS] = part.split("/");
      const step = stepS ? Number(stepS) : 1;
      if (!Number.isInteger(step) || step < 1) throw new Error(`bad step in "${part}"`);
      let a = lo,
        b = hi;
      if (base !== "*") {
        const [x, y] = base.split("-").map(Number);
        if (!Number.isInteger(x) || (y !== undefined && !Number.isInteger(y))) throw new Error(`bad value "${part}"`);
        a = x;
        b = y ?? (stepS ? hi : x);
      }
      if (a < lo || b > hi || a > b) throw new Error(`"${part}" is out of range ${lo}-${hi}`);
      for (let v = a; v <= b; v += step) set.add(i === 4 && v === 7 ? 0 : v);
    }
    return set;
  }) as Cron;
}

// ---------------------------------------------------------------- time zones
const TZ_NAME_RE = /^(?:UTC|GMT|Etc\/GMT(?:[+-]\d{1,2})?|[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)+)$/;
const dtfCache = new Map<string, Intl.DateTimeFormat>();
const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const SHORT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const PLURAL_DAYS = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];
const pad2 = (n: number) => String(n).padStart(2, "0");

export function isValidTimeZone(tz: string): boolean {
  if (tz === "") return true;
  if (typeof tz !== "string" || tz.length > 100 || !TZ_NAME_RE.test(tz)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export interface ZonedParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number; // 0-59
  weekday: number; // 0 (Sun) - 6 (Sat)
}

function partsFormatter(tz: string): Intl.DateTimeFormat {
  let fmt = dtfCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
      hourCycle: "h23",
    });
    if (dtfCache.size > 200) dtfCache.clear();
    dtfCache.set(tz, fmt);
  }
  return fmt;
}

export function zonedParts(d: Date, tz = ""): ZonedParts {
  if (!tz) {
    return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), hour: d.getHours(), minute: d.getMinutes(), weekday: d.getDay() };
  }
  const parts = partsFormatter(tz).formatToParts(d);
  let year = 0,
    month = 0,
    day = 0,
    hour = 0,
    minute = 0,
    weekday = 0;
  for (const p of parts) {
    if (p.type === "year") year = Number(p.value);
    else if (p.type === "month") month = Number(p.value);
    else if (p.type === "day") day = Number(p.value);
    else if (p.type === "hour") hour = Number(p.value) % 24;
    else if (p.type === "minute") minute = Number(p.value);
    else if (p.type === "weekday") weekday = WEEKDAYS[p.value] ?? 0;
  }
  return { year, month, day, hour, minute, weekday };
}

function formatWallKey(p: ZonedParts): string {
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}`;
}

export function wallMinuteKey(d: Date, tz = ""): string {
  return formatWallKey(zonedParts(d, tz));
}

function parseWallMs(key: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(key);
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
}

/** True when this wall-clock minute already ran (including the repeated hour when clocks fall back). */
function alreadyRanMinute(lastRunMinute: string, wallMinute: string): boolean {
  if (!lastRunMinute) return false;
  if (lastRunMinute === wallMinute) return true;
  const lastMs = parseWallMs(lastRunMinute);
  const curMs = parseWallMs(wallMinute);
  if (lastMs !== null && curMs !== null) {
    const diff = lastMs - curMs;
    if (diff > 0 && diff <= 120 * 60_000) return true;
  }
  return false;
}

export function cronMatches(c: Cron, d: Date, tz = ""): boolean {
  const p = zonedParts(d, tz);
  return c[0].has(p.minute) && c[1].has(p.hour) && c[2].has(p.day) && c[3].has(p.month) && c[4].has(p.weekday);
}

/** Next UTC instant strictly after `after` when `expr` matches in `tz` (and <= `untilTs` if > 0). */
export function nextRun(expr: string, tz = "", after: Date = new Date(), untilTs = 0): Date | null {
  if (!isValidTimeZone(tz)) throw new Error(`unknown time zone "${tz}"`);
  const c = parseCron(expr);
  let t = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
  const maxLimit = after.getTime() + 5 * 366 * 86400_000;
  const limit = untilTs > 0 ? Math.min(untilTs, maxLimit) : maxLimit;
  while (t <= limit) {
    const p = zonedParts(new Date(t), tz);
    if (!c[3].has(p.month) || !c[2].has(p.day) || !c[4].has(p.weekday)) {
      // Jump safely toward the next local day without overshooting a DST shift.
      t += (p.hour < 22 ? (22 - p.hour) * 60 - p.minute : 60 - p.minute) * 60_000;
      continue;
    }
    if (!c[1].has(p.hour)) {
      const step = p.minute < 30 ? 30 - p.minute : 60 - p.minute;
      t += step * 60_000;
      continue;
    }
    if (!c[0].has(p.minute)) {
      t += 60_000;
      continue;
    }
    // Skip the second occurrence of a wall-clock minute during DST fall-back.
    const wk = formatWallKey(p);
    if (wallMinuteKey(new Date(t - 3600_000), tz) === wk || wallMinuteKey(new Date(t - 1800_000), tz) === wk) {
      t += 60_000;
      continue;
    }
    return new Date(t);
  }
  return null;
}

/** Plain-English summary of a 5-field cron schedule, optionally with time zone. */
export function describeCron(expr: string, tz = ""): string {
  const f = expr.trim().split(/\s+/);
  let words = expr.trim();
  try {
    const c = parseCron(expr);
    if (f.length === 5) {
      const [minF, hourF, domF, monF, dowF] = f;
      if (/^\d+$/.test(minF) && hourF === "*" && domF === "*" && monF === "*" && dowF === "*") {
        words = `Every hour at :${pad2(Number(minF))}`;
      } else if (/^\d+$/.test(minF) && /^\d+$/.test(hourF) && monF === "*") {
        const time = `${pad2(Number(hourF))}:${pad2(Number(minF))}`;
        if (domF === "*" && dowF === "*") {
          words = `Every day at ${time}`;
        } else if (domF === "*" && dowF !== "*") {
          const days = [1, 2, 3, 4, 5, 6, 0].filter((d) => c[4].has(d));
          if (days.length === 5 && [1, 2, 3, 4, 5].every((d) => c[4].has(d))) words = `Weekdays at ${time}`;
          else if (days.length === 1) words = `${PLURAL_DAYS[days[0]]} at ${time}`;
          else words = `${days.map((d) => SHORT_DAYS[d]).join(", ")} at ${time}`;
        } else if (/^\d+$/.test(domF) && dowF === "*") {
          words = `Monthly on day ${Number(domF)} at ${time}`;
        }
      }
    }
  } catch {}
  return tz ? `${words}, ${tz}` : `${words}, server time`;
}

/** Format a timestamp as "Tue 2 Dec, 08:00" in the given time zone. */
export function formatInZone(ts: number, tz = ""): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz || undefined,
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ts));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("weekday")} ${get("day")} ${get("month")}, ${pad2(Number(get("hour")) % 24)}:${get("minute")}`;
}

/** Format a date as "Fri 5 Dec" in the given time zone. */
export function formatDateInZone(ts: number, tz = ""): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz || undefined,
    weekday: "short",
    day: "numeric",
    month: "short",
  }).formatToParts(new Date(ts));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("weekday")} ${get("day")} ${get("month")}`;
}

/** Convert "YYYY-MM-DDTHH:MM(:SS)?" interpreted in `tz` to UTC epoch ms. */
export function zonedLocalToEpoch(localIso: string, tz = ""): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(localIso.trim());
  if (!m) return NaN;
  const [, yS, moS, dS, hS, miS, sS] = m;
  const y = Number(yS),
    mo = Number(moS),
    d = Number(dS),
    h = Number(hS),
    mi = Number(miS),
    sec = Number(sS ?? 0);
  if (!tz) return new Date(y, mo - 1, d, h, mi, sec, 0).getTime();
  const target = Date.UTC(y, mo - 1, d, h, mi, sec);
  let guess = target;
  for (let i = 0; i < 3; i++) {
    const p = zonedParts(new Date(guess), tz);
    const actual = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, sec);
    const diff = target - actual;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

/** Parse an ISO date-time string; if it has no offset, interpret it in `tz`. */
export function parseIsoInZone(iso: string, tz = ""): number {
  const s = iso.trim();
  if (!s) return NaN;
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) return Date.parse(s);
  return zonedLocalToEpoch(s, tz);
}

/** Shortest possible gap in minutes between two firings of a cron expression. */
export function minIntervalMinutes(c: Cron): number {
  const mins = [...c[0]].sort((a, b) => a - b);
  let best = Infinity;
  for (let i = 1; i < mins.length; i++) best = Math.min(best, mins[i] - mins[i - 1]);
  // Check wrap across an hour boundary when consecutive hours are enabled.
  const hasConsecutiveHours = [...c[1]].some((h) => c[1].has((h + 1) % 24));
  if (hasConsecutiveHours && mins.length) {
    best = Math.min(best, 60 - mins[mins.length - 1] + mins[0]);
  }
  return best;
}

export function describeTriggerSchedule(t: Pick<Trigger, "kind" | "schedule" | "tz" | "runAt">): string {
  if (t.kind !== "schedule") return "";
  if (t.runAt > 0) return `Once, ${formatInZone(t.runAt, t.tz)}${t.tz ? `, ${t.tz}` : ", server time"}`;
  return t.schedule ? describeCron(t.schedule, t.tz) : "";
}

export function nextTriggerRunAt(t: Pick<Trigger, "kind" | "enabled" | "schedule" | "tz" | "untilTs" | "runAt">, after = new Date()): number | null {
  if (t.kind !== "schedule" || !t.enabled) return null;
  if (t.runAt > 0) return t.runAt;
  if (!t.schedule) return null;
  try {
    return nextRun(t.schedule, t.tz, after, t.untilTs)?.getTime() ?? null;
  } catch {
    return null;
  }
}
