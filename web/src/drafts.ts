// SPDX-License-Identifier: AGPL-3.0-only
// Per-user, per-chat composer drafts in localStorage (debounced writes, capped at 20,000 chars).

export const MAX_DRAFT_LEN = 20_000;
const PREFIX = "cc:draft:";

export interface DraftStorage {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function draftKey(userId: string, chatId: string): string {
  return `${PREFIX}${userId}:${chatId}`;
}

export function clampDraft(text: string): string {
  return text.length > MAX_DRAFT_LEN ? text.slice(0, MAX_DRAFT_LEN) : text;
}

export function loadUserDrafts(userId: string, storage: DraftStorage | undefined = defaultStorage()): Record<string, string> {
  const out: Record<string, string> = {};
  if (!storage || !userId) return out;
  const prefix = `${PREFIX}${userId}:`;
  try {
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (!k || !k.startsWith(prefix)) continue;
      const chatId = k.slice(prefix.length);
      const val = storage.getItem(k);
      if (chatId && val && val.trim()) out[chatId] = clampDraft(val);
    }
  } catch {
    /* private mode or blocked storage */
  }
  return out;
}

export function writeDraftNow(userId: string, chatId: string, text: string, storage: DraftStorage | undefined = defaultStorage()): void {
  if (!storage || !userId || !chatId) return;
  const k = draftKey(userId, chatId);
  try {
    const capped = clampDraft(text);
    if (capped.trim()) storage.setItem(k, capped);
    else storage.removeItem(k);
  } catch {
    /* quota or blocked storage */
  }
}

export function clearUserDrafts(userId: string, storage: DraftStorage | undefined = defaultStorage()): void {
  if (!storage || !userId) return;
  const prefix = `${PREFIX}${userId}:`;
  try {
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k && k.startsWith(prefix)) keys.push(k);
    }
    for (const k of keys) storage.removeItem(k);
  } catch {
    /* ignore */
  }
}

export class DraftWriter {
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private pending = new Map<string, { userId: string; chatId: string; text: string }>();
  private delayMs: number;
  private storage?: DraftStorage;

  constructor(delayMs = 250, storage: DraftStorage | undefined = defaultStorage()) {
    this.delayMs = delayMs;
    this.storage = storage;
  }

  schedule(userId: string, chatId: string, text: string): void {
    const k = draftKey(userId, chatId);
    const capped = clampDraft(text);
    this.pending.set(k, { userId, chatId, text: capped });
    const prev = this.timers.get(k);
    if (prev !== undefined) clearTimeout(prev);
    this.timers.set(
      k,
      setTimeout(() => {
        this.timers.delete(k);
        const item = this.pending.get(k);
        this.pending.delete(k);
        if (item) writeDraftNow(item.userId, item.chatId, item.text, this.storage);
      }, this.delayMs),
    );
  }

  clear(userId: string, chatId: string): void {
    const k = draftKey(userId, chatId);
    const prev = this.timers.get(k);
    if (prev !== undefined) clearTimeout(prev);
    this.timers.delete(k);
    this.pending.delete(k);
    writeDraftNow(userId, chatId, "", this.storage);
  }

  clearUser(userId: string): void {
    const prefix = `${PREFIX}${userId}:`;
    for (const [k, t] of [...this.timers.entries()]) {
      if (k.startsWith(prefix)) {
        clearTimeout(t);
        this.timers.delete(k);
        this.pending.delete(k);
      }
    }
    clearUserDrafts(userId, this.storage);
  }

  flushAll(): void {
    for (const [k, t] of [...this.timers.entries()]) {
      clearTimeout(t);
      this.timers.delete(k);
      const item = this.pending.get(k);
      this.pending.delete(k);
      if (item) writeDraftNow(item.userId, item.chatId, item.text, this.storage);
    }
  }
}

function defaultStorage(): DraftStorage | undefined {
  try {
    return typeof localStorage !== "undefined" ? localStorage : undefined;
  } catch {
    return undefined;
  }
}
