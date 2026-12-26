// SPDX-License-Identifier: AGPL-3.0-only
// Settings: server (and, for the owner, data export and delete), engines, models and keys (with spend), Chat apps (Telegram and Slack),
// and the integrations: apps, MCP servers, triggers and the tool log.
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ApiError, api, type AlwaysAskRule, type ApiKey, type BrowserImageStatus, type CatalogStatus, type MailSettings, type OAuthProviderConfig, type OAuthProviderId, type PushDevice } from "../api.ts";
import { RESIZE_RUNNING_TEXT, parseHostingNotices, paymentFailedText, upgradeWithoutPreview, type UpgradeQuestion } from "../hostingNotices.ts";
import { leaveNow, useBus, useStore } from "../store.tsx";
import { triggerInstall, usePwaInstall } from "../pwa.ts";
import { AgentAv, COLOURS, EngIcon, Empty, GoogleMark, Icon, MicrosoftMark, Modal, Seg, Toggle, UserAv, ago, dollars, formatCallPrice, formatEur, pressable } from "../ui/ui.tsx";
import { OUTLOOK_MAILBOX_PERMISSIONS } from "../ui/mailProviders.ts";
import {
  DICTATION_SHORTCUT_LABEL,
  MAX_SPEECH_RATE,
  MIN_SPEECH_RATE,
  RECOGNITION_LANGUAGES,
  SpeechQueue,
  createBrowserVoiceDriver,
  groupVoicesByLanguage,
  isSpeechRecognitionSupported,
  isSpeechSynthesisSupported,
  resolveRecognitionLang,
  type SpeechVoiceLike,
} from "../ui/voice.ts";
import { Apps, ChatApps, McpServers, ToolLog, Triggers } from "./Integrations.tsx";
import { Logins } from "./Logins.tsx";
import { SearchSettings } from "./SearchSettings.tsx";

export function SettingsScreen({ section, id }: { section: string; id?: string }) {
  const { go, hosted, isAdmin } = useStore();
  const activeSection = section === "slack" ? "chat-apps" : section;
  const it = (k: string, icon: string, label: string, sub: string) => (
    <div key={k} className={"row-chat" + (activeSection === k ? " on" : "")} aria-current={activeSection === k ? "page" : undefined} {...pressable(() => go(`/settings/${k}`))}>
      <span style={{ width: 40, height: 40, borderRadius: 12, background: "var(--bg)", display: "grid", placeItems: "center", color: "var(--ink-2)", flex: "none" }}>
        <Icon n={icon} />
      </span>
      <div className="mid">
        <div className="t">
          <b>{label}</b>
        </div>
        <div className="p">{sub}</div>
      </div>
    </div>
  );
  return (
    <div className="main">
      <div className="list">
        <div className="list-top">
          <h2>Settings</h2>
        </div>
        <div className="scroll" style={{ marginTop: 8 }}>
          {it("server", "server", "Server", "Workspace, you, notifications")}
          {isAdmin && it("email", "mail", "Email", "Password resets and invites")}
          {it("voice", "mic", "Voice", "Dictation, reading aloud, voice mode")}
          {it("keys", "key", "API keys", "Personal keys for scripts")}
          {isAdmin && it("oauth", "lock", "Sign-in and app connections", "Google and Microsoft OAuth")}
          {isAdmin && it("catalog", "grid", "App catalog", hosted ? "Managed catalog and usage" : "Composio key and usage")}
          {hosted && isAdmin && it("credits", "dollar", "Credits", "AI credits for models and apps")}
          {hosted && isAdmin && it("hosting", "globe", "Hosting", "Plan, backups, server, domain")}
          {it("engines", "cpu", "Engines", "The CLI agents on this server")}
          {it("models", "sliders", "Models and keys", "Providers and spending")}
          <div className="label" style={{ padding: "18px 24px 6px" }}>Integrations</div>
          {it("chat-apps", "chat", "Chat apps", "Slack, Teams and Telegram")}
          {it("apps", "plug", "Apps", "Slack, Notion, GitHub and more")}
          {isAdmin && it("search", "search", "Web search", "Search tools for agents")}
          {it("logins", "lock", "Website logins", "Passwords and 2FA for agents")}
          {it("mcp", "server", "MCP servers", "Bring any MCP tool")}
          {it("triggers", "zap", "Triggers", "Webhooks, schedules and watches")}
          {isAdmin && it("approvals", "shield", "Approvals", "Auto mode and always-ask list")}
          {it("log", "list", "Tool log", "Every call, tamper-evident")}
        </div>
      </div>
      <div className="convo pane" style={{ background: "var(--bg)" }}>
        {activeSection === "server" && <Server />}
        {activeSection === "email" && isAdmin && <EmailSettings />}
        {activeSection === "voice" && <VoiceSettingsPane />}
        {activeSection === "keys" && <ApiKeys />}
        {activeSection === "oauth" && isAdmin && <OAuthSettings />}
        {activeSection === "catalog" && isAdmin && <CatalogKeySettings />}
        {activeSection === "hosting" && hosted && isAdmin && <Hosting />}
        {activeSection === "credits" && hosted && isAdmin && <Credits />}
        {activeSection === "engines" && <Engines />}
        {activeSection === "models" && <Models />}
        {activeSection === "chat-apps" && <ChatApps />}
        {activeSection === "apps" && <Apps />}
        {activeSection === "search" && isAdmin && <SearchSettings />}
        {activeSection === "logins" && <Logins />}
        {activeSection === "mcp" && <McpServers id={id} />}
        {activeSection === "triggers" && <Triggers id={id} />}
        {activeSection === "approvals" && isAdmin && <ApprovalSettings />}
        {activeSection === "log" && <ToolLog />}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- server
function Server() {
  const { workspace, setWorkspace, version, me, isAdmin, fail, toast, hosted, clearAllDrafts, browserPrefs, updateBrowserPrefs, startersEnabled, setStartersEnabled } = useStore();
  const [name, setName] = useState(workspace);
  const [publicPages, setPublicPages] = useState(true);
  const [perm, setPerm] = useState(typeof Notification === "undefined" ? "unsupported" : Notification.permission);
  const [changingPw, setChangingPw] = useState(false);
  const [myName, setMyName] = useState(me.name);
  useEffect(() => setMyName(me.name), [me.name]);
  const saveMyName = async () => {
    if (!myName.trim() || myName.trim() === me.name) return;
    try {
      await api.patch("/api/me", { name: myName.trim() });
      toast("Name saved");
    } catch (e) {
      fail(e);
    }
  };
  const signOutOthers = async () => {
    try {
      const r = await api.post<{ signedOut: number }>("/api/me/sign-out-others");
      toast(r.signedOut ? "Signed out on your other devices" : "You are only signed in here");
    } catch (e) {
      fail(e);
    }
  };
  const [br, setBr] = useState({
    loaded: false,
    enabled: true,
    idleMin: "10",
    maxBrowsers: "2",
    savedIdleMin: "10",
    savedMax: "2",
    available: true,
    dockerAvailable: true,
    reason: "",
    image: { state: "not_built", updatedAt: 0 } as BrowserImageStatus,
  });
  const [buildingNow, setBuildingNow] = useState(false);
  const pwa = usePwaInstall();
  useBus((e) => {
    if (e.type === "browser_image" && e.image) {
      const next = e.image as BrowserImageStatus;
      setBr((cur) => (cur.image.updatedAt > next.updatedAt ? cur : { ...cur, image: next }));
    }
  });
  useEffect(() => {
    api
      .get("/api/settings")
      .then((s) => {
        if (typeof s.publicPagesEnabled === "boolean") setPublicPages(s.publicPagesEnabled);
        if (typeof s.startersEnabled === "boolean") setStartersEnabled(s.startersEnabled);
        const idle = String(s.browserIdleMin ?? 10);
        const max = String(s.browserMax ?? 2);
        setBr({
          loaded: true,
          enabled: !!s.browserEnabled,
          idleMin: idle,
          maxBrowsers: max,
          savedIdleMin: idle,
          savedMax: max,
          available: !!s.browserAvailable,
          dockerAvailable: !!s.browserDockerAvailable,
          reason: String(s.browserReason ?? ""),
          image: (s.browserImage as BrowserImageStatus | undefined) ?? { state: "not_built", updatedAt: 0 },
        });
      })
      .catch(() => {});
  }, []);
  const togglePublicPages = async (next: boolean) => {
    setPublicPages(next);
    try {
      await api.put("/api/settings", { publicPagesEnabled: next });
      toast(next ? "Public share links allowed" : "Public share links turned off");
    } catch (e) {
      setPublicPages(!next);
      fail(e);
    }
  };
  const toggleStarters = async (next: boolean) => {
    setStartersEnabled(next);
    try {
      await api.put("/api/settings", { startersEnabled: next });
      toast(next ? "Starter tasks turned on" : "Starter tasks turned off");
    } catch (e) {
      setStartersEnabled(!next);
      fail(e);
    }
  };
  const save = async () => {
    try {
      await api.put("/api/settings", { workspace: name });
      setWorkspace(name);
      toast("Saved");
    } catch (e) {
      fail(e);
    }
  };
  const toggleBrowser = async (on: boolean) => {
    try {
      await api.put("/api/settings", { browserEnabled: on });
      const s = await api.get("/api/settings");
      setBr((cur) => ({
        ...cur,
        enabled: !!s.browserEnabled,
        available: !!s.browserAvailable,
        dockerAvailable: !!s.browserDockerAvailable,
        reason: String(s.browserReason ?? ""),
        image: (s.browserImage as BrowserImageStatus | undefined) ?? cur.image,
      }));
      toast(on ? "Agent browser turned on" : "Agent browser turned off");
    } catch (e) {
      fail(e);
    }
  };
  const buildBrowserNow = async () => {
    setBuildingNow(true);
    try {
      const r = await api.post<{ ok: boolean; image: BrowserImageStatus }>("/api/browser/build");
      if (r.image) {
        setBr((cur) => (cur.image.updatedAt > r.image.updatedAt ? cur : { ...cur, image: r.image }));
        toast(r.image.state === "ready" ? "Browser image is already ready" : "Building browser image in the background");
      }
    } catch (e) {
      fail(e);
    } finally {
      setBuildingNow(false);
    }
  };
  const saveBrowserLimits = async () => {
    const idleMin = Math.min(120, Math.max(1, Math.round(Number(br.idleMin) || 10)));
    const maxBrowsers = Math.min(10, Math.max(1, Math.round(Number(br.maxBrowsers) || 2)));
    try {
      await api.put("/api/settings", { browserIdleMin: idleMin, browserMax: maxBrowsers });
      setBr((cur) => ({
        ...cur,
        idleMin: String(idleMin),
        maxBrowsers: String(maxBrowsers),
        savedIdleMin: String(idleMin),
        savedMax: String(maxBrowsers),
      }));
      toast("Saved");
    } catch (e) {
      fail(e);
    }
  };
  const logout = async () => {
    clearAllDrafts();
    leaveNow();
    try {
      await api.post("/api/logout");
    } finally {
      location.href = "/";
    }
  };
  const askNotify = async () => {
    if (typeof Notification === "undefined") return;
    const p = await Notification.requestPermission();
    setPerm(p);
    if (p === "granted") new Notification("Notifications are on", { body: "We'll ping you when an agent needs your OK or messages you." });
  };
  return (
    <div className="page">
      <h2 className="h2">Server</h2>
      <p className="muted" style={{ marginTop: 4 }}>
        CircleChat {version} · {location.host}
      </p>
      <div className="sect">You</div>
      <div className="group">
        <div className="it">
          <UserAv u={me} />
          <div className="grow" style={{ minWidth: 0 }}>
            <input
              className="input sm"
              value={myName}
              maxLength={60}
              onChange={(e) => setMyName(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && saveMyName()}
              aria-label="Your name"
            />
            <div className="small muted ellip" style={{ marginTop: 4 }}>
              {me.email} · {me.role.charAt(0).toUpperCase() + me.role.slice(1)}
            </div>
          </div>
          {myName.trim() && myName.trim() !== me.name && (
            <button className="btn sm primary" onClick={saveMyName}>
              Save
            </button>
          )}
        </div>
        <div className="it">
          <span className="ic">
            <Icon n="lock" />
          </span>
          <div className="grow">Signed in</div>
          <div className="it-actions">
            <button className="btn sm" onClick={() => setChangingPw(true)}>
              Change password
            </button>
            <button className="btn sm" onClick={signOutOthers}>
              Sign out other devices
            </button>
            <button className="btn sm" onClick={logout}>
              Sign out
            </button>
          </div>
        </div>
      </div>
      <div className="sect">Workspace</div>
      <div className="group">
        <div className="it">
          Name
          <span className="right" style={{ gap: 8 }}>
            <input className="input sm" style={{ width: 220 }} value={name} onChange={(e) => setName(e.target.value)} disabled={!isAdmin} aria-label="Workspace name" />
            {isAdmin && (
              <button className="btn sm" disabled={!name.trim() || name === workspace} onClick={save}>
                Save
              </button>
            )}
          </span>
        </div>
        <div className="it">
          Version
          <span className="right num">{version}</span>
        </div>
        <div className="it">
          <div className="grow">
            Allow public share links
            <div className="small muted">Let people share read-only page links outside this workspace. Turning this off disables existing links.</div>
          </div>
          <Toggle on={publicPages} disabled={!isAdmin} label="Allow public share links" onChange={togglePublicPages} />
        </div>
        <div className="it">
          <div className="grow">
            Show starter tasks in new chats
            <div className="small muted">Offer quick tasks under an agent's first message before someone writes.</div>
          </div>
          <Toggle on={startersEnabled} disabled={!isAdmin} label="Show starter tasks in new chats" onChange={toggleStarters} />
        </div>
      </div>
      {br.loaded && (
        <>
          <div className="sect">Agent browser</div>
          <div className="group">
            <div className="it">
              <span className="ic">
                <Icon n="globe" />
              </span>
              <div className="grow">
                Agent browser
                <div className="small muted">
                  {br.enabled && !br.available && br.reason
                    ? br.reason
                    : br.enabled
                      ? "Agents can open web pages in a sandboxed browser. People can watch live and take control."
                      : "Turned off for this workspace."}
                </div>
              </div>
              <Toggle on={br.enabled} onChange={toggleBrowser} disabled={!isAdmin} label="Agent browser" />
            </div>
            {br.enabled && (
              <>
                {br.dockerAvailable && (
                  <div className="it">
                    <div className="grow" style={{ minWidth: 0 }}>
                      Browser image
                      <div className="small muted">
                        {br.image.state === "ready"
                          ? "Browser image is ready to use."
                          : br.image.state === "building"
                            ? br.image.step
                              ? `${br.image.step}. This takes about two minutes the first time.`
                              : "Getting the browser ready. This takes about two minutes the first time."
                            : br.image.state === "failed"
                              ? br.image.error || "Could not build the browser image."
                              : "Will build in the background shortly, or build it now."}
                      </div>
                    </div>
                    <span className="right browser-img-right" style={{ gap: 8 }}>
                      <span
                        className={`status ${
                          br.image.state === "ready"
                            ? "done"
                            : br.image.state === "building"
                              ? "working"
                              : br.image.state === "failed"
                                ? "blocked"
                                : "off"
                        }`}
                      >
                        {br.image.state === "ready"
                          ? "Ready"
                          : br.image.state === "building"
                            ? "Building"
                            : br.image.state === "failed"
                              ? "Failed"
                              : "Not built"}
                      </span>
                      {isAdmin && (
                        <button
                          type="button"
                          className="btn sm"
                          disabled={buildingNow || br.image.state === "building"}
                          onClick={buildBrowserNow}
                        >
                          {buildingNow || br.image.state === "building" ? "Building..." : "Build now"}
                        </button>
                      )}
                    </span>
                  </div>
                )}
                <div className="it">
                  <div className="grow">
                    Stop after idle
                    <div className="small muted">Minutes before an unused browser stops</div>
                  </div>
                  <span className="right" style={{ gap: 8 }}>
                    <input
                      className="input sm num"
                      style={{ width: 84 }}
                      inputMode="numeric"
                      aria-label="Idle timeout in minutes"
                      disabled={!isAdmin}
                      value={br.idleMin}
                      onChange={(e) => setBr((cur) => ({ ...cur, idleMin: e.target.value.replace(/[^0-9]/g, "") }))}
                    />
                    <span className="small muted">min</span>
                  </span>
                </div>
                <div className="it">
                  <div className="grow">
                    Maximum browsers at once
                    <div className="small muted">Extra requests wait up to 30 seconds for a slot</div>
                  </div>
                  <span className="right" style={{ gap: 8 }}>
                    <input
                      className="input sm num"
                      style={{ width: 84 }}
                      inputMode="numeric"
                      aria-label="Maximum browsers at once"
                      disabled={!isAdmin}
                      value={br.maxBrowsers}
                      onChange={(e) => setBr((cur) => ({ ...cur, maxBrowsers: e.target.value.replace(/[^0-9]/g, "") }))}
                    />
                    {isAdmin && (
                      <button
                        className="btn sm"
                        disabled={br.idleMin === br.savedIdleMin && br.maxBrowsers === br.savedMax}
                        onClick={saveBrowserLimits}
                      >
                        Save
                      </button>
                    )}
                  </span>
                </div>
              </>
            )}
          </div>
        </>
      )}
      <div className="sect">This device</div>
      <div className="group">
        <div className="it">
          <span className="ic">
            <Icon n="globe" />
          </span>
          <div className="grow">
            Open the browser panel automatically when an agent starts browsing
            <div className="small muted">Show the live browser beside the chat as soon as an agent opens a page.</div>
          </div>
          <Toggle
            on={browserPrefs.autoOpen}
            onChange={(v) => {
              updateBrowserPrefs({ autoOpen: v });
              toast(v ? "Auto-open browser panel turned on" : "Auto-open browser panel turned off");
            }}
            label="Open the browser panel automatically when an agent starts browsing"
          />
        </div>
        <div className="it">
          <span className="ic">
            <Icon n="bell" />
          </span>
          <div className="grow">
            Notifications
            <div className="small muted">
              {perm === "granted" ? "On for this browser" : perm === "denied" ? "Blocked. Allow notifications for this site in your browser settings." : perm === "unsupported" ? "This browser can't show notifications." : "When an agent needs your OK or messages you"}
            </div>
          </div>
          {perm === "default" && (
            <button className="btn sm primary" onClick={askNotify}>
              Turn on
            </button>
          )}
          {perm === "granted" && <span className="status done">On</span>}
        </div>
        {!pwa.desktop && <PushAlertsRow pwa={pwa} onPermChange={setPerm} />}
        {!pwa.standalone && !pwa.desktop && (
          <div className="it">
            <span className="ic">
              <Icon n="monitor" />
            </span>
            <div className="grow">
              Install the app
              <div className="small muted">
                {pwa.iosSafari
                  ? "Tap Share, then Add to Home Screen."
                  : pwa.canPrompt
                    ? "Open CircleChat in its own window with no browser bars."
                    : "Use your browser menu to install or add to your home screen."}
              </div>
            </div>
            {pwa.canPrompt && (
              <button
                className="btn sm primary"
                onClick={async () => {
                  const ok = await triggerInstall();
                  if (ok) toast("Installing CircleChat");
                }}
              >
                Install
              </button>
            )}
          </div>
        )}
      </div>
      {me.role === "owner" && !hosted && <YourData workspace={workspace} />}
      {changingPw && <ChangePasswordModal onClose={() => setChangingPw(false)} />}
    </div>
  );
}

function urlBase64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const pad = "=".repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  const buf = new ArrayBuffer(raw.length);
  const out = new Uint8Array(buf);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function arrayBufferToBase64Url(buf: ArrayBuffer | null): string {
  if (!buf) return "";
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function PushAlertsRow({
  pwa,
  onPermChange,
}: {
  pwa: { standalone: boolean; desktop: boolean; iosSafari: boolean };
  onPermChange: (p: NotificationPermission) => void;
}) {
  const { me, fail, toast } = useStore();
  const storageKey = `cc:push:device:${me.id}`;
  const supported = typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && typeof Notification !== "undefined";
  const needsInstall = pwa.iosSafari && !pwa.standalone;
  const [perm, setPerm] = useState<string>(typeof Notification === "undefined" ? "unsupported" : Notification.permission);
  const [devices, setDevices] = useState<PushDevice[]>([]);
  const [localId, setLocalId] = useState<string>(() => {
    try {
      return localStorage.getItem(storageKey) ?? "";
    } catch {
      return "";
    }
  });
  const [hasSub, setHasSub] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);

  const loadDevices = useCallback(async () => {
    try {
      const r = await api.get<{ devices: PushDevice[] }>("/api/push");
      setDevices(r.devices);
      return r.devices;
    } catch {
      return [];
    }
  }, []);

  useEffect(() => {
    let alive = true;
    void loadDevices();
    if (!supported) return;
    const checkSub = async () => {
      try {
        const reg = await Promise.race([
          navigator.serviceWorker.ready,
          new Promise<null>((r) => setTimeout(() => r(null), 1500)),
        ]);
        const sub = await reg?.pushManager?.getSubscription();
        if (alive) setHasSub(!!sub);
      } catch {}
    };
    void checkSub();
    return () => {
      alive = false;
    };
  }, [loadDevices, supported]);

  const localDeviceActive = !!localId && devices.some((d) => d.id === localId);
  const isOn = hasSub || localDeviceActive;
  const blocked = perm === "denied";

  const toggle = async (next: boolean) => {
    if (busy || !supported || needsInstall || blocked) return;
    setBusy(true);
    try {
      if (next) {
        let p = Notification.permission;
        if (p === "default") {
          p = await Notification.requestPermission();
          setPerm(p);
          onPermChange(p);
        }
        if (p !== "granted") {
          if (p === "denied") toast("Notifications are blocked in your browser settings", true);
          return;
        }
        const reg =
          (await navigator.serviceWorker.getRegistration()) ??
          (await navigator.serviceWorker.register("/sw.js"));
        await navigator.serviceWorker.ready;
        const { publicKey } = await api.get<{ publicKey: string }>("/api/push/key");
        let sub = await reg.pushManager.getSubscription();
        if (!sub) {
          sub = await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(publicKey),
          });
        }
        const jsonSub = typeof sub.toJSON === "function" ? sub.toJSON() : null;
        const p256dh = jsonSub?.keys?.p256dh || arrayBufferToBase64Url(sub.getKey?.("p256dh") ?? null);
        const auth = jsonSub?.keys?.auth || arrayBufferToBase64Url(sub.getKey?.("auth") ?? null);
        const r = await api.post<{ device: PushDevice }>("/api/push/subscribe", {
          endpoint: sub.endpoint,
          keys: { p256dh, auth },
        });
        try {
          localStorage.setItem(storageKey, r.device.id);
        } catch {}
        setLocalId(r.device.id);
        setHasSub(true);
        await loadDevices();
        toast("Alerts turned on for this device");
      } else {
        try {
          const reg = await navigator.serviceWorker.getRegistration();
          const sub = await reg?.pushManager?.getSubscription();
          if (sub) await sub.unsubscribe();
        } catch {}
        if (localId) {
          await api.del(`/api/push/${localId}`).catch(() => {});
          try {
            localStorage.removeItem(storageKey);
          } catch {}
        }
        setLocalId("");
        setHasSub(false);
        await loadDevices();
        toast("Alerts turned off for this device");
      }
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const removeDevice = async (d: PushDevice) => {
    try {
      await api.del(`/api/push/${d.id}`);
      if (d.id === localId) {
        try {
          const reg = await navigator.serviceWorker.getRegistration();
          const sub = await reg?.pushManager?.getSubscription();
          if (sub) await sub.unsubscribe();
        } catch {}
        try {
          localStorage.removeItem(storageKey);
        } catch {}
        setLocalId("");
        setHasSub(false);
      }
      await loadDevices();
      toast("Device removed");
    } catch (e) {
      fail(e);
    }
  };

  const sendTest = async () => {
    if (testing) return;
    setTesting(true);
    try {
      const r = await api.post<{ ok: boolean; sent: number; failed: number }>("/api/push/test");
      if (r.sent > 0) toast("Test alert sent");
      else toast("Could not reach your subscribed devices", true);
      await loadDevices();
    } catch (e) {
      fail(e);
    } finally {
      setTesting(false);
    }
  };

  const helpText = blocked
    ? "Notifications are blocked. Allow them for this site in your browser settings."
    : needsInstall
      ? "Install the app first, then turn this on."
      : !supported
        ? "This browser does not support background alerts."
        : "Get alerts for DMs, @mentions and approvals even when CircleChat is closed.";

  return (
    <div className="it push-block">
      <div className="push-head">
        <span className="ic">
          <Icon n="bell" />
        </span>
        <div className="grow" style={{ minWidth: 0 }}>
          <div>Phone and desktop alerts</div>
          <div className="small muted">{helpText}</div>
        </div>
        <div className="push-switch-wrap">
          <span className="small muted">On this device</span>
          <Toggle on={isOn} onChange={toggle} disabled={busy || blocked || needsInstall || !supported} label="On this device" />
        </div>
      </div>
      {devices.length > 0 && (
        <div className="push-devices">
          <div className="push-devices-bar">
            <span className="small muted" style={{ fontWeight: 600 }}>Your devices</span>
            <button type="button" className="btn sm" disabled={testing} onClick={sendTest}>
              {testing ? "Sending…" : "Send a test"}
            </button>
          </div>
          {devices.map((d) => (
            <div key={d.id} className="push-device-row">
              <div className="grow" style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 500, fontSize: 14 }}>
                  {d.label}
                  {d.id === localId ? (
                    <span className="small muted" style={{ whiteSpace: "nowrap" }}> · this device</span>
                  ) : null}
                </div>
                <div className="small muted">
                  Added {shortDate(d.createdAt)} · Last alert {d.lastOkAt ? ago(d.lastOkAt) : "none yet"}
                </div>
              </div>
              <button type="button" className="btn sm ghost danger" onClick={() => removeDevice(d)}>
                Remove
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- outgoing email
function EmailSettings() {
  const { me, fail, toast } = useStore();
  const [saved, setSaved] = useState<MailSettings | null>(null);
  const [host, setHost] = useState("");
  const [port, setPort] = useState("587");
  const [secure, setSecure] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [fromName, setFromName] = useState("");
  const [fromEmail, setFromEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const apply = useCallback((m: MailSettings) => {
    setSaved(m);
    setHost(m.host);
    setPort(String(m.port || 587));
    setSecure(m.secure);
    setUsername(m.username);
    setPassword("");
    setFromName(m.fromName);
    setFromEmail(m.fromEmail);
  }, []);

  useEffect(() => {
    api
      .get<MailSettings>("/api/mail")
      .then(apply)
      .catch(fail);
  }, [apply, fail]);

  const isEnv = saved?.source === "env";

  const save = async (e?: FormEvent) => {
    e?.preventDefault();
    if (busy || isEnv) return;
    setBusy(true);
    setTestResult(null);
    try {
      const payload: Record<string, unknown> = {
        host: host.trim(),
        port: Number(port) || 587,
        secure,
        username: username.trim(),
        fromName: fromName.trim(),
        fromEmail: fromEmail.trim(),
      };
      if (password !== "") payload.password = password;
      const r = await api.put<MailSettings>("/api/mail", payload);
      apply(r);
      toast("Email settings saved");
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  const sendTest = async () => {
    if (testing) return;
    setTesting(true);
    setTestResult(null);
    try {
      const r = await api.post<{ ok: boolean; to?: string; error?: string }>("/api/mail/test");
      if (r.ok) {
        setTestResult({ ok: true, text: `Test email sent to ${r.to || me.email}.` });
      } else {
        setTestResult({ ok: false, text: r.error || "Could not send test email." });
      }
    } catch (err) {
      setTestResult({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setTesting(false);
    }
  };

  const remove = async () => {
    if (busy) return;
    setBusy(true);
    setTestResult(null);
    try {
      const r = await api.del<MailSettings>("/api/mail");
      apply(r);
      setConfirmRemove(false);
      toast("Email settings removed");
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page">
      <div className="row">
        <h2 className="h2">Email</h2>
        {saved?.configured && (
          <span className="status done" style={{ marginLeft: "auto" }}>
            <Icon n="check" />
            Connected
          </span>
        )}
      </div>
      <p className="muted" style={{ marginTop: 4 }}>
        Used to send password reset links and team invites.
      </p>

      {isEnv && (
        <div className="mail-env-note" role="status">
          <Icon n="server" size="sm" />
          <span>Configured by environment variables on this server. Edit them there to make changes.</span>
        </div>
      )}

      <form className="mail-card form" onSubmit={save}>
        <div className="mail-host-row">
          <div>
            <label className="label" htmlFor="mail-host">SMTP host</label>
            <input
              id="mail-host"
              className="input sm"
              value={host}
              onChange={(e) => setHost(e.target.value)}
              placeholder="smtp.example.com"
              disabled={isEnv}
              required
            />
          </div>
          <div>
            <label className="label" htmlFor="mail-port">Port</label>
            <input
              id="mail-port"
              className="input sm num"
              type="number"
              min={1}
              max={65535}
              value={port}
              onChange={(e) => setPort(e.target.value)}
              placeholder="587"
              disabled={isEnv}
              required
            />
          </div>
        </div>

        <div className="mail-toggle-row">
          <div className="grow">
            <div style={{ fontWeight: 500 }}>Use TLS</div>
            <div className="small muted">Connect over implicit TLS (usually port 465).</div>
          </div>
          <Toggle on={secure} onChange={setSecure} disabled={isEnv} label="Use TLS" />
        </div>

        <div className="field-row mail-fields-row">
          <div>
            <label className="label" htmlFor="mail-user">Username</label>
            <input
              id="mail-user"
              className="input sm"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="Optional"
              autoComplete="off"
              disabled={isEnv}
            />
          </div>
          <div>
            <div className="mail-label-row">
              <label className="label" htmlFor="mail-pass" style={{ marginBottom: 0 }}>Password</label>
              {saved?.hasPassword && <span className="mail-saved-pill">Saved</span>}
            </div>
            <input
              id="mail-pass"
              className="input sm"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={saved?.hasPassword ? "Leave blank to keep" : "Optional"}
              autoComplete="new-password"
              disabled={isEnv}
            />
          </div>
        </div>

        <div className="field-row mail-fields-row">
          <div>
            <label className="label" htmlFor="mail-from-name">From name</label>
            <input
              id="mail-from-name"
              className="input sm"
              value={fromName}
              onChange={(e) => setFromName(e.target.value)}
              placeholder="CircleChat"
              disabled={isEnv}
            />
          </div>
          <div>
            <label className="label" htmlFor="mail-from-email">From address</label>
            <input
              id="mail-from-email"
              className="input sm"
              type="email"
              value={fromEmail}
              onChange={(e) => setFromEmail(e.target.value)}
              placeholder="noreply@example.com"
              disabled={isEnv}
              required
            />
          </div>
        </div>

        {testResult && (
          <div className={testResult.ok ? "ok-msg" : "err-msg"} role="status">
            {testResult.text}
          </div>
        )}

        <div className="mail-actions">
          {!isEnv && (
            <button type="submit" className="btn primary" disabled={busy || !host.trim() || !fromEmail.trim()}>
              Save
            </button>
          )}
          <button type="button" className="btn" disabled={testing || !saved?.configured} onClick={sendTest}>
            {testing ? "Sending…" : "Send a test email"}
          </button>
          {saved?.source === "settings" && !confirmRemove && (
            <button type="button" className="btn ghost danger" style={{ marginLeft: "auto" }} onClick={() => setConfirmRemove(true)}>
              Remove
            </button>
          )}
          {saved?.source === "settings" && confirmRemove && (
            <span className="mail-remove-confirm">
              <button type="button" className="btn sm ghost" onClick={() => setConfirmRemove(false)}>
                Cancel
              </button>
              <button type="button" className="btn sm danger" disabled={busy} onClick={remove}>
                Confirm remove
              </button>
            </span>
          )}
        </div>
      </form>
      <p className="small muted" style={{ marginTop: 12 }}>
        The password is encrypted in the server vault and never shown again. Without email set up, invite and reset links can still be copied by hand.
      </p>
    </div>
  );
}

// ---------------------------------------------------------------- voice
function VoiceSettingsPane() {
  const { voiceSettings, updateVoiceSettings, toast } = useStore();
  const canRecognize = useMemo(() => isSpeechRecognitionSupported(), []);
  const canSpeak = useMemo(() => isSpeechSynthesisSupported(), []);
  const browserLang = typeof navigator !== "undefined" && navigator.language ? navigator.language : "en-US";
  const [voices, setVoices] = useState<SpeechVoiceLike[]>(() => {
    if (!canSpeak) return [];
    try {
      return window.speechSynthesis.getVoices();
    } catch {
      return [];
    }
  });
  const [testing, setTesting] = useState(false);
  const queueRef = useRef<SpeechQueue | null>(null);

  useEffect(() => {
    if (!canSpeak) return;
    const synth = window.speechSynthesis;
    const refresh = () => {
      try {
        setVoices(synth.getVoices());
      } catch {}
    };
    refresh();
    synth.addEventListener?.("voiceschanged", refresh);
    return () => {
      synth.removeEventListener?.("voiceschanged", refresh);
      queueRef.current?.stop();
    };
  }, [canSpeak]);

  const voiceGroups = useMemo(() => groupVoicesByLanguage(voices), [voices]);

  const toggleTestVoice = () => {
    if (!canSpeak) return;
    if (!queueRef.current) queueRef.current = new SpeechQueue(createBrowserVoiceDriver());
    if (testing) {
      queueRef.current.stop();
      setTesting(false);
      return;
    }
    setTesting(true);
    const started = queueRef.current.speak("Hello from CircleChat. This is how agent replies will sound.", {
      cleanMarkdown: false,
      voiceUri: voiceSettings.voiceUri,
      rate: voiceSettings.rate,
      lang: resolveRecognitionLang(voiceSettings.recognitionLang, browserLang),
      onEnd: () => setTesting(false),
      onError: (msg) => {
        setTesting(false);
        toast(msg, true);
      },
    });
    if (!started) setTesting(false);
  };

  return (
    <div className="page">
      <h2 className="h2">Voice</h2>
      <p className="muted" style={{ marginTop: 4 }}>
        Dictation, reading aloud and hands-free voice mode on this device.
      </p>

      <div className="voice-settings-note" role="note">
        <span className="ic">
          <Icon n="mic" size="sm" />
        </span>
        <div className="grow">
          Dictation uses your browser's built-in speech recognition. In Chrome and Edge, your browser may send audio to its speech service to recognise it. CircleChat never receives or stores audio.
        </div>
      </div>

      <div className="sect">Dictation</div>
      <div className="group">
        <div className="it">
          <div className="grow">
            Recognition language
            {!canRecognize && <div className="small muted">Dictation is not available in this browser.</div>}
          </div>
          <select
            className="input sm voice-select"
            aria-label="Recognition language"
            value={voiceSettings.recognitionLang}
            disabled={!canRecognize}
            onChange={(e) => updateVoiceSettings({ recognitionLang: e.target.value })}
          >
            <option value="">Browser default ({browserLang})</option>
            {RECOGNITION_LANGUAGES.map(([code, label]) => (
              <option key={code} value={code}>
                {label}
              </option>
            ))}
          </select>
        </div>
        <div className="it">
          <div className="grow">
            Keyboard shortcut
            <div className="small muted">Toggle dictation in any chat composer.</div>
          </div>
          <span className="right">
            <kbd className="voice-kbd">{DICTATION_SHORTCUT_LABEL}</kbd>
          </span>
        </div>
      </div>

      <div className="sect">Reading aloud</div>
      <div className="group">
        {!canSpeak ? (
          <div className="it small muted">Reading aloud is not available in this browser.</div>
        ) : (
          <>
            <div className="it">
              <div className="grow">
                Voice
                <div className="small muted">Used for Read aloud and Voice mode on this device.</div>
              </div>
              <div className="voice-pick-row">
                <select
                  className="input sm voice-select"
                  aria-label="Voice"
                  value={voiceSettings.voiceUri}
                  onChange={(e) => updateVoiceSettings({ voiceUri: e.target.value })}
                >
                  <option value="">Browser default</option>
                  {voiceGroups.map((g) => (
                    <optgroup key={g.lang} label={g.label}>
                      {g.voices.map((v) => (
                        <option key={v.voiceURI} value={v.voiceURI}>
                          {v.name} ({v.lang})
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
                <button type="button" className={"btn sm" + (testing ? " primary" : "")} onClick={toggleTestVoice}>
                  <Icon n={testing ? "stop" : "volume"} size="sm" />
                  {testing ? "Stop" : "Test voice"}
                </button>
              </div>
            </div>
            <div className="it">
              <div className="grow">
                Speed
                <div className="small muted">Between {MIN_SPEECH_RATE.toFixed(1)}x and {MAX_SPEECH_RATE.toFixed(1)}x.</div>
              </div>
              <div className="voice-speed-row">
                <input
                  type="range"
                  className="voice-range"
                  aria-label="Speed"
                  min={MIN_SPEECH_RATE}
                  max={MAX_SPEECH_RATE}
                  step={0.1}
                  value={voiceSettings.rate}
                  onChange={(e) => updateVoiceSettings({ rate: Number(e.target.value) })}
                />
                <span className="num voice-speed-val">{voiceSettings.rate.toFixed(1)}x</span>
              </div>
            </div>
            <div className="it">
              <div className="grow">
                Read new replies aloud automatically in the open chat
                <div className="small muted">Speaks incoming agent replies while you keep the chat open.</div>
              </div>
              <Toggle
                on={voiceSettings.autoRead}
                onChange={(v) => updateVoiceSettings({ autoRead: v })}
                label="Read new replies aloud automatically in the open chat"
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function ChangePasswordModal({ onClose }: { onClose: () => void }) {
  const { me, fail, toast } = useStore();
  const [currentPassword, setCurrentPassword] = useState("");
  const [password, setPassword] = useState("");
  const [revokeKeys, setRevokeKeys] = useState(false);
  const [busy, setBusy] = useState(false);
  const hasPassword = me.hasPassword !== false;
  const providers = me.authProviders ?? [];
  const signInLabel =
    providers.length === 1
      ? `You sign in with ${providers[0] === "google" ? "Google" : "Microsoft"}.`
      : providers.length > 1
        ? "You sign in with Google or Microsoft."
        : "Your account does not have a password yet.";
  const save = async (e?: FormEvent) => {
    e?.preventDefault();
    if (busy || !currentPassword || password.length < 8) return;
    setBusy(true);
    try {
      await api.patch("/api/me", { currentPassword, password, revokeKeys });
      toast(revokeKeys ? "Password changed and API keys revoked" : "Password changed");
      onClose();
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };
  if (!hasPassword) {
    return (
      <Modal
        title="Password"
        onClose={onClose}
        width={460}
        footer={
          <button className="btn primary" style={{ marginLeft: "auto" }} onClick={onClose}>
            Done
          </button>
        }
      >
        <div className="form">
          <div className="oauth-info-box">
            <b>{signInLabel}</b>
            <div style={{ marginTop: 4 }}>
              This account has no password. If you want to add one, ask a workspace admin for a password reset link.
            </div>
          </div>
        </div>
      </Modal>
    );
  }
  return (
    <Modal
      title="Change password"
      onClose={onClose}
      width={460}
      footer={
        <>
          <button className="btn ghost" style={{ marginLeft: "auto" }} onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || !currentPassword || password.length < 8} onClick={() => save()}>
            Save
          </button>
        </>
      }
    >
      <form className="form" onSubmit={save}>
        <div>
          <label className="label" htmlFor="pw-cur">Current password</label>
          <input id="pw-cur" className="input sm" type="password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} autoFocus autoComplete="current-password" />
        </div>
        <div>
          <label className="label" htmlFor="pw-new">New password</label>
          <input id="pw-new" className="input sm" type="password" value={password} onChange={(e) => setPassword(e.target.value)} minLength={8} autoComplete="new-password" />
          <div className="hint">At least 8 characters. Other browser sessions are signed out.</div>
        </div>
        <label className="check-row">
          <input type="checkbox" checked={revokeKeys} onChange={(e) => setRevokeKeys(e.target.checked)} />
          Also revoke my API keys
        </label>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------- personal API keys
function shortDate(ts: number): string {
  return new Date(ts).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

function ApiKeys() {
  const { fail, toast } = useStore();
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<{ name: string; token: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    api
      .get<{ keys: ApiKey[] }>("/api/keys")
      .then((r) => setKeys(r.keys))
      .catch(fail);
  }, [fail]);
  useEffect(() => {
    load();
  }, [load]);

  const copy = async (val: string) => {
    try {
      await navigator.clipboard.writeText(val);
      setCopied(true);
      toast("Key copied");
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast("Select the key and copy it", true);
    }
  };

  const confirmRevoke = async () => {
    if (!revoking || busy) return;
    setBusy(true);
    try {
      await api.del(`/api/keys/${revoking.id}`);
      toast("Key revoked");
      setRevoking(null);
      load();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const curlExample = created
    ? `curl -H "Authorization: Bearer ${created.token}" \\\n  ${location.origin}/api/chats`
    : "";

  return (
    <div className="page">
      <div className="row">
        <h2 className="h2">API keys</h2>
        <button className="btn primary sm" style={{ marginLeft: "auto" }} onClick={() => setCreating(true)} disabled={keys.length >= 10}>
          <Icon n="plus" size="sm" />
          New key
        </button>
      </div>
      <p className="muted" style={{ marginTop: 4 }}>
        Use a personal key to call the HTTP API from scripts. Keys act with your role and chat access.
      </p>

      {created && (
        <div className="key-once" role="region" aria-label="New API key">
          <div className="row">
            <b>{created.name}</b>
            <button className="btn sm ghost" style={{ marginLeft: "auto" }} onClick={() => setCreated(null)}>
              Done
            </button>
          </div>
          <div className="key-once-banner">You will not see this key again.</div>
          <div className="copy-row">
            <input
              className="input sm mono"
              readOnly
              value={created.token}
              aria-label="New API key value"
              onFocus={(e) => e.currentTarget.select()}
            />
            <button type="button" className="btn primary sm" onClick={() => copy(created.token)}>
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
          <div className="small muted">Try it from a terminal:</div>
          <pre className="code-block">{curlExample}</pre>
        </div>
      )}

      <div className="sect">Your keys</div>
      <div className="group">
        {keys.length === 0 && (
          <div className="it small muted">No API keys yet. Create one to call the HTTP API from scripts.</div>
        )}
        {keys.map((k) => (
          <div key={k.id} className="it">
            <span className="ic">
              <Icon n="key" size="sm" />
            </span>
            <div className="grow" style={{ minWidth: 0 }}>
              <b style={{ fontWeight: 600 }}>{k.name}</b>{" "}
              <code>{k.prefix}…</code>
              <div className="small muted">
                Created {shortDate(k.createdAt)} · Last used {k.lastUsedAt ? ago(k.lastUsedAt) : "never"}
              </div>
            </div>
            <button className="btn sm ghost danger" onClick={() => setRevoking(k)}>
              Revoke
            </button>
          </div>
        ))}
      </div>
      <p className="small muted" style={{ marginTop: 12 }}>
        Up to 10 active keys per person. API keys cannot manage keys, invites or change your password.
      </p>

      {creating && (
        <NewKeyModal
          onClose={() => setCreating(false)}
          onCreated={(k) => {
            setCreating(false);
            setCreated(k);
            setCopied(false);
            load();
          }}
        />
      )}
      {revoking && (
        <Modal
          title={`Revoke "${revoking.name}"?`}
          sub="Scripts using this key will stop working right away."
          onClose={() => setRevoking(null)}
          width={440}
          footer={
            <>
              <button className="btn ghost" style={{ marginLeft: "auto" }} onClick={() => setRevoking(null)}>
                Cancel
              </button>
              <button className="btn danger" disabled={busy} onClick={confirmRevoke}>
                Revoke
              </button>
            </>
          }
        >
          <div className="small muted">
            Key prefix: <code>{revoking.prefix}…</code>
          </div>
        </Modal>
      )}
    </div>
  );
}

function NewKeyModal({ onClose, onCreated }: { onClose: () => void; onCreated: (r: { name: string; token: string }) => void }) {
  const { fail } = useStore();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const create = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      const r = await api.post<{ key: ApiKey; token: string }>("/api/keys", { name: name.trim() });
      onCreated({ name: r.key.name, token: r.token });
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title="New API key"
      onClose={onClose}
      width={440}
      footer={
        <>
          <button className="btn ghost" style={{ marginLeft: "auto" }} onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || !name.trim()} onClick={() => create()}>
            Create key
          </button>
        </>
      }
    >
      <form className="form" onSubmit={create}>
        <div>
          <label className="label" htmlFor="key-name">Name</label>
          <input id="key-name" className="input sm" value={name} onChange={(e) => setName(e.target.value)} placeholder="CI deploy script" maxLength={60} autoFocus />
          <div className="hint">A short name so you know what uses this key.</div>
        </div>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

// Owner only: download everything, or delete the workspace.
function YourData({ workspace }: { workspace: string }) {
  const { fail } = useStore();
  const [deleting, setDeleting] = useState(false);
  const [confirm, setConfirm] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const erase = async () => {
    setBusy(true);
    try {
      await api.post("/api/workspace/delete", { confirm, password });
      location.href = "/";
    } catch (e) {
      fail(e);
      setBusy(false);
    }
  };
  return (
    <>
      <div className="sect">Your data</div>
      <div className="group">
        <div className="it">
          <span className="ic">
            <Icon n="file" />
          </span>
          <div className="grow">
            Download all data
            <div className="small muted">Chats, tasks, memory, agents and their files, as one .tar.gz file.</div>
          </div>
          <a className="btn sm" href="/api/workspace/export" download>
            Download
          </a>
        </div>
        <div className="it">
          <span className="ic danger">
            <Icon n="trash" />
          </span>
          <div className="grow">
            Delete workspace
            <div className="small muted">Removes every chat, agent, key and file on this server. This can't be undone.</div>
          </div>
          <button className="btn sm danger" onClick={() => setDeleting(true)}>
            Delete
          </button>
        </div>
      </div>
      {deleting && (
        <Modal
          title="Delete this workspace?"
          sub="Everything on this server goes. Download your data first if you want a copy."
          onClose={() => setDeleting(false)}
          footer={
            <>
              <button className="btn" onClick={() => setDeleting(false)}>
                Cancel
              </button>
              <button className="btn danger" disabled={busy || confirm.trim() !== workspace || !password} onClick={erase}>
                Delete for good
              </button>
            </>
          }
        >
          <label className="small muted">
            Type <b>{workspace}</b> to confirm
          </label>
          <input className="input" value={confirm} onChange={(e) => setConfirm(e.target.value)} aria-label="Workspace name" style={{ marginBottom: 12 }} />
          <label className="small muted">Your password</label>
          <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} aria-label="Password" />
        </Modal>
      )}
    </>
  );
}

// ---------------------------------------------------------------- engines
interface EngineInfo {
  id: string;
  name: string;
  vendor: string;
  description: string;
  protocol: string;
  image: string;
  installed: boolean;
  version: string;
  dockerfile: boolean;
  agents: string[];
  job: { state: "running" | "done" | "error"; log: string } | null;
  providerKinds: string[];
}
function Engines() {
  const { agent, isAdmin, fail, toast } = useStore();
  const [list, setList] = useState<EngineInfo[] | null>(null);
  const [showLog, setShowLog] = useState<string>("");
  const load = useCallback(
    () =>
      api
        .get("/api/engines")
        .then((r) => setList((r.engines as EngineInfo[]).filter((e) => !e.id.startsWith("mock"))))
        .catch(fail),
    [fail],
  );
  useEffect(() => {
    load();
  }, [load]);
  const running = list?.some((e) => e.job?.state === "running");
  useEffect(() => {
    if (!running) return;
    const t = setInterval(load, 2000);
    return () => clearInterval(t);
  }, [running, load]);
  const install = async (e: EngineInfo) => {
    try {
      await api.post(`/api/engines/${e.id}/install`);
      toast(`Installing ${e.name}. This can take a few minutes.`);
      setShowLog(e.id);
      load();
    } catch (x) {
      fail(x);
    }
  };
  return (
    <div className="page wide">
      <div className="row">
        <h2 className="h2">Engines</h2>
        <button className="btn sm" style={{ marginLeft: "auto" }} onClick={load}>
          <Icon n="refresh" size="sm" />
          Check again
        </button>
      </div>
      <p className="muted" style={{ marginTop: 4 }}>
        Every agent is one of these CLI agents, running as a long-lived process in its own sandbox.
      </p>
      {!list && <div className="muted" style={{ marginTop: 20 }}>Checking…</div>}
      <div className="col" style={{ gap: 10, marginTop: 20 }}>
        {list?.map((e) => (
          <div key={e.id} className="group" style={{ padding: 16, opacity: e.installed ? 1 : 0.85 }}>
            <div className="row engine-row" style={{ gap: 14 }}>
              <EngIcon id={e.id} />
              <div className="grow">
                <b>{e.name}</b>{" "}
                <span className="small muted">
                  {e.installed ? (e.version ? `v${e.version.replace(/^v/, "")}` : "installed") : "not installed"} · {e.protocol === "acp" ? "ACP" : "ACP adapter"}
                </span>
                <div className="small muted">
                  {e.vendor} · {e.description}
                </div>
              </div>
              {e.agents.length > 0 && (
                <span className="stack">
                  {e.agents.slice(0, 5).map((id) => (
                    <AgentAv key={id} a={agent(id)} size={30} dot={false} />
                  ))}
                </span>
              )}
              {e.job?.state === "running" ? (
                <span className="status working">
                  <Icon n="refresh" />
                  Installing
                </span>
              ) : e.job?.state === "error" ? (
                <span className="status blocked">Install failed</span>
              ) : e.installed ? (
                <span className="status done">Installed</span>
              ) : (
                <span className="status off">Not installed</span>
              )}
              {isAdmin && e.dockerfile && e.job?.state !== "running" && (
                <button className="btn sm" onClick={() => install(e)}>
                  {e.installed ? "Update" : "Install"}
                </button>
              )}
              {e.job && (
                <button className="btn sm ghost" onClick={() => setShowLog(showLog === e.id ? "" : e.id)}>
                  {showLog === e.id ? "Hide log" : "Log"}
                </button>
              )}
            </div>
            {showLog === e.id && e.job && <div className="joblog">{e.job.log || "Starting…"}</div>}
          </div>
        ))}
      </div>
      <div className="row small muted" style={{ gap: 8, marginTop: 16 }}>
        <Icon n="box" size="sm" />
        Installing builds a Docker image on this server. Docker must be running.
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- models and keys
interface Provider {
  id: string;
  kind: "openai-compatible" | "anthropic" | "openai";
  baseUrl: string;
  models: string[];
  label: string;
  hasKey: boolean;
  /** hosted: "CircleChat models", paid by credits, can't be edited or removed */
  builtin?: boolean;
}
const KIND_NAMES: Record<Provider["kind"], string> = { "openai-compatible": "OpenAI compatible", anthropic: "Anthropic", openai: "OpenAI" };

function Models() {
  const { agent, isAdmin, hosted, go, fail, toast } = useStore();
  const [providers, setProviders] = useState<Provider[]>([]);
  const [usage, setUsage] = useState<{ month: string; total: number; limitCents: number; byAgent: { agentId: string; tokens: number; costMicros: number }[] } | null>(null);
  const [editing, setEditing] = useState<Provider | "new" | null>(null);
  const [tests, setTests] = useState<Record<string, { ok: boolean; detail: string }>>({});
  const [limit, setLimit] = useState("");
  const load = useCallback(() => {
    api
      .get("/api/providers")
      .then((r) => setProviders(r.providers))
      .catch(fail);
    api
      .get("/api/usage")
      .then((r) => {
        setUsage(r);
        setLimit(r.limitCents ? String(r.limitCents / 100) : "");
      })
      .catch(fail);
  }, [fail]);
  useEffect(() => {
    load();
  }, [load]);
  const test = async (p: Provider) => {
    setTests((t) => ({ ...t, [p.id]: { ok: true, detail: "Testing…" } }));
    try {
      const r = await api.post(`/api/providers/${p.id}/test`);
      setTests((t) => ({ ...t, [p.id]: { ok: r.ok, detail: r.ok ? `Works · ${r.detail}` : `Failed · ${r.detail}` } }));
    } catch (e) {
      fail(e);
    }
  };
  const remove = async (p: Provider) => {
    if (!confirm(`Remove ${p.label || p.id}? Agents using it stop working until you pick another.`)) return;
    try {
      const r = await api.del(`/api/providers/${p.id}`);
      setProviders(r.providers);
    } catch (e) {
      fail(e);
    }
  };
  const saveLimit = async () => {
    try {
      await api.put("/api/settings", { monthlyLimitCents: Math.round(Number(limit || 0) * 100) });
      toast("Limit saved");
      load();
    } catch (e) {
      fail(e);
    }
  };
  const total = usage?.total ?? 0;
  const cap = (usage?.limitCents ?? 0) * 10_000;
  const max = Math.max(1, ...(usage?.byAgent ?? []).map((u) => u.costMicros));
  const resets = (() => {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth() + 1, 1).toLocaleDateString(undefined, { day: "numeric", month: "short" });
  })();
  return (
    <div className="page">
      <h2 className="h2">Models and keys</h2>
      <p className="muted" style={{ marginTop: 4 }}>
        Keys are stored encrypted on this server. Agents never see them.
      </p>
      <div className="sect">Providers</div>
      <div className="group">
        {providers.length === 0 && <div className="it small muted">No providers yet. Add one so agents can use a model.</div>}
        {providers.map((p) => (
          <div key={p.id} className="it">
            <span className="ic" style={{ fontWeight: 700, fontSize: 13 }}>
              {p.baseUrl && /localhost|127\.0\.0\.1|:\d{4,5}/.test(p.baseUrl) ? <Icon n="server" /> : (p.label || p.id).charAt(0).toUpperCase()}
            </span>
            <div className="grow" style={{ minWidth: 0 }}>
              {p.builtin ? "CircleChat models" : p.label || p.id} <span className="small muted">{p.builtin ? "included credits" : KIND_NAMES[p.kind]}</span>
              <div className="small muted" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {p.builtin
                  ? "Paid by your AI credits. Add your own key below to use your own models."
                  : `${p.hasKey ? "Key saved" : "No key"}${p.baseUrl ? ` · ${p.baseUrl}` : ""}${p.models.length ? ` · ${p.models.join(", ")}` : ""}`}
              </div>
              {tests[p.id] && <div className={tests[p.id].ok ? "ok-msg" : "err-msg"}>{tests[p.id].detail}</div>}
            </div>
            <button className="btn sm" onClick={() => test(p)}>
              Test
            </button>
            {p.builtin && <span className="small muted">Built in</span>}
            {isAdmin && !p.builtin && (
              <>
                <button className="btn sm" onClick={() => setEditing(p)}>
                  Edit
                </button>
                <button className="btn sm icon ghost" aria-label="Remove" onClick={() => remove(p)}>
                  <Icon n="trash" size="sm" />
                </button>
              </>
            )}
          </div>
        ))}
        {isAdmin && (
          <div className="it" style={{ color: "var(--accent)", fontWeight: 500, cursor: "pointer" }} onClick={() => setEditing("new")}>
            <span className="ic" style={{ background: "var(--accent-soft)", color: "var(--accent)" }}>
              <Icon n="plus" />
            </span>
            Add a provider or local model
          </div>
        )}
      </div>
      <div className="group" style={{ padding: 22, marginTop: 22 }}>
        <div className="small muted" style={{ fontWeight: 600 }}>
          Spent this month
        </div>
        <div className="big-n" style={{ fontSize: 36, marginTop: 2 }}>
          {dollars(total)}{" "}
          {cap > 0 && (
            <span className="muted" style={{ fontSize: 18, fontWeight: 500 }}>
              of ${(cap / 1e6).toFixed(0)} limit
            </span>
          )}
        </div>
        <div className="meter" style={{ marginTop: 14, height: 10 }}>
          <i style={{ width: `${cap ? Math.min(100, (total / cap) * 100) : 0}%`, background: cap && total >= cap ? "var(--blocked)" : undefined }} />
        </div>
        <div className="small muted" style={{ marginTop: 8 }}>Resets {resets}</div>
      </div>
      <div className="sect">Who used what</div>
      <div className="group">
        {hosted && (
          <div className="it small muted">
            <span>
              Agents on CircleChat models use credits.
              {isAdmin && (
                <>
                  {" "}
                  <button type="button" className="cat-price-link" onClick={() => go("/settings/credits")}>
                    See credits used
                  </button>
                </>
              )}
            </span>
          </div>
        )}
        {!hosted && (usage?.byAgent ?? []).length === 0 && <div className="it small muted">Nothing used yet this month.</div>}
        {(usage?.byAgent ?? [])
          .slice()
          .sort((a, b) => b.costMicros - a.costMicros)
          .map((u) => {
            const a = agent(u.agentId);
            return (
              <div key={u.agentId} className="it">
                <AgentAv a={a} dot={false} size={38} />
                {a?.name ?? "Removed agent"}
                <span className="small muted">
                  {a ? `${a.engine}${a.model ? ` · ${a.model}` : ""}` : ""} · {u.tokens.toLocaleString()} tokens
                </span>
                <div className="grow" style={{ margin: "0 12px" }}>
                  <div className="meter" style={{ height: 6 }}>
                    <i style={{ width: `${(u.costMicros / max) * 100}%`, background: a ? COLOURS[a.colour]?.hex : undefined }} />
                  </div>
                </div>
                <span className="num">{dollars(u.costMicros)}</span>
              </div>
            );
          })}
      </div>
      <div className="sect">Limit</div>
      <div className="group">
        <div className="it">
          Monthly limit across all agents
          <span className="right" style={{ gap: 8 }}>
            <span>$</span>
            <input
              className="input sm"
              style={{ width: 100 }}
              inputMode="decimal"
              value={limit}
              placeholder="no limit"
              disabled={!isAdmin}
              onChange={(e) => setLimit(e.target.value.replace(/[^0-9.]/g, ""))}
              aria-label="Monthly limit in dollars"
            />
            {isAdmin && (
              <button className="btn sm" onClick={saveLimit} disabled={Math.round(Number(limit || 0) * 100) === (usage?.limitCents ?? 0)}>
                Save
              </button>
            )}
          </span>
        </div>
        <div className="it small muted">When the limit is hit, agents stop and tell you. Each agent can also have its own budget on its profile.</div>
      </div>
      {editing && (
        <ProviderModal
          p={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(list) => {
            setProviders(list);
            setEditing(null);
          }}
        />
      )}
    </div>
  );
}

export function ProviderModal({ p, onClose, onSaved }: { p: Provider | null; onClose: () => void; onSaved: (l: Provider[]) => void }) {
  const { fail, toast } = useStore();
  const [f, setF] = useState({
    id: p?.id ?? "",
    label: p?.label ?? "",
    kind: p?.kind ?? ("openai-compatible" as Provider["kind"]),
    baseUrl: p?.baseUrl ?? "",
    apiKey: "",
    models: (p?.models ?? []).join(", "),
  });
  const [busy, setBusy] = useState(false);
  const set = (x: Partial<typeof f>) => setF((y) => ({ ...y, ...x }));
  const save = async () => {
    setBusy(true);
    try {
      const id = (f.id || f.label).toLowerCase().replace(/[^a-z0-9_-]/g, "");
      const body: any = { kind: f.kind, baseUrl: f.baseUrl, label: f.label || id, models: f.models.split(/[\s,]+/).filter(Boolean) };
      if (f.apiKey) body.apiKey = f.apiKey;
      const r = await api.put(`/api/providers/${id}`, body);
      toast("Saved");
      onSaved(r.providers);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  const placeholderUrl = f.kind === "anthropic" ? "https://api.anthropic.com" : f.kind === "openai" ? "https://api.openai.com/v1" : "http://localhost:11434/v1";
  return (
    <Modal
      title={p ? `Edit ${p.label || p.id}` : "Add a provider"}
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" style={{ marginLeft: "auto" }} onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || !(f.id || f.label).trim()} onClick={save}>
            Save
          </button>
        </>
      }
    >
      <div className="form">
        <div className="field-row">
          <div>
            <label className="label">Name</label>
            <input className="input sm" value={f.label} onChange={(e) => set({ label: e.target.value })} placeholder="OpenRouter" autoFocus />
          </div>
          <div>
            <label className="label">Kind</label>
            <select className="input sm" value={f.kind} onChange={(e) => set({ kind: e.target.value as Provider["kind"] })}>
              <option value="openai-compatible">OpenAI compatible</option>
              <option value="anthropic">Anthropic</option>
              <option value="openai">OpenAI</option>
            </select>
          </div>
        </div>
        {!p && (
          <div>
            <label className="label">ID</label>
            <input className="input sm mono" value={f.id} onChange={(e) => set({ id: e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, "") })} placeholder={(f.label || "openrouter").toLowerCase().replace(/[^a-z0-9_-]/g, "")} />
          </div>
        )}
        <div>
          <label className="label">Base URL</label>
          <input className="input sm mono" value={f.baseUrl} onChange={(e) => set({ baseUrl: e.target.value })} placeholder={placeholderUrl} />
          <div className="hint">Leave empty for the provider's usual address.</div>
        </div>
        <div>
          <label className="label">API key</label>
          <input className="input sm mono" type="password" value={f.apiKey} onChange={(e) => set({ apiKey: e.target.value })} placeholder={p?.hasKey ? "Saved. Type to replace it." : "Not needed for most local models"} autoComplete="off" />
        </div>
        <div>
          <label className="label">Models</label>
          <input className="input sm mono" value={f.models} onChange={(e) => set({ models: e.target.value })} placeholder="anthropic/claude-sonnet-4.5, qwen3" />
          <div className="hint">Separate with commas. These show up as suggestions when you pick a model.</div>
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- hosting (CircleChat Cloud only)
interface HostingInfo {
  workspace: string;
  url: string;
  status: string;
  plan: string;
  planLabel: string;
  monthly: number;
  billingInterval?: string;
  plans: { id: string; label: string; monthly: number; totalCents?: number; perMonthCents?: number; maxAgents: number; vcpu: number; memoryGb: number }[];
  trialEndsAt: string | null;
  /** "€23.20 a month, billed yearly (€278.40)": what this customer really pays. */
  priceDisplay?: string;
  /** "Your plan ends on ...", once the customer cancelled. */
  cancelScheduledNotice?: string | null;
  region: string;
  customDomain: string | null;
  lastBackupAt: string | null;
  backups: { file: string; size: number }[];
  gateway: boolean;
  local: boolean;
  busy: string | null;
  payment_failed_until?: string | null;
  resize_running?: boolean;
}

function Hosting() {
  const { fail, toast, workspace, go, syncHostingState } = useStore();
  const [h, setH] = useState<HostingInfo | null>(null);
  const [busy, setBusy] = useState("");
  const busyRef = useRef(false);
  const [planConflict, setPlanConflict] = useState("");
  const [upgrade, setUpgrade] = useState<(UpgradeQuestion & { plan: HostingInfo["plans"][number] }) | null>(null);
  const [domain, setDomain] = useState("");
  const [del, setDel] = useState(false);
  const [confirm, setConfirm] = useState("");
  const [gone, setGone] = useState(false);
  const load = useCallback(
    () =>
      api
        .get<HostingInfo>("/api/hosting/")
        .then((info) => {
          setH(info);
          syncHostingState(info);
        })
        .catch(fail),
    [fail, syncHostingState],
  );
  useEffect(() => {
    load();
  }, [load]);
  // The job ends on the server: look again until it is done. An update restarts the app, so a failed look is normal.
  const running = h?.busy ?? null;
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => {
      api.get<HostingInfo>("/api/hosting/").then((info) => {
        setH(info);
        syncHostingState(info);
      }, () => {});
    }, 3000);
    return () => clearInterval(t);
  }, [running, syncHostingState]);
  const act = async (path: string, ok: string, body: unknown = {}) => {
    if (busyRef.current) return undefined;
    busyRef.current = true;
    setBusy(path);
    try {
      const r = await api.post<any>(`/api/hosting/${path}`, body);
      toast(ok);
      if (path !== "delete") load(); // after a delete there's nothing left to load
      return r;
    } catch (e) {
      fail(e);
    } finally {
      busyRef.current = false;
      setBusy("");
    }
  };
  const openBilling = async () => {
    const r = await act("portal", "Opening billing");
    // In this tab: phones block a new window that opens after a wait.
    if (r?.url) location.href = r.url;
  };
  const planFailed = (e: unknown) => {
    if (!(e instanceof ApiError && e.status === 409)) return fail(e);
    const text = e.data?.message ?? e.message;
    setPlanConflict(text);
    toast(text, true);
    void load();
  };
  const askUpgrade = async (p: HostingInfo["plans"][number]) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy("preview");
    setPlanConflict("");
    try {
      const { lines, prorationDate } = await api.get<UpgradeQuestion>(`/api/hosting/plan-preview/${p.id}`);
      setUpgrade({ plan: p, lines, prorationDate });
    } catch (e) {
      // 404: a control plane without previews. 5xx: the price can't be read now.
      if (e instanceof ApiError && e.status < 500 && e.status !== 404) planFailed(e);
      else setUpgrade({ plan: p, ...upgradeWithoutPreview(p, h?.billingInterval === "year") });
    } finally {
      busyRef.current = false;
      setBusy("");
    }
  };
  const upgradePlan = async () => {
    if (busyRef.current || !upgrade) return;
    busyRef.current = true;
    setBusy("plan");
    try {
      await api.post<any>("/api/hosting/plan", { plan: upgrade.plan.id, prorationDate: upgrade.prorationDate });
      toast(`Moving to ${upgrade.plan.label}`);
      await load();
    } catch (e) {
      // a yearly plan without a price: the answer is the address of the billing page
      if (e instanceof ApiError && e.data?.url) location.href = e.data.url;
      planFailed(e);
    } finally {
      setUpgrade(null);
      busyRef.current = false;
      setBusy("");
    }
  };
  if (gone)
    return (
      <div className="page">
        <h2 className="h2">Workspace deleted</h2>
        <p className="muted" style={{ marginTop: 8 }}>Your server and its data are being deleted, and the subscription has stopped. You can close this tab.</p>
      </div>
    );
  if (!h) return <div className="page"><p className="muted">Loading…</p></div>;
  const kb = (n: number) => (n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} kB`);
  const toDate = (s: string) => new Date(s.includes("T") ? s : s.replace(" ", "T") + "Z");
  // "18 Nov 2026" and "18 Nov, 13:00": short and the same everywhere
  const day = (s: string | null) => (s ? toDate(s).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "never");
  const when = (s: string | null) =>
    s ? toDate(s).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "never";
  const bigger = (h.plans ?? []).filter((p) => p.monthly > h.monthly);
  const notices = parseHostingNotices(h);
  return (
    <div className="page">
      <h2 className="h2">Hosting</h2>
      <p className="muted" style={{ marginTop: 4 }}>
        {h.workspace} runs on its own server {h.local ? "on this computer (local mode)" : `in ${h.region}`}. Run by CircleChat Cloud.
      </p>

      {(notices.paymentFailedDate || notices.resizeRunning || planConflict) && (
        <div className="hosting-notices">
          {notices.paymentFailedDate && (
            <div className="hosting-notice warn" role="alert">
              <span className="hosting-notice-ic" aria-hidden="true">
                <Icon n="alert" size="sm" />
              </span>
              <span className="grow">{paymentFailedText(notices.paymentFailedDate)}</span>
              <button type="button" className="btn sm" disabled={!!busy} onClick={openBilling}>
                Payment and invoices
              </button>
            </div>
          )}
          {notices.resizeRunning && (
            <div className="hosting-notice info" role="status">
              <span className="hosting-notice-ic" aria-hidden="true">
                <Icon n="refresh" size="sm" />
              </span>
              <span className="grow">{RESIZE_RUNNING_TEXT}</span>
            </div>
          )}
          {planConflict && (
            <div className="hosting-notice info" role="alert">
              <span className="hosting-notice-ic" aria-hidden="true">
                <Icon n="alert" size="sm" />
              </span>
              <span className="grow">{planConflict}</span>
            </div>
          )}
        </div>
      )}

      <div className="sect">Plan and billing</div>
      <div className="group">
        <div className="it">
          <span className="ic"><Icon n="dollar" /></span>
          <div className="grow">
            {h.planLabel}, {h.billingInterval === "year" && h.priceDisplay ? h.priceDisplay : `€${h.monthly} a month`}
            <div className="small muted">
              {h.cancelScheduledNotice ||
                `${h.trialEndsAt ? `Free trial until ${day(h.trialEndsAt)}.` : h.billingInterval === "year" ? "Billed yearly." : "Billed monthly."} You can cancel in Payment and invoices.`}
            </div>
          </div>
          <button type="button" className="btn sm" disabled={!!busy} onClick={openBilling}>
            Payment and invoices
          </button>
        </div>
        {bigger.map((p) => (
          <div className="it" key={p.id}>
            <span className="ic"><Icon n="layers" /></span>
            <div className="grow">
              Move to {p.label}, €{p.monthly} a month
              <div className="small muted">Up to {p.maxAgents} agents, {p.vcpu} vCPU, {p.memoryGb} GB. The server restarts once.</div>
            </div>
            <button type="button" className="btn sm" disabled={!!busy || h.status !== "active" || notices.resizeRunning} onClick={() => askUpgrade(p)}>
              Upgrade
            </button>
          </div>
        ))}
        {!bigger.length && <div className="it"><span className="grow small muted">You're on the biggest plan. To move to a smaller one, write to support@circlechat.co.</span></div>}
      </div>

      <div className="sect">Server</div>
      <div className="group">
        <div className="it">
          <span className="ic"><Icon n="server" /></span>
          <div className="grow">
            {h.busy ? `${h.busy}…` : h.status === "active" ? "Running" : h.status}
            <div className="small muted">{h.url.replace(/^https?:\/\//, "")}</div>
          </div>
          <button className="btn sm" disabled={!!busy || h.status !== "active"} onClick={() => act("restart", "Restarting")}>Restart</button>
          <button className="btn sm" disabled={!!busy || h.status !== "active"} onClick={() => act("upgrade", "Updating to the latest version")}>Update</button>
        </div>
      </div>

      <div className="sect">Backups</div>
      <div className="group">
        <div className="it">
          <span className="ic"><Icon n="layers" /></span>
          <div className="grow">
            Every night, the last 7 kept
            <div className="small muted">Last backup: {when(h.lastBackupAt)}</div>
          </div>
          <button className="btn sm" disabled={!!busy || h.status !== "active"} onClick={() => act("backup", "Backing up")}>Back up now</button>
        </div>
        {h.backups.map((b) => (
          <div className="it" key={b.file}>
            <span className="ic"><Icon n="file" /></span>
            <div className="grow">
              {b.file.replace(/\.(tar|sql)\.gz$/, "").replace("T", " ")}
              <div className="small muted">{kb(b.size)}</div>
            </div>
            <a className="btn sm" href={`/api/hosting/backups/${encodeURIComponent(b.file)}`} download>Download</a>
            <button className="btn sm" disabled={!!busy} onClick={() => window.confirm("Put the workspace back to this backup? Anything newer is lost.") && act("restore", "Restoring", { file: b.file })}>
              Restore
            </button>
          </div>
        ))}
      </div>

      <div className="sect">Custom domain</div>
      <div className="group">
        <div className="it">
          <span className="ic"><Icon n="globe" /></span>
          <div className="grow">
            {h.customDomain ? <>Also served at <b>{h.customDomain}</b></> : "Use your own domain"}
            <div className="small muted">Add a CNAME record pointing to {h.url.replace(/^https?:\/\//, "")} first. We set up HTTPS for it.</div>
          </div>
          {h.customDomain ? (
            <button className="btn sm" disabled={!!busy} onClick={() => act("domain", "Removing the domain", { domain: "" })}>Remove</button>
          ) : (
            <span className="it-actions">
              <input className="input sm" style={{ width: 200 }} placeholder="chat.example.com" value={domain} onChange={(e) => setDomain(e.target.value.trim().toLowerCase())} aria-label="Custom domain" />
              <button className="btn sm" disabled={!!busy || !domain || h.local} onClick={() => act("domain", "Adding the domain", { domain })}>Add</button>
            </span>
          )}
        </div>
      </div>

      <div className="sect">AI credits</div>
      <div className="group">
        <div className="it">
          <span className="ic"><Icon n="zap" /></span>
          <div className="grow">
            CircleChat models, paid by credits
            <div className="small muted">Your plan includes credits every month. Top up or use your own keys any time.</div>
          </div>
          <button className="btn sm" onClick={() => go("/settings/credits")}>Credits</button>
        </div>
      </div>

      <div className="sect">Your data</div>
      <div className="group">
        <div className="it">
          <span className="ic"><Icon n="file" /></span>
          <div className="grow">
            Download all data
            <div className="small muted">Chats, tasks, memory, people, agents and their files, as one .tar.gz file.</div>
          </div>
          <a className="btn sm" href="/api/workspace/export" download>Download</a>
        </div>
        <div className="it">
          <span className="ic danger"><Icon n="trash" /></span>
          <div className="grow">
            Delete workspace
            <div className="small muted">Deletes the server, every chat, agent, key and file, and our backups, and stops the subscription. This can't be undone.</div>
          </div>
          <button className="btn sm danger" onClick={() => setDel(true)}>Delete</button>
        </div>
      </div>
      {upgrade && (
        <Modal
          title={`Upgrade to ${upgrade.plan.label}?`}
          width={480}
          onClose={() => setUpgrade(null)}
          footer={
            <>
              <button className="btn" disabled={!!busy} onClick={() => setUpgrade(null)}>Cancel</button>
              <button className="btn primary" disabled={!!busy} onClick={upgradePlan}>
                {upgrade.billingPage ? "Open the billing page" : `Upgrade to ${upgrade.plan.label}`}
              </button>
            </>
          }
        >
          {upgrade.lines.map((line, i) => <p key={line} style={{ marginTop: i ? 10 : 0 }}>{line}</p>)}
        </Modal>
      )}
      {del && (
        <Modal
          title="Delete this workspace?"
          sub="Download your data first if you want a copy."
          onClose={() => setDel(false)}
          footer={
            <>
              <button className="btn" onClick={() => setDel(false)}>Cancel</button>
              <button
                className="btn danger"
                disabled={!!busy || confirm.trim() !== workspace}
                onClick={async () => {
                  const r = await act("delete", "Deleting", { confirm });
                  if (r) setGone(true);
                }}
              >
                Delete for good
              </button>
            </>
          }
        >
          <label className="small muted">
            Type <b>{workspace}</b> to confirm
          </label>
          <input className="input" value={confirm} onChange={(e) => setConfirm(e.target.value)} aria-label="Workspace name" />
        </Modal>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- credits (CircleChat Cloud only)
export interface CreditsInfo {
  usedPct?: number;
  creditsPerEur?: number;
  monthlyCredits?: number;
  balanceEur: number;
  included: { grantEur: number; leftEur: number; usedEur: number; periodStart: string | null };
  topupEur: number;
  usage: { day: string; eur: number; pct?: number }[];
  packs: number[];
  plan: string;
  low: boolean;
  empty: boolean;
  /** Optional catalog call totals reported by the control plane. */
  catalog?: { calls?: number; count?: number; eur?: number };
  catalogCalls?: { calls?: number; count?: number; eur?: number } | number;
  catalogEur?: number;
  byKind?: Record<string, { calls?: number; count?: number; eur?: number }>;
}

function readCatalogCreditUsage(c: CreditsInfo): { count: number; eur: number } | null {
  const fromCatalog = c.catalog;
  if (fromCatalog && (typeof fromCatalog.calls === "number" || typeof fromCatalog.count === "number" || typeof fromCatalog.eur === "number")) {
    return { count: Number(fromCatalog.calls ?? fromCatalog.count ?? 0), eur: Number(fromCatalog.eur ?? 0) };
  }
  if (c.catalogCalls && typeof c.catalogCalls === "object") {
    return { count: Number(c.catalogCalls.calls ?? c.catalogCalls.count ?? 0), eur: Number(c.catalogCalls.eur ?? 0) };
  }
  if (typeof c.catalogCalls === "number") {
    return { count: c.catalogCalls, eur: Number(c.catalogEur ?? 0) };
  }
  const byKind = c.byKind?.catalog_call;
  if (byKind && (typeof byKind.calls === "number" || typeof byKind.count === "number" || typeof byKind.eur === "number")) {
    return { count: Number(byKind.calls ?? byKind.count ?? 0), eur: Number(byKind.eur ?? 0) };
  }
  return null;
}

function Credits() {
  const { fail, toast, go } = useStore();
  const [c, setC] = useState<CreditsInfo | null>(null);
  const [busy, setBusy] = useState(0);
  const load = useCallback(() => api.get<CreditsInfo>("/api/hosting/credits").then(setC).catch(fail), [fail]);
  useEffect(() => {
    load();
    if (new URLSearchParams(location.search).get("topup") === "done") toast("Thanks. Your credits are added.");
  }, [load, toast]);
  const topup = async (pack: number) => {
    setBusy(pack);
    try {
      const r = await api.post<{ url: string }>("/api/hosting/credits/topup", { pack });
      location.href = r.url;
    } catch (e) {
      fail(e);
      setBusy(0);
    }
  };
  if (!c) return <div className="page"><p className="muted">Loading…</p></div>;
  const per = c.creditsPerEur ?? 100;
  const pool = c.included.usedEur + Math.max(c.balanceEur, 0);
  const used = c.usedPct ?? (pool > 0 ? (c.included.usedEur / pool) * 100 : c.empty ? 100 : 0);
  const level = used >= 90 ? "red" : used >= 80 ? "yellow" : "blue";
  const pctText = (n: number) => (n > 0 && n < 1 ? "<1%" : `${Math.round(n)}%`);
  const dayPct = (u: CreditsInfo["usage"][number]) => u.pct ?? (pool > 0 ? (u.eur / pool) * 100 : 0);
  const maxDay = Math.max(0.1, ...c.usage.map(dayPct));
  const n = (x: number) => x.toLocaleString();
  const catUsage = readCatalogCreditUsage(c);
  return (
    <div className="page">
      <h2 className="h2">Credits</h2>
      <p className="muted" style={{ marginTop: 4 }}>Agents on CircleChat models and managed catalog apps use AI credits. Your own keys in Models and keys don't.</p>
      {(c.low || c.empty) && (
        <div className="credit-alert" role="status">
          {c.empty ? "Credits are used up. Agents on CircleChat models and managed catalog apps will wait until you top up." : "Credits are running low."}
        </div>
      )}
      <div className="group" style={{ padding: 22, marginTop: 18 }}>
        <div className="small muted" style={{ fontWeight: 600 }}>Used this month</div>
        <div className="big-n" style={{ fontSize: 36, marginTop: 2 }}>{pctText(used)}</div>
        <div className={"credit-meter " + level} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(used)} aria-label="Credits used this month">
          <i style={{ width: `${Math.min(100, used)}%` }} />
        </div>
        <div className="small muted" style={{ marginTop: 10 }}>
          {c.monthlyCredits ? `Your plan includes ${n(c.monthlyCredits)} credits a month. ` : ""}Included credits renew each billing month. Top-ups never expire.
        </div>
      </div>

      <div className="sect">Top up</div>
      <div className="packs">
        {c.packs.map((p) => (
          <button key={p} className="pack" disabled={!!busy} onClick={() => topup(p)}>
            <b>{n(p * per)} credits</b>
            <span>{busy === p ? "Opening…" : `€${p}`}</span>
          </button>
        ))}
      </div>
      <div className="small muted" style={{ marginTop: 8 }}>One-time payment. Credits are added right after.</div>

      <div className="sect">Used per day</div>
      <div className="group">
        {catUsage && (
          <div className="it">
            <span className="small grow">
              App catalog calls this month:{" "}
              <button type="button" className="cat-price-link" onClick={() => go("/settings/catalog")}>
                {n(catUsage.count)} {catUsage.count === 1 ? "call" : "calls"}
              </button>
            </span>
            <span className="small num" style={{ fontWeight: 600 }}>{formatEur(catUsage.eur)}</span>
          </div>
        )}
        {c.usage.length === 0 && !catUsage && <div className="it small muted">Nothing used yet.</div>}
        {c.usage.map((u) => (
          <div className="it" key={u.day}>
            <span style={{ width: 110 }} className="small">{new Date(u.day + "T12:00:00Z").toLocaleDateString(undefined, { day: "numeric", month: "short" })}</span>
            <div className="meter grow" style={{ height: 6 }}><i style={{ width: `${(dayPct(u) / maxDay) * 100}%` }} /></div>
            <span className="small num" style={{ width: 70, textAlign: "right" }}>{pctText(dayPct(u))}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- Sign-in and app connections (OAuth)
const OAUTH_HOWTO: Record<OAuthProviderId, { title: string; steps: string[]; portalUrl: string; portalLabel: string }> = {
  google: {
    title: "Google",
    steps: [
      "Open Google Cloud Console and pick or create a project.",
      "Open APIs and Services, then OAuth consent screen, and enter your workspace name.",
      "Open Credentials, choose Create Credentials, then OAuth client ID (Web application).",
      "Paste the redirect URL below into Authorized redirect URIs.",
      "Copy the Client ID and Client secret into the fields below and click Save.",
    ],
    portalUrl: "https://console.cloud.google.com/apis/credentials",
    portalLabel: "Open Google Cloud Console",
  },
  microsoft: {
    title: "Microsoft",
    steps: [
      "Open Microsoft Entra admin center and go to App registrations.",
      "Select New registration and pick Web as the redirect URI platform.",
      "Paste the redirect URL below as the Redirect URI.",
      "Copy the Application (client) ID from Overview into Client ID below.",
      "Open Certificates and secrets, add a client secret, and paste its value below.",
    ],
    portalUrl: "https://entra.microsoft.com/",
    portalLabel: "Open Microsoft Entra",
  },
};

function OAuthSettings() {
  const { fail } = useStore();
  const [providers, setProviders] = useState<OAuthProviderConfig[] | null>(null);
  const load = useCallback(() => {
    api
      .get<{ providers: OAuthProviderConfig[] }>("/api/oauth/providers")
      .then((r) => setProviders(r.providers))
      .catch(fail);
  }, [fail]);
  useEffect(() => {
    load();
  }, [load]);

  return (
    <div className="page wide">
      <h2 className="h2">Sign-in and app connections</h2>
      <p className="muted" style={{ marginTop: 4 }}>
        Add your own Google or Microsoft OAuth app so teammates can sign in and connect apps with one click. Client secrets stay encrypted in the vault.
      </p>
      {!providers ? (
        <div className="muted" style={{ marginTop: 20 }}>Loading…</div>
      ) : (
        <div className="col" style={{ gap: 18, marginTop: 20 }}>
          {providers.map((p) => (
            <OAuthProviderCard key={p.id} provider={p} onSaved={setProviders} />
          ))}
        </div>
      )}
    </div>
  );
}

function OAuthProviderCard({
  provider,
  onSaved,
}: {
  provider: OAuthProviderConfig;
  onSaved: (list: OAuthProviderConfig[]) => void;
}) {
  const { fail, toast } = useStore();
  const info = OAUTH_HOWTO[provider.id];
  const [clientId, setClientId] = useState(provider.clientId);
  const [clientSecret, setClientSecret] = useState("");
  const [tenant, setTenant] = useState(provider.tenant || "common");
  const [enabledLogin, setEnabledLogin] = useState(provider.enabledLogin);
  const [autoJoin, setAutoJoin] = useState(provider.autoJoin);
  const [domains, setDomains] = useState(provider.allowedDomains.join(", "));
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copiedPerm, setCopiedPerm] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  useEffect(() => {
    setClientId(provider.clientId);
    setTenant(provider.tenant || "common");
    setEnabledLogin(provider.enabledLogin);
    setAutoJoin(provider.autoJoin);
    setDomains(provider.allowedDomains.join(", "));
  }, [provider]);

  const copyRedirect = async () => {
    try {
      await navigator.clipboard.writeText(provider.redirectUrl);
      setCopied(true);
      toast("Redirect URL copied");
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast("Select the URL and copy it", true);
    }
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

  const save = async (e?: FormEvent) => {
    e?.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const body: Record<string, unknown> = {
        clientId: clientId.trim(),
        enabledLogin,
        autoJoin: enabledLogin ? autoJoin : false,
        allowedDomains: domains
          .split(/[\s,]+/)
          .map((d) => d.trim())
          .filter(Boolean),
      };
      if (clientSecret.trim()) body.clientSecret = clientSecret.trim();
      if (provider.id === "microsoft") body.tenant = tenant.trim() || "common";
      const r = await api.put<{ providers: OAuthProviderConfig[] }>(`/api/oauth/providers/${provider.id}`, body);
      setClientSecret("");
      onSaved(r.providers);
      toast(`${info.title} OAuth saved`);
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await api.del<{ providers: OAuthProviderConfig[] }>(`/api/oauth/providers/${provider.id}`);
      setClientSecret("");
      setConfirmRemove(false);
      onSaved(r.providers);
      toast(`${info.title} OAuth removed`);
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  const statusText = !provider.configured
    ? "Not set up yet."
    : provider.enabledLogin
      ? provider.autoJoin && provider.allowedDomains.length
        ? `Ready for sign-in (auto-join for ${provider.allowedDomains.join(", ")}) and app connections.`
        : "Ready for sign-in and app connections."
      : "Ready for app connections. Sign-in button is off.";

  const canSave = !!clientId.trim() && (provider.hasSecret || !!clientSecret.trim());

  return (
    <form className="oauth-card" onSubmit={save} aria-label={`${info.title} OAuth settings`}>
      <div className="row" style={{ gap: 12 }}>
        <span className="oauth-brand-ic">
          {provider.id === "google" ? <GoogleMark size={22} /> : <MicrosoftMark size={20} />}
        </span>
        <div className="grow" style={{ minWidth: 0 }}>
          <b style={{ fontSize: 17, fontWeight: 650 }}>{info.title}</b>
          <div className="small muted">{statusText}</div>
        </div>
        <span className={`status ${provider.configured ? "done" : "off"}`}>
          {provider.configured ? (provider.enabledLogin ? "Sign-in on" : "Ready") : "Not set up"}
        </span>
      </div>

      <div className="oauth-howto">
        <div className="row" style={{ marginBottom: 6 }}>
          <b className="small">Setup steps</b>
          <a href={info.portalUrl} target="_blank" rel="noopener noreferrer" className="small oauth-portal-link" style={{ marginLeft: "auto" }}>
            {info.portalLabel}
            <Icon n="arrow" size="sm" />
          </a>
        </div>
        <ol className="oauth-steps">
          {info.steps.map((s, i) => (
            <li key={i}>{s}</li>
          ))}
        </ol>
        <div style={{ marginTop: 10 }}>
          <label className="label" htmlFor={`oauth-redir-${provider.id}`}>
            Redirect URL
          </label>
          <div className="copy-row">
            <input
              id={`oauth-redir-${provider.id}`}
              className="input sm mono oauth-copy-input"
              readOnly
              value={provider.redirectUrl}
              onFocus={(e) => e.currentTarget.select()}
            />
            <button type="button" className="btn sm" onClick={copyRedirect}>
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
        </div>
        {provider.id === "microsoft" && (
          <div style={{ marginTop: 12 }}>
            <div className="label">Outlook mailbox permissions (delegated)</div>
            <div className="small muted" style={{ marginBottom: 6 }}>
              Add these two permissions under API permissions in Entra if you want to connect Outlook agent mailboxes.
            </div>
            <div className="mb-perm-list">
              {OUTLOOK_MAILBOX_PERMISSIONS.map((perm, idx) => (
                <div key={perm} className="copy-row">
                  <input
                    id={`oauth-ms-perm-${idx}`}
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

      <div className="field-row">
        <div>
          <label className="label" htmlFor={`oauth-cid-${provider.id}`}>
            Client ID
          </label>
          <input
            id={`oauth-cid-${provider.id}`}
            className="input sm mono"
            value={clientId}
            onChange={(e) => setClientId(e.target.value)}
            placeholder={provider.id === "google" ? "123456.apps.googleusercontent.com" : "00000000-0000-0000-0000-000000000000"}
            autoComplete="off"
          />
        </div>
        <div>
          <label className="label" htmlFor={`oauth-sec-${provider.id}`}>
            Client secret
          </label>
          <input
            id={`oauth-sec-${provider.id}`}
            className="input sm mono"
            type="password"
            value={clientSecret}
            onChange={(e) => setClientSecret(e.target.value)}
            placeholder={provider.hasSecret ? "Saved. Leave blank to keep." : "Paste client secret"}
            autoComplete="new-password"
          />
        </div>
      </div>

      {provider.id === "microsoft" && (
        <div>
          <label className="label" htmlFor="oauth-ms-tenant">
            Tenant
          </label>
          <input
            id="oauth-ms-tenant"
            className="input sm mono"
            value={tenant}
            onChange={(e) => setTenant(e.target.value)}
            placeholder="common"
            autoComplete="off"
          />
          <div className="hint">Use common for any Microsoft account, or paste your directory (tenant) ID to limit to one organisation.</div>
        </div>
      )}

      <div className="oauth-opts">
        <div className="row" style={{ gap: 12 }}>
          <div className="grow">
            <div style={{ fontWeight: 500 }}>Allow sign in with {info.title}</div>
            <div className="small muted">Shows a "Continue with {info.title}" button on the sign-in and invite pages.</div>
          </div>
          <Toggle on={enabledLogin} onChange={setEnabledLogin} label={`Allow sign in with ${info.title}`} />
        </div>
        {enabledLogin && (
          <div className="col" style={{ gap: 10 }}>
            <div className="row" style={{ gap: 12 }}>
              <div className="grow">
                <div style={{ fontWeight: 500 }}>People with these email domains can join</div>
                <div className="small muted">Anyone with a verified email on these domains joins as a member without an invite link.</div>
              </div>
              <Toggle on={autoJoin} onChange={setAutoJoin} label={`Allow automatic join for ${info.title}`} />
            </div>
            {autoJoin && (
              <div>
                <label className="label" htmlFor={`oauth-dom-${provider.id}`}>
                  Allowed email domains
                </label>
                <input
                  id={`oauth-dom-${provider.id}`}
                  className="input sm mono oauth-copy-input"
                  value={domains}
                  onChange={(e) => setDomains(e.target.value)}
                  placeholder="lumen.io, acme.com"
                />
              </div>
            )}
          </div>
        )}
      </div>

      <div className="row oauth-actions">
        <span className="small muted grow">{provider.hasSecret ? "Client secret is stored encrypted in the vault." : "Enter both Client ID and Client secret to save."}</span>
        {provider.configured &&
          (confirmRemove ? (
            <>
              <button type="button" className="btn sm ghost" onClick={() => setConfirmRemove(false)}>
                Cancel
              </button>
              <button type="button" className="btn sm danger" disabled={busy} onClick={remove}>
                Confirm remove
              </button>
            </>
          ) : (
            <button type="button" className="btn sm ghost danger" disabled={busy} onClick={() => setConfirmRemove(true)}>
              Remove
            </button>
          ))}
        <button type="submit" className="btn sm primary" disabled={busy || !canSave}>
          {busy ? "Saving…" : "Save"}
        </button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- Composio app catalog key (admin)
function CatalogKeySettings() {
  const { fail, toast, go, hosted } = useStore();
  const [status, setStatus] = useState<CatalogStatus | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [testRes, setTestRes] = useState<{ ok: boolean; detail: string } | null>(null);

  const load = useCallback(() => {
    api
      .get<CatalogStatus>("/api/catalog/status")
      .then((s) => setStatus(s))
      .catch(fail);
  }, [fail]);

  useEffect(() => {
    load();
  }, [load]);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!apiKey.trim()) return;
    setBusy(true);
    setTestRes(null);
    try {
      const r = await api.put<{ ok: boolean; projectName: string; status: CatalogStatus }>("/api/catalog/key", { apiKey: apiKey.trim() });
      setApiKey("");
      setStatus(r.status);
      toast("Composio key saved");
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  const test = async () => {
    setTesting(true);
    setTestRes(null);
    try {
      const r = await api.post<{ ok: boolean; detail: string }>("/api/catalog/key/test", apiKey.trim() ? { apiKey: apiKey.trim() } : {});
      setTestRes(r);
    } catch (err) {
      setTestRes({ ok: false, detail: err instanceof Error ? err.message : String(err) });
    } finally {
      setTesting(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    setTestRes(null);
    try {
      const r = await api.del<{ ok: boolean; status: CatalogStatus }>("/api/catalog/key");
      setStatus(r.status);
      setConfirmRemove(false);
      toast("Composio key removed");
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  const refresh = async () => {
    setRefreshing(true);
    try {
      const r = await api.post<{ ok: boolean; status: CatalogStatus }>("/api/catalog/refresh");
      setStatus(r.status);
      toast("App catalog refreshed");
    } catch (err) {
      fail(err);
      load();
    } finally {
      setRefreshing(false);
    }
  };

  const configured = !!status?.configured;
  const managed = !!status?.managed || status?.source === "managed";
  const unavailable = managed && !!status?.unavailable;
  const pricePerCallEur = managed && typeof status?.pricePerCallEur === "number" ? status.pricePerCallEur : null;
  const callsToday = status?.callsToday ?? 0;
  const callsMonth = status?.callsMonth ?? 0;
  const costToday =
    typeof status?.costTodayEur === "number"
      ? status.costTodayEur
      : pricePerCallEur !== null
        ? callsToday * pricePerCallEur
        : null;
  const costMonth =
    typeof status?.costMonthEur === "number"
      ? status.costMonthEur
      : pricePerCallEur !== null
        ? callsMonth * pricePerCallEur
        : null;
  const fromSettings = status?.source === "settings";
  const fromEnv = status?.source === "env";

  return (
    <div className="page">
      <div className="row" style={{ gap: 10, flexWrap: "wrap" }}>
        <h2 className="h2">App catalog</h2>
        <button type="button" className="btn sm" style={{ marginLeft: "auto" }} onClick={() => go("/settings/apps")}>
          Open Apps
          <Icon n="arrow" size="sm" />
        </button>
      </div>
      <p className="muted" style={{ marginTop: 4 }}>
        {managed
          ? "Connect about 2,000 more apps using your workspace AI credits. No separate API key is needed."
          : "Add one Composio API key so builders can connect about 2,000 more apps. The key stays encrypted in this server's vault."}
      </p>

      {managed ? (
        <>
          <div className="sect">Hosting</div>
          <div className="cat-key-card">
            <div className="row" style={{ gap: 12, flexWrap: "wrap" }}>
              <span className="oauth-brand-ic">
                <Icon n="grid" />
              </span>
              <div className="grow" style={{ minWidth: 0 }}>
                <b style={{ fontSize: 16, fontWeight: 600 }}>Managed by CircleChat hosting</b>
                <div className="small muted">
                  {unavailable
                    ? status?.unavailableReason || "The app catalog is temporarily unavailable. Try again shortly."
                    : pricePerCallEur !== null
                      ? `Each tool call uses ${formatCallPrice(pricePerCallEur)} of AI credits.`
                      : "Powered by CircleChat hosting."}
                </div>
              </div>
              <span className={`status ${unavailable ? "blocked" : "done"}`}>
                <Icon n={unavailable ? "alert" : "check"} />
                {unavailable ? "Unavailable" : "Active"}
              </span>
            </div>
            {hosted && (
              <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                <button type="button" className="btn sm" onClick={() => go("/settings/credits")}>
                  Credits
                </button>
              </div>
            )}
          </div>
        </>
      ) : (
        <>
          <div className="sect">Composio API key</div>
          <form className="cat-key-card" onSubmit={save}>
            <div className="row" style={{ gap: 12, flexWrap: "wrap" }}>
              <span className="oauth-brand-ic">
                <Icon n="grid" />
              </span>
              <div className="grow" style={{ minWidth: 0 }}>
                <b style={{ fontSize: 16, fontWeight: 600 }}>{status?.projectName || "Composio"}</b>
                <div className="small muted">
                  {configured
                    ? fromEnv
                      ? "Key is set through the CIRCLECHAT_COMPOSIO_KEY environment variable."
                      : "Key is set and encrypted in the vault."
                    : "No key is saved yet."}
                </div>
              </div>
              <span className={`status ${configured ? "done" : "sleeping"}`}>
                <Icon n={configured ? "check" : "key"} />
                {configured ? "Key is set" : "Not set"}
              </span>
            </div>

            <div>
              <label className="label" htmlFor="composio-api-key">
                {configured ? "Replace API key" : "Composio project API key"}
              </label>
              <input
                id="composio-api-key"
                className="input sm mono"
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={configured ? "Paste a new API key" : "Paste Composio API key"}
                autoComplete="off"
              />
              <div className="hint">Never shown again after saving. Built-in apps keep working with or without a key.</div>
            </div>

            {testRes && <div className={testRes.ok ? "ok-msg" : "err-msg"}>{testRes.detail}</div>}

            <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
              <button type="button" className="btn sm" disabled={testing || (!configured && !apiKey.trim())} onClick={test}>
                {testing ? "Testing…" : "Test"}
              </button>
              {fromSettings &&
                (confirmRemove ? (
                  <>
                    <button type="button" className="btn sm ghost" onClick={() => setConfirmRemove(false)}>
                      Cancel
                    </button>
                    <button type="button" className="btn sm danger" disabled={busy} onClick={remove}>
                      Confirm remove
                    </button>
                  </>
                ) : (
                  <button type="button" className="btn sm ghost danger" disabled={busy} onClick={() => setConfirmRemove(true)}>
                    Remove
                  </button>
                ))}
              <button type="submit" className="btn sm primary" style={{ marginLeft: "auto" }} disabled={busy || !apiKey.trim()}>
                {busy ? "Saving…" : "Save key"}
              </button>
            </div>
          </form>
        </>
      )}

      <div className="sect">Catalog usage</div>
      <div className="cat-key-card">
        <div className="cat-stats-grid">
          <div className="cat-stat-tile">
            <span className="cat-stat-lbl">Catalog tool calls today</span>
            <span className="cat-stat-val">{callsToday.toLocaleString()}</span>
            {managed && costToday !== null && <span className="cat-stat-cost">{formatEur(costToday)}</span>}
          </div>
          <div className="cat-stat-tile">
            <span className="cat-stat-lbl">This month</span>
            <span className="cat-stat-val">{callsMonth.toLocaleString()}</span>
            {managed && costMonth !== null && <span className="cat-stat-cost">{formatEur(costMonth)}</span>}
          </div>
        </div>
        <div className="small muted">
          {managed
            ? "Only successful catalog tool calls use AI credits. Browsing and connecting apps are free."
            : "Composio bills by tool call. CircleChat counts every catalog tool run here."}
        </div>
      </div>

      {configured && (
        <>
          <div className="sect">Catalog sync</div>
          <div className="cat-key-card">
            <div className="row" style={{ gap: 12, flexWrap: "wrap" }}>
              <div className="grow">
                <b style={{ fontWeight: 600 }}>Cached app list</b>
                <div className="small muted">
                  {status?.syncing
                    ? "Refreshing the catalog in the background."
                    : status?.lastSyncAt
                      ? `Last refreshed ${ago(status.lastSyncAt)}. Refreshes automatically once a day.`
                      : "Waiting for first sync."}
                </div>
                {status?.lastSyncError && <div className="err-msg" style={{ marginTop: 6 }}>{status.lastSyncError}</div>}
              </div>
              <button type="button" className="btn sm" disabled={refreshing || !!status?.syncing} onClick={refresh}>
                <Icon n="refresh" size="sm" />
                {refreshing || status?.syncing ? "Refreshing…" : "Refresh"}
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- workspace approval settings
function ApprovalSettings() {
  const { fail, toast, autoApprovalsEnabled, setAutoApprovalsEnabled } = useStore();
  const [rules, setRules] = useState<AlwaysAskRule[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [kind, setKind] = useState<"tool" | "tag">("tool");
  const [value, setValue] = useState("");
  const [label, setLabel] = useState("");

  const load = useCallback(() => {
    api
      .get<{ autoApprovalsEnabled?: boolean; alwaysAskRules?: AlwaysAskRule[] }>("/api/settings")
      .then((s) => {
        if (typeof s.autoApprovalsEnabled === "boolean") setAutoApprovalsEnabled(s.autoApprovalsEnabled);
        if (Array.isArray(s.alwaysAskRules)) setRules(s.alwaysAskRules);
        setLoaded(true);
      })
      .catch(fail);
  }, [fail, setAutoApprovalsEnabled]);

  useEffect(() => {
    load();
  }, [load]);

  const toggleWorkspaceAuto = async (next: boolean) => {
    setBusy(true);
    setAutoApprovalsEnabled(next);
    try {
      await api.put("/api/settings", { autoApprovalsEnabled: next });
      toast(next ? "Agents may work without approvals" : "All agents will ask first");
    } catch (e) {
      setAutoApprovalsEnabled(!next);
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const persistRules = async (next: AlwaysAskRule[], msg: string) => {
    setBusy(true);
    try {
      const r = await api.put<{ alwaysAskRules?: AlwaysAskRule[] }>("/api/settings", { alwaysAskRules: next });
      if (Array.isArray(r.alwaysAskRules)) setRules(r.alwaysAskRules);
      toast(msg);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const addRule = async (e: FormEvent) => {
    e.preventDefault();
    const cleanVal = value.trim().toLowerCase().replace(/[^a-z0-9_.:-]/g, "");
    if (!cleanVal) return;
    if (rules.some((r) => r.kind === kind && r.value.toLowerCase() === cleanVal)) {
      toast("That entry is already on the list", true);
      return;
    }
    const next: AlwaysAskRule[] = [
      ...rules,
      {
        id: `rule_${kind}_${cleanVal}`,
        kind,
        value: cleanVal,
        ...(label.trim() ? { label: label.trim() } : {}),
      },
    ];
    await persistRules(next, "Added to always-ask list");
    setValue("");
    setLabel("");
  };

  const removeRule = async (ruleId: string) => {
    const next = rules.filter((r) => r.id !== ruleId);
    await persistRules(next, "Removed from always-ask list");
  };

  const restoreDefaults = async () => {
    setBusy(true);
    try {
      const r = await api.put<{ alwaysAskRules?: AlwaysAskRule[] }>("/api/settings", { resetAlwaysAskRules: true });
      if (Array.isArray(r.alwaysAskRules)) setRules(r.alwaysAskRules);
      toast("Defaults restored");
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page">
      <h2 className="h2">Approvals</h2>
      <p className="muted" style={{ marginTop: 4 }}>
        Control whether agents can work without approvals and which high-risk actions always require a person.
      </p>

      <div className="sect">Workspace mode</div>
      <div className="cat-key-card">
        <div className="row" style={{ gap: 14 }}>
          <span className="cat-empty-ic" style={{ width: 40, height: 40, borderRadius: 12 }}>
            <Icon n="shield" />
          </span>
          <div className="grow">
            <b style={{ fontWeight: 600 }}>Agents may work without approvals</b>
            <div className="small muted" style={{ marginTop: 2 }}>
              Let builders switch individual agents to Work on its own. Turning this off makes every agent ask first right away.
            </div>
          </div>
          <Toggle
            on={autoApprovalsEnabled}
            disabled={busy}
            label="Agents may work without approvals"
            onChange={(v) => void toggleWorkspaceAuto(v)}
          />
        </div>
      </div>

      <div className="row" style={{ marginTop: 24, gap: 10 }}>
        <div className="sect" style={{ margin: 0 }}>Always ask, even for agents that work on their own</div>
        <button type="button" className="btn xs ghost" style={{ marginLeft: "auto" }} disabled={busy} onClick={() => void restoreDefaults()}>
          Restore defaults
        </button>
      </div>
      <div className="cat-key-card" style={{ marginTop: 10 }}>
        <div className="small muted">
          Tools matching any rule below still show an approval card for every agent, even in Work on its own mode. Blocked tools are never run.
        </div>

        {loaded && rules.length === 0 ? (
          <div className="cat-info-card">No always-ask rules set. Add a tool name or tag below, or restore defaults.</div>
        ) : (
          <div className="always-ask-list">
            {rules.map((r) => (
              <div key={r.id} className="always-ask-row">
                <span className={"always-ask-kind " + r.kind}>{r.kind === "tag" ? "Tag" : "Tool"}</span>
                <div className="grow" style={{ minWidth: 0 }}>
                  <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                    <code className="tool">{r.value}</code>
                    {r.label && <span className="small muted">{r.label}</span>}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn xs ghost danger"
                  disabled={busy}
                  aria-label={`Remove ${r.value}`}
                  onClick={() => void removeRule(r.id)}
                >
                  Remove
                </button>
              </div>
            ))}
          </div>
        )}

        <form className="always-ask-form" onSubmit={addRule}>
          <Seg
            value={kind}
            options={[
              ["tool", "Tool"],
              ["tag", "Tag"],
            ]}
            onChange={(v) => setKind(v)}
          />
          <input
            className="input sm mono grow"
            style={{ minWidth: 190 }}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder={kind === "tool" ? "Tool name, e.g. email_send" : "Tag name, e.g. payment"}
            aria-label={kind === "tool" ? "Tool name" : "Tag name"}
          />
          <input
            className="input sm"
            style={{ flex: "0 1 170px" }}
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="Short note (optional)"
            aria-label="Short note"
          />
          <button type="submit" className="btn sm primary" disabled={busy || !value.trim()}>
            Add
          </button>
        </form>
      </div>
    </div>
  );
}
