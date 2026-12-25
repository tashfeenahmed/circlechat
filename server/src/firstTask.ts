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

export const FIRST_MESSAGE_MAX = 2000;

/**
 * The owner wrote their first message on the control plane while the server was
 * being set up. Post it as theirs in the chat with the first agent, so the work is
 * under way when they open the workspace. Safe to call again with the same text: it
 * posts once, and never after the owner typed something here.
 */
export function deliverFirstMessage(db: DB, svc: Services, text: string): Message | null {
  const body = String(text ?? "").trim().slice(0, FIRST_MESSAGE_MAX);
  const owner = db.prepare("SELECT id, name FROM users ORDER BY created_at, rowid LIMIT 1").get() as { id: string; name: string } | undefined;
  const agent = db.prepare("SELECT id, name FROM agents ORDER BY created_at, rowid LIMIT 1").get() as { id: string; name: string } | undefined;
  if (!body || !owner || !agent) return null;
  const chatId = svc.dmWith(owner.id, agent.id);
  if (svc.userHasSentInChat(chatId, owner.id)) return null;
  const sent = db.prepare("SELECT body, json_extract(meta, '$.firstTask') AS kind FROM messages WHERE chat_id = ? AND author_type = 'user'").all(chatId) as { body: string; kind: string | null }[];
  if (sent.some((m) => m.kind !== "own" || m.body === body)) return null;
  db.prepare("DELETE FROM settings WHERE key = ?").run(FIRST_TASK_KEY);
  const who = owner.name.trim().split(/\s+/)[0];
  db.prepare("UPDATE messages SET body = ? WHERE chat_id = ? AND author_type = 'agent' AND json_extract(meta, '$.onboarding') = 1").run(
    `Hi${who ? " " + who : ""}! I'm ${agent.name}, your first agent. I'm starting on your message now.`,
    chatId,
  );
  return svc.post({ chatId, authorType: "user", authorId: owner.id, body, meta: { firstTask: "own" } });
}
