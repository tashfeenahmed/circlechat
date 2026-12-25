// SPDX-License-Identifier: AGPL-3.0-only
// Full-screen phone-call voice mode screen and minimised floating call bar for single-agent chats.
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { api, type Agent, type Message } from "../api.ts";
import { useBus, usePhone, useStore } from "../store.tsx";
import { AgentAv, COLOURS, Icon } from "./ui.tsx";
import {
  MIC_PRIVACY_NOTICE,
  MicLevelMonitor,
  VoiceModeSession,
  createBrowserVoiceDriver,
  formatCallTimer,
  formatElapsedShort,
  hasSeenMicNotice,
  isDictationShortcut,
  markdownToSpeech,
  markMicNoticeSeen,
  resolveRecognitionLang,
  type VoiceEndReason,
  type VoiceModeSnapshot,
} from "./voice.ts";

const CALL_ENDED_DISPLAY_MS = 1_000;

function hexToRgb(hex: string): string {
  const clean = hex.replace(/^#/, "");
  if (clean.length !== 6) return "47, 87, 245";
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  if ([r, g, b].some((n) => Number.isNaN(n))) return "47, 87, 245";
  return `${r}, ${g}, ${b}`;
}

function stateLine(snap: VoiceModeSnapshot, agentName: string): string {
  switch (snap.state) {
    case "calling":
      return `Calling ${agentName}`;
    case "listening":
      return "Listening";
    case "thinking":
      return "Thinking";
    case "speaking":
      return "Speaking";
    case "muted":
      return "Muted";
    case "approval":
      return "Needs your approval";
    case "ended":
      return `Call ended · ${formatElapsedShort(snap.elapsedMs)}`;
    default:
      return "";
  }
}

export function VoiceModeSheet({
  chatId,
  agent,
  onClose,
  onMinimisedChange,
}: {
  chatId: string;
  agent: Agent;
  onClose: (reason: VoiceEndReason) => void;
  onMinimisedChange?: (minimised: boolean) => void;
}) {
  const { me, voiceSettings, toast } = useStore();
  const phone = usePhone();
  const [snap, setSnap] = useState<VoiceModeSnapshot>({
    state: "calling",
    userCaption: "",
    userInterim: false,
    agentCaption: "",
    approvalNote: "",
    error: "",
    endReason: "",
    elapsedMs: 0,
    minimised: false,
  });
  const [showPrivacy] = useState(() => {
    if (hasSeenMicNotice(me.id)) return false;
    markMicNoticeSeen(me.id);
    return true;
  });

  const sessionRef = useRef<VoiceModeSession | null>(null);
  const micMonitorRef = useRef<MicLevelMonitor | null>(null);
  const ringRef = useRef<HTMLDivElement>(null);
  const lastSentTsRef = useRef<number>(Date.now());
  const closeTimerRef = useRef<number | undefined>(undefined);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onMinRef = useRef(onMinimisedChange);
  onMinRef.current = onMinimisedChange;
  const endBtnRef = useRef<HTMLButtonElement>(null);

  const glowRgb = useMemo(() => hexToRgb(COLOURS[agent.colour]?.hex ?? "#2F57F5"), [agent.colour]);
  const callStyle = useMemo(() => ({ "--vm-rgb": glowRgb }) as CSSProperties, [glowRgb]);

  useEffect(() => {
    onMinRef.current?.(snap.minimised);
  }, [snap.minimised]);

  useEffect(() => {
    api.post(`/api/chats/${chatId}/warm`).catch(() => undefined);
    const session = new VoiceModeSession({
      driver: createBrowserVoiceDriver(),
      agentName: agent.name,
      lang: resolveRecognitionLang(voiceSettings.recognitionLang),
      voiceUri: voiceSettings.voiceUri,
      rate: voiceSettings.rate,
      onSend: async (body) => {
        lastSentTsRef.current = Date.now() - 1_000;
        const res = await api.post<{ message?: Message }>(`/api/chats/${chatId}/messages`, { body });
        if (res?.message?.ts && res.message.ts < lastSentTsRef.current) lastSentTsRef.current = res.message.ts;
      },
      onChange: setSnap,
      onEnd: (reason) => {
        micMonitorRef.current?.stop();
        if (reason === "no_speech") toast("Voice mode ended after 2 minutes with no speech.");
        else if (reason === "tab_hidden") toast("Voice mode ended while the tab was in the background.");
        if (reason === "navigation") {
          onCloseRef.current(reason);
          return;
        }
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = window.setTimeout(() => {
          onCloseRef.current(reason);
        }, CALL_ENDED_DISPLAY_MS);
      },
    });
    sessionRef.current = session;
    session.start();
    requestAnimationFrame(() => endBtnRef.current?.focus());

    const onVis = () => session.onVisibilityChange(document.hidden);
    const onKey = (e: KeyboardEvent) => {
      if (session.snapshot.state === "ended") return;
      if (e.key === "Escape" && !session.snapshot.minimised) {
        e.preventDefault();
        e.stopImmediatePropagation();
        session.end("escape");
        return;
      }
      if (isDictationShortcut(e)) {
        e.preventDefault();
        if (session.snapshot.state === "speaking") session.interrupt();
        else session.toggleMute();
      }
    };
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("keydown", onKey, true);
    return () => {
      clearTimeout(closeTimerRef.current);
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("keydown", onKey, true);
      micMonitorRef.current?.stop();
      micMonitorRef.current = null;
      session.end("navigation");
      sessionRef.current = null;
      onMinRef.current?.(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatId, agent.id, agent.name]);

  // Drive the avatar ring from the live microphone level while listening (using the analyser from part 1).
  useEffect(() => {
    const active = snap.state === "listening" && !snap.minimised;
    if (!active) {
      micMonitorRef.current?.stop();
      if (ringRef.current) ringRef.current.style.setProperty("--vm-lvl", "0");
      return;
    }
    const reduced = typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!micMonitorRef.current) micMonitorRef.current = new MicLevelMonitor();
    const mon = micMonitorRef.current;
    void mon.start();
    let rafId = 0;
    let stopped = false;
    const tick = () => {
      if (stopped) return;
      const lvl = reduced ? 0.15 : mon.readLevel(Date.now());
      if (ringRef.current) ringRef.current.style.setProperty("--vm-lvl", lvl.toFixed(3));
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => {
      stopped = true;
      cancelAnimationFrame(rafId);
      mon.stop();
      if (ringRef.current) ringRef.current.style.setProperty("--vm-lvl", "0");
    };
  }, [snap.state, snap.minimised]);

  useEffect(() => {
    sessionRef.current?.updateVoiceSettings({
      lang: resolveRecognitionLang(voiceSettings.recognitionLang),
      voiceUri: voiceSettings.voiceUri,
      rate: voiceSettings.rate,
    });
  }, [voiceSettings.recognitionLang, voiceSettings.voiceUri, voiceSettings.rate]);

  useBus((e) => {
    const session = sessionRef.current;
    if (!session) return;
    if (e.type === "message" && e.chatId === chatId && e.message.ts > lastSentTsRef.current) {
      if (e.message.kind === "approval" || e.message.kind === "plan" || e.message.kind === "schedule" || e.message.kind === "browser_help" || e.message.kind === "connect" || e.message.kind === "agent_setup") {
        session.onAgentNeedsApproval();
        return;
      }
      if (e.message.kind === "error") {
        session.onAgentError(e.message.body);
        return;
      }
      if (e.message.authorType === "agent" && e.message.authorId === agent.id && e.message.kind === "text" && !e.message.meta?.interim) {
        session.onAgentReply(e.message.body);
      }
      return;
    }
    if (e.type === "approval" && e.approval.chatId === chatId) {
      if (e.approval.state === "pending" && e.approval.createdAt >= lastSentTsRef.current - 5_000) {
        session.onAgentNeedsApproval();
      } else if (e.approval.state !== "pending") {
        session.onApprovalResolved();
      }
    }
  });

  const isMuted = snap.state === "muted";
  const isSpeaking = snap.state === "speaking";
  const isEnded = snap.state === "ended";
  const isCalling = snap.state === "calling";
  const agentCaptionPlain = useMemo(() => (snap.agentCaption ? markdownToSpeech(snap.agentCaption) || snap.agentCaption : ""), [snap.agentCaption]);
  const userIsOlder = Boolean(snap.agentCaption && (snap.state === "speaking" || (snap.state === "listening" && !snap.userInterim)));
  const agentIsOlder = Boolean(snap.userCaption && (snap.state === "thinking" || (snap.state === "listening" && snap.userInterim)));

  // Minimised floating call bar over the chat while the call continues
  if (snap.minimised && !isEnded) {
    return (
      <div className={`vm-call-bar st-${snap.state}`} role="region" aria-label={`Active call with ${agent.name}`} style={callStyle}>
        <button
          type="button"
          className="vm-call-bar-main"
          aria-label={`Return to call with ${agent.name}`}
          onClick={() => sessionRef.current?.restore()}
        >
          <span className="vm-call-bar-av">
            <AgentAv a={agent} size={28} dot={false} />
            <i className="vm-call-bar-dot" aria-hidden="true" />
          </span>
          <span className="vm-call-bar-meta">
            <b>{agent.name}</b>
            <span className="vm-call-bar-state">{stateLine(snap, agent.name)}</span>
          </span>
          <span className="vm-call-bar-timer num">{formatCallTimer(snap.elapsedMs)}</span>
          <span className="vm-call-bar-ret">Return</span>
        </button>
        <button
          type="button"
          className="vm-call-bar-end"
          aria-label="End call"
          title="End call"
          onClick={() => sessionRef.current?.end("user")}
        >
          <Icon n="phone-off" size="sm" />
        </button>
      </div>
    );
  }

  return (
    <div
      className={`vm-sheet vm-call st-${snap.state}`}
      role="dialog"
      aria-modal="true"
      aria-label={`Voice call with ${agent.name}`}
      style={callStyle}
    >
      <div className="vm-call-head">
        <h2 className="vm-call-name">{agent.name}</h2>
        <div className="vm-call-status" role="status" aria-live="polite">
          {!isCalling && !isEnded && <span className="vm-call-timer num">{formatCallTimer(snap.elapsedMs)}</span>}
          {!isCalling && !isEnded && <span className="vm-call-sep" aria-hidden="true">·</span>}
          <span className="vm-call-state-text">{stateLine(snap, agent.name)}</span>
        </div>
      </div>

      <div className="vm-stage">
        <div ref={ringRef} className={`vm-ring st-${snap.state}`}>
          <span className="vm-ring-outer" aria-hidden="true" />
          <span className="vm-ring-inner" aria-hidden="true" />
          <div className="vm-halo">
            <AgentAv a={agent} size={phone ? 112 : 128} dot={false} />
          </div>
        </div>

        <div className="vm-captions">
          {snap.state === "approval" && (
            <div className="vm-approval" role="alert">
              <span className="vm-approval-ic">
                <Icon n="shield" />
              </span>
              <div className="vm-approval-body">
                <b>{snap.approvalNote || `${agent.name} needs your approval in the chat.`}</b>
              </div>
              <button type="button" className="vm-approval-btn" onClick={() => sessionRef.current?.minimise()}>
                Show chat
              </button>
            </div>
          )}

          {snap.error && (
            <div className="vm-err" role="alert">
              {snap.error}
            </div>
          )}

          {snap.userCaption && !isEnded && (
            <div className={"vm-cap vm-you" + (snap.userInterim ? " is-interim" : "") + (userIsOlder ? " is-older" : "")}>
              <span className="vm-cap-label">You</span>
              <div className="vm-cap-text">{snap.userCaption}</div>
            </div>
          )}

          {agentCaptionPlain && !isEnded && (
            <div className={"vm-cap vm-agent" + (agentIsOlder ? " is-older" : "")}>
              <span className="vm-cap-label">{agent.name}</span>
              <div className="vm-cap-text">{agentCaptionPlain}</div>
            </div>
          )}

          {!snap.userCaption && !agentCaptionPlain && !snap.error && snap.state === "listening" && (
            <div className="vm-hint">Speak naturally. Pause a moment to send to {agent.name}.</div>
          )}
        </div>
      </div>

      <div className="vm-foot">
        {showPrivacy && !isEnded && <div className="vm-privacy">{MIC_PRIVACY_NOTICE}</div>}
        <div className={"vm-controls" + (isEnded ? " is-ended" : "")}>
          <div className="vm-ctrl">
            <button
              type="button"
              className={"vm-round" + (isMuted ? " is-muted" : "")}
              aria-label={isMuted ? "Unmute" : "Mute"}
              aria-pressed={isMuted}
              title={isMuted ? "Unmute" : "Mute"}
              disabled={isEnded}
              onClick={() => sessionRef.current?.toggleMute()}
            >
              <Icon n={isMuted ? "micoff" : "mic"} size="lg" />
            </button>
            <span className="vm-ctrl-lbl">{isMuted ? "Unmute" : "Mute"}</span>
          </div>

          <div className="vm-ctrl">
            <button
              type="button"
              className={"vm-round vm-round-interrupt" + (isSpeaking ? " is-active" : "")}
              disabled={!isSpeaking || isEnded}
              aria-label="Interrupt"
              title="Stop speaking"
              onClick={() => sessionRef.current?.interrupt()}
            >
              <Icon n="stop" size="lg" />
            </button>
            <span className="vm-ctrl-lbl">Interrupt</span>
          </div>

          <div className="vm-ctrl">
            <button
              type="button"
              className="vm-round"
              aria-label="Show chat"
              title="Show chat"
              disabled={isEnded}
              onClick={() => sessionRef.current?.minimise()}
            >
              <Icon n="chat" size="lg" />
            </button>
            <span className="vm-ctrl-lbl">Show chat</span>
          </div>

          <div className="vm-ctrl">
            <button
              ref={endBtnRef}
              type="button"
              className="vm-round vm-round-end"
              aria-label="End"
              title="End call"
              disabled={isEnded}
              onClick={() => sessionRef.current?.end("user")}
            >
              <Icon n="phone-off" size="lg" />
            </button>
            <span className="vm-ctrl-lbl">End</span>
          </div>
        </div>
      </div>
    </div>
  );
}
