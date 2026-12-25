// SPDX-License-Identifier: AGPL-3.0-only
// Screenshots for the Composio app catalog stream (desktop 1440x900 @2x + phone 390x844 @3x).
// Safe to run unchanged on both the base commit ("before") and this branch ("after").
// Usage: npm run build && node tools/shots/catalog.ts <outDir>
import { mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { startApp, Client, waitFor, type Harness } from "../../test/helpers.ts";
import { id } from "../../server/src/crypto.ts";
import { setHosting } from "../../server/src/hosting.ts";

const OUT = resolve(process.argv[2] ?? join(import.meta.dirname, "..", "..", "tmp-shots-catalog"));
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const DESKTOP_VP = { width: 1440, height: 900, deviceScaleFactor: 2 };
const PHONE_VP = { width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true };
mkdirSync(OUT, { recursive: true });

interface DemoApp {
  slug: string;
  name: string;
  desc: string;
  cats: string[];
  color: string;
  fg?: string;
  mark: string;
  noAuth?: boolean;
  apiKey?: boolean;
}

const DEMO_APPS: DemoApp[] = [
  // CRM (10 apps so "crm" search looks rich)
  { slug: "pipedrive", name: "Pipedrive", desc: "Sales CRM pipeline, deals and contact tracking", cats: ["crm", "sales"], color: "#1B1E23", mark: "P" },
  { slug: "salesforce", name: "Salesforce", desc: "Enterprise CRM accounts, leads and opportunities", cats: ["crm", "sales"], color: "#00A1E0", mark: "SF" },
  { slug: "attio", name: "Attio", desc: "Modern flexible CRM for relationship-driven teams", cats: ["crm", "productivity"], color: "#181A20", mark: "A" },
  { slug: "close", name: "Close CRM", desc: "Inside sales CRM with calls, email and pipelines", cats: ["crm", "sales"], color: "#284B8C", mark: "C" },
  { slug: "copper", name: "Copper CRM", desc: "CRM built for teams working in Google Workspace", cats: ["crm", "sales"], color: "#F84F8D", mark: "Co" },
  { slug: "zoho_crm", name: "Zoho CRM", desc: "Leads, deals, workflows and customer accounts", cats: ["crm", "sales"], color: "#E42527", mark: "Z" },
  { slug: "freshsales", name: "Freshsales", desc: "CRM contacts, deal stages and sales sequences", cats: ["crm", "sales"], color: "#15B076", mark: "Fs" },
  { slug: "folk", name: "Folk CRM", desc: "Shared team CRM for customers, investors and partners", cats: ["crm", "productivity"], color: "#2C2E35", mark: "f" },
  { slug: "affinity", name: "Affinity", desc: "Relationship intelligence CRM for deal flow", cats: ["crm", "sales"], color: "#2B59FF", mark: "Af" },
  { slug: "capsule", name: "Capsule CRM", desc: "Simple CRM for contacts, pipelines and projects", cats: ["crm", "sales"], color: "#0B66C3", mark: "Ca" },
  // Developer tools (10 apps)
  { slug: "supabase", name: "Supabase", desc: "Postgres database, auth, edge functions and storage", cats: ["developer tools", "analytics"], color: "#3ECF8E", fg: "#0E2E20", mark: "S" },
  { slug: "datadog", name: "Datadog", desc: "Metrics, logs, monitors and incident alerts", cats: ["developer tools", "analytics"], color: "#632CA6", mark: "DD" },
  { slug: "pagerduty", name: "PagerDuty", desc: "On-call schedules, alerts and incident response", cats: ["developer tools", "support"], color: "#06AC38", mark: "PD" },
  { slug: "bitbucket", name: "Bitbucket", desc: "Git repositories, pull requests and build pipelines", cats: ["developer tools"], color: "#0052CC", mark: "BB" },
  { slug: "circleci", name: "CircleCI", desc: "Continuous integration pipelines and build status", cats: ["developer tools"], color: "#161616", mark: "CI" },
  { slug: "launchdarkly", name: "LaunchDarkly", desc: "Feature flags, targeting rules and rollouts", cats: ["developer tools"], color: "#405BFF", mark: "LD" },
  { slug: "netlify", name: "Netlify", desc: "Web deployments, forms and preview builds", cats: ["developer tools"], color: "#00AD9F", mark: "N" },
  { slug: "railway", name: "Railway", desc: "Cloud deployments, services and environment logs", cats: ["developer tools"], color: "#1E1A2D", mark: "R" },
  { slug: "hackernews", name: "Hacker News", desc: "Read top stories, Ask HN and public discussions", cats: ["developer tools", "news"], color: "#FF6600", mark: "Y", noAuth: true },
  { slug: "posthog", name: "PostHog", desc: "Product analytics, feature flags and session insights", cats: ["analytics", "developer tools"], color: "#F54E00", mark: "PH" },
  // Analytics (7 apps)
  { slug: "mixpanel", name: "Mixpanel", desc: "Event funnels, retention cohorts and reports", cats: ["analytics"], color: "#7856FF", mark: "M" },
  { slug: "amplitude", name: "Amplitude", desc: "Digital product analytics and user journeys", cats: ["analytics"], color: "#1E61F0", mark: "Am" },
  { slug: "plausible", name: "Plausible", desc: "Privacy-first web traffic and referral stats", cats: ["analytics"], color: "#5850EC", mark: "Pl", apiKey: true },
  { slug: "metabase", name: "Metabase", desc: "Saved SQL questions, dashboards and collections", cats: ["analytics", "documents"], color: "#509EE3", mark: "Mb" },
  { slug: "snowflake", name: "Snowflake", desc: "Cloud data warehouse queries and table metadata", cats: ["analytics", "developer tools"], color: "#29B5E8", mark: "Sn" },
  { slug: "bigquery", name: "BigQuery", desc: "Run SQL queries and inspect datasets at scale", cats: ["analytics", "developer tools"], color: "#4285F4", mark: "BQ" },
  { slug: "looker", name: "Looker", desc: "Business intelligence looks and scheduled reports", cats: ["analytics"], color: "#4285F4", mark: "Lk" },
  // Productivity & Documents (10 apps)
  { slug: "dropbox", name: "Dropbox", desc: "Cloud file storage, shared folders and paper docs", cats: ["documents", "productivity"], color: "#0061FF", mark: "D" },
  { slug: "box", name: "Box", desc: "Content cloud folders, files and team sharing", cats: ["documents", "productivity"], color: "#0061D5", mark: "Bx" },
  { slug: "coda", name: "Coda", desc: "Docs, tables and team workflows in one place", cats: ["documents", "productivity"], color: "#F46A54", mark: "Cd" },
  { slug: "confluence", name: "Confluence", desc: "Team wiki spaces, specs and knowledge pages", cats: ["documents", "project management"], color: "#0052CC", mark: "Cf" },
  { slug: "docusign", name: "DocuSign", desc: "Envelopes, contracts and signature status", cats: ["documents", "sales"], color: "#4C00FF", mark: "DS" },
  { slug: "pandadoc", name: "PandaDoc", desc: "Proposals, quotes and e-signature tracking", cats: ["documents", "sales"], color: "#47B972", mark: "Pa" },
  { slug: "trello", name: "Trello", desc: "Kanban boards, lists and project cards", cats: ["project management", "productivity"], color: "#0079BF", mark: "Tr" },
  { slug: "monday", name: "Monday.com", desc: "Work boards, timelines and team updates", cats: ["project management", "productivity"], color: "#FF3D57", mark: "Mo" },
  { slug: "basecamp", name: "Basecamp", desc: "Projects, message boards and team check-ins", cats: ["project management", "productivity"], color: "#1D2D35", mark: "Bc" },
  { slug: "shortcut", name: "Shortcut", desc: "Stories, epics and sprints for product teams", cats: ["project management", "developer tools"], color: "#5839DB", mark: "Sh" },
  // Design & Media (6 apps)
  { slug: "figma", name: "Figma", desc: "Design files, comments, components and versions", cats: ["design", "productivity"], color: "#0ACF83", fg: "#102A1E", mark: "Fg" },
  { slug: "miro", name: "Miro", desc: "Collaborative whiteboards, sticky notes and diagrams", cats: ["design", "productivity"], color: "#FFD02F", fg: "#1A1A1A", mark: "Mi" },
  { slug: "canva", name: "Canva", desc: "Brand templates, designs and exported assets", cats: ["design", "marketing automation"], color: "#00C4CC", mark: "Cv" },
  { slug: "loom", name: "Loom", desc: "Async video recordings, transcripts and comments", cats: ["productivity", "design"], color: "#625DF5", mark: "Lm" },
  { slug: "webflow", name: "Webflow", desc: "CMS collections, site pages and publishing", cats: ["design", "marketing automation"], color: "#146EF5", mark: "Wf" },
  { slug: "framer", name: "Framer", desc: "Site CMS items, redirects and publishing", cats: ["design", "marketing automation"], color: "#0055FF", mark: "Fr" },
  // Marketing & Social (7 apps)
  { slug: "klaviyo", name: "Klaviyo", desc: "Email flows, audience segments and campaigns", cats: ["marketing automation"], color: "#1B1B1B", mark: "Kl", apiKey: true },
  { slug: "brevo", name: "Brevo", desc: "Email campaigns, contacts and transactional mail", cats: ["marketing automation"], color: "#0B996E", mark: "Br", apiKey: true },
  { slug: "convertkit", name: "Kit", desc: "Newsletter subscribers, tags and broadcasts", cats: ["marketing automation"], color: "#FB6970", mark: "Kt" },
  { slug: "typeform", name: "Typeform", desc: "Forms, survey responses and lead capture", cats: ["marketing automation", "productivity"], color: "#262627", mark: "Tf" },
  { slug: "tally", name: "Tally", desc: "Simple form submissions and webhooks", cats: ["marketing automation", "productivity"], color: "#1E1F24", mark: "Ty" },
  { slug: "linkedin", name: "LinkedIn", desc: "Company updates, posts and engagement metrics", cats: ["marketing automation", "sales"], color: "#0A66C2", mark: "in" },
  { slug: "buffer", name: "Buffer", desc: "Scheduled social posts and publishing queues", cats: ["marketing automation"], color: "#2C4BFF", mark: "Bf" },
  // Support, Communication, Finance & AI (10 apps)
  { slug: "zoom", name: "Zoom", desc: "Meetings, recordings and webinar registrations", cats: ["productivity", "communication"], color: "#0B5CFF", mark: "Zm" },
  { slug: "front", name: "Front", desc: "Shared customer inbox, tags and conversations", cats: ["support", "communication"], color: "#7B61FF", mark: "Fr" },
  { slug: "helpscout", name: "Help Scout", desc: "Customer mailboxes, tickets and docs articles", cats: ["support"], color: "#1292EE", mark: "HS" },
  { slug: "freshdesk", name: "Freshdesk", desc: "Support tickets, contacts and SLA queues", cats: ["support"], color: "#25C16F", mark: "Fd" },
  { slug: "xero", name: "Xero", desc: "Invoices, contacts, bills and bank summaries", cats: ["finance"], color: "#13B5EA", mark: "Xe" },
  { slug: "quickbooks", name: "QuickBooks", desc: "Customers, invoices, expenses and reports", cats: ["finance"], color: "#2CA01C", mark: "QB" },
  { slug: "paddle", name: "Paddle", desc: "Subscriptions, transactions and SaaS billing", cats: ["finance", "sales"], color: "#161B22", mark: "Pd", apiKey: true },
  { slug: "tavily", name: "Tavily", desc: "Real-time web search and research extraction", cats: ["artificial intelligence", "developer tools"], color: "#3655F5", mark: "Tv", apiKey: true },
  { slug: "firecrawl", name: "Firecrawl", desc: "Structured website scraping and Markdown crawling", cats: ["artificial intelligence", "developer tools"], color: "#FF5722", mark: "Fc", apiKey: true },
  { slug: "perplexity", name: "Perplexity", desc: "Grounded web answers and citation lookups", cats: ["artificial intelligence"], color: "#1D8B8B", mark: "Px", apiKey: true },
];

const PIPEDRIVE_TOOLS = [
  { slug: "PIPEDRIVE_LIST_DEALS", name: "List deals", description: "List open and recent sales deals from the pipeline.", tags: ["important", "readOnlyHint"], input_parameters: { type: "object", properties: { status: { type: "string" }, limit: { type: "number" } } } },
  { slug: "PIPEDRIVE_GET_DEAL", name: "Get deal details", description: "Read full details, stage and owner for one deal.", tags: ["important", "readOnlyHint"], input_parameters: { type: "object", required: ["id"], properties: { id: { type: "string" } } } },
  { slug: "PIPEDRIVE_SEARCH_CONTACTS", name: "Search contacts", description: "Find people and organisations by name or email.", tags: ["important", "readOnlyHint"], input_parameters: { type: "object", required: ["term"], properties: { term: { type: "string" } } } },
  { slug: "PIPEDRIVE_CREATE_DEAL", name: "Create a deal", description: "Open a new sales deal with value, stage and owner.", tags: ["important", "createHint"], input_parameters: { type: "object", required: ["title"], properties: { title: { type: "string" }, value: { type: "number" }, currency: { type: "string" }, stage: { type: "string" } } } },
  { slug: "PIPEDRIVE_UPDATE_DEAL_STAGE", name: "Move deal stage", description: "Move an existing deal to another pipeline stage.", tags: ["important", "updateHint"], input_parameters: { type: "object", required: ["id", "stageId"], properties: { id: { type: "string" }, stageId: { type: "string" } } } },
  { slug: "PIPEDRIVE_ADD_NOTE", name: "Add a deal note", description: "Attach a call summary or note to a deal or contact.", tags: ["important", "createHint"], input_parameters: { type: "object", required: ["dealId", "content"], properties: { dealId: { type: "string" }, content: { type: "string" } } } },
  { slug: "PIPEDRIVE_LIST_PIPELINES", name: "List pipelines", description: "List all sales pipelines and stage names.", tags: ["readOnlyHint"], input_parameters: { type: "object", properties: {} } },
  { slug: "PIPEDRIVE_MERGE_CONTACTS", name: "Merge contacts", description: "Merge two duplicate contact records into one.", tags: ["updateHint"], input_parameters: { type: "object", required: ["primaryId", "secondaryId"], properties: { primaryId: { type: "string" }, secondaryId: { type: "string" } } } },
  { slug: "PIPEDRIVE_DELETE_DEAL", name: "Delete a deal", description: "Permanently remove a deal from Pipedrive.", tags: ["destructiveHint"], input_parameters: { type: "object", required: ["id"], properties: { id: { type: "string" } } } },
];

const HN_TOOLS = [
  { slug: "HACKERNEWS_GET_BEST_STORIES", name: "Get best stories", description: "Fetch top Hacker News story IDs.", tags: ["important", "readOnlyHint"], input_parameters: { type: "object", properties: { limit: { type: "number" } } } },
  { slug: "HACKERNEWS_GET_ITEM", name: "Get story details", description: "Read a Hacker News story or comment by ID.", tags: ["important", "readOnlyHint"], input_parameters: { type: "object", required: ["item_id"], properties: { item_id: { type: "number" } } } },
];

function logoSvg(a: DemoApp): string {
  const fg = a.fg ?? "#FFFFFF";
  const fontSize = a.mark.length > 1 ? 18 : 24;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48">` +
    `<rect width="48" height="48" rx="13" fill="${a.color}"/>` +
    `<text x="24" y="31" text-anchor="middle" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif" font-size="${fontSize}" font-weight="700" fill="${fg}">${a.mark}</text>` +
    `</svg>`
  );
}

async function startDemoComposioServer(validKey: string): Promise<{ apiBase: string; logoHost: string; close(): Promise<void> }> {
  let baseUrl = "";
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: any = raw;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {}
      const u = new URL(req.url!, "http://127.0.0.1");
      if (u.pathname.startsWith("/logos/")) {
        const slug = decodeURIComponent(u.pathname.slice("/logos/".length));
        const app = DEMO_APPS.find((x) => x.slug === slug);
        if (!app) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { "content-type": "image/svg+xml" }).end(logoSvg(app));
        return;
      }
      if (req.headers["x-api-key"] !== validKey) {
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Invalid API key" } }));
        return;
      }
      if (req.method === "GET" && u.pathname === "/api/v3.1/toolkits") {
        const items = DEMO_APPS.map((a) => ({
          slug: a.slug,
          name: a.name,
          auth_schemes: a.noAuth ? ["NO_AUTH"] : a.apiKey ? ["API_KEY"] : ["OAUTH2"],
          composio_managed_auth_schemes: a.noAuth || a.apiKey ? [] : ["OAUTH2"],
          no_auth: !!a.noAuth,
          meta: {
            description: a.desc,
            logo: `${baseUrl}/logos/${a.slug}`,
            tools_count: a.slug === "pipedrive" ? PIPEDRIVE_TOOLS.length : 12,
            triggers_count: 0,
            categories: a.cats.map((c) => ({ id: c, name: c })),
          },
        }));
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ project_name: "Lumen Production", total_items: items.length, items, next_cursor: null }),
        );
        return;
      }
      if (req.method === "GET" && u.pathname.startsWith("/api/v3.1/toolkits/")) {
        const slug = decodeURIComponent(u.pathname.slice("/api/v3.1/toolkits/".length));
        const a = DEMO_APPS.find((x) => x.slug === slug);
        if (!a) {
          res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Not found" } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            slug: a.slug,
            name: a.name,
            auth_schemes: a.noAuth ? ["NO_AUTH"] : a.apiKey ? ["API_KEY"] : ["OAUTH2"],
            composio_managed_auth_schemes: a.noAuth || a.apiKey ? [] : ["OAUTH2"],
            no_auth: !!a.noAuth,
            auth_config_details: a.apiKey
              ? [
                  {
                    name: `${a.slug}_key`,
                    mode: "API_KEY",
                    fields: {
                      connected_account_initiation: {
                        required: [{ name: "api_key", displayName: `${a.name} API key`, type: "string", description: `Paste your ${a.name} API key.`, required: true, is_secret: true, user_visible: true }],
                        optional: [],
                      },
                    },
                  },
                ]
              : [],
            meta: { description: a.desc, logo: `${baseUrl}/logos/${a.slug}`, categories: a.cats.map((c) => ({ id: c, name: c })) },
          }),
        );
        return;
      }
      if (req.method === "GET" && u.pathname === "/api/v3.1/tools") {
        const slug = u.searchParams.get("toolkit_slug") ?? "";
        const list = slug === "pipedrive" ? PIPEDRIVE_TOOLS : slug === "hackernews" ? HN_TOOLS : [];
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ items: list, total_items: list.length, next_cursor: null }));
        return;
      }
      if (req.method === "POST" && u.pathname === "/api/v3.1/tool_router/session") {
        res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ session_id: "trs_demo_1" }));
        return;
      }
      if (req.method === "POST" && u.pathname === "/api/v3.1/tool_router/session/trs_demo_1/link") {
        res.writeHead(201, { "content-type": "application/json" }).end(
          JSON.stringify({
            link_token: "lk_demo_1",
            redirect_url: `https://connect.composio.dev/link/lk_demo_1?cb=${encodeURIComponent(body?.callback_url ?? "")}`,
            connected_account_id: "ca_demo_pipedrive",
          }),
        );
        return;
      }
      if (req.method === "GET" && u.pathname === "/api/v3.1/connected_accounts/ca_demo_pipedrive") {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ id: "ca_demo_pipedrive", status: "ACTIVE", toolkit: { slug: "pipedrive" }, data: { email: "sales@lumen.co" } }),
        );
        return;
      }
      if (req.method === "POST" && u.pathname.startsWith("/api/v3.1/tools/execute/")) {
        const toolSlug = u.pathname.slice("/api/v3.1/tools/execute/".length);
        res.writeHead(200, { "content-type": "application/json", "x-request-id": "log_demo_8821" }).end(
          JSON.stringify({
            successful: true,
            log_id: "log_demo_8821",
            data:
              toolSlug === "PIPEDRIVE_LIST_DEALS"
                ? {
                    deals: [
                      { id: 401, title: "Northstar annual renewal", value: 18500, currency: "EUR", stage: "Proposal" },
                      { id: 402, title: "Kestrel 25-seat expansion", value: 12000, currency: "EUR", stage: "Negotiation" },
                    ],
                  }
                : { ok: true, created: true, args: body?.arguments ?? {} },
          }),
        );
        return;
      }
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Not found" } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${port}`;
  return {
    apiBase: `${baseUrl}/api/v3.1`,
    logoHost: `127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}

async function startDemoManagedGateway(token: string, realApiKey = ""): Promise<{
  consoleUrl: string;
  gatewayUrl: string;
  logoHost: string;
  setOutOfCredits: (v: boolean) => void;
  close(): Promise<void>;
}> {
  let baseUrl = "";
  let creditsEmpty = false;
  const realReadCache = new Map<string, { status: number; body: string }>();
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      void (async () => {
        let body: any = raw;
        try {
          body = raw ? JSON.parse(raw) : undefined;
        } catch {}
        const u = new URL(req.url!, "http://127.0.0.1");
        if (u.pathname.startsWith("/logos/")) {
          const slug = decodeURIComponent(u.pathname.slice("/logos/".length));
          const app = DEMO_APPS.find((x) => x.slug === slug);
          if (!app) {
            res.writeHead(404).end();
            return;
          }
          res.writeHead(200, { "content-type": "image/svg+xml" }).end(logoSvg(app));
          return;
        }
        // Hosted control plane credits endpoint
        if (u.pathname.startsWith("/api/hosted/")) {
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              usedPct: creditsEmpty ? 100 : 38,
              creditsPerEur: 100,
              monthlyCredits: 1000,
              balanceEur: creditsEmpty ? 0 : 6.2,
              included: { grantEur: 10, leftEur: creditsEmpty ? 0 : 6.2, usedEur: creditsEmpty ? 10 : 3.8, periodStart: "2026-12-01" },
              topupEur: 0,
              usage: [{ day: new Date().toISOString().slice(0, 10), eur: 0.42, pct: 4.2 }],
              packs: [10, 25, 50],
              plan: "pro",
              low: creditsEmpty,
              empty: creditsEmpty,
              catalog: { calls: 618, eur: 6.18 },
            }),
          );
          return;
        }
        if (req.headers["authorization"] !== `Bearer ${token}`) {
          res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Unauthorized" } }));
          return;
        }
        if (req.method === "GET" && u.pathname === "/apps/v1/_meta") {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ pricePerCallEur: 0.01, managed: true }));
          return;
        }
        // When COMPOSIO_API_KEY is set, pass catalog reads straight through to the real Composio API
        // so managed-mode screenshots show the real catalogue and real logos (never printing the key).
        if (
          realApiKey &&
          req.method === "GET" &&
          (u.pathname === "/apps/v1/toolkits" || u.pathname.startsWith("/apps/v1/toolkits/"))
        ) {
          const upstreamPath = u.pathname.slice("/apps/v1".length) + u.search;
          const cached = realReadCache.get(upstreamPath);
          if (cached) {
            res.writeHead(cached.status, { "content-type": "application/json" }).end(cached.body);
            return;
          }
          try {
            const upstream = await fetch(`https://backend.composio.dev/api/v3.1${upstreamPath}`, {
              method: "GET",
              headers: { "x-api-key": realApiKey, accept: "application/json" },
              signal: AbortSignal.timeout(20_000),
            });
            const text = await upstream.text();
            if (upstream.ok) realReadCache.set(upstreamPath, { status: upstream.status, body: text });
            res.writeHead(upstream.status, { "content-type": "application/json" }).end(text);
          } catch {
            res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Upstream unavailable" } }));
          }
          return;
        }
        if (req.method === "GET" && u.pathname === "/apps/v1/toolkits") {
          const items = DEMO_APPS.map((a) => ({
            slug: a.slug,
            name: a.name,
            auth_schemes: a.noAuth ? ["NO_AUTH"] : a.apiKey ? ["API_KEY"] : ["OAUTH2"],
            composio_managed_auth_schemes: a.noAuth || a.apiKey ? [] : ["OAUTH2"],
            no_auth: !!a.noAuth,
            meta: {
              description: a.desc,
              logo: `${baseUrl}/logos/${a.slug}`,
              tools_count: a.slug === "pipedrive" ? PIPEDRIVE_TOOLS.length : 12,
              triggers_count: 0,
              categories: a.cats.map((c) => ({ id: c, name: c })),
            },
          }));
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({ items, total_items: items.length, next_cursor: null }),
          );
          return;
        }
        if (req.method === "GET" && u.pathname.startsWith("/apps/v1/toolkits/")) {
          const slug = decodeURIComponent(u.pathname.slice("/apps/v1/toolkits/".length));
          const a = DEMO_APPS.find((x) => x.slug === slug);
          if (!a) {
            res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Not found" } }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              slug: a.slug,
              name: a.name,
              auth_schemes: a.noAuth ? ["NO_AUTH"] : a.apiKey ? ["API_KEY"] : ["OAUTH2"],
              composio_managed_auth_schemes: a.noAuth || a.apiKey ? [] : ["OAUTH2"],
              no_auth: !!a.noAuth,
              meta: { description: a.desc, logo: `${baseUrl}/logos/${a.slug}`, categories: a.cats.map((c) => ({ id: c, name: c })) },
            }),
          );
          return;
        }
        if (req.method === "GET" && u.pathname === "/apps/v1/tools") {
          const slug = u.searchParams.get("toolkit_slug") ?? "";
          const list = slug === "pipedrive" ? PIPEDRIVE_TOOLS : slug === "hackernews" ? HN_TOOLS : [];
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ items: list, total_items: list.length, next_cursor: null }));
          return;
        }
        if (req.method === "POST" && u.pathname.startsWith("/apps/v1/tools/execute/")) {
          if (creditsEmpty) {
            res.writeHead(402, { "content-type": "application/json", "x-request-id": "log_demo_402" }).end(
              JSON.stringify({
                error: {
                  code: "out_of_credits",
                  message: "This workspace is out of AI credits. An owner can top up in Settings, Credits.",
                },
              }),
            );
            return;
          }
          res.writeHead(200, { "content-type": "application/json", "x-request-id": "log_demo_managed" }).end(
            JSON.stringify({ successful: true, log_id: "log_demo_managed", data: { ok: true, args: body?.arguments ?? {} } }),
          );
          return;
        }
        res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Not found" } }));
      })();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${port}`;
  return {
    consoleUrl: baseUrl,
    gatewayUrl: `${baseUrl}/apps/v1`,
    logoHost: `127.0.0.1:${port}`,
    setOutOfCredits: (v: boolean) => {
      creditsEmpty = v;
    },
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
}

async function waitForVisibleLogos(page: Page, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let retries = 0;
  while (Date.now() < deadline) {
    const status = await page.evaluate(() => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const imgs = [...document.querySelectorAll<HTMLImageElement>("img")].filter((img) => {
        const r = img.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        return r.bottom >= -120 && r.top <= vh + 120 && r.right >= -120 && r.left <= vw + 120;
      });
      const pending = imgs.filter((img) => !img.complete);
      const broken = imgs.filter((img) => img.complete && img.naturalWidth === 0);
      return { total: imgs.length, pending: pending.length, broken: broken.length };
    });
    if (status.pending === 0 && status.broken === 0) return;
    if (status.broken > 0 && retries < 2) {
      retries++;
      await page.evaluate((attempt) => {
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        for (const img of document.querySelectorAll<HTMLImageElement>("img")) {
          const r = img.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          if (r.bottom < -120 || r.top > vh + 120 || r.right < -120 || r.left > vw + 120) continue;
          if (img.complete && img.naturalWidth === 0) {
            const u = new URL(img.src, location.href);
            u.searchParams.set("_r", String(attempt));
            img.src = u.toString();
          }
        }
      }, retries);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function settle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    if (document.fonts?.ready) await document.fonts.ready;
    const style = document.getElementById("__shot-no-anim") ?? document.createElement("style");
    style.id = "__shot-no-anim";
    style.textContent = "*, *::before, *::after { transition-duration: 0s !important; animation-play-state: paused !important; }";
    if (!style.parentNode) document.head.appendChild(style);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  await waitForVisibleLogos(page);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await new Promise((r) => setTimeout(r, 250));
}

const REAL_KEY = (process.env.COMPOSIO_API_KEY ?? "").trim();
const USE_REAL_CATALOG = REAL_KEY.length > 0;
const DEMO_KEY = "ak_demo_shots_key_not_real";
const ACTIVE_KEY = USE_REAL_CATALOG ? REAL_KEY : DEMO_KEY;

// When COMPOSIO_API_KEY is set, use the real Composio catalog and real logo proxy,
// while still mocking connect/execute calls so the script never creates real accounts at Composio.
const fake = USE_REAL_CATALOG ? null : await startDemoComposioServer(DEMO_KEY);
const hybridRealFetch: typeof fetch | undefined = USE_REAL_CATALOG
  ? async (input, init) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const u = new URL(rawUrl);
      const method = (init?.method ?? "GET").toUpperCase();
      // Pass real logo fetches and real toolkit catalog/detail fetches directly to Composio
      if (u.hostname === "logos.composio.dev") {
        return fetch(input, init);
      }
      if (u.hostname === "backend.composio.dev" && method === "GET" && (u.pathname === "/api/v3.1/toolkits" || u.pathname.startsWith("/api/v3.1/toolkits/"))) {
        return fetch(input, init);
      }
      // Keep demo connections & tool executions local so we never create real connections at Composio
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      let body: any = {};
      try {
        body = bodyStr ? JSON.parse(bodyStr) : {};
      } catch {}
      if (method === "GET" && u.pathname === "/api/v3.1/tools") {
        const slug = u.searchParams.get("toolkit_slug") ?? "";
        const list = slug === "pipedrive" ? PIPEDRIVE_TOOLS : slug === "hackernews" ? HN_TOOLS : [];
        return new Response(JSON.stringify({ items: list, total_items: list.length, next_cursor: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "POST" && u.pathname === "/api/v3.1/tool_router/session") {
        return new Response(JSON.stringify({ session_id: "trs_demo_1" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "POST" && u.pathname === "/api/v3.1/tool_router/session/trs_demo_1/link") {
        return new Response(
          JSON.stringify({
            link_token: "lk_demo_1",
            redirect_url: `https://connect.composio.dev/link/lk_demo_1?cb=${encodeURIComponent(body?.callback_url ?? "")}`,
            connected_account_id: "ca_demo_pipedrive",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "GET" && u.pathname === "/api/v3.1/connected_accounts/ca_demo_pipedrive") {
        return new Response(
          JSON.stringify({ id: "ca_demo_pipedrive", status: "ACTIVE", toolkit: { slug: "pipedrive" }, data: { email: "sales@lumen.co" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "POST" && u.pathname.startsWith("/api/v3.1/tools/execute/")) {
        const toolSlug = u.pathname.slice("/api/v3.1/tools/execute/".length);
        return new Response(
          JSON.stringify({
            successful: true,
            log_id: "log_demo_8821",
            data:
              toolSlug === "PIPEDRIVE_LIST_DEALS"
                ? {
                    deals: [
                      { id: 401, title: "Northstar annual renewal", value: 18500, currency: "EUR", stage: "Proposal" },
                      { id: 402, title: "Kestrel 25-seat expansion", value: 12000, currency: "EUR", stage: "Negotiation" },
                    ],
                  }
                : { ok: true, created: true, args: body?.arguments ?? {} },
          }),
          { status: 200, headers: { "content-type": "application/json", "x-request-id": "log_demo_8821" } },
        );
      }
      return fetch(input, init);
    }
  : undefined;

const h = await startApp({
  approvalTtlMs: 10 * 60_000,
  ...(USE_REAL_CATALOG
    ? { composioFetch: hybridRealFetch }
    : { composioBaseUrl: fake!.apiBase, composioLogoHost: fake!.logoHost, composioRetryBaseMs: 10 }),
} as any);
h.app.triggers.stop();

let browser: Browser | undefined;
const c = new Client(h.url);

try {
  await c.post("/api/setup", { workspace: "Lumen", name: "Maya", email: "maya@lumen.test", password: "screenshots only" });
  await c.post("/api/login", { email: "maya@lumen.test", password: "screenshots only" });
  await c.patch("/api/me", { tz: "Europe/Dublin" });

  const agent = async (name: string, roleTitle: string, style: string, colour: string) =>
    (await c.post("/api/agents", { name, handle: name.toLowerCase(), roleTitle, style, colour, engine: "mock", sandbox: "local", autonomy: "act" })).json.agent;
  const wren = await agent("Wren", "Writer", "curly", "butter");
  const milo = await agent("Milo", "Engineer", "spring", "sky");
  const pip = await agent("Pip", "Research", "twin", "mint");
  const juno = await agent("Juno", "Planner", "classic", "coral");

  const launch = (await c.post("/api/chats", { name: "Launch", users: [], agents: [wren.id, milo.id, pip.id, juno.id] })).json.chat;
  const sales = (await c.post("/api/chats", { name: "Sales pipeline", users: [], agents: [pip.id, juno.id] })).json.chat;
  const me = (await c.get("/api/me")).json.user;

  const day = new Date();
  day.setHours(9, 10, 0, 0);
  let t = day.getTime();
  const say = (chatId: string, who: { type: "user" | "agent"; id: string }, body: string, gapMin = 3) => {
    t += gapMin * 60_000;
    const mid = id("m_");
    h.app.db
      .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?, 'text', ?, '{}', ?)")
      .run(mid, chatId, who.type, who.id, body, t);
    return { id: mid, ts: t };
  };
  const U = { type: "user" as const, id: me.id };
  const A = (a: any) => ({ type: "agent" as const, id: a.id });

  say(launch.id, U, "How are the Tuesday launch tasks looking?", 0);
  say(launch.id, A(juno), "All core checks are green. Pip is pulling the pipeline summary for this week.", 2);

  // Seed two built-in connections (GitHub + Linear) using base routes that exist at the base commit
  const gh = (await c.post("/api/connections", { app: "github", name: "GitHub", secret: "demo", repos: ["lumen/app", "lumen/site"], identity: "agent" })).json.connection;
  await c.put(`/api/connections/${gh.id}/grants`, { grants: [{ type: "workspace" }] });
  const lin = (await c.post("/api/connections", { app: "http", name: "Linear", baseUrl: "https://api.linear.app", secret: "demo", identity: "agent" })).json.connection;
  await c.put(`/api/connections/${lin.id}/grants`, { grants: [{ type: "chat", id: launch.id }] });

  // Detect whether the new catalog feature exists on this checkout
  let hasCatalog = false;
  try {
    const probe = await c.get("/api/catalog/status");
    hasCatalog = probe.status === 200 && typeof probe.json?.configured === "boolean";
  } catch {
    hasCatalog = false;
  }

  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
  const cookieVal = c.cookie.split("=")[1];

  const takePair = async (
    screenName: string,
    path: string,
    opts: { prep?: (page: Page, isPhone: boolean) => Promise<boolean>; noteIfOld?: string } = {},
  ) => {
    for (const [suffix, vp, isPhone] of [
      ["", DESKTOP_VP, false],
      [".phone", PHONE_VP, true],
    ] as const) {
      const page = await browser!.newPage();
      try {
        await page.setViewport(vp);
        await page.setCookie({ name: "cc_session", value: cookieVal, url: h.url });
        await page.goto(h.url + path, { waitUntil: "networkidle0" });
        await page.waitForSelector(".app-root", { timeout: 10_000 });
        await settle(page);
        let ranNew = false;
        if (opts.prep) {
          try {
            ranNew = await opts.prep(page, isPhone);
          } catch {
            ranNew = false;
          }
        }
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await page.mouse.move(0, 0).catch(() => {});
        await settle(page);
        const outPath = join(OUT, `${screenName}${suffix}.png`);
        await page.screenshot({ path: outPath });
        console.log(`${screenName}${suffix}.png: ${ranNew ? "new-feature steps ran" : opts.noteIfOld ?? "old-code fallback"}`);
      } finally {
        await page.close();
      }
    }
  };

  // --- Screen 1: apps-no-key (before adding any Composio key) ---
  await takePair("apps-no-key", "/settings/apps", {
    prep: async (page) => {
      const el = await page.$("section[aria-label='More apps']");
      if (!el) return false;
      await page.evaluate(() => {
        const sec = document.querySelector("section[aria-label='More apps']");
        sec?.scrollIntoView({ block: "center" });
      });
      return true;
    },
    noteIfOld: "old code: Apps screen without More apps panel",
  });

  // --- Seed Composio key, catalog, connected apps, call counters, and chat approval (wrapped in try/catch for base commit) ---
  let pipedriveConnId = "";
  let chatApprovalReady = false;
  if (hasCatalog) {
    try {
      await c.put("/api/catalog/key", { apiKey: ACTIVE_KEY });
      await c.post("/api/catalog/refresh");

      // Connect Hacker News (no-auth)
      const hnRes = await c.post("/api/catalog/connect", { slug: "hackernews", identity: "agent" });
      if (hnRes.status === 200) {
        await c.put(`/api/connections/${hnRes.json.connection.id}/grants`, { grants: [{ type: "workspace" }] });
      }

      // Connect Pipedrive (mock OAuth Connect Link in offline mode; local seeded demo connection in real-catalog mode
      // so we never create real connected accounts at Composio, while still serving the real Pipedrive logo)
      if (USE_REAL_CATALOG) {
        const cid = id("conn_");
        const normTools = PIPEDRIVE_TOOLS.map((tool) => ({
          slug: tool.slug,
          toolName: tool.slug.toLowerCase(),
          name: tool.name,
          description: tool.description,
          category: tool.tags.includes("readOnlyHint") ? "read" : "write",
          important: tool.tags.includes("important"),
          inputSchema: tool.input_parameters,
          tags: tool.tags,
        }));
        const cfg = {
          slug: "pipedrive",
          appName: "Pipedrive",
          connectedAccountId: "ca_demo_pipedrive",
          composioUserId: "ccws_demo",
          accountLabel: "sales@lumen.co",
          noAuth: false,
          authScheme: "OAUTH2",
          tools: normTools,
          enabledTools: ["pipedrive_list_deals", "pipedrive_get_deal", "pipedrive_create_deal"],
          toolsFetchedAt: Date.now(),
        };
        h.app.db
          .prepare("INSERT INTO connections(id, app, name, identity, owner_user_id, secret_id, config, status, created_at) VALUES(?,?,?,?,?,?,?,?,?)")
          .run(cid, "composio", "Pipedrive", "agent", "", "", JSON.stringify(cfg), "ok", Date.now());
        pipedriveConnId = cid;
      } else {
        const startRes = await fetch(`${h.url}/api/catalog/connect`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie: c.cookie },
          body: JSON.stringify({ slug: "pipedrive", identity: "agent" }),
        });
        const setCookies = startRes.headers.getSetCookie?.() ?? [startRes.headers.get("set-cookie") ?? ""];
        const bindCookie = setCookies.find((s) => s.startsWith("cc_cat_bind="))?.split(";")[0] ?? "";
        const startJson = (await startRes.json()) as any;
        const cbParam = new URL(startJson.url).searchParams.get("cb")!;
        const state = new URL(cbParam).searchParams.get("state")!;
        const cbRes = await fetch(`${h.url}/api/catalog/callback?state=${encodeURIComponent(state)}`, {
          redirect: "manual",
          headers: { cookie: `${c.cookie}; ${bindCookie}` },
        });
        pipedriveConnId = new URL(cbRes.headers.get("location")!, h.url).searchParams.get("catalog_connected") ?? "";
      }
      if (pipedriveConnId) {
        await c.put(`/api/connections/${pipedriveConnId}/grants`, { grants: [{ type: "chat", id: sales.id }] });
        await c.put(`/api/connections/${pipedriveConnId}/tools`, {
          enabledTools: [
            "pipedrive_list_deals",
            "pipedrive_get_deal",
            "pipedrive_create_deal",
          ],
        });
        await c.put(`/api/connections/${pipedriveConnId}/policies`, {
          policies: {
            pipedrive_list_deals: "allow",
            pipedrive_get_deal: "allow",
            pipedrive_create_deal: "ask",
          },
        });
      }

      // Seed realistic call counters (today: 42, earlier this month: 576 => 618 this month)
      const todayStr = new Date().toISOString().slice(0, 10);
      const monthPrefix = todayStr.slice(0, 7);
      const earlierDay = todayStr.endsWith("-01") ? todayStr : `${monthPrefix}-01`;
      h.app.db.prepare("INSERT OR REPLACE INTO catalog_calls(day, count) VALUES(?, ?)").run(todayStr, 42);
      if (earlierDay !== todayStr) {
        h.app.db.prepare("INSERT OR REPLACE INTO catalog_calls(day, count) VALUES(?, ?)").run(earlierDay, 576);
      }

      // Create realistic chat where Pip reads Pipedrive deals and asks approval to create a deal
      t = day.getTime() + 10 * 60_000;
      say(sales.id, U, "@pip check our open Pipedrive deals and add a new deal for Beacon Labs at 14,500 EUR.", 0);
      say(
        sales.id,
        A(pip),
        "I checked **Pipedrive** (`pipedrive_list_deals`). Two active deals are open:\n\n- **Northstar annual renewal**: 18,500 EUR (Proposal)\n- **Kestrel 25-seat expansion**: 12,000 EUR (Negotiation)\n\nNext I'll create the **Beacon Labs** deal once you approve it below.",
        2,
      );
      const trig = (
        await c.post(`/api/chats/${sales.id}/messages`, {
          body: '@pip\n!tool pipedrive_create_deal {"title":"Beacon Labs annual plan","value":14500,"currency":"EUR","stage":"Proposal"}',
        })
      ).json.message;
      await waitFor(
        async () => (await c.get("/api/approvals?state=pending")).json.approvals.some((a: any) => a.detail?.tool === "pipedrive_create_deal"),
        "pipedrive approval card",
        15_000,
      );
      h.app.db.prepare("DELETE FROM messages WHERE id = ?").run(trig.id);
      h.app.db.prepare("UPDATE messages SET ts = ? WHERE chat_id = ? AND kind = 'approval'").run(t + 120_000, sales.id);
      h.app.db.prepare("UPDATE approvals SET created_at = ?").run(t + 120_000);
      chatApprovalReady = true;

      // Put Juno into "Work on its own" and seed a realistic one-line auto_action note in Launch chat
      await c.patch(`/api/agents/${juno.id}`, { autonomy: "auto" }).catch(() => {});
      const lt = day.getTime() + 18 * 60_000;
      say(launch.id, U, "@juno log the Acme launch follow-up deal in Pipedrive for 9,200 EUR.", 0);
      h.app.db
        .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?,?,?,?,?)")
        .run(
          id("m_"),
          launch.id,
          "system",
          "",
          "auto_action",
          "Juno ran pipedrive_create_deal without asking",
          JSON.stringify({
            agentId: juno.id,
            agentName: juno.name,
            tool: "pipedrive_create_deal",
            args: { title: "Acme launch follow-up", value: 9200, currency: "EUR", stage: "Qualified" },
            identity: "Pipedrive (agent identity)",
            resource: "Pipedrive",
            status: "ok",
            result: "Created deal #418: Acme launch follow-up (9,200 EUR).",
            requestId: "log_demo_8844",
          }),
          lt + 60_000,
        );
      h.app.db
        .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?, 'text', ?, '{}', ?)")
        .run(id("m_"), launch.id, "agent", juno.id, "Done. I created **Acme launch follow-up** (9,200 EUR, Qualified) in Pipedrive.", lt + 90_000);
    } catch {
      // Carry on with fallback screenshots if anything above is unavailable
    }
  } else {
    say(sales.id, U, "@pip check our open deals and add a new deal for Beacon Labs at 14,500 EUR.", 0);
    say(sales.id, A(pip), "I don't have Pipedrive connected yet.", 2);
  }

  for (const cid of [launch.id, sales.id]) {
    await c.post(`/api/chats/${cid}/read`).catch(() => {});
  }

  // --- Screen 2: apps-connected-list (top of Apps showing 2 built-in + 2 catalog apps) ---
  await takePair("apps-connected-list", "/settings/apps", {
    prep: async () => hasCatalog && !!pipedriveConnId,
    noteIfOld: "old code: Apps Connected list with built-in apps only",
  });

  // --- Screen 3: apps-catalog (scrolled to More apps with grid and category chips) ---
  await takePair("apps-catalog", "/settings/apps", {
    prep: async (page) => {
      const sec = await page.$("section[aria-label='More apps'] .cat-grid");
      if (!sec) return false;
      await page.evaluate(() => {
        document.querySelector("section[aria-label='More apps']")?.scrollIntoView({ block: "start" });
      });
      return true;
    },
    noteIfOld: "old code: Apps screen without More apps catalog",
  });

  // --- Screen 3b: apps-pagination (bottom of More apps grid + pagination control) ---
  await takePair("apps-pagination", "/settings/apps", {
    prep: async (page) => {
      const pager = await page.$('nav[aria-label="More apps pages"]');
      if (!pager) return false;
      await page.evaluate(() => {
        document.querySelector('nav[aria-label="More apps pages"]')?.scrollIntoView({ block: "end" });
      });
      return true;
    },
    noteIfOld: "old code: Apps screen without catalog pagination",
  });

  // --- Screen 4: apps-search ("crm" typed with results) ---
  await takePair("apps-search", "/settings/apps", {
    prep: async (page) => {
      const input = await page.$('input[aria-label="Search more apps"]');
      if (!input) return false;
      await page.evaluate(() => {
        document.querySelector("section[aria-label='More apps']")?.scrollIntoView({ block: "start" });
      });
      await input.type("crm");
      await waitFor(
        async () =>
          page.evaluate(() => {
            const titles = [...document.querySelectorAll(".cat-card-title")].map((x) => x.textContent ?? "");
            return titles.some((x) => /Salesforce/i.test(x)) && !titles.some((x) => /Hacker News/i.test(x));
          }),
        "crm search results",
        6000,
      );
      return true;
    },
    noteIfOld: "old code: Apps screen without catalog search",
  });

  // --- Screen 5: apps-detail (app detail panel before connecting: Salesforce) ---
  await takePair("apps-detail", "/settings/apps", {
    prep: async (page) => {
      const sec = await page.$("section[aria-label='More apps']");
      if (!sec) return false;
      let [btn] = await page.$$("xpath/.//section[@aria-label='More apps']//button[contains(., 'Salesforce')]");
      if (!btn) {
        const input = await page.$('input[aria-label="Search more apps"]');
        if (input) {
          await input.type("salesforce");
          await waitFor(
            async () => (await page.$$("xpath/.//section[@aria-label='More apps']//button[contains(., 'Salesforce')]")).length > 0,
            "Salesforce search result",
            8000,
          );
          [btn] = await page.$$("xpath/.//section[@aria-label='More apps']//button[contains(., 'Salesforce')]");
        }
      }
      if (!btn) return false;
      await btn.click();
      await page.waitForSelector(".cat-panel", { timeout: 5000 });
      await waitFor(
        async () => page.evaluate(() => /Sign in on Salesforce/i.test(document.querySelector(".cat-panel")?.textContent ?? "")),
        "Salesforce detail loaded",
        8000,
      );
      return true;
    },
    noteIfOld: "old code: Apps screen without catalog detail panel",
  });

  // --- Screen 6: apps-connected (connected app detail panel with tool list, Read/Write, Ask) ---
  await takePair("apps-connected", "/settings/apps", {
    prep: async (page) => {
      const [btn] = await page.$$("xpath/.//div[contains(@class,'appcard') and contains(., 'Pipedrive')]//button[normalize-space(.)='Manage']");
      if (!btn) return false;
      await btn.click();
      await page.waitForSelector(".cat-panel .cat-tools-list", { timeout: 5000 });
      await page.evaluate(() => {
        const body = document.querySelector(".cat-panel-b");
        const tools = document.querySelector(".cat-tools-head");
        if (body && tools) {
          body.scrollTop = Math.max(0, (tools as HTMLElement).offsetTop - 90);
        }
      });
      return true;
    },
    noteIfOld: "old code: Apps screen without connected catalog detail panel",
  });

  // --- Screen 7: settings-catalog-key (Settings > App catalog key + call counters) ---
  await takePair("settings-catalog-key", hasCatalog ? "/settings/catalog" : "/settings/apps", {
    prep: async (page) => {
      const card = await page.$(".cat-stats-grid");
      return !!card;
    },
    noteIfOld: "old code: Settings Apps screen (no catalog key page)",
  });

  // --- Screen 8: chat-catalog-approval (chat with catalog read result + write tool approval card with Stop asking) ---
  await takePair("chat-catalog-approval", `/chats/${sales.id}`, {
    prep: async (page) => {
      await page.evaluate(() => {
        const th = document.querySelector(".thread");
        if (th) th.scrollTop = th.scrollHeight;
      });
      return chatApprovalReady;
    },
    noteIfOld: "old code: Sales pipeline chat without catalog approval card",
  });

  // --- Screen 9: agent-approvals (agent profile Approvals set to Work on its own + guard rails) ---
  await takePair("agent-approvals", `/agents/${juno.id}`, {
    prep: async (page) => {
      const card = await page.$('.approvals-card');
      if (!card) return false;
      await page.evaluate(() => {
        document.querySelector(".approvals-card")?.scrollIntoView({ block: "center" });
      });
      return true;
    },
    noteIfOld: "old code: Agent profile without Approvals section",
  });

  // --- Screen 10: agent-approvals-confirm (Work on its own confirmation modal on Pip's profile) ---
  await takePair("agent-approvals-confirm", `/agents/${pip.id}`, {
    prep: async (page) => {
      const [btn] = await page.$$("xpath/.//button[@role='radio' and contains(., 'Work on its own')]");
      if (!btn) return false;
      await btn.click();
      await page.waitForSelector(".modal", { timeout: 5000 });
      return true;
    },
    noteIfOld: "old code: Agent profile without Work on its own confirmation",
  });

  // --- Screen 11: settings-always-ask (Settings > Approvals workspace switch & always-ask preset list) ---
  await takePair("settings-always-ask", hasCatalog ? "/settings/approvals" : "/settings/log", {
    prep: async (page) => {
      const list = await page.$(".always-ask-list");
      return !!list;
    },
    noteIfOld: "old code: Settings Tool log (no Approvals settings screen)",
  });

  // --- Screen 12: chat-auto-note (chat where Juno works on its own and posted a one-line auto_action note) ---
  await takePair("chat-auto-note", `/chats/${launch.id}`, {
    prep: async (page) => {
      const note = await page.$(".auto-note");
      if (!note) return false;
      await page.evaluate(() => {
        const th = document.querySelector(".thread");
        if (th) th.scrollTop = th.scrollHeight;
      });
      return true;
    },
    noteIfOld: "old code: Launch chat without auto-action note",
  });

  // --- Screen 13: composer-plus (chat with "+" menu open showing Attach a file and Mention someone) ---
  await takePair("composer-plus", `/chats/${launch.id}`, {
    prep: async (page) => {
      const plus = await page.$('button[aria-label="Add to message"]');
      if (!plus) return false;
      const ta = await page.$('textarea[aria-label="Message"]');
      if (ta) await ta.type("Sharing the Q2 deck");
      await plus.click();
      await page.waitForSelector('[role="menu"][aria-label="Add to message"]', { timeout: 5000 });
      return true;
    },
    noteIfOld: "old code: Chat composer without + menu",
  });

  // ---------------------------------------------------------------- Managed hosted catalog screens
  // Spin up a second demo workspace configured in managed mode; on older commits that lack managed mode,
  // each screen cleanly falls back to the nearest existing screen without throwing.
  const MANAGED_TOKEN = "cctok_demo_shots_managed_only";
  let fakeManaged: Awaited<ReturnType<typeof startDemoManagedGateway>> | null = null;
  let mh: Harness | null = null;
  let mc: Client | null = null;
  let hasManaged = false;
  let mSalesId = "";
  let mCookieVal = "";

  try {
    fakeManaged = await startDemoManagedGateway(MANAGED_TOKEN, USE_REAL_CATALOG ? REAL_KEY : "");
    mh = await startApp({
      approvalTtlMs: 10 * 60_000,
      composioManagedUrl: fakeManaged.gatewayUrl,
      composioManagedToken: MANAGED_TOKEN,
      ...(USE_REAL_CATALOG ? {} : { composioLogoHost: fakeManaged.logoHost }),
      composioRetryBaseMs: 10,
    } as any);
    mh.app.triggers.stop();
    mc = new Client(mh.url);
    await mc.post("/api/setup", { workspace: "Lumen", name: "Maya", email: "maya@lumen.test", password: "screenshots only" });
    await mc.post("/api/login", { email: "maya@lumen.test", password: "screenshots only" });
    await mc.patch("/api/me", { tz: "Europe/Dublin" });
    setHosting(mh.app, { consoleUrl: fakeManaged.consoleUrl, instanceId: "inst_lumen_demo", secret: "demo_host_secret" });

    const probe = await mc.get("/api/catalog/status");
    hasManaged = probe.status === 200 && probe.json?.managed === true;

    if (hasManaged) {
      await waitFor(async () => (await mc!.get("/api/catalog/status")).json.appCount >= 50, "managed catalog sync", 15_000);
      mCookieVal = mc.cookie.split("=")[1];

      const mAgent = async (name: string, roleTitle: string, style: string, colour: string) =>
        (await mc!.post("/api/agents", { name, handle: name.toLowerCase(), roleTitle, style, colour, engine: "mock", sandbox: "local", autonomy: "act" })).json.agent;
      const mWren = await mAgent("Wren", "Writer", "curly", "butter");
      const mMilo = await mAgent("Milo", "Engineer", "spring", "sky");
      const mPip = await mAgent("Pip", "Research", "twin", "mint");
      const mJuno = await mAgent("Juno", "Planner", "classic", "coral");
      await mc.patch(`/api/agents/${mJuno.id}`, { autonomy: "auto" }).catch(() => {});

      const mLaunch = (await mc.post("/api/chats", { name: "Launch", users: [], agents: [mWren.id, mMilo.id, mPip.id, mJuno.id] })).json.chat;
      const mSales = (await mc.post("/api/chats", { name: "Sales pipeline", users: [], agents: [mPip.id, mJuno.id] })).json.chat;
      mSalesId = mSales.id;
      const mMe = (await mc.get("/api/me")).json.user;

      const mGh = (await mc.post("/api/connections", { app: "github", name: "GitHub", secret: "demo", repos: ["lumen/app"], identity: "agent" })).json.connection;
      await mc.put(`/api/connections/${mGh.id}/grants`, { grants: [{ type: "workspace" }] });

      // Seed connected Pipedrive in managed workspace
      const pCid = id("conn_");
      const normTools = PIPEDRIVE_TOOLS.map((tool) => ({
        slug: tool.slug,
        toolName: tool.slug.toLowerCase(),
        name: tool.name,
        description: tool.description,
        category: tool.tags.includes("readOnlyHint") ? "read" : "write",
        important: tool.tags.includes("important"),
        inputSchema: tool.input_parameters,
        tags: tool.tags,
      }));
      mh.app.db
        .prepare("INSERT INTO connections(id, app, name, identity, owner_user_id, secret_id, config, status, created_at) VALUES(?,?,?,?,?,?,?,?,?)")
        .run(
          pCid,
          "composio",
          "Pipedrive",
          "agent",
          "",
          "",
          JSON.stringify({
            slug: "pipedrive",
            appName: "Pipedrive",
            connectedAccountId: "ca_demo_pipedrive",
            composioUserId: "ccws_demo",
            accountLabel: "sales@lumen.co",
            noAuth: false,
            authScheme: "OAUTH2",
            tools: normTools,
            enabledTools: ["pipedrive_list_deals", "pipedrive_get_deal", "pipedrive_create_deal", "pipedrive_add_note"],
            toolsFetchedAt: Date.now(),
          }),
          "ok",
          Date.now(),
        );
      await mc.put(`/api/connections/${pCid}/grants`, { grants: [{ type: "chat", id: mSales.id }] });

      // Seed realistic monthly/daily calls (today 42 -> €0.42, month 618 -> €6.18)
      const todayStr = new Date().toISOString().slice(0, 10);
      const monthPrefix = todayStr.slice(0, 7);
      const earlierDay = todayStr.endsWith("-01") ? todayStr : `${monthPrefix}-01`;
      mh.app.db.prepare("INSERT OR REPLACE INTO catalog_calls(day, count) VALUES(?, ?)").run(todayStr, 42);
      if (earlierDay !== todayStr) {
        mh.app.db.prepare("INSERT OR REPLACE INTO catalog_calls(day, count) VALUES(?, ?)").run(earlierDay, 576);
      }

      // Seed Sales pipeline chat showing: auto_action note with 1 cent mark, approval card with 1 cent mark,
      // and an out-of-credits tool failure with the owner notice + Top up button
      const mDay = new Date();
      mDay.setHours(10, 15, 0, 0);
      let mt = mDay.getTime();
      const mSay = (chatId: string, authorType: "user" | "agent", authorId: string, body: string, gapMin = 2) => {
        mt += gapMin * 60_000;
        mh!.app.db
          .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?, 'text', ?, '{}', ?)")
          .run(id("m_"), chatId, authorType, authorId, body, mt);
      };
      mSay(mLaunch.id, "user", mMe.id, "Let's wrap up the Q2 customer updates.", 0);
      mSay(mSales.id, "user", mMe.id, "@juno add the Q2 call summary to Northstar, and @pip open a Beacon Labs deal for 14,500 EUR.", 0);
      mt += 60_000;
      mh.app.db
        .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?,?,?,?,?)")
        .run(
          id("m_"),
          mSales.id,
          "system",
          "",
          "auto_action",
          "Juno ran pipedrive_add_note without asking",
          JSON.stringify({
            agentId: mJuno.id,
            agentName: mJuno.name,
            tool: "pipedrive_add_note",
            args: { dealId: "401", content: "Q2 pricing call completed. Legal review next Tuesday." },
            identity: "Pipedrive (agent identity)",
            resource: "Pipedrive",
            status: "ok",
            result: "Added note to deal #401.",
          }),
          mt,
        );
      mt += 60_000;
      const mAp = mh.app.svc.createApproval({
        agentId: mPip.id,
        chatId: mSales.id,
        source: "gateway",
        title: "Pip wants to use pipedrive_create_deal",
        detail: {
          tool: "pipedrive_create_deal",
          args: { title: "Beacon Labs annual plan", value: 14500, currency: "EUR", stage: "Proposal" },
          identity: "Pipedrive (agent identity)",
          resource: "Pipedrive",
          category: "write",
          requester: { type: "user", id: mMe.id },
        },
        options: [
          { id: "allow_once", label: "Approve once" },
          { id: "allow_always", label: "Always in this chat" },
          { id: "deny", label: "Deny" },
        ],
        ttlMs: 10 * 60_000,
      });
      mh.app.db.prepare("UPDATE approvals SET created_at = ? WHERE id = ?").run(mt, mAp.id);
      mh.app.db
        .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?,?,?,?,?)")
        .run(
          id("m_"),
          mSales.id,
          "system",
          "",
          "approval",
          mAp.title,
          JSON.stringify({ approvalId: mAp.id }),
          mt,
        );

      mSay(mSales.id, "user", mMe.id, "@pip also pull the latest open deals list from Pipedrive.", 2);
      mSay(
        mSales.id,
        "agent",
        mPip.id,
        "The workspace is out of AI credits, so I could not run `pipedrive_list_deals`. An owner can top up in Settings, Credits.",
        1,
      );
      mt += 10_000;
      mh.app.db
        .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?,?,?,?,?)")
        .run(
          id("m_"),
          mSales.id,
          "system",
          "",
          "system",
          "This workspace is out of AI credits. Agents cannot run catalog tools until credits are topped up.",
          JSON.stringify({ reason: "out_of_credits", ownerOnly: true, tool: "pipedrive_list_deals" }),
          mt,
        );
      await mc.post(`/api/chats/${mSales.id}/read`).catch(() => {});
    }
  } catch {
    hasManaged = false;
  }

  const takeManagedPair = async (
    screenName: string,
    managedPath: string,
    fallbackPath: string,
    opts: {
      prepManaged?: (page: Page, isPhone: boolean) => Promise<boolean>;
      prepFallback?: (page: Page, isPhone: boolean) => Promise<boolean>;
      noteIfOld: string;
    },
  ) => {
    const useManaged = hasManaged && !!mh && !!mCookieVal;
    const targetUrl = useManaged ? mh!.url : h.url;
    const targetCookie = useManaged ? mCookieVal : cookieVal;
    const targetPath = useManaged ? managedPath : fallbackPath;
    for (const [suffix, vp, isPhone] of [
      ["", DESKTOP_VP, false],
      [".phone", PHONE_VP, true],
    ] as const) {
      const page = await browser!.newPage();
      try {
        await page.setViewport(vp);
        await page.setCookie({ name: "cc_session", value: targetCookie, url: targetUrl });
        await page.goto(targetUrl + targetPath, { waitUntil: "networkidle0" });
        await page.waitForSelector(".app-root", { timeout: 10_000 });
        await settle(page);
        let ranNew = false;
        const prepFn = useManaged ? opts.prepManaged : opts.prepFallback;
        if (prepFn) {
          try {
            const ok = await prepFn(page, isPhone);
            ranNew = useManaged && ok;
          } catch {
            ranNew = false;
          }
        }
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await page.mouse.move(0, 0).catch(() => {});
        await settle(page);
        const outPath = join(OUT, `${screenName}${suffix}.png`);
        await page.screenshot({ path: outPath });
        console.log(`${screenName}${suffix}.png: ${ranNew ? "new-feature steps ran" : opts.noteIfOld}`);
      } finally {
        await page.close();
      }
    }
  };

  // --- Screen 14: apps-managed (More apps in managed mode with price line and no key panel) ---
  await takeManagedPair("apps-managed", "/settings/apps", "/settings/apps", {
    prepManaged: async (page) => {
      const line = await page.waitForSelector(".cat-price-line", { timeout: 6000 });
      await page.waitForSelector("section[aria-label='More apps'] .cat-grid .cat-card", { timeout: 8000 });
      if (!line) return false;
      await page.evaluate(() => {
        document.querySelector("section[aria-label='More apps']")?.scrollIntoView({ block: "start" });
      });
      return true;
    },
    prepFallback: async (page) => {
      await page.evaluate(() => {
        document.querySelector("section[aria-label='More apps']")?.scrollIntoView({ block: "start" });
      });
      return false;
    },
    noteIfOld: "old code: More apps in own-key mode (no managed price line)",
  });

  // --- Screen 15: apps-managed-detail (app detail panel with price next to Connect) ---
  await takeManagedPair("apps-managed-detail", "/settings/apps", "/settings/apps", {
    prepManaged: async (page) => {
      let [btn] = await page.$$("xpath/.//section[@aria-label='More apps']//button[contains(., 'Salesforce')]");
      if (!btn) {
        const input = await page.$('input[aria-label="Search more apps"]');
        if (input) {
          await input.type("salesforce");
          await waitFor(
            async () => (await page.$$("xpath/.//section[@aria-label='More apps']//button[contains(., 'Salesforce')]")).length > 0,
            "Salesforce managed search result",
            8000,
          );
          [btn] = await page.$$("xpath/.//section[@aria-label='More apps']//button[contains(., 'Salesforce')]");
        }
      }
      if (!btn) return false;
      await btn.click();
      await page.waitForSelector(".cat-panel .cat-panel-price", { timeout: 5000 });
      await waitFor(
        async () => page.evaluate(() => /Sign in on Salesforce/i.test(document.querySelector(".cat-panel")?.textContent ?? "")),
        "Salesforce managed detail",
        8000,
      );
      return true;
    },
    prepFallback: async (page) => {
      let [btn] = await page.$$("xpath/.//section[@aria-label='More apps']//button[contains(., 'Salesforce')]");
      if (!btn) {
        const input = await page.$('input[aria-label="Search more apps"]');
        if (input) {
          await input.type("salesforce");
          await waitFor(
            async () => (await page.$$("xpath/.//section[@aria-label='More apps']//button[contains(., 'Salesforce')]")).length > 0,
            "Salesforce fallback search result",
            8000,
          ).catch(() => {});
          [btn] = await page.$$("xpath/.//section[@aria-label='More apps']//button[contains(., 'Salesforce')]");
        }
      }
      if (btn) {
        await btn.click();
        await page.waitForSelector(".cat-panel", { timeout: 5000 }).catch(() => {});
      }
      return false;
    },
    noteIfOld: "old code: app detail panel without managed price",
  });

  // --- Screen 16: settings-catalog-managed (Settings > App catalog in managed mode) ---
  await takeManagedPair("settings-catalog-managed", "/settings/catalog", hasCatalog ? "/settings/catalog" : "/settings/apps", {
    prepManaged: async (page) => {
      await waitFor(
        async () => page.evaluate(() => /Managed by CircleChat hosting/.test(document.body.innerText)),
        "managed settings screen",
        6000,
      );
      return true;
    },
    noteIfOld: "old code: Settings App catalog with own-key form",
  });

  // Flip managed workspace to out-of-credits for screens 17 & 18
  if (hasManaged && fakeManaged && mh) {
    fakeManaged.setOutOfCredits(true);
    try {
      (mh.app.composio as any).setOutOfCredits?.(true);
    } catch {}
  }

  // --- Screen 17: apps-out-of-credits (calm out-of-credits banner while catalog stays browsable) ---
  await takeManagedPair("apps-out-of-credits", "/settings/apps", "/settings/apps", {
    prepManaged: async (page) => {
      const banner = await page.waitForSelector(".cat-credits-banner", { timeout: 6000 });
      await page.waitForSelector("section[aria-label='More apps'] .cat-grid .cat-card", { timeout: 8000 });
      if (!banner) return false;
      await page.evaluate(() => {
        document.querySelector("section[aria-label='More apps']")?.scrollIntoView({ block: "start" });
      });
      return true;
    },
    prepFallback: async (page) => {
      await page.evaluate(() => {
        document.querySelector("section[aria-label='More apps']")?.scrollIntoView({ block: "start" });
      });
      return false;
    },
    noteIfOld: "old code: Apps screen without out-of-credits banner",
  });

  // --- Screen 18: chat-catalog-credits (approval card with no cost mark + out-of-credits reply & owner notice) ---
  await takeManagedPair("chat-catalog-credits", `/chats/${mSalesId}`, `/chats/${sales.id}`, {
    prepManaged: async (page, isPhone) => {
      const card = await page.waitForSelector(".card", { timeout: 6000 });
      const creditNote = await page.waitForSelector(".credit-chat-note", { timeout: 6000 });
      if (!card || !creditNote) return false;
      if (isPhone) {
        // Hide the duplicate global credit toast so the inline chat credit notice is unobstructed
        const hideBtn = await page.$('.credit-note button[aria-label="Hide"]');
        if (hideBtn) await hideBtn.click();
      }
      await page.evaluate(() => {
        const th = document.querySelector(".thread");
        if (th) th.scrollTop = th.scrollHeight;
      });
      return true;
    },
    prepFallback: async (page) => {
      await page.evaluate(() => {
        const th = document.querySelector(".thread");
        if (th) th.scrollTop = th.scrollHeight;
      });
      return false;
    },
    noteIfOld: "old code: chat approval without out-of-credits notice",
  });

  // Clean up managed harness before exiting try block
  if (mh) {
    try {
      if (mc) {
        const pending = (await mc.get("/api/approvals?state=pending")).json?.approvals ?? [];
        for (const ap of pending) {
          await mc.post(`/api/approvals/${ap.id}/decide`, { decision: "deny", reason: "done" }).catch(() => {});
        }
      }
    } catch {}
    await mh.close();
  }
  if (fakeManaged) await fakeManaged.close();
} finally {
  if (browser) await browser.close();
  // Resolve any pending approvals cleanly before closing the DB so waiting agent turns exit cleanly
  try {
    if (c) {
      const pending = (await c.get("/api/approvals?state=pending")).json?.approvals ?? [];
      for (const ap of pending) {
        await c.post(`/api/approvals/${ap.id}/decide`, { decision: "deny", reason: "done" }).catch(() => {});
      }
    }
  } catch {}
  await h.close();
  if (fake) await fake.close();
}
process.exit(0);
