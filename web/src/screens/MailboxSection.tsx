// SPDX-License-Identifier: AGPL-3.0-only
// Agent profile Mailbox section: friendly not-connected panel, clear status card with plain-English rules,
// and launch point for the guided setup wizard.
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type Agent, type Chat, type Mailbox, type MailboxOAuthProviders } from "../api.ts";
import { useBus, useStore } from "../store.tsx";
import { MailboxHeroIllustration } from "../ui/MailGuideIllustration.tsx";
import { MailProviderLogo } from "../ui/MailProviderLogo.tsx";
import { getMailProvider, matchProviderByHosts } from "../ui/mailProviders.ts";
import { Icon, MicrosoftMark, Toggle, Tri, ago, type Decision } from "../ui/ui.tsx";
import { chatTitle } from "./Chats.tsx";
import {
  MailboxWizard,
  createDraftFromMailbox,
  createEmptyMailboxDraft,
  type MailboxWizardDraft,
} from "./MailboxWizard.tsx";

function cap(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : "";
}

function mailboxOAuthErrorText(code: string): string {
  switch (code) {
    case "cancelled":
      return "Microsoft sign-in was cancelled.";
    case "state_invalid":
      return "That sign-in session expired. Try signing in again.";
    case "provider_disabled":
      return "Microsoft OAuth is not set up in Settings.";
    case "no_refresh_token":
      return "Microsoft did not grant offline access. Try signing in again and approve mail access.";
    case "wrong_account_type":
      return "That Microsoft account is not allowed by this workspace's tenant setting, or has no mailbox address.";
    case "missing_permissions":
      return "Mail permissions were not approved. Allow IMAP and SMTP access and try again.";
    case "account_mismatch":
      return "You signed in with a different Microsoft account. Sign in with the same mailbox address.";
    case "unauthorized":
      return "You do not have permission to connect a mailbox for this chat.";
    default:
      return "Could not connect the Microsoft mailbox. Try again.";
  }
}

function mailboxStatusMeta(mb: Mailbox): { cls: string; icon: string; label: string; needsAttention: boolean; needsReauth: boolean } {
  if (mb.oauthReauthRequired) {
    return { cls: "blocked", icon: "alert", label: "Needs attention: sign in again", needsAttention: true, needsReauth: true };
  }
  const hasErr = !!mb.lastError && (mb.state === "error" || (mb.state === "paused" && mb.failStreak > 0));
  if (hasErr || mb.state === "error") {
    return { cls: "blocked", icon: "alert", label: "Needs attention", needsAttention: true, needsReauth: false };
  }
  if (mb.state === "connected") return { cls: "done", icon: "check", label: "Connected", needsAttention: false, needsReauth: false };
  if (mb.state === "checking" || mb.state === "connecting") return { cls: "working", icon: "refresh", label: "Checking", needsAttention: false, needsReauth: false };
  return { cls: "off", icon: "pause", label: "Paused", needsAttention: false, needsReauth: false };
}

export function MailboxSection({
  a,
  chats,
  onChatCreated,
}: {
  a: Agent;
  chats: Chat[];
  onChatCreated?: (chat: Chat) => void;
}) {
  const { agent, chat, go, isBuilder, isAdmin, hosted, fail, toast } = useStore();
  const [mailbox, setMailbox] = useState<Mailbox | null>(null);
  const [policies, setPolicies] = useState<Record<string, Decision>>({});
  const [oauthProviders, setOauthProviders] = useState<MailboxOAuthProviders>({ microsoft: { configured: false } });
  const [oauthNotice, setOauthNotice] = useState<{ kind: "ok" | "err"; code: string } | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardDraft, setWizardDraft] = useState<MailboxWizardDraft | null>(null);
  const [allowFromEnabled, setAllowFromEnabled] = useState(false);
  const [allowFromDraft, setAllowFromDraft] = useState("");

  const selectableChats = useMemo(() => chats.filter((c) => c.kind !== "agents"), [chats]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const ok = params.get("mailbox_oauth");
    const err = params.get("mailbox_oauth_error");
    if (ok || err) {
      setOauthNotice(ok ? { kind: "ok", code: ok } : { kind: "err", code: err || "failed" });
      params.delete("mailbox_oauth");
      params.delete("mailbox_oauth_error");
      const nextSearch = params.toString();
      window.history.replaceState(null, "", window.location.pathname + (nextSearch ? `?${nextSearch}` : "") + window.location.hash);
    }
  }, [a.id]);

  const load = useCallback(() => {
    api
      .get<{ mailbox: Mailbox | null; policies: Record<string, Decision>; oauthProviders?: MailboxOAuthProviders }>(`/api/agents/${a.id}/mailbox`)
      .then((r) => {
        setMailbox(r.mailbox);
        setPolicies(r.policies ?? {});
        if (r.oauthProviders) setOauthProviders(r.oauthProviders);
        setAllowFromEnabled(!!r.mailbox?.allowFrom);
        setAllowFromDraft(r.mailbox?.allowFrom ?? "");
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
  }, [a.id]);

  useEffect(() => {
    setLoaded(false);
    setWizardOpen(false);
    setWizardDraft(null);
    load();
  }, [load]);

  useBus((e) => {
    if (e.type === "mailbox" && e.agentId === a.id) {
      setMailbox(e.mailbox);
      if (e.mailbox) {
        setAllowFromEnabled(!!e.mailbox.allowFrom);
        setAllowFromDraft(e.mailbox.allowFrom ?? "");
      }
    }
  });

  const openConnect = () => {
    setWizardDraft((cur) => cur ?? createEmptyMailboxDraft(a, selectableChats));
    setWizardOpen(true);
  };

  const openEdit = (mb: Mailbox, startStep: 1 | 2 | 3 | 4 | 5 = 3) => {
    setWizardDraft((cur) => (cur ? { ...cur, step: startStep } : createDraftFromMailbox(mb, startStep)));
    setWizardOpen(true);
  };

  const startMicrosoftOAuth = async (action: "convert" | "reauth") => {
    if (!mailbox || busy) return;
    setBusy(true);
    try {
      const r = await api.post<{ url: string }>(`/api/agents/${a.id}/mailbox/oauth/start`, {
        provider: "microsoft",
        action,
        chatId: mailbox.chatId,
      });
      window.location.assign(r.url);
    } catch (e) {
      fail(e);
      setBusy(false);
    }
  };

  const saveRulePatch = async (patch: Partial<Pick<Mailbox, "allowNewEmail" | "markRead" | "allowFrom">>, okMsg = "Saved") => {
    if (!mailbox) return;
    setBusy(true);
    try {
      const r = await api.put<{ mailbox: Mailbox; policies: Record<string, Decision> }>(`/api/agents/${a.id}/mailbox`, {
        chatId: mailbox.chatId,
        address: mailbox.address,
        username: mailbox.username,
        imapHost: mailbox.imapHost,
        imapPort: mailbox.imapPort,
        imapSecure: mailbox.imapSecure,
        smtpHost: mailbox.smtpHost,
        smtpPort: mailbox.smtpPort,
        smtpSecure: mailbox.smtpSecure,
        folder: mailbox.folder,
        mode: mailbox.mode,
        markRead: patch.markRead !== undefined ? patch.markRead : mailbox.markRead,
        allowNewEmail: patch.allowNewEmail !== undefined ? patch.allowNewEmail : mailbox.allowNewEmail,
        allowFrom: patch.allowFrom !== undefined ? patch.allowFrom : mailbox.allowFrom,
        instruction: mailbox.instruction,
        filterFrom: mailbox.filterFrom,
        filterSubject: mailbox.filterSubject,
        allowPrivateNet: hosted ? false : mailbox.allowPrivateNet,
        allowInsecure: hosted ? false : mailbox.allowInsecure,
      });
      setMailbox(r.mailbox);
      setPolicies(r.policies ?? {});
      setAllowFromEnabled(!!r.mailbox.allowFrom);
      setAllowFromDraft(r.mailbox.allowFrom);
      toast(okMsg);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const setPolicy = async (tool: string, decision: Decision) => {
    try {
      const r = await api.put<{ mailbox: Mailbox; policies: Record<string, Decision> }>(`/api/agents/${a.id}/mailbox/policies`, {
        policies: { [tool]: decision },
      });
      setPolicies(r.policies ?? {});
    } catch (e) {
      fail(e);
    }
  };

  const togglePause = async (pause: boolean) => {
    setBusy(true);
    try {
      const r = await api.post<{ mailbox: Mailbox }>(`/api/agents/${a.id}/mailbox/${pause ? "pause" : "resume"}`);
      setMailbox(r.mailbox);
      toast(pause ? "Mailbox paused" : "Mailbox resumed");
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!mailbox || !confirm(`Disconnect ${mailbox.address}? ${a.name} will stop receiving and sending emails.`)) return;
    setBusy(true);
    try {
      await api.del(`/api/agents/${a.id}/mailbox`);
      setMailbox(null);
      setPolicies({});
      setWizardDraft(null);
      setWizardOpen(false);
      toast("Mailbox removed");
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const replyPolicy = policies.email_reply ?? "ask";
  const askBeforeReplying = replyPolicy !== "allow";

  const deliveryChat = mailbox ? chat(mailbox.chatId) ?? chats.find((c) => c.id === mailbox.chatId) : undefined;
  const deliveryChatName = deliveryChat ? chatTitle(deliveryChat, agent) : "chat";
  const status = mailbox ? mailboxStatusMeta(mailbox) : null;
  const connectedProvider = mailbox ? getMailProvider(matchProviderByHosts(mailbox.imapHost, mailbox.smtpHost)) : null;
  const isOAuthMicrosoft = mailbox?.authKind === "oauth_microsoft";
  const isPasswordOutlook = !!mailbox && mailbox.authKind === "password" && connectedProvider?.id === "outlook";
  const msConfigured = !!oauthProviders.microsoft?.configured;

  const oauthBannerText =
    oauthNotice?.kind === "ok"
      ? oauthNotice.code === "converted"
        ? `Switched ${mailbox?.address || "this mailbox"} to Sign in with Microsoft.`
        : oauthNotice.code === "reconnected"
          ? `Signed in again as ${mailbox?.address || "this mailbox"}.`
          : `Connected ${mailbox?.address || "this mailbox"} with Microsoft.`
      : oauthNotice?.kind === "err"
        ? mailboxOAuthErrorText(oauthNotice.code)
        : "";

  return (
    <>
      <div className="sect">Mailbox</div>
      {oauthNotice && (
        <div className={`oauth-banner ${oauthNotice.kind}`} role="status" style={{ marginTop: 0, marginBottom: 12 }}>
          <Icon n={oauthNotice.kind === "ok" ? "check" : "alert"} size="sm" />
          <span className="grow">{oauthBannerText}</span>
          <button type="button" className="btn icon ghost sm" aria-label="Dismiss" onClick={() => setOauthNotice(null)}>
            <Icon n="x" size="sm" />
          </button>
        </div>
      )}
      {!loaded ? (
        <div className="mb-card small muted">Loading...</div>
      ) : mailbox && status && connectedProvider ? (
        <div className="mb-card mb-connected-card">
          <div className="mb-conn-top">
            {isOAuthMicrosoft ? (
              <span className="mb-prov-tile logo" role="img" aria-label="Microsoft" title="Microsoft">
                <MicrosoftMark size={24} />
              </span>
            ) : (
              <MailProviderLogo provider={connectedProvider} />
            )}
            <div className="mb-conn-info">
              <div className="mb-conn-addr-row">
                <div className="mb-address-lg">{mailbox.address}</div>
                <span className={`status ${status.cls}`}>
                  <Icon n={status.icon} />
                  {status.label}
                </span>
              </div>
              {isOAuthMicrosoft && (
                <div className="mb-oauth-sub">
                  <span className="mb-oauth-pill">Signed in with Microsoft</span>
                </div>
              )}
              <div className="small muted mb-conn-meta">
                Emails arrive in{" "}
                <button type="button" className="linkbtn mb-chat-link" onClick={() => go(`/chats/${mailbox.chatId}`)}>
                  {deliveryChatName}
                </button>
                {" · "}
                {mailbox.lastEmailAt
                  ? `Last email ${ago(mailbox.lastEmailAt)}`
                  : mailbox.lastCheckedAt
                    ? `Checked ${ago(mailbox.lastCheckedAt)}`
                    : "Waiting for new emails"}
              </div>
            </div>
          </div>

          {status.needsAttention && (
            <div className="mb-attn-box">
              <div className="grow" style={{ minWidth: 0 }}>
                <div className="mb-attn-title">
                  {status.needsReauth
                    ? "Needs attention: sign in again"
                    : mailbox.lastErrorAdvice?.summary || "There is a problem connecting to this mailbox."}
                </div>
                <div className="small">
                  {status.needsReauth
                    ? "Microsoft access expired or was revoked. Sign in again to reconnect this mailbox."
                    : mailbox.lastErrorAdvice?.fix}
                </div>
              </div>
              {isBuilder &&
                (status.needsReauth ? (
                  msConfigured ? (
                    <button
                      type="button"
                      className="btn sm primary"
                      disabled={busy}
                      onClick={() => void startMicrosoftOAuth("reauth")}
                    >
                      Sign in again
                    </button>
                  ) : isAdmin ? (
                    <button type="button" className="btn sm primary" onClick={() => go("/settings/oauth")}>
                      Open Settings
                    </button>
                  ) : null
                ) : (
                  <button type="button" className="btn sm primary" disabled={busy} onClick={() => openEdit(mailbox, 3)}>
                    Fix
                  </button>
                ))}
            </div>
          )}

          {isPasswordOutlook && (
            <div className="mb-oauth-upgrade">
              <div className="grow small" style={{ minWidth: 0 }}>
                Microsoft no longer accepts passwords for most Outlook accounts.
              </div>
              {isBuilder &&
                (msConfigured ? (
                  <button
                    type="button"
                    className="btn sm mb-ms-btn-sm"
                    disabled={busy}
                    onClick={() => void startMicrosoftOAuth("convert")}
                  >
                    <MicrosoftMark size={15} />
                    <span>Sign in with Microsoft</span>
                  </button>
                ) : isAdmin ? (
                  <button type="button" className="btn sm soft" onClick={() => go("/settings/oauth")}>
                    Set up Microsoft in Settings
                  </button>
                ) : (
                  <span className="small muted">Ask an admin to set up Microsoft in Settings.</span>
                ))}
            </div>
          )}

          <div className="mb-today-grid">
            <div className="mb-today-tile">
              <span className="mb-today-num num">{mailbox.receivedToday ?? 0}</span>
              <span className="small muted">Received today</span>
            </div>
            <div className="mb-today-tile">
              <span className="mb-today-num num">{mailbox.sentToday ?? 0}</span>
              <span className="small muted">Sent today</span>
            </div>
          </div>

          <div className="mb-subpanel col" style={{ gap: 12 }}>
            <div className="mb-rules-head">Rules</div>

            <div className="mb-rule-row">
              <div className="grow">
                <div className="mb-rule-label">Ask me before replying</div>
                <div className="small muted">
                  {replyPolicy === "block"
                    ? "Replies are currently blocked in Advanced rules."
                    : `Reviews ${a.name}'s draft in chat before sending.`}
                </div>
              </div>
              {isBuilder ? (
                <Toggle
                  on={askBeforeReplying}
                  disabled={busy}
                  label="Ask me before replying"
                  onChange={(on) => setPolicy("email_reply", on ? "ask" : "allow")}
                />
              ) : (
                <span className="small muted">{askBeforeReplying ? "On" : "Off"}</span>
              )}
            </div>

            <div className="mb-rule-row">
              <div className="grow">
                <div className="mb-rule-label">Allow new emails to anyone</div>
                <div className="small muted">
                  Off by default: {a.name} can only reply to emails it received.
                </div>
              </div>
              {isBuilder ? (
                <Toggle
                  on={mailbox.allowNewEmail}
                  disabled={busy}
                  label="Allow new emails to anyone"
                  onChange={(on) => saveRulePatch({ allowNewEmail: on })}
                />
              ) : (
                <span className="small muted">{mailbox.allowNewEmail ? "On" : "Off"}</span>
              )}
            </div>

            <div className="col" style={{ gap: 8 }}>
              <div className="mb-rule-row">
                <div className="grow">
                  <div className="mb-rule-label">Only accept email from…</div>
                  <div className="small muted">
                    {mailbox.allowFrom ? `Allowed: ${mailbox.allowFrom}` : "Accepts email from any sender."}
                  </div>
                </div>
                {isBuilder ? (
                  <Toggle
                    on={allowFromEnabled}
                    disabled={busy}
                    label="Only accept email from specific senders"
                    onChange={(on) => {
                      setAllowFromEnabled(on);
                      if (!on && mailbox.allowFrom) {
                        setAllowFromDraft("");
                        void saveRulePatch({ allowFrom: "" }, "Sender filter cleared");
                      }
                    }}
                  />
                ) : (
                  <span className="small muted">{mailbox.allowFrom ? "On" : "Off"}</span>
                )}
              </div>
              {isBuilder && allowFromEnabled && (
                <div className="row mb-allowfrom-row" style={{ gap: 8 }}>
                  <input
                    className="input sm grow"
                    aria-label="Allowed senders or domains"
                    value={allowFromDraft}
                    onChange={(e) => setAllowFromDraft(e.target.value)}
                    placeholder="acme.com, vip@client.co"
                  />
                  <button
                    type="button"
                    className="btn sm primary"
                    disabled={busy || allowFromDraft.trim() === mailbox.allowFrom}
                    onClick={() => saveRulePatch({ allowFrom: allowFromDraft.trim() }, "Sender filter saved")}
                  >
                    Save
                  </button>
                </div>
              )}
            </div>

            <div className="mb-rule-row">
              <div className="grow">
                <div className="mb-rule-label">Mark as read when delivered</div>
                <div className="small muted">Keep emails unread in the mailbox unless turned on.</div>
              </div>
              {isBuilder ? (
                <Toggle
                  on={mailbox.markRead}
                  disabled={busy}
                  label="Mark as read when delivered"
                  onChange={(on) => saveRulePatch({ markRead: on })}
                />
              ) : (
                <span className="small muted">{mailbox.markRead ? "On" : "Off"}</span>
              )}
            </div>
          </div>

          <details className="mb-details">
            <summary>Advanced</summary>
            <div className="mb-details-body col" style={{ gap: 10 }}>
              <div className="small muted">
                Tool permissions underneath the switches above.
              </div>
              {(
                [
                  ["email_reply", "Reply to emails", "ask"],
                  ["email_send", "Send new emails", "ask"],
                  ["email_list", "List delivered emails", "allow"],
                  ["email_get", "Read delivered emails", "allow"],
                ] as const
              ).map(([tool, label, fallback]) => (
                <div key={tool} className="row" style={{ gap: 10, flexWrap: "wrap" }}>
                  <div className="grow">
                    <div className="small" style={{ fontWeight: 500 }}>
                      {label}
                    </div>
                    <code className="tool" style={{ fontSize: 11.5 }}>
                      {tool}
                    </code>
                  </div>
                  {isBuilder ? (
                    <Tri value={policies[tool] ?? fallback} onChange={(d) => setPolicy(tool, d)} />
                  ) : (
                    <span className="small muted">{cap(policies[tool] ?? fallback)}</span>
                  )}
                </div>
              ))}
              <div className="small muted mono" style={{ paddingTop: 4 }}>
                IMAP: {mailbox.imapHost}:{mailbox.imapPort} · SMTP: {mailbox.smtpHost}:{mailbox.smtpPort} · Folder: {mailbox.folder}
              </div>
            </div>
          </details>

          {isBuilder && (
            <div className="row mb-form-actions" style={{ gap: 8, flexWrap: "wrap" }}>
              {status.needsReauth ? null : mailbox.pausedAt || mailbox.state === "paused" ? (
                <button type="button" className="btn sm primary" disabled={busy} onClick={() => togglePause(false)}>
                  <Icon n="play" size="sm" />
                  Resume
                </button>
              ) : (
                <button type="button" className="btn sm soft" disabled={busy} onClick={() => togglePause(true)}>
                  <Icon n="pause" size="sm" />
                  Pause
                </button>
              )}
              <button type="button" className="btn sm" disabled={busy} onClick={() => openEdit(mailbox, 3)}>
                Edit
              </button>
              <button type="button" className="btn sm ghost danger" style={{ marginLeft: "auto" }} disabled={busy} onClick={remove}>
                Remove
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="mb-card mb-empty-card">
          <div className="mb-empty-top">
            <MailboxHeroIllustration />
            <div className="mb-empty-copy">
              <h3 className="mb-empty-title">Give {a.name} an email address</h3>
              <ul className="mb-benefits">
                <li>
                  <span className="mb-benefit-ic" aria-hidden="true">
                    <Icon n="mail" size="sm" />
                  </span>
                  <span>New emails arrive in a chat.</span>
                </li>
                <li>
                  <span className="mb-benefit-ic" aria-hidden="true">
                    <Icon n="edit" size="sm" />
                  </span>
                  <span>{a.name} drafts replies.</span>
                </li>
                <li>
                  <span className="mb-benefit-ic" aria-hidden="true">
                    <Icon n="shield" size="sm" />
                  </span>
                  <span>Nothing is sent without your OK.</span>
                </li>
              </ul>
              {isBuilder ? (
                <div className="mb-empty-cta">
                  <button type="button" className="btn primary" onClick={openConnect}>
                    Connect a mailbox
                  </button>
                </div>
              ) : (
                <div className="small muted" style={{ marginTop: 6 }}>
                  Ask a builder or admin to connect a mailbox.
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {wizardOpen && wizardDraft && (
        <MailboxWizard
          agent={a}
          existing={mailbox}
          chats={selectableChats}
          oauthProviders={oauthProviders}
          draft={wizardDraft}
          onDraftChange={setWizardDraft}
          onClose={() => setWizardOpen(false)}
          onSaved={(savedMb, savedPolicies, createdChat) => {
            setMailbox(savedMb);
            setPolicies(savedPolicies);
            setAllowFromEnabled(!!savedMb.allowFrom);
            setAllowFromDraft(savedMb.allowFrom);
            setWizardDraft(null);
            setWizardOpen(false);
            if (createdChat) onChatCreated?.(createdChat);
          }}
        />
      )}
    </>
  );
}
