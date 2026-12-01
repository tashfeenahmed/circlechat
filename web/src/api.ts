// SPDX-License-Identifier: AGPL-3.0-only
// One fetch wrapper for the CircleChat JSON API, plus the shapes it returns.

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function call<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data: any = null;
  const text = await res.text();
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const msg = (data && data.error) || `Something went wrong (${res.status})`;
    if (res.status === 401 && path !== "/api/login") window.dispatchEvent(new CustomEvent("cc:signedout"));
    throw new ApiError(res.status, msg.charAt(0).toUpperCase() + msg.slice(1));
  }
  return data as T;
}

export const api = {
  get: <T = any>(p: string) => call<T>("GET", p),
  post: <T = any>(p: string, b: unknown = {}) => call<T>("POST", p, b),
  put: <T = any>(p: string, b: unknown = {}) => call<T>("PUT", p, b),
  patch: <T = any>(p: string, b: unknown = {}) => call<T>("PATCH", p, b),
  del: <T = any>(p: string) => call<T>("DELETE", p),
};

/** Upload a file to a chat with progress reporting and cancellation. */
export function uploadChatFile(
  chatId: string,
  file: File,
  onProgress?: (pct: number) => void,
): { promise: Promise<MessageFile>; abort: () => void } {
  const xhr = new XMLHttpRequest();
  const promise = new Promise<MessageFile>((resolve, reject) => {
    xhr.open("POST", `/api/chats/${encodeURIComponent(chatId)}/files`);
    xhr.withCredentials = true;
    xhr.setRequestHeader("x-file-name", encodeURIComponent(file.name || "file"));
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) onProgress?.(Math.min(100, Math.round((e.loaded / e.total) * 100)));
    };
    xhr.onload = () => {
      let data: any = null;
      try {
        data = xhr.responseText ? JSON.parse(xhr.responseText) : null;
      } catch {
        data = null;
      }
      if (xhr.status >= 200 && xhr.status < 300 && data?.file) {
        onProgress?.(100);
        resolve(data.file as MessageFile);
      } else {
        const msg = (data && data.error) || `Upload failed (${xhr.status})`;
        if (xhr.status === 401) window.dispatchEvent(new CustomEvent("cc:signedout"));
        reject(new ApiError(xhr.status, msg.charAt(0).toUpperCase() + msg.slice(1)));
      }
    };
    xhr.onerror = () => reject(new Error("Upload failed"));
    xhr.onabort = () => reject(new Error("Upload cancelled"));
    xhr.send(file);
  });
  return { promise, abort: () => xhr.abort() };
}

export async function uploadAgentAvatar(agentId: string, blob: Blob): Promise<Agent> {
  const res = await fetch(`/api/agents/${encodeURIComponent(agentId)}/avatar`, {
    method: "PUT",
    credentials: "same-origin",
    headers: { "content-type": blob.type || "image/png" },
    body: blob,
  });
  let data: any = null;
  const text = await res.text();
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const msg = (data && data.error) || `Upload failed (${res.status})`;
    if (res.status === 401) window.dispatchEvent(new CustomEvent("cc:signedout"));
    throw new ApiError(res.status, msg.charAt(0).toUpperCase() + msg.slice(1));
  }
  return data.agent as Agent;
}

// ---------------------------------------------------------------- shapes
export type Role = "owner" | "admin" | "builder" | "member";
export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  tz?: string;
  createdAt?: number;
}
export interface Invite {
  id: string;
  role: Role;
  name: string;
  email: string;
  chats: string[];
  createdBy: string;
  createdByName: string;
  createdAt: number;
  expiresAt: number;
  usedAt: number | null;
  usedBy: string | null;
  usedByName: string;
  revokedAt: number | null;
  status: "pending" | "used" | "expired" | "revoked";
}
export interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  createdAt: number;
  lastUsedAt: number | null;
}
export type AgentState = "stopped" | "starting" | "idle" | "working" | "waiting_approval" | "crashed" | "sleeping" | "budget";
export interface AgentStatus {
  state: AgentState;
  detail: string;
  since: number;
  heartbeat: number;
  chatId?: string;
}
export interface AgentTemplate {
  id: string;
  title: string;
  name: string;
  roleTitle: string;
  style: string;
  colour: string;
  description: string;
  autonomy: "ask" | "act" | "auto";
  instructions: string;
  apps: string[];
  tryAsking: [string, string, string];
  scheduleHint: string;
}

let templatesCache: Promise<AgentTemplate[]> | null = null;
export function loadTemplates(): Promise<AgentTemplate[]> {
  if (!templatesCache) {
    templatesCache = api
      .get<{ templates: AgentTemplate[] }>("/api/agent-templates")
      .then((r) => r.templates)
      .catch(() => {
        templatesCache = null;
        return [];
      });
  }
  return templatesCache;
}

export interface InstructionVersionSummary {
  id: string;
  ts: number;
  savedBy: string;
  savedByName: string;
  length: number;
  preview: string;
}
export interface InstructionVersion {
  id: string;
  agentId: string;
  ts: number;
  savedBy: string;
  savedByName: string;
  instructions: string;
}

export interface Agent {
  id: string;
  handle: string;
  name: string;
  roleTitle: string;
  style: string;
  colour: string;
  avatarUrl?: string | null;
  engine: string;
  model: string;
  instructions: string;
  autonomy: "ask" | "act" | "auto";
  sandbox: "docker" | "local";
  email: string;
  budgetCents: number;
  templateId?: string;
  createdBy: string;
  createdAt: number;
  status: AgentStatus;
  monthCostMicros: number;
}
export interface Member {
  type: "user" | "agent";
  id: string;
}
export type MsgKind = "text" | "plan" | "approval" | "handoff" | "memory" | "system" | "error" | "trigger" | "schedule";
export interface MessageFile {
  id: string;
  name: string;
  mime: string;
  size: number;
  width?: number;
  height?: number;
}
export interface ReplyMeta {
  id: string;
  authorType: "user" | "agent" | "system";
  authorId: string;
  authorName: string;
  excerpt: string;
}
export interface ReactionSummary {
  emoji: string;
  count: number;
  mine: boolean;
  names: string[];
}
export interface Message {
  id: string;
  chatId: string;
  authorType: "user" | "agent" | "system";
  authorId: string;
  kind: MsgKind;
  body: string;
  meta: Record<string, any>;
  ts: number;
  reactions?: ReactionSummary[];
}
export interface Chat {
  id: string;
  kind: "group" | "dm" | "agents";
  name: string;
  createdAt: number;
  members: Member[];
  last?: Message | null;
  unread?: number;
  markedUnread?: boolean;
  unreadDot?: boolean;
  pinned?: boolean;
}
export interface Approval {
  id: string;
  agentId: string;
  chatId: string;
  source: "acp" | "gateway";
  title: string;
  detail: any;
  options: { id: string; label: string }[];
  state: "pending" | "approved" | "denied" | "expired" | "cancelled";
  decision: string | null;
  decidedBy: string | null;
  reason: string | null;
  createdAt: number;
  expiresAt: number;
}
export type TaskPriority = "" | "low" | "medium" | "high" | "urgent";
export interface Task {
  id: string;
  chatId: string;
  title: string;
  description?: string;
  priority?: TaskPriority;
  assigneeType: string;
  assigneeId: string;
  status: "todo" | "working" | "needs_you" | "checking" | "done";
  planId: string;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  commentCount?: number;
}
export interface TaskComment {
  id: string;
  taskId: string;
  authorType: "user" | "agent";
  authorId: string;
  body: string;
  ts: number;
}
export interface Memory {
  id: string;
  scope: "team" | "chat" | "agent";
  scopeId: string;
  text: string;
  source: string;
  byType: "user" | "agent";
  byId: string;
  createdAt: number;
  forgottenAt: number | null;
  forgottenBy: string | null;
}
export interface ActivityEntry {
  ts: number;
  kind: "message" | "thought" | "tool" | "plan" | "usage" | "lifecycle" | "error" | "stderr" | "prompt";
  text: string;
  detail?: string;
  status?: string;
  toolCallId?: string;
  toolKind?: string;
}
export interface Delivery {
  id: string;
  agentId: string;
  chatId: string;
  fromType: string;
  fromId: string;
  text: string;
  hop: number;
  state: string;
  createdAt: number;
}
export interface Grant {
  type: "workspace" | "chat" | "agent";
  id?: string;
}
export interface Schedule {
  id: string;
  kind: "webhook" | "schedule";
  name: string;
  schedule: string;
  tz: string;
  runAt: number;
  untilTs: number;
  pausedReason: "" | "failures" | "ended" | "user";
  failStreak: number;
  chatId: string;
  agentId: string;
  prompt: string;
  enabled: boolean;
  createdByType: "user" | "agent";
  createdById: string;
  requestedBy: string;
  scheduleText: string;
  nextRunAt: number | null;
}

export type BusEvent =
  | { type: "hello" }
  | { type: "message"; chatId: string; message: Message }
  | { type: "message_updated"; chatId: string; message: Message }
  | { type: "reaction"; chatId: string; messageId: string; emoji: string; userId: string; added: boolean; reactions: { emoji: string; count: number; names: string[] }[] }
  | { type: "agent_status"; agentId: string; status: AgentStatus }
  | { type: "agent_activity"; agentId: string; chatId: string; entry: ActivityEntry; append?: boolean }
  | { type: "typing"; chatId: string; agentId: string; on: boolean }
  | { type: "approval"; approval: Approval }
  | { type: "task"; chatId: string; task: Task }
  | { type: "task_comment"; chatId: string; taskId: string; comment?: TaskComment; commentId?: string; deleted?: boolean }
  | { type: "memory"; memory: Memory }
  | { type: "chat"; chat: Chat }
  | { type: "delivery"; delivery: Delivery }
  | { type: "trigger"; chatId: string; trigger: any }
  | { type: "trigger_deleted"; chatId: string; triggerId: string };
