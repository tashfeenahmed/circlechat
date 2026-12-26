// SPDX-License-Identifier: AGPL-3.0-only
// Small shared building blocks: icons, avatars, status, toggles, modals, formatting.
import { useEffect, useRef, type CSSProperties, type KeyboardEvent as RKE, type ReactNode } from "react";
import type { Agent, AgentStatus, Member, TaskPriority, User } from "../api.ts";
import { useStore } from "../store.tsx";

// ---------------------------------------------------------------- icons (sprite lives in Sprite.tsx)
export function Icon({ n, size, className = "", style }: { n: string; size?: "sm" | "lg"; className?: string; style?: CSSProperties }) {
  return (
    <svg className={`i ${size ?? ""} ${className}`} style={style} aria-hidden="true">
      <use href={`#i-${n}`} />
    </svg>
  );
}

/** Real Google "G" brand mark as inline SVG. */
export function GoogleMark({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 18 18" aria-hidden="true" style={{ flex: "none", display: "block" }}>
      <path fill="#4285F4" d="M17.64 9.205c0-.639-.057-1.252-.164-1.841H9v3.481h4.844a4.14 4.14 0 0 1-1.796 2.716v2.259h2.908c1.702-1.567 2.684-3.875 2.684-6.615z" />
      <path fill="#34A853" d="M9 18c2.43 0 4.467-.806 5.956-2.18l-2.908-2.259c-.806.54-1.837.86-3.048.86-2.344 0-4.328-1.584-5.036-3.711H.957v2.332A8.997 8.997 0 0 0 9 18z" />
      <path fill="#FBBC05" d="M3.964 10.71A5.41 5.41 0 0 1 3.682 9c0-.593.102-1.17.282-1.71V4.958H.957A8.996 8.996 0 0 0 0 9c0 1.452.348 2.827.957 4.042l3.007-2.332z" />
      <path fill="#EA4335" d="M9 3.58c1.321 0 2.508.454 3.44 1.345l2.582-2.58C13.463.891 11.426 0 9 0A8.997 8.997 0 0 0 .957 4.958L3.964 7.29C4.672 5.163 6.656 3.58 9 3.58z" />
    </svg>
  );
}

/** Real Microsoft 4-square brand mark as inline SVG. */
export function MicrosoftMark({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 21 21" aria-hidden="true" style={{ flex: "none", display: "block" }}>
      <rect x="1" y="1" width="9" height="9" fill="#F25022" />
      <rect x="11" y="1" width="9" height="9" fill="#7FBA00" />
      <rect x="1" y="11" width="9" height="9" fill="#00A4EF" />
      <rect x="11" y="11" width="9" height="9" fill="#FFB900" />
    </svg>
  );
}

// ---------------------------------------------------------------- looks
export const STYLES = ["classic", "twin", "curly", "spring", "heart", "leafy", "bulb", "trio", "stubby", "halo", "nightlight", "huggy", "feelers"];
export const STYLE_NAMES: Record<string, string> = {
  classic: "Classic",
  twin: "Twin",
  curly: "Curly",
  spring: "Spring",
  heart: "Heart",
  leafy: "Leafy",
  bulb: "Bulb",
  trio: "Trio",
  stubby: "Round",
  halo: "Halo",
  nightlight: "Night light",
  huggy: "Bubble",
  feelers: "Cat",
};
export const COLOURS: Record<string, { hex: string; tint: string; ink: string }> = {
  coral: { hex: "#FF5533", tint: "#FFE6DF", ink: "#B23418" },
  peach: { hex: "#FF861F", tint: "#FFEBD9", ink: "#A0520C" },
  butter: { hex: "#FFC21C", tint: "#FFF4C7", ink: "#8A6400" },
  mint: { hex: "#12BF8B", tint: "#D9F8EC", ink: "#0E7A55" },
  green: { hex: "#8BD321", tint: "#E3F8D9", ink: "#3A7D1C" },
  sky: { hex: "#2F6BFF", tint: "#E0ECFF", ink: "#1F55B8" },
  lilac: { hex: "#8D4FE6", tint: "#ECE4FF", ink: "#5530C4" },
  pink: { hex: "#F5447F", tint: "#FFE2EF", ink: "#AD2463" },
  cloud: { hex: "#DCDEE3", tint: "#F2F2F1", ink: "#5B5B57" },
  midnight: { hex: "#5B54E8", tint: "#E3E4FA", ink: "#2F35A0" },
};
export const COLOUR_NAMES = Object.keys(COLOURS);
export const tintVars = (a?: { colour: string }): CSSProperties =>
  a ? ({ "--tint": COLOURS[a.colour]?.tint, "--nm": COLOURS[a.colour]?.ink } as CSSProperties) : {};
export const lookSrc = (style: string, colour: string) => `/avatars/set/${style}-${colour}.png`;

const PERSON_TONES = [
  { bg: "#E9E4DA", fg: "#5A4F3F" },
  { bg: "#DDE8F0", fg: "#3C5566" },
  { bg: "#E6E1F2", fg: "#4F4570" },
  { bg: "#E3EEE2", fg: "#3E5A3B" },
  { bg: "#F2E2E2", fg: "#6B3E3E" },
];
const toneFor = (id: string) => PERSON_TONES[[...id].reduce((s, c) => s + c.charCodeAt(0), 0) % PERSON_TONES.length];

// ---------------------------------------------------------------- status
export type Vis = "working" | "blocked" | "waiting" | "idle" | "sleeping";
export function vis(s?: AgentStatus): Vis {
  switch (s?.state) {
    case "working":
    case "starting":
      return "working";
    case "waiting_approval":
      return "waiting";
    case "crashed":
    case "budget":
      return "blocked";
    case "idle":
      return "idle";
    default:
      return "sleeping";
  }
}
/** A live "Working" mark for a task card while its agent is busy in the task's chat. */
export function WorkingMark({ a, chatId, done }: { a?: Agent; chatId: string; done?: boolean }) {
  if (done || !a || vis(a.status) !== "working" || a.status.elsewhere || (a.status.chatId && a.status.chatId !== chatId)) return null;
  return (
    <span className="working-mark" title={a.status.detail || "Working"}>
      <i />
      Working
    </span>
  );
}

const PRIORITY_LABELS: Record<Exclude<TaskPriority, "">, string> = {
  urgent: "Urgent",
  high: "High",
  medium: "Medium",
  low: "Low",
};

/** Accessible priority mark. Urgent uses an exclamation badge; high/medium/low use 3/2/1 bars so shape distinguishes them without colour. */
export function PriorityMark({ priority, showLabel }: { priority?: TaskPriority; showLabel?: boolean }) {
  if (!priority) return null;
  const label = PRIORITY_LABELS[priority];
  return (
    <span className={`prio prio-${priority}`} role="img" aria-label={`Priority: ${label}`} title={`Priority: ${label}`}>
      {priority === "urgent" ? (
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <rect x="1.5" y="1.5" width="13" height="13" rx="3.5" fill="currentColor" />
          <path d="M8 4.4v4.2" stroke="#fff" strokeWidth="1.9" strokeLinecap="round" />
          <circle cx="8" cy="11.3" r="1.1" fill="#fff" />
        </svg>
      ) : (
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <rect x="2" y="9.5" width="3" height="4.5" rx="1" fill="currentColor" opacity="1" />
          <rect x="6.5" y="6" width="3" height="8" rx="1" fill="currentColor" opacity={priority === "low" ? 0.25 : 1} />
          <rect x="11" y="2.5" width="3" height="11.5" rx="1" fill="currentColor" opacity={priority === "high" ? 1 : 0.25} />
        </svg>
      )}
      {showLabel && <span>{label}</span>}
    </span>
  );
}

export function statusLabel(s?: AgentStatus): string {
  switch (s?.state) {
    case "working":
      return "Working";
    case "starting":
      return "Waking up";
    case "waiting_approval":
      return "Waiting for you";
    case "crashed":
      return "Stuck";
    case "budget":
      return "Out of budget";
    case "stopped":
      return "Paused";
    default:
      // idle or asleep: either way it answers the moment you write
      return "Ready";
  }
}
const STATUS_ICON: Record<Vis, string> = { working: "refresh", waiting: "shield", blocked: "alert", idle: "check", sleeping: "check" };
export function StatusPill({ s, text }: { s?: AgentStatus; text?: string }) {
  const v = vis(s);
  return (
    <span className={`status ${v}`}>
      <Icon n={STATUS_ICON[v]} />
      {text ?? statusLabel(s)}
    </span>
  );
}

// ---------------------------------------------------------------- avatars
/** Eyes that show what an agent does, on top of its picture: reading while it works, on you when it waits, crossed when it is stuck. */
function Eyes({ style, state }: { style: string; state: Vis }) {
  const src = (part: string) => ({ backgroundImage: `url(/avatars/eyes/${style}-${part}.png)` });
  if (state === "blocked") return <span className="av-eyes" style={src("stuck")} aria-hidden="true" />;
  if (state !== "working" && state !== "waiting") return null;
  return (
    <span className="av-eyes" style={src("white")} aria-hidden="true">
      <span className="av-pupils" style={src("pupils")} />
    </span>
  );
}
export function Blob(props: { style: string; colour: string; src?: string | null; size?: number; state?: Vis; dot?: boolean; title?: string; onClick?: () => void; className?: string }) {
  const { size = 40, state = "idle", dot = false } = props;
  return (
    <span
      className={`av is-agent st-${state} ${props.onClick ? "click" : ""} ${props.className ?? ""}`}
      style={size ? ({ "--s": `${size}px` } as CSSProperties) : undefined}
      title={props.title}
      onClick={props.onClick}
    >
      <img src={props.src || lookSrc(props.style, props.colour)} alt={props.title ?? ""} draggable={false} />
      {!props.src && STYLES.includes(props.style) && <Eyes style={props.style} state={state} />}
      {dot && <i className="av-dot" />}
    </span>
  );
}
export function AgentAv({ a, size = 40, dot = true, onClick }: { a?: Agent; size?: number; dot?: boolean; onClick?: () => void }) {
  if (!a) return <PersonAv name="?" id="x" size={size} />;
  return <Blob style={a.style} colour={a.colour} src={a.avatarUrl} size={size} state={vis(a.status)} dot={dot} title={`${a.name}${a.roleTitle ? ", " + a.roleTitle : ""}`} onClick={onClick} />;
}
export function PersonAv({ name, id, size = 40, dot = false }: { name: string; id: string; size?: number; dot?: boolean }) {
  const t = toneFor(id);
  return (
    <span className="av is-person" style={size ? ({ "--s": `${size}px` } as CSSProperties) : undefined} title={name}>
      <span className="av-person" style={{ background: t.bg, color: t.fg }}>
        {(name.trim()[0] ?? "?").toUpperCase()}
      </span>
      {dot && <i className="av-dot" />}
    </span>
  );
}
/** A person's name, with a quiet note when they don't work here any more. */
export const personName = (u: User | undefined, nobody = "someone"): string => (u ? u.name + (u.leftAt ? " (left)" : "") : nobody);

export function UserAv({ u, size = 40, dot = false }: { u?: User; size?: number; dot?: boolean }) {
  return <PersonAv name={u?.name ?? "?"} id={u?.id ?? "?"} size={size} dot={dot} />;
}
/** Any chat member: agents as blobs, people as initials. */
export function MemberAv({ m, size = 40, dot = false, onClick }: { m: Member; size?: number; dot?: boolean; onClick?: () => void }) {
  const { agent, user } = useStore();
  return m.type === "agent" ? <AgentAv a={agent(m.id)} size={size} dot={dot} onClick={onClick} /> : <UserAv u={user(m.id)} size={size} dot={dot} />;
}
/** Up to three blobs for a group. */
export function Cluster({ members, size = 48 }: { members: Member[]; size?: number }) {
  const { me } = useStore();
  const agentsFirst = [...members.filter((m) => m.type === "agent"), ...members.filter((m) => m.type === "user" && m.id !== me.id)].slice(0, 3);
  if (agentsFirst.length === 0) return <PersonAv name="#" id="group" size={size} />;
  if (agentsFirst.length === 1) return <MemberAv m={agentsFirst[0]} size={size} />;
  return (
    <div className="cluster" style={{ "--cs": `${size}px` } as CSSProperties}>
      {agentsFirst.map((m) => (
        <MemberAv key={m.type + m.id} m={m} size={0} />
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- controls
export function Toggle({ on, onChange, disabled, label }: { on: boolean; onChange: (v: boolean) => void; disabled?: boolean; label?: string }) {
  return <button type="button" className={"toggle" + (on ? " on" : "")} disabled={disabled} aria-pressed={on} aria-label={label} onClick={() => onChange(!on)} />;
}
export function Seg<T extends string>({ value, options, onChange, full }: { value: T; options: [T, string][]; onChange: (v: T) => void; full?: boolean }) {
  return (
    <div className="seg" style={full ? { width: "100%", display: "flex", background: "var(--sunk)" } : undefined} role="radiogroup">
      {options.map(([v, label]) => (
        <span key={v} role="radio" aria-checked={v === value} className={(v === value ? "on" : "") + (full ? " grow" : "")} style={full ? { textAlign: "center" } : undefined} onClick={() => onChange(v)}>
          {label}
        </span>
      ))}
    </div>
  );
}
export function Filters<T extends string>({ value, options, onChange, style }: { value: T; options: [T, string][]; onChange: (v: T) => void; style?: CSSProperties }) {
  return (
    <div className="filters" style={style}>
      {options.map(([v, label]) => (
        <span key={v} className={v === value ? "on" : ""} onClick={() => onChange(v)}>
          {label}
        </span>
      ))}
    </div>
  );
}
export type Decision = "allow" | "ask" | "block" | "off";
export function Tri({ value, onChange, withOff }: { value: Decision; onChange: (d: Decision) => void; withOff?: boolean }) {
  const opts: [Decision, string, string][] = [
    ["allow", "Allow", "a"],
    ["ask", "Ask", "k"],
    ["block", "Block", "b"],
  ];
  if (withOff) opts.push(["off", "Off", "o"]);
  return (
    <span className="tri">
      {opts.map(([d, label, c]) => (
        <span key={d} className={value === d ? `on ${c}` : ""} onClick={() => onChange(d)}>
          {label}
        </span>
      ))}
    </span>
  );
}
export function Swatch({ c, on, size = 30, onClick }: { c: string; on: boolean; size?: number; onClick: () => void }) {
  return (
    <button
      type="button"
      title={c}
      aria-label={c}
      className="swatch"
      onClick={onClick}
      style={{
        width: size,
        height: size,
        background: COLOURS[c].hex,
        boxShadow: "inset 0 -3px 6px rgba(0,0,0,.12)" + (on ? ",0 0 0 2px #fff,0 0 0 4px var(--ink)" : ""),
      }}
    />
  );
}

export function Modal(props: { title: ReactNode; sub?: ReactNode; icon?: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode; width?: number }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && props.onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [props.onClose]);
  // Tab starts inside the window, not on the page behind it
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!box.current?.contains(document.activeElement)) box.current?.focus({ preventScroll: true });
  }, []);
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <div className="modal" ref={box} tabIndex={-1} role="dialog" aria-modal="true" style={props.width ? { width: `min(${props.width}px, 100%)` } : undefined}>
        <div className="modal-h">
          {props.icon}
          <div className="grow">
            <b>{props.title}</b>
            {props.sub && <div className="small muted">{props.sub}</div>}
          </div>
          <button className="btn icon ghost" aria-label="Close" onClick={props.onClose}>
            <Icon n="x" />
          </button>
        </div>
        <div className="modal-b">{props.children}</div>
        {props.footer && <div className="modal-f">{props.footer}</div>}
      </div>
    </div>
  );
}

/** Lets a plain row or label work like a link or a button: Tab, Enter, Space, and a role for screen readers. */
export function pressable(onPress: () => void, role: "link" | "button" = "link") {
  return {
    role,
    tabIndex: 0,
    onClick: onPress,
    onKeyDown: (e: RKE<HTMLElement>) => {
      // keys pressed on a button inside the row belong to that button
      if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
      e.preventDefault();
      onPress();
    },
  };
}

export function Empty({ icon, children }: { icon: string; children: ReactNode }) {
  return (
    <div className="empty">
      <Icon n={icon} />
      <div>{children}</div>
    </div>
  );
}

// ---------------------------------------------------------------- formatting
const pad = (n: number) => String(n).padStart(2, "0");
export function hhmm(ts: number): string {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
export function shortWhen(ts: number): string {
  if (!ts) return "";
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return hhmm(ts);
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return "Yest.";
  if (now.getTime() - ts < 6 * 86400_000) return d.toLocaleDateString(undefined, { weekday: "short" });
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}
export function dayLabel(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return `Today ${hhmm(ts)}`;
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `Yesterday ${hhmm(ts)}`;
  return `${d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })} ${hhmm(ts)}`;
}
export function ago(ts: number): string {
  if (!ts) return "never";
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}
export const dollars = (micros: number) => `$${(micros / 1e6).toFixed(micros > 0 && micros < 10_000 ? 4 : 2)}`;
export const INLINE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
export function isImageMime(mime?: string): boolean {
  return !!mime && INLINE_IMAGE_MIMES.has(mime);
}
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}
export function buildPageItems(page: number, pageCount: number): (number | "ellipsis")[] {
  if (pageCount <= 7) return Array.from({ length: pageCount }, (_, i) => i + 1);
  if (page <= 3) return [1, 2, 3, 4, "ellipsis", pageCount];
  if (page >= pageCount - 2) return [1, "ellipsis", pageCount - 3, pageCount - 2, pageCount - 1, pageCount];
  return [1, "ellipsis", page - 1, page, page + 1, "ellipsis", pageCount];
}

export function Pagination({
  page,
  pageCount,
  onChange,
  label = "Pages",
  compact = false,
  disabled = false,
}: {
  page: number;
  pageCount: number;
  onChange: (page: number) => void;
  label?: string;
  compact?: boolean;
  disabled?: boolean;
}) {
  if (pageCount <= 1) return null;
  const cur = Math.min(pageCount, Math.max(1, page));
  const items = compact ? [] : buildPageItems(cur, pageCount);
  const goPage = (n: number) => {
    const clamped = Math.min(pageCount, Math.max(1, n));
    if (!disabled && clamped !== cur) onChange(clamped);
  };
  return (
    <nav className={"pager" + (compact ? " compact" : "")} aria-label={label}>
      {!compact && (
        <span className="sr-only" aria-live="polite">
          Page {cur} of {pageCount}
        </span>
      )}
      <button
        type="button"
        className="pager-btn"
        disabled={disabled || cur <= 1}
        aria-label="Previous page"
        onClick={() => goPage(cur - 1)}
      >
        <Icon n="left" size="sm" />
        <span>Previous</span>
      </button>
      {compact ? (
        <span className="pager-status" aria-live="polite" aria-label={`Page ${cur} of ${pageCount}`}>
          {cur} of {pageCount}
        </span>
      ) : (
        <div className="pager-nums">
          {items.map((it, idx) =>
            it === "ellipsis" ? (
              <span key={`e-${idx}`} className="pager-gap" aria-hidden="true">
                …
              </span>
            ) : (
              <button
                key={it}
                type="button"
                className={"pager-num" + (it === cur ? " on" : "")}
                aria-current={it === cur ? "page" : undefined}
                aria-label={`Page ${it}`}
                disabled={disabled}
                onClick={() => goPage(it)}
              >
                {it}
              </button>
            ),
          )}
        </div>
      )}
      <button
        type="button"
        className="pager-btn"
        disabled={disabled || cur >= pageCount}
        aria-label="Next page"
        onClick={() => goPage(cur + 1)}
      >
        <span>Next</span>
        <Icon n="right" size="sm" />
      </button>
    </nav>
  );
}

export function ConfirmWorkOnOwnModal({
  agentName,
  busy = false,
  onConfirm,
  onClose,
}: {
  agentName: string;
  busy?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Enter" && !busy) {
        e.preventDefault();
        onConfirm();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onConfirm]);
  return (
    <Modal
      title={`Let ${agentName} work on its own?`}
      width={460}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn ghost" style={{ marginLeft: "auto" }} disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={busy} onClick={onConfirm}>
            {busy ? "Saving…" : "Work on its own"}
          </button>
        </>
      }
    >
      <div className="col" style={{ gap: 10, fontSize: 14.5, color: "var(--ink-2)", lineHeight: 1.5 }}>
        <p>
          {agentName} will run tools whose rule is Ask without stopping for approval. Each action will post a one-line note in chat.
        </p>
        <p>
          Blocked tools, the workspace always-ask list, spending limits, and grants still apply.
        </p>
      </div>
    </Modal>
  );
}

export const AUTONOMY: [Agent["autonomy"], string][] = [
  ["ask", "Asks first"],
  ["act", "Does it, then tells me"],
  ["auto", "Fully on its own"],
];
export const ENGINE_TONE: Record<string, { bg: string; fg: string; l: string }> = {
  hermes: { bg: "#EDE6FF", fg: "#5B3FC4", l: "H" },
  openclaw: { bg: "#FFE7E2", fg: "#B0401F", l: "O" },
  claude: { bg: "#FFF0E0", fg: "#A35A0E", l: "C" },
  codex: { bg: "#E3F5EA", fg: "#178A4C", l: "X" },
  gemini: { bg: "#E6EFFF", fg: "#2556B8", l: "G" },
  goose: { bg: "#F1F2F6", fg: "#4A4D5C", l: "g" },
  opencode: { bg: "#F1F2F6", fg: "#4A4D5C", l: "oc" },
  mock: { bg: "#F1F2F6", fg: "#4A4D5C", l: "T" },
  "mock-gw": { bg: "#F1F2F6", fg: "#4A4D5C", l: "T" },
};
const ENGINE_LOGO: Record<string, string> = {
  hermes: "/engines/hermes-agent.webp",
  openclaw: "/engines/openclaw.svg",
  claude: "/engines/claude.svg",
  codex: "/engines/codex.svg",
  gemini: "/engines/gemini-cli.webp",
  goose: "/engines/goose-app.webp",
  opencode: "/engines/opencode.webp",
};
export function EngIcon({ id, size = 44 }: { id: string; size?: number }) {
  const t = ENGINE_TONE[id] ?? { bg: "#F1F2F6", fg: "#4A4D5C", l: id.slice(0, 1).toUpperCase() };
  const logo = ENGINE_LOGO[id];
  if (logo)
    return (
      <span className="ic eng logo" style={{ width: size, height: size, borderRadius: size * 0.3 }}>
        <img src={logo} alt="" width={Math.round(size * 0.7)} height={Math.round(size * 0.7)} />
      </span>
    );
  return (
    <span className="ic eng" style={{ width: size, height: size, borderRadius: size * 0.3, fontSize: size * 0.36, background: t.bg, color: t.fg }}>
      {t.l}
    </span>
  );
}
export const APP_NAMES: Record<string, string> = {
  gmail: "Gmail",
  google_calendar: "Google Calendar",
  google_drive: "Google Drive",
  google_sheets: "Google Sheets",
  google_docs: "Google Docs",
  outlook_mail: "Outlook mail",
  outlook_calendar: "Outlook calendar",
  onedrive: "OneDrive",
  microsoft_teams: "Microsoft Teams",
  github: "GitHub",
  gitlab: "GitLab",
  vercel: "Vercel",
  sentry: "Sentry",
  cloudflare: "Cloudflare",
  slack: "Slack",
  discord: "Discord",
  notion: "Notion",
  linear: "Linear",
  jira: "Jira",
  asana: "Asana",
  todoist: "Todoist",
  clickup: "ClickUp",
  airtable: "Airtable",
  hubspot: "HubSpot",
  intercom: "Intercom",
  zendesk: "Zendesk",
  calendly: "Calendly",
  stripe: "Stripe",
  shopify: "Shopify",
  mailchimp: "Mailchimp",
  resend: "Resend",
  twilio: "Twilio",
};

/** Render @mentions in bold. */
export function withMentions(text: string): ReactNode[] {
  const parts = text.split(/((?:^|(?<=[^\p{L}\p{N}_@]))@(?:[a-z][a-z0-9_-]{1,30}(?!\p{Script=Latin})|\p{L}[\p{L}\p{M}\p{N}_-]{1,30}))/giu);
  return parts.map((p, i) => (i % 2 ? <span key={i} className="mention">{p}</span> : p));
}

/** Format a per-call catalog price in EUR as plain English (e.g. 0.01 -> "1 cent"). */
export function formatCallPrice(eur: number): string {
  if (!Number.isFinite(eur) || eur <= 0) return "0 cents";
  const cents = eur * 100;
  if (eur < 1 && cents >= 1 && Math.abs(cents - Math.round(cents)) < 1e-6) {
    const n = Math.round(cents);
    return n === 1 ? "1 cent" : `${n} cents`;
  }
  if (eur < 0.01) return `€${eur.toFixed(3)}`;
  return `€${eur.toFixed(2)}`;
}

/** Format a EUR total for Settings > App catalog and Credits. */
export function formatEur(eur: number): string {
  if (!Number.isFinite(eur) || eur <= 0) return "€0.00";
  if (eur < 0.01) return `€${eur.toFixed(3)}`;
  return `€${eur.toFixed(2)}`;
}
