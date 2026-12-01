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
  const { agents, users, me, go, isAdmin, isBuilder, fail, reloadUsers, toast } = useStore();
  const [inviting, setInviting] = useState<InviteSeed | null>(null);
  const [adding, setAdding] = useState(false);
  const [templates, setTemplates] = useState<AgentTemplate[]>([]);
  const [showOther, setShowOther] = useState(false);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [keysFor, setKeysFor] = useState<User | null>(null);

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
                    <button className="btn sm ghost" onClick={() => setKeysFor(u)} aria-label={`API keys for ${u.name}`}>
                      <Icon n="key" size="sm" />
                      Keys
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
                        <b style={{ fontWeight: 600, overflowWrap: "anywhere" }}>{who}</b>
                        <div className="small muted">
                          {ROLE_NAMES[inv.role]} · {endsIn(inv.expiresAt)}
                        </div>
                      </div>
                      <div className="it-actions">
                        <button
                          className="btn sm"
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
          onClose={() => setInviting(null)}
          onCreated={loadInvites}
        />
      )}
      {adding && <AddPersonModal onClose={() => setAdding(false)} />}
      {keysFor && <UserKeysModal user={keysFor} onClose={() => setKeysFor(null)} />}
    </div>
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

function InviteModal({ seed, onClose, onCreated }: { seed: InviteSeed; onClose: () => void; onCreated: () => void }) {
  const { chats, fail, toast } = useStore();
  const [role, setRole] = useState<Role>(seed.role);
  const [name, setName] = useState(seed.name);
  const [email, setEmail] = useState(seed.email);
  const [picked, setPicked] = useState<string[]>(seed.chats);
  const [link, setLink] = useState("");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);

  const groupChats = chats.filter((c) => c.kind === "group");
  const toggleChat = (cid: string) => setPicked((l) => (l.includes(cid) ? l.filter((x) => x !== cid) : [...l, cid]));

  const create = async (e?: FormEvent) => {
    e?.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const r = await api.post<{ link: string }>("/api/invites", {
        role,
        name: name.trim() || undefined,
        email: email.trim() || undefined,
        chats: picked,
      });
      setLink(r.link);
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
              Create link
            </button>
          </>
        )
      }
    >
      {link ? (
        <div className="form">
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
