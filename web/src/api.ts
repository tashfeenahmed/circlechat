// SPDX-License-Identifier: AGPL-3.0-only
// One fetch wrapper for the CircleChat JSON API, plus the shapes it returns.

export class ApiError extends Error {
  status: number;
  data: any;
  constructor(status: number, message: string, data?: any) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

async function call<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }).catch(() => {
    throw new ApiError(0, "No connection. Check your internet and try again.", null); // instead of the browser's "Failed to fetch"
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
    throw new ApiError(res.status, msg.charAt(0).toUpperCase() + msg.slice(1), data);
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
export type OAuthProviderId = "google" | "microsoft";
export interface OAuthProviderConfig {
  id: OAuthProviderId;
  configured: boolean;
  clientId: string;
  hasSecret: boolean;
  tenant: string;
  enabledLogin: boolean;
  allowedDomains: string[];
  autoJoin: boolean;
  redirectUrl: string;
  updatedAt: number;
}
export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  tz?: string;
  hasPassword?: boolean;
  authProviders?: OAuthProviderId[];
  createdAt?: number;
  /** set when this person was removed from the workspace */
  leftAt?: number;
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
  emailedAt?: number | null;
  status: "pending" | "used" | "expired" | "revoked";
}
export interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  createdAt: number;
  lastUsedAt: number | null;
}
export interface MailSettings {
  configured: boolean;
  source: "settings" | "env" | "none";
  host: string;
  port: number;
  secure: boolean;
  username: string;
  hasPassword: boolean;
  fromName: string;
  fromEmail: string;
  updatedAt: number | null;
}
export interface PushDevice {
  id: string;
  label: string;
  createdAt: number;
  lastOkAt: number | null;
}
export type AgentState = "stopped" | "starting" | "idle" | "working" | "waiting_approval" | "crashed" | "sleeping" | "budget";
/** What an agent does on the web right now. */
export interface Doing {
  kind: "search" | "read" | "write";
  text: string;
  site?: string;
}
export interface AgentStatus {
  state: AgentState;
  detail: string;
  since: number;
  heartbeat: number;
  chatId?: string;
  /** it works in a chat you are not in */
  elsewhere?: boolean;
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

export type BrowserRunState = "stopped" | "starting" | "idle" | "browsing" | "control" | "error";
export interface BrowserRect {
  x: number;
  y: number;
  width: number;
  height: number;
}
export type BrowserActionKind =
  | "open"
  | "back"
  | "reload"
  | "read"
  | "click"
  | "type"
  | "select"
  | "press"
  | "scroll"
  | "hover"
  | "upload"
  | "wait"
  | "screenshot"
  | "tabs"
  | "switch_tab"
  | "close_tab"
  | "fill_login"
  | "fill_code"
  | "ask_person";
export interface BrowserActionEvent {
  id: string;
  ts: number;
  kind: BrowserActionKind;
  text: string;
  label?: string;
  rect?: BrowserRect;
  preview?: string;
  masked?: boolean;
  host?: string;
}
export interface BrowserStatus {
  state: BrowserRunState;
  url: string;
  title: string;
  chatId?: string;
  controlBy: { userId: string; userName: string; since: number } | null;
  needsPerson?: { reason: string; since: number } | null;
  currentAction?: BrowserActionEvent | null;
  viewers: number;
  lastActiveAt: number;
  error?: string;
}
export type BrowserImageState = "ready" | "building" | "not_built" | "failed";
export interface BrowserImageStatus {
  state: BrowserImageState;
  step?: string;
  error?: string;
  updatedAt: number;
}
export interface BrowserAvailability {
  available: boolean;
  enabled: boolean;
  reason: string;
  idleMin: number;
  maxBrowsers: number;
  dockerAvailable: boolean;
  egressMode: "open" | "none" | "allowlist";
  image?: BrowserImageStatus;
}
export interface WebsiteLogin {
  id: string;
  name: string;
  host: string;
  username: string;
  hasTotp: boolean;
  notes?: string;
  agents?: string[];
  createdBy?: string;
  createdAt?: number;
  updatedAt?: number;
  lastUsedAt: number | null;
  lastUsedBy?: string;
  /** who saved it, when they have left: it can't be used until somebody saves the password again */
  leftBy?: string;
}

export interface CatalogStatus {
  configured: boolean;
  managed?: boolean;
  appCount: number;
  pricePerCallEur?: number | null;
  unavailable?: boolean;
  unavailableReason?: string;
  outOfCredits?: boolean;
  syncing?: boolean;
  lastSyncAt?: number;
  lastSyncError?: string;
  enabledToolCap?: number;
  source?: "managed" | "settings" | "env" | "none";
  projectName?: string;
  updatedAt?: number;
  callsToday?: number;
  callsMonth?: number;
  costTodayEur?: number | null;
  costMonthEur?: number | null;
}
export interface AlwaysAskRule {
  id: string;
  kind: "tool" | "tag";
  value: string;
  label?: string;
}

export interface ComposioCatalogApp {
  slug: string;
  name: string;
  description: string;
  categories: string[];
  logoUrl: string;
  authMode: "oauth" | "api_key" | "no_auth" | "unsupported";
  noAuth: boolean;
  managedAuth: boolean;
  builtIn?: { id: string; name: string }[];
}
export interface ComposioCatalogField {
  name: string;
  label: string;
  description: string;
  type: string;
  required: boolean;
  secret: boolean;
  defaultValue?: string;
}
export interface ComposioCatalogDetail extends ComposioCatalogApp {
  authScheme: string;
  authSummary: string;
  fields: ComposioCatalogField[];
  authGuideUrl: string;
  docsUrl: string;
}
export interface ComposioToolMeta {
  slug: string;
  toolName: string;
  name: string;
  description: string;
  category: "read" | "write";
  important: boolean;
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
  browser?: BrowserStatus;
  monthCostMicros: number;
}
export interface Member {
  type: "user" | "agent";
  id: string;
}
export type MsgKind = "text" | "plan" | "approval" | "handoff" | "memory" | "system" | "error" | "trigger" | "schedule" | "page" | "email" | "email_sent" | "browser_help" | "auto_action" | "connect" | "agent_setup";
/** The best way to connect an app here, worked out by the server (server/src/connectWay.ts). */
export interface ConnectWay {
  way: "builtin_oauth" | "catalog" | "catalog_key" | "token" | "needs_admin";
  slug?: string;
  tokenToo?: boolean;
  note?: string;
  text?: string;
  setupProvider?: "google" | "microsoft";
  retry?: boolean;
}
export interface MessageFile {
  id: string;
  name: string;
  mime: string;
  size: number;
  width?: number;
  height?: number;
}
export type LibraryFileKind = "image" | "document" | "other";
export type LibraryFileType = "image" | "document" | "spreadsheet" | "pdf" | "archive" | "other";
export type LibraryFileSort = "modified" | "name" | "size";
export type LibrarySortDir = "asc" | "desc";
export interface LibrarySender {
  type: "user" | "agent";
  id: string;
  name: string;
  handle?: string;
  style?: string;
  colour?: string;
  avatarUrl?: string | null;
}
export interface LibraryChatFacet {
  id: string;
  name: string;
  kind: "group" | "dm" | "agents";
}
export interface LibraryFile {
  id: string;
  name: string;
  size: number;
  mime: string;
  kind: LibraryFileKind;
  fileType?: LibraryFileType;
  width?: number;
  height?: number;
  chatId: string;
  chatName: string;
  chatKind: "group" | "dm" | "agents";
  messageId: string;
  ts: number;
  sender: LibrarySender;
}
export interface LibraryFilesResponse {
  files: LibraryFile[];
  nextCursor: string | null;
  chats?: LibraryChatFacet[];
  senders?: LibrarySender[];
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
  /** a thread in Slack or Teams (one-click chat apps) */
  source?: "slack" | "teams";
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
  skill?: { id: string; title: string };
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
export type WatchInterval = "15m" | "30m" | "1h" | "6h" | "24h";
export interface WatchSummary {
  url: string;
  host: string;
  every: WatchInterval;
  after: string;
  before: string;
  ignoreNumbers: boolean;
  lastCheckedAt: number;
  lastChangedAt: number;
  lastError: string;
  hasBaseline: boolean;
}
/** Something in a connected app that starts an agent. */
export interface AppEvent {
  appName: string;
  slug: string;
  source: "catalog" | "gmail" | "outlook";
  label: string;
  settings: Record<string, unknown>;
}
export interface Schedule {
  id: string;
  kind: "webhook" | "schedule";
  name: string;
  schedule: string;
  tz: string;
  runAt: number;
  untilTs: number;
  pausedReason: "" | "failures" | "ended" | "user" | "left";
  failStreak: number;
  chatId: string;
  agentId: string;
  prompt: string;
  enabled: boolean;
  createdByType: "user" | "agent";
  createdById: string;
  requestedBy: string;
  watch?: WatchSummary | null;
  event?: AppEvent | null;
  scheduleText: string;
  nextRunAt: number | null;
}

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

export interface ChatAppLink {
  own?: boolean;
  name: string;
  state: "setup" | "on" | "revoked";
  agentId: string;
  /** the next three are for admins only */
  dm?: boolean;
  channels?: { id: string; name: string }[];
  error?: string;
}
/** `own`: the workspace's own Slack app (self-hosted) */
export interface ChatAppsView {
  hosted: boolean;
  slack: { available: boolean; link: ChatAppLink | null };
  teams: { available: boolean; link: ChatAppLink | null; appUrl?: string; packageUrl?: string };
}
export interface SlackChannel {
  id: string;
  name: string;
  private: boolean;
  people: number;
}
export interface TelegramLink {
  id: string;
  botId: string;
  chatId: string;
  telegramChatId: string;
  telegramTitle: string;
  telegramType: string;
  enabled: boolean;
  createdAt: number;
}
export interface TelegramBot {
  id: string;
  botId: string;
  username: string;
  name: string;
  status: "connecting" | "connected" | "rejected" | "unreachable" | "stopped";
  error: string;
  enabled: boolean;
  linkCount: number;
  links: TelegramLink[];
  createdAt: number;
}

export type MailProviderId = "gmail" | "outlook" | "fastmail" | "icloud" | "yahoo" | "other";
export type MailboxAuthKind = "password" | "oauth_microsoft";

export interface MailboxOAuthProviders {
  microsoft: { configured: boolean };
}

export interface MailErrorAdvice {
  code: string;
  summary: string;
  fix: string;
}

export interface MailboxTestResult {
  ok: boolean;
  imap: { ok: boolean; detail: string; advice?: MailErrorAdvice };
  smtp: { ok: boolean; detail: string; advice?: MailErrorAdvice };
}

export interface Mailbox {
  id: string;
  agentId: string;
  chatId: string;
  address: string;
  imapHost: string;
  imapPort: number;
  imapSecure: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  username: string;
  hasPassword: boolean;
  authKind: MailboxAuthKind;
  hasOAuthTokens?: boolean;
  oauthExpiresAt?: number;
  oauthScopes?: string[];
  oauthReauthRequired?: boolean;
  folder: string;
  mode: "all" | "unread_only";
  allowFrom: string;
  markRead: boolean;
  allowNewEmail: boolean;
  allowPrivateNet: boolean;
  allowInsecure: boolean;
  instruction: string;
  filterFrom: string;
  filterSubject: string;
  state: "connecting" | "connected" | "checking" | "paused" | "error" | "stopped";
  lastError: string;
  lastErrorAdvice?: MailErrorAdvice | null;
  failStreak: number;
  lastCheckedAt: number;
  lastEmailAt: number;
  receivedToday?: number;
  sentToday?: number;
  createdAt: number;
  pausedAt: number | null;
}

export type BusEvent =
  | { type: "hello" }
  | { type: "message"; chatId: string; message: Message }
  | { type: "message_updated"; chatId: string; message: Message }
  | { type: "reaction"; chatId: string; messageId: string; emoji: string; userId: string; added: boolean; reactions: { emoji: string; count: number; names: string[] }[] }
  | { type: "agent_status"; agentId: string; status: AgentStatus }
  | { type: "agent_activity"; agentId: string; chatId: string; entry: ActivityEntry; append?: boolean }
  | { type: "browser_status"; agentId: string; chatId?: string; status: BrowserStatus }
  | { type: "browser_action"; agentId: string; chatId?: string; action: BrowserActionEvent }
  | { type: "browser_image"; image: BrowserImageStatus }
  | { type: "typing"; chatId: string; agentId: string; on: boolean; doing?: Doing }
  | { type: "approval"; approval: Approval }
  | { type: "task"; chatId: string; task: Task }
  | { type: "task_deleted"; chatId: string; taskId: string }
  | { type: "task_comment"; chatId: string; taskId: string; comment?: TaskComment; commentId?: string; deleted?: boolean }
  | { type: "memory"; memory: Memory }
  | { type: "chat"; chat: Chat }
  | { type: "delivery"; delivery: Delivery }
  | { type: "trigger"; chatId: string; trigger: any }
  | { type: "trigger_deleted"; chatId: string; triggerId: string }
  | { type: "page"; chatId: string; scope: PageScope; page?: PageSummary; pageId?: string; deleted?: boolean }
  | { type: "page_comment"; chatId: string; scope: PageScope; pageId: string; comment?: PageComment; commentId?: string; deleted?: boolean }
  | { type: "telegram_link"; chatId: string; botId: string; code?: string; link?: TelegramLink; removedBridgeId?: string }
  | { type: "chat_app"; app: "slack" | "teams" }
  | { type: "skill"; skillId: string; deleted?: boolean }
  | { type: "person"; userId: string; left: boolean }
  | { type: "chat_left"; chatId: string; userId: string }
  | { type: "mailbox"; chatId: string; agentId: string; mailbox: Mailbox | null };
