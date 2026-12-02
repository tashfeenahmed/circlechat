// SPDX-License-Identifier: AGPL-3.0-only
// Integrations (shown in Settings): connected apps, MCP servers, triggers and the tool log.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  api,
  type CatalogStatus,
  type ComposioCatalogApp,
  type ComposioCatalogDetail,
  type ComposioToolMeta,
  type Grant,
  type TelegramBot,
  type TelegramLink,
  type WatchSummary,
} from "../api.ts";
import { useBus, usePhone, useStore } from "../store.tsx";
import { AgentAv, Empty, Filters, Icon, Modal, Pagination, Seg, Toggle, Tri, shortWhen, hhmm, dollars, formatCallPrice, type Decision } from "../ui/ui.tsx";
import { ChatAvatar, MemberChip, argsSummary, chatTitle } from "./Chats.tsx";
import {
  DAY_OPTIONS,
  MAX_ONE_OFF_MS,
  WATCH_CHECK_LABEL,
  WATCH_EVERY_LABEL,
  WATCH_INTERVAL_OPTIONS,
  browserTimeZone,
  cronToPicker,
  describeCron,
  epochToZonedLocal,
  formatDateInZone,
  formatInZone,
  nextRun,
  pickerToCron,
  supportedTimeZones,
  zonedLocalToEpoch,
  type PickerState,
  type ScheduleMode,
  type WatchInterval,
} from "../schedule.ts";


// ---------------------------------------------------------------- shared: grants + policy editors
export function GrantsEditor({ value, onChange }: { value: Grant[]; onChange: (g: Grant[]) => void }) {
  const { chats, agents, agent } = useStore();
  const everyone = value.some((g) => g.type === "workspace");
  const has = (type: "chat" | "agent", id: string) => value.some((g) => g.type === type && g.id === id);
  const flip = (type: "chat" | "agent", id: string) => onChange(has(type, id) ? value.filter((g) => !(g.type === type && g.id === id)) : [...value, { type, id }]);
  return (
    <div className="col" style={{ gap: 12 }}>
      <div className="row" style={{ gap: 12 }}>
        <span className="grow">
          Everywhere in the workspace
          <div className="small muted">Every agent in every chat can use it</div>
        </span>
        <Toggle on={everyone} onChange={(v) => onChange(v ? [...value.filter((g) => g.type !== "workspace"), { type: "workspace" }] : value.filter((g) => g.type !== "workspace"))} label="Everywhere" />
      </div>
      {!everyone && (
        <>
          <div>
            <div className="small muted" style={{ fontWeight: 600, marginBottom: 6 }}>
              In these chats
            </div>
            <div className="pickbox">
              {chats
                .filter((c) => c.kind !== "agents")
                .map((c) => (
                  <span key={c.id} className={"chip" + (has("chat", c.id) ? " on" : "")} onClick={() => flip("chat", c.id)}>
                    <ChatAvatar c={c} size={28} />
                    {chatTitle(c, agent)}
                    {has("chat", c.id) && <Icon n="check" size="sm" />}
                  </span>
                ))}
            </div>
          </div>
          <div>
            <div className="small muted" style={{ fontWeight: 600, marginBottom: 6 }}>
              For these agents, anywhere
            </div>
            <div className="pickbox">
              {agents.map((a) => (
                <MemberChip key={a.id} m={{ type: "agent", id: a.id }} on={has("agent", a.id)} onClick={() => flip("agent", a.id)} />
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function grantSummary(g: Grant[], name: (t: string, id: string) => string): string {
  if (g.some((x) => x.type === "workspace")) return "Everywhere";
  if (!g.length) return "Off everywhere";
  return g.map((x) => name(x.type, x.id ?? "")).join(", ");
}
function useGrantName() {
  const { chat, agent } = useStore();
  return (t: string, id: string) => (t === "chat" ? (chat(id) ? chatTitle(chat(id)!, agent) : "a chat") : (agent(id)?.name ?? "an agent"));
}

const GH_TOOLS: [string, string, Decision][] = [
  ["github_list_issues", "List issues", "allow"],
  ["github_get_issue", "Read an issue", "allow"],
  ["github_create_issue", "Open an issue", "ask"],
  ["github_comment", "Comment", "ask"],
  ["github_create_pull_request", "Open a pull request", "ask"],
  ["github_merge_pull_request", "Merge a pull request", "block"],
  ["github_delete_branch", "Delete a branch", "block"],
];
export function slug(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_|_$/g, "")
      .slice(0, 30) || "app"
  );
}
function connTools(c: { app: string; name: string; config?: any }, catalog: CatalogApp[] = []): [string, string, Decision][] {
  if (c.app === "github") return GH_TOOLS;
  if (c.app === "oauth") {
    const p = catalog.find((a) => a.id === c.config?.preset);
    if (p?.actions?.length) {
      return p.actions.map((a) => [a.tool, a.label, a.category === "read" ? "allow" : a.category === "write" ? "ask" : "block"]);
    }
    return [];
  }
  const s = slug(c.name);
  return [
    [`${s}_get`, "GET (read)", "allow"],
    [`${s}_post`, "POST", "ask"],
    [`${s}_put`, "PUT", "ask"],
    [`${s}_patch`, "PATCH", "ask"],
    [`${s}_delete`, "DELETE", "block"],
  ];
}
function formatScopes(scopes?: string[]): string {
  if (!scopes?.length) return "";
  return scopes
    .map((s, i) => (i === 0 ? s : s.charAt(0).toLowerCase() + s.slice(1)))
    .join(", ");
}
function PolicyEditor({ tools, value, onChange }: { tools: [string, string, Decision][]; value: Record<string, Decision>; onChange: (v: Record<string, Decision>) => void }) {
  return (
    <div className="group">
      {tools.map(([t, label, def]) => (
        <div key={t} className="it" style={{ padding: "10px 14px" }}>
          <div className="grow">
            {label}
            <div>
              <code className="tool" style={{ fontSize: 11.5 }}>
                {t}
              </code>
            </div>
          </div>
          <Tri value={value[t] ?? def} onChange={(d) => onChange({ ...value, [t]: d })} />
        </div>
      ))}
    </div>
  );
}

// ================================================================ apps
interface Connection {
  id: string;
  app: "github" | "http" | "oauth" | "composio";
  name: string;
  identity: "agent" | "user";
  ownerUserId: string;
  hasSecret: boolean;
  config: any;
  status: string;
  createdAt: number;
  grants: Grant[];
  policies: Record<string, Decision>;
}

function AppLogo({ app, preset, slug: catSlug, size = 40, label = "" }: { app: string; preset?: string; slug?: string; size?: number; label?: string }) {
  if (app === "composio" && catSlug) {
    return (
      <span className="cat-logo" style={{ width: size, height: size }} title={label || undefined}>
        <img src={`/api/catalog/logo/${encodeURIComponent(catSlug)}`} alt={label} />
      </span>
    );
  }
  const id = preset || (app === "github" ? "github" : "");
  if (id)
    return (
      <span className="applogo img" style={{ width: size, height: size }} title={label || undefined}>
        <img src={`/apps/${id}.svg`} alt={label} width={Math.round(size * 0.55)} height={Math.round(size * 0.55)} />
      </span>
    );
  return (
    <span className="applogo" style={{ background: "#4A4F7A", width: size, height: size }}>
      <Icon n="globe" size="sm" />
    </span>
  );
}

interface CatalogApp {
  id: string;
  name: string;
  category: string;
  blurb: string;
  auth?: "oauth" | "token";
  provider?: "google" | "microsoft";
  providerConfigured?: boolean;
  actions?: { tool: string; label: string; category: "read" | "write" | "danger" }[];
  scopeSummary?: string[];
  fields: { key: string; label: string; placeholder: string; hint?: string }[];
  secretLabel: string;
  secretPlaceholder: string;
  howTo: string;
  howToUrl: string;
}
const CATEGORY_ORDER = ["Google", "Microsoft", "Code", "Chat", "Projects and docs", "Sales and support", "Payments and shops", "Email and texts"];
const CONNECT_ERROR_TEXT: Record<string, string> = {
  no_refresh_token: "The provider did not return a refresh token. Please try connecting again and approve offline access.",
  cancelled: "Connection was cancelled.",
  state_invalid: "That connection attempt expired. Please try again.",
  provider_disabled: "That OAuth provider is not configured.",
  not_active: "Sign-in did not finish. Please try connecting again.",
  failed: "Could not finish connecting the app. Please try again.",
};
const GITHUB_TILE: CatalogApp = {
  id: "github",
  name: "GitHub",
  category: "Code",
  blurb: "Issues, pull requests and repos",
  auth: "token",
  fields: [],
  secretLabel: "Token",
  secretPlaceholder: "github_pat_…",
  howTo: "",
  howToUrl: "",
};

function readCatalogUrlState(): { page: number; q: string; cat: string } {
  const qs = new URLSearchParams(location.search);
  const rawPage = Math.floor(Number(qs.get("apps")) || 1);
  return {
    page: rawPage >= 1 ? rawPage : 1,
    q: (qs.get("q") ?? "").trim(),
    cat: (qs.get("cat") ?? "").trim() || "all",
  };
}

function buildCatalogUrl(state: { page: number; q: string; cat: string }, categories: { id: string; label: string }[]): string {
  const qs = new URLSearchParams();
  if (state.page > 1) qs.set("apps", String(state.page));
  if (state.q.trim()) qs.set("q", state.q.trim());
  if (state.cat && state.cat !== "all") {
    const matched = categories.find((c) => c.id.toLowerCase() === state.cat.toLowerCase() || c.label.toLowerCase() === state.cat.toLowerCase());
    qs.set("cat", matched ? matched.label : state.cat);
  }
  const s = qs.toString();
  return s ? `${location.pathname}?${s}` : location.pathname;
}

export function Apps() {
  const { fail, toast, user, me, isBuilder, isAdmin, hosted, go } = useStore();
  const isPhone = usePhone();
  const gname = useGrantName();
  const initCat = useMemo(() => readCatalogUrlState(), []);
  const [list, setList] = useState<Connection[]>([]);
  const [connect, setConnect] = useState<false | "github" | "http">(false);
  const [editing, setEditing] = useState<Connection | null>(null);
  const [tests, setTests] = useState<Record<string, { ok: boolean; detail: string }>>({});
  const [catalog, setCatalog] = useState<CatalogApp[]>([]);
  const [q, setQ] = useState("");
  const [pick, setPick] = useState<CatalogApp | null>(null);
  const [needsSetup, setNeedsSetup] = useState<CatalogApp | null>(null);
  const [startingApp, setStartingApp] = useState("");
  const [banner, setBanner] = useState<{ ok: boolean; text: string } | null>(null);
  // Composio catalog state (page, search, category synced with URL ?apps=&q=&cat=)
  const [catStatus, setCatStatus] = useState<CatalogStatus | null>(null);
  const [catQuery, setCatQuery] = useState(initCat.q);
  const [catDebouncedQ, setCatDebouncedQ] = useState(initCat.q);
  const [catCategory, setCatCategory] = useState(initCat.cat);
  const [catPage, setCatPage] = useState(initCat.page);
  const [catPageCount, setCatPageCount] = useState(0);
  const [catCategories, setCatCategories] = useState<{ id: string; label: string }[]>([]);
  const [catApps, setCatApps] = useState<ComposioCatalogApp[]>([]);
  const [catLoading, setCatLoading] = useState(false);
  const [catErr, setCatErr] = useState("");
  const [catRefreshing, setCatRefreshing] = useState(false);
  const [catPanel, setCatPanel] = useState<{ kind: "app"; slug: string; summary?: ComposioCatalogApp; forceNew?: boolean } | { kind: "conn"; connId: string } | null>(null);
  const [highlightBuiltinId, setHighlightBuiltinId] = useState("");
  const highlightTimerRef = useRef<number | null>(null);
  const moreAppsSectionRef = useRef<HTMLElement | null>(null);
  const moreAppsHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const catPageSize = isPhone ? 12 : 24;
  const skipSearchResetRef = useRef(true);

  const jumpToBuiltIn = (appId: string) => {
    setCatPanel(null);
    if (q) setQ("");
    setHighlightBuiltinId(appId);
    if (highlightTimerRef.current) window.clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = window.setTimeout(() => setHighlightBuiltinId(""), 2400);
    requestAnimationFrame(() => {
      const el = document.getElementById(`builtin-app-${appId}`);
      if (!el) return;
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      const btn = el.querySelector<HTMLButtonElement>("button");
      (btn ?? el).focus({ preventScroll: true });
    });
  };

  useEffect(() => {
    api
      .get("/api/apps/catalog")
      .then((r) => setCatalog(r.apps))
      .catch(() => {});
    api
      .get<CatalogStatus>("/api/catalog/status")
      .then((s) => setCatStatus(s))
      .catch(() => {});
    if (hosted && isAdmin) {
      api
        .get<{ empty?: boolean }>("/api/hosting/credits")
        .then((cr) => {
          if (typeof cr?.empty === "boolean") {
            setCatStatus((prev) => (prev?.managed ? { ...prev, outOfCredits: cr.empty } : prev));
          }
        })
        .catch(() => {});
    }
  }, [hosted, isAdmin]);
  const load = useCallback(
    () =>
      api
        .get("/api/connections")
        .then((r) => setList(r.connections))
        .catch(fail),
    [fail],
  );
  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => {
    const qs = new URLSearchParams(location.search);
    const errCode = qs.get("oauth_error") || qs.get("catalog_error");
    const connectedId = qs.get("connected");
    const catConnectedId = qs.get("catalog_connected");
    const reconnected = qs.get("reconnected") === "1";
    if (errCode) {
      setBanner({ ok: false, text: CONNECT_ERROR_TEXT[errCode] ?? CONNECT_ERROR_TEXT.failed });
      history.replaceState(null, "", location.pathname);
    } else if (connectedId) {
      setBanner({ ok: true, text: reconnected ? "App reconnected. Tokens are refreshing normally again." : "App connected. Choose who can use it with Access." });
      history.replaceState(null, "", location.pathname);
    } else if (catConnectedId) {
      setBanner({ ok: true, text: reconnected ? "App reconnected." : "App connected. Choose who can use it and which tools are on." });
      setCatPanel({ kind: "conn", connId: catConnectedId });
      history.replaceState(null, "", location.pathname);
    }
  }, []);

  // Sync URL back/forward navigation (?apps=&q=&cat=)
  useEffect(() => {
    const onPop = () => {
      const st = readCatalogUrlState();
      skipSearchResetRef.current = true;
      setCatQuery(st.q);
      setCatDebouncedQ(st.q);
      setCatCategory(st.cat);
      setCatPage(st.page);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // Debounce catalog search query and reset to page 1 when the user types
  useEffect(() => {
    const nextQ = catQuery.trim();
    const t = window.setTimeout(() => {
      if (skipSearchResetRef.current) {
        skipSearchResetRef.current = false;
        setCatDebouncedQ(nextQ);
        return;
      }
      if (nextQ !== catDebouncedQ) {
        setCatDebouncedQ(nextQ);
        setCatPage(1);
        const targetUrl = buildCatalogUrl({ page: 1, q: nextQ, cat: catCategory }, catCategories);
        if (targetUrl !== location.pathname + location.search) history.replaceState(null, "", targetUrl);
      }
    }, 200);
    return () => clearTimeout(t);
  }, [catQuery, catDebouncedQ, catCategory, catCategories]);

  const fetchCatalogPage = useCallback(
    async (opts: { q: string; category: string; page: number; pageSize: number }) => {
      if (!catStatus?.configured || catStatus.unavailable) return;
      setCatLoading(true);
      setCatErr("");
      try {
        const qs = new URLSearchParams();
        if (opts.q) qs.set("q", opts.q);
        if (opts.category && opts.category !== "all") qs.set("category", opts.category);
        qs.set("page", String(opts.page));
        qs.set("pageSize", String(opts.pageSize));
        const r = await api.get<{
          configured: boolean;
          unavailable?: boolean;
          unavailableReason?: string;
          syncing: boolean;
          apps: ComposioCatalogApp[];
          page: number;
          pageCount: number;
          categories: { id: string; label: string }[];
        }>(`/api/catalog?${qs.toString()}`);
        if (r.unavailable) {
          setCatStatus((prev) => (prev ? { ...prev, unavailable: true, unavailableReason: r.unavailableReason ?? prev.unavailableReason } : prev));
          setCatApps([]);
          setCatPageCount(0);
          return;
        }
        setCatApps(r.apps);
        setCatPageCount(r.pageCount);
        if (r.page !== opts.page) setCatPage(r.page);
        if (r.categories.length) {
          setCatCategories(r.categories);
          if (opts.category && opts.category !== "all") {
            const matched = r.categories.find(
              (c) => c.id.toLowerCase() === opts.category.toLowerCase() || c.label.toLowerCase() === opts.category.toLowerCase(),
            );
            if (matched && matched.id !== opts.category) setCatCategory(matched.id);
          }
        }
      } catch {
        setCatErr("Could not load the app catalog. Try refreshing.");
      } finally {
        setCatLoading(false);
      }
    },
    [catStatus?.configured, catStatus?.unavailable],
  );

  useEffect(() => {
    if (!catStatus?.configured || catStatus.unavailable) return;
    void fetchCatalogPage({ q: catDebouncedQ, category: catCategory, page: catPage, pageSize: catPageSize });
  }, [catStatus?.configured, catStatus?.unavailable, catDebouncedQ, catCategory, catPage, catPageSize, fetchCatalogPage]);

  const selectCategory = (nextCat: string) => {
    setCatCategory(nextCat);
    setCatPage(1);
    const targetUrl = buildCatalogUrl({ page: 1, q: catDebouncedQ, cat: nextCat }, catCategories);
    if (targetUrl !== location.pathname + location.search) history.pushState(null, "", targetUrl);
  };

  const changeCatalogPage = (nextPage: number) => {
    setCatPage(nextPage);
    const targetUrl = buildCatalogUrl({ page: nextPage, q: catDebouncedQ, cat: catCategory }, catCategories);
    if (targetUrl !== location.pathname + location.search) history.pushState(null, "", targetUrl);
    moreAppsSectionRef.current?.scrollIntoView({ block: "start" });
    moreAppsHeadingRef.current?.focus({ preventScroll: true });
  };

  const refreshCatalog = async () => {
    setCatRefreshing(true);
    setCatErr("");
    try {
      const r = await api.post<{ ok: boolean; status: CatalogStatus }>("/api/catalog/refresh");
      setCatStatus(r.status);
      if (!r.status.unavailable) {
        await fetchCatalogPage({ q: catDebouncedQ, category: catCategory, page: catPage, pageSize: catPageSize });
      }
      toast("App catalog refreshed");
    } catch (e) {
      fail(e);
      api
        .get<CatalogStatus>("/api/catalog/status")
        .then((s) => setCatStatus(s))
        .catch(() => {});
    } finally {
      setCatRefreshing(false);
    }
  };

  const totalEnabledCatalogTools = useMemo(
    () =>
      list
        .filter((c) => c.app === "composio" && c.status === "ok")
        .reduce((sum, c) => sum + (Array.isArray(c.config?.enabledTools) ? c.config.enabledTools.length : 0), 0),
    [list],
  );

  const composioConnBySlug = useMemo(() => {
    const map = new Map<string, Connection>();
    for (const c of list) {
      if (c.app === "composio" && c.config?.slug && !map.has(c.config.slug)) {
        map.set(c.config.slug, c);
      }
    }
    return map;
  }, [list]);

  const test = async (c: Connection) => {
    try {
      const r = await api.post(`/api/connections/${c.id}/test`);
      setTests((t) => ({ ...t, [c.id]: r }));
      load();
    } catch (e) {
      fail(e);
    }
  };
  const remove = async (c: Connection) => {
    const verb = c.app === "oauth" || c.app === "composio" ? "Disconnect" : "Remove";
    if (!confirm(`${verb} ${c.name}? Agents lose access right away.`)) return;
    try {
      await api.del(`/api/connections/${c.id}`);
      toast(c.app === "oauth" || c.app === "composio" ? "Disconnected" : "Removed");
      if (catPanel?.kind === "conn" && catPanel.connId === c.id) setCatPanel(null);
      load();
    } catch (e) {
      fail(e);
    }
  };
  const startOAuth = async (appId: string, reconnectId?: string) => {
    setStartingApp(reconnectId || appId);
    try {
      const r = await api.post<{ url: string }>("/api/connections/oauth/start", { app: appId, ...(reconnectId ? { reconnectId } : {}) });
      location.href = r.url;
    } catch (e) {
      fail(e);
      setStartingApp("");
    }
  };
  const reconnectComposio = async (c: Connection) => {
    const appSlug = String(c.config?.slug ?? "");
    if (!appSlug) return;
    setStartingApp(c.id);
    try {
      const r = await api.post<{ mode: string; url?: string; connection?: Connection }>("/api/catalog/connect", {
        slug: appSlug,
        reconnectId: c.id,
      });
      if (r.mode === "redirect" && r.url) {
        location.href = r.url;
        return;
      }
      toast(`${c.name} reconnected`);
      load();
      setStartingApp("");
    } catch (e) {
      fail(e);
      setStartingApp("");
    }
  };
  const onConnectTile = (a: CatalogApp) => {
    if (a.id === "github") return setConnect("github");
    if (a.auth === "oauth") {
      if (!a.providerConfigured) return setNeedsSetup(a);
      return void startOAuth(a.id);
    }
    setPick(a);
  };
  return (
    <div className="page wide">
      <div className="row">
        <h2 className="h2">Apps</h2>
        {isBuilder && (
          <button className="btn sm" style={{ marginLeft: "auto" }} onClick={() => setConnect("http")}>
            <Icon n="globe" size="sm" />
            Any other API
          </button>
        )}
      </div>
      <p className="muted" style={{ marginTop: 4 }}>
        Connect the tools your team uses. Tokens stay in this server's vault. Agents use them through the gateway and never see them.
      </p>
      {banner && (
        <div className={`oauth-banner ${banner.ok ? "ok" : "err"}`} role="status">
          <Icon n={banner.ok ? "check" : "alert"} size="sm" />
          <span className="grow">{banner.text}</span>
          <button type="button" className="btn xs ghost" aria-label="Dismiss" onClick={() => setBanner(null)}>
            <Icon n="x" size="sm" />
          </button>
        </div>
      )}
      {list.length > 0 && <div className="sect">Connected</div>}
      <div className="col" style={{ gap: 10 }}>
        {list.map((c) => {
          const tr = tests[c.id];
          const isOAuth = c.app === "oauth";
          const isComposio = c.app === "composio";
          const pol = isComposio ? [] : connTools(c, catalog);
          const asks = pol.filter(([t, , d]) => (c.policies[t] ?? d) === "ask").length;
          const blocks = pol.filter(([t, , d]) => (c.policies[t] ?? d) === "block").length;
          const needsReauth = c.status === "needs_reconnect";
          const scopesText = isOAuth ? formatScopes(c.config.scopeSummary) : "";
          const subtitle =
            c.app === "github"
              ? `GitHub${c.config.repos?.length ? ` · ${c.config.repos.join(", ")}` : ""}`
              : isOAuth
                ? c.config.accountEmail || (c.config.provider === "microsoft" ? "Microsoft account" : "Google account")
                : isComposio
                  ? c.config.accountLabel || "Connected account"
                  : c.config.preset
                    ? new URL(c.config.baseUrl).host
                    : c.config.baseUrl;
          return (
            <div key={c.id} className={"appcard" + (needsReauth ? " needs-reconnect" : "")}>
              <AppLogo app={c.app} preset={c.config.preset} slug={isComposio ? c.config.slug : undefined} label={c.name} />
              <div className="grow" style={{ minWidth: 0 }}>
                <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                  <b>{c.name}</b>
                  {isComposio && <span className="cat-via">via Composio</span>}
                  <span className="small muted">{subtitle}</span>
                  {needsReauth && (
                    <span className="status blocked">
                      <Icon n="alert" />
                      Needs reconnecting
                    </span>
                  )}
                </div>
                {scopesText && <div className="oauth-scope-list">{scopesText}</div>}
                <div className="small muted" style={{ marginTop: 2 }}>
                  as <b>{c.identity === "user" ? (c.ownerUserId === me.id ? "you" : (user(c.ownerUserId)?.name ?? "a person")) : "agents"}</b>
                  {c.identity === "user" ? " · only on their own requests" : ""} · {grantSummary(c.grants, gname)}
                </div>
                {!isComposio && (
                  <div className="badges">
                    <span className="rb r">Read</span>
                    {asks > 0 && <span className="rb w">{asks} ask first</span>}
                    {blocks > 0 && <span className="rb x">{blocks} blocked</span>}
                    {!c.hasSecret && <span className="rb w">No token</span>}
                  </div>
                )}
                {tr && <div className={tr.ok ? "ok-msg" : "err-msg"} style={{ marginTop: 6 }}>{tr.detail}</div>}
              </div>
              <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                {(isOAuth || isComposio) && needsReauth ? (
                  isBuilder && (
                    <button
                      type="button"
                      className="btn sm primary"
                      disabled={startingApp === c.id}
                      onClick={() => (isComposio ? reconnectComposio(c) : startOAuth(c.config.preset, c.id))}
                    >
                      {startingApp === c.id ? "Opening…" : "Reconnect"}
                    </button>
                  )
                ) : (
                  <button type="button" className="btn sm" onClick={() => test(c)}>
                    Test
                  </button>
                )}
                {isBuilder &&
                  (isComposio ? (
                    <button type="button" className="btn sm" onClick={() => setCatPanel({ kind: "conn", connId: c.id })}>
                      Manage
                    </button>
                  ) : (
                    <button type="button" className="btn sm" onClick={() => setEditing(c)}>
                      Access
                    </button>
                  ))}
                {isBuilder &&
                  (isOAuth || isComposio ? (
                    <button type="button" className="btn sm ghost danger" onClick={() => remove(c)}>
                      Disconnect
                    </button>
                  ) : (
                    <button type="button" className="btn sm icon ghost" aria-label="Remove" title="Remove" onClick={() => remove(c)}>
                      <Icon n="trash" size="sm" />
                    </button>
                  ))}
              </div>
            </div>
          );
        })}
      </div>
      <div className="row" style={{ marginTop: 26, gap: 12 }}>
        <div className="sect" style={{ margin: 0 }}>All apps</div>
        <input className="input sm app-search" style={{ marginLeft: "auto", maxWidth: 240 }} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search apps" aria-label="Search apps" />
      </div>
      {CATEGORY_ORDER.map((cat) => {
        const apps = [GITHUB_TILE, ...catalog].filter(
          (a) => a.category === cat && (!q.trim() || (a.name + " " + a.blurb).toLowerCase().includes(q.trim().toLowerCase())),
        );
        if (!apps.length) return null;
        return (
          <div key={cat}>
            <div className="small muted" style={{ fontWeight: 600, margin: "16px 0 8px" }}>
              {cat}
            </div>
            <div className="app-grid">
              {apps.map((a) => {
                const has = list.some((c) => (a.id === "github" ? c.app === "github" : c.config.preset === a.id));
                return (
                  <div
                    key={a.id}
                    id={`builtin-app-${a.id}`}
                    tabIndex={-1}
                    className={"app-tile" + (highlightBuiltinId === a.id ? " highlight" : "")}
                  >
                    <AppLogo app={a.id === "github" ? "github" : a.auth === "oauth" ? "oauth" : "http"} preset={a.id === "github" ? undefined : a.id} size={36} />
                    <div className="grow" style={{ minWidth: 0 }}>
                      <b>{a.name}</b>
                      <div className="small muted ellip">{a.blurb}</div>
                    </div>
                    {has ? (
                      <span className="small muted row" style={{ gap: 4 }}>
                        <Icon n="check" size="sm" />
                        Connected
                      </span>
                    ) : (
                      isBuilder && (
                        <button type="button" className="btn xs" disabled={startingApp === a.id} onClick={() => onConnectTile(a)}>
                          {startingApp === a.id ? "Opening…" : "Connect"}
                        </button>
                      )
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}

      <section ref={moreAppsSectionRef} className="cat-section" aria-label="More apps">
        <div className="cat-head">
          <h3 ref={moreAppsHeadingRef} tabIndex={-1} className="sect">More apps</h3>
          {catStatus?.configured && !catStatus.unavailable && (
            <div className="cat-head-actions">
              <input
                className="cat-search"
                type="search"
                value={catQuery}
                onChange={(e) => setCatQuery(e.target.value)}
                placeholder="Search more apps"
                aria-label="Search more apps"
              />
              {isBuilder && (
                <button type="button" className="btn sm" disabled={catRefreshing} onClick={refreshCatalog}>
                  <Icon n="refresh" size="sm" />
                  {catRefreshing ? "Refreshing…" : "Refresh"}
                </button>
              )}
              {isAdmin && !catStatus.managed && (
                <button type="button" className="btn sm ghost" onClick={() => go("/settings/catalog")}>
                  Key settings
                </button>
              )}
            </div>
          )}
        </div>

        {catStatus?.managed && !catStatus.unavailable && typeof catStatus.pricePerCallEur === "number" && (
          <div className="cat-price-line">
            <span>Each tool call uses {formatCallPrice(catStatus.pricePerCallEur)} of AI credits.</span>
            {isAdmin && (
              <button
                type="button"
                className="cat-price-link"
                onClick={() => go(hosted ? "/settings/credits" : "/settings/catalog")}
              >
                See usage
              </button>
            )}
          </div>
        )}

        {catStatus?.managed && catStatus.unavailable ? (
          <div className="cat-empty-card" role="status">
            <span className="cat-empty-ic">
              <Icon n="alert" />
            </span>
            <div className="grow" style={{ minWidth: 200 }}>
              <b>App catalog unavailable</b>
              <p>{catStatus.unavailableReason || "The app catalog is temporarily unavailable. Try again shortly."}</p>
            </div>
            {isBuilder && (
              <button type="button" className="btn sm" disabled={catRefreshing} onClick={refreshCatalog}>
                {catRefreshing ? "Trying…" : "Try again"}
              </button>
            )}
          </div>
        ) : catStatus && !catStatus.configured && !catStatus.managed ? (
          <div className="cat-empty-card">
            <span className="cat-empty-ic">
              <Icon n="grid" />
            </span>
            <div className="grow" style={{ minWidth: 200 }}>
              <b>Add a Composio key to open about 2,000 more apps</b>
              <p>
                {isAdmin
                  ? "Add one project key so builders can connect apps with managed sign-in. Built-in apps above keep working either way."
                  : "Ask an admin to add a Composio API key in Settings. Built-in apps above keep working either way."}
              </p>
            </div>
            {isAdmin ? (
              <button type="button" className="btn sm primary" onClick={() => go("/settings/catalog")}>
                Add key
              </button>
            ) : (
              <span className="small muted" style={{ fontWeight: 600 }}>
                Ask an admin
              </span>
            )}
          </div>
        ) : catStatus?.configured ? (
          <>
            {catStatus.managed && catStatus.outOfCredits && (
              <div className="cat-credits-banner" role="status">
                <span className="cat-credits-ic" aria-hidden="true">
                  <Icon n="alert" size="sm" />
                </span>
                <span className="grow">
                  Out of AI credits. Agents cannot run catalog tools until credits are topped up.
                </span>
                {isAdmin ? (
                  <button
                    type="button"
                    className="btn sm primary"
                    onClick={() => go(hosted ? "/settings/credits" : "/settings/catalog")}
                  >
                    Top up
                  </button>
                ) : (
                  <span className="small" style={{ fontWeight: 600 }}>
                    Ask an owner
                  </span>
                )}
              </div>
            )}
            {catCategories.length > 0 && (
              <div className="cat-chips" role="tablist" aria-label="App categories">
                <button
                  type="button"
                  role="tab"
                  aria-selected={catCategory === "all"}
                  className={"cat-chip" + (catCategory === "all" ? " on" : "")}
                  onClick={() => selectCategory("all")}
                >
                  All
                </button>
                {catCategories.map((cat) => (
                  <button
                    key={cat.id}
                    type="button"
                    role="tab"
                    aria-selected={catCategory.toLowerCase() === cat.id.toLowerCase() || catCategory.toLowerCase() === cat.label.toLowerCase()}
                    className={"cat-chip" + (catCategory.toLowerCase() === cat.id.toLowerCase() || catCategory.toLowerCase() === cat.label.toLowerCase() ? " on" : "")}
                    onClick={() => selectCategory(cat.id)}
                  >
                    {cat.label}
                  </button>
                ))}
              </div>
            )}

            {catErr && (
              <div className="cat-empty-card">
                <span className="cat-empty-ic">
                  <Icon n="alert" />
                </span>
                <div className="grow">
                  <b>Catalog unavailable</b>
                  <p>{catErr}</p>
                </div>
                {isBuilder && (
                  <button type="button" className="btn sm" onClick={refreshCatalog}>
                    Try again
                  </button>
                )}
              </div>
            )}

            {!catErr && catLoading && catApps.length === 0 && (
              <div className="cat-empty-card">
                <div className="grow">
                  <b>Loading apps…</b>
                  <p>Fetching the catalog from your workspace cache.</p>
                </div>
              </div>
            )}

            {!catErr && !catLoading && catApps.length === 0 && (
              <div className="cat-empty-card">
                <span className="cat-empty-ic">
                  <Icon n="search" />
                </span>
                <div className="grow">
                  <b>{catStatus.syncing ? "Syncing the app catalog…" : "No apps found"}</b>
                  <p>
                    {catStatus.syncing
                      ? "Apps will appear here in a moment."
                      : catDebouncedQ || catCategory !== "all"
                        ? "No apps match that search. Try a different word or switch back to All."
                        : "Press Refresh to load apps from Composio."}
                  </p>
                </div>
                {(catDebouncedQ || catCategory !== "all") && (
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => {
                      setCatQuery("");
                      setCatDebouncedQ("");
                      setCatCategory("all");
                      setCatPage(1);
                      const targetUrl = buildCatalogUrl({ page: 1, q: "", cat: "all" }, catCategories);
                      if (targetUrl !== location.pathname + location.search) history.pushState(null, "", targetUrl);
                    }}
                  >
                    Clear search
                  </button>
                )}
              </div>
            )}

            {catApps.length > 0 && (
              <div className="cat-grid">
                {catApps.map((a) => {
                  const conn = composioConnBySlug.get(a.slug);
                  const builtIns = a.builtIn ?? [];
                  return (
                    <div key={a.slug} className={"cat-card" + (builtIns.length > 0 ? " has-builtin" : "")}>
                      <button
                        type="button"
                        className="cat-card-main"
                        onClick={() =>
                          conn
                            ? setCatPanel({ kind: "conn", connId: conn.id })
                            : setCatPanel({ kind: "app", slug: a.slug, summary: a })
                        }
                      >
                        <AppLogo app="composio" slug={a.slug} size={40} label={a.name} />
                        <span className="cat-card-body">
                          <span className="cat-card-title" title={a.name}>{a.name}</span>
                          {a.description && <span className="cat-card-desc" title={a.description}>{a.description}</span>}
                          <span className="cat-via">via Composio</span>
                        </span>
                      </button>
                      {conn ? (
                        <button
                          type="button"
                          className="cat-connected-pill"
                          onClick={() => setCatPanel({ kind: "conn", connId: conn.id })}
                          aria-label={`Manage ${a.name}`}
                        >
                          <span className="cat-connected-tag">
                            <Icon n="check" size="sm" />
                            Connected
                          </span>
                          {conn.config?.accountLabel && <span className="cat-connected-acct">{conn.config.accountLabel}</span>}
                        </button>
                      ) : (
                        isBuilder && (
                          <button
                            type="button"
                            className="btn xs"
                            onClick={() => setCatPanel({ kind: "app", slug: a.slug, summary: a })}
                          >
                            Connect
                          </button>
                        )
                      )}
                      {builtIns.length > 0 && (
                        <div className="cat-builtin-hint">
                          <span>You already have this built in:</span>
                          {builtIns.map((b, idx) => (
                            <span key={b.id}>
                              {idx > 0 && ", "}
                              <button type="button" className="cat-builtin-link" onClick={() => jumpToBuiltIn(b.id)}>
                                {b.name}
                              </button>
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            <Pagination
              page={catPage}
              pageCount={catPageCount}
              onChange={changeCatalogPage}
              label="More apps pages"
              compact={isPhone}
              disabled={catLoading}
            />
          </>
        ) : null}
      </section>

      {catPanel && (
        <CatalogDetailPanel
          panel={catPanel}
          connections={list}
          totalEnabledCatalogTools={totalEnabledCatalogTools}
          toolCap={catStatus?.enabledToolCap ?? 80}
          isBuilder={isBuilder}
          managed={!!catStatus?.managed}
          pricePerCallEur={catStatus?.pricePerCallEur ?? null}
          onClose={() => setCatPanel(null)}
          onChanged={() => {
            load();
          }}
          onConnected={(conn) => {
            load();
            setCatPanel({ kind: "conn", connId: conn.id });
          }}
          onStartAnother={(slug, summary) => setCatPanel({ kind: "app", slug, summary, forceNew: true })}
          onDisconnect={remove}
          onReconnect={reconnectComposio}
          onJumpToBuiltIn={jumpToBuiltIn}
        />
      )}

      {needsSetup && (
        <OAuthSetupModal
          app={needsSetup}
          isAdmin={isAdmin}
          onGoSettings={() => {
            setNeedsSetup(null);
            go("/settings/oauth");
          }}
          onClose={() => setNeedsSetup(null)}
        />
      )}
      {pick && (
        <PresetModal
          app={pick}
          onClose={() => setPick(null)}
          onCreated={(c) => {
            setPick(null);
            load();
            setEditing(c);
          }}
        />
      )}
      {connect && (
        <ConnectModal
          initial={connect}
          onClose={() => setConnect(false)}
          onCreated={(c) => {
            setConnect(false);
            load();
            setEditing(c);
          }}
        />
      )}
      {editing && (
        <AccessModal
          c={editing}
          catalog={catalog}
          onClose={() => {
            setEditing(null);
            load();
          }}
        />
      )}
    </div>
  );
}

function CatalogDetailPanel({
  panel,
  connections,
  totalEnabledCatalogTools,
  toolCap,
  isBuilder,
  managed,
  pricePerCallEur,
  onClose,
  onChanged,
  onConnected,
  onStartAnother,
  onDisconnect,
  onReconnect,
  onJumpToBuiltIn,
}: {
  panel: { kind: "app"; slug: string; summary?: ComposioCatalogApp; forceNew?: boolean } | { kind: "conn"; connId: string };
  connections: Connection[];
  totalEnabledCatalogTools: number;
  toolCap: number;
  isBuilder: boolean;
  managed: boolean;
  pricePerCallEur: number | null;
  onClose: () => void;
  onChanged: () => void;
  onConnected: (c: Connection) => void;
  onStartAnother: (slug: string, summary?: ComposioCatalogApp) => void;
  onDisconnect: (c: Connection) => void;
  onReconnect: (c: Connection) => void;
  onJumpToBuiltIn: (appId: string) => void;
}) {
  const { fail, toast } = useStore();
  const isPhone = usePhone();
  const conn = panel.kind === "conn" ? connections.find((c) => c.id === panel.connId) ?? null : null;
  const appSlug = panel.kind === "conn" ? String(conn?.config?.slug ?? "") : panel.slug;

  const [detail, setDetail] = useState<ComposioCatalogDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [identity, setIdentity] = useState<"agent" | "user">("agent");
  const [fields, setFields] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  // Connected view state
  const [toolSearch, setToolSearch] = useState("");
  const [toolPage, setToolPage] = useState(1);
  const [grants, setGrants] = useState<Grant[]>(conn?.grants ?? []);
  const [enabledTools, setEnabledTools] = useState<string[]>(Array.isArray(conn?.config?.enabledTools) ? conn.config.enabledTools : []);
  const [policies, setPolicies] = useState<Record<string, Decision>>(conn?.policies ?? {});
  const [refreshingTools, setRefreshingTools] = useState(false);
  const toolsHeadRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    if (conn) {
      setGrants(conn.grants);
      setEnabledTools(Array.isArray(conn.config?.enabledTools) ? conn.config.enabledTools : []);
      setPolicies(conn.policies);
    }
  }, [conn]);

  useEffect(() => {
    if (!appSlug || panel.kind === "conn") return;
    let alive = true;
    setLoadingDetail(true);
    setErr("");
    setFields({});
    api
      .get<{ app: ComposioCatalogDetail }>(`/api/catalog/apps/${encodeURIComponent(appSlug)}`)
      .then((r) => {
        if (!alive) return;
        setDetail(r.app);
        const defaults: Record<string, string> = {};
        for (const f of r.app.fields) {
          if (f.defaultValue) defaults[f.name] = f.defaultValue;
        }
        setFields(defaults);
      })
      .catch((e) => {
        if (alive) setErr(e instanceof Error ? e.message : "Could not load app details.");
      })
      .finally(() => {
        if (alive) setLoadingDetail(false);
      });
    return () => {
      alive = false;
    };
  }, [appSlug, panel.kind]);

  const doConnect = async () => {
    if (!appSlug) return;
    setBusy(true);
    setErr("");
    try {
      const r = await api.post<{ mode: "connected" | "redirect"; url?: string; connection?: Connection }>("/api/catalog/connect", {
        slug: appSlug,
        identity,
        ...(detail?.authMode === "api_key" ? { fields } : {}),
      });
      if (r.mode === "redirect" && r.url) {
        location.href = r.url;
        return;
      }
      if (r.connection) {
        toast(`${r.connection.name} connected. Choose who can use it.`);
        onConnected(r.connection);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const updateGrants = async (next: Grant[]) => {
    if (!conn) return;
    const prev = grants;
    setGrants(next);
    try {
      await api.put(`/api/connections/${conn.id}/grants`, { grants: next });
      onChanged();
    } catch (e) {
      setGrants(prev);
      fail(e);
    }
  };

  const toggleTool = async (toolName: string, on: boolean) => {
    if (!conn) return;
    const prev = enabledTools;
    const next = on ? (prev.includes(toolName) ? prev : [...prev, toolName]) : prev.filter((x) => x !== toolName);
    setEnabledTools(next);
    try {
      await api.put(`/api/connections/${conn.id}/tools`, { enabledTools: next });
      onChanged();
    } catch (e) {
      setEnabledTools(prev);
      fail(e);
    }
  };

  const updatePolicy = async (toolName: string, decision: Decision) => {
    if (!conn) return;
    const prev = policies;
    const next = { ...policies, [toolName]: decision };
    setPolicies(next);
    try {
      await api.put(`/api/connections/${conn.id}/policies`, { policies: { [toolName]: decision } });
      onChanged();
    } catch (e) {
      setPolicies(prev);
      fail(e);
    }
  };

  const refreshTools = async () => {
    if (!conn) return;
    setRefreshingTools(true);
    try {
      const r = await api.post<{ connection: Connection }>(`/api/connections/${conn.id}/refresh-tools`);
      setEnabledTools(Array.isArray(r.connection.config?.enabledTools) ? r.connection.config.enabledTools : []);
      toast("Tools refreshed");
      onChanged();
    } catch (e) {
      fail(e);
    } finally {
      setRefreshingTools(false);
    }
  };

  const allTools: ComposioToolMeta[] = useMemo(() => {
    const raw: ComposioToolMeta[] = Array.isArray(conn?.config?.tools) ? conn.config.tools : [];
    const enabledSet = new Set(enabledTools);
    const q = toolSearch.trim().toLowerCase();
    return [...raw]
      .filter((t) => !q || `${t.name} ${t.toolName} ${t.description}`.toLowerCase().includes(q))
      .sort((a, b) => {
        const ea = enabledSet.has(a.toolName) ? 0 : 1;
        const eb = enabledSet.has(b.toolName) ? 0 : 1;
        if (ea !== eb) return ea - eb;
        if (a.important !== b.important) return a.important ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  }, [conn, enabledTools, toolSearch]);

  const TOOLS_PAGE_SIZE = 30;
  const toolPageCount = Math.ceil(allTools.length / TOOLS_PAGE_SIZE);
  const safeToolPage = toolPageCount <= 1 ? 1 : Math.min(toolPageCount, Math.max(1, toolPage));
  const pagedTools =
    allTools.length > TOOLS_PAGE_SIZE
      ? allTools.slice((safeToolPage - 1) * TOOLS_PAGE_SIZE, safeToolPage * TOOLS_PAGE_SIZE)
      : allTools;

  useEffect(() => {
    setToolPage(1);
  }, [toolSearch, conn?.id]);

  const changeToolPage = (next: number) => {
    setToolPage(next);
    toolsHeadRef.current?.scrollIntoView({ block: "start" });
    toolsHeadRef.current?.focus({ preventScroll: true });
  };

  const title = conn ? conn.name : detail?.name || (panel.kind === "app" ? panel.summary?.name : "") || appSlug;
  const description = conn ? "" : detail?.description || (panel.kind === "app" ? panel.summary?.description : "") || "";
  const apiFieldsReady = !detail || detail.authMode !== "api_key" || detail.fields.every((f) => !f.required || (fields[f.name] ?? "").trim().length > 0);
  const needsReauth = conn?.status === "needs_reconnect";

  const identityOption = (val: "agent" | "user", label: string, sub: string) => {
    const on = identity === val;
    return (
      <button
        type="button"
        className="row"
        style={{
          width: "100%",
          textAlign: "left",
          padding: "10px 14px",
          borderRadius: 14,
          background: on ? "var(--accent-soft)" : "var(--bg)",
        }}
        onClick={() => setIdentity(val)}
      >
        <span className={"radio" + (on ? " on" : "")} />
        <span className="grow">
          <b style={{ display: "block", fontSize: 14 }}>{label}</b>
          <span className="small muted">{sub}</span>
        </span>
      </button>
    );
  };

  return (
    <div className="cat-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="cat-panel" role="dialog" aria-modal="true" aria-label={title}>
        <div className="cat-sheet-grab" aria-hidden="true" />
        <div className="cat-panel-h">
          <AppLogo app="composio" slug={appSlug} size={42} label={title} />
          <div className="grow" style={{ minWidth: 0 }}>
            <b className="cat-panel-title">{title}</b>
            <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
              <span className="cat-via">via Composio</span>
              {conn && (
                <span className="small muted ellip">{conn.config?.accountLabel || "Connected account"}</span>
              )}
            </div>
          </div>
          <button type="button" className="btn icon ghost" aria-label="Close" onClick={onClose}>
            <Icon n="x" />
          </button>
        </div>

        <div className="cat-panel-b">
          {((detail?.builtIn ?? (panel.kind === "app" ? panel.summary?.builtIn : undefined))?.length ?? 0) > 0 && (
            <div className="cat-builtin-hint" style={{ marginBottom: 12 }}>
              <span>You already have this built in:</span>
              {(detail?.builtIn ?? (panel.kind === "app" ? panel.summary?.builtIn : undefined) ?? []).map((b, idx) => (
                <span key={b.id}>
                  {idx > 0 && ", "}
                  <button type="button" className="cat-builtin-link" onClick={() => onJumpToBuiltIn(b.id)}>
                    {b.name}
                  </button>
                </span>
              ))}
            </div>
          )}
          {conn ? (
            <>
              <div className="row" style={{ gap: 10, flexWrap: "wrap" }}>
                <span className={`status ${needsReauth ? "blocked" : "done"}`}>
                  <Icon n={needsReauth ? "alert" : "check"} />
                  {needsReauth ? "Needs reconnecting" : "Connected"}
                </span>
                <span className="small muted">
                  Acting as <b>{conn.identity === "user" ? "you" : "agents"}</b>
                </span>
                {needsReauth && isBuilder && (
                  <button type="button" className="btn sm primary" style={{ marginLeft: "auto" }} onClick={() => onReconnect(conn)}>
                    Reconnect
                  </button>
                )}
              </div>

              {totalEnabledCatalogTools > toolCap && (
                <div className="cat-warn-card">
                  Agents load up to {toolCap} catalog tools directly. Extra enabled tools stay available through <code>app_tool_search</code>.
                </div>
              )}

              <div>
                <label className="label">Who can use it</label>
                {conn.identity === "user" && (
                  <div className="small muted" style={{ marginBottom: 8 }}>
                    Acts as you, so it only runs on your own requests.
                  </div>
                )}
                <GrantsEditor value={grants} onChange={updateGrants} />
              </div>

              <div>
                <div ref={toolsHeadRef} tabIndex={-1} className="cat-tools-head">
                  <label className="label" style={{ margin: 0 }}>
                    Tools
                  </label>
                  <button
                    type="button"
                    className="btn xs ghost"
                    style={{ marginLeft: "auto" }}
                    disabled={refreshingTools}
                    onClick={refreshTools}
                  >
                    <Icon n="refresh" size="sm" />
                    {refreshingTools ? "Refreshing…" : "Refresh"}
                  </button>
                </div>
                <input
                  className="input sm"
                  type="search"
                  value={toolSearch}
                  onChange={(e) => setToolSearch(e.target.value)}
                  placeholder="Search tools"
                  aria-label="Search tools"
                  style={{ marginBottom: 10 }}
                />
                <div className="small muted" style={{ marginBottom: 10 }}>
                  Switched-on tools load directly for granted agents. Other tools can still be found with <code>app_tool_search</code>.
                </div>
                {allTools.length === 0 ? (
                  <div className="cat-info-card">No matching tools.</div>
                ) : (
                  <>
                    <div className="cat-tools-list">
                      {pagedTools.map((t) => {
                      const isOn = enabledTools.includes(t.toolName);
                      const defDecision: Decision = t.category === "read" ? "allow" : "ask";
                      const curDecision = policies[t.toolName] ?? defDecision;
                      return (
                        <div key={t.toolName} className="cat-tool-row">
                          <div className="cat-tool-top">
                            <div className="cat-tool-meta">
                              <div className="cat-tool-name">
                                <span>{t.name}</span>
                                <span className={`rb ${t.category === "read" ? "r" : "w"}`}>
                                  {t.category === "read" ? "Read" : "Write"}
                                </span>
                              </div>
                              <div>
                                <code className="tool" style={{ fontSize: 11.5 }}>
                                  {t.toolName}
                                </code>
                              </div>
                              {t.description && <div className="cat-tool-desc">{t.description}</div>}
                            </div>
                            <Toggle
                              on={isOn}
                              disabled={!isBuilder}
                              onChange={(v) => void toggleTool(t.toolName, v)}
                              label={`Enable ${t.name}`}
                            />
                          </div>
                          {isOn && isBuilder && (
                            <div className="cat-tool-bottom">
                              <span className="small muted">Rule</span>
                              <Tri value={curDecision} onChange={(d) => void updatePolicy(t.toolName, d)} />
                            </div>
                          )}
                        </div>
                      );
                    })}
                    </div>
                    {toolPageCount > 1 && (
                      <Pagination
                        page={safeToolPage}
                        pageCount={toolPageCount}
                        onChange={changeToolPage}
                        label="Tools pages"
                        compact={isPhone}
                      />
                    )}
                  </>
                )}
              </div>
            </>
          ) : (
            <>
              {description && <p className="cat-panel-desc">{description}</p>}

              {loadingDetail ? (
                <div className="cat-info-card">Loading sign-in options…</div>
              ) : (
                <>
                  {detail?.authSummary && <div className="cat-info-card">{detail.authSummary}</div>}

                  {isBuilder ? (
                    <>
                      <div>
                        <label className="label">Agents act as</label>
                        <div className="col" style={{ gap: 8 }}>
                          {identityOption("agent", "Shared team account", "Any granted agent can use this connection.")}
                          {identityOption("user", "You", "Only runs when you ask an agent yourself.")}
                        </div>
                      </div>

                      {detail?.authMode === "api_key" && detail.fields.length > 0 && (
                        <div className="col" style={{ gap: 12 }}>
                          {detail.fields.map((f) => (
                            <div key={f.name}>
                              <label className="label" htmlFor={`cat-field-${f.name}`}>
                                {f.label}
                                {!f.required && <span className="muted"> (optional)</span>}
                              </label>
                              <input
                                id={`cat-field-${f.name}`}
                                className={"input sm" + (f.secret ? " mono" : "")}
                                type={f.secret ? "password" : "text"}
                                value={fields[f.name] ?? ""}
                                onChange={(e) => setFields((cur) => ({ ...cur, [f.name]: e.target.value }))}
                                autoComplete="off"
                                onKeyDown={(e) => e.key === "Enter" && apiFieldsReady && !busy && void doConnect()}
                              />
                              {f.description && <div className="hint">{f.description}</div>}
                            </div>
                          ))}
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="cat-info-card">Only builders and admins can connect apps.</div>
                  )}
                </>
              )}

              {err && <div className="err-msg">{err}</div>}
            </>
          )}
        </div>

        <div className="cat-panel-f">
          {conn ? (
            <>
              {isBuilder && (
                <button type="button" className="btn sm ghost danger" onClick={() => onDisconnect(conn)}>
                  Disconnect
                </button>
              )}
              {isBuilder && !conn.config?.noAuth && (
                <button
                  type="button"
                  className="btn sm"
                  style={{ marginLeft: "auto" }}
                  onClick={() => onStartAnother(appSlug)}
                >
                  Add account
                </button>
              )}
              <button
                type="button"
                className="btn sm primary"
                style={isBuilder && !conn.config?.noAuth ? undefined : { marginLeft: "auto" }}
                onClick={onClose}
              >
                Done
              </button>
            </>
          ) : (
            <>
              {managed && pricePerCallEur !== null && (
                <span className="cat-panel-price">
                  {formatCallPrice(pricePerCallEur)} of AI credits per tool call
                </span>
              )}
              <div className="cat-panel-f-btns">
                <button type="button" className="btn ghost" onClick={onClose}>
                  Cancel
                </button>
                {isBuilder && (
                  <button
                    type="button"
                    className="btn primary"
                    disabled={busy || loadingDetail || !apiFieldsReady || detail?.authMode === "unsupported"}
                    onClick={() => void doConnect()}
                  >
                    {busy ? "Connecting…" : "Connect"}
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function OAuthSetupModal({ app, isAdmin, onGoSettings, onClose }: { app: CatalogApp; isAdmin: boolean; onGoSettings: () => void; onClose: () => void }) {
  const providerName = app.provider === "microsoft" ? "Microsoft" : "Google";
  return (
    <Modal
      title={`Set up ${providerName} first`}
      sub={`Before connecting ${app.name}, add your workspace's ${providerName} OAuth app.`}
      icon={<AppLogo app="oauth" preset={app.id} />}
      onClose={onClose}
      width={500}
      footer={
        <>
          <button className="btn ghost" style={{ marginLeft: "auto" }} onClick={onClose}>
            Close
          </button>
          {isAdmin && (
            <button className="btn primary" onClick={onGoSettings}>
              Open Sign-in and app connections
              <Icon n="arrow" size="sm" />
            </button>
          )}
        </>
      }
    >
      <div className="form">
        <div className="oauth-info-box">
          Every CircleChat workspace uses its own {providerName} OAuth app so tokens stay under your team's control.
          {isAdmin
            ? ` Add your ${providerName} client ID and client secret in Settings, Sign-in and app connections, then come back here to connect ${app.name}.`
            : ` Ask a workspace admin to add your team's ${providerName} client ID and client secret in Settings, Sign-in and app connections.`}
        </div>
        {app.scopeSummary && app.scopeSummary.length > 0 && (
          <div className="small muted">
            Permissions {app.name} will ask for: {formatScopes(app.scopeSummary)}.
          </div>
        )}
      </div>
    </Modal>
  );
}

function PresetModal({ app, onClose, onCreated }: { app: CatalogApp; onClose: () => void; onCreated: (c: Connection) => void }) {
  const { toast } = useStore();
  const [fields, setFields] = useState<Record<string, string>>({});
  const [secret, setSecret] = useState("");
  const [identity, setIdentity] = useState<"agent" | "user">("agent");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const ready = secret.trim() && app.fields.every((f) => (fields[f.key] ?? "").trim());
  const connect = async () => {
    setBusy(true);
    setErr("");
    let created: Connection | null = null;
    try {
      created = (await api.post("/api/connections", { preset: app.id, name: app.name, identity, secret: secret.trim(), fields })).connection as Connection;
      // check the token works before handing over; if it doesn't, nothing is kept
      const t = await api.post<{ ok: boolean; detail: string }>(`/api/connections/${created.id}/test`);
      if (!t.ok) {
        await api.del(`/api/connections/${created.id}`).catch(() => {});
        setErr(t.detail);
        return;
      }
      toast(`${t.detail}. Now choose who can use it.`);
      onCreated(created);
    } catch (e) {
      if (created) await api.del(`/api/connections/${created.id}`).catch(() => {});
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const radio = (on: boolean, title: string, sub: string, onClick: () => void) => (
    <div className="row" style={{ padding: "10px 14px", borderRadius: 14, cursor: "pointer", ...(on ? { boxShadow: "inset 0 0 0 2px var(--ink)" } : { background: "var(--bg)" }) }} onClick={onClick}>
      <span className={"radio" + (on ? " on" : "")} />
      <div className="grow">
        <b>{title}</b>
        <div className="small muted">{sub}</div>
      </div>
    </div>
  );
  return (
    <Modal
      title={`Connect ${app.name}`}
      sub={app.blurb}
      icon={<AppLogo app="http" preset={app.id} />}
      onClose={onClose}
      width={600}
      footer={
        <>
          <span className="small muted grow row" style={{ gap: 8 }}>
            <Icon n="lock" size="sm" />
            The token stays in the vault.
          </span>
          <button className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || !ready} onClick={connect}>
            {busy ? "Checking…" : "Connect"}
          </button>
        </>
      }
    >
      <div className="form">
        <div className="howto">
          <b>Get a token</b>
          <p>{app.howTo}</p>
          <a href={app.howToUrl} target="_blank" rel="noopener noreferrer">
            Open {app.name}
            <Icon n="arrow" size="sm" />
          </a>
        </div>
        {app.fields.map((f) => (
          <div key={f.key}>
            <label className="label">{f.label}</label>
            <input className="input sm" value={fields[f.key] ?? ""} onChange={(e) => setFields((x) => ({ ...x, [f.key]: e.target.value }))} placeholder={f.placeholder} autoComplete="off" />
            {f.hint && <div className="hint">{f.hint}</div>}
          </div>
        ))}
        <div>
          <label className="label">{app.secretLabel}</label>
          <input
            className="input sm mono"
            type="password"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            placeholder={app.secretPlaceholder}
            autoComplete="off"
            autoFocus={!app.fields.length}
            onKeyDown={(e) => e.key === "Enter" && ready && !busy && connect()}
          />
        </div>
        <div>
          <label className="label">Agents act as</label>
          <div className="col" style={{ gap: 8 }}>
            {radio(identity === "agent", "Their own account", "A bot or service token. Recommended.", () => setIdentity("agent"))}
            {radio(identity === "user", "You", "Only when you ask an agent yourself.", () => setIdentity("user"))}
          </div>
        </div>
        {err && <div className="err-msg">{err}</div>}
      </div>
    </Modal>
  );
}

function ConnectModal({ initial = "github", onClose, onCreated }: { initial?: "github" | "http"; onClose: () => void; onCreated: (c: Connection) => void }) {
  const { fail, toast } = useStore();
  const [f, setF] = useState({ app: initial as "github" | "http", name: initial === "github" ? "GitHub" : "", identity: "agent" as "agent" | "user", secret: "", repos: "", baseUrl: "", authHeader: "Authorization", authScheme: "Bearer " });
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));
  const create = async () => {
    setBusy(true);
    try {
      const body: any = { app: f.app, name: f.name, identity: f.identity, secret: f.secret || undefined };
      if (f.app === "github") body.repos = f.repos.split(/[\s,]+/).filter(Boolean);
      else Object.assign(body, { baseUrl: f.baseUrl, authHeader: f.authHeader, authScheme: f.authScheme });
      const r = await api.post("/api/connections", body);
      toast(`${f.name} connected. Now choose who can use it.`);
      onCreated(r.connection);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  const radio = (on: boolean, title: string, sub: string, onClick: () => void, tag?: string) => (
    <div className="row" style={{ padding: "12px 14px", borderRadius: 14, cursor: "pointer", ...(on ? { boxShadow: "inset 0 0 0 2px var(--accent)", background: "var(--accent-soft)" } : { background: "var(--bg)" }) }} onClick={onClick}>
      <span className={"radio" + (on ? " on" : "")} />
      <div className="grow">
        <b>{title}</b>
        {tag && (
          <span className="tag-agent" style={{ background: "#fff", marginLeft: 6 }}>
            {tag}
          </span>
        )}
        <div className="small muted">{sub}</div>
      </div>
    </div>
  );
  return (
    <Modal
      title={f.app === "github" ? "Connect GitHub" : "Connect an HTTP API"}
      sub="Step 1 of 2 · Details"
      icon={<AppLogo app={f.app} />}
      onClose={onClose}
      width={640}
      footer={
        <>
          <span className="small muted grow row" style={{ gap: 8 }}>
            <Icon n="lock" size="sm" />
            The token stays in the vault.
          </span>
          <button className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || !f.name.trim() || (f.app === "http" && !f.baseUrl.trim())} onClick={create}>
            Next
          </button>
        </>
      }
    >
      <div className="form">
        <div>
          <label className="label">App</label>
          <Seg
            value={f.app}
            options={[
              ["github", "GitHub"],
              ["http", "Any HTTP API"],
            ]}
            onChange={(v) => set({ app: v, name: v === "github" ? "GitHub" : "" })}
          />
        </div>
        <div>
          <label className="label">Name</label>
          <input className="input sm" value={f.name} onChange={(e) => set({ name: e.target.value })} placeholder={f.app === "http" ? "Billing API" : "GitHub"} />
          {f.app === "http" && f.name && (
            <div className="hint">
              Tools will be called <code>{slug(f.name)}_get</code>, <code>{slug(f.name)}_post</code> and so on.
            </div>
          )}
        </div>
        <div>
          <label className="label">Agents act as</label>
          <div className="col" style={{ gap: 8 }}>
            {radio(f.identity === "agent", "Their own account", "A bot or service token. Actions show it was an agent.", () => set({ identity: "agent" }), "Recommended")}
            {radio(f.identity === "user", "You", "Only when you ask an agent. Never on someone else's request.", () => set({ identity: "user" }))}
          </div>
        </div>
        <div>
          <label className="label">{f.app === "github" ? "Token" : "Secret or API key"}</label>
          <input className="input sm mono" type="password" value={f.secret} onChange={(e) => set({ secret: e.target.value })} placeholder={f.app === "github" ? "github_pat_…" : "optional"} autoComplete="off" />
        </div>
        {f.app === "github" ? (
          <div>
            <label className="label">Repositories</label>
            <input className="input sm mono" value={f.repos} onChange={(e) => set({ repos: e.target.value })} placeholder="owner/site, owner/api" />
            <div className="hint">Agents can only touch these. Separate with commas.</div>
          </div>
        ) : (
          <>
            <div>
              <label className="label">Base URL</label>
              <input className="input sm mono" value={f.baseUrl} onChange={(e) => set({ baseUrl: e.target.value })} placeholder="https://api.example.com/v1" />
            </div>
            <div className="field-row">
              <div>
                <label className="label">Auth header</label>
                <input className="input sm mono" value={f.authHeader} onChange={(e) => set({ authHeader: e.target.value })} />
              </div>
              <div>
                <label className="label">Prefix</label>
                <input className="input sm mono" value={f.authScheme} onChange={(e) => set({ authScheme: e.target.value })} placeholder="Bearer " />
              </div>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

function AccessModal({ c, catalog, onClose }: { c: Connection; catalog: CatalogApp[]; onClose: () => void }) {
  const { fail, toast } = useStore();
  const [grants, setGrants] = useState<Grant[]>(c.grants);
  const [pol, setPol] = useState<Record<string, Decision>>(c.policies);
  const [busy, setBusy] = useState(false);
  const tools = connTools(c, catalog);
  const save = async () => {
    setBusy(true);
    try {
      await api.put(`/api/connections/${c.id}/grants`, { grants });
      await api.put(`/api/connections/${c.id}/policies`, { policies: Object.fromEntries(tools.map(([t, , d]) => [t, pol[t] ?? d])) });
      toast("Access saved");
      onClose();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title={`${c.name}: access`}
      sub="Step 2 of 2 · New connections are off everywhere until you choose"
      icon={<AppLogo app={c.app} preset={c.config?.preset} slug={c.app === "composio" ? c.config?.slug : undefined} label={c.name} />}
      onClose={onClose}
      width={640}
      footer={
        <>
          <button className="btn ghost" style={{ marginLeft: "auto" }} onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy} onClick={save}>
            Save
          </button>
        </>
      }
    >
      <label className="label">Who can use it</label>
      {c.identity === "user" ? <div className="small muted" style={{ marginBottom: 8 }}>It acts as you, so it only works when you ask an agent yourself.</div> : null}
      <GrantsEditor value={grants} onChange={setGrants} />
      <label className="label" style={{ marginTop: 20 }}>
        What agents may do
      </label>
      <PolicyEditor tools={tools} value={pol} onChange={setPol} />
    </Modal>
  );
}

// ================================================================ MCP servers
interface McpServer {
  id: string;
  name: string;
  transport: "http" | "stdio";
  url: string;
  command: string;
  args: string[];
  secrets: string[];
  tools: { name: string; description: string }[];
  status: string;
  error: string;
  grants: Grant[];
  policies: Record<string, Decision>;
}
const mcpToolKey = (s: McpServer, t: string) => `${s.name}__${t}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);

export function McpServers({ id }: { id?: string }) {
  const { fail, go, toast, isBuilder } = useStore();
  const isPhone = usePhone();
  const gname = useGrantName();
  const [list, setList] = useState<McpServer[]>([]);
  const [adding, setAdding] = useState(false);
  const [grants, setGrants] = useState<Grant[] | null>(null);
  const [toolPage, setToolPage] = useState(1);
  const mcpToolsHeadRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    setToolPage(1);
  }, [id]);
  const load = useCallback(
    () =>
      api
        .get("/api/mcp")
        .then((r) => setList(r.servers))
        .catch(fail),
    [fail],
  );
  useEffect(() => {
    load();
  }, [load]);
  const s = list.find((x) => x.id === id);
  useEffect(() => setGrants(null), [id]);

  const setPolicy = async (tool: string, d: Decision) => {
    if (!s) return;
    try {
      const r = await api.put(`/api/mcp/${s.id}/policies`, { policies: { [mcpToolKey(s, tool)]: d } });
      setList((l) => l.map((x) => (x.id === s.id ? r.server : x)));
    } catch (e) {
      fail(e);
    }
  };
  const refresh = async () => {
    if (!s) return;
    try {
      const r = await api.post(`/api/mcp/${s.id}/refresh`);
      setList((l) => l.map((x) => (x.id === s.id ? r.server : x)));
      toast(r.added?.length ? `${r.added.length} new ${r.added.length === 1 ? "tool" : "tools"}, switched off until reviewed` : `Refreshed. ${r.tools.length} tools.`);
    } catch (e) {
      fail(e);
      load();
    }
  };
  const remove = async () => {
    if (!s || !confirm(`Remove ${s.name}?`)) return;
    try {
      await api.del(`/api/mcp/${s.id}`);
      go("/settings/mcp");
      load();
    } catch (e) {
      fail(e);
    }
  };
  const saveGrants = async () => {
    if (!s || !grants) return;
    try {
      const r = await api.put(`/api/mcp/${s.id}/grants`, { grants });
      setList((l) => l.map((x) => (x.id === s.id ? r.server : x)));
      setGrants(null);
      toast("Saved");
    } catch (e) {
      fail(e);
    }
  };

  if (!s)
    return (
      <div className="page wide">
        <div className="row">
          <h2 className="h2">MCP servers</h2>
          {isBuilder && (
            <button className="btn primary sm" style={{ marginLeft: "auto" }} onClick={() => setAdding(true)}>
              <Icon n="plus" size="sm" />
              Add a server
            </button>
          )}
        </div>
        <p className="muted" style={{ marginTop: 4 }}>
          Bring any tool that speaks MCP. New tools stay off until someone reviews them.
        </p>
        <div className="col" style={{ gap: 10, marginTop: 20 }}>
          {list.length === 0 && (
            <div className="group" style={{ padding: 18 }}>
              <Empty icon="server">No MCP servers yet.</Empty>
            </div>
          )}
          {list.map((x) => {
            const off = x.tools.filter((t) => (x.policies[mcpToolKey(x, t.name)] ?? "off") === "off").length;
            return (
              <div key={x.id} className="group row" style={{ padding: "14px 16px", gap: 14, cursor: "pointer" }} onClick={() => go(`/settings/mcp/${x.id}`)}>
                <span className="ic" style={{ width: 40, height: 40, borderRadius: 12, background: "var(--bg)", display: "grid", placeItems: "center" }}>
                  <Icon n="server" />
                </span>
                <div className="grow">
                  <b>{x.name}</b>
                  <div className="small muted">
                    {x.transport === "http" ? x.url : `${x.command} ${x.args.join(" ")}`} · {x.tools.length} tools{off ? ` · ${off} off` : ""} · {grantSummary(x.grants, gname)}
                  </div>
                </div>
                <span className={`status ${x.status === "ok" ? "done" : x.status === "error" ? "blocked" : "sleeping"}`}>{x.status === "ok" ? "Running" : x.status === "error" ? "Error" : x.status}</span>
                <Icon n="right" size="sm" className="muted" />
              </div>
            );
          })}
        </div>
        {adding && (
          <AddMcpModal
            onClose={() => setAdding(false)}
            onDone={(sid) => {
              setAdding(false);
              load();
              go(`/settings/mcp/${sid}`);
            }}
          />
        )}
      </div>
    );

  return (
    <div className="page wide">
      <div className="row">
        <button className="btn icon ghost" aria-label="Back" onClick={() => go("/settings/mcp")}>
          <Icon n="left" />
        </button>
        <h2 className="h2">{s.name}</h2>
        <span className={`status ${s.status === "ok" ? "done" : "blocked"}`} style={{ marginLeft: 10 }}>
          {s.status === "ok" ? "Running" : "Error"}
        </span>
        <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
          <button className="btn sm" onClick={refresh}>
            <Icon n="refresh" size="sm" />
            Refresh tools
          </button>
          {isBuilder && (
            <button className="btn sm ghost danger" onClick={remove}>
              <Icon n="trash" size="sm" />
              Remove
            </button>
          )}
        </span>
      </div>
      <div className="row small muted" style={{ gap: 14, marginTop: 6 }}>
        {s.transport === "http" ? (
          <span>
            Remote URL · <code>{s.url}</code>
          </span>
        ) : (
          <span>
            Local command · <code>{[s.command, ...s.args].join(" ")}</code>
          </span>
        )}
      </div>
      {s.error && (
        <div className="pill-c err" style={{ margin: "14px 0 0" }}>
          <Icon n="alert" size="sm" className="ic-sm" />
          {s.error}
        </div>
      )}
      {s.secrets.length > 0 && (
        <div className="group" style={{ marginTop: 18 }}>
          {s.secrets.map((k) => (
            <div key={k} className="it" style={{ padding: "10px 14px" }}>
              <span className="ic">
                <Icon n="key" />
              </span>
              <div className="grow">
                Secret: {k}
                <div className="small muted">Stored in the vault · given only to this server</div>
              </div>
              <span className="right">••••••••</span>
            </div>
          ))}
        </div>
      )}
      <div ref={mcpToolsHeadRef} tabIndex={-1} className="sect">Tools · new ones are off until reviewed</div>
      {(() => {
        const pageSize = 30;
        const pageCount = Math.ceil(s.tools.length / pageSize);
        const cur = pageCount <= 1 ? 1 : Math.min(pageCount, Math.max(1, toolPage));
        const visible = s.tools.length > pageSize ? s.tools.slice((cur - 1) * pageSize, cur * pageSize) : s.tools;
        return (
          <>
            <div className="group">
              {s.tools.length === 0 && <div className="it small muted">No tools found. Try Refresh tools.</div>}
              {visible.map((t) => {
                const d = s.policies[mcpToolKey(s, t.name)] ?? "off";
                return (
                  <div key={t.name} className="it" style={{ padding: "10px 14px", background: d === "off" ? "#FFFBF0" : undefined }}>
                    <code className="tool">{t.name}</code>
                    <span className="small muted grow" style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                      {t.description}
                    </span>
                    <Tri value={d} withOff onChange={(v) => isBuilder && setPolicy(t.name, v)} />
                  </div>
                );
              })}
            </div>
            {pageCount > 1 && (
              <Pagination
                page={cur}
                pageCount={pageCount}
                compact={isPhone}
                label="MCP tools pages"
                onChange={(n) => {
                  setToolPage(n);
                  mcpToolsHeadRef.current?.scrollIntoView({ block: "start" });
                  mcpToolsHeadRef.current?.focus({ preventScroll: true });
                }}
              />
            )}
          </>
        );
      })()}
      <div className="sect">Who can use it</div>
      <div className="group" style={{ padding: 16 }}>
        <GrantsEditor value={grants ?? s.grants} onChange={setGrants} />
        {grants && (
          <div className="row" style={{ justifyContent: "flex-end", marginTop: 12, gap: 8 }}>
            <button className="btn sm ghost" onClick={() => setGrants(null)}>
              Undo
            </button>
            <button className="btn primary sm" onClick={saveGrants}>
              Save
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function AddMcpModal({ onClose, onDone }: { onClose: () => void; onDone: (id: string) => void }) {
  const { fail, toast } = useStore();
  const [f, setF] = useState({ name: "", transport: "http" as "http" | "stdio", url: "", command: "", args: "", secrets: "" });
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));
  const add = async () => {
    setBusy(true);
    try {
      const secrets: Record<string, string> = {};
      for (const line of f.secrets.split("\n")) {
        const i = line.indexOf("=");
        if (i > 0) secrets[line.slice(0, i).trim()] = line.slice(i + 1).trim();
      }
      const r = await api.post("/api/mcp", {
        name: f.name,
        transport: f.transport,
        url: f.transport === "http" ? f.url : undefined,
        command: f.transport === "stdio" ? f.command : undefined,
        args: f.transport === "stdio" ? (f.args.match(/"[^"]*"|\S+/g) ?? []).map((a) => a.replace(/^"|"$/g, "")) : undefined,
        secrets,
      });
      if (r.refresh?.error) toast(`Added, but it didn't answer: ${r.refresh.error}`, true);
      else toast(`Added. ${r.server.tools.length} tools found, all off until reviewed.`);
      onDone(r.server.id);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title="Add an MCP server"
      onClose={onClose}
      icon={
        <span className="ic" style={{ width: 40, height: 40, borderRadius: 12, background: "var(--bg)", display: "grid", placeItems: "center" }}>
          <Icon n="server" />
        </span>
      }
      footer={
        <>
          <button className="btn ghost" style={{ marginLeft: "auto" }} onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || !f.name.trim() || (f.transport === "http" ? !f.url.trim() : !f.command.trim())} onClick={add}>
            {busy ? "Connecting…" : "Add"}
          </button>
        </>
      }
    >
      <div className="form">
        <div>
          <label className="label">Name</label>
          <input className="input sm" value={f.name} onChange={(e) => set({ name: e.target.value })} placeholder="postgres" autoFocus />
        </div>
        <div>
          <label className="label">How it connects</label>
          <Seg
            value={f.transport}
            options={[
              ["http", "Remote URL"],
              ["stdio", "Command"],
            ]}
            onChange={(v) => set({ transport: v })}
          />
        </div>
        {f.transport === "http" ? (
          <div>
            <label className="label">URL</label>
            <input className="input sm mono" value={f.url} onChange={(e) => set({ url: e.target.value })} placeholder="https://mcp.example.com/mcp" />
          </div>
        ) : (
          <div className="field-row">
            <div>
              <label className="label">Command</label>
              <input className="input sm mono" value={f.command} onChange={(e) => set({ command: e.target.value })} placeholder="npx" />
            </div>
            <div>
              <label className="label">Arguments</label>
              <input className="input sm mono" value={f.args} onChange={(e) => set({ args: e.target.value })} placeholder="-y @org/server --read-only" />
            </div>
          </div>
        )}
        <div>
          <label className="label">Secrets</label>
          <textarea className="input mono" style={{ minHeight: 70 }} value={f.secrets} onChange={(e) => set({ secrets: e.target.value })} placeholder={"DATABASE_URL=postgres://…"} />
          <div className="hint">One NAME=value per line. Stored in the vault and given only to this server.</div>
        </div>
      </div>
    </Modal>
  );
}

// ================================================================ triggers
interface Trigger {
  id: string;
  kind: "webhook" | "schedule";
  name: string;
  hasSecret: boolean;
  schedule: string;
  tz: string;
  runAt: number;
  untilTs: number;
  pausedReason: "" | "failures" | "ended" | "user";
  failStreak: number;
  createdByType: "user" | "agent";
  createdById: string;
  requestedBy: string;
  watch?: WatchSummary | null;
  scheduleText?: string;
  nextRunAt?: number | null;
  filter: Record<string, any>;
  chatId: string;
  agentId: string;
  prompt: string;
  enabled: boolean;
  url: string;
  runs: { id: string; status: string; summary: string; error?: string; ts: number }[];
}

function relativeTime(ts: number): string {
  if (!ts) return "";
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) {
    const m = Math.round(s / 60);
    return `${m} ${m === 1 ? "minute" : "minutes"} ago`;
  }
  if (s < 86400) {
    const h = Math.round(s / 3600);
    return `${h} ${h === 1 ? "hour" : "hours"} ago`;
  }
  const d = Math.round(s / 86400);
  return `${d} ${d === 1 ? "day" : "days"} ago`;
}

export function Triggers({ id }: { id?: string }) {
  const { fail, go, agent, chat, toast, isBuilder } = useStore();
  const [list, setList] = useState<Trigger[]>([]);
  const [runs, setRuns] = useState<Trigger["runs"]>([]);
  const [modal, setModal] = useState<null | "new" | Trigger>(null);
  const [checkingId, setCheckingId] = useState("");
  const [checkMsg, setCheckMsg] = useState<Record<string, { ok: boolean; text: string }>>({});
  const load = useCallback(
    () =>
      api
        .get("/api/triggers")
        .then((r) => setList(r.triggers))
        .catch(fail),
    [fail],
  );
  useEffect(() => {
    load();
  }, [load]);
  const sel = list.find((t) => t.id === id) ?? list[0];
  const loadRuns = useCallback(() => {
    if (sel)
      api
        .get(`/api/triggers/${sel.id}/runs`)
        .then((r) => setRuns(r.runs))
        .catch(() => {});
  }, [sel?.id]);
  useEffect(() => {
    loadRuns();
  }, [loadRuns]);
  useBus((e) => {
    if ((e.type === "message" && e.message.kind === "trigger") || e.type === "trigger" || e.type === "trigger_deleted") {
      load();
      loadRuns();
    }
  });
  const toggle = async (t: Trigger, enabled: boolean) => {
    try {
      await api.patch(`/api/triggers/${t.id}`, { enabled });
      load();
    } catch (e) {
      fail(e);
    }
  };
  const checkNow = async (t: Trigger) => {
    if (checkingId) return;
    setCheckingId(t.id);
    setCheckMsg((m) => ({ ...m, [t.id]: { ok: true, text: "Checking..." } }));
    try {
      const r = await api.post<{ result: { status: string; error?: string }; trigger?: Trigger }>(`/api/triggers/${t.id}/check`);
      const st = r.result?.status;
      if (st === "changed") setCheckMsg((m) => ({ ...m, [t.id]: { ok: true, text: "Changed" } }));
      else if (st === "baseline") setCheckMsg((m) => ({ ...m, [t.id]: { ok: true, text: "No change (baseline saved)" } }));
      else if (st === "unchanged") setCheckMsg((m) => ({ ...m, [t.id]: { ok: true, text: "No change" } }));
      else setCheckMsg((m) => ({ ...m, [t.id]: { ok: false, text: r.result?.error || "Check failed" } }));
      load();
      loadRuns();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setCheckMsg((m) => ({ ...m, [t.id]: { ok: false, text: msg } }));
    } finally {
      setCheckingId("");
    }
  };
  const replay = async (rid: string) => {
    try {
      await api.post(`/api/trigger-runs/${rid}/replay`);
      toast(`Delivered again to ${agent(sel!.agentId)?.name ?? "the agent"}`);
      setTimeout(loadRuns, 300);
    } catch (e) {
      fail(e);
    }
  };
  const remove = async (t: Trigger) => {
    if (!confirm(`Delete "${t.name}"?`)) return;
    try {
      await api.del(`/api/triggers/${t.id}`);
      go("/settings/triggers");
      load();
    } catch (e) {
      fail(e);
    }
  };
  const hookUrl = (t: Trigger) => `${location.origin}/hooks/${t.id}`;
  const scheduleLine = (t: Trigger) => {
    if (t.watch) {
      const parts = [t.watch.host, WATCH_EVERY_LABEL[t.watch.every] ?? "Every hour"];
      parts.push(t.watch.lastChangedAt ? `Changed ${relativeTime(t.watch.lastChangedAt)}` : "Not changed yet");
      return parts.join(" · ");
    }
    const words = t.scheduleText || (t.schedule ? describeCron(t.schedule, t.tz) : "Schedule");
    const parts = [words];
    if (t.enabled && !t.runAt && t.nextRunAt) parts.push(`Next run: ${formatInZone(t.nextRunAt, t.tz)}`);
    if (!t.runAt && t.untilTs > 0 && t.pausedReason !== "ended") parts.push(`Ends ${formatDateInZone(t.untilTs, t.tz)}`);
    return parts.join(". ");
  };
  const runStatusLabel = (status: string) => {
    if (status === "unchanged") return "No change";
    if (status === "baseline") return "Baseline";
    return cap(status);
  };
  const runStatusCls = (status: string) => {
    if (status === "delivered") return "done";
    if (status === "skipped") return "sleeping";
    if (status === "unchanged" || status === "baseline") return "off";
    return "blocked";
  };
  return (
    <div className="page wide">
      <div className="row">
        <h2 className="h2">Triggers</h2>
        {isBuilder && (
          <button className="btn primary sm" style={{ marginLeft: "auto" }} onClick={() => setModal("new")}>
            <Icon n="plus" size="sm" />
            New trigger
          </button>
        )}
      </div>
      <p className="muted" style={{ marginTop: 4 }}>
        Things outside CircleChat can wake an agent: webhooks, schedules and page watches.
      </p>
      <div className="col" style={{ gap: 10, marginTop: 20 }}>
        {list.length === 0 && (
          <div className="group" style={{ padding: 18 }}>
            <Empty icon="zap">No triggers yet.</Empty>
          </div>
        )}
        {list.map((t) => {
          const c = chat(t.chatId);
          const failedPause = !t.enabled && t.pausedReason === "failures";
          const isWatch = !!t.watch;
          return (
            <div
              key={t.id}
              className={"group row trg-row" + (failedPause ? " trg-failed" : "")}
              style={{ padding: "14px 16px", gap: 14, cursor: "pointer", boxShadow: sel?.id === t.id ? "inset 0 0 0 2px var(--accent)" : undefined }}
              onClick={() => go(`/settings/triggers/${t.id}`)}
            >
              <span className="ic" style={{ width: 40, height: 40, borderRadius: 12, background: failedPause ? "rgba(211,58,66,.12)" : "var(--bg)", color: failedPause ? "var(--blocked)" : undefined, display: "grid", placeItems: "center", flex: "none" }}>
                <Icon n={isWatch ? "globe" : failedPause ? "alert" : t.kind === "schedule" ? "calendar" : "zap"} />
              </span>
              <div className="grow" style={{ minWidth: 0 }}>
                <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                  <b>{t.name}</b>
                  {isWatch ? (
                    t.enabled ? (
                      <span className="status done">On</span>
                    ) : t.pausedReason === "ended" ? (
                      <span className="status off">Ended</span>
                    ) : t.pausedReason === "failures" ? (
                      <span className="status blocked">Paused</span>
                    ) : (
                      <span className="status off">Paused</span>
                    )
                  ) : (
                    <>
                      {failedPause && <span className="status blocked">Paused after 5 failed runs</span>}
                      {!t.enabled && t.pausedReason === "ended" && <span className="status off">Ended</span>}
                    </>
                  )}
                  <span className="small muted">
                    {c ? chatTitle(c, agent) : "a chat"} · <b>{agent(t.agentId)?.name ?? "agent"}</b>
                  </span>
                </div>
                <div className="small muted ellip trg-sub" style={{ marginTop: 2 }}>
                  {t.kind === "schedule" ? scheduleLine(t) : `Webhook · "${t.prompt}"`}
                </div>
                {isWatch && t.watch?.lastError && (
                  <div className="err-msg ellip" style={{ marginTop: 2 }}>
                    {t.watch.lastError}
                  </div>
                )}
                {t.createdByType === "agent" && (
                  <div className="small muted" style={{ marginTop: 2 }}>
                    Made by {agent(t.createdById || t.agentId)?.name ?? "agent"} in {c ? chatTitle(c, agent) : "a chat"}
                  </div>
                )}
              </div>
              <div className="row trg-right" style={{ gap: 10 }}>
                {!isWatch && (t.runs.length > 0 || t.kind === "webhook") && (
                  <span className="small muted trg-last">{t.runs.length ? `last ${shortWhen(t.runs[0].ts)}` : "never run"}</span>
                )}
                {failedPause && isBuilder ? (
                  <button
                    className="btn sm primary"
                    onClick={(e) => {
                      e.stopPropagation();
                      toggle(t, true);
                    }}
                  >
                    Resume
                  </button>
                ) : (
                  <span onClick={(e) => e.stopPropagation()}>
                    <Toggle on={t.enabled} onChange={(v) => toggle(t, v)} disabled={!isBuilder} label="Enabled" />
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {sel && (
        <>
          {!sel.enabled && sel.pausedReason === "failures" && (
            <div className="trg-banner err" style={{ marginTop: 18 }}>
              <Icon n="alert" size="sm" />
              <div className="grow">
                <b>Paused after 5 failed runs</b>
                <div className="small">
                  {sel.watch?.lastError || runs.find((r) => r.status === "failed" && r.error)?.error
                    ? `Last error: ${sel.watch?.lastError || runs.find((r) => r.status === "failed" && r.error)?.error}.`
                    : "Fix the problem and resume when ready."}
                </div>
              </div>
              {isBuilder && (
                <button className="btn sm primary" onClick={() => toggle(sel, true)}>
                  Resume
                </button>
              )}
            </div>
          )}
          {!sel.enabled && sel.pausedReason === "ended" && (
            <div className="trg-banner off" style={{ marginTop: 18 }}>
              <Icon n="calendar" size="sm" />
              <div className="grow">
                <b>Ended</b>
                <div className="small">
                  {sel.untilTs ? `Ended on ${formatDateInZone(sel.untilTs, sel.tz)}.` : "This schedule has ended."} Edit the end date to extend it.
                </div>
              </div>
              {isBuilder && (
                <button className="btn sm" onClick={() => setModal(sel)}>
                  Extend
                </button>
              )}
            </div>
          )}
          {sel.watch && (
            <>
              <div className="sect">Watched page</div>
              <div className="watch-detail-card">
                <div className="row" style={{ gap: 10, flexWrap: "wrap" }}>
                  <code style={{ flex: 1, overflowWrap: "anywhere", minWidth: 0 }}>{sel.watch.url}</code>
                  {isBuilder && (
                    <button className="btn sm" disabled={checkingId === sel.id} onClick={() => void checkNow(sel)}>
                      <Icon n="refresh" size="sm" />
                      {checkingId === sel.id ? "Checking..." : "Check now"}
                    </button>
                  )}
                </div>
                <div className="small muted" style={{ marginTop: 8 }}>
                  {WATCH_CHECK_LABEL[sel.watch.every] ?? "Checks every hour"} · Last checked:{" "}
                  {sel.watch.lastCheckedAt ? relativeTime(sel.watch.lastCheckedAt) : "not yet"} · Last changed:{" "}
                  {sel.watch.lastChangedAt ? relativeTime(sel.watch.lastChangedAt) : "not yet"}
                  {sel.watch.ignoreNumbers ? " · Ignoring numbers" : ""}
                </div>
                {(sel.watch.after || sel.watch.before) && (
                  <div className="small muted" style={{ marginTop: 4 }}>
                    Watching part{sel.watch.after ? ` after "${sel.watch.after}"` : ""}
                    {sel.watch.before ? ` before "${sel.watch.before}"` : ""}
                  </div>
                )}
                {checkMsg[sel.id] && (
                  <div className={"watch-check-res " + (checkMsg[sel.id].ok ? "ok-msg" : "err-msg")} role="status">
                    {checkMsg[sel.id].text}
                  </div>
                )}
              </div>
            </>
          )}
          {sel.kind === "webhook" && (
            <>
              <div className="sect">Webhook address for "{sel.name}"</div>
              <div className="group" style={{ padding: "12px 14px" }}>
                <div className="row" style={{ gap: 8 }}>
                  <code style={{ flex: 1, overflowWrap: "anywhere" }}>{hookUrl(sel)}</code>
                  <button
                    className="btn sm"
                    onClick={() => {
                      navigator.clipboard?.writeText(hookUrl(sel));
                      toast("Copied");
                    }}
                  >
                    Copy
                  </button>
                </div>
                <div className="small muted" style={{ marginTop: 8 }}>
                  POST JSON here.{" "}
                  {sel.hasSecret ? "Sign it with an X-Hub-Signature-256 header (GitHub style)." : "No secret set, so anyone with the address can call it."}
                  {Object.keys(sel.filter ?? {}).length ? ` Filter: ${JSON.stringify(sel.filter)}` : ""}
                </div>
              </div>
            </>
          )}
          <div className="sect row" style={{ gap: 8 }}>
            <span className="grow">Last runs of "{sel.name}"</span>
            {isBuilder && (
              <button className="btn sm" onClick={() => setModal(sel)}>
                <Icon n="edit" size="sm" />
                Edit
              </button>
            )}
            {isBuilder && (
              <button className="btn sm ghost danger" onClick={() => remove(sel)}>
                <Icon n="trash" size="sm" />
                Delete trigger
              </button>
            )}
          </div>
          <div className="group">
            {runs.length === 0 && <div className="it small muted">No runs yet.</div>}
            {runs.map((r) => (
              <div key={r.id} className="it" style={{ padding: "10px 14px" }}>
                <span className={`status ${runStatusCls(r.status)}`}>{runStatusLabel(r.status)}</span>
                <div className="grow" style={{ minWidth: 0 }}>
                  <div className="ellip">{r.status === "failed" && r.error ? r.error : r.summary || "-"}</div>
                  {r.status === "failed" && r.error && r.summary && r.summary !== r.error && <div className="small muted ellip">{r.summary}</div>}
                </div>
                <AgentAv a={agent(sel.agentId)} size={28} dot={false} />
                <span className="small muted num">{shortWhen(r.ts)}</span>
                {!sel.watch && (
                  <button className="btn sm ghost" onClick={() => replay(r.id)}>
                    Replay
                  </button>
                )}
              </div>
            ))}
          </div>
        </>
      )}
      {modal && (
        <TriggerModal
          existing={modal === "new" ? null : modal}
          onClose={() => setModal(null)}
          onDone={(tid) => {
            setModal(null);
            load();
            go(`/settings/triggers/${tid}`);
          }}
        />
      )}
    </div>
  );
}
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function TimeZonePicker({ value, onChange }: { value: string; onChange: (tz: string) => void }) {
  const zones = useMemo(() => supportedTimeZones(), []);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);

  const options = useMemo(() => {
    const query = q.trim().toLowerCase();
    const list: { value: string; label: string }[] = [];
    if (!query || "server local time".includes(query)) list.push({ value: "", label: "Server local time" });
    for (const z of zones) {
      if (!query || z.toLowerCase().includes(query) || z.replace(/_/g, " ").toLowerCase().includes(query)) {
        list.push({ value: z, label: z });
        if (list.length >= 40) break;
      }
    }
    return list;
  }, [zones, q]);

  useEffect(() => setSel(0), [q, open]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) {
        setOpen(false);
        setQ("");
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open]);

  const choose = (v: string) => {
    onChange(v);
    setOpen(false);
    setQ("");
  };

  return (
    <div className="tz-wrap" ref={wrapRef}>
      <input
        className="input sm"
        value={open ? q : value || "Server local time"}
        placeholder="Search time zone (e.g. Europe/Dublin)"
        aria-label="Time zone"
        aria-expanded={open}
        role="combobox"
        onFocus={() => {
          setOpen(true);
          setQ("");
        }}
        onChange={(e) => {
          setOpen(true);
          setQ(e.target.value);
        }}
        onKeyDown={(e) => {
          if (!open && (e.key === "ArrowDown" || e.key === "Enter")) {
            setOpen(true);
            return;
          }
          if (!open) return;
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setSel((i) => Math.min(options.length - 1, i + 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setSel((i) => Math.max(0, i - 1));
          } else if (e.key === "Enter" && options[sel]) {
            e.preventDefault();
            choose(options[sel].value);
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            setOpen(false);
            setQ("");
          }
        }}
      />
      {open && (
        <div className="tz-drop" role="listbox">
          {options.length === 0 && <div className="small muted" style={{ padding: "10px 12px" }}>No matching time zone.</div>}
          {options.map((o, i) => (
            <button
              key={o.value || "__server"}
              type="button"
              role="option"
              aria-selected={o.value === value}
              className={"tz-opt" + (i === sel ? " hi" : "") + (o.value === value ? " on" : "")}
              onMouseDown={(e) => {
                e.preventDefault();
                choose(o.value);
              }}
            >
              <span>{o.label}</span>
              {o.value === value && <Icon n="check" size="sm" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function TriggerModal({ existing, onClose, onDone }: { existing: Trigger | null; onClose: () => void; onDone: (id: string) => void }) {
  const { chats, agent, fail } = useStore();
  const isExistingWatch = !!existing?.watch;
  const isExistingOnce = !!existing?.runAt && !isExistingWatch;
  const initialCron = existing?.schedule || "0 8 * * 1-5";
  const initialTz = existing ? existing.tz : browserTimeZone();
  const [f, setF] = useState({
    kind: (isExistingWatch ? "watch" : existing?.kind ?? "webhook") as "webhook" | "schedule" | "watch",
    name: existing?.name ?? "",
    chatId: existing?.chatId ?? "",
    agentId: existing?.agentId ?? "",
    prompt: existing?.prompt ?? "",
    secret: "",
    filter: existing && Object.keys(existing.filter ?? {}).length ? JSON.stringify(existing.filter) : "",
    tz: initialTz,
    onceLocal: existing?.runAt ? epochToZonedLocal(existing.runAt, existing.tz) : "",
    endsLocal: existing?.untilTs ? epochToZonedLocal(existing.untilTs, existing.tz) : "",
    watchUrl: existing?.watch?.url ?? "",
    watchEvery: (existing?.watch?.every ?? "1h") as WatchInterval,
    watchAfter: existing?.watch?.after ?? "",
    watchBefore: existing?.watch?.before ?? "",
    watchIgnoreNumbers: !!existing?.watch?.ignoreNumbers,
  });
  const [picker, setPicker] = useState<PickerState>(() => (isExistingOnce ? { ...cronToPicker("0 8 * * 1-5"), mode: "once" } : cronToPicker(initialCron)));
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));
  const setP = (p: Partial<PickerState>) => setPicker((x) => ({ ...x, ...p }));

  const isOnce = picker.mode === "once";
  const cronExpr = pickerToCron(picker);
  const onceTs = useMemo(() => {
    if (f.kind !== "schedule" || !isOnce) return 0;
    if (!f.onceLocal.trim()) return NaN;
    const ts = zonedLocalToEpoch(f.onceLocal, f.tz);
    return Number.isFinite(ts) && ts > 0 ? ts : NaN;
  }, [f.kind, isOnce, f.onceLocal, f.tz]);
  const untilTs = useMemo(() => {
    if (f.kind !== "schedule" || isOnce || !f.endsLocal.trim()) return 0;
    const ts = zonedLocalToEpoch(f.endsLocal, f.tz);
    return Number.isFinite(ts) && ts > 0 ? ts : NaN;
  }, [f.kind, isOnce, f.endsLocal, f.tz]);

  const schedulePreview = useMemo(() => {
    if (f.kind !== "schedule") return { ok: true, text: "", err: "" };
    if (isOnce) {
      if (Number.isNaN(onceTs)) return { ok: false, text: "", err: "Pick a date and time" };
      const nowMs = Date.now();
      if (onceTs <= nowMs) return { ok: false, text: "", err: "Date and time must be in the future" };
      if (onceTs > nowMs + MAX_ONE_OFF_MS) return { ok: false, text: "", err: "Date and time must be within 1 year" };
      return { ok: true, text: `Once, ${formatInZone(onceTs, f.tz)}, ${f.tz || "server time"}`, err: "" };
    }
    if (Number.isNaN(untilTs)) return { ok: false, text: "", err: "End date isn't valid" };
    try {
      const nr = nextRun(cronExpr, f.tz, new Date(), untilTs);
      const words = describeCron(cronExpr, f.tz);
      const parts = [words];
      if (nr) parts.push(`Next run: ${formatInZone(nr.getTime(), f.tz)}`);
      else parts.push(untilTs ? "No runs before the end date" : "No upcoming run");
      if (untilTs) parts.push(`Ends ${formatDateInZone(untilTs, f.tz)}`);
      return { ok: true, text: parts.join(". "), err: "" };
    } catch (e) {
      return { ok: false, text: "", err: (e as Error).message };
    }
  }, [f.kind, isOnce, onceTs, cronExpr, f.tz, untilTs]);

  const watchUrlErr = useMemo(() => {
    if (f.kind !== "watch") return "";
    const raw = f.watchUrl.trim();
    if (!raw) return "";
    try {
      const u = new URL(raw);
      if (u.protocol !== "http:" && u.protocol !== "https:") return "Use an http or https web address";
      if (u.username || u.password) return "Web addresses cannot include a username or password";
      return "";
    } catch {
      return "Enter a full web address starting with https://";
    }
  }, [f.kind, f.watchUrl]);

  const c = chats.find((x) => x.id === f.chatId);
  const chatAgents = (c?.members ?? []).filter((m) => m.type === "agent");
  let filterErr = "";
  let filter: any = {};
  if (f.kind === "webhook" && f.filter.trim())
    try {
      filter = JSON.parse(f.filter);
      if (typeof filter !== "object" || Array.isArray(filter)) filterErr = "The filter must be a JSON object";
    } catch {
      filterErr = "The filter isn't valid JSON";
    }

  const toggleDay = (d: number) => {
    const has = picker.days.includes(d);
    const next = has ? picker.days.filter((x) => x !== d) : [...picker.days, d];
    if (next.length) setP({ days: next });
  };

  const save = async () => {
    setBusy(true);
    try {
      const payload: any = {
        kind: f.kind === "watch" ? "schedule" : f.kind,
        name: f.name,
        chatId: f.chatId,
        agentId: f.agentId,
        prompt: f.prompt,
        filter: f.kind === "webhook" ? filter : {},
      };
      if (f.kind === "watch") {
        payload.watch = {
          url: f.watchUrl.trim(),
          every: f.watchEvery,
          after: f.watchAfter.trim(),
          before: f.watchBefore.trim(),
          ignoreNumbers: f.watchIgnoreNumbers,
        };
      } else if (f.kind === "schedule") {
        payload.schedule = !isOnce ? cronExpr : "";
        payload.runAt = isOnce ? onceTs : 0;
        payload.tz = f.tz;
        payload.untilTs = !isOnce ? (Number.isFinite(untilTs) ? untilTs : 0) : 0;
      } else if (!existing || f.secret) {
        payload.secret = f.secret;
      }
      const r = existing ? await api.patch(`/api/triggers/${existing.id}`, payload) : await api.post("/api/triggers", payload);
      onDone(r.trigger.id);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const canSave =
    !busy &&
    !!f.name.trim() &&
    !!f.chatId &&
    !!f.agentId &&
    !!f.prompt.trim() &&
    !filterErr &&
    (f.kind !== "schedule" || schedulePreview.ok) &&
    (f.kind !== "watch" || (!!f.watchUrl.trim() && !watchUrlErr));
  return (
    <Modal
      title={existing ? `Edit "${existing.name}"` : "New trigger"}
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" style={{ marginLeft: "auto" }} onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={!canSave} onClick={save}>
            {existing ? "Save" : "Create"}
          </button>
        </>
      }
    >
      <div className="form">
        {!existing && (
          <Seg
            value={f.kind}
            options={[
              ["webhook", "Webhook"],
              ["schedule", "Schedule"],
              ["watch", "When a page changes"],
            ]}
            onChange={(v) => set({ kind: v })}
          />
        )}
        {f.kind === "watch" ? (
          <div className="field-row">
            <div>
              <label className="label">Name</label>
              <input
                className="input sm"
                value={f.name}
                onChange={(e) => set({ name: e.target.value })}
                placeholder="Pricing page"
                autoFocus
              />
            </div>
            <div>
              <label className="label" htmlFor="watch-every">How often</label>
              <select
                id="watch-every"
                className="input sm"
                aria-label="How often"
                value={f.watchEvery}
                onChange={(e) => set({ watchEvery: e.target.value as WatchInterval })}
              >
                {WATCH_INTERVAL_OPTIONS.map(([val, label]) => (
                  <option key={val} value={val}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
          </div>
        ) : (
          <div>
            <label className="label">Name</label>
            <input
              className="input sm"
              value={f.name}
              onChange={(e) => set({ name: e.target.value })}
              placeholder={f.kind === "webhook" ? "New GitHub issue" : "Morning brief"}
              autoFocus
            />
          </div>
        )}
        <div className="field-row">
          <div>
            <label className="label">Chat</label>
            <select className="input sm" value={f.chatId} onChange={(e) => set({ chatId: e.target.value, agentId: "" })}>
              <option value="">Pick a chat</option>
              {chats
                .filter((x) => x.members.some((m) => m.type === "agent"))
                .map((x) => (
                  <option key={x.id} value={x.id}>
                    {chatTitle(x, agent)}
                  </option>
                ))}
            </select>
          </div>
          <div>
            <label className="label">Agent</label>
            <select className="input sm" value={f.agentId} onChange={(e) => set({ agentId: e.target.value })} disabled={!c}>
              <option value="">{c ? "Pick an agent" : "Pick a chat first"}</option>
              {chatAgents.map((m) => (
                <option key={m.id} value={m.id}>
                  {agent(m.id)?.name}
                </option>
              ))}
            </select>
          </div>
        </div>
        {f.kind === "watch" ? (
          <>
            <div>
              <label className="label" htmlFor="watch-url">Web address</label>
              <input
                id="watch-url"
                className="input sm mono"
                type="url"
                aria-label="Web address"
                value={f.watchUrl}
                onChange={(e) => set({ watchUrl: e.target.value })}
                placeholder="https://example.com/pricing"
              />
              {watchUrlErr && <div className="err-msg" style={{ marginTop: 4 }}>{watchUrlErr}</div>}
            </div>
            <div className="field-row">
              <div>
                <label className="label" htmlFor="watch-after">Only watch the part after (optional)</label>
                <input
                  id="watch-after"
                  className="input sm"
                  aria-label="Only watch the part after"
                  value={f.watchAfter}
                  onChange={(e) => set({ watchAfter: e.target.value })}
                  placeholder="Pricing"
                  maxLength={200}
                />
              </div>
              <div>
                <label className="label" htmlFor="watch-before">and before (optional)</label>
                <input
                  id="watch-before"
                  className="input sm"
                  aria-label="and before"
                  value={f.watchBefore}
                  onChange={(e) => set({ watchBefore: e.target.value })}
                  placeholder="FAQ"
                  maxLength={200}
                />
              </div>
            </div>
            <div>
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={f.watchIgnoreNumbers}
                  onChange={(e) => set({ watchIgnoreNumbers: e.target.checked })}
                />
                Ignore numbers
              </label>
              <div className="hint" style={{ marginTop: 2 }}>Skip changes that are only digits, such as counters or times.</div>
            </div>
          </>
        ) : f.kind === "schedule" ? (
          <>
            <div className="field-row">
              <div>
                <label className="label">Repeat</label>
                <select
                  className="input sm"
                  aria-label="Repeat"
                  value={picker.mode}
                  onChange={(e) => {
                    const mode = e.target.value as ScheduleMode;
                    if (mode === "once" && !f.onceLocal) {
                      set({ onceLocal: epochToZonedLocal(Date.now() + 60 * 60_000, f.tz) });
                    }
                    setP(mode === "custom" ? { mode, custom: cronExpr || "0 8 * * 1-5" } : { mode });
                  }}
                >
                  <option value="once">Once</option>
                  <option value="hourly">Every hour</option>
                  <option value="daily">Every day</option>
                  <option value="weekdays">Weekdays</option>
                  <option value="weekly">Weekly</option>
                  <option value="monthly">Monthly</option>
                  <option value="custom">Custom</option>
                </select>
              </div>
              {isOnce ? (
                <div>
                  <label className="label">Date and time</label>
                  <input
                    className="input sm num"
                    type="datetime-local"
                    aria-label="Date and time"
                    value={f.onceLocal}
                    onChange={(e) => set({ onceLocal: e.target.value })}
                  />
                </div>
              ) : picker.mode === "hourly" ? (
                <div>
                  <label className="label">At minute</label>
                  <input
                    className="input sm num"
                    type="number"
                    min={0}
                    max={59}
                    aria-label="At minute"
                    value={picker.minute}
                    onChange={(e) => setP({ minute: Math.max(0, Math.min(59, Number(e.target.value) || 0)) })}
                  />
                </div>
              ) : picker.mode === "custom" ? (
                <div>
                  <label className="label">Cron (5 fields)</label>
                  <input className="input sm mono" aria-label="Cron" value={picker.custom} onChange={(e) => setP({ custom: e.target.value })} placeholder="0 8 * * 1-5" />
                </div>
              ) : (
                <div>
                  <label className="label">Time</label>
                  <input className="input sm num" type="time" aria-label="Time" value={picker.time} onChange={(e) => setP({ time: e.target.value || "08:00" })} />
                </div>
              )}
            </div>
            {picker.mode === "weekly" && (
              <div>
                <label className="label">On days</label>
                <div className="day-chips">
                  {DAY_OPTIONS.map(([d, label]) => (
                    <button
                      key={d}
                      type="button"
                      className={"chip noav" + (picker.days.includes(d) ? " on" : "")}
                      aria-pressed={picker.days.includes(d)}
                      onClick={() => toggleDay(d)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {picker.mode === "monthly" && (
              <div>
                <label className="label">On day of month</label>
                <input
                  className="input sm num"
                  style={{ maxWidth: 140 }}
                  type="number"
                  min={1}
                  max={31}
                  aria-label="Day of month"
                  value={picker.dom}
                  onChange={(e) => setP({ dom: Math.max(1, Math.min(31, Number(e.target.value) || 1)) })}
                />
              </div>
            )}
            {isOnce ? (
              <div>
                <label className="label">Time zone</label>
                <TimeZonePicker value={f.tz} onChange={(tz) => set({ tz })} />
              </div>
            ) : (
              <div className="field-row">
                <div>
                  <label className="label">Time zone</label>
                  <TimeZonePicker value={f.tz} onChange={(tz) => set({ tz })} />
                </div>
                <div>
                  <label className="label">Ends (optional)</label>
                  <div className="row" style={{ gap: 6 }}>
                    <input
                      className="input sm num grow"
                      type="datetime-local"
                      aria-label="Ends"
                      value={f.endsLocal}
                      onChange={(e) => set({ endsLocal: e.target.value })}
                    />
                    {f.endsLocal && (
                      <button type="button" className="btn sm ghost" onClick={() => set({ endsLocal: "" })}>
                        Clear
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}
            {schedulePreview.err ? (
              <div className="err-msg">{schedulePreview.err}</div>
            ) : (
              <div className="sched-preview">
                <Icon n="clock" size="sm" />
                <span>{schedulePreview.text}</span>
              </div>
            )}
          </>
        ) : (
          <>
            <div>
              <label className="label">Secret</label>
              <input
                className="input sm mono"
                value={f.secret}
                onChange={(e) => set({ secret: e.target.value })}
                placeholder={existing?.hasSecret ? "Saved. Type to replace it." : "optional, checks the signature"}
                autoComplete="off"
              />
            </div>
            <div>
              <label className="label">Only when</label>
              <textarea className="input mono" style={{ minHeight: 60 }} value={f.filter} onChange={(e) => set({ filter: e.target.value })} placeholder={'{"action": "opened", "issue.labels.*.name": "bug"}'} />
              {filterErr ? <div className="err-msg">{filterErr}</div> : <div className="hint">Optional JSON. Every field must match. Leave empty to run on every call.</div>}
            </div>
          </>
        )}
        <div>
          <label className="label">What to tell the agent</label>
          <textarea
            className="input"
            style={{ minHeight: 70 }}
            value={f.prompt}
            onChange={(e) => set({ prompt: e.target.value })}
            placeholder={
              f.kind === "webhook"
                ? "Look into {{issue.title}} ({{issue.html_url}}) and propose a fix"
                : f.kind === "watch"
                  ? "Tell me what changed in one short message"
                  : "Send the morning brief"
            }
          />
          {f.kind === "webhook" && <div className="hint">Use {"{{path.to.field}}"} to pull values from the webhook body.</div>}
        </div>
      </div>
    </Modal>
  );
}

// ================================================================ tool log
interface Call {
  id: string;
  agentId: string;
  chatId: string;
  tool: string;
  args: any;
  asIdentity: string;
  approval: string;
  status: string;
  result: string;
  costMicros: number;
  requestId?: string;
  ts: number;
}
export function ToolLog() {
  const { agents, agent, fail } = useStore();
  const isPhone = usePhone();
  const [calls, setCalls] = useState<Call[]>([]);
  const [only, setOnly] = useState<"" | "approval" | "failed">("");
  const [who, setWho] = useState("");
  const [logPage, setLogPage] = useState(1);
  const [verify, setVerify] = useState<{ ok: boolean; [k: string]: any } | null>(null);
  const [open, setOpen] = useState<Call | null>(null);
  const logHeadRef = useRef<HTMLHeadingElement | null>(null);
  const LOG_PAGE_SIZE = 30;
  useEffect(() => {
    setLogPage(1);
  }, [who, only]);
  const load = useCallback(() => {
    const q = new URLSearchParams();
    if (who) q.set("agent", who);
    if (only) q.set("only", only);
    api
      .get(`/api/toollog?${q}`)
      .then((r) => setCalls(r.calls))
      .catch(fail);
    api
      .get("/api/toollog/verify")
      .then(setVerify)
      .catch(() => setVerify(null));
  }, [who, only, fail]);
  useEffect(() => {
    load();
  }, [load]);
  const statusCls = (s: string) => (s === "ok" ? "done" : s === "pending" ? "waiting" : ["error", "blocked", "denied"].includes(s) ? "blocked" : "sleeping");
  const approvalCell = (c: Call): ReactNode => {
    if (!c.approval) return <span className="muted">-</span>;
    const cls = /blocked|denied|expired/.test(c.approval) ? "blocked" : /waiting/.test(c.approval) ? "waiting" : "idle";
    return <span className={`status ${cls}`}>{cap(c.approval)}</span>;
  };
  const logPageCount = Math.ceil(calls.length / LOG_PAGE_SIZE);
  const safeLogPage = logPageCount <= 1 ? 1 : Math.min(logPageCount, Math.max(1, logPage));
  const pagedCalls = calls.length > LOG_PAGE_SIZE ? calls.slice((safeLogPage - 1) * LOG_PAGE_SIZE, safeLogPage * LOG_PAGE_SIZE) : calls;
  return (
    <div style={{ padding: "26px 28px" }}>
      <div className="row">
        <h2 ref={logHeadRef} tabIndex={-1} className="h2">Tool log</h2>
        {verify &&
          (verify.ok ? (
            <span className="status done" style={{ marginLeft: 10 }} title={`${verify.count ?? ""} entries checked`}>
              <Icon n="shield" />
              Chain verified
            </span>
          ) : (
            <span className="status blocked" style={{ marginLeft: 10 }} title={JSON.stringify(verify)}>
              <Icon n="alert" />
              Chain broken{verify.brokenAt ? ` at ${verify.brokenAt}` : ""}
            </span>
          ))}
        <button className="btn sm" style={{ marginLeft: "auto" }} onClick={load}>
          <Icon n="refresh" size="sm" />
          Refresh
        </button>
      </div>
      <div className="row" style={{ gap: 10, padding: "14px 0 10px" }}>
        <Filters
          style={{ padding: 0 }}
          value={only}
          onChange={setOnly}
          options={[
            ["", "All calls"],
            ["approval", "Needed approval"],
            ["failed", "Failed or blocked"],
          ]}
        />
        <select className="input sm" style={{ width: 180, marginLeft: "auto" }} value={who} onChange={(e) => setWho(e.target.value)} aria-label="Agent">
          <option value="">All agents</option>
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
      </div>
      {calls.length === 0 ? (
        <Empty icon="list">No tool calls yet.</Empty>
      ) : (
        <table className="logt">
          <thead>
            <tr>
              <th>Time</th>
              <th>Agent</th>
              <th>Tool</th>
              <th>As</th>
              <th>Approval</th>
              <th>Result</th>
              <th>Cost</th>
            </tr>
          </thead>
          <tbody>
            {pagedCalls.map((c) => {
              const a = agent(c.agentId);
              return (
                <tr key={c.id} className="click" onClick={() => setOpen(c)}>
                  <td className="num">
                    {shortWhen(c.ts) === hhmm(c.ts) ? hhmm(c.ts) : `${shortWhen(c.ts)} ${hhmm(c.ts)}`}
                  </td>
                  <td>
                    <AgentAv a={a} size={28} dot={false} /> {a?.name ?? "agent"}
                  </td>
                  <td>
                    <code className="tool">{c.tool}</code> <span className="args">{argsSummary(c.args)}</span>
                  </td>
                  <td>{c.asIdentity || <span className="muted">-</span>}</td>
                  <td>{approvalCell(c)}</td>
                  <td>
                    <span className={`status ${statusCls(c.status)}`}>{c.status === "ok" ? "OK" : cap(c.status)}</span>
                  </td>
                  <td className="num">{c.costMicros ? dollars(c.costMicros) : "-"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {logPageCount > 1 && (
        <Pagination
          page={safeLogPage}
          pageCount={logPageCount}
          compact={isPhone}
          label="Tool log pages"
          onChange={(n) => {
            setLogPage(n);
            logHeadRef.current?.scrollIntoView({ block: "start" });
            logHeadRef.current?.focus({ preventScroll: true });
          }}
        />
      )}
      {open && (
        <Modal title={open.tool} sub={`${agent(open.agentId)?.name ?? "agent"} · ${new Date(open.ts).toLocaleString()}`} onClose={() => setOpen(null)}>
          {open.requestId && (
            <div className="small muted" style={{ marginBottom: 12 }}>
              Composio request ID: <code className="tool">{open.requestId}</code>
            </div>
          )}
          <label className="label">Arguments</label>
          <pre className="json">{JSON.stringify(open.args, null, 2)}</pre>
          <label className="label" style={{ marginTop: 14 }}>
            Result
          </label>
          <pre className="json">{open.result || "-"}</pre>
        </Modal>
      )}
    </div>
  );
}

// ================================================================ chat apps (Telegram + Slack)
interface SlackBridgeItem {
  id: string;
  kind: string;
  chatId: string;
  channel: string;
  enabled: number;
  status: string;
  error: string;
}

function telegramStatusMeta(status: TelegramBot["status"]): { cls: string; label: string } {
  if (status === "connected") return { cls: "done", label: "Connected" };
  if (status === "rejected") return { cls: "blocked", label: "Token rejected" };
  if (status === "unreachable") return { cls: "waiting", label: "Not reachable" };
  if (status === "connecting") return { cls: "working", label: "Connecting" };
  return { cls: "off", label: "Stopped" };
}

function TelegramBadge() {
  return (
    <span className="applogo" style={{ background: "#229ED9" }} aria-hidden="true">
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M21 5 2 12.5l7 2.2L19 7l-7.2 9.4V21l3.6-3.2L19 20z" />
      </svg>
    </span>
  );
}

export function ChatApps() {
  const { chats, agent, chat, isAdmin, isBuilder, fail, toast, go } = useStore();
  const [bots, setBots] = useState<TelegramBot[]>([]);
  const [slackList, setSlackList] = useState<SlackBridgeItem[]>([]);
  const [addingTg, setAddingTg] = useState(false);
  const [linkingBot, setLinkingBot] = useState<TelegramBot | null>(null);
  const [addingSlack, setAddingSlack] = useState(false);
  const [slackForm, setSlackForm] = useState({ chatId: "", channel: "", botToken: "", appToken: "" });
  const [busySlack, setBusySlack] = useState(false);

  const loadTelegram = useCallback(() => {
    api
      .get<{ bots: TelegramBot[] }>("/api/telegram/bots")
      .then((r) => setBots(r.bots))
      .catch(fail);
  }, [fail]);

  const loadSlack = useCallback(() => {
    if (!isAdmin) return Promise.resolve();
    return api
      .get<{ bridges: SlackBridgeItem[] }>("/api/bridges")
      .then((r) => setSlackList(r.bridges))
      .catch(fail);
  }, [fail, isAdmin]);

  useEffect(() => {
    loadTelegram();
    loadSlack();
  }, [loadTelegram, loadSlack]);

  const tgConnecting = bots.some((b) => b.status === "connecting");
  useEffect(() => {
    if (!tgConnecting) return;
    const t = window.setInterval(loadTelegram, 1500);
    return () => clearInterval(t);
  }, [tgConnecting, loadTelegram]);

  useBus((e) => {
    if (e.type === "telegram_link") loadTelegram();
  });

  const unlinkTg = async (link: TelegramLink) => {
    if (!confirm(`Unlink "${link.telegramTitle}"? Messages will stop flowing both ways.`)) return;
    try {
      await api.del(`/api/telegram/links/${link.id}`);
      toast("Unlinked");
      loadTelegram();
    } catch (e) {
      fail(e);
    }
  };

  const removeBot = async (b: TelegramBot) => {
    if (!confirm(`Remove ${b.name}${b.username ? ` (@${b.username})` : ""}? All linked chats will stop syncing.`)) return;
    try {
      await api.del(`/api/telegram/bots/${b.id}`);
      toast("Bot removed");
      loadTelegram();
    } catch (e) {
      fail(e);
    }
  };

  const addSlack = async () => {
    setBusySlack(true);
    try {
      const r = await api.post("/api/bridges", slackForm);
      if (r.started) toast("Bridge is running");
      else toast(`Saved, but it didn't start: ${r.error}`, true);
      setAddingSlack(false);
      setSlackForm({ chatId: "", channel: "", botToken: "", appToken: "" });
      loadSlack();
    } catch (e) {
      fail(e);
    } finally {
      setBusySlack(false);
    }
  };

  const removeSlack = async (b: SlackBridgeItem) => {
    if (!confirm(`Remove Slack bridge for ${b.channel}?`)) return;
    try {
      await api.del(`/api/bridges/${b.id}`);
      toast("Bridge removed");
      loadSlack();
    } catch (e) {
      fail(e);
    }
  };

  return (
    <div className="page wide">
      <h2 className="h2">Chat apps</h2>
      <p className="muted" style={{ marginTop: 4 }}>
        Talk to your agents and chats from Telegram or Slack. Tokens stay encrypted in the vault.
      </p>

      <div className="row" style={{ marginTop: 22 }}>
        <div className="sect" style={{ margin: 0 }}>
          Telegram
        </div>
        {isBuilder && (
          <button className="btn primary sm" style={{ marginLeft: "auto" }} disabled={bots.length >= 3} onClick={() => setAddingTg(true)}>
            <Icon n="plus" size="sm" />
            Add bot
          </button>
        )}
      </div>

      <div className="col" style={{ gap: 12, marginTop: 10 }}>
        {bots.length === 0 && (
          <div className="chatapp-card">
            <Empty icon="chat">No Telegram bots yet. Add a BotFather token to link chats.</Empty>
          </div>
        )}
        {bots.map((b) => {
          const st = telegramStatusMeta(b.status);
          return (
            <div key={b.id} className="chatapp-card">
              <div className="chatapp-head">
                <TelegramBadge />
                <div className="grow" style={{ minWidth: 0 }}>
                  <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                    <b style={{ fontWeight: 600 }}>{b.name}</b>
                    {b.username && <span className="small muted">@{b.username}</span>}
                    <span className={`status ${st.cls}`}>{st.label}</span>
                  </div>
                  {b.error && <div className="err-msg" style={{ marginTop: 4 }}>{b.error}</div>}
                </div>
                {isBuilder && (
                  <div className="row chatapp-actions" style={{ gap: 6 }}>
                    <button className="btn sm" disabled={b.linkCount >= 20} onClick={() => setLinkingBot(b)}>
                      <Icon n="link" size="sm" />
                      Link a chat
                    </button>
                    <button className="btn sm ghost danger" onClick={() => removeBot(b)}>
                      Remove bot
                    </button>
                  </div>
                )}
              </div>

              <div className="chatapp-links">
                {b.links.length === 0 ? (
                  <div className="chatapp-link-empty small muted">No linked chats yet. Click Link a chat to get a one-time code.</div>
                ) : (
                  b.links.map((l) => {
                    const c = chat(l.chatId);
                    return (
                      <div key={l.id} className="chatapp-link-row">
                        <div className="grow" style={{ minWidth: 0 }}>
                          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                            <span className="linkish" onClick={() => go(`/chats/${l.chatId}`)}>
                              {c ? chatTitle(c, agent) : "Chat"}
                            </span>
                            <Icon n="handoff" size="sm" className="muted" />
                            <b style={{ fontWeight: 500 }}>{l.telegramTitle}</b>
                            <span className="tag-agent">{l.telegramType === "private" ? "Direct" : "Group"}</span>
                          </div>
                        </div>
                        {isBuilder && (
                          <button className="btn sm ghost" onClick={() => unlinkTg(l)}>
                            Unlink
                          </button>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div className="row" style={{ marginTop: 28 }}>
        <div className="sect" style={{ margin: 0 }}>
          Slack
        </div>
        {isAdmin && (
          <button className="btn sm" style={{ marginLeft: "auto" }} onClick={() => setAddingSlack(true)}>
            <Icon n="plus" size="sm" />
            Add a bridge
          </button>
        )}
      </div>
      <div className="chatapp-card" style={{ marginTop: 10 }}>
        {!isAdmin ? (
          <div className="small muted">Only admins can view or manage Slack bridges.</div>
        ) : slackList.length === 0 ? (
          <Empty icon="link">No Slack bridges yet. Mirror a chat and a Slack channel over Socket Mode.</Empty>
        ) : (
          <div className="col" style={{ gap: 8 }}>
            {slackList.map((b) => {
              const c = chat(b.chatId);
              return (
                <div key={b.id} className="chatapp-link-row">
                  <AppLogo app="http" preset="slack" size={40} label="Slack" />
                  <div className="grow" style={{ minWidth: 0 }}>
                    <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                      <span>{c ? chatTitle(c, agent) : "A chat"}</span>
                      <Icon n="handoff" size="sm" className="muted" />
                      <code>{b.channel}</code>
                    </div>
                    {b.error && <div className="err-msg">{b.error}</div>}
                  </div>
                  <span className={`status ${b.status === "running" || b.status === "connected" ? "done" : b.status === "error" ? "blocked" : "sleeping"}`}>
                    {b.status === "connected" ? "Connected" : b.status}
                  </span>
                  <button className="btn sm ghost danger" aria-label="Remove Slack bridge" onClick={() => removeSlack(b)}>
                    Remove
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {addingTg && (
        <AddTelegramBotModal
          onClose={() => setAddingTg(false)}
          onAdded={() => {
            setAddingTg(false);
            loadTelegram();
          }}
        />
      )}

      {linkingBot && (
        <TelegramLinkModal
          bot={linkingBot}
          onClose={() => {
            setLinkingBot(null);
            loadTelegram();
          }}
        />
      )}

      {addingSlack && (
        <Modal
          title="Add a Slack bridge"
          onClose={() => setAddingSlack(false)}
          icon={<AppLogo app="http" preset="slack" label="Slack" />}
          footer={
            <>
              <button className="btn ghost" style={{ marginLeft: "auto" }} onClick={() => setAddingSlack(false)}>
                Cancel
              </button>
              <button className="btn primary" disabled={busySlack || !slackForm.chatId || !slackForm.channel || !slackForm.botToken || !slackForm.appToken} onClick={addSlack}>
                Connect
              </button>
            </>
          }
        >
          <div className="form">
            <div>
              <label className="label">Chat</label>
              <select className="input sm" value={slackForm.chatId} onChange={(e) => setSlackForm({ ...slackForm, chatId: e.target.value })}>
                <option value="">Pick a chat</option>
                {chats
                  .filter((c) => c.kind !== "agents")
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {chatTitle(c, agent)}
                    </option>
                  ))}
              </select>
            </div>
            <div>
              <label className="label">Slack channel ID</label>
              <input className="input sm mono" value={slackForm.channel} onChange={(e) => setSlackForm({ ...slackForm, channel: e.target.value })} placeholder="C0123456789" />
            </div>
            <div>
              <label className="label">Bot token</label>
              <input className="input sm mono" type="password" value={slackForm.botToken} onChange={(e) => setSlackForm({ ...slackForm, botToken: e.target.value })} placeholder="xoxb-..." autoComplete="off" />
            </div>
            <div>
              <label className="label">App token</label>
              <input className="input sm mono" type="password" value={slackForm.appToken} onChange={(e) => setSlackForm({ ...slackForm, appToken: e.target.value })} placeholder="xapp-..." autoComplete="off" />
              <div className="hint">Both tokens go into the vault.</div>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

function AddTelegramBotModal({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }) {
  const { toast } = useStore();
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const submit = async () => {
    if (!token.trim() || busy) return;
    setBusy(true);
    setErr("");
    try {
      const r = await api.post<{ bot: TelegramBot }>("/api/telegram/bots", { token: token.trim() });
      toast(`Connected ${r.bot.name}`);
      onAdded();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Add a Telegram bot"
      sub="Connect a bot from BotFather"
      icon={<TelegramBadge />}
      onClose={onClose}
      width={540}
      footer={
        <>
          <span className="small muted grow row" style={{ gap: 8 }}>
            <Icon n="lock" size="sm" />
            The token stays in the vault.
          </span>
          <button className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || !token.trim()} onClick={submit}>
            {busy ? "Checking..." : "Connect bot"}
          </button>
        </>
      }
    >
      <div className="form">
        <div className="howto">
          <b>How to get a bot token</b>
          <ol className="howto-steps">
            <li>Open @BotFather in Telegram and send /newbot.</li>
            <li>Choose a display name and a username ending in bot.</li>
            <li>Copy the HTTP API token BotFather replies with and paste it below.</li>
          </ol>
        </div>
        <div>
          <label className="label" htmlFor="tg-token">
            Bot token
          </label>
          <input
            id="tg-token"
            className="input sm mono"
            type="password"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="123456789:AAH..."
            autoComplete="off"
            autoFocus
            onKeyDown={(e) => e.key === "Enter" && token.trim() && !busy && submit()}
          />
          <div className="hint">Uses long polling. No public URL or webhook needed.</div>
        </div>
        {err && <div className="err-msg">{err}</div>}
      </div>
    </Modal>
  );
}

function TelegramLinkModal({ bot, onClose }: { bot: TelegramBot; onClose: () => void }) {
  const { chats, agent, fail, toast } = useStore();
  const selectableChats = useMemo(() => chats.filter((c) => c.kind !== "agents"), [chats]);
  const [chatId, setChatId] = useState(selectableChats[0]?.id ?? "");
  const [codeInfo, setCodeInfo] = useState<{ code: string; command: string; expiresAt: number; botUsername: string } | null>(null);
  const [linkedInfo, setLinkedInfo] = useState<TelegramLink | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  const createCode = async (targetChatId = chatId) => {
    if (!targetChatId || busy) return;
    setBusy(true);
    setLinkedInfo(null);
    setCopied(false);
    try {
      const r = await api.post<{ code: string; command: string; expiresAt: number; botUsername: string }>(`/api/telegram/bots/${bot.id}/link-code`, { chatId: targetChatId });
      setCodeInfo(r);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  // Live confirmation via WebSocket and fallback polling while waiting for /link.
  useBus((e) => {
    if (e.type === "telegram_link" && codeInfo && e.code === codeInfo.code && e.link) {
      setLinkedInfo(e.link);
      toast(`Linked to ${e.link.telegramTitle}`);
    }
  });

  useEffect(() => {
    if (!codeInfo || linkedInfo) return;
    const t = window.setInterval(() => {
      api
        .get<{ used: boolean; bridgeId: string }>(`/api/telegram/link-codes/${encodeURIComponent(codeInfo.code)}`)
        .then((r) => {
          if (r.used) {
            setLinkedInfo({
              id: r.bridgeId,
              botId: bot.id,
              chatId,
              telegramChatId: "",
              telegramTitle: "Telegram chat",
              telegramType: "group",
              enabled: true,
              createdAt: Date.now(),
            });
          }
        })
        .catch(() => {});
    }, 2000);
    return () => clearInterval(t);
  }, [codeInfo, linkedInfo, bot.id, chatId]);

  const copyCommand = async () => {
    if (!codeInfo) return;
    try {
      await navigator.clipboard.writeText(codeInfo.command);
      setCopied(true);
      toast("Copied");
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast("Select the line and copy it", true);
    }
  };

  return (
    <Modal
      title="Link a chat"
      sub={bot.username ? `Connect a Telegram chat using @${bot.username}` : `Connect a Telegram chat using ${bot.name}`}
      icon={<TelegramBadge />}
      onClose={onClose}
      width={520}
      footer={
        <>
          <button className="btn ghost" style={{ marginLeft: "auto" }} onClick={onClose}>
            {linkedInfo ? "Done" : "Close"}
          </button>
          {!codeInfo && (
            <button className="btn primary" disabled={busy || !chatId} onClick={() => createCode()}>
              {busy ? "Creating..." : "Create link code"}
            </button>
          )}
        </>
      }
    >
      <div className="form">
        <div>
          <label className="label" htmlFor="tg-link-chat">
            CircleChat chat
          </label>
          <select
            id="tg-link-chat"
            className="input sm"
            value={chatId}
            disabled={!!codeInfo && !linkedInfo}
            onChange={(e) => {
              setChatId(e.target.value);
              setCodeInfo(null);
              setLinkedInfo(null);
            }}
          >
            <option value="">Pick a chat</option>
            {selectableChats.map((c) => (
              <option key={c.id} value={c.id}>
                {chatTitle(c, agent)}
              </option>
            ))}
          </select>
        </div>

        {codeInfo && (
          <div className="tg-code-box">
            <div className="row" style={{ justifyContent: "space-between", gap: 8 }}>
              <span className="small muted">One-time code</span>
              {linkedInfo ? (
                <span className="status done">
                  <Icon n="check" size="sm" />
                  Linked
                </span>
              ) : (
                <span className="status working">Waiting for Telegram</span>
              )}
            </div>
            <div className="tg-code-val mono">{codeInfo.code}</div>
            <div className="small muted">
              Send this message in a private chat with {bot.username ? `@${bot.username}` : bot.name}, or in a group you added the bot to:
            </div>
            <div className="copy-row">
              <input className="input sm mono" readOnly value={codeInfo.command} aria-label="Telegram link command" onFocus={(e) => e.currentTarget.select()} />
              <button type="button" className="btn primary sm" onClick={copyCommand}>
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
            {linkedInfo ? (
              <div className="ok-msg">
                Linked to <b>{linkedInfo.telegramTitle}</b>. Messages now flow both ways.
              </div>
            ) : (
              <div className="small muted">This code expires in 15 minutes and can only be used once.</div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
