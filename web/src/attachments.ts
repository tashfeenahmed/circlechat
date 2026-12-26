// SPDX-License-Identifier: AGPL-3.0-only
// Files that wait in the message box, per person and chat. They live outside the box, so they are
// still there (and still uploading) when somebody looks into another chat before sending.
import type { MessageFile } from "./api.ts";

export interface PendingAttachment {
  localId: string;
  name: string;
  size: number;
  isImage: boolean;
  previewUrl?: string;
  status: "uploading" | "ready" | "error";
  progress: number;
  uploaded?: MessageFile;
  error?: string;
  abort?: () => void;
}

const NONE: PendingAttachment[] = [];
const lists = new Map<string, PendingAttachment[]>();
const listeners = new Set<() => void>();
let seq = 0;

export const attachmentKey = (userId: string, chatId: string): string => `${userId}:${chatId}`;
export const nextAttachmentId = (): string => `att-${++seq}`;
export const pendingAttachments = (key: string): PendingAttachment[] => lists.get(key) ?? NONE;

export function changeAttachments(key: string, change: (cur: PendingAttachment[]) => PendingAttachment[]): void {
  const next = change(pendingAttachments(key));
  if (next.length) lists.set(key, next);
  else lists.delete(key);
  for (const fn of listeners) fn();
}

export function onAttachments(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** Take files out of the box: stops their uploads and frees their previews. */
export function dropAttachments(key: string, localId?: string): void {
  changeAttachments(key, (cur) =>
    cur.filter((a) => {
      if (localId && a.localId !== localId) return true;
      a.abort?.();
      if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
      return false;
    }),
  );
}

/** A long file name in the space of about two lines: the end stays, because "v2.docx" tells files apart. */
export function shortFileName(name: string, max = 40): string {
  const chars = [...name];
  if (chars.length <= max) return name;
  const end = 14;
  return `${chars.slice(0, max - end - 1).join("")}…${chars.slice(-end).join("")}`;
}
