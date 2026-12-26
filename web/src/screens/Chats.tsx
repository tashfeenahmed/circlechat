// SPDX-License-Identifier: AGPL-3.0-only
// Chat list, conversation, composer with @mentions, group info drawer, new chat.
import { ApprovalWords, canApprove } from "../ui/approvalParts.tsx";
import { EventLogo, eventSettingsText } from "./Events.tsx";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent as RCE, type CSSProperties, type DragEvent as RDE, type KeyboardEvent as RKE, type MutableRefObject, type ReactNode, type TouchEvent as RTE } from "react";
import { api, loadTemplates, uploadChatFile, type Agent, type AgentTemplate, type AppEvent, type Approval, type Chat, type Doing, type Member, type Message, type MessageFile, type ReactionSummary, type Schedule, type Task } from "../api.ts";
import { attachmentKey, changeAttachments, dropAttachments, nextAttachmentId, onAttachments, pendingAttachments, shortFileName, type PendingAttachment } from "../attachments.ts";
import { clampDraft, MAX_DRAFT_LEN } from "../drafts.ts";
import { firstPhoneChat, isOwnWords, openedChatBefore, pickInitialChat, rememberChatOpened, startersToShow, type StarterTask } from "../starters.ts";
import { useBus, useStore, isPhone, usePhone } from "../store.tsx";
import { mentionPeople, type PersonHit } from "../mentionPeople.ts";
import { Lightbox, type LightboxImage } from "../ui/Lightbox.tsx";
import { Markdown, extractLocalMdImages } from "../ui/Markdown.tsx";
import { PagePreview, isPageFile } from "../ui/PagePreview.tsx";
import { plainMd } from "../ui/plainMd.ts";
import { VoiceModeSheet } from "../ui/VoiceModeSheet.tsx";
import { WaveformCanvas } from "../ui/Waveform.tsx";
import { BrowserPanel, BrowserThumbnailCard } from "./Browser.tsx";
import { AgentSetupCard, ConnectCard } from "./SetupCards.tsx";
import {
  THUMB_IDLE_HIDE_MS,
  chatUrlWithBrowser,
  clampPanelFraction,
  computePanelWidthPx,
} from "../ui/browserPrefs.ts";
import {
  DICTATION_SHORTCUT_LABEL,
  DictationController,
  MIC_PRIVACY_NOTICE,
  MicLevelMonitor,
  SpeechQueue,
  createBrowserVoiceDriver,
  formatElapsedShort,
  hasSeenMicNotice,
  insertAtCursor,
  isDictationShortcut,
  isSpeechRecognitionSupported,
  isSpeechSynthesisSupported,
  markMicNoticeSeen,
  resolveRecognitionLang,
  type DictationSnapshot,
} from "../ui/voice.ts";
import { WATCH_CHECK_LABEL, formatDateInZone, formatInZone, type WatchInterval } from "../schedule.ts";
import {
  AgentAv,
  Cluster,
  Empty,
  ConfirmWorkOnOwnModal,
  Filters,
  Icon,
  MemberAv,
  Modal,
  PersonAv,
  PriorityMark,
  StatusPill,
  UserAv,
  ago,
  dayLabel,
  formatBytes,
  hhmm,
  isImageMime,
  pressable,
  shortWhen,
  statusLabel,
  tintVars,
  vis,
  WorkingMark,
  withMentions,
  personName,
} from "../ui/ui.tsx";
import { WebSteps, WebUsed } from "../ui/webSteps.tsx";
import { SkillCard, SkillLabel, UsedSkills, useSkillPicker, withoutCommand } from "../ui/skillParts.tsx";

// ================================================================ list column
type ChatFilter = "all" | "groups" | "agents" | "people" | "outside";

export function chatTitle(c: Chat, agent: (id: string) => Agent | undefined): string {
  if (c.kind === "dm") {
    const a = c.members.find((m) => m.type === "agent");
    return (a && agent(a.id)?.name) || c.name;
  }
  return c.name;
}

export function ChatAvatar({ c, size = 48 }: { c: Chat; size?: number }) {
  const { agent } = useStore();
  if (c.kind === "dm") {
    const m = c.members.find((x) => x.type === "agent");
    if (m) return <AgentAv a={agent(m.id)} size={size} />;
  }
  return <Cluster members={c.members} size={size} />;
}

export function ChatList({ active }: { active?: string }) {
  const { chats, chatsLoaded, agent, user, me, go, drafts, typingDraftChatId, reloadChats, fail } = useStore();
  const phone = usePhone();
  const [filter, setFilter] = useState<ChatFilter>("all");
  const [q, setQ] = useState("");
  const [menu, setMenu] = useState<"" | "group" | "dm">("");
  const [rowMenu, setRowMenu] = useState<{ chatId: string; x: number; y: number } | null>(null);
  const rowMenuRef = useRef<HTMLDivElement>(null);
  const pressRef = useRef<number | undefined>(undefined);
  const longPressed = useRef(false);

  useEffect(() => {
    if (!rowMenu) return;
    const onDoc = (e: MouseEvent) => {
      if (!(e.target as HTMLElement | null)?.closest(".row-menu, .row-more")) setRowMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setRowMenu(null);
      document.querySelector<HTMLElement>(`[data-chat-id="${CSS.escape(rowMenu.chatId)}"] .row-more`)?.focus(); // back where the menu was opened
    };
    const onScroll = () => setRowMenu(null);
    document.addEventListener("mousedown", onDoc);
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, true);
    requestAnimationFrame(() => (rowMenuRef.current?.querySelector("button") as HTMLButtonElement | null)?.focus());
    return () => {
      document.removeEventListener("mousedown", onDoc);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [rowMenu]);

  const openMenuAt = (chatId: string, x: number, y: number) => {
    const clampedX = Math.max(8, Math.min(x, window.innerWidth - 196));
    const clampedY = Math.max(8, Math.min(y, window.innerHeight - 116));
    setRowMenu({ chatId, x: clampedX, y: clampedY });
  };
  const openMenuForButton = (chatId: string, btn: HTMLElement) => {
    const r = btn.getBoundingClientRect();
    openMenuAt(chatId, r.right - 184, r.bottom + 6);
  };

  const togglePin = async (c: Chat) => {
    setRowMenu(null);
    try {
      if (c.pinned) await api.del(`/api/chats/${c.id}/pin`);
      else await api.put(`/api/chats/${c.id}/pin`);
      await reloadChats();
    } catch (e) {
      fail(e);
    }
  };
  const markChatUnread = async (c: Chat) => {
    setRowMenu(null);
    try {
      await api.post(`/api/chats/${c.id}/unread`);
      await reloadChats();
    } catch (e) {
      fail(e);
    }
  };

  // Threads from Slack and Teams have their own filter, so they don't fill the list.
  const hasOutside = chats.some((c) => c.source);
  const shown = chats.filter((c) => {
    if (filter === "outside") return !!c.source;
    if (c.source && !c.pinned && c.id !== active) return false;
    const hasAgent = c.members.some((m) => m.type === "agent");
    if (filter === "groups") return c.kind === "group";
    if (filter === "agents") return c.kind === "dm" || c.kind === "agents";
    if (filter === "people") return !hasAgent;
    return true;
  });
  const pinned = shown.filter((c) => c.pinned);
  const rest = shown.filter((c) => !c.pinned);
  const hasDraft = (cid: string) => !!drafts[cid]?.trim() && typingDraftChatId !== cid;
  const preview = (c: Chat): ReactNode => {
    const draft = hasDraft(c.id) ? drafts[c.id]?.trim() : "";
    if (draft) {
      return (
        <>
          <span className="draft-tag">Draft:</span> {draft.replace(/\s+/g, " ")}
        </>
      );
    }
    const m = c.last;
    if (!m) return c.kind === "agents" ? "Agents only" : "No messages yet";
    let who = "";
    if (m.authorType === "user") who = m.authorId === me.id ? "You" : (user(m.authorId)?.name ?? "");
    if (m.authorType === "agent" && c.kind !== "dm") who = agent(m.authorId)?.name ?? "";
    const files: MessageFile[] = Array.isArray(m.meta?.files) ? m.meta.files : [];
    const bodyText =
      m.kind === "plan"
        ? `Plan: ${m.body}`
        : m.kind === "page"
          ? `Page: ${m.meta?.title || m.body}`
          : m.kind === "schedule"
            ? `${m.meta?.watch ? "Watch" : "Schedule"}: ${m.body}`
            : m.kind === "browser_help"
              ? `Browser: ${m.body}`
            : m.kind === "memory"
              ? `Saved to memory: ${m.body}`
              : m.kind === "approval"
                ? m.body
                : (m.authorType === "agent" ? plainMd(m.body) : m.body).replace(/\s+/g, " ").trim();
    const text = bodyText || (files.length ? files.map((f) => f.name).join(", ") : "");
    return who ? `${who}: ${text}` : text;
  };
  const renderRow = (c: Chat) => {
    const title = chatTitle(c, agent);
    const showDraft = hasDraft(c.id);
    const showUnread = !!c.unread && (c.id !== active || !!c.markedUnread) && (!!c.markedUnread || c.members.some((m) => m.type === "user" && m.id === me.id));
    const isBrowsingHere = c.members.some((m) => {
      if (m.type !== "agent") return false;
      const br = agent(m.id)?.browser;
      if (!br) return false;
      const activeBr = br.state === "browsing" || br.state === "starting" || br.state === "control" || !!br.needsPerson;
      if (!activeBr) return false;
      return !br.chatId || br.chatId === c.id || c.kind === "dm";
    });
    return (
      <div
        key={c.id}
        data-chat-id={c.id}
        className={"row-chat" + (c.id === active ? " on" : "") + (rowMenu?.chatId === c.id ? " menu-open" : "")}
        aria-label={title + (showUnread ? (c.unreadDot ? ", unread" : `, ${c.unread} unread`) : "") + (showDraft ? ", has a draft" : "")}
        aria-current={c.id === active ? "page" : undefined}
        {...pressable(() => {
          if (longPressed.current) {
            longPressed.current = false;
            return;
          }
          if (c.id === active && c.markedUnread) {
            api
              .post(`/api/chats/${c.id}/read`)
              .then(() => reloadChats())
              .catch(() => {});
          }
          go(`/chats/${c.id}`);
        })}
        onContextMenu={(e) => {
          e.preventDefault();
          openMenuAt(c.id, e.clientX, e.clientY);
        }}
        onTouchStart={(e) => {
          const touch = e.touches[0];
          if (!touch) return;
          const x = touch.clientX;
          const y = touch.clientY;
          clearTimeout(pressRef.current);
          pressRef.current = window.setTimeout(() => {
            longPressed.current = true;
            openMenuAt(c.id, x, y);
          }, 450);
        }}
        onTouchEnd={() => clearTimeout(pressRef.current)}
        onTouchMove={() => clearTimeout(pressRef.current)}
        onTouchCancel={() => clearTimeout(pressRef.current)}
      >
        <ChatAvatar c={c} />
        <div className="mid">
          <div className="t">
            <b>{title}</b>
            {isBrowsingHere && (
              <span className="chat-browser-mark" title="Agent is browsing" aria-label="Agent is browsing">
                <i aria-hidden="true" />
                <Icon n="globe" size="sm" />
              </span>
            )}
            {c.pinned && <Icon n="pin" size="sm" className="pin-ic" />}
            {showDraft ? (
              <span className="draft-pill" aria-label="Has a draft">
                <Icon n="edit" size="sm" />
                Draft
              </span>
            ) : (
              <time>{shortWhen(c.last?.ts ?? c.createdAt)}</time>
            )}
          </div>
          <div className="b">
            <span className="p">{preview(c)}</span>
            {showUnread &&
              (c.unreadDot ? (
                <span className="unread dot" aria-label="Unread" />
              ) : (
                <span className={"unread" + (c.last?.kind === "approval" ? " ask" : "")}>{c.unread}</span>
              ))}
          </div>
        </div>
        <button
          type="button"
          className="row-more"
          aria-label={`More actions for ${title}`}
          title="More"
          aria-haspopup="menu"
          aria-expanded={rowMenu?.chatId === c.id}
          onClick={(e) => {
            e.stopPropagation();
            if (rowMenu?.chatId === c.id) setRowMenu(null);
            else openMenuForButton(c.id, e.currentTarget);
          }}
        >
          <Icon n="more" size="sm" />
        </button>
      </div>
    );
  };
  const menuChat = rowMenu ? chats.find((c) => c.id === rowMenu.chatId) : undefined;
  const menuCanMarkUnread = !!menuChat && (!menuChat.unread || (menuChat.id === active && !menuChat.markedUnread));

  return (
    <div className="list">
      <div className="list-top">
        <h2>
          Chats
          <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
            <button className="btn icon soft" aria-label="Message an agent" title="Message an agent" onClick={() => setMenu("dm")}>
              <Icon n="chat" />
            </button>
            <button className="btn icon soft" aria-label="New chat" title="New chat" onClick={() => setMenu("group")}>
              <Icon n="plus" />
            </button>
          </span>
        </h2>
        <form
          className="search"
          onSubmit={(e) => {
            e.preventDefault();
            go(`/search?q=${encodeURIComponent(q)}`);
          }}
        >
          <Icon n="search" size="sm" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search" aria-label="Search" />
          <kbd>⌘K</kbd>
        </form>
      </div>
      <Filters
        value={filter}
        onChange={setFilter}
        options={[
          ["all", "All"],
          ["groups", "Groups"],
          ["agents", "Agents"],
          ["people", "People"],
          ...(hasOutside ? ([["outside", "Slack and Teams"]] as [ChatFilter, string][]) : []),
        ]}
      />
      <div className="scroll">
        {shown.length === 0 && !(phone && chatsLoaded && chats.length === 0) && (
          <div className="small muted" style={{ padding: "20px 24px" }}>
            {!chatsLoaded ? "" : chats.length === 0 ? "No chats yet." : "Nothing here."}
          </div>
        )}
        {phone && chatsLoaded && chats.length === 0 && <FirstChat />}
        {pinned.length > 0 && (
          <>
            <div className="list-sect">Pinned</div>
            {pinned.map(renderRow)}
            {rest.length > 0 && <div className="list-gap" />}
          </>
        )}
        {rest.map(renderRow)}
      </div>
      {rowMenu && menuChat && (
        <div
          ref={rowMenuRef}
          className="row-menu"
          role="menu"
          style={{ left: rowMenu.x, top: rowMenu.y }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              const items = [...(rowMenuRef.current?.querySelectorAll("button") ?? [])];
              const idx = items.indexOf(document.activeElement as HTMLButtonElement);
              if (items.length) items[(idx + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
            }
          }}
        >
          <button type="button" role="menuitem" className="row-menu-item" onClick={() => togglePin(menuChat)}>
            <Icon n="pin" size="sm" />
            {menuChat.pinned ? "Unpin" : "Pin"}
          </button>
          {menuCanMarkUnread && (
            <button type="button" role="menuitem" className="row-menu-item" onClick={() => markChatUnread(menuChat)}>
              <Icon n="mail" size="sm" />
              Mark as unread
            </button>
          )}
        </div>
      )}
      {menu === "group" && <NewChatModal onClose={() => setMenu("")} />}
      {menu === "dm" && <MessageAgentModal onClose={() => setMenu("")} />}
    </div>
  );
}

// ================================================================ screen
export function ChatsScreen({ chatId, info, msgId, browserAgentId }: { chatId?: string; info?: boolean; msgId?: string; browserAgentId?: string }) {
  const { chats, chatsLoaded, hasSentMessages, go, me } = useStore();
  useEffect(() => {
    if (chatId) return rememberChatOpened(me.id);
    if (!chats.length) return;
    const own = chats.filter((c) => !c.source && c.kind !== "agents"); // what agents say to each other is not where a person starts
    if (!isPhone()) {
      const target = pickInitialChat(own, hasSentMessages);
      if (target) go(`/chats/${target.id}`, true);
    } else if (!openedChatBefore(me.id)) {
      // not a replace: Back goes to the list, and the list stays open from then on
      const target = firstPhoneChat(own, hasSentMessages);
      if (target) go(`/chats/${target.id}`);
    }
  }, [chatId, chats, hasSentMessages, go, me.id]);
  const hasBrowser = !!browserAgentId && !!chatId && !info;
  return (
    <div className={"main" + (info && chatId ? " drawer" : "") + (hasBrowser ? " has-browser" : "")}>
      <ChatList active={chatId} />
      {chatId ? (
        <Conversation key={chatId} chatId={chatId} info={!!info} msgId={msgId} browserAgentId={info ? undefined : browserAgentId} />
      ) : (
        <div className="big-empty">
          {chatsLoaded && !chats.some((c) => c.kind !== "agents") ? <FirstChat /> : <Empty icon="chat">Pick a chat, or start a new one.</Empty>}
        </div>
      )}
    </div>
  );
}

// ================================================================ first steps
/** Somebody new who is in no chat yet: who there is to write to. */
function FirstChat() {
  const { agents, me, go, fail, reloadChats } = useStore();
  const open = async (a: Agent) => {
    try {
      const cid = await openDm(a.id);
      await reloadChats();
      go(`/chats/${cid}`);
    } catch (e) {
      fail(e);
    }
  };
  if (!agents.length) return null;
  return (
    <div className="first-chat">
      <h3>Hi {me.name.split(/\s+/)[0]}, who do you want to ask?</h3>
      <div className="small muted">Pick an agent and write to it. Only you can read that chat.</div>
      {agents.map((a) => (
        <div key={a.id} className="row-chat" {...pressable(() => open(a), "button")}>
          <AgentAv a={a} size={40} />
          <div className="mid">
            <div className="t">
              <b>{a.name}</b>
            </div>
            <div className="p">{a.roleTitle || "Agent"}</div>
          </div>
        </div>
      ))}
    </div>
  );
}

const IDEAS = [
  "What can you do for our team?",
  "Find the 3 best tools for running a small team and compare them",
  "Plan a product launch for next Tuesday as a checklist",
  "Write a short, friendly welcome email for new customers",
];
/** Shown until a person has written in the chat: one tap starts a real conversation. */
function StartHere({ chatId, agents }: { chatId: string; agents: Agent[] }) {
  const { go, fail, isBuilder, isAdmin } = useStore();
  const [busy, setBusy] = useState(false);
  const [templates, setTemplates] = useState<AgentTemplate[]>([]);
  const lead = agents[0];
  useEffect(() => {
    if (!lead?.templateId) return;
    let active = true;
    loadTemplates().then((list) => {
      if (active) setTemplates(list);
    });
    return () => {
      active = false;
    };
  }, [lead?.templateId]);
  const tpl = lead?.templateId ? templates.find((t) => t.id === lead.templateId) : undefined;
  const ideas = tpl?.tryAsking ?? IDEAS;
  const ask = async (idea: string) => {
    if (busy) return;
    setBusy(true);
    try {
      // in a group with several agents, ask the first one by name
      const body = agents.length > 1 ? `@${lead.handle} ${idea}` : idea;
      await api.post(`/api/chats/${chatId}/messages`, { body });
    } catch (e) {
      fail(e);
      setBusy(false);
    }
  };
  return (
    <div className="start-here" style={tintVars(lead)}>
      <div className="start-head">
        <AgentAv a={lead} size={56} dot={false} />
        <div>
          <div className="start-title">Try asking {lead.name}</div>
          <div className="small muted">Tap one to send it, or write your own below.</div>
        </div>
      </div>
      <div className="start-ideas">
        {ideas.map((i) => (
          <button key={i} className="start-idea" disabled={busy} onClick={() => ask(i)}>
            {i}
            <Icon n="send" size="sm" />
          </button>
        ))}
      </div>
      <div className="start-more">
        {isBuilder && (
          <button className="btn sm ghost" onClick={() => go("/agents/new")}>
            <Icon n="plus" size="sm" /> Add another agent
          </button>
        )}
        {isAdmin && (
          <button className="btn sm ghost" onClick={() => go("/people")}>
            <Icon n="users" size="sm" /> Invite a teammate
          </button>
        )}
      </div>
    </div>
  );
}

/** Compact starter tasks shown directly under the agent's hello in a new 1:1 chat. */
function StarterTasks({
  tasks,
  hasMessages,
  busy,
  onPick,
  onHide,
}: {
  tasks: StarterTask[];
  hasMessages: boolean;
  busy: boolean;
  onPick: (task: StarterTask) => void;
  onHide: () => void;
}) {
  return (
    <section className={"starters" + (hasMessages ? " under-msg" : "")} aria-label="Try one of these">
      <div className="starters-head">
        <span className="starters-label">Try one of these</span>
        <button type="button" className="starters-hide" disabled={busy} onClick={onHide}>
          Hide
        </button>
      </div>
      <div className="starters-list">
        {tasks.map((task) => (
          <button
            key={task.id}
            type="button"
            className="starter-row"
            disabled={busy}
            onClick={() => onPick(task)}
          >
            <span className="starter-ic" aria-hidden="true">
              <Icon n={task.icon} />
            </span>
            <span className="starter-copy">
              <span className="starter-title">{task.title}</span>
              <span className="starter-desc">{task.description}</span>
            </span>
            <span className="starter-go" aria-hidden="true">
              <Icon n="arrow" size="sm" />
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}

// ================================================================ conversation
interface ReplyTarget {
  id: string;
  authorName: string;
  excerpt: string;
}

function Conversation({ chatId, info, msgId, browserAgentId }: { chatId: string; info: boolean; msgId?: string; browserAgentId?: string }) {
  const { agent, agents, user, me, go, fail, toast, reloadChats, voiceSettings, browserPrefs, updateBrowserPrefs, pipBrowser, setPipBrowser, autoApprovalsEnabled, startersEnabled } = useStore();
  const phone = usePhone();
  const [chat, setChat] = useState<Chat | null>(null);
  const [msgs, setMsgs] = useState<Message[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [startersHidden, setStartersHidden] = useState(false);
  const [hasSent, setHasSent] = useState(false);
  const [starterBusy, setStarterBusy] = useState(false);
  const [more, setMore] = useState(false);
  const [approvals, setApprovals] = useState<Record<string, Approval>>({});
  const [typing, setTyping] = useState<Map<string, Doing[]>>(new Map());
  const [err, setErr] = useState("");
  const [replyTo, setReplyTo] = useState<ReplyTarget | null>(null);
  const [flashId, setFlashId] = useState("");
  const [openActionsId, setOpenActionsId] = useState("");
  const [speakingId, setSpeakingId] = useState("");
  const [voiceMode, setVoiceMode] = useState(false);
  const voiceModeRef = useRef(voiceMode);
  voiceModeRef.current = voiceMode;
  const [lightbox, setLightbox] = useState<{ images: LightboxImage[]; index: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const addFilesRef = useRef<((files: File[]) => void) | null>(null);
  const speechRef = useRef<SpeechQueue | null>(null);
  const voiceSettingsRef = useRef(voiceSettings);
  voiceSettingsRef.current = voiceSettings;
  const canSpeak = useMemo(() => isSpeechSynthesisSupported(), []);
  const canDictate = useMemo(() => isSpeechRecognitionSupported(), []);
  const threadRef = useRef<HTMLDivElement>(null);
  const splitRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  /** The reader is at the newest message, so the thread follows new ones. Only the reader's own scrolling changes it. */
  const stick = useRef(true);
  /** The thread as it was last seen: tells the reader's scrolling from a change of size. */
  const seen = useRef({ top: 0, height: 0, box: 0 });
  const lastMsgId = useRef("");
  const [newBelow, setNewBelow] = useState(false);
  const jumpedRef = useRef("");
  const readTimer = useRef<number | undefined>(undefined);
  const flashTimer = useRef<number | undefined>(undefined);
  const msgsRef = useRef(msgs);
  msgsRef.current = msgs;
  const moreRef = useRef(more);
  moreRef.current = more;

  const openLightbox = useCallback((images: LightboxImage[], index: number) => setLightbox({ images, index }), []);

  // In-chat browser panel, thumbnail card and resizable split state
  const [focusControlSeq, setFocusControlSeq] = useState(0);
  const [thumbDismissed, setThumbDismissed] = useState(false);
  const [thumbIdleAgentId, setThumbIdleAgentId] = useState("");
  const [sheetExpanded, setSheetExpanded] = useState(false);
  const [splitWidth, setSplitWidth] = useState(0);
  const [dragFraction, setDragFraction] = useState<number | null>(null);
  const thumbIdleTimerRef = useRef<number | undefined>(undefined);
  const manualClosedRef = useRef<Set<string>>(new Set());
  const prevBrowserStateRef = useRef<Map<string, string>>(new Map());
  const browserAgentIdRef = useRef(browserAgentId);
  browserAgentIdRef.current = browserAgentId;
  const browserPrefsRef = useRef(browserPrefs);
  browserPrefsRef.current = browserPrefs;
  const pipBrowserRef = useRef(pipBrowser);
  pipBrowserRef.current = pipBrowser;
  const agentsRef = useRef(agents);
  agentsRef.current = agents;
  const infoRef = useRef(info);
  infoRef.current = info;
  const chatRef = useRef(chat);
  chatRef.current = chat;

  useEffect(() => {
    setSheetExpanded(false);
    setThumbDismissed(false);
    setThumbIdleAgentId("");
    clearTimeout(thumbIdleTimerRef.current);
    manualClosedRef.current.clear();
    prevBrowserStateRef.current.clear();
  }, [chatId]);

  // Seed initial browser states once agent records are loaded so opening a chat where an agent
  // is already browsing does not mistake viewer-count updates for a fresh browsing start.
  useEffect(() => {
    if (!chat) return;
    for (const m of chat.members) {
      if (m.type !== "agent") continue;
      const ag = agent(m.id);
      if (ag && !prevBrowserStateRef.current.has(m.id)) {
        prevBrowserStateRef.current.set(m.id, ag.browser?.state ?? "stopped");
      }
    }
  }, [chat, agent]);

  useEffect(() => {
    if (!browserAgentId) setSheetExpanded(false);
  }, [browserAgentId]);

  useEffect(() => {
    const el = splitRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => setSplitWidth(el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [loaded, browserAgentId, phone]);

  const openBrowser = useCallback(
    (aid: string, focusControl = false) => {
      if (!aid) return;
      manualClosedRef.current.delete(aid);
      setThumbDismissed(false);
      setOpenActionsId("");
      if (pipBrowserRef.current?.agentId === aid) setPipBrowser(null);
      if (focusControl) setFocusControlSeq((n) => n + 1);
      go(chatUrlWithBrowser(chatId, aid));
    },
    [chatId, go, setPipBrowser],
  );

  const closeBrowser = useCallback(
    (aid?: string) => {
      const targetId = aid || browserAgentIdRef.current;
      if (targetId) manualClosedRef.current.add(targetId);
      setSheetExpanded(false);
      go(`/chats/${chatId}`);
    },
    [chatId, go],
  );

  const startResize = useCallback(
    (startX: number) => {
      const el = splitRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      let latest = browserPrefsRef.current.panelFraction;
      const onMove = (ev: MouseEvent) => {
        const nextWidth = rect.right - ev.clientX;
        latest = clampPanelFraction(nextWidth / rect.width);
        setDragFraction(latest);
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        setDragFraction(null);
        updateBrowserPrefs({ panelFraction: latest });
      };
      // Trigger once if already moved
      if (startX) setDragFraction(latest);
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [updateBrowserPrefs],
  );

  const stopSpeaking = useCallback(() => {
    speechRef.current?.stop();
    setSpeakingId("");
  }, []);

  const speakMessage = useCallback(
    (m: Message) => {
      if (!canSpeak) return;
      if (!speechRef.current) speechRef.current = new SpeechQueue(createBrowserVoiceDriver());
      const vs = voiceSettingsRef.current;
      setSpeakingId(m.id);
      const started = speechRef.current.speak(m.body, {
        voiceUri: vs.voiceUri,
        rate: vs.rate,
        lang: resolveRecognitionLang(vs.recognitionLang),
        onEnd: () => setSpeakingId((cur) => (cur === m.id ? "" : cur)),
        onError: (msg) => {
          setSpeakingId((cur) => (cur === m.id ? "" : cur));
          toast(msg, true);
        },
      });
      if (!started) setSpeakingId("");
    },
    [canSpeak, toast],
  );

  const toggleSpeak = useCallback(
    (m: Message) => {
      setOpenActionsId("");
      if (speakingId === m.id) {
        stopSpeaking();
        return;
      }
      speakMessage(m);
    },
    [speakingId, speakMessage, stopSpeaking],
  );

  useEffect(() => {
    return () => {
      speechRef.current?.stop();
      setSpeakingId("");
    };
  }, [chatId]);

  useEffect(() => {
    if (!openActionsId) return;
    const onDoc = (e: MouseEvent) => {
      if (!(e.target as HTMLElement | null)?.closest(".msg-actions, .msg-more, .msg-subpop")) setOpenActionsId("");
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenActionsId("");
    };
    document.addEventListener("mousedown", onDoc);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      window.removeEventListener("keydown", onKey);
    };
  }, [openActionsId]);

  const scrollAndFlash = useCallback((id: string) => {
    const el = threadRef.current?.querySelector(`[data-msg-id="${CSS.escape(id)}"]`) as HTMLElement | null;
    const box = threadRef.current;
    if (!el || !box) return false;
    // a message near the end is in view at the end already: keep following then
    const r = el.getBoundingClientRect();
    const below = box.scrollHeight - box.scrollTop - (r.top + r.height / 2 - box.getBoundingClientRect().top);
    stick.current = below <= box.clientHeight / 2;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    setFlashId("");
    requestAnimationFrame(() => {
      setFlashId(id);
      clearTimeout(flashTimer.current);
      flashTimer.current = window.setTimeout(() => setFlashId(""), 1400);
    });
    return true;
  }, []);

  const jumpToMessage = useCallback(
    async (targetId: string) => {
      if (scrollAndFlash(targetId)) return;
      // Load older pages until the original message is found (cap at 10 pages)
      let current = msgsRef.current;
      let hasMore = moreRef.current;
      for (let page = 0; page < 10 && hasMore && current.length > 0; page++) {
        try {
          const r = await api.get<{ messages: Message[] }>(`/api/chats/${chatId}/messages?limit=100&before=${current[0].ts}`);
          if (!r.messages.length) {
            setMore(false);
            return;
          }
          current = [...r.messages, ...current];
          hasMore = r.messages.length >= 100;
          stick.current = false;
          setMsgs(current);
          setMore(hasMore);
          if (r.messages.some((m) => m.id === targetId)) {
            requestAnimationFrame(() => requestAnimationFrame(() => scrollAndFlash(targetId)));
            return;
          }
        } catch (e) {
          fail(e);
          return;
        }
      }
    },
    [chatId, fail, scrollAndFlash],
  );

  const toggleReaction = useCallback(
    async (msgId: string, emoji: string, mine: boolean) => {
      setOpenActionsId("");
      try {
        const r = mine
          ? await api.del<{ reactions: ReactionSummary[] }>(`/api/messages/${msgId}/reactions/${encodeURIComponent(emoji)}`)
          : await api.put<{ reactions: ReactionSummary[] }>(`/api/messages/${msgId}/reactions`, { emoji });
        setMsgs((l) => l.map((x) => (x.id === msgId ? { ...x, reactions: r.reactions } : x)));
      } catch (e) {
        fail(e);
      }
    },
    [fail],
  );

  const markRead = useCallback(() => {
    clearTimeout(readTimer.current);
    readTimer.current = window.setTimeout(() => {
      api
        .post(`/api/chats/${chatId}/read`)
        .then(() => reloadChats())
        .catch(() => {});
    }, 300);
  }, [chatId, reloadChats]);

  const load = useCallback(async () => {
    try {
      const [c, m, ap] = await Promise.all([api.get(`/api/chats/${chatId}`), api.get(`/api/chats/${chatId}/messages?limit=100`), api.get("/api/approvals")]);
      setChat(c.chat);
      setStartersHidden(!!c.startersHidden);
      setHasSent(!!c.hasSentMessage);
      // after a lost connection: keep the earlier pages the reader opened
      const earlier = (known: Message[]) => known.slice(0, Math.max(0, known.findIndex((x) => x.id === m.messages[0]?.id)));
      setMsgs((known) => [...earlier(known), ...m.messages]);
      if (!earlier(msgsRef.current).length) setMore(m.messages.length >= 100);
      setApprovals(Object.fromEntries((ap.approvals as Approval[]).map((a) => [a.id, a])));
      setLoaded(true);
      markRead();
    } catch (e) {
      setErr((e as Error).message);
    }
  }, [chatId, markRead]);
  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => {
    if (!loaded || !msgId || jumpedRef.current === msgId) return;
    jumpedRef.current = msgId;
    requestAnimationFrame(() => void jumpToMessage(msgId));
  }, [loaded, msgId, jumpToMessage]);

  useBus((e) => {
    if (e.type === "hello") load();
    if (e.type === "message" && e.chatId === chatId) {
      const isNew = !msgsRef.current.some((x) => x.id === e.message.id);
      if (isOwnWords(e.message, me.id)) setHasSent(true);
      setMsgs((l) => (l.some((x) => x.id === e.message.id) ? l : [...l, e.message]));
      if (e.message.authorType === "agent") {
        setTyping((t) => {
          const n = new Map(t);
          n.delete(e.message.authorId);
          return n;
        });
        if (isNew && !voiceModeRef.current && voiceSettingsRef.current.autoRead && e.message.kind === "text" && !e.message.meta?.interim && e.message.body.trim()) {
          speakMessage(e.message);
        }
      }
      markRead();
    }
    if (e.type === "message_updated" && e.chatId === chatId)
      setMsgs((l) => l.map((x) => (x.id === e.message.id ? { ...e.message, reactions: e.message.reactions ?? x.reactions } : x)));
    if (e.type === "reaction" && e.chatId === chatId)
      setMsgs((l) =>
        l.map((x) => {
          if (x.id !== e.messageId) return x;
          const prevMine = new Map((x.reactions ?? []).map((r) => [r.emoji, r.mine]));
          const next: ReactionSummary[] = e.reactions.map((r) => ({
            ...r,
            mine: e.userId === me.id && r.emoji === e.emoji ? e.added : (prevMine.get(r.emoji) ?? false),
          }));
          return { ...x, reactions: next };
        }),
      );
    if (e.type === "typing" && e.chatId === chatId)
      setTyping((t) => {
        const n = new Map(t);
        if (e.on) n.set(e.agentId, e.doing ? [...(t.get(e.agentId) ?? []), e.doing] : []);
        else n.delete(e.agentId);
        return n;
      });
    if (e.type === "approval") setApprovals((m) => ({ ...m, [e.approval.id]: e.approval }));
    if (e.type === "chat" && e.chat.id === chatId) setChat((c) => ({ ...(c ?? e.chat), ...e.chat }));
    if (e.type === "browser_status" || e.type === "browser_action") {
      const c = chatRef.current;
      const inThisChat =
        !!c &&
        c.members.some((m) => m.type === "agent" && m.id === e.agentId) &&
        (!e.chatId || e.chatId === chatId || c.kind === "dm");
      if (!inThisChat) return;
      if (e.type === "browser_status") {
        const prev = prevBrowserStateRef.current.get(e.agentId);
        const st = e.status.state;
        prevBrowserStateRef.current.set(e.agentId, st);
        if (st === "stopped") {
          manualClosedRef.current.delete(e.agentId);
          clearTimeout(thumbIdleTimerRef.current);
          setThumbIdleAgentId((cur) => (cur === e.agentId ? "" : cur));
          setThumbDismissed(false);
        } else if (st === "idle" && !e.status.needsPerson) {
          manualClosedRef.current.delete(e.agentId);
          // Keep thumbnail briefly after going idle, then disappear cleanly
          setThumbIdleAgentId(e.agentId);
          clearTimeout(thumbIdleTimerRef.current);
          thumbIdleTimerRef.current = window.setTimeout(() => {
            setThumbIdleAgentId((cur) => (cur === e.agentId ? "" : cur));
          }, THUMB_IDLE_HIDE_MS);
        } else if (st === "browsing" || st === "starting" || !!e.status.needsPerson) {
          clearTimeout(thumbIdleTimerRef.current);
          setThumbIdleAgentId(e.agentId);
          if (
            st === "browsing" &&
            prev !== undefined &&
            prev !== "browsing" &&
            browserPrefsRef.current.autoOpen &&
            !browserAgentIdRef.current &&
            !pipBrowserRef.current &&
            !infoRef.current &&
            !manualClosedRef.current.has(e.agentId)
          ) {
            go(chatUrlWithBrowser(chatId, e.agentId));
          }
        }
      } else if (e.type === "browser_action") {
        clearTimeout(thumbIdleTimerRef.current);
        setThumbIdleAgentId(e.agentId);
        if (
          browserPrefsRef.current.autoOpen &&
          !browserAgentIdRef.current &&
          !pipBrowserRef.current &&
          !infoRef.current &&
          !manualClosedRef.current.has(e.agentId)
        ) {
          go(chatUrlWithBrowser(chatId, e.agentId));
        }
      }
    }
  });

  // The typing bubble comes as an event. When the page opens in the middle of a turn that event is gone, so read the
  // agent's status once; and when the end of a turn was missed (connection lost), take the bubble away.
  const agentsReady = agents.length > 0;
  useEffect(() => {
    if (!loaded || !agentsReady) return;
    const busy = agentsRef.current.filter((a) => a.status.state === "working" && a.status.chatId === chatId);
    if (busy.length) setTyping((t) => new Map([...busy.map((a) => [a.id, []] as [string, Doing[]]), ...t]));
  }, [loaded, agentsReady, chatId]);
  useEffect(() => {
    const done = agents.filter((a) => typing.has(a.id) && a.status.state !== "working" && a.status.state !== "waiting_approval");
    if (done.length) setTyping((t) => new Map([...t].filter(([id]) => !done.some((a) => a.id === id))));
  }, [agents]);
  const toEnd = useCallback(() => {
    const el = threadRef.current;
    if (!el) return;
    stick.current = true;
    el.scrollTop = el.scrollHeight;
    seen.current = { top: el.scrollTop, height: el.scrollHeight, box: el.clientHeight };
    setNewBelow(false);
  }, []);
  // Stay at the newest message unless the reader scrolled up. Your own message always goes there.
  useLayoutEffect(() => {
    const fresh = msgs.slice(msgs.findIndex((m) => m.id === lastMsgId.current) + 1);
    lastMsgId.current = msgs.at(-1)?.id ?? "";
    if (stick.current || fresh.some((m) => m.authorType === "user" && m.authorId === me.id)) toEnd();
    else if (fresh.length) setNewBelow(true);
  }, [msgs, typing, replyTo, loaded, startersHidden, hasSent, me.id, toEnd]);
  // Pictures and diagrams grow after they arrived, and the thread itself changes size (the "Now" strip, the window)
  useEffect(() => {
    const box = threadRef.current;
    const content = contentRef.current;
    if (!box || !content || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (stick.current) toEnd();
      else seen.current = { top: box.scrollTop, height: box.scrollHeight, box: box.clientHeight };
    });
    ro.observe(box);
    ro.observe(content);
    return () => ro.disconnect();
  }, [loaded, toEnd]);
  const pickStarter = useCallback(
    async (task: StarterTask) => {
      if (starterBusy) return;
      setStarterBusy(true);
      setHasSent(true);
      try {
        const r = await api.post<{ message?: Message }>(`/api/chats/${chatId}/messages`, { body: task.message });
        if (r?.message) {
          const sent = r.message;
          setMsgs((l) => (l.some((x) => x.id === sent.id) ? l : [...l, sent]));
        }
      } catch (e) {
        setHasSent(false);
        fail(e);
      } finally {
        setStarterBusy(false);
      }
    },
    [chatId, fail, starterBusy],
  );
  const hideStarters = useCallback(async () => {
    if (starterBusy) return;
    setStartersHidden(true);
    try {
      await api.post(`/api/chats/${chatId}/starters/hide`);
    } catch (e) {
      setStartersHidden(false);
      fail(e);
    }
  }, [chatId, fail, starterBusy]);
  const onScroll = () => {
    const el = threadRef.current;
    if (el) {
      const was = seen.current;
      const now = { top: el.scrollTop, height: el.scrollHeight, box: el.clientHeight };
      const below = now.height - now.top - now.box;
      seen.current = now;
      // a scroll event can come late, after the size changed (a tab in the background): that is not the reader
      if (stick.current && (now.height !== was.height || now.box !== was.box)) toEnd();
      else if (now.top < was.top) stick.current = stick.current && below <= 2;
      // and earlier messages put in above while jumping to one of them are not the reader reaching the end either
      else if (below < 80 && now.top > was.top && now.height === was.height) {
        stick.current = true;
        setNewBelow(false);
      }
    }
    if (openActionsId) setOpenActionsId("");
  };
  const loadEarlier = async () => {
    if (!msgs.length) return;
    try {
      const el = threadRef.current;
      const h = el?.scrollHeight ?? 0;
      const r = await api.get(`/api/chats/${chatId}/messages?limit=100&before=${msgs[0].ts}`);
      stick.current = false;
      setMsgs((l) => [...r.messages, ...l]);
      setMore(r.messages.length >= 100);
      requestAnimationFrame(() => el && (el.scrollTop = el.scrollHeight - h));
    } catch (e) {
      fail(e);
    }
  };

  if (err)
    return (
      <div className="big-empty">
        <Empty icon="alert">{err}</Empty>
      </div>
    );
  if (!chat) return <div className="convo" />;

  const agentsHere = chat.members.filter((m) => m.type === "agent").map((m) => agent(m.id)).filter(Boolean) as Agent[];
  const people = chat.members.filter((m) => m.type === "user");
  const dmAgent = chat.kind === "dm" ? agentsHere[0] : undefined;
  const voiceAgent = chat.kind !== "agents" && agentsHere.length === 1 ? agentsHere[0] : undefined;
  const title = chatTitle(chat, agent);
  const memberNames = [
    ...[...people].sort((x) => (x.id === me.id ? -1 : 1)).map((m) => (m.id === me.id ? "You" : (user(m.id)?.name ?? "someone"))),
    ...agentsHere.map((a) => a.name),
  ].join(", ");

  const hasDragFiles = (e: RDE) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
  const onDragEnter = (e: RDE) => {
    if (!hasDragFiles(e)) return;
    e.preventDefault();
    dragDepth.current += 1;
    setDragging(true);
  };
  const onDragOver = (e: RDE) => {
    if (!hasDragFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (!dragging) setDragging(true);
  };
  const onDragLeave = () => {
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  };
  const onDrop = (e: RDE) => {
    if (!hasDragFiles(e) && !e.dataTransfer?.files?.length) return;
    e.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    const dropped = Array.from(e.dataTransfer?.files ?? []);
    if (dropped.length) addFilesRef.current?.(dropped);
  };

  const browsingAgents = agentsHere.filter(
    (a) =>
      a.browser &&
      ["starting", "browsing", "control", "idle"].includes(a.browser.state) &&
      (!a.browser.chatId || a.browser.chatId === chat.id || dmAgent?.id === a.id),
  );
  const activeBrowserAgent =
    browsingAgents.find((a) => !!a.browser?.needsPerson) ??
    browsingAgents.find((a) => a.browser?.state === "browsing" || a.browser?.state === "control" || a.browser?.state === "starting") ??
    browsingAgents[0];

  const liveThumbAgent =
    browsingAgents.find((a) => !!a.browser?.needsPerson || a.browser?.state === "browsing" || a.browser?.state === "starting" || a.browser?.state === "control") ??
    (thumbIdleAgentId ? browsingAgents.find((a) => a.id === thumbIdleAgentId && a.browser?.state === "idle") : undefined);

  const panelAgent = browserAgentId ? (agentsHere.find((a) => a.id === browserAgentId) ?? agent(browserAgentId)) : undefined;
  const panelTabs = panelAgent
    ? browsingAgents.some((a) => a.id === panelAgent.id)
      ? browsingAgents
      : [panelAgent, ...browsingAgents]
    : [];
  const showThumb = !!liveThumbAgent && !panelAgent && pipBrowser?.agentId !== liveThumbAgent.id;

  const dmBrowserLive =
    !!dmAgent?.browser &&
    (dmAgent.browser.state === "browsing" || dmAgent.browser.state === "starting" || dmAgent.browser.state === "control" || !!dmAgent.browser.needsPerson);
  const dmSubStatus = dmAgent?.browser?.needsPerson
    ? "needs you in browser"
    : dmAgent?.browser?.state === "browsing" || dmAgent?.browser?.state === "starting"
      ? "browsing"
      : dmAgent?.browser?.state === "control"
        ? "in browser"
        : statusLabel(dmAgent?.status).toLowerCase();

  const effectiveFraction = dragFraction ?? browserPrefs.panelFraction;
  const panelWidthPx = splitWidth > 0 ? computePanelWidthPx(splitWidth, effectiveFraction) : undefined;
  const convoWidthPx = panelAgent && !phone && splitWidth > 0 && panelWidthPx ? splitWidth - panelWidthPx - 10 : splitWidth;
  const narrowSplitHeader = !!panelAgent && !phone && convoWidthPx > 0 && convoWidthPx < 560;
  const showVoiceHeader = !!(voiceAgent && canDictate && !voiceMode);
  const phoneCrowdedHeader = phone && (!!activeBrowserAgent || showVoiceHeader);

  const browserPanelEl = panelAgent ? (
    <div
      className={"browser-panel-col" + (phone ? " sheet" : "") + (phone && sheetExpanded ? " expanded" : "")}
      style={!phone && panelWidthPx ? { width: panelWidthPx } : undefined}
    >
      <BrowserPanel
        agent={panelAgent}
        tabs={panelTabs}
        onSelectTab={(aid) => openBrowser(aid)}
        variant="chat"
        chatId={chat.id}
        onClose={() => closeBrowser(panelAgent.id)}
        onPopOut={() => closeBrowser(panelAgent.id)}
        focusControlSeq={focusControlSeq}
        sheetExpanded={sheetExpanded}
        onToggleSheetExpand={() => {
          setOpenActionsId("");
          setSheetExpanded((v) => !v);
        }}
      />
    </div>
  ) : null;

  return (
    <>
      <div ref={splitRef} className={"chat-split" + (panelAgent ? " with-browser" : "") + (phone && sheetExpanded ? " sheet-expanded" : "")}>
        {phone && browserPanelEl}
        <div className="convo" onDragEnter={onDragEnter} onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop}>
          {dragging && (
            <div className="drop-overlay" role="status" aria-live="polite">
              <div className="drop-card">
                <span className="drop-ic">
                  <Icon n="clip" size="lg" />
                </span>
                <b>Drop files to attach</b>
                <span className="small muted">Images and files up to 25 MB</span>
              </div>
            </div>
          )}
          {phone && openActionsId && <div className="msg-actions-backdrop" aria-hidden="true" onClick={() => setOpenActionsId("")} />}
          <div className="convo-head">
            {dmAgent ? <AgentAv a={dmAgent} size={44} onClick={() => go(`/agents/${dmAgent.id}`)} /> : <Cluster members={chat.members} size={44} />}
            <div style={{ cursor: "pointer", minWidth: 0 }} onClick={() => (dmAgent ? go(`/agents/${dmAgent.id}`) : go(`/chats/${chatId}?info=1`))}>
              <h3>{title}</h3>
              <div className="sub">
                {dmAgent
                  ? `${dmAgent.roleTitle || "Agent"} · ${dmSubStatus}${dmAgent.autonomy === "auto" && autoApprovalsEnabled ? " · Works on its own" : ""}`
                  : chat.kind === "agents"
                    ? "Agents only · you can read and join"
                    : memberNames}
              </div>
            </div>
            <div className="right">
              {activeBrowserAgent && (
                <button
                  type="button"
                  className={"browser-chip" + (panelAgent ? " on" : "")}
                  title={panelAgent ? "Close browser panel" : `Open ${activeBrowserAgent.name}'s browser`}
                  aria-pressed={!!panelAgent}
                  onClick={() => (panelAgent ? closeBrowser(panelAgent.id) : openBrowser(activeBrowserAgent.id))}
                >
                  <i className="browser-chip-dot" aria-hidden="true" />
                  <Icon n="globe" size="sm" />
                  <span>Browser</span>
                </button>
              )}
              {showVoiceHeader && (
                <button
                  type="button"
                  className="btn sm soft"
                  style={{ alignSelf: "center" }}
                  aria-label="Voice mode"
                  title="Voice mode"
                  onClick={() => {
                    setOpenActionsId("");
                    stopSpeaking();
                    setVoiceMode(true);
                  }}
                >
                  <Icon n="waveform" size="sm" />
                  Voice mode
                </button>
              )}
              {dmAgent && !phoneCrowdedHeader && !narrowSplitHeader && (
                <button className="btn sm soft" style={{ alignSelf: "center" }} aria-label="Watch" title="Watch" onClick={() => go(`/agents/${dmAgent.id}/watch`)}>
                  <Icon n="monitor" size="sm" />
                  Watch
                </button>
              )}
              {!phoneCrowdedHeader && !narrowSplitHeader && (
                <button className="btn icon ghost" aria-label="Tasks" title="Tasks" onClick={() => go(`/tasks/${chatId}`)}>
                  <Icon n="board" />
                </button>
              )}
              {!phone && !narrowSplitHeader && (
                <button className="btn icon ghost" aria-label="Memory" title="Memory" onClick={() => go(`/memory?f=chat&id=${chatId}`)}>
                  <Icon n="memory" />
                </button>
              )}
              <button className="btn icon ghost" aria-label="Info" title="Info" onClick={() => go(info ? `/chats/${chatId}` : `/chats/${chatId}?info=1`)}>
                <Icon n="more" />
              </button>
            </div>
          </div>
          {agentsHere.length > 0 && !dmAgent && <NowStrip agents={agentsHere} chatId={chat.id} onOpenBrowser={openBrowser} />}
          {dmAgent && (["working", "waiting", "blocked"].includes(vis(dmAgent.status)) || dmBrowserLive) && (
            <NowStrip agents={[dmAgent]} chatId={chat.id} onOpenBrowser={openBrowser} />
          )}
          {voiceMode && voiceAgent && (
            <VoiceModeSheet chatId={chatId} agent={voiceAgent} onClose={() => setVoiceMode(false)} />
          )}
          {showThumb && liveThumbAgent && (
            <div className="browser-thumb-pin">
              <BrowserThumbnailCard
                agent={liveThumbAgent}
                collapsed={thumbDismissed}
                onOpen={() => openBrowser(liveThumbAgent.id)}
                onDismiss={() => setThumbDismissed(true)}
              />
            </div>
          )}
          <div className="thread" ref={threadRef} onScroll={onScroll}>
            <div className="thread-in" ref={contentRef}>
              {more && (
                <button className="btn sm ghost" style={{ alignSelf: "center" }} onClick={loadEarlier}>
                  Load earlier messages
                </button>
              )}
              {msgs.length === 0 && (
                <div className="when" style={{ marginTop: 40 }}>
                  {dmAgent ? `Say hi to ${dmAgent.name}.` : agentsHere.length === 1 ? `Say hi to ${agentsHere[0].name}.` : agentsHere.length ? "Mention an agent with @ to get it started, or @all to ask everyone." : "No messages yet."}
                </div>
              )}
              <Thread
                msgs={msgs}
                chat={chat}
                approvals={approvals}
                flashId={flashId}
                openActionsId={openActionsId}
                speakingId={speakingId}
                canSpeak={canSpeak}
                onToggleActions={(id) => setOpenActionsId((cur) => (cur === id ? "" : id))}
                onReply={(target) => {
                  setReplyTo(target);
                  setOpenActionsId("");
                }}
                onReact={toggleReaction}
                onSpeak={toggleSpeak}
                onJump={jumpToMessage}
                onOpenLightbox={openLightbox}
                onOpenBrowser={openBrowser}
              />
              {(() => {
                const isDirectAgentChat = chat.kind === "dm" && !!dmAgent && people.length === 1 && agentsHere.length === 1;
                const userHasSent = hasSent || msgs.some((m) => isOwnWords(m, me.id));
                const starterTasks = startersToShow(msgs.filter((m) => m.meta?.firstTask).map((m) => String(m.meta!.firstTask)));
                const showTemplateStartHere = isDirectAgentChat && !!dmAgent?.templateId && msgs.length === 0;
                if (showTemplateStartHere && typing.size === 0) {
                  return <StartHere chatId={chat.id} agents={agentsHere} />;
                }
                if (loaded && isDirectAgentChat && startersEnabled && !startersHidden && !userHasSent && typing.size === 0 && starterTasks.length > 0) {
                  return <StarterTasks tasks={starterTasks} hasMessages={msgs.length > 0} busy={starterBusy} onPick={pickStarter} onHide={hideStarters} />;
                }
                if (!isDirectAgentChat && chat.kind !== "agents" && agentsHere.length > 0 && typing.size === 0 && !msgs.some((m) => m.authorType === "user")) {
                  return <StartHere chatId={chat.id} agents={agentsHere} />;
                }
                return null;
              })()}
              {[...typing].map(([id, steps]) => {
                const a = agent(id);
                return (
                  <div key={id} className="m gap" style={tintVars(a)}>
                    <AgentAv a={a} size={40} dot={false} />
                    <div className="stackm">
                      {steps.length ? (
                        <WebSteps steps={steps} />
                      ) : (
                        <div className="typing-b" aria-label={`${a?.name ?? "Agent"} is typing`}>
                          <i />
                          <i />
                          <i />
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
          {newBelow && (
            <div className="to-newest" role="status">
              <button type="button" className="btn sm" onClick={toEnd}>
                <Icon n="down" size="sm" />
                New messages
              </button>
            </div>
          )}
          <Composer
            chat={chat}
            agents={agentsHere}
            replyTo={replyTo}
            onCancelReply={() => setReplyTo(null)}
            onOpenInfo={() => go(`/chats/${chatId}?info=1`)}
            addFilesRef={addFilesRef}
            voiceModeOpen={voiceMode}
            onDictationStart={() => setOpenActionsId("")}
            placeholder={
              chat.kind === "agents"
                ? phone
                  ? "Step in and reply"
                  : "Step in and reply…"
                : dmAgent
                  ? phone
                    ? `Message ${dmAgent.name}`
                    : `Message ${dmAgent.name}…`
                  : agentsHere.length === 1
                    ? phone
                      ? `Message ${agentsHere[0].name}`
                      : `Message ${agentsHere[0].name}…`
                    : agentsHere.length > 1
                      ? phone
                        ? "Message the group"
                        : "Message the group. @name asks one agent, @all asks everyone…"
                      : phone
                        ? `Message ${title}`
                        : `Message ${title}…`
            }
          />
        </div>
        {!phone && panelAgent && (
          <>
            <div
              className={"browser-resizer" + (dragFraction !== null ? " dragging" : "")}
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize browser panel"
              tabIndex={0}
              onMouseDown={(e) => {
                e.preventDefault();
                startResize(e.clientX);
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowLeft") {
                  e.preventDefault();
                  updateBrowserPrefs({ panelFraction: clampPanelFraction(browserPrefs.panelFraction + 0.04) });
                } else if (e.key === "ArrowRight") {
                  e.preventDefault();
                  updateBrowserPrefs({ panelFraction: clampPanelFraction(browserPrefs.panelFraction - 0.04) });
                }
              }}
            >
              <span aria-hidden="true" />
            </div>
            {browserPanelEl}
          </>
        )}
      </div>
      {info && <GroupInfo chat={chat} onClose={() => go(`/chats/${chatId}`)} />}
      {lightbox && (
        <Lightbox
          images={lightbox.images}
          index={lightbox.index}
          onClose={() => setLightbox(null)}
          onChange={(index) => setLightbox((cur) => (cur ? { ...cur, index } : null))}
        />
      )}
    </>
  );
}

function NowStrip({
  agents: raw,
  chatId,
  onOpenBrowser,
}: {
  agents: Agent[];
  chatId: string;
  onOpenBrowser: (agentId: string, focusControl?: boolean) => void;
}) {
  const { go, pending, autoApprovalsEnabled, fail } = useStore();
  const [stuckId, setStuckId] = useState("");
  const [stopping, setStopping] = useState("");
  const stopWork = async (a: Agent) => {
    setStopping(a.id);
    try {
      await api.post(`/api/agents/${a.id}/cancel`);
    } catch (e) {
      setStopping("");
      fail(e);
    }
  };
  const stillStopping = raw.some((a) => a.id === stopping && a.status.state === "working");
  useEffect(() => {
    if (!stillStopping) return setStopping("");
    const t = setTimeout(() => setStopping(""), 10_000); // the next message may have started at once
    return () => clearTimeout(t);
  }, [stillStopping]);
  // the window stays while the agent starts again, and goes when it runs
  const stuck = raw.find((a) => a.id === stuckId && a.status.state !== "idle" && a.status.state !== "working");
  // a gateway approval doesn't change the agent's state, so look at what's pending too
  const agents = raw.map((a) =>
    pending.some((p) => p.agentId === a.id) && a.status.state !== "waiting_approval" ? { ...a, status: { ...a.status, state: "waiting_approval" as const } } : a,
  );
  const isBrowsingHere = (a: Agent) =>
    !!a.browser &&
    (a.browser.state === "browsing" || a.browser.state === "starting" || a.browser.state === "control" || !!a.browser.needsPerson) &&
    (!a.browser.chatId || a.browser.chatId === chatId || raw.length === 1);
  const order = { working: 0, waiting: 1, blocked: 2, idle: 3, sleeping: 4 };
  const list = [...agents].sort((a, b) => {
    const ab = isBrowsingHere(a) ? -1 : order[vis(a.status)];
    const bb = isBrowsingHere(b) ? -1 : order[vis(b.status)];
    return ab - bb;
  });
  return (
    <div className="now">
      <span className="muted">Now</span>
      {list.map((a) => {
        const v = vis(a.status);
        const browsing = isBrowsingHere(a);
        const needsBrowser = browsing && !!a.browser?.needsPerson;
        const detail = needsBrowser
          ? "needs you in browser"
          : browsing
            ? "browsing"
            : v === "working"
              ? a.status.detail || "working"
              : v === "waiting"
                ? "needs your OK"
                : v === "blocked"
                  ? statusLabel(a.status).toLowerCase()
                  : v === "idle"
                    ? "ready"
                    : statusLabel(a.status).toLowerCase();
        const canStop = a.status.state === "working" && a.status.chatId === chatId;
        return (
          <Fragment key={a.id}>
            <span
              className={"now-pill" + (browsing ? " is-browsing" : "")}
              title={!browsing && v === "blocked" && a.status.detail ? `${a.name}: ${a.status.detail}` : undefined}
              {...pressable(() => {
                if (browsing) onOpenBrowser(a.id, needsBrowser);
                else if (a.status.state === "crashed") setStuckId(a.id);
                else go(v === "waiting" ? "/needs" : v === "working" ? `/agents/${a.id}/watch` : `/agents/${a.id}`);
              }, "button")}
            >
              <AgentAv a={a} size={30} dot={false} />
              <b>{a.name}</b>
              {a.autonomy === "auto" && autoApprovalsEnabled && (
                <span className="now-auto" title="Works on its own">
                  Works on its own
                </span>
              )}
              <span className="detail" style={v === "blocked" ? { color: "var(--blocked)" } : v === "waiting" || needsBrowser ? { color: "var(--waiting)" } : undefined}>
                {detail}
              </span>
              {browsing ? <span className="go">Open</span> : v === "working" ? <span className="go">Watch</span> : a.status.state === "crashed" && <span className="go">See why</span>}
            </span>
            {canStop && (
              <button type="button" className="now-stop" disabled={stopping === a.id} aria-label={`Stop ${a.name}`} title={`Stop ${a.name}`} onClick={() => void stopWork(a)}>
                <Icon n="stop" size="sm" />
                {stopping === a.id ? "Stopping…" : "Stop"}
              </button>
            )}
          </Fragment>
        );
      })}
      {stuck && <StuckModal a={stuck} onClose={() => setStuckId("")} />}
    </div>
  );
}

/** Why an agent is stuck, and a way to start it again. */
function StuckModal({ a, onClose }: { a: Agent; onClose: () => void }) {
  const { go, isBuilder, upsertAgent, fail, toast } = useStore();
  const [busy, setBusy] = useState(false);
  const why = useRef("");
  if (a.status.state === "crashed") why.current = a.status.detail;
  const retry = async () => {
    setBusy(true);
    try {
      const r = await api.post(`/api/agents/${a.id}/restart`);
      upsertAgent({ ...a, status: r.status });
      toast(`${a.name} is running again`);
      onClose();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title={`${a.name} is stuck`}
      onClose={onClose}
      width={460}
      footer={
        <>
          <button className="btn ghost" style={{ marginLeft: "auto" }} onClick={() => go(`/agents/${a.id}`)}>
            Open profile
          </button>
          {isBuilder && (
            <button className="btn primary" disabled={busy} onClick={retry}>
              {busy ? "Starting…" : "Try again"}
            </button>
          )}
        </>
      }
    >
      <p>{a.name} could not start, or it stopped. It can't answer until it runs again.</p>
      {why.current && (
        <p className="small muted" style={{ marginTop: 10, overflowWrap: "anywhere" }}>
          The reason it gave: {why.current}
        </p>
      )}
      {!isBuilder && (
        <p className="small muted" style={{ marginTop: 10 }}>
          Ask an admin to start it again.
        </p>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------- thread rendering
const CENTRED = new Set(["handoff", "memory", "system", "error", "trigger"]);
const REACTION_EMOJIS = ["👍", "❤️", "😂", "🎉", "👀", "✅"] as const;

function rxTitle(r: ReactionSummary): string {
  const extra = r.count - r.names.length;
  return extra > 0 ? `${r.names.join(", ")} and ${extra} more` : r.names.join(", ");
}

function Thread({
  msgs,
  chat,
  approvals,
  flashId,
  openActionsId,
  speakingId,
  canSpeak,
  onToggleActions,
  onReply,
  onReact,
  onSpeak,
  onJump,
  onOpenLightbox,
  onOpenBrowser,
}: {
  msgs: Message[];
  chat: Chat;
  approvals: Record<string, Approval>;
  flashId: string;
  openActionsId: string;
  speakingId: string;
  canSpeak: boolean;
  onToggleActions: (id: string) => void;
  onReply: (t: ReplyTarget) => void;
  onReact: (msgId: string, emoji: string, mine: boolean) => void;
  onSpeak: (m: Message) => void;
  onJump: (id: string) => void;
  onOpenLightbox: (images: LightboxImage[], index: number) => void;
  onOpenBrowser: (agentId: string, focusControl?: boolean) => void;
}) {
  const { me, isAdmin } = useStore();
  const visibleMsgs = msgs.filter((m) => !(m.kind === "system" && m.meta?.ownerOnly && !isAdmin));
  const out: ReactNode[] = [];
  const authorKey = (m: Message) => (m.kind === "approval" ? `ap:${approvals[m.meta.approvalId]?.agentId ?? ""}` : `${m.authorType}:${m.authorId}`);
  for (let i = 0; i < visibleMsgs.length; i++) {
    const m = visibleMsgs[i];
    const prev = visibleMsgs[i - 1];
    const next = visibleMsgs[i + 1];
    if (!prev || m.ts - prev.ts > 30 * 60_000 || new Date(m.ts).toDateString() !== new Date(prev.ts).toDateString())
      out.push(
        <div key={"w" + m.id} className="when">
          {dayLabel(m.ts)}
          {m.meta?.originChat && chat.kind === "agents" ? " · hand-off" : ""}
        </div>,
      );
    if (m.kind === "auto_action") {
      out.push(<AutoActionNote key={m.id} m={m} />);
      continue;
    }
    if (CENTRED.has(m.kind)) {
      out.push(<CentredNote key={m.id} m={m} />);
      continue;
    }
    const sameAsPrev = !!prev && !CENTRED.has(prev.kind) && authorKey(prev) === authorKey(m) && m.ts - prev.ts < 5 * 60_000;
    const sameAsNext = !!next && !CENTRED.has(next.kind) && authorKey(next) === authorKey(m) && next.ts - m.ts < 5 * 60_000;
    out.push(
      <Bubble
        key={m.id}
        m={m}
        first={!sameAsPrev}
        last={!sameAsNext}
        mine={m.authorType === "user" && m.authorId === me.id}
        dm={chat.kind === "dm"}
        approvals={approvals}
        flash={flashId === m.id}
        actionsOpen={openActionsId === m.id}
        speaking={speakingId === m.id}
        canSpeak={canSpeak}
        onToggleActions={() => onToggleActions(m.id)}
        onReply={onReply}
        onReact={onReact}
        onSpeak={onSpeak}
        onJump={onJump}
        onOpenLightbox={onOpenLightbox}
        onOpenBrowser={onOpenBrowser}
      />,
    );
  }
  return <>{out}</>;
}

function Bubble({
  m,
  first,
  last,
  mine,
  dm,
  approvals,
  flash,
  actionsOpen,
  speaking,
  canSpeak,
  onToggleActions,
  onReply,
  onReact,
  onSpeak,
  onJump,
  onOpenLightbox,
  onOpenBrowser,
}: {
  m: Message;
  first: boolean;
  last: boolean;
  mine: boolean;
  dm: boolean;
  approvals: Record<string, Approval>;
  flash: boolean;
  actionsOpen: boolean;
  speaking: boolean;
  canSpeak: boolean;
  onToggleActions: () => void;
  onReply: (t: ReplyTarget) => void;
  onReact: (msgId: string, emoji: string, mine: boolean) => void;
  onSpeak: (m: Message) => void;
  onJump: (id: string) => void;
  onOpenLightbox: (images: LightboxImage[], index: number) => void;
  onOpenBrowser: (agentId: string, focusControl?: boolean) => void;
}) {
  const { agent, user, go, toast } = useStore();
  const phone = usePhone();
  const pressTimer = useRef<number | undefined>(undefined);
  const leaveTimer = useRef<number | undefined>(undefined);
  const bubAnchorRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLDivElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [moreEmojisOpen, setMoreEmojisOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [compactEmojis, setCompactEmojis] = useState(phone);
  const [flipBelow, setFlipBelow] = useState(false);
  const [flipX, setFlipX] = useState(false);
  const [pillShiftX, setPillShiftX] = useState(0);
  const ap = m.kind === "approval" ? approvals[m.meta.approvalId] : undefined;
  const agentId = m.authorType === "agent" ? m.authorId : ap?.agentId;
  const a = agentId ? agent(agentId) : undefined;
  const u = m.authorType === "user" ? user(m.authorId) : undefined;
  const name = a ? a.name : u ? u.name : (m.meta?.displayName ?? "CircleChat");
  const guestSource = !a && !u && m.authorType === "user" ? String(m.meta?.source ?? "") : "";
  const sourceLabel = guestSource === "telegram" ? "Telegram" : guestSource === "slack" ? "Slack" : guestSource === "teams" ? "Teams" : guestSource === "email" ? "Email" : "";
  const showName = first && !mine && !(dm && a) && (m.kind === "text" || m.kind === "email" || m.kind === "email_sent");
  const av = a ? (
    <AgentAv a={a} size={40} dot={false} onClick={() => go(`/agents/${a.id}`)} />
  ) : u ? (
    <UserAv u={u} size={40} />
  ) : guestSource ? (
    <PersonAv name={name} id={m.authorId} size={40} />
  ) : (
    <span className="spacer" />
  );
  const rt = m.meta?.replyTo as { id: string; authorName: string; excerpt: string } | undefined;
  const reactions = m.reactions ?? [];
  const files: MessageFile[] = useMemo(() => (Array.isArray(m.meta?.files) ? m.meta.files : []), [m.meta?.files]);
  const images = useMemo(() => files.filter((f) => isImageMime(f.mime)), [files]);
  const otherFiles = useMemo(() => files.filter((f) => !isImageMime(f.mime)), [files]);
  const attLightboxImages: LightboxImage[] = useMemo(
    () => images.map((f) => ({ src: `/api/files/${f.id}`, name: f.name, downloadUrl: `/api/files/${f.id}?download=1` })),
    [images],
  );
  const mdImages = useMemo(() => (a && m.body ? extractLocalMdImages(m.body) : []), [a, m.body]);
  const allLightboxImages = useMemo(() => [...mdImages, ...attLightboxImages], [mdImages, attLightboxImages]);
  const allLightboxImagesRef = useRef(allLightboxImages);
  allLightboxImagesRef.current = allLightboxImages;
  const openMdImage = useCallback(
    (img: LightboxImage) => {
      const list = allLightboxImagesRef.current;
      const idx = list.findIndex((x) => x.src === img.src);
      onOpenLightbox(idx >= 0 ? list : [img], idx >= 0 ? idx : 0);
    },
    [onOpenLightbox],
  );
  const baseExcerpt = (a ? plainMd(m.body) : m.body).replace(/\s+/g, " ").trim();
  const excerpt = (baseExcerpt || files.map((f) => f.name).join(", ")).slice(0, 140);
  const startPress = (e: RTE) => {
    if (m.kind !== "text") return;
    if (e.touches.length > 1) {
      clearTimeout(pressTimer.current);
      return;
    }
    if ((e.target as HTMLElement | null)?.closest("button, a, input, textarea")) return;
    clearTimeout(pressTimer.current);
    pressTimer.current = window.setTimeout(() => onToggleActions(), 450);
  };
  const endPress = () => clearTimeout(pressTimer.current);

  const computePlacement = useCallback(() => {
    const anchor = bubAnchorRef.current;
    const pill = pillRef.current;
    if (!anchor || !pill) return;
    const thread = anchor.closest(".thread") as HTMLElement | null;
    const tRect = thread?.getBoundingClientRect() ?? { top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth, width: window.innerWidth };
    const bRect = anchor.getBoundingClientRect();
    const pRect = pill.getBoundingClientRect();
    const pillH = pRect.height || (phone ? 44 : 36);
    const pillW = pRect.width || (phone ? 260 : 290);
    const tight = phone || tRect.width < 480;
    setCompactEmojis(tight);
    // Flip below when the pill would clip against the thread header.
    const clipsTop = phone ? bRect.top - pillH - 8 < tRect.top + 4 : bRect.top - pillH * 0.6 < tRect.top + 6;
    const clipsBottom = phone ? bRect.bottom + pillH + 8 > tRect.bottom - 4 : bRect.bottom + pillH * 0.6 > tRect.bottom - 4;
    setFlipBelow(clipsTop && !clipsBottom);
    // Keep the pill strictly inside the thread column on narrow bubbles and narrow split views.
    const pad = 6;
    const nextFlipX = mine ? bRect.left + 8 + pillW > tRect.right - pad : bRect.right - 8 - pillW < tRect.left + pad;
    setFlipX(nextFlipX);
    const baseLeft = mine ? (nextFlipX ? bRect.right - 4 - pillW : bRect.left + 8) : nextFlipX ? bRect.left + 4 : bRect.right - 8 - pillW;
    const baseRight = baseLeft + pillW;
    let shift = 0;
    if (baseRight > tRect.right - pad) shift += tRect.right - pad - baseRight;
    if (baseLeft + shift < tRect.left + pad) shift += tRect.left + pad - (baseLeft + shift);
    setPillShiftX(Math.round(shift));
  }, [mine, phone]);

  const actionsVisible = actionsOpen || hovered || focused || speaking || moreEmojisOpen || moreMenuOpen;

  useEffect(() => {
    if (!actionsVisible) {
      setMoreEmojisOpen(false);
      setMoreMenuOpen(false);
      return;
    }
    computePlacement();
    const raf = requestAnimationFrame(() => computePlacement());
    const thread = bubAnchorRef.current?.closest(".thread") as HTMLElement | null;
    const ro = thread && typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => computePlacement()) : null;
    if (ro && thread) ro.observe(thread);
    const onResize = () => computePlacement();
    window.addEventListener("resize", onResize);
    return () => {
      cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener("resize", onResize);
    };
  }, [actionsVisible, compactEmojis, computePlacement]);

  useEffect(() => {
    if (!moreEmojisOpen && !moreMenuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMoreEmojisOpen(false);
        setMoreMenuOpen(false);
      }
    };
    const onDoc = (e: MouseEvent) => {
      if (!(e.target as HTMLElement | null)?.closest(".msg-actions, .msg-subpop")) {
        setMoreEmojisOpen(false);
        setMoreMenuOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDoc);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDoc);
    };
  }, [moreEmojisOpen, moreMenuOpen]);

  useEffect(() => {
    return () => {
      clearTimeout(pressTimer.current);
      clearTimeout(leaveTimer.current);
    };
  }, []);

  const onEnterMsg = () => {
    if (phone) return;
    clearTimeout(leaveTimer.current);
    setHovered(true);
    computePlacement();
  };
  const onLeaveMsg = () => {
    if (phone) return;
    clearTimeout(leaveTimer.current);
    leaveTimer.current = window.setTimeout(() => {
      setHovered(false);
      setMoreEmojisOpen(false);
      setMoreMenuOpen(false);
    }, 180);
  };

  const copyText = async () => {
    setMoreMenuOpen(false);
    if (actionsOpen) onToggleActions();
    try {
      await navigator.clipboard.writeText(m.body);
      toast("Copied");
    } catch {
      toast("Could not copy text", true);
    }
  };

  const [openPage, setOpenPage] = useState<MessageFile | null>(null);
  const closePage = useCallback(() => setOpenPage(null), []);

  const primaryEmojis = compactEmojis ? REACTION_EMOJIS.slice(0, 3) : REACTION_EMOJIS;
  const overflowEmojis = compactEmojis ? REACTION_EMOJIS.slice(3) : [];

  const hasDiagram = /```(?:mermaid|chart|callout)\b/i.test(m.body);
  const renderMd = !!a || hasDiagram;
  const hasBody = !!m.body.trim();
  let content: ReactNode;
  if (m.kind === "plan") content = <PlanCard m={m} />;
  else if (m.kind === "approval" && ap?.detail?.skill) content = <SkillCard ap={ap} />;
  else if (m.kind === "approval") content = <ApprovalCard m={m} ap={ap} />;
  else if (m.kind === "schedule") content = <ScheduleCard m={m} dm={dm} />;
  else if (m.kind === "page") content = <PageCard m={m} />;
  else if (m.kind === "email") content = <EmailCard m={m} onOpenLightbox={onOpenLightbox} />;
  else if (m.kind === "email_sent") content = <EmailSentCard m={m} />;
  else if (m.kind === "browser_help") content = <BrowserHelpCard m={m} onOpenBrowser={onOpenBrowser} />;
  else if (m.kind === "connect") content = <ConnectCard m={m} />;
  else if (m.kind === "agent_setup") content = <AgentSetupCard m={m} />;
  else
    content = (
      <div className="bub-wrap" onTouchStart={startPress} onTouchEnd={endPress} onTouchMove={endPress} onTouchCancel={endPress}>
        <div className="bub-anchor" ref={bubAnchorRef}>
          <div className={"bub" + (a ? " agent" : "") + (renderMd ? " md-bub" : "") + (hasDiagram ? " has-diagram" : "") + (files.length && !hasBody && !rt ? " files-only" : "") + (last ? " tail" : "")}>
            {rt && (
              <button type="button" className="reply-quote" onClick={() => onJump(rt.id)}>
                <span className="rq-name">{rt.authorName}</span>
                <span className="rq-text">{rt.excerpt}</span>
              </button>
            )}
            {hasBody && !a && m.meta?.skill && <SkillLabel skill={m.meta.skill} />}
            {hasBody && !a && m.meta?.skill ? withMentions(withoutCommand(m.body)) : hasBody && (renderMd ? <Markdown text={m.body} onOpenImage={openMdImage} /> : withMentions(m.body))}
            {a && Array.isArray(m.meta?.steps) && m.meta.steps.length > 0 && (
              <details className="msg-steps">
                <summary>How it got there</summary>
                {m.meta.steps.map((s: string, i: number) => (
                  <Markdown key={i} text={String(s)} />
                ))}
              </details>
            )}
            {images.length > 0 && (
              <div className={"att-imgs" + (images.length === 1 ? " single" : " grid") + (hasBody || rt ? " after" : "")}>
                {images.map((f, idx) => (
                  <button
                    key={f.id}
                    type="button"
                    className="att-img-btn"
                    aria-label={`View ${f.name}`}
                    onClick={() => onOpenLightbox(allLightboxImages, mdImages.length + idx)}
                  >
                    <img src={`/api/files/${f.id}`} alt={f.name} loading="lazy" width={f.width} height={f.height} />
                  </button>
                ))}
              </div>
            )}
            {otherFiles.length > 0 && (
              <div className={"att-files" + (hasBody || rt || images.length ? " after" : "")}>
                {otherFiles.map((f) => isPageFile(f) ? (
                  <span key={f.id} className="file-chip">
                    <button type="button" className="file-chip-open" aria-label={`Open ${f.name}`} title={`Open ${f.name}`} onClick={() => setOpenPage(f)}>
                      <span className="file-chip-ic">
                        <Icon n="globe" size="sm" />
                      </span>
                      <span className="file-chip-info">
                        <span className="file-chip-name">{f.name}</span>
                        <span className="file-chip-size">Open page · {formatBytes(f.size)}</span>
                      </span>
                    </button>
                    <a className="file-chip-dl" href={`/api/files/${f.id}?download=1`} download={f.name} aria-label={`Download ${f.name}`} title={`Download ${f.name}`}>
                      <Icon n="download" size="sm" />
                    </a>
                  </span>
                ) : (
                  <a key={f.id} className="file-chip" href={`/api/files/${f.id}?download=1`} download={f.name} title={`Download ${f.name}`}>
                    <span className="file-chip-ic">
                      <Icon n="file" size="sm" />
                    </span>
                    <span className="file-chip-info">
                      <span className="file-chip-name"><FileName name={f.name} /></span>
                      <span className="file-chip-size">{formatBytes(f.size)}</span>
                    </span>
                    <span className="file-chip-dl" aria-hidden="true">
                      <Icon n="download" size="sm" />
                    </span>
                  </a>
                ))}
              </div>
            )}
          </div>
          <div
            ref={pillRef}
            className={"msg-actions floating" + (flipBelow ? " flip-below" : "") + (flipX ? " flip-x" : "")}
            style={pillShiftX ? ({ "--pill-x": `${pillShiftX}px` } as CSSProperties) : undefined}
            role="toolbar"
            aria-label="Message actions"
          >
            {primaryEmojis.map((em) => {
              const mineHere = reactions.some((r) => r.emoji === em && r.mine);
              return (
                <button
                  key={em}
                  type="button"
                  className={"msg-act" + (mineHere ? " on" : "")}
                  aria-label={`React with ${em}`}
                  aria-pressed={mineHere}
                  title={`React with ${em}`}
                  onClick={() => {
                    setMoreEmojisOpen(false);
                    onReact(m.id, em, mineHere);
                  }}
                >
                  {em}
                </button>
              );
            })}
            {overflowEmojis.length > 0 && (
              <span className="msg-act-anchor">
                <button
                  type="button"
                  className={"msg-act" + (moreEmojisOpen ? " on" : "")}
                  aria-label="More reactions"
                  aria-expanded={moreEmojisOpen}
                  title="More reactions"
                  onClick={(e) => {
                    e.stopPropagation();
                    setMoreMenuOpen(false);
                    setMoreEmojisOpen((v) => !v);
                  }}
                >
                  <Icon n="smile" size="sm" />
                </button>
                {moreEmojisOpen && (
                  <div className="msg-subpop emoji-pop" role="group" aria-label="More reactions">
                    {overflowEmojis.map((em) => {
                      const mineHere = reactions.some((r) => r.emoji === em && r.mine);
                      return (
                        <button
                          key={em}
                          type="button"
                          className={"msg-act" + (mineHere ? " on" : "")}
                          aria-label={`React with ${em}`}
                          aria-pressed={mineHere}
                          title={`React with ${em}`}
                          onClick={() => {
                            setMoreEmojisOpen(false);
                            onReact(m.id, em, mineHere);
                          }}
                        >
                          {em}
                        </button>
                      );
                    })}
                  </div>
                )}
              </span>
            )}
            <span className="msg-act-sep" aria-hidden="true" />
            <button
              type="button"
              className="msg-act"
              aria-label="Reply"
              title="Reply"
              onClick={() => {
                setMoreEmojisOpen(false);
                setMoreMenuOpen(false);
                onReply({ id: m.id, authorName: name, excerpt });
              }}
            >
              <Icon n="reply" size="sm" />
            </button>
            {canSpeak && m.authorType === "agent" && m.kind === "text" && hasBody && (
              <button
                type="button"
                className={"msg-act" + (speaking ? " on speaking-stop" : "")}
                aria-label={speaking ? "Stop" : "Read aloud"}
                aria-pressed={speaking}
                title={speaking ? "Stop" : "Read aloud"}
                onClick={() => {
                  setMoreEmojisOpen(false);
                  setMoreMenuOpen(false);
                  onSpeak(m);
                }}
              >
                <Icon n={speaking ? "stop" : "volume"} size="sm" />
              </button>
            )}
            <span className="msg-act-anchor">
              <button
                type="button"
                className={"msg-act" + (moreMenuOpen ? " on" : "")}
                aria-label="More actions"
                aria-expanded={moreMenuOpen}
                title="More actions"
                onClick={(e) => {
                  e.stopPropagation();
                  setMoreEmojisOpen(false);
                  setMoreMenuOpen((v) => !v);
                }}
              >
                <Icon n="more" size="sm" />
              </button>
              {moreMenuOpen && (
                <div className="msg-subpop more-pop" role="menu" aria-label="More message actions">
                  {hasBody && (
                    <button type="button" role="menuitem" className="row-menu-item" onClick={copyText}>
                      <Icon n="copy" size="sm" />
                      Copy text
                    </button>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    className="row-menu-item"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      onReply({ id: m.id, authorName: name, excerpt });
                    }}
                  >
                    <Icon n="reply" size="sm" />
                    Reply
                  </button>
                </div>
              )}
            </span>
          </div>
        </div>
        <button
          type="button"
          className="msg-more"
          aria-label="Message actions"
          aria-expanded={actionsOpen}
          onClick={(e) => {
            e.stopPropagation();
            onToggleActions();
          }}
        >
          <Icon n="more" size="sm" />
        </button>
      </div>
    );
  return (
    <div
      data-msg-id={m.id}
      className={
        "m" +
        (mine ? " me" : "") +
        (first ? " gap" : "") +
        (flash ? " flash" : "") +
        (actionsOpen ? " actions-open" : "") +
        (actionsVisible ? " actions-visible" : "") +
        (speaking ? " is-speaking" : "")
      }
      style={tintVars(a)}
      onMouseEnter={onEnterMsg}
      onMouseLeave={onLeaveMsg}
      onFocus={() => {
        setFocused(true);
        computePlacement();
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setFocused(false);
          setMoreEmojisOpen(false);
          setMoreMenuOpen(false);
        }
      }}
    >
      {!mine && (last ? av : <span className="spacer" />)}
      <div className="stackm">
        {showName && (
          <span className="name">
            {name}
            {sourceLabel && <span className={`source-mark ${guestSource}`}>{sourceLabel}</span>}
          </span>
        )}
        {content}
        {a && m.meta?.web && <WebUsed web={m.meta.web} />}
        {openPage && <PagePreview file={openPage} onClose={closePage} />}
        {a && Array.isArray(m.meta?.skills) && <UsedSkills skills={m.meta.skills} />}
        {reactions.length > 0 && (
          <div className="rx-row">
            {reactions.map((r) => (
              <button
                key={r.emoji}
                type="button"
                className={"rx-chip" + (r.mine ? " on" : "")}
                aria-pressed={r.mine}
                title={rxTitle(r)}
                onClick={() => onReact(m.id, r.emoji, r.mine)}
              >
                <span>{r.emoji}</span>
                <span className="num">{r.count}</span>
              </button>
            ))}
          </div>
        )}
        {(last || speaking) && (
          <span className="meta">
            {last && <time>{hhmm(m.ts)}</time>}
            {last && m.meta?.handoff && " · handed over"}
            {last && m.meta?.firstTask && (m.meta.firstTask === "own" ? " · sent during setup" : " · started for you")}
            {speaking && (
              <span className="speaking-mark" role="status" aria-live="polite">
                <i aria-hidden="true" />
                Speaking
              </span>
            )}
          </span>
        )}
      </div>
    </div>
  );
}

function CentredNote({ m }: { m: Message }) {
  const { agent, go, me, isBuilder, isAdmin, hosted, fail, toast } = useStore();
  const [busy, setBusy] = useState(false);
  if (m.kind === "handoff") {
    const from = agent(m.meta.from);
    const to = agent(m.meta.to);
    return (
      <div className={"pill-c" + (m.meta.agentsChat ? " click" : "")} title={m.body} onClick={() => m.meta.agentsChat && go(`/chats/${m.meta.agentsChat}`)}>
        {from && <AgentAv a={from} size={28} dot={false} />}
        <span style={{ maxWidth: 460, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{m.body}</span>
        <Icon n="arrow" size="sm" />
        {to && <AgentAv a={to} size={28} dot={false} />}
        {m.meta.hop ? <span className="muted small">hand-off {m.meta.hop} of 5</span> : null}
      </div>
    );
  }
  if (m.kind === "memory") {
    const by = agent(m.meta.by);
    return (
      <div className="pill-c click" onClick={() => go(`/memory?f=${m.meta.scope === "chat" ? "chat" : m.meta.scope === "agent" ? "agent" : "team"}${m.meta.scope === "agent" && m.meta.by ? `&id=${m.meta.by}` : m.meta.scope === "chat" ? `&id=${m.chatId}` : ""}`)}>
        {by ? <AgentAv a={by} size={28} dot={false} /> : <Icon n="memory" size="sm" className="ic-sm" />}
        Saved to memory: {m.body}
      </div>
    );
  }
  if (m.kind === "trigger")
    return (
      <div className="pill-c note">
        {m.meta?.event ? <EventLogo slug={m.meta.event} source={m.meta.source} size={18} /> : <Icon n={m.meta?.watch ? "globe" : "zap"} size="sm" className="ic-sm" />}
        {m.meta.replay ? "Replayed: " : ""}
        {m.body}
      </div>
    );
  if (m.kind === "error")
    return (
      <div className="pill-c err">
        <Icon n="alert" size="sm" className="ic-sm" />
        {m.body}
      </div>
    );
  if (m.kind === "system" && m.meta.reason === "out_of_credits") {
    if (!isAdmin) return null;
    return (
      <div className="credit-chat-note" role="status">
        <Icon n="alert" size="sm" />
        <span className="grow">{m.body}</span>
        <button type="button" className="btn sm primary" onClick={() => go(hosted ? "/settings/credits" : "/settings/catalog")}>
          Top up
        </button>
      </div>
    );
  }
  if (m.kind === "system" && m.meta.reason === "trigger_paused" && m.meta.triggerId) {
    const canResume = isBuilder || (!!m.meta.requestedBy && m.meta.requestedBy === me.id);
    const resume = async () => {
      setBusy(true);
      try {
        await api.patch(`/api/chats/${m.chatId}/schedules/${m.meta.triggerId}`, { enabled: true });
        toast("Resumed");
      } catch (e) {
        fail(e);
      } finally {
        setBusy(false);
      }
    };
    return (
      <div className="paused-note" role="status">
        <Icon n="alert" size="sm" />
        <span className="grow">{m.body}</span>
        {m.meta.resumed ? (
          <span className="status done">Resumed</span>
        ) : (
          canResume && (
            <button className="btn sm primary" disabled={busy} onClick={resume}>
              Resume
            </button>
          )
        )}
      </div>
    );
  }
  if (m.kind === "system" && m.meta.reason === "mailbox_paused" && m.meta.agentId) {
    const needsReauth = !!m.meta.reauthRequired;
    const resume = async () => {
      setBusy(true);
      try {
        if (needsReauth) {
          const r = await api.post<{ url: string }>(`/api/agents/${m.meta.agentId}/mailbox/oauth/start`, {
            provider: "microsoft",
            action: "reauth",
          });
          window.location.assign(r.url);
          return;
        }
        await api.post(`/api/agents/${m.meta.agentId}/mailbox/resume`);
        toast("Mailbox resumed");
      } catch (e) {
        if (needsReauth) {
          go(`/agents/${m.meta.agentId}`);
        } else {
          fail(e);
        }
      } finally {
        setBusy(false);
      }
    };
    return (
      <div className="paused-note" role="status">
        <Icon n="alert" size="sm" />
        <span className="grow">{m.body}</span>
        {m.meta.resumed ? (
          <span className="status done">{needsReauth ? "Reconnected" : "Resumed"}</span>
        ) : (
          isBuilder && (
            <button className="btn sm primary" disabled={busy} onClick={resume}>
              {needsReauth ? "Sign in again" : "Resume"}
            </button>
          )
        )}
      </div>
    );
  }
  const guard = m.authorType === "agent" ? agent(m.authorId) : undefined;
  return (
    <div className={"pill-c" + (m.meta.reason === "hop_limit" ? " warn" : " note")}>
      {guard ? <AgentAv a={guard} size={28} dot={false} /> : <Icon n="flag" size="sm" className="ic-sm" />}
      {m.body}
    </div>
  );
}

// ---------------------------------------------------------------- cards
export function TaskBox({ t, onToggle }: { t: Pick<Task, "status">; onToggle?: () => void }) {
  const cls = t.status === "done" ? "box ok" : t.status === "working" || t.status === "checking" ? "box run" : t.status === "needs_you" ? "box ask" : "box";
  return (
    <span
      className={cls + (onToggle ? " click" : "")}
      role={onToggle ? "checkbox" : undefined}
      aria-checked={t.status === "done"}
      onClick={(e) => {
        e.stopPropagation();
        onToggle?.();
      }}
    >
      {t.status === "done" && <Icon n="check" />}
    </span>
  );
}

function BrowserHelpCard({ m, onOpenBrowser }: { m: Message; onOpenBrowser: (agentId: string, focusControl?: boolean) => void }) {
  const { agent } = useStore();
  const aid = String(m.meta?.agentId || m.authorId || "");
  const ag = aid ? agent(aid) : undefined;
  const name = ag?.name || m.meta?.agentName || "Agent";
  const resolved = !!m.meta?.resolved;
  return (
    <div className="card browser-help-card">
      <div className="card-h">
        <Icon n="globe" size="sm" />
        <span>{name} needs you in the browser</span>
        {resolved && (
          <span className="status done" style={{ marginLeft: "auto" }}>
            Done
          </span>
        )}
      </div>
      <div className="card-b">{m.body}</div>
      {!resolved && aid && (
        <div className="card-f">
          <button type="button" className="btn sm primary" onClick={() => onOpenBrowser(aid, true)}>
            <Icon n="globe" size="sm" />
            Open browser
          </button>
        </div>
      )}
    </div>
  );
}

function PlanCard({ m }: { m: Message }) {
  const { agent, user, fail, go } = useStore();
  const steps: Task[] = m.meta.steps ?? [];
  const done = steps.filter((s) => s.status === "done").length;
  const toggle = (t: Task) => api.patch(`/api/tasks/${t.id}`, { status: t.status === "done" ? "todo" : "done" }).catch(fail);
  return (
    <div className="card">
      <div className="card-h">
        {m.body || "Plan"}
        <span className="muted">
          {done} of {steps.length} done
        </span>
      </div>
      <div className="card-b">
        <ul className="todo">
          {steps.map((t) => (
            <li key={t.id}>
              <TaskBox t={t} onToggle={() => toggle(t)} />
              <span
                className={(t.status === "done" ? "done-t " : "") + "task-link"}
                onClick={() => go(`/tasks/${m.chatId}?task=${t.id}`)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), go(`/tasks/${m.chatId}?task=${t.id}`))}
              >
                {t.title}
              </span>
              <span className="who">
                <PriorityMark priority={t.priority} />
                {(t.commentCount ?? 0) > 0 && (
                  <span className="task-cm-count" aria-label={`${t.commentCount} comments`} title={`${t.commentCount} comments`}>
                    <Icon n="chat" size="sm" />
                    {t.commentCount}
                  </span>
                )}
                {t.status === "needs_you" && <Icon n="lock" size="sm" className="muted" />}
                {t.assigneeType === "agent" && <WorkingMark a={agent(t.assigneeId)} chatId={m.chatId} done={t.status === "done"} />}
                {t.assigneeType === "agent" && <AgentAv a={agent(t.assigneeId)} size={28} dot={false} />}
                {t.assigneeType === "user" && <UserAv u={user(t.assigneeId)} size={28} />}
              </span>
            </li>
          ))}
        </ul>
      </div>
      <div className="card-f">
        <button className="btn sm ghost" onClick={() => go(`/tasks/${m.chatId}`)}>
          Open tasks
          <Icon n="right" size="sm" />
        </button>
      </div>
    </div>
  );
}

function PageCard({ m }: { m: Message }) {
  const { go } = useStore();
  const meta = m.meta ?? {};
  const pageId = String(meta.pageId ?? "");
  const title = String(meta.title || m.body || "Untitled page");
  const icon = String(meta.icon ?? "");
  const updatedAt = Number(meta.updatedAt || m.ts);
  const s = Math.max(0, Math.round((Date.now() - updatedAt) / 1000));
  const when = s < 60 ? "Updated just now" : `Updated ${ago(updatedAt)}`;

  return (
    <div className="card page-card">
      <div className="page-card-row">
        <span className="pg-row-ic" aria-hidden="true">
          {icon ? <span className="pg-emoji">{icon}</span> : <Icon n="doc" />}
        </span>
        <div className="grow" style={{ minWidth: 0 }}>
          <div className="page-card-title">{title}</div>
          <div className="small muted">{when}</div>
        </div>
        {pageId && (
          <button type="button" className="btn sm primary" onClick={() => go(`/pages/${pageId}`)}>
            Open
          </button>
        )}
      </div>
    </div>
  );
}

function scheduleStatus(s: { enabled?: boolean; pausedReason?: string; deleted?: boolean }): { cls: string; label: string } {
  if (s.deleted) return { cls: "off", label: "Deleted" };
  if (s.enabled) return { cls: "done", label: "Active" };
  if (s.pausedReason === "failures") return { cls: "blocked", label: "Paused after 5 failed runs" };
  if (s.pausedReason === "ended") return { cls: "off", label: "Ended" };
  if (s.pausedReason === "left") return { cls: "off", label: "Paused, the person left" };
  return { cls: "off", label: "Paused" };
}

function watchRelTime(ts: number): string {
  if (!ts) return "not yet";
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

function ScheduleCard({ m, dm }: { m: Message; dm: boolean }) {
  const { agent, user, me, isBuilder, fail, toast } = useStore();
  const [busy, setBusy] = useState(false);
  const meta = m.meta ?? {};
  const triggerId = String(meta.triggerId ?? "");
  const ownerAgent = agent(String(meta.agentId || meta.createdById || m.authorId || ""));
  const deleted = !!meta.deleted;
  const enabled = !!meta.enabled && !deleted;
  const pausedReason = String(meta.pausedReason ?? "");
  const runAt = Number(meta.runAt ?? 0);
  const untilTs = Number(meta.untilTs ?? 0);
  const tz = String(meta.tz ?? "");
  const nextRunAt = meta.nextRunAt ? Number(meta.nextRunAt) : null;
  const requestedBy = String(meta.requestedBy ?? "");
  const watch = meta.watch as { url?: string; host?: string; every?: WatchInterval; lastCheckedAt?: number; lastChangedAt?: number; lastError?: string } | null | undefined;
  const event = meta.event as AppEvent | null | undefined;
  const canManage = !deleted && !!triggerId && (isBuilder || (!!requestedBy && requestedBy === me.id));
  const st = scheduleStatus({ enabled, pausedReason, deleted });
  const canResume = !enabled && !deleted && pausedReason !== "ended";

  const setEnabled = async (next: boolean) => {
    setBusy(true);
    try {
      await api.patch(`/api/chats/${m.chatId}/schedules/${triggerId}`, { enabled: next });
      toast(next ? "Resumed" : "Paused");
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    setBusy(true);
    try {
      await api.del(`/api/chats/${m.chatId}/schedules/${triggerId}`);
      toast(watch ? "Watch deleted" : event ? "Event deleted" : "Schedule deleted");
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={"card sched-card" + (deleted ? " dim" : "")}>
      <div className="card-h sched-head">
        {event ? (
          <EventLogo slug={event.slug} source={event.source} size={26} label={event.appName} />
        ) : (
          <Icon n={watch ? "globe" : runAt > 0 ? "clock" : "calendar"} size="sm" style={{ color: "var(--ink-2)" }} />
        )}
        <span className="grow ellip">{meta.name || m.body || (watch ? "Page watch" : "Schedule")}</span>
        {!dm && ownerAgent && (
          <span className="sched-agent">
            <AgentAv a={ownerAgent} size={20} dot={false} />
            <span>{ownerAgent.name}</span>
          </span>
        )}
        <span className={`status ${st.cls}`}>{st.label}</span>
      </div>
      <div className="card-b">
        {watch ? (
          <div className="sched-meta">
            <div>
              <b>{watch.host || watch.url}</b> · {(watch.every && WATCH_CHECK_LABEL[watch.every]) || meta.scheduleText || "Checks every hour"}
            </div>
            <div className="small muted">
              Last checked: {watchRelTime(Number(watch.lastCheckedAt ?? 0))} · Last changed: {watchRelTime(Number(watch.lastChangedAt ?? 0))}
            </div>
            {watch.lastError && <div className="err-msg" style={{ marginTop: 4 }}>{watch.lastError}</div>}
          </div>
        ) : (
          <div className="sched-meta">
            <div>{meta.scheduleText || meta.schedule || "Schedule"}</div>
            {event && eventSettingsText(event) && <div className="small muted" style={{ overflowWrap: "anywhere" }}>{eventSettingsText(event)}</div>}
            {enabled && !runAt && nextRunAt && <div className="small muted">Next run: {formatInZone(nextRunAt, tz)}</div>}
            {!runAt && untilTs > 0 && pausedReason !== "ended" && <div className="small muted">Ends {formatDateInZone(untilTs, tz)}</div>}
          </div>
        )}
        {meta.prompt && (
          <div className="sched-prompt">
            <span>{meta.prompt}</span>
          </div>
        )}
        {requestedBy && <div className="small muted" style={{ marginTop: 8 }}>Asked by {requestedBy === me.id ? "you" : personName(user(requestedBy))}</div>}
      </div>
      {canManage && (
        <div className="card-f">
          {enabled ? (
            <button className="btn sm sched-pill" disabled={busy} onClick={() => setEnabled(false)}>
              <Icon n="pause" size="sm" />
              Pause
            </button>
          ) : (
            canResume && (
              <button className="btn sm primary" disabled={busy} onClick={() => setEnabled(true)}>
                <Icon n="play" size="sm" />
                Resume
              </button>
            )
          )}
          <button className="btn sm ghost danger" style={{ marginLeft: "auto" }} disabled={busy} onClick={remove}>
            <Icon n="trash" size="sm" />
            Delete
          </button>
        </div>
      )}
    </div>
  );
}

export function argsSummary(args: any): string {
  if (args == null) return "";
  if (typeof args !== "object") return String(args);
  const parts = Object.entries(args).map(([k, v]) => `${k}=${typeof v === "string" ? JSON.stringify(v.length > 60 ? v.slice(0, 60) + "…" : v) : JSON.stringify(v)}`);
  return parts.join(", ");
}

export function decisionText(ap: Pick<Approval, "state" | "decision" | "decidedBy"> & { reason?: string | null }, userName: (id: string) => string): string {
  const by = ap.decidedBy && ap.decidedBy !== "system" ? userName(ap.decidedBy) : "";
  if (ap.state === "approved") return `${ap.decision === "allow_always" ? "Always allowed" : "Approved once"}${by ? ` by ${by}` : ""}`;
  if (ap.state === "denied") return `Denied${by ? ` by ${by}` : ""}`;
  if (ap.state === "expired") return "No answer in time, so no";
  if (ap.state === "cancelled") return ap.reason ? `Closed. ${ap.reason}` : "Cancelled";
  return "Waiting for you";
}

export async function decide(id: string, decision: "allow_once" | "allow_always" | "deny"): Promise<Approval> {
  return (await api.post(`/api/approvals/${id}/decide`, { decision })).approval;
}

function EmailCard({ m, onOpenLightbox }: { m: Message; onOpenLightbox: (images: LightboxImage[], index: number) => void }) {
  const [expanded, setExpanded] = useState(false);
  const meta = m.meta ?? {};
  const subject = String(meta.subject || m.body || "(no subject)");
  const fromName = String(meta.fromName || meta.displayName || "");
  const fromAddr = String(meta.from || "");
  const preview = String(meta.preview ?? "");
  const fullText = String(meta.fullText ?? preview);
  const truncated = !!meta.truncated && fullText.length > preview.length;
  const shownText = expanded ? fullText : preview;
  const receivedAt = Number(meta.receivedAt || m.ts);
  const files: MessageFile[] = Array.isArray(meta.files) ? meta.files : [];
  const images = files.filter((f) => isImageMime(f.mime));
  const otherFiles = files.filter((f) => !isImageMime(f.mime));
  const skipped: { name: string; size?: number; reason?: string }[] = Array.isArray(meta.skippedAttachments) ? meta.skippedAttachments : [];
  const lightboxImages: LightboxImage[] = images.map((f) => ({ src: `/api/files/${f.id}`, name: f.name, downloadUrl: `/api/files/${f.id}?download=1` }));

  return (
    <div className="card email-card">
      <div className="card-h email-head">
        <span className="email-ic" aria-hidden="true">
          <Icon n="mail" size="sm" />
        </span>
        <span className="grow ellip">{subject}</span>
        <span className="muted">{hhmm(receivedAt)}</span>
      </div>
      <div className="card-b">
        <div className="email-meta small muted">
          <span>
            <b>From:</b> {fromName && fromName !== fromAddr ? `${fromName} <${fromAddr}>` : fromAddr || "Unknown"}
          </span>
        </div>
        {shownText && <div className="email-body">{shownText}</div>}
        {truncated && (
          <button type="button" className="btn sm soft email-expand" onClick={() => setExpanded((v) => !v)}>
            {expanded ? "Hide full email" : "Show full email"}
          </button>
        )}
        {images.length > 0 && (
          <div className={"att-imgs" + (images.length === 1 ? " single" : " grid") + " after"}>
            {images.map((f, idx) => (
              <button
                key={f.id}
                type="button"
                className="att-img-btn"
                aria-label={`View ${f.name}`}
                onClick={() => onOpenLightbox(lightboxImages, idx)}
              >
                <img src={`/api/files/${f.id}`} alt={f.name} loading="lazy" width={f.width} height={f.height} />
              </button>
            ))}
          </div>
        )}
        {(otherFiles.length > 0 || skipped.length > 0) && (
          <div className="att-files after">
            {otherFiles.map((f) => (
              <a key={f.id} className="file-chip" href={`/api/files/${f.id}?download=1`} download={f.name} title={`Download ${f.name}`}>
                <span className="file-chip-ic">
                  <Icon n="file" size="sm" />
                </span>
                <span className="file-chip-info">
                  <span className="file-chip-name"><FileName name={f.name} /></span>
                  <span className="file-chip-size">{formatBytes(f.size)}</span>
                </span>
                <span className="file-chip-dl" aria-hidden="true">
                  <Icon n="download" size="sm" />
                </span>
              </a>
            ))}
            {skipped.map((s, i) => (
              <span key={`${s.name}-${i}`} className="file-chip skipped">
                <span className="file-chip-ic">
                  <Icon n="file" size="sm" />
                </span>
                <span className="file-chip-info">
                  <span className="file-chip-name"><FileName name={s.name} /></span>
                  <span className="file-chip-size">{s.reason || "too large"}</span>
                </span>
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function EmailSentCard({ m }: { m: Message }) {
  const [expanded, setExpanded] = useState(false);
  const meta = m.meta ?? {};
  const toList: string[] = Array.isArray(meta.to) ? meta.to : meta.to ? [String(meta.to)] : [];
  const subject = String(meta.subject || m.body || "(no subject)");
  const body = String(meta.body ?? "");
  const isLong = body.length > 500;
  const shown = expanded || !isLong ? body : body.slice(0, 500).trimEnd() + "...";
  const attachments: { name: string; size?: number }[] = Array.isArray(meta.attachments) ? meta.attachments : [];

  return (
    <div className="card email-sent-card">
      <div className="card-h email-head">
        <span className="email-sent-ic" aria-hidden="true">
          <Icon n="check" size="sm" />
        </span>
        <span className="grow">Email sent</span>
        <span className="muted">{hhmm(Number(meta.sentAt || m.ts))}</span>
      </div>
      <div className="card-b">
        <div className="email-meta small">
          {toList.length > 0 && (
            <div>
              <span className="muted">To:</span> {toList.join(", ")}
            </div>
          )}
          <div>
            <span className="muted">Subject:</span> <b>{subject}</b>
          </div>
        </div>
        {shown && <div className="email-body">{shown}</div>}
        {isLong && (
          <button type="button" className="btn sm soft email-expand" onClick={() => setExpanded((v) => !v)}>
            {expanded ? "Hide full email" : "Show full email"}
          </button>
        )}
        {attachments.length > 0 && (
          <div className="small muted" style={{ marginTop: 8 }}>
            Attachments: {attachments.map((a) => a.name).join(", ")}
          </div>
        )}
      </div>
    </div>
  );
}

function AutoActionNote({ m }: { m: Message }) {
  const { agent, upsertAgent, isBuilder, fail, toast } = useStore();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const agentId = String(m.meta?.agentId ?? "");
  const ag = agentId ? agent(agentId) : undefined;
  const agentName = String(m.meta?.agentName ?? ag?.name ?? "Agent");
  const toolName = String(m.meta?.tool ?? "");
  const canRevert = isBuilder && !!ag && ag.autonomy === "auto";
  const revert = async () => {
    if (!ag) return;
    setBusy(true);
    try {
      const r = await api.patch<{ agent: Agent }>(`/api/agents/${ag.id}`, { autonomy: "act" });
      upsertAgent(r.agent);
      toast(`${ag.name} will ask first again`);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className="auto-note" role="note">
        <span className="auto-note-ic" aria-hidden="true">
          <Icon n="zap" size="sm" />
        </span>
        <span className="auto-note-text">
          {m.meta?.phrase ? (
            <>
              <b>{agentName}</b> did this without asking: {String(m.meta.phrase)}
            </>
          ) : (
            <>
              <b>{agentName}</b> ran <code className="tool">{toolName || "a tool"}</code> without asking
            </>
          )}
        </span>
        <span className="auto-note-actions">
          <button type="button" className="btn xs ghost" onClick={() => setOpen(true)}>
            Details
          </button>
          {canRevert && (
            <button type="button" className="btn xs soft" disabled={busy} onClick={() => void revert()}>
              {busy ? "Saving…" : "Ask first again"}
            </button>
          )}
        </span>
      </div>
      {open && (
        <Modal title={m.meta?.phrase ? `${agentName}: ${String(m.meta.phrase)}` : `${agentName} ran ${toolName || "a tool"}`} width={500} onClose={() => setOpen(false)}>
          <div className="col" style={{ gap: 12 }}>
            <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
              <span className={`status ${m.meta?.status === "error" ? "blocked" : "done"}`}>
                {m.meta?.status === "error" ? "Error" : "Completed"}
              </span>
              <span className="small muted">Ran automatically in Work on its own mode</span>
              {m.meta?.identity && <span className="small muted">· {asWho(String(m.meta.identity))}</span>}
            </div>
            <div>
              <label className="label">Arguments</label>
              <pre className="json">{JSON.stringify(m.meta?.args ?? {}, null, 2)}</pre>
            </div>
            {m.meta?.result && (
              <div>
                <label className="label">Result</label>
                <pre className="json">{String(m.meta.result)}</pre>
              </div>
            )}
            {m.meta?.requestId && (
              <div className="small muted">
                Request ID: <code className="tool">{String(m.meta.requestId)}</code>
              </div>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}

/** "as the person who asked", "with Gmail" */
export const asWho = (identity: string): string => (/^as /.test(identity) ? identity : / \(agent identity\)$/.test(identity) ? `with ${identity.replace(/ \(agent identity\)$/, "")}` : `as ${identity}`);

function ApprovalCard({ m, ap }: { m: Message; ap?: Approval }) {
  const { me, user, agent, upsertAgent, isBuilder, autoApprovalsEnabled, fail, go, toast } = useStore();
  const [busy, setBusy] = useState(false);
  const [confirmAuto, setConfirmAuto] = useState(false);
  const state = (m.meta.state as Approval["state"]) ?? ap?.state ?? "pending";
  const d = ap?.detail ?? {};
  const inWords = !!(d.emailPreview || d.words);
  const mayApprove = canApprove(ap, me.id);
  const alwaysAskReason = typeof d.alwaysAskReason === "string" ? d.alwaysAskReason : "";
  const ag = ap?.agentId ? agent(ap.agentId) : undefined;
  const showStopAsking =
    state === "pending" &&
    mayApprove &&
    isBuilder &&
    autoApprovalsEnabled &&
    !!ag &&
    ag.autonomy !== "auto" &&
    !alwaysAskReason;
  const act = async (decision: "allow_once" | "allow_always" | "deny") => {
    setBusy(true);
    try {
      await decide(m.meta.approvalId, decision);
      toast(decision === "deny" ? "Denied. The agent was told." : "Approved");
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  const stopAskingAndApprove = async () => {
    if (!ag) return;
    setBusy(true);
    try {
      const r = await api.patch<{ agent: Agent }>(`/api/agents/${ag.id}`, { autonomy: "auto" });
      upsertAgent(r.agent);
      await decide(m.meta.approvalId, "allow_once");
      setConfirmAuto(false);
      toast(`${ag.name} now works on its own`);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  const decided = { state, decision: m.meta.decision ?? ap?.decision ?? null, decidedBy: m.meta.decidedBy ?? ap?.decidedBy ?? null, reason: m.meta.reason ?? ap?.reason ?? null };
  const alwaysLabel = ap?.source === "acp" ? "Always for this agent" : "Always in this chat";
  const stopLabel = ag ? `Stop asking for ${ag.name}` : "";
  return (
    <div className={`card ap-card${state === "pending" ? " pending" : ""}`}>
      <div className="card-h">
        <Icon n="shield" size="sm" style={{ color: state === "pending" ? "var(--waiting)" : "var(--ink-3)" }} />
        {m.body}
      </div>
      <div className="card-b">
        {inWords ? (
          <ApprovalWords detail={d} />
        ) : d.tool || d.title ? (
          <div className="ap-code">
            <code className="tool" style={{ background: "none", padding: 0 }}>
              {d.tool ? `${d.tool}(${argsSummary(d.args)})` : d.title}
            </code>
          </div>
        ) : null}
        {alwaysAskReason && (
          <div className="small muted" style={{ marginTop: 8 }}>
            Always asks: {alwaysAskReason}
          </div>
        )}
        {state === "pending" && !mayApprove && (
          <div className="small muted" style={{ marginTop: 8 }}>
            This uses {user(d.onlyUser)?.name ?? "another person"}'s own account. Only they can approve it.
          </div>
        )}
        {state === "pending" && mayApprove && d.emailPreview && (
          <div className="small muted" style={{ marginTop: 8 }}>
            Want a change? Write it in the chat.
          </div>
        )}
        <div className="ap-meta small muted">
          <span className="ap-meta-text">
            {inWords ? "" : d.identity ? asWho(d.identity) : d.sandbox ? `inside its ${d.sandbox} sandbox` : ""}
            {ap ? `${!inWords && (d.identity || d.sandbox) ? " · " : ""}asked ${hhmm(ap.createdAt)}` : ""}
          </span>
          {state === "pending" && (
            <button type="button" className="ap-details" onClick={() => go(`/needs/${m.meta.approvalId}`)}>
              Details
            </button>
          )}
        </div>
      </div>
      <div className="card-f ap-actions">
        {state === "pending" ? (
          <>
            {mayApprove && <div className="ap-primary">
              <button type="button" className="btn primary sm" disabled={busy} onClick={() => act("allow_once")}>
                <span className="ellip">Approve once</span>
              </button>
              <button type="button" className="btn sm ap-always" disabled={busy} title={alwaysLabel} onClick={() => act("allow_always")}>
                <span className="ellip">{alwaysLabel}</span>
              </button>
            </div>}
            <div className="ap-secondary">
              {showStopAsking && (
                <button
                  type="button"
                  className="btn sm ghost ap-stop"
                  disabled={busy}
                  title={stopLabel}
                  aria-label={stopLabel}
                  onClick={() => setConfirmAuto(true)}
                >
                  <span className="ellip">{stopLabel}</span>
                </button>
              )}
              <button type="button" className="btn sm ghost ap-deny" disabled={busy} onClick={() => act("deny")}>
                <span className="ellip">Deny</span>
              </button>
            </div>
          </>
        ) : (
          <span className={`status ${state === "approved" ? "done" : state === "denied" ? "blocked" : "off"}`}>
            <Icon n={state === "approved" ? "check" : "x"} />
            {decisionText(decided as any, (id) => user(id)?.name ?? "someone")}
          </span>
        )}
      </div>
      {confirmAuto && ag && (
        <ConfirmWorkOnOwnModal
          agentName={ag.name}
          busy={busy}
          onClose={() => setConfirmAuto(false)}
          onConfirm={() => void stopAskingAndApprove()}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- shared @mention helpers
export interface MentionQuery {
  q: string;
  start: number;
}

export function detectMentionQuery(value: string, caret: number): MentionQuery | null {
  const before = value.slice(0, caret);
  const mm = /(^|[^\p{L}\p{N}_@])@([\p{L}\p{M}\p{N}_-]*)$/iu.exec(before);
  return mm ? { q: mm[2], start: caret - mm[2].length - 1 } : null;
}

export function filterMentionAgents(agents: Agent[], q: string, includeAll: boolean): (Agent | "all")[] {
  const low = q.toLowerCase();
  const list: (Agent | "all")[] = agents.filter((a) => a.handle.startsWith(low) || a.name.toLowerCase().startsWith(low));
  if (includeAll && agents.length > 1 && ["all", "everyone"].some((w) => w.startsWith(low))) list.unshift("all");
  return list;
}

/** For the text box above which the popover is open: the arrow keys move in the list, the focus stays in the box. */
export const mentionAria = (open: boolean, sel: number) => (open ? { "aria-expanded": true, "aria-controls": "mention-list", "aria-activedescendant": `mention-${sel}` } : {});

export function MentionPopover({
  agents,
  matches,
  sel,
  onPick,
  onAddAgent,
  people = [],
  onPickPerson,
  className = "card mention-pop",
}: {
  agents: Agent[];
  matches: (Agent | "all")[];
  sel: number;
  onPick: (a: Agent | "all") => void;
  onAddAgent?: () => void;
  people?: PersonHit[];
  onPickPerson?: (p: PersonHit) => void;
  className?: string;
}) {
  return (
    <div className={className}>
      <div className="small muted" style={{ fontWeight: 600, padding: "6px 10px" }}>
        {onPickPerson ? "In this chat" : "Agents in this chat"}
      </div>
      {matches.length + people.length === 0 && (
        <div className="small muted" style={{ padding: "6px 10px" }}>
          {onPickPerson ? "Nobody by that name here." : agents.length ? "No agent by that name here." : "No agents in this chat yet."}
        </div>
      )}
      <div role="listbox" id="mention-list" aria-label={onPickPerson ? "In this chat" : "Agents in this chat"}>
        {matches.map((a, i) =>
          a === "all" ? (
            <div
              key="all"
              id={`mention-${i}`}
              role="option"
              aria-selected={i === sel}
              className={"row-chat" + (i === sel ? " on" : "")}
              onMouseDown={(e) => {
                e.preventDefault();
                onPick("all");
              }}
            >
              <span className="all-av" aria-hidden="true">
                {agents.slice(0, 3).map((x) => (
                  <AgentAv key={x.id} a={x} size={26} dot={false} />
                ))}
              </span>
              <div className="mid">
                <div className="t">
                  <b>Everyone</b>
                </div>
                <div className="p">@all · all {agents.length} agents answer</div>
              </div>
            </div>
          ) : (
            <div
              key={a.id}
              id={`mention-${i}`}
              role="option"
              aria-selected={i === sel}
              className={"row-chat" + (i === sel ? " on" : "")}
              onMouseDown={(e) => {
                e.preventDefault();
                onPick(a);
              }}
            >
              <AgentAv a={a} size={40} />
              <div className="mid">
                <div className="t">
                  <b>{a.name}</b>
                  <time>{a.roleTitle}</time>
                </div>
                <div className="p">
                  @{a.handle} · {statusLabel(a.status)}
                  {a.status.detail && vis(a.status) === "working" ? ` · ${a.status.detail}` : ""}
                </div>
              </div>
            </div>
          ),
        )}
        {people.map((p, j) => (
          <div
            key={p.user.id}
            id={`mention-${matches.length + j}`}
            role="option"
            aria-selected={matches.length + j === sel}
            className={"row-chat" + (matches.length + j === sel ? " on" : "")}
            onMouseDown={(e) => {
              e.preventDefault();
              onPickPerson?.(p);
            }}
          >
            <UserAv u={p.user} size={40} />
            <div className="mid">
              <div className="t">
                <b>{p.user.name}</b>
              </div>
              <div className="p">@{p.handle} · agents don't answer this</div>
            </div>
          </div>
        ))}
      </div>
      {onAddAgent && (
        <div
          className="row"
          style={{ padding: "8px 10px", gap: 10, borderTop: "1px solid var(--line)", marginTop: 4, color: "var(--ink-2)", fontSize: 14, cursor: "pointer" }}
          onMouseDown={(e) => {
            e.preventDefault();
            onAddAgent();
          }}
        >
          <span style={{ width: 36, height: 36, borderRadius: 11, background: "var(--bg)", display: "grid", placeItems: "center" }}>
            <Icon n="plus" />
          </span>
          Add an agent to this chat
        </div>
      )}
    </div>
  );
}

/** A file name that breaks after "_", "-" or "…" when it needs two lines, not inside "v2.pdf". */
function FileName({ name }: { name: string }) {
  return (shortFileName(name).match(/[^_…-]*[_…-]|[^_…-]+$/g) ?? []).map((part, i) => (
    <Fragment key={i}>
      {i > 0 && <wbr />}
      {part}
    </Fragment>
  ));
}

// ---------------------------------------------------------------- composer
const MAX_ATTACHMENTS = 10;

function Composer({
  chat,
  agents,
  replyTo,
  onCancelReply,
  placeholder,
  onOpenInfo,
  addFilesRef,
  voiceModeOpen = false,
  onDictationStart,
}: {
  chat: Chat;
  agents: Agent[];
  replyTo: ReplyTarget | null;
  onCancelReply: () => void;
  placeholder: string;
  onOpenInfo: () => void;
  addFilesRef: MutableRefObject<((files: File[]) => void) | null>;
  voiceModeOpen?: boolean;
  onDictationStart?: () => void;
}) {
  const { me, users, fail, toast, drafts, setTypingDraftChatId, setDraft, clearDraft, voiceSettings } = useStore();
  const phone = usePhone();
  const [text, setText] = useState(() => drafts[chat.id] ?? "");
  const [sending, setSending] = useState(false);
  const [mention, setMention] = useState<MentionQuery | null>(null);
  const [plusOpen, setPlusOpen] = useState(false);
  const [sel, setSel] = useState(0);
  const attKey = attachmentKey(me.id, chat.id);
  const attachments = useSyncExternalStore(onAttachments, () => pendingAttachments(attKey));
  const [dictSnap, setDictSnap] = useState<DictationSnapshot>({ phase: "idle", listening: false, transcribing: false, elapsedMs: 0, interim: "", error: "" });
  const [micNotice, setMicNotice] = useState(false);
  const ta = useRef<HTMLTextAreaElement>(null);
  const doneBtnRef = useRef<HTMLButtonElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const plusBtnRef = useRef<HTMLButtonElement>(null);
  const plusMenuRef = useRef<HTMLDivElement>(null);
  const plusItemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const textRef = useRef(text);
  textRef.current = text;
  const selRef = useRef<{ start: number; end: number }>({ start: text.length, end: text.length });
  const pendingFocusCaretRef = useRef<number | null>(null);
  const dictRef = useRef<DictationController | null>(null);
  const micMonitorRef = useRef<MicLevelMonitor | null>(null);
  const canDictate = useMemo(() => isSpeechRecognitionSupported(), []);

  useEffect(() => {
    if (replyTo) ta.current?.focus();
  }, [replyTo]);

  const addFiles = useCallback(
    (incoming: File[]) => {
      const setAttachments = (change: (cur: PendingAttachment[]) => PendingAttachment[]) => changeAttachments(attKey, change);
      const slots = MAX_ATTACHMENTS - pendingAttachments(attKey).length;
      if (slots <= 0) {
        toast(`You can attach up to ${MAX_ATTACHMENTS} files per message`, true);
        return;
      }
      const list = incoming.slice(0, slots);
      if (incoming.length > slots) toast(`Only the first ${slots} file${slots === 1 ? "" : "s"} were added (max ${MAX_ATTACHMENTS})`, true);
      for (const file of list) {
        const localId = nextAttachmentId();
        const isImg = isImageMime(file.type);
        const previewUrl = isImg ? URL.createObjectURL(file) : undefined;
        const job = uploadChatFile(chat.id, file, (pct) => {
          setAttachments((cur) => cur.map((x) => (x.localId === localId ? { ...x, progress: pct } : x)));
        });
        const item: PendingAttachment = {
          localId,
          name: file.name || "file",
          size: file.size,
          isImage: isImg,
          previewUrl,
          status: "uploading",
          progress: 0,
          abort: job.abort,
        };
        setAttachments((cur) => [...cur, item]);
        job.promise
          .then((uploaded) => {
            setAttachments((cur) =>
              cur.map((x) =>
                x.localId === localId
                  ? {
                      ...x,
                      status: "ready",
                      progress: 100,
                      uploaded,
                      name: uploaded.name,
                      size: uploaded.size,
                      isImage: isImageMime(uploaded.mime),
                      abort: undefined,
                    }
                  : x,
              ),
            );
          })
          .catch((e) => {
            setAttachments((cur) =>
              cur.map((x) =>
                x.localId === localId
                  ? { ...x, status: "error", error: e instanceof Error ? e.message : "Upload failed", abort: undefined }
                  : x,
              ),
            );
          });
      }
    },
    [attKey, chat.id, toast],
  );

  useEffect(() => {
    addFilesRef.current = addFiles;
    return () => {
      addFilesRef.current = null;
    };
  }, [addFiles, addFilesRef]);

  const removeAttachment = (localId: string) => dropAttachments(attKey, localId);

  const onPaste = (e: RCE<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    const files: File[] = [];
    for (const item of items) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (!files.length && e.clipboardData?.files?.length) {
      files.push(...Array.from(e.clipboardData.files));
    }
    if (!files.length) return;
    if (!e.clipboardData?.getData("text/plain")) e.preventDefault();
    addFiles(files);
  };

  const updateText = useCallback(
    (raw: string) => {
      const capped = clampDraft(raw);
      setText(capped);
      setDraft(chat.id, capped);
      setTypingDraftChatId(capped.trim() ? chat.id : "");
    },
    [chat.id, setDraft, setTypingDraftChatId],
  );

  useEffect(() => {
    setTypingDraftChatId("");
    return () => setTypingDraftChatId("");
  }, [chat.id, setTypingDraftChatId]);

  const recordSelection = useCallback(() => {
    const el = ta.current;
    if (!el) return;
    selRef.current = { start: el.selectionStart ?? textRef.current.length, end: el.selectionEnd ?? textRef.current.length };
  }, []);

  const cancelDictation = useCallback((refocus = false) => {
    micMonitorRef.current?.stop();
    dictRef.current?.cancel();
    if (refocus) {
      requestAnimationFrame(() => ta.current?.focus());
    }
  }, []);

  const finishDictation = useCallback(() => {
    micMonitorRef.current?.stop();
    dictRef.current?.finish();
  }, []);

  const stopDictation = useCallback(() => {
    cancelDictation(false);
  }, [cancelDictation]);

  const toggleDictation = useCallback(() => {
    if (!canDictate) return;
    if (!dictRef.current) {
      dictRef.current = new DictationController({
        driver: createBrowserVoiceDriver(),
        lang: resolveRecognitionLang(voiceSettings.recognitionLang),
        onComplete: (transcript) => {
          const cur = textRef.current;
          const inserted = insertAtCursor(cur, transcript, cur.length, cur.length);
          const capped = clampDraft(inserted.text);
          const nextCaret = capped.length;
          selRef.current = { start: nextCaret, end: nextCaret };
          pendingFocusCaretRef.current = nextCaret;
          updateText(capped);
        },
        onChange: (snap) => {
          setDictSnap(snap);
          if (snap.phase !== "recording") {
            micMonitorRef.current?.stop();
          }
        },
      });
    }
    if (dictRef.current.snapshot.phase === "recording") {
      finishDictation();
      return;
    }
    if (dictRef.current.snapshot.phase === "transcribing") return;
    recordSelection();
    setMention(null);
    if (!hasSeenMicNotice(me.id)) {
      markMicNoticeSeen(me.id);
      setMicNotice(true);
    }
    if (!micMonitorRef.current) micMonitorRef.current = new MicLevelMonitor();
    void micMonitorRef.current.start();
    const ok = dictRef.current.start(resolveRecognitionLang(voiceSettings.recognitionLang));
    if (!ok) {
      micMonitorRef.current.stop();
      return;
    }
    onDictationStart?.();
    requestAnimationFrame(() => doneBtnRef.current?.focus());
  }, [canDictate, finishDictation, me.id, onDictationStart, recordSelection, updateText, voiceSettings.recognitionLang]);

  // Release microphone and stop dictation when chat changes, component unmounts, tab is hidden, or voice mode opens.
  useEffect(() => {
    return () => {
      micMonitorRef.current?.stop();
      micMonitorRef.current = null;
      dictRef.current?.cancel();
      dictRef.current = null;
    };
  }, [chat.id]);

  useEffect(() => {
    if (voiceModeOpen) stopDictation();
  }, [voiceModeOpen, stopDictation]);

  useEffect(() => {
    const onVis = () => {
      if (document.hidden) stopDictation();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [stopDictation]);

  useEffect(() => {
    if (!canDictate || voiceModeOpen) return;
    const onKeyGlobal = (e: KeyboardEvent) => {
      if (isDictationShortcut(e)) {
        e.preventDefault();
        toggleDictation();
        return;
      }
      if (e.key === "Escape" && dictRef.current?.snapshot.phase === "recording") {
        e.preventDefault();
        cancelDictation(true);
      }
    };
    window.addEventListener("keydown", onKeyGlobal);
    return () => window.removeEventListener("keydown", onKeyGlobal);
  }, [canDictate, voiceModeOpen, toggleDictation, cancelDictation]);

  // Warm the chat's agents when it opens and again when typing starts (at most once a minute),
  // so an agent that went to sleep is already up by the time the message is sent.
  const warmedAt = useRef(0);
  const warm = useCallback(() => {
    if (Date.now() - warmedAt.current < 60_000) return;
    warmedAt.current = Date.now();
    api.post(`/api/chats/${chat.id}/warm`).catch(() => undefined);
  }, [chat.id]);
  useEffect(() => {
    ta.current?.focus();
    warmedAt.current = 0;
    warm();
  }, [chat.id, warm]);
  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = Math.min(el.scrollHeight, 160) + "px";
    if (pendingFocusCaretRef.current !== null) {
      const pos = Math.min(pendingFocusCaretRef.current, el.value.length);
      pendingFocusCaretRef.current = null;
      el.focus();
      el.setSelectionRange(pos, pos);
    }
  }, [text, dictSnap.phase]);

  const matches = useMemo(() => (mention ? filterMentionAgents(agents, mention.q, chat.kind === "group") : []), [mention, agents, chat.kind]);

  const inChat = useMemo(() => new Set(chat.members.filter((m) => m.type === "user" && m.id !== me.id).map((m) => m.id)), [chat.members, me.id]);
  const people = useMemo(() => (mention && chat.kind === "group" ? mentionPeople(users.filter((u) => inChat.has(u.id)), agents, mention.q) : []), [mention, chat.kind, users, inChat, agents]);
  const hits = matches.length + people.length;

  const slash = useSkillPicker({ agents, text, setText: updateText, ta });

  const detect = (value: string, caret: number) => {
    slash.detect(value, caret);
    const m = detectMentionQuery(value, caret);
    setMention(m);
    if (m) setSel(0);
  };
  const pick = (a: Agent | "all") => insertHandle(a === "all" ? "all" : a.handle);
  const insertHandle = (h: string) => {
    if (!mention) return;
    const el = ta.current!;
    const caret = el.selectionStart;
    const next = text.slice(0, mention.start) + "@" + h + " " + text.slice(caret);
    updateText(next);
    setMention(null);
    requestAnimationFrame(() => {
      const pos = mention.start + h.length + 2;
      el.focus();
      el.setSelectionRange(pos, pos);
    });
  };
  // Close composer "+" menu on chat change, dictation start, outside click, or Escape
  useEffect(() => {
    setPlusOpen(false);
  }, [chat.id, dictSnap.phase]);

  useEffect(() => {
    if (!plusOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (plusMenuRef.current?.contains(target) || plusBtnRef.current?.contains(target)) return;
      setPlusOpen(false);
    };
    const onKeyGlobal = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setPlusOpen(false);
        plusBtnRef.current?.focus();
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const items = plusItemRefs.current.filter((el): el is HTMLButtonElement => !!el);
        if (!items.length) return;
        e.preventDefault();
        const cur = items.indexOf(document.activeElement as HTMLButtonElement);
        const next = e.key === "ArrowDown" ? (cur < 0 ? 0 : (cur + 1) % items.length) : cur <= 0 ? items.length - 1 : cur - 1;
        items[next]?.focus();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKeyGlobal);
    plusItemRefs.current[0]?.focus();
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKeyGlobal);
    };
  }, [plusOpen]);

  const insertMentionAtCursor = () => {
    const start = Math.min(text.length, Math.max(0, selRef.current.start ?? text.length));
    const end = Math.min(text.length, Math.max(start, selRef.current.end ?? start));
    const before = text.slice(0, start);
    const after = text.slice(end);
    const prefix = before && !/\s$/.test(before) ? " @" : "@";
    const next = before + prefix + after;
    const atPos = before.length + prefix.length - 1;
    const nextCaret = atPos + 1;
    updateText(next);
    selRef.current = { start: nextCaret, end: nextCaret };
    setMention({ q: "", start: atPos });
    setSel(0);
    requestAnimationFrame(() => {
      ta.current?.focus();
      ta.current?.setSelectionRange(nextCaret, nextCaret);
    });
  };

  // Extensible list of actions inside the composer "+" menu
  const plusItems: { id: string; icon: string; label: string; onSelect: () => void }[] = [
    {
      id: "attach",
      icon: "clip",
      label: "Attach a file",
      onSelect: () => {
        setPlusOpen(false);
        fileInputRef.current?.click();
      },
    },
    {
      id: "mention",
      icon: "at",
      label: "Mention someone",
      onSelect: () => {
        setPlusOpen(false);
        insertMentionAtCursor();
      },
    },
    {
      id: "skill",
      icon: "book",
      label: "Use a skill",
      onSelect: () => {
        setPlusOpen(false);
        slash.open();
      },
    },
  ];

  const uploading = attachments.some((a) => a.status === "uploading");
  const readyFileIds = attachments.filter((a) => a.status === "ready" && a.uploaded).map((a) => a.uploaded!.id);
  const canSend = !sending && !uploading && (!!text.trim() || readyFileIds.length > 0);

  const send = async () => {
    const body = text.trim();
    if (!canSend) return;
    stopDictation();
    setSending(true);
    try {
      const payload: Record<string, unknown> = { body };
      if (replyTo) payload.replyTo = replyTo.id;
      if (readyFileIds.length) payload.files = readyFileIds;
      await api.post(`/api/chats/${chat.id}/messages`, payload);
      clearDraft(chat.id);
      setText("");
      setMention(null);
      slash.close();
      setTypingDraftChatId("");
      dropAttachments(attKey);
      onCancelReply();
    } catch (e) {
      fail(e);
    } finally {
      setSending(false);
      ta.current?.focus();
    }
  };
  const onKey = (e: RKE<HTMLTextAreaElement>) => {
    if (slash.onKey(e)) return;
    if (mention && (hits > 0 || e.key === "Escape")) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSel((s) => (s + 1) % hits);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSel((s) => (s - 1 + hits) % hits);
        return;
      }
      const person = people[sel - matches.length];
      if ((e.key === "Enter" || e.key === "Tab") && person) {
        e.preventDefault();
        insertHandle(person.handle);
        return;
      }
      if ((e.key === "Enter" || e.key === "Tab") && matches[sel]) {
        e.preventDefault();
        pick(matches[sel]);
        return;
      }
      if (e.key === "Escape") {
        setMention(null);
        return;
      }
    }
    if (e.key === "Escape" && dictSnap.listening) {
      e.preventDefault();
      stopDictation();
      return;
    }
    if (e.key === "Escape" && replyTo) {
      e.preventDefault();
      onCancelReply();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };

  return (
    <div style={{ position: "relative" }}>
      {slash.popover}
      {mention && (
        <MentionPopover
          agents={agents}
          matches={matches}
          sel={sel}
          onPick={pick}
          people={people}
          onPickPerson={chat.kind === "group" ? (p) => insertHandle(p.handle) : undefined}
          onAddAgent={
            chat.kind === "group"
              ? () => {
                  setMention(null);
                  onOpenInfo();
                }
              : undefined
          }
        />
      )}
      {replyTo && (
        <div className="reply-bar" role="status">
          <Icon n="reply" size="sm" />
          <span className="reply-bar-text">
            <b>Replying to {replyTo.authorName}:</b> {replyTo.excerpt}
          </span>
          <button type="button" className="reply-bar-x" aria-label="Cancel reply" title="Cancel reply" onClick={onCancelReply}>
            <Icon n="x" size="sm" />
          </button>
        </div>
      )}
      {attachments.length > 0 && (
        <div className="attach-bar" role="list" aria-label="Attachments">
          {attachments.map((att) => (
            <div key={att.localId} role="listitem" className={"attach-item" + (att.isImage ? " is-img" : "") + (att.status === "error" ? " is-err" : "")}>
              {att.isImage && (att.previewUrl || att.uploaded) ? (
                <div className="attach-thumb">
                  <img src={att.previewUrl || `/api/files/${att.uploaded!.id}`} alt={att.name} />
                  {att.status === "uploading" && (
                    <div className="attach-prog-overlay" aria-label={`Uploading ${att.progress}%`}>
                      <span style={{ width: `${Math.max(10, att.progress)}%` }} />
                    </div>
                  )}
                </div>
              ) : (
                <span className="attach-ic">
                  <Icon n={att.status === "error" ? "alert" : "file"} size="sm" />
                </span>
              )}
              <div className="attach-meta">
                <span className="attach-name" title={att.name}>
                  <FileName name={att.name} />
                </span>
                <span className="attach-sub">
                  {att.status === "uploading"
                    ? `Uploading ${att.progress}%`
                    : att.status === "error"
                      ? att.error || "Upload failed"
                      : formatBytes(att.size)}
                </span>
                {att.status === "uploading" && !att.isImage && (
                  <span className="attach-bar-prog">
                    <i style={{ width: `${Math.max(10, att.progress)}%` }} />
                  </span>
                )}
              </div>
              <button
                type="button"
                className="attach-x"
                aria-label={`Remove ${att.name}`}
                title="Remove"
                onClick={() => removeAttachment(att.localId)}
              >
                <Icon n="x" size="sm" />
              </button>
            </div>
          ))}
        </div>
      )}
      {micNotice && (
        <div className="voice-notice" role="note">
          <span className="grow">{MIC_PRIVACY_NOTICE}</span>
          <button type="button" className="voice-bar-x" aria-label="Dismiss notice" onClick={() => setMicNotice(false)}>
            <Icon n="x" size="sm" />
          </button>
        </div>
      )}
      {dictSnap.phase === "idle" && dictSnap.error && (
        <div className="voice-err" role="status" aria-live="polite">
          <span className="grow">{dictSnap.error}</span>
          <button type="button" className="voice-bar-x" aria-label="Dismiss message" onClick={() => dictRef.current?.clearError()}>
            <Icon n="x" size="sm" />
          </button>
        </div>
      )}
      <div className="composer">
        {dictSnap.phase === "recording" ? (
          <div className="field is-recording" role="region" aria-label="Recording dictation">
            <button
              type="button"
              className="round voice-cancel"
              aria-label="Cancel"
              title="Cancel"
              onClick={() => cancelDictation(true)}
            >
              <Icon n="x" />
            </button>
            <div className="voice-wave" role="status" aria-live="polite" aria-label="Recording">
              <WaveformCanvas monitor={micMonitorRef.current} active={true} />
              <span className="voice-elapsed num">{formatElapsedShort(dictSnap.elapsedMs)}</span>
            </div>
            <button
              ref={doneBtnRef}
              type="button"
              className="round voice-done"
              aria-label="Done"
              title="Done"
              onClick={finishDictation}
            >
              <Icon n="check" />
            </button>
          </div>
        ) : dictSnap.phase === "transcribing" ? (
          <div className="field is-transcribing" role="status" aria-live="polite">
            <span className="voice-transcribing">
              <span className="vm-state-dots" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              <span>Transcribing</span>
            </span>
          </div>
        ) : (
          <div
            className="field"
            style={mention ? { background: "var(--surface)", boxShadow: "inset 0 0 0 1.5px var(--accent)" } : undefined}
          >
            <input
              ref={fileInputRef}
              type="file"
              multiple
              style={{ display: "none" }}
              aria-label="Choose files"
              onChange={(e) => {
                const picked = Array.from(e.target.files ?? []);
                e.target.value = "";
                if (picked.length) addFiles(picked);
              }}
            />
            <div className="composer-plus-wrap">
              <button
                ref={plusBtnRef}
                type="button"
                className={"round composer-plus" + (plusOpen ? " open" : "")}
                aria-label="Add to message"
                title="Add to message"
                aria-haspopup="menu"
                aria-expanded={plusOpen}
                onClick={() => {
                  recordSelection();
                  setMention(null);
                  setPlusOpen((v) => !v);
                }}
              >
                <Icon n="plus" />
              </button>
              {plusOpen &&
                (phone ? (
                  <div className="plus-sheet-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setPlusOpen(false)}>
                    <div ref={plusMenuRef} className="plus-sheet" role="menu" aria-label="Add to message">
                      <div className="plus-sheet-grab" aria-hidden="true" />
                      {plusItems.map((item, i) => (
                        <button
                          key={item.id}
                          ref={(el) => {
                            plusItemRefs.current[i] = el;
                          }}
                          type="button"
                          role="menuitem"
                          className="plus-menu-item"
                          onClick={item.onSelect}
                        >
                          <span className="plus-menu-ic">
                            <Icon n={item.icon} size="sm" />
                          </span>
                          <span>{item.label}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div ref={plusMenuRef} className="plus-popover" role="menu" aria-label="Add to message">
                    {plusItems.map((item, i) => (
                      <button
                        key={item.id}
                        ref={(el) => {
                          plusItemRefs.current[i] = el;
                        }}
                        type="button"
                        role="menuitem"
                        className="plus-menu-item"
                        onClick={item.onSelect}
                      >
                        <span className="plus-menu-ic">
                          <Icon n={item.icon} size="sm" />
                        </span>
                        <span>{item.label}</span>
                      </button>
                    ))}
                  </div>
                ))}
            </div>
            <textarea
              dir="auto"
              ref={ta}
              rows={1}
              value={text}
              maxLength={MAX_DRAFT_LEN}
              placeholder={placeholder}
              aria-label="Message"
              {...slash.aria}
              {...mentionAria(!!mention && hits > 0, sel)}
              onChange={(e) => {
                selRef.current = { start: e.target.selectionStart, end: e.target.selectionEnd };
                updateText(e.target.value);
                warm();
                detect(e.target.value, e.target.selectionStart);
              }}
              onSelect={recordSelection}
              onKeyUp={recordSelection}
              onKeyDown={onKey}
              onPaste={onPaste}
              onClick={(e) => {
                recordSelection();
                detect(text, e.currentTarget.selectionStart);
              }}
              onBlur={() => {
                recordSelection();
                setTypingDraftChatId("");
                setTimeout(() => setMention(null), 150);
                slash.close();
              }}
            />
            {canDictate && (
              <button
                type="button"
                className="round mic-btn"
                aria-label="Dictate"
                title={`Dictate (${DICTATION_SHORTCUT_LABEL})`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={toggleDictation}
              >
                <Icon n="mic" />
              </button>
            )}
            <button type="button" className="round send" aria-label="Send" onClick={send} disabled={!canSend}>
              <Icon n="send" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// ================================================================ group info drawer
function GroupInfo({ chat, onClose }: { chat: Chat; onClose: () => void }) {
  const { agent, user, users, agents, me, isBuilder, go, fail, toast } = useStore();
  const [adding, setAdding] = useState<"" | "agent" | "user">("");
  const [tasks, setTasks] = useState<Task[]>([]);
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [memCount, setMemCount] = useState(0);
  const [name, setName] = useState(chat.name);
  useEffect(() => setName(chat.name), [chat.name]); // somebody else renamed it
  const [leaving, setLeaving] = useState(false);
  const loadSchedules = useCallback(() => {
    api
      .get(`/api/chats/${chat.id}/schedules`)
      .then((r) => setSchedules(r.schedules ?? []))
      .catch(() => {});
  }, [chat.id]);
  useEffect(() => {
    api
      .get(`/api/tasks?chat=${chat.id}`)
      .then((r) => setTasks(r.tasks))
      .catch(() => {});
    api
      .get(`/api/memories?scope=chat&scopeId=${chat.id}`)
      .then((r) => setMemCount(r.memories.filter((m: any) => !m.forgottenAt).length))
      .catch(() => {});
    loadSchedules();
  }, [chat.id, loadSchedules]);
  useBus((e) => {
    if ((e.type === "trigger" || e.type === "trigger_deleted") && e.chatId === chat.id) loadSchedules();
  });
  const toggleSchedule = async (s: Schedule, enabled: boolean) => {
    try {
      await api.patch(`/api/chats/${chat.id}/schedules/${s.id}`, { enabled });
      toast(enabled ? "Resumed" : "Paused");
      loadSchedules();
    } catch (e) {
      fail(e);
    }
  };
  const deleteSchedule = async (s: Schedule) => {
    try {
      await api.del(`/api/chats/${chat.id}/schedules/${s.id}`);
      toast(s.event ? "Event deleted" : "Schedule deleted");
      loadSchedules();
    } catch (e) {
      fail(e);
    }
  };
  const agentMembers = chat.members.filter((m) => m.type === "agent");
  const userMembers = chat.members.filter((m) => m.type === "user");
  const dmAgent = chat.kind === "dm" && agentMembers[0] ? agent(agentMembers[0].id) : undefined;
  const member = async (type: "agent" | "user", id: string, remove = false) => {
    try {
      await api.post(`/api/chats/${chat.id}/members`, { type, id, remove });
      toast(remove ? "Removed from the chat" : "Added to the chat");
    } catch (e) {
      fail(e);
    }
  };
  const rename = async () => {
    if (!name.trim() || name === chat.name) return;
    try {
      await api.patch(`/api/chats/${chat.id}`, { name });
      toast("Renamed");
    } catch (e) {
      fail(e);
    }
  };
  const open = tasks.filter((t) => t.status !== "done").length;
  return (
    <div className="drawer-p pane" style={{ background: "var(--surface)", gap: 0, padding: 0, overflowY: "auto" }}>
      <div style={{ display: "flex", justifyContent: "flex-end", padding: "10px 10px 0" }}>
        <button className="btn icon ghost" aria-label="Close" onClick={onClose}>
          <Icon n="x" />
        </button>
      </div>
      <div style={{ textAlign: "center", padding: "0 20px 18px" }}>
        <div style={{ display: "flex", justifyContent: "center" }}>
          <ChatAvatar c={chat} size={88} />
        </div>
        {chat.kind === "group" ? (
          <input
            className="input sm"
            style={{ marginTop: 10, textAlign: "center", fontSize: 20, fontWeight: 700, background: "transparent" }}
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={rename}
            onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
            aria-label="Chat name"
          />
        ) : (
          <div style={{ fontSize: 20, fontWeight: 700, marginTop: 10 }}>{chatTitle(chat, agent)}</div>
        )}
        <div className="small muted">
          {userMembers.length} {userMembers.length === 1 ? "person" : "people"} · {agentMembers.length} {agentMembers.length === 1 ? "agent" : "agents"}
        </div>
      </div>
      <div style={{ padding: "0 16px 16px" }}>
        <div className="sect" style={{ marginTop: 4 }}>
          Agents
        </div>
        <div className="group">
          {agentMembers.map((m) => {
            const a = agent(m.id);
            if (!a) return null;
            return (
              <div key={m.id} className="it" style={{ padding: "10px 14px", cursor: "pointer" }} onClick={() => go(`/agents/${a.id}`)}>
                <AgentAv a={a} size={40} />
                <div className="grow">
                  <b style={{ fontWeight: 600 }}>{a.name}</b>
                  <div className="small muted">{a.roleTitle || `@${a.handle}`}</div>
                </div>
                <StatusPill s={a.status} />
                {chat.kind === "group" && (
                  <button
                    className="btn icon ghost sm"
                    title="Remove from chat"
                    aria-label={`Remove ${a.name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      member("agent", a.id, true);
                    }}
                  >
                    <Icon n="x" size="sm" />
                  </button>
                )}
              </div>
            );
          })}
          {chat.kind !== "dm" && (
            <div className="it" style={{ padding: "10px 14px", color: "var(--accent)", fontWeight: 500, cursor: "pointer" }} onClick={() => setAdding("agent")}>
              <span className="ic" style={{ background: "var(--accent-soft)", color: "var(--accent)" }}>
                <Icon n="plus" />
              </span>
              Add an agent
            </div>
          )}
        </div>
        <div className="sect">People</div>
        <div className="group">
          {userMembers.map((m) => (
            <div key={m.id} className="it" style={{ padding: "10px 14px" }}>
              <UserAv u={user(m.id)} size={40} dot={m.id === me.id} />
              <div className="grow">
                <b style={{ fontWeight: 600 }}>{user(m.id)?.name ?? "someone"}</b> {m.id === me.id && <span className="small muted">you</span>}
              </div>
              {chat.kind === "group" && m.id !== me.id && (
                <button className="btn icon ghost sm" title="Remove from chat" aria-label="Remove" onClick={() => member("user", m.id, true)}>
                  <Icon n="x" size="sm" />
                </button>
              )}
            </div>
          ))}
          {chat.kind === "group" && (
            <div className="it" style={{ padding: "10px 14px", color: "var(--accent)", fontWeight: 500, cursor: "pointer" }} onClick={() => setAdding("user")}>
              <span className="ic" style={{ background: "var(--accent-soft)", color: "var(--accent)" }}>
                <Icon n="plus" />
              </span>
              Add a person
            </div>
          )}
        </div>
        {chat.kind === "group" && userMembers.length > 1 && userMembers.some((m) => m.id === me.id) && (
          <button type="button" className="btn sm ghost" style={{ marginTop: 8 }} onClick={() => setLeaving(true)}>
            Leave this chat
          </button>
        )}
        {leaving && (
          <Modal
            title={`Leave ${chat.name}?`}
            onClose={() => setLeaving(false)}
            width={420}
            footer={
              <>
                <button className="btn ghost" style={{ marginLeft: "auto" }} onClick={() => setLeaving(false)}>
                  Cancel
                </button>
                <button className="btn primary" onClick={() => api.post(`/api/chats/${chat.id}/members`, { type: "user", id: me.id, remove: true }).catch(fail)}>
                  Leave
                </button>
              </>
            }
          >
            You no longer see this chat. Somebody in it can add you again.
          </Modal>
        )}
        <div className="sect">Schedules and events</div>
        <div className="sched-panel-list">
          {schedules.length === 0 && <div className="sched-panel-empty small muted">No schedules or events in this chat.</div>}
          {schedules.map((s) => {
            const st = scheduleStatus(s);
            const canManage = isBuilder || (!!s.requestedBy && s.requestedBy === me.id);
            const canResume = !s.enabled && s.pausedReason !== "ended";
            return (
              <div key={s.id} className={"sched-panel-item" + (s.pausedReason === "failures" && !s.enabled ? " err" : "")}>
                <div className="row" style={{ gap: 8 }}>
                  <AgentAv a={agent(s.agentId)} size={26} dot={false} />
                  <b className="grow ellip" style={{ fontWeight: 600, fontSize: 14 }}>{s.name}</b>
                  {!s.enabled && <span className={`status ${st.cls}`}>{st.label}</span>}
                </div>
                <div className="small muted" style={{ marginTop: 4 }}>
                  {s.watch ? `${s.watch.host} · ${s.scheduleText}` : s.scheduleText}
                </div>
                {s.watch ? (
                  <div className="small muted">
                    Last changed: {watchRelTime(s.watch.lastChangedAt)}
                  </div>
                ) : (
                  s.enabled && !s.runAt && s.nextRunAt && (
                    <div className="small muted">Next run: {formatInZone(s.nextRunAt, s.tz)}</div>
                  )
                )}
                {canManage && (
                  <div className="row" style={{ gap: 6, marginTop: 8 }}>
                    {s.enabled ? (
                      <button className="btn xs sched-pill" onClick={() => toggleSchedule(s, false)}>
                        Pause
                      </button>
                    ) : (
                      canResume && (
                        <button className="btn xs primary" onClick={() => toggleSchedule(s, true)}>
                          Resume
                        </button>
                      )
                    )}
                    <button className="btn xs ghost danger" style={{ marginLeft: "auto" }} onClick={() => deleteSchedule(s)}>
                      Delete
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <div className="sect">In this chat</div>
        <div className="group">
          {dmAgent && (
            <div className="it" style={{ cursor: "pointer" }} onClick={() => go(`/agents/${dmAgent.id}/watch`)}>
              <span className="ic">
                <Icon n="monitor" />
              </span>
              Watch {dmAgent.name}
              <span className="right">
                <Icon n="right" size="sm" />
              </span>
            </div>
          )}
          <div className="it" style={{ cursor: "pointer" }} onClick={() => go(`/tasks/${chat.id}`)}>
            <span className="ic">
              <Icon n="board" />
            </span>
            Tasks
            <span className="right">
              {open} open
              <Icon n="right" size="sm" />
            </span>
          </div>
          <div
            className="it"
            style={{ cursor: "pointer" }}
            role="button"
            tabIndex={0}
            onClick={() => go(`/files?chat=${chat.id}`)}
            onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), go(`/files?chat=${chat.id}`))}
          >
            <span className="ic">
              <Icon n="folder" />
            </span>
            Files
            <span className="right">
              <Icon n="right" size="sm" />
            </span>
          </div>
          <div className="it" style={{ cursor: "pointer" }} onClick={() => go(`/memory?f=chat&id=${chat.id}`)}>
            <span className="ic">
              <Icon n="memory" />
            </span>
            What this chat remembers
            <span className="right">
              {memCount}
              <Icon n="right" size="sm" />
            </span>
          </div>
        </div>
      </div>
      {adding && (
        <PickMembers
          title={adding === "agent" ? "Add an agent" : "Add a person"}
          options={
            adding === "agent"
              ? agents.filter((a) => !chat.members.some((m) => m.type === "agent" && m.id === a.id)).map((a) => ({ type: "agent" as const, id: a.id }))
              : users.filter((u) => !chat.members.some((m) => m.type === "user" && m.id === u.id)).map((u) => ({ type: "user" as const, id: u.id }))
          }
          onClose={() => setAdding("")}
          onPick={async (list) => {
            for (const m of list) await member(m.type, m.id);
            setAdding("");
          }}
        />
      )}
    </div>
  );
}

// ================================================================ pickers + new chat
export function MemberChip({ m, on, onClick }: { m: Member; on: boolean; onClick: () => void }) {
  const { agent, user } = useStore();
  const name = m.type === "agent" ? (agent(m.id)?.name ?? "agent") : (user(m.id)?.name ?? "someone");
  return (
    <button type="button" className={"chip" + (on ? " on" : "")} onClick={onClick} role="checkbox" aria-checked={on}>
      <MemberAv m={m} size={28} />
      {name}
      {on && <Icon n="check" size="sm" />}
    </button>
  );
}

function PickMembers({ title, options, onClose, onPick }: { title: string; options: Member[]; onClose: () => void; onPick: (m: Member[]) => void }) {
  const [sel, setSel] = useState<Member[]>([]);
  const has = (m: Member) => sel.some((x) => x.id === m.id && x.type === m.type);
  return (
    <Modal
      title={title}
      onClose={onClose}
      width={480}
      footer={
        <>
          <button className="btn ghost" style={{ marginLeft: "auto" }} onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={!sel.length} onClick={() => onPick(sel)}>
            Add {sel.length || ""}
          </button>
        </>
      }
    >
      {options.length === 0 ? (
        <div className="muted small">Everyone is already here.</div>
      ) : (
        <div className="pickbox">
          {options.map((m) => (
            <MemberChip key={m.type + m.id} m={m} on={has(m)} onClick={() => setSel(has(m) ? sel.filter((x) => !(x.id === m.id && x.type === m.type)) : [...sel, m])} />
          ))}
        </div>
      )}
    </Modal>
  );
}

function NewChatModal({ onClose }: { onClose: () => void }) {
  const { agents, users, me, go, fail, reloadChats } = useStore();
  const [name, setName] = useState("");
  const [sel, setSel] = useState<Member[]>([]);
  const [busy, setBusy] = useState(false);
  // nobody wants to think of a name first
  const fromMembers = sel
    .map((m) => (m.type === "agent" ? agents.find((a) => a.id === m.id)?.name : users.find((u) => u.id === m.id)?.name.split(/\s+/)[0]))
    .filter(Boolean)
    .join(", ")
    .slice(0, 80);
  const chatName = name.trim() || fromMembers;
  const has = (m: Member) => sel.some((x) => x.id === m.id && x.type === m.type);
  const flip = (m: Member) => setSel(has(m) ? sel.filter((x) => !(x.id === m.id && x.type === m.type)) : [...sel, m]);
  const create = async () => {
    setBusy(true);
    try {
      const r = await api.post("/api/chats", {
        name: chatName,
        agents: sel.filter((m) => m.type === "agent").map((m) => m.id),
        users: sel.filter((m) => m.type === "user").map((m) => m.id),
      });
      await reloadChats();
      onClose();
      go(`/chats/${r.chat.id}`);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title="New chat"
      sub="A group for people and agents"
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" style={{ marginLeft: "auto" }} onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={!chatName || busy} onClick={create}>
            Start the chat
          </button>
        </>
      }
    >
      <div className="form">
        <div>
          <label className="label" htmlFor="cn">
            Name
          </label>
          <input id="cn" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder={fromMembers || "Launch crew"} autoFocus onKeyDown={(e) => e.key === "Enter" && name.trim() && create()} />
        </div>
        <div>
          <label className="label">Agents</label>
          {agents.length === 0 ? (
            <div className="small muted">No agents yet.</div>
          ) : (
            <div className="pickbox">
              {agents.map((a) => (
                <MemberChip key={a.id} m={{ type: "agent", id: a.id }} on={has({ type: "agent", id: a.id })} onClick={() => flip({ type: "agent", id: a.id })} />
              ))}
            </div>
          )}
        </div>
        <div>
          <label className="label">People</label>
          {users.filter((u) => u.id !== me.id).length === 0 ? (
            <div className="small muted">Nobody else here yet. Add people in People and agents.</div>
          ) : (
            <div className="pickbox">
              {users
                .filter((u) => u.id !== me.id)
                .map((u) => (
                  <MemberChip key={u.id} m={{ type: "user", id: u.id }} on={has({ type: "user", id: u.id })} onClick={() => flip({ type: "user", id: u.id })} />
                ))}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}

export async function openDm(agentId: string): Promise<string> {
  return (await api.post("/api/chats", { dmAgent: agentId })).chat.id;
}

function MessageAgentModal({ onClose }: { onClose: () => void }) {
  const { agents, go, fail, reloadChats } = useStore();
  const pick = async (a: Agent) => {
    try {
      const id = await openDm(a.id);
      await reloadChats();
      onClose();
      go(`/chats/${id}`);
    } catch (e) {
      fail(e);
    }
  };
  return (
    <Modal title="Message an agent" sub="One to one, like texting" onClose={onClose} width={460}>
      {agents.length === 0 && (
        <div className="small muted">
          No agents yet.{" "}
          <span className="linkish" onClick={() => go("/agents/new")}>
            Add one
          </span>
        </div>
      )}
      {agents.map((a) => (
        <div key={a.id} className="row-chat" style={{ margin: 0 }} {...pressable(() => pick(a), "button")}>
          <AgentAv a={a} size={40} />
          <div className="mid">
            <div className="t">
              <b>{a.name}</b>
              <time>@{a.handle}</time>
            </div>
            <div className="p">
              {a.roleTitle || "Agent"} · {statusLabel(a.status)}
            </div>
          </div>
        </div>
      ))}
    </Modal>
  );
}
