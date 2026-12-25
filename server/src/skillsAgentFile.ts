// SPDX-License-Identifier: AGPL-3.0-only
// The team's skills inside an exported agent file (.circlechat-agent.json), so an agent keeps its know-how.
import { MAX_SKILLS, cleanContent, type SkillStore } from "./skills.ts";

/** Stay well below the 5 MB limit of an agent file. */
const MAX_BYTES = 2 * 1024 * 1024;

export function exportLibrary(skills: SkillStore, agentId: string) {
  let left = MAX_BYTES;
  return skills
    .forAgent(agentId)
    .map((s) => ({ name: s.name, title: s.title, description: s.description, body: s.body, files: s.files }))
    .filter((s) => (left -= Buffer.byteLength(JSON.stringify(s))) >= 0);
}

/**
 * Add the skills of an imported agent. A skill that this workspace already has under that name stays as it
 * is. New ones are for the imported agent only, so a file from outside never changes how other agents work.
 */
export function importLibrary(skills: SkillStore, raw: unknown, agentId: string, userId: string): { added: number; warnings: string[] } {
  const warnings: string[] = [];
  let added = 0;
  if (!Array.isArray(raw)) return { added, warnings };
  for (const item of raw.slice(0, MAX_SKILLS)) {
    if (!item || typeof item !== "object") continue;
    const label = String(item.title ?? item.name ?? "A skill").slice(0, 80);
    try {
      const c = cleanContent(item);
      const old = skills.byName(item.name);
      if (old) {
        if (old.body !== c.body) warnings.push(`This workspace already has a skill "${old.name}" with other steps. It was not changed.`);
        else if (old.access === "chosen" && !old.agentIds.includes(agentId)) skills.update(old.id, { access: "chosen", agentIds: [...old.agentIds, agentId] }, { type: "user", id: userId });
        continue;
      }
      skills.create({ ...c, name: skills.freeName(String(item.name ?? c.title)), access: "chosen", agentIds: [agentId], source: "imported", note: "Came with an imported agent" }, { type: "user", id: userId });
      added++;
    } catch (e) {
      warnings.push(`${label}: ${(e as Error).message}`);
    }
  }
  return { added, warnings: warnings.slice(0, 20) };
}
