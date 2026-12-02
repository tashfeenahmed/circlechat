// SPDX-License-Identifier: AGPL-3.0-only
// Shared live browser panel (used in chat split/sheet and agent profile Browser tab),
// pinned live thumbnail card, and floating picture-in-picture mini view.
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as RKE,
  type MouseEvent as RME,
  type TouchEvent as RTE,
  type WheelEvent as RWE,
} from "react";
import {
  api,
  type Agent,
  type BrowserActionEvent,
  type BrowserAvailability,
  type BrowserImageStatus,
  type BrowserStatus,
  type WebsiteLogin,
} from "../api.ts";
import { useBus, usePhone, useStore } from "../store.tsx";
import { chatUrlWithBrowser, hostDisplay } from "../ui/browserPrefs.ts";
import { AgentAv, Icon, ago, hhmm } from "../ui/ui.tsx";

const SCREEN_W = 1280;
const SCREEN_H = 800;
const EMPTY_STATUS: BrowserStatus = {
  state: "stopped",
  url: "",
  title: "",
  controlBy: null,
  needsPerson: null,
  currentAction: null,
  viewers: 0,
  lastActiveAt: 0,
};

function modifiersFrom(e: { altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean }): number {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

function mouseButtonName(b: number): "left" | "middle" | "right" | "none" {
  if (b === 0) return "left";
  if (b === 1) return "middle";
  if (b === 2) return "right";
  return "none";
}

export function browserStateLabel(
  status: BrowserStatus,
  meId: string,
  agentName: string,
  image?: BrowserImageStatus | null,
): { text: string; cls: string } {
  if (status.state === "control") {
    if (status.controlBy?.userId === meId) return { text: "You are in control", cls: "working" };
    return { text: `${status.controlBy?.userName ?? "Someone"} is in control`, cls: "waiting" };
  }
  if (status.needsPerson) return { text: `${agentName} needs you`, cls: "waiting" };
  if (status.state === "browsing") return { text: "Agent is browsing", cls: "working" };
  if (status.state === "starting") return { text: "Starting", cls: "working" };
  if (status.state === "idle") return { text: "Idle", cls: "done" };
  if (status.state === "error") return { text: "Error", cls: "blocked" };
  if (image?.state === "building") return { text: "Getting ready", cls: "working" };
  return { text: "Stopped", cls: "off" };
}

function upsertAction(list: BrowserActionEvent[], next: BrowserActionEvent): BrowserActionEvent[] {
  const idx = list.findIndex((x) => x.id === next.id);
  const updated = idx >= 0 ? list.map((x, i) => (i === idx ? next : x)) : [...list, next];
  return updated.length > 15 ? updated.slice(-15) : updated;
}

/** Shared WebSocket hook for /ws/browser/:agentId (binary JPEG frames + status + action events). */
function useBrowserStream(opts: {
  agentId: string;
  mode: "panel" | "thumb";
  enabled: boolean;
  initialStatus?: BrowserStatus;
  onError?: (msg: string) => void;
}) {
  const { agentId, mode, enabled, onError } = opts;
  const [status, setStatus] = useState<BrowserStatus>(opts.initialStatus ?? EMPTY_STATUS);
  const [image, setImage] = useState<BrowserImageStatus | null>(null);
  const [frameUrl, setFrameUrl] = useState("");
  const [actions, setActions] = useState<BrowserActionEvent[]>([]);
  const [activeEffect, setActiveEffect] = useState<BrowserActionEvent | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const frameUrlRef = useRef("");
  const effectTimerRef = useRef<number | undefined>(undefined);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const modeRef = useRef(mode);
  modeRef.current = mode;

  useEffect(() => {
    setStatus(opts.initialStatus ?? EMPTY_STATUS);
    setFrameUrl("");
    setActions([]);
    setActiveEffect(null);
  }, [agentId]);

  // If mode changes while socket is open, notify the server without reconnecting
  useEffect(() => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: "mode", mode }));
      } catch {}
    }
  }, [mode]);

  useEffect(() => {
    if (!enabled || !agentId) return;
    let stop = false;
    let ws: WebSocket | null = null;
    let timer: number | undefined;
    let delay = 500;

    const connect = () => {
      if (stop) return;
      const proto = location.protocol === "https:" ? "wss" : "ws";
      ws = new WebSocket(`${proto}://${location.host}/ws/browser/${encodeURIComponent(agentId)}?mode=${modeRef.current}`);
      ws.binaryType = "blob";
      wsRef.current = ws;
      ws.onopen = () => {
        delay = 500;
      };
      ws.onmessage = (ev) => {
        if (ev.data instanceof Blob) {
          const next = URL.createObjectURL(ev.data);
          const prev = frameUrlRef.current;
          frameUrlRef.current = next;
          setFrameUrl(next);
          if (prev) setTimeout(() => URL.revokeObjectURL(prev), 200);
          return;
        }
        try {
          const msg = JSON.parse(String(ev.data));
          if (msg.type === "status" && msg.status) {
            setStatus(msg.status);
            if (msg.status.state === "stopped") {
              setFrameUrl("");
              setActiveEffect(null);
            }
          } else if (msg.type === "image" && msg.image) {
            setImage(msg.image as BrowserImageStatus);
          } else if (msg.type === "actions" && Array.isArray(msg.actions)) {
            setActions(msg.actions);
            const last = msg.actions[msg.actions.length - 1] as BrowserActionEvent | undefined;
            if (last?.rect && Date.now() - last.ts < 3000) {
              setActiveEffect(last);
            }
          } else if (msg.type === "action" && msg.action) {
            const act = msg.action as BrowserActionEvent;
            setActions((cur) => upsertAction(cur, act));
            if (act.rect && (act.kind === "click" || act.kind === "type" || act.kind === "hover" || act.kind === "select" || act.kind === "fill_login" || act.kind === "fill_code")) {
              setActiveEffect(act);
              clearTimeout(effectTimerRef.current);
              effectTimerRef.current = window.setTimeout(() => setActiveEffect((cur) => (cur?.id === act.id ? null : cur)), 2200);
            }
          } else if (msg.type === "error" && msg.error) {
            onErrorRef.current?.(String(msg.error));
          }
        } catch {}
      };
      ws.onclose = () => {
        if (wsRef.current === ws) wsRef.current = null;
        if (stop) return;
        timer = window.setTimeout(connect, delay);
        delay = Math.min(delay * 2, 8000);
      };
    };
    connect();
    return () => {
      stop = true;
      clearTimeout(timer);
      clearTimeout(effectTimerRef.current);
      ws?.close();
      wsRef.current = null;
      if (frameUrlRef.current) {
        URL.revokeObjectURL(frameUrlRef.current);
        frameUrlRef.current = "";
      }
    };
  }, [agentId, enabled]);

  const sendWs = useCallback((payload: unknown) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
  }, []);

  return { status, setStatus, image, setImage, frameUrl, setFrameUrl, actions, setActions, activeEffect, sendWs };
}

// ================================================================ Action overlay (no DOM injection)
function ActionOverlay({ action }: { action: BrowserActionEvent | null }) {
  if (!action?.rect) return null;
  const r = action.rect;
  const isClick = action.kind === "click" || action.kind === "hover";
  const isType = action.kind === "type" || action.kind === "fill_login" || action.kind === "fill_code" || action.kind === "select";
  if (!isClick && !isType) return null;

  const leftPct = (r.x / SCREEN_W) * 100;
  const topPct = (r.y / SCREEN_H) * 100;
  const widthPct = (r.width / SCREEN_W) * 100;
  const heightPct = (r.height / SCREEN_H) * 100;

  if (isClick) {
    const cx = ((r.x + r.width / 2) / SCREEN_W) * 100;
    const cy = ((r.y + r.height / 2) / SCREEN_H) * 100;
    return (
      <div className="browser-overlay" aria-hidden="true">
        <span key={action.id} className="browser-click-ring" style={{ left: `${cx}%`, top: `${cy}%` }} />
      </div>
    );
  }

  return (
    <div className="browser-overlay" aria-hidden="true">
      <div
        key={action.id}
        className="browser-caret-box"
        style={{
          left: `${leftPct}%`,
          top: `${topPct}%`,
          width: `${Math.max(2, widthPct)}%`,
          height: `${Math.max(2.5, heightPct)}%`,
        }}
      >
        <i className="browser-caret-bar" />
        {!action.masked && action.preview && <span className="browser-caret-tag">{action.preview}</span>}
      </div>
    </div>
  );
}

// ================================================================ Shared BrowserPanel
export interface BrowserPanelProps {
  agent: Agent;
  tabs?: Agent[];
  onSelectTab?: (agentId: string) => void;
  variant: "chat" | "profile";
  chatId?: string;
  onClose?: () => void;
  onPopOut?: () => void;
  focusControlSeq?: number;
  sheetExpanded?: boolean;
  onToggleSheetExpand?: () => void;
  onInfoLoaded?: (info: { logins: WebsiteLogin[] }) => void;
}

export function BrowserPanel({
  agent,
  tabs,
  onSelectTab,
  variant,
  chatId,
  onClose,
  onPopOut,
  focusControlSeq = 0,
  sheetExpanded = false,
  onToggleSheetExpand,
  onInfoLoaded,
}: BrowserPanelProps) {
  const { me, isBuilder, fail, toast, setPipBrowser } = useStore();
  const phone = usePhone();
  const [availability, setAvailability] = useState<BrowserAvailability | null>(null);
  const [forbidden, setForbidden] = useState("");
  const [busy, setBusy] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const stageRef = useRef<HTMLDivElement>(null);
  const takeControlRef = useRef<HTMLButtonElement>(null);
  const lastMoveAt = useRef(0);
  const grabStartY = useRef<number | null>(null);
  const onInfoLoadedRef = useRef(onInfoLoaded);
  onInfoLoadedRef.current = onInfoLoaded;

  const { status, setStatus, image: streamImage, setImage: setStreamImage, frameUrl, setFrameUrl, actions, setActions, activeEffect, sendWs } = useBrowserStream({
    agentId: agent.id,
    mode: "panel",
    enabled: !forbidden,
    initialStatus: agent.browser ?? EMPTY_STATUS,
    onError: (msg) => toast(msg, true),
  });

  useBus((e) => {
    if (e.type === "browser_image" && e.image) {
      setStreamImage(e.image as BrowserImageStatus);
      setAvailability((cur) => (cur ? { ...cur, image: e.image as BrowserImageStatus } : cur));
    }
  });

  const loadInfo = useCallback(async () => {
    try {
      const r = await api.get<{
        status: BrowserStatus;
        availability: BrowserAvailability;
        logins?: WebsiteLogin[];
        actions?: BrowserActionEvent[];
      }>(`/api/agents/${agent.id}/browser`);
      setStatus(r.status);
      setAvailability(r.availability);
      if (Array.isArray(r.actions) && r.actions.length) setActions(r.actions);
      onInfoLoadedRef.current?.({ logins: r.logins ?? [] });
      setForbidden("");
    } catch (e: any) {
      if (e?.status === 403) setForbidden(e.message || "You can only view this browser while the agent is working in one of your chats.");
      else fail(e);
    }
  }, [agent.id, fail, setActions, setStatus]);

  useEffect(() => {
    setPasteOpen(false);
    setPasteText("");
    setForbidden("");
    void loadInfo();
  }, [agent.id, loadInfo]);

  // Focus "Take control" when opened from a "needs you in the browser" card
  useEffect(() => {
    if (!focusControlSeq) return;
    const t = window.setTimeout(() => {
      takeControlRef.current?.focus();
    }, 80);
    return () => clearTimeout(t);
  }, [focusControlSeq, status.state]);

  // Escape exits paste box, full screen, or closes chat panel
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector(".vm-sheet.vm-call, .lightbox, .overlay")) return;
      if (pasteOpen) {
        setPasteOpen(false);
        return;
      }
      if (fullscreen) {
        setFullscreen(false);
        return;
      }
      if (variant === "chat" && onClose && !(document.activeElement instanceof HTMLTextAreaElement) && !(document.activeElement instanceof HTMLInputElement)) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fullscreen, onClose, pasteOpen, variant]);

  const running = status.state !== "stopped" && status.state !== "error";
  const imageStatus = streamImage ?? availability?.image ?? null;
  const buildingImage = !running && imageStatus?.state === "building";
  const inControl = status.state === "control" && status.controlBy?.userId === me.id;
  const otherControl = status.state === "control" && !!status.controlBy && status.controlBy.userId !== me.id;
  const badge = browserStateLabel(status, me.id, agent.name, imageStatus);
  const isHttps = status.url.startsWith("https://");

  const startBrowser = async () => {
    setBusy(true);
    try {
      const r = await api.post<{ status: BrowserStatus }>(`/api/agents/${agent.id}/browser/start`);
      setStatus(r.status);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const stopBrowser = async () => {
    setBusy(true);
    try {
      const r = await api.post<{ status: BrowserStatus }>(`/api/agents/${agent.id}/browser/stop`);
      setStatus(r.status);
      setFrameUrl("");
      toast("Browser stopped");
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const clearData = async () => {
    if (!confirm(`Clear saved cookies and sign-ins for ${agent.name}? The browser will stop.`)) return;
    setBusy(true);
    try {
      const r = await api.post<{ status: BrowserStatus }>(`/api/agents/${agent.id}/browser/clear`);
      setStatus(r.status);
      setFrameUrl("");
      toast("Browser data cleared");
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const toggleControl = async (take: boolean) => {
    try {
      const r = await api.post<{ status: BrowserStatus }>(`/api/agents/${agent.id}/browser/control`, { action: take ? "take" : "release" });
      setStatus(r.status);
      if (take) {
        setTimeout(() => stageRef.current?.focus(), 40);
      } else {
        setPasteOpen(false);
      }
    } catch (e) {
      fail(e);
    }
  };

  const handlePopOut = () => {
    setFullscreen(false);
    setPipBrowser({ agentId: agent.id, chatId: chatId || status.chatId });
    onPopOut?.();
  };

  const toScreenCoords = (clientX: number, clientY: number): { x: number; y: number } => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
    const x = Math.round(((clientX - rect.left) / rect.width) * SCREEN_W);
    const y = Math.round(((clientY - rect.top) / rect.height) * SCREEN_H);
    return { x: Math.max(0, Math.min(SCREEN_W, x)), y: Math.max(0, Math.min(SCREEN_H, y)) };
  };

  const onMouse = (type: "mouseMoved" | "mousePressed" | "mouseReleased", e: RME) => {
    if (!inControl) return;
    if (type === "mouseMoved") {
      const t = Date.now();
      if (t - lastMoveAt.current < 45) return;
      lastMoveAt.current = t;
    } else {
      e.preventDefault();
      stageRef.current?.focus();
    }
    const { x, y } = toScreenCoords(e.clientX, e.clientY);
    sendWs({
      type: "input",
      event: {
        kind: "mouse",
        type,
        x,
        y,
        button: type === "mouseMoved" ? "none" : mouseButtonName(e.button),
        clickCount: type === "mouseMoved" ? 0 : Math.max(1, e.detail || 1),
        modifiers: modifiersFrom(e),
      },
    });
  };

  const onWheel = (e: RWE) => {
    if (!inControl) return;
    e.preventDefault();
    const { x, y } = toScreenCoords(e.clientX, e.clientY);
    sendWs({
      type: "input",
      event: { kind: "mouse", type: "mouseWheel", x, y, deltaX: Math.round(e.deltaX), deltaY: Math.round(e.deltaY), modifiers: modifiersFrom(e) },
    });
  };

  const onTouch = (type: "touchStart" | "touchMove" | "touchEnd", e: RTE) => {
    if (!inControl) return;
    e.preventDefault();
    const list = type === "touchEnd" ? e.changedTouches : e.touches;
    const touchPoints = Array.from(list).map((t) => ({ ...toScreenCoords(t.clientX, t.clientY), id: t.identifier }));
    sendWs({ type: "input", event: { kind: "touch", type, touchPoints } });
  };

  const onKey = (type: "keyDown" | "keyUp", e: RKE) => {
    if (!inControl) return;
    if (e.key === "Escape" && (fullscreen || pasteOpen)) return;
    e.preventDefault();
    const printable = type === "keyDown" && e.key.length === 1 && !e.ctrlKey && !e.metaKey;
    sendWs({
      type: "input",
      event: {
        kind: "key",
        type,
        key: e.key,
        code: e.code,
        text: printable ? e.key : undefined,
        keyCode: e.keyCode || 0,
        modifiers: modifiersFrom(e),
      },
    });
  };

  const submitPaste = () => {
    if (!pasteText) return;
    sendWs({ type: "input", event: { kind: "paste", text: pasteText } });
    setPasteText("");
    setPasteOpen(false);
    toast("Text pasted into page");
  };

  const recentStrip = actions.slice(-4).reverse();
  const isChat = variant === "chat";

  if (forbidden) {
    return (
      <div className={isChat ? "browser-shell in-chat" : "browser-card"}>
        {isChat && onClose && (
          <div className="browser-panel-head">
            <AgentAv a={agent} size={28} dot={false} />
            <b className="ellip">{agent.name}</b>
            <button type="button" className="btn icon ghost sm" style={{ marginLeft: "auto" }} aria-label="Close browser" onClick={onClose}>
              <Icon n="x" size="sm" />
            </button>
          </div>
        )}
        <div className="browser-empty">
          <Icon n="lock" />
          <p>{forbidden}</p>
        </div>
      </div>
    );
  }

  return (
    <div
      className={
        "browser-shell" +
        (isChat ? " in-chat" : "") +
        (fullscreen ? " fullscreen" : "") +
        (isChat && phone && sheetExpanded ? " expanded" : "")
      }
      data-browser-panel={agent.id}
    >
      {isChat && tabs && tabs.length > 1 && (
        <div className="browser-agent-tabs" role="tablist" aria-label="Agent browsers">
          {tabs.map((a) => {
            const on = a.id === agent.id;
            const live = a.browser?.state === "browsing" || a.browser?.state === "control" || !!a.browser?.needsPerson;
            return (
              <button
                key={a.id}
                type="button"
                role="tab"
                aria-selected={on}
                className={"browser-agent-tab" + (on ? " on" : "")}
                onClick={() => onSelectTab?.(a.id)}
              >
                <AgentAv a={a} size={20} dot={false} />
                <span className="ellip">{a.name}</span>
                {live && <i className="browser-tab-dot" aria-hidden="true" />}
              </button>
            );
          })}
        </div>
      )}

      {isChat && (
        <div className="browser-panel-head">
          <AgentAv a={agent} size={28} dot={false} />
          <div className="browser-panel-who">
            <b className="ellip">{agent.name}</b>
            <span className={`status ${badge.cls}`}>{badge.text}</span>
          </div>
          <div className="browser-panel-tools">
            {running && !phone && (
              <button
                type="button"
                className="btn icon ghost sm"
                aria-label="Pop out mini view"
                title="Pop out mini view"
                onClick={handlePopOut}
              >
                <Icon n="pip" size="sm" />
              </button>
            )}
            {running && !phone && (
              <button
                type="button"
                className="btn icon ghost sm"
                aria-label={fullscreen ? "Exit full screen" : "Full screen"}
                title={fullscreen ? "Exit full screen" : "Full screen"}
                onClick={() => setFullscreen((v) => !v)}
              >
                <Icon n={fullscreen ? "collapse" : "expand"} size="sm" />
              </button>
            )}
            {onClose && (
              <button type="button" className="btn icon ghost sm" aria-label="Close browser" title="Close" onClick={onClose}>
                <Icon n="x" size="sm" />
              </button>
            )}
          </div>
        </div>
      )}

      <div className="browser-bar">
        <div className="browser-nav">
          <button
            type="button"
            className="btn icon ghost sm"
            aria-label="Back"
            title="Back"
            disabled={!inControl}
            onClick={() => sendWs({ type: "input", event: { kind: "back" } })}
          >
            <Icon n="left" size="sm" />
          </button>
          <button
            type="button"
            className="btn icon ghost sm"
            aria-label="Reload"
            title="Reload"
            disabled={!inControl}
            onClick={() => sendWs({ type: "input", event: { kind: "reload" } })}
          >
            <Icon n="refresh" size="sm" />
          </button>
        </div>
        <div className="browser-url" title={status.url || "No page open"}>
          {isHttps ? <Icon n="lock" size="sm" className="browser-lock" /> : <Icon n="globe" size="sm" className="muted" />}
          <span className="ellip">{status.url || "No page open"}</span>
        </div>
        {!isChat && <span className={`status ${badge.cls}`}>{badge.text}</span>}
        {!isChat && running && !phone && (
          <button
            type="button"
            className="btn icon ghost sm"
            aria-label="Pop out mini view"
            title="Pop out mini view"
            onClick={handlePopOut}
          >
            <Icon n="pip" size="sm" />
          </button>
        )}
        {!isChat && running && (
          <button
            type="button"
            className="btn icon ghost sm browser-fs-btn"
            aria-label={fullscreen ? "Exit full screen" : "Full screen"}
            title={fullscreen ? "Exit full screen" : "Full screen"}
            onClick={() => setFullscreen((v) => !v)}
          >
            <Icon n={fullscreen ? "collapse" : "expand"} size="sm" />
          </button>
        )}
      </div>

      <div className={"browser-viewport" + (isChat || fullscreen ? " fitted" : "")}>
        <div
          ref={stageRef}
          className={"browser-stage" + (inControl ? " controlled" : "")}
          tabIndex={inControl ? 0 : -1}
          role={inControl ? "application" : "region"}
          aria-label={inControl ? `${agent.name} browser, you are in control` : `${agent.name} browser live view`}
          onMouseMove={(e) => onMouse("mouseMoved", e)}
          onMouseDown={(e) => onMouse("mousePressed", e)}
          onMouseUp={(e) => onMouse("mouseReleased", e)}
          onWheel={onWheel}
          onTouchStart={(e) => onTouch("touchStart", e)}
          onTouchMove={(e) => onTouch("touchMove", e)}
          onTouchEnd={(e) => onTouch("touchEnd", e)}
          onKeyDown={(e) => onKey("keyDown", e)}
          onKeyUp={(e) => onKey("keyUp", e)}
          onContextMenu={(e) => inControl && e.preventDefault()}
        >
          {availability && !availability.available ? (
            <div className="browser-empty">
              <Icon n="globe" />
              <p>{availability.reason}</p>
            </div>
          ) : buildingImage ? (
            <div className="browser-empty browser-building" role="status" aria-live="polite">
              <span className="browser-build-spin" aria-hidden="true" />
              <p>Getting the browser ready. This takes about two minutes the first time.</p>
              {imageStatus?.step && <div className="small muted">{imageStatus.step}</div>}
            </div>
          ) : !running ? (
            <div className="browser-empty">
              <Icon n="globe" />
              <p>Start the browser to watch live or sign in for {agent.name}.</p>
              <button type="button" className="btn primary" disabled={busy} onClick={startBrowser}>
                <Icon n="play" size="sm" />
                Start
              </button>
            </div>
          ) : status.state === "starting" ? (
            <div className="browser-empty">
              <Icon n="refresh" />
              <p>Starting the browser</p>
            </div>
          ) : frameUrl ? (
            <>
              <img src={frameUrl} alt={`${agent.name} browser view`} draggable={false} className="browser-frame" />
              {!inControl && <ActionOverlay action={activeEffect} />}
            </>
          ) : (
            <div className="browser-empty">
              <Icon n="monitor" />
              <p>Connecting to live screen</p>
            </div>
          )}
          {otherControl && (
            <div className="browser-banner" role="status">
              {status.controlBy?.userName} is in control
            </div>
          )}
        </div>
      </div>

      {inControl && pasteOpen && (
        <div className="browser-paste">
          <input
            className="input sm grow"
            value={pasteText}
            onChange={(e) => setPasteText(e.target.value)}
            placeholder="Paste text to type into the page"
            aria-label="Paste text"
            autoFocus
            onKeyDown={(e) => {
              if (e.key === "Enter") submitPaste();
              if (e.key === "Escape") setPasteOpen(false);
            }}
          />
          <button type="button" className="btn sm primary" disabled={!pasteText} onClick={submitPaste}>
            Send
          </button>
          <button type="button" className="btn sm ghost" onClick={() => setPasteOpen(false)}>
            Cancel
          </button>
        </div>
      )}

      <div className="browser-actions">
        {running && status.state !== "starting" && (
          <>
            {inControl ? (
              <>
                <button type="button" className="btn sm accent" onClick={() => toggleControl(false)}>
                  Give back
                </button>
                <button type="button" className="btn sm soft" onClick={() => setPasteOpen((v) => !v)}>
                  Paste text
                </button>
              </>
            ) : (
              <button
                ref={takeControlRef}
                type="button"
                className="btn sm primary"
                disabled={otherControl}
                onClick={() => toggleControl(true)}
              >
                <Icon n="hand" size="sm" />
                Take control
              </button>
            )}
          </>
        )}
        {!isChat && (
          <div className="browser-actions-right">
            {isBuilder && running && (
              <button type="button" className="btn sm soft" disabled={busy} onClick={stopBrowser}>
                Stop
              </button>
            )}
            {isBuilder && (!availability || availability.available) && (
              <button type="button" className="btn sm ghost" disabled={busy} onClick={clearData}>
                Clear browser data
              </button>
            )}
          </div>
        )}
      </div>

      {recentStrip.length > 0 && (
        <div className="browser-activity" aria-label="Recent browser actions">
          {recentStrip.map((act, i) => (
            <div key={act.id} className={"browser-act-row" + (i === 0 ? " latest" : "")}>
              <i className="browser-act-dot" aria-hidden="true" />
              <span className="browser-act-text ellip">
                {act.text}
                {!act.masked && act.preview ? `: ${act.preview}` : ""}
              </span>
              <time className="browser-act-time num">{hhmm(act.ts)}</time>
            </div>
          ))}
        </div>
      )}

      {isChat && phone && onToggleSheetExpand && (
        <button
          type="button"
          className="browser-sheet-grabber"
          aria-label={sheetExpanded ? "Collapse browser panel" : "Expand browser to full screen"}
          aria-expanded={sheetExpanded}
          onClick={onToggleSheetExpand}
          onTouchStart={(e) => {
            grabStartY.current = e.touches[0]?.clientY ?? null;
          }}
          onTouchEnd={(e) => {
            if (grabStartY.current === null) return;
            const endY = e.changedTouches[0]?.clientY ?? grabStartY.current;
            const dy = endY - grabStartY.current;
            grabStartY.current = null;
            if (dy > 36 && !sheetExpanded) onToggleSheetExpand();
            else if (dy < -36 && sheetExpanded) onToggleSheetExpand();
          }}
        >
          <span className="browser-grab-pill" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

// ================================================================ Pinned live thumbnail card in chat
export function BrowserThumbnailCard({
  agent,
  collapsed,
  onOpen,
  onDismiss,
}: {
  agent: Agent;
  collapsed: boolean;
  onOpen: () => void;
  onDismiss: () => void;
}) {
  const { status, frameUrl } = useBrowserStream({
    agentId: agent.id,
    mode: "thumb",
    enabled: !collapsed,
    initialStatus: agent.browser ?? EMPTY_STATUS,
  });

  const liveStatus = status.state !== "stopped" ? status : (agent.browser ?? status);
  const host = hostDisplay(liveStatus.url);
  const pageTitle = liveStatus.title || host || "Browser";
  const doing = liveStatus.needsPerson
    ? `${agent.name} needs you`
    : liveStatus.state === "control"
      ? `${liveStatus.controlBy?.userName ?? "Someone"} is in control`
      : liveStatus.currentAction?.text || (liveStatus.state === "starting" ? "Starting browser" : liveStatus.state === "browsing" ? "Browsing" : "Idle");

  if (collapsed) {
    return (
      <div className="browser-thumb-bar" role="region" aria-label={`${agent.name} browser active`}>
        <button type="button" className="browser-thumb-bar-main" onClick={onOpen}>
          <i className="browser-pulse-dot" aria-hidden="true" />
          <AgentAv a={agent} size={22} dot={false} />
          <b className="ellip">{agent.name}</b>
          <span className="browser-thumb-doing ellip">{doing}</span>
        </button>
        <button type="button" className="btn sm primary" onClick={onOpen}>
          Open
        </button>
      </div>
    );
  }

  return (
    <div className="browser-thumb-card" role="region" aria-label={`${agent.name} browser preview`}>
      <button type="button" className="browser-thumb-preview" onClick={onOpen} aria-label={`Open ${agent.name}'s browser`}>
        {frameUrl ? (
          <img src={frameUrl} alt={`${agent.name} live browser preview`} draggable={false} />
        ) : (
          <span className="browser-thumb-placeholder">
            <Icon n="globe" size="sm" />
          </span>
        )}
        <i className="browser-pulse-dot live-corner" aria-hidden="true" />
      </button>
      <div className="browser-thumb-info">
        <div className="browser-thumb-top">
          <AgentAv a={agent} size={20} dot={false} />
          <b className="ellip">{pageTitle}</b>
          {host && host !== pageTitle && <span className="browser-thumb-host ellip">{host}</span>}
        </div>
        <div className="browser-thumb-sub ellip">
          <i className="browser-pulse-dot" aria-hidden="true" />
          <span>{doing}</span>
        </div>
      </div>
      <div className="browser-thumb-actions">
        <button type="button" className="btn sm primary" onClick={onOpen}>
          Open
        </button>
        <button
          type="button"
          className="btn icon ghost sm"
          aria-label="Minimize browser preview"
          title="Minimize"
          onClick={onDismiss}
        >
          <Icon n="x" size="sm" />
        </button>
      </div>
    </div>
  );
}

// ================================================================ Picture-in-picture floating mini view
export function BrowserPip() {
  const { pipBrowser, setPipBrowser, agent, go, me } = useStore();
  const ag = pipBrowser ? agent(pipBrowser.agentId) : undefined;
  const { status, frameUrl } = useBrowserStream({
    agentId: ag?.id ?? "",
    mode: "thumb",
    enabled: !!ag,
    initialStatus: ag?.browser ?? EMPTY_STATUS,
  });

  useEffect(() => {
    if (!pipBrowser) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !document.querySelector(".vm-sheet.vm-call, .lightbox, .overlay")) {
        setPipBrowser(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pipBrowser, setPipBrowser]);

  if (!pipBrowser || !ag) return null;
  const liveStatus = status.state !== "stopped" ? status : (ag.browser ?? status);
  const badge = browserStateLabel(liveStatus, me.id, ag.name);
  const host = hostDisplay(liveStatus.url);
  const doing = liveStatus.needsPerson
    ? `${ag.name} needs you`
    : liveStatus.currentAction?.text || host || badge.text;

  const expand = () => {
    const cid = pipBrowser.chatId || liveStatus.chatId;
    setPipBrowser(null);
    if (cid) go(chatUrlWithBrowser(cid, ag.id));
    else go(`/agents/${ag.id}/browser`);
  };

  return (
    <div className="browser-pip" role="dialog" aria-label={`${ag.name} mini browser view`}>
      <div className="browser-pip-head">
        <AgentAv a={ag} size={22} dot={false} />
        <b className="ellip">{ag.name}</b>
        <span className={`status ${badge.cls}`}>{badge.text}</span>
        <div className="browser-pip-btns">
          <button type="button" className="btn icon ghost sm" aria-label="Open full browser panel" title="Open panel" onClick={expand}>
            <Icon n="expand" size="sm" />
          </button>
          <button type="button" className="btn icon ghost sm" aria-label="Close mini view" title="Close" onClick={() => setPipBrowser(null)}>
            <Icon n="x" size="sm" />
          </button>
        </div>
      </div>
      <button type="button" className="browser-pip-stage" onClick={expand} aria-label={`Expand ${ag.name}'s browser`}>
        {frameUrl ? (
          <img src={frameUrl} alt={`${ag.name} browser mini view`} draggable={false} />
        ) : (
          <span className="browser-pip-empty">
            <Icon n="monitor" />
          </span>
        )}
      </button>
      <div className="browser-pip-foot ellip">
        <i className="browser-pulse-dot" aria-hidden="true" />
        <span className="ellip">{doing}</span>
      </div>
    </div>
  );
}

// ================================================================ Agent Profile -> Browser tab
export function AgentBrowserTab({ agent }: { agent: Agent }) {
  const { isBuilder, go } = useStore();
  const [logins, setLogins] = useState<WebsiteLogin[]>([]);

  useEffect(() => {
    setLogins([]);
  }, [agent.id]);

  return (
    <div className="col" style={{ gap: 18 }}>
      <BrowserPanel agent={agent} variant="profile" onInfoLoaded={({ logins: l }) => setLogins(l)} />
      <div>
        <div className="row" style={{ marginBottom: 8 }}>
          <div className="sect" style={{ margin: 0 }}>
            Website logins
          </div>
          {isBuilder && (
            <button type="button" className="btn sm ghost" style={{ marginLeft: "auto" }} onClick={() => go("/settings/logins")}>
              Manage logins
            </button>
          )}
        </div>
        <div className="group">
          {logins.length === 0 ? (
            <div className="it small muted">No website logins are shared with {agent.name}.</div>
          ) : (
            logins.map((l) => (
              <div key={l.id} className="it">
                <span className="ic">
                  <Icon n="lock" size="sm" />
                </span>
                <div className="grow" style={{ minWidth: 0 }}>
                  <div className="row" style={{ gap: 8 }}>
                    <b style={{ fontWeight: 600 }}>{l.name}</b>
                    {l.hasTotp && <span className="totp-pill">2FA</span>}
                  </div>
                  <div className="small muted ellip">
                    {l.host} · {l.username}
                  </div>
                </div>
                <span className="small muted">{l.lastUsedAt ? ago(l.lastUsedAt) : "Never used"}</span>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
