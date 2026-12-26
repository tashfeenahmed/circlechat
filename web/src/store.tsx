// SPDX-License-Identifier: AGPL-3.0-only
// App-wide state: who I am, agents, people, chats, pending approvals, the live
// websocket, a tiny router and toasts.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { api, type Agent, type Approval, type BusEvent, type Chat, type User } from "./api.ts";
import { DraftWriter, clampDraft, loadUserDrafts } from "./drafts.ts";
import { EMPTY_HOSTING_NOTICES, parseHostingNotices, type HostingNoticeState } from "./hostingNotices.ts";
import { loadBrowserPrefs, saveBrowserPrefs, type BrowserPrefs } from "./ui/browserPrefs.ts";
import { loadVoiceSettings, saveVoiceSettings, type VoiceSettings } from "./ui/voice.ts";

// ---------------------------------------------------------------- router
// ---------------------------------------------------------------- phone layout
// Under 760px the app shows one pane at a time: a list, or the thing picked
// from it (with a back bar), and the rail becomes a tab bar at the bottom.
export const PHONE_QUERY = "(max-width: 760px)";
export const isPhone = (): boolean => typeof matchMedia === "function" && matchMedia(PHONE_QUERY).matches;
// One listener for the whole app. Every message in a chat asks this, and with a listener each, turning a
// tablet in a long chat made so many separate updates that React stopped with an error.
const phoneMedia = typeof matchMedia === "function" ? matchMedia(PHONE_QUERY) : null;
const phoneListeners = new Set<() => void>();
phoneMedia?.addEventListener("change", () => {
  for (const fn of phoneListeners) fn();
});
const onPhoneChange = (fn: () => void) => {
  phoneListeners.add(fn);
  return () => void phoneListeners.delete(fn);
};
export const usePhone = (): boolean => useSyncExternalStore(onPhoneChange, isPhone);

export function usePath(): [string, (to: string, replace?: boolean) => void] {
  const [path, setPath] = useState(location.pathname + location.search);
  useEffect(() => {
    const on = () => setPath(location.pathname + location.search);
    window.addEventListener("popstate", on);
    return () => window.removeEventListener("popstate", on);
  }, []);
  const go = useCallback((to: string, replace = false) => {
    if (to === location.pathname + location.search) return;
    if (replace) history.replaceState(null, "", to);
    else history.pushState(null, "", to);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, []);
  return [path, go];
}

// ---------------------------------------------------------------- websocket
type Listener = (e: BusEvent) => void;
const listeners = new Set<Listener>();
export function useBus(fn: Listener): void {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    const l: Listener = (e) => ref.current(e);
    listeners.add(l);
    return () => void listeners.delete(l);
  }, []);
}

/** This tab signs out by itself and loads the first page again: no second sign-in screen before that. */
let leaving = false;
export const leaveNow = (): void => void (leaving = true);

function useSocket(enabled: boolean, onOpen: () => void): boolean {
  const [up, setUp] = useState(false);
  const openRef = useRef(onOpen);
  openRef.current = onOpen;
  useEffect(() => {
    if (!enabled) return;
    let ws: WebSocket | null = null;
    let stop = false;
    let delay = 500;
    let timer: number | undefined;
    const sendPresence = () => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: "presence", visible: document.visibilityState === "visible" }));
        } catch {}
      }
    };
    const connect = () => {
      ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
      ws.onopen = () => {
        delay = 500;
        setUp(true);
        sendPresence();
        openRef.current();
      };
      ws.onmessage = (m) => {
        let e: BusEvent;
        try {
          e = JSON.parse(String(m.data));
        } catch {
          return;
        }
        for (const l of [...listeners]) l(e);
      };
      ws.onclose = (ev) => {
        setUp(false);
        if (ev.code === 4001 && !leaving) window.dispatchEvent(new CustomEvent("cc:signedout")); // removed from the workspace, or signed out elsewhere
        if (stop || leaving) return;
        timer = window.setTimeout(connect, delay);
        delay = Math.min(delay * 2, 10_000);
      };
    };
    /** Do not wait for the next try when the internet is back or the person looks again. */
    const retryNow = (fresh: boolean) => {
      if (!fresh && ws && ws.readyState <= WebSocket.OPEN) return;
      clearTimeout(timer);
      delay = 500;
      const old = ws;
      connect();
      if (old) {
        old.onclose = null;
        old.close();
      }
    };
    const onOnline = () => retryNow(true);
    const onOffline = () => setUp(false);
    const onVisible = () => (sendPresence(), document.visibilityState === "visible" && retryNow(false));
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    document.addEventListener("visibilitychange", onVisible);
    connect();
    return () => {
      stop = true;
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      document.removeEventListener("visibilitychange", onVisible);
      clearTimeout(timer);
      ws?.close();
    };
  }, [enabled]);
  return up;
}

// ---------------------------------------------------------------- store
interface Store {
  me: User;
  workspace: string;
  version: string;
  agents: Agent[];
  /** People who work here now. */
  users: User[];
  /** People who left. Only for their names next to old work, never as a choice. */
  former: User[];
  chats: Chat[];
  /** The list of chats has arrived: no chats now means there are none. */
  chatsLoaded: boolean;
  pending: Approval[];
  online: boolean;
  path: string;
  go: (to: string, replace?: boolean) => void;
  toast: (msg: string, bad?: boolean) => void;
  fail: (e: unknown) => void;
  agent: (id: string) => Agent | undefined;
  user: (id: string) => User | undefined;
  chat: (id: string) => Chat | undefined;
  reloadAgents: () => Promise<void>;
  reloadUsers: () => Promise<void>;
  reloadChats: () => Promise<void>;
  reloadPending: () => Promise<void>;
  setWorkspace: (w: string) => void;
  upsertAgent: (a: Agent) => void;
  isAdmin: boolean;
  /** hosted by CircleChat Cloud: Settings shows Hosting */
  hosted: boolean;
  isBuilder: boolean;
  openChatId: string;
  drafts: Record<string, string>;
  typingDraftChatId: string;
  setTypingDraftChatId: (chatId: string) => void;
  setDraft: (chatId: string, text: string) => void;
  clearDraft: (chatId: string) => void;
  clearAllDrafts: () => void;
  voiceSettings: VoiceSettings;
  updateVoiceSettings: (patch: Partial<VoiceSettings>) => void;
  browserPrefs: BrowserPrefs;
  updateBrowserPrefs: (patch: Partial<BrowserPrefs>) => void;
  pipBrowser: { agentId: string; chatId?: string } | null;
  setPipBrowser: (v: { agentId: string; chatId?: string } | null) => void;
  autoApprovalsEnabled: boolean;
  setAutoApprovalsEnabled: (v: boolean) => void;
  startersEnabled: boolean;
  setStartersEnabled: (v: boolean) => void;
  hasSentMessages: boolean;
  hostingNotices: HostingNoticeState;
  syncHostingState: (raw: unknown) => void;
}
const Ctx = createContext<Store | null>(null);
export const useStore = (): Store => {
  const s = useContext(Ctx);
  if (!s) throw new Error("no store");
  return s;
};

export function StoreProvider(props: { me: User; workspace: string; version: string; hosted?: boolean; children: ReactNode; path: string; go: (to: string, replace?: boolean) => void }) {
  const { path, go } = props;
  const [me, setMe] = useState<User>(props.me);
  useEffect(() => setMe(props.me), [props.me]);
  // Remember this person's browser time zone whenever it differs from what the server has.
  useEffect(() => {
    let browserTz = "";
    try {
      browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    } catch {}
    if (browserTz && browserTz !== (props.me.tz ?? "")) {
      api
        .patch<{ user: User }>("/api/me", { tz: browserTz })
        .then((r) => r?.user && setMe(r.user))
        .catch(() => {});
    }
  }, [props.me.id, props.me.tz]);
  const [workspace, setWorkspace] = useState(props.workspace);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [users, setUsers] = useState<User[]>([]);
  const [former, setFormer] = useState<User[]>([]);
  const [chats, setChats] = useState<Chat[]>([]);
  const [chatsLoaded, setChatsLoaded] = useState(false);
  const [pending, setPending] = useState<Approval[]>([]);
  const [toastMsg, setToast] = useState<{ msg: string; bad: boolean } | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);
  const draftWriter = useRef<DraftWriter | null>(null);
  if (!draftWriter.current) draftWriter.current = new DraftWriter(250);
  const [drafts, setDrafts] = useState<Record<string, string>>(() => loadUserDrafts(me.id));
  const [typingDraftChatId, setTypingDraftChatId] = useState("");
  const [voiceSettings, setVoiceSettings] = useState<VoiceSettings>(() => loadVoiceSettings(me.id));
  const [browserPrefs, setBrowserPrefs] = useState<BrowserPrefs>(() => loadBrowserPrefs(me.id, isPhone()));
  const [pipBrowser, setPipBrowser] = useState<{ agentId: string; chatId?: string } | null>(null);
  const [autoApprovalsEnabled, setAutoApprovalsEnabled] = useState(true);
  const [startersEnabled, setStartersEnabled] = useState(true);
  const [hasSentMessages, setHasSentMessages] = useState(true);
  const [hostingNotices, setHostingNotices] = useState<HostingNoticeState>(EMPTY_HOSTING_NOTICES);
  const syncHostingState = useCallback((raw: unknown) => {
    setHostingNotices(parseHostingNotices(raw));
  }, []);
  const isAdmin = me.role === "owner" || me.role === "admin";
  useEffect(() => {
    if (!props.hosted || !isAdmin) {
      setHostingNotices(EMPTY_HOSTING_NOTICES);
      return;
    }
    let alive = true;
    const poll = () =>
      api
        .get("/api/hosting/")
        .then((r) => {
          if (alive) setHostingNotices(parseHostingNotices(r));
        })
        .catch(() => {});
    poll();
    const t = window.setInterval(poll, hostingNotices.resizeRunning ? 20_000 : 5 * 60_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [props.hosted, isAdmin, hostingNotices.resizeRunning]);
  useEffect(() => {
    api
      .get<{ autoApprovalsEnabled?: boolean; startersEnabled?: boolean }>("/api/settings")
      .then((s) => {
        if (typeof s.autoApprovalsEnabled === "boolean") setAutoApprovalsEnabled(s.autoApprovalsEnabled);
        if (typeof s.startersEnabled === "boolean") setStartersEnabled(s.startersEnabled);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    setDrafts(loadUserDrafts(me.id));
    setTypingDraftChatId("");
    setVoiceSettings(loadVoiceSettings(me.id));
    setBrowserPrefs(loadBrowserPrefs(me.id, isPhone()));
    setPipBrowser(null);
  }, [me.id]);

  const updateVoiceSettings = useCallback(
    (patch: Partial<VoiceSettings>) => {
      setVoiceSettings(saveVoiceSettings(me.id, patch));
    },
    [me.id],
  );

  const updateBrowserPrefs = useCallback(
    (patch: Partial<BrowserPrefs>) => {
      setBrowserPrefs(saveBrowserPrefs(me.id, patch, isPhone()));
    },
    [me.id],
  );

  useEffect(() => {
    const flush = () => draftWriter.current?.flushAll();
    window.addEventListener("beforeunload", flush);
    window.addEventListener("pagehide", flush);
    return () => {
      flush();
      window.removeEventListener("beforeunload", flush);
      window.removeEventListener("pagehide", flush);
    };
  }, []);

  const setDraft = useCallback(
    (chatId: string, text: string) => {
      const capped = clampDraft(text);
      setDrafts((prev) => {
        if (capped.trim()) {
          if (prev[chatId] === capped) return prev;
          return { ...prev, [chatId]: capped };
        }
        if (!(chatId in prev)) return prev;
        const next = { ...prev };
        delete next[chatId];
        return next;
      });
      draftWriter.current?.schedule(me.id, chatId, capped);
    },
    [me.id],
  );

  const clearDraft = useCallback(
    (chatId: string) => {
      setDrafts((prev) => {
        if (!(chatId in prev)) return prev;
        const next = { ...prev };
        delete next[chatId];
        return next;
      });
      draftWriter.current?.clear(me.id, chatId);
    },
    [me.id],
  );

  const clearAllDrafts = useCallback(() => {
    setDrafts({});
    setTypingDraftChatId("");
    draftWriter.current?.clearUser(me.id);
  }, [me.id]);

  const toast = useCallback((msg: string, bad = false) => {
    setToast({ msg, bad });
    clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), Math.max(bad ? 4500 : 2400, msg.length * 60)); // long ones need time to read
  }, []);
  const fail = useCallback((e: unknown) => toast(e instanceof Error ? e.message : String(e), true), [toast]);

  const reloadAgents = useCallback(async () => setAgents((await api.get("/api/agents")).agents), []);
  const reloadUsers = useCallback(async () => {
    const r = await api.get<{ users: User[]; former?: User[] }>("/api/users");
    setUsers(r.users);
    setFormer(r.former ?? []);
  }, []);
  const reloadChats = useCallback(async () => {
    const r = await api.get<{ chats: Chat[]; hasSentMessages?: boolean }>("/api/chats");
    setChats(r.chats);
    setChatsLoaded(true);
    if (typeof r.hasSentMessages === "boolean") setHasSentMessages(r.hasSentMessages);
  }, []);
  const reloadPending = useCallback(async () => setPending((await api.get("/api/approvals?state=pending")).approvals), []);
  const reloadAll = useCallback(() => {
    Promise.all([reloadAgents(), reloadUsers(), reloadChats(), reloadPending()]).catch(fail);
  }, [reloadAgents, reloadUsers, reloadChats, reloadPending, fail]);

  useEffect(reloadAll, [reloadAll]);
  const online = useSocket(true, reloadAll);

  // Navigate cleanly when a push notification click focuses this open window.
  useEffect(() => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    const onMsg = (ev: MessageEvent) => {
      const d = ev.data;
      if (d && d.type === "cc:navigate" && typeof d.url === "string" && d.url.startsWith("/") && !d.url.startsWith("//")) {
        go(d.url);
      }
    };
    navigator.serviceWorker.addEventListener("message", onMsg);
    return () => navigator.serviceWorker.removeEventListener("message", onMsg);
  }, [go]);

  const openChatId = /^\/chats\/([^/?]+)/.exec(path)?.[1] ?? "";
  const openRef = useRef(openChatId);
  openRef.current = openChatId;

  const agentsRef = useRef(agents);
  agentsRef.current = agents;
  const chatsRef = useRef(chats);
  chatsRef.current = chats;

  // keep lists live
  const chatReload = useRef<number | undefined>(undefined);
  useBus((e) => {
    if (e.type === "agent_status") setAgents((list) => list.map((a) => (a.id === e.agentId ? { ...a, status: e.status } : a)));
    if (e.type === "browser_status") setAgents((list) => list.map((a) => (a.id === e.agentId ? { ...a, browser: e.status } : a)));
    if (e.type === "browser_action")
      setAgents((list) =>
        list.map((a) => (a.id === e.agentId && a.browser ? { ...a, browser: { ...a.browser, currentAction: e.action } } : a)),
      );
    if (e.type === "person") {
      reloadUsers().catch(() => {});
      // a new name or role: what this person may do changes at once
      if (e.userId === me.id && !e.left)
        api
          .get<{ user: User }>("/api/me")
          .then((r) => setMe(r.user))
          .catch(() => {});
    }
    if (e.type === "chat_left") {
      const c = chatsRef.current.find((x) => x.id === e.chatId);
      setChats((list) => list.filter((x) => x.id !== e.chatId));
      if (openRef.current === e.chatId) go("/chats", true);
      if (c && openRef.current === e.chatId) toast(`You are no longer in ${c.name}`);
    }
    if (e.type === "approval") {
      setPending((list) => {
        const rest = list.filter((x) => x.id !== e.approval.id);
        return e.approval.state === "pending" ? [e.approval, ...rest] : rest;
      });
      if (e.approval.state === "pending") {
        const a = agentsRef.current.find((x) => x.id === e.approval.agentId);
        notify(a ? `${a.name} needs your OK` : "An agent needs your OK", e.approval.title, () => go(`/needs/${e.approval.id}`));
      }
    }
    if (e.type === "message" || e.type === "chat") {
      if (e.type === "message" && e.message.authorType === "user" && e.message.authorId === me.id && !e.message.meta?.firstTask) {
        setHasSentMessages(true);
      }
      clearTimeout(chatReload.current);
      chatReload.current = window.setTimeout(() => reloadChats().catch(() => {}), 250);
    }
    if (e.type === "message" && e.message.authorType === "agent" && e.chatId !== openRef.current) {
      const a = agentsRef.current.find((x) => x.id === e.message.authorId);
      const c = chatsRef.current.find((x) => x.id === e.chatId);
      const isMine = c?.members.some((m) => m.type === "user" && m.id === me.id);
      if (a && isMine) notify(c && c.kind !== "dm" ? `${a.name} in ${c.name}` : a.name, e.message.body.slice(0, 140), () => go(`/chats/${e.chatId}`));
    }
  });

  // Dock badge in the desktop app: approvals waiting plus unread one-to-one chats
  const badge = pending.length + chats.filter((c) => c.kind === "dm" && (c.unread ?? 0) > 0).length;
  useEffect(() => {
    try {
      (window as any).circlechatDesktop?.setBadge?.(badge);
    } catch {
      /* not in the desktop app */
    }
  }, [badge]);

  const value = useMemo<Store>(
    () => ({
      me,
      workspace,
      version: props.version,
      agents,
      users,
      former,
      chats,
      chatsLoaded,
      pending,
      online,
      path,
      go,
      toast,
      fail,
      agent: (id) => agents.find((a) => a.id === id || a.handle === id),
      user: (id) => users.find((u) => u.id === id) ?? former.find((u) => u.id === id),
      chat: (id) => chats.find((c) => c.id === id),
      reloadAgents,
      reloadUsers,
      reloadChats,
      reloadPending,
      setWorkspace,
      upsertAgent: (a) => setAgents((list) => (list.some((x) => x.id === a.id) ? list.map((x) => (x.id === a.id ? a : x)) : [...list, a])),
      isAdmin,
      hosted: !!props.hosted,
      isBuilder: me.role !== "member",
      openChatId,
      drafts,
      typingDraftChatId,
      setTypingDraftChatId,
      setDraft,
      clearDraft,
      clearAllDrafts,
      voiceSettings,
      updateVoiceSettings,
      browserPrefs,
      updateBrowserPrefs,
      pipBrowser,
      setPipBrowser,
      autoApprovalsEnabled,
      setAutoApprovalsEnabled,
      startersEnabled,
      setStartersEnabled,
      hasSentMessages,
      hostingNotices,
      syncHostingState,
    }),
    [me, isAdmin, workspace, props.version, props.hosted, agents, users, former, chats, chatsLoaded, pending, online, path, go, toast, fail, reloadAgents, reloadUsers, reloadChats, reloadPending, openChatId, drafts, typingDraftChatId, setDraft, clearDraft, clearAllDrafts, voiceSettings, updateVoiceSettings, browserPrefs, updateBrowserPrefs, pipBrowser, autoApprovalsEnabled, startersEnabled, hasSentMessages, hostingNotices, syncHostingState],
  );
  return (
    <Ctx.Provider value={value}>
      {props.children}
      {toastMsg && (
        <div className={"toast" + (toastMsg.bad ? " bad" : "")} role="status" aria-live="polite">
          {toastMsg.msg}
        </div>
      )}
    </Ctx.Provider>
  );
}

// ---------------------------------------------------------------- desktop notifications
function notify(title: string, body: string, onClick: () => void): void {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  try {
    const n = new Notification(title, { body, icon: "/avatars/set/classic-sky.png" });
    n.onclick = () => {
      window.focus();
      onClick();
      n.close();
    };
  } catch {
    /* some browsers only allow notifications from a service worker */
  }
}
