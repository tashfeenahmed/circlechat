// SPDX-License-Identifier: AGPL-3.0-only
// Per-device browser panel preferences (auto-open and remembered desktop panel width).

export interface PrefStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface BrowserPrefs {
  /** Open the in-chat browser panel automatically when an agent starts browsing. */
  autoOpen: boolean;
  /** Remembered desktop split width for the browser panel as a fraction of the chat+panel area (0.30..0.72). */
  panelFraction: number;
}

export const DEFAULT_PANEL_FRACTION = 0.55;
export const MIN_PANEL_FRACTION = 0.3;
export const MAX_PANEL_FRACTION = 0.72;
export const MIN_CONVO_WIDTH_PX = 380;
export const MIN_PANEL_WIDTH_PX = 320;
export const THUMB_IDLE_HIDE_MS = 5000;

const PREFS_PREFIX = "cc:browser:prefs:";

function defaultStorage(): PrefStorage | undefined {
  try {
    return typeof localStorage !== "undefined" ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

export function clampPanelFraction(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return DEFAULT_PANEL_FRACTION;
  return Math.round(Math.min(MAX_PANEL_FRACTION, Math.max(MIN_PANEL_FRACTION, n)) * 1000) / 1000;
}

export function defaultBrowserPrefs(phone: boolean): BrowserPrefs {
  return {
    autoOpen: !phone,
    panelFraction: DEFAULT_PANEL_FRACTION,
  };
}

export function loadBrowserPrefs(userId: string, phone: boolean, storage: PrefStorage | undefined = defaultStorage()): BrowserPrefs {
  const defaults = defaultBrowserPrefs(phone);
  if (!storage || !userId) return defaults;
  try {
    const raw = storage.getItem(PREFS_PREFIX + userId);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<BrowserPrefs>;
    return {
      autoOpen: typeof parsed.autoOpen === "boolean" ? parsed.autoOpen : defaults.autoOpen,
      panelFraction: parsed.panelFraction !== undefined ? clampPanelFraction(parsed.panelFraction) : defaults.panelFraction,
    };
  } catch {
    return defaults;
  }
}

export function saveBrowserPrefs(
  userId: string,
  patch: Partial<BrowserPrefs>,
  phone: boolean,
  storage: PrefStorage | undefined = defaultStorage(),
): BrowserPrefs {
  const cur = loadBrowserPrefs(userId, phone, storage);
  const next: BrowserPrefs = {
    autoOpen: patch.autoOpen !== undefined ? Boolean(patch.autoOpen) : cur.autoOpen,
    panelFraction: patch.panelFraction !== undefined ? clampPanelFraction(patch.panelFraction) : cur.panelFraction,
  };
  if (storage && userId) {
    try {
      storage.setItem(PREFS_PREFIX + userId, JSON.stringify(next));
    } catch {}
  }
  return next;
}

/** Compute the desktop right browser panel width in pixels while preserving min conversation width (380px). */
export function computePanelWidthPx(
  containerWidth: number,
  fraction: number,
  minConvoPx = MIN_CONVO_WIDTH_PX,
  minPanelPx = MIN_PANEL_WIDTH_PX,
): number {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return 560;
  const maxPanel = Math.max(240, containerWidth - minConvoPx);
  const desired = Math.round(containerWidth * clampPanelFraction(fraction));
  const floor = Math.min(minPanelPx, maxPanel);
  return Math.max(floor, Math.min(maxPanel, desired));
}

export function chatUrlWithBrowser(chatId: string, browserAgentId?: string): string {
  if (!browserAgentId) return `/chats/${chatId}`;
  return `/chats/${chatId}?browser=${encodeURIComponent(browserAgentId)}`;
}

export function hostDisplay(rawUrl: string): string {
  if (!rawUrl) return "";
  try {
    const u = new URL(rawUrl);
    return u.hostname || rawUrl;
  } catch {
    return rawUrl;
  }
}
