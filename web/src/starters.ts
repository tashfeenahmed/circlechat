// SPDX-License-Identifier: AGPL-3.0-only
// Starter tasks shown under an agent's first message in a new direct chat.
// Every task works on every engine with no connected app and no uploaded file.
// A new hosted workspace also starts "plan-week" for its owner on first open (server/src/firstTask.ts).

export interface StarterTask {
  id: string;
  icon: string;
  title: string;
  description: string;
  message: string;
}

export const STARTER_TASKS: StarterTask[] = [
  {
    id: "plan-week",
    icon: "board",
    title: "Plan my week",
    description: "Answer three quick questions and get a plan with tasks.",
    message:
      "Help me plan my week. Ask me three short questions first: my top goal for the week, any fixed deadlines, and what I want to finish first. Once I answer, turn it into a clear plan with tasks I can track here.",
  },
  {
    id: "summarise-link",
    icon: "link",
    title: "Summarise a link",
    description: "Paste a web page and get the main points in a few lines.",
    message:
      "Summarise a web page for me. First, ask me for the link. Once I paste it, read the page and give me the main points in five short bullets, then one line on what I should do next.",
  },
  {
    id: "draft-reply",
    icon: "reply",
    title: "Draft a reply",
    description: "Paste a message or email and get a short, clear reply.",
    message:
      "Help me draft a reply. First, ask me to paste the message or email and to tell you what I want to say. Then write a short, clear reply I can copy and send.",
  },
];

/** Starter tasks to offer in a chat, without the ones the workspace already started there. */
export function startersToShow(started: string[]): StarterTask[] {
  const done = new Set(started);
  return STARTER_TASKS.filter((t) => !done.has(t.id));
}

/** A message the person wrote themselves: here or on the setup page (`setupId`). A first task started for them does not count. */
export function isOwnWords(m: { authorType: string; authorId: string; meta?: Record<string, any> | null }, uid: string): boolean {
  return m.authorType === "user" && m.authorId === uid && (!m.meta?.firstTask || !!m.meta.setupId);
}

/** Pick which chat to open on desktop when landing on /chats with no chat selected. */
export function pickInitialChat<T extends { id: string; kind: string; members: { type: string; id: string }[] }>(
  chats: T[],
  hasSentMessages: boolean,
): T | undefined {
  if (!chats.length) return undefined;
  if (hasSentMessages) return chats[0];
  const agentDm = chats.find((c) => c.kind === "dm" && c.members.some((m) => m.type === "agent"));
  if (agentDm) return agentDm;
  const agentChat = chats.find((c) => c.kind !== "agents" && c.members.some((m) => m.type === "agent"));
  return agentChat ?? chats[0];
}

/** On a phone the list opens first. A new person with one chat, and nothing sent yet, goes straight into it once. */
export function firstPhoneChat<T extends { id: string; kind: string; members: { type: string; id: string }[] }>(chats: T[], hasSentMessages: boolean): T | undefined {
  return !hasSentMessages && chats.length === 1 && chats[0].members.some((m) => m.type === "agent") ? chats[0] : undefined;
}

// Remembered per person on this device, so Back from the first chat stays on the list.
const OPENED_PREFIX = "cc:chat-opened:";
const opened = new Set<string>();
export function rememberChatOpened(uid: string): void {
  if (opened.has(uid)) return;
  opened.add(uid);
  try {
    localStorage.setItem(OPENED_PREFIX + uid, "1");
  } catch {}
}
export function openedChatBefore(uid: string): boolean {
  try {
    return opened.has(uid) || localStorage.getItem(OPENED_PREFIX + uid) !== null;
  } catch {
    return opened.has(uid);
  }
}

/** The first words of a new agent in the preview. The job is free text, so it stands on its own, as in the real hello. */
export function agentGreeting(name: string, job: string, autonomy: "ask" | "act" | "auto" = "ask"): string {
  const does = job.trim().replace(/[.!\s]+$/, "");
  return `Hi everyone, I'm ${name.trim() || "your new agent"}!${does ? ` My job: ${does}.` : ""} ${
    autonomy === "ask" ? "I'll ask before I change anything." : autonomy === "act" ? "I'll get on with it and tell you what I did." : "I'll work on my own and keep you posted."
  }`;
}
