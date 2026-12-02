// SPDX-License-Identifier: AGPL-3.0-only
// Shared types for the per-agent browser subsystem (real Docker backend and test fake).

export type BrowserRunState = "stopped" | "starting" | "idle" | "browsing" | "control" | "error";

export type BrowserScreencastMode = "panel" | "thumb";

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
  /** Short plain-English description of the action (never includes secrets). */
  text: string;
  label?: string;
  /** Element bounding box in 1280x800 viewport coordinates, when known. */
  rect?: BrowserRect;
  /** Safe typed preview for non-masked fields only; strictly omitted for password/vault fields. */
  preview?: string;
  /** True when the target field is a password or vault-filled input. */
  masked?: boolean;
  host?: string;
}

export interface BrowserControlLock {
  userId: string;
  userName: string;
  since: number;
  lastInputAt: number;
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
  sandbox?: boolean;
}

export type BrowserImageState = "ready" | "building" | "not_built" | "failed";

export interface BrowserImageStatus {
  state: BrowserImageState;
  step?: string;
  error?: string;
  updatedAt: number;
  browserImage?: string;
  proxyImage?: string;
}

export interface BrowserImageCheck {
  ready: boolean;
  browserReady: boolean;
  proxyReady: boolean;
  browserImage: string;
  proxyImage: string;
}

export interface BrowserAvailability {
  available: boolean;
  enabled: boolean;
  reason: string;
  idleMin: number;
  maxBrowsers: number;
  dockerAvailable: boolean;
  egressMode: "open" | "none" | "allowlist";
  image: BrowserImageStatus;
}

export interface BrowserPageInfo {
  url: string;
  title: string;
}

export interface BrowserTab {
  tab: number;
  url: string;
  title: string;
  active: boolean;
}

export interface BrowserReadResult extends BrowserPageInfo {
  content: string;
}

export interface BrowserActionResult extends BrowserPageInfo {
  label?: string;
  isPassword?: boolean;
  vaultFilled?: boolean;
  filename?: string;
  rect?: BrowserRect;
}

export interface BrowserScreenshotResult extends BrowserPageInfo {
  png: Buffer;
}

export interface BrowserFillLoginResult extends BrowserPageInfo {
  host: string;
  filled: string;
  rect?: BrowserRect;
}

export interface BrowserFillCodeResult extends BrowserPageInfo {
  host: string;
  rect?: BrowserRect;
}

export type BrowserInputEvent =
  | { kind: "mouse"; type: "mouseMoved" | "mousePressed" | "mouseReleased" | "mouseWheel"; x: number; y: number; button?: "left" | "middle" | "right" | "none"; clickCount?: number; deltaX?: number; deltaY?: number; modifiers?: number }
  | { kind: "touch"; type: "touchStart" | "touchMove" | "touchEnd"; touchPoints: { x: number; y: number; id?: number }[] }
  | { kind: "key"; type: "keyDown" | "keyUp" | "char"; key?: string; code?: string; text?: string; keyCode?: number; modifiers?: number }
  | { kind: "paste"; text: string }
  | { kind: "back" }
  | { kind: "reload" };

export interface BrowserStartOptions {
  agentId: string;
  handle: string;
  downloadsDir: string;
  egressMode: "open" | "none" | "allowlist";
  egressAllow: string[];
}

/** One running browser instance for an agent. */
export interface BrowserInstance {
  readonly sandbox: boolean;
  readonly containerName?: string;
  state(): Promise<BrowserPageInfo & { tabs: BrowserTab[]; activeTab: number; sandbox?: boolean }>;
  open(url: string, newTab?: boolean): Promise<BrowserPageInfo>;
  back(): Promise<BrowserPageInfo>;
  reload(): Promise<BrowserPageInfo>;
  tabs(): Promise<{ tabs: BrowserTab[]; activeTab: number }>;
  switchTab(tab: number): Promise<BrowserPageInfo>;
  closeTab(tab?: number): Promise<BrowserPageInfo>;
  read(mode: "outline" | "text"): Promise<BrowserReadResult>;
  click(ref: string): Promise<BrowserActionResult>;
  type(ref: string, text: string, submit?: boolean): Promise<BrowserActionResult>;
  select(ref: string, value: string): Promise<BrowserActionResult>;
  press(key: string): Promise<BrowserPageInfo>;
  scroll(direction: string, amount?: number): Promise<BrowserPageInfo>;
  hover(ref: string): Promise<BrowserActionResult>;
  upload(ref: string, filename: string, data: Buffer): Promise<BrowserActionResult>;
  wait(kind: "load" | "text", text?: string, seconds?: number): Promise<BrowserPageInfo>;
  screenshot(fullPage?: boolean): Promise<BrowserScreenshotResult>;
  fillLogin(host: string, username: string, password: string, submit?: boolean): Promise<BrowserFillLoginResult>;
  fillCode(host: string, code: string): Promise<BrowserFillCodeResult>;
  sendInput(ev: BrowserInputEvent): Promise<BrowserPageInfo>;
  /** Subscribe to live JPEG frames. Returns an unsubscribe function that pauses screencast when no listeners remain. */
  subscribeScreencast(onFrame: (jpeg: Buffer) => void, mode?: BrowserScreencastMode): () => void;
  /** Adjust screencast quality/frame rate dynamically while viewers are connected. */
  setScreencastMode?(mode: BrowserScreencastMode): void;
  close(): Promise<void>;
}

/** Pluggable backend: DockerBrowserBackend in production, FakeBrowserBackend in tests and demo screenshots. */
export interface BrowserBackend {
  isAvailable(): Promise<{ ok: boolean; reason?: string }>;
  start(opts: BrowserStartOptions): Promise<BrowserInstance>;
  clearData(agentId: string): Promise<void>;
  sweepOrphans?(knownAgentIds: Set<string>): Promise<number>;
  shutdown?(): Promise<void>;
  /** Check whether the current hashed browser + proxy images exist locally. */
  inspectImages?(): Promise<BrowserImageCheck>;
  /**
   * Build any missing browser + proxy images one at a time at low priority,
   * honouring abort signals, and prune unused old tags afterwards.
   */
  buildImages?(opts?: { signal?: AbortSignal; lowPriority?: boolean; onStep?: (step: string) => void }): Promise<{ pruned: string[] }>;
}
