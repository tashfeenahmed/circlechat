// SPDX-License-Identifier: AGPL-3.0-only
// File storage, byte sniffing, safe filenames, and link-safe agent file reading.
import { createHash } from "node:crypto";
import {
  mkdirSync,
  existsSync,
  lstatSync,
  fstatSync,
  openSync,
  readSync,
  writeSync,
  closeSync,
  renameSync,
  unlinkSync,
  realpathSync,
  constants as FS,
} from "node:fs";
import { basename, extname, join, resolve, sep } from "node:path";
import { readZip } from "./zip.ts";

export const DEFAULT_MAX_UPLOAD_MB = 25;
export const MAX_FILES_PER_MESSAGE = 10;
export const MAX_FILENAME_LEN = 200;
export const ORPHAN_FILE_TTL_MS = 24 * 3600_000;
export const MAX_DELIVERY_COPY_BYTES = 100 * 1024 * 1024;
export const MAX_AVATAR_BYTES = 2 * 1024 * 1024;

/** Only these four image types may ever be served inline (sniffed from magic bytes). */
export const INLINE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
/**
 * A web page that somebody made may run its own code when a person looks at it in the chat, but on its own:
 * no cookies or data of the workspace (an origin of its own), and nothing from or to the internet.
 */
export const HTML_VIEW_CSP =
  "sandbox allow-scripts allow-forms allow-modals; default-src 'none'; script-src 'unsafe-inline' data: blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";
export const MAX_HTML_VIEW_BYTES = 10 * 1024 * 1024;
export const isHtmlName = (name: string) => /\.html?$/i.test(name);

export const AVATAR_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);

export type FileKind = "image" | "document" | "other";
export type FileTypeBucket = "image" | "document" | "spreadsheet" | "pdf" | "archive" | "other";
export const FILE_TYPE_BUCKETS = ["image", "document", "spreadsheet", "pdf", "archive", "other"] as const;
export type FileSortField = "modified" | "name" | "size";
export type SortDir = "asc" | "desc";

export const DOCUMENT_MIMES = new Set(["application/pdf", "text/plain", "text/csv", "application/json"]);
export const DOCUMENT_EXTS = new Set([
  ".pdf",
  ".txt",
  ".md",
  ".markdown",
  ".log",
  ".csv",
  ".tsv",
  ".json",
  ".xml",
  ".yaml",
  ".yml",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".rtf",
  ".odt",
  ".ods",
  ".odp",
]);

export const SPREADSHEET_EXTS = new Set([".csv", ".tsv", ".xls", ".xlsx", ".ods", ".numbers"]);
export const ARCHIVE_EXTS = new Set([".zip", ".tar", ".gz", ".tgz", ".7z", ".rar", ".bz2", ".xz"]);
export const DOC_ONLY_EXTS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".log",
  ".json",
  ".xml",
  ".yaml",
  ".yml",
  ".doc",
  ".docx",
  ".ppt",
  ".pptx",
  ".rtf",
  ".odt",
  ".odp",
  ".pages",
  ".key",
]);

/** Classify a stored file into image, document or other for the Files library. */
export function classifyFileKind(mime: string, name = ""): FileKind {
  if (INLINE_IMAGE_MIMES.has(mime)) return "image";
  if (DOCUMENT_MIMES.has(mime)) return "document";
  const ext = extname(cleanFileName(name)).toLowerCase();
  if (DOCUMENT_EXTS.has(ext)) return "document";
  return "other";
}

/** Classify a stored file into Drive-style type buckets: image, pdf, spreadsheet, archive, document or other. */
export function classifyFileType(mime: string, name = ""): FileTypeBucket {
  if (INLINE_IMAGE_MIMES.has(mime)) return "image";
  const ext = extname(cleanFileName(name)).toLowerCase();
  if (mime === "application/pdf" || ext === ".pdf") return "pdf";
  if (mime === "text/csv" || SPREADSHEET_EXTS.has(ext)) return "spreadsheet";
  if (mime === "application/zip" || ARCHIVE_EXTS.has(ext)) return "archive";
  if (mime === "text/plain" || mime === "application/json" || DOC_ONLY_EXTS.has(ext)) return "document";
  return "other";
}

const SAFE_ID = /^f_[A-Za-z0-9_-]+$/;
const HEAD_BYTES = 64 * 1024;

export function maxUploadBytes(mb?: number): number {
  const n = mb !== undefined && Number.isFinite(mb) && mb > 0 ? mb : Number(process.env.CIRCLECHAT_MAX_UPLOAD_MB || DEFAULT_MAX_UPLOAD_MB);
  const valid = Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_UPLOAD_MB;
  return Math.round(valid * 1024 * 1024);
}

/** Files in an agent's inbox start with their id (see putInInbox). Sent on, a file has its own name again. */
export const sentName = (raw: string): string => cleanFileName(raw).replace(/^f_[\w-]{14}-(?=.)/, "");

/** Clean an untrusted file name: strip paths, control chars, leading dots and quotes; cap at 200 chars. */
export function cleanFileName(raw: string): string {
  const base = String(raw || "")
    .replace(/\\/g, "/")
    .split("/")
    .pop() ?? "";
  let s = base
    .replace(/[\x00-\x1f\x7f"';<>|:*?]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "");
  if (!s) return "file";
  if (s.length <= MAX_FILENAME_LEN) return s;
  const ext = extname(s);
  if (ext && ext.length < 24 && ext.length < MAX_FILENAME_LEN - 1) {
    return s.slice(0, MAX_FILENAME_LEN - ext.length).trimEnd() + ext;
  }
  return s.slice(0, MAX_FILENAME_LEN).trimEnd() || "file";
}

/** Safe Content-Disposition header with ASCII fallback and RFC 5987 UTF-8 filename*. */
export function contentDisposition(kind: "inline" | "attachment", name: string): string {
  const clean = cleanFileName(name);
  const ascii = clean.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "file";
  const encoded = encodeURIComponent(clean).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

// ---------------------------------------------------------------- magic-byte sniffing & image dimensions

export interface SniffResult {
  mime: string;
  width?: number;
  height?: number;
}

function pngDimensions(b: Buffer): { width: number; height: number } | undefined {
  if (b.length < 24) return undefined;
  if (b.toString("ascii", 12, 16) !== "IHDR") return undefined;
  const width = b.readUInt32BE(16);
  const height = b.readUInt32BE(20);
  if (width > 0 && height > 0 && width <= 100_000 && height <= 100_000) return { width, height };
  return undefined;
}

function gifDimensions(b: Buffer): { width: number; height: number } | undefined {
  if (b.length < 10) return undefined;
  const width = b.readUInt16LE(6);
  const height = b.readUInt16LE(8);
  if (width > 0 && height > 0) return { width, height };
  return undefined;
}

function jpegDimensions(b: Buffer): { width: number; height: number } | undefined {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) break;
    while (i < b.length && b[i] === 0xff) i++;
    if (i >= b.length) break;
    const marker = b[i++];
    if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (i + 2 > b.length) break;
    const len = b.readUInt16BE(i);
    if (len < 2 || i + len > b.length) break;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (i + 7 <= b.length) {
        const height = b.readUInt16BE(i + 3);
        const width = b.readUInt16BE(i + 5);
        if (width > 0 && height > 0) return { width, height };
      }
      break;
    }
    i += len;
  }
  return undefined;
}

function webpDimensions(b: Buffer): { width: number; height: number } | undefined {
  if (b.length < 30) return undefined;
  const chunk = b.toString("ascii", 12, 16);
  if (chunk === "VP8 " && b.length >= 30) {
    const width = b.readUInt16LE(26) & 0x3fff;
    const height = b.readUInt16LE(28) & 0x3fff;
    if (width > 0 && height > 0) return { width, height };
  } else if (chunk === "VP8L" && b.length >= 25 && b[20] === 0x2f) {
    const bits = b.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    if (width > 0 && height > 0) return { width, height };
  } else if (chunk === "VP8X" && b.length >= 30) {
    const width = 1 + (b[24] | (b[25] << 8) | (b[26] << 16));
    const height = 1 + (b[27] | (b[28] << 8) | (b[29] << 16));
    if (width > 0 && height > 0) return { width, height };
  }
  return undefined;
}

/**
 * Decide MIME type from the file's leading bytes.
 * Only PNG, JPEG, GIF and WebP are recognised as inline images; SVG/HTML/etc.
 * are never returned as renderable image/document types.
 */
export function sniffFile(head: Buffer, name = ""): SniffResult {
  // PNG
  if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 && head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a) {
    return { mime: "image/png", ...pngDimensions(head) };
  }
  // JPEG
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return { mime: "image/jpeg", ...jpegDimensions(head) };
  }
  // GIF
  if (head.length >= 6 && (head.toString("ascii", 0, 6) === "GIF87a" || head.toString("ascii", 0, 6) === "GIF89a")) {
    return { mime: "image/gif", ...gifDimensions(head) };
  }
  // WebP
  if (head.length >= 12 && head.toString("ascii", 0, 4) === "RIFF" && head.toString("ascii", 8, 12) === "WEBP") {
    return { mime: "image/webp", ...webpDimensions(head) };
  }
  // PDF (metadata only: still served as attachment + application/octet-stream)
  if (head.length >= 5 && head.toString("ascii", 0, 5) === "%PDF-") {
    return { mime: "application/pdf" };
  }
  const ext = extname(cleanFileName(name)).toLowerCase();
  if (ext === ".txt" || ext === ".md" || ext === ".log") return { mime: "text/plain" };
  if (ext === ".csv") return { mime: "text/csv" };
  if (ext === ".json") return { mime: "application/json" };
  if (ext === ".zip") return { mime: "application/zip" };
  return { mime: "application/octet-stream" };
}

// ---------------------------------------------------------------- disk storage

export function filesDir(dataDir: string): string {
  return join(dataDir, "files");
}

export function fileDiskPath(dataDir: string, fileId: string): string {
  if (!SAFE_ID.test(fileId)) throw new Error("invalid file id");
  return join(filesDir(dataDir), fileId);
}

export function removeFileOnDisk(dataDir: string, fileId: string): void {
  if (!SAFE_ID.test(fileId)) return;
  try {
    unlinkSync(join(filesDir(dataDir), fileId));
  } catch {}
}

// ---------------------------------------------------------------- agent custom avatars

const SAFE_AGENT_ID = /^a_[A-Za-z0-9_-]+$/;
const EXT_TO_MIME: Record<string, string> = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp" };
const MIME_TO_EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpeg", "image/webp": "webp" };

export function avatarsDir(dataDir: string): string {
  return join(dataDir, "avatars");
}

export function avatarDiskPath(dataDir: string, agentId: string): string {
  if (!SAFE_AGENT_ID.test(agentId)) throw new Error("invalid agent id");
  return join(avatarsDir(dataDir), agentId);
}

export function parseAvatarField(raw: string | null | undefined): { mime: string; version: string } | null {
  if (!raw) return null;
  const idx = raw.indexOf(":");
  if (idx < 0) return null;
  const ext = raw.slice(0, idx);
  const version = raw.slice(idx + 1);
  const mime = EXT_TO_MIME[ext];
  if (!mime || !/^[A-Za-z0-9_-]{6,40}$/.test(version)) return null;
  return { mime, version };
}

export function removeAgentAvatar(dataDir: string, agentId: string): void {
  if (!SAFE_AGENT_ID.test(agentId)) return;
  try {
    unlinkSync(join(avatarsDir(dataDir), agentId));
  } catch {}
}

/**
 * Stream an uploaded agent picture to `<dataDir>/avatars/<agentId>`, enforcing
 * MAX_AVATAR_BYTES (2 MB) and sniffed MIME in png / jpeg / webp.
 */
export async function saveAgentAvatar(
  dataDir: string,
  agentId: string,
  source: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
  maxBytes = MAX_AVATAR_BYTES,
): Promise<{ field: string; mime: string; version: string; size: number }> {
  const dir = avatarsDir(dataDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const finalPath = avatarDiskPath(dataDir, agentId);
  const tmpPath = finalPath + ".tmp";
  const fd = openSync(tmpPath, FS.O_WRONLY | FS.O_CREAT | FS.O_TRUNC | FS.O_NOFOLLOW, 0o600);
  const hash = createHash("sha256");
  const headChunks: Buffer[] = [];
  let headLen = 0;
  let size = 0;
  let closed = false;
  const closeFd = () => {
    if (!closed) {
      closed = true;
      closeSync(fd);
    }
  };
  try {
    const reader = Symbol.asyncIterator in source ? source : streamToAsyncIterable(source);
    for await (const raw of reader) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      if (!chunk.length) continue;
      size += chunk.length;
      if (size > maxBytes) throw new FileTooLargeError(maxBytes);
      hash.update(chunk);
      if (headLen < 64) {
        const take = chunk.subarray(0, 64 - headLen);
        headChunks.push(Buffer.from(take));
        headLen += take.length;
      }
      writeAll(fd, chunk);
    }
    closeFd();
    if (size === 0) throw new Error("image is empty");
    const sniffed = sniffFile(Buffer.concat(headChunks));
    if (!AVATAR_MIMES.has(sniffed.mime)) throw new Error("picture must be a PNG, JPEG or WebP image");
    const ext = MIME_TO_EXT[sniffed.mime];
    const version = `${hash.digest("hex").slice(0, 12)}-${Date.now().toString(36)}`;
    renameSync(tmpPath, finalPath);
    return { field: `${ext}:${version}`, mime: sniffed.mime, version, size };
  } catch (e) {
    closeFd();
    try {
      unlinkSync(tmpPath);
    } catch {}
    throw e;
  }
}

export class FileTooLargeError extends Error {
  limitBytes: number;
  constructor(limitBytes: number) {
    super(`File is too large (max ${Math.round((limitBytes / (1024 * 1024)) * 10) / 10} MB)`);
    this.limitBytes = limitBytes;
  }
}

/**
 * Stream an incoming byte stream directly to `<dataDir>/files/<fileId>` without
 * buffering the whole file in memory. Enforces `maxBytes`, computes SHA-256,
 * and captures the first 64 KB for magic-byte sniffing.
 */
export async function saveStreamToFile(
  dataDir: string,
  fileId: string,
  source: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
  maxBytes: number,
): Promise<{ size: number; sha256: string; head: Buffer }> {
  const dir = filesDir(dataDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const finalPath = fileDiskPath(dataDir, fileId);
  const tmpPath = finalPath + ".tmp";
  const fd = openSync(tmpPath, FS.O_WRONLY | FS.O_CREAT | FS.O_TRUNC | FS.O_NOFOLLOW, 0o600);
  const hash = createHash("sha256");
  const headChunks: Buffer[] = [];
  let headLen = 0;
  let size = 0;
  let closed = false;
  const closeFd = () => {
    if (!closed) {
      closed = true;
      closeSync(fd);
    }
  };
  try {
    const reader = Symbol.asyncIterator in source ? source : streamToAsyncIterable(source);
    for await (const raw of reader) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      if (!chunk.length) continue;
      size += chunk.length;
      if (size > maxBytes) throw new FileTooLargeError(maxBytes);
      hash.update(chunk);
      if (headLen < HEAD_BYTES) {
        const take = chunk.subarray(0, HEAD_BYTES - headLen);
        headChunks.push(Buffer.from(take));
        headLen += take.length;
      }
      writeAll(fd, chunk);
    }
    closeFd();
    renameSync(tmpPath, finalPath);
    return { size, sha256: hash.digest("hex"), head: Buffer.concat(headChunks) };
  } catch (e) {
    closeFd();
    try {
      unlinkSync(tmpPath);
    } catch {}
    throw e;
  }
}

async function* streamToAsyncIterable(stream: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

function writeAll(fd: number, buf: Buffer): void {
  let off = 0;
  while (off < buf.length) {
    off += writeSync(fd, buf, off, buf.length - off);
  }
}

/**
 * Safely resolve and copy a regular file from an agent's own home folder into
 * `<dataDir>/files/<fileId>`. Rejects `..`, absolute paths outside the agent
 * home, symlinks anywhere along the path, directories/special files, and files
 * larger than `maxBytes`.
 */
export function saveFromAgentHome(
  dataDir: string,
  agentHome: string,
  sandbox: "docker" | "local",
  rawPath: string,
  fileId: string,
  maxBytes: number,
): { name: string; mime: string; size: number; width?: number; height?: number; sha256: string } {
  const input = String(rawPath ?? "").trim();
  if (!input || input.includes("\0")) throw new Error("path is required");

  const realHome = realpathSync(agentHome);
  let rel = input.replace(/\\/g, "/");
  if (rel === "~" || rel.startsWith("~/")) {
    rel = rel.slice(2);
  } else if (sandbox === "docker" && (rel === "/home/agent" || rel.startsWith("/home/agent/"))) {
    rel = rel.slice("/home/agent/".length);
  } else if (rel.startsWith(realHome + "/") || rel.startsWith(agentHome.replace(/\\/g, "/") + "/")) {
    const prefix = rel.startsWith(realHome + "/") ? realHome + "/" : agentHome.replace(/\\/g, "/") + "/";
    rel = rel.slice(prefix.length);
  } else if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) {
    throw new Error("path must be inside your home folder (e.g. 'work/file.csv' or 'file.csv')");
  }

  const segments = rel.split("/").filter((s) => s !== "" && s !== ".");
  if (!segments.length) throw new Error("path must point to a file inside your home folder");
  if (segments.some((s) => s === "..")) throw new Error("path must not contain '..'");

  // Try directly under home first; if not found and not already prefixed with work/ or inbox/, try under work/
  const candidates = [segments];
  if (segments[0] !== "work" && segments[0] !== "inbox") candidates.push(["work", ...segments]);

  let targetPath = "";
  for (const segs of candidates) {
    const p = walkNoSymlinks(realHome, segs);
    if (p) {
      targetPath = p;
      break;
    }
  }
  if (!targetPath) throw new Error("file not found in your home folder (pass a path like 'work/file.csv' or 'file.csv')");

  const resolvedTarget = realpathSync(targetPath);
  if (!resolvedTarget.startsWith(realHome + sep)) throw new Error("path must stay inside your home folder");

  const srcFd = openSync(targetPath, FS.O_RDONLY | FS.O_NOFOLLOW);
  const dir = filesDir(dataDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const finalPath = fileDiskPath(dataDir, fileId);
  const tmpPath = finalPath + ".tmp";
  let dstFd = -1;
  try {
    const st = fstatSync(srcFd);
    if (!st.isFile()) throw new Error("only regular files can be attached");
    if (st.size > maxBytes) throw new FileTooLargeError(maxBytes);

    dstFd = openSync(tmpPath, FS.O_WRONLY | FS.O_CREAT | FS.O_TRUNC | FS.O_NOFOLLOW, 0o600);
    const hash = createHash("sha256");
    const headChunks: Buffer[] = [];
    let headLen = 0;
    let total = 0;
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const n = readSync(srcFd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) throw new FileTooLargeError(maxBytes);
      const slice = buf.subarray(0, n);
      hash.update(slice);
      if (headLen < HEAD_BYTES) {
        const take = slice.subarray(0, HEAD_BYTES - headLen);
        headChunks.push(Buffer.from(take));
        headLen += take.length;
      }
      writeAll(dstFd, slice);
    }
    closeSync(dstFd);
    dstFd = -1;
    renameSync(tmpPath, finalPath);
    const name = sentName(basename(targetPath));
    const sniffed = sniffFile(Buffer.concat(headChunks), name);
    return {
      name,
      mime: sniffed.mime,
      size: total,
      ...(sniffed.width && sniffed.height ? { width: sniffed.width, height: sniffed.height } : {}),
      sha256: hash.digest("hex"),
    };
  } catch (e) {
    if (dstFd >= 0) {
      try {
        closeSync(dstFd);
      } catch {}
    }
    try {
      unlinkSync(tmpPath);
    } catch {}
    throw e;
  } finally {
    try {
      closeSync(srcFd);
    } catch {}
  }
}

/**
 * How many formulas in an Excel file have no saved result. Excel works them out when it opens the file,
 * but phones, mail and file previews show such cells empty or as 0. Libraries like openpyxl never save
 * results, and xlsxwriter saves 0 for each unless told otherwise.
 */
export function formulasWithoutResult(xlsx: Buffer): number {
  let sheets: string[];
  try {
    sheets = readZip(xlsx, 5000)
      .filter((e) => !e.link && /^xl\/worksheets\/[^/]+\.xml$/.test(e.path))
      .map((e) => e.read(50 * 1024 * 1024).toString("utf8"));
  } catch {
    return 0; // not a file we can read: leave it as it is
  }
  let all = 0;
  let empty = 0;
  let zero = 0;
  for (const xml of sheets) {
    for (const [, attrs, cell] of xml.matchAll(/<c\b((?:[^>"]|"[^"]*")*?)(?<!\/)>([\s\S]*?)<\/c>/g)) {
      if (!/<f[\s>/]/.test(cell) || /\bt="(str|e|b)"/.test(attrs)) continue;
      all++;
      const value = /<v[^>]*>([^<]*)<\/v>/.exec(cell)?.[1].trim() ?? "";
      if (!value) empty++;
      else if (Number(value) === 0) zero++;
    }
  }
  return zero === all ? all : empty;
}

/** Walk path segments from a trusted base dir, refusing any symlink along the way. Returns null on ENOENT. */
function walkNoSymlinks(base: string, segments: string[]): string | null {
  let cur = resolve(base);
  for (let i = 0; i < segments.length; i++) {
    cur = join(cur, segments[i]);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st) return null;
    if (st.isSymbolicLink()) throw new Error("symlinks are not allowed");
    if (i < segments.length - 1) {
      if (!st.isDirectory()) return null;
    } else {
      if (!st.isFile()) throw new Error("only regular files can be attached");
    }
  }
  return existsSync(cur) ? cur : null;
}

/**
 * Safely read a regular file from an agent's own home folder into a Buffer
 * (for email attachments). Rejects `..`, paths outside home, symlinks, and oversized files.
 */
export function readFromAgentHome(
  agentHome: string,
  sandbox: "docker" | "local",
  rawPath: string,
  maxBytes: number,
): { name: string; mime: string; data: Buffer } {
  const input = String(rawPath ?? "").trim();
  if (!input || input.includes("\0")) throw new Error("path is required");

  const realHome = realpathSync(agentHome);
  let rel = input.replace(/\\/g, "/");
  if (sandbox === "docker" && (rel === "/home/agent" || rel.startsWith("/home/agent/"))) {
    rel = rel.slice("/home/agent/".length);
  } else if (rel.startsWith(realHome + "/") || rel.startsWith(agentHome.replace(/\\/g, "/") + "/")) {
    const prefix = rel.startsWith(realHome + "/") ? realHome + "/" : agentHome.replace(/\\/g, "/") + "/";
    rel = rel.slice(prefix.length);
  } else if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) {
    throw new Error("path must be inside your home folder");
  }

  const segments = rel.split("/").filter((s) => s !== "" && s !== ".");
  if (!segments.length) throw new Error("path must point to a file inside your home folder");
  if (segments.some((s) => s === "..")) throw new Error("path must not contain '..'");

  const candidates = [segments];
  if (segments[0] !== "work" && segments[0] !== "inbox") candidates.push(["work", ...segments]);

  let targetPath = "";
  for (const segs of candidates) {
    const p = walkNoSymlinks(realHome, segs);
    if (p) {
      targetPath = p;
      break;
    }
  }
  if (!targetPath) throw new Error("file not found in your home folder");
  const resolvedTarget = realpathSync(targetPath);
  if (!resolvedTarget.startsWith(realHome + sep)) throw new Error("path must stay inside your home folder");

  const srcFd = openSync(targetPath, FS.O_RDONLY | FS.O_NOFOLLOW);
  try {
    const st = fstatSync(srcFd);
    if (!st.isFile()) throw new Error("only regular files can be attached");
    if (st.size > maxBytes) throw new FileTooLargeError(maxBytes);
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const n = readSync(srcFd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) throw new FileTooLargeError(maxBytes);
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    const data = Buffer.concat(chunks);
    const name = sentName(basename(targetPath));
    const sniffed = sniffFile(data.subarray(0, HEAD_BYTES), name);
    return { name, mime: sniffed.mime, data };
  } finally {
    try {
      closeSync(srcFd);
    } catch {}
  }
}
