// SPDX-License-Identifier: AGPL-3.0-only
// Living pages: storage helpers, version history, comments, section replacement, and safe image extraction.
import type { DB } from "./db.ts";
import { now } from "./db.ts";
import { id, sha256 } from "./crypto.ts";
import type { Bus } from "./bus.ts";
import { escapeLike, mentions, plainExcerpt, searchTerms, type Services } from "./services.ts";

export const MAX_PAGE_TITLE = 200;
export const MAX_PAGE_BODY = 200_000;
export const MAX_PAGES_PER_WORKSPACE = 500;
export const MAX_PAGE_VERSIONS = 100;
export const MAX_PAGE_COMMENT = 4_000;
export const MAX_PAGE_NOTE = 200;
/** Coalesce consecutive saves by the same author within 5 minutes unless a change note is given. */
export const VERSION_COALESCE_MS = 5 * 60_000;

export type PageScope = "chat" | "workspace";

export interface Page {
  id: string;
  title: string;
  icon: string;
  body: string;
  chatId: string | null;
  chatName: string;
  scope: PageScope;
  version: number;
  createdByType: "user" | "agent";
  createdById: string;
  createdByName: string;
  updatedByType: "user" | "agent";
  updatedById: string;
  updatedByName: string;
  createdAt: number;
  updatedAt: number;
  archivedAt: number | null;
  shared: boolean;
  shareCreatedAt: number | null;
  shareCreatedBy: string | null;
  commentCount: number;
}

export interface PageSummary extends Omit<Page, "body"> {
  excerpt: string;
}

export interface PageVersionSummary {
  id: string;
  pageId: string;
  n: number;
  title: string;
  authorType: "user" | "agent";
  authorId: string;
  authorName: string;
  note: string;
  ts: number;
  length: number;
  preview: string;
}

export interface PageVersion extends PageVersionSummary {
  body: string;
}

export interface PageComment {
  id: string;
  pageId: string;
  authorType: "user" | "agent";
  authorId: string;
  authorName: string;
  body: string;
  ts: number;
  resolvedAt: number | null;
}

const graphemeSegmenter = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter("en", { granularity: "grapheme" }) : null;

/** Keep at most one grapheme (one emoji) or empty string; strip control chars and HTML angle brackets. */
export function normalizePageIcon(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw.replace(/[\x00-\x1f\x7f<>]/g, "").trim();
  if (!cleaned) return "";
  if (graphemeSegmenter) {
    for (const seg of graphemeSegmenter.segment(cleaned)) {
      return seg.segment.slice(0, 16);
    }
    return "";
  }
  return [...cleaned][0] ?? "";
}

/**
 * Extract workspace-local `/api/files/<id>` file ids referenced as Markdown images
 * outside fenced code blocks and inline code spans.
 */
export function extractPageFileIds(body: string): Set<string> {
  const out = new Set<string>();
  const parts = body.split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g);
  const re = /!\[[^\]]*\]\(\/api\/files\/(f_[A-Za-z0-9_-]+)\)/g;
  for (let i = 0; i < parts.length; i += 2) {
    for (const m of parts[i].matchAll(re)) out.add(m[1]);
  }
  return out;
}

/**
 * Replace a Markdown section from `heading` to the next heading of the same or higher level
 * (ignoring headings inside fenced code blocks).
 * Throws a clear error if the heading is missing or appears more than once.
 */
export function replaceMarkdownSection(body: string, heading: string, text: string): string {
  const cleanTarget = String(heading ?? "")
    .trim()
    .replace(/^#{1,6}\s+/, "")
    .replace(/\s+#+\s*$/, "")
    .trim();
  if (!cleanTarget) throw new Error("heading is required");
  const targetLower = cleanTarget.toLowerCase();

  const lines = body.split(/\r?\n/);
  const matches: { idx: number; level: number }[] = [];
  let fenceChar = "";
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      const ch = fence[1][0];
      const len = fence[1].length;
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = len;
      } else if (ch === fenceChar && len >= fenceLen && /^ {0,3}(`{3,}|~{3,})\s*$/.test(line)) {
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar) continue;
    const hm = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (hm) {
      const level = hm[1].length;
      const title = hm[2].trim();
      if (title.toLowerCase() === targetLower) matches.push({ idx: i, level });
    }
  }

  if (matches.length === 0) throw new Error(`Heading "${cleanTarget}" was not found in this page.`);
  if (matches.length > 1) throw new Error(`Heading "${cleanTarget}" appears ${matches.length} times in this page. Use a unique heading or page_update.`);

  const { idx: startIdx, level } = matches[0];
  let endIdx = lines.length;
  fenceChar = "";
  fenceLen = 0;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      const ch = fence[1][0];
      const len = fence[1].length;
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = len;
      } else if (ch === fenceChar && len >= fenceLen && /^ {0,3}(`{3,}|~{3,})\s*$/.test(line)) {
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar) continue;
    const hm = /^ {0,3}(#{1,6})\s+\S/.exec(line);
    if (hm && hm[1].length <= level) {
      endIdx = i;
      break;
    }
  }

  const trimmedText = String(text ?? "").replace(/\r\n/g, "\n").trimEnd();
  const startsWithHeading = /^ {0,3}#{1,6}\s+\S/.test(trimmedText);
  const replacementLines = startsWithHeading
    ? trimmedText.split("\n")
    : trimmedText.trim()
      ? [lines[startIdx], "", ...trimmedText.replace(/^\n+/, "").split("\n")]
      : [lines[startIdx]];

  const before = lines.slice(0, startIdx);
  const after = lines.slice(endIdx);
  // Keep a blank line before the next heading when there is content after.
  if (after.length > 0 && replacementLines.length > 0 && replacementLines[replacementLines.length - 1] !== "") {
    replacementLines.push("");
  }
  return [...before, ...replacementLines, ...after].join("\n");
}

export class PageStore {
  private db: DB;
  private svc: Services;
  private bus: Bus;

  constructor(db: DB, svc: Services, bus: Bus) {
    this.db = db;
    this.svc = svc;
    this.bus = bus;
  }

  private resolveAuthor(type: "user" | "agent", authorId: string): string {
    return this.svc.authorName(type, authorId);
  }

  private rowToPage(r: any): Page {
    const commentCount = (this.db.prepare("SELECT COUNT(*) AS n FROM page_comments WHERE page_id = ?").get(r.id) as any).n;
    const chat = r.chat_id ? this.svc.chat(r.chat_id) : undefined;
    return {
      id: r.id,
      title: r.title,
      icon: r.icon ?? "",
      body: r.body ?? "",
      chatId: r.chat_id ?? null,
      chatName: chat?.name ?? "",
      scope: r.scope === "workspace" ? "workspace" : "chat",
      version: Number(r.version ?? 1),
      createdByType: r.created_by_type,
      createdById: r.created_by_id,
      createdByName: this.resolveAuthor(r.created_by_type, r.created_by_id),
      updatedByType: r.updated_by_type,
      updatedById: r.updated_by_id,
      updatedByName: this.resolveAuthor(r.updated_by_type, r.updated_by_id),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      archivedAt: r.archived_at ?? null,
      shared: !!r.share_token_hash,
      shareCreatedAt: r.share_created_at ?? null,
      shareCreatedBy: r.share_created_by ?? null,
      commentCount,
    };
  }

  toSummary(p: Page): PageSummary {
    const { body, ...rest } = p;
    return { ...rest, excerpt: plainExcerpt(body, 180) };
  }

  get(pid: string): Page | undefined {
    const r = this.db.prepare("SELECT * FROM pages WHERE id = ?").get(pid);
    return r ? this.rowToPage(r) : undefined;
  }

  getByShareToken(rawToken: string): Page | undefined {
    if (!rawToken || rawToken.length > 200) return undefined;
    const r = this.db.prepare("SELECT * FROM pages WHERE share_token_hash = ?").get(sha256(rawToken));
    return r ? this.rowToPage(r) : undefined;
  }

  list(opts: { chatId?: string; query?: string; archived?: "0" | "1" | "all" } = {}): Page[] {
    const where: string[] = [];
    const args: any[] = [];
    if (opts.chatId) {
      where.push("chat_id = ?");
      args.push(opts.chatId);
    }
    if (opts.archived === "1") where.push("archived_at IS NOT NULL");
    else if (opts.archived !== "all") where.push("archived_at IS NULL");
    const terms = searchTerms(opts.query ?? "");
    for (const t of terms) {
      const pat = `%${escapeLike(t)}%`;
      where.push("(lower_all(title) LIKE ? ESCAPE '\\' OR lower_all(body) LIKE ? ESCAPE '\\')");
      args.push(pat, pat);
    }
    const sql = `SELECT * FROM pages ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY updated_at DESC, rowid DESC LIMIT 500`;
    return (this.db.prepare(sql).all(...args) as any[]).map((r) => this.rowToPage(r));
  }

  agentCanSee(agentId: string, page: Page): boolean {
    if (page.scope === "workspace") return true;
    return !!page.chatId && this.svc.isMember(page.chatId, "agent", agentId);
  }

  /** The pages an agent may use for an answer in this chat (see agentChatsOpenIn). */
  listForAgent(agentId: string, chatId: string, query?: string): Page[] {
    const open = new Set(this.svc.agentChatsOpenIn(agentId, chatId));
    return this.list({ query, archived: "0" }).filter((p) => p.scope === "workspace" || (!!p.chatId && open.has(p.chatId)));
  }

  /** One page by its id. Work handed over in an old agents' chat, which everybody can read, names the page, so there the agent's own access counts. */
  agentCanUse(agentId: string, chatId: string, page: Page): boolean {
    if (!this.agentCanSee(agentId, page)) return false;
    const chat = this.svc.chat(chatId);
    return page.scope === "workspace" || (chat?.kind === "agents" && !chat.origin) || this.svc.agentChatsOpenIn(agentId, chatId).includes(page.chatId ?? "");
  }

  create(input: {
    title: string;
    body?: string;
    icon?: string;
    chatId?: string | null;
    scope?: PageScope;
    authorType: "user" | "agent";
    authorId: string;
    note?: string;
  }): Page {
    const count = (this.db.prepare("SELECT COUNT(*) AS n FROM pages").get() as any).n;
    if (count >= MAX_PAGES_PER_WORKSPACE) {
      throw new Error(`This workspace has reached the limit of ${MAX_PAGES_PER_WORKSPACE} pages.`);
    }
    const title = String(input.title ?? "").trim();
    if (!title) throw new Error("title is required");
    if (title.length > MAX_PAGE_TITLE) throw new Error(`title must be at most ${MAX_PAGE_TITLE} characters`);
    const body = String(input.body ?? "");
    if (body.length > MAX_PAGE_BODY) throw new Error(`body must be at most ${MAX_PAGE_BODY} characters`);
    const icon = normalizePageIcon(input.icon ?? "");
    const chatId = input.chatId || null;
    const scope: PageScope = input.scope === "workspace" ? "workspace" : input.scope === "chat" ? "chat" : chatId ? "chat" : "workspace";
    if (scope === "chat" && !chatId) throw new Error("Choose a chat, or set visibility to everyone in the workspace");
    const note = String(input.note ?? "").trim().slice(0, MAX_PAGE_NOTE);
    const pid = id("pg_");
    const ts = now();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO pages(id, title, icon, body, chat_id, scope, version, created_by_type, created_by_id, updated_by_type, updated_by_id, created_at, updated_at)
           VALUES(?,?,?,?,?,?,1,?,?,?,?,?,?)`,
        )
        .run(pid, title, icon, body, chatId, scope, input.authorType, input.authorId, input.authorType, input.authorId, ts, ts);
      this.db
        .prepare(
          `INSERT INTO page_versions(id, page_id, n, title, body, author_type, author_id, note, ts)
           VALUES(?,?,1,?,?,?,?,?,?)`,
        )
        .run(id("pv_"), pid, title, body, input.authorType, input.authorId, note || "Created", ts);
      this.db.exec("COMMIT");
    } catch (e) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      throw e;
    }
    const page = this.get(pid)!;
    this.bus.emitEvent({ type: "page", chatId: page.chatId ?? "", scope: page.scope, page: this.toSummary(page) });
    return page;
  }

  update(
    pid: string,
    patch: {
      title?: string;
      icon?: string;
      body?: string;
      scope?: PageScope;
      archived?: boolean;
      baseVersion?: number;
      note?: string;
      /** Replace the author's own latest unnoted version when within VERSION_COALESCE_MS. */
      coalesce?: boolean;
      authorType: "user" | "agent";
      authorId: string;
    },
  ): { page: Page } | { conflict: Page } {
    const existing = this.get(pid);
    if (!existing) throw new Error("no such page");
    if (patch.baseVersion !== undefined && Number(patch.baseVersion) !== existing.version) {
      return { conflict: existing };
    }
    let nextTitle = existing.title;
    if (patch.title !== undefined) {
      const t = String(patch.title).trim();
      if (!t) throw new Error("title is required");
      if (t.length > MAX_PAGE_TITLE) throw new Error(`title must be at most ${MAX_PAGE_TITLE} characters`);
      nextTitle = t;
    }
    let nextBody = existing.body;
    if (patch.body !== undefined) {
      const b = String(patch.body);
      if (b.length > MAX_PAGE_BODY) throw new Error(`body must be at most ${MAX_PAGE_BODY} characters`);
      nextBody = b;
    }
    const nextIcon = patch.icon !== undefined ? normalizePageIcon(patch.icon) : existing.icon;
    let nextScope = existing.scope;
    if (patch.scope !== undefined) {
      if (patch.scope !== "chat" && patch.scope !== "workspace") throw new Error("scope must be chat or workspace");
      if (patch.scope === "chat" && !existing.chatId) throw new Error("This page has no chat, so it stays visible to everyone");
      nextScope = patch.scope;
    }
    const nextArchivedAt = patch.archived !== undefined ? (patch.archived ? now() : null) : existing.archivedAt;
    const contentChanged = nextTitle !== existing.title || nextBody !== existing.body;
    const note = String(patch.note ?? "").trim().slice(0, MAX_PAGE_NOTE);
    const ts = Math.max(now(), existing.updatedAt + 1);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      // Re-verify version inside transaction to eliminate races
      const cur = this.db.prepare("SELECT version FROM pages WHERE id = ?").get(pid) as { version: number } | undefined;
      if (!cur) {
        this.db.exec("ROLLBACK");
        throw new Error("no such page");
      }
      if (patch.baseVersion !== undefined && Number(patch.baseVersion) !== cur.version) {
        this.db.exec("ROLLBACK");
        return { conflict: this.get(pid)! };
      }

      let coalesceRowId: string | null = null;
      if (contentChanged && patch.coalesce && !note) {
        const latest = this.db
          .prepare("SELECT id, n, author_type, author_id, note, ts FROM page_versions WHERE page_id = ? ORDER BY n DESC LIMIT 1")
          .get(pid) as { id: string; n: number; author_type: string; author_id: string; note: string; ts: number } | undefined;
        if (
          latest &&
          latest.n === cur.version &&
          latest.author_type === patch.authorType &&
          latest.author_id === patch.authorId &&
          !(latest.note ?? "").trim() &&
          ts - latest.ts <= VERSION_COALESCE_MS
        ) {
          coalesceRowId = latest.id;
        }
      }

      const nextVersion = contentChanged ? (coalesceRowId ? cur.version : cur.version + 1) : cur.version;
      this.db
        .prepare(
          `UPDATE pages
              SET title = ?, icon = ?, body = ?, scope = ?, version = ?, updated_by_type = ?, updated_by_id = ?, updated_at = ?, archived_at = ?
            WHERE id = ?`,
        )
        .run(nextTitle, nextIcon, nextBody, nextScope, nextVersion, patch.authorType, patch.authorId, ts, nextArchivedAt, pid);
      if (contentChanged) {
        if (coalesceRowId) {
          // Keep the window-start ts on the version row so continuous editing still creates a checkpoint every 5 minutes.
          this.db.prepare("UPDATE page_versions SET title = ?, body = ? WHERE id = ?").run(nextTitle, nextBody, coalesceRowId);
        } else {
          this.saveVersionRow(pid, nextVersion, nextTitle, nextBody, patch.authorType, patch.authorId, note, ts);
        }
      }
      this.db.exec("COMMIT");
    } catch (e) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      throw e;
    }

    const page = this.get(pid)!;
    this.bus.emitEvent({ type: "page", chatId: page.chatId ?? "", scope: page.scope, page: this.toSummary(page) });
    return { page };
  }

  private saveVersionRow(
    pageId: string,
    n: number,
    title: string,
    body: string,
    authorType: "user" | "agent",
    authorId: string,
    note: string,
    ts: number,
  ): void {
    this.db
      .prepare(
        `INSERT INTO page_versions(id, page_id, n, title, body, author_type, author_id, note, ts)
         VALUES(?,?,?,?,?,?,?,?,?)`,
      )
      .run(id("pv_"), pageId, n, title, body, authorType, authorId, note, ts);
    this.db
      .prepare(
        `DELETE FROM page_versions
          WHERE page_id = ?
            AND id NOT IN (SELECT id FROM page_versions WHERE page_id = ? ORDER BY n DESC LIMIT ?)`,
      )
      .run(pageId, pageId, MAX_PAGE_VERSIONS);
  }

  versions(pageId: string): PageVersionSummary[] {
    const rows = this.db
      .prepare("SELECT * FROM page_versions WHERE page_id = ? ORDER BY n DESC LIMIT ?")
      .all(pageId, MAX_PAGE_VERSIONS) as any[];
    return rows.map((r) => ({
      id: r.id,
      pageId: r.page_id,
      n: r.n,
      title: r.title,
      authorType: r.author_type,
      authorId: r.author_id,
      authorName: this.resolveAuthor(r.author_type, r.author_id),
      note: r.note ?? "",
      ts: r.ts,
      length: String(r.body ?? "").length,
      preview: plainExcerpt(String(r.body ?? ""), 160),
    }));
  }

  version(pageId: string, n: number): PageVersion | undefined {
    const r = this.db.prepare("SELECT * FROM page_versions WHERE page_id = ? AND n = ?").get(pageId, n) as any;
    if (!r) return undefined;
    return {
      id: r.id,
      pageId: r.page_id,
      n: r.n,
      title: r.title,
      body: r.body,
      authorType: r.author_type,
      authorId: r.author_id,
      authorName: this.resolveAuthor(r.author_type, r.author_id),
      note: r.note ?? "",
      ts: r.ts,
      length: String(r.body ?? "").length,
      preview: plainExcerpt(String(r.body ?? ""), 160),
    };
  }

  restore(pageId: string, n: number, authorType: "user" | "agent", authorId: string): Page {
    const existing = this.get(pageId);
    if (!existing) throw new Error("no such page");
    const ver = this.version(pageId, n);
    if (!ver) throw new Error("no such version");
    const nextVersion = existing.version + 1;
    const ts = Math.max(now(), existing.updatedAt + 1);
    const note = `Restored version ${n}`;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `UPDATE pages
              SET title = ?, body = ?, version = ?, updated_by_type = ?, updated_by_id = ?, updated_at = ?
            WHERE id = ?`,
        )
        .run(ver.title, ver.body, nextVersion, authorType, authorId, ts, pageId);
      this.saveVersionRow(pageId, nextVersion, ver.title, ver.body, authorType, authorId, note, ts);
      this.db.exec("COMMIT");
    } catch (e) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      throw e;
    }
    const page = this.get(pageId)!;
    this.bus.emitEvent({ type: "page", chatId: page.chatId ?? "", scope: page.scope, page: this.toSummary(page) });
    return page;
  }

  remove(pageId: string): void {
    const existing = this.get(pageId);
    if (!existing) throw new Error("no such page");
    this.db.prepare("DELETE FROM pages WHERE id = ?").run(pageId);
    this.bus.emitEvent({ type: "page", chatId: existing.chatId ?? "", scope: existing.scope, pageId: existing.id, deleted: true });
  }

  setShare(pageId: string, tokenHash: string | null, byUserId: string | null): Page {
    const existing = this.get(pageId);
    if (!existing) throw new Error("no such page");
    const ts = tokenHash ? now() : null;
    this.db
      .prepare("UPDATE pages SET share_token_hash = ?, share_created_at = ?, share_created_by = ? WHERE id = ?")
      .run(tokenHash, ts, tokenHash ? byUserId : null, pageId);
    const page = this.get(pageId)!;
    this.bus.emitEvent({ type: "page", chatId: page.chatId ?? "", scope: page.scope, page: this.toSummary(page) });
    return page;
  }

  // ---------------------------------------------------------------- comments
  private rowToComment(r: any): PageComment {
    return {
      id: r.id,
      pageId: r.page_id,
      authorType: r.author_type,
      authorId: r.author_id,
      authorName: this.resolveAuthor(r.author_type, r.author_id),
      body: r.body,
      ts: r.ts,
      resolvedAt: r.resolved_at ?? null,
    };
  }

  comment(cid: string): PageComment | undefined {
    const r = this.db.prepare("SELECT * FROM page_comments WHERE id = ?").get(cid);
    return r ? this.rowToComment(r) : undefined;
  }

  comments(pageId: string): PageComment[] {
    return (this.db.prepare("SELECT * FROM page_comments WHERE page_id = ? ORDER BY ts ASC, rowid ASC").all(pageId) as any[]).map((r) =>
      this.rowToComment(r),
    );
  }

  addComment(input: { pageId: string; authorType: "user" | "agent"; authorId: string; body: string }): PageComment {
    const p = this.get(input.pageId);
    if (!p) throw new Error("no such page");
    const body = String(input.body ?? "").trim();
    if (!body) throw new Error("comment is required");
    if (body.length > MAX_PAGE_COMMENT) throw new Error(`comment must be at most ${MAX_PAGE_COMMENT} characters`);
    const cid = id("pc_");
    let ts = now();
    const last = this.db.prepare("SELECT MAX(ts) AS t FROM page_comments WHERE page_id = ?").get(p.id) as any;
    if (last?.t && ts <= last.t) ts = last.t + 1;
    this.db
      .prepare("INSERT INTO page_comments(id, page_id, author_type, author_id, body, ts) VALUES(?,?,?,?,?,?)")
      .run(cid, p.id, input.authorType, input.authorId, body, ts);
    const cm = this.comment(cid)!;
    const updated = this.get(p.id)!;
    this.bus.emitEvent({ type: "page_comment", chatId: p.chatId ?? "", scope: p.scope, pageId: p.id, comment: cm });
    this.bus.emitEvent({ type: "page", chatId: p.chatId ?? "", scope: p.scope, page: this.toSummary(updated) });

    // Wake mentioned agents in the page's chat when a person comments.
    if (input.authorType === "user" && p.chatId) {
      const named = mentions(body);
      if (named.length) {
        const agentsHere = this.svc.chatAgents(p.chatId);
        for (const h of named) {
          const ag = agentsHere.find((x) => x.handle === h);
          if (ag) {
            this.svc.deliver({
              agentId: ag.id,
              chatId: p.chatId,
              fromType: "user",
              fromId: input.authorId,
              text: `Comment on page "${p.title}" (${p.id}):\n${body}`,
              hop: 0,
              goalId: cid,
            });
          }
        }
      }
    }
    return cm;
  }

  setCommentResolved(cid: string, resolved: boolean): PageComment {
    const existing = this.comment(cid);
    if (!existing) throw new Error("no such comment");
    const p = this.get(existing.pageId);
    if (!p) throw new Error("no such page");
    const ts = resolved ? now() : null;
    this.db.prepare("UPDATE page_comments SET resolved_at = ? WHERE id = ?").run(ts, cid);
    const cm = this.comment(cid)!;
    this.bus.emitEvent({ type: "page_comment", chatId: p.chatId ?? "", scope: p.scope, pageId: p.id, comment: cm });
    return cm;
  }

  deleteComment(cid: string): void {
    const existing = this.comment(cid);
    if (!existing) throw new Error("no such comment");
    const p = this.get(existing.pageId);
    this.db.prepare("DELETE FROM page_comments WHERE id = ?").run(cid);
    if (p) {
      const updated = this.get(p.id)!;
      this.bus.emitEvent({ type: "page_comment", chatId: p.chatId ?? "", scope: p.scope, pageId: p.id, commentId: cid, deleted: true });
      this.bus.emitEvent({ type: "page", chatId: p.chatId ?? "", scope: p.scope, page: this.toSummary(updated) });
    }
  }
}
