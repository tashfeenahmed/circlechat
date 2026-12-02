// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic in-memory browser backend for unit/integration tests and the demo
// screenshot seam. Never enabled from environment variables, settings or HTTP API.
import { loginHostMatches, normalizeHost, validateNavUrl } from "./ipfilter.ts";
import type {
  BrowserActionResult,
  BrowserBackend,
  BrowserFillCodeResult,
  BrowserFillLoginResult,
  BrowserImageCheck,
  BrowserInputEvent,
  BrowserInstance,
  BrowserPageInfo,
  BrowserReadResult,
  BrowserRect,
  BrowserScreencastMode,
  BrowserScreenshotResult,
  BrowserStartOptions,
  BrowserTab,
} from "./types.ts";

export interface FakeElement {
  ref: string;
  kind: "link" | "button" | "input" | "password" | "select" | "file" | "otp";
  label: string;
  value?: string;
  href?: string;
  revealed?: boolean;
  vaultFilled?: boolean;
  vaultPassword?: boolean;
  rect?: BrowserRect;
}

export interface FakePageSpec {
  url: string;
  title: string;
  text: string;
  elements?: FakeElement[];
  /** Optional custom frame bytes (JPEG) for screencast and PNG for screenshots. */
  frameJpeg?: Buffer;
  screenshotPng?: Buffer;
  /** For two-step login forms: page to transition to after username submit. */
  nextStepUrl?: string;
}

// Valid minimal 1x1 PNG (67 bytes) and minimal JPEG (160 bytes) fallbacks
const DEFAULT_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
  "base64",
);
const DEFAULT_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64",
);

interface FakeTabState {
  url: string;
  title: string;
  text: string;
  elements: FakeElement[];
  history: string[];
  refsValid: boolean;
  frameJpeg?: Buffer;
  screenshotPng?: Buffer;
  nextStepUrl?: string;
}

class FakeBrowserInstance implements BrowserInstance {
  readonly sandbox = true;
  private tabsState: FakeTabState[] = [];
  private activeIdx = 0;
  private listeners = new Set<(jpeg: Buffer) => void>();
  private frameTimer?: NodeJS.Timeout;
  private screencastMode: BrowserScreencastMode = "panel";
  private opts: BrowserStartOptions;
  private backend: FakeBrowserBackend;

  constructor(opts: BrowserStartOptions, backend: FakeBrowserBackend) {
    this.opts = opts;
    this.backend = backend;
    this.tabsState.push(this.makeBlankTab());
  }

  private makeBlankTab(): FakeTabState {
    return { url: "about:blank", title: "New Tab", text: "", elements: [], history: [], refsValid: false };
  }

  private cur(): FakeTabState {
    if (!this.tabsState.length) this.tabsState.push(this.makeBlankTab());
    if (this.activeIdx >= this.tabsState.length) this.activeIdx = this.tabsState.length - 1;
    return this.tabsState[this.activeIdx];
  }

  private resolvePage(url: string): FakePageSpec {
    const exact = this.backend.pages.get(url);
    if (exact) return exact;
    try {
      const u = new URL(url);
      const byHost = this.backend.pages.get(u.origin) ?? this.backend.pages.get(normalizeHost(u.hostname));
      if (byHost) return { ...byHost, url };
    } catch {}
    return {
      url,
      title: `Page at ${url}`,
      text: `Sample content from ${url}`,
      elements: [
        { ref: "e1", kind: "link", label: "More information", href: "https://www.iana.org/domains/example" },
        { ref: "e2", kind: "input", label: "Search", value: "" },
        { ref: "e3", kind: "button", label: "Submit" },
      ],
    };
  }

  private loadIntoTab(tab: FakeTabState, url: string): void {
    const spec = this.resolvePage(url);
    if (tab.url && tab.url !== "about:blank") tab.history.push(tab.url);
    tab.url = spec.url;
    tab.title = spec.title;
    tab.text = spec.text;
    tab.elements = (spec.elements ?? []).map((e) => ({ ...e }));
    tab.refsValid = false;
    tab.frameJpeg = spec.frameJpeg;
    tab.screenshotPng = spec.screenshotPng;
    tab.nextStepUrl = spec.nextStepUrl;
    this.emitFrame();
  }

  private emitFrame(): void {
    if (!this.listeners.size) return;
    const frame = this.cur().frameJpeg ?? this.backend.defaultFrameJpeg ?? DEFAULT_JPEG;
    for (const fn of [...this.listeners]) fn(frame);
  }

  private findEl(ref: string): FakeElement {
    const tab = this.cur();
    if (!tab.refsValid) throw new Error(`ref ${ref} is gone, call browser_read again`);
    const el = tab.elements.find((e) => e.ref === ref);
    if (!el) throw new Error(`ref ${ref} is gone, call browser_read again`);
    return el;
  }

  private rectOf(el: FakeElement, tab: FakeTabState): BrowserRect {
    if (el.rect) return { ...el.rect };
    const idx = Math.max(0, tab.elements.indexOf(el));
    return { x: 260, y: 170 + idx * 64, width: 220, height: 38 };
  }

  async state(): Promise<BrowserPageInfo & { tabs: BrowserTab[]; activeTab: number; sandbox?: boolean }> {
    const c = this.cur();
    return { url: c.url, title: c.title, tabs: (await this.tabs()).tabs, activeTab: this.activeIdx + 1, sandbox: true };
  }

  async open(rawUrl: string, newTab?: boolean): Promise<BrowserPageInfo> {
    const check = validateNavUrl(rawUrl, { egressMode: this.opts.egressMode, egressAllow: this.opts.egressAllow });
    if (!check.ok) throw new Error(check.error);
    if (newTab) {
      if (this.tabsState.length >= 10) throw new Error("Too many open tabs (max 10). Close a tab first.");
      this.tabsState.push(this.makeBlankTab());
      this.activeIdx = this.tabsState.length - 1;
    }
    const tab = this.cur();
    this.loadIntoTab(tab, check.url);
    return { url: tab.url, title: tab.title };
  }

  async back(): Promise<BrowserPageInfo> {
    const tab = this.cur();
    const prev = tab.history.pop();
    if (prev) {
      const spec = this.resolvePage(prev);
      tab.url = spec.url;
      tab.title = spec.title;
      tab.text = spec.text;
      tab.elements = (spec.elements ?? []).map((e) => ({ ...e }));
      tab.refsValid = false;
      tab.frameJpeg = spec.frameJpeg;
      tab.screenshotPng = spec.screenshotPng;
      this.emitFrame();
    }
    return { url: tab.url, title: tab.title };
  }

  async reload(): Promise<BrowserPageInfo> {
    const tab = this.cur();
    tab.refsValid = false;
    this.emitFrame();
    return { url: tab.url, title: tab.title };
  }

  async tabs(): Promise<{ tabs: BrowserTab[]; activeTab: number }> {
    return {
      tabs: this.tabsState.map((t, i) => ({ tab: i + 1, url: t.url, title: t.title, active: i === this.activeIdx })),
      activeTab: this.activeIdx + 1,
    };
  }

  async switchTab(tabNum: number): Promise<BrowserPageInfo> {
    const idx = tabNum - 1;
    if (!Number.isInteger(idx) || idx < 0 || idx >= this.tabsState.length) {
      throw new Error(`Tab ${tabNum} does not exist (open tabs: 1 to ${this.tabsState.length})`);
    }
    this.activeIdx = idx;
    this.emitFrame();
    const c = this.cur();
    return { url: c.url, title: c.title };
  }

  async closeTab(tabNum?: number): Promise<BrowserPageInfo> {
    const idx = tabNum !== undefined ? tabNum - 1 : this.activeIdx;
    if (!Number.isInteger(idx) || idx < 0 || idx >= this.tabsState.length) throw new Error(`Tab ${tabNum} does not exist`);
    this.tabsState.splice(idx, 1);
    if (!this.tabsState.length) this.tabsState.push(this.makeBlankTab());
    if (this.activeIdx >= this.tabsState.length) this.activeIdx = this.tabsState.length - 1;
    this.emitFrame();
    const c = this.cur();
    return { url: c.url, title: c.title };
  }

  async read(mode: "outline" | "text"): Promise<BrowserReadResult> {
    const tab = this.cur();
    tab.refsValid = true;
    if (mode === "text") {
      return { url: tab.url, title: tab.title, content: (tab.text || "(empty page)").slice(0, 12_000) };
    }
    const lines: string[] = [];
    if (tab.text) lines.push(`text: ${tab.text}`);
    for (const el of tab.elements) {
      if (el.kind === "link") lines.push(`[${el.ref}] link "${el.label}"`);
      else if (el.kind === "button") lines.push(`[${el.ref}] button "${el.label}"`);
      else if (el.kind === "select") lines.push(`[${el.ref}] select "${el.label}" value="${el.value ?? ""}"`);
      else if (el.kind === "file") lines.push(`[${el.ref}] file input "${el.label}"`);
      else if (el.kind === "password") {
        const val = el.vaultFilled ? "[filled from vault]" : el.value ? "[password set]" : "";
        lines.push(`[${el.ref}] password input "${el.label}"${val ? ` value="${val}"` : ""}`);
      } else {
        const val = el.vaultFilled ? "[filled from vault]" : el.value ?? "";
        lines.push(`[${el.ref}] ${el.kind} "${el.label}"${val ? ` value="${val}"` : ""}`);
      }
    }
    return { url: tab.url, title: tab.title, content: lines.join("\n").slice(0, 12_000) || "(no readable elements on page)" };
  }

  async click(ref: string): Promise<BrowserActionResult> {
    const el = this.findEl(ref);
    const tab = this.cur();
    const rect = this.rectOf(el, tab);
    this.backend.recordedActions.push({ agentId: this.opts.agentId, action: "click", ref, label: el.label });
    if (el.kind === "link" && el.href) {
      const check = validateNavUrl(el.href, { egressMode: this.opts.egressMode, egressAllow: this.opts.egressAllow });
      if (!check.ok) throw new Error(check.error);
      this.loadIntoTab(tab, check.url);
    } else if (/show password/i.test(el.label)) {
      for (const x of tab.elements) {
        if (x.kind === "password") x.revealed = true;
      }
    }
    return { url: tab.url, title: tab.title, label: el.label, rect };
  }

  async type(ref: string, text: string, submit?: boolean): Promise<BrowserActionResult> {
    const el = this.findEl(ref);
    const tab = this.cur();
    const rect = this.rectOf(el, tab);
    const isPassword = el.kind === "password";
    const vaultFilled = !!el.vaultFilled;
    el.value = text;
    this.backend.recordedActions.push({ agentId: this.opts.agentId, action: "type", ref, label: el.label, isPassword, text: isPassword || vaultFilled ? "[hidden]" : text });
    if (submit && tab.nextStepUrl) this.loadIntoTab(tab, tab.nextStepUrl);
    return { url: tab.url, title: tab.title, label: el.label, isPassword, vaultFilled, rect };
  }

  async select(ref: string, value: string): Promise<BrowserActionResult> {
    const el = this.findEl(ref);
    const tab = this.cur();
    const rect = this.rectOf(el, tab);
    el.value = value;
    return { url: tab.url, title: tab.title, label: el.label, rect };
  }

  async press(key: string): Promise<BrowserPageInfo> {
    this.backend.recordedActions.push({ agentId: this.opts.agentId, action: "press", key });
    return { url: this.cur().url, title: this.cur().title };
  }

  async scroll(direction: string, amount?: number): Promise<BrowserPageInfo> {
    this.backend.recordedActions.push({ agentId: this.opts.agentId, action: "scroll", direction, amount });
    return { url: this.cur().url, title: this.cur().title };
  }

  async hover(ref: string): Promise<BrowserActionResult> {
    const el = this.findEl(ref);
    const tab = this.cur();
    return { url: tab.url, title: tab.title, label: el.label, rect: this.rectOf(el, tab) };
  }

  async upload(ref: string, filename: string, data: Buffer): Promise<BrowserActionResult> {
    const el = this.findEl(ref);
    const tab = this.cur();
    this.backend.recordedUploads.push({ agentId: this.opts.agentId, ref, filename, size: data.length });
    return { url: tab.url, title: tab.title, label: el.label, filename, rect: this.rectOf(el, tab) };
  }

  async wait(kind: "load" | "text", text?: string, _seconds?: number): Promise<BrowserPageInfo> {
    const tab = this.cur();
    if (kind === "text" && text && !tab.text.includes(text)) {
      throw new Error(`Timed out waiting for text "${text}"`);
    }
    return { url: tab.url, title: tab.title };
  }

  async screenshot(_fullPage?: boolean): Promise<BrowserScreenshotResult> {
    const tab = this.cur();
    if (tab.elements.some((e) => e.vaultPassword && e.revealed && e.value)) {
      throw new Error("Refused: a vault-filled password is visible as plain text on the page. Hide it before taking a screenshot.");
    }
    return { url: tab.url, title: tab.title, png: tab.screenshotPng ?? this.backend.defaultScreenshotPng ?? DEFAULT_PNG };
  }

  async fillLogin(host: string, username: string, password: string, submit?: boolean): Promise<BrowserFillLoginResult> {
    const tab = this.cur();
    let u: URL;
    try {
      u = new URL(tab.url);
    } catch {
      throw new Error("no page is open");
    }
    if (u.protocol !== "https:") throw new Error("Refused: website logins can only be filled on https pages");
    if (!loginHostMatches(u.hostname, host)) {
      throw new Error(`Refused: current page host (${normalizeHost(u.hostname)}) does not match login host (${normalizeHost(host)})`);
    }
    let userEl = tab.elements.find((e) => e.kind === "input" && /user|email|login/i.test(e.label)) ?? tab.elements.find((e) => e.kind === "input");
    let passEl = tab.elements.find((e) => e.kind === "password");
    let filledUser = false;
    let filledPass = false;
    if (userEl) {
      userEl.value = username;
      userEl.vaultFilled = true;
      filledUser = true;
    }
    if (passEl) {
      passEl.value = password;
      passEl.vaultFilled = true;
      passEl.vaultPassword = true;
      filledPass = true;
    } else if (userEl && submit && tab.nextStepUrl) {
      // Simulate two-step login form
      this.loadIntoTab(tab, tab.nextStepUrl);
      const nextU = new URL(tab.url);
      if (nextU.protocol === "https:" && loginHostMatches(nextU.hostname, host)) {
        passEl = tab.elements.find((e) => e.kind === "password");
        if (passEl) {
          passEl.value = password;
          passEl.vaultFilled = true;
          passEl.vaultPassword = true;
          filledPass = true;
        }
      }
    }
    if (!filledUser && !filledPass) throw new Error("Could not find a visible username or password field on this page");
    this.backend.recordedFills.push({ agentId: this.opts.agentId, kind: "login", host: normalizeHost(u.hostname), username, password });
    const what = filledUser && filledPass ? "the username and password" : filledPass ? "the password" : "the username";
    const targetEl = passEl ?? userEl;
    return { url: tab.url, title: tab.title, host: normalizeHost(u.hostname), filled: what, rect: targetEl ? this.rectOf(targetEl, tab) : undefined };
  }

  async fillCode(host: string, code: string): Promise<BrowserFillCodeResult> {
    const tab = this.cur();
    let u: URL;
    try {
      u = new URL(tab.url);
    } catch {
      throw new Error("no page is open");
    }
    if (u.protocol !== "https:") throw new Error("Refused: 2FA codes can only be filled on https pages");
    if (!loginHostMatches(u.hostname, host)) {
      throw new Error(`Refused: current page host (${normalizeHost(u.hostname)}) does not match login host (${normalizeHost(host)})`);
    }
    const otpEl = tab.elements.find((e) => e.kind === "otp") ?? tab.elements.find((e) => e.kind === "input");
    if (!otpEl) throw new Error("Could not find a 2FA code field on this page");
    otpEl.value = code;
    otpEl.vaultFilled = true;
    this.backend.recordedFills.push({ agentId: this.opts.agentId, kind: "code", host: normalizeHost(u.hostname), code });
    return { url: tab.url, title: tab.title, host: normalizeHost(u.hostname), rect: this.rectOf(otpEl, tab) };
  }

  async sendInput(ev: BrowserInputEvent): Promise<BrowserPageInfo> {
    this.backend.recordedInputs.push({ agentId: this.opts.agentId, kind: ev.kind });
    if (ev.kind === "back") return this.back();
    if (ev.kind === "reload") return this.reload();
    this.emitFrame();
    return { url: this.cur().url, title: this.cur().title };
  }

  private restartFrameTimer(): void {
    if (this.frameTimer) {
      clearInterval(this.frameTimer);
      this.frameTimer = undefined;
    }
    if (this.listeners.size === 0) return;
    const intervalMs = this.screencastMode === "thumb" ? 500 : 66;
    this.frameTimer = setInterval(() => this.emitFrame(), intervalMs);
    this.frameTimer.unref();
  }

  setScreencastMode(mode: BrowserScreencastMode): void {
    this.screencastMode = mode;
    this.backend.screencastModeByAgent.set(this.opts.agentId, mode);
    if (this.listeners.size > 0) this.restartFrameTimer();
  }

  subscribeScreencast(onFrame: (jpeg: Buffer) => void, mode: BrowserScreencastMode = "panel"): () => void {
    this.listeners.add(onFrame);
    this.screencastMode = mode;
    this.backend.screencastModeByAgent.set(this.opts.agentId, mode);
    const frame = this.cur().frameJpeg ?? this.backend.defaultFrameJpeg ?? DEFAULT_JPEG;
    queueMicrotask(() => {
      if (this.listeners.has(onFrame)) onFrame(frame);
    });
    this.restartFrameTimer();
    return () => {
      this.listeners.delete(onFrame);
      if (this.listeners.size === 0 && this.frameTimer) {
        clearInterval(this.frameTimer);
        this.frameTimer = undefined;
      }
    };
  }

  async close(): Promise<void> {
    clearInterval(this.frameTimer);
    this.frameTimer = undefined;
    this.listeners.clear();
  }
}

export class FakeBrowserBackend implements BrowserBackend {
  pages = new Map<string, FakePageSpec>();
  defaultFrameJpeg?: Buffer;
  defaultScreenshotPng?: Buffer;
  available = true;
  unavailableReason = "";
  /** Image state seam for tests (defaults to ready so existing tests start immediately). */
  imagesReady = true;
  browserImage = "circlechat/browser:fake00000001";
  proxyImage = "circlechat/browser-proxy:fake00000001";
  buildCalls: { lowPriority?: boolean; browserImage: string; proxyImage: string }[] = [];
  buildHandler?: (opts: { signal?: AbortSignal; lowPriority?: boolean; onStep?: (step: string) => void }) => Promise<{ pruned?: string[] } | void>;
  clearedAgents: string[] = [];
  recordedActions: any[] = [];
  recordedUploads: { agentId: string; ref: string; filename: string; size: number }[] = [];
  recordedFills: any[] = [];
  recordedInputs: { agentId: string; kind: string }[] = [];
  screencastModeByAgent = new Map<string, BrowserScreencastMode>();

  setPage(urlOrHost: string, spec: FakePageSpec): void {
    this.pages.set(urlOrHost, spec);
  }

  async isAvailable(): Promise<{ ok: boolean; reason?: string }> {
    return this.available ? { ok: true } : { ok: false, reason: this.unavailableReason || "Docker is not available on this server." };
  }

  async inspectImages(): Promise<BrowserImageCheck> {
    return {
      ready: this.imagesReady,
      browserReady: this.imagesReady,
      proxyReady: this.imagesReady,
      browserImage: this.browserImage,
      proxyImage: this.proxyImage,
    };
  }

  async buildImages(opts: { signal?: AbortSignal; lowPriority?: boolean; onStep?: (step: string) => void } = {}): Promise<{ pruned: string[] }> {
    this.buildCalls.push({ lowPriority: opts.lowPriority, browserImage: this.browserImage, proxyImage: this.proxyImage });
    if (opts.signal?.aborted) throw new Error("Build cancelled.");
    if (this.buildHandler) {
      const res = await this.buildHandler(opts);
      if (opts.signal?.aborted) throw new Error("Build cancelled.");
      this.imagesReady = true;
      return { pruned: res?.pruned ?? [] };
    }
    opts.onStep?.("Building browser proxy image");
    opts.onStep?.("Building browser image");
    this.imagesReady = true;
    return { pruned: [] };
  }

  async start(opts: BrowserStartOptions): Promise<BrowserInstance> {
    return new FakeBrowserInstance(opts, this);
  }

  async clearData(agentId: string): Promise<void> {
    this.clearedAgents.push(agentId);
  }
}
