// SPDX-License-Identifier: AGPL-3.0-only
// Sign-in gate, app shell (icon rail) and routes.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api, type User } from "./api.ts";
import { clearUserDrafts } from "./drafts.ts";
import { RESIZE_RUNNING_TEXT, paymentFailedText } from "./hostingNotices.ts";
import { StoreProvider, useStore, usePath, usePhone } from "./store.tsx";
import { Icon, UserAv } from "./ui/ui.tsx";
import { Sprite } from "./ui/Sprite.tsx";
import { AuthScreen, InviteScreen, ResetScreen } from "./screens/Auth.tsx";
import { ChatsScreen } from "./screens/Chats.tsx";
import { NeedsScreen } from "./screens/Needs.tsx";
import { TasksScreen } from "./screens/Tasks.tsx";
import { MemoryScreen } from "./screens/Memory.tsx";
import { PeopleScreen } from "./screens/People.tsx";
import { ProfileScreen, WatchScreen, AddAgentScreen } from "./screens/Agent.tsx";
import { SettingsScreen } from "./screens/Settings.tsx";
import { SearchScreen } from "./screens/Search.tsx";
import { FilesScreen } from "./screens/Files.tsx";
import { PagesScreen } from "./screens/Pages.tsx";
import { SkillsScreen } from "./screens/Skills.tsx";
import { PublicPageScreen } from "./screens/PublicPage.tsx";
import { BrowserPip } from "./screens/Browser.tsx";

interface Boot {
  setupNeeded: boolean;
  workspace: string;
  user: User | null;
  version: string;
  emailReset?: boolean;
  hosted?: { signInUrl: string } | null;
}

export function App() {
  const [boot, setBoot] = useState<Boot | null>(null);
  const [err, setErr] = useState("");
  const [path, go] = usePath();
  const publicMatch = /^\/p\/([^/?#]+)/.exec(path);
  const load = useCallback(() => {
    api
      .get<Boot>("/api/state")
      .then(setBoot)
      .catch((e) => setErr(e.message));
  }, []);
  useEffect(() => {
    if (!publicMatch) load();
  }, [publicMatch, load]);
  useEffect(() => {
    const out = () =>
      setBoot((b) => {
        if (b?.user) clearUserDrafts(b.user.id);
        return b ? { ...b, user: null } : b;
      });
    window.addEventListener("cc:signedout", out);
    return () => window.removeEventListener("cc:signedout", out);
  }, []);

  if (publicMatch) {
    return (
      <>
        <Sprite />
        <PublicPageScreen token={decodeURIComponent(publicMatch[1])} />
      </>
    );
  }

  if (err)
    return (
      <div className="empty" style={{ height: "100vh", justifyContent: "center" }}>
        <Icon n="alert" />
        Can't reach the server: {err}
        <button className="btn" onClick={() => location.reload()}>
          Try again
        </button>
      </div>
    );
  if (!boot) return <Sprite />;
  const inviteMatch = /^\/invite\/([^/?#]+)/.exec(path);
  const resetMatch = /^\/reset\/([^/?#]+)/.exec(path);
  if (!boot.user)
    return (
      <>
        <Sprite />
        {inviteMatch ? (
          <InviteScreen
            token={decodeURIComponent(inviteMatch[1])}
            version={boot.version}
            onDone={() => {
              go("/chats", true);
              load();
            }}
            onSignIn={() => go("/", true)}
          />
        ) : resetMatch ? (
          <ResetScreen
            token={decodeURIComponent(resetMatch[1])}
            version={boot.version}
            onDone={() => {
              go("/chats", true);
              load();
            }}
            onSignIn={() => go("/", true)}
          />
        ) : (
          <AuthScreen setup={boot.setupNeeded} workspace={boot.workspace} version={boot.version} hosted={boot.hosted ?? null} emailReset={!!boot.emailReset} onDone={load} />
        )}
      </>
    );
  return (
    <StoreProvider me={boot.user} workspace={boot.workspace} version={boot.version} hosted={!!boot.hosted} path={path} go={go}>
      <Sprite />
      <Routes />
    </StoreProvider>
  );
}

function Routes() {
  const { path, go } = useStore();
  const [p, q] = path.split("?");
  const parts = p.split("/").filter(Boolean);
  const params = new URLSearchParams(q ?? "");
  useEffect(() => {
    if (parts.length === 0) go("/chats", true);
  }, [parts.length, go]);

  const [a, b, c] = parts;
  let rail = "chats";
  let body: ReactNode = null;
  // phones: is a picked item open (list hidden), and where "Back" goes
  let back: string | null = null;
  switch (a) {
    case "chats":
      body = (
        <ChatsScreen
          chatId={b}
          info={params.get("info") === "1"}
          msgId={params.get("msg") ?? undefined}
          browserAgentId={params.get("browser") ?? undefined}
        />
      );
      if (b) back = params.get("info") === "1" || params.get("browser") ? `/chats/${b}` : "/chats";
      break;
    case "files":
      rail = "files";
      body = (
        <FilesScreen
          chatId={params.get("chat") ?? ""}
          kind={params.get("kind") ?? ""}
          type={params.get("type") ?? ""}
          from={params.get("from") ?? ""}
          sender={params.get("sender") ?? ""}
          modified={params.get("modified") ?? ""}
          sort={params.get("sort") ?? ""}
          dir={params.get("dir") ?? ""}
          view={params.get("view") ?? ""}
          q={params.get("q") ?? ""}
        />
      );
      break;
    case "needs":
      rail = "needs";
      body = <NeedsScreen id={b} />;
      if (b) back = "/needs";
      break;
    case "tasks":
      rail = "tasks";
      body = <TasksScreen chatId={b} taskId={params.get("task") ?? undefined} />;
      if (params.get("task")) back = b ? `/tasks/${b}` : "/tasks";
      break;
    case "pages":
      rail = "pages";
      body = (
        <PagesScreen
          pageId={b}
          mode={params.get("edit") === "1" ? "edit" : params.get("history") === "1" ? "history" : "view"}
          commentsOpen={params.get("comments") === "1"}
          shareOpen={params.get("share") === "1"}
        />
      );
      if (b) back = params.get("edit") === "1" || params.get("history") === "1" ? `/pages/${b}` : "/pages";
      break;
    case "skills":
      rail = "skills";
      body = <SkillsScreen id={b} view={params.get("edit") === "1" ? "edit" : params.get("history") === "1" ? "history" : ""} ready={params.get("tab") === "ready"} />;
      if (b) back = params.get("edit") === "1" || params.get("history") === "1" ? `/skills/${b}` : "/skills";
      break;
    case "memory":
      rail = "memory";
      body = <MemoryScreen filter={params.get("f") ?? "team"} scopeId={params.get("id") ?? ""} />;
      if (params.has("f")) back = "/memory";
      break;
    case "integrations": // old links: integrations now live in Settings
      rail = "settings";
      body = <SettingsScreen section={b ?? "apps"} id={c} />;
      if (b) back = "/settings";
      break;
    case "people":
      rail = "people";
      body = <PeopleScreen />;
      break;
    case "agents":
      rail = "people";
      if (b === "new") body = <AddAgentScreen />;
      else if (c === "watch") body = <WatchScreen id={b} />;
      else if (c === "browser") body = <ProfileScreen id={b} tab="browser" />;
      else body = <ProfileScreen id={b} />;
      back = c === "watch" ? `/agents/${b}` : "/people";
      break;
    case "settings":
      rail = "settings";
      body = <SettingsScreen section={b ?? "server"} id={c} />;
      if (b) back = c ? `/settings/${b}` : "/settings";
      break;
    case "search":
      body = <SearchScreen q={params.get("q") ?? ""} />;
      break;
    default:
      body = <ChatsScreen />;
  }
  return <Shell rail={rail} back={back}>{body}</Shell>;
}

function Shell({ rail, back, children }: { rail: string; back: string | null; children: ReactNode }) {
  const { go, path, pending, chats, me, online, hosted, isAdmin, hostingNotices, fail, toast } = useStore();
  const phone = usePhone();
  const lowCredits = useLowCredits();
  const [noteHidden, setNoteHidden] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [billingBusy, setBillingBusy] = useState(false);
  const billingBusyRef = useRef(false);
  const openBilling = async () => {
    if (billingBusyRef.current) return;
    billingBusyRef.current = true;
    setBillingBusy(true);
    try {
      const r = await api.post<{ url?: string }>("/api/hosting/portal", {});
      toast("Opening billing");
      if (r?.url) location.href = r.url; // in this tab: phones block a new window that opens after a wait
    } catch (e) {
      fail(e);
    } finally {
      billingBusyRef.current = false;
      setBillingBusy(false);
    }
  };
  // a short break is nothing to talk about
  const [cutOff, setCutOff] = useState(false);
  useEffect(() => {
    if (online) return setCutOff(false);
    const t = window.setTimeout(() => setCutOff(true), 2500);
    return () => clearTimeout(t);
  }, [online]);
  const showHostingBar = hosted && isAdmin && (!!hostingNotices.paymentFailedDate || hostingNotices.resizeRunning);
  const unread = chats.filter((c) => !c.source && c.unread && (c.markedUnread || c.members.some((m) => m.type === "user" && m.id === me.id))).length;
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        go("/search");
      } else if (e.key === "Escape" && moreOpen) {
        setMoreOpen(false);
      }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [go, moreOpen]);
  useEffect(() => {
    if (!phone && moreOpen) setMoreOpen(false);
  }, [phone, moreOpen]);
  const item = (k: string, icon: string, label: string, to: string, badge = 0) => (
    <a
      className={rail === k ? "on" : ""}
      aria-label={label}
      title={label}
      href={to}
      onClick={(e) => {
        e.preventDefault();
        setMoreOpen(false);
        go(to);
      }}
    >
      <Icon n={icon} size="lg" />
      {badge > 0 && <span className="badge">{badge > 99 ? "99+" : badge}</span>}
    </a>
  );
  const moreActive = rail === "pages" || rail === "skills" || rail === "files" || rail === "memory" || rail === "people";
  return (
    <div className="app-viewport">
      {cutOff && (
        <div className="hosting-bars">
          <div className="hosting-bar warn" role="status">
            <span className="hosting-bar-msg">
              <Icon n="alert" size="sm" />
              <span>No connection. Trying again…</span>
            </span>
          </div>
        </div>
      )}
      {showHostingBar && (
        <div className="hosting-bars">
          {hostingNotices.paymentFailedDate && (
            <div className="hosting-bar warn" role="alert">
              <span className="hosting-bar-msg">
                <Icon n="alert" size="sm" />
                <span>{paymentFailedText(hostingNotices.paymentFailedDate)}</span>
              </span>
              <button type="button" className="btn xs hosting-bar-btn" disabled={billingBusy} onClick={openBilling}>
                Payment and invoices
              </button>
            </div>
          )}
          {hostingNotices.resizeRunning && (
            <div className="hosting-bar info" role="status">
              <span className="hosting-bar-msg">
                <Icon n="refresh" size="sm" />
                <span>{RESIZE_RUNNING_TEXT}</span>
              </span>
            </div>
          )}
        </div>
      )}
      <div className={"app-root" + (back ? " has-detail" : "")}>
      <RailFrame>
        <span className="logo-mark" style={{ cursor: "pointer" }} onClick={() => go("/chats")} />
        {item("chats", "chat", "Chats", "/chats", unread)}
        {item("needs", "inbox", "Needs you", "/needs", pending.length)}
        {item("tasks", "board", "Tasks", "/tasks")}
        {!phone && item("pages", "doc", "Pages", "/pages")}
        {!phone && item("files", "folder", "Files", "/files")}
        {!phone && item("skills", "book", "Skills", "/skills")}
        {!phone && item("memory", "memory", "Memory", "/memory")}
        {!phone && item("people", "users", "People and agents", "/people")}
        <div className="bottom">
          {item("settings", "gear", "Settings", lowCredits ? "/settings/credits" : phone ? "/settings" : "/settings/server", lowCredits ? 1 : 0)}
          {phone && (
            <button
              type="button"
              className={"rail-more-btn" + (moreActive || moreOpen ? " on" : "")}
              aria-label="More"
              title="More"
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((v) => !v)}
            >
              <Icon n="more" size="lg" />
            </button>
          )}
          <span className="me" title={`${me.name} (you)`} onClick={() => go("/settings/server")}>
            <UserAv u={me} size={40} dot />
          </span>
        </div>
      </RailFrame>
      {children}
      {phone && moreOpen && (
        <div className="phone-more-backdrop" onMouseDown={() => setMoreOpen(false)}>
          <div className="phone-more-sheet" role="menu" aria-label="More navigation" onMouseDown={(e) => e.stopPropagation()}>
            {(
              [
                ["pages", "doc", "Pages", "/pages"],
                ["files", "folder", "Files", "/files"],
                ["skills", "book", "Skills", "/skills"],
                ["memory", "memory", "Memory", "/memory"],
                ["people", "users", "People and agents", "/people"],
              ] as const
            ).map(([k, icon, label, to]) => (
              <button
                key={k}
                type="button"
                role="menuitem"
                className={"phone-more-item" + (rail === k ? " on" : "")}
                onClick={() => {
                  setMoreOpen(false);
                  go(to);
                }}
              >
                <span className="phone-more-ic">
                  <Icon n={icon} />
                </span>
                <span>{label}</span>
              </button>
            ))}
          </div>
        </div>
      )}
      {back && (
        <div className="phone-bar">
          <button className="btn ghost sm" onClick={() => go(back)}>
            <Icon n="left" />
            Back
          </button>
        </div>
      )}
      {lowCredits && !noteHidden && !path.startsWith("/settings/credits") && !path.startsWith("/settings/apps") && (
        <div className="credit-note" role="status">
          <span>{lowCredits.empty ? "AI credits are used up." : `AI credits are running low: ${Math.round(lowCredits.usedPct)}% used.`}</span>
          <a href="/settings/credits" onClick={(e) => { e.preventDefault(); go("/settings/credits"); }}>Top up</a>
          <button aria-label="Hide" onClick={() => setNoteHidden(true)}><Icon n="x" size="sm" /></button>
        </div>
      )}
      <BrowserPip />
      </div>
    </div>
  );
}

/** Owners of a hosted workspace: the credits summary when it's low or empty, else null. */
function useLowCredits(): { usedPct: number; empty: boolean } | null {
  const { hosted, me } = useStore();
  const [low, setLow] = useState<{ usedPct: number; empty: boolean } | null>(null);
  useEffect(() => {
    if (!hosted || me.role !== "owner") return;
    const check = () =>
      api
        .get<{ usedPct?: number; low: boolean; empty: boolean }>("/api/hosting/credits")
        .then((c) => setLow(c.low || c.empty ? { usedPct: c.usedPct ?? 80, empty: c.empty } : null))
        .catch(() => {});
    check();
    const t = setInterval(check, 5 * 60_000);
    return () => clearInterval(t);
  }, [hosted, me.role]);
  return low;
}

/** The rail is a fixed 72px column; screens render the rest of the grid. */
function RailFrame({ children }: { children: ReactNode }) {
  return <aside className="rail rail-fixed">{children}</aside>;
}
