// SPDX-License-Identifier: AGPL-3.0-only
// Skills: the team's know-how for one kind of task. The list, ready-made ones, reading, writing, history and import.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, ApiError, type Agent } from "../api.ts";
import { useBus, usePhone, useStore } from "../store.tsx";
import { AgentAv, Empty, Filters, Icon, Modal, Toggle, ago, shortWhen } from "../ui/ui.tsx";
import { Markdown } from "../ui/Markdown.tsx";
import {
  InvisibleNote,
  SkillFields,
  SkillFiles,
  SkillPlain,
  formReady,
  hasInvisible,
  mayUse,
  type Skill,
  type SkillFile,
  type SkillForm,
  type SkillSummary,
  type SkillText,
} from "../ui/skillParts.tsx";

interface Ready {
  name: string;
  title: string;
  short: string;
  by: string;
  installs: string;
  license: string;
  url: string;
  first: boolean;
  skillId: string | null;
}
interface PreviewSkill extends SkillText {
  name: string;
  scripts: string[];
  skipped: string[];
  problem: string;
}
interface Preview {
  id: string;
  sourceUrl: string;
  skills: PreviewSkill[];
  more: boolean;
}
interface VersionRow {
  n: number;
  title: string;
  author: { name: string };
  note: string;
  ts: number;
}

const ADMIN_TEXT = "A builder or an admin can change skills.";

export function SkillsScreen({ id, view, ready }: { id?: string; view: "" | "edit" | "history"; ready: boolean }) {
  if (id === "new") return <EditSkill />;
  if (id) return <OneSkill key={id} id={id} view={view} />;
  return <SkillList ready={ready} />;
}

// ================================================================ the list

function SkillList({ ready }: { ready: boolean }) {
  const { go, isBuilder, fail, toast } = useStore();
  const [q, setQ] = useState("");
  const [skills, setSkills] = useState<SkillSummary[] | null>(null);
  const [made, setMade] = useState<Ready[]>([]);
  const [importing, setImporting] = useState(false);
  const [reading, setReading] = useState<Ready | null>(null);
  const [readText, setReadText] = useState<{ name: string; body: string; files: { path: string }[] } | null>(null);
  const read = (r: Ready) => {
    setReading(r);
    api
      .get<{ skill: { name: string; body: string; files: { path: string }[] } }>(`/api/skills/ready/${r.name}`)
      .then((x) => setReadText(x.skill))
      .catch(fail);
  };
  const [busy, setBusy] = useState("");
  const query = q.trim();
  const load = useCallback(() => {
    api
      .get<{ skills: SkillSummary[] }>(`/api/skills?q=${encodeURIComponent(query)}`)
      .then((r) => setSkills(r.skills))
      .catch(fail);
    api
      .get<{ ready: Ready[] }>("/api/skills/ready")
      .then((r) => setMade(r.ready))
      .catch(fail);
  }, [query, fail]);
  useEffect(() => {
    const t = setTimeout(load, query ? 150 : 0);
    return () => clearTimeout(t);
  }, [load, query]);
  useBus((e) => {
    if (e.type === "skill" || e.type === "hello") load();
  });

  const add = async (names: string[]) => {
    setBusy(names[0]);
    try {
      const r = await api.post<{ skills: SkillSummary[] }>("/api/skills/ready", { names });
      setReading(null);
      load();
      toast(r.skills.length === 1 ? `Added: ${r.skills[0].title}` : "Skills added");
    } catch (e) {
      fail(e);
    } finally {
      setBusy("");
    }
  };
  const setOn = async (s: SkillSummary, enabled: boolean) => {
    setSkills((l) => l?.map((x) => (x.id === s.id ? { ...x, enabled } : x)) ?? null);
    try {
      await api.patch(`/api/skills/${s.id}`, { enabled });
    } catch (e) {
      fail(e);
      load();
    }
  };
  const readyCard = (r: Ready) => (
    <div key={r.name} className="sk-ready">
      <b>{r.title}</b>
      <p>{r.short}</p>
      <span className="sk-ready-by">
        {r.by} · {r.installs} installs
      </span>
      <div className="sk-ready-f">
        <button type="button" className="btn sm ghost" aria-label={`Read ${r.title}`} onClick={() => read(r)}>
          Read
        </button>
        {r.skillId ? (
          <button type="button" className="btn sm ghost" onClick={() => go(`/skills/${r.skillId}`)}>
            <Icon n="check" size="sm" />
            Added
          </button>
        ) : (
          isBuilder && (
            <button type="button" className="btn sm soft" aria-label={`Add ${r.title}`} disabled={!!busy} onClick={() => add([r.name])}>
              <Icon n="plus" size="sm" />
              Add
            </button>
          )
        )}
      </div>
    </div>
  );
  const low = query.toLowerCase();
  const shownReady = made.filter((r) => `${r.title} ${r.short} ${r.by}`.toLowerCase().includes(low));

  return (
    <div className="main solo">
      <div className="convo pane pg-list-pane">
        <div className="pg-list-wrap">
          <div className="row pg-list-head sk-head">
            <h2 className="h2">Skills</h2>
            {isBuilder && (
              <div className="sk-head-btns">
                <button type="button" className="btn sm" onClick={() => setImporting(true)}>
                  <Icon n="download" size="sm" />
                  Import
                </button>
                <button type="button" className="btn primary sm" onClick={() => go("/skills/new")}>
                  <Icon n="plus" size="sm" />
                  New skill
                </button>
              </div>
            )}
          </div>
          <p className="sk-intro">A skill tells your agents how you do one kind of task. Type / in a chat to use one.</p>
          <div className="pg-list-controls">
            <div className="search pg-search">
              <Icon n="search" size="sm" />
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search skills" aria-label="Search skills" />
              {q && (
                <button type="button" className="pg-clear-btn" aria-label="Clear search" onClick={() => setQ("")}>
                  <Icon n="x" size="sm" />
                </button>
              )}
            </div>
            <Filters
              value={ready ? "ready" : "yours"}
              onChange={(v) => go(v === "ready" ? "/skills?tab=ready" : "/skills")}
              style={{ padding: 0 }}
              options={[
                ["yours", "Your skills"],
                ["ready", "Ready-made"],
              ]}
            />
          </div>

          {ready ? (
            shownReady.length ? (
              <>
                <p className="sk-ready-note">Much-used public skills with an open licence. We keep a checked copy, so nobody can change them later.</p>
                <div className="sk-ready-grid">{shownReady.map(readyCard)}</div>
              </>
            ) : (
              made.length > 0 && <NoMatch />
            )
          ) : !skills ? null : skills.length === 0 ? (
            query ? (
              <NoMatch />
            ) : (
              <div className="sk-first">
                <h3>Teach your agents how you work</h3>
                <p>
                  {isBuilder
                    ? "Add one of these to start, or finish a task with an agent and say: save that as a skill."
                    : `There are no skills yet. ${ADMIN_TEXT} These are three to ask for.`}
                </p>
                <div className="sk-ready-grid three">{made.filter((r) => r.first).map(readyCard)}</div>
                <div className="sk-first-f">
                  <button type="button" className="btn ghost sm" onClick={() => go("/skills?tab=ready")}>
                    See all ready-made skills
                  </button>
                </div>
              </div>
            )
          ) : (
            <div className="pg-cards">
              {skills.map((s) => (
                <SkillRow key={s.id} s={s} onToggle={isBuilder ? (v) => setOn(s, v) : undefined} />
              ))}
            </div>
          )}
        </div>
      </div>
      {importing && (
        <ImportSkills
          onClose={() => setImporting(false)}
          onDone={(list) => {
            setImporting(false);
            toast(list.length === 1 ? `Added: ${list[0].title}` : "Skills added");
            if (list.length === 1) go(`/skills/${list[0].id}`);
            else if (ready) go("/skills");
          }}
        />
      )}
      {reading && (
        <Modal
          title={reading.title}
          sub={reading.short}
          width={720}
          onClose={() => setReading(null)}
          footer={
            <>
              <button type="button" className="btn ghost" style={{ marginLeft: "auto" }} onClick={() => setReading(null)}>
                Close
              </button>
              {isBuilder && !reading.skillId && (
                <button type="button" className="btn primary" disabled={!!busy} onClick={() => add([reading.name])}>
                  Add skill
                </button>
              )}
            </>
          }
        >
          <div className="pg-doc-body">
            {readText?.name === reading.name && (
              <>
                <Markdown text={readText.body} />
                {readText.files.length > 0 && <p className="small muted">Comes with: {readText.files.map((f) => f.path).join(", ")}</p>}
              </>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}

const NoMatch = () => (
  <div className="pg-empty-wrap">
    <Empty icon="book">No skill matches.</Empty>
  </div>
);

const usedText = (s: SkillSummary) => (s.lastUsedAt ? `Used ${ago(s.lastUsedAt)}${s.lastUsedBy ? ` by ${s.lastUsedBy.name}` : ""}` : "Not used yet");

function Marks({ s }: { s: SkillSummary }) {
  return (
    <>
      {!s.enabled && <span className="sk-tag">Off</span>}
      {s.hasScripts && <span className="sk-tag warn">Has scripts</span>}
      {s.source === "imported" && <span className="sk-tag">Imported</span>}
    </>
  );
}

function SkillRow({ s, onToggle }: { s: SkillSummary; onToggle?: (v: boolean) => void }) {
  const { go, agent } = useStore();
  const who = s.agentIds.map((a) => agent(a)).filter(Boolean) as Agent[];
  return (
    <div className={"pg-row sk-row" + (s.enabled ? "" : " off")}>
      <button type="button" className="sk-row-main" onClick={() => go(`/skills/${s.id}`)}>
        <span className="pg-row-title-line">
          <b className="pg-row-title">{s.title}</b>
          <span className="sk-slash">/{s.name}</span>
          <Marks s={s} />
        </span>
        <span className="sk-row-desc">{s.description}</span>
        <span className="pg-row-meta">
          <span>{usedText(s)}</span>
          <span>{s.access === "all" ? "All agents" : who.length ? `Only ${who.map((a) => a.name).join(", ")}` : "No agent"}</span>
        </span>
      </button>
      {onToggle && <Toggle on={s.enabled} onChange={onToggle} label={`${s.title} is on`} />}
    </div>
  );
}

// ================================================================ one skill

function OneSkill({ id, view }: { id: string; view: "" | "edit" | "history" }) {
  const { go, fail, isBuilder } = useStore();
  const [s, setS] = useState<Skill | null>(null);
  const [gone, setGone] = useState(false);
  const load = useCallback(() => {
    api
      .get<{ skill: Skill }>(`/api/skills/${encodeURIComponent(id)}`)
      .then((r) => setS(r.skill))
      .catch((e) => (e instanceof ApiError && e.status === 404 ? setGone(true) : fail(e)));
  }, [id, fail]);
  useEffect(load, [load]);
  useBus((e) => {
    if ((e.type === "skill" && e.skillId === id) || e.type === "hello") load();
  });
  if (gone)
    return (
      <div className="main solo">
        <div className="convo pane pg-list-pane">
          <div className="big-empty" style={{ height: "100%" }}>
            <Empty icon="book">
              <div>This skill was deleted.</div>
              <button type="button" className="btn sm" style={{ marginTop: 12 }} onClick={() => go("/skills")}>
                All skills
              </button>
            </Empty>
          </div>
        </div>
      </div>
    );
  if (!s) return <div className="main solo" />;
  if (view === "edit" && isBuilder) return <EditSkill s={s} />;
  if (view === "history") return <History s={s} />;
  return <ReadSkill s={s} onChange={setS} />;
}

/** A small menu under a button. Closes on Escape and on a click outside. */
function Menu({ label, className, button, children }: { label: string; className: string; button: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => !wrap.current?.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => {
      const items = [...(wrap.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
      if (e.key === "Escape") {
        setOpen(false);
        wrap.current?.querySelector("button")?.focus();
      } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && items.length) {
        e.preventDefault();
        const i = items.indexOf(document.activeElement as HTMLElement);
        items[(i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length].focus();
      }
    };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    wrap.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  }, [open]);
  return (
    <div className="pg-menu-wrap" ref={wrap}>
      <button type="button" className={className} aria-label={label} title={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {button}
      </button>
      {open && (
        <div className="pg-dropdown pg-dropdown-right" role="menu" aria-label={label} onClick={() => setOpen(false)}>
          {children}
        </div>
      )}
    </div>
  );
}

function ReadSkill({ s, onChange }: { s: Skill; onChange: (s: Skill) => void }) {
  const { go, agents, agent, isBuilder, drafts, setDraft, fail, toast } = useStore();
  const phone = usePhone();
  const [choosing, setChoosing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false);
  const usable = agents.filter((a) => mayUse(s, a.id));
  const who = s.agentIds.map((a) => agent(a)).filter(Boolean) as Agent[];

  const patch = async (p: Record<string, unknown>) => {
    try {
      onChange((await api.patch<{ skill: Skill }>(`/api/skills/${s.id}`, p)).skill);
      return true;
    } catch (e) {
      fail(e);
      return false;
    }
  };
  /** A chat with the agent, with the command already in the message box. What was typed there before stays. */
  const tryWith = async (a: Agent) => {
    setBusy(true);
    try {
      const { chat } = await api.post<{ chat: { id: string } }>("/api/chats", { dmAgent: a.id });
      const old = drafts[chat.id] ?? "";
      setDraft(chat.id, `/${s.name} ${old.startsWith("/") ? "" : old}`);
      go(`/chats/${chat.id}`);
    } catch (e) {
      fail(e);
      setBusy(false);
    }
  };
  const remove = async () => {
    setBusy(true);
    try {
      await api.del(`/api/skills/${s.id}`);
      toast("Skill deleted");
      go("/skills", true);
    } catch (e) {
      fail(e);
      setBusy(false);
    }
  };
  // Markdown leaves out HTML and comments, but an agent reads them. Say so.
  const notShown = /<!--|<\/?[a-z][^>]*>/i.test(s.body.replace(/```[\s\S]*?```|`[^`\n]*`/g, ""));

  const tryButton =
    usable.length === 1 ? (
      <button type="button" className="btn primary sm" disabled={busy} onClick={() => tryWith(usable[0])}>
        <Icon n="play" size="sm" />
        Try it
      </button>
    ) : usable.length > 1 ? (
      <Menu
        label="Try it"
        className="btn primary sm"
        button={
          <>
            <Icon n="play" size="sm" />
            Try it
          </>
        }
      >
        {usable.map((a) => (
          <button key={a.id} type="button" role="menuitem" className="row-menu-item" disabled={busy} onClick={() => tryWith(a)}>
            <AgentAv a={a} size={24} dot={false} />
            With {a.name}
          </button>
        ))}
      </Menu>
    ) : null;

  return (
    <div className="main solo">
      <div className="convo pane pg-view-pane">
        <div className="pg-toolbar sk-toolbar">
          <div className="pg-toolbar-left">
            {!phone && (
              <button type="button" className="btn sm ghost" onClick={() => go("/skills")}>
                <Icon n="left" size="sm" />
                Skills
              </button>
            )}
          </div>
          <div className="pg-toolbar-actions">
            <button type="button" className="btn sm ghost" onClick={() => go(`/skills/${s.id}?history=1`)}>
              <Icon n="clock" size="sm" />
              History
            </button>
            {isBuilder && (
              <button type="button" className="btn sm ghost" onClick={() => go(`/skills/${s.id}?edit=1`)}>
                <Icon n="edit" size="sm" />
                Edit
              </button>
            )}
            {tryButton}
            <Menu label="More" className="btn sm icon ghost" button={<Icon n="more" size="sm" />}>
              <a role="menuitem" className="row-menu-item" href={`/api/skills/${s.id}/export`} download>
                <Icon n="download" size="sm" />
                {s.files.length ? "Export as .zip" : "Export as .md"}
              </a>
              {isBuilder && (
                <button type="button" role="menuitem" className="row-menu-item" onClick={() => setDeleting(true)}>
                  <Icon n="trash" size="sm" />
                  Delete
                </button>
              )}
            </Menu>
          </div>
        </div>
        <div className="pg-doc-scroll">
          <article className="pg-article sk-article">
            <h1 className="pg-doc-title">{s.title}</h1>
            <div className="pg-doc-meta sk-meta">
              <span className="sk-slash">/{s.name}</span>
              <Marks s={s} />
              <span>
                {s.version === 1 ? (s.createdBy.type === "agent" ? "Written" : s.source === "written" ? "Written" : "Added") : "Changed"} by {s.updatedBy.name} {ago(s.updatedAt)}
              </span>
              <span>{usedText(s)}</span>
            </div>
            {s.source === "imported" && (
              <div className="sk-warn" role="note">
                <Icon n="alert" size="sm" />
                <span>
                  This skill came from outside
                  {/^https:\/\/github\.com\//.test(s.sourceUrl) && (
                    <>
                      {" "}
                      (
                      <a href={s.sourceUrl} target="_blank" rel="noopener noreferrer">
                        GitHub
                      </a>
                      )
                    </>
                  )}
                  . Read it before your agents work with it.
                </span>
              </div>
            )}
            <div className="sk-facts">
              <div className="sk-fact">
                <span className="sk-fact-l">When to use it</span>
                <span className="sk-fact-v">{s.description}</span>
              </div>
              <div className="sk-fact">
                <span className="sk-fact-l">Who may use it</span>
                <span className="sk-fact-v">
                  {s.access === "all" ? (
                    "All agents"
                  ) : (
                    <span className="sk-who">
                      {who.map((a) => (
                        <span key={a.id}>
                          <AgentAv a={a} size={22} dot={false} />
                          {a.name}
                        </span>
                      ))}
                      {!who.length && "No agent"}
                    </span>
                  )}
                </span>
                {isBuilder && (
                  <button type="button" className="btn sm ghost" aria-label="Change who may use it" onClick={() => setChoosing(true)}>
                    Change
                  </button>
                )}
              </div>
              <div className="sk-fact">
                <span className="sk-fact-l">On</span>
                <span className="sk-fact-v">{s.enabled ? "Agents find and use it" : "Agents do not see it"}</span>
                {isBuilder && <Toggle on={s.enabled} onChange={(v) => void patch({ enabled: v })} label="This skill is on" />}
              </div>
            </div>
            {hasInvisible(s) && <InvisibleNote />}
            {notShown && (
              <div className="sk-warn" role="note">
                <Icon n="alert" size="sm" />
                <span>The steps have HTML or comments that this page does not show, but agents read them. {isBuilder ? "Choose Edit to see everything." : ADMIN_TEXT}</span>
              </div>
            )}
            <div className="pg-doc-body">
              <Markdown text={s.body} />
            </div>
            {s.files.length > 0 && (
              <section aria-label="Files">
                <h2 className="sk-h">Files</h2>
                {s.hasScripts && <p className="sk-files-note">Agents that use this skill can run the scripts in their own workspace.</p>}
                <SkillFiles files={s.files} />
              </section>
            )}
          </article>
        </div>
      </div>
      {choosing && (
        <WhoMayUse
          s={s}
          onClose={() => setChoosing(false)}
          onSave={async (p) => {
            if (await patch(p)) setChoosing(false);
          }}
        />
      )}
      {deleting && (
        <Modal
          title={`Delete "${s.title}"?`}
          onClose={() => setDeleting(false)}
          width={440}
          footer={
            <>
              <button type="button" className="btn ghost" style={{ marginLeft: "auto" }} autoFocus onClick={() => setDeleting(false)}>
                Keep it
              </button>
              <button type="button" className="btn accent" disabled={busy} onClick={remove}>
                Delete skill
              </button>
            </>
          }
        >
          Agents stop using it at once, and its history goes too. To pause it, turn it off instead.
        </Modal>
      )}
    </div>
  );
}

function WhoMayUse({ s, onClose, onSave }: { s: Skill; onClose: () => void; onSave: (p: { access: "all" | "chosen"; agentIds: string[] }) => Promise<void> }) {
  const { agents } = useStore();
  const [access, setAccess] = useState(s.access);
  const [ids, setIds] = useState(() => s.agentIds.filter((a) => agents.some((x) => x.id === a)));
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      title="Who may use it"
      sub={s.title}
      width={440}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn ghost" style={{ marginLeft: "auto" }} onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy || (access === "chosen" && !ids.length)}
            onClick={async () => {
              setBusy(true);
              await onSave({ access, agentIds: access === "all" ? [] : ids });
              setBusy(false);
            }}
          >
            Save
          </button>
        </>
      }
    >
      <fieldset className="sk-choices">
        <legend className="sr-only">Who may use it</legend>
        <label className="check-row">
          <input type="radio" name="sk-access" checked={access === "all"} onChange={() => setAccess("all")} />
          All agents, also new ones
        </label>
        <label className="check-row">
          <input type="radio" name="sk-access" checked={access === "chosen"} onChange={() => setAccess("chosen")} />
          Only the agents I choose
        </label>
      </fieldset>
      {access === "chosen" && (
        <div className="sk-agents">
          {agents.map((a) => (
            <label key={a.id} className="check-row">
              <input type="checkbox" checked={ids.includes(a.id)} onChange={(e) => setIds((l) => (e.target.checked ? [...l, a.id] : l.filter((x) => x !== a.id)))} />
              <AgentAv a={a} size={28} dot={false} />
              <span>{a.name}</span>
              <span className="small muted">{a.roleTitle}</span>
            </label>
          ))}
        </div>
      )}
    </Modal>
  );
}

// ================================================================ writing

function EditSkill({ s }: { s?: Skill }) {
  const { go, fail, toast, isBuilder } = useStore();
  const phone = usePhone();
  // the version this text started from: a later one by someone else is not overwritten
  const [start] = useState<SkillForm>(() => (s ? { name: s.name, title: s.title, description: s.description, body: s.body, files: s.files } : { name: "", title: "", description: "", body: "", files: [] }));
  const [base] = useState(s?.version);
  const [form, setForm] = useState(start);
  const [busy, setBusy] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const dirty = JSON.stringify(form) !== JSON.stringify(start);
  const to = s ? `/skills/${s.id}` : "/skills";
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  const save = async () => {
    if (busy || !formReady(form)) return;
    setBusy(true);
    try {
      const r = s ? await api.patch<{ skill: Skill }>(`/api/skills/${s.id}`, { ...form, baseVersion: base }) : await api.post<{ skill: Skill }>("/api/skills", form);
      toast("Skill saved");
      go(`/skills/${r.skill.id}`, true);
    } catch (e) {
      fail(e);
      setBusy(false);
    }
  };
  if (!isBuilder)
    return (
      <div className="main solo">
        <div className="convo pane pg-list-pane">
          <div className="big-empty" style={{ height: "100%" }}>
            <Empty icon="book">{ADMIN_TEXT}</Empty>
          </div>
        </div>
      </div>
    );
  return (
    <div className="main solo">
      <div className="convo pane pg-view-pane">
        <div className="pg-toolbar sk-toolbar">
          <div className="pg-toolbar-left">{!phone && <b>{s ? "Edit skill" : "New skill"}</b>}</div>
          <div className="pg-toolbar-actions">
            {leaving ? (
              <>
                <span className="small">Leave without saving?</span>
                <button type="button" className="btn sm ghost" onClick={() => setLeaving(false)}>
                  Keep writing
                </button>
                <button type="button" className="btn sm" onClick={() => go(to)}>
                  Leave
                </button>
              </>
            ) : (
              <>
                <button type="button" className="btn sm ghost" onClick={() => (dirty ? setLeaving(true) : go(to))}>
                  Cancel
                </button>
                <button type="button" className="btn sm primary" disabled={busy || !dirty || !formReady(form)} onClick={save}>
                  Save skill
                </button>
              </>
            )}
          </div>
        </div>
        <div className="pg-doc-scroll">
          <div className="pg-article sk-article">
            {phone && <h1 className="pg-doc-title sk-form-title">{s ? "Edit skill" : "New skill"}</h1>}
            <SkillFields value={form} onChange={setForm} isNew={!s} rows={phone ? 12 : 18} />
          </div>
        </div>
      </div>
    </div>
  );
}

// ================================================================ history

function History({ s }: { s: Skill }) {
  const { go, fail, toast, isBuilder } = useStore();
  const phone = usePhone();
  const [rows, setRows] = useState<VersionRow[]>([]);
  const [picked, setPicked] = useState<number | null>(null);
  const [v, setV] = useState<(SkillText & VersionRow) | null>(null);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api
      .get<{ versions: VersionRow[] }>(`/api/skills/${s.id}/versions`)
      .then((r) => {
        setRows(r.versions);
        if (!phone) setPicked((p) => p ?? (r.versions[1] ?? r.versions[0])?.n ?? null);
      })
      .catch(fail);
  }, [s.id, s.version, phone, fail]);
  useEffect(() => {
    setAsking(false);
    setV(null);
    if (picked === null) return;
    let on = true;
    api
      .get<{ version: SkillText & VersionRow }>(`/api/skills/${s.id}/versions/${picked}`)
      .then((r) => on && setV(r.version))
      .catch(fail);
    return () => {
      on = false;
    };
  }, [s.id, picked, fail]);
  const restore = async () => {
    setBusy(true);
    try {
      await api.post(`/api/skills/${s.id}/restore`, { n: picked });
      toast(`Version ${picked} is back`);
      go(`/skills/${s.id}`, true);
    } catch (e) {
      fail(e);
      setBusy(false);
    }
  };
  const current = picked === s.version;
  return (
    <div className="main solo">
      <div className="convo pg-history-shell">
        <div className="pg-toolbar">
          <div className="pg-toolbar-left">
            {!phone && (
              <button type="button" className="btn sm ghost" onClick={() => go(`/skills/${s.id}`)}>
                <Icon n="left" size="sm" />
                Back to skill
              </button>
            )}
            <b className="ellip">History: {s.title}</b>
          </div>
        </div>
        <div className={"pg-hist-grid" + (phone ? " phone" : "")}>
          {(!phone || picked === null) && (
            <div className="pg-hist-list" role="listbox" aria-label="Versions">
              {rows.map((r) => (
                <button key={r.n} type="button" role="option" aria-selected={r.n === picked} className={"hist-item" + (r.n === picked ? " on" : "")} onClick={() => setPicked(r.n)}>
                  <span className="row" style={{ gap: 6 }}>
                    <span className="hist-when">Version {r.n}</span>
                    {r.n === s.version && <span className="sk-tag good">Now</span>}
                  </span>
                  <span className="small muted">
                    {r.author.name}, {shortWhen(r.ts)}
                  </span>
                  {r.note && <span className="pg-hist-note">{r.note}</span>}
                </button>
              ))}
            </div>
          )}
          {picked !== null && (
            <div className="pg-hist-detail">
              {phone && (
                <button type="button" className="btn sm ghost" style={{ alignSelf: "flex-start" }} onClick={() => setPicked(null)}>
                  <Icon n="left" size="sm" />
                  All versions
                </button>
              )}
              {v && (
                <>
                  <div className="row" style={{ gap: 10, flexWrap: "wrap" }}>
                    <div className="grow" style={{ minWidth: 0 }}>
                      <b>Version {v.n}</b>
                      <div className="small muted">{current ? "This is the text agents use now." : "What changes if you go back to this version."}</div>
                    </div>
                    {isBuilder && !current && !asking && (
                      <button type="button" className="btn primary sm" onClick={() => setAsking(true)}>
                        Restore this version
                      </button>
                    )}
                  </div>
                  {asking && (
                    <div className="hist-confirm" role="alert">
                      <div className="grow small">Restore version {v.n}? The text of now stays in the history.</div>
                      <div className="row" style={{ gap: 6 }}>
                        <button type="button" className="btn sm ghost" disabled={busy} onClick={() => setAsking(false)}>
                          Cancel
                        </button>
                        <button type="button" className="btn sm primary" autoFocus disabled={busy} onClick={restore}>
                          Restore
                        </button>
                      </div>
                    </div>
                  )}
                  <SkillPlain s={v} before={current ? undefined : s} />
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ================================================================ import

function ImportSkills({ onClose, onDone }: { onClose: () => void; onDone: (list: SkillSummary[]) => void }) {
  const { fail } = useStore();
  const [url, setUrl] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const [p, setP] = useState<Preview | null>(null);
  const [picks, setPicks] = useState<number[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const show = (preview: Preview) => {
    setP(preview);
    setPicks(preview.skills.length === 1 && !preview.skills[0].problem ? [0] : []);
  };
  const read = async (work: () => Promise<{ preview: Preview }>) => {
    setErr("");
    setBusy(true);
    try {
      show((await work()).preview);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const fromFile = (f: File) =>
    read(async () => {
      if (f.size > 5 * 1024 * 1024) throw new Error("This file is too large. The limit is 5 MB.");
      const res = await fetch(`/api/skills/import/preview?filename=${encodeURIComponent(f.name)}`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/octet-stream" }, body: f });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error ?? "Something went wrong");
      return data;
    });
  const add = async () => {
    setBusy(true);
    try {
      onDone((await api.post<{ skills: SkillSummary[] }>("/api/skills/import", { previewId: p!.id, picks })).skills);
    } catch (e) {
      fail(e);
      setBusy(false);
    }
  };
  const good = useMemo(() => (p?.skills ?? []).flatMap((s, i) => (s.problem ? [] : [i])), [p]);
  return (
    <Modal
      title="Import skills"
      sub={p ? "Read them before you add them" : "From a file or from GitHub"}
      width={p ? 760 : 520}
      onClose={onClose}
      footer={
        p ? (
          <>
            <button type="button" className="btn ghost" style={{ marginLeft: "auto" }} disabled={busy} onClick={() => (setP(null), setPicks([]))}>
              Back
            </button>
            <button type="button" className="btn primary" disabled={busy || !picks.length} onClick={add}>
              {picks.length > 1 ? "Add skills" : "Add skill"}
            </button>
          </>
        ) : (
          <>
            <button type="button" className="btn ghost" style={{ marginLeft: "auto" }} onClick={onClose}>
              Cancel
            </button>
            <button type="button" className="btn primary" disabled={busy || !url.trim()} onClick={() => read(() => api.post("/api/skills/import/preview", { url: url.trim() }))}>
              {busy ? "Reading" : "Show preview"}
            </button>
          </>
        )
      }
    >
      {p ? (
        <div className="sk-import">
          <div className="sk-warn" role="note">
            <Icon n="alert" size="sm" />
            <span>
              {p.sourceUrl ? "These skills come from the internet." : "This comes from a file."} We did not check it. A skill tells your agents what to do, so read all of it first and only add what you trust.
            </span>
          </div>
          {p.skills.length > 1 && good.length > 1 && (
            <label className="check-row">
              <input type="checkbox" checked={picks.length === good.length} onChange={(e) => setPicks(e.target.checked ? good : [])} />
              Choose all
            </label>
          )}
          {p.skills.map((s, i) => (
            <PreviewCard key={i} s={s} open={p.skills.length === 1} on={picks.includes(i)} onPick={(v) => setPicks((l) => (v ? [...l, i] : l.filter((x) => x !== i)))} />
          ))}
          {p.more && <div className="small muted">There are more skills here. Link to one folder to see the others.</div>}
        </div>
      ) : (
        <div className="form">
          <input
            ref={input}
            type="file"
            accept=".md,.markdown,.zip,.skill"
            hidden
            aria-label="Choose a skill file"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) void fromFile(f);
            }}
          />
          <button
            type="button"
            className={"dropzone" + (over ? " over" : "")}
            style={{ width: "100%" }}
            disabled={busy}
            onClick={() => input.current?.click()}
            onDragOver={(e) => {
              e.preventDefault();
              setOver(true);
            }}
            onDragLeave={() => setOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setOver(false);
              const f = e.dataTransfer.files?.[0];
              if (f) void fromFile(f);
            }}
          >
            <Icon n="file" size="lg" />
            <span>
              <b>Choose a SKILL.md or a .zip</b>
              <span className="small muted">Or drop it here</span>
            </span>
          </button>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (url.trim() && !busy) void read(() => api.post("/api/skills/import/preview", { url: url.trim() }));
            }}
          >
            <label className="label" htmlFor="sk-url">
              Or a public GitHub link
            </label>
            <input id="sk-url" className="input" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://github.com/name/skills" autoComplete="off" spellCheck={false} />
            <div className="hint">A repository, or one folder with a SKILL.md.</div>
          </form>
          {err && (
            <div className="err-msg" role="alert">
              {err}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

function PreviewCard({ s, on, open, onPick }: { s: PreviewSkill & { files: SkillFile[] }; on: boolean; open: boolean; onPick: (v: boolean) => void }) {
  return (
    <div className="sk-prev">
      <label className="check-row sk-prev-h">
        <input type="checkbox" checked={on} disabled={!!s.problem} onChange={(e) => onPick(e.target.checked)} />
        <b>{s.title || s.name || "No name"}</b>
        {s.name && <span className="sk-slash">/{s.name}</span>}
        {s.scripts.length > 0 && <span className="sk-tag warn">Has scripts</span>}
      </label>
      {s.problem && <div className="err-msg">{s.problem}</div>}
      {s.scripts.length > 0 && <div className="small">An agent that uses this skill can run these scripts in its own workspace: {s.scripts.join(", ")}</div>}
      <details open={open}>
        <summary className="sk-more">Read all of it</summary>
        <div className="sk-text">
          <SkillPlain s={s} />
          {s.skipped.length > 0 && (
            <>
              <div className="sk-part">Not added</div>
              <div className="small muted">{s.skipped.join(", ")}</div>
            </>
          )}
        </div>
      </details>
    </div>
  );
}
