// SPDX-License-Identifier: AGPL-3.0-only
// An agent has one home folder for all its chats. So a file from a private chat cannot come up in a
// group, every file belongs to the chat it was made or received in. Before a turn, the files of chats
// that the readers of this chat cannot all open are moved to a folder the agent does not see
// (agents/<id>/held/<chat>), and they come back for a turn where they may be used again.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, sep } from "node:path";
import { agentDirs } from "./engines.ts";

/** path in the home folder -> chat it belongs to; "" = older than this list, so nobody knows */
type Owners = { last: string; files: Record<string, string> };

/** A folder with one of these is one project: it moves as a whole. */
const PROJECT = new Set([".git", "package.json", "node_modules", "pyvenv.cfg", "pyproject.toml", "Cargo.toml", "go.mod"]);
const MAX_FILES = 1000; // a folder with more than this also moves as a whole
const MAX_DEPTH = 12;
/** The team's skills are for every chat. Settings of the engine start with a dot. */
const SHARED = new Set(["inbox", "work/skills", "work/team-skills"]);
const ROOTS = new Set(["", "work", "downloads", "screenshots"]);

const stat = (p: string) => lstatSync(p, { throwIfNoEntry: false });
const isDir = (p: string) => !!stat(p)?.isDirectory();
const list = (p: string) => (isDir(p) ? readdirSync(p) : []);

/** The files below a folder, with a project or a very full folder as one entry. */
function entries(base: string, rel = "", depth = 0): string[] | null {
  const names = list(join(base, rel));
  const root = ROOTS.has(rel);
  if (!root && (depth > MAX_DEPTH || names.length > MAX_FILES || names.some((n) => PROJECT.has(n)))) return null;
  const out: string[] = [];
  for (const n of names) {
    const path = rel ? `${rel}/${n}` : n;
    if (SHARED.has(path) || (root && n.startsWith("."))) continue;
    const below = isDir(join(base, path)) ? entries(base, path, depth + 1) : null;
    if (below) for (const b of below) out.push(b);
    else out.push(path);
    if (!root && out.length > MAX_FILES) return null;
  }
  return out;
}

/** The folder of a path, made when it is not there. Refuses a link on the way: the agent could point it anywhere. */
function folderFor(base: string, rel: string): string {
  const parts = rel.split("/").slice(0, -1);
  let cur = base;
  for (const p of parts) {
    cur = join(cur, p);
    if (!stat(cur)) mkdirSync(cur, { mode: 0o700 });
  }
  if (realpathSync(cur) !== [realpathSync(base), ...parts].join(sep)) throw new Error("a link is in the way");
  return cur;
}

function freeName(path: string): string {
  if (!stat(path)) return path;
  const ext = extname(path);
  for (let i = 2; ; i++) {
    const p = `${path.slice(0, path.length - ext.length)} (${i})${ext}`;
    if (!stat(p)) return p;
  }
}

/** Move a file or folder to the same place below another folder, or beside a file that is there already. Returns the new path. */
function move(from: string, to: string, rel: string): string {
  folderFor(from, rel);
  let dir = dirname(rel);
  try {
    folderFor(to, rel);
  } catch {
    dir = "work"; // something else has the name of its folder now
    folderFor(to, "work/x");
  }
  const dest = freeName(join(to, dir, basename(rel)));
  renameSync(join(from, rel), dest);
  // an empty folder would still tell its name
  for (let d = dirname(rel); d !== "." && !ROOTS.has(d) && d !== "inbox" && !list(join(from, d)).length; d = dirname(d)) rmdirSync(join(from, d));
  return dir === "." ? basename(dest) : `${dir}/${basename(dest)}`;
}

/** The inbox folder of a chat can be in both places: a file may arrive while the folder is away. */
function moveInbox(from: string, to: string, chatId: string): void {
  const rel = `inbox/${chatId}`;
  if (!stat(join(from, rel))) return;
  if (isDir(join(from, rel)) && isDir(join(to, rel))) for (const n of list(join(from, rel))) move(from, to, `${rel}/${n}`);
  else move(from, to, rel);
}

export class HomeFiles {
  private home: string;
  private held: string;
  private listPath: string;
  /** For files from before this list: the chat a file was sent in, or "". */
  private guess: (name: string) => string;

  constructor(dataDir: string, agentId: string, guess: (name: string) => string = () => "") {
    this.home = agentDirs(dataDir, agentId).home;
    this.held = join(this.home, "..", "held");
    this.listPath = join(this.home, "..", "files.json");
    this.guess = guess;
  }

  private read(): Owners | undefined {
    try {
      const o = JSON.parse(readFileSync(this.listPath, "utf8"));
      return { last: String(o.last ?? ""), files: { ...o.files } };
    } catch {
      return undefined;
    }
  }
  private save(o: Owners): void {
    const tmp = `${this.listPath}.new`;
    writeFileSync(tmp, JSON.stringify(o), { mode: 0o600 });
    renameSync(tmp, this.listPath);
  }

  /** New files belong to the chat the agent worked in. */
  private takeNew(o: Owners, chatId: string | undefined): void {
    for (const p of Object.keys(o.files)) if (!stat(join(this.home, p))) delete o.files[p];
    for (const p of entries(this.home) ?? []) {
      if (Object.hasOwn(o.files, p)) continue;
      const below = Object.keys(o.files).filter((f) => f.startsWith(`${p}/`));
      const owners = new Set(below.map((f) => o.files[f]));
      if (owners.size === 1) {
        o.files[p] = [...owners][0]; // these files became a project
        for (const f of below) delete o.files[f];
      } else o.files[p] = chatId ?? this.guess(p.split("/").at(-1)!);
    }
  }

  /** Before a turn: only the files of the chats in `open` are in the agent's home. */
  open(chatId: string, open: string[]): void {
    const may = new Set([...open, chatId, ""]);
    const known = this.read();
    const o = known ?? { last: "", files: {} };
    this.takeNew(o, known ? o.last : undefined);
    for (const [p, owner] of Object.entries(o.files)) {
      if (may.has(owner)) continue;
      if (stat(join(this.home, p))) move(this.home, this.chatFolder(owner), p);
      delete o.files[p];
    }
    for (const c of list(join(this.home, "inbox"))) if (!may.has(c)) moveInbox(this.home, this.chatFolder(c), c);
    this.save(o); // what is hidden is safe now, also when the next step fails
    for (const c of list(this.held)) {
      if (!may.has(c)) continue;
      const from = join(this.held, c);
      for (const p of entries(from) ?? []) o.files[move(from, this.home, p)] = c;
      moveInbox(from, this.home, c);
    }
    o.last = chatId;
    this.save(o);
  }

  /** After a turn: remember which files are new. */
  close(chatId: string): void {
    const o = this.read();
    if (!o) return;
    this.takeNew(o, chatId);
    this.save(o);
  }

  private chatFolder(chatId: string): string {
    const name = chatId.replace(/[^\w-]/g, "_");
    const dir = join(this.held, name);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }
}
