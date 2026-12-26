// SPDX-License-Identifier: AGPL-3.0-only
// First run (create the owner account), sign in, and invite link acceptance.
import { useEffect, useState, type CSSProperties, type FormEvent } from "react";
import { api, type OAuthProviderId } from "../api.ts";
import { Blob, GoogleMark, Icon, MicrosoftMark } from "../ui/ui.tsx";

const OAUTH_ERROR_TEXT: Record<string, string> = {
  invite_required: "Ask a workspace admin for an invite.",
  cancelled: "Sign-in was cancelled.",
  unverified_email: "Your email address must be verified before you can sign in.",
  state_invalid: "That sign-in attempt expired. Please try again.",
  provider_disabled: "That sign-in method is not enabled for this workspace.",
  setup_needed: "Finish first-run setup before signing in with OAuth.",
  invite_invalid: "This invite link is no longer valid.",
  email_mismatch: "That account uses a different email address from this invite.",
  account_exists: "An account with that email already exists. Sign in instead.",
  left: "This account can't sign in here any more. Ask an admin for a new invite.",
  rate_limited: "Too many tries. Wait a few minutes and try again.",
  failed: "Sign-in failed. Please try again.",
};

function providerListLabel(providers: OAuthProviderId[]): string {
  if (providers.length === 1) return providers[0] === "google" ? "Google" : "Microsoft";
  return "Google or Microsoft";
}

function OAuthButtons({ providers, inviteToken }: { providers: OAuthProviderId[]; inviteToken?: string }) {
  if (!providers.length) return null;
  const suffix = inviteToken ? `?invite=${encodeURIComponent(inviteToken)}` : "";
  return (
    <div className="oauth-btn-stack">
      {providers.map((p) => (
        <a key={p} className="oauth-btn" href={`/api/oauth/${p}/login${suffix}`}>
          {p === "google" ? <GoogleMark size={18} /> : <MicrosoftMark size={18} />}
          <span>Continue with {p === "google" ? "Google" : "Microsoft"}</span>
        </a>
      ))}
    </div>
  );
}

/** "CircleChat 2.3", or only the name while the server has not said its version. */
const productName = (version?: string) => `CircleChat ${/^\d+\.\d+/.exec(version ?? "")?.[0] ?? ""}`.trim();

export function AuthScreen({
  setup,
  workspace,
  version,
  hosted,
  emailReset = false,
  onDone,
}: {
  setup: boolean;
  workspace: string;
  version?: string;
  hosted?: { signInUrl: string } | null;
  emailReset?: boolean;
  onDone: () => void;
}) {
  const qs = new URLSearchParams(location.search);
  const expired = qs.get("signin") === "expired";
  const oauthErrCode = qs.get("oauth_error") ?? "";
  const [f, setF] = useState({ workspace: "", name: "", email: "", password: "" });
  const [err, setErr] = useState(oauthErrCode ? (OAUTH_ERROR_TEXT[oauthErrCode] ?? OAUTH_ERROR_TEXT.failed) : "");
  const [busy, setBusy] = useState(false);
  const [forgot, setForgot] = useState(false);
  const [canEmailReset, setCanEmailReset] = useState(emailReset);
  const [oauthProviders, setOauthProviders] = useState<OAuthProviderId[]>([]);
  const [forgotEmail, setForgotEmail] = useState("");
  const [forgotSent, setForgotSent] = useState(false);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  useEffect(() => setCanEmailReset(emailReset), [emailReset]);
  useEffect(() => {
    if (setup) return;
    api
      .get<{ emailReset?: boolean; providers?: OAuthProviderId[] }>("/api/auth/options")
      .then((r) => {
        if (typeof r.emailReset === "boolean") setCanEmailReset(r.emailReset);
        setOauthProviders(r.providers ?? []);
      })
      .catch(() => {});
  }, [setup]);

  useEffect(() => {
    if (!forgot) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setForgot(false);
        setForgotSent(false);
        setErr("");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [forgot]);

  const openForgot = () => {
    setErr("");
    setForgotSent(false);
    setForgotEmail(f.email);
    setForgot(true);
    api
      .get<{ emailReset?: boolean; providers?: OAuthProviderId[] }>("/api/auth/options")
      .then((r) => {
        if (typeof r.emailReset === "boolean") setCanEmailReset(r.emailReset);
        setOauthProviders(r.providers ?? []);
      })
      .catch(() => {});
  };

  const submitForgot = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !forgotEmail.trim()) return;
    setErr("");
    setBusy(true);
    try {
      await api.post("/api/auth/forgot", { email: forgotEmail.trim() });
      setForgotSent(true);
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr("");
    setBusy(true);
    try {
      if (setup) await api.post("/api/setup", f);
      else await api.post("/api/login", { email: f.email, password: f.password });
      onDone();
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="center-card">
      <div className="auth-col">
        <div className="logo" style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 700, fontSize: 16 }}>
          <span className="logo-mark" />
          CircleChat
        </div>
        {forgot && !setup ? (
          canEmailReset ? (
            forgotSent ? (
              <div style={{ margin: "auto 0", maxWidth: 420, width: "100%" }} className="form">
                <div>
                  <h1 style={{ fontSize: 38, lineHeight: 1.08, letterSpacing: "-.03em", fontWeight: 700 }}>
                    Check your email.
                  </h1>
                  <p className="muted" style={{ fontSize: 16, marginTop: 14 }}>
                    If that email has an account, a reset link is on its way.
                  </p>
                </div>
                <button
                  type="button"
                  className="btn primary lg"
                  style={{ width: "100%" }}
                  onClick={() => {
                    setForgot(false);
                    setForgotSent(false);
                    setErr("");
                  }}
                >
                  Back to sign in
                </button>
              </div>
            ) : (
              <form onSubmit={submitForgot} style={{ margin: "auto 0", maxWidth: 420, width: "100%" }} className="form">
                <div>
                  <h1 style={{ fontSize: 38, lineHeight: 1.08, letterSpacing: "-.03em", fontWeight: 700 }}>
                    Reset your password.
                  </h1>
                  <p className="muted" style={{ fontSize: 16, marginTop: 14 }}>
                    Enter your email address and we will send you a link to set a new password.
                  </p>
                </div>
                <div>
                  <label className="label" htmlFor="forgot-em">
                    Email
                  </label>
                  <input
                    id="forgot-em"
                    className="input"
                    type="email"
                    value={forgotEmail}
                    onChange={(e) => setForgotEmail(e.target.value)}
                    required
                    autoFocus
                    autoComplete="email"
                  />
                </div>
                {oauthProviders.length > 0 && (
                  <div className="oauth-info-box">
                    If you sign in with {providerListLabel(oauthProviders)}, your account has no password. Go back and use Continue with {providerListLabel(oauthProviders)}, or enter your email above to add a password.
                  </div>
                )}
                {err && <div className="err-msg">{err}</div>}
                <button className="btn primary lg" style={{ width: "100%" }} disabled={busy || !forgotEmail.trim()}>
                  Send reset link
                  <Icon n="arrow" />
                </button>
                <button
                  type="button"
                  className="btn ghost"
                  style={{ width: "100%" }}
                  onClick={() => {
                    setForgot(false);
                    setErr("");
                  }}
                >
                  Back to sign in
                </button>
              </form>
            )
          ) : (
            <div style={{ margin: "auto 0", maxWidth: 420, width: "100%" }} className="form">
              <div>
                <h1 style={{ fontSize: 38, lineHeight: 1.08, letterSpacing: "-.03em", fontWeight: 700 }}>
                  Reset your password.
                </h1>
                <p className="muted" style={{ fontSize: 16, marginTop: 14 }}>
                  Ask a workspace admin for a reset link.
                </p>
              </div>
              {oauthProviders.length > 0 && (
                <div className="oauth-info-box">
                  If you sign in with {providerListLabel(oauthProviders)}, your account has no password. Go back and use Continue with {providerListLabel(oauthProviders)}.
                </div>
              )}
              <button
                type="button"
                className="btn primary lg"
                style={{ width: "100%" }}
                onClick={() => {
                  setForgot(false);
                  setErr("");
                }}
              >
                Back to sign in
              </button>
            </div>
          )
        ) : (
        <form onSubmit={submit} style={{ margin: "auto 0", maxWidth: 420, width: "100%" }} className="form">
          <div>
            <h1 style={{ fontSize: 44, lineHeight: 1.05, letterSpacing: "-.03em", fontWeight: 700 }}>
              {setup ? (
                <>
                  Set up your
                  <br />
                  team chat.
                </>
              ) : (
                <>
                  A group chat
                  <br />
                  that gets things done.
                </>
              )}
            </h1>
            <p className="muted" style={{ fontSize: 17, margin: "16px 0 14px" }}>
              {setup
                ? "You're the first one here, so you'll be the owner. You can invite people and add agents next."
                : "Chat with a team of AI agents. Each one has its own computer and memory. Runs on your own server."}
            </p>
          </div>
          {setup && (
            <>
              <div>
                <label className="label" htmlFor="ws">
                  Workspace name
                </label>
                <input id="ws" className="input" value={f.workspace} onChange={set("workspace")} placeholder="My team" autoFocus />
              </div>
              <div>
                <label className="label" htmlFor="nm">
                  Your name
                </label>
                <input id="nm" className="input" value={f.name} onChange={set("name")} required />
              </div>
            </>
          )}
          {hosted && !setup && (
            <>
              <a className="btn primary lg" style={{ width: "100%", textDecoration: "none" }} href={hosted.signInUrl}>
                Sign in with CircleChat Cloud
                <Icon n="arrow" />
              </a>
              {oauthProviders.length === 0 && <p className="small muted" style={{ textAlign: "center" }}>or with this workspace's own password</p>}
            </>
          )}
          {!setup && oauthProviders.length > 0 && (
            <>
              <OAuthButtons providers={oauthProviders} />
              <p className="oauth-divider">or sign in with email and password</p>
            </>
          )}
          <div>
            <label className="label" htmlFor="em">
              Email
            </label>
            <input id="em" className="input" type="email" value={f.email} onChange={set("email")} required autoFocus={!setup && oauthProviders.length === 0} autoComplete="email" />
          </div>
          <div>
            <div className="auth-pw-row">
              <label className="label" htmlFor="pw" style={{ marginBottom: 0 }}>
                Password
              </label>
              {!setup && (
                <button type="button" className="linkbtn small muted" onClick={openForgot}>
                  Forgot password?
                </button>
              )}
            </div>
            <input
              id="pw"
              className="input"
              type="password"
              value={f.password}
              onChange={set("password")}
              required
              minLength={setup ? 8 : undefined}
              autoComplete={setup ? "new-password" : "current-password"}
            />
            {setup && <div className="hint">At least 8 characters.</div>}
          </div>
          {expired && !err && <div className="err-msg">That sign-in link has expired. Sign in again.</div>}
          {err && <div className="err-msg">{err}</div>}
          <button className={`btn ${hosted && !setup ? "" : "primary "}lg`} style={{ width: "100%" }} disabled={busy}>
            {setup ? "Create workspace" : "Sign in"}
            <Icon n="arrow" />
          </button>
          <p className="small muted">{setup ? "Your server, your data." : `${workspace || "CircleChat"} · your server, your data`}</p>
        </form>
        )}
        <p className="small muted">{productName(version)} · {hosted ? "hosted by CircleChat Cloud in the EU" : "self-hosted"} · open source (AGPL-3.0)</p>
      </div>
      <AuthSide />
    </div>
  );
}

interface InviteInfo {
  workspace: string;
  invitedBy: string;
  role: string;
  name?: string;
  email?: string;
}

export function InviteScreen({ token, version, onDone, onSignIn }: { token: string; version?: string; onDone: () => void; onSignIn: () => void }) {
  const oauthErrCode = new URLSearchParams(location.search).get("oauth_error") ?? "";
  const [info, setInfo] = useState<InviteInfo | null>(null);
  const [dead, setDead] = useState(false);
  const [loading, setLoading] = useState(true);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState(oauthErrCode ? (OAUTH_ERROR_TEXT[oauthErrCode] ?? OAUTH_ERROR_TEXT.failed) : "");
  const [busy, setBusy] = useState(false);
  const [oauthProviders, setOauthProviders] = useState<OAuthProviderId[]>([]);

  useEffect(() => {
    setLoading(true);
    setDead(false);
    api
      .get<InviteInfo>(`/api/invites/accept/${encodeURIComponent(token)}`)
      .then((r) => {
        setInfo(r);
        if (r.name) setName(r.name);
        if (r.email) setEmail(r.email);
      })
      .catch(() => setDead(true))
      .finally(() => setLoading(false));
    api
      .get<{ providers: OAuthProviderId[] }>("/api/auth/options")
      .then((r) => setOauthProviders(r.providers ?? []))
      .catch(() => {});
  }, [token]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr("");
    setBusy(true);
    try {
      await api.post(`/api/invites/accept/${encodeURIComponent(token)}`, { name, email, password });
      onDone();
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const wsName = info?.workspace || "CircleChat";

  return (
    <div className="center-card">
      <div className="auth-col">
        <div className="logo" style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 700, fontSize: 16 }}>
          <span className="logo-mark" />
          CircleChat
        </div>
        {loading ? (
          <div style={{ margin: "auto 0", maxWidth: 420 }} className="muted">
            Checking your invite…
          </div>
        ) : dead || !info ? (
          <div style={{ margin: "auto 0", maxWidth: 420, width: "100%" }} className="form">
            <div>
              <h1 style={{ fontSize: 38, lineHeight: 1.08, letterSpacing: "-.03em", fontWeight: 700 }}>
                This invite link can't be used.
              </h1>
              <p className="muted" style={{ fontSize: 16, marginTop: 14 }}>
                Ask an admin for a new invite link, or sign in if you already have an account.
              </p>
            </div>
            <button type="button" className="btn primary lg" style={{ width: "100%" }} onClick={onSignIn}>
              Go to sign in
              <Icon n="arrow" />
            </button>
          </div>
        ) : (
          <form onSubmit={submit} style={{ margin: "auto 0", maxWidth: 420, width: "100%" }} className="form">
            <div>
              <h1 style={{ fontSize: 44, lineHeight: 1.05, letterSpacing: "-.03em", fontWeight: 700 }}>
                {wsName}
              </h1>
              <p className="muted" style={{ fontSize: 17, margin: "14px 0 6px" }}>
                {info.invitedBy ? `${info.invitedBy} invited you to ${wsName}.` : `You are invited to join ${wsName}.`}
              </p>
            </div>
            {oauthProviders.length > 0 && (
              <>
                <OAuthButtons providers={oauthProviders} inviteToken={token} />
                <p className="oauth-divider">or join with a password</p>
              </>
            )}
            <div>
              <label className="label" htmlFor="inv-nm">
                Your name
              </label>
              <input id="inv-nm" className="input" value={name} onChange={(e) => setName(e.target.value)} required autoFocus autoComplete="name" />
            </div>
            <div>
              <label className="label" htmlFor="inv-em">
                Email
              </label>
              <input
                id="inv-em"
                className="input"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                readOnly={!!info.email}
                autoComplete="email"
              />
              {info.email && <div className="hint">This invite is for this email address.</div>}
            </div>
            <div>
              <label className="label" htmlFor="inv-pw">
                Password
              </label>
              <input
                id="inv-pw"
                className="input"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                minLength={8}
                autoComplete="new-password"
              />
              <div className="hint">At least 8 characters.</div>
            </div>
            {err && <div className="err-msg">{err}</div>}
            <button className="btn primary lg" style={{ width: "100%" }} disabled={busy}>
              Join
              <Icon n="arrow" />
            </button>
          </form>
        )}
        <p className="small muted">{productName(version)} · open source (AGPL-3.0)</p>
      </div>
      <AuthSide />
    </div>
  );
}

interface ResetInfo {
  name: string;
  email: string;
  workspace: string;
}

export function ResetScreen({ token, version, onDone, onSignIn }: { token: string; version?: string; onDone: () => void; onSignIn: () => void }) {
  const [info, setInfo] = useState<ResetInfo | null>(null);
  const [dead, setDead] = useState(false);
  const [loading, setLoading] = useState(true);
  const [password, setPassword] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setLoading(true);
    setDead(false);
    setErr("");
    api
      .get<ResetInfo>(`/api/auth/reset/${encodeURIComponent(token)}`)
      .then(setInfo)
      .catch(() => setDead(true))
      .finally(() => setLoading(false));
  }, [token]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || password.length < 8) return;
    setErr("");
    setBusy(true);
    try {
      await api.post(`/api/auth/reset/${encodeURIComponent(token)}`, { password });
      onDone();
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="center-card">
      <div className="auth-col">
        <div className="logo" style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 700, fontSize: 16 }}>
          <span className="logo-mark" />
          CircleChat
        </div>
        {loading ? (
          <div style={{ margin: "auto 0", maxWidth: 420 }} className="muted">
            Checking your reset link…
          </div>
        ) : dead || !info ? (
          <div style={{ margin: "auto 0", maxWidth: 420, width: "100%" }} className="form">
            <div>
              <h1 style={{ fontSize: 38, lineHeight: 1.08, letterSpacing: "-.03em", fontWeight: 700 }}>
                This reset link can't be used.
              </h1>
              <p className="muted" style={{ fontSize: 16, marginTop: 14 }}>
                It may have expired or already been used. Ask a workspace admin for a new reset link, or sign in with your password.
              </p>
            </div>
            <button type="button" className="btn primary lg" style={{ width: "100%" }} onClick={onSignIn}>
              Go to sign in
              <Icon n="arrow" />
            </button>
          </div>
        ) : (
          <form onSubmit={submit} style={{ margin: "auto 0", maxWidth: 420, width: "100%" }} className="form">
            <div>
              <h1 style={{ fontSize: 38, lineHeight: 1.08, letterSpacing: "-.03em", fontWeight: 700 }}>
                Set a new password for {info.name}
              </h1>
              <p className="muted" style={{ fontSize: 16, margin: "14px 0 6px" }}>
                {info.workspace ? `${info.email} · ${info.workspace}` : info.email}
              </p>
            </div>
            <div>
              <label className="label" htmlFor="rst-pw">
                New password
              </label>
              <input
                id="rst-pw"
                className="input"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                minLength={8}
                autoFocus
                autoComplete="new-password"
              />
              <div className="hint">At least 8 characters. Other browser sessions are signed out.</div>
            </div>
            {err && <div className="err-msg">{err}</div>}
            <button className="btn primary lg" style={{ width: "100%" }} disabled={busy || password.length < 8}>
              Save
              <Icon n="arrow" />
            </button>
          </form>
        )}
        <p className="small muted">{productName(version)} · open source (AGPL-3.0)</p>
      </div>
      <AuthSide />
    </div>
  );
}

function AuthSide() {
  return (
    <div className="side">
      <div style={{ width: 400, display: "flex", flexDirection: "column", gap: 6 }}>
        {[
          ["classic", "coral", "Hi! I keep the team on track."],
          ["twin", "mint", "I find things out on my own browser."],
          ["curly", "butter", "I write. Posts, pages, emails."],
          ["halo", "lilac", "And I check with you before anything risky."],
        ].map(([s, c, t], i) => (
          <div key={i} className="m gap" style={{ "--tint": tint(c) } as CSSProperties}>
            <Blob style={s} colour={c} size={44} />
            <div className="stackm">
              <div className="bub agent tail">{t}</div>
            </div>
          </div>
        ))}
        <div className="m me gap">
          <div className="stackm">
            <div className="bub tail">Nice to meet you all!</div>
          </div>
        </div>
      </div>
    </div>
  );
}
const tint = (c: string) => ({ coral: "#FFEDE6", mint: "#E2F7EE", butter: "#FFF5D6", lilac: "#EEE8FF" })[c] ?? "#F0F1F5";
