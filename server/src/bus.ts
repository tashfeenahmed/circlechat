// SPDX-License-Identifier: AGPL-3.0-only
// In-process event bus. The websocket layer forwards these to browsers.
import { EventEmitter } from "node:events";
import type { Doing } from "./agents/doing.ts";
import type { BrowserActionEvent, BrowserImageStatus, BrowserStatus } from "./browser/types.ts";

export type BusEvent =
  | { type: "message"; chatId: string; message: unknown }
  | { type: "message_updated"; chatId: string; message: unknown }
  | { type: "reaction"; chatId: string; messageId: string; emoji: string; userId: string; added: boolean; reactions: { emoji: string; count: number; names: string[] }[] }
  | { type: "agent_status"; agentId: string; status: AgentStatus }
  | { type: "agent_activity"; agentId: string; chatId: string; entry: ActivityEntry; append?: boolean }
  | { type: "browser_status"; agentId: string; chatId?: string; status: BrowserStatus }
  | { type: "browser_action"; agentId: string; chatId?: string; action: BrowserActionEvent }
  | { type: "browser_image"; image: BrowserImageStatus }
  | { type: "typing"; chatId: string; agentId: string; on: boolean; doing?: Doing }
  | { type: "approval"; approval: unknown }
  | { type: "task"; chatId: string; task: unknown }
  | { type: "task_deleted"; chatId: string; taskId: string }
  | { type: "task_comment"; chatId: string; taskId: string; comment?: unknown; commentId?: string; deleted?: boolean }
  | { type: "memory"; memory: unknown }
  | { type: "chat"; chat: unknown }
  | { type: "delivery"; delivery: unknown }
  | { type: "trigger"; chatId: string; trigger: unknown }
  | { type: "trigger_deleted"; chatId: string; triggerId: string }
  | { type: "page"; chatId: string; scope: "chat" | "workspace"; page?: unknown; pageId?: string; deleted?: boolean }
  | { type: "page_comment"; chatId: string; scope: "chat" | "workspace"; pageId: string; comment?: unknown; commentId?: string; deleted?: boolean }
  | { type: "telegram_link"; chatId: string; botId: string; code?: string; link?: unknown; removedBridgeId?: string }
  | { type: "chat_app"; app: "slack" | "teams" }
  | { type: "mailbox"; chatId: string; agentId: string; mailbox: unknown }
  | { type: "skill"; skillId: string; deleted?: boolean }
  /** somebody was removed from the workspace (their connections end), is back, or has a new name or role */
  | { type: "person"; userId: string; left: boolean }
  /** only for that person: they are no longer in this chat */
  | { type: "chat_left"; chatId: string; userId: string }
  /** a sign-in or key of this person ended: open connections that used it end too. Never sent to browsers. */
  | { type: "signed_out"; userId: string };

export type AgentState = "stopped" | "starting" | "idle" | "working" | "waiting_approval" | "crashed" | "sleeping" | "budget";
export interface AgentStatus {
  state: AgentState;
  detail: string;
  since: number;
  heartbeat: number;
  chatId?: string;
  /** only in what a person gets: it works in a chat they are not in, so there is no detail and no chatId */
  elsewhere?: boolean;
}

/** One normalised step from any engine (ACP session/update, gateway tool call, lifecycle). */
export interface ActivityEntry {
  ts: number;
  /** the chat it happened in; people outside that chat don't get the entry */
  chatId?: string;
  kind: "message" | "thought" | "tool" | "plan" | "usage" | "lifecycle" | "error" | "stderr" | "prompt";
  text: string;
  detail?: string;
  status?: string;
  toolCallId?: string;
  toolKind?: string;
  /** the skill this step used, so Watch can link to it */
  skill?: { id: string; title: string };
}

export class Bus extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(0);
  }
  emitEvent(e: BusEvent): void {
    this.emit("event", e);
  }
  onEvent(fn: (e: BusEvent) => void): () => void {
    this.on("event", fn);
    return () => this.off("event", fn);
  }
}
