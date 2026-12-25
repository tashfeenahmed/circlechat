// SPDX-License-Identifier: AGPL-3.0-only
// Telegram bridge: long-polling bots linking Telegram chats to CircleChat chats both ways.
// One poller per bot token (plain fetch to api.telegram.org), encrypted token in vault,
// explicit /link <code> flow so random chats are ignored, offset persisted across restarts.
import { randomBytes } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import type { DB } from "../db.ts";
import { json, now, getSetting } from "../db.ts";
import { id } from "../crypto.ts";
import type { Services, Message, MessageFileMeta } from "../services.ts";
import { toMessageFileMeta } from "../services.ts";
import type { Bus } from "../bus.ts";
import type { Gateway } from "../gateway.ts";
import {
  INLINE_IMAGE_MIMES,
  FileTooLargeError,
  cleanFileName,
  fileDiskPath,
  maxUploadBytes,
  removeFileOnDisk,
  saveStreamToFile,
  sniffFile,
} from "../files.ts";

export const MAX_TELEGRAM_BOTS = 3;
export const MAX_TELEGRAM_LINKS_PER_BOT = 20;
export const TELEGRAM_LINK_CODE_TTL_MS = 15 * 60_000;
export const TELEGRAM_MAX_MESSAGE_LEN = 4096;
export const TELEGRAM_API_BASE = "https://api.telegram.org";

export type TelegramBotStatus = "connecting" | "connected" | "rejected" | "unreachable" | "stopped";

export interface TelegramLinkView {
  id: string;
  botId: string;
  chatId: string;
  telegramChatId: string;
  telegramTitle: string;
  telegramType: string;
  enabled: boolean;
  createdAt: number;
}

export interface TelegramBotView {
  id: string;
  botId: string;
  username: string;
  name: string;
  status: TelegramBotStatus;
  error: string;
  enabled: boolean;
  linkCount: number;
  links: TelegramLinkView[];
  createdAt: number;
}

const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function randomLinkCode(len = 8): string {
  const bytes = randomBytes(len);
  let out = "";
  for (let i = 0; i < len; i++) out += CODE_CHARS[bytes[i] % CODE_CHARS.length];
  return out;
}

/** Mask Telegram bot tokens in any error message or URL so tokens never leak to logs or responses. */
export function maskTelegramToken(text: string, token?: string): string {
  let out = String(text ?? "");
  if (token) {
    out = out.split(token).join("[redacted]");
    const enc = encodeURIComponent(token);
    if (enc !== token) out = out.split(enc).join("[redacted]");
  }
  out = out.replace(/(\/bot)\d+:[A-Za-z0-9_-]{8,}/g, "$1[redacted]");
  out = out.replace(/\b\d{5,15}:[A-Za-z0-9_-]{12,}\b/g, "[redacted]");
  return out;
}

export function escapeTelegramHtml(s: string): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Safely convert CircleChat Markdown to Telegram HTML parse_mode.
 * Escapes all HTML first, then allows only <b>, <i>, <code>, <pre>, and http(s) <a> links.
 */
export function markdownToTelegramHtml(md: string): string {
  const blocks: string[] = [];
  const inlines: string[] = [];
  const links: string[] = [];

  // 1. Extract fenced code blocks before escaping or inline formatting.
  let s = String(md ?? "").replace(/```([a-zA-Z0-9_-]*)\r?\n?([\s\S]*?)```/g, (_m, lang, code) => {
    const idx = blocks.length;
    const cleanLang = String(lang || "")
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "");
    const escaped = escapeTelegramHtml(String(code).replace(/\r\n/g, "\n").replace(/\n$/, ""));
    blocks.push(cleanLang ? `<pre><code class="language-${cleanLang}">${escaped}</code></pre>` : `<pre>${escaped}</pre>`);
    return `\x01BLK${idx}\x01`;
  });

  // 2. Extract inline code spans.
  s = s.replace(/`([^`\r\n]+)`/g, (_m, code) => {
    const idx = inlines.length;
    inlines.push(`<code>${escapeTelegramHtml(code)}</code>`);
    return `\x00INL${idx}\x00`;
  });

  // 3. Extract http/https Markdown links (never javascript: or data:).
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, url) => {
    const idx = links.length;
    links.push(`<a href="${escapeTelegramHtml(url)}">${escapeTelegramHtml(label)}</a>`);
    return `\x00LNK${idx}\x00`;
  });

  // 4. Escape every remaining HTML character so no raw tags survive.
  s = escapeTelegramHtml(s);

  // 5. Allow bold and italic formatting without crossing already-opened tags or code blocks.
  s = s.replace(/\*\*([^\n*<>\x01]+?)\*\*/g, "<b>$1</b>");
  s = s.replace(/__([^\n_<>\x01]+?)__/g, "<b>$1</b>");
  s = s.replace(/(^|[^*\w])\*([^\n*<>\x01]+?)\*(?!\*)/g, "$1<i>$2</i>");
  s = s.replace(/(^|[^\w])_([^\n_<>\x01]+?)_(?!\w)/g, "$1<i>$2</i>");

  // 6. Restore extracted links, inline code and code blocks.
  s = s.replace(/\x00LNK(\d+)\x00/g, (_m, i) => links[Number(i)] ?? "");
  s = s.replace(/\x00INL(\d+)\x00/g, (_m, i) => inlines[Number(i)] ?? "");
  s = s.replace(/\x01BLK(\d+)\x01/g, (_m, i) => blocks[Number(i)] ?? "");

  return s;
}

function fitEscapedPlain(preHtml: string, raw: string, maxLen: number): { chunk: string; consumed: number } {
  const budget = maxLen - preHtml.length;
  if (budget <= 0 || !raw.length) return { chunk: preHtml.length <= maxLen ? preHtml : "", consumed: 0 };
  let lo = 0;
  let hi = Math.min(raw.length, budget);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (escapeTelegramHtml(raw.slice(0, mid)).length <= budget) lo = mid;
    else hi = mid - 1;
  }
  if (lo <= 0) return { chunk: preHtml.length <= maxLen ? preHtml : "", consumed: 0 };
  return { chunk: preHtml + escapeTelegramHtml(raw.slice(0, lo)), consumed: lo };
}

/**
 * Split a Markdown message (with an already-escaped HTML prefix on the first chunk)
 * into valid Telegram HTML chunks, each at most `maxLen` characters (default 4096).
 */
export function splitTelegramHtml(prefixHtml: string, md: string, maxLen = TELEGRAM_MAX_MESSAGE_LEN): string[] {
  const full = prefixHtml + markdownToTelegramHtml(md);
  if (full.length <= maxLen) return [full];

  const chunks: string[] = [];
  let remaining = String(md ?? "");
  let first = true;

  while (remaining.length > 0) {
    const origRemaining = remaining;
    const pre = first ? prefixHtml : "";
    const budget = Math.max(1, maxLen - pre.length);
    const candidate = pre + markdownToTelegramHtml(remaining);
    if (candidate.length <= maxLen) {
      chunks.push(candidate);
      break;
    }

    // Binary search for the largest prefix of `remaining` whose rendered HTML fits in `maxLen`.
    let lo = 0;
    let hi = Math.min(remaining.length, budget);
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const html = pre + markdownToTelegramHtml(remaining.slice(0, mid));
      if (html.length <= maxLen) lo = mid;
      else hi = mid - 1;
    }
    if (lo <= 0) {
      const fallback = fitEscapedPlain(pre, origRemaining, maxLen);
      if (fallback.consumed > 0) {
        chunks.push(fallback.chunk);
        remaining = origRemaining.slice(fallback.consumed).replace(/^\n+/, "");
      } else if (pre && pre.length <= maxLen) {
        chunks.push(pre);
      } else {
        break;
      }
      first = false;
      continue;
    }
    let cut = lo;

    // Prefer splitting at a newline or space near the cut point when not inside an unclosed fence.
    const slice = remaining.slice(0, cut);
    const nl = slice.lastIndexOf("\n");
    if (nl > cut * 0.5) {
      cut = nl + 1;
    } else {
      const sp = slice.lastIndexOf(" ");
      if (sp > cut * 0.6) cut = sp + 1;
    }

    let piece = remaining.slice(0, cut);
    // Keep fenced code blocks balanced across chunks so Telegram HTML is always valid.
    const fenceCount = (piece.match(/```/g) ?? []).length;
    if (fenceCount % 2 === 1) {
      const closed = piece + "\n```";
      if ((pre + markdownToTelegramHtml(closed)).length <= maxLen) {
        piece = closed;
        remaining = "```\n" + remaining.slice(cut);
      } else {
        // Fallback: drop trailing partial fence by shrinking cut slightly.
        const safeCut = Math.max(1, cut - 16);
        const safePiece = remaining.slice(0, safeCut) + "\n```";
        if ((pre + markdownToTelegramHtml(safePiece)).length <= maxLen) {
          piece = safePiece;
          remaining = "```\n" + remaining.slice(safeCut);
        } else {
          // Plain escaped chunk as last resort (never slices inside HTML tags or entities).
          const fallback = fitEscapedPlain(pre, origRemaining, maxLen);
          if (fallback.consumed > 0) {
            chunks.push(fallback.chunk);
            remaining = origRemaining.slice(fallback.consumed).replace(/^\n+/, "");
          } else if (pre && pre.length <= maxLen) {
            chunks.push(pre);
          } else {
            break;
          }
          first = false;
          continue;
        }
      }
    } else {
      remaining = remaining.slice(cut);
    }

    const rendered = pre + markdownToTelegramHtml(piece.trimEnd());
    if (rendered.length <= maxLen) {
      chunks.push(rendered);
    } else {
      const fallback = fitEscapedPlain(pre, origRemaining, maxLen);
      if (fallback.consumed > 0) {
        chunks.push(fallback.chunk);
        remaining = origRemaining.slice(fallback.consumed);
      } else if (pre && pre.length <= maxLen) {
        chunks.push(pre);
        remaining = origRemaining;
      } else {
        break;
      }
    }
    remaining = remaining.replace(/^\n+/, "");
    first = false;
  }

  return chunks.length ? chunks : [prefixHtml.slice(0, maxLen)];
}

export interface TelegramManagerOptions {
  dataDir: string;
  maxUploadBytes: number;
  pollTimeoutSec?: number;
  backoffBaseMs?: number;
  publicBaseUrl: () => string;
}

class TelegramBotRunner {
  readonly botId: string;
  status: TelegramBotStatus = "stopped";
  lastError = "";

  private closed = false;
  private abort?: AbortController;
  private outboundAbort?: AbortController;
  private sleepTimer?: NodeJS.Timeout;
  private sleepResolve?: () => void;
  private loopPromise?: Promise<void>;
  private offBus?: () => void;
  private unlinkedReplied = new Set<string>();
  private sendQueue = new Map<string, Promise<void>>();
  private token: string;
  private apiBase: string;
  private username: string;
  private mgr: TelegramManager;

  constructor(botId: string, token: string, apiBase: string, username: string, mgr: TelegramManager) {
    this.botId = botId;
    this.token = token;
    this.apiBase = (apiBase || TELEGRAM_API_BASE).replace(/\/+$/, "");
    this.username = username;
    this.mgr = mgr;
  }

  start(): void {
    if (!this.closed && this.offBus) return;
    this.closed = false;
    this.outboundAbort = new AbortController();
    this.setStatus("connecting", "");
    this.offBus = this.mgr.bus.onEvent((e) => {
      if (this.closed || e.type !== "message") return;
      this.enqueueOutbound(e.chatId, e.message as Message);
    });
    const p = this.pollLoop()
      .catch(() => {})
      .finally(() => {
        if (this.loopPromise === p) this.loopPromise = undefined;
      });
    this.loopPromise = p;
  }

  stop(): void {
    this.closed = true;
    this.offBus?.();
    this.offBus = undefined;
    this.abort?.abort();
    this.abort = undefined;
    this.outboundAbort?.abort();
    this.outboundAbort = undefined;
    if (this.sleepTimer) {
      clearTimeout(this.sleepTimer);
      this.sleepTimer = undefined;
    }
    this.sleepResolve?.();
    this.sleepResolve = undefined;
    this.status = "stopped";
  }

  waitDone(): Promise<void> {
    return Promise.allSettled([this.loopPromise ?? Promise.resolve(), ...this.sendQueue.values()]).then(() => undefined);
  }

  private setStatus(status: TelegramBotStatus, error: string): void {
    if (this.closed) return;
    const cleanErr = maskTelegramToken(error, this.token).slice(0, 300);
    if (this.status === status && this.lastError === cleanErr) return;
    this.status = status;
    this.lastError = cleanErr;
    try {
      this.mgr.db.prepare("UPDATE telegram_bots SET state = ?, last_error = ? WHERE id = ?").run(status, cleanErr, this.botId);
    } catch {}
  }

  private async apiCall(method: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
    const url = `${this.apiBase}/bot${this.token}/${method}`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
    } catch (e) {
      if ((e as Error).name === "AbortError") throw e;
      throw new Error(maskTelegramToken((e as Error).message || "network error", this.token));
    }
    let data: any = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (res.status === 401 || data?.error_code === 401) {
      const err: any = new Error("Token rejected by Telegram");
      err.code = "REJECTED";
      throw err;
    }
    if (!res.ok || !data?.ok) {
      const desc = maskTelegramToken(data?.description ?? `HTTP ${res.status}`, this.token);
      const err: any = new Error(desc);
      if (res.status === 404 && /not found/i.test(desc)) err.code = "REJECTED";
      throw err;
    }
    return data.result;
  }

  private async apiMultipart(method: string, form: FormData, signal?: AbortSignal): Promise<any> {
    const url = `${this.apiBase}/bot${this.token}/${method}`;
    let res: Response;
    try {
      res = await fetch(url, { method: "POST", body: form, signal });
    } catch (e) {
      if ((e as Error).name === "AbortError") throw e;
      throw new Error(maskTelegramToken((e as Error).message || "network error", this.token));
    }
    let data: any = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok || !data?.ok) {
      throw new Error(maskTelegramToken(data?.description ?? `HTTP ${res.status}`, this.token));
    }
    return data.result;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (this.closed) return resolve();
      this.sleepResolve = resolve;
      this.sleepTimer = setTimeout(() => {
        this.sleepTimer = undefined;
        this.sleepResolve = undefined;
        resolve();
      }, ms);
      this.sleepTimer.unref?.();
    });
  }

  private async pollLoop(): Promise<void> {
    let failures = 0;
    const pollTimeout = this.mgr.opts.pollTimeoutSec ?? 25;
    const backoffBase = this.mgr.opts.backoffBaseMs ?? 1000;

    while (!this.closed) {
      const row = this.mgr.db.prepare("SELECT update_offset, enabled FROM telegram_bots WHERE id = ?").get(this.botId) as
        | { update_offset: number; enabled: number }
        | undefined;
      if (!row || !row.enabled) {
        this.status = "stopped";
        return;
      }
      let offset = Number(row.update_offset ?? 0);
      const ctrl = new AbortController();
      this.abort = ctrl;
      try {
        const updates = (await this.apiCall(
          "getUpdates",
          {
            offset,
            timeout: pollTimeout,
            allowed_updates: ["message", "edited_message"],
          },
          ctrl.signal,
        )) as any[];
        this.abort = undefined;
        if (this.closed) return;
        failures = 0;
        this.setStatus("connected", "");

        if (Array.isArray(updates) && updates.length > 0) {
          for (const upd of updates) {
            if (this.closed) return;
            const uid = Number(upd?.update_id);
            if (Number.isInteger(uid) && uid + 1 > offset) {
              offset = uid + 1;
              this.mgr.db.prepare("UPDATE telegram_bots SET update_offset = ? WHERE id = ?").run(offset, this.botId);
            }
            // Edits are intentionally not synced (only `message`, not `edited_message`).
            if (upd?.message) {
              await this.handleIncoming(upd.message).catch(() => {});
            }
          }
        }
      } catch (e: any) {
        this.abort = undefined;
        if (this.closed || e?.name === "AbortError") return;
        if (e?.code === "REJECTED") {
          this.setStatus("rejected", "Token rejected by Telegram");
          return;
        }
        failures++;
        this.setStatus("unreachable", e?.message || "Could not reach Telegram");
        const wait = Math.min(30_000, backoffBase * 2 ** Math.min(failures - 1, 5));
        await this.sleep(wait);
      }
    }
  }

  private async handleIncoming(msg: any): Promise<void> {
    if (!msg || !msg.chat || msg.from?.is_bot) return;
    const tgChatId = String(msg.chat.id);
    const tgChatType = String(msg.chat.type ?? "private");
    const tgChatTitle =
      String(msg.chat.title || [msg.chat.first_name, msg.chat.last_name].filter(Boolean).join(" ") || msg.chat.username || tgChatId).slice(0, 120);
    const rawText = typeof msg.text === "string" ? msg.text : typeof msg.caption === "string" ? msg.caption : "";
    const trimmed = rawText.trim();

    // Commands: /link <code> and /unlink
    const linkMatch = /^\/link(?:@([A-Za-z0-9_]+))?(?:\s+([A-Za-z0-9_-]+))?$/i.exec(trimmed);
    if (linkMatch) {
      const targetBot = linkMatch[1]?.toLowerCase();
      if (targetBot && this.username && targetBot !== this.username.toLowerCase()) return;
      const code = (linkMatch[2] ?? "").toUpperCase();
      const reply = this.mgr.claimLinkCode(this.botId, code, tgChatId, tgChatTitle, tgChatType);
      if (reply.linked) this.unlinkedReplied.delete(tgChatId);
      await this.apiCall("sendMessage", { chat_id: tgChatId, text: reply.message }).catch(() => {});
      return;
    }

    const unlinkMatch = /^\/unlink(?:@([A-Za-z0-9_]+))?$/i.exec(trimmed);
    if (unlinkMatch) {
      const targetBot = unlinkMatch[1]?.toLowerCase();
      if (targetBot && this.username && targetBot !== this.username.toLowerCase()) return;
      const unlinked = this.mgr.unlinkByTelegramChat(this.botId, tgChatId);
      this.unlinkedReplied.delete(tgChatId);
      await this.apiCall("sendMessage", {
        chat_id: tgChatId,
        text: unlinked ? "This chat is no longer linked to CircleChat." : "This chat is not linked yet.",
      }).catch(() => {});
      return;
    }

    // Check whether this Telegram chat is linked to a CircleChat chat.
    const link = this.mgr.findLinkByTelegramChat(this.botId, tgChatId);
    if (!link) {
      if (!this.unlinkedReplied.has(tgChatId)) {
        this.unlinkedReplied.add(tgChatId);
        await this.apiCall("sendMessage", { chat_id: tgChatId, text: "This chat is not linked yet" }).catch(() => {});
      }
      return;
    }

    const tgMsgId = Number(msg.message_id);
    if (Number.isInteger(tgMsgId)) {
      const dup = this.mgr.db
        .prepare("SELECT 1 FROM telegram_message_map WHERE bot_id = ? AND telegram_chat_id = ? AND telegram_msg_id = ?")
        .get(this.botId, tgChatId, tgMsgId);
      if (dup) return;
    }

    const senderName =
      [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(" ").trim() || msg.from?.username || "Telegram user";
    const senderId = `telegram:${msg.from?.id ?? tgChatId}`;

    // Download photo or document if attached.
    const filesMeta: MessageFileMeta[] = [];
    const attachFileIds: string[] = [];
    const notes: string[] = [];

    const downloadFile = async (fileId: string, fallbackName: string) => {
      if (this.closed) return;
      try {
        const info = await this.apiCall("getFile", { file_id: fileId }, this.outboundAbort?.signal);
        if (this.closed) return;
        const filePath = String(info?.file_path ?? "").replace(/^\/+/, "");
        if (!filePath || filePath.includes("..")) return;
        const dlUrl = `${this.apiBase}/file/bot${this.token}/${filePath}`;
        const res = await fetch(dlUrl, { signal: this.outboundAbort?.signal });
        if (this.closed || !res.ok || !res.body) return;
        const fid = id("f_");
        try {
          const saved = await saveStreamToFile(this.mgr.opts.dataDir, fid, res.body as ReadableStream<Uint8Array>, this.mgr.opts.maxUploadBytes);
          if (this.closed) {
            removeFileOnDisk(this.mgr.opts.dataDir, fid);
            return;
          }
          const inferredName = cleanFileName(fallbackName || filePath.split("/").pop() || "file");
          const sniffed = sniffFile(saved.head, inferredName);
          const rec = this.mgr.svc.insertFile({
            id: fid,
            chatId: link.chatId,
            uploaderType: "user",
            uploaderId: senderId,
            name: inferredName,
            mime: sniffed.mime,
            size: saved.size,
            width: sniffed.width,
            height: sniffed.height,
            sha256: saved.sha256,
          });
          filesMeta.push(toMessageFileMeta(rec));
          attachFileIds.push(fid);
        } catch (e) {
          removeFileOnDisk(this.mgr.opts.dataDir, fid);
          if (e instanceof FileTooLargeError) {
            notes.push(`[${cleanFileName(fallbackName)} was too large to attach]`);
          }
        }
      } catch {}
    };

    if (Array.isArray(msg.photo) && msg.photo.length > 0) {
      const score = (p: any) => Number(p?.file_size ?? (Number(p?.width || 0) * Number(p?.height || 0)));
      const largest = msg.photo.reduce((best: any, cur: any) => (score(cur) >= score(best) ? cur : best), msg.photo[0]);
      if (largest?.file_id) await downloadFile(String(largest.file_id), "photo.jpg");
    }
    if (msg.document?.file_id) {
      await downloadFile(String(msg.document.file_id), String(msg.document.file_name || "document"));
    }

    if (this.closed) return;
    const body = [trimmed, ...notes].filter(Boolean).join("\n").slice(0, 20_000);
    if (!body && filesMeta.length === 0) return;

    // Map Telegram replies to CircleChat reply quotes when the original message is known.
    let replyTo: any = undefined;
    const origTgId = Number(msg.reply_to_message?.message_id);
    if (Number.isInteger(origTgId)) {
      const mapped = this.mgr.db
        .prepare("SELECT circlechat_msg_id FROM telegram_message_map WHERE bot_id = ? AND telegram_chat_id = ? AND telegram_msg_id = ?")
        .get(this.botId, tgChatId, origTgId) as { circlechat_msg_id: string } | undefined;
      if (mapped?.circlechat_msg_id) {
        replyTo = this.mgr.svc.buildReplyMeta(link.chatId, mapped.circlechat_msg_id);
      }
    }

    const meta: Record<string, any> = {
      source: "telegram",
      displayName: senderName,
      telegramBotId: this.botId,
      telegramChatId: tgChatId,
      telegramMessageId: tgMsgId,
    };
    if (replyTo) meta.replyTo = replyTo;
    if (filesMeta.length) meta.files = filesMeta;

    const posted = this.mgr.svc.post({
      chatId: link.chatId,
      authorType: "user",
      authorId: senderId,
      body,
      meta,
      attachFileIds,
    });

    if (Number.isInteger(tgMsgId)) {
      this.mgr.db
        .prepare("INSERT OR REPLACE INTO telegram_message_map(bot_id, telegram_chat_id, telegram_msg_id, circlechat_msg_id, ts) VALUES(?,?,?,?,?)")
        .run(this.botId, tgChatId, tgMsgId, posted.id, now());
    }
  }

  private enqueueOutbound(chatId: string, m: Message): void {
    if (this.closed || m.meta?.source === "telegram") return;
    const links = this.mgr.findLinksByChat(this.botId, chatId);
    if (!links.length) return;
    for (const link of links) {
      const key = link.telegramChatId;
      const prev = this.sendQueue.get(key) ?? Promise.resolve();
      const next = prev
        .catch(() => {})
        .then(() => this.sendOutbound(link.telegramChatId, m))
        .catch(() => {})
        .finally(() => {
          if (this.sendQueue.get(key) === next) this.sendQueue.delete(key);
        });
      this.sendQueue.set(key, next);
    }
  }

  private formatCardHtml(label: string, body: string, link: string): string {
    const header = `<b>${escapeTelegramHtml(label)}</b>: `;
    const footer = `\n<a href="${escapeTelegramHtml(link)}">Open in CircleChat</a>`;
    const maxBodyHtml = Math.max(0, TELEGRAM_MAX_MESSAGE_LEN - header.length - footer.length);
    const rawBody = body || label;
    const escapedBody = escapeTelegramHtml(rawBody);
    if (escapedBody.length <= maxBodyHtml) {
      return header + escapedBody + footer;
    }
    const { chunk } = fitEscapedPlain("", rawBody, Math.max(0, maxBodyHtml - 3));
    return header + chunk + "..." + footer;
  }

  private async sendHtmlMessage(
    tgChatId: string,
    html: string,
    fallbackPlain: string,
    extra: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<any> {
    try {
      return await this.apiCall("sendMessage", { chat_id: tgChatId, text: html, parse_mode: "HTML", ...extra }, signal);
    } catch (e: any) {
      if (e?.code === "REJECTED" || e?.name === "AbortError") throw e;
      if (/parse entities/i.test(String(e?.message ?? ""))) {
        const plain = fallbackPlain.slice(0, TELEGRAM_MAX_MESSAGE_LEN);
        return await this.apiCall("sendMessage", { chat_id: tgChatId, text: plain, ...extra }, signal);
      }
      throw e;
    }
  }

  private async sendOutbound(tgChatId: string, m: Message): Promise<void> {
    if (this.closed) return;
    const sig = this.outboundAbort?.signal;
    const baseUrl = this.mgr.opts.publicBaseUrl().replace(/\/+$/, "");

    // Cards and approvals go out as a short text line with a link to CircleChat.
    if (m.kind === "approval") {
      const apId = m.meta?.approvalId ? String(m.meta.approvalId) : "";
      const link = apId ? `${baseUrl}/needs/${apId}` : `${baseUrl}/chats/${m.chatId}`;
      const text = this.formatCardHtml("Approval needed", m.body, link);
      const fallback = `Approval needed: ${m.body}\n${link}`;
      const sent = await this.sendHtmlMessage(tgChatId, text, fallback, { disable_web_page_preview: true }, sig);
      this.recordOutboundMap(tgChatId, sent?.message_id, m.id);
      return;
    }
    const kind = String(m.kind);
    if (kind === "plan" || kind === "schedule" || kind === "email" || kind === "email_sent" || kind === "trigger") {
      const label =
        kind === "plan"
          ? "Plan"
          : kind === "schedule"
            ? "Schedule"
            : kind === "email"
              ? "Email"
              : kind === "email_sent"
                ? "Email sent"
                : "Trigger";
      const link = `${baseUrl}/chats/${m.chatId}`;
      const text = this.formatCardHtml(label, m.body || label, link);
      const fallback = `${label}: ${m.body || label}\n${link}`;
      const sent = await this.sendHtmlMessage(tgChatId, text, fallback, { disable_web_page_preview: true }, sig);
      this.recordOutboundMap(tgChatId, sent?.message_id, m.id);
      return;
    }
    if (m.kind !== "text") return;

    const senderName = this.mgr.svc.authorName(m.authorType, m.authorId, m.meta);
    const prefix = `<b>${escapeTelegramHtml(senderName)}</b>\n`;

    let replyTgId: number | undefined;
    if (m.meta?.replyTo?.id) {
      const row = this.mgr.db
        .prepare("SELECT telegram_msg_id FROM telegram_message_map WHERE bot_id = ? AND telegram_chat_id = ? AND circlechat_msg_id = ? ORDER BY ts DESC LIMIT 1")
        .get(this.botId, tgChatId, String(m.meta.replyTo.id)) as { telegram_msg_id: number } | undefined;
      if (row) replyTgId = row.telegram_msg_id;
    }

    const bodyText = (m.body ?? "").trim();
    if (bodyText) {
      const chunks = splitTelegramHtml(prefix, bodyText, TELEGRAM_MAX_MESSAGE_LEN);
      for (let i = 0; i < chunks.length; i++) {
        if (this.closed) return;
        const plainChunk = chunks[i]
          .replace(/<[^>]+>/g, "")
          .replace(/&quot;/g, '"')
          .replace(/&gt;/g, ">")
          .replace(/&lt;/g, "<")
          .replace(/&amp;/g, "&");
        const sent = await this.sendHtmlMessage(
          tgChatId,
          chunks[i],
          plainChunk,
          i === 0 && replyTgId ? { reply_to_message_id: replyTgId } : {},
          sig,
        );
        this.recordOutboundMap(tgChatId, sent?.message_id, m.id);
      }
    }

    const files: MessageFileMeta[] = Array.isArray(m.meta?.files) ? m.meta.files : [];
    for (let i = 0; i < files.length; i++) {
      if (this.closed) return;
      const f = files[i];
      let diskPath = "";
      try {
        diskPath = fileDiskPath(this.mgr.opts.dataDir, f.id);
      } catch {
        continue;
      }
      if (!existsSync(diskPath)) continue;
      const buf = readFileSync(diskPath);
      const isPhoto = INLINE_IMAGE_MIMES.has(f.mime);
      const form = new FormData();
      form.append("chat_id", tgChatId);
      form.append(isPhoto ? "photo" : "document", new Blob([buf], { type: f.mime || "application/octet-stream" }), f.name);
      if (!bodyText && i === 0) {
        form.append("caption", `<b>${escapeTelegramHtml(senderName)}</b>`);
        form.append("parse_mode", "HTML");
      }
      const sent = await this.apiMultipart(isPhoto ? "sendPhoto" : "sendDocument", form, sig);
      this.recordOutboundMap(tgChatId, sent?.message_id, m.id);
    }
  }

  private recordOutboundMap(tgChatId: string, tgMsgId: unknown, ccMsgId: string): void {
    if (this.closed) return;
    const n = Number(tgMsgId);
    if (!Number.isInteger(n)) return;
    try {
      this.mgr.db
        .prepare("INSERT OR REPLACE INTO telegram_message_map(bot_id, telegram_chat_id, telegram_msg_id, circlechat_msg_id, ts) VALUES(?,?,?,?,?)")
        .run(this.botId, tgChatId, n, ccMsgId, now());
    } catch {}
  }
}

export class TelegramManager {
  db: DB;
  svc: Services;
  bus: Bus;
  gateway: Gateway;
  opts: TelegramManagerOptions;
  private runners = new Map<string, TelegramBotRunner>();

  constructor(db: DB, svc: Services, bus: Bus, gateway: Gateway, opts: TelegramManagerOptions) {
    this.db = db;
    this.svc = svc;
    this.bus = bus;
    this.gateway = gateway;
    this.opts = opts;
  }

  startAll(): void {
    const rows = this.db.prepare("SELECT * FROM telegram_bots WHERE enabled = 1").all() as any[];
    for (const r of rows) this.startBot(r.id);
  }

  async stopAll(waitMs = 2_000): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const r of this.runners.values()) {
      r.stop();
      pending.push(r.waitDone());
    }
    this.runners.clear();
    if (!pending.length) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      const done = Promise.allSettled(pending).then(() => undefined);
      const bounded = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
        timer.unref();
      });
      await Promise.race([done, bounded]);
    } finally {
      clearTimeout(timer);
    }
  }

  startBot(botId: string): void {
    const r = this.db.prepare("SELECT * FROM telegram_bots WHERE id = ?").get(botId) as any;
    if (!r || !r.enabled) return;
    this.runners.get(botId)?.stop();
    let tok = "";
    try {
      tok = this.gateway.getSecret(r.secret_id);
    } catch {
      this.db.prepare("UPDATE telegram_bots SET state = 'rejected', last_error = 'Missing bot token' WHERE id = ?").run(botId);
      return;
    }
    const runner = new TelegramBotRunner(r.id, tok, r.api_base || TELEGRAM_API_BASE, r.username || "", this);
    this.runners.set(botId, runner);
    runner.start();
  }

  stopBot(botId: string): void {
    this.runners.get(botId)?.stop();
    this.runners.delete(botId);
  }

  async addBot(input: { token: string; apiBase?: string; createdBy: string }): Promise<TelegramBotView> {
    const count = (this.db.prepare("SELECT COUNT(*) AS n FROM telegram_bots").get() as { n: number }).n;
    if (count >= MAX_TELEGRAM_BOTS) throw new Error(`At most ${MAX_TELEGRAM_BOTS} Telegram bots are allowed per workspace`);

    const rawToken = String(input.token ?? "").trim();
    if (!rawToken || !/^\d+:[A-Za-z0-9_-]{8,}$/.test(rawToken)) {
      throw new Error("That does not look like a BotFather token");
    }
    const apiBase = String(input.apiBase ?? "").trim().replace(/\/+$/, "");
    if (apiBase) {
      let parsed: URL;
      try {
        parsed = new URL(apiBase);
      } catch {
        throw new Error("Invalid Telegram API base URL");
      }
      if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("Invalid Telegram API base URL");
    }

    // Validate the token with Telegram getMe before saving.
    const base = apiBase || TELEGRAM_API_BASE;
    let me: any;
    try {
      const res = await fetch(`${base}/bot${rawToken}/getMe`, { method: "POST" });
      const data: any = await res.json().catch(() => null);
      if (res.status === 401 || data?.error_code === 401 || (res.status === 404 && !data?.ok)) {
        throw new Error("Telegram rejected that bot token");
      }
      if (!res.ok || !data?.ok || !data?.result) {
        throw new Error(maskTelegramToken(data?.description || `Telegram returned HTTP ${res.status}`, rawToken));
      }
      me = data.result;
    } catch (e) {
      const msg = maskTelegramToken((e as Error).message || "Could not reach Telegram", rawToken);
      if (/rejected/i.test(msg)) throw new Error("Telegram rejected that bot token");
      throw new Error(msg);
    }

    const tgBotId = String(me.id ?? "");
    const existing = tgBotId
      ? (this.db.prepare("SELECT id FROM telegram_bots WHERE bot_id = ?").get(tgBotId) as { id: string } | undefined)
      : undefined;
    if (existing) throw new Error("That Telegram bot is already connected");

    const bid = id("tgb_");
    const secretId = this.gateway.putSecret(`telegram:${bid}`, rawToken);
    const username = String(me.username ?? "").slice(0, 80);
    const name = String(me.first_name ?? username ?? "Telegram bot").slice(0, 80);

    this.db
      .prepare(
        "INSERT INTO telegram_bots(id, bot_id, username, name, secret_id, api_base, update_offset, state, last_error, enabled, created_by, created_at) VALUES(?,?,?,?,?,?,0,'connecting','',1,?,?)",
      )
      .run(bid, tgBotId, username, name, secretId, apiBase, input.createdBy, now());

    this.startBot(bid);
    return this.botView(bid, () => true)!;
  }

  removeBot(botId: string): void {
    const r = this.db.prepare("SELECT * FROM telegram_bots WHERE id = ?").get(botId) as any;
    if (!r) throw new Error("no such Telegram bot");
    this.stopBot(botId);
    const links = this.db.prepare("SELECT id, chat_id FROM bridges WHERE kind = 'telegram' AND json_extract(config, '$.botId') = ?").all(botId) as {
      id: string;
      chat_id: string;
    }[];
    for (const l of links) {
      this.db.prepare("DELETE FROM bridges WHERE id = ?").run(l.id);
      this.bus.emitEvent({ type: "telegram_link", chatId: l.chat_id, botId, removedBridgeId: l.id });
    }
    this.db.prepare("DELETE FROM telegram_bots WHERE id = ?").run(botId);
    if (r.secret_id) this.gateway.deleteSecret(r.secret_id);
  }

  listBots(seesChat: (chatId: string) => boolean): TelegramBotView[] {
    const rows = this.db.prepare("SELECT id FROM telegram_bots ORDER BY created_at").all() as { id: string }[];
    return rows.map((r) => this.botView(r.id, seesChat)).filter(Boolean) as TelegramBotView[];
  }

  botView(botId: string, seesChat: (chatId: string) => boolean): TelegramBotView | undefined {
    const r = this.db.prepare("SELECT * FROM telegram_bots WHERE id = ?").get(botId) as any;
    if (!r) return undefined;
    const runner = this.runners.get(r.id);
    const allLinks = this.linksForBot(r.id);
    return {
      id: r.id,
      botId: r.bot_id,
      username: r.username,
      name: r.name,
      status: (runner?.status ?? r.state ?? "stopped") as TelegramBotStatus,
      error: runner ? runner.lastError : maskTelegramToken(r.last_error ?? ""),
      enabled: !!r.enabled,
      linkCount: allLinks.length,
      links: allLinks.filter((l) => seesChat(l.chatId)),
      createdAt: r.created_at,
    };
  }

  linksForBot(botId: string): TelegramLinkView[] {
    const rows = this.db
      .prepare("SELECT * FROM bridges WHERE kind = 'telegram' AND json_extract(config, '$.botId') = ? ORDER BY created_at")
      .all(botId) as any[];
    return rows.map((r) => {
      const cfg = json<any>(r.config, {});
      return {
        id: r.id,
        botId: String(cfg.botId ?? botId),
        chatId: r.chat_id,
        telegramChatId: r.external_id,
        telegramTitle: String(cfg.title || r.external_id),
        telegramType: String(cfg.type || "group"),
        enabled: !!r.enabled,
        createdAt: r.created_at,
      };
    });
  }

  findLinkByTelegramChat(botId: string, tgChatId: string): TelegramLinkView | undefined {
    const r = this.db
      .prepare("SELECT * FROM bridges WHERE kind = 'telegram' AND enabled = 1 AND external_id = ? AND json_extract(config, '$.botId') = ?")
      .get(tgChatId, botId) as any;
    if (!r) return undefined;
    const cfg = json<any>(r.config, {});
    return {
      id: r.id,
      botId,
      chatId: r.chat_id,
      telegramChatId: r.external_id,
      telegramTitle: String(cfg.title || r.external_id),
      telegramType: String(cfg.type || "group"),
      enabled: !!r.enabled,
      createdAt: r.created_at,
    };
  }

  findLinksByChat(botId: string, chatId: string): TelegramLinkView[] {
    const rows = this.db
      .prepare("SELECT * FROM bridges WHERE kind = 'telegram' AND enabled = 1 AND chat_id = ? AND json_extract(config, '$.botId') = ?")
      .all(chatId, botId) as any[];
    return rows.map((r) => {
      const cfg = json<any>(r.config, {});
      return {
        id: r.id,
        botId,
        chatId: r.chat_id,
        telegramChatId: r.external_id,
        telegramTitle: String(cfg.title || r.external_id),
        telegramType: String(cfg.type || "group"),
        enabled: !!r.enabled,
        createdAt: r.created_at,
      };
    });
  }

  createLinkCode(botId: string, chatId: string, createdBy: string): { code: string; command: string; expiresAt: number; botUsername: string } {
    const bot = this.db.prepare("SELECT * FROM telegram_bots WHERE id = ?").get(botId) as any;
    if (!bot) throw new Error("no such Telegram bot");
    const chat = this.svc.chat(chatId);
    if (!chat) throw new Error("no such chat");
    if (this.linksForBot(botId).length >= MAX_TELEGRAM_LINKS_PER_BOT) {
      throw new Error(`This bot already has ${MAX_TELEGRAM_LINKS_PER_BOT} linked chats. Unlink one first.`);
    }
    const t = now();
    // Clean expired codes for this bot.
    this.db.prepare("DELETE FROM telegram_link_codes WHERE bot_id = ? AND used_at IS NULL AND expires_at < ?").run(botId, t);
    const code = randomLinkCode(8);
    const expiresAt = t + TELEGRAM_LINK_CODE_TTL_MS;
    this.db
      .prepare("INSERT INTO telegram_link_codes(code, bot_id, chat_id, created_by, created_at, expires_at) VALUES(?,?,?,?,?,?)")
      .run(code, botId, chatId, createdBy, t, expiresAt);
    return { code, command: `/link ${code}`, expiresAt, botUsername: bot.username || "" };
  }

  getLinkCode(code: string): { code: string; botId: string; chatId: string; used: boolean; expired: boolean; bridgeId: string; expiresAt: number } | undefined {
    const r = this.db.prepare("SELECT * FROM telegram_link_codes WHERE code = ?").get(code.trim().toUpperCase()) as any;
    if (!r) return undefined;
    return {
      code: r.code,
      botId: r.bot_id,
      chatId: r.chat_id,
      used: !!r.used_at,
      expired: !r.used_at && r.expires_at <= now(),
      bridgeId: r.linked_bridge_id ?? "",
      expiresAt: r.expires_at,
    };
  }

  claimLinkCode(
    botId: string,
    rawCode: string,
    tgChatId: string,
    tgChatTitle: string,
    tgChatType: string,
  ): { linked: boolean; message: string; link?: TelegramLinkView } {
    const code = rawCode.trim().toUpperCase();
    if (!code) return { linked: false, message: "Send /link followed by the code from CircleChat." };
    const t = now();
    const row = this.db.prepare("SELECT * FROM telegram_link_codes WHERE code = ? AND bot_id = ?").get(code, botId) as any;
    if (!row || row.used_at || row.expires_at <= t) {
      return { linked: false, message: "That link code is invalid or expired. Create a new code in CircleChat." };
    }
    const chat = this.svc.chat(row.chat_id);
    if (!chat) return { linked: false, message: "That CircleChat chat no longer exists." };

    const existing = this.findLinkByTelegramChat(botId, tgChatId);
    if (existing) {
      return { linked: false, message: "This Telegram chat is already linked. Send /unlink first." };
    }

    if (this.linksForBot(botId).length >= MAX_TELEGRAM_LINKS_PER_BOT) {
      return { linked: false, message: `This bot already has ${MAX_TELEGRAM_LINKS_PER_BOT} linked chats. Unlink one first.` };
    }

    const bid = id("br_");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const claim = this.db
        .prepare("UPDATE telegram_link_codes SET used_at = ?, linked_bridge_id = ? WHERE code = ? AND bot_id = ? AND used_at IS NULL AND expires_at > ?")
        .run(t, bid, code, botId, t);
      if (claim.changes !== 1) {
        this.db.exec("ROLLBACK");
        return { linked: false, message: "That link code was already used." };
      }
      this.db
        .prepare("INSERT INTO bridges(id, kind, chat_id, external_id, secret_id, config, enabled, created_at) VALUES(?, 'telegram', ?, ?, '', ?, 1, ?)")
        .run(bid, row.chat_id, tgChatId, JSON.stringify({ botId, title: tgChatTitle, type: tgChatType }), t);
      this.db.exec("COMMIT");
    } catch (e) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      throw e;
    }

    const link = this.findLinkByTelegramChat(botId, tgChatId)!;
    this.bus.emitEvent({ type: "telegram_link", chatId: row.chat_id, botId, code, link });
    return {
      linked: true,
      link,
      message: `Linked to "${chat.name}" in CircleChat. Messages now flow both ways. Send /unlink to stop.`,
    };
  }

  unlinkByTelegramChat(botId: string, tgChatId: string): boolean {
    const existing = this.findLinkByTelegramChat(botId, tgChatId);
    if (!existing) return false;
    this.db.prepare("DELETE FROM bridges WHERE id = ?").run(existing.id);
    this.bus.emitEvent({ type: "telegram_link", chatId: existing.chatId, botId, removedBridgeId: existing.id });
    return true;
  }

  unlinkChat(bridgeId: string): { chatId: string; botId: string } {
    const r = this.db.prepare("SELECT * FROM bridges WHERE id = ? AND kind = 'telegram'").get(bridgeId) as any;
    if (!r) throw new Error("no such linked chat");
    const cfg = json<any>(r.config, {});
    const botId = String(cfg.botId ?? "");
    this.db.prepare("DELETE FROM bridges WHERE id = ?").run(r.id);
    this.bus.emitEvent({ type: "telegram_link", chatId: r.chat_id, botId, removedBridgeId: r.id });
    return { chatId: r.chat_id, botId };
  }
}

export function defaultPublicBaseUrl(db: DB, fallback: string): string {
  return (getSetting(db, "public_url") || process.env.CIRCLECHAT_PUBLIC_URL || fallback || "").replace(/\/+$/, "");
}
