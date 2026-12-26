// SPDX-License-Identifier: AGPL-3.0-only
// Skills library: written know-how for one kind of task that every agent (or chosen agents) can use.
// Holds the store with versions, the SKILL.md format, and what agents see of the list.
import type { DB } from "./db.ts";
import { foldText, json, now } from "./db.ts";
import { id } from "./crypto.ts";
import type { Bus } from "./bus.ts";
import { looksSecret, searchTerms, type Services } from "./services.ts";
import { validateSkillPath } from "./importer.ts";
import { writeZip } from "./zip.ts";

export const MAX_SKILLS = 300;
export const MAX_SKILL_NAME = 48;
export const MAX_SKILL_TITLE = 80;
export const MAX_SKILL_DESCRIPTION = 1024;
export const MAX_SKILL_BODY = 60_000;
export const MAX_LIBRARY_FILES = 20;
export const MAX_LIBRARY_FILE_BYTES = 100 * 1024;
export const MAX_LIBRARY_TOTAL_BYTES = 300 * 1024;
export const MAX_SKILL_VERSIONS = 50;
/** The prompt names at most this many skills; skill_list finds the rest. */
export const PROMPT_SKILLS = 24;
const PROMPT_DESCRIPTION = 160;

export type SkillSource = "written" | "agent" | "ready" | "imported";
export type Actor = { type: "user" | "agent"; id: string };

export interface SkillTextFile {
  path: string;
  content: string;
}
export interface SkillContent {
  title: string;
  description: string;
  body: string;
  files: SkillTextFile[];
}
export interface Skill extends SkillContent {
  id: string;
  name: string;
  source: SkillSource;
  sourceUrl: string;
  enabled: boolean;
  access: "all" | "chosen";
  agentIds: string[];
  version: number;
  createdBy: Actor & { name: string };
  updatedBy: Actor & { name: string };
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
  lastUsedBy: { id: string; name: string } | null;
}
export interface SkillVersion extends SkillContent {
  n: number;
  author: Actor & { name: string };
  note: string;
  ts: number;
}

/** A problem a person can fix. `status` is what the API answers. */
export class SkillError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const SECRET_TEXT = "This skill has text that looks like a password or key, so it was not saved. Take it out first. Keys belong in Settings, not in a skill.";

// Skills often hold sample commands. "--password=mypassword", "password=$PW" or "password=None" is no secret.
const SAMPLE_PASSWORD =
  /\bpassword\s*[:=]\s*["'`]?(?:(?:your|my|user|owner|new|old|the|a|some)?[-_ ]?(?:password|passwd|secret)\d{0,3}\b|[$<{[*]|x{3,}|\.{3}|changeme\b|example\b|none\b|null\b|undefined\b|true\b|false\b|str\b|string\b|[a-z_]\w*(?:\.\w+)*[([]|(?:os|process|env|args|config|self|this)\.)/gi;
const holdsSecret = (text: string): boolean => looksSecret(text.replace(SAMPLE_PASSWORD, " "));

export function slugName(raw: string): string {
  return String(raw ?? "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[\u0300-\u036f'’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, MAX_SKILL_NAME)
    .replace(/^-+|-+$/g, "");
}
/** "/Refund-Replies " -> "refund-replies" */
const wantedName = (raw: unknown) => String(raw ?? "").trim().replace(/^\//, "").toLowerCase();

const SCRIPT = /\.(sh|bash|zsh|fish|py|js|mjs|cjs|ts|rb|pl|php|ps1|bat|cmd|command|lua|r|applescript)$/i;
export const isScript = (f: SkillTextFile) => SCRIPT.test(f.path) || f.content.startsWith("#!");

function cleanFiles(raw: unknown): SkillTextFile[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new SkillError("files must be a list of { path, content }");
  if (raw.length > MAX_LIBRARY_FILES) throw new SkillError(`A skill can have at most ${MAX_LIBRARY_FILES} files.`);
  const out: SkillTextFile[] = [];
  let total = 0;
  for (const f of raw) {
    if (!f || typeof f !== "object" || typeof f.content !== "string") throw new SkillError("Each file needs a path and text content.");
    let path: string;
    try {
      path = validateSkillPath(f.path);
    } catch {
      throw new SkillError(`The file name "${String(f.path ?? "").slice(0, 80)}" is not allowed.`);
    }
    if (path.toLowerCase() === "skill.md") throw new SkillError("SKILL.md holds the steps. Put them in the steps, not in a file.");
    // two paths that are the same on a Mac or Windows disk, or a file that is also a folder
    const low = path.toLowerCase();
    if (out.some((o) => o.path.toLowerCase() === low || o.path.toLowerCase().startsWith(low + "/") || low.startsWith(o.path.toLowerCase() + "/")))
      throw new SkillError(`The file "${path}" is there twice.`);
    if (f.content.includes("\0")) throw new SkillError(`"${path}" is not a text file. Skills can only hold text files.`);
    const size = Buffer.byteLength(f.content, "utf8");
    total += size;
    if (size > MAX_LIBRARY_FILE_BYTES) throw new SkillError(`"${path}" is too large. A file can be up to 100 kB.`);
    if (total > MAX_LIBRARY_TOTAL_BYTES) throw new SkillError("The files are too large together. A skill can hold up to 300 kB.");
    out.push({ path, content: f.content });
  }
  return out;
}

/** Check and tidy what a person, an agent or an import wants to store. Throws a SkillError in plain words. */
export function cleanContent(raw: { title?: unknown; description?: unknown; body?: unknown; files?: unknown }): SkillContent {
  const line = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();
  const title = line(raw.title);
  const description = line(raw.description);
  const body = String(raw.body ?? "").replace(/\r\n?/g, "\n").replaceAll("\0", "").trim();
  if (!title) throw new SkillError("Give the skill a name.");
  if (title.length > MAX_SKILL_TITLE) throw new SkillError(`The name can have at most ${MAX_SKILL_TITLE} characters.`);
  if (!description) throw new SkillError("Say when to use this skill. Agents choose skills by that text.");
  if (description.length > MAX_SKILL_DESCRIPTION) throw new SkillError(`"When to use it" can have at most ${MAX_SKILL_DESCRIPTION} characters.`);
  if (!body) throw new SkillError("Write the steps.");
  if (body.length > MAX_SKILL_BODY) throw new SkillError(`The steps can have at most ${MAX_SKILL_BODY} characters.`);
  const files = cleanFiles(raw.files);
  if ([title, description, body, ...files.flatMap((f) => [f.path, f.content])].some(holdsSecret)) throw new SkillError(SECRET_TEXT);
  return { title, description, body, files };
}

const sameContent = (a: SkillContent, b: SkillContent) =>
  a.title === b.title && a.description === b.description && a.body === b.body && JSON.stringify(a.files) === JSON.stringify(b.files);

// ------------------------------------------------------------ SKILL.md

/** Read the part of YAML that SKILL.md files use: plain, quoted and block text, one level of nesting. */
function parseFrontMatter(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = text.split("\n");
  let parent = "";
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)([A-Za-z0-9_-]+):(?:\s+(.*)|\s*)$/.exec(lines[i]);
    if (!m) continue;
    const indent = m[1].length;
    if (indent === 0) parent = "";
    else if (!parent) continue;
    const key = (parent ? parent + "." : "") + m[2].toLowerCase();
    let v = (m[3] ?? "").trim();
    const block = /^([|>])[+-]?\d*$/.exec(v);
    const rest: string[] = [];
    const more = () => {
      while (i + 1 < lines.length && (/^\s*$/.test(lines[i + 1]) || /^\s*/.exec(lines[i + 1])![0].length > indent)) rest.push(lines[++i].trim());
    };
    if (block) {
      more();
      v = block[1] === "|" ? rest.join("\n") : rest.join(" ");
    } else if (!v) {
      if (indent === 0) parent = m[2].toLowerCase();
      continue;
    } else if (v.startsWith('"')) {
      if (!/^"(?:[^"\\]|\\.)*"/.test(v)) (more(), (v = [v, ...rest].join(" ")));
      const q = /^"((?:[^"\\]|\\.)*)"/.exec(v);
      v = q ? json<string>(`"${q[1]}"`, q[1]) : v.slice(1);
    } else if (v.startsWith("'")) {
      const q = /^'((?:[^']|'')*)'/.exec(v);
      v = q ? q[1].replaceAll("''", "'") : v.slice(1);
    } else {
      more(); // plain text can go on in the next, deeper lines
      v = [v, ...rest].join(" ").replace(/\s+#.*$/, "");
    }
    out[key] = v.trim();
  }
  return out;
}

const humanTitle = (name: string) => {
  const s = name.replace(/-/g, " ").trim();
  return s ? s[0].toUpperCase() + s.slice(1) : "";
};

/** Read a SKILL.md. `fallback` names the skill when the file has no name of its own (a folder or file name). */
export function parseSkillMd(text: string, fallback = ""): { name: string; title: string; description: string; body: string } {
  const src = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const fm = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(src);
  const meta = fm ? parseFrontMatter(fm[1]) : {};
  const body = (fm ? src.slice(fm[0].length) : src).trim();
  const heading = /^#\s+(.+)$/m.exec(body)?.[1]?.trim() ?? "";
  const name = slugName(meta.name || fallback || heading);
  const title = (meta["metadata.title"] || meta.title || heading || humanTitle(name)).slice(0, MAX_SKILL_TITLE);
  return { name, title, description: (meta.description ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_SKILL_DESCRIPTION), body };
}

export function formatSkillMd(s: { name: string; title: string; description: string; body: string }): string {
  // JSON strings are valid YAML, so quotes and colons in the text are safe
  return `---\nname: ${s.name}\ndescription: ${JSON.stringify(s.description)}\nmetadata:\n  title: ${JSON.stringify(s.title)}\n---\n\n${s.body}\n`;
}

/** The skill as other tools expect it: a SKILL.md, or a zip with its folder when it has files. */
export function exportSkill(s: Skill): { filename: string; mime: string; data: Buffer } {
  const md = formatSkillMd(s);
  if (!s.files.length) return { filename: `${s.name}.md`, mime: "text/markdown; charset=utf-8", data: Buffer.from(md, "utf8") };
  const files = [{ path: `${s.name}/SKILL.md`, content: md }, ...s.files.map((f) => ({ path: `${s.name}/${f.path}`, content: f.content }))];
  return { filename: `${s.name}.zip`, mime: "application/zip", data: writeZip(files) };
}

// ------------------------------------------------------------ store

export class SkillStore {
  private db: DB;
  private svc: Services;
  private bus: Bus;
  constructor(db: DB, svc: Services, bus: Bus) {
    this.db = db;
    this.svc = svc;
    this.bus = bus;
  }

  private actor(type: string, aid: string): Actor & { name: string } {
    const name =
      type === "agent"
        ? ((this.db.prepare("SELECT name FROM agents WHERE id = ?").get(aid) as any)?.name ?? "an agent")
        : ((this.db.prepare("SELECT name FROM users WHERE id = ?").get(aid) as any)?.name ?? "someone");
    return { type: type as Actor["type"], id: aid, name };
  }
  private row(r: any): Skill {
    return {
      id: r.id,
      name: r.name,
      title: r.title,
      description: r.description,
      body: r.body,
      files: json(r.files, []),
      source: r.source,
      sourceUrl: r.source_url,
      enabled: !!r.enabled,
      access: r.access,
      agentIds: json(r.agent_ids, []),
      version: r.version,
      createdBy: this.actor(r.created_by_type, r.created_by_id),
      updatedBy: this.actor(r.updated_by_type, r.updated_by_id),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      lastUsedAt: r.last_used_at ?? null,
      lastUsedBy: r.last_used_by ? { id: r.last_used_by, name: this.actor("agent", r.last_used_by).name } : null,
    };
  }

  /** Every skill, A to Z. With a query: all words must be in the name, title, "when to use it" or steps. */
  list(query = ""): Skill[] {
    const terms = searchTerms(query);
    return (this.db.prepare("SELECT * FROM skills ORDER BY title COLLATE NOCASE, name").all() as any[])
      .filter((r) => {
        const hay = foldText(`${r.name}\n${r.title}\n${r.description}\n${r.body}`);
        return terms.every((t) => hay.includes(t));
      })
      .map((r) => this.row(r));
  }
  get(sid: string): Skill | undefined {
    const r = this.db.prepare("SELECT * FROM skills WHERE id = ?").get(sid);
    return r ? this.row(r) : undefined;
  }
  byName(name: unknown): Skill | undefined {
    const r = this.db.prepare("SELECT * FROM skills WHERE name = ?").get(wantedName(name));
    return r ? this.row(r) : undefined;
  }
  /** `name`, or `name-2`, `name-3`… when it is taken. */
  freeName(raw: string): string {
    const base = slugName(raw) || "skill";
    for (let n = 1; ; n++) {
      const end = n === 1 ? "" : `-${n}`;
      const name = base.slice(0, MAX_SKILL_NAME - end.length).replace(/-+$/, "") + end;
      if (!this.byName(name)) return name;
    }
  }
  private checkName(raw: unknown, self = ""): string {
    const name = wantedName(raw);
    if (!name || name !== slugName(name)) throw new SkillError("The short name can only have small letters, numbers and dashes, like refund-replies.");
    const other = this.byName(name);
    if (other && other.id !== self) throw new SkillError(`There is already a skill with the short name "${name}". Choose another one.`, 409);
    return name;
  }
  private access(access: unknown, agentIds: unknown): { access: "all" | "chosen"; ids: string[] } {
    if (access !== "all" && access !== "chosen") throw new SkillError("access must be all or chosen");
    if (access === "all") return { access, ids: [] };
    if (!Array.isArray(agentIds)) throw new SkillError("agentIds must be a list");
    const ids = [...new Set(agentIds.map(String))];
    for (const a of ids) if (!this.db.prepare("SELECT 1 FROM agents WHERE id = ?").get(a)) throw new SkillError("One of the agents does not exist.");
    if (!ids.length) throw new SkillError("Choose at least one agent, or let all agents use it.");
    return { access, ids };
  }
  private changed(skillId: string, deleted = false): void {
    this.bus.emitEvent({ type: "skill", skillId, ...(deleted ? { deleted } : {}) });
  }

  create(
    input: { name?: unknown; title?: unknown; description?: unknown; body?: unknown; files?: unknown; access?: unknown; agentIds?: unknown; source?: SkillSource; sourceUrl?: string; note?: string },
    by: Actor,
  ): Skill {
    const c = cleanContent(input);
    const asked = String(input.name ?? "").trim();
    const name = asked ? this.checkName(asked) : this.freeName(c.title);
    const acc = input.access === undefined ? { access: "all", ids: [] as string[] } : this.access(input.access, input.agentIds);
    if ((this.db.prepare("SELECT COUNT(*) AS n FROM skills").get() as any).n >= MAX_SKILLS) throw new SkillError("The library is full. Delete skills you no longer use.");
    const sid = id("sk_");
    const ts = now();
    this.db
      .prepare(
        `INSERT INTO skills(id, name, title, description, body, files, source, source_url, access, agent_ids, version, created_by_type, created_by_id, updated_by_type, updated_by_id, created_at, updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,1,?,?,?,?,?,?)`,
      )
      .run(sid, name, c.title, c.description, c.body, JSON.stringify(c.files), input.source ?? "written", input.sourceUrl ?? "", acc.access, JSON.stringify(acc.ids), by.type, by.id, by.type, by.id, ts, ts);
    this.saveVersion(sid, 1, c, by, input.note || "Created", ts);
    this.changed(sid);
    return this.get(sid)!;
  }

  /** Change a skill. New text makes a new version; on/off, access and the short name do not. */
  update(
    sid: string,
    patch: { name?: unknown; title?: unknown; description?: unknown; body?: unknown; files?: unknown; enabled?: unknown; access?: unknown; agentIds?: unknown; baseVersion?: unknown; note?: string },
    by: Actor,
  ): Skill {
    const s = this.get(sid);
    if (!s) throw new SkillError("This skill was deleted.", 404);
    if (patch.baseVersion !== undefined && Number(patch.baseVersion) !== s.version)
      throw new SkillError("Someone changed this skill in the meantime. Open it again to see the new text.", 409);
    const { title, description, body, files } = patch;
    const next: SkillContent =
      title === undefined && description === undefined && body === undefined && files === undefined
        ? { title: s.title, description: s.description, body: s.body, files: s.files }
        : cleanContent({ title: title ?? s.title, description: description ?? s.description, body: body ?? s.body, files: files ?? s.files });
    const name = patch.name === undefined ? s.name : this.checkName(patch.name, sid);
    const acc = patch.access === undefined ? { access: s.access, ids: s.agentIds } : this.access(patch.access, patch.agentIds);
    const enabled = patch.enabled === undefined ? s.enabled : patch.enabled === true;
    const text = !sameContent(s, next);
    const version = text ? s.version + 1 : s.version;
    const ts = now();
    this.db
      .prepare("UPDATE skills SET name = ?, title = ?, description = ?, body = ?, files = ?, enabled = ?, access = ?, agent_ids = ?, version = ? WHERE id = ?")
      .run(name, next.title, next.description, next.body, JSON.stringify(next.files), enabled ? 1 : 0, acc.access, JSON.stringify(acc.ids), version, sid);
    if (text) {
      this.db.prepare("UPDATE skills SET updated_by_type = ?, updated_by_id = ?, updated_at = ? WHERE id = ?").run(by.type, by.id, ts, sid);
      this.saveVersion(sid, version, next, by, patch.note ?? "", ts);
    }
    this.changed(sid);
    return this.get(sid)!;
  }

  private saveVersion(sid: string, n: number, c: SkillContent, by: Actor, note: string, ts: number): void {
    this.db
      .prepare("INSERT INTO skill_versions(id, skill_id, n, title, description, body, files, author_type, author_id, note, ts) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .run(id("skv_"), sid, n, c.title, c.description, c.body, JSON.stringify(c.files), by.type, by.id, note.slice(0, 200), ts);
    this.db.prepare("DELETE FROM skill_versions WHERE skill_id = ? AND n <= ?").run(sid, n - MAX_SKILL_VERSIONS);
  }
  versions(sid: string): SkillVersion[] {
    return (this.db.prepare("SELECT * FROM skill_versions WHERE skill_id = ? ORDER BY n DESC").all(sid) as any[]).map((r) => ({
      n: r.n,
      title: r.title,
      description: r.description,
      body: r.body,
      files: json(r.files, []),
      author: this.actor(r.author_type, r.author_id),
      note: r.note,
      ts: r.ts,
    }));
  }
  restore(sid: string, n: number, by: Actor): Skill {
    const v = this.versions(sid).find((x) => x.n === n);
    if (!v) throw new SkillError("That version is gone.", 404);
    return this.update(sid, { title: v.title, description: v.description, body: v.body, files: v.files, note: `Back to version ${n}` }, by);
  }
  delete(sid: string): void {
    if (this.db.prepare("DELETE FROM skills WHERE id = ?").run(sid).changes) this.changed(sid, true);
  }

  // ------------------------------------------------------------ what agents see
  mayUse(s: Skill, agentId: string): boolean {
    return s.enabled && (s.access === "all" || s.agentIds.includes(agentId));
  }
  forAgent(agentId: string, query = ""): Skill[] {
    return this.list(query).filter((s) => this.mayUse(s, agentId));
  }
  noteUsed(sid: string, agentId: string): void {
    this.db.prepare("UPDATE skills SET last_used_at = ?, last_used_by = ? WHERE id = ?").run(now(), agentId, sid);
    this.changed(sid);
  }

  /**
   * The skills part of an agent's prompt. A new session gets the list. A running session gets only what
   * changed since it last looked (`seen` is what this returned before; "" for a session from an older version).
   */
  promptNote(agentId: string, primed: boolean, seen: string): { text: string; seen: string } {
    const all = this.forAgent(agentId);
    const state: Record<string, string> = Object.fromEntries(all.map((s) => [s.name, `${s.id}:${s.version}`]));
    const next = JSON.stringify(state);
    if (primed && seen === next) return { text: "", seen: next };
    const line = (s: Skill) => `- ${s.name}: ${s.description.length > PROMPT_DESCRIPTION ? s.description.slice(0, PROMPT_DESCRIPTION - 1).trimEnd() + "…" : s.description}`;
    const lines = (list: Skill[]) => list.slice(0, PROMPT_SKILLS).map(line).join("\n") + (list.length > PROMPT_SKILLS ? "\n- There are more: find them with skill_list { query }." : "");
    const old = primed && seen ? json<Record<string, string> | null>(seen, null) : null;
    if (!old) return { text: all.length ? `Skills of this team:\n${lines(this.recentFirst(all))}` : "", seen: next };
    const fresh = all.filter((s) => old[s.name] !== state[s.name]);
    const gone = Object.keys(old).filter((n) => !state[n]);
    const parts = [
      fresh.length ? `New or changed (read again before you use them):\n${lines(fresh)}` : "",
      gone.length ? `No longer available, do not use: ${gone.slice(0, 40).join(", ")}.` : "",
    ].filter(Boolean);
    return { text: parts.length ? `The team's skills changed since your last turn.\n${parts.join("\n")}` : "", seen: next };
  }
  /** Skills in use come first, so a long library still shows the ones that matter. */
  private recentFirst(list: Skill[]): Skill[] {
    return [...list].sort((a, b) => (b.lastUsedAt ?? b.createdAt) - (a.lastUsedAt ?? a.createdAt));
  }

  /** "/refund-replies some text" at the start of a message (also after "@maya "). */
  slashName(text: string): string {
    return /^\s*(?:@[a-z0-9_-]+[,:]?\s+)?\/([a-z0-9][a-z0-9-]*)(?=\s|$)/i.exec(text)?.[1]?.toLowerCase() ?? "";
  }
  /** The label a message keeps when a person started it with a skill. Undefined when there is no such skill. */
  slashMeta(text: string): { id: string; name: string; title: string } | undefined {
    const name = this.slashName(text);
    const s = name ? this.byName(name) : undefined;
    return s?.enabled ? { id: s.id, name: s.name, title: s.title } : undefined;
  }
  /** What to tell the agent about a skill the person typed with "/". */
  slashNote(agentId: string, text: string, chosen: { id: string; name: string; title: string } | undefined): string {
    if (chosen) {
      const s = this.get(chosen.id);
      if (s && this.mayUse(s, agentId)) return `The person chose the skill "${s.title}" for this message. Call skill_read { "name": "${s.name}" } first, then follow its steps.`;
      return `The person chose the skill "${chosen.title}", but you cannot use it (it is off, deleted, or only for other agents). Say that in one short sentence, then help as well as you can.`;
    }
    const name = this.slashName(text);
    if (!name) return "";
    const s = this.byName(name);
    return s && this.mayUse(s, agentId)
      ? ""
      : `There is no skill "${name}" that you can use. If the person meant a skill, say so in one short sentence and name the closest one from skill_list.`;
  }
}
