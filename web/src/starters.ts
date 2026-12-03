// SPDX-License-Identifier: AGPL-3.0-only
// Starter tasks shown under an agent's first message in a new direct chat.
// Every task uses built-in CircleChat tools (pages, plans/tasks, schedules) so it works
// on every engine with no connected app and no uploaded file.

export interface StarterTask {
  id: string;
  icon: string;
  title: string;
  description: string;
  message: string;
}

export const STARTER_TASKS: StarterTask[] = [
  {
    id: "research-brief",
    icon: "doc",
    title: "Research a topic for me",
    description: "Pick a topic, compare the options and save a short brief as a page.",
    message:
      "Help me research a topic and turn it into a short brief I can share as a page. First, ask me what topic I want to look into and who the brief is for. Once I reply, pull together the key points, compare the main options and save the brief as a page here.",
  },
  {
    id: "plan-week",
    icon: "board",
    title: "Plan my week",
    description: "Answer three quick questions and turn them into a task list.",
    message:
      "Help me plan my week. Ask me three short questions first: my top goal for the week, any fixed deadlines, and what I want to finish first. Once I answer, turn it into a clear plan with tasks I can track here.",
  },
  {
    id: "morning-check",
    icon: "clock",
    title: "Check something every morning",
    description: "Set up a weekday morning summary, reminder or page check here.",
    message:
      "Set up a weekday morning check-in for me in this chat. First, ask me what time I want it and what you should cover, such as open tasks, a reminder or a web page to watch. Once I reply, create the schedule for me.",
  },
];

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
