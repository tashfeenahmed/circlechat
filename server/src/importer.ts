// SPDX-License-Identifier: AGPL-3.0-only
// Bring an existing OpenClaw workspace or Hermes home into CircleChat, and
// export/import single-file CircleChat agent bundles (.circlechat-agent.json):
// personality + instructions, memories, skills. Nothing is executed.
import { existsSync, readFileSync, readdirSync, statSync, lstatSync, fstatSync, openSync, readSync, closeSync, cpSync, mkdirSync, constants as FS } from "node:fs";
import { join, basename, posix } from "node:path";
import { looksSecret } from "./services.ts";
import { writeInHome } from "./agents/engines.ts";

export const MAX_SKILL_FILE_BYTES = 100 * 1024;
export const MAX_SKILL_FILES = 200;
export const MAX_IMPORT_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_IMPORT_MEMORIES = 200;

const SKILL_ROOTS: string[][] = [
  [".hermes", "skills"],
  ["work", "skills"],
  [".agents", "skills"],
];

export interface SkillFile {
  path: string;
  content: string;
}

/** Remove any line that looks like a password, token or private key block. */
export function stripSecretLines(text: string): { text: string; skipped: number } {
  if (!text) return { text: "", skipped: 0 };
  const lines = text.split("\n");
  const kept: string[] = [];
  let skipped = 0;
  let inKeyBlock = false;
  for (const line of lines) {
    if (inKeyBlock) {
      skipped++;
      if (/-----END [A-Z ]*PRIVATE KEY-----/i.test(line)) inKeyBlock = false;
      continue;
    }
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/i.test(line)) {
      skipped++;
      inKeyBlock = !/-----END [A-Z ]*PRIVATE KEY-----/i.test(line);
      continue;
    }
    if (looksSecret(line)) {
      skipped++;
      continue;
    }
    kept.push(line);
  }
  return { text: kept.join("\n"), skipped };
}

/** Validate a relative skill path from an imported file. Refuses any traversal, absolute path or .env file. */
export function validateSkillPath(raw: unknown): string {
  if (typeof raw !== "string") throw new Error("skill path must be a string");
  const s = raw.trim();
  if (!s || s.length > 240) throw new Error("skill path is empty or too long");
  if (/[\0\r\n\\]/.test(s) || s.startsWith("/") || s.endsWith("/") || /^[a-zA-Z]:/.test(s)) {
    throw new Error(`unsafe skill path: ${s}`);
  }
  const parts = s.split("/");
  if (parts.length > 8) throw new Error(`skill path is nested too deeply: ${s}`);
  for (const seg of parts) {
    if (!seg || seg === "." || seg === ".." || seg.includes("..")) {
      throw new Error(`unsafe skill path: ${s}`);
    }
    if (/[\x00-\x1f\x7f]/.test(seg)) throw new Error(`unsafe skill path: ${s}`);
  }
  const file = parts[parts.length - 1];
  if (file.startsWith(".env")) throw new Error(`refusing to import env file: ${s}`);
  const norm = posix.normalize(s);
  if (norm !== s || norm.startsWith("..") || norm.startsWith("/")) throw new Error(`unsafe skill path: ${s}`);
  return norm;
}

/** Resolve a sequence of child folders under base without following any symlink. */
function safeSubdir(base: string, parts: string[]): string | null {
  let cur = base;
  for (const part of parts) {
    cur = join(cur, part);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
  }
  return cur;
}

/** Read a single regular text file without following symlinks, capped at MAX_SKILL_FILE_BYTES. */
function readSafeTextFile(filePath: string): string | null {
  let fd: number;
  try {
    fd = openSync(filePath, FS.O_RDONLY | FS.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_SKILL_FILE_BYTES) return null;
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const slice = buf.subarray(0, offset);
    if (slice.includes(0)) return null; // skip binary files
    return slice.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * Collect skill text files from the agent home's skills folders without following symlinks.
 * Caps at MAX_SKILL_FILES files (each <= 100 kB) and strips lines that look like secrets.
 */
export function readAgentSkills(agentHome: string): { skills: SkillFile[]; skipped: number } {
  const seen = new Map<string, string>();
  let skipped = 0;

  const walk = (dir: string, relPrefix: string, depth: number) => {
    if (depth > 8 || seen.size >= MAX_SKILL_FILES) return;
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      if (seen.size >= MAX_SKILL_FILES) return;
      if (name === "node_modules" || name.startsWith(".env")) continue;
      const full = join(dir, name);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      if (st.isDirectory()) {
        walk(full, rel, depth + 1);
      } else if (st.isFile()) {
        if (seen.has(rel)) continue;
        const raw = readSafeTextFile(full);
        if (raw === null) continue;
        const cleaned = stripSecretLines(raw);
        skipped += cleaned.skipped;
        seen.set(rel, cleaned.text);
      }
    }
  };

  for (const rootParts of SKILL_ROOTS) {
    const rootDir = safeSubdir(agentHome, rootParts);
    if (rootDir) walk(rootDir, "", 0);
  }

  return {
    skills: [...seen.entries()].map(([path, content]) => ({ path, content })),
    skipped,
  };
}

/** Write validated skill files into the agent's home through the link-safe writer. */
export function writeAgentSkills(agentHome: string, skills: SkillFile[]): number {
  let written = 0;
  for (const s of skills) {
    const rel = validateSkillPath(s.path);
    const segments = rel.split("/");
    for (const rootParts of SKILL_ROOTS) {
      writeInHome(agentHome, join(agentHome, ...rootParts, ...segments), s.content);
    }
    written++;
  }
  return written;
}

export interface ImportResult {
  kind: "openclaw" | "hermes";
  name: string;
  instructions: string;
  memories: string[];
  skills: string[];
  skillsDir?: string;
}

const read = (p: string) => (existsSync(p) && statSync(p).isFile() ? readFileSync(p, "utf8").slice(0, 20000) : "");

export function inspectAgentFolder(dir: string): ImportResult {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error("folder not found");
  // Hermes keeps a profile under ~/.hermes (or a named profile folder)
  const hermesHome = existsSync(join(dir, ".hermes"))
    ? join(dir, ".hermes")
    : existsSync(join(dir, "config.yaml")) || existsSync(join(dir, "memories"))
      ? dir
      : "";
  if (hermesHome) {
    const soul = read(join(hermesHome, "SOUL.md"));
    const memText = read(join(hermesHome, "memories", "MEMORY.md")) || read(join(hermesHome, "MEMORY.md"));
    const user = read(join(hermesHome, "memories", "USER.md")) || read(join(hermesHome, "USER.md"));
    const skillsDir = join(hermesHome, "skills");
    return {
      kind: "hermes",
      name: nameFrom(soul) || basename(dir).replace(/^\./, ""),
      instructions: [soul, user && `About the people you work with:\n${user}`].filter(Boolean).join("\n\n").trim(),
      memories: bullets(memText),
      skills: listSkills(skillsDir),
      skillsDir: existsSync(skillsDir) ? skillsDir : undefined,
    };
  }
  // OpenClaw workspace: AGENTS.md, SOUL.md, IDENTITY.md, USER.md, MEMORY.md, memory/*.md, skills/
  const markers = ["AGENTS.md", "SOUL.md", "IDENTITY.md"];
  const ws = markers.some((m) => existsSync(join(dir, m))) ? dir : existsSync(join(dir, "workspace")) ? join(dir, "workspace") : "";
  if (!ws) throw new Error("This doesn't look like an OpenClaw workspace or a Hermes home (no SOUL.md, AGENTS.md or config.yaml found).");
  const identity = read(join(ws, "IDENTITY.md"));
  const soul = read(join(ws, "SOUL.md"));
  const agents = read(join(ws, "AGENTS.md"));
  const user = read(join(ws, "USER.md"));
  let mem = bullets(read(join(ws, "MEMORY.md")));
  const memDir = join(ws, "memory");
  if (existsSync(memDir))
    for (const f of readdirSync(memDir)
      .filter((x) => x.endsWith(".md"))
      .slice(-10))
      mem = mem.concat(bullets(read(join(memDir, f))));
  const skillsDir = join(ws, "skills");
  return {
    kind: "openclaw",
    name: nameFrom(identity) || nameFrom(soul) || basename(dir),
    instructions: [soul, agents, user && `About the people you work with:\n${user}`].filter(Boolean).join("\n\n").trim(),
    memories: [...new Set(mem)].slice(0, 200),
    skills: listSkills(skillsDir),
    skillsDir: existsSync(skillsDir) ? skillsDir : undefined,
  };
}

/** Copy skills into the agent's home, where both engines look for them. Only SKILL.md folders. */
export function copySkills(from: string, agentHome: string): number {
  let n = 0;
  for (const s of readdirSync(from)) {
    const src = join(from, s);
    if (!statSync(src).isDirectory() || !existsSync(join(src, "SKILL.md"))) continue;
    for (const dest of [join(agentHome, ".hermes", "skills", s), join(agentHome, "work", "skills", s), join(agentHome, ".agents", "skills", s)]) {
      mkdirSync(join(dest, ".."), { recursive: true });
      cpSync(src, dest, { recursive: true, dereference: false, filter: (p) => !basename(p).startsWith(".env") });
    }
    n++;
  }
  return n;
}

function listSkills(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((s) => existsSync(join(dir, s, "SKILL.md")));
}
function nameFrom(md: string): string {
  const m = md.match(/^\s*(?:-\s*)?\*{0,2}name\*{0,2}\s*[:=]\s*(.+)$/im) ?? md.match(/^#\s+(.+)$/m);
  return m ? m[1].replace(/[*_`]/g, "").trim().slice(0, 40) : "";
}
function bullets(md: string): string[] {
  return md
    .split("\n")
    .map((l) => l.replace(/^\s*[-*]\s+/, "").trim())
    .filter((l) => l.length > 3 && !l.startsWith("#") && l.length < 500);
}
