// SPDX-License-Identifier: AGPL-3.0-only
// Guided 5-step setup wizard for connecting or editing an agent's IMAP/SMTP mailbox.
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import {
  api,
  type Agent,
  type Chat,
  type Mailbox,
  type MailboxOAuthProviders,
  type MailboxTestResult,
  type MailProviderId,
} from "../api.ts";
import { useStore } from "../store.tsx";
import {
  DEFAULT_MAILBOX_INSTRUCTION,
  MAIL_PROVIDERS,
  MAILBOX_INSTRUCTION_PRESETS,
  cleanAppPassword,
  getMailProvider,
  matchProviderByHosts,
} from "../ui/mailProviders.ts";
import { Lightbox, type LightboxImage } from "../ui/Lightbox.tsx";
import { GuideIllustration } from "../ui/MailGuideIllustration.tsx";
import { MailProviderLogo } from "../ui/MailProviderLogo.tsx";
import { formatMailGuideCaption, getMailGuideShot, hasIllustrationStep, type MailGuideShot } from "../ui/mailGuideShots.ts";
import { Icon, MicrosoftMark, Seg, type Decision } from "../ui/ui.tsx";
import { chatTitle } from "./Chats.tsx";

export interface MailboxWizardDraft {
  step: 1 | 2 | 3 | 4 | 5;
  providerId: MailProviderId;
  address: string;
  username: string;
  imapHost: string;
  imapPort: string;
  imapSecure: boolean;
  smtpHost: string;
  smtpPort: string;
  smtpSecure: boolean;
  chatMode: "existing" | "new";
  chatId: string;
  newChatName: string;
  instruction: string;
  folder: string;
  mode: "all" | "unread_only";
  allowFrom: string;
  filterFrom: string;
  filterSubject: string;
  markRead: boolean;
  allowNewEmail: boolean;
  allowPrivateNet: boolean;
  allowInsecure: boolean;
}

export function createEmptyMailboxDraft(agent: Agent, chats: Chat[]): MailboxWizardDraft {
  const gmail = getMailProvider("gmail");
  return {
    step: 1,
    providerId: "gmail",
    address: "",
    username: "",
    imapHost: gmail.imapHost,
    imapPort: String(gmail.imapPort),
    imapSecure: gmail.imapSecure,
    smtpHost: gmail.smtpHost,
    smtpPort: String(gmail.smtpPort),
    smtpSecure: gmail.smtpSecure,
    chatMode: chats.length > 0 ? "existing" : "new",
    chatId: chats[0]?.id ?? "",
    newChatName: `${agent.name} inbox`,
    instruction: DEFAULT_MAILBOX_INSTRUCTION,
    folder: "INBOX",
    mode: "all",
    allowFrom: "",
    filterFrom: "",
    filterSubject: "",
    markRead: false,
    allowNewEmail: false,
    allowPrivateNet: false,
    allowInsecure: false,
  };
}

export function createDraftFromMailbox(mb: Mailbox, startStep: 1 | 2 | 3 | 4 | 5 = 3): MailboxWizardDraft {
  return {
    step: startStep,
    providerId: matchProviderByHosts(mb.imapHost, mb.smtpHost),
    address: mb.address,
    username: mb.username,
    imapHost: mb.imapHost,
    imapPort: String(mb.imapPort),
    imapSecure: mb.imapSecure,
    smtpHost: mb.smtpHost,
    smtpPort: String(mb.smtpPort),
    smtpSecure: mb.smtpSecure,
    chatMode: "existing",
    chatId: mb.chatId,
    newChatName: "",
    instruction: mb.instruction || DEFAULT_MAILBOX_INSTRUCTION,
    folder: mb.folder || "INBOX",
    mode: mb.mode,
    allowFrom: mb.allowFrom,
    filterFrom: mb.filterFrom,
    filterSubject: mb.filterSubject,
    markRead: mb.markRead,
    allowNewEmail: mb.allowNewEmail,
    allowPrivateNet: mb.allowPrivateNet,
    allowInsecure: mb.allowInsecure,
  };
}

const STEP_TITLES: Record<1 | 2 | 3 | 4 | 5, string> = {
  1: "Where is the mailbox?",
  2: "Get an app password",
  3: "Enter the details",
  4: "Where should emails go?",
  5: "Test connection",
};

export function MailboxWizard({
  agent: a,
  existing,
  chats,
  oauthProviders,
  draft,
  onDraftChange,
  onClose,
  onSaved,
}: {
  agent: Agent;
  existing: Mailbox | null;
  chats: Chat[];
  oauthProviders?: MailboxOAuthProviders;
  draft: MailboxWizardDraft;
  onDraftChange: (next: MailboxWizardDraft) => void;
  onClose: () => void;
  onSaved: (mailbox: Mailbox, policies: Record<string, Decision>, createdChat?: Chat) => void;
}) {
  const { agent, hosted, isAdmin, go, fail, toast, reloadChats } = useStore();
  // Password is kept only while the modal is open, never persisted when closed.
  const [password, setPassword] = useState("");
  const [showPass, setShowPass] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<MailboxTestResult | null>(null);
  const [testError, setTestError] = useState("");
  const [saving, setSaving] = useState(false);
  const [oauthStarting, setOauthStarting] = useState(false);
  const [copiedPerm, setCopiedPerm] = useState<string | null>(null);
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  const provider = getMailProvider(draft.providerId);
  const step = draft.step;
  const isOAuthProvider = provider.authMode === "oauth";
  const isEditingOAuth = !!existing && existing.authKind !== "password";
  const oauthConfigured = provider.oauthProvider === "microsoft" ? !!oauthProviders?.microsoft?.configured : false;
  const totalSteps = isOAuthProvider ? 2 : 5;

  const stepShots: (MailGuideShot | null)[] = provider.steps.map((s) => getMailGuideShot(provider, s.number));
  const showIllustrationNotice = hasIllustrationStep(provider);
  const hasAnyShot = stepShots.some(Boolean);
  const lightboxImages: LightboxImage[] = [];
  const stepLightboxIndex: (number | null)[] = stepShots.map((shot, idx) => {
    if (!shot) return null;
    const pos = lightboxImages.length;
    lightboxImages.push({
      src: shot.src,
      name: `Step ${provider.steps[idx].number}: ${shot.alt}`,
      downloadUrl: shot.src,
    });
    return pos;
  });

  const setDraft = useCallback(
    (patch: Partial<MailboxWizardDraft>) => {
      onDraftChange({ ...draft, ...patch });
    },
    [draft, onDraftChange],
  );

  // Close on Escape (only when the screenshot lightbox is not open on top)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && lightboxIdx === null) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, lightboxIdx]);

  // Reset lightbox when changing steps or providers
  useEffect(() => {
    setLightboxIdx(null);
  }, [step, draft.providerId]);

  // Scroll modal body to top when changing steps
  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [step]);

  const selectProvider = (pid: MailProviderId) => {
    const p = getMailProvider(pid);
    if (pid === "other") {
      setDraft({
        providerId: pid,
        imapHost: existing && matchProviderByHosts(existing.imapHost, existing.smtpHost) === "other" ? existing.imapHost : "",
        imapPort: "993",
        imapSecure: true,
        smtpHost: existing && matchProviderByHosts(existing.imapHost, existing.smtpHost) === "other" ? existing.smtpHost : "",
        smtpPort: "465",
        smtpSecure: true,
      });
      return;
    }
    setDraft({
      providerId: pid,
      imapHost: p.imapHost,
      imapPort: String(p.imapPort),
      imapSecure: p.imapSecure,
      smtpHost: p.smtpHost,
      smtpPort: String(p.smtpPort),
      smtpSecure: p.smtpSecure,
    });
  };

  const hostsChanged =
    !!existing &&
    (draft.imapHost.trim().toLowerCase() !== existing.imapHost.toLowerCase() ||
      draft.smtpHost.trim().toLowerCase() !== existing.smtpHost.toLowerCase());

  const hasPasswordOrSaved = !!password.trim() || (!!existing?.hasPassword && !hostsChanged);
  const emailLooksOk = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(draft.address.trim());
  const detailsValid =
    emailLooksOk &&
    !!draft.imapHost.trim() &&
    !!draft.smtpHost.trim() &&
    hasPasswordOrSaved;

  const chatValid =
    draft.chatMode === "new" ? draft.newChatName.trim().length > 0 : !!draft.chatId;

  const runTest = useCallback(async () => {
    setTesting(true);
    setTestResult(null);
    setTestError("");
    try {
      const r = await api.post<MailboxTestResult>(`/api/agents/${a.id}/mailbox/test`, {
        provider: draft.providerId,
        address: draft.address.trim(),
        username: (draft.username || draft.address).trim(),
        ...(password ? { password } : {}),
        imapHost: draft.imapHost.trim(),
        imapPort: Number(draft.imapPort) || 993,
        imapSecure: draft.imapSecure,
        smtpHost: draft.smtpHost.trim(),
        smtpPort: Number(draft.smtpPort) || 465,
        smtpSecure: draft.smtpSecure,
        folder: draft.folder.trim() || "INBOX",
        allowPrivateNet: hosted ? false : draft.allowPrivateNet,
        allowInsecure: hosted ? false : draft.allowInsecure,
      });
      setTestResult(r);
    } catch (e) {
      setTestError((e as Error).message || "Could not test the connection");
    } finally {
      setTesting(false);
    }
  }, [a.id, draft, hosted, password]);

  // Run connection test automatically on entering Step 5
  const ranStep5Ref = useRef(false);
  useEffect(() => {
    if (step === 5 && !ranStep5Ref.current) {
      ranStep5Ref.current = true;
      void runTest();
    } else if (step !== 5) {
      ranStep5Ref.current = false;
    }
  }, [step, runTest]);

  const goTo = (nextStep: 1 | 2 | 3 | 4 | 5) => {
    if (nextStep !== 5) {
      setTestResult(null);
      setTestError("");
    }
    setDraft({ step: nextStep });
  };

  const handleNext = () => {
    if (step === 1) goTo(2);
    else if (step === 2) goTo(3);
    else if (step === 3 && detailsValid) goTo(4);
    else if (step === 4 && chatValid) goTo(5);
  };

  const handleBack = () => {
    if (step > 1) goTo((step - 1) as 1 | 2 | 3 | 4);
  };

  const copyPermission = async (perm: string) => {
    try {
      await navigator.clipboard.writeText(perm);
      setCopiedPerm(perm);
      toast("Permission copied");
      setTimeout(() => setCopiedPerm((cur) => (cur === perm ? null : cur)), 2000);
    } catch {
      toast("Select the permission and copy it", true);
    }
  };

  const startOAuthSignIn = async (action: "connect" | "convert" | "reauth") => {
    if (oauthStarting) return;
    setOauthStarting(true);
    try {
      let targetChatId = draft.chatId || existing?.chatId || "";
      if (!isEditingOAuth && draft.chatMode === "new") {
        const res = await api.post<{ chat: Chat }>("/api/chats", {
          name: draft.newChatName.trim(),
          agents: [a.id],
        });
        targetChatId = res.chat.id;
        await reloadChats();
      }
      const r = await api.post<{ url: string }>(`/api/agents/${a.id}/mailbox/oauth/start`, {
        provider: provider.oauthProvider ?? "microsoft",
        action,
        chatId: targetChatId,
        instruction: draft.instruction.trim() || DEFAULT_MAILBOX_INSTRUCTION,
        folder: draft.folder.trim() || "INBOX",
        mode: draft.mode,
        allowFrom: draft.allowFrom.trim(),
        markRead: draft.markRead,
        allowNewEmail: draft.allowNewEmail,
        filterFrom: draft.filterFrom.trim(),
        filterSubject: draft.filterSubject.trim(),
      });
      window.location.assign(r.url);
    } catch (e) {
      fail(e);
      setOauthStarting(false);
    }
  };

  const handleSaveOAuthEdit = async () => {
    if (!existing) return;
    setSaving(true);
    try {
      const r = await api.put<{ mailbox: Mailbox; policies: Record<string, Decision> }>(`/api/agents/${a.id}/mailbox`, {
        chatId: draft.chatId || existing.chatId,
        address: existing.address,
        username: existing.username,
        imapHost: existing.imapHost,
        imapPort: existing.imapPort,
        imapSecure: existing.imapSecure,
        smtpHost: existing.smtpHost,
        smtpPort: existing.smtpPort,
        smtpSecure: existing.smtpSecure,
        folder: draft.folder.trim() || "INBOX",
        mode: draft.mode,
        markRead: draft.markRead,
        allowNewEmail: draft.allowNewEmail,
        allowFrom: draft.allowFrom.trim(),
        instruction: draft.instruction.trim() || DEFAULT_MAILBOX_INSTRUCTION,
        filterFrom: draft.filterFrom.trim(),
        filterSubject: draft.filterSubject.trim(),
      });
      toast("Mailbox updated");
      onSaved(r.mailbox, r.policies ?? {});
    } catch (e) {
      fail(e);
    } finally {
      setSaving(false);
    }
  };

  const handleFinish = async () => {
    setSaving(true);
    try {
      let targetChatId = draft.chatId;
      let createdChat: Chat | undefined;
      if (draft.chatMode === "new") {
        const res = await api.post<{ chat: Chat }>("/api/chats", {
          name: draft.newChatName.trim(),
          agents: [a.id],
        });
        createdChat = res.chat;
        targetChatId = res.chat.id;
        await reloadChats();
      }
      const r = await api.put<{ mailbox: Mailbox; policies: Record<string, Decision> }>(`/api/agents/${a.id}/mailbox`, {
        chatId: targetChatId,
        address: draft.address.trim(),
        username: (draft.username || draft.address).trim(),
        ...(password ? { password } : {}),
        imapHost: draft.imapHost.trim(),
        imapPort: Number(draft.imapPort) || 993,
        imapSecure: draft.imapSecure,
        smtpHost: draft.smtpHost.trim(),
        smtpPort: Number(draft.smtpPort) || 465,
        smtpSecure: draft.smtpSecure,
        folder: draft.folder.trim() || "INBOX",
        mode: draft.mode,
        markRead: draft.markRead,
        allowNewEmail: draft.allowNewEmail,
        allowFrom: draft.allowFrom.trim(),
        instruction: draft.instruction.trim() || DEFAULT_MAILBOX_INSTRUCTION,
        filterFrom: draft.filterFrom.trim(),
        filterSubject: draft.filterSubject.trim(),
        allowPrivateNet: hosted ? false : draft.allowPrivateNet,
        allowInsecure: hosted ? false : draft.allowInsecure,
      });
      toast(existing ? "Mailbox updated" : "Mailbox connected");
      onSaved(r.mailbox, r.policies ?? {}, createdChat);
    } catch (e) {
      fail(e);
    } finally {
      setSaving(false);
    }
  };

  const stepTitle = isEditingOAuth ? "Mailbox settings" : step === 2 ? provider.guideTitle : STEP_TITLES[step];

  // Pick the primary failure advice to show on Step 5
  const primaryAdvice =
    testResult && !testResult.ok
      ? (!testResult.imap.ok ? testResult.imap.advice : undefined) ??
        (!testResult.smtp.ok ? testResult.smtp.advice : undefined)
      : undefined;

  return (
    <>
    <div className="overlay mb-wiz-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal mb-wizard" role="dialog" aria-modal="true" aria-labelledby="mb-wiz-title">
        <div className="mb-wiz-head">
          <div className="row" style={{ gap: 12 }}>
            {isEditingOAuth ? (
              <span className="mb-prov-tile logo" role="img" aria-label="Microsoft" title="Microsoft">
                <MicrosoftMark size={24} />
              </span>
            ) : (
              step >= 2 && <MailProviderLogo provider={provider} />
            )}
            <div className="grow" style={{ minWidth: 0 }}>
              <b id="mb-wiz-title" className="mb-wiz-title">
                {stepTitle}
              </b>
              {(isEditingOAuth || step >= 3) && <div className="small muted">{provider.name}</div>}
            </div>
            <button type="button" className="btn icon ghost" aria-label="Close" onClick={onClose}>
              <Icon n="x" />
            </button>
          </div>
          {!isEditingOAuth && (
            <div
              className="mb-wiz-progress"
              style={{ "--steps": String(totalSteps) } as CSSProperties}
              role="progressbar"
              aria-label={`Step ${Math.min(step, totalSteps)} of ${totalSteps}`}
              aria-valuenow={Math.min(step, totalSteps)}
              aria-valuemin={1}
              aria-valuemax={totalSteps}
            >
              {Array.from({ length: totalSteps }, (_, i) => i + 1).map((n) => (
                <span key={n} className={"mb-wiz-seg" + (n <= step ? " on" : "")} />
              ))}
            </div>
          )}
        </div>

        <div className="modal-b mb-wiz-body" ref={bodyRef}>
          {isEditingOAuth && existing && (
            <div className="form" style={{ gap: 16 }}>
              <div className="mb-oauth-acct">
                <div className="grow" style={{ minWidth: 0 }}>
                  <div className="small muted">Signed in with Microsoft</div>
                  <div className="mb-oauth-acct-addr">{existing.address}</div>
                </div>
                <span className="status done">Verified</span>
              </div>

              <div className="col" style={{ gap: 8 }}>
                <label className="label" htmlFor="mb-chat" style={{ marginBottom: 0 }}>
                  Chat for incoming emails
                </label>
                <select
                  id="mb-chat"
                  className="input sm"
                  aria-label="Delivery chat"
                  value={draft.chatId}
                  onChange={(e) => setDraft({ chatId: e.target.value })}
                >
                  <option value="">Pick a chat</option>
                  {chats.map((c) => (
                    <option key={c.id} value={c.id}>
                      {chatTitle(c, agent)}
                    </option>
                  ))}
                </select>
              </div>

              <div className="col" style={{ gap: 8 }}>
                <label className="label" htmlFor="mb-inst" style={{ marginBottom: 0 }}>
                  What should {a.name} do when an email arrives?
                </label>
                <div className="mb-inst-presets" role="group" aria-label="Example instructions">
                  {MAILBOX_INSTRUCTION_PRESETS.map((preset) => {
                    const active = draft.instruction.trim() === preset.text;
                    return (
                      <button
                        key={preset.label}
                        type="button"
                        className={"mb-inst-chip" + (active ? " on" : "")}
                        onClick={() => setDraft({ instruction: preset.text })}
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                </div>
                <textarea
                  id="mb-inst"
                  className="input"
                  style={{ minHeight: 88 }}
                  value={draft.instruction}
                  onChange={(e) => setDraft({ instruction: e.target.value })}
                />
              </div>

              <details className="mb-details">
                <summary>Folder and sync</summary>
                <div className="mb-details-body field-row">
                  <div>
                    <label className="label" htmlFor="mb-folder">
                      Folder
                    </label>
                    <input
                      id="mb-folder"
                      className="input sm"
                      value={draft.folder}
                      onChange={(e) => setDraft({ folder: e.target.value })}
                      placeholder="INBOX"
                    />
                  </div>
                  <div>
                    <label className="label">New mail</label>
                    <Seg
                      full
                      value={draft.mode}
                      options={[
                        ["all", "All new"],
                        ["unread_only", "Unread only"],
                      ]}
                      onChange={(v) => setDraft({ mode: v })}
                    />
                  </div>
                </div>
              </details>
            </div>
          )}

          {!isEditingOAuth && step === 1 && (
            <div className="col" style={{ gap: 14 }}>
              <p className="small muted">Pick where {a.name}&apos;s email account lives. We fill in the server settings for you.</p>
              <div className="mb-prov-grid" role="group" aria-label="Email providers">
                {MAIL_PROVIDERS.map((p) => {
                  const selected = draft.providerId === p.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      className={"mb-prov-card" + (selected ? " on" : "")}
                      aria-pressed={selected}
                      onClick={() => selectProvider(p.id)}
                    >
                      <MailProviderLogo provider={p} />
                      <span className="mb-prov-text">
                        <b>{p.name}</b>
                        <span className="small muted">{p.subtitle}</span>
                      </span>
                      <span className={"mb-prov-check" + (selected ? " on" : "")} aria-hidden="true">
                        {selected && <Icon n="check" size="sm" />}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {!isEditingOAuth && step === 2 && isOAuthProvider && (
            <div className="col" style={{ gap: 14 }}>
              {!oauthConfigured && (
                <div className="mb-oauth-setup-box">
                  <div className="grow" style={{ minWidth: 0 }}>
                    <div className="mb-oauth-setup-title">Microsoft OAuth is not set up yet.</div>
                    <div className="small">
                      {isAdmin
                        ? "Add your workspace's Microsoft app in Settings first, then come back to sign in."
                        : "Ask an admin to add a Microsoft app in Settings, Sign-in and app connections."}
                    </div>
                  </div>
                  {isAdmin && (
                    <button
                      type="button"
                      className="btn sm primary"
                      onClick={() => {
                        onClose();
                        go("/settings/oauth");
                      }}
                    >
                      Open Settings
                    </button>
                  )}
                </div>
              )}

              <div className="mb-guide-list">
                {provider.steps
                  .filter((s) => !s.onlyWhenProviderUnconfigured || !oauthConfigured)
                  .map((s) => (
                    <div key={s.number} className="mb-guide-card">
                      <div className="mb-guide-copy">
                        <div className="mb-guide-step-row">
                          {!oauthConfigured && (
                            <span className="mb-step-num" aria-hidden="true">
                              {s.number}
                            </span>
                          )}
                          <p className="mb-guide-text">{s.text}</p>
                        </div>
                        {s.onlyWhenProviderUnconfigured && isAdmin && (
                          <button
                            type="button"
                            className="btn sm soft mb-ext-link"
                            onClick={() => {
                              onClose();
                              go("/settings/oauth");
                            }}
                          >
                            Sign-in and app connections
                            <Icon n="arrow" size="sm" />
                          </button>
                        )}
                      </div>
                      <div className="mb-guide-media">
                        <div className="mb-guide-art">
                          <GuideIllustration scene={s.scene} />
                        </div>
                      </div>
                      {s.permissions && s.permissions.length > 0 && (
                        <div className="mb-perm-wrap">
                          <div className="small muted">Add these two permissions in Microsoft Entra:</div>
                          <div className="mb-perm-list">
                            {s.permissions.map((perm, idx) => (
                              <div key={perm} className="copy-row">
                                <input
                                  className="input sm mono oauth-copy-input"
                                  readOnly
                                  aria-label={`Microsoft mailbox permission ${idx + 1}`}
                                  value={perm}
                                  onFocus={(e) => e.currentTarget.select()}
                                />
                                <button type="button" className="btn sm" onClick={() => copyPermission(perm)}>
                                  {copiedPerm === perm ? "Copied" : "Copy"}
                                </button>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  ))}
              </div>

              {oauthConfigured && (
                <>
                  <div className="mb-subpanel col" style={{ gap: 12 }}>
                    <div className="col" style={{ gap: 8 }}>
                      <label className="label" style={{ marginBottom: 0 }}>
                        Chat for incoming emails
                      </label>
                      {chats.length > 0 && (
                        <Seg
                          full
                          value={draft.chatMode}
                          options={[
                            ["existing", "Pick an existing chat"],
                            ["new", "Create a new chat"],
                          ]}
                          onChange={(v) => setDraft({ chatMode: v })}
                        />
                      )}

                      {draft.chatMode === "existing" && chats.length > 0 ? (
                        <select
                          id="mb-chat"
                          className="input sm"
                          aria-label="Delivery chat"
                          value={draft.chatId}
                          onChange={(e) => setDraft({ chatId: e.target.value })}
                        >
                          <option value="">Pick a chat</option>
                          {chats.map((c) => (
                            <option key={c.id} value={c.id}>
                              {chatTitle(c, agent)}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <div>
                          <input
                            id="mb-new-chat"
                            className="input sm"
                            aria-label="New chat name"
                            value={draft.newChatName}
                            onChange={(e) => setDraft({ newChatName: e.target.value })}
                            placeholder={`${a.name} inbox`}
                          />
                          <div className="hint">We will create this chat and add {a.name} to it.</div>
                        </div>
                      )}
                    </div>

                    <div className="col" style={{ gap: 8 }}>
                      <label className="label" htmlFor="mb-inst" style={{ marginBottom: 0 }}>
                        What should {a.name} do when an email arrives?
                      </label>
                      <div className="mb-inst-presets" role="group" aria-label="Example instructions">
                        {MAILBOX_INSTRUCTION_PRESETS.map((preset) => {
                          const active = draft.instruction.trim() === preset.text;
                          return (
                            <button
                              key={preset.label}
                              type="button"
                              className={"mb-inst-chip" + (active ? " on" : "")}
                              onClick={() => setDraft({ instruction: preset.text })}
                            >
                              {preset.label}
                            </button>
                          );
                        })}
                      </div>
                      <textarea
                        id="mb-inst"
                        className="input"
                        style={{ minHeight: 72 }}
                        value={draft.instruction}
                        onChange={(e) => setDraft({ instruction: e.target.value })}
                      />
                    </div>
                  </div>

                  <button
                    type="button"
                    className="btn mb-ms-btn"
                    disabled={oauthStarting || !chatValid}
                    onClick={() => void startOAuthSignIn(existing ? "convert" : "connect")}
                  >
                    <MicrosoftMark size={18} />
                    <span>{oauthStarting ? "Opening Microsoft..." : "Sign in with Microsoft"}</span>
                  </button>
                </>
              )}

              {provider.note && (
                <div className="mb-note">
                  <Icon n="lock" size="sm" />
                  <span>{provider.note}</span>
                </div>
              )}
            </div>
          )}

          {!isEditingOAuth && step === 2 && !isOAuthProvider && (
            <div className="col" style={{ gap: 12 }}>
              {showIllustrationNotice && (
                <div className="mb-guide-caption">
                  <Icon n="eye" size="sm" />
                  <span>Illustration. The real page may look a little different.</span>
                </div>
              )}

              {provider.note && (
                <div className="mb-note">
                  <Icon n="lock" size="sm" />
                  <span>{provider.note}</span>
                </div>
              )}

              <div className="mb-guide-list">
                {provider.steps.map((s, idx) => {
                  const shot = stepShots[idx];
                  const lbPos = stepLightboxIndex[idx];
                  const hasShot = !!shot && lbPos !== null;
                  return (
                    <div key={s.number} className={"mb-guide-card" + (hasShot ? " with-shot" : "")}>
                      <div className="mb-guide-copy">
                        <div className="mb-guide-step-row">
                          <span className="mb-step-num" aria-hidden="true">
                            {s.number}
                          </span>
                          <p className="mb-guide-text">{s.text}</p>
                        </div>
                        {s.linkUrl && s.linkLabel && (
                          <a
                            className="btn sm soft mb-ext-link"
                            href={s.linkUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {s.linkLabel}
                            <Icon n="arrow" size="sm" />
                          </a>
                        )}
                      </div>
                      <div className="mb-guide-media">
                        {hasShot ? (
                          <>
                            <button
                              type="button"
                              className="mb-guide-shot"
                              aria-label={`View larger screenshot: ${shot.alt}`}
                              onClick={() => setLightboxIdx(lbPos)}
                            >
                              <div className="mb-guide-chrome" aria-hidden="true">
                                <span className="mb-guide-dots">
                                  <i />
                                  <i />
                                  <i />
                                </span>
                                <span className="mb-guide-url">{s.pageUrl}</span>
                              </div>
                              <div className="mb-guide-shot-stage">
                                <div
                                  className="mb-guide-shot-canvas"
                                  style={
                                    {
                                      aspectRatio: `${shot.width} / ${shot.height}`,
                                      "--shot-ratio": String(shot.width / shot.height),
                                    } as CSSProperties
                                  }
                                >
                                  <img
                                    className="mb-guide-shot-img"
                                    src={shot.src}
                                    width={shot.width}
                                    height={shot.height}
                                    alt={shot.alt}
                                    loading="lazy"
                                    draggable={false}
                                  />
                                  {shot.marker && (
                                    <span
                                      className="mb-guide-marker"
                                      style={{ left: `${shot.marker.x}%`, top: `${shot.marker.y}%` }}
                                      aria-hidden="true"
                                    >
                                      {s.number}
                                    </span>
                                  )}
                                </div>
                              </div>
                            </button>
                            <div className="mb-guide-shot-cap">{formatMailGuideCaption(shot.capturedOn)}</div>
                          </>
                        ) : (
                          <>
                            <div className="mb-guide-art">
                              <GuideIllustration scene={s.scene} />
                            </div>
                            {hasAnyShot && <div className="mb-guide-shot-cap">Illustration.</div>}
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {!isEditingOAuth && step === 3 && (
            <form
              className="form"
              style={{ gap: 14 }}
              onSubmit={(e) => {
                e.preventDefault();
                if (detailsValid) handleNext();
              }}
            >
              <div>
                <label className="label" htmlFor="mb-addr">
                  Email address
                </label>
                <input
                  id="mb-addr"
                  className="input sm"
                  type="email"
                  autoComplete="email"
                  value={draft.address}
                  onChange={(e) => setDraft({ address: e.target.value })}
                  placeholder={provider.emailPlaceholder}
                />
              </div>

              <div>
                <label className="label" htmlFor="mb-pass">
                  {provider.passwordLabel}
                </label>
                <div className="mb-pass-wrap">
                  <input
                    id="mb-pass"
                    className="input sm mono grow"
                    type={showPass ? "text" : "password"}
                    autoComplete="off"
                    value={password}
                    onChange={(e) => setPassword(cleanAppPassword(e.target.value, draft.providerId))}
                    onPaste={(e) => {
                      if (!provider.stripSpaces) return;
                      const pasted = e.clipboardData.getData("text");
                      if (/\s/.test(pasted)) {
                        e.preventDefault();
                        setPassword(cleanAppPassword(pasted, draft.providerId));
                      }
                    }}
                    placeholder={existing?.hasPassword && !hostsChanged ? "Saved. Leave blank to keep it." : provider.passwordPlaceholder}
                  />
                  <button
                    type="button"
                    className="btn icon soft mb-pass-eye"
                    aria-label={showPass ? "Hide password" : "Show password"}
                    onClick={() => setShowPass((v) => !v)}
                  >
                    <Icon n={showPass ? "eyeoff" : "eye"} size="sm" />
                  </button>
                </div>
                <div className="hint">
                  {hostsChanged && !password
                    ? "Enter the password again when changing the mail server."
                    : provider.stripSpaces
                      ? "Paste it directly. Spaces are removed automatically."
                      : "Stored encrypted in the workspace vault."}
                </div>
              </div>

              {draft.providerId === "other" ? (
                <div className="mb-subpanel col" style={{ gap: 12 }}>
                  <div>
                    <label className="label" htmlFor="mb-user">
                      Username (optional)
                    </label>
                    <input
                      id="mb-user"
                      className="input sm"
                      value={draft.username}
                      onChange={(e) => setDraft({ username: e.target.value })}
                      placeholder={draft.address || "Same as email address"}
                    />
                  </div>
                  <div className="field-row">
                    <div>
                      <label className="label" htmlFor="mb-imap-host">
                        Incoming server (IMAP)
                      </label>
                      <input
                        id="mb-imap-host"
                        className="input sm mono"
                        value={draft.imapHost}
                        onChange={(e) => setDraft({ imapHost: e.target.value })}
                        placeholder="imap.example.com"
                      />
                    </div>
                    <div>
                      <label className="label" htmlFor="mb-imap-port">
                        IMAP port
                      </label>
                      <div className="row" style={{ gap: 8 }}>
                        <input
                          id="mb-imap-port"
                          className="input sm mono"
                          style={{ width: 92 }}
                          inputMode="numeric"
                          value={draft.imapPort}
                          onChange={(e) => setDraft({ imapPort: e.target.value.replace(/[^0-9]/g, "") })}
                        />
                        <label className="check-row small">
                          <input
                            type="checkbox"
                            checked={draft.imapSecure}
                            onChange={(e) => setDraft({ imapSecure: e.target.checked })}
                          />
                          Use TLS
                        </label>
                      </div>
                    </div>
                  </div>
                  <div className="small muted" style={{ marginTop: -6 }}>
                    Usually port 993 with TLS turned on.
                  </div>

                  <div className="field-row">
                    <div>
                      <label className="label" htmlFor="mb-smtp-host">
                        Outgoing server (SMTP)
                      </label>
                      <input
                        id="mb-smtp-host"
                        className="input sm mono"
                        value={draft.smtpHost}
                        onChange={(e) => setDraft({ smtpHost: e.target.value })}
                        placeholder="smtp.example.com"
                      />
                    </div>
                    <div>
                      <label className="label" htmlFor="mb-smtp-port">
                        SMTP port
                      </label>
                      <div className="row" style={{ gap: 8 }}>
                        <input
                          id="mb-smtp-port"
                          className="input sm mono"
                          style={{ width: 92 }}
                          inputMode="numeric"
                          value={draft.smtpPort}
                          onChange={(e) => setDraft({ smtpPort: e.target.value.replace(/[^0-9]/g, "") })}
                        />
                        <label className="check-row small">
                          <input
                            type="checkbox"
                            checked={draft.smtpSecure}
                            onChange={(e) => setDraft({ smtpSecure: e.target.checked })}
                          />
                          Use TLS
                        </label>
                      </div>
                    </div>
                  </div>
                  <div className="small muted" style={{ marginTop: -6 }}>
                    Usually port 465 with TLS, or port 587 with STARTTLS (TLS unchecked).
                  </div>

                  {!hosted && (
                    <div className="col" style={{ gap: 4 }}>
                      <label className="check-row small">
                        <input
                          type="checkbox"
                          checked={draft.allowPrivateNet}
                          onChange={(e) => setDraft({ allowPrivateNet: e.target.checked })}
                        />
                        This server is on my private network
                      </label>
                      <label className="check-row small">
                        <input
                          type="checkbox"
                          checked={draft.allowInsecure}
                          onChange={(e) => setDraft({ allowInsecure: e.target.checked })}
                        />
                        Allow insecure connection (no TLS)
                      </label>
                    </div>
                  )}
                </div>
              ) : (
                <details className="mb-details">
                  <summary>Server details</summary>
                  <div className="mb-details-body col" style={{ gap: 12 }}>
                    <div className="small muted">
                      Pre-filled for {provider.name}. Change these only if your provider told you to.
                    </div>
                    <div>
                      <label className="label" htmlFor="mb-user">
                        Username (optional)
                      </label>
                      <input
                        id="mb-user"
                        className="input sm"
                        value={draft.username}
                        onChange={(e) => setDraft({ username: e.target.value })}
                        placeholder={draft.address || "Same as email address"}
                      />
                    </div>
                    <div className="field-row">
                      <div>
                        <label className="label" htmlFor="mb-imap-host">
                          IMAP host
                        </label>
                        <input
                          id="mb-imap-host"
                          className="input sm mono"
                          value={draft.imapHost}
                          onChange={(e) => setDraft({ imapHost: e.target.value })}
                        />
                      </div>
                      <div>
                        <label className="label" htmlFor="mb-imap-port">
                          IMAP port
                        </label>
                        <div className="row" style={{ gap: 8 }}>
                          <input
                            id="mb-imap-port"
                            className="input sm mono"
                            style={{ width: 92 }}
                            inputMode="numeric"
                            value={draft.imapPort}
                            onChange={(e) => setDraft({ imapPort: e.target.value.replace(/[^0-9]/g, "") })}
                          />
                          <label className="check-row small">
                            <input
                              type="checkbox"
                              checked={draft.imapSecure}
                              onChange={(e) => setDraft({ imapSecure: e.target.checked })}
                            />
                            TLS
                          </label>
                        </div>
                      </div>
                    </div>
                    <div className="field-row">
                      <div>
                        <label className="label" htmlFor="mb-smtp-host">
                          SMTP host
                        </label>
                        <input
                          id="mb-smtp-host"
                          className="input sm mono"
                          value={draft.smtpHost}
                          onChange={(e) => setDraft({ smtpHost: e.target.value })}
                        />
                      </div>
                      <div>
                        <label className="label" htmlFor="mb-smtp-port">
                          SMTP port
                        </label>
                        <div className="row" style={{ gap: 8 }}>
                          <input
                            id="mb-smtp-port"
                            className="input sm mono"
                            style={{ width: 92 }}
                            inputMode="numeric"
                            value={draft.smtpPort}
                            onChange={(e) => setDraft({ smtpPort: e.target.value.replace(/[^0-9]/g, "") })}
                          />
                          <label className="check-row small">
                            <input
                              type="checkbox"
                              checked={draft.smtpSecure}
                              onChange={(e) => setDraft({ smtpSecure: e.target.checked })}
                            />
                            TLS
                          </label>
                        </div>
                      </div>
                    </div>
                    <div className="field-row">
                      <div>
                        <label className="label" htmlFor="mb-folder">
                          Folder
                        </label>
                        <input
                          id="mb-folder"
                          className="input sm"
                          value={draft.folder}
                          onChange={(e) => setDraft({ folder: e.target.value })}
                          placeholder="INBOX"
                        />
                      </div>
                      <div>
                        <label className="label">New mail</label>
                        <Seg
                          full
                          value={draft.mode}
                          options={[
                            ["all", "All new"],
                            ["unread_only", "Unread only"],
                          ]}
                          onChange={(v) => setDraft({ mode: v })}
                        />
                      </div>
                    </div>
                    {!hosted && (
                      <div className="col" style={{ gap: 4 }}>
                        <label className="check-row small">
                          <input
                            type="checkbox"
                            checked={draft.allowPrivateNet}
                            onChange={(e) => setDraft({ allowPrivateNet: e.target.checked })}
                          />
                          This server is on my private network
                        </label>
                        <label className="check-row small">
                          <input
                            type="checkbox"
                            checked={draft.allowInsecure}
                            onChange={(e) => setDraft({ allowInsecure: e.target.checked })}
                          />
                          Allow insecure connection (no TLS)
                        </label>
                      </div>
                    )}
                  </div>
                </details>
              )}
              <button type="submit" style={{ display: "none" }} aria-hidden="true" tabIndex={-1} />
            </form>
          )}

          {!isEditingOAuth && step === 4 && (
            <div className="form" style={{ gap: 16 }}>
              <div className="col" style={{ gap: 10 }}>
                <label className="label" style={{ marginBottom: 0 }}>
                  Chat for incoming emails
                </label>
                {chats.length > 0 && (
                  <Seg
                    full
                    value={draft.chatMode}
                    options={[
                      ["existing", "Pick an existing chat"],
                      ["new", "Create a new chat"],
                    ]}
                    onChange={(v) => setDraft({ chatMode: v })}
                  />
                )}

                {draft.chatMode === "existing" && chats.length > 0 ? (
                  <select
                    id="mb-chat"
                    className="input sm"
                    aria-label="Delivery chat"
                    value={draft.chatId}
                    onChange={(e) => setDraft({ chatId: e.target.value })}
                  >
                    <option value="">Pick a chat</option>
                    {chats.map((c) => (
                      <option key={c.id} value={c.id}>
                        {chatTitle(c, agent)}
                      </option>
                    ))}
                  </select>
                ) : (
                  <div>
                    <input
                      id="mb-new-chat"
                      className="input sm"
                      aria-label="New chat name"
                      value={draft.newChatName}
                      onChange={(e) => setDraft({ newChatName: e.target.value })}
                      placeholder={`${a.name} inbox`}
                    />
                    <div className="hint">We will create this chat and add {a.name} to it.</div>
                  </div>
                )}
              </div>

              <div className="col" style={{ gap: 8 }}>
                <label className="label" htmlFor="mb-inst" style={{ marginBottom: 0 }}>
                  What should {a.name} do when an email arrives?
                </label>
                <div className="mb-inst-presets" role="group" aria-label="Example instructions">
                  {MAILBOX_INSTRUCTION_PRESETS.map((preset) => {
                    const active = draft.instruction.trim() === preset.text;
                    return (
                      <button
                        key={preset.label}
                        type="button"
                        className={"mb-inst-chip" + (active ? " on" : "")}
                        onClick={() => setDraft({ instruction: preset.text })}
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                </div>
                <textarea
                  id="mb-inst"
                  className="input"
                  style={{ minHeight: 88 }}
                  value={draft.instruction}
                  onChange={(e) => setDraft({ instruction: e.target.value })}
                />
              </div>
            </div>
          )}

          {!isEditingOAuth && step === 5 && (
            <div className="col" style={{ gap: 14 }}>
              <div className="mb-test-panel">
                <div className="mb-test-row">
                  <span
                    className={
                      "mb-test-ic " +
                      (testing
                        ? "wait"
                        : testResult?.imap.ok
                          ? "ok"
                          : testResult || testError
                            ? "fail"
                            : "wait")
                    }
                    aria-hidden="true"
                  >
                    <Icon n={testing ? "refresh" : testResult?.imap.ok ? "check" : testResult || testError ? "alert" : "refresh"} size="sm" />
                  </span>
                  <div className="grow" style={{ minWidth: 0 }}>
                    <b>Receiving</b>
                    <div className="small muted">
                      {testing
                        ? "Checking incoming mail..."
                        : testResult?.imap.ok
                          ? `Ready to receive mail (${draft.folder.trim() || "INBOX"})`
                          : testResult?.imap.advice?.summary || testError || "Could not connect to receive mail."}
                    </div>
                  </div>
                </div>

                <div className="mb-test-row">
                  <span
                    className={
                      "mb-test-ic " +
                      (testing
                        ? "wait"
                        : testResult?.smtp.ok
                          ? "ok"
                          : testResult || testError
                            ? "fail"
                            : "wait")
                    }
                    aria-hidden="true"
                  >
                    <Icon n={testing ? "refresh" : testResult?.smtp.ok ? "check" : testResult || testError ? "alert" : "refresh"} size="sm" />
                  </span>
                  <div className="grow" style={{ minWidth: 0 }}>
                    <b>Sending</b>
                    <div className="small muted">
                      {testing
                        ? "Checking outgoing mail..."
                        : testResult?.smtp.ok
                          ? "Ready to send replies"
                          : testResult?.smtp.advice?.summary || testError || "Could not connect to send mail."}
                    </div>
                  </div>
                </div>
              </div>

              {!testing && testResult?.ok && (
                <div className="mb-test-ok">
                  <Icon n="check" size="sm" />
                  <span>
                    Everything worked for <b>{draft.address.trim()}</b>. Click Finish to turn it on.
                  </span>
                </div>
              )}

              {!testing && (testError || (testResult && !testResult.ok)) && (
                <div className="mb-test-advice">
                  <div className="mb-test-advice-title">
                    {primaryAdvice?.summary || testError || "Connection test failed"}
                  </div>
                  {primaryAdvice?.fix && <p className="small">{primaryAdvice.fix}</p>}
                  <div className="row" style={{ gap: 8, marginTop: 6, flexWrap: "wrap" }}>
                    <button type="button" className="btn sm" onClick={() => goTo(3)}>
                      Fix details
                    </button>
                    <button type="button" className="btn sm soft" onClick={() => void runTest()}>
                      Test again
                    </button>
                  </div>

                  {testResult && (
                    <details className="mb-tech-details">
                      <summary>Show technical details</summary>
                      <div className="mb-tech-body mono small">
                        <div>IMAP: {testResult.imap.detail}</div>
                        <div>SMTP: {testResult.smtp.detail}</div>
                      </div>
                    </details>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="modal-f mb-wiz-foot">
          {isEditingOAuth ? (
            <>
              <button type="button" className="btn sm ghost" disabled={saving || oauthStarting} onClick={onClose}>
                Cancel
              </button>
              <div className="grow" />
              {oauthConfigured && (
                <button
                  type="button"
                  className="btn sm soft"
                  disabled={saving || oauthStarting}
                  onClick={() => void startOAuthSignIn("reauth")}
                >
                  Sign in again
                </button>
              )}
              <button
                type="button"
                className="btn sm primary"
                disabled={saving || oauthStarting || !draft.chatId}
                onClick={handleSaveOAuthEdit}
              >
                {saving ? "Saving..." : "Save"}
              </button>
            </>
          ) : (
            <>
              {step > 1 ? (
                <button type="button" className="btn sm ghost" disabled={saving || oauthStarting} onClick={handleBack}>
                  Back
                </button>
              ) : (
                <button type="button" className="btn sm ghost" onClick={onClose}>
                  Cancel
                </button>
              )}
              <div className="grow" />
              {isOAuthProvider && step === 2 ? null : step < 5 ? (
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={(step === 3 && !detailsValid) || (step === 4 && !chatValid)}
                  onClick={handleNext}
                >
                  Next
                </button>
              ) : (
                <>
                  {!testing && !testResult?.ok && (
                    <button type="button" className="btn sm soft" disabled={saving} onClick={() => void runTest()}>
                      Test again
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn sm primary"
                    disabled={testing || saving || !testResult?.ok}
                    onClick={handleFinish}
                  >
                    {saving ? "Saving..." : "Finish"}
                  </button>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>
    {lightboxIdx !== null && lightboxImages[lightboxIdx] && (
      <Lightbox
        images={lightboxImages}
        index={lightboxIdx}
        onClose={() => setLightboxIdx(null)}
        onChange={setLightboxIdx}
      />
    )}
    </>
  );
}
