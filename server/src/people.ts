// SPDX-License-Identifier: AGPL-3.0-only
// Somebody leaves the company: end every way in, stop what runs for them, keep what they made.
// The row in `users` stays, with left_at set, so their name still stands next to their messages,
// files, tasks and pages. Being invited again with the same email gives the same person back.
import type { App } from "./app.ts";
import { now, type DB } from "./db.ts";
import type { Delivery } from "./services.ts";

function tx<T>(db: DB, run: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = run();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/** Sessions, API keys, notifications and reset links. Also done when somebody comes back, so nothing old works again. */
function endAccess(db: DB, uid: string, t: number): void {
  db.prepare("DELETE FROM sessions WHERE user_id = ?").run(uid);
  db.prepare("UPDATE api_keys SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").run(t, uid);
  db.prepare("DELETE FROM push_subscriptions WHERE user_id = ?").run(uid);
  db.prepare("UPDATE password_resets SET expires_at = 0 WHERE user_id = ? AND used_at IS NULL").run(uid);
}

/** The caller checks who may do this. Returns how many of their schedules were paused, or null when they were gone already. */
export function removePerson(app: App, uid: string, by: string): { paused: number } | null {
  const { db, svc } = app;
  const t = now();
  let groups: string[] = [];
  const gone = tx(db, () => {
    const r = db.prepare("UPDATE users SET left_at = ?, left_by = ?, pass_hash = '' WHERE id = ? AND left_at IS NULL AND role != 'owner'").run(t, by, uid);
    if (Number(r.changes) !== 1) return false;
    const { email } = db.prepare("SELECT email FROM users WHERE id = ?").get(uid) as { email: string };
    endAccess(db, uid, t);
    // links they made and may still have: a colleague's reset link is that colleague's account
    db.prepare("UPDATE password_resets SET expires_at = 0 WHERE created_by = ? AND used_at IS NULL").run(uid);
    db.prepare("UPDATE invites SET revoked_at = ? WHERE used_at IS NULL AND revoked_at IS NULL AND (created_by = ? OR email = ?)").run(t, uid, email);
    db.prepare("DELETE FROM telegram_link_codes WHERE created_by = ? AND used_at IS NULL").run(uid);
    // sign-ins to an app that they started and did not finish
    db.prepare("DELETE FROM oauth_states WHERE json_extract(meta, '$.userId') = ?").run(uid);
    db.prepare("DELETE FROM catalog_states WHERE user_id = ?").run(uid);
    // Out of the group chats. Their own chats, and groups with no other person, wait for them.
    groups = (
      db
        .prepare(
          `SELECT m.chat_id AS id FROM chat_members m JOIN chats c ON c.id = m.chat_id
            WHERE m.member_type = 'user' AND m.member_id = ? AND c.kind != 'dm'
              AND EXISTS (SELECT 1 FROM chat_members o JOIN users u ON u.id = o.member_id
                           WHERE o.chat_id = m.chat_id AND o.member_type = 'user' AND u.left_at IS NULL)`,
        )
        .all(uid) as { id: string }[]
    ).map((g) => g.id);
    for (const g of groups) db.prepare("DELETE FROM chat_members WHERE chat_id = ? AND member_type = 'user' AND member_id = ?").run(g, uid);
    return true;
  });
  if (!gone) return null;

  app.bus.emitEvent({ type: "person", userId: uid, left: true }); // the open connections end here (server.ts)
  // Telegram on their own phone, linked by them, is a way in too
  const phones = db
    .prepare(
      `SELECT b.id FROM bridges b JOIN telegram_link_codes l ON l.linked_bridge_id = b.id
        WHERE b.kind = 'telegram' AND l.created_by = ? AND json_extract(b.config, '$.type') = 'private'`,
    )
    .all(uid) as { id: string }[];
  for (const p of phones) app.telegram.unlinkChat(p.id);

  const name = svc.authorName("user", uid);
  for (const g of groups) {
    app.bus.emitEvent({ type: "chat", chat: svc.chat(g) });
    svc.insertMessage({ chatId: g, authorType: "system", authorId: "", kind: "system", body: `${name} left the workspace.`, meta: { reason: "person_left", userId: uid } });
  }
  const paused = app.triggers.pauseFor(uid);
  stopWork(app, uid);
  return { paused };
}

/** Work they asked for, also when an agent passed it on or one of their schedules started it. */
function stopWork(app: App, uid: string): void {
  const { db, svc } = app;
  const theirs = (d: Delivery): boolean => {
    if (d.fromType === "user") return d.fromId === uid;
    if (d.fromType === "agent") {
      const first = svc.message(d.goalId);
      return first?.authorType === "user" && first.authorId === uid;
    }
    const t = db.prepare("SELECT trigger_id AS id FROM trigger_runs WHERE delivery_id = ?").get(d.id) as { id: string } | undefined;
    const trigger = t && app.triggers.get(t.id);
    return !!trigger && app.triggers.whoLeft(trigger) === uid;
  };
  for (const { id } of db.prepare("SELECT id FROM deliveries WHERE state = 'queued'").all() as { id: string }[]) {
    const d = svc.delivery(id);
    if (d && theirs(d)) svc.setDeliveryState(id, "dropped", "the person who asked for this has left");
  }
  const stopped = app.runtime.cancelTurns(theirs);
  for (const ap of svc.approvals("pending")) {
    const asked = ap.detail?.requester?.type === "user" && ap.detail.requester.id === uid;
    if (!asked && !stopped.some((s) => s.agentId === ap.agentId && s.chatId === ap.chatId)) continue;
    svc.decideApproval(ap.id, "cancelled", "", "system");
    const card = db.prepare("SELECT id FROM messages WHERE kind = 'approval' AND json_extract(meta, '$.approvalId') = ?").get(ap.id) as { id: string } | undefined;
    if (card) svc.updateMessageMeta(card.id, { state: "cancelled" });
  }
}

/** The person who had this email and left, if there is one. */
export function personWhoLeft(db: DB, email: string): string {
  return (db.prepare("SELECT id FROM users WHERE email = ? AND left_at IS NOT NULL").get(email) as { id: string } | undefined)?.id ?? "";
}

/** They are back: same person, new way in. Call it inside a transaction, and emit "person" after it. */
export function bringBack(db: DB, uid: string, p: { name: string; passHash: string; role: string }): void {
  endAccess(db, uid, now());
  db.prepare("UPDATE users SET left_at = NULL, left_by = '', name = ?, pass_hash = ?, role = ? WHERE id = ? AND left_at IS NOT NULL").run(p.name, p.passHash, p.role, uid);
}
