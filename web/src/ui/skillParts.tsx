// SPDX-License-Identifier: AGPL-3.0-only
// Skills outside the Skills page: the "/" picker in the message box, the label on a message, the quiet
// "Used skill" mark, and the card on which a person accepts a skill that an agent wrote.
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as RKE, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import { api, type Agent, type Approval } from "../api.ts";
import { useBus, useStore } from "../store.tsx";
import { diffLines } from "./diff.ts";
import { Icon, Modal, hhmm } from "./ui.tsx";
import "../skills.css";

export interface SkillFile {
  path: string;
  content: string;
}
export interface SkillText {
  title: string;
  description: string;
  body: string;
  files: SkillFile[];
}
type By = { type: "user" | "agent"; id: string; name: string };
export interface SkillSummary {
  id: string;
  name: string;
  title: string;
  description: string;
  source: "written" | "agent" | "ready" | "imported";
  sourceUrl: string;
  enabled: boolean;
  access: "all" | "chosen";
  agentIds: string[];
  version: number;
  createdBy: By;
  updatedBy: By;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
  lastUsedBy: { id: string; name: string } | null;
  fileCount: number;
  hasScripts: boolean;
}
export interface Skill extends SkillSummary, SkillText {
  scripts: string[];
}
interface SkillDraft extends SkillText {
  name: string;
  reason: string;
  skillId?: string;
  before?: SkillText;
}

export const mayUse = (s: SkillSummary, agentId: string) => s.enabled && (s.access === "all" || s.agentIds.includes(agentId));
export const isScript = (f: SkillFile) => /\.(sh|bash|zsh|fish|py|js|mjs|cjs|ts|rb|pl|php|ps1|bat|cmd|command|lua|r|applescript)$/i.test(f.path) || f.content.startsWith("#!");

/** Characters nobody can see, or that turn the reading direction around. They can hide an instruction. */
const INVISIBLE = /[\u00AD\u200B\u200C\u200E\u200F\u2028-\u202E\u2060-\u2069\uFEFF]|[\u{E0000}-\u{E007F}]/u;
export const hasInvisible = (s: SkillText) => [s.title, s.description, s.body, ...s.files.flatMap((f) => [f.path, f.content])].some((t) => INVISIBLE.test(t));

// ================================================================ marks in the chat

export function SkillLabel({ skill }: { skill: { id: string; title: string } }) {
  const { go } = useStore();
  const to = `/skills/${skill.id}`;
  return (
    <a
      className="sk-label sk-in-msg"
      href={to}
      onClick={(e) => {
        e.preventDefault();
        go(to);
      }}
    >
      <Icon n="book" size="sm" />
      {skill.title}
    </a>
  );
}

/** The message without the "/refund-replies" that the label already shows. */
export const withoutCommand = (body: string) => body.replace(/^(\s*(?:@[a-z0-9_-]+[,:]?\s+)?)\/[a-z0-9-]+\s*/i, "$1").trim();

function SkillLink({ skill }: { skill: { id: string; title: string } }) {
  const { go } = useStore();
  const to = `/skills/${skill.id}`;
  return (
    <a
      className="sk-used-link"
      href={to}
      onClick={(e) => {
        e.preventDefault();
        go(to);
      }}
    >
      {skill.title}
    </a>
  );
}

export function UsedSkills({ skills }: { skills: { id: string; title: string }[] }) {
  if (!skills.length) return null;
  return (
    <span className="sk-used">
      <Icon n="book" size="sm" />
      <span>
        Used {skills.length === 1 ? "skill" : "skills"}:{" "}
        {skills.map((s, i) => (
          <span key={s.id}>
            {i > 0 && ", "}
            <SkillLink skill={s} />
          </span>
        ))}
      </span>
    </span>
  );
}

export function UsedSkillLine({ skill }: { skill: { id: string; title: string } }) {
  return (
    <>
      <span className="tp">⏺ </span>
      <span className="tw">
        Used skill: <SkillLink skill={skill} />
      </span>
    </>
  );
}

// ================================================================ the "/" picker

let cached: SkillSummary[] | null = null;
/** The skills list, loaded when it is first needed and kept fresh. */
function useSkills(wanted: boolean): SkillSummary[] | null {
  const [list, setList] = useState(cached);
  const load = () =>
    api
      .get<{ skills: SkillSummary[] }>("/api/skills")
      .then((r) => setList((cached = r.skills)))
      .catch(() => {});
  useEffect(() => {
    if (wanted) void load();
  }, [wanted]);
  useBus((e) => {
    if (e.type !== "skill" && e.type !== "hello") return;
    cached = null;
    if (wanted) void load();
  });
  return list;
}

const SLASH = /^(\s*(?:@[a-z0-9_-]+[,:]?\s+)?)\/([a-z0-9-]*)$/i;

export function useSkillPicker({ agents, text, setText, ta }: { agents: Agent[]; text: string; setText: (t: string) => void; ta: RefObject<HTMLTextAreaElement | null> }) {
  const { go } = useStore();
  const [q, setQ] = useState<string | null>(null);
  const [sel, setSel] = useState(0);
  const boxId = useId();
  const box = useRef<HTMLDivElement>(null);
  const list = useSkills(q !== null);
  const usable = useMemo(() => (list ?? []).filter((s) => agents.some((a) => mayUse(s, a.id))), [list, agents]);
  const hits = useMemo(() => {
    if (q === null) return [];
    const low = q.toLowerCase();
    const rank = (s: SkillSummary) => (s.name.startsWith(low) ? 0 : `${s.name} ${s.title}`.toLowerCase().includes(low.replace(/-/g, " ").trim()) || s.name.includes(low) ? 1 : 2);
    return usable
      .map((s) => ({ s, r: rank(s) }))
      .filter((x) => x.r < 2)
      .sort((a, b) => a.r - b.r)
      .map((x) => x.s);
  }, [usable, q]);
  useEffect(() => {
    box.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [sel, hits]);

  /** Text and caret in one step: a later caret would jump back into what a fast typist wrote meanwhile. */
  const write = (value: string, caret: number) => {
    flushSync(() => setText(value));
    ta.current?.focus();
    ta.current?.setSelectionRange(caret, caret);
  };
  const pick = (s: SkillSummary) => {
    const caret = ta.current?.selectionStart ?? text.length;
    const before = SLASH.exec(text.slice(0, caret))?.[1] ?? "";
    const start = `${before}/${s.name} `;
    // the rest of a half-typed name goes too
    write(start + text.slice(caret).replace(/^[a-z0-9-]*\s?/i, ""), start.length);
    setQ(null);
  };
  const open = () => {
    const before = /^\s*(?:@[a-z0-9_-]+[,:]?\s+)?/i.exec(text)![0];
    const rest = text.slice(before.length);
    write(rest.startsWith("/") ? text : `${before}/${rest && ` ${rest}`}`, before.length + 1);
    setQ("");
    setSel(0);
  };
  const detect = (value: string, caret: number) => {
    const m = SLASH.exec(value.slice(0, caret));
    setQ(m ? m[2] : null);
    setSel(0);
  };
  /** True when the picker used the key. */
  const onKey = (e: RKE<HTMLTextAreaElement>): boolean => {
    if (q === null || e.nativeEvent.isComposing) return false;
    if (e.key === "Escape") setQ(null);
    else if (!hits.length) return false;
    else if (e.key === "ArrowDown") setSel((i) => (i + 1) % hits.length);
    else if (e.key === "ArrowUp") setSel((i) => (i - 1 + hits.length) % hits.length);
    else if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") pick(hits[Math.min(sel, hits.length - 1)]);
    else return false;
    e.preventDefault();
    return true;
  };

  let popover: ReactNode = null;
  if (q !== null && list)
    popover = (
      <div className="sk-pop" ref={box}>
        <div className="sk-pop-h">Skills</div>
        {hits.length > 0 ? (
          <div role="listbox" id={boxId} aria-label="Skills">
            {hits.map((s, i) => (
              <div
                key={s.id}
                id={`${boxId}-${i}`}
                role="option"
                aria-selected={i === sel}
                className={"sk-opt" + (i === sel ? " on" : "")}
                onMouseDown={(e) => {
                  e.preventDefault(); // the message box keeps the focus
                  pick(s);
                }}
              >
                <span className="sk-opt-t">
                  <b>{s.title}</b>
                  <span>/{s.name}</span>
                </span>
                <span className="sk-opt-d">{s.description}</span>
              </div>
            ))}
          </div>
        ) : (
          <div className="sk-pop-none" role="status">
            {usable.length ? "No skill with that name. Your text is sent as it is." : "There are no skills here yet."}{" "}
            {!usable.length && (
              <button type="button" className="linkish" onMouseDown={(e) => e.preventDefault()} onClick={() => go("/skills")}>
                Open Skills
              </button>
            )}
          </div>
        )}
      </div>
    );
  const expanded = !!popover && hits.length > 0;
  const aria = { "aria-expanded": expanded || undefined, "aria-controls": expanded ? boxId : undefined, "aria-activedescendant": expanded ? `${boxId}-${sel}` : undefined };
  return { popover, detect, onKey, open, close: () => setQ(null), aria };
}

// ================================================================ showing a skill's text

/** Files with their full text one click away. Scripts are named as such. */
export function SkillFiles({ files, before }: { files: SkillFile[]; before?: SkillFile[] }) {
  if (!files.length && !before?.length) return null;
  const gone = (before ?? []).filter((b) => !files.some((f) => f.path === b.path));
  return (
    <div className="sk-files">
      {files.map((f) => {
        const old = before?.find((b) => b.path === f.path);
        const state = !before ? "" : !old ? "New" : old.content !== f.content ? "Changed" : "";
        return (
          <details key={f.path} className="sk-file">
            <summary>
              <Icon n={isScript(f) ? "terminal" : "file"} size="sm" />
              <span className="sk-file-name">{f.path}</span>
              {isScript(f) && <span className="sk-tag warn">Script</span>}
              {state && <span className="sk-tag">{state}</span>}
            </summary>
            {state === "Changed" ? <SkillDiff from={old!.content} to={f.content} /> : <pre className="sk-raw">{f.content}</pre>}
          </details>
        );
      })}
      {gone.map((f) => (
        <div key={f.path} className="sk-file sk-file-gone">
          <Icon n="trash" size="sm" />
          <span className="sk-file-name">{f.path}</span>
          <span className="sk-tag">Removed</span>
        </div>
      ))}
    </div>
  );
}

/** What changes, line by line. Long equal parts are folded. */
export function SkillDiff({ from, to }: { from: string; to: string }) {
  const lines = useMemo(() => diffLines(from, to), [from, to]);
  const near = (i: number) => lines.slice(Math.max(0, i - 2), i + 3).some((l) => l.type !== "same");
  const out: ReactNode[] = [];
  let folded = false;
  lines.forEach((l, i) => {
    if (!near(i)) {
      if (!folded) out.push(<div key={i} className="diff-line diff-same sk-fold">…</div>);
      folded = true;
      return;
    }
    folded = false;
    out.push(
      <div key={i} className={`diff-line diff-${l.type}`}>
        <span className="diff-mark" aria-hidden="true">{l.type === "add" ? "+" : l.type === "del" ? "-" : " "}</span>
        <span>
          {l.type !== "same" && <span className="sr-only">{l.type === "add" ? "Added: " : "Removed: "}</span>}
          {l.text || " "}
        </span>
      </div>,
    );
  });
  return <div className="diff-box sk-diff">{out}</div>;
}

/** The text exactly as it is stored: nothing is formatted away, so nothing can hide from the reader. */
export function SkillPlain({ s, before }: { s: SkillText; before?: SkillText }) {
  return (
    <>
      {hasInvisible(s) && <InvisibleNote />}
      <div className="sk-part">When to use it</div>
      {before && before.description !== s.description ? <SkillDiff from={before.description} to={s.description} /> : <div>{s.description}</div>}
      {before && before.title !== s.title && (
        <>
          <div className="sk-part">Name</div>
          <SkillDiff from={before.title} to={s.title} />
        </>
      )}
      <div className="sk-part">Steps</div>
      {before ? before.body === s.body ? <div className="muted">No change</div> : <SkillDiff from={before.body} to={s.body} /> : <div className="sk-plain">{s.body}</div>}
      {(s.files.length > 0 || !!before?.files.length) && (
        <>
          <div className="sk-part">Files</div>
          <SkillFiles files={s.files} before={before?.files} />
        </>
      )}
    </>
  );
}
export const InvisibleNote = () => (
  <div className="sk-warn" role="note">
    <Icon n="alert" size="sm" />
    <span>This text has characters that you cannot see. They can hide an instruction. Only go on if you know why they are there.</span>
  </div>
);

// ================================================================ writing

export interface SkillForm extends SkillText {
  name: string;
}
const MAX_FILE_BYTES = 100 * 1024;

export const slugOf = (t: string) =>
  t
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[\u0300-\u036f'’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 48)
    .replace(/^-+|-+$/g, "");

/** The one form for a skill: new, edit, and "Edit first" on a card. */
export function SkillFields({ value, onChange, isNew, rows = 14 }: { value: SkillForm; onChange: (v: SkillForm) => void; isNew?: boolean; rows?: number }) {
  const { toast } = useStore();
  const id = useId();
  const pick = useRef<HTMLInputElement>(null);
  const set = (p: Partial<SkillForm>) => onChange({ ...value, ...p });
  const addFiles = async (list: File[]) => {
    const files = [...value.files];
    for (const f of list) {
      if (f.size > MAX_FILE_BYTES) {
        toast(`${f.name} is too large. A file can be up to 100 kB.`, true);
        continue;
      }
      let content: string;
      try {
        content = new TextDecoder("utf-8", { fatal: true }).decode(await f.arrayBuffer());
      } catch {
        toast(`${f.name} is not a text file.`, true);
        continue;
      }
      const i = files.findIndex((x) => x.path === f.name);
      if (i >= 0) files[i] = { path: f.name, content };
      else files.push({ path: f.name, content });
    }
    set({ files });
  };
  return (
    <div className="form sk-form">
      <div>
        <label className="label" htmlFor={`${id}-t`}>
          Name
        </label>
        <input
          id={`${id}-t`}
          className="input"
          value={value.title}
          maxLength={80}
          autoFocus
          placeholder="Refund replies"
          onChange={(e) => set({ title: e.target.value, ...(isNew && value.name === slugOf(value.title) ? { name: slugOf(e.target.value) } : {}) })}
        />
      </div>
      <div>
        <label className="label" htmlFor={`${id}-n`}>
          Short name in the chat
        </label>
        <div className="sk-name-in">
          <span aria-hidden="true">/</span>
          <input id={`${id}-n`} className="input" value={value.name} maxLength={48} spellCheck={false} autoCapitalize="off" placeholder="refund-replies" onChange={(e) => set({ name: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, "-") })} />
        </div>
      </div>
      <div>
        <label className="label" htmlFor={`${id}-d`}>
          When to use it
        </label>
        <textarea
          id={`${id}-d`}
          className="input"
          rows={2}
          maxLength={1024}
          value={value.description}
          placeholder="Use when a customer asks for their money back."
          onChange={(e) => set({ description: e.target.value })}
        />
        <div className="hint">Agents choose a skill by this text, so say it in the words people use.</div>
      </div>
      <div>
        <label className="label" htmlFor={`${id}-b`}>
          Steps
        </label>
        <textarea
          id={`${id}-b`}
          className="input sk-steps"
          rows={rows}
          maxLength={60_000}
          value={value.body}
          placeholder={"1. Find the order.\n2. Check our refund rule.\n3. Ask a person before you promise money."}
          onChange={(e) => set({ body: e.target.value })}
        />
        <div className="hint">Say what to do, what to check and when to ask a person. One short example helps a lot. Do not put passwords here.</div>
      </div>
      <div>
        <div className="label">Files</div>
        {value.files.length > 0 && (
          <div className="sk-files sk-files-edit">
            {value.files.map((f) => (
              <div key={f.path} className="sk-file sk-file-edit">
                <Icon n={isScript(f) ? "terminal" : "file"} size="sm" />
                <span className="sk-file-name">{f.path}</span>
                {isScript(f) && <span className="sk-tag warn">Script</span>}
                <button type="button" className="btn icon ghost sm" aria-label={`Remove ${f.path}`} title="Remove" onClick={() => set({ files: value.files.filter((x) => x.path !== f.path) })}>
                  <Icon n="x" size="sm" />
                </button>
              </div>
            ))}
          </div>
        )}
        <input
          ref={pick}
          type="file"
          multiple
          hidden
          aria-label="Choose text files"
          onChange={(e) => {
            const list = Array.from(e.target.files ?? []);
            e.target.value = "";
            void addFiles(list);
          }}
        />
        <button type="button" className="btn sm soft" onClick={() => pick.current?.click()}>
          <Icon n="clip" size="sm" />
          Add a text file
        </button>
        <div className="hint">Not needed for most skills. A template or a small script, for example.</div>
      </div>
    </div>
  );
}
export const formReady = (f: SkillForm) => !!(f.title.trim() && f.name.trim() && f.description.trim() && f.body.trim());

// ================================================================ the card

export function SkillCard({ ap, open }: { ap: Approval; open?: boolean }) {
  const { isBuilder, user, agent, go, fail, toast } = useStore();
  const d = ap.detail.skill as SkillDraft;
  const saved = ap.detail.savedSkill as { id: string; title: string } | undefined;
  const [busy, setBusy] = useState(false);
  const [all, setAll] = useState(!!open);
  const [form, setForm] = useState<SkillForm | null>(null);
  const pending = ap.state === "pending";
  const change = !!d.skillId;
  const name = agent(ap.agentId)?.name ?? "The agent";
  const long = d.body.length > 500 || d.body.split("\n").length > 9 || d.files.length > 0 || change;
  const act = async (decision: "allow_once" | "deny", skill?: SkillForm) => {
    setBusy(true);
    try {
      await api.post(`/api/approvals/${ap.id}/decide`, { decision, ...(skill ? { skill } : {}) });
      setForm(null);
      toast(decision === "deny" ? `Not saved. ${name} was told.` : "Skill saved");
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  const who = ap.decidedBy && ap.decidedBy !== "system" ? user(ap.decidedBy)?.name ?? "someone" : "";
  const result = ap.state === "approved" ? `Saved${who ? ` by ${who}` : ""}` : ap.state === "denied" ? `Not now${who ? `, said ${who}` : ""}` : ap.state === "expired" ? "No answer in time, so not saved" : "Cancelled";
  return (
    <div className={`card ap-card sk-card${pending ? " pending" : ""}`}>
      <div className="card-h">
        <Icon n="book" size="sm" style={{ color: pending ? "var(--waiting)" : "var(--ink-3)" }} />
        {ap.title}
      </div>
      <div className="card-b">
        {d.reason && <div className="sk-reason">{d.reason}</div>}
        {d.files.some(isScript) && <div className="sk-reason">Agents that use this skill can run its scripts: {d.files.filter(isScript).map((f) => f.path).join(", ")}</div>}
        <div className={"sk-text" + (long && !all ? " cut" : "")}>
          <SkillPlain s={d} before={d.before} />
        </div>
        {long && !open && (
          <button type="button" className="sk-more" aria-expanded={all} onClick={() => setAll((v) => !v)}>
            {all ? "Show less" : change ? "Show all changes" : "Show everything"}
          </button>
        )}
        <div className="ap-meta small muted">
          <span className="ap-meta-text">
            {pending ? `${change ? "Every agent with this skill works by the new text." : "All agents can use it."} ` : ""}
            Asked {hhmm(ap.createdAt)}
          </span>
        </div>
      </div>
      <div className="card-f sk-actions">
        {!pending ? (
          <>
            <span className={`status ${ap.state === "approved" ? "done" : ap.state === "denied" ? "blocked" : "sleeping"}`}>
              <Icon n={ap.state === "approved" ? "check" : "x"} />
              {result}
            </span>
            {saved && (
              <button type="button" className="btn sm soft" onClick={() => go(`/skills/${saved.id}`)}>
                Open skill
              </button>
            )}
          </>
        ) : (
          <>
            {isBuilder ? (
              <>
                <button type="button" className="btn primary sm" disabled={busy} onClick={() => act("allow_once")}>
                  Save
                </button>
                <button type="button" className="btn sm soft" disabled={busy} onClick={() => setForm({ name: d.name, title: d.title, description: d.description, body: d.body, files: d.files })}>
                  Edit first
                </button>
              </>
            ) : (
              <span className="small sk-need">A builder or an admin has to save this.</span>
            )}
            <button type="button" className="btn sm ghost sk-later" disabled={busy} onClick={() => act("deny")}>
              Not now
            </button>
          </>
        )}
      </div>
      {form && (
        <Modal
          title={change ? "Edit the change" : "Edit the skill"}
          sub={`${name} wrote this. Change what you want, then save.`}
          width={720}
          onClose={() => setForm(null)}
          footer={
            <>
              <button type="button" className="btn ghost" style={{ marginLeft: "auto" }} onClick={() => setForm(null)}>
                Cancel
              </button>
              <button type="button" className="btn primary" disabled={busy || !formReady(form)} onClick={() => act("allow_once", form)}>
                Save skill
              </button>
            </>
          }
        >
          <SkillFields value={form} onChange={setForm} isNew={!change} rows={12} />
        </Modal>
      )}
    </div>
  );
}
