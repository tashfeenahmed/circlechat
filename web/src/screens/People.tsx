// SPDX-License-Identifier: AGPL-3.0-only
// People and agents: agent cards with live status, people with roles, invite links.
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, loadTemplates, type AgentTemplate, type ApiKey, type Invite, type Role, type User } from "../api.ts";
import { useStore } from "../store.tsx";
import { AgentAv, Icon, Modal, StatusPill, UserAv, ago, vis } from "../ui/ui.tsx";
import { TemplateGrid } from "./Agent.tsx";

const ROLE_NAMES: Record<Role, string> = { owner: "Owner", admin: "Admin", builder: "Builder", member: "Member" };
const ROLE_HINT: Record<Role, string> = {
  owner: "Everything",
  admin: "Settings, people, keys",
  builder: "Adds agents and integrations",
  member: "Chats with people and agents",
};

interface InviteSeed {
  role: Role;
  name: string;
  email: string;
  chats: string[];
}

export function PeopleScreen() {
  const { agents, users, former, me, go, isAdmin, isBuilder, fail, reloadUsers, toast } = useStore();
  const [inviting, setInviting] = useState<InviteSeed | null>(null);
  const [adding, setAdding] = useState(false);
  const [templates, setTemplates] = useState<AgentTemplate[]>([]);
  const [showOther, setShowOther] = useState(false);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [mailReady, setMailReady] = useState(false);
  const [keysFor, setKeysFor] = useState<User | null>(null);
  const [resetFor, setResetFor] = useState<User | null>(null);
  const [removing, setRemoving] = useState<User | null>(null);
  const [menu, setMenu] = useState<{ user: User; top: number; right: number } | null>(null);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
    };
  }, [menu]);

  const canRemove = (u: User) => isAdmin && u.role !== "owner" && u.id !== me.id;
  const canResetUser = (u: User) => isAdmin && (me.role === "owner" || u.role !== "owner");

  useEffect(() => {
    if (agents.length === 0 && isBuilder) loadTemplates().then(setTemplates);
  }, [agents.length, isBuilder]);

  const loadInvites = useCallback(() => {
    if (!isAdmin) return;
    api
      .get<{ invites: Invite[] }>("/api/invites")
      .then((r) => setInvites(r.invites))
      .catch(fail);
  }, [isAdmin, fail]);

  useEffect(() => {
    loadInvites();
  }, [loadInvites]);
  useEffect(() => {
    if (!isAdmin) return;
    api
      .get<{ configured: boolean }>("/api/mail")
      .then((r) => setMailReady(!!r.configured))
      .catch(() => setMailReady(false));
  }, [isAdmin]);
  const setRole = async (id: string, role: Role) => {
    try {
      await api.patch(`/api/users/${id}`, { role });
      await reloadUsers();
      toast("Role changed");
    } catch (e) {
      fail(e);
    }
  };

  const revoke = async (inv: Invite) => {
    try {
      await api.del(`/api/invites/${inv.id}`);
      toast("Invite revoked");
      loadInvites();
    } catch (e) {
      fail(e);
    }
  };

  const pendingInvites = invites.filter((i) => i.status === "pending");

  return (
    <div className="main solo">
      <div className="convo pane">
        <div className="page wide">
          <div className="row">
            <h2 className="h2">People and agents</h2>
            {isBuilder && (
              <button className="btn primary" style={{ marginLeft: "auto" }} onClick={() => go("/agents/new")}>
                <Icon n="plus" size="sm" />
                Add an agent
              </button>
            )}
          </div>
          <div className="sect">Agents</div>
          {agents.length === 0 ? (
            <div className="tpl-empty">
              <div className="muted" style={{ marginBottom: isBuilder && templates.length ? 16 : 0 }}>
                {isBuilder && templates.length ? "No agents yet. Pick a template to start, or create a blank agent." : "No agents yet. Add one to start."}
              </div>
              {isBuilder && templates.length > 0 && (
                <TemplateGrid
                  templates={templates}
                  onPick={(t) => go(`/agents/new?template=${encodeURIComponent(t.id)}`)}
                  showBlank
                  onBlank={() => go("/agents/new")}
                />
              )}
            </div>
          ) : (
            <div className="agrid">
              {agents.map((a) => (
                <div key={a.id} className="group agent-card" onClick={() => go(`/agents/${a.id}`)}>
                  <AgentAv a={a} size={84} dot={false} />
                  <div style={{ fontWeight: 600, marginTop: 6 }}>{a.name}</div>
                  <div className="small muted">{a.roleTitle || `@${a.handle}`}</div>
                  <div style={{ marginTop: 8 }}>
                    <StatusPill s={a.status} text={vis(a.status) === "working" && a.status.detail ? truncate(a.status.detail, 22) : undefined} />
                  </div>
                </div>
              ))}
            </div>
          )}
          <div className="row" style={{ margin: "22px 4px 8px" }}>
            <div className="sect grow" style={{ margin: 0 }}>People</div>
            {isAdmin && (
              <button
                className="btn primary sm"
                onClick={() => setInviting({ role: "member", name: "", email: "", chats: [] })}
              >
                <Icon n="link" size="sm" />
                Invite
              </button>
            )}
          </div>
          <div className="group">
            {users.map((u) => (
              <div key={u.id} className="it">
                <UserAv u={u} dot={u.id === me.id} />
                <div className="grow" style={{ minWidth: 0 }}>
                  <b style={{ fontWeight: 600 }}>{u.name}</b>
                  <div className="small muted ellip">
                    {u.email}
                    {u.id === me.id ? " · you" : ""}
                  </div>
                </div>
                <div className="it-actions">
                  {isAdmin && u.role !== "owner" && u.id !== me.id ? (
                    <select className="input sm" style={{ width: 150 }} value={u.role} onChange={(e) => setRole(u.id, e.target.value as Role)} aria-label={`Role for ${u.name}`}>
                      {(["admin", "builder", "member"] as Role[]).map((r) => (
                        <option key={r} value={r}>
                          {ROLE_NAMES[r]}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <span className="right" title={ROLE_HINT[u.role]}>
                      {ROLE_NAMES[u.role]}
                    </span>
                  )}
                  {isAdmin && (
                    <button
                      type="button"
                      className="btn sm icon ghost"
                      aria-label={`Actions for ${u.name}`}
                      aria-haspopup="menu"
                      aria-expanded={menu?.user.id === u.id}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (menu?.user.id === u.id) {
                          setMenu(null);
                          return;
                        }
                        const rect = e.currentTarget.getBoundingClientRect();
                        const top = Math.min(rect.bottom + 6, window.innerHeight - (canRemove(u) ? 158 : 110));
                        const right = Math.max(10, window.innerWidth - rect.right);
                        setMenu({ user: u, top, right });
                      }}
                    >
                      <Icon n="more" size="sm" />
                    </button>
                  )}
                </div>
              </div>
            ))}
            {former.map((u) => (
              <div key={u.id} className="it">
                <UserAv u={u} />
                <div className="grow muted" style={{ minWidth: 0 }}>
                  {u.name}
                  <div className="small ellip">{u.email}</div>
                </div>
                <div className="it-actions">
                  <span className="right" title={u.leftAt ? `Left ${ago(u.leftAt)}` : undefined}>
                    Left
                  </span>
                  {isAdmin && (
                    <button className="btn sm ghost" onClick={() => setInviting({ role: u.role === "owner" ? "member" : u.role, name: u.name, email: u.email, chats: [] })}>
                      Invite again
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
          <p className="small muted" style={{ marginTop: 12 }}>
            Admins manage settings and people. Builders add agents and integrations. Members chat.
          </p>

          {isAdmin && pendingInvites.length > 0 && (
            <>
              <div className="sect">Pending invites</div>
              <div className="group">
                {pendingInvites.map((inv) => {
                  const who = inv.name && inv.email ? `${inv.name} (${inv.email})` : inv.name || inv.email || "Anyone with the link";
                  return (
                    <div key={inv.id} className="it">
                      <span className="ic">
                        <Icon n="link" size="sm" />
                      </span>
                      <div className="grow" style={{ minWidth: 0 }}>
                        <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                          <b style={{ fontWeight: 600, overflowWrap: "anywhere" }}>{who}</b>
                          {inv.emailedAt && <span className="emailed-mark">Emailed</span>}
                        </div>
                        <div className="small muted">
                          {ROLE_NAMES[inv.role]} · {endsIn(inv.expiresAt)}
                        </div>
                      </div>
                      <div className="it-actions">
                        <button
                          className="btn sm"
                          title="Previous links are not stored. Create a fresh link to send again."
                          onClick={() => setInviting({ role: inv.role, name: inv.name, email: inv.email, chats: inv.chats })}
                        >
                          New link
                        </button>
                        <button className="btn sm ghost danger" onClick={() => revoke(inv)}>
                          Revoke
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}

          {isAdmin && (
            <div style={{ marginTop: 22 }}>
              <button type="button" className="linkbtn more-toggle muted" onClick={() => setShowOther((v) => !v)} aria-expanded={showOther}>
                <Icon n={showOther ? "down" : "right"} size="sm" />
                Other ways to add someone
              </button>
              {showOther && (
                <div className="group" style={{ marginTop: 10 }}>
                  <div className="it">
                    <div className="grow">
                      Create an account with a temporary password
                      <div className="small muted">Set up their account now and read out a one-time password.</div>
                    </div>
                    <button className="btn sm" onClick={() => setAdding(true)}>
                      Add with password
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
      {inviting && (
        <InviteModal
          seed={inviting}
          mailReady={mailReady}
          onClose={() => setInviting(null)}
          onCreated={loadInvites}
        />
      )}
      {adding && <AddPersonModal onClose={() => setAdding(false)} />}
      {keysFor && <UserKeysModal user={keysFor} onClose={() => setKeysFor(null)} />}
      {removing && (
        <RemovePersonModal
          user={removing}
          openLinks={pendingInvites.some((i) => !i.email)}
          onClose={() => setRemoving(null)}
          onRemoved={loadInvites}
        />
      )}
      {resetFor && <ResetLinkModal user={resetFor} onClose={() => setResetFor(null)} />}
      {menu && (
        <div
          className="row-menu"
          role="menu"
          style={{ top: menu.top, right: menu.right }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="row-menu-item"
            role="menuitem"
            onClick={() => {
              const target = menu.user;
              setMenu(null);
              setKeysFor(target);
            }}
          >
            <Icon n="key" size="sm" />
            API keys
          </button>
          {canResetUser(menu.user) && (
            <button
              type="button"
              className="row-menu-item"
              role="menuitem"
              onClick={() => {
                const target = menu.user;
                setMenu(null);
                setResetFor(target);
              }}
            >
              <Icon n="lock" size="sm" />
              Create reset link
            </button>
          )}
          {canRemove(menu.user) && (
            <button
              type="button"
              className="row-menu-item danger"
              role="menuitem"
              onClick={() => {
                const target = menu.user;
                setMenu(null);
                setRemoving(target);
              }}
            >
              <Icon n="trash" size="sm" />
              Remove
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function RemovePersonModal({ user, openLinks, onClose, onRemoved }: { user: User; openLinks: boolean; onClose: () => void; onRemoved: () => void }) {
  const { fail, toast, reloadUsers } = useStore();
  const [busy, setBusy] = useState(false);
  const remove = async () => {
    setBusy(true);
    try {
      await api.del(`/api/users/${user.id}`);
      await reloadUsers();
      toast(`${user.name} was removed`);
      onRemoved();
      onClose();
    } catch (e) {
      fail(e);
      setBusy(false);
    }
  };
  return (
    <Modal
      title={`Remove ${user.name}?`}
      sub={user.email}
      onClose={onClose}
      width={500}
      footer={
        <>
          <button className="btn ghost" style={{ marginLeft: "auto" }} onClick={onClose}>
            Cancel
          </button>
          <button className="btn danger" disabled={busy} onClick={remove}>
            {busy ? "Removing…" : "Remove"}
          </button>
        </>
      }
    >
      <div className="form">
        <div>{user.name} is signed out everywhere at once and can't sign in again. Their API keys stop working, and so do the invites and reset links they made.</div>
        <div>Agents stop using {user.name}'s own apps and saved logins. Schedules they asked for are paused until somebody else turns them on.</div>
        <div>Their messages, files, tasks and pages stay. Apps they connected for the whole team keep working.</div>
        <div className="small muted">
          You can invite them again later.
          {openLinks ? " An invite link that anyone can use is still open. Revoke it if they may have it." : ""}
        </div>
      </div>
    </Modal>
  );
}

function ResetLinkModal({ user, onClose }: { user: User; onClose: () => void }) {
  const { fail, toast } = useStore();
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(true);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let alive = true;
    setBusy(true);
    api
      .post<{ link: string }>(`/api/users/${user.id}/reset-link`)
      .then((r) => {
        if (alive) setLink(r.link);
      })
      .catch((e) => {
        if (alive) {
          fail(e);
          onClose();
        }
      })
      .finally(() => {
        if (alive) setBusy(false);
      });
    return () => {
      alive = false;
    };
  }, [user.id, fail, onClose]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      toast("Link copied");
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast("Select the link and copy it", true);
    }
  };

  return (
    <Modal
      title={`Reset password for ${user.name}`}
      sub={user.email}
      onClose={onClose}
      width={500}
      footer={
        <button className="btn primary" style={{ marginLeft: "auto" }} onClick={onClose}>
          Done
        </button>
      }
    >
      {busy ? (
        <div className="muted">Creating link…</div>
      ) : (
        <div className="form">
          <div>Send this link to {user.name} so they can choose a new password.</div>
          <div className="copy-row">
            <input
              className="input sm mono"
              readOnly
              value={link}
              aria-label="Password reset link"
              onFocus={(e) => e.currentTarget.select()}
            />
            <button type="button" className="btn primary sm" onClick={copy}>
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
          <div className="small muted">Works once, ends in 24 hours.</div>
        </div>
      )}
    </Modal>
  );
}

function UserKeysModal({ user, onClose }: { user: User; onClose: () => void }) {
  const { fail, toast } = useStore();
  const [keys, setKeys] = useState<ApiKey[] | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const load = useCallback(() => {
    api
      .get<{ keys: ApiKey[] }>(`/api/users/${user.id}/keys`)
      .then((r) => setKeys(r.keys))
      .catch(fail);
  }, [user.id, fail]);
  useEffect(() => {
    load();
  }, [load]);
  const revoke = async (kid: string) => {
    try {
      await api.del(`/api/users/${user.id}/keys/${kid}`);
      toast("Key revoked");
      setConfirmId(null);
      load();
    } catch (e) {
      fail(e);
    }
  };
  return (
    <Modal
      title={`${user.name}'s API keys`}
      sub={user.email}
      onClose={onClose}
      width={500}
      footer={
        <button className="btn primary" style={{ marginLeft: "auto" }} onClick={onClose}>
          Done
        </button>
      }
    >
      {keys === null ? (
        <div className="muted">Loading…</div>
      ) : keys.length === 0 ? (
        <div className="muted">No active API keys.</div>
      ) : (
        <div className="group">
          {keys.map((k) => (
            <div key={k.id} className="it">
              <div className="grow" style={{ minWidth: 0 }}>
                <b style={{ fontWeight: 600 }}>{k.name}</b> <code>{k.prefix}…</code>
                <div className="small muted">Last used {k.lastUsedAt ? ago(k.lastUsedAt) : "never"}</div>
              </div>
              {confirmId === k.id ? (
                <>
                  <button className="btn sm ghost" onClick={() => setConfirmId(null)}>
                    Cancel
                  </button>
                  <button className="btn sm danger" onClick={() => revoke(k.id)}>
                    Confirm
                  </button>
                </>
              ) : (
                <button className="btn sm ghost danger" onClick={() => setConfirmId(k.id)}>
                  Revoke
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}

const truncate = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

function endsIn(expiresAt: number): string {
  const days = Math.max(1, Math.ceil((expiresAt - Date.now()) / 86400_000));
  return days === 1 ? "Ends in 1 day" : `Ends in ${days} days`;
}

function InviteModal({ seed, mailReady, onClose, onCreated }: { seed: InviteSeed; mailReady: boolean; onClose: () => void; onCreated: () => void }) {
  const { chats, fail, toast } = useStore();
  const [role, setRole] = useState<Role>(seed.role);
  const [name, setName] = useState(seed.name);
  const [email, setEmail] = useState(seed.email);
  const [sendEmail, setSendEmail] = useState(false);
  const [picked, setPicked] = useState<string[]>(seed.chats);
  const [link, setLink] = useState("");
  const [sentTo, setSentTo] = useState("");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);

  const canSendEmail = mailReady && email.trim().length > 0;
  useEffect(() => {
    if (!canSendEmail) setSendEmail(false);
  }, [canSendEmail]);

  const groupChats = chats.filter((c) => c.kind === "group");
  const toggleChat = (cid: string) => setPicked((l) => (l.includes(cid) ? l.filter((x) => x !== cid) : [...l, cid]));

  const create = async (e?: FormEvent) => {
    e?.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const cleanEmail = email.trim();
      const willSend = canSendEmail && sendEmail;
      const r = await api.post<{ link: string; invite?: Invite }>("/api/invites", {
        role,
        name: name.trim() || undefined,
        email: cleanEmail || undefined,
        chats: picked,
        ...(willSend ? { send: true } : {}),
      });
      setLink(r.link);
      setSentTo(willSend && cleanEmail ? cleanEmail : "");
      onCreated();
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      toast("Link copied");
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast("Select the link and copy it", true);
    }
  };

  return (
    <Modal
      title={link ? "Invite link ready" : "Invite someone"}
      onClose={onClose}
      width={500}
      footer={
        link ? (
          <button className="btn primary" style={{ marginLeft: "auto" }} onClick={onClose}>
            Done
          </button>
        ) : (
          <>
            <button className="btn ghost" style={{ marginLeft: "auto" }} onClick={onClose}>
              Cancel
            </button>
            <button className="btn primary" disabled={busy} onClick={() => create()}>
              {canSendEmail && sendEmail ? "Create and send" : "Create link"}
            </button>
          </>
        )
      }
    >
      {link ? (
        <div className="form">
          {sentTo && (
            <div className="ok-msg" role="status">
              Sent to {sentTo}.
            </div>
          )}
          <div>Send this link any way you like. They pick their own name and password.</div>
          <div className="copy-row">
            <input
              className="input sm mono"
              readOnly
              value={link}
              aria-label="Invite link"
              onFocus={(e) => e.currentTarget.select()}
            />
            <button type="button" className="btn primary sm" onClick={copy}>
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
          <div className="small muted">This link works once and ends in 7 days.</div>
        </div>
      ) : (
        <form className="form" onSubmit={create}>
          <div>
            <label className="label" htmlFor="inv-role">Role</label>
            <select id="inv-role" className="input sm" value={role} onChange={(e) => setRole(e.target.value as Role)}>
              <option value="member">Member: chats with people and agents</option>
              <option value="builder">Builder: also adds agents and integrations</option>
              <option value="admin">Admin: also settings, people and keys</option>
            </select>
          </div>
          <div>
            <label className="label" htmlFor="inv-name">Name (optional)</label>
            <input id="inv-name" className="input sm" value={name} onChange={(e) => setName(e.target.value)} placeholder="Sam" autoFocus />
          </div>
          <div>
            <label className="label" htmlFor="inv-email">Email (optional)</label>
            <input id="inv-email" className="input sm" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="sam@company.com" />
            <div className="hint">If set, they must join with this email.</div>
          </div>
          {canSendEmail && (
            <label className="check-row">
              <input
                id="inv-send"
                type="checkbox"
                checked={sendEmail}
                onChange={(e) => setSendEmail(e.target.checked)}
              />
              Email this invite
            </label>
          )}
          {groupChats.length > 0 && (
            <div>
              <label className="label">Chats to join (optional)</label>
              <div className="pickbox">
                {groupChats.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className={"chip noav" + (picked.includes(c.id) ? " on" : "")}
                    aria-pressed={picked.includes(c.id)}
                    onClick={() => toggleChat(c.id)}
                  >
                    {c.name}
                  </button>
                ))}
              </div>
            </div>
          )}
          <button type="submit" hidden />
        </form>
      )}
    </Modal>
  );
}

function AddPersonModal({ onClose }: { onClose: () => void }) {
  const { fail, reloadUsers } = useStore();
  const [f, setF] = useState({ name: "", email: "", role: "member" as Role });
  const [done, setDone] = useState<{ email: string; pw: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const add = async () => {
    setBusy(true);
    try {
      const r = await api.post("/api/users", f);
      await reloadUsers();
      setDone({ email: r.user.email, pw: r.tempPassword });
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title="Add a person"
      onClose={onClose}
      width={480}
      footer={
        done ? (
          <button className="btn primary" style={{ marginLeft: "auto" }} onClick={onClose}>
            Done
          </button>
        ) : (
          <>
            <button className="btn ghost" style={{ marginLeft: "auto" }} onClick={onClose}>
              Cancel
            </button>
            <button className="btn primary" disabled={busy || !f.name.trim() || !f.email.trim()} onClick={add}>
              Add
            </button>
          </>
        )
      }
    >
      {done ? (
        <div className="form">
          <div>They can sign in now. Send them this, then they can change it later.</div>
          <div className="group" style={{ padding: "12px 14px" }}>
            <div className="kv">
              <dt>Email</dt>
              <dd>{done.email}</dd>
              <dt>Password</dt>
              <dd>
                <code>{done.pw}</code>
              </dd>
            </div>
          </div>
          <div className="small muted">This password is shown once.</div>
        </div>
      ) : (
        <div className="form">
          <div>
            <label className="label">Name</label>
            <input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} autoFocus />
          </div>
          <div>
            <label className="label">Email</label>
            <input className="input" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
          </div>
          <div>
            <label className="label">Role</label>
            <select className="input" value={f.role} onChange={(e) => setF({ ...f, role: e.target.value as Role })}>
              <option value="member">Member: chats with people and agents</option>
              <option value="builder">Builder: also adds agents and integrations</option>
              <option value="admin">Admin: also settings, people and keys</option>
            </select>
          </div>
        </div>
      )}
    </Modal>
  );
}
