// SPDX-License-Identifier: AGPL-3.0-only
// People in the "@" list of a group chat.
import type { Agent, User } from "./api.ts";

export interface PersonHit {
  user: User;
  /** what "@" is followed by: the first name, or the whole name when that one is taken */
  handle: string;
}
export function mentionPeople(people: User[], agents: Agent[], q = ""): PersonHit[] {
  const slug = (s: string) => s.trim().normalize("NFC").replace(/\s+/g, "-").replace(/[^\p{L}\p{M}\p{N}_-]/gu, "");
  const first = (u: User) => slug(u.name.trim().split(/\s+/)[0]);
  const low = q.toLowerCase();
  return people
    .map((u) => {
      const f = first(u).toLowerCase();
      const taken = f.length < 2 || ["all", "everyone", "agents", "here"].includes(f) || agents.some((a) => a.handle === f) || people.some((o) => o.id !== u.id && first(o).toLowerCase() === f);
      return { user: u, handle: taken ? slug(u.name) : first(u) };
    })
    .filter((h) => h.handle.length > 1 && !agents.some((a) => a.handle === h.handle.toLowerCase()))
    .filter((h) => h.handle.toLowerCase().startsWith(low) || h.user.name.toLowerCase().split(/\s+/).some((w) => w.startsWith(low)));
}
