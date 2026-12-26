// SPDX-License-Identifier: AGPL-3.0-only
// The buttons on the setup cards (see setupCards.ts). A person decides here: signed in, in the chat,
// builder role or higher. Creating and changing agents runs the same code as /api/agents.
import type { Context, Hono } from "hono";
import type { App } from "./app.ts";
import type { Agent } from "./services.ts";
import type { CardScope, SetupCard } from "./setupCards.ts";
import { SetupCardError } from "./setupCards.ts";

interface Person {
  id: string;
  name: string;
}

export interface SetupRouteHelpers {
  /** the signed-in person; throws when the card is not theirs to decide */
  decider: (c: Context<any>, chatId: string) => Person;
  createAgent: (u: Person, fields: Record<string, unknown>) => Agent;
  updateAgent: (u: Person, a: Agent, fields: Record<string, unknown>) => Promise<Agent>;
  fail: (status: number, message: string) => Error;
}

export const cardScope = (v: unknown): CardScope => (v === "agent" ? "agent" : "chat");

export function setupRoutes(api: Hono<any>, app: App, h: SetupRouteHelpers): void {
  const { svc, setup } = app;
  const run = async <T>(fn: () => T | Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      throw e instanceof SetupCardError ? h.fail(e.status, e.message) : e;
    }
  };
  const load = (c: Context<any>): { card: SetupCard; user: Person } => {
    const card = setup.card(String(c.req.param("id")));
    if (!card) throw h.fail(404, "no such card");
    const user = h.decider(c, card.chatId);
    if (card.state === "expired") throw h.fail(409, "This card is too old. Ask the agent again.");
    if (card.state !== "waiting" && card.state !== "failed") throw h.fail(409, "This card is not open any more.");
    return { card, user };
  };
  const body = async (c: Context<any>): Promise<any> => (await c.req.json().catch(() => ({}))) ?? {};

  // What the Connect button must do now: the same rule as the Apps screen in Settings
  api.get("/api/setup-cards/:id/step", (c) =>
    run(async () => {
      const { card } = load(c);
      await setup.catalogChecked();
      await setup.prepareSignIn(setup.appOf(card.id));
      return c.json({ step: setup.connectStep(card.id) });
    }),
  );
  api.post("/api/setup-cards/:id/decline", (c) =>
    run(() => {
      const { card, user } = load(c);
      if (!setup.move(card.id, ["waiting", "failed"], "declined", user.id)) throw h.fail(409, "This card is not open any more.");
      return c.json({ ok: true });
    }),
  );
  api.post("/api/setup-cards/:id/allow", (c) =>
    run(async () => {
      const b = await body(c);
      const { card, user } = load(c);
      setup.allowApp(card.id, user, { connectionId: typeof b.connectionId === "string" ? b.connectionId : "", scope: cardScope(b.scope), fresh: b.fresh === true });
      return c.json({ ok: true });
    }),
  );
  api.post("/api/setup-cards/:id/accept", (c) =>
    run(async () => {
      const b = await body(c);
      const { card, user } = load(c);
      const meta = setup.meta(card.id);
      const kind = meta.target?.kind;
      if (kind !== "agent_new" && kind !== "agent_edit") throw h.fail(400, "This card is not about an agent.");
      const f = setup.acceptedFields(card.id, b);

      if (kind === "agent_edit") {
        const a = svc.agent(String(meta.target.agentId));
        if (!a) throw h.fail(409, `${meta.target.name} does not exist any more.`);
        if (setup.refreshBefore(card.id, a)) throw h.fail(409, `Someone changed ${a.name} after this card was made. Look at the new comparison, then save again.`);
        if (!setup.move(card.id, ["waiting", "failed"], "done", user.id, { after: f })) throw h.fail(409, "This card is not open any more.");
        const saved = await h
          .updateAgent(user, a, {
            ...(f.name !== undefined ? { name: f.name } : {}),
            ...(f.job !== undefined ? { roleTitle: f.job } : {}),
            ...(f.instructions !== undefined ? { instructions: f.instructions } : {}),
          })
          .catch((e) => {
            setup.move(card.id, ["done"], "waiting", "");
            throw e;
          });
        return c.json({ ok: true, agent: { id: saved.id, name: saved.name, handle: saved.handle } });
      }

      const by = svc.agent(card.agentId);
      if (!by) throw h.fail(409, "The agent that made this card does not exist any more.");
      const chat = svc.chat(card.chatId);
      // one click wins: the state changes before the agent is made, in the same tick
      if (!setup.move(card.id, ["waiting", "failed"], "done", user.id, { after: f })) throw h.fail(409, "This card is not open any more.");
      let made: Agent;
      try {
        made = h.createAgent(user, {
          name: f.name,
          handle: setup.freeHandle(String(f.name)),
          roleTitle: f.job,
          instructions: f.instructions,
          // a copy of how the asking agent runs, but always with approvals
          engine: by.engine,
          model: by.model,
          sandbox: by.sandbox,
          autonomy: "act",
          chats: chat.kind === "group" ? [chat.id] : [],
        });
      } catch (e) {
        setup.move(card.id, ["done"], "waiting", "");
        throw e;
      }
      const chatId = chat.kind === "group" ? chat.id : svc.dmWith(user.id, made.id);
      setup.hello(made, chatId, user.name);
      svc.updateMessageMeta(card.id, { newAgentId: made.id, newHandle: made.handle, ...(chat.kind === "group" ? {} : { newChatId: chatId }) });
      return c.json({ ok: true, agent: { id: made.id, name: made.name, handle: made.handle }, chatId });
    }),
  );
}
