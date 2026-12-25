// SPDX-License-Identifier: AGPL-3.0-only
// Ready-made skills: much-used public skills with an open licence, copied unchanged into
// server/ready-skills by tools/ready-skills.ts. Nothing is downloaded while the server runs.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSkillMd, type SkillTextFile } from "./skills.ts";

export interface ReadySkill {
  name: string;
  title: string;
  /** one plain line for people; agents get the author's own description */
  short: string;
  by: string;
  installs: string;
  license: string;
  url: string;
  /** one of the three that a new, empty library offers first */
  first?: boolean;
  files: string[];
}

const DIR = join(import.meta.dirname, "..", "ready-skills");
export const READY_SKILLS: ReadySkill[] = JSON.parse(readFileSync(join(DIR, "index.json"), "utf8"));

const intro = (r: ReadySkill) =>
  `> By ${r.by}, ${r.license} licence: ${r.url}
>
> In CircleChat: first look for facts with \`chat_search\`, \`recall\` and \`page_list\`, and save a long result as a page. If the text names a file, an app or a command that you do not have, use what you have or ask a person. Send, publish or pay only after a person says yes.`;

/** The full skill, as it is added to the library. */
export function readySkill(r: ReadySkill): { name: string; title: string; description: string; body: string; files: SkillTextFile[] } {
  const read = (f: string) => readFileSync(join(DIR, r.name, f), "utf8");
  const { description, body } = parseSkillMd(read("SKILL.md"), r.name);
  return { name: r.name, title: r.title, description, body: `${intro(r)}\n\n${body}`, files: r.files.map((path) => ({ path, content: read(path) })) };
}
