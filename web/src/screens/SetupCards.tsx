// SPDX-License-Identifier: AGPL-3.0-only
// "Set up by asking": the cards an agent posts to connect an app, or to make or change an agent, and
// the sheets that open from them. The Apps screen in Settings uses the same one-tap parts.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, type ComposioCatalogDetail, type ConnectWay, type Message } from "../api.ts";
import { useStore } from "../store.tsx";
import { AgentAv, Icon, Modal } from "../ui/ui.tsx";
import { diffLines } from "../ui/diff.ts";
import { AppLogo, ConnectModal, PresetModal, type CatalogApp, type Connection } from "./Integrations.tsx";

export type CardScope = "chat" | "agent";
export interface CardLink {
  id: string;
  scope: CardScope;
}

/**
 * Start the sign-in for a one-tap way ("builtin_oauth" or "catalog"). The browser leaves the page, or,
 * for an app without a sign-in, the new connection comes back at once.
 */
export async function startSignIn(o: { way: ConnectWay; appId: string; identity?: "agent" | "user"; reconnectId?: string; card?: CardLink }): Promise<Connection | null> {
  const more = { ...(o.identity ? { identity: o.identity } : {}), ...(o.reconnectId ? { reconnectId: o.reconnectId } : {}), ...(o.card ? { card: o.card } : {}) };
  const r =
    o.way.way === "builtin_oauth"
      ? await api.post<{ url?: string; connection?: Connection }>("/api/connections/oauth/start", { app: o.appId, ...more })
      : await api.post<{ url?: string; connection?: Connection }>("/api/catalog/connect", { slug: o.way.slug, ...more });
  if (r.url) {
    location.href = r.url;
    return null;
  }
  return r.connection ?? null;
}

/** Settings, Apps: an app with both a one-tap sign-in and a token form. Sign-in first, token as the other way. */
export function OneTapModal({ app, busy, onSignIn, onToken, onClose }: { app: CatalogApp; busy: boolean; onSignIn: () => void; onToken?: () => void; onClose: () => void }) {
  return (
    <Modal
      title={`Connect ${app.name}`}
      sub={app.blurb}
      icon={<AppLogo app={app.id === "github" ? "github" : "http"} preset={app.id} />}
      onClose={onClose}
      width={460}
      footer={
        <>
          {onToken && (
            <button type="button" className="btn ghost" onClick={onToken}>
              Use a token instead
            </button>
          )}
          <button type="button" className="btn primary" style={{ marginLeft: "auto" }} disabled={busy} autoFocus onClick={onSignIn}>
            {busy ? "Opening…" : "Sign in"}
          </button>
        </>
      }
    >
      <p style={{ margin: 0 }}>Sign in to {app.name} and allow access. You come back here and choose which agents can use it.</p>
      {app.connect?.note && (
        <p className="muted" style={{ margin: "10px 0 0" }}>
          {app.connect.note}
        </p>
      )}
    </Modal>
  );
}

/** A catalog app that needs a key: its fields in a sheet. The key goes to the server, never into the chat. */
function CatalogKeyModal({ slug, name, onClose, onCreated }: { slug: string; name: string; onClose: () => void; onCreated: (c: Connection) => void }) {
  const [detail, setDetail] = useState<ComposioCatalogDetail | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => {
    let alive = true;
    api
      .get<{ app: ComposioCatalogDetail }>(`/api/catalog/apps/${encodeURIComponent(slug)}`)
      .then((r) => {
        if (!alive) return;
        setDetail(r.app);
        setFields(Object.fromEntries(r.app.fields.filter((f) => f.defaultValue).map((f) => [f.name, f.defaultValue!])));
      })
      .catch((e) => alive && setErr((e as Error).message));
    return () => {
      alive = false;
    };
  }, [slug]);
  const ready = !!detail && detail.fields.every((f) => !f.required || (fields[f.name] ?? "").trim());
  const connect = async () => {
    setBusy(true);
    setErr("");
    try {
      const r = await api.post<{ connection: Connection }>("/api/catalog/connect", { slug, fields });
      onCreated(r.connection);
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <Modal
      title={`Connect ${name}`}
      sub={detail?.authSummary}
      icon={<AppLogo app="composio" slug={slug} />}
      onClose={onClose}
      width={520}
      footer={
        <>
          <button type="button" className="btn ghost" style={{ marginLeft: "auto" }} onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={busy || !ready} onClick={connect}>
            {busy ? "Checking…" : "Connect"}
          </button>
        </>
      }
    >
      <div className="form">
        {!detail && !err && <div className="small muted">Loading…</div>}
        {detail?.fields.map((f, i) => (
          <div key={f.name}>
            <label className="label" htmlFor={`ck-${f.name}`}>
              {f.label}
            </label>
            <input
              id={`ck-${f.name}`}
              className={"input sm" + (f.secret ? " mono" : "")}
              type={f.secret ? "password" : "text"}
              autoComplete="off"
              autoFocus={i === 0}
              value={fields[f.name] ?? ""}
              onChange={(e) => setFields((x) => ({ ...x, [f.name]: e.target.value }))}
              onKeyDown={(e) => e.key === "Enter" && ready && !busy && connect()}
            />
            {f.description && <div className="hint">{f.description}</div>}
          </div>
        ))}
        {err && (
          <div className="err-msg" role="alert">
            {err}
          </div>
        )}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- shared card parts
type Tag = [cls: string, label: string];
function useCard(m: Message) {
  const { agent, user, me, isBuilder, fail, toast } = useStore();
  const [busy, setBusy] = useState("");
  const [nowTs, setNowTs] = useState(() => Date.now());
  const expiresAt = Number(m.meta.expiresAt ?? 0);
  const waiting = m.meta.state === "waiting" || m.meta.state === "failed";
  useEffect(() => {
    if (!waiting || !expiresAt) return;
    const t = window.setTimeout(() => setNowTs(Date.now()), Math.min(Math.max(0, expiresAt - Date.now()) + 50, 2 ** 31 - 1));
    return () => clearTimeout(t);
  }, [waiting, expiresAt]);
  // back button after leaving for a sign-in: the page is shown again as it was, so free the button
  useEffect(() => {
    const show = (e: PageTransitionEvent) => e.persisted && setBusy("");
    window.addEventListener("pageshow", show);
    return () => window.removeEventListener("pageshow", show);
  }, []);
  const state: string = waiting && expiresAt && expiresAt <= nowTs ? "expired" : String(m.meta.state ?? "waiting");
  const decline = async () => {
    setBusy("decline");
    try {
      await api.post(`/api/setup-cards/${m.id}/decline`);
    } catch (e) {
      fail(e);
    } finally {
      setBusy("");
    }
  };
  const by = String(m.meta.by ?? "");
  return {
    ag: agent(String(m.meta.agentId || m.authorId)),
    by: by === me.id ? "you" : (user(by)?.name ?? "a person"),
    state,
    open: state === "waiting" || state === "failed",
    isBuilder,
    busy,
    setBusy,
    decline,
    fail,
    toast,
  };
}
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function CardShell({ title, icon, sub, tag, dim, children, foot }: { title: string; icon: ReactNode; sub?: ReactNode; tag?: Tag | null; dim?: boolean; children?: ReactNode; foot?: ReactNode }) {
  return (
    <div className={"card setup-card" + (dim ? " dim" : "")} role="group" aria-label={title}>
      <div className="setup-h">
        {icon}
        <div className="grow">
          <b>{title}</b>
          {sub && <div className="small muted">{sub}</div>}
        </div>
        <span aria-live="polite">{tag && <span className={`status ${tag[0]}`}>{tag[1]}</span>}</span>
      </div>
      {children && <div className="setup-b">{children}</div>}
      {foot && <div className="setup-f">{foot}</div>}
    </div>
  );
}

// ---------------------------------------------------------------- connect
/** One component per kind of thing that can be connected. Add a kind here and on the server (setupCards.ts). */
const CONNECT_KINDS: Record<string, (p: { m: Message }) => ReactNode> = { app: ConnectAppCard };
export function ConnectCard({ m }: { m: Message }) {
  const Kind = CONNECT_KINDS[String(m.meta.target?.kind)];
  return Kind ? <Kind m={m} /> : <CardShell title={m.body} icon={null} />;
}

/** ["Can read mail", "Can send mail"] -> "Pip will be able to read mail and send mail." */
function abilityLine(name: string, list: string[]): string {
  if (!list.length) return "";
  if (!list.every((a) => /^can /i.test(a))) return `What it can do: ${list.join(", ").replace(/^[A-Z](?=[a-z])/, (x) => x.toLowerCase())}.`;
  const does = list.map((a) => a.replace(/^can /i, ""));
  return `${name} will be able to ${does.length > 1 ? `${does.slice(0, -1).join(", ")} and ${does[does.length - 1]}` : does[0]}.`;
}

function ConnectAppCard({ m }: { m: Message }) {
  const { isAdmin, go } = useStore();
  const { ag, by, state, open, isBuilder, busy, setBusy, decline, fail, toast } = useCard(m);
  const meta = m.meta;
  const target = meta.target as { app: string; name: string; source: "builtin" | "catalog"; mode: "connect" | "allow" | "reconnect"; connectionId?: string; another?: boolean };
  const name = target.name;
  const agentName = ag?.name ?? "the agent";
  const [scope, setScope] = useState<CardScope>("chat");
  const [identity, setIdentity] = useState<"agent" | "user">("agent");
  const [step, setStep] = useState<(ConnectWay & { reconnectId: string }) | null>(null);
  const [form, setForm] = useState<{ kind: "token" | "key" | "github"; app?: CatalogApp; slug?: string } | null>(null);
  const allow = target.mode === "allow";
  const left = useRef(false); // the browser is leaving for the sign-in page

  const getStep = useCallback(async () => {
    const r = (await api.get<{ step: ConnectWay & { reconnectId: string } }>(`/api/setup-cards/${m.id}/step`)).step;
    setStep(r);
    return r;
  }, [m.id]);
  useEffect(() => {
    if (open && isBuilder && !allow) getStep().catch(() => {});
  }, [open, isBuilder, allow, getStep]);

  const finish = async (body: Record<string, unknown>) => {
    await api.post(`/api/setup-cards/${m.id}/allow`, { scope, ...body });
    setForm(null);
  };
  const openTokenForm = async () => {
    if (target.app === "github") return setForm({ kind: "github" });
    const list = (await api.get<{ apps: CatalogApp[] }>("/api/apps/catalog")).apps;
    const app = list.find((a) => a.id === target.app);
    if (app) setForm({ kind: "token", app });
  };
  const act = async (token = false) => {
    setBusy("connect");
    try {
      if (allow) return await finish({});
      // ask again at the click: an admin may have set something up since the card came
      const s = await getStep();
      if (s.way === "needs_admin") return toast(s.text ?? `An admin must set up ${name} first.`, true);
      if (token || s.way === "token") return await openTokenForm();
      if (s.way === "catalog_key") return setForm({ kind: "key", slug: s.slug });
      const made = await startSignIn({ way: s, appId: target.app, identity, reconnectId: s.reconnectId || undefined, card: { id: m.id, scope } });
      if (!made) return void (left.current = true); // on the way to the sign-in
      await finish({ connectionId: made.id, fresh: !s.reconnectId });
    } catch (e) {
      fail(e);
    } finally {
      if (!left.current) setBusy("");
      left.current = false;
    }
  };
  // the form made and checked a connection for this card
  const formDone = async (c: Connection) => {
    try {
      await finish({ connectionId: c.id, fresh: true });
    } catch (e) {
      fail(e);
    }
  };

  const where = meta.scope === "agent" ? `everywhere ${agentName} works` : "in this chat";
  const tag: Tag | null =
    state === "connected"
      ? meta.removed
        ? ["off", "Removed"]
        : ["done", "Connected"]
      : state === "declined"
        ? ["off", "Not now"]
        : state === "expired"
          ? ["off", "Expired"]
          : state === "failed"
            ? ["blocked", "Not connected"]
            : null;
  const oneTap = step?.way === "builtin_oauth" || step?.way === "catalog";
  const blocked = step?.way === "needs_admin";
  const title = allow && state !== "connected" ? `Let ${agentName} use ${name} here` : target.mode === "reconnect" && open ? `Sign in to ${name} again` : target.another && open ? `Connect another ${name} account` : `Connect ${name}`;
  return (
    <>
      <CardShell
        title={state === "connected" ? name : title}
        icon={<AppLogo app={target.source === "catalog" ? "composio" : "oauth"} preset={target.source === "catalog" ? undefined : target.app} slug={target.source === "catalog" ? target.app : undefined} label="" />}
        sub={allow && open && meta.account ? `Connected as ${meta.account}` : state === "connected" && !meta.removed ? meta.account || undefined : undefined}
        tag={tag}
        dim={state === "declined" || state === "expired"}
        foot={
          open &&
          (isBuilder ? (
            <>
              {blocked ? (
                isAdmin && step?.setupProvider ? (
                  <button type="button" className="btn sm primary" onClick={() => go("/settings/oauth")}>
                    Set up {step.setupProvider === "microsoft" ? "Microsoft" : "Google"}
                  </button>
                ) : (
                  <button type="button" className="btn sm" disabled={!!busy} onClick={() => act()}>
                    Try again
                  </button>
                )
              ) : (
                <button type="button" className="btn sm primary" disabled={!!busy} onClick={() => act()}>
                  {busy === "connect" ? "Opening…" : state === "failed" ? "Try again" : allow ? "Allow" : "Connect"}
                </button>
              )}
              <button type="button" className="btn sm ghost" disabled={!!busy} onClick={decline}>
                Not now
              </button>
              {step?.way === "catalog" && step.tokenToo && !allow && (
                <button type="button" className="setup-link" disabled={!!busy} onClick={() => act(true)}>
                  Use a token
                </button>
              )}
            </>
          ) : (
            <span className="small muted">
              Ask an admin to {allow ? `allow ${name} here` : `connect ${name}`}.
            </span>
          ))
        }
      >
        {open && (
          <>
            {meta.reason && <p>{meta.reason}</p>}
            {(meta.abilities ?? []).length > 0 && <p className="muted">{abilityLine(agentName, meta.abilities)}</p>}
            {state === "failed" && meta.error && (
              <p className="err-msg" role="alert">
                {meta.error}
              </p>
            )}
            {step?.note && !allow && isBuilder && <p className="muted">{step.note}</p>}
            {blocked && isBuilder && <p>{step?.text}</p>}
            {isBuilder && !blocked && (
              <div className="setup-picks">
                <select aria-label={`Where ${agentName} can use ${name}`} value={scope} onChange={(e) => setScope(e.target.value as CardScope)}>
                  <option value="chat">Only in this chat</option>
                  <option value="agent">Everywhere {agentName} works</option>
                </select>
                {oneTap && !step?.reconnectId && !allow && (
                  <select aria-label={`Who can ask ${agentName} to use ${name}`} value={identity} onChange={(e) => setIdentity(e.target.value as "agent" | "user")}>
                    <option value="agent">When anyone here asks</option>
                    <option value="user">Only when I ask</option>
                  </select>
                )}
              </div>
            )}
          </>
        )}
        {state === "connected" && (
          <p>{meta.removed ? `${name} was removed from this workspace.` : `${agentName} can use it ${where}${meta.personal ? `, only when ${by === "you" ? "you ask" : `${by} asks`}` : ""}.`}</p>
        )}
        {state === "declined" && <p className="muted">{cap(by)} chose Not now.</p>}
        {state === "expired" && <p className="muted">Ask {agentName} again to get a new card.</p>}
      </CardShell>
      {form?.kind === "token" && form.app && <PresetModal app={form.app} inChat onClose={() => setForm(null)} onCreated={formDone} />}
      {form?.kind === "github" && <ConnectModal inChat onClose={() => setForm(null)} onCreated={formDone} />}
      {form?.kind === "key" && form.slug && <CatalogKeyModal slug={form.slug} name={name} onClose={() => setForm(null)} onCreated={formDone} />}
    </>
  );
}

// ---------------------------------------------------------------- agents
type Fields = { name?: string; job?: string; instructions?: string };

function LongText({ children, lines }: { children: ReactNode; lines: number }) {
  const [all, setAll] = useState(false);
  const long = lines > 7;
  return (
    <>
      <div className={"setup-text" + (long && !all ? " short" : "")}>{children}</div>
      {long && (
        <button type="button" className="setup-link" aria-expanded={all} onClick={() => setAll((v) => !v)}>
          {all ? "Show less" : "Show all"}
        </button>
      )}
    </>
  );
}
/** Rows a text takes, roughly, so a long paragraph also gets "Show all". */
const rows = (s: string) => s.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / 58)), 0);

function Changes({ before, after }: { before: Fields; after: Fields }) {
  const diff = useMemo(() => (after.instructions !== undefined ? diffLines(before.instructions ?? "", after.instructions) : []), [before.instructions, after.instructions]);
  const row = (label: string, a?: string, b?: string) =>
    b !== undefined && (
      <p>
        <span className="muted">{label}:</span> {a ? <del>{a}</del> : <span className="muted">none</span>} <span aria-hidden="true">→</span> <b>{b || "none"}</b>
      </p>
    );
  return (
    <>
      {row("Name", before.name, after.name)}
      {row("Job", before.job, after.job)}
      {after.instructions !== undefined && (
        <>
          <p className="muted">Instructions, old and new</p>
          <LongText lines={diff.reduce((n, l) => n + rows(l.text), 0)}>
            {diff.map((l, i) => (
              <div key={i} className={`diff-line diff-${l.type}`}>
                <span className="diff-mark" aria-hidden="true">
                  {l.type === "add" ? "+" : l.type === "del" ? "-" : ""}
                </span>
                <span>
                  {l.type !== "same" && <span className="sr-only">{l.type === "add" ? "New: " : "Old: "}</span>}
                  {l.text || " "}
                </span>
              </div>
            ))}
          </LongText>
        </>
      )}
    </>
  );
}

function EditAgentSheet({ title, action, start, onClose, onSave }: { title: string; action: string; start: Required<Fields>; onClose: () => void; onSave: (f: Fields) => Promise<boolean> }) {
  const [f, setF] = useState(start);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    if (!(await onSave(f))) setBusy(false);
  };
  return (
    <Modal
      title={title}
      onClose={onClose}
      width={600}
      footer={
        <>
          <button type="button" className="btn ghost" style={{ marginLeft: "auto" }} onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={busy || !f.name.trim()} onClick={save}>
            {action}
          </button>
        </>
      }
    >
      <div className="form">
        <div>
          <label className="label" htmlFor="sa-name">
            Name
          </label>
          <input id="sa-name" className="input sm" maxLength={40} value={f.name} autoFocus onChange={(e) => setF({ ...f, name: e.target.value })} />
        </div>
        <div>
          <label className="label" htmlFor="sa-job">
            Job
          </label>
          <input id="sa-job" className="input sm" maxLength={60} value={f.job} onChange={(e) => setF({ ...f, job: e.target.value })} />
        </div>
        <div>
          <label className="label" htmlFor="sa-ins">
            Instructions
          </label>
          <textarea id="sa-ins" className="input setup-area" maxLength={20000} value={f.instructions} onChange={(e) => setF({ ...f, instructions: e.target.value })} />
        </div>
      </div>
    </Modal>
  );
}

export function AgentSetupCard({ m }: { m: Message }) {
  const { agent, go, reloadAgents } = useStore();
  const { ag, by, state, open, isBuilder, busy, setBusy, decline, fail } = useCard(m);
  const [editing, setEditing] = useState(false);
  const meta = m.meta;
  const isNew = meta.target?.kind === "agent_new";
  const after = (meta.after ?? {}) as Fields;
  const before = (meta.before ?? {}) as Fields;
  const subject = agent(String(isNew ? (meta.newAgentId ?? "") : (meta.target?.agentId ?? "")));
  const name = isNew ? String(after.name) : (subject?.name ?? String(meta.target?.name ?? "the agent"));

  // the person who pressed the button is maybe not the one who looks at it: load the agent list again
  const was = useRef(state);
  useEffect(() => {
    if ((was.current !== "done" && state === "done") || (isNew && meta.newAgentId && !subject)) void reloadAgents().catch(() => {});
    was.current = state;
  }, [state, isNew, meta.newAgentId]);

  const accept = async (edits: Fields = {}): Promise<boolean> => {
    setBusy("accept");
    try {
      await api.post(`/api/setup-cards/${m.id}/accept`, edits);
      await reloadAgents().catch(() => {});
      setEditing(false);
      return true;
    } catch (e) {
      fail(e);
      return false;
    } finally {
      setBusy("");
    }
  };
  const tag: Tag | null =
    state === "done" ? ["done", isNew ? "Created" : "Saved"] : state === "declined" ? ["off", "Not now"] : state === "expired" ? ["off", "Expired"] : state === "replaced" ? ["off", "Changed"] : null;
  const action = isNew ? "Create" : "Save";
  return (
    <>
      <CardShell
        title={isNew ? (open ? `New agent: ${name}` : name) : `Change ${name}`}
        icon={
          subject ? (
            <AgentAv a={subject} size={40} dot={false} />
          ) : (
            <span className="setup-ic" aria-hidden="true">
              <Icon n="plus" />
            </span>
          )
        }
        sub={isNew ? after.job : undefined}
        tag={tag}
        dim={state !== "waiting" && state !== "done"}
        foot={
          open ? (
            isBuilder ? (
              <>
                <button type="button" className="btn sm primary" disabled={!!busy} onClick={() => accept()}>
                  {action}
                </button>
                <button type="button" className="btn sm" disabled={!!busy} onClick={() => setEditing(true)}>
                  Edit first
                </button>
                <button type="button" className="btn sm ghost" disabled={!!busy} onClick={decline}>
                  Not now
                </button>
              </>
            ) : (
              <span className="small muted">Ask an admin to {isNew ? `create ${name}` : "save this change"}.</span>
            )
          ) : state === "done" && meta.newChatId ? (
            <button type="button" className="btn sm primary" onClick={() => go(`/chats/${meta.newChatId}`)}>
              Open chat with {name}
              <Icon n="arrow" size="sm" />
            </button>
          ) : undefined
        }
      >
        {(open || (state === "done" && !isNew)) && (
          <>
            {open && meta.reason && <p>{meta.reason}</p>}
            {isNew ? <LongText lines={rows(after.instructions ?? "")}>{after.instructions}</LongText> : <Changes before={before} after={after} />}
          </>
        )}
        {state === "done" && isNew && !meta.newChatId && (
          <p>
            {name} is in this chat now.{meta.newHandle ? ` Write @${meta.newHandle} to ask.` : ""}
          </p>
        )}
        {state === "done" && isNew && meta.newChatId && <p>{name} is ready and said hello in a new chat.</p>}
        {state === "declined" && <p className="muted">{cap(by)} chose Not now.</p>}
        {state === "expired" && <p className="muted">Ask {ag?.name ?? "the agent"} again to get a new card.</p>}
        {state === "replaced" && <p className="muted">There is a newer card below.</p>}
      </CardShell>
      {editing && (
        <EditAgentSheet
          title={isNew ? "New agent" : `Change ${name}`}
          action={action}
          start={{ name: after.name ?? subject?.name ?? "", job: after.job ?? subject?.roleTitle ?? "", instructions: after.instructions ?? subject?.instructions ?? "" }}
          onClose={() => setEditing(false)}
          onSave={accept}
        />
      )}
    </>
  );
}
