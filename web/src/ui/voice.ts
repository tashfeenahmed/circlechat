// SPDX-License-Identifier: AGPL-3.0-only
// Browser-only voice utilities: settings, feature detection, Markdown-to-speech cleaning,
// sentence splitting, speech queue, dictation controller, and the voice mode state machine.

export const MIN_SPEECH_RATE = 0.8;
export const MAX_SPEECH_RATE = 1.5;
export const DEFAULT_SPEECH_RATE = 1.0;

export const DICTATION_SILENCE_MS = 8_000;
export const DICTATION_FINALIZE_MS = 2_000;
export const VOICE_MODE_CALLING_MS = 650;
export const VOICE_MODE_SILENCE_SEND_MS = 1_200;
export const VOICE_MODE_NO_SPEECH_MS = 120_000;
export const VOICE_MODE_TAB_HIDDEN_MS = 30_000;

export const DICTATION_SHORTCUT_LABEL = "Alt+Shift+M";
export const MIC_PRIVACY_NOTICE = "Your browser may send audio to its speech service to recognise it. CircleChat never receives or stores audio.";

export const RECOGNITION_LANGUAGES: readonly [string, string][] = [
  ["en-US", "English (United States)"],
  ["en-GB", "English (United Kingdom)"],
  ["en-AU", "English (Australia)"],
  ["es-ES", "Spanish (Spain)"],
  ["es-MX", "Spanish (Mexico)"],
  ["fr-FR", "French"],
  ["de-DE", "German"],
  ["it-IT", "Italian"],
  ["pt-BR", "Portuguese (Brazil)"],
  ["pt-PT", "Portuguese (Portugal)"],
  ["nl-NL", "Dutch"],
  ["pl-PL", "Polish"],
  ["sv-SE", "Swedish"],
  ["tr-TR", "Turkish"],
  ["ar-SA", "Arabic"],
  ["hi-IN", "Hindi"],
  ["ja-JP", "Japanese"],
  ["ko-KR", "Korean"],
  ["zh-CN", "Chinese (Simplified)"],
  ["zh-TW", "Chinese (Traditional)"],
];

// ---------------------------------------------------------------- settings & storage
export interface VoiceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface VoiceSettings {
  recognitionLang: string;
  voiceUri: string;
  rate: number;
  autoRead: boolean;
}

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  recognitionLang: "",
  voiceUri: "",
  rate: DEFAULT_SPEECH_RATE,
  autoRead: false,
};

const SETTINGS_PREFIX = "cc:voice:settings:";
const NOTICE_PREFIX = "cc:voice:notice:";
const settingsListeners = new Set<() => void>();

function defaultStorage(): VoiceStorage | undefined {
  try {
    return typeof localStorage !== "undefined" ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

export function clampSpeechRate(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return DEFAULT_SPEECH_RATE;
  const clamped = Math.min(MAX_SPEECH_RATE, Math.max(MIN_SPEECH_RATE, n));
  return Math.round(clamped * 10) / 10;
}

export function loadVoiceSettings(userId: string, storage: VoiceStorage | undefined = defaultStorage()): VoiceSettings {
  if (!storage || !userId) return { ...DEFAULT_VOICE_SETTINGS };
  try {
    const raw = storage.getItem(SETTINGS_PREFIX + userId);
    if (!raw) return { ...DEFAULT_VOICE_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<VoiceSettings>;
    return {
      recognitionLang: typeof parsed.recognitionLang === "string" ? parsed.recognitionLang.slice(0, 32) : "",
      voiceUri: typeof parsed.voiceUri === "string" ? parsed.voiceUri.slice(0, 240) : "",
      rate: clampSpeechRate(parsed.rate),
      autoRead: Boolean(parsed.autoRead),
    };
  } catch {
    return { ...DEFAULT_VOICE_SETTINGS };
  }
}

export function saveVoiceSettings(userId: string, patch: Partial<VoiceSettings>, storage: VoiceStorage | undefined = defaultStorage()): VoiceSettings {
  const cur = loadVoiceSettings(userId, storage);
  const next: VoiceSettings = {
    recognitionLang: patch.recognitionLang !== undefined ? String(patch.recognitionLang).slice(0, 32) : cur.recognitionLang,
    voiceUri: patch.voiceUri !== undefined ? String(patch.voiceUri).slice(0, 240) : cur.voiceUri,
    rate: patch.rate !== undefined ? clampSpeechRate(patch.rate) : cur.rate,
    autoRead: patch.autoRead !== undefined ? Boolean(patch.autoRead) : cur.autoRead,
  };
  if (storage && userId) {
    try {
      storage.setItem(SETTINGS_PREFIX + userId, JSON.stringify(next));
    } catch {
      /* private mode or quota exceeded */
    }
  }
  for (const fn of [...settingsListeners]) fn();
  return next;
}

export function subscribeVoiceSettings(fn: () => void): () => void {
  settingsListeners.add(fn);
  return () => {
    settingsListeners.delete(fn);
  };
}

export function hasSeenMicNotice(userId: string, storage: VoiceStorage | undefined = defaultStorage()): boolean {
  if (!storage || !userId) return false;
  try {
    return storage.getItem(NOTICE_PREFIX + userId) === "1";
  } catch {
    return false;
  }
}

export function markMicNoticeSeen(userId: string, storage: VoiceStorage | undefined = defaultStorage()): void {
  if (!storage || !userId) return;
  try {
    storage.setItem(NOTICE_PREFIX + userId, "1");
  } catch {
    /* ignore */
  }
}

export function resolveRecognitionLang(setting: string, browserLang?: string): string {
  const clean = setting.trim();
  if (clean) return clean;
  if (browserLang && browserLang.trim()) return browserLang.trim();
  try {
    if (typeof navigator !== "undefined" && navigator.language) return navigator.language;
  } catch {}
  return "en-US";
}

// ---------------------------------------------------------------- feature detection
export interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<{
    isFinal: boolean;
    length: number;
    [index: number]: { transcript: string };
  }>;
}

export interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives?: number;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((e: { error: string; message?: string }) => void) | null;
  onresult: ((e: SpeechRecognitionEventLike) => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

export interface SpeechVoiceLike {
  voiceURI: string;
  name: string;
  lang: string;
  default?: boolean;
  localService?: boolean;
}

export interface SpeechUtteranceLike {
  text: string;
  lang: string;
  rate: number;
  voice: SpeechVoiceLike | null;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((e: { error?: string }) => void) | null;
}

export interface SpeechSynthesisLike {
  speaking?: boolean;
  pending?: boolean;
  speak(utterance: SpeechUtteranceLike): void;
  cancel(): void;
  getVoices(): SpeechVoiceLike[];
  addEventListener?(type: "voiceschanged", listener: () => void): void;
  removeEventListener?(type: "voiceschanged", listener: () => void): void;
}

export interface WakeLockSentinelLike {
  released?: boolean;
  release(): Promise<void>;
}

export interface VoiceDriver {
  createRecognition(): SpeechRecognitionLike | null;
  createUtterance(text: string): SpeechUtteranceLike;
  synthesis: SpeechSynthesisLike | null;
  requestWakeLock?: () => Promise<WakeLockSentinelLike | null>;
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(id: number): void;
  now(): number;
}

function getWin(win?: any): any {
  if (win !== undefined) return win;
  return typeof window !== "undefined" ? window : undefined;
}

export function isElectronDesktop(win?: any): boolean {
  const w = getWin(win);
  if (!w) return false;
  if (w.circlechatDesktop) return true;
  const ua = typeof w.navigator?.userAgent === "string" ? w.navigator.userAgent : "";
  return /\bElectron\//i.test(ua);
}

export function getSpeechRecognitionCtor(win?: any): (new () => SpeechRecognitionLike) | null {
  const w = getWin(win);
  if (!w || isElectronDesktop(w)) return null;
  const ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  return typeof ctor === "function" ? ctor : null;
}

export function isSpeechRecognitionSupported(win?: any): boolean {
  return getSpeechRecognitionCtor(win) !== null;
}

export function isSpeechSynthesisSupported(win?: any): boolean {
  const w = getWin(win);
  return Boolean(w?.speechSynthesis && typeof w.speechSynthesis.speak === "function" && typeof w.SpeechSynthesisUtterance === "function");
}

export function createBrowserVoiceDriver(win?: any): VoiceDriver {
  const w = getWin(win);
  return {
    createRecognition() {
      const Ctor = getSpeechRecognitionCtor(w);
      return Ctor ? new Ctor() : null;
    },
    createUtterance(text: string) {
      const Ctor = w?.SpeechSynthesisUtterance;
      return new Ctor(text) as SpeechUtteranceLike;
    },
    synthesis: isSpeechSynthesisSupported(w) ? (w.speechSynthesis as SpeechSynthesisLike) : null,
    async requestWakeLock() {
      try {
        const wl = w?.navigator?.wakeLock;
        if (wl && typeof wl.request === "function") {
          return (await wl.request("screen")) as WakeLockSentinelLike;
        }
      } catch {
        /* permission or unsupported */
      }
      return null;
    },
    setTimeout(fn, ms) {
      return (w ? w.setTimeout(fn, ms) : globalThis.setTimeout(fn, ms)) as unknown as number;
    },
    clearTimeout(id) {
      if (w) w.clearTimeout(id);
      else globalThis.clearTimeout(id);
    },
    now() {
      return Date.now();
    },
  };
}

export function isDictationShortcut(e: { altKey: boolean; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; code?: string; key?: string }): boolean {
  if (!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey) return false;
  if (e.code) return e.code === "KeyM";
  return e.key?.toLowerCase() === "m";
}

// ---------------------------------------------------------------- voice grouping
export interface VoiceGroup {
  lang: string;
  label: string;
  voices: SpeechVoiceLike[];
}

export function groupVoicesByLanguage(voices: SpeechVoiceLike[]): VoiceGroup[] {
  let display: Intl.DisplayNames | null = null;
  try {
    display = new Intl.DisplayNames(undefined, { type: "language" });
  } catch {
    display = null;
  }
  const byLang = new Map<string, SpeechVoiceLike[]>();
  for (const v of voices) {
    const raw = (v.lang || "other").replace("_", "-");
    const base = raw.split("-")[0].toLowerCase() || "other";
    const list = byLang.get(base) ?? [];
    list.push(v);
    byLang.set(base, list);
  }
  const groups: VoiceGroup[] = [];
  for (const [lang, list] of byLang.entries()) {
    let label = lang.toUpperCase();
    if (lang === "other") label = "Other";
    else if (display) {
      try {
        const named = display.of(lang);
        if (named) label = named.charAt(0).toUpperCase() + named.slice(1);
      } catch {}
    }
    list.sort((a, b) => a.name.localeCompare(b.name));
    groups.push({ lang, label, voices: list });
  }
  groups.sort((a, b) => a.label.localeCompare(b.label));
  return groups;
}

// ---------------------------------------------------------------- cursor insertion
export function insertAtCursor(existing: string, insertion: string, start: number, end: number): { text: string; caret: number } {
  const clean = insertion.trim();
  const s = Math.max(0, Math.min(existing.length, start));
  const e = Math.max(s, Math.min(existing.length, end));
  if (!clean) return { text: existing, caret: s };
  const before = existing.slice(0, s);
  const after = existing.slice(e);
  const needBeforeSpace = before.length > 0 && !/[\s([{'"\n]$/.test(before) && !/^[.,!?;:)\]}]/.test(clean);
  const needAfterSpace = after.length > 0 && !/^[\s.,!?;:)\]}'"\n]/.test(after);
  const mid = (needBeforeSpace ? " " : "") + clean + (needAfterSpace ? " " : "");
  const text = before + mid + after;
  const caret = before.length + (needBeforeSpace ? 1 : 0) + clean.length;
  return { text, caret };
}

// ---------------------------------------------------------------- Markdown to speech
const DIAGRAM_LANGS = new Set(["mermaid", "chart", "echarts", "vega", "vega-lite", "graphviz", "dot"]);
const MAX_SPOKEN_TABLE_ROWS = 5;

function stripInlineMarkdown(s: string): string {
  return (
    s
      // images: keep alt text, drop URL
      .replace(/!\[([^\]]*)\]\((?:[^()\s]+|\([^)]*\))+(?:\s+"[^"]*")?\)/g, "$1")
      // links: keep link text, drop URL
      .replace(/\[([^\]]+)\]\((?:[^()\s]+|\([^)]*\))+(?:\s+"[^"]*")?\)/g, "$1")
      // reference links: [text][id] -> text
      .replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
      // autolinks <https://...>
      .replace(/<https?:\/\/[^>\s]+>/gi, "")
      // bare URLs
      .replace(/\bhttps?:\/\/[^\s)>]+/gi, "")
      // inline code
      .replace(/`([^`\n]+)`/g, "$1")
      // bold, italic, strikethrough (preserve snake_case underscores inside words)
      .replace(/\*\*([^\n*]+?)\*\*/g, "$1")
      .replace(/__([^\n_]+?)__/g, "$1")
      .replace(/~~([^\n~]+?)~~/g, "$1")
      .replace(/(^|[^\w*])\*([^\n*]+?)\*(?=[^\w*]|$)/g, "$1$2")
      .replace(/(^|[^\w])_([^\n_]+?)_(?=[^\w]|$)/g, "$1$2")
      // emoji shortcodes (:rocket:, :thumbs_up:, :+1:, :-1:) without touching times like 09:00:00
      .replace(/:(?:[a-z][a-z0-9_+-]{1,31}|[+-]1):/gi, "")
      // @mentions -> spoken name without "at"
      .replace(/(^|[^\w@/])@([a-z][a-z0-9_-]{1,30})/gi, "$1$2")
      // unescape backslash-escaped markdown punctuation
      .replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, "$1")
      .replace(/[ \t]+/g, " ")
      .trim()
  );
}

function isTableSeparator(line: string): boolean {
  const t = line.trim();
  if (!t.includes("-")) return false;
  return /^\|?[\s:]*-+[\s:]*(?:\|[\s:]*-+[\s:]*)+\|?$/.test(t) || /^\|[\s:]*-+[\s:]*\|$/.test(t);
}

function parseTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => stripInlineMarkdown(cell));
}

function tableToSpeech(headerLine: string, bodyLines: string[]): string {
  const headers = parseTableRow(headerLine);
  const rows = bodyLines.map(parseTableRow).filter((r) => r.some((c) => c.length > 0));
  if (rows.length === 0) return "";
  if (rows.length > MAX_SPOKEN_TABLE_ROWS) return "Table skipped.";
  const spokenRows = rows.map((row) => {
    const parts: string[] = [];
    for (let i = 0; i < Math.max(headers.length, row.length); i++) {
      const val = (row[i] ?? "").trim();
      if (!val) continue;
      const head = (headers[i] ?? "").trim();
      parts.push(head ? `${head}: ${val}` : val);
    }
    const line = parts.join(", ");
    return line ? (/[.!?]$/.test(line) ? line : `${line}.`) : "";
  });
  return spokenRows.filter(Boolean).join(" ");
}

/**
 * Clean Markdown for speech synthesis:
 * - Skips Mermaid/chart blocks ("Diagram skipped.") and code blocks ("Code block skipped.")
 * - Reads short tables (up to 5 data rows) row by row; skips larger tables ("Table skipped.")
 * - Keeps link and image alt text, drops URLs, Markdown punctuation and emoji shortcodes
 */
export function markdownToSpeech(markdown: string): string {
  if (!markdown || !markdown.trim()) return "";
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // Fenced code / diagram / callout block
    const fence = /^\s*(`{3,}|~{3,})\s*([^\s`~]*)/.exec(line);
    if (fence) {
      const marker = fence[1][0];
      const len = fence[1].length;
      const lang = (fence[2] || "").toLowerCase();
      i++;
      const blockLines: string[] = [];
      while (i < lines.length) {
        const close = new RegExp(`^\\s*${marker}{${len},}\\s*$`);
        if (close.test(lines[i])) {
          i++;
          break;
        }
        blockLines.push(lines[i]);
        i++;
      }
      if (lang === "callout") {
        const inner = blockLines
          .join("\n")
          .trim()
          .replace(/^(?:info|good|warn)\b\s*/i, "");
        const spoken = markdownToSpeech(inner);
        if (spoken) out.push(spoken);
      } else {
        out.push(DIAGRAM_LANGS.has(lang) ? "Diagram skipped." : "Code block skipped.");
      }
      continue;
    }

    // Reference-style link definition: [ref]: https://...
    if (/^\s*\[[^\]]+\]:\s*\S+/.test(line)) {
      i++;
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      i++;
      continue;
    }

    // Markdown table: header + separator + rows
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const header = line;
      i += 2;
      const body: string[] = [];
      while (i < lines.length && lines[i].trim() !== "" && lines[i].includes("|")) {
        body.push(lines[i]);
        i++;
      }
      const spoken = tableToSpeech(header, body);
      if (spoken) out.push(spoken);
      continue;
    }

    // Blank line keeps paragraph boundaries
    if (!line.trim()) {
      if (out.length > 0 && out[out.length - 1] !== "") out.push("");
      i++;
      continue;
    }

    // Headings
    const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      const clean = stripInlineMarkdown(heading[1]);
      if (clean) out.push(/[.!?:;]$/.test(clean) ? clean : `${clean}.`);
      i++;
      continue;
    }

    // Blockquote prefix
    const unquoted = line.replace(/^\s*(?:>\s?)+/, "");
    if (!unquoted.trim()) {
      i++;
      continue;
    }

    // List item (task list, bullet, or numbered)
    const listItem = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+)$/.exec(unquoted);
    if (listItem) {
      const clean = stripInlineMarkdown(listItem[1]);
      if (clean) out.push(/[.!?:;]$/.test(clean) ? clean : `${clean}.`);
      i++;
      continue;
    }

    const clean = stripInlineMarkdown(unquoted);
    if (clean) out.push(clean);
    i++;
  }

  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

const ABBREVIATIONS = /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e)\.$/i;

function splitLongChunk(text: string, maxLen: number): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > maxLen) {
    const slice = rest.slice(0, maxLen + 1);
    // Prefer splitting at a clause boundary (comma, semicolon, colon) in the back half
    let cut = -1;
    const minBreak = Math.floor(maxLen * 0.4);
    for (const sep of ["; ", ": ", ", "]) {
      const idx = slice.lastIndexOf(sep);
      if (idx >= minBreak) {
        cut = Math.max(cut, idx + 1);
      }
    }
    if (cut < 0) {
      const sp = slice.lastIndexOf(" ");
      cut = sp >= minBreak ? sp : sp > 0 ? sp : maxLen;
    }
    const head = rest.slice(0, cut).trim();
    if (head) chunks.push(head);
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/**
 * Split clean speech text into sentence-sized utterances so Stop is immediate
 * and Chrome's long-utterance cut-off bug does not trigger.
 */
export function splitIntoSentences(text: string, maxLen = 180): string[] {
  if (!text || !text.trim()) return [];
  const paragraphs = text
    .replace(/\r\n?/g, "\n")
    .split(/\n+/)
    .map((p) => p.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean);

  const out: string[] = [];
  for (const para of paragraphs) {
    const sentences: string[] = [];
    let buf = "";
    const tokens = para.split(/(\s+)/);
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) continue;
      if (/^\s+$/.test(tok)) {
        if (buf && /[.!?]["')\]]*$/.test(buf) && !ABBREVIATIONS.test(buf)) {
          sentences.push(buf.trim());
          buf = "";
        } else if (buf) {
          buf += " ";
        }
      } else {
        buf += tok;
      }
    }
    if (buf.trim()) sentences.push(buf.trim());

    for (const s of sentences) {
      if (s.length <= maxLen) out.push(s);
      else out.push(...splitLongChunk(s, maxLen));
    }
  }
  return out;
}

// ---------------------------------------------------------------- speech queue (V2 & V3)
export interface SpeakOptions {
  voiceUri?: string;
  rate?: number;
  lang?: string;
  cleanMarkdown?: boolean;
  onEnd?: () => void;
  onError?: (message: string) => void;
}

export class SpeechQueue {
  private driver: VoiceDriver;
  private seq = 0;
  private active = false;

  constructor(driver: VoiceDriver) {
    this.driver = driver;
  }

  get speaking(): boolean {
    return this.active;
  }

  speak(rawText: string, opts: SpeakOptions = {}): boolean {
    this.stop();
    const synth = this.driver.synthesis;
    if (!synth) {
      opts.onEnd?.();
      return false;
    }
    const cleaned = opts.cleanMarkdown === false ? rawText.trim() : markdownToSpeech(rawText);
    const chunks = splitIntoSentences(cleaned);
    if (chunks.length === 0) {
      opts.onEnd?.();
      return false;
    }

    const gen = ++this.seq;
    this.active = true;
    const rate = clampSpeechRate(opts.rate);
    const voices = synth.getVoices ? synth.getVoices() : [];
    const chosenVoice = opts.voiceUri ? (voices.find((v) => v.voiceURI === opts.voiceUri) ?? null) : null;

    let idx = 0;
    const next = () => {
      if (gen !== this.seq) return;
      if (idx >= chunks.length) {
        this.active = false;
        opts.onEnd?.();
        return;
      }
      const chunk = chunks[idx++];
      const u = this.driver.createUtterance(chunk);
      u.rate = rate;
      if (chosenVoice) {
        u.voice = chosenVoice;
        if (chosenVoice.lang) u.lang = chosenVoice.lang;
      } else if (opts.lang) {
        u.lang = opts.lang;
      }
      u.onend = () => {
        if (gen !== this.seq) return;
        next();
      };
      u.onerror = (ev) => {
        if (gen !== this.seq) return;
        const code = ev?.error ?? "";
        if (code === "interrupted" || code === "canceled") return;
        this.active = false;
        opts.onError?.("Could not read this reply aloud.");
      };
      try {
        synth.speak(u);
      } catch {
        if (gen !== this.seq) return;
        this.active = false;
        opts.onError?.("Could not read this reply aloud.");
      }
    };
    next();
    return true;
  }

  stop(): void {
    this.seq++;
    this.active = false;
    try {
      this.driver.synthesis?.cancel();
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------- recognition error copy
export function recognitionErrorMessage(code: string): string {
  switch (code) {
    case "not-allowed":
    case "service-not-allowed":
      return "Microphone is blocked. Allow microphone access in your browser site settings.";
    case "audio-capture":
      return "No microphone was found on this device.";
    case "network":
      return "Speech recognition needs a network connection in this browser.";
    case "no-speech":
      return "No speech heard.";
    case "aborted":
      return "";
    default:
      return "Could not hear you. Try again.";
  }
}

// ---------------------------------------------------------------- timers & mic level analyser
export function formatElapsedShort(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}:${String(sec).padStart(2, "0")}`;
}

export function formatCallTimer(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

/** Normalise an AnalyserNode time-domain buffer (0..255, centre 128) to a 0..1 visual level. */
export function computeRmsLevel(samples: Uint8Array): number {
  if (!samples.length) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const centered = (samples[i] - 128) / 128;
    sumSq += centered * centered;
  }
  const rms = Math.sqrt(sumSq / samples.length);
  // Boost speech-range RMS (~0.02..0.28) gently so bars feel responsive without clipping.
  return Math.min(1, Math.max(0, Math.pow(rms * 3.4, 0.85)));
}

/**
 * Browser-only microphone amplitude monitor using getUserMedia + Web Audio AnalyserNode.
 * Audio stays strictly in memory for level metering, is never recorded or sent anywhere,
 * and falls back to a gentle synthetic level when the audio API or device is unavailable.
 */
export class MicLevelMonitor {
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private analyser: AnalyserNode | null = null;
  private buf: Uint8Array<ArrayBuffer> | null = null;
  private active = false;
  private usingFallback = false;
  private startedAt = 0;
  private smoothed = 0;

  get isFallback(): boolean {
    return this.usingFallback;
  }

  async start(): Promise<void> {
    if (this.active) return;
    this.active = true;
    this.startedAt = Date.now();
    this.smoothed = 0.14;
    this.usingFallback = false;

    const w = getWin();
    const gum = w?.navigator?.mediaDevices?.getUserMedia;
    const AudioCtx = w?.AudioContext ?? w?.webkitAudioContext;
    if (typeof gum !== "function" || typeof AudioCtx !== "function") {
      this.usingFallback = true;
      return;
    }

    try {
      const stream: MediaStream = await gum.call(w.navigator.mediaDevices, { audio: true });
      if (!this.active) {
        for (const t of stream.getTracks()) t.stop();
        return;
      }
      const ctx: AudioContext = new AudioCtx();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.72;
      source.connect(analyser);
      this.stream = stream;
      this.ctx = ctx;
      this.source = source;
      this.analyser = analyser;
      this.buf = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
      if (ctx.state === "suspended") {
        ctx.resume().catch(() => {});
      }
    } catch {
      if (this.active) this.usingFallback = true;
    }
  }

  readLevel(nowMs = Date.now()): number {
    if (!this.active) return 0;
    const w = getWin();
    const hook = w?.__shotMicLevel;
    if (typeof hook === "function") {
      const v = Number(hook(nowMs));
      if (Number.isFinite(v)) return Math.min(1, Math.max(0, v));
    } else if (typeof hook === "number" && Number.isFinite(hook)) {
      return Math.min(1, Math.max(0, hook));
    }

    let raw = 0;
    if (this.analyser && this.buf) {
      this.analyser.getByteTimeDomainData(this.buf);
      raw = computeRmsLevel(this.buf);
    } else {
      // Gentle placeholder wave when getUserMedia / Web Audio is unavailable.
      const t = (nowMs - this.startedAt) / 1000;
      raw = 0.24 + 0.18 * Math.sin(t * 4.2) + 0.12 * Math.sin(t * 7.9 + 1.1) + 0.08 * Math.cos(t * 2.3);
      raw = Math.min(0.85, Math.max(0.08, raw));
    }
    this.smoothed = this.smoothed * 0.45 + raw * 0.55;
    return this.smoothed;
  }

  stop(): void {
    this.active = false;
    this.usingFallback = false;
    try {
      this.source?.disconnect();
    } catch {}
    try {
      this.analyser?.disconnect();
    } catch {}
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        try {
          track.stop();
        } catch {}
      }
    }
    if (this.ctx) {
      this.ctx.close().catch(() => {});
    }
    this.source = null;
    this.analyser = null;
    this.stream = null;
    this.ctx = null;
    this.buf = null;
    this.smoothed = 0;
  }
}

// ---------------------------------------------------------------- dictation controller (V1)
export type DictationPhase = "idle" | "recording" | "transcribing";

export interface DictationSnapshot {
  phase: DictationPhase;
  listening: boolean;
  transcribing: boolean;
  elapsedMs: number;
  interim: string;
  error: string;
}

export interface DictationOptions {
  driver: VoiceDriver;
  lang: string;
  silenceMs?: number;
  finalizeMs?: number;
  onComplete?: (text: string) => void;
  /** Backwards-compatible alias for onComplete. */
  onFinal?: (text: string) => void;
  onChange: (snap: DictationSnapshot) => void;
}

export class DictationController {
  private opts: DictationOptions;
  private rec: SpeechRecognitionLike | null = null;
  private silenceTimer: number | null = null;
  private elapsedTimer: number | null = null;
  private finalizeTimer: number | null = null;
  private startedAt = 0;
  private finalParts: string[] = [];
  private latestInterim = "";
  private snap: DictationSnapshot = { phase: "idle", listening: false, transcribing: false, elapsedMs: 0, interim: "", error: "" };
  private mode: "idle" | "recording" | "finishing" | "cancelling" = "idle";

  constructor(opts: DictationOptions) {
    this.opts = opts;
  }

  get snapshot(): DictationSnapshot {
    return this.snap;
  }

  private emit(patch: Partial<DictationSnapshot>): void {
    this.snap = { ...this.snap, ...patch };
    this.opts.onChange(this.snap);
  }

  private clearTimer(which: "silence" | "elapsed" | "finalize"): void {
    const id = which === "silence" ? this.silenceTimer : which === "elapsed" ? this.elapsedTimer : this.finalizeTimer;
    if (id !== null) {
      this.opts.driver.clearTimeout(id);
      if (which === "silence") this.silenceTimer = null;
      else if (which === "elapsed") this.elapsedTimer = null;
      else this.finalizeTimer = null;
    }
  }

  private clearAllTimers(): void {
    this.clearTimer("silence");
    this.clearTimer("elapsed");
    this.clearTimer("finalize");
  }

  private scheduleElapsedTick(): void {
    this.clearTimer("elapsed");
    this.elapsedTimer = this.opts.driver.setTimeout(() => {
      this.elapsedTimer = null;
      if (this.mode !== "recording") return;
      this.emit({ elapsedMs: Math.max(0, this.opts.driver.now() - this.startedAt) });
      this.scheduleElapsedTick();
    }, 500);
  }

  private resetSilence(): void {
    this.clearTimer("silence");
    const ms = this.opts.silenceMs ?? DICTATION_SILENCE_MS;
    this.silenceTimer = this.opts.driver.setTimeout(() => {
      this.silenceTimer = null;
      if (this.mode !== "recording") return;
      if (this.collectTranscript()) {
        this.finish();
      } else {
        this.stopQuiet("No speech heard.");
      }
    }, ms);
  }

  private collectTranscript(): string {
    return [...this.finalParts, this.latestInterim]
      .map((s) => s.trim())
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
  }

  private completeFinish(): void {
    if (this.mode !== "finishing") return;
    this.clearAllTimers();
    const rec = this.rec;
    this.rec = null;
    if (rec) {
      rec.onstart = null;
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        rec.abort();
      } catch {}
    }
    const transcript = this.collectTranscript();
    this.finalParts = [];
    this.latestInterim = "";
    this.mode = "idle";
    if (transcript) {
      this.emit({ phase: "idle", listening: false, transcribing: false, elapsedMs: 0, interim: "", error: "" });
      (this.opts.onComplete ?? this.opts.onFinal)?.(transcript);
    } else {
      this.emit({ phase: "idle", listening: false, transcribing: false, elapsedMs: 0, interim: "", error: "No speech heard." });
    }
  }

  start(lang?: string): boolean {
    if (this.mode === "recording" || this.mode === "finishing") return true;
    const rec = this.opts.driver.createRecognition();
    if (!rec) {
      this.emit({ phase: "idle", listening: false, transcribing: false, elapsedMs: 0, interim: "", error: "Dictation is not available in this browser." });
      return false;
    }
    this.mode = "recording";
    this.finalParts = [];
    this.latestInterim = "";
    this.startedAt = this.opts.driver.now();
    this.rec = rec;
    rec.lang = lang ?? this.opts.lang;
    rec.continuous = true;
    rec.interimResults = true;

    rec.onstart = () => {
      if (this.rec !== rec || this.mode !== "recording") return;
      this.emit({ phase: "recording", listening: true, transcribing: false, error: "" });
      this.resetSilence();
    };

    rec.onresult = (ev) => {
      if (this.rec !== rec || (this.mode !== "recording" && this.mode !== "finishing")) return;
      if (this.mode === "recording") this.resetSilence();
      let interim = "";
      let finals = "";
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const res = ev.results[i];
        const part = res[0]?.transcript ?? "";
        if (res.isFinal) finals += (finals ? " " : "") + part.trim();
        else interim += (interim ? " " : "") + part.trim();
      }
      if (finals.trim()) this.finalParts.push(finals.trim());
      this.latestInterim = interim.trim();
    };

    rec.onerror = (ev) => {
      if (this.rec !== rec) return;
      if (this.mode === "cancelling") return;
      if (this.mode === "finishing") {
        this.completeFinish();
        return;
      }
      const msg = recognitionErrorMessage(ev.error);
      this.clearAllTimers();
      this.rec = null;
      this.finalParts = [];
      this.latestInterim = "";
      this.mode = "idle";
      this.emit({ phase: "idle", listening: false, transcribing: false, elapsedMs: 0, interim: "", error: msg });
    };

    rec.onend = () => {
      if (this.rec !== rec) return;
      if (this.mode === "finishing") {
        this.completeFinish();
        return;
      }
      if (this.mode === "cancelling") {
        this.rec = null;
        return;
      }
      // Recognition ended unexpectedly while recording: keep whatever was heard and restart or finish.
      if (this.latestInterim) {
        this.finalParts.push(this.latestInterim);
        this.latestInterim = "";
      }
      this.clearAllTimers();
      this.rec = null;
      this.mode = "finishing";
      this.completeFinish();
    };

    this.emit({ phase: "recording", listening: true, transcribing: false, elapsedMs: 0, interim: "", error: "" });
    this.resetSilence();
    this.scheduleElapsedTick();
    try {
      rec.start();
      return true;
    } catch {
      this.clearAllTimers();
      this.rec = null;
      this.mode = "idle";
      this.emit({ phase: "idle", listening: false, transcribing: false, elapsedMs: 0, interim: "", error: "Could not start the microphone. Try again." });
      return false;
    }
  }

  private stopQuiet(note: string): void {
    this.mode = "cancelling";
    this.clearAllTimers();
    const rec = this.rec;
    this.rec = null;
    this.finalParts = [];
    this.latestInterim = "";
    try {
      rec?.abort();
    } catch {
      try {
        rec?.stop();
      } catch {}
    }
    this.mode = "idle";
    this.emit({ phase: "idle", listening: false, transcribing: false, elapsedMs: 0, interim: "", error: note });
  }

  /** Done: finalise speech recognition (showing Transcribing up to 2s if async) and emit full transcript. */
  finish(): void {
    if (this.mode !== "recording") return;
    this.mode = "finishing";
    this.clearTimer("silence");
    this.clearTimer("elapsed");
    const rec = this.rec;
    if (!rec) {
      this.completeFinish();
      return;
    }
    try {
      rec.stop();
    } catch {
      this.completeFinish();
      return;
    }
    // If rec.stop() did not synchronously trigger onend, show brief Transcribing state capped at 2s.
    if (this.mode === "finishing") {
      this.emit({ phase: "transcribing", listening: false, transcribing: true, interim: "", error: "" });
      const waitMs = this.opts.finalizeMs ?? DICTATION_FINALIZE_MS;
      this.finalizeTimer = this.opts.driver.setTimeout(() => {
        this.finalizeTimer = null;
        this.completeFinish();
      }, waitMs);
    }
  }

  /** Cancel / Dismiss: discard everything heard and restore composer cleanly. */
  cancel(): void {
    if (this.mode === "idle") return;
    this.mode = "cancelling";
    this.clearAllTimers();
    const rec = this.rec;
    this.rec = null;
    this.finalParts = [];
    this.latestInterim = "";
    if (rec) {
      rec.onstart = null;
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        rec.abort();
      } catch {
        try {
          rec.stop();
        } catch {}
      }
    }
    this.mode = "idle";
    this.emit({ phase: "idle", listening: false, transcribing: false, elapsedMs: 0, interim: "", error: "" });
  }

  stop(): void {
    this.cancel();
  }

  clearError(): void {
    if (this.snap.error) this.emit({ error: "" });
  }
}

// ---------------------------------------------------------------- voice mode state machine (V3)
export type VoiceModeState = "idle" | "calling" | "listening" | "muted" | "thinking" | "speaking" | "approval" | "ended";
export type VoiceEndReason = "user" | "escape" | "navigation" | "tab_hidden" | "no_speech" | "show_chat";

export interface VoiceModeSnapshot {
  state: VoiceModeState;
  userCaption: string;
  userInterim: boolean;
  agentCaption: string;
  approvalNote: string;
  error: string;
  endReason: VoiceEndReason | "";
  elapsedMs: number;
  minimised: boolean;
}

export interface VoiceModeOptions {
  driver: VoiceDriver;
  agentName: string;
  lang: string;
  voiceUri?: string;
  rate?: number;
  callingDelayMs?: number;
  silenceSendMs?: number;
  noSpeechTimeoutMs?: number;
  tabHiddenTimeoutMs?: number;
  onSend: (text: string) => Promise<void>;
  onChange: (snap: VoiceModeSnapshot) => void;
  onEnd?: (reason: VoiceEndReason) => void;
}

export class VoiceModeSession {
  private opts: VoiceModeOptions;
  private queue: SpeechQueue;
  private rec: SpeechRecognitionLike | null = null;
  private wakeLock: WakeLockSentinelLike | null = null;
  private callingTimer: number | null = null;
  private tickTimer: number | null = null;
  private silenceTimer: number | null = null;
  private noSpeechTimer: number | null = null;
  private hiddenTimer: number | null = null;
  private connectedAt = 0;
  private pendingFinal = "";
  private snap: VoiceModeSnapshot = {
    state: "idle",
    userCaption: "",
    userInterim: false,
    agentCaption: "",
    approvalNote: "",
    error: "",
    endReason: "",
    elapsedMs: 0,
    minimised: false,
  };

  constructor(opts: VoiceModeOptions) {
    this.opts = opts;
    this.queue = new SpeechQueue(opts.driver);
  }

  get snapshot(): VoiceModeSnapshot {
    return this.snap;
  }

  updateVoiceSettings(patch: { lang?: string; voiceUri?: string; rate?: number }): void {
    if (patch.lang !== undefined) this.opts.lang = patch.lang;
    if (patch.voiceUri !== undefined) this.opts.voiceUri = patch.voiceUri;
    if (patch.rate !== undefined) this.opts.rate = patch.rate;
  }

  private emit(patch: Partial<VoiceModeSnapshot>): void {
    this.snap = { ...this.snap, ...patch };
    this.opts.onChange(this.snap);
  }

  private clearTimer(which: "calling" | "tick" | "silence" | "noSpeech" | "hidden"): void {
    const id =
      which === "calling"
        ? this.callingTimer
        : which === "tick"
          ? this.tickTimer
          : which === "silence"
            ? this.silenceTimer
            : which === "noSpeech"
              ? this.noSpeechTimer
              : this.hiddenTimer;
    if (id !== null) {
      this.opts.driver.clearTimeout(id);
      if (which === "calling") this.callingTimer = null;
      else if (which === "tick") this.tickTimer = null;
      else if (which === "silence") this.silenceTimer = null;
      else if (which === "noSpeech") this.noSpeechTimer = null;
      else this.hiddenTimer = null;
    }
  }

  private startCallTimer(): void {
    if (this.connectedAt === 0) this.connectedAt = this.opts.driver.now();
    this.clearTimer("tick");
    const schedule = () => {
      this.tickTimer = this.opts.driver.setTimeout(() => {
        this.tickTimer = null;
        if (this.snap.state === "ended" || this.snap.state === "idle") return;
        this.emit({ elapsedMs: Math.max(0, this.opts.driver.now() - this.connectedAt) });
        schedule();
      }, 1_000);
    };
    schedule();
  }

  private resetNoSpeechTimer(): void {
    this.clearTimer("noSpeech");
    const ms = this.opts.noSpeechTimeoutMs ?? VOICE_MODE_NO_SPEECH_MS;
    this.noSpeechTimer = this.opts.driver.setTimeout(() => {
      this.noSpeechTimer = null;
      if (this.snap.state === "listening") this.end("no_speech");
    }, ms);
  }

  private scheduleSilenceSend(): void {
    this.clearTimer("silence");
    const ms = this.opts.silenceSendMs ?? VOICE_MODE_SILENCE_SEND_MS;
    this.silenceTimer = this.opts.driver.setTimeout(() => {
      this.silenceTimer = null;
      this.flushPendingTranscript();
    }, ms);
  }

  private async acquireWakeLock(): Promise<void> {
    if (this.snap.state === "ended" || this.snap.state === "idle") return;
    if (this.wakeLock && !this.wakeLock.released) return;
    try {
      const sentinel = (await this.opts.driver.requestWakeLock?.()) ?? null;
      if (this.snapshot.state === "ended") {
        sentinel?.release().catch(() => {});
        return;
      }
      this.wakeLock = sentinel;
    } catch {
      /* ignore */
    }
  }

  private releaseWakeLock(): void {
    const wl = this.wakeLock;
    this.wakeLock = null;
    wl?.release().catch(() => {});
  }

  private stopRecognition(): void {
    this.clearTimer("silence");
    const rec = this.rec;
    this.rec = null;
    if (!rec) return;
    rec.onstart = null;
    rec.onresult = null;
    rec.onerror = null;
    rec.onend = null;
    try {
      rec.abort();
    } catch {
      try {
        rec.stop();
      } catch {}
    }
  }

  private startListening(): void {
    if (this.snap.state === "ended") return;
    this.stopRecognition();
    this.queue.stop();
    this.pendingFinal = "";
    const rec = this.opts.driver.createRecognition();
    if (!rec) {
      this.emit({ state: "muted", error: "Speech recognition is not available in this browser." });
      return;
    }
    this.rec = rec;
    rec.lang = this.opts.lang;
    rec.continuous = true;
    rec.interimResults = true;

    rec.onresult = (ev) => {
      if (this.rec !== rec || this.snap.state !== "listening") return;
      this.resetNoSpeechTimer();
      let interim = "";
      let gotFinal = false;
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const res = ev.results[i];
        const part = (res[0]?.transcript ?? "").trim();
        if (!part) continue;
        if (res.isFinal) {
          this.pendingFinal = this.pendingFinal ? `${this.pendingFinal} ${part}` : part;
          gotFinal = true;
        } else {
          interim = interim ? `${interim} ${part}` : part;
        }
      }
      const display = [this.pendingFinal, interim].filter(Boolean).join(" ").trim();
      if (display) {
        this.emit({ userCaption: display, userInterim: Boolean(interim), error: "" });
      }
      if (interim) {
        // User is still talking: delay auto-send until the final result settles.
        this.clearTimer("silence");
      } else if (gotFinal && this.pendingFinal.trim()) {
        this.scheduleSilenceSend();
      }
    };

    rec.onerror = (ev) => {
      if (this.rec !== rec || this.snap.state !== "listening") return;
      if (ev.error === "no-speech" || ev.error === "aborted") {
        // Quietly keep waiting until the 2-minute inactivity timeout fires.
        return;
      }
      this.stopRecognition();
      this.clearTimer("noSpeech");
      this.emit({ state: "muted", userInterim: false, error: recognitionErrorMessage(ev.error) });
    };

    rec.onend = () => {
      if (this.rec !== rec || this.snap.state !== "listening") return;
      this.rec = null;
      // If we already have final speech waiting on the silence timer, let the timer send it.
      if (this.pendingFinal.trim() && this.silenceTimer !== null) return;
      // Otherwise, browsers can end continuous recognition periodically: restart quietly.
      this.startListening();
    };

    this.emit({ state: "listening", userInterim: false, approvalNote: "", error: "" });
    this.resetNoSpeechTimer();
    try {
      rec.start();
    } catch {
      this.stopRecognition();
      this.clearTimer("noSpeech");
      this.emit({ state: "muted", error: "Could not start the microphone. Try again." });
    }
  }

  private flushPendingTranscript(): void {
    if (this.snap.state !== "listening") return;
    const text = this.pendingFinal.trim();
    this.pendingFinal = "";
    if (!text) return;
    this.stopRecognition();
    this.clearTimer("noSpeech");
    this.emit({ state: "thinking", userCaption: text, userInterim: false, approvalNote: "", error: "" });
    this.opts
      .onSend(text)
      .catch((e) => {
        if (this.snap.state !== "thinking") return;
        const msg = e instanceof Error ? e.message : "Could not send message.";
        this.emit({ error: msg });
        this.startListening();
      });
  }

  start(): void {
    if (this.snap.state !== "idle") return;
    this.connectedAt = 0;
    const delay = this.opts.callingDelayMs ?? VOICE_MODE_CALLING_MS;
    if (delay <= 0) {
      this.emit({ state: "listening", error: "", approvalNote: "", endReason: "", elapsedMs: 0, minimised: false });
      void this.acquireWakeLock();
      this.startCallTimer();
      this.startListening();
      return;
    }
    this.emit({ state: "calling", error: "", approvalNote: "", endReason: "", elapsedMs: 0, minimised: false });
    void this.acquireWakeLock();
    this.callingTimer = this.opts.driver.setTimeout(() => {
      this.callingTimer = null;
      if (this.snap.state !== "calling") return;
      this.startCallTimer();
      this.startListening();
    }, delay);
  }

  minimise(): void {
    if (this.snap.state === "ended" || this.snap.state === "idle") return;
    if (this.snap.minimised) return;
    this.emit({ minimised: true });
  }

  restore(): void {
    if (this.snap.state === "ended" || this.snap.state === "idle") return;
    if (!this.snap.minimised) return;
    this.emit({ minimised: false });
  }

  toggleMute(): void {
    if (this.snap.state === "ended" || this.snap.state === "idle") return;
    if (this.snap.state === "calling") {
      this.clearTimer("calling");
      this.startCallTimer();
      this.emit({ state: "muted", userInterim: false });
      return;
    }
    if (this.snap.state === "muted") {
      this.startListening();
      return;
    }
    this.stopRecognition();
    this.queue.stop();
    this.clearTimer("noSpeech");
    this.pendingFinal = "";
    this.emit({ state: "muted", userInterim: false });
  }

  interrupt(): void {
    if (this.snap.state !== "speaking") return;
    this.queue.stop();
    this.startListening();
  }

  onApprovalResolved(): void {
    if (this.snap.state !== "approval") return;
    this.queue.stop();
    this.emit({ state: "thinking", approvalNote: "", error: "" });
  }

  onAgentReply(replyBody: string): void {
    if (this.snap.state === "ended" || this.snap.state === "idle") return;
    if (this.snap.state === "muted") {
      this.emit({ agentCaption: replyBody });
      return;
    }
    if (this.snap.state !== "thinking" && !(this.snap.state === "approval" && this.snap.minimised)) return;
    this.stopRecognition();
    this.clearTimer("noSpeech");
    const spoken = markdownToSpeech(replyBody);
    this.emit({ state: "speaking", agentCaption: replyBody, approvalNote: "", error: "" });
    if (!spoken) {
      this.startListening();
      return;
    }
    this.queue.speak(spoken, {
      cleanMarkdown: false,
      voiceUri: this.opts.voiceUri,
      rate: this.opts.rate,
      lang: this.opts.lang,
      onEnd: () => {
        if (this.snap.state === "speaking") this.startListening();
      },
      onError: (msg) => {
        if (this.snap.state !== "speaking") return;
        this.emit({ error: msg });
        this.startListening();
      },
    });
  }

  onAgentNeedsApproval(): void {
    if (this.snap.state === "ended" || this.snap.state === "idle") return;
    if (this.snap.state === "approval") return;
    this.stopRecognition();
    this.queue.stop();
    this.clearTimer("noSpeech");
    const note = `${this.opts.agentName} needs your approval in the chat.`;
    this.emit({ state: "approval", approvalNote: note, userInterim: false, error: "" });
    this.queue.speak(note, {
      cleanMarkdown: false,
      voiceUri: this.opts.voiceUri,
      rate: this.opts.rate,
      lang: this.opts.lang,
    });
  }

  onAgentError(message: string): void {
    if (this.snap.state === "ended" || this.snap.state === "idle") return;
    if (this.snap.state !== "thinking") return;
    this.emit({ agentCaption: message, error: message });
    this.startListening();
  }

  onVisibilityChange(hidden: boolean): void {
    if (this.snap.state === "ended" || this.snap.state === "idle") return;
    if (hidden) {
      if (this.hiddenTimer === null) {
        const ms = this.opts.tabHiddenTimeoutMs ?? VOICE_MODE_TAB_HIDDEN_MS;
        this.hiddenTimer = this.opts.driver.setTimeout(() => {
          this.hiddenTimer = null;
          this.end("tab_hidden");
        }, ms);
      }
    } else {
      this.clearTimer("hidden");
      void this.acquireWakeLock();
    }
  }

  end(reason: VoiceEndReason = "user"): void {
    if (this.snap.state === "ended") return;
    const finalElapsed = this.connectedAt > 0 ? Math.max(this.snap.elapsedMs, this.opts.driver.now() - this.connectedAt) : this.snap.elapsedMs;
    this.clearTimer("calling");
    this.clearTimer("tick");
    this.clearTimer("silence");
    this.clearTimer("noSpeech");
    this.clearTimer("hidden");
    this.stopRecognition();
    this.queue.stop();
    this.releaseWakeLock();
    this.pendingFinal = "";
    this.emit({ state: "ended", userInterim: false, endReason: reason, elapsedMs: finalElapsed, minimised: false });
    this.opts.onEnd?.(reason);
  }
}
