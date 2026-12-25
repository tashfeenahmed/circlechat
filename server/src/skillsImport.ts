// SPDX-License-Identifier: AGPL-3.0-only
// Import skills from outside: a SKILL.md, a zip, or a public GitHub link. Nothing is saved here. The result
// is a preview that a person reads first; only what they saw can be added.
import { basename, dirname } from "node:path/posix";
import { id } from "./crypto.ts";
import { validateSkillPath } from "./importer.ts";
import { MAX_LIBRARY_FILES, MAX_LIBRARY_FILE_BYTES, MAX_LIBRARY_TOTAL_BYTES, MAX_SKILLS, SkillError, cleanContent, isScript, parseSkillMd, slugName, type SkillStore, type SkillTextFile } from "./skills.ts";
import { readZip, type ZipEntry } from "./zip.ts";

export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const MAX_GITHUB_BYTES = 30 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 500;
const MAX_GITHUB_ENTRIES = 20_000;
const MAX_SKILLS_PER_IMPORT = 30;
const MAX_PREVIEW_BYTES = 3 * 1024 * 1024;
const PREVIEW_MS = 30 * 60_000;
const GITHUB_MS = 30_000;

export interface PreviewSkill {
  name: string;
  title: string;
  description: string;
  body: string;
  files: SkillTextFile[];
  scripts: string[];
  /** files that will not be added, with the reason */
  skipped: string[];
  /** why this skill cannot be added; empty when it can */
  problem: string;
}
export interface Preview {
  id: string;
  sourceUrl: string;
  skills: PreviewSkill[];
  /** there were more skills than we take at once */
  more: boolean;
}

// ------------------------------------------------------------ files -> skills

function textOf(data: Buffer): string | null {
  if (data.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return null;
  }
}

function checked(p: Omit<PreviewSkill, "problem" | "scripts">): PreviewSkill {
  let problem = "";
  try {
    cleanContent(p);
  } catch (e) {
    problem = (e as Error).message;
  }
  return { ...p, scripts: p.files.filter(isScript).map((f) => f.path), problem };
}

/** Find the folders with a SKILL.md and read each one. `under` limits the search to one folder ("" is everything). */
function skillsFrom(entries: ZipEntry[], under: string, rootName: string): { skills: PreviewSkill[]; more: boolean } {
  const inside = entries.filter((e) => (!under || e.path === under || e.path.startsWith(under + "/")) && !/(^|\/)(__MACOSX|\.git|node_modules)(\/|$)|(^|\/)\.DS_Store$/.test(e.path));
  const isSkillMd = (e: ZipEntry) => /^skill\.md$/i.test(basename(e.path)) && !e.link;
  const dirs = [...new Set(inside.filter(isSkillMd).map((e) => dirname(e.path)))].sort();
  // a file belongs to the closest folder above it that has a SKILL.md
  const ownerOf = (path: string) => dirs.filter((d) => d === "." || path.startsWith(d + "/")).sort((a, b) => b.length - a.length)[0];
  let left = MAX_PREVIEW_BYTES;
  const skills: PreviewSkill[] = [];
  for (const dir of dirs.slice(0, MAX_SKILLS_PER_IMPORT)) {
    const mine = inside.filter((e) => ownerOf(e.path) === dir);
    const main = mine.find(isSkillMd)!;
    // with several skills, one that can't be read must not stop the others
    const alone = dirs.length === 1;
    const md = !alone && main.size > MAX_LIBRARY_FILE_BYTES ? null : textOf(main.read(MAX_LIBRARY_FILE_BYTES));
    if (md === null) {
      if (alone) throw new SkillError(`${main.path} is not a text file.`);
      const problem = main.size > MAX_LIBRARY_FILE_BYTES ? "Its SKILL.md is too large." : "Its SKILL.md is not a text file.";
      skills.push({ ...checked({ name: slugName(basename(dir)), title: basename(dir), description: "", body: "", files: [], skipped: [] }), problem });
      continue;
    }
    left -= main.size;
    const files: SkillTextFile[] = [];
    const skipped: string[] = [];
    let total = 0;
    for (const e of mine) {
      if (e === main) continue;
      const rel = dir === "." ? e.path : e.path.slice(dir.length + 1);
      const skip = (why: string) => {
        if (skipped.length < 50) skipped.push(`${rel} (${why})`);
      };
      if (e.link) skip("a link, not a file");
      else if (files.length >= MAX_LIBRARY_FILES) skip("too many files");
      else if (e.size > MAX_LIBRARY_FILE_BYTES || total + e.size > MAX_LIBRARY_TOTAL_BYTES || e.size > left) skip("too large");
      else {
        try {
          validateSkillPath(rel);
        } catch {
          skip("file name not allowed");
          continue;
        }
        const content = textOf(e.read(MAX_LIBRARY_FILE_BYTES));
        if (content === null) {
          skip("not a text file");
          continue;
        }
        files.push({ path: rel, content });
        total += e.size;
        left -= e.size;
      }
    }
    skills.push(checked({ ...parseSkillMd(md, dir === "." ? rootName : basename(dir)), files, skipped }));
  }
  return { skills, more: dirs.length > MAX_SKILLS_PER_IMPORT };
}

/** An uploaded SKILL.md or zip. */
export function previewUpload(data: Buffer, filename: string): Omit<Preview, "id"> {
  if (data.length > MAX_UPLOAD_BYTES) throw new SkillError("This file is too large. The limit is 5 MB.", 413);
  const stem = basename(filename.replaceAll("\\", "/")).replace(/\.(zip|md|markdown|skill)$/i, "");
  if (data.length >= 4 && data.readUInt32LE(0) === 0x04034b50) {
    const found = zipSkills(data, MAX_ZIP_ENTRIES, "", stem);
    if (!found.skills.length) throw new SkillError("There is no SKILL.md in this zip file.");
    return { sourceUrl: "", ...found };
  }
  const md = textOf(data);
  if (md === null || /\.zip$/i.test(filename)) throw new SkillError("We can read a SKILL.md or a .zip with a SKILL.md in it.");
  return { sourceUrl: "", skills: [checked({ ...parseSkillMd(md, /^skill$/i.test(stem) ? "" : stem), files: [], skipped: [] })], more: false };
}

function zipSkills(data: Buffer, maxEntries: number, under: string, rootName: string, strip = false): { skills: PreviewSkill[]; more: boolean } {
  try {
    let entries = readZip(data, maxEntries);
    // GitHub puts everything in one "repo-commit" folder
    if (strip) entries = entries.filter((e) => e.path.includes("/")).map((e) => ({ ...e, path: e.path.slice(e.path.indexOf("/") + 1) }));
    return skillsFrom(entries, under, rootName);
  } catch (e) {
    throw e instanceof SkillError ? e : new SkillError((e as Error).message);
  }
}

// ------------------------------------------------------------ GitHub

const GITHUB_HOSTS = new Set(["github.com", "raw.githubusercontent.com", "api.github.com", "codeload.github.com"]);
const NOT_GITHUB = "Paste a link to a public GitHub repository or to a folder in it. It starts with https://github.com/";

/** Only plain https links to GitHub's own hosts: no other port, no name or password in the link. */
function githubUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new SkillError(NOT_GITHUB);
  }
  if (u.protocol !== "https:" || !GITHUB_HOSTS.has(u.hostname) || u.port || u.username || u.password) throw new SkillError(NOT_GITHUB);
  return u;
}

export interface GithubPlace {
  owner: string;
  repo: string;
  /** branch, tag or commit; HEAD is the default branch */
  ref: string;
  folder: string;
}

/** Understand the links people copy: a repository, a folder, a SKILL.md, or its raw and API forms. */
export function parseGithubLink(raw: string): GithubPlace {
  const text = String(raw ?? "").trim();
  const u = githubUrl(/^(www\.)?github\.com\//i.test(text) ? "https://" + text.replace(/^www\./i, "") : text.replace(/^https:\/\/www\.github\.com\//i, "https://github.com/"));
  let parts: string[];
  try {
    parts = u.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    throw new SkillError(NOT_GITHUB);
  }
  if (u.hostname === "api.github.com") {
    if (parts.shift() !== "repos") throw new SkillError(NOT_GITHUB);
  }
  const owner = parts[0] ?? "";
  const repo = (parts[1] ?? "").replace(/\.git$/, "");
  let rest = parts.slice(2);
  let ref = "";
  if (u.hostname === "raw.githubusercontent.com") ref = "raw";
  else if (u.hostname === "api.github.com") {
    if (rest.length && rest[0] !== "contents") throw new SkillError(NOT_GITHUB);
    rest = [u.searchParams.get("ref") || "HEAD", ...rest.slice(1)];
  } else if (rest.length) {
    const kinds = u.hostname === "codeload.github.com" ? ["zip"] : ["tree", "blob", "raw"];
    if (!kinds.includes(rest[0])) throw new SkillError(NOT_GITHUB);
    rest = rest.slice(1);
  }
  if (rest[0] === "refs" && (rest[1] === "heads" || rest[1] === "tags")) rest = rest.slice(2);
  if (ref === "raw" && !rest.length) throw new SkillError(NOT_GITHUB);
  ref = rest.shift() || "HEAD";
  if (/\.md$/i.test(rest[rest.length - 1] ?? "")) {
    if (!/^skill\.md$/i.test(rest[rest.length - 1])) throw new SkillError("Link to the folder of the skill, or to its SKILL.md.");
    rest.pop();
  }
  const ok = (s: string) => /^[A-Za-z0-9._-]{1,100}$/.test(s) && !/^\.+$/.test(s);
  if (!ok(owner) || !ok(repo) || !ok(ref)) throw new SkillError(NOT_GITHUB);
  if (rest.length > 12 || rest.some((p) => !p || p === "." || p === ".." || /[\\/\x00-\x1f\x7f]/.test(p))) throw new SkillError(NOT_GITHUB);
  return { owner, repo, ref, folder: rest.join("/") };
}

/** Download from GitHub with a size and time limit. Every redirect is checked against the same host list. */
async function download(start: string, fetchImpl: typeof fetch): Promise<Buffer> {
  const signal = AbortSignal.timeout(GITHUB_MS);
  let url = githubUrl(start);
  try {
    for (let hop = 0; hop < 4; hop++) {
      const r = await fetchImpl(url.href, { redirect: "manual", signal, headers: { "user-agent": "CircleChat" } });
      if (r.status >= 300 && r.status < 400) {
        await r.body?.cancel().catch(() => {});
        url = githubUrl(new URL(r.headers.get("location") ?? "", url).href);
        continue;
      }
      if (r.status === 404) throw new SkillError("GitHub cannot find this. Check the link. Private repositories do not work here: download the folder and upload it as a zip.", 404);
      if (!r.ok || !r.body) throw new SkillError("GitHub did not answer as expected. Try again later.", 502);
      const tooBig = () => new SkillError("This repository is too large to read. Download the folder of the skill and upload it as a zip.", 413);
      if (Number(r.headers.get("content-length") ?? 0) > MAX_GITHUB_BYTES) {
        await r.body.cancel().catch(() => {});
        throw tooBig();
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of r.body as any as AsyncIterable<Uint8Array>) {
        size += chunk.length;
        if (size > MAX_GITHUB_BYTES) throw tooBig(); // leaving the loop also ends the download
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    }
  } catch (e) {
    if (e instanceof SkillError) throw e;
    throw new SkillError("We could not reach GitHub. Try again later.", 502);
  }
  throw new SkillError("GitHub did not answer as expected. Try again later.", 502);
}

export async function previewGithub(link: string, fetchImpl: typeof fetch): Promise<Omit<Preview, "id">> {
  const g = parseGithubLink(link);
  // one zip of the repository: a single request, and no GitHub request limit to run into
  const data = await download(`https://codeload.github.com/${g.owner}/${g.repo}/zip/${encodeURIComponent(g.ref)}`, fetchImpl);
  const found = zipSkills(data, MAX_GITHUB_ENTRIES, g.folder, g.folder ? basename(g.folder) : g.repo, true);
  if (!found.skills.length) throw new SkillError("There is no SKILL.md in this place. Link to a folder with a SKILL.md, or to a repository with skills.");
  const path = g.folder ? "/" + g.folder.split("/").map(encodeURIComponent).join("/") : "";
  const sourceUrl = `https://github.com/${g.owner}/${g.repo}${path || g.ref !== "HEAD" ? `/tree/${encodeURIComponent(g.ref)}${path}` : ""}`;
  return { sourceUrl, ...found };
}

// ------------------------------------------------------------ previews wait here until a person decides

/** Kept in memory for half an hour: what a person read is exactly what gets added. */
export class PreviewStore {
  private held = new Map<string, { userId: string; until: number; preview: Preview }>();
  put(userId: string, p: Omit<Preview, "id">): Preview {
    const t = Date.now();
    for (const [k, v] of this.held) if (v.until < t || v.userId === userId) this.held.delete(k);
    while (this.held.size >= 10) this.held.delete(this.held.keys().next().value!);
    const preview: Preview = { id: id("skp_"), ...p };
    this.held.set(preview.id, { userId, until: t + PREVIEW_MS, preview });
    return preview;
  }
  /** Add the chosen skills. A taken short name gets a number. */
  add(pid: string, userId: string, picks: unknown, skills: SkillStore) {
    const h = this.held.get(pid);
    if (!h || h.userId !== userId || h.until < Date.now()) throw new SkillError("This preview is too old. Load it again.", 409);
    if (!Array.isArray(picks) || !picks.length) throw new SkillError("Choose at least one skill.");
    const chosen = [...new Set(picks.map(Number))].map((i) => h.preview.skills[i]);
    if (chosen.some((s) => !s)) throw new SkillError("Choose skills from the list.");
    const wrong = chosen.find((s) => s.problem);
    if (wrong) throw new SkillError(`${wrong.title || wrong.name || "This skill"}: ${wrong.problem}`);
    if (skills.list().length + chosen.length > MAX_SKILLS) throw new SkillError("The library has no room for these. Delete skills you no longer use.");
    const added = chosen.map((s) =>
      skills.create({ ...s, name: skills.freeName(slugName(s.name) || s.title), source: "imported", sourceUrl: h.preview.sourceUrl, note: "Imported" }, { type: "user", id: userId }),
    );
    this.held.delete(pid);
    return added;
  }
}
