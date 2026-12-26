// SPDX-License-Identifier: AGPL-3.0-only
// Files library: Drive-style workspace for every file and image shared across chats you are in.
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as RME,
  type ReactNode,
} from "react";
import {
  api,
  type LibraryChatFacet,
  type LibraryFile,
  type LibraryFileSort,
  type LibraryFileType,
  type LibraryFilesResponse,
  type LibrarySender,
  type LibrarySortDir,
} from "../api.ts";
import { useBus, usePhone, useStore } from "../store.tsx";
import { PagePreview, isPageFile } from "../ui/PagePreview.tsx";
import { Lightbox, type LightboxImage } from "../ui/Lightbox.tsx";
import { AgentAv, Blob, Empty, Icon, PersonAv, formatBytes, hhmm, shortWhen } from "../ui/ui.tsx";
import { ChatAvatar, chatTitle } from "./Chats.tsx";

type ViewMode = "list" | "grid";
type ModifiedBucket = "" | "today" | "7d" | "30d" | "year";
type QuickView = "all" | "recent";
type OpenFilter = null | "type" | "people" | "chat" | "modified" | "sort";

const VIEW_STORAGE_KEY = "cc_files_view_v1";
const TEXT_PREVIEW_MAX_BYTES = 20 * 1024;

const TYPE_OPTIONS: { value: LibraryFileType; label: string; icon: string; tone: FileTone }[] = [
  { value: "image", label: "Images", icon: "image", tone: "image" },
  { value: "document", label: "Documents", icon: "doc", tone: "doc" },
  { value: "spreadsheet", label: "Spreadsheets", icon: "table", tone: "sheet" },
  { value: "pdf", label: "PDFs", icon: "file", tone: "pdf" },
  { value: "archive", label: "Archives", icon: "box", tone: "archive" },
  { value: "other", label: "Other", icon: "file", tone: "other" },
];

const MODIFIED_OPTIONS: { value: Exclude<ModifiedBucket, "">; label: string }[] = [
  { value: "today", label: "Today" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
  { value: "year", label: "This year" },
];

const TEXT_PREVIEW_EXTS = new Set(["txt", "md", "markdown", "csv", "tsv", "log", "json", "yaml", "yml", "xml"]);

type FileTone = "image" | "pdf" | "sheet" | "doc" | "archive" | "other";

interface FileTypeMeta {
  icon: string;
  short: string;
  label: string;
  tone: FileTone;
}

function fileExt(name: string): string {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  return dot > 0 ? lower.slice(dot + 1) : "";
}

function fileTypeMeta(f: LibraryFile): FileTypeMeta {
  const ext = fileExt(f.name);
  const bucket = f.fileType;
  if (bucket === "image" || f.kind === "image") {
    const tag = ext === "jpg" || ext === "jpeg" ? "JPG" : ext ? ext.slice(0, 4).toUpperCase() : "IMG";
    return { icon: "image", short: tag, label: `${tag} image`, tone: "image" };
  }
  if (bucket === "pdf" || f.mime === "application/pdf" || ext === "pdf") {
    return { icon: "file", short: "PDF", label: "PDF document", tone: "pdf" };
  }
  if (bucket === "spreadsheet" || f.mime === "text/csv" || ["csv", "tsv", "xls", "xlsx", "ods", "numbers"].includes(ext)) {
    const tag = ext ? ext.slice(0, 4).toUpperCase() : "CSV";
    return { icon: "table", short: tag, label: `${tag} spreadsheet`, tone: "sheet" };
  }
  if (bucket === "archive" || f.mime === "application/zip" || ["zip", "tar", "gz", "tgz", "7z", "rar", "bz2", "xz"].includes(ext)) {
    const tag = ext ? ext.slice(0, 4).toUpperCase() : "ZIP";
    return { icon: "box", short: tag, label: `${tag} archive`, tone: "archive" };
  }
  if (["md", "markdown"].includes(ext)) {
    return { icon: "doc", short: "MD", label: "Markdown document", tone: "doc" };
  }
  if (f.mime === "application/json" || ext === "json") {
    return { icon: "doc", short: "JSON", label: "JSON document", tone: "doc" };
  }
  if (
    bucket === "document" ||
    f.mime === "text/plain" ||
    ["txt", "log", "doc", "docx", "ppt", "pptx", "rtf", "odt", "odp", "xml", "yaml", "yml", "pages", "key"].includes(ext)
  ) {
    const tag = ext ? ext.slice(0, 4).toUpperCase() : "TXT";
    return { icon: "doc", short: tag, label: `${tag} document`, tone: "doc" };
  }
  const tag = ext ? ext.slice(0, 4).toUpperCase() : "FILE";
  return { icon: "file", short: tag, label: ext ? `${tag} file` : "File", tone: "other" };
}

function isTextPreviewable(f: LibraryFile): boolean {
  if (f.kind === "image" || f.fileType === "image") return false;
  if (f.mime === "text/plain" || f.mime === "text/csv" || f.mime === "application/json") return true;
  return TEXT_PREVIEW_EXTS.has(fileExt(f.name));
}

function sinceForModified(m: ModifiedBucket): number | undefined {
  if (!m) return undefined;
  const now = Date.now();
  if (m === "today") {
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }
  if (m === "7d") return now - 7 * 86400_000;
  if (m === "30d") return now - 30 * 86400_000;
  if (m === "year") return new Date(new Date(now).getFullYear(), 0, 1).getTime();
  return undefined;
}

function sentOnLabel(ts: number): string {
  if (!ts) return "";
  const d = new Date(ts);
  const datePart = d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  return `${datePart}, ${hhmm(ts)}`;
}

function loadSavedView(explicit: string): ViewMode {
  if (explicit === "grid" || explicit === "list") return explicit;
  try {
    const v = localStorage.getItem(VIEW_STORAGE_KEY);
    if (v === "grid" || v === "list") return v;
  } catch {}
  return "list";
}

function parseTypeProp(type: string, kind: string): "" | LibraryFileType {
  if (type === "image" || type === "document" || type === "spreadsheet" || type === "pdf" || type === "archive" || type === "other") {
    return type;
  }
  if (kind === "image" || kind === "document" || kind === "other") return kind;
  return "";
}

function parseModifiedProp(m: string): ModifiedBucket {
  return m === "today" || m === "7d" || m === "30d" || m === "year" ? m : "";
}

function parseSortProp(s: string): LibraryFileSort {
  return s === "name" || s === "size" || s === "modified" ? s : "modified";
}

function parseDirProp(d: string, sort: LibraryFileSort): LibrarySortDir {
  if (d === "asc" || d === "desc") return d;
  return sort === "name" ? "asc" : "desc";
}

function senderKey(s: Pick<LibrarySender, "type" | "id">): string {
  return `${s.type}:${s.id}`;
}

function clampPopoverPos(rect: DOMRect, menuWidth: number, menuHeight: number): CSSProperties {
  const pad = 12;
  const maxLeft = Math.max(pad, window.innerWidth - menuWidth - pad);
  const left = Math.max(pad, Math.min(rect.left, maxLeft));
  const fitsBelow = rect.bottom + 6 + menuHeight <= window.innerHeight - pad;
  const top = fitsBelow ? rect.bottom + 6 : Math.max(pad, rect.top - menuHeight - 6);
  return { top, left };
}

function SenderAvatar({ s, size = 20 }: { s: LibrarySender; size?: number }) {
  const { agent } = useStore();
  if (s.type === "agent") {
    const live = agent(s.id);
    return live ? (
      <AgentAv a={live} size={size} dot={false} />
    ) : (
      <Blob style={s.style || "classic"} colour={s.colour || "coral"} src={s.avatarUrl} size={size} dot={false} title={s.name} />
    );
  }
  return <PersonAv name={s.name} id={s.id} size={size} />;
}

function SenderLabel({ s, size = 20 }: { s: LibrarySender; size?: number }) {
  const { agent, me } = useStore();
  const label = s.type === "agent" ? (agent(s.id)?.name ?? s.name) : s.id === me.id ? "You" : s.name;
  return (
    <span className="files-sender">
      <SenderAvatar s={s} size={size} />
      <span className="ellip">{label}</span>
    </span>
  );
}

function FileTypeGlyph({ f, size = "sm" }: { f: LibraryFile; size?: "sm" | "md" | "lg" }) {
  const meta = fileTypeMeta(f);
  return (
    <span className={`files-glyph ${size} tone-${meta.tone}`} aria-hidden="true">
      <Icon n={meta.icon} size={size === "sm" ? "sm" : size === "lg" ? "lg" : undefined} />
      {size !== "sm" && <span className="files-glyph-ext">{meta.short}</span>}
    </span>
  );
}

function FileThumb({ f, variant = "card" }: { f: LibraryFile; variant?: "card" | "suggested" | "preview" }) {
  const meta = fileTypeMeta(f);
  if (f.kind === "image" || f.fileType === "image") {
    return (
      <div className={`files-thumb is-img ${variant}`}>
        <img src={`/api/files/${f.id}`} alt={f.name} loading="lazy" width={f.width} height={f.height} />
      </div>
    );
  }
  return (
    <div className={`files-thumb is-doc tone-${meta.tone} ${variant}`} aria-hidden="true">
      <span className="files-thumb-badge">
        <Icon n={meta.icon} size="lg" />
        <span className="files-thumb-ext">{meta.short}</span>
      </span>
    </div>
  );
}

/** Right-side details pane on desktop, bottom sheet on phone. */
function FilePreviewPane({
  file,
  phone,
  onClose,
  onOpenChat,
  onOpenLightbox,
}: {
  file: LibraryFile;
  phone: boolean;
  onClose: () => void;
  onOpenChat: (f: LibraryFile) => void;
  onOpenLightbox: (id: string) => void;
}) {
  const meta = fileTypeMeta(file);
  const canTextPreview = isTextPreviewable(file);
  const [textState, setTextState] = useState<{ status: "idle" | "loading" | "ready" | "binary" | "error"; text: string; truncated: boolean }>({
    status: "idle",
    text: "",
    truncated: false,
  });

  useEffect(() => {
    if (!canTextPreview) {
      setTextState({ status: "idle", text: "", truncated: false });
      return;
    }
    const ctrl = new AbortController();
    setTextState({ status: "loading", text: "", truncated: false });
    (async () => {
      try {
        const res = await fetch(`/api/files/${encodeURIComponent(file.id)}`, {
          credentials: "same-origin",
          signal: ctrl.signal,
        });
        if (!res.ok) throw new Error("fetch failed");
        let bytes: Uint8Array;
        let truncated = false;
        if (res.body && typeof res.body.getReader === "function") {
          const reader = res.body.getReader();
          const chunks: Uint8Array[] = [];
          let total = 0;
          try {
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              if (!value || value.length === 0) continue;
              const remaining = TEXT_PREVIEW_MAX_BYTES - total;
              if (value.length > remaining) {
                chunks.push(value.subarray(0, remaining));
                total += remaining;
                truncated = true;
                await reader.cancel();
                break;
              }
              chunks.push(value);
              total += value.length;
              if (total >= TEXT_PREVIEW_MAX_BYTES) {
                const probe = await reader.read();
                if (!probe.done) {
                  truncated = true;
                  await reader.cancel();
                }
                break;
              }
            }
          } finally {
            reader.releaseLock();
          }
          bytes = new Uint8Array(total);
          let off = 0;
          for (const ch of chunks) {
            bytes.set(ch, off);
            off += ch.length;
          }
        } else {
          const buf = new Uint8Array(await res.arrayBuffer());
          truncated = buf.length > TEXT_PREVIEW_MAX_BYTES;
          bytes = truncated ? buf.subarray(0, TEXT_PREVIEW_MAX_BYTES) : buf;
        }
        if (ctrl.signal.aborted) return;
        // Refuse to render binary content as text if NUL bytes appear.
        for (let i = 0; i < bytes.length; i++) {
          if (bytes[i] === 0) {
            setTextState({ status: "binary", text: "", truncated: false });
            return;
          }
        }
        const decoded = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
        setTextState({ status: "ready", text: decoded, truncated });
      } catch {
        if (!ctrl.signal.aborted) setTextState({ status: "error", text: "", truncated: false });
      }
    })();
    return () => ctrl.abort();
  }, [file.id, canTextPreview]);

  const isImg = file.kind === "image" || file.fileType === "image";
  const isPage = isPageFile(file);
  const [pageOpen, setPageOpen] = useState(false);
  const closePage = useCallback(() => setPageOpen(false), []);

  const body = (
    <aside className={"files-detail" + (phone ? " sheet" : "")} aria-label="File details">
      {phone && <div className="files-sheet-handle" aria-hidden="true" />}
      <div className="files-detail-head">
        <FileTypeGlyph f={file} size="sm" />
        <h3 className="files-detail-title" title={file.name}>
          {file.name}
        </h3>
        <button type="button" className="btn icon ghost sm files-detail-close" aria-label="Close details" onClick={onClose}>
          <Icon n="x" size="sm" />
        </button>
      </div>

      <div className="files-detail-scroll">
        <div className="files-detail-preview">
          {isImg ? (
            <button
              type="button"
              className="files-preview-img-btn"
              aria-label={`Open full preview of ${file.name}`}
              onDoubleClick={() => onOpenLightbox(file.id)}
              onClick={() => phone && onOpenLightbox(file.id)}
              title="Double click to view full size"
            >
              <img src={`/api/files/${file.id}`} alt={file.name} width={file.width} height={file.height} />
            </button>
          ) : canTextPreview && textState.status === "loading" ? (
            <div className="files-preview-loading small muted">Loading preview...</div>
          ) : canTextPreview && textState.status === "ready" ? (
            <div className="files-preview-text-wrap">
              <pre className="files-preview-pre">{textState.text || "(Empty file)"}</pre>
              {textState.truncated && <div className="files-preview-note small muted">Showing the first 20 KB.</div>}
            </div>
          ) : (
            <FileThumb f={file} variant="preview" />
          )}
        </div>

        {isPage && (
          <button type="button" className="btn primary sm" onClick={() => setPageOpen(true)}>
            <Icon n="globe" size="sm" />
            <span>Open page</span>
          </button>
        )}
        {pageOpen && <PagePreview file={file} onClose={closePage} />}
        <div className="files-detail-actions">
          <button type="button" className={`btn ${isPage ? "soft" : "primary"} sm grow`} onClick={() => onOpenChat(file)}>
            <Icon n="chat" size="sm" />
            <span>Open in chat</span>
          </button>
          <a className="btn soft sm grow" href={`/api/files/${file.id}?download=1`} download={file.name}>
            <Icon n="download" size="sm" />
            <span>Download</span>
          </a>
        </div>

        <div className="files-detail-sect">Details</div>
        <dl className="files-detail-meta">
          <div className="files-meta-row">
            <dt>Type</dt>
            <dd>{meta.label}</dd>
          </div>
          <div className="files-meta-row">
            <dt>Size</dt>
            <dd className="num">
              {formatBytes(file.size)}
              {isImg && file.width && file.height ? `, ${file.width} x ${file.height}` : ""}
            </dd>
          </div>
          <div className="files-meta-row">
            <dt>Sent by</dt>
            <dd>
              <SenderLabel s={file.sender} size={20} />
            </dd>
          </div>
          <div className="files-meta-row">
            <dt>Chat</dt>
            <dd className="ellip" title={file.chatName}>
              {file.chatName}
            </dd>
          </div>
          <div className="files-meta-row">
            <dt>Sent on</dt>
            <dd className="num">{sentOnLabel(file.ts)}</dd>
          </div>
        </dl>
      </div>
    </aside>
  );

  if (phone) {
    return (
      <div className="files-sheet-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
        {body}
      </div>
    );
  }
  return body;
}

export function FilesScreen({
  chatId: initialChat = "",
  kind: initialKind = "",
  type: initialType = "",
  from: initialFrom = "",
  sender: initialSender = "",
  modified: initialModified = "",
  sort: initialSort = "",
  dir: initialDir = "",
  view: initialView = "",
  q: initialQ = "",
}: {
  chatId?: string;
  kind?: string;
  type?: string;
  from?: string;
  sender?: string;
  modified?: string;
  sort?: string;
  dir?: string;
  view?: string;
  q?: string;
}) {
  const { chats, agent, me, go, fail, toast } = useStore();
  const phone = usePhone();

  const [chatFilter, setChatFilter] = useState(initialChat);
  const [typeFilter, setTypeFilter] = useState<"" | LibraryFileType>(() => parseTypeProp(initialType, initialKind));
  const [fromAgent, setFromAgent] = useState(initialFrom === "agent");
  const [senderFilter, setSenderFilter] = useState(initialSender);
  const [modifiedFilter, setModifiedFilter] = useState<ModifiedBucket>(() => parseModifiedProp(initialModified));
  const [quickView, setQuickView] = useState<QuickView>("all");
  const [sortBy, setSortBy] = useState<LibraryFileSort>(() => parseSortProp(initialSort));
  const [sortDir, setSortDir] = useState<LibrarySortDir>(() => parseDirProp(initialDir, parseSortProp(initialSort)));
  const [viewMode, setViewMode] = useState<ViewMode>(() => loadSavedView(initialView));
  const [q, setQ] = useState(initialQ);
  const [debouncedQ, setDebouncedQ] = useState(initialQ.trim());

  const [files, setFiles] = useState<LibraryFile[]>([]);
  const [suggested, setSuggested] = useState<LibraryFile[]>([]);
  const [facetChats, setFacetChats] = useState<LibraryChatFacet[]>([]);
  const [facetSenders, setFacetSenders] = useState<LibrarySender[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [paneOpen, setPaneOpen] = useState(false);
  const [lightbox, setLightbox] = useState<{ images: LightboxImage[]; index: number } | null>(null);

  const [openFilter, setOpenFilter] = useState<OpenFilter>(null);
  const [filterPos, setFilterPos] = useState<CSSProperties>({});
  const [rowMenu, setRowMenu] = useState<{ file: LibraryFile; pos: CSSProperties } | null>(null);

  const seqRef = useRef(0);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef<Map<string, HTMLElement>>(new Map());

  // Sync if user navigates via URL (for example from a chat's info panel).
  useEffect(() => {
    setChatFilter(initialChat);
    if (initialChat) setQuickView("all");
  }, [initialChat]);
  useEffect(() => {
    setTypeFilter(parseTypeProp(initialType, initialKind));
  }, [initialType, initialKind]);
  useEffect(() => {
    setFromAgent(initialFrom === "agent");
  }, [initialFrom]);
  useEffect(() => {
    setSenderFilter(initialSender);
  }, [initialSender]);
  useEffect(() => {
    setModifiedFilter(parseModifiedProp(initialModified));
  }, [initialModified]);
  useEffect(() => {
    const s = parseSortProp(initialSort);
    setSortBy(s);
    setSortDir(parseDirProp(initialDir, s));
  }, [initialSort, initialDir]);
  useEffect(() => {
    if (initialView === "grid" || initialView === "list") setViewMode(initialView);
  }, [initialView]);
  useEffect(() => {
    setQ(initialQ);
    setDebouncedQ(initialQ.trim());
  }, [initialQ]);

  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedQ(q.trim()), 180);
    return () => clearTimeout(t);
  }, [q]);

  const setView = useCallback((v: ViewMode) => {
    setViewMode(v);
    try {
      localStorage.setItem(VIEW_STORAGE_KEY, v);
    } catch {}
  }, []);

  // Keep the URL in sync with active filters and sort.
  useEffect(() => {
    const params = new URLSearchParams();
    if (chatFilter) params.set("chat", chatFilter);
    if (typeFilter) params.set("type", typeFilter);
    if (fromAgent) params.set("from", "agent");
    if (senderFilter) params.set("sender", senderFilter);
    if (modifiedFilter) params.set("modified", modifiedFilter);
    if (sortBy !== "modified" || sortDir !== "desc") {
      params.set("sort", sortBy);
      params.set("dir", sortDir);
    }
    if (debouncedQ) params.set("q", debouncedQ);
    const qs = params.toString();
    const target = qs ? `/files?${qs}` : "/files";
    if (location.pathname + location.search !== target) history.replaceState(null, "", target);
  }, [chatFilter, typeFilter, fromAgent, senderFilter, modifiedFilter, sortBy, sortDir, debouncedQ]);

  const buildQuery = useCallback(
    (cursor?: string) => {
      const params = new URLSearchParams();
      if (chatFilter) params.set("chat", chatFilter);
      if (typeFilter) params.set("type", typeFilter);
      if (fromAgent) params.set("from", "agent");
      if (senderFilter) params.set("sender", senderFilter);
      const since = sinceForModified(modifiedFilter);
      if (since !== undefined) params.set("since", String(since));
      if (debouncedQ) params.set("q", debouncedQ);
      params.set("sort", sortBy);
      params.set("dir", sortDir);
      if (cursor) params.set("before", cursor);
      params.set("limit", "40");
      return `/api/files?${params.toString()}`;
    },
    [chatFilter, typeFilter, fromAgent, senderFilter, modifiedFilter, debouncedQ, sortBy, sortDir],
  );

  const hasFilters = !!debouncedQ || !!typeFilter || fromAgent || !!senderFilter || !!chatFilter || !!modifiedFilter;

  const loadFirst = useCallback(async () => {
    const seq = ++seqRef.current;
    setLoading(true);
    try {
      const res = await api.get<LibraryFilesResponse>(buildQuery());
      if (seq !== seqRef.current) return;
      setFiles(res.files);
      setNextCursor(res.nextCursor);
      if (res.chats) setFacetChats(res.chats);
      if (res.senders) setFacetSenders(res.senders);
      if (!hasFilters && sortBy === "modified" && sortDir === "desc") {
        setSuggested(res.files.slice(0, 4));
      }
    } catch (e) {
      if (seq !== seqRef.current) return;
      fail(e);
      setFiles([]);
      setNextCursor(null);
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [buildQuery, fail, hasFilters, sortBy, sortDir]);

  useEffect(() => {
    void loadFirst();
  }, [loadFirst]);

  // Keep Suggested populated if the user landed on a non-default sort with no filters.
  useEffect(() => {
    if (hasFilters || suggested.length > 0 || (sortBy === "modified" && sortDir === "desc")) return;
    api
      .get<LibraryFilesResponse>("/api/files?sort=modified&dir=desc&limit=4")
      .then((res) => setSuggested(res.files.slice(0, 4)))
      .catch(() => {});
  }, [hasFilters, suggested.length, sortBy, sortDir]);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMore || loading) return;
    const seq = seqRef.current;
    setLoadingMore(true);
    try {
      const res = await api.get<LibraryFilesResponse>(buildQuery(nextCursor));
      if (seq !== seqRef.current) return;
      setFiles((prev) => {
        const seen = new Set(prev.map((x) => x.id));
        return [...prev, ...res.files.filter((x) => !seen.has(x.id))];
      });
      setNextCursor(res.nextCursor);
    } catch (e) {
      if (seq === seqRef.current) fail(e);
    } finally {
      if (seq === seqRef.current) setLoadingMore(false);
    }
  }, [buildQuery, nextCursor, loadingMore, loading, fail]);

  // Refresh when a new message with attached files arrives.
  useBus((e) => {
    if (e.type === "message" && Array.isArray(e.message.meta?.files) && e.message.meta.files.length > 0) {
      void loadFirst();
    }
  });

  // Load more as the user scrolls near the bottom.
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !nextCursor) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void loadMore();
      },
      { rootMargin: "240px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [nextCursor, loadMore]);

  // Keep selectedFile in sync with loaded files (or suggested).
  const selectedFile = useMemo(
    () => (selectedId ? (files.find((f) => f.id === selectedId) ?? suggested.find((f) => f.id === selectedId) ?? null) : null),
    [selectedId, files, suggested],
  );

  // Close details pane if selected file disappears after filtering.
  useEffect(() => {
    if (selectedId && !selectedFile) {
      setSelectedId(null);
      setPaneOpen(false);
    }
  }, [selectedId, selectedFile]);

  const allLightboxImages: LightboxImage[] = useMemo(() => {
    const seen = new Set<string>();
    const out: LightboxImage[] = [];
    for (const f of [...files, ...suggested]) {
      if ((f.kind === "image" || f.fileType === "image") && !seen.has(f.id)) {
        seen.add(f.id);
        out.push({ src: `/api/files/${f.id}`, name: f.name, downloadUrl: `/api/files/${f.id}?download=1` });
      }
    }
    return out;
  }, [files, suggested]);

  const openImage = useCallback(
    (fileId: string) => {
      const idx = allLightboxImages.findIndex((img) => img.src === `/api/files/${fileId}`);
      if (idx >= 0) setLightbox({ images: allLightboxImages, index: idx });
    },
    [allLightboxImages],
  );

  const openInChat = useCallback(
    (f: LibraryFile) => {
      go(`/chats/${f.chatId}?msg=${encodeURIComponent(f.messageId)}`);
    },
    [go],
  );

  const copyLink = useCallback(
    async (f: LibraryFile) => {
      const url = `${location.origin}/api/files/${f.id}`;
      try {
        await navigator.clipboard.writeText(url);
        toast("Link copied");
      } catch {
        toast("Could not copy link", true);
      }
    },
    [toast],
  );

  const selectFile = useCallback((f: LibraryFile) => {
    setSelectedId(f.id);
    setPaneOpen(true);
    setRowMenu(null);
  }, []);

  const activateFile = useCallback(
    (f: LibraryFile) => {
      setSelectedId(f.id);
      setRowMenu(null);
      if (f.kind === "image" || f.fileType === "image") {
        openImage(f.id);
      } else {
        setPaneOpen(true);
      }
    },
    [openImage],
  );

  const openMoreMenu = useCallback((e: RME<HTMLButtonElement>, f: LibraryFile) => {
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    setOpenFilter(null);
    setRowMenu((cur) => (cur?.file.id === f.id ? null : { file: f, pos: clampPopoverPos(rect, 196, 136) }));
  }, []);

  const toggleFilterMenu = useCallback((which: Exclude<OpenFilter, null>, e: RME<HTMLButtonElement>) => {
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    setRowMenu(null);
    setOpenFilter((cur) => {
      if (cur === which) return null;
      const w = which === "people" || which === "chat" ? 240 : 210;
      const h = which === "type" ? 264 : which === "modified" ? 188 : 260;
      setFilterPos(clampPopoverPos(rect, w, h));
      return which;
    });
  }, []);

  // Close popovers on outside click.
  useEffect(() => {
    if (!openFilter && !rowMenu) return;
    const close = (e: MouseEvent) => {
      const el = e.target as HTMLElement | null;
      if (el?.closest(".files-popover") || el?.closest(".row-menu") || el?.closest(".files-fchip-btn") || el?.closest(".files-row-more")) return;
      setOpenFilter(null);
      setRowMenu(null);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [openFilter, rowMenu]);

  // Keyboard navigation: arrows move selection in list and grid, Enter opens, Escape closes.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (lightbox) return;
      if (e.key === "Escape") {
        if (openFilter) {
          e.preventDefault();
          setOpenFilter(null);
          return;
        }
        if (rowMenu) {
          e.preventDefault();
          setRowMenu(null);
          return;
        }
        if (paneOpen) {
          e.preventDefault();
          setPaneOpen(false);
          return;
        }
        return;
      }

      const tag = (e.target as HTMLElement | null)?.tagName ?? "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (openFilter || rowMenu) return;
      if (files.length === 0) return;

      const curIdx = selectedId ? files.findIndex((f) => f.id === selectedId) : -1;

      if (e.key === "Enter" && curIdx >= 0) {
        // Let buttons/links handle their own Enter presses.
        if (tag === "BUTTON" || tag === "A") return;
        e.preventDefault();
        const f = files[curIdx];
        if (!paneOpen) {
          setPaneOpen(true);
        } else if (f.kind === "image" || f.fileType === "image") {
          openImage(f.id);
        }
        return;
      }

      const isGrid = viewMode === "grid";
      let delta = 0;
      if (e.key === "ArrowDown") {
        if (isGrid && gridRef.current) {
          const cols = Math.max(1, getComputedStyle(gridRef.current).gridTemplateColumns.split(" ").filter(Boolean).length);
          delta = cols;
        } else {
          delta = 1;
        }
      } else if (e.key === "ArrowUp") {
        if (isGrid && gridRef.current) {
          const cols = Math.max(1, getComputedStyle(gridRef.current).gridTemplateColumns.split(" ").filter(Boolean).length);
          delta = -cols;
        } else {
          delta = -1;
        }
      } else if (isGrid && e.key === "ArrowRight") {
        delta = 1;
      } else if (isGrid && e.key === "ArrowLeft") {
        delta = -1;
      } else {
        return;
      }

      e.preventDefault();
      const nextIdx = curIdx < 0 ? (delta > 0 ? 0 : files.length - 1) : Math.max(0, Math.min(files.length - 1, curIdx + delta));
      const nextFile = files[nextIdx];
      if (!nextFile) return;
      setSelectedId(nextFile.id);
      const node = rowRefs.current.get(nextFile.id);
      node?.scrollIntoView({ block: "nearest" });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [files, selectedId, paneOpen, openFilter, rowMenu, lightbox, viewMode, openImage]);

  const toggleSort = (field: LibraryFileSort) => {
    if (sortBy === field) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortBy(field);
      setSortDir(field === "name" ? "asc" : "desc");
    }
  };

  const clearFilters = () => {
    setQ("");
    setDebouncedQ("");
    setTypeFilter("");
    setFromAgent(false);
    setSenderFilter("");
    setChatFilter("");
    setModifiedFilter("");
    setQuickView("all");
    setOpenFilter(null);
  };

  // Resolve chat display name using live store chats when available.
  const chatLabelById = useCallback(
    (cid: string, fallback = "Chat") => {
      const live = chats.find((c) => c.id === cid);
      return live ? chatTitle(live, agent) : fallback;
    },
    [chats, agent],
  );

  // Build chat options for sidebar and Chat filter chip: chats that have files (plus active chat filter if empty).
  const chatOptions: LibraryChatFacet[] = useMemo(() => {
    const list = facetChats.map((c) => ({ ...c, name: chatLabelById(c.id, c.name) }));
    if (chatFilter && !list.some((c) => c.id === chatFilter)) {
      const live = chats.find((c) => c.id === chatFilter);
      if (live) list.unshift({ id: live.id, name: chatTitle(live, agent), kind: live.kind });
    }
    return list;
  }, [facetChats, chatFilter, chats, agent, chatLabelById]);

  const activeTypeLabel = typeFilter ? (TYPE_OPTIONS.find((o) => o.value === typeFilter)?.label ?? "Type") : "";
  const activeModifiedLabel = modifiedFilter ? (MODIFIED_OPTIONS.find((o) => o.value === modifiedFilter)?.label ?? "Modified") : "";
  const activeChatLabel = chatFilter ? chatLabelById(chatFilter, facetChats.find((c) => c.id === chatFilter)?.name ?? "Chat") : "";
  const activeSenderObj = senderFilter ? facetSenders.find((s) => senderKey(s) === senderFilter) : undefined;
  const activePeopleLabel = senderFilter
    ? activeSenderObj
      ? activeSenderObj.type === "user" && activeSenderObj.id === me.id
        ? "You"
        : activeSenderObj.type === "agent"
          ? (agent(activeSenderObj.id)?.name ?? activeSenderObj.name)
          : activeSenderObj.name
      : "Person"
    : fromAgent
      ? "From agents"
      : "";

  const isNavAll = quickView === "all" && !typeFilter && !fromAgent && !senderFilter && !chatFilter && !modifiedFilter;
  const isNavRecent = quickView === "recent" && !typeFilter && !fromAgent && !senderFilter && !chatFilter;
  const isNavImages = typeFilter === "image" && !chatFilter && !fromAgent && !senderFilter;
  const isNavAgents = fromAgent && !typeFilter && !chatFilter && !senderFilter;

  const showSuggested = !hasFilters && quickView !== "recent" && suggested.length > 0;
  const sortLabel = sortBy === "name" ? "Name" : sortBy === "size" ? "Size" : "Modified";

  const registerRowRef = (id: string) => (el: HTMLElement | null) => {
    if (el) rowRefs.current.set(id, el);
    else rowRefs.current.delete(id);
  };

  const renderFilterChip = (
    id: Exclude<OpenFilter, null>,
    baseLabel: string,
    activeLabel: string,
    onClear: () => void,
    leading?: ReactNode,
  ) => {
    const active = !!activeLabel;
    const isOpen = openFilter === id;
    return (
      <div className={"files-fchip" + (active ? " on" : "") + (isOpen ? " open" : "")}>
        <button
          type="button"
          className="files-fchip-btn"
          aria-haspopup="listbox"
          aria-expanded={isOpen}
          onClick={(e) => toggleFilterMenu(id, e)}
        >
          {leading}
          <span className="ellip">{active ? activeLabel : baseLabel}</span>
          {!active && <Icon n="down" size="sm" />}
        </button>
        {active && (
          <button
            type="button"
            className="files-fchip-x"
            aria-label={`Clear ${baseLabel} filter`}
            onClick={(e) => {
              e.stopPropagation();
              onClear();
              setOpenFilter(null);
            }}
          >
            <Icon n="x" size="sm" />
          </button>
        )}
      </div>
    );
  };

  const renderSortIcon = (field: LibraryFileSort) => {
    if (sortBy !== field) return null;
    return <Icon n={sortDir === "asc" ? "up" : "down"} size="sm" className="files-sort-ic" />;
  };

  return (
    <div className={"main solo files-shell" + (!phone && paneOpen && selectedFile ? " has-detail" : "")}>
      {/* Left sidebar (desktop only; on phones collapses into filter chips) */}
      {!phone && (
        <nav className="files-nav" aria-label="File views">
          <h2 className="files-nav-title">Files</h2>
          <div className="files-nav-list">
            <button
              type="button"
              className={"files-nav-item" + (isNavAll ? " on" : "")}
              aria-current={isNavAll ? "page" : undefined}
              onClick={() => {
                setQuickView("all");
                setTypeFilter("");
                setFromAgent(false);
                setSenderFilter("");
                setChatFilter("");
                setModifiedFilter("");
              }}
            >
              <Icon n="folder" size="sm" />
              <span>All files</span>
            </button>
            <button
              type="button"
              className={"files-nav-item" + (isNavRecent ? " on" : "")}
              aria-current={isNavRecent ? "page" : undefined}
              onClick={() => {
                setQuickView("recent");
                setTypeFilter("");
                setFromAgent(false);
                setSenderFilter("");
                setChatFilter("");
                setSortBy("modified");
                setSortDir("desc");
              }}
            >
              <Icon n="clock" size="sm" />
              <span>Recent</span>
            </button>
            <button
              type="button"
              className={"files-nav-item" + (isNavImages ? " on" : "")}
              aria-current={isNavImages ? "page" : undefined}
              onClick={() => {
                setQuickView("all");
                setTypeFilter("image");
                setFromAgent(false);
                setSenderFilter("");
                setChatFilter("");
              }}
            >
              <Icon n="image" size="sm" />
              <span>Images</span>
            </button>
            <button
              type="button"
              className={"files-nav-item" + (isNavAgents ? " on" : "")}
              aria-current={isNavAgents ? "page" : undefined}
              onClick={() => {
                setQuickView("all");
                setFromAgent(true);
                setSenderFilter("");
                setTypeFilter("");
                setChatFilter("");
              }}
            >
              <Icon n="cpu" size="sm" />
              <span>From agents</span>
            </button>
          </div>

          {chatOptions.length > 0 && (
            <>
              <div className="files-nav-sect">Chats</div>
              <div className="files-nav-list files-nav-chats">
                {chatOptions.map((ch) => {
                  const live = chats.find((c) => c.id === ch.id);
                  const active = chatFilter === ch.id;
                  return (
                    <button
                      key={ch.id}
                      type="button"
                      className={"files-nav-item" + (active ? " on" : "")}
                      aria-current={active ? "page" : undefined}
                      onClick={() => {
                        setQuickView("all");
                        setChatFilter(ch.id);
                      }}
                    >
                      {live ? <ChatAvatar c={live} size={22} /> : <Icon n="hash" size="sm" />}
                      <span className="ellip">{ch.name}</span>
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </nav>
      )}

      {/* Main center workspace */}
      <div className="files-main">
        <div className="files-top">
          {phone && (
            <div className="files-phone-head">
              <h2 className="h2">Files</h2>
              <div className="files-view-seg" role="group" aria-label="View">
                <button
                  type="button"
                  className={viewMode === "list" ? "on" : ""}
                  aria-label="List view"
                  aria-pressed={viewMode === "list"}
                  onClick={() => setView("list")}
                >
                  <Icon n="list" size="sm" />
                </button>
                <button
                  type="button"
                  className={viewMode === "grid" ? "on" : ""}
                  aria-label="Grid view"
                  aria-pressed={viewMode === "grid"}
                  onClick={() => setView("grid")}
                >
                  <Icon n="grid" size="sm" />
                </button>
              </div>
            </div>
          )}

          <div className="files-toolbar">
            <div className="files-search">
              <Icon n="search" size="sm" className="muted" />
              <input
                ref={searchRef}
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    if (q) {
                      setQ("");
                      setDebouncedQ("");
                    } else {
                      searchRef.current?.blur();
                    }
                  }
                }}
                placeholder="Search files"
                aria-label="Search files"
              />
              {q && (
                <button
                  type="button"
                  className="files-clear"
                  aria-label="Clear search"
                  onClick={() => {
                    setQ("");
                    setDebouncedQ("");
                    searchRef.current?.focus();
                  }}
                >
                  <Icon n="x" size="sm" />
                </button>
              )}
            </div>

            {!phone && (
              <div className="files-view-seg" role="group" aria-label="View">
                <button
                  type="button"
                  className={viewMode === "list" ? "on" : ""}
                  aria-label="List view"
                  title="List view"
                  aria-pressed={viewMode === "list"}
                  onClick={() => setView("list")}
                >
                  <Icon n="list" size="sm" />
                </button>
                <button
                  type="button"
                  className={viewMode === "grid" ? "on" : ""}
                  aria-label="Grid view"
                  title="Grid view"
                  aria-pressed={viewMode === "grid"}
                  onClick={() => setView("grid")}
                >
                  <Icon n="grid" size="sm" />
                </button>
              </div>
            )}
          </div>

          <div className="files-filters" role="group" aria-label="Filter files">
            {renderFilterChip("type", "Type", activeTypeLabel, () => setTypeFilter(""))}
            {renderFilterChip(
              "people",
              "People",
              activePeopleLabel,
              () => {
                setSenderFilter("");
                setFromAgent(false);
              },
              activeSenderObj ? <SenderAvatar s={activeSenderObj} size={18} /> : undefined,
            )}
            {renderFilterChip("chat", "Chat", activeChatLabel, () => setChatFilter(""))}
            {renderFilterChip("modified", "Modified", activeModifiedLabel, () => setModifiedFilter(""))}
            {phone && (
              <button
                type="button"
                className={"files-fchip-btn files-fchip-solo" + (fromAgent && !senderFilter ? " on" : "")}
                aria-pressed={fromAgent && !senderFilter}
                onClick={() => {
                  setSenderFilter("");
                  setFromAgent((v) => !v);
                }}
              >
                <span>From agents</span>
              </button>
            )}
            {phone && (
              <div className={"files-fchip" + (openFilter === "sort" ? " open" : "")}>
                <button
                  type="button"
                  className="files-fchip-btn"
                  aria-haspopup="listbox"
                  aria-expanded={openFilter === "sort"}
                  onClick={(e) => toggleFilterMenu("sort", e)}
                >
                  <span>Sort: {sortLabel}</span>
                  <Icon n="down" size="sm" />
                </button>
              </div>
            )}
            {(hasFilters || !!q) && (
              <button type="button" className="btn ghost sm files-clear-all" onClick={clearFilters}>
                Clear filters
              </button>
            )}
          </div>
        </div>

        <div className="files-scroll">
          {showSuggested && (
            <section className="files-suggested" aria-label="Suggested files">
              <h3 className="files-sect-h">Suggested</h3>
              <div className="files-sug-grid">
                {suggested.map((f) => {
                  const selected = selectedId === f.id;
                  return (
                    <article
                      key={f.id}
                      className={"files-sug-card" + (selected ? " on" : "")}
                      onClick={() => selectFile(f)}
                      onDoubleClick={() => activateFile(f)}
                    >
                      <div className="files-sug-top">
                        <FileTypeGlyph f={f} size="sm" />
                        <span className="files-sug-name ellip" title={f.name}>
                          {f.name}
                        </span>
                        <button
                          type="button"
                          className="files-row-more"
                          aria-label={`More actions for ${f.name}`}
                          onClick={(e) => openMoreMenu(e, f)}
                        >
                          <Icon n="more" size="sm" />
                        </button>
                      </div>
                      <FileThumb f={f} variant="suggested" />
                      <div className="files-sug-foot">
                        <SenderLabel s={f.sender} size={18} />
                        <time className="muted num" title={sentOnLabel(f.ts)}>
                          {shortWhen(f.ts)}
                        </time>
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>
          )}

          {!loading && files.length === 0 ? (
            <div className="files-empty-wrap">
              <Empty icon="folder">
                {hasFilters ? (
                  <div className="col" style={{ gap: 12, alignItems: "center" }}>
                    <span>{debouncedQ ? `No files found for "${debouncedQ}".` : "No files match these filters."}</span>
                    <button type="button" className="btn sm primary" onClick={clearFilters}>
                      Clear filters
                    </button>
                  </div>
                ) : (
                  "No files yet. Attach a file in any chat with the + button, by pasting, or by dragging it in."
                )}
              </Empty>
            </div>
          ) : (
            files.length > 0 && (
              <section className="files-listing" aria-label="Files">
                {showSuggested && <h3 className="files-sect-h">All files</h3>}

                {viewMode === "list" ? (
                  phone ? (
                    <div className="files-phone-list" role="list">
                      {files.map((f) => {
                        const selected = selectedId === f.id;
                        const isImg = f.kind === "image" || f.fileType === "image";
                        const senderName =
                          f.sender.type === "agent"
                            ? (agent(f.sender.id)?.name ?? f.sender.name)
                            : f.sender.id === me.id
                              ? "You"
                              : f.sender.name;
                        return (
                          <div
                            key={f.id}
                            ref={registerRowRef(f.id)}
                            role="listitem"
                            tabIndex={0}
                            className={"files-phone-row" + (selected ? " on" : "")}
                            aria-selected={selected}
                            onClick={() => selectFile(f)}
                            onDoubleClick={() => activateFile(f)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                selectFile(f);
                              }
                            }}
                          >
                            {isImg ? (
                              <span className="files-phone-thumb">
                                <img src={`/api/files/${f.id}`} alt="" loading="lazy" />
                              </span>
                            ) : (
                              <FileTypeGlyph f={f} size="md" />
                            )}
                            <div className="files-phone-mid">
                              <div className="files-phone-name ellip" title={f.name}>
                                {f.name}
                              </div>
                              <div className="files-phone-sub ellip">
                                <span>{senderName}</span>
                                <span aria-hidden="true"> · </span>
                                <span>{f.chatName}</span>
                                <span aria-hidden="true"> · </span>
                                <span className="num">{shortWhen(f.ts)}</span>
                                <span aria-hidden="true"> · </span>
                                <span className="num">{formatBytes(f.size)}</span>
                              </div>
                            </div>
                            <button
                              type="button"
                              className="files-row-more"
                              aria-label={`More actions for ${f.name}`}
                              onClick={(e) => openMoreMenu(e, f)}
                            >
                              <Icon n="more" size="sm" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="files-table-wrap">
                      <table className="files-table">
                        <thead>
                          <tr>
                            <th scope="col" aria-sort={sortBy === "name" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}>
                              <button type="button" className={"files-th-btn" + (sortBy === "name" ? " on" : "")} onClick={() => toggleSort("name")}>
                                <span>Name</span>
                                {renderSortIcon("name")}
                              </button>
                            </th>
                            <th scope="col" className="files-col-who">
                              Sent by
                            </th>
                            <th scope="col" className="files-col-chat">
                              Chat
                            </th>
                            <th
                              scope="col"
                              className="files-col-mod"
                              aria-sort={sortBy === "modified" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                            >
                              <button
                                type="button"
                                className={"files-th-btn" + (sortBy === "modified" ? " on" : "")}
                                onClick={() => toggleSort("modified")}
                              >
                                <span>Modified</span>
                                {renderSortIcon("modified")}
                              </button>
                            </th>
                            <th
                              scope="col"
                              className="files-col-size"
                              aria-sort={sortBy === "size" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                            >
                              <button
                                type="button"
                                className={"files-th-btn right" + (sortBy === "size" ? " on" : "")}
                                onClick={() => toggleSort("size")}
                              >
                                <span>Size</span>
                                {renderSortIcon("size")}
                              </button>
                            </th>
                            <th scope="col" className="files-col-act" aria-label="Actions" />
                          </tr>
                        </thead>
                        <tbody>
                          {files.map((f) => {
                            const selected = selectedId === f.id;
                            const menuHere = rowMenu?.file.id === f.id;
                            return (
                              <tr
                                key={f.id}
                                ref={registerRowRef(f.id)}
                                tabIndex={0}
                                className={"files-tr" + (selected ? " on" : "") + (menuHere ? " menu-open" : "")}
                                aria-selected={selected}
                                onClick={() => selectFile(f)}
                                onDoubleClick={() => activateFile(f)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") {
                                    e.preventDefault();
                                    activateFile(f);
                                  } else if (e.key === " ") {
                                    e.preventDefault();
                                    selectFile(f);
                                  }
                                }}
                              >
                                <td className="files-td-name">
                                  <div className="files-name-cell">
                                    <FileTypeGlyph f={f} size="sm" />
                                    <span className="ellip" title={f.name}>
                                      {f.name}
                                    </span>
                                  </div>
                                </td>
                                <td className="files-col-who">
                                  <SenderLabel s={f.sender} size={22} />
                                </td>
                                <td className="files-col-chat">
                                  <span className="files-chat-cell ellip" title={f.chatName}>
                                    {f.chatName}
                                  </span>
                                </td>
                                <td className="files-col-mod num muted" title={sentOnLabel(f.ts)}>
                                  {shortWhen(f.ts)}
                                </td>
                                <td className="files-col-size num muted">{formatBytes(f.size)}</td>
                                <td className="files-col-act">
                                  <button
                                    type="button"
                                    className="files-row-more"
                                    aria-label={`More actions for ${f.name}`}
                                    aria-haspopup="menu"
                                    aria-expanded={menuHere}
                                    onClick={(e) => openMoreMenu(e, f)}
                                  >
                                    <Icon n="more" size="sm" />
                                  </button>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )
                ) : (
                  <div ref={gridRef} className="files-grid" role="list">
                    {files.map((f) => {
                      const selected = selectedId === f.id;
                      const menuHere = rowMenu?.file.id === f.id;
                      return (
                        <article
                          key={f.id}
                          ref={registerRowRef(f.id)}
                          role="listitem"
                          tabIndex={0}
                          className={"files-card" + (selected ? " on" : "") + (menuHere ? " menu-open" : "")}
                          aria-selected={selected}
                          onClick={() => selectFile(f)}
                          onDoubleClick={() => activateFile(f)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              activateFile(f);
                            } else if (e.key === " ") {
                              e.preventDefault();
                              selectFile(f);
                            }
                          }}
                        >
                          <FileThumb f={f} variant="card" />
                          <div className="files-card-foot">
                            <FileTypeGlyph f={f} size="sm" />
                            <span className="files-card-name ellip" title={f.name}>
                              {f.name}
                            </span>
                            <button
                              type="button"
                              className="files-row-more"
                              aria-label={`More actions for ${f.name}`}
                              aria-haspopup="menu"
                              aria-expanded={menuHere}
                              onClick={(e) => openMoreMenu(e, f)}
                            >
                              <Icon n="more" size="sm" />
                            </button>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
              </section>
            )
          )}

          {nextCursor && (
            <div ref={sentinelRef} className="files-more">
              {loadingMore ? (
                <span className="small muted">Loading more files...</span>
              ) : (
                <button type="button" className="btn sm soft" onClick={() => void loadMore()}>
                  Load more
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Preview / details pane (right panel on desktop, bottom sheet on phone) */}
      {paneOpen && selectedFile && (
        <FilePreviewPane
          file={selectedFile}
          phone={phone}
          onClose={() => setPaneOpen(false)}
          onOpenChat={openInChat}
          onOpenLightbox={openImage}
        />
      )}

      {/* Filter dropdown popovers */}
      {openFilter && (
        <div className="files-popover" role="listbox" style={filterPos} aria-label={`${openFilter} filter options`}>
          {openFilter === "type" && (
            <>
              {TYPE_OPTIONS.map((opt) => {
                const active = typeFilter === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={"files-pop-item" + (active ? " on" : "")}
                    onClick={() => {
                      setTypeFilter(active ? "" : opt.value);
                      setOpenFilter(null);
                    }}
                  >
                    <span className={`files-glyph sm tone-${opt.tone}`} aria-hidden="true">
                      <Icon n={opt.icon} size="sm" />
                    </span>
                    <span className="grow">{opt.label}</span>
                    {active && <Icon n="check" size="sm" />}
                  </button>
                );
              })}
            </>
          )}

          {openFilter === "people" && (
            <>
              <button
                type="button"
                role="option"
                aria-selected={fromAgent && !senderFilter}
                className={"files-pop-item" + (fromAgent && !senderFilter ? " on" : "")}
                onClick={() => {
                  setSenderFilter("");
                  setFromAgent((v) => !v);
                  setOpenFilter(null);
                }}
              >
                <span className="files-pop-ic" aria-hidden="true">
                  <Icon n="cpu" size="sm" />
                </span>
                <span className="grow">All agents</span>
                {fromAgent && !senderFilter && <Icon n="check" size="sm" />}
              </button>
              {facetSenders.map((s) => {
                const key = senderKey(s);
                const active = senderFilter === key;
                const name = s.type === "agent" ? (agent(s.id)?.name ?? s.name) : s.id === me.id ? "You" : s.name;
                return (
                  <button
                    key={key}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={"files-pop-item" + (active ? " on" : "")}
                    onClick={() => {
                      setFromAgent(false);
                      setSenderFilter(active ? "" : key);
                      setOpenFilter(null);
                    }}
                  >
                    <SenderAvatar s={s} size={22} />
                    <span className="grow ellip">{name}</span>
                    {s.type === "agent" && <span className="tag-agent">Agent</span>}
                    {active && <Icon n="check" size="sm" />}
                  </button>
                );
              })}
              {facetSenders.length === 0 && <div className="files-pop-empty small muted">No senders yet.</div>}
            </>
          )}

          {openFilter === "chat" && (
            <>
              {chatOptions.map((ch) => {
                const live = chats.find((c) => c.id === ch.id);
                const active = chatFilter === ch.id;
                return (
                  <button
                    key={ch.id}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={"files-pop-item" + (active ? " on" : "")}
                    onClick={() => {
                      setQuickView("all");
                      setChatFilter(active ? "" : ch.id);
                      setOpenFilter(null);
                    }}
                  >
                    {live ? (
                      <ChatAvatar c={live} size={22} />
                    ) : (
                      <span className="files-pop-ic" aria-hidden="true">
                        <Icon n="hash" size="sm" />
                      </span>
                    )}
                    <span className="grow ellip">{ch.name}</span>
                    {active && <Icon n="check" size="sm" />}
                  </button>
                );
              })}
              {chatOptions.length === 0 && <div className="files-pop-empty small muted">No chats with files yet.</div>}
            </>
          )}

          {openFilter === "modified" && (
            <>
              {MODIFIED_OPTIONS.map((opt) => {
                const active = modifiedFilter === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={"files-pop-item" + (active ? " on" : "")}
                    onClick={() => {
                      setModifiedFilter(active ? "" : opt.value);
                      setOpenFilter(null);
                    }}
                  >
                    <span className="grow">{opt.label}</span>
                    {active && <Icon n="check" size="sm" />}
                  </button>
                );
              })}
            </>
          )}

          {openFilter === "sort" && (
            <>
              {(
                [
                  ["modified", "desc", "Newest first"],
                  ["modified", "asc", "Oldest first"],
                  ["name", "asc", "Name, A to Z"],
                  ["name", "desc", "Name, Z to A"],
                  ["size", "desc", "Largest first"],
                  ["size", "asc", "Smallest first"],
                ] as const
              ).map(([s, d, label]) => {
                const active = sortBy === s && sortDir === d;
                return (
                  <button
                    key={`${s}-${d}`}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={"files-pop-item" + (active ? " on" : "")}
                    onClick={() => {
                      setSortBy(s);
                      setSortDir(d);
                      setOpenFilter(null);
                    }}
                  >
                    <span className="grow">{label}</span>
                    {active && <Icon n="check" size="sm" />}
                  </button>
                );
              })}
            </>
          )}
        </div>
      )}

      {/* Row / card More menu */}
      {rowMenu && (
        <div className="row-menu" role="menu" style={rowMenu.pos}>
          <button
            type="button"
            role="menuitem"
            className="row-menu-item"
            onClick={() => {
              const target = rowMenu.file;
              setRowMenu(null);
              openInChat(target);
            }}
          >
            <Icon n="chat" size="sm" />
            <span>Open in chat</span>
          </button>
          <a
            role="menuitem"
            className="row-menu-item"
            style={{ textDecoration: "none" }}
            href={`/api/files/${rowMenu.file.id}?download=1`}
            download={rowMenu.file.name}
            onClick={() => setRowMenu(null)}
          >
            <Icon n="download" size="sm" />
            <span>Download</span>
          </a>
          <button
            type="button"
            role="menuitem"
            className="row-menu-item"
            onClick={() => {
              const target = rowMenu.file;
              setRowMenu(null);
              void copyLink(target);
            }}
          >
            <Icon n="link" size="sm" />
            <span>Copy link</span>
          </button>
        </div>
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
