// SPDX-License-Identifier: AGPL-3.0-only
// Website logins and 2FA secrets stored in the encrypted vault (Settings > Website logins).
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, type WebsiteLogin } from "../api.ts";
import { useStore } from "../store.tsx";
import { AgentAv, Empty, Icon, Modal, ago } from "../ui/ui.tsx";
import { MemberChip } from "./Chats.tsx";

export function Logins() {
  const { agents, agent, isBuilder, fail, toast } = useStore();
  const [list, setList] = useState<WebsiteLogin[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [modal, setModal] = useState<null | "add" | WebsiteLogin>(null);

  const load = useCallback(() => {
    if (!isBuilder) {
      setLoaded(true);
      return;
    }
    api
      .get<{ logins: WebsiteLogin[] }>("/api/logins")
      .then((r) => {
        setList(r.logins);
        setLoaded(true);
      })
      .catch((e) => {
        setLoaded(true);
        fail(e);
      });
  }, [isBuilder, fail]);

  useEffect(load, [load]);

  const remove = async (l: WebsiteLogin) => {
    if (!confirm(`Remove ${l.name} (${l.host})? Agents will no longer be able to sign in with it.`)) return;
    try {
      await api.del(`/api/logins/${l.id}`);
      toast("Login removed");
      load();
    } catch (e) {
      fail(e);
    }
  };

  if (!isBuilder) {
    return (
      <div className="page wide">
        <h2 className="h2">Website logins</h2>
        <div style={{ marginTop: 24 }}>
          <Empty icon="lock">Only builders and admins can manage saved website logins.</Empty>
        </div>
      </div>
    );
  }

  return (
    <div className="page wide">
      <div className="row" style={{ gap: 12 }}>
        <h2 className="h2">Website logins</h2>
        <button type="button" className="btn sm primary" style={{ marginLeft: "auto" }} onClick={() => setModal("add")}>
          <Icon n="plus" size="sm" />
          Add login
        </button>
      </div>
      <p className="muted" style={{ marginTop: 4 }}>
        Save website passwords and 2FA keys in the vault. Agents sign in through the browser without ever seeing the password or code.
      </p>

      {loaded && list.length === 0 && (
        <div style={{ marginTop: 28 }}>
          <Empty icon="lock">No website logins saved yet. Add one so an agent can sign in without seeing the password.</Empty>
        </div>
      )}

      {list.length > 0 && (
        <div className="col" style={{ gap: 10, marginTop: 20 }}>
          {list.map((l) => {
            const allowed = (l.agents ?? []).map((aid) => agent(aid)).filter(Boolean);
            return (
              <div key={l.id} className="login-card">
                <span className="login-ic">
                  <Icon n="lock" />
                </span>
                <div className="grow" style={{ minWidth: 0 }}>
                  <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                    <b style={{ fontWeight: 600 }}>{l.name}</b>
                    <span className="small muted">{l.host}</span>
                    {l.hasTotp && (
                      <span className="totp-pill">
                        <Icon n="shield" size="sm" />
                        2FA
                      </span>
                    )}
                  </div>
                  <div className="small muted ellip" style={{ marginTop: 2 }}>
                    {l.username} · {l.lastUsedAt ? `last used ${ago(l.lastUsedAt)}` : "never used"}
                  </div>
                  {l.leftBy && <div className="small muted" style={{ marginTop: 2 }}>Saved by {l.leftBy}, who left. Enter the password again to use it.</div>}
                  <div className="login-meta">
                    {allowed.length === 0 ? (
                      <span className="small muted">No agents allowed</span>
                    ) : (
                      allowed.map((a) => (
                        <span key={a!.id} className="sched-agent">
                          <AgentAv a={a!} size={20} dot={false} />
                          {a!.name}
                        </span>
                      ))
                    )}
                  </div>
                </div>
                <div className="row login-actions" style={{ gap: 6, flex: "none" }}>
                  <button type="button" className="btn sm soft" onClick={() => setModal(l)}>
                    Edit
                  </button>
                  <button type="button" className="btn sm icon ghost" aria-label={`Remove ${l.name}`} title="Remove" onClick={() => remove(l)}>
                    <Icon n="trash" size="sm" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {modal && (
        <LoginModal
          editing={modal === "add" ? null : modal}
          agents={agents.map((a) => a.id)}
          onClose={() => setModal(null)}
          onSaved={() => {
            setModal(null);
            load();
          }}
        />
      )}
    </div>
  );
}

function LoginModal({
  editing,
  agents,
  onClose,
  onSaved,
}: {
  editing: WebsiteLogin | null;
  agents: string[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const { fail, toast } = useStore();
  const [name, setName] = useState(editing?.name ?? "");
  const [host, setHost] = useState(editing?.host ?? "");
  const [username, setUsername] = useState(editing?.username ?? "");
  const [password, setPassword] = useState("");
  const [totpSecret, setTotpSecret] = useState("");
  const [clearTotp, setClearTotp] = useState(false);
  const [notes, setNotes] = useState(editing?.notes ?? "");
  const [picked, setPicked] = useState<string[]>(editing?.agents ?? []);
  const [busy, setBusy] = useState(false);

  const flip = (aid: string) => setPicked((cur) => (cur.includes(aid) ? cur.filter((x) => x !== aid) : [...cur, aid]));

  const canSave = !busy && name.trim().length > 0 && host.trim().length > 0 && username.trim().length > 0 && (!!editing || password.length > 0);

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!canSave) return;
    setBusy(true);
    try {
      if (editing) {
        const patch: Record<string, unknown> = {
          name: name.trim(),
          host: host.trim(),
          username: username.trim(),
          notes: notes.trim(),
          agents: picked,
        };
        if (password) patch.password = password;
        if (clearTotp) patch.clearTotp = true;
        else if (totpSecret.trim()) patch.totpSecret = totpSecret.trim();
        await api.patch(`/api/logins/${editing.id}`, patch);
        toast("Login updated");
      } else {
        await api.post("/api/logins", {
          name: name.trim(),
          host: host.trim(),
          username: username.trim(),
          password,
          totpSecret: totpSecret.trim() || undefined,
          notes: notes.trim(),
          agents: picked,
        });
        toast("Login saved");
      }
      onSaved();
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={editing ? `Edit ${editing.name}` : "Add website login"}
      sub="Passwords and 2FA keys are encrypted in the vault and never shown again."
      onClose={onClose}
      width={500}
      footer={
        <>
          <button type="button" className="btn ghost" style={{ marginLeft: "auto" }} onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={!canSave} onClick={() => submit()}>
            {editing ? "Save" : "Add login"}
          </button>
        </>
      }
    >
      <form className="form" onSubmit={submit}>
        <div className="field-row">
          <div>
            <label className="label" htmlFor="lgn-name">
              Name
            </label>
            <input id="lgn-name" className="input sm" value={name} onChange={(e) => setName(e.target.value)} placeholder="Stripe dashboard" autoFocus />
          </div>
          <div>
            <label className="label" htmlFor="lgn-host">
              Website address
            </label>
            <input id="lgn-host" className="input sm" value={host} onChange={(e) => setHost(e.target.value)} placeholder="dashboard.stripe.com" />
          </div>
        </div>
        <div>
          <label className="label" htmlFor="lgn-user">
            Username or email
          </label>
          <input id="lgn-user" className="input sm" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="ops@lumen.test" autoComplete="off" />
        </div>
        <div>
          <label className="label" htmlFor="lgn-pass">
            Password
          </label>
          <input
            id="lgn-pass"
            className="input sm"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder={editing ? "Leave blank to keep saved password" : "Password"}
            autoComplete="new-password"
          />
        </div>
        <div>
          <label className="label" htmlFor="lgn-totp">
            2FA secret (optional)
          </label>
          <input
            id="lgn-totp"
            className="input sm"
            type="password"
            value={totpSecret}
            disabled={clearTotp}
            onChange={(e) => setTotpSecret(e.target.value)}
            placeholder={editing?.hasTotp ? "Leave blank to keep saved 2FA key" : "JBSWY3DPEHPK3PXP or otpauth://..."}
            autoComplete="off"
          />
          <div className="hint">Paste the setup key or otpauth link.</div>
          {editing?.hasTotp && (
            <label className="check-row" style={{ marginTop: 6 }}>
              <input type="checkbox" checked={clearTotp} onChange={(e) => setClearTotp(e.target.checked)} />
              Remove saved 2FA key
            </label>
          )}
        </div>
        <div>
          <label className="label" htmlFor="lgn-notes">
            Notes (optional)
          </label>
          <input id="lgn-notes" className="input sm" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Billing and payout reports" />
        </div>
        <div>
          <div className="label">Agents allowed to use this login</div>
          <div className="pickbox">
            {agents.length === 0 ? (
              <span className="small muted">No agents yet.</span>
            ) : (
              agents.map((aid) => <MemberChip key={aid} m={{ type: "agent", id: aid }} on={picked.includes(aid)} onClick={() => flip(aid)} />)
            )}
          </div>
          <div className="hint">Only picked agents can use this login, and only on {host.trim() || "this host"} over https.</div>
        </div>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}
