// SPDX-License-Identifier: AGPL-3.0-only
// Living pages: directory, in-place Notion-style editor with lazy-loaded Tiptap bundle,
// optional plain Markdown editor toggle, autosave with offline retry and three-way merge,
// version history with line diff, comments panel with @mentions, and public share dialog.
import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as RKE,
} from "react";
import {
  ApiError,
  api,
  type Agent,
  type Page,
  type PageComment,
  type PageScope,
  type PageSummary,
  type PageVersion,
  type PageVersionSummary,
} from "../api.ts";
import { useBus, usePhone, useStore } from "../store.tsx";
import { diffLines } from "../ui/diff.ts";
import { Lightbox, type LightboxImage } from "../ui/Lightbox.tsx";
import { Markdown, extractLocalMdImages } from "../ui/Markdown.tsx";
import { isMarkdownSemanticallyEqual, threeWayMergePage } from "../ui/pageMerge.ts";
import type { PageBlockEditorHandle } from "../ui/PageBlockEditor.tsx";
import { AgentAv, Empty, Filters, Icon, Modal, Seg, UserAv, ago, dayLabel } from "../ui/ui.tsx";
import { MentionPopover, chatTitle, detectMentionQuery, filterMentionAgents, mentionAria, type MentionQuery } from "./Chats.tsx";

const LazyPageBlockEditor = lazy(() =>
  import("../ui/PageBlockEditor.tsx").then((m) => ({ default: m.PageBlockEditor })),
);

const PAGE_EMOJI_CHOICES = [
  "📊", "📈", "📋", "📝", "🚀", "🎯", "💡", "🛠️",
  "📅", "🧭", "📌", "📣", "💬", "🔍", "⚙️", "🔒",
  "✅", "⚡", "🔥", "🎉", "⭐", "💎", "📦", "🗂️",
  "📚", "🧪", "🎨", "🌐", "💻", "📱", "🧠", "🤝",
  "👥", "🏢", "💰", "🧾", "🗺️", "🏁", "🔔", "🌱",
];

const NEW_PAGE_ICON_CHOICES = ["", ...PAGE_EMOJI_CHOICES.slice(0, 11)];

const INSERT_TEMPLATES: { id: string; label: string; snippet: string }[] = [
  {
    id: "heading",
    label: "Heading",
    snippet: "\n## Section title\n\nWrite details here.\n",
  },
  {
    id: "table",
    label: "Table",
    snippet: "\n| Item | Owner | Status |\n| --- | --- | --- |\n| First item | Wren | Ready |\n| Second item | Milo | In progress |\n",
  },
  {
    id: "chart",
    label: "Chart",
    snippet:
      '\n```chart\n{\n  "type": "bar",\n  "title": "Weekly revenue",\n  "x": ["Mon", "Tue", "Wed", "Thu", "Fri"],\n  "series": [{ "name": "Revenue", "data": [1240, 1580, 1490, 1920, 2340] }],\n  "unit": "$"\n}\n```\n',
  },
  {
    id: "diagram",
    label: "Diagram",
    snippet: "\n```mermaid\nflowchart LR\n  A[Draft] --> B[Review]\n  B --> C[Publish]\n```\n",
  },
  {
    id: "callout",
    label: "Callout",
    snippet: "\n```callout\ninfo Key takeaway for the team.\n```\n",
  },
];

function updatedPhrase(ts: number): string {
  if (!ts) return "Updated recently";
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return "Updated just now";
  return `Updated ${ago(ts)}`;
}

function formatVersionTime(ts: number): string {
  return new Date(ts).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

type SaveState = "idle" | "saving" | "saved" | "offline";

// ================================================================ main entry
export function PagesScreen({
  pageId,
  mode,
  commentsOpen,
  shareOpen,
}: {
  pageId?: string;
  mode?: "view" | "edit" | "history";
  commentsOpen?: boolean;
  shareOpen?: boolean;
}) {
  if (!pageId) return <PagesListScreen />;
  return <PageDetailScreen key={pageId} pageId={pageId} initialMode={mode ?? "view"} initialComments={!!commentsOpen} initialShare={!!shareOpen} />;
}

// ================================================================ pages list
function PagesListScreen() {
  const { chats, agent, go, fail } = useStore();
  const [pages, setPages] = useState<PageSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<"active" | "archived">("active");
  const [creating, setCreating] = useState(false);

  const load = useCallback(() => {
    const params = new URLSearchParams();
    if (q.trim()) params.set("q", q.trim());
    if (filter === "archived") params.set("archived", "1");
    api
      .get<{ pages: PageSummary[] }>(`/api/pages?${params.toString()}`)
      .then((r) => setPages(r.pages))
      .catch(fail)
      .finally(() => setLoading(false));
  }, [q, filter, fail]);

  useEffect(() => {
    const t = setTimeout(load, q ? 180 : 0);
    return () => clearTimeout(t);
  }, [load, q]);

  useBus((e) => {
    if (e.type === "page") load();
  });

  const chatLabel = (p: PageSummary) => {
    if (p.scope === "workspace") return "Everyone";
    const ch = p.chatId ? chats.find((c) => c.id === p.chatId) : undefined;
    return ch ? chatTitle(ch, agent) : p.chatName || "Chat";
  };

  return (
    <div className="main solo">
      <div className="convo pane pg-list-pane">
        <div className="pg-list-wrap">
          <div className="row pg-list-head">
            <h2 className="h2">Pages</h2>
            <button type="button" className="btn primary sm" style={{ marginLeft: "auto" }} onClick={() => setCreating(true)}>
              <Icon n="plus" size="sm" />
              New page
            </button>
          </div>

          <div className="pg-list-controls">
            <div className="search pg-search">
              <Icon n="search" size="sm" />
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search pages" aria-label="Search pages" />
              {q && (
                <button type="button" className="pg-clear-btn" aria-label="Clear search" onClick={() => setQ("")}>
                  <Icon n="x" size="sm" />
                </button>
              )}
            </div>
            <Filters
              value={filter}
              onChange={setFilter}
              style={{ padding: 0 }}
              options={[
                ["active", "Active"],
                ["archived", "Archived"],
              ]}
            />
          </div>

          {!loading && pages.length === 0 ? (
            <div className="pg-empty-wrap">
              <Empty icon="doc">
                {q.trim() ? (
                  "No matching pages."
                ) : filter === "archived" ? (
                  "No archived pages."
                ) : (
                  <>
                    <div>Ask an agent to make a page, or start one yourself.</div>
                    <button type="button" className="btn primary sm" style={{ marginTop: 12 }} onClick={() => setCreating(true)}>
                      <Icon n="plus" size="sm" />
                      New page
                    </button>
                  </>
                )}
              </Empty>
            </div>
          ) : (
            <div className="pg-cards">
              {pages.map((p) => (
                <button key={p.id} type="button" className="pg-row" onClick={() => go(`/pages/${p.id}`)}>
                  <span className="pg-row-ic" aria-hidden="true">
                    {p.icon ? <span className="pg-emoji">{p.icon}</span> : <Icon n="doc" />}
                  </span>
                  <span className="pg-row-mid">
                    <span className="pg-row-title-line">
                      <b className="pg-row-title">{p.title}</b>
                      {p.shared && <span className="pg-pill shared">Shared</span>}
                      {p.archivedAt && <span className="pg-pill off">Archived</span>}
                    </span>
                    <span className="pg-row-meta">
                      <span>
                        {updatedPhrase(p.updatedAt)} by {p.updatedByName}
                      </span>
                      <span className="pg-pill chat">{chatLabel(p)}</span>
                    </span>
                  </span>
                  <Icon n="right" size="sm" className="muted pg-row-arrow" />
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
      {creating && (
        <NewPageModal
          onClose={() => setCreating(false)}
          onCreated={(p) => {
            setCreating(false);
            go(`/pages/${p.id}?edit=1`);
          }}
        />
      )}
    </div>
  );
}

function NewPageModal({ onClose, onCreated }: { onClose: () => void; onCreated: (p: Page) => void }) {
  const { chats, agent, fail } = useStore();
  const [title, setTitle] = useState("");
  const [icon, setIcon] = useState("");
  const [scope, setScope] = useState<PageScope>("workspace");
  const [chatId, setChatId] = useState(() => chats[0]?.id ?? "");
  const [busy, setBusy] = useState(false);

  const create = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!title.trim() || busy) return;
    setBusy(true);
    try {
      const r = await api.post<{ page: Page }>("/api/pages", {
        title: title.trim(),
        icon,
        scope: scope === "chat" && chatId ? "chat" : "workspace",
        chatId: scope === "chat" && chatId ? chatId : undefined,
        body: "",
      });
      onCreated(r.page);
    } catch (err) {
      fail(err);
      setBusy(false);
    }
  };

  return (
    <Modal
      title="New page"
      sub="Write together with tables, charts, diagrams and callouts."
      onClose={onClose}
      width={480}
      footer={
        <>
          <button type="button" className="btn ghost" style={{ marginLeft: "auto" }} onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={busy || !title.trim()} onClick={() => create()}>
            Create page
          </button>
        </>
      }
    >
      <form className="form" onSubmit={create}>
        <div>
          <label className="label" htmlFor="pg-new-title">
            Title
          </label>
          <input
            id="pg-new-title"
            className="input sm"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Weekly sales dashboard"
            maxLength={200}
            autoFocus
          />
        </div>
        <div>
          <span className="label">Icon</span>
          <div className="pg-icon-picks">
            {NEW_PAGE_ICON_CHOICES.map((ic) => (
              <button
                key={ic || "none"}
                type="button"
                className={"pg-icon-opt" + (icon === ic ? " on" : "")}
                aria-label={ic ? `Icon ${ic}` : "No icon"}
                aria-pressed={icon === ic}
                onClick={() => setIcon(ic)}
              >
                {ic || <Icon n="doc" size="sm" />}
              </button>
            ))}
          </div>
        </div>
        <div>
          <span className="label">Who can see this page</span>
          <Seg
            full
            value={scope}
            options={[
              ["workspace", "Everyone in workspace"],
              ["chat", "One chat"],
            ]}
            onChange={(v) => setScope(v)}
          />
          {scope === "chat" && (
            <select
              className="input sm"
              style={{ marginTop: 10 }}
              value={chatId}
              onChange={(e) => setChatId(e.target.value)}
              aria-label="Chat"
            >
              {chats.map((ch) => (
                <option key={ch.id} value={ch.id}>
                  {chatTitle(ch, agent)}
                </option>
              ))}
            </select>
          )}
        </div>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

// ================================================================ emoji picker popover
function PageEmojiPicker({
  icon,
  onPick,
  onClose,
}: {
  icon: string;
  onPick: (ic: string) => void;
  onClose: () => void;
}) {
  return (
    <div className="pg-dropdown pg-emoji-pop" role="menu" aria-label="Choose page icon">
      <div className="pg-emoji-grid">
        {PAGE_EMOJI_CHOICES.map((ic) => (
          <button
            key={ic}
            type="button"
            role="menuitem"
            className={"pg-icon-opt" + (icon === ic ? " on" : "")}
            aria-label={`Icon ${ic}`}
            onClick={() => {
              onPick(ic);
              onClose();
            }}
          >
            {ic}
          </button>
        ))}
      </div>
      {icon && (
        <button
          type="button"
          role="menuitem"
          className="btn sm ghost pg-emoji-remove"
          onClick={() => {
            onPick("");
            onClose();
          }}
        >
          Remove icon
        </button>
      )}
    </div>
  );
}

// ================================================================ page detail (in-place view/edit + history)
function PageDetailScreen({
  pageId,
  initialMode,
  initialComments,
  initialShare,
}: {
  pageId: string;
  initialMode: "view" | "edit" | "history";
  initialComments: boolean;
  initialShare: boolean;
}) {
  const { chats, agent, me, isBuilder, isAdmin, go, fail, toast } = useStore();
  const phone = usePhone();
  const [page, setPage] = useState<Page | null>(null);
  const [comments, setComments] = useState<PageComment[]>([]);
  const [publicEnabled, setPublicEnabled] = useState(true);
  const [err, setErr] = useState("");
  const [mode, setMode] = useState<"view" | "edit" | "history">(initialMode);
  const [markdownMode, setMarkdownMode] = useState(false);
  const [commentsOpen, setCommentsOpen] = useState(initialComments);
  const [shareOpen, setShareOpen] = useState(initialShare);
  const [menuOpen, setMenuOpen] = useState(false);
  const [iconOpen, setIconOpen] = useState(false);
  const [lightbox, setLightbox] = useState<{ images: LightboxImage[]; index: number } | null>(null);
  const [busy, setBusy] = useState(false);

  // In-place editing state
  const [draftTitle, setDraftTitle] = useState("");
  const [draftIcon, setDraftIcon] = useState("");
  const [draftBody, setDraftBody] = useState("");
  const [draftScope, setDraftScope] = useState<PageScope>("workspace");
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [conflict, setConflict] = useState<Page | null>(null);

  const editorRef = useRef<PageBlockEditorHandle>(null);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const autosaveTimer = useRef<number | undefined>(undefined);
  const retryTimer = useRef<number | undefined>(undefined);
  const savingRef = useRef(false);
  const queuedSaveRef = useRef(false);
  const inFlightPromiseRef = useRef<Promise<void> | null>(null);
  const baseVersionRef = useRef(1);
  const baseSnapshotRef = useRef<{ title: string; body: string }>({ title: "", body: "" });
  const lastSavedRef = useRef<{ title: string; icon: string; body: string; scope: PageScope; updatedAt: number }>({
    title: "",
    icon: "",
    body: "",
    scope: "workspace",
    updatedAt: 0,
  });
  const draftRef = useRef<{ title: string; icon: string; body: string; scope: PageScope }>({
    title: "",
    icon: "",
    body: "",
    scope: "workspace",
  });
  draftRef.current = { title: draftTitle, icon: draftIcon, body: draftBody, scope: draftScope };

  const modeRef = useRef(mode);
  modeRef.current = mode;
  const conflictRef = useRef<Page | null>(null);
  conflictRef.current = conflict;

  useEffect(() => {
    setMode(initialMode);
  }, [initialMode]);
  useEffect(() => {
    setCommentsOpen(initialComments);
  }, [initialComments]);
  useEffect(() => {
    setShareOpen(initialShare);
  }, [initialShare]);

  const syncFromServer = useCallback((p: Page) => {
    setPage(p);
    setDraftTitle(p.title);
    setDraftIcon(p.icon);
    setDraftBody(p.body);
    setDraftScope(p.scope);
    baseVersionRef.current = p.version;
    baseSnapshotRef.current = { title: p.title, body: p.body };
    lastSavedRef.current = {
      title: p.title,
      icon: p.icon,
      body: p.body,
      scope: p.scope,
      updatedAt: p.updatedAt,
    };
    setConflict(null);
    setSaveState("idle");
  }, []);

  const load = useCallback(() => {
    api
      .get<{ page: Page; comments: PageComment[]; publicPagesEnabled: boolean }>(`/api/pages/${pageId}`)
      .then((r) => {
        syncFromServer(r.page);
        setComments(r.comments);
        setPublicEnabled(r.publicPagesEnabled);
        setErr("");
      })
      .catch((e) => setErr((e as Error).message));
  }, [pageId, syncFromServer]);

  useEffect(() => {
    load();
  }, [load]);

  // If a page is archived, enforce read-only view even if ?edit=1 was navigated to.
  useEffect(() => {
    if (page?.archivedAt && mode === "edit") {
      setMode("view");
      setMarkdownMode(false);
    }
  }, [page?.archivedAt, mode]);

  // Auto-size title textarea in edit mode
  useLayoutEffect(() => {
    const el = titleRef.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${el.scrollHeight}px`;
  }, [draftTitle, mode, markdownMode]);

  // Close menus on outside click / Escape
  useEffect(() => {
    if (!menuOpen && !iconOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (!(e.target as HTMLElement | null)?.closest(".pg-menu-wrap")) {
        setMenuOpen(false);
        setIconOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenuOpen(false);
        setIconOpen(false);
      }
    };
    document.addEventListener("mousedown", onDoc);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      window.removeEventListener("keydown", onKey);
    };
  }, [menuOpen, iconOpen]);

  // Determine whether draft has real semantic changes (not just editor reformatting)
  const computeDirty = useCallback(
    (override?: Partial<{ title: string; icon: string; body: string; scope: PageScope }>) => {
      const d = { ...draftRef.current, ...override };
      const saved = lastSavedRef.current;
      const baseline = editorRef.current?.getBaselineMarkdown();
      const bodyDiffersFromSaved = !isMarkdownSemanticallyEqual(d.body, saved.body);
      const bodyDiffersFromBaseline = baseline !== undefined ? !isMarkdownSemanticallyEqual(d.body, baseline) : true;
      const bodyChanged = override?.body !== undefined ? true : bodyDiffersFromSaved && bodyDiffersFromBaseline;
      const titleChanged = d.title.trim() !== saved.title;
      const iconChanged = d.icon !== saved.icon;
      const scopeChanged = d.scope !== saved.scope;
      return {
        any: bodyChanged || titleChanged || iconChanged || scopeChanged,
        bodyChanged,
        title: d.title.trim(),
        icon: d.icon,
        body: bodyChanged ? d.body : saved.body,
        scope: d.scope,
      };
    },
    [],
  );

  const performSave = useCallback(
    async (opts?: { overrideVersion?: number; overrideDraft?: Partial<{ title: string; icon: string; body: string; scope: PageScope }> }) => {
      if (!page || page.archivedAt) return;
      // Do not run background autosave/blur save while a conflict banner is awaiting the user's choice.
      if (conflictRef.current && opts?.overrideVersion === undefined) return;
      clearTimeout(autosaveTimer.current);
      clearTimeout(retryTimer.current);
      if (savingRef.current) {
        if (opts?.overrideVersion !== undefined) {
          if (inFlightPromiseRef.current) await inFlightPromiseRef.current;
          // Fall through and run the explicit conflict resolution save after the in-flight save finishes.
        } else {
          queuedSaveRef.current = true;
          if (inFlightPromiseRef.current) await inFlightPromiseRef.current;
          return;
        }
      }
      const diff = computeDirty(opts?.overrideDraft);
      if (!diff.title) return;
      if (!diff.any && opts?.overrideVersion === undefined) {
        return;
      }
      const run = (async () => {
        savingRef.current = true;
        setSaveState("saving");
        try {
          const r = await api.patch<{ page: Page }>(`/api/pages/${page.id}`, {
            title: diff.title,
            icon: diff.icon,
            body: diff.body,
            scope: page.chatId ? diff.scope : undefined,
            baseVersion: opts?.overrideVersion ?? baseVersionRef.current,
          });
          setPage(r.page);
          baseVersionRef.current = r.page.version;
          baseSnapshotRef.current = { title: r.page.title, body: r.page.body };
          lastSavedRef.current = {
            title: r.page.title,
            icon: r.page.icon,
            body: r.page.body,
            scope: r.page.scope,
            updatedAt: r.page.updatedAt,
          };
          setConflict(null);
          setSaveState("saved");
        } catch (e) {
          if (e instanceof ApiError && e.status === 409 && e.data?.current) {
            setConflict(e.data.current as Page);
            setSaveState("idle");
          } else if (e instanceof ApiError && e.status >= 400 && e.status < 500) {
            fail(e);
            setSaveState("idle");
          } else {
            // Offline or transient network error: show status and retry automatically
            setSaveState("offline");
            retryTimer.current = window.setTimeout(() => {
              void performSave();
            }, 5000);
          }
        } finally {
          savingRef.current = false;
          inFlightPromiseRef.current = null;
        }
      })();
      inFlightPromiseRef.current = run;
      await run;
      if (queuedSaveRef.current) {
        queuedSaveRef.current = false;
        await performSave();
      }
    },
    [page, computeDirty, fail],
  );

  const scheduleAutosave = useCallback(() => {
    if (conflict) return;
    clearTimeout(autosaveTimer.current);
    autosaveTimer.current = window.setTimeout(() => {
      void performSave();
    }, 1500);
  }, [conflict, performSave]);

  // Retry immediately when browser comes back online
  useEffect(() => {
    if (saveState !== "offline") return;
    const onOnline = () => void performSave();
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [saveState, performSave]);

  // Cleanup timers on unmount
  useEffect(() => {
    return () => {
      clearTimeout(autosaveTimer.current);
      clearTimeout(retryTimer.current);
    };
  }, []);

  // Cmd/Ctrl+S saves immediately while in-place editing
  useEffect(() => {
    if (mode !== "edit" || markdownMode) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        const dirty = computeDirty();
        if (dirty.any) {
          void performSave();
        } else {
          setSaveState("saved");
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mode, markdownMode, computeDirty, performSave]);

  // Warn before unload if offline or unsaved changes remain
  useEffect(() => {
    if (mode !== "edit" || markdownMode) return;
    const onUnload = (e: BeforeUnloadEvent) => {
      if (saveState === "offline" || saveState === "saving" || computeDirty().any) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [mode, markdownMode, saveState, computeDirty]);

  // Live WebSocket updates: refresh live in view mode; show conflict bar without overwriting in edit mode
  useBus((e) => {
    if (e.type === "page") {
      if (e.deleted && e.pageId === pageId) {
        toast("This page was deleted");
        go("/pages", true);
        return;
      }
      if (e.page?.id === pageId) {
        if (modeRef.current !== "edit") {
          load();
        } else {
          // Ignore echoes of our own saves
          const isOwnLatest =
            e.page.version === baseVersionRef.current && e.page.updatedAt <= lastSavedRef.current.updatedAt;
          if (!isOwnLatest) {
            api
              .get<{ page: Page }>(`/api/pages/${pageId}`)
              .then((r) => {
                const remote = r.page;
                if (
                  remote.version === baseVersionRef.current &&
                  remote.updatedAt <= lastSavedRef.current.updatedAt
                ) {
                  return;
                }
                const sameContent =
                  remote.title === lastSavedRef.current.title &&
                  isMarkdownSemanticallyEqual(remote.body, lastSavedRef.current.body);
                if (sameContent && !computeDirty().any) {
                  // Metadata-only update while untouched: sync quietly
                  syncFromServer(remote);
                } else {
                  clearTimeout(autosaveTimer.current);
                  setConflict(remote);
                }
              })
              .catch(() => {});
          }
        }
      }
    }
    if (e.type === "page_comment" && e.pageId === pageId) {
      if (e.deleted && e.commentId) {
        setComments((l) => l.filter((x) => x.id !== e.commentId));
      } else if (e.comment) {
        const cm = e.comment;
        setComments((l) => (l.some((x) => x.id === cm.id) ? l.map((x) => (x.id === cm.id ? cm : x)) : [...l, cm]));
      }
    }
  });

  const mdImages = useMemo(() => (page?.body ? extractLocalMdImages(page.body) : []), [page?.body]);
  const openMdImage = useCallback(
    (img: LightboxImage) => {
      const idx = mdImages.findIndex((x) => x.src === img.src);
      setLightbox({ images: idx >= 0 ? mdImages : [img], index: idx >= 0 ? idx : 0 });
    },
    [mdImages],
  );

  // Three-way merge availability when a conflict is active
  const mergeCandidate = useMemo(() => {
    if (!conflict) return null;
    const res = threeWayMergePage(
      baseSnapshotRef.current,
      { title: draftTitle, body: draftBody },
      { title: conflict.title, body: conflict.body },
    );
    return res.ok ? res : null;
  }, [conflict, draftTitle, draftBody]);

  if (err) {
    return (
      <div className="main solo">
        <div className="big-empty">
          <Empty icon="alert">
            <div>{err}</div>
            <button type="button" className="btn sm" style={{ marginTop: 12 }} onClick={() => go("/pages")}>
              Back to pages
            </button>
          </Empty>
        </div>
      </div>
    );
  }

  if (!page) {
    return (
      <div className="main solo">
        <div className="convo pane" style={{ background: "var(--surface)" }} />
      </div>
    );
  }

  const readOnly = !!page.archivedAt;
  const isEditing = mode === "edit" && !readOnly;
  const canShare = isBuilder || (page.createdByType === "user" && page.createdById === me.id);
  const canDelete = isAdmin || (page.createdByType === "user" && page.createdById === me.id);
  const linkedChat = page.chatId ? chats.find((c) => c.id === page.chatId) : undefined;
  const scopeLabel = page.scope === "workspace" ? "Everyone in workspace" : linkedChat ? chatTitle(linkedChat, agent) : page.chatName || "Chat";

  const enterEdit = () => {
    if (readOnly) return;
    setDraftTitle(page.title);
    setDraftIcon(page.icon);
    setDraftBody(page.body);
    setDraftScope(page.scope);
    baseVersionRef.current = page.version;
    baseSnapshotRef.current = { title: page.title, body: page.body };
    lastSavedRef.current = {
      title: page.title,
      icon: page.icon,
      body: page.body,
      scope: page.scope,
      updatedAt: page.updatedAt,
    };
    setConflict(null);
    setSaveState("idle");
    setMode("edit");
    go(`/pages/${page.id}?edit=1`, true);
  };

  const finishEdit = async () => {
    if (computeDirty().any && !conflict) {
      await performSave();
    }
    setMode("view");
    setMarkdownMode(false);
    go(`/pages/${page.id}`, true);
  };

  const handleMergeBoth = async () => {
    if (!conflict || !mergeCandidate) return;
    const { title: nextTitle, body: nextBody } = mergeCandidate;
    setDraftTitle(nextTitle);
    setDraftBody(nextBody);
    draftRef.current = { ...draftRef.current, title: nextTitle, body: nextBody };
    editorRef.current?.setMarkdown(nextBody);
    baseVersionRef.current = conflict.version;
    baseSnapshotRef.current = { title: conflict.title, body: conflict.body };
    setConflict(null);
    await performSave({ overrideVersion: conflict.version, overrideDraft: { title: nextTitle, body: nextBody } });
    toast("Merged both changes");
  };

  const handleTakeTheirs = () => {
    if (!conflict) return;
    syncFromServer(conflict);
    editorRef.current?.setMarkdown(conflict.body);
    toast("Loaded the latest version");
  };

  const handleKeepMine = async () => {
    if (!conflict) return;
    await performSave({ overrideVersion: conflict.version });
    toast("Kept your version");
  };

  const toggleArchive = async () => {
    setMenuOpen(false);
    setBusy(true);
    try {
      const r = await api.patch<{ page: Page }>(`/api/pages/${page.id}`, { archived: !page.archivedAt });
      syncFromServer(r.page);
      if (r.page.archivedAt) {
        setMode("view");
        setMarkdownMode(false);
        go(`/pages/${page.id}`, true);
      }
      toast(r.page.archivedAt ? "Page archived" : "Page restored from archive");
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setMenuOpen(false);
    if (!confirm(`Delete "${page.title}"? This removes the page, its history and its comments.`)) return;
    setBusy(true);
    try {
      await api.del(`/api/pages/${page.id}`);
      toast("Page deleted");
      go("/pages", true);
    } catch (e) {
      fail(e);
      setBusy(false);
    }
  };

  const switchToMarkdownMode = async () => {
    setMenuOpen(false);
    if (isEditing && computeDirty().any && !conflict) {
      await performSave();
    }
    if (!isEditing) {
      enterEdit();
    }
    setMarkdownMode(true);
  };

  const handleIconPick = (ic: string) => {
    setDraftIcon(ic);
    if (isEditing) {
      draftRef.current = { ...draftRef.current, icon: ic };
      scheduleAutosave();
    } else if (!readOnly) {
      void api
        .patch<{ page: Page }>(`/api/pages/${page.id}`, { icon: ic })
        .then((r) => syncFromServer(r.page))
        .catch(fail);
    }
  };

  const handleScopeChange = (nextScope: PageScope) => {
    setDraftScope(nextScope);
    draftRef.current = { ...draftRef.current, scope: nextScope };
    if (isEditing) {
      scheduleAutosave();
    } else if (!readOnly) {
      void api
        .patch<{ page: Page }>(`/api/pages/${page.id}`, { scope: nextScope })
        .then((r) => syncFromServer(r.page))
        .catch(fail);
    }
  };

  if (mode === "history") {
    return (
      <PageHistoryView
        page={page}
        onRestored={(updated) => {
          syncFromServer(updated);
          setMode("view");
          go(`/pages/${page.id}`, true);
          toast("Version restored");
        }}
        onClose={() => {
          setMode("view");
          go(`/pages/${page.id}`, true);
        }}
      />
    );
  }

  // Plain Markdown split-pane editor (toggled from the page menu)
  if (isEditing && markdownMode) {
    return (
      <MarkdownPageEditor
        page={{ ...page, title: draftTitle || page.title, icon: draftIcon, body: draftBody, scope: draftScope }}
        baseSnapshot={baseSnapshotRef.current}
        onSaved={(updated) => {
          syncFromServer(updated);
          setMarkdownMode(false);
          setMode("view");
          go(`/pages/${page.id}`, true);
        }}
        onSwitchRich={(current) => {
          setDraftTitle(current.title);
          setDraftIcon(current.icon);
          setDraftBody(current.body);
          setDraftScope(current.scope);
          setMarkdownMode(false);
        }}
        onCancel={() => {
          setMarkdownMode(false);
          setMode("view");
          go(`/pages/${page.id}`, true);
        }}
      />
    );
  }

  const saveLabel =
    saveState === "saving"
      ? "Saving"
      : saveState === "saved"
        ? "Saved"
        : saveState === "offline"
          ? "Offline, will retry"
          : "";

  return (
    <div className={"main solo" + (commentsOpen ? " pg-with-comments" : "")}>
      <div className="convo pane pg-view-pane">
        <div className="pg-toolbar">
          <div className="pg-toolbar-left">
            {!phone && (
              <button type="button" className="btn sm ghost" onClick={() => go("/pages")}>
                <Icon n="left" size="sm" />
                Pages
              </button>
            )}
            {page.chatId && linkedChat ? (
              <button type="button" className="pg-pill chat click" onClick={() => go(`/chats/${page.chatId}`)}>
                {scopeLabel}
              </button>
            ) : (
              <span className="pg-pill chat">{scopeLabel}</span>
            )}
            {page.shared && <span className="pg-pill shared">Shared</span>}
            {page.archivedAt && <span className="pg-pill off">Archived</span>}
            {isEditing && saveLabel && (
              <span className={"pg-save-state " + saveState} role="status" aria-live="polite">
                {saveLabel}
              </span>
            )}
          </div>
          <div className="pg-toolbar-actions">
            {!readOnly &&
              (isEditing ? (
                <button type="button" className="btn sm primary" onClick={() => void finishEdit()}>
                  <Icon n="check" size="sm" />
                  Done
                </button>
              ) : (
                <button type="button" className="btn sm primary" onClick={enterEdit}>
                  <Icon n="edit" size="sm" />
                  Edit
                </button>
              ))}
            {canShare && (
              <button type="button" className="btn sm soft" onClick={() => setShareOpen(true)}>
                <Icon n="share" size="sm" />
                Share
              </button>
            )}
            <button
              type="button"
              className="btn sm soft"
              onClick={async () => {
                if (isEditing && computeDirty().any && !conflict) await performSave();
                setMode("history");
                go(`/pages/${page.id}?history=1`, true);
              }}
            >
              <Icon n="clock" size="sm" />
              History
            </button>
            <button type="button" className="btn sm soft" onClick={() => window.print()}>
              <Icon n="print" size="sm" />
              Print
            </button>
            <button
              type="button"
              className={"btn sm " + (commentsOpen ? "accent" : "soft")}
              aria-pressed={commentsOpen}
              onClick={() => setCommentsOpen((v) => !v)}
            >
              <Icon n="chat" size="sm" />
              Comments
            </button>
            {readOnly ? (
              <button type="button" className="btn sm soft" disabled={busy} onClick={toggleArchive}>
                <Icon n="archive" size="sm" />
                Unarchive
              </button>
            ) : (
              <div className="pg-menu-wrap">
                <button
                  type="button"
                  className="btn sm icon soft"
                  aria-label="Page options"
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  onClick={() => {
                    setMenuOpen((v) => !v);
                    setIconOpen(false);
                  }}
                >
                  <Icon n="more" size="sm" />
                </button>
                {menuOpen && (
                  <div className="pg-dropdown pg-dropdown-right" role="menu" aria-label="Page options">
                    <button type="button" role="menuitem" className="row-menu-item" onClick={() => void switchToMarkdownMode()}>
                      <Icon n="terminal" size="sm" />
                      Markdown
                    </button>
                    {page.chatId && (
                      <button
                        type="button"
                        role="menuitem"
                        className="row-menu-item"
                        onClick={() => {
                          setMenuOpen(false);
                          handleScopeChange(draftScope === "chat" ? "workspace" : "chat");
                        }}
                      >
                        <Icon n="users" size="sm" />
                        {draftScope === "chat" ? "Visible to everyone" : "Limit to chat"}
                      </button>
                    )}
                    <button type="button" role="menuitem" className="row-menu-item" disabled={busy} onClick={toggleArchive}>
                      <Icon n="archive" size="sm" />
                      Archive
                    </button>
                    {canDelete && (
                      <button type="button" role="menuitem" className="row-menu-item danger" disabled={busy} onClick={remove}>
                        <Icon n="trash" size="sm" />
                        Delete page
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {conflict && isEditing && (
          <div className="pg-conflict" role="alert">
            <Icon n="alert" size="sm" />
            <span className="grow">
              <b>{conflict.updatedByName}</b> changed this page while you were editing.
            </span>
            <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
              {mergeCandidate && (
                <button type="button" className="btn sm primary" onClick={() => void handleMergeBoth()}>
                  Merge both
                </button>
              )}
              <button type="button" className="btn sm soft" onClick={handleTakeTheirs}>
                Take theirs
              </button>
              <button type="button" className={"btn sm " + (mergeCandidate ? "soft" : "primary")} onClick={() => void handleKeepMine()}>
                Keep mine
              </button>
            </div>
          </div>
        )}

        <div className={"pg-doc-scroll" + (isEditing && phone ? " has-phone-tb" : "")}>
          <article className={"pg-article" + (isEditing ? " is-editing" : "")}>
            <div className="pg-doc-head">
              <div className="pg-doc-icon-row">
                {readOnly ? (
                  page.icon ? (
                    <span className="pg-doc-icon" aria-hidden="true">
                      {page.icon}
                    </span>
                  ) : null
                ) : (
                  <div className="pg-menu-wrap">
                    <button
                      type="button"
                      className={"pg-doc-icon-btn" + (draftIcon ? "" : " empty")}
                      aria-label={draftIcon ? "Change page icon" : "Add icon"}
                      aria-haspopup="menu"
                      aria-expanded={iconOpen}
                      onClick={() => {
                        setIconOpen((v) => !v);
                        setMenuOpen(false);
                      }}
                    >
                      {draftIcon ? (
                        <span className="pg-doc-icon">{draftIcon}</span>
                      ) : (
                        <span className="pg-add-icon-pill">
                          <Icon n="plus" size="sm" />
                          Add icon
                        </span>
                      )}
                    </button>
                    {iconOpen && (
                      <PageEmojiPicker icon={draftIcon} onPick={handleIconPick} onClose={() => setIconOpen(false)} />
                    )}
                  </div>
                )}
              </div>

              {isEditing ? (
                <textarea
                  ref={titleRef}
                  rows={1}
                  className="pg-doc-title-input"
                  value={draftTitle}
                  maxLength={200}
                  placeholder="Untitled page"
                  aria-label="Page title"
                  onChange={(e) => {
                    const v = e.target.value.replace(/\n/g, "");
                    setDraftTitle(v);
                    draftRef.current = { ...draftRef.current, title: v };
                    scheduleAutosave();
                  }}
                  onBlur={() => void performSave()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      editorRef.current?.focusStart();
                    }
                  }}
                />
              ) : (
                <h1
                  className={"pg-doc-title" + (!readOnly ? " click" : "")}
                  onClick={() => {
                    if (!readOnly) enterEdit();
                  }}
                >
                  {page.title}
                </h1>
              )}

              <div className="pg-doc-meta">
                <span>
                  {updatedPhrase(page.updatedAt)} by {page.updatedByName}
                </span>
                <span> · </span>
                <span>{scopeLabel}</span>
              </div>
            </div>

            {isEditing ? (
              <div className="pg-doc-body pg-doc-body-edit">
                <Suspense fallback={<div className="small muted" style={{ padding: "12px 0" }}>Loading editor...</div>}>
                  <LazyPageBlockEditor
                    ref={editorRef}
                    initialMarkdown={draftBody}
                    phone={phone}
                    onChange={(nextMd) => {
                      setDraftBody(nextMd);
                      draftRef.current = { ...draftRef.current, body: nextMd };
                      scheduleAutosave();
                    }}
                    onBlurSave={() => void performSave()}
                  />
                </Suspense>
              </div>
            ) : (
              <div
                className={"pg-doc-body" + (!readOnly ? " pg-doc-clickable" : "")}
                onClick={(e) => {
                  if (readOnly) return;
                  const t = e.target as HTMLElement | null;
                  if (t?.closest("a, button, summary, details, input, .chart-hit, .mermaid-toggle")) return;
                  if (window.getSelection()?.toString()) return;
                  enterEdit();
                }}
              >
                {page.body.trim() ? (
                  <Markdown text={page.body} onOpenImage={openMdImage} />
                ) : (
                  <p className="muted">{readOnly ? "This page is empty." : "Click to start writing, or type / for blocks."}</p>
                )}
              </div>
            )}
          </article>
        </div>
      </div>

      {commentsOpen && (
        <PageCommentsPanel
          page={page}
          comments={comments}
          onAdded={(cm) => setComments((l) => (l.some((x) => x.id === cm.id) ? l : [...l, cm]))}
          onUpdated={(cm) => setComments((l) => l.map((x) => (x.id === cm.id ? cm : x)))}
          onDeleted={(cid) => setComments((l) => l.filter((x) => x.id !== cid))}
          onClose={() => setCommentsOpen(false)}
        />
      )}

      {shareOpen && (
        <PageShareModal
          page={page}
          publicEnabled={publicEnabled}
          onUpdated={(updated) => setPage(updated)}
          onClose={() => setShareOpen(false)}
        />
      )}

      {lightbox && (
        <Lightbox
          images={lightbox.images}
          index={lightbox.index}
          onClose={() => setLightbox(null)}
          onChange={(index) => setLightbox((cur) => (cur ? { ...cur, index } : null))}
        />
      )}
    </div>
  );
}

// ================================================================ plain Markdown editor (toggleable from page menu)
function MarkdownPageEditor({
  page,
  baseSnapshot,
  onSaved,
  onSwitchRich,
  onCancel,
}: {
  page: Page;
  baseSnapshot: { title: string; body: string };
  onSaved: (p: Page) => void;
  onSwitchRich: (cur: { title: string; icon: string; body: string; scope: PageScope }) => void;
  onCancel: () => void;
}) {
  const { fail, toast } = useStore();
  const phone = usePhone();
  const [title, setTitle] = useState(page.title);
  const [icon, setIcon] = useState(page.icon);
  const [body, setBody] = useState(page.body);
  const [scope, setScope] = useState<PageScope>(page.scope);
  const [note, setNote] = useState("");
  const [baseVersion, setBaseVersion] = useState(page.version);
  const [tab, setTab] = useState<"write" | "preview">("write");
  const [insertOpen, setInsertOpen] = useState(false);
  const [iconOpen, setIconOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState<Page | null>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);

  const dirty = title !== page.title || body !== page.body || icon !== page.icon || scope !== page.scope;

  const mergeCandidate = useMemo(() => {
    if (!conflict) return null;
    const res = threeWayMergePage(baseSnapshot, { title, body }, { title: conflict.title, body: conflict.body });
    return res.ok ? res : null;
  }, [conflict, baseSnapshot, title, body]);

  useEffect(() => {
    if (!dirty) return;
    const onUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [dirty]);

  useEffect(() => {
    if (!insertOpen && !iconOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (!(e.target as HTMLElement | null)?.closest(".pg-menu-wrap")) {
        setInsertOpen(false);
        setIconOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setInsertOpen(false);
        setIconOpen(false);
      }
    };
    document.addEventListener("mousedown", onDoc);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      window.removeEventListener("keydown", onKey);
    };
  }, [insertOpen, iconOpen]);

  const doSave = useCallback(
    async (overrideVersion?: number, override?: { title?: string; body?: string }) => {
      const nextTitle = (override?.title ?? title).trim();
      const nextBody = override?.body ?? body;
      if (saving || !nextTitle) return;
      if (!dirty && overrideVersion === undefined && !note.trim()) {
        onSaved(page);
        return;
      }
      setSaving(true);
      try {
        const r = await api.patch<{ page: Page }>(`/api/pages/${page.id}`, {
          title: nextTitle,
          icon,
          body: nextBody,
          scope: page.chatId ? scope : undefined,
          baseVersion: overrideVersion ?? baseVersion,
          note: note.trim() || undefined,
        });
        setConflict(null);
        toast("Saved");
        onSaved(r.page);
      } catch (e) {
        if (e instanceof ApiError && e.status === 409 && e.data?.current) {
          setConflict(e.data.current as Page);
        } else {
          fail(e);
        }
      } finally {
        setSaving(false);
      }
    },
    [saving, title, icon, body, scope, page, baseVersion, note, dirty, toast, onSaved, fail],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void doSave();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [doSave]);

  const handleCancel = () => {
    if (dirty && !confirm("Discard your unsaved changes?")) return;
    onCancel();
  };

  const insertSnippet = (snippet: string) => {
    setInsertOpen(false);
    const el = taRef.current;
    if (!el) {
      setBody((b) => b + snippet);
      return;
    }
    const start = el.selectionStart ?? body.length;
    const end = el.selectionEnd ?? body.length;
    const next = body.slice(0, start) + snippet + body.slice(end);
    setBody(next);
    requestAnimationFrame(() => {
      el.focus();
      const pos = start + snippet.length;
      el.setSelectionRange(pos, pos);
    });
  };

  const takeTheirs = () => {
    if (!conflict) return;
    setTitle(conflict.title);
    setIcon(conflict.icon);
    setBody(conflict.body);
    setScope(conflict.scope);
    setBaseVersion(conflict.version);
    setConflict(null);
    toast("Loaded the latest version");
  };

  return (
    <div className="main solo">
      <div className="convo pg-editor-shell">
        <div className="pg-edit-bar">
          <div className="pg-edit-title-group">
            <div className="pg-menu-wrap">
              <button
                type="button"
                className="btn sm soft pg-icon-trigger"
                aria-label="Choose page icon"
                aria-expanded={iconOpen}
                onClick={() => {
                  setIconOpen((v) => !v);
                  setInsertOpen(false);
                }}
              >
                {icon || <Icon n="doc" size="sm" />}
              </button>
              {iconOpen && <PageEmojiPicker icon={icon} onPick={setIcon} onClose={() => setIconOpen(false)} />}
            </div>
            <input
              className="input sm pg-edit-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Page title"
              aria-label="Page title"
              maxLength={200}
            />
          </div>

          <div className="pg-edit-actions">
            <button
              type="button"
              className="btn sm soft"
              onClick={() => onSwitchRich({ title, icon, body, scope })}
            >
              <Icon n="edit" size="sm" />
              Rich editor
            </button>

            <div className="pg-menu-wrap">
              <button
                type="button"
                className="btn sm soft"
                aria-haspopup="menu"
                aria-expanded={insertOpen}
                onClick={() => {
                  setInsertOpen((v) => !v);
                  setIconOpen(false);
                }}
              >
                <Icon n="plus" size="sm" />
                Insert
                <Icon n="down" size="sm" />
              </button>
              {insertOpen && (
                <div className="pg-dropdown" role="menu" aria-label="Insert block">
                  {INSERT_TEMPLATES.map((tpl) => (
                    <button key={tpl.id} type="button" role="menuitem" className="row-menu-item" onClick={() => insertSnippet(tpl.snippet)}>
                      {tpl.label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {page.chatId && (
              <select
                className="input sm pg-scope-select"
                value={scope}
                onChange={(e) => setScope(e.target.value as PageScope)}
                aria-label="Page visibility"
              >
                <option value="chat">Chat members</option>
                <option value="workspace">Everyone</option>
              </select>
            )}

            <input
              className="input sm pg-note-input"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Change note (optional)"
              aria-label="Change note"
              maxLength={200}
            />

            <button type="button" className="btn sm ghost" disabled={saving} onClick={handleCancel}>
              Cancel
            </button>
            <button type="button" className="btn sm primary" disabled={saving || !title.trim()} onClick={() => void doSave()}>
              {saving ? "Saving..." : "Save"}
            </button>
          </div>
        </div>

        {conflict && (
          <div className="pg-conflict" role="alert">
            <Icon n="alert" size="sm" />
            <span className="grow">
              <b>{conflict.updatedByName}</b> changed this page while you were editing.
            </span>
            <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
              {mergeCandidate && (
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={saving}
                  onClick={() => {
                    setTitle(mergeCandidate.title);
                    setBody(mergeCandidate.body);
                    void doSave(conflict.version, mergeCandidate);
                  }}
                >
                  Merge both
                </button>
              )}
              <button type="button" className="btn sm soft" onClick={takeTheirs}>
                Take theirs
              </button>
              <button type="button" className={"btn sm " + (mergeCandidate ? "soft" : "primary")} disabled={saving} onClick={() => void doSave(conflict.version)}>
                Keep mine
              </button>
            </div>
          </div>
        )}

        {phone && (
          <div className="pg-phone-tabs">
            <Seg
              full
              value={tab}
              options={[
                ["write", "Write"],
                ["preview", "Preview"],
              ]}
              onChange={setTab}
            />
          </div>
        )}

        <div className={"pg-split" + (phone ? " phone" : "")}>
          {(!phone || tab === "write") && (
            <div className="pg-write-col">
              <textarea
                ref={taRef}
                className="pg-textarea"
                value={body}
                onChange={(e) => setBody(e.target.value)}
                placeholder="Write in Markdown. Use Insert for charts, tables, diagrams and callouts."
                aria-label="Page content"
              />
            </div>
          )}
          {(!phone || tab === "preview") && (
            <div className="pg-preview-col">
              <div className="pg-preview-inner">
                <div className="pg-doc-head">
                  {icon && (
                    <span className="pg-doc-icon" aria-hidden="true">
                      {icon}
                    </span>
                  )}
                  <h1 className="pg-doc-title">{title || "Untitled page"}</h1>
                </div>
                <div className="pg-doc-body">
                  {body.trim() ? <Markdown text={body} /> : <p className="muted">Preview updates as you type.</p>}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ================================================================ history view
function PageHistoryView({ page, onRestored, onClose }: { page: Page; onRestored: (p: Page) => void; onClose: () => void }) {
  const { fail } = useStore();
  const phone = usePhone();
  const [versions, setVersions] = useState<PageVersionSummary[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [selectedN, setSelectedN] = useState<number | null>(null);
  const [loaded, setLoaded] = useState<Record<number, PageVersion>>({});
  const [loadingVer, setLoadingVer] = useState(false);
  const [viewMode, setViewMode] = useState<"diff" | "preview">("diff");
  const [confirming, setConfirming] = useState(false);
  const [restoring, setRestoring] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    setLoadingList(true);
    api
      .get<{ versions: PageVersionSummary[] }>(`/api/pages/${page.id}/versions`)
      .then((r) => {
        setVersions(r.versions);
        if (!phone) {
          const pick = r.versions.find((v) => v.n !== page.version) ?? r.versions[0];
          if (pick) setSelectedN(pick.n);
        }
      })
      .catch(fail)
      .finally(() => setLoadingList(false));
  }, [page.id, page.version, phone, fail]);

  useEffect(() => {
    if (selectedN === null || loaded[selectedN]) return;
    let active = true;
    setLoadingVer(true);
    api
      .get<{ version: PageVersion }>(`/api/pages/${page.id}/versions/${selectedN}`)
      .then((r) => {
        if (active) setLoaded((m) => ({ ...m, [selectedN]: r.version }));
      })
      .catch(fail)
      .finally(() => {
        if (active) setLoadingVer(false);
      });
    return () => {
      active = false;
    };
  }, [page.id, selectedN, loaded, fail]);

  const activeSummary = versions.find((v) => v.n === selectedN);
  const activeVersion = selectedN !== null ? loaded[selectedN] : undefined;
  const diff = useMemo(() => (activeVersion ? diffLines(page.body, activeVersion.body) : []), [page.body, activeVersion]);
  const sameAsCurrent = activeVersion ? activeVersion.body === page.body && activeVersion.title === page.title : false;

  const doRestore = async () => {
    if (selectedN === null || restoring) return;
    setRestoring(true);
    try {
      const r = await api.post<{ page: Page }>(`/api/pages/${page.id}/restore`, { n: selectedN });
      onRestored(r.page);
    } catch (e) {
      fail(e);
      setRestoring(false);
    }
  };

  const showList = !phone || selectedN === null;
  const showDetail = !phone || selectedN !== null;

  return (
    <div className="main solo">
      <div className="convo pg-history-shell">
        <div className="pg-toolbar">
          <div className="pg-toolbar-left">
            {!phone && (
              <button type="button" className="btn sm ghost" onClick={onClose}>
                <Icon n="left" size="sm" />
                Back to page
              </button>
            )}
            <b className="ellip">History: {page.title}</b>
          </div>
          <div className="pg-toolbar-actions">
            {showDetail && activeVersion && (
              <Seg
                value={viewMode}
                options={[
                  ["diff", "Diff"],
                  ["preview", "Preview"],
                ]}
                onChange={setViewMode}
              />
            )}
          </div>
        </div>

        <div className={"pg-hist-grid" + (phone ? " phone" : "")}>
          {showList && (
            <div className="pg-hist-list" role="listbox" aria-label="Page versions">
              {loadingList && <div className="small muted" style={{ padding: 12 }}>Loading versions...</div>}
              {!loadingList && versions.length === 0 && <div className="small muted" style={{ padding: 12 }}>No saved versions yet.</div>}
              {versions.map((v) => {
                const on = v.n === selectedN;
                const isCurrent = v.n === page.version;
                return (
                  <button
                    key={v.id}
                    type="button"
                    role="option"
                    aria-selected={on}
                    className={"hist-item" + (on ? " on" : "")}
                    onClick={() => {
                      setSelectedN(v.n);
                      setConfirming(false);
                    }}
                  >
                    <div className="row" style={{ gap: 6 }}>
                      <span className="hist-when">Version {v.n}</span>
                      {isCurrent && <span className="pg-pill shared">Current</span>}
                    </div>
                    <div className="small muted">
                      {v.authorName} · {formatVersionTime(v.ts)}
                    </div>
                    {v.note && <div className="pg-hist-note">{v.note}</div>}
                  </button>
                );
              })}
            </div>
          )}

          {showDetail && (
            <div className="pg-hist-detail">
              {phone && (
                <button
                  type="button"
                  className="btn sm ghost"
                  style={{ alignSelf: "flex-start" }}
                  onClick={() => {
                    setSelectedN(null);
                    setConfirming(false);
                  }}
                >
                  <Icon n="left" size="sm" />
                  All versions
                </button>
              )}

              {activeSummary && (
                <div className="hist-bar">
                  <div className="grow" style={{ minWidth: 0 }}>
                    <b>
                      Version {activeSummary.n}: {activeSummary.title}
                    </b>
                    <div className="small muted">
                      Saved by {activeSummary.authorName} · {formatVersionTime(activeSummary.ts)}
                      {activeSummary.note ? ` · ${activeSummary.note}` : ""}
                    </div>
                  </div>
                  {!confirming && (
                    <button
                      type="button"
                      className="btn primary sm"
                      disabled={loadingVer || !activeVersion || sameAsCurrent || restoring}
                      onClick={() => setConfirming(true)}
                    >
                      Restore this version
                    </button>
                  )}
                </div>
              )}

              {confirming && (
                <div className="hist-confirm" role="alert">
                  <div className="grow small">Restore version {selectedN}? The current page stays in version history.</div>
                  <div className="row" style={{ gap: 6 }}>
                    <button type="button" className="btn sm ghost" disabled={restoring} onClick={() => setConfirming(false)}>
                      Cancel
                    </button>
                    <button type="button" className="btn sm primary" autoFocus disabled={restoring} onClick={doRestore}>
                      Confirm restore
                    </button>
                  </div>
                </div>
              )}

              {loadingVer && !activeVersion && <div className="small muted" style={{ padding: 16 }}>Loading version...</div>}

              {activeVersion && viewMode === "diff" && (
                <>
                  <div className="diff-key">
                    <span className="small muted">Comparing current page against version {activeVersion.n}</span>
                    <span className="diff-key-tags">
                      <span className="diff-tag add">In v{activeVersion.n}</span>
                      <span className="diff-tag del">In current</span>
                    </span>
                  </div>
                  {sameAsCurrent ? (
                    <div className="diff-box">
                      <div className="small muted" style={{ padding: "12px 14px" }}>
                        This version matches the current page.
                      </div>
                    </div>
                  ) : (
                    <div className="diff-box" aria-label="Line-by-line comparison">
                      {activeVersion.title !== page.title && (
                        <>
                          <div className="diff-line diff-del">
                            <span className="diff-mark">-</span>
                            <span>Title: {page.title}</span>
                          </div>
                          <div className="diff-line diff-add">
                            <span className="diff-mark">+</span>
                            <span>Title: {activeVersion.title}</span>
                          </div>
                        </>
                      )}
                      {diff.map((d, idx) => (
                        <div key={idx} className={`diff-line diff-${d.type}`}>
                          <span className="diff-mark">{d.type === "add" ? "+" : d.type === "del" ? "-" : " "}</span>
                          <span>{d.text || " "}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}

              {activeVersion && viewMode === "preview" && (
                <div className="pg-hist-preview">
                  <h2 style={{ fontSize: 24, fontWeight: 700, marginBottom: 14 }}>{activeVersion.title}</h2>
                  <Markdown text={activeVersion.body} />
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ================================================================ comments side panel / phone sheet
function PageCommentsPanel({
  page,
  comments,
  onAdded,
  onUpdated,
  onDeleted,
  onClose,
}: {
  page: Page;
  comments: PageComment[];
  onAdded: (c: PageComment) => void;
  onUpdated: (c: PageComment) => void;
  onDeleted: (cid: string) => void;
  onClose: () => void;
}) {
  const { chats, agent, user, me, isAdmin, fail, toast } = useStore();
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [mention, setMention] = useState<MentionQuery | null>(null);
  const [sel, setSel] = useState(0);
  const taRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !mention) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, mention]);

  useLayoutEffect(() => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = Math.min(el.scrollHeight, 140) + "px";
  }, [text]);

  const chat = page.chatId ? chats.find((c) => c.id === page.chatId) : undefined;
  const chatAgents = useMemo(
    () => (chat?.members ?? []).filter((m) => m.type === "agent").map((m) => agent(m.id)).filter(Boolean) as Agent[],
    [chat?.members, agent],
  );
  const mentionMatches = useMemo(() => (mention ? filterMentionAgents(chatAgents, mention.q, false) : []), [chatAgents, mention]);

  const updateMention = (val: string, caret: number) => {
    if (!chatAgents.length) return setMention(null);
    const q = detectMentionQuery(val, caret);
    setMention(q);
    setSel(0);
  };

  const pickMention = (a: Agent | "all") => {
    if (!mention) return;
    const el = taRef.current;
    const caret = el?.selectionStart ?? text.length;
    const h = a === "all" ? "all" : a.handle;
    const before = text.slice(0, mention.start);
    const after = text.slice(caret);
    const next = `${before}@${h} ${after}`;
    setText(next);
    setMention(null);
    requestAnimationFrame(() => {
      if (!el) return;
      el.focus();
      const pos = before.length + h.length + 2;
      el.setSelectionRange(pos, pos);
    });
  };

  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    try {
      const r = await api.post<{ comment: PageComment }>(`/api/pages/${page.id}/comments`, { body });
      onAdded(r.comment);
      setText("");
      setMention(null);
    } catch (err) {
      fail(err);
    } finally {
      setSending(false);
    }
  };

  const toggleResolve = async (cm: PageComment) => {
    try {
      const r = await api.patch<{ comment: PageComment }>(`/api/pages/${page.id}/comments/${cm.id}`, { resolved: !cm.resolvedAt });
      onUpdated(r.comment);
    } catch (err) {
      fail(err);
    }
  };

  const removeComment = async (cm: PageComment) => {
    try {
      await api.del(`/api/pages/${page.id}/comments/${cm.id}`);
      onDeleted(cm.id);
      toast("Comment removed");
    } catch (err) {
      fail(err);
    }
  };

  const onKeyDown = (e: RKE<HTMLTextAreaElement>) => {
    if (mention && mentionMatches.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSel((i) => (i + 1) % mentionMatches.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSel((i) => (i - 1 + mentionMatches.length) % mentionMatches.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pickMention(mentionMatches[sel] ?? mentionMatches[0]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMention(null);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void send();
    }
  };

  return (
    <aside className="pg-comments-panel" aria-label="Comments">
      <div className="task-detail-head">
        <b className="grow">Comments</b>
        <button type="button" className="btn icon ghost sm" aria-label="Close comments" onClick={onClose}>
          <Icon n="x" size="sm" />
        </button>
      </div>

      <div className="pg-comments-body">
        {comments.length === 0 && (
          <div className="small muted" style={{ padding: "12px 4px" }}>
            {chatAgents.length > 0
              ? "No comments yet. Mention an agent with @name to ask for changes."
              : "No comments yet. Leave a note for the team below."}
          </div>
        )}
        {comments.map((cm) => {
          const canDel = isAdmin || (cm.authorType === "user" && cm.authorId === me.id);
          const resolved = !!cm.resolvedAt;
          return (
            <div key={cm.id} className={"pg-comment" + (resolved ? " resolved" : "")}>
              <div className="pg-comment-top">
                {cm.authorType === "agent" ? (
                  <AgentAv a={agent(cm.authorId)} size={28} dot={false} />
                ) : (
                  <UserAv u={user(cm.authorId)} size={28} />
                )}
                <div className="grow" style={{ minWidth: 0 }}>
                  <div className="task-comment-head">
                    <b>{cm.authorName}</b>
                    <span className="small muted">{dayLabel(cm.ts)}</span>
                    {resolved && <span className="pg-pill off">Resolved</span>}
                  </div>
                </div>
                {canDel && (
                  <button
                    type="button"
                    className="btn icon ghost sm task-comment-del"
                    aria-label="Delete comment"
                    title="Delete comment"
                    onClick={() => removeComment(cm)}
                  >
                    <Icon n="trash" size="sm" />
                  </button>
                )}
              </div>
              <div className="task-comment-body">
                <Markdown text={cm.body} />
              </div>
              <div className="pg-comment-foot">
                <button type="button" className="btn sm ghost pg-resolve-btn" onClick={() => toggleResolve(cm)}>
                  <Icon n={resolved ? "undo" : "check"} size="sm" />
                  {resolved ? "Reopen" : "Resolve"}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      <form className="task-comment-compose" onSubmit={send}>
        {mention && mentionMatches.length > 0 && (
          <MentionPopover agents={chatAgents} matches={mentionMatches} sel={sel} onPick={pickMention} className="task-mention-pop" />
        )}
        <div className="field">
          <textarea
            ref={taRef}
            rows={1}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              updateMention(e.target.value, e.target.selectionStart ?? e.target.value.length);
            }}
            onKeyDown={onKeyDown}
            placeholder={chatAgents.length ? "Add a comment or @mention" : "Add a comment"}
            aria-label="Add a comment"
            {...mentionAria(!!mention && mentionMatches.length > 0, sel)}
          />
          <button type="submit" className="round send" aria-label="Send comment" disabled={sending || !text.trim()}>
            <Icon n="send" size="sm" />
          </button>
        </div>
      </form>
    </aside>
  );
}

// ================================================================ share modal
function PageShareModal({
  page,
  publicEnabled,
  onUpdated,
  onClose,
}: {
  page: Page;
  publicEnabled: boolean;
  onUpdated: (p: Page) => void;
  onClose: () => void;
}) {
  const { fail, toast } = useStore();
  const [link, setLink] = useState("");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);

  const createLink = async () => {
    setBusy(true);
    try {
      const r = await api.post<{ url: string; page: Page }>(`/api/pages/${page.id}/share`);
      setLink(r.url);
      setCopied(false);
      onUpdated(r.page);
      toast(page.shared ? "New share link created" : "Share link created");
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const turnOff = async () => {
    setBusy(true);
    try {
      const r = await api.del<{ page: Page }>(`/api/pages/${page.id}/share`);
      setLink("");
      onUpdated(r.page);
      toast("Sharing turned off");
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (!link) return;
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
      title="Share page"
      sub={page.title}
      onClose={onClose}
      width={500}
      footer={
        <>
          {page.shared && (
            <button type="button" className="btn ghost danger" disabled={busy} onClick={turnOff}>
              Turn off sharing
            </button>
          )}
          <button type="button" className="btn primary" style={{ marginLeft: "auto" }} onClick={onClose}>
            Done
          </button>
        </>
      }
    >
      <div className="form">
        {!publicEnabled ? (
          <div className="callout callout-warn">
            <div className="callout-body">
              Public share links are turned off by an admin. Turn on Allow public share links in Server settings to share pages.
            </div>
          </div>
        ) : page.archivedAt ? (
          <div className="callout callout-info">
            <div className="callout-body">Unarchive this page before sharing a public link.</div>
          </div>
        ) : (
          <>
            <p className="small muted">
              Anyone with the link can read this page without signing in. Comments, authors and chat names are never shared.
            </p>
            {link ? (
              <div className="pg-share-box">
                <div className="key-once-banner">Copy this link now. For security, it is only shown once.</div>
                <div className="copy-row">
                  <input
                    className="input sm mono"
                    readOnly
                    value={link}
                    aria-label="Public share link"
                    onFocus={(e) => e.currentTarget.select()}
                  />
                  <button type="button" className="btn primary sm" onClick={copy}>
                    {copied ? "Copied" : "Copy"}
                  </button>
                </div>
                <div className="row" style={{ gap: 8 }}>
                  <a className="btn sm soft" href={link} target="_blank" rel="noopener noreferrer">
                    <Icon n="globe" size="sm" />
                    Open public view
                  </a>
                  <button type="button" className="btn sm ghost" disabled={busy} onClick={createLink}>
                    Replace link
                  </button>
                </div>
              </div>
            ) : page.shared ? (
              <div className="pg-share-box">
                <div className="row" style={{ gap: 8 }}>
                  <span className="status done">Link active</span>
                  <span className="small muted">
                    Created {page.shareCreatedAt ? ago(page.shareCreatedAt) : "earlier"}
                  </span>
                </div>
                <p className="small muted">
                  Need a fresh link? Making a new link ends the old one right away.
                </p>
                <div>
                  <button type="button" className="btn sm soft" disabled={busy} onClick={createLink}>
                    <Icon n="link" size="sm" />
                    Create a new link
                  </button>
                </div>
              </div>
            ) : (
              <div>
                <button type="button" className="btn primary" disabled={busy} onClick={createLink}>
                  <Icon n="link" size="sm" />
                  Create share link
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
