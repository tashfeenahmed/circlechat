// SPDX-License-Identifier: AGPL-3.0-only
// A small fake of the app catalog (Composio API v3.1) for the "set up by asking" tests: managed
// sign-ins, a key app, an app without sign-in, and a sign-in page that sends the browser back.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

interface Kit {
  slug: string;
  name: string;
  description: string;
  auth: string[];
  managed: string[];
  noAuth?: boolean;
  logo?: string;
}
const tool = (slug: string, name: string, tags: string[]) => ({ slug, name, description: name, tags, input_parameters: { type: "object", properties: { query: { type: "string" } } } });
const KITS: Kit[] = [
  { slug: "gmail", name: "Gmail", description: "Google email", auth: ["OAUTH2"], managed: ["OAUTH2"], logo: "gmail" },
  { slug: "googlecalendar", name: "Google Calendar", description: "Google calendar", auth: ["OAUTH2"], managed: ["OAUTH2"], logo: "google_calendar" },
  { slug: "outlook", name: "Outlook", description: "Microsoft mail and calendar", auth: ["OAUTH2"], managed: ["OAUTH2"], logo: "outlook_mail" },
  { slug: "notion", name: "Notion", description: "Docs", auth: ["OAUTH2", "API_KEY"], managed: ["OAUTH2"], logo: "notion" },
  { slug: "slack", name: "Slack", description: "Chat", auth: ["OAUTH2"], managed: ["OAUTH2"], logo: "slack" },
  { slug: "github", name: "GitHub", description: "Code", auth: ["OAUTH2"], managed: ["OAUTH2"], logo: "github" },
  { slug: "twilio", name: "Twilio", description: "Texts", auth: ["API_KEY"], managed: [], logo: "twilio" },
  { slug: "shopify", name: "Shopify", description: "Shop", auth: ["OAUTH2"], managed: [], logo: "shopify" },
  { slug: "trello", name: "Trello", description: "Boards, lists and cards", auth: ["OAUTH2"], managed: ["OAUTH2"], logo: "trello" },
  { slug: "tavily", name: "Tavily", description: "Search for agents", auth: ["API_KEY"], managed: [] },
  { slug: "hackernews", name: "Hacker News", description: "Read top stories", auth: ["NO_AUTH"], managed: [], noAuth: true },
  { slug: "acme_erp", name: "Acme ERP", description: "Needs its own sign-in", auth: ["OAUTH2"], managed: [] },
];

export interface FakeCatalog {
  baseUrl: string;
  apiBase: string;
  logoHost: string;
  key: string;
  /** connected account ids that exist at the provider */
  accounts: Map<string, any>;
  /** slugs of the sign-ins that were started */
  links: string[];
  /** what the sign-in page answers next */
  outcome: "ok" | "cancelled" | "inactive";
  /** real tool names for an app, instead of the two made-up ones */
  tools: Record<string, any[]>;
  /** what a tool answers; a function can throw to answer with an error */
  results: Record<string, (args: any) => unknown>;
  /** every tool that ran */
  runs: { slug: string; args: any; account: string }[];
  /** the bodies of the sign-in sessions and of the new sign-in set-ups */
  sessions: any[];
  authConfigs: any[];
  setManaged(slug: string, on: boolean): void;
  close(): Promise<void>;
}

export async function startFakeCatalog(): Promise<FakeCatalog> {
  const key = "ck_test_key";
  const kits = KITS.map((k) => ({ ...k }));
  let n = 0;
  const f: FakeCatalog = {
    baseUrl: "",
    apiBase: "",
    logoHost: "",
    key,
    accounts: new Map(),
    links: [],
    outcome: "ok",
    tools: {},
    results: {},
    runs: [],
    sessions: [],
    authConfigs: [],
    setManaged(slug, on) {
      kits.find((k) => k.slug === slug)!.managed = on ? ["OAUTH2"] : [];
    },
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
  const out = (k: Kit) => ({
    slug: k.slug,
    name: k.name,
    auth_schemes: k.auth,
    composio_managed_auth_schemes: k.managed,
    no_auth: !!k.noAuth,
    is_deprecated: false,
    auth_config_details: k.auth.includes("API_KEY")
      ? [{ mode: "API_KEY", fields: { connected_account_initiation: { required: [{ name: "api_key", displayName: `${k.name} API key`, type: "string", required: true, is_secret: true, user_visible: true }], optional: [] } } }]
      : [],
    meta: { description: k.description, logo: `${f.baseUrl}/logos/${k.logo ?? k.slug}`, tools_count: 2, triggers_count: 0, categories: [{ id: "productivity", name: "productivity" }] },
  });
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const u = new URL(req.url!, "http://127.0.0.1");
      const send = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (u.pathname.startsWith("/logos/")) {
        const name = u.pathname.slice("/logos/".length).replace(/[^a-z_]/g, "");
        const file = join(import.meta.dirname, "..", "web", "public", "apps", `${name}.svg`);
        if (!existsSync(file)) return void res.writeHead(404).end();
        return void res.writeHead(200, { "content-type": "image/svg+xml" }).end(readFileSync(file));
      }
      // the provider's sign-in page: it sends the browser straight back
      if (u.pathname === "/sign-in") {
        const cb = new URL(u.searchParams.get("cb")!);
        if (f.outcome === "cancelled") cb.searchParams.set("error", "access_denied");
        return void res.writeHead(302, { location: cb.toString() }).end();
      }
      if (req.headers["x-api-key"] !== key) return send(401, { error: { message: "Invalid API key" } });
      const p = u.pathname.replace(/^\/api\/v3\.1/, "");
      const body = raw ? JSON.parse(raw) : {};
      if (p === "/toolkits") return send(200, { project_name: "Lumen", items: kits.map(out), total_items: kits.length, next_cursor: null });
      if (p.startsWith("/toolkits/")) {
        const k = kits.find((x) => x.slug === p.slice("/toolkits/".length));
        return k ? send(200, out(k)) : send(404, { error: { message: "Toolkit not found" } });
      }
      if (p === "/tools") {
        const slug = u.searchParams.get("toolkit_slug") ?? "";
        const up = slug.toUpperCase();
        const items = f.tools[slug] ?? [tool(`${up}_FIND_ITEMS`, `Find items in ${slug}`, ["important", "readOnlyHint"]), tool(`${up}_SEND_ITEM`, `Send an item with ${slug}`, ["important", "createHint"])];
        return send(200, { items: items.map((t) => ({ ...t, toolkit: { slug } })), total_items: items.length, next_cursor: null });
      }
      if (p === "/tool_router/session") {
        f.sessions.push(body);
        return send(201, { session_id: `trs_${++n}` });
      }
      if (/^\/tool_router\/session\/[^/]+\/link$/.test(p)) {
        const caId = `ca_${++n}`;
        f.links.push(body.toolkit);
        f.accounts.set(caId, { id: caId, toolkit: { slug: body.toolkit }, status: f.outcome === "inactive" ? "FAILED" : "ACTIVE", data: { email: "tash@lumen.test" } });
        return send(201, { link_token: "lk", connected_account_id: caId, redirect_url: `${f.baseUrl}/sign-in?cb=${encodeURIComponent(body.callback_url)}` });
      }
      if (p === "/triggers_types") {
        const gmail = { slug: "GMAIL_NEW_GMAIL_MESSAGE", name: "New Gmail Message Received Trigger", description: "Triggers when a new message is received in Gmail.", config: { properties: { interval: { type: "number", default: 1 }, labelIds: { type: "string", default: "INBOX", description: "Filter messages by a single label ID" }, query: { type: "string", description: "Advanced Gmail search query, for example from:x subject:y" } } } };
        return send(200, { items: u.searchParams.get("toolkit_slugs") === "gmail" ? [gmail] : [] });
      }
      if (p === "/webhook_subscriptions") return req.method === "GET" ? send(200, { items: [] }) : send(201, { id: "ws_1", secret: "whsec", webhook_url: body.webhook_url });
      if (/^\/trigger_instances\/[A-Z_]+\/upsert$/.test(p)) return send(201, { trigger_id: "ti_1" });
      if (p.startsWith("/trigger_instances/manage/")) return send(200, { status: "success" });
      if (p === "/auth_configs") {
        if (req.method === "GET") return send(200, { items: [] });
        f.authConfigs.push(body);
        return send(201, { auth_config: { id: "ac_1" } });
      }
      if (p === "/connected_accounts") {
        const caId = `ca_${++n}`;
        const ca = { id: caId, toolkit: { slug: "tavily" }, status: "ACTIVE", state: { val: { displayName: "Lumen key" } } };
        f.accounts.set(caId, ca);
        return send(201, ca);
      }
      const acc = /^\/connected_accounts\/([^/]+)(\/revoke)?$/.exec(p);
      if (acc) {
        const ca = f.accounts.get(acc[1]);
        if (!ca) return send(404, { error: { message: "Not found" } });
        if (req.method === "DELETE") f.accounts.delete(acc[1]);
        return send(200, ca);
      }
      const run = p.startsWith("/tools/execute/") ? p.slice("/tools/execute/".length) : "";
      if (run) f.runs.push({ slug: run, args: body.arguments, account: body.connected_account_id });
      if (run && f.results[run]) {
        try {
          return send(200, { data: f.results[run](body.arguments), successful: true, error: null });
        } catch (e) {
          return send(200, { data: null, successful: false, error: (e as Error).message });
        }
      }
      if (run) return send(200, { data: { ran: p.slice("/tools/execute/".length) }, successful: true, error: null });
      send(404, { error: { message: `Unknown path ${p}` } });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  f.baseUrl = `http://127.0.0.1:${port}`;
  f.apiBase = `${f.baseUrl}/api/v3.1`;
  f.logoHost = `127.0.0.1:${port}`;
  return f;
}
