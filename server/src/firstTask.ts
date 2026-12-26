// SPDX-License-Identifier: AGPL-3.0-only
// A first task that a new hosted workspace runs for its owner on first open, so the
// first screen shows the agent doing real work instead of an empty chat.
//
// The seed file asks for it (`firstTask: "plan-week"`). applySeed stores one pending
// row in settings; the first time the owner loads their chats the row is claimed
// (deleted) and the task is posted in the owner's direct chat with the first agent,
// through the normal message path. The claim is a single DELETE, so it runs once.
// Existing workspaces never get the row (seeding runs only on an empty workspace).
import type { DB } from "./db.ts";
import { getSetting, setSetting } from "./db.ts";
import type { Services, Message } from "./services.ts";

export const FIRST_TASK_KEY = "first_task";

interface Pending {
  chatId: string;
  ownerId: string;
  taskId: string;
  body: string;
}

/** The first tasks a seed can ask for. Each needs no input, so the agent can answer at once. */
export function firstTaskBody(taskId: string, workspace: string): string | null {
  const place = String(workspace || "").trim().slice(0, 60);
  if (taskId === "plan-week") {
    return (
      `Plan my week${place ? ` at ${place}` : ""}. Give me a simple Monday to Friday plan with one main goal and two small tasks for each day. ` +
      `Keep it short. Then ask me one question so the next plan fits me better.`
    );
  }
  return null;
}

export function queueFirstTask(db: DB, p: Pending): void {
  setSetting(db, FIRST_TASK_KEY, JSON.stringify(p));
}

/**
 * Start the pending first task if `uid` is the owner it was made for. Returns the
 * posted message, or null when there is nothing to do. Safe to call on every request.
 */
export function startFirstTask(db: DB, svc: Services, uid: string): Message | null {
  const raw = getSetting(db, FIRST_TASK_KEY);
  if (!raw) return null;
  let p: Pending;
  try {
    p = JSON.parse(raw);
  } catch {
    db.prepare("DELETE FROM settings WHERE key = ?").run(FIRST_TASK_KEY);
    return null;
  }
  if (p.ownerId !== uid) return null;
  // claim it: only the request that deletes the row posts the task
  const claimed = db.prepare("DELETE FROM settings WHERE key = ? AND value = ?").run(FIRST_TASK_KEY, raw);
  if (Number(claimed.changes) !== 1) return null;
  const chat = svc.chat(p.chatId);
  if (!chat || !svc.isMember(p.chatId, "user", uid) || svc.chatAgents(p.chatId).length === 0) return null;
  // someone already typed here: their own words come first, skip the starter run
  if (svc.userHasSentInChat(p.chatId, uid)) return null;
  return svc.post({ chatId: p.chatId, authorType: "user", authorId: uid, body: p.body, meta: { firstTask: p.taskId } });
}

export const SETUP_MESSAGES_MAX = 50;
export const SETUP_MESSAGE_LENGTH = 2000;

/**
 * The owner wrote these on the control plane while the server was being set up.
 * Each one is posted as their own message, in order, but the agent gets them all in
 * one turn: it reads everything first and answers once. Every message has an id, so
 * sending the same ones again changes nothing. Returns how many were new.
 */
export function deliverSetupMessages(db: DB, svc: Services, input: unknown): number {
  const owner = db.prepare("SELECT id, name FROM users WHERE left_at IS NULL ORDER BY created_at, rowid LIMIT 1").get() as { id: string; name: string } | undefined;
  const agent = db.prepare("SELECT id, name FROM agents ORDER BY created_at, rowid LIMIT 1").get() as { id: string; name: string } | undefined;
  if (!owner || !agent || !Array.isArray(input)) return 0;
  const seen = new Set((db.prepare("SELECT json_extract(meta, '$.setupId') AS id FROM messages WHERE json_extract(meta, '$.setupId') IS NOT NULL").all() as { id: string }[]).map((r) => r.id));
  const fresh: { id: string; body: string }[] = [];
  for (const m of input.slice(0, SETUP_MESSAGES_MAX)) {
    const sid = String(m?.id ?? "").slice(0, 64);
    const body = String(m?.text ?? "").trim().slice(0, SETUP_MESSAGE_LENGTH);
    if (!sid || !body || seen.has(sid)) continue;
    seen.add(sid);
    fresh.push({ id: sid, body });
  }
  if (!fresh.length) return 0;
  const chatId = svc.dmWith(owner.id, agent.id);
  const who = owner.name.trim().split(/\s+/)[0];
  // all or nothing: a message is never shown without the agent getting it
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM settings WHERE key = ?").run(FIRST_TASK_KEY);
    db.prepare("UPDATE messages SET body = ? WHERE chat_id = ? AND author_type = 'agent' AND json_extract(meta, '$.onboarding') = 1").run(
      `Hi${who ? " " + who : ""}! I'm ${agent.name}, your first agent. I'm starting on your ${fresh.length > 1 ? "messages" : "message"} now.`,
      chatId,
    );
    const posted = fresh.map((m) =>
      svc.insertMessage({ chatId, authorType: "user", authorId: owner.id, kind: "text", body: m.body, meta: { firstTask: "own", setupId: m.id } }),
    );
    const last = posted[posted.length - 1];
    svc.deliver({
      agentId: agent.id,
      chatId,
      fromType: "user",
      fromId: owner.id,
      text: fresh.length === 1 ? last.body : together(fresh.map((m) => m.body)),
      hop: 0,
      goalId: last.id,
      sourceMessageId: last.id,
    });
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  return fresh.length;
}

function together(bodies: string[]): string {
  return [
    `These ${bodies.length} messages were sent one after another, before you were online. Read all of them first. If a later message changes an earlier one, follow the later one. Then do the work and answer everything in one reply.`,
    ...bodies.map((b, n) => `Message ${n + 1}:\n${b}`),
  ].join("\n\n");
}
