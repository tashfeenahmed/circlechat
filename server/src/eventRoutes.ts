// SPDX-License-Identifier: AGPL-3.0-only
// HTTP routes for app events (events.ts) and for an agent's own check-ins.
import type { Hono } from "hono";
import type { App } from "./app.ts";
import { getSetting } from "./db.ts";
import type { Trigger } from "./triggers.ts";

interface Person {
  id: string;
  role: string;
}
export interface EventRouteDeps {
  user: (c: any) => Person;
  requireBuilder: (u: any) => void;
  seesChat: (u: any, chatId: string) => boolean;
  trgOut: (t: any) => any;
  fail: (status: any, message: string) => Error;
}

export const CHECKINS = {
  mornings: { cron: "0 9 * * 1-5", label: "Weekday mornings" },
  often: { cron: "0 9-18/3 * * 1-5", label: "Every 3 hours on weekdays" },
} as const;
export type CheckinMode = "off" | keyof typeof CHECKINS;

const CHECKIN_PROMPT = [
  "This is your own check-in. Nobody asked for it, so be useful or stay silent.",
  "Look at: tasks given to you that are open or late, questions to you that have no answer, things you promised, and new things in the connected apps you may use.",
  "If there is a next step that you may take, take it. If someone must decide something, ask one clear question.",
  "Do not repeat what you said before, do not send a list of everything, and do not write only to say hello.",
].join("\n");

/** Self-hosted servers get events straight from Composio. Must be added before the sign-in check. */
export function eventWebhookRoute(api: Hono<any>, app: App, fail: EventRouteDeps["fail"]): void {
  api.post("/api/app-events/composio", async (c) => {
    const n = Number(c.req.header("content-length") ?? 0);
    if (n > 1024 * 1024) throw fail(413, "too large");
    const raw = await c.req.text();
    if (raw.length > 1024 * 1024) throw fail(413, "too large");
    const status = app.events.receiveWebhook(raw, {
      id: c.req.header("webhook-id") ?? "",
      timestamp: c.req.header("webhook-timestamp") ?? "",
      signature: c.req.header("webhook-signature") ?? "",
    });
    if (status !== 200) throw fail(status, status === 401 ? "Not allowed" : "not found");
    return c.json({ ok: true });
  });
}

export function eventRoutes(api: Hono<any>, app: App, d: EventRouteDeps): void {
  const place = (c: any, chatId: string, agentRef: string) => {
    const u = d.user(c);
    d.requireBuilder(u);
    if (!chatId || !d.seesChat(u, chatId)) throw d.fail(403, "You're not in that chat");
    const a = app.svc.agent(agentRef);
    if (!a || !app.svc.isMember(chatId, "agent", a.id)) throw d.fail(400, "That agent is not in that chat");
    return { u, a };
  };
  const call = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (e) {
      const m = (e as Error).message;
      throw d.fail(400, m.charAt(0).toUpperCase() + m.slice(1));
    }
  };

  api.get("/api/events/apps", (c) => {
    const chatId = c.req.query("chatId") ?? "";
    const { u, a } = place(c, chatId, c.req.query("agentId") ?? "");
    return c.json({ apps: app.events.usableConnections(a.id, chatId, u.id) });
  });
  api.get("/api/events/types", async (c) => {
    const chatId = c.req.query("chatId") ?? "";
    const { u, a } = place(c, chatId, c.req.query("agentId") ?? "");
    const cid = c.req.query("connectionId") ?? "";
    if (!app.events.usableConnections(a.id, chatId, u.id).some((x) => x.id === cid)) throw d.fail(404, "That app is not connected for this agent");
    return c.json({ types: await call(() => app.events.types(cid)) });
  });
  api.post("/api/events", async (c) => {
    const b = await c.req.json();
    const chatId = String(b.chatId ?? "");
    const { u, a } = place(c, chatId, String(b.agentId ?? ""));
    const t = await call(() =>
      app.events.create({
        name: String(b.name ?? ""),
        prompt: String(b.prompt ?? ""),
        connectionId: String(b.connectionId ?? ""),
        type: String(b.type ?? ""),
        settings: b.settings,
        quiet: b.quiet !== false,
        chatId,
        agentId: a.id,
        createdByType: "user",
        requestedBy: u.id,
      }),
    );
    return c.json({ trigger: d.trgOut(t) });
  });

  // ---- "Checks in by itself": one quiet schedule per agent
  const current = (agentId: string): Trigger | undefined => app.triggers.list().find((t) => t.purpose === "checkin" && t.agentId === agentId);
  const modeOf = (t?: Trigger): CheckinMode | "custom" => {
    if (!t?.enabled) return "off";
    for (const [k, v] of Object.entries(CHECKINS)) if (v.cron === t.schedule) return k as CheckinMode;
    return "custom";
  };
  api.get("/api/agents/:id/checkin", (c) => {
    const a = app.svc.agent(c.req.param("id"));
    if (!a) throw d.fail(404, "no such agent");
    const t = current(a.id);
    return c.json({ mode: modeOf(t), chatId: t && d.seesChat(d.user(c), t.chatId) ? t.chatId : "" });
  });
  api.put("/api/agents/:id/checkin", async (c) => {
    const u = d.user(c);
    d.requireBuilder(u);
    const a = app.svc.agent(c.req.param("id"));
    if (!a) throw d.fail(404, "no such agent");
    const mode = String((await c.req.json()).mode ?? "");
    if (mode !== "off" && !Object.hasOwn(CHECKINS, mode)) throw d.fail(400, "Choose off, mornings or often");
    const old = current(a.id);
    if (old) app.triggers.remove(old.id);
    if (mode === "off") return c.json({ mode: "off", chatId: "" });
    const chatId = app.svc.dmWith(u.id, a.id);
    const tz = (app.db.prepare("SELECT tz FROM users WHERE id = ?").get(u.id) as { tz?: string } | undefined)?.tz || getSetting(app.db, "default_tz") || "";
    app.triggers.create({
      kind: "schedule",
      name: `${a.name} checks in`,
      secret: "",
      schedule: CHECKINS[mode as keyof typeof CHECKINS].cron,
      tz,
      filter: {},
      chatId,
      agentId: a.id,
      prompt: CHECKIN_PROMPT,
      quiet: true,
      purpose: "checkin",
      createdByType: "user",
      createdById: u.id,
      requestedBy: u.id,
    });
    return c.json({ mode, chatId });
  });
}
