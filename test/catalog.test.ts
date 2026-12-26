// SPDX-License-Identifier: AGPL-3.0-only
// Integration tests for the Composio app catalog: key vault, caching, search, logo proxy,
// Connect Link state/replay, no-auth & API-key flows, 80-tool cap, app_tool_search/run,
// policies/approvals, 60 KB truncation + untrusted wrapping, error mapping, disconnect and roles.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { startApp, setupOwner, Client, mockAgent, agentReply, waitFor } from "./helpers.ts";
import {
  BUILTIN_CATALOG_SLUGS,
  builtinsForCatalogSlug,
  classifyCatalogTool,
  validateArgsAgainstSchema,
  formatCatalogResult,
  formatCategoryLabel,
  isHiddenCatalogApp,
  validateManagedCatalogUrl,
  MAX_TOOL_RESULT_BYTES,
} from "../server/src/composio.ts";
import { APP_CATALOG } from "../server/src/apps.ts";

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xff, 0xff, 0x3f,
  0x00, 0x05, 0xfe, 0x02, 0xfe, 0xdc, 0xcc, 0x59, 0xe7, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
]);

interface FakeToolkit {
  slug: string;
  name: string;
  description: string;
  categories: string[];
  logo: string;
  auth_schemes: string[];
  composio_managed_auth_schemes: string[];
  no_auth: boolean;
  is_deprecated?: boolean;
  auth_config_details?: any[];
  tools: {
    slug: string;
    name: string;
    description: string;
    tags: string[];
    input_parameters: any;
  }[];
}

async function startFakeComposio(
  validKey: string,
  extraEvilServerUrl?: string,
  modeOpts: { managedToken?: string; pricePerCallEur?: number; metaFail?: boolean; catalogUnavailableMsg?: string } = {},
) {
  const calls: { method: string; url: string; headers: any; body: any }[] = [];
  const connectedAccounts = new Map<string, any>();
  const authConfigs = new Map<string, any>();
  let nextCa = 1;
  let nextAc = 1;
  let nextExecId = 1;
  let rateLimitOnce = false;
  let always429 = false;
  let nextExecError: { status: number; body: any } | null = null;
  let execResultOverride: ((toolSlug: string, args: any) => any) | null = null;
  let toolkitListCount = 0;
  const isManaged = !!modeOpts.managedToken;
  const apiPrefix = isManaged ? "/apps/v1" : "/api/v3.1";
  let pricePerCallEur = modeOpts.pricePerCallEur ?? 0.01;
  let metaFail = !!modeOpts.metaFail;
  let catalogUnavailableMsg = modeOpts.catalogUnavailableMsg ?? "";
  let outOfCredits = false;
  let ownership404 = false;
  let metaFetchCount = 0;

  let baseUrl = "";
  const buildToolkits = (): FakeToolkit[] => {
    const list: FakeToolkit[] = [
      // Built-in duplicates (should be hidden in browse/partial search, reachable on exact search with hint)
      {
        slug: "gmail",
        name: "Gmail",
        description: "Google email service",
        categories: ["email"],
        logo: `${baseUrl}/logos/gmail`,
        auth_schemes: ["OAUTH2"],
        composio_managed_auth_schemes: ["OAUTH2"],
        no_auth: false,
        tools: [],
      },
      {
        slug: "outlook",
        name: "Outlook",
        description: "Microsoft email and calendar",
        categories: ["email"],
        logo: `${baseUrl}/logos/pipedrive`,
        auth_schemes: ["OAUTH2"],
        composio_managed_auth_schemes: ["OAUTH2"],
        no_auth: false,
        tools: [],
      },
      {
        slug: "slackbot",
        name: "Slackbot",
        description: "Slack workspace bot",
        categories: ["communication"],
        logo: `${baseUrl}/logos/pipedrive`,
        auth_schemes: ["OAUTH2"],
        composio_managed_auth_schemes: ["OAUTH2"],
        no_auth: false,
        tools: [],
      },
      {
        slug: "composio",
        name: "Composio",
        description: "Internal meta router",
        categories: ["developer"],
        logo: `${baseUrl}/logos/pipedrive`,
        auth_schemes: ["NO_AUTH"],
        composio_managed_auth_schemes: [],
        no_auth: true,
        tools: [],
      },
      // Deprecated entry (should be hidden)
      {
        slug: "old_crm",
        name: "Old CRM",
        description: "Legacy deprecated CRM",
        categories: ["crm"],
        logo: `${baseUrl}/logos/old_crm`,
        auth_schemes: ["OAUTH2"],
        composio_managed_auth_schemes: ["OAUTH2"],
        no_auth: false,
        is_deprecated: true,
        tools: [],
      },
      // Managed OAuth CRM toolkit
      {
        slug: "pipedrive",
        name: "Pipedrive",
        description: "Sales CRM pipeline and deals",
        categories: ["crm", "sales"],
        logo: `${baseUrl}/logos/pipedrive`,
        auth_schemes: ["OAUTH2"],
        composio_managed_auth_schemes: ["OAUTH2"],
        no_auth: false,
        tools: [
          {
            slug: "PIPEDRIVE_LIST_DEALS",
            name: "List deals",
            description: "List active deals in Pipedrive",
            tags: ["important", "readOnlyHint"],
            input_parameters: { type: "object", properties: { limit: { type: "number" } } },
          },
          {
            slug: "PIPEDRIVE_CREATE_DEAL",
            name: "Create deal",
            description: "Create a new deal in Pipedrive",
            tags: ["important", "createHint"],
            input_parameters: { type: "object", required: ["title"], properties: { title: { type: "string" }, value: { type: "number" } } },
          },
          {
            slug: "PIPEDRIVE_MERGE_CONTACTS",
            name: "Merge contacts",
            description: "Merge duplicate CRM contacts together",
            tags: ["updateHint"],
            input_parameters: { type: "object", required: ["primaryId", "secondaryId"], properties: { primaryId: { type: "string" }, secondaryId: { type: "string" } } },
          },
          {
            slug: "PIPEDRIVE_GET_NOTES",
            name: "Get deal notes",
            description: "Fetch notes attached to a Pipedrive deal",
            tags: ["readOnlyHint"],
            input_parameters: { type: "object", required: ["dealId"], properties: { dealId: { type: "string" } } },
          },
        ],
      },
      // No-auth public data toolkit
      {
        slug: "hackernews",
        name: "Hacker News",
        description: "Read top stories and items from Hacker News",
        categories: ["news", "developer tools"],
        logo: `${baseUrl}/logos/hackernews`,
        auth_schemes: ["NO_AUTH"],
        composio_managed_auth_schemes: [],
        no_auth: true,
        tools: [
          {
            slug: "HACKERNEWS_GET_BEST_STORIES",
            name: "Get best stories",
            description: "Fetch IDs of top Hacker News stories",
            tags: ["important", "readOnlyHint"],
            input_parameters: { type: "object", properties: { limit: { type: "number" } } },
          },
          {
            slug: "HACKERNEWS_GET_ITEM",
            name: "Get item",
            description: "Fetch a Hacker News story or comment by ID",
            tags: ["important", "readOnlyHint"],
            input_parameters: { type: "object", required: ["item_id"], properties: { item_id: { type: "number" } } },
          },
        ],
      },
      // API-key toolkit
      {
        slug: "tavily",
        name: "Tavily",
        description: "Web search API for AI agents",
        categories: ["ai", "search"],
        logo: `${baseUrl}/logos/tavily`,
        auth_schemes: ["API_KEY"],
        composio_managed_auth_schemes: [],
        no_auth: false,
        auth_config_details: [
          {
            name: "tavily_key",
            mode: "API_KEY",
            fields: {
              connected_account_initiation: {
                required: [
                  { name: "api_key", displayName: "Tavily API key", type: "string", description: "Starts with tvly-", required: true, is_secret: true, user_visible: true },
                ],
                optional: [],
              },
            },
          },
        ],
        tools: [
          {
            slug: "TAVILY_SEARCH",
            name: "Web search",
            description: "Search the web with Tavily",
            tags: ["important", "readOnlyHint"],
            input_parameters: { type: "object", required: ["query"], properties: { query: { type: "string" } } },
          },
        ],
      },
      // Big toolkit with 90 tools to test 80-tool cap
      {
        slug: "megacrm",
        name: "MegaCRM",
        description: "Enterprise CRM with many actions",
        categories: ["crm"],
        logo: `${baseUrl}/logos/megacrm`,
        auth_schemes: ["NO_AUTH"],
        composio_managed_auth_schemes: [],
        no_auth: true,
        tools: Array.from({ length: 90 }, (_, i) => ({
          slug: `MEGACRM_READ_ITEM_${String(i + 1).padStart(2, "0")}`,
          name: `Read item ${i + 1}`,
          description: i === 85 ? "Special quarterly forecast report lookup" : `Read MegaCRM record ${i + 1}`,
          tags: i < 20 ? ["important", "readOnlyHint"] : ["readOnlyHint"],
          input_parameters: { type: "object", properties: { id: { type: "string" } } },
        })),
      },
      // Logo proxy edge-case apps
      {
        slug: "evil_logo",
        name: "Evil Logo App",
        description: "Points logo at disallowed host",
        categories: ["tools"],
        logo: extraEvilServerUrl ? `${extraEvilServerUrl}/logo.png` : "https://evil.example.invalid/logo.png",
        auth_schemes: ["NO_AUTH"],
        composio_managed_auth_schemes: [],
        no_auth: true,
        tools: [],
      },
      {
        slug: "huge_logo",
        name: "Huge Logo App",
        description: "Logo exceeds 200 KB cap",
        categories: ["tools"],
        logo: `${baseUrl}/logos/huge`,
        auth_schemes: ["NO_AUTH"],
        composio_managed_auth_schemes: [],
        no_auth: true,
        tools: [],
      },
      {
        slug: "html_logo",
        name: "HTML Logo App",
        description: "Returns HTML instead of image",
        categories: ["tools"],
        logo: `${baseUrl}/logos/html`,
        auth_schemes: ["NO_AUTH"],
        composio_managed_auth_schemes: [],
        no_auth: true,
        tools: [],
      },
      {
        slug: "xss_svg_logo",
        name: "XSS SVG App",
        description: "Returns SVG with script tag",
        categories: ["tools"],
        logo: `${baseUrl}/logos/xss_svg`,
        auth_schemes: ["NO_AUTH"],
        composio_managed_auth_schemes: [],
        no_auth: true,
        tools: [],
      },
      {
        slug: "no_logo",
        name: "No Logo App",
        description: "Has no logo URL",
        categories: ["tools"],
        logo: "",
        auth_schemes: ["NO_AUTH"],
        composio_managed_auth_schemes: [],
        no_auth: true,
        tools: [],
      },
    ];
    // Add 45 extra apps across pages so paging (40 per search page, multi-page sync) is tested
    for (let i = 1; i <= 45; i++) {
      list.push({
        slug: `extra_app_${i}`,
        name: `Extra App ${i}`,
        description: `Workflow helper app number ${i}`,
        categories: [i % 2 === 0 ? "analytics" : "productivity"],
        logo: `${baseUrl}/logos/extra_app_${i}`,
        auth_schemes: ["OAUTH2"],
        composio_managed_auth_schemes: ["OAUTH2"],
        no_auth: false,
        tools: [],
      });
    }
    return list;
  };

  let toolkits: FakeToolkit[] = [];

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: any = raw;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {}
      const urlObj = new URL(req.url!, "http://127.0.0.1");
      const p = urlObj.pathname;

      // Logo routes (no API key required)
      if (p.startsWith("/logos/")) {
        const slug = p.slice("/logos/".length);
        if (slug === "huge") {
          const big = Buffer.concat([VALID_PNG, Buffer.alloc(210 * 1024, 0x00)]);
          res.writeHead(200, { "content-type": "image/png", "content-length": String(big.byteLength) }).end(big);
          return;
        }
        if (slug === "html") {
          res.writeHead(200, { "content-type": "text/html" }).end("<html><body>not an image</body></html>");
          return;
        }
        if (slug === "xss_svg") {
          res.writeHead(200, { "content-type": "image/svg+xml" }).end('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
          return;
        }
        res.writeHead(200, { "content-type": "image/png" }).end(VALID_PNG);
        return;
      }

      calls.push({ method: req.method!, url: req.url!, headers: req.headers, body });

      // Auth check: managed mode uses Authorization: Bearer (and must never receive x-api-key)
      if (isManaged) {
        if (req.headers["x-api-key"] !== undefined) {
          res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "x-api-key must not be sent in managed mode" } }));
          return;
        }
        if (req.headers["authorization"] !== `Bearer ${modeOpts.managedToken}`) {
          res
            .writeHead(401, { "content-type": "application/json", "x-request-id": "req_unauth" })
            .end(JSON.stringify({ error: { message: `Invalid token ${req.headers["authorization"] ?? ""}` } }));
          return;
        }
      } else if (req.headers["x-api-key"] !== validKey) {
        res
          .writeHead(401, { "content-type": "application/json", "x-request-id": "req_unauth" })
          .end(JSON.stringify({ error: { message: "Invalid API key", slug: "Auth_InvalidApiKey", status: 401 } }));
        return;
      }

      if (catalogUnavailableMsg) {
        res
          .writeHead(403, { "content-type": "application/json", "x-request-id": "req_403" })
          .end(JSON.stringify({ error: { code: "catalog_unavailable", message: catalogUnavailableMsg } }));
        return;
      }

      // Managed gateway metadata endpoint
      if (isManaged && req.method === "GET" && p === `${apiPrefix}/_meta`) {
        metaFetchCount++;
        if (metaFail) {
          res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Meta temporarily unavailable" } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ pricePerCallEur, managed: true }));
        return;
      }

      if (always429 || rateLimitOnce) {
        rateLimitOnce = false;
        res
          .writeHead(429, { "content-type": "application/json", "retry-after": "1", "x-request-id": "req_429" })
          .end(JSON.stringify({ message: "Rate limit exceeded" }));
        return;
      }

      // Normalize prefix so both /api/v3.1/* and /apps/v1/* share the exact same Composio paths
      const rel = p.startsWith(apiPrefix) ? p.slice(apiPrefix.length) : p;

      // GET /toolkits (paged at 25 per page to force multi-page sync!)
      if (req.method === "GET" && rel === "/toolkits") {
        toolkitListCount++;
        const limit = Math.min(25, Math.max(1, Number(urlObj.searchParams.get("limit")) || 25));
        const offset = Number(urlObj.searchParams.get("cursor") || 0);
        const includeDep = urlObj.searchParams.get("include_deprecated") === "true";
        const pool = includeDep ? toolkits : toolkits.filter((t) => !t.is_deprecated);
        const slice = pool.slice(offset, offset + limit).map((t) => ({
          slug: t.slug,
          name: t.name,
          auth_schemes: t.auth_schemes,
          composio_managed_auth_schemes: t.composio_managed_auth_schemes,
          no_auth: t.no_auth,
          is_deprecated: !!t.is_deprecated,
          meta: {
            description: t.description,
            logo: t.logo,
            tools_count: t.tools.length,
            triggers_count: 0,
            categories: t.categories.map((c) => ({ id: c, name: c })),
          },
        }));
        const next_cursor = offset + limit < pool.length ? String(offset + limit) : null;
        res
          .writeHead(200, { "content-type": "application/json", "x-request-id": "req_tk" })
          .end(JSON.stringify({ project_name: "Lumen Composio", items: slice, total_items: pool.length, next_cursor }));
        return;
      }

      // GET /toolkits/:slug
      if (req.method === "GET" && rel.startsWith("/toolkits/")) {
        const slug = decodeURIComponent(rel.slice("/toolkits/".length));
        const tk = toolkits.find((t) => t.slug === slug);
        if (!tk) {
          res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Toolkit not found" } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            slug: tk.slug,
            name: tk.name,
            auth_schemes: tk.auth_schemes,
            composio_managed_auth_schemes: tk.composio_managed_auth_schemes,
            no_auth: tk.no_auth,
            auth_config_details: tk.auth_config_details ?? [],
            meta: { description: tk.description, logo: tk.logo, categories: tk.categories.map((c) => ({ id: c, name: c })) },
          }),
        );
        return;
      }

      // GET /tools
      if (req.method === "GET" && rel === "/tools") {
        const slug = urlObj.searchParams.get("toolkit_slug") ?? "";
        const importantOnly = urlObj.searchParams.get("important") === "true";
        const tk = toolkits.find((t) => t.slug === slug);
        const list = (tk?.tools ?? [])
          .filter((t) => !importantOnly || t.tags.includes("important"))
          .map((t) => ({
            slug: t.slug,
            name: t.name,
            description: t.description,
            tags: t.tags,
            no_auth: tk?.no_auth ?? false,
            is_deprecated: false,
            input_parameters: t.input_parameters,
            toolkit: { slug, name: tk?.name ?? slug, logo: tk?.logo ?? "" },
          }));
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ items: list, total_items: list.length, next_cursor: null }));
        return;
      }

      // POST /tool_router/session
      if (req.method === "POST" && rel === "/tool_router/session") {
        res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ session_id: `trs_${Date.now()}` }));
        return;
      }

      // POST /tool_router/session/:id/link
      if (req.method === "POST" && /^\/tool_router\/session\/[^/]+\/link$/.test(rel)) {
        const caId = `ca_fake_${nextCa++}`;
        connectedAccounts.set(caId, {
          id: caId,
          user_id: "u",
          toolkit: { slug: body.toolkit },
          alias: body.alias || null,
          status: "ACTIVE",
          data: { email: body.alias ? `${body.alias}@lumen.test` : "sales@lumen.test" },
          word_id: `${body.toolkit}_demo`,
        });
        res.writeHead(201, { "content-type": "application/json" }).end(
          JSON.stringify({
            link_token: `lk_${caId}`,
            redirect_url: `https://connect.composio.dev/link/lk_${caId}?cb=${encodeURIComponent(body.callback_url ?? "")}`,
            connected_account_id: caId,
          }),
        );
        return;
      }

      // GET /auth_configs
      if (req.method === "GET" && rel === "/auth_configs") {
        const slug = urlObj.searchParams.get("toolkit_slug") ?? "";
        const items = [...authConfigs.values()].filter((a) => a.toolkit.slug === slug);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ items }));
        return;
      }

      // POST /auth_configs
      if (req.method === "POST" && rel === "/auth_configs") {
        const acid = `ac_fake_${nextAc++}`;
        const ac = { id: acid, toolkit: body.toolkit, auth_scheme: body.auth_config?.authScheme ?? "API_KEY", is_disabled: false };
        authConfigs.set(acid, ac);
        res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ toolkit: body.toolkit, auth_config: ac }));
        return;
      }

      // POST /connected_accounts (API key connect)
      if (req.method === "POST" && rel === "/connected_accounts") {
        const val = body?.connection?.state?.val ?? {};
        if (val.api_key === "bad-key") {
          res.writeHead(400, { "content-type": "application/json" }).end(
            JSON.stringify({ error: { message: "Credential validation failed", slug: "ConnectedAccount_CredentialValidationRejected", status: 400 } }),
          );
          return;
        }
        const caId = `ca_key_${nextCa++}`;
        const ac = authConfigs.get(body?.auth_config?.id);
        const ca = {
          id: caId,
          user_id: body?.connection?.user_id,
          alias: body?.connection?.alias ?? null,
          toolkit: { slug: ac?.toolkit?.slug ?? "tavily" },
          status: "ACTIVE",
          state: { authScheme: body?.connection?.state?.authScheme ?? "API_KEY", val: { status: "ACTIVE", displayName: "Tavily key" } },
          word_id: "tavily_key",
        };
        connectedAccounts.set(caId, ca);
        res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify(ca));
        return;
      }

      // GET /connected_accounts/:id
      if (req.method === "GET" && /^\/connected_accounts\/[^/]+$/.test(rel)) {
        const caId = decodeURIComponent(rel.slice("/connected_accounts/".length));
        const ca = ownership404 ? undefined : connectedAccounts.get(caId);
        if (!ca) {
          res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "not_found", message: "Not found" } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(ca));
        return;
      }

      // POST /connected_accounts/:id/revoke
      if (req.method === "POST" && /^\/connected_accounts\/[^/]+\/revoke$/.test(rel)) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ revoked: true }));
        return;
      }

      // DELETE /connected_accounts/:id
      if (req.method === "DELETE" && /^\/connected_accounts\/[^/]+$/.test(rel)) {
        const caId = decodeURIComponent(rel.slice("/connected_accounts/".length));
        connectedAccounts.delete(caId);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ deleted: true }));
        return;
      }

      // POST /tools/execute/:tool_slug
      if (req.method === "POST" && rel.startsWith("/tools/execute/")) {
        const toolSlug = decodeURIComponent(rel.slice("/tools/execute/".length));
        const reqId = `log_comp_${nextExecId++}`;
        if (outOfCredits) {
          res.writeHead(402, { "content-type": "application/json", "x-request-id": reqId }).end(
            JSON.stringify({
              error: {
                code: "out_of_credits",
                message: "This workspace is out of AI credits. An owner can top up in Settings, Credits.",
              },
            }),
          );
          return;
        }
        if (ownership404) {
          res.writeHead(404, { "content-type": "application/json", "x-request-id": reqId }).end(
            JSON.stringify({ error: { code: "not_found", message: "Not found" } }),
          );
          return;
        }
        if (nextExecError) {
          const e = nextExecError;
          nextExecError = null;
          res.writeHead(e.status, { "content-type": "application/json", "x-request-id": reqId }).end(JSON.stringify(e.body));
          return;
        }
        if (body?.connected_account_id) {
          const ca = connectedAccounts.get(body.connected_account_id);
          if (!ca || ca.status !== "ACTIVE") {
            res.writeHead(401, { "content-type": "application/json", "x-request-id": reqId }).end(
              JSON.stringify({ error: { message: "Token expired", slug: "ConnectedAccount_Expired", status: 401, request_id: reqId } }),
            );
            return;
          }
        }
        const data = execResultOverride
          ? execResultOverride(toolSlug, body?.arguments ?? {})
          : { tool: toolSlug, args: body?.arguments ?? {}, ok: true, connectedAccountId: body?.connected_account_id ?? null };
        res
          .writeHead(200, { "content-type": "application/json", "x-request-id": reqId })
          .end(JSON.stringify({ data, successful: true, error: null, log_id: reqId }));
        return;
      }

      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: `Unknown path ${p}` } }));
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${port}`;
  toolkits = buildToolkits();

  return {
    baseUrl,
    apiBase: `${baseUrl}${apiPrefix}`,
    logoHost: `127.0.0.1:${port}`,
    calls,
    connectedAccounts,
    getToolkitListCount: () => toolkitListCount,
    getMetaFetchCount: () => metaFetchCount,
    setPricePerCallEur: (v: number) => {
      pricePerCallEur = v;
    },
    setMetaFail: (v: boolean) => {
      metaFail = v;
    },
    setCatalogUnavailableMsg: (msg: string) => {
      catalogUnavailableMsg = msg;
    },
    setOutOfCredits: (v: boolean) => {
      outOfCredits = v;
    },
    setOwnership404: (v: boolean) => {
      ownership404 = v;
    },
    setRateLimitOnce: (v: boolean) => {
      rateLimitOnce = v;
    },
    setAlways429: (v: boolean) => {
      always429 = v;
    },
    setNextExecError: (e: { status: number; body: any } | null) => {
      nextExecError = e;
    },
    setExecResultOverride: (fn: ((toolSlug: string, args: any) => any) | null) => {
      execResultOverride = fn;
    },
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
}

test("pure helpers: read/write classification, schema validation and 60 KB untrusted wrapping", () => {
  assert.equal(classifyCatalogTool({ slug: "HUBSPOT_LIST_CONTACTS", tags: ["readOnlyHint"] }), "read");
  assert.equal(classifyCatalogTool({ slug: "HUBSPOT_DELETE_CONTACT", tags: ["readOnlyHint", "destructiveHint"] }), "write");
  assert.equal(classifyCatalogTool({ slug: "ACME_GET_USER", tags: [] }), "read");
  assert.equal(classifyCatalogTool({ slug: "ACME_GET_AND_UPDATE_USER", tags: [] }), "write");
  assert.equal(classifyCatalogTool({ slug: "ACME_MYSTERY_ACTION", tags: [] }), "write");

  assert.throws(
    () => validateArgsAgainstSchema({}, { type: "object", required: ["email"], properties: { email: { type: "string" } } }, "crm_add"),
    /Missing required argument "email"/,
  );
  assert.throws(
    () => validateArgsAgainstSchema({ count: "five" }, { type: "object", properties: { count: { type: "number" } } }, "crm_list"),
    /expected number/,
  );

  const big = "x".repeat(MAX_TOOL_RESULT_BYTES + 5000);
  const formatted = formatCatalogResult("Pipedrive", "pipedrive_list_deals", big);
  assert.ok(formatted.includes("BEGIN UNTRUSTED APP DATA"));
  assert.ok(formatted.includes("END UNTRUSTED APP DATA"));
  assert.ok(formatted.includes("[truncated: result exceeded 60 KB]"));
  assert.ok(Buffer.byteLength(formatted, "utf8") < MAX_TOOL_RESULT_BYTES + 500);

  // Category title-casing & empty/junk filtering
  assert.equal(formatCategoryLabel("developer tools"), "Developer Tools");
  assert.equal(formatCategoryLabel("images & design"), "Images & Design");
  assert.equal(formatCategoryLabel("crm"), "CRM");
  assert.equal(formatCategoryLabel("ai_web_scraping"), "AI Web Scraping");
  assert.equal(formatCategoryLabel("ecommerce"), "E-Commerce");
  assert.equal(formatCategoryLabel("sales_and_crm"), "Sales and CRM");
  assert.equal(formatCategoryLabel("tag1"), "");
  assert.equal(formatCategoryLabel("  "), "");
  assert.equal(formatCategoryLabel("uncategorized"), "");

  // Explicit built-in duplicate map covers all 32 built-in apps (GitHub + 31 APP_CATALOG entries)
  const expectedBuiltinIds = ["github", ...APP_CATALOG.map((p) => p.id)].sort();
  assert.deepEqual(Object.keys(BUILTIN_CATALOG_SLUGS).sort(), expectedBuiltinIds, "map covers every built-in app with no stale ids");
  for (const [appId, slugs] of Object.entries(BUILTIN_CATALOG_SLUGS)) {
    assert.ok(slugs.length > 0, `${appId} maps to at least one catalog slug`);
    for (const s of slugs) assert.equal(s, s.trim().toLowerCase(), `${appId} slug ${s} is lowercase`);
  }

  // Internal meta-toolkit and built-in duplicates are hidden
  assert.equal(isHiddenCatalogApp("composio", "Composio"), true);
  assert.equal(isHiddenCatalogApp("github", "GitHub"), true);
  assert.equal(isHiddenCatalogApp("github_mcp", "GitHub MCP"), true);
  assert.equal(isHiddenCatalogApp("outlook", "Outlook"), true);
  assert.equal(isHiddenCatalogApp("slack", "Slack"), true);
  assert.equal(isHiddenCatalogApp("slackbot", "Slackbot"), true);
  assert.equal(isHiddenCatalogApp("discordbot", "Discord Bot"), true);
  assert.equal(isHiddenCatalogApp("one_drive", "OneDrive"), true);
  assert.equal(isHiddenCatalogApp("googlecalendar", "Google Calendar"), true);
  assert.equal(isHiddenCatalogApp("googledrive", "Google Drive"), true);
  assert.equal(isHiddenCatalogApp("googlesheets", "Google Sheets"), true);
  assert.equal(isHiddenCatalogApp("googledocs", "Google Docs"), true);
  assert.equal(isHiddenCatalogApp("microsoft_teams", "Microsoft Teams"), true);
  assert.equal(isHiddenCatalogApp("pipedrive", "Pipedrive"), false);
  assert.equal(isHiddenCatalogApp("supabase", "Supabase"), false);

  assert.deepEqual(
    builtinsForCatalogSlug("outlook").map((b) => b.id),
    ["outlook_mail", "outlook_calendar"],
  );
  assert.deepEqual(
    builtinsForCatalogSlug("slackbot").map((b) => b.id),
    ["slack"],
  );
  assert.deepEqual(
    builtinsForCatalogSlug("one_drive").map((b) => b.id),
    ["onedrive"],
  );
  assert.deepEqual(builtinsForCatalogSlug("pipedrive"), []);
});

test("Composio catalog end to end: key, caching, search, logos, Connect Link, no-auth, API-key, cap, search/run, policies, errors, roles, secret hygiene", async () => {
  const SECRET_KEY = "ak_super_secret_composio_key_998877";
  // Separate "evil" host to prove logo proxy never contacts disallowed hosts
  let evilHits = 0;
  const evilServer = createServer((_req, res) => {
    evilHits++;
    res.writeHead(200, { "content-type": "image/png" }).end(VALID_PNG);
  });
  await new Promise<void>((r) => evilServer.listen(0, "127.0.0.1", r));
  const evilPort = (evilServer.address() as AddressInfo).port;
  const evilUrl = `http://127.0.0.1:${evilPort}`;

  const fake = await startFakeComposio(SECRET_KEY, evilUrl);
  const h = await startApp({
    composioBaseUrl: fake.apiBase,
    composioLogoHost: fake.logoHost,
    composioRetryBaseMs: 10,
  });

  try {
    const owner = await setupOwner(h);

    // Create a builder and a member
    await owner.post("/api/users", { name: "Bea", email: "bea@lumen.test", password: "builder pass 123", role: "builder" });
    await owner.post("/api/users", { name: "Sam", email: "sam@lumen.test", password: "member pass 123", role: "member" });
    const builder = new Client(h.url);
    assert.equal((await builder.post("/api/login", { email: "bea@lumen.test", password: "builder pass 123" })).status, 200);
    const member = new Client(h.url);
    assert.equal((await member.post("/api/login", { email: "sam@lumen.test", password: "member pass 123" })).status, 200);

    // 1. No key state & role checks
    const stNoKeyOwner = await owner.get("/api/catalog/status");
    assert.equal(stNoKeyOwner.status, 200);
    assert.equal(stNoKeyOwner.json.configured, false);
    assert.equal(stNoKeyOwner.json.source, "none");

    const stNoKeyMember = await member.get("/api/catalog/status");
    assert.equal(stNoKeyMember.status, 200);
    assert.equal(stNoKeyMember.json.configured, false);
    assert.equal(stNoKeyMember.json.source, undefined);
    assert.equal(stNoKeyMember.json.projectName, undefined);

    // Member & builder cannot save/test/delete key
    assert.equal((await member.put("/api/catalog/key", { apiKey: SECRET_KEY })).status, 403);
    assert.equal((await builder.put("/api/catalog/key", { apiKey: SECRET_KEY })).status, 403);
    assert.equal((await member.post("/api/catalog/key/test", {})).status, 403);
    assert.equal((await builder.del("/api/catalog/key")).status, 403);

    // Bad key rejected on save and test
    const badTest = await owner.post("/api/catalog/key/test", { apiKey: "ak_wrong_key_123456" });
    assert.equal(badTest.status, 200);
    assert.equal(badTest.json.ok, false);
    assert.match(badTest.json.detail, /rejected|invalid/i);
    assert.equal((await owner.put("/api/catalog/key", { apiKey: "ak_wrong_key_123456" })).status, 400);

    // 2. Save valid key -> tests, encrypts in vault, triggers background multi-page catalog sync
    const saveRes = await owner.put("/api/catalog/key", { apiKey: SECRET_KEY });
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.json.projectName, "Lumen Composio");
    assert.ok(!JSON.stringify(saveRes.json).includes(SECRET_KEY), "key must never appear in response");

    // Wait for background sync to finish
    await waitFor(async () => (await owner.get("/api/catalog/status")).json.appCount >= 50, "catalog sync");

    // Verify member only sees { configured, appCount }, never projectName/source/calls
    const stMember = await member.get("/api/catalog/status");
    assert.deepEqual(Object.keys(stMember.json).sort(), ["appCount", "configured"]);
    assert.equal(stMember.json.configured, true);

    // Cache hit: syncCatalog(false) within 24h does not re-fetch
    const fetchesBefore = fake.getToolkitListCount();
    await h.app.composio.syncCatalog(false);
    assert.equal(fake.getToolkitListCount(), fetchesBefore, "catalog should stay cached within 24h");

    // Explicit refresh re-fetches (builder allowed, member forbidden)
    assert.equal((await member.post("/api/catalog/refresh")).status, 403);
    const refRes = await builder.post("/api/catalog/refresh");
    assert.equal(refRes.status, 200);
    assert.ok(fake.getToolkitListCount() > fetchesBefore, "explicit refresh fetches from Composio");

    // 3. Server-side search, pagination (page + pageSize, default 24, capped at 48), deduplication & deprecated filtering
    const page1 = await owner.get("/api/catalog");
    assert.equal(page1.status, 200);
    assert.equal(page1.json.apps.length, 24);
    assert.equal(page1.json.page, 1);
    assert.ok(page1.json.pageCount >= 3);
    assert.equal(page1.json.nextCursor, undefined, "legacy cursor field removed");
    assert.ok(page1.json.categories.length > 0 && page1.json.categories.length <= 10);
    assert.ok(!page1.json.apps.some((a: any) => a.slug === "gmail"), "built-in duplicate Gmail hidden");
    assert.ok(!page1.json.apps.some((a: any) => a.slug === "outlook"), "built-in duplicate Outlook hidden");
    assert.ok(!page1.json.apps.some((a: any) => a.slug === "slackbot"), "built-in duplicate Slackbot hidden");
    assert.ok(!page1.json.apps.some((a: any) => a.slug === "composio"), "internal Composio toolkit hidden");
    assert.ok(!page1.json.apps.some((a: any) => a.slug === "old_crm"), "deprecated Old CRM hidden");

    // Partial search keeps built-in duplicates hidden; exact search surfaces them with builtIn hint
    const partialOut = await owner.get("/api/catalog?q=out");
    assert.ok(!partialOut.json.apps.some((a: any) => a.slug === "outlook"), "partial search does not surface Outlook");
    const partialSlack = await owner.get("/api/catalog?q=slack");
    assert.ok(!partialSlack.json.apps.some((a: any) => a.slug === "slackbot"), "partial search does not surface Slackbot");

    const exactOutlook = await owner.get("/api/catalog?q=Outlook");
    assert.equal(exactOutlook.status, 200);
    const outApp = exactOutlook.json.apps.find((a: any) => a.slug === "outlook");
    assert.ok(outApp, "exact search surfaces Outlook");
    assert.deepEqual(outApp.builtIn, [
      { id: "outlook_mail", name: "Outlook mail" },
      { id: "outlook_calendar", name: "Outlook calendar" },
    ]);

    const exactSlackbot = await owner.get("/api/catalog?q=slackbot");
    const sbApp = exactSlackbot.json.apps.find((a: any) => a.slug === "slackbot");
    assert.ok(sbApp, "exact search surfaces Slackbot");
    assert.deepEqual(sbApp.builtIn, [{ id: "slack", name: "Slack" }]);

    const exactComposio = await owner.get("/api/catalog?q=composio");
    assert.ok(!exactComposio.json.apps.some((a: any) => a.slug === "composio"), "internal Composio stays hidden even on exact search");

    const page2 = await owner.get("/api/catalog?page=2&pageSize=24");
    assert.equal(page2.status, 200);
    assert.equal(page2.json.page, 2);
    assert.equal(page2.json.apps.length, 24);
    assert.notEqual(page2.json.apps[0].slug, page1.json.apps[0].slug);

    // pageSize is capped at 48 and out-of-range pages clamp safely
    const capped = await owner.get("/api/catalog?page=999&pageSize=500");
    assert.equal(capped.status, 200);
    assert.equal(capped.json.page, capped.json.pageCount);
    assert.ok(capped.json.apps.length > 0 && capped.json.apps.length <= 48);

    const badPage = await owner.get("/api/catalog?page=-3&pageSize=0");
    assert.equal(badPage.status, 200);
    assert.equal(badPage.json.page, 1);
    assert.equal(badPage.json.apps.length, 24);

    const crmSearch = await owner.get("/api/catalog?q=crm");
    assert.equal(crmSearch.json.page, 1);
    assert.ok(crmSearch.json.pageCount >= 1);
    assert.ok(crmSearch.json.apps.some((a: any) => a.slug === "pipedrive"));
    assert.ok(crmSearch.json.apps.some((a: any) => a.slug === "megacrm"));
    assert.ok(!crmSearch.json.apps.some((a: any) => a.slug === "hackernews"));

    const catFilter = await owner.get("/api/catalog?category=Analytics");
    assert.ok(catFilter.json.apps.length > 0);
    assert.ok(catFilter.json.apps.every((a: any) => a.slug.startsWith("extra_app_")));

    // 4. Logo proxy rules (host allowlist, size cap, non-image, xss svg, missing, caching)
    const fetchLogo = async (slug: string) =>
      fetch(`${h.url}/api/catalog/logo/${slug}`, { headers: { cookie: owner.cookie } });

    const good1 = await fetchLogo("pipedrive");
    assert.equal(good1.status, 200);
    assert.equal(good1.headers.get("content-type"), "image/png");
    assert.equal(good1.headers.get("x-circlechat-logo"), "fetched");
    assert.equal(good1.headers.get("x-content-type-options"), "nosniff");
    assert.equal(good1.headers.get("content-security-policy"), "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    assert.match(good1.headers.get("cache-control") ?? "", /max-age=604800/);

    const good2 = await fetchLogo("pipedrive");
    assert.equal(good2.status, 200);
    assert.equal(good2.headers.get("x-circlechat-logo"), "cached");

    // Disallowed host must NEVER be contacted
    const evilRes = await fetchLogo("evil_logo");
    assert.equal(evilRes.status, 200);
    assert.equal(evilRes.headers.get("content-type"), "image/svg+xml");
    assert.equal(evilRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(evilRes.headers.get("content-security-policy"), "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    assert.equal(evilRes.headers.get("x-circlechat-logo"), "fallback");
    assert.equal(evilRes.headers.get("x-circlechat-logo-reason"), "disallowed_host");
    assert.equal(evilHits, 0, "disallowed logo host must never be contacted");

    // Oversized (> 200 KB) refused
    const hugeRes = await fetchLogo("huge_logo");
    assert.equal(hugeRes.headers.get("x-circlechat-logo"), "fallback");
    assert.equal(hugeRes.headers.get("x-circlechat-logo-reason"), "too_large");

    // Non-image HTML refused
    const htmlRes = await fetchLogo("html_logo");
    assert.equal(htmlRes.headers.get("x-circlechat-logo"), "fallback");
    assert.equal(htmlRes.headers.get("x-circlechat-logo-reason"), "non_image");

    // SVG with <script> refused
    const xssRes = await fetchLogo("xss_svg_logo");
    assert.equal(xssRes.headers.get("x-circlechat-logo"), "fallback");
    assert.equal(xssRes.headers.get("x-circlechat-logo-reason"), "non_image");
    assert.ok(!(await xssRes.text()).includes("<script"));

    // Missing logo -> letter tile fallback
    const missRes = await fetchLogo("no_logo");
    assert.equal(missRes.headers.get("x-circlechat-logo"), "fallback");
    assert.equal(missRes.headers.get("x-circlechat-logo-reason"), "missing");

    // 5. Connect Link flow (OAuth): role check, start, wrong state, missing cookie, valid callback, replay, second account
    assert.equal((await member.post("/api/catalog/connect", { slug: "pipedrive" })).status, 403);

    const startRaw = await fetch(`${h.url}/api/catalog/connect`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: builder.cookie },
      body: JSON.stringify({ slug: "pipedrive", identity: "agent" }),
    });
    assert.equal(startRaw.status, 200);
    const setCookies = startRaw.headers.getSetCookie?.() ?? [startRaw.headers.get("set-cookie") ?? ""];
    const bindCookie = setCookies.find((s) => s.startsWith("cc_cat_bind="))?.split(";")[0] ?? "";
    assert.ok(bindCookie.startsWith("cc_cat_bind="), "browser-binding cookie set");
    const startJson = (await startRaw.json()) as any;
    assert.equal(startJson.mode, "redirect");
    assert.ok(startJson.url.startsWith("https://connect.composio.dev/link/"));
    const cbParam = new URL(startJson.url).searchParams.get("cb")!;
    const state = new URL(cbParam).searchParams.get("state")!;
    assert.ok(state.length > 10);

    // Wrong state refused
    const badStateRes = await fetch(`${h.url}/api/catalog/callback?state=wrong_state`, {
      redirect: "manual",
      headers: { cookie: `${builder.cookie}; ${bindCookie}` },
    });
    assert.equal(badStateRes.status, 302);
    assert.match(badStateRes.headers.get("location") ?? "", /catalog_error=state_invalid/);

    // Missing bind cookie refused (and consumes state, so start a fresh one after)
    const start2 = await fetch(`${h.url}/api/catalog/connect`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: builder.cookie },
      body: JSON.stringify({ slug: "pipedrive", identity: "agent" }),
    });
    const bind2 = (start2.headers.getSetCookie?.() ?? [start2.headers.get("set-cookie") ?? ""]).find((s) => s.startsWith("cc_cat_bind="))!.split(";")[0];
    const cb2 = new URL(((await start2.json()) as any).url).searchParams.get("cb")!;
    const state2 = new URL(cb2).searchParams.get("state")!;

    // Valid callback succeeds
    const okCb = await fetch(`${h.url}/api/catalog/callback?state=${encodeURIComponent(state2)}`, {
      redirect: "manual",
      headers: { cookie: `${builder.cookie}; ${bind2}` },
    });
    assert.equal(okCb.status, 302);
    const okLoc = okCb.headers.get("location") ?? "";
    assert.match(okLoc, /catalog_connected=conn_/);
    const pipedriveConnId = new URL(okLoc, h.url).searchParams.get("catalog_connected")!;

    // Replay of same state refused
    const replayCb = await fetch(`${h.url}/api/catalog/callback?state=${encodeURIComponent(state2)}`, {
      redirect: "manual",
      headers: { cookie: `${builder.cookie}; ${bind2}` },
    });
    assert.equal(replayCb.status, 302);
    assert.match(replayCb.headers.get("location") ?? "", /catalog_error=state_invalid/);

    // Connecting a second Pipedrive account for the same workspace creates a distinct connection & alias
    const start3 = await fetch(`${h.url}/api/catalog/connect`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: builder.cookie },
      body: JSON.stringify({ slug: "pipedrive", identity: "agent" }),
    });
    const bind3 = (start3.headers.getSetCookie?.() ?? [start3.headers.get("set-cookie") ?? ""]).find((s) => s.startsWith("cc_cat_bind="))!.split(";")[0];
    const cb3 = new URL(((await start3.json()) as any).url).searchParams.get("cb")!;
    const state3 = new URL(cb3).searchParams.get("state")!;
    const okCb3 = await fetch(`${h.url}/api/catalog/callback?state=${encodeURIComponent(state3)}`, {
      redirect: "manual",
      headers: { cookie: `${builder.cookie}; ${bind3}` },
    });
    const pipedriveConn2Id = new URL(okCb3.headers.get("location")!, h.url).searchParams.get("catalog_connected")!;
    assert.notEqual(pipedriveConn2Id, pipedriveConnId);
    const allConns = (await builder.get("/api/connections")).json.connections as any[];
    const p2 = allConns.find((c) => c.id === pipedriveConn2Id);
    assert.equal(p2.name, "Pipedrive (2)");
    // Clean up second connection (also tests disconnect calls Composio DELETE)
    const ca2Id = p2.config.connectedAccountId;
    assert.ok(fake.connectedAccounts.has(ca2Id));
    assert.equal((await member.del(`/api/connections/${pipedriveConn2Id}`)).status, 403);
    assert.equal((await builder.del(`/api/connections/${pipedriveConn2Id}`)).status, 200);
    assert.equal(fake.connectedAccounts.has(ca2Id), false, "disconnect must delete connected account at Composio");

    // 6. No-auth toolkit connects at once
    const hnRes = await builder.post("/api/catalog/connect", { slug: "hackernews", identity: "agent" });
    assert.equal(hnRes.status, 200);
    assert.equal(hnRes.json.mode, "connected");
    const hnConn = hnRes.json.connection;
    assert.equal(hnConn.config.noAuth, true);
    assert.deepEqual(hnConn.grants, [], "new shared catalog connection starts closed by default");

    // 7. API-key toolkit: detail lists required fields, bad/missing rejected, valid connects & key never stored locally
    const tavDetail = await builder.get("/api/catalog/apps/tavily");
    assert.equal(tavDetail.status, 200);
    assert.equal(tavDetail.json.app.authMode, "api_key");
    assert.equal(tavDetail.json.app.fields[0].name, "api_key");
    assert.equal((await builder.post("/api/catalog/connect", { slug: "tavily", fields: {} })).status, 400);
    assert.equal((await builder.post("/api/catalog/connect", { slug: "tavily", fields: { api_key: "bad-key" } })).status, 400);
    const tavRes = await builder.post("/api/catalog/connect", { slug: "tavily", fields: { api_key: "tvly-live-secret-123" } });
    assert.equal(tavRes.status, 200);
    assert.equal(tavRes.json.mode, "connected");
    // Ensure user's Tavily key is NEVER stored in CircleChat DB
    const tavRow = h.app.db.prepare("SELECT * FROM connections WHERE id = ?").get(tavRes.json.connection.id) as any;
    assert.equal(tavRow.secret_id, "");
    assert.ok(!tavRow.config.includes("tvly-live-secret-123"));

    // 8. Closed by default + agent execution + policies/approvals + requestId + call counters
    const pip = await mockAgent(owner, "pip");
    const chat = (await owner.post("/api/chats", { dmAgent: pip.id })).json.chat;

    // Before granting, agent CANNOT run pipedrive_list_deals or find it in app_tool_search
    const m0 = (await owner.post(`/api/chats/${chat.id}/messages`, { body: '!tool pipedrive_list_deals {}' })).json.message;
    const r0 = await agentReply(owner, chat.id, pip.id, m0.ts);
    assert.match(r0.body, /not available/i);

    const mSearchBlocked = (await owner.post(`/api/chats/${chat.id}/messages`, { body: '!tool app_tool_search {"query":"merge"}' })).json.message;
    const rSearchBlocked = await agentReply(owner, chat.id, pip.id, mSearchBlocked.ts);
    assert.match(rSearchBlocked.body, /No unloaded tools matched/i);

    // Grant Pipedrive to this chat and configure enabledTools so merge_contacts is OFF (unloaded)
    await builder.put(`/api/connections/${pipedriveConnId}/grants`, { grants: [{ type: "chat", id: chat.id }] });
    assert.equal((await member.put(`/api/connections/${pipedriveConnId}/tools`, { enabledTools: ["pipedrive_list_deals"] })).status, 403);
    await builder.put(`/api/connections/${pipedriveConnId}/tools`, {
      enabledTools: ["pipedrive_list_deals", "pipedrive_create_deal"],
    });

    // Read tool defaults to Allow -> executes immediately, returns untrusted-wrapped data, records requestId & counter
    const m1 = (await owner.post(`/api/chats/${chat.id}/messages`, { body: '!tool pipedrive_list_deals {"limit":5}' })).json.message;
    const r1 = await agentReply(owner, chat.id, pip.id, m1.ts);
    assert.match(r1.body, /BEGIN UNTRUSTED APP DATA/);
    assert.match(r1.body, /PIPEDRIVE_LIST_DEALS/);

    // Verify tool log has Composio requestId and hash chain verifies
    const logRes = await owner.get("/api/toollog");
    const listEntry = logRes.json.calls.find((c: any) => c.tool === "pipedrive_list_deals" && c.status === "ok");
    assert.ok(listEntry?.requestId?.startsWith("log_comp_"), "Composio request ID recorded in tool log");
    assert.equal((await owner.get("/api/toollog/verify")).json.ok, true);

    // Call counters incremented
    const stAfter1 = await owner.get("/api/catalog/status");
    assert.equal(stAfter1.json.callsToday, 1);
    assert.equal(stAfter1.json.callsMonth, 1);

    // Schema validation catches missing required argument BEFORE calling Composio
    const callsBeforeValidation = fake.calls.length;
    await builder.put(`/api/connections/${pipedriveConnId}/policies`, { policies: { pipedrive_create_deal: "allow" } });
    const mBadArgs = (await owner.post(`/api/chats/${chat.id}/messages`, { body: '!tool pipedrive_create_deal {}' })).json.message;
    const rBadArgs = await agentReply(owner, chat.id, pip.id, mBadArgs.ts);
    assert.match(rBadArgs.body, /Missing required argument "title"/);
    assert.equal(fake.calls.length, callsBeforeValidation, "schema validation fails before calling Composio");

    // Reset pipedrive_create_deal back to Ask (default for write) -> posts approval card
    await builder.put(`/api/connections/${pipedriveConnId}/policies`, { policies: { pipedrive_create_deal: "ask" } });
    const mWrite = (await owner.post(`/api/chats/${chat.id}/messages`, { body: '!tool pipedrive_create_deal {"title":"Acme renewal"}' })).json.message;
    const ap = await waitFor(
      async () => (await owner.get("/api/approvals?state=pending")).json.approvals.find((x: any) => x.detail?.tool === "pipedrive_create_deal"),
      "write tool approval card",
    );
    await owner.post(`/api/approvals/${ap.id}/decide`, { decision: "allow_once" });
    const rWrite = await agentReply(owner, chat.id, pip.id, mWrite.ts);
    assert.match(rWrite.body, /Acme renewal/);

    // 9. Long-tail discovery: app_tool_search finds unloaded write tool, app_tool_run enforces Ask approval!
    const mSearch = (await owner.post(`/api/chats/${chat.id}/messages`, { body: '!tool app_tool_search {"query":"merge","app":"pipedrive"}' })).json.message;
    const rSearch = await agentReply(owner, chat.id, pip.id, mSearch.ts);
    assert.match(rSearch.body, /pipedrive_merge_contacts/);
    assert.match(rSearch.body, /primaryId/);

    const mRun = (
      await owner.post(`/api/chats/${chat.id}/messages`, {
        body: '!tool app_tool_run {"tool":"pipedrive_merge_contacts","arguments":{"primaryId":"c1","secondaryId":"c2"}}',
      })
    ).json.message;
    const ap2 = await waitFor(
      async () => (await owner.get("/api/approvals?state=pending")).json.approvals.find((x: any) => x.detail?.tool === "pipedrive_merge_contacts"),
      "app_tool_run approval card",
    );
    await owner.post(`/api/approvals/${ap2.id}/decide`, { decision: "deny", reason: "Check duplicates first" });
    const rRun = await agentReply(owner, chat.id, pip.id, mRun.ts);
    assert.match(rRun.body, /Check duplicates first/);

    // 9b. Tools whose policy is set to "off" are hidden from app_tool_search and refused by app_tool_run (never executed)
    h.app.gateway.setPolicy("connection", pipedriveConnId, "pipedrive_merge_contacts", "off");
    h.app.gateway.setPolicy("connection", pipedriveConnId, "pipedrive_create_deal", "off");
    const callsBeforeOff = fake.calls.length;
    const mSearchOff = (await owner.post(`/api/chats/${chat.id}/messages`, { body: '!tool app_tool_search {"query":"merge","app":"pipedrive"}' })).json.message;
    const rSearchOff = await agentReply(owner, chat.id, pip.id, mSearchOff.ts);
    assert.doesNotMatch(rSearchOff.body, /pipedrive_merge_contacts/, "off-policy unloaded tool must not appear in app_tool_search");

    const mRunOffUnloaded = (
      await owner.post(`/api/chats/${chat.id}/messages`, {
        body: '!tool app_tool_run {"tool":"pipedrive_merge_contacts","arguments":{"primaryId":"c1","secondaryId":"c2"}}',
      })
    ).json.message;
    const rRunOffUnloaded = await agentReply(owner, chat.id, pip.id, mRunOffUnloaded.ts);
    assert.match(rRunOffUnloaded.body, /not available|turned off/i);

    const mRunOffEnabled = (
      await owner.post(`/api/chats/${chat.id}/messages`, {
        body: '!tool app_tool_run {"tool":"pipedrive_create_deal","arguments":{"title":"Should not run"}}',
      })
    ).json.message;
    const rRunOffEnabled = await agentReply(owner, chat.id, pip.id, mRunOffEnabled.ts);
    assert.match(rRunOffEnabled.body, /not available|turned off/i);
    assert.equal(fake.calls.length, callsBeforeOff, "off-policy tools must never execute against Composio via app_tool_run");
    h.app.gateway.setPolicy("connection", pipedriveConnId, "pipedrive_merge_contacts", "ask");
    h.app.gateway.setPolicy("connection", pipedriveConnId, "pipedrive_create_deal", "ask");

    // 10. 80-tool cap: connect MegaCRM (90 tools), enable all 90, grant to chat -> loaded capped at 80, trimmed tools searchable
    const megaRes = await builder.post("/api/catalog/connect", { slug: "megacrm", identity: "agent" });
    const megaConn = megaRes.json.connection;
    assert.equal(megaConn.config.enabledTools.length, 20, "defaults to 20 important tools enabled");
    const all90 = megaConn.config.tools.map((t: any) => t.toolName);
    await builder.put(`/api/connections/${megaConn.id}/tools`, { enabledTools: all90 });
    await builder.put(`/api/connections/${megaConn.id}/grants`, { grants: [{ type: "chat", id: chat.id }] });

    const loadedTools = await h.app.gateway.toolsFor({ agent: h.app.svc.agent(pip.id)!, chatId: chat.id, requester: { type: "user", id: "u" } });
    const catalogLoaded = loadedTools.filter((t) => t.resource?.type === "connection");
    assert.equal(catalogLoaded.length, 80, "loaded catalog tools hard-capped at 80");
    const searchDef = loadedTools.find((t) => t.name === "app_tool_search")!;
    assert.match(searchDef.description, /trimmed by the 80-tool limit/);

    const mTrimSearch = (await owner.post(`/api/chats/${chat.id}/messages`, { body: '!tool app_tool_search {"query":"forecast","app":"megacrm"}' })).json.message;
    const rTrimSearch = await agentReply(owner, chat.id, pip.id, mTrimSearch.ts);
    assert.match(rTrimSearch.body, /megacrm_read_item_86/);
    assert.match(rTrimSearch.body, /trimmed by the 80-tool limit/);

    // 11. Result size cap (60 KB) + 429 retry + expired connection handling
    fake.setExecResultOverride(() => ({ payload: "A".repeat(75_000) }));
    const mBig = (await owner.post(`/api/chats/${chat.id}/messages`, { body: '!tool pipedrive_list_deals {}' })).json.message;
    const rBig = await agentReply(owner, chat.id, pip.id, mBig.ts);
    assert.match(rBig.body, /\[truncated: result exceeded 60 KB\]/);
    fake.setExecResultOverride(null);

    // Transient 429 retries and succeeds
    fake.setRateLimitOnce(true);
    const mRetry = (await owner.post(`/api/chats/${chat.id}/messages`, { body: '!tool pipedrive_list_deals {}' })).json.message;
    const rRetry = await agentReply(owner, chat.id, pip.id, mRetry.ts);
    assert.match(rRetry.body, /PIPEDRIVE_LIST_DEALS/);

    // Persistent 429 maps cleanly
    fake.setAlways429(true);
    const m429 = (await owner.post(`/api/chats/${chat.id}/messages`, { body: '!tool pipedrive_list_deals {}' })).json.message;
    const r429 = await agentReply(owner, chat.id, pip.id, m429.ts);
    assert.match(r429.body, /Rate limited/i);
    fake.setAlways429(false);

    // Expired connected account marks connection needs_reconnect
    const pConn = (await builder.get("/api/connections")).json.connections.find((c: any) => c.id === pipedriveConnId);
    fake.connectedAccounts.get(pConn.config.connectedAccountId).status = "EXPIRED";
    const mExp = (await owner.post(`/api/chats/${chat.id}/messages`, { body: '!tool pipedrive_list_deals {}' })).json.message;
    const rExp = await agentReply(owner, chat.id, pip.id, mExp.ts);
    assert.match(rExp.body, /needs reconnecting/i);
    const pConnAfter = (await builder.get("/api/connections")).json.connections.find((c: any) => c.id === pipedriveConnId);
    assert.equal(pConnAfter.status, "needs_reconnect");

    // Subsequent call on needs_reconnect gives clear reconnect message
    const mExp2 = (await owner.post(`/api/chats/${chat.id}/messages`, { body: '!tool pipedrive_list_deals {}' })).json.message;
    const rExp2 = await agentReply(owner, chat.id, pip.id, mExp2.ts);
    assert.match(rExp2.body, /needs reconnecting/i);

    // 12. Personal catalog connection only runs on owner's requests, never on another user's request
    const persRes = await builder.post("/api/catalog/connect", { slug: "hackernews", identity: "user" });
    assert.equal(persRes.status, 200);
    const persConn = persRes.json.connection;
    const samUser = (await owner.get("/api/users")).json.users.find((u: any) => u.email === "sam@lumen.test");
    const beaUser = (await owner.get("/api/users")).json.users.find((u: any) => u.email === "bea@lumen.test");
    const groupChat = (await owner.post("/api/chats", { name: "Shared", users: [samUser.id, beaUser.id], agents: [pip.id] })).json.chat;
    // Member Sam asks pip -> should NOT see Bea's personal hackernews connection
    const samTools = await h.app.gateway.toolsFor({ agent: h.app.svc.agent(pip.id)!, chatId: groupChat.id, requester: { type: "user", id: samUser.id } });
    assert.ok(!samTools.some((t) => t.resource?.id === persConn.id), "personal catalog connection hidden from other users");
    const beaTools = await h.app.gateway.toolsFor({ agent: h.app.svc.agent(pip.id)!, chatId: groupChat.id, requester: { type: "user", id: beaUser.id } });
    assert.ok(beaTools.some((t) => t.resource?.id === persConn.id), "personal catalog connection available to its owner");

    // 13. Secret hygiene: Composio API key must NEVER appear in any API response or tool log
    for (const endpoint of ["/api/catalog/status", "/api/catalog", "/api/connections", "/api/toollog", "/api/settings"]) {
      const r = await owner.get(endpoint);
      assert.ok(!JSON.stringify(r.json).includes(SECRET_KEY), `key leaked in ${endpoint}`);
    }
    const allLogs = h.app.db.prepare("SELECT * FROM tool_calls").all();
    assert.ok(!JSON.stringify(allLogs).includes(SECRET_KEY), "key leaked in tool_calls table");
    assert.equal((await owner.get("/api/toollog/verify")).json.ok, true, "tool log chain remains verified");

    // 14. Remove key returns status to unconfigured
    const delKey = await owner.del("/api/catalog/key");
    assert.equal(delKey.status, 200);
    assert.equal(delKey.json.status.configured, false);
  } finally {
    await h.close();
    await fake.close();
    await new Promise<void>((r) => {
      evilServer.closeAllConnections?.();
      evilServer.close(() => r());
    });
  }
});

test("Composio API key env fallback works without DB key", async () => {
  const ENV_KEY = "ak_env_fallback_key_554433";
  const fake = await startFakeComposio(ENV_KEY);
  const h = await startApp({
    composioBaseUrl: fake.apiBase,
    composioLogoHost: fake.logoHost,
    composioRetryBaseMs: 10,
    composioEnvKey: () => ENV_KEY,
  });
  try {
    const owner = await setupOwner(h);
    const st = await owner.get("/api/catalog/status");
    assert.equal(st.status, 200);
    assert.equal(st.json.configured, true);
    assert.equal(st.json.source, "env");
    assert.ok(!JSON.stringify(st.json).includes(ENV_KEY));
    await waitFor(async () => (await owner.get("/api/catalog/status")).json.appCount >= 50, "env-backed sync");
  } finally {
    await h.close();
    await fake.close();
  }
});

test("managed catalog URL validation: requires https or loopback http, no embedded credentials", () => {
  assert.equal(validateManagedCatalogUrl("https://cloud.circlechat.co/apps/v1/"), "https://cloud.circlechat.co/apps/v1");
  assert.equal(validateManagedCatalogUrl("http://127.0.0.1:4100/apps/v1"), "http://127.0.0.1:4100/apps/v1");
  assert.equal(validateManagedCatalogUrl("http://localhost:4100/apps/v1"), "http://localhost:4100/apps/v1");
  assert.equal(validateManagedCatalogUrl("http://[::1]:4100/apps/v1"), "http://[::1]:4100/apps/v1");
  assert.throws(() => validateManagedCatalogUrl("http://cloud.circlechat.co/apps/v1"), /https/);
  assert.throws(() => validateManagedCatalogUrl("ftp://cloud.circlechat.co/apps/v1"), /https/);
  assert.throws(() => validateManagedCatalogUrl("https://user:pass@cloud.circlechat.co/apps/v1"), /credentials/);
  assert.throws(() => validateManagedCatalogUrl("not a url"), /valid URL/);
});

test("managed catalog end to end: Bearer auth, no x-api-key, _meta pricing, own key ignored, 402/403/429/404, idempotency key, logos and token hygiene", async () => {
  const MANAGED_TOKEN = "cctok_managed_secret_987654321";
  const OWN_KEY = "ak_ignored_own_key_112233";
  const fake = await startFakeComposio("unused_key", undefined, {
    managedToken: MANAGED_TOKEN,
    pricePerCallEur: 0.01,
  });
  const h = await startApp({
    composioManagedUrl: fake.apiBase,
    composioManagedToken: MANAGED_TOKEN,
    composioLogoHost: fake.logoHost,
    composioRetryBaseMs: 10,
    composioEnvKey: () => OWN_KEY,
  });

  try {
    const owner = await setupOwner(h);

    // Plant a stored DB own-key to prove managed mode completely ignores both DB key and env key
    const secId = h.app.gateway.putSecret("composio:api_key", OWN_KEY);
    h.app.db
      .prepare("INSERT OR REPLACE INTO settings(key, value) VALUES('composio_config', ?)")
      .run(JSON.stringify({ secretId: secId, projectName: "Old self-host project" }));

    // Create builder and member accounts for permission checks
    await owner.post("/api/users", { email: "bea@lumen.test", name: "Bea", role: "builder", password: "builder-password" });
    await owner.post("/api/users", { email: "sam@lumen.test", name: "Sam", role: "member", password: "member-password" });
    const builder = new Client(h.url);
    assert.equal((await builder.post("/api/login", { email: "bea@lumen.test", password: "builder-password" })).status, 200);
    const member = new Client(h.url);
    assert.equal((await member.post("/api/login", { email: "sam@lumen.test", password: "member-password" })).status, 200);

    // 1. Managed startup: _meta fetched, source is managed, price comes from _meta, catalog syncs
    await waitFor(async () => (await owner.get("/api/catalog/status")).json.appCount >= 50, "managed catalog sync");
    const stOwner = await owner.get("/api/catalog/status");
    assert.equal(stOwner.status, 200);
    assert.equal(stOwner.json.configured, true);
    assert.equal(stOwner.json.managed, true);
    assert.equal(stOwner.json.source, "managed");
    assert.equal(stOwner.json.pricePerCallEur, 0.01);
    assert.equal(stOwner.json.unavailable, false);
    assert.equal(stOwner.json.outOfCredits, false);
    assert.equal(stOwner.json.costTodayEur, 0);
    assert.equal(stOwner.json.costMonthEur, 0);

    // Member sees managed price & status without admin-only counters
    const stMember = await member.get("/api/catalog/status");
    assert.equal(stMember.status, 200);
    assert.equal(stMember.json.managed, true);
    assert.equal(stMember.json.pricePerCallEur, 0.01);
    assert.equal(stMember.json.callsToday, undefined);
    assert.equal(stMember.json.source, undefined);

    // Own-key endpoints refused in managed mode
    assert.equal((await owner.put("/api/catalog/key", { apiKey: OWN_KEY })).status, 400);
    assert.equal((await owner.del("/api/catalog/key")).status, 400);

    // Verify EVERY call to gateway used Bearer token and NEVER sent x-api-key
    assert.ok(fake.calls.length > 0);
    for (const call of fake.calls) {
      assert.equal(call.headers["authorization"], `Bearer ${MANAGED_TOKEN}`);
      assert.equal(call.headers["x-api-key"], undefined, "x-api-key must never be sent in managed mode");
    }

    // 1b. Managed-mode logo proxy: catalog entries keep their logo URL and serve real logos with no key/token
    const logoRes1 = await fetch(`${h.url}/api/catalog/logo/pipedrive`, { headers: { cookie: owner.cookie } });
    assert.equal(logoRes1.status, 200);
    assert.equal(logoRes1.headers.get("content-type"), "image/png");
    assert.equal(logoRes1.headers.get("x-circlechat-logo"), "fetched");
    assert.equal(logoRes1.headers.get("x-content-type-options"), "nosniff");
    const logoRes2 = await fetch(`${h.url}/api/catalog/logo/pipedrive`, { headers: { cookie: owner.cookie } });
    assert.equal(logoRes2.status, 200);
    assert.equal(logoRes2.headers.get("content-type"), "image/png");
    assert.equal(logoRes2.headers.get("x-circlechat-logo"), "cached");
    // Letter tile fallback is only used when the app has no usable logo
    const noLogoRes = await fetch(`${h.url}/api/catalog/logo/no_logo`, { headers: { cookie: owner.cookie } });
    assert.equal(noLogoRes.status, 200);
    assert.equal(noLogoRes.headers.get("x-circlechat-logo"), "fallback");

    // 2. Connect Pipedrive (OAuth) + grant to shared chat with owner and member
    const startRaw = await fetch(`${h.url}/api/catalog/connect`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: builder.cookie },
      body: JSON.stringify({ slug: "pipedrive", identity: "agent" }),
    });
    assert.equal(startRaw.status, 200);
    const bindCookie = (startRaw.headers.getSetCookie?.() ?? [startRaw.headers.get("set-cookie") ?? ""])
      .find((s) => s.startsWith("cc_cat_bind="))!
      .split(";")[0];
    const startJson = (await startRaw.json()) as any;
    const state = new URL(new URL(startJson.url).searchParams.get("cb")!).searchParams.get("state")!;
    const okCb = await fetch(`${h.url}/api/catalog/callback?state=${encodeURIComponent(state)}`, {
      redirect: "manual",
      headers: { cookie: `${builder.cookie}; ${bindCookie}` },
    });
    const pipedriveConnId = new URL(okCb.headers.get("location")!, h.url).searchParams.get("catalog_connected")!;

    const samUser = (await owner.get("/api/users")).json.users.find((u: any) => u.email === "sam@lumen.test");
    const pip = await mockAgent(owner, "pip");
    const chat = (await owner.post("/api/chats", { name: "Deals", users: [samUser.id], agents: [pip.id] })).json.chat;
    await builder.put(`/api/connections/${pipedriveConnId}/grants`, { grants: [{ type: "chat", id: chat.id }] });
    await builder.put(`/api/connections/${pipedriveConnId}/tools`, {
      enabledTools: ["pipedrive_list_deals", "pipedrive_create_deal"],
    });

    // 3. Idempotency-Key: present on execute, identical across 429 retry, distinct on next call
    fake.setRateLimitOnce(true);
    const beforeRetryCalls = fake.calls.length;
    const mRetry = (await owner.post(`/api/chats/${chat.id}/messages`, { body: '!tool pipedrive_list_deals {"limit":3}' })).json.message;
    const rRetry = await agentReply(owner, chat.id, pip.id, mRetry.ts);
    assert.match(rRetry.body, /PIPEDRIVE_LIST_DEALS/);

    const retryExecs = fake.calls.slice(beforeRetryCalls).filter((c) => c.url.includes("/tools/execute/PIPEDRIVE_LIST_DEALS"));
    assert.equal(retryExecs.length, 2, "429 should retry once and succeed");
    const key1 = retryExecs[0].headers["idempotency-key"];
    const key2 = retryExecs[1].headers["idempotency-key"];
    assert.ok(typeof key1 === "string" && key1.length >= 16, "Idempotency-Key must be sent");
    assert.equal(key1, key2, "Idempotency-Key must stay identical across client retries");

    // Second distinct tool execution gets a different Idempotency-Key
    const beforeCall2 = fake.calls.length;
    const mCall2 = (await owner.post(`/api/chats/${chat.id}/messages`, { body: '!tool pipedrive_list_deals {"limit":5}' })).json.message;
    await agentReply(owner, chat.id, pip.id, mCall2.ts);
    const exec2 = fake.calls.slice(beforeCall2).find((c) => c.url.includes("/tools/execute/PIPEDRIVE_LIST_DEALS"));
    assert.ok(exec2?.headers["idempotency-key"]);
    assert.notEqual(exec2.headers["idempotency-key"], key1, "distinct tool call must get a new Idempotency-Key");

    // Cost counters reflect 2 successful calls at 0.01 EUR each
    const stAfter2 = await owner.get("/api/catalog/status");
    assert.equal(stAfter2.json.callsToday, 2);
    assert.equal(stAfter2.json.costTodayEur, 0.02);
    assert.equal(stAfter2.json.costMonthEur, 0.02);

    // 4. Approval card and auto_action note do NOT carry prices in chat (cost is calculated in Settings only)
    const mAsk = (await owner.post(`/api/chats/${chat.id}/messages`, { body: '!tool pipedrive_create_deal {"title":"Kestrel"}' })).json.message;
    const ap = await waitFor(
      async () => (await owner.get("/api/approvals?state=pending")).json.approvals.find((a: any) => a.detail?.tool === "pipedrive_create_deal"),
      "managed approval card",
    );
    assert.equal(ap.detail.catalogCostEur, undefined, "approval detail must not carry chat cost mark");
    const apMsgs = (await owner.get(`/api/chats/${chat.id}/messages`)).json.messages as any[];
    const apMsg = apMsgs.find((m) => m.kind === "approval" && m.meta?.approvalId === ap.id);
    assert.equal(apMsg?.meta?.catalogCostEur, undefined, "approval message meta must not carry chat cost mark");
    await owner.post(`/api/approvals/${ap.id}/decide`, { decision: "allow_once" });
    await agentReply(owner, chat.id, pip.id, mAsk.ts);

    // Switch Pip to Work on its own -> auto_action note does not carry prices
    await owner.patch(`/api/agents/${pip.id}`, { autonomy: "auto" });
    const mAuto = (await owner.post(`/api/chats/${chat.id}/messages`, { body: '!tool pipedrive_create_deal {"title":"Northstar"}' })).json.message;
    await agentReply(owner, chat.id, pip.id, mAuto.ts);
    const msgsAfterAuto = (await owner.get(`/api/chats/${chat.id}/messages`)).json.messages as any[];
    const autoNote = msgsAfterAuto.find((m) => m.kind === "auto_action" && m.meta?.tool === "pipedrive_create_deal");
    assert.equal(autoNote?.meta?.catalogCostEur, undefined, "auto_action note must not carry chat cost mark");

    // 5. Out-of-credits flow (402 out_of_credits): no retry, not counted, agent message, 1 notice per chat per hour (owners/admins only), Connect still works
    fake.setOutOfCredits(true);
    const callsBefore402 = fake.calls.length;
    const statsBefore402 = (await owner.get("/api/catalog/status")).json.callsToday;
    const m402a = (await owner.post(`/api/chats/${chat.id}/messages`, { body: '!tool pipedrive_list_deals {}' })).json.message;
    const r402a = await agentReply(owner, chat.id, pip.id, m402a.ts);
    assert.match(r402a.body, /The workspace is out of AI credits, so I could not run pipedrive_list_deals\. An owner can top up in Settings, Credits\./);

    const execs402 = fake.calls.slice(callsBefore402).filter((c) => c.url.includes("/tools/execute/"));
    assert.equal(execs402.length, 1, "402 out_of_credits must NOT be retried");
    assert.equal((await owner.get("/api/catalog/status")).json.callsToday, statsBefore402, "failed 402 call must not be counted");
    assert.equal((await owner.get("/api/catalog/status")).json.outOfCredits, true);

    // Second 402 in the same chat within 1 hour must NOT post a second notice
    const m402b = (await owner.post(`/api/chats/${chat.id}/messages`, { body: '!tool pipedrive_list_deals {}' })).json.message;
    await agentReply(owner, chat.id, pip.id, m402b.ts);

    const ownerMsgs = (await owner.get(`/api/chats/${chat.id}/messages`)).json.messages as any[];
    const ownerNotices = ownerMsgs.filter((m) => m.kind === "system" && m.meta?.reason === "out_of_credits");
    assert.equal(ownerNotices.length, 1, "at most one out-of-credits chat notice per chat per hour");

    // Regular member in the same chat does NOT see the owner-only out-of-credits notice
    const memberMsgs = (await member.get(`/api/chats/${chat.id}/messages`)).json.messages as any[];
    assert.equal(memberMsgs.filter((m) => m.kind === "system" && m.meta?.reason === "out_of_credits").length, 0, "member must not see owner-only credit notice");

    // While out of credits, browsing and connecting STILL work
    const browseWhileEmpty = await owner.get("/api/catalog?q=hacker");
    assert.equal(browseWhileEmpty.status, 200);
    assert.ok(browseWhileEmpty.json.apps.some((a: any) => a.slug === "hackernews"));
    const hnWhileEmpty = await builder.post("/api/catalog/connect", { slug: "hackernews", identity: "agent" });
    assert.equal(hnWhileEmpty.status, 200);

    // Restore credits -> next successful tool call clears outOfCredits
    fake.setOutOfCredits(false);
    const mOk = (await owner.post(`/api/chats/${chat.id}/messages`, { body: '!tool pipedrive_list_deals {}' })).json.message;
    await agentReply(owner, chat.id, pip.id, mOk.ts);
    assert.equal((await owner.get("/api/catalog/status")).json.outOfCredits, false);

    // 6. Ownership 404 on execute marks connection needs_reconnect
    fake.setOwnership404(true);
    const m404 = (await owner.post(`/api/chats/${chat.id}/messages`, { body: '!tool pipedrive_list_deals {}' })).json.message;
    const r404 = await agentReply(owner, chat.id, pip.id, m404.ts);
    assert.match(r404.body, /needs reconnecting/i);
    const pConnAfter404 = (await builder.get("/api/connections")).json.connections.find((c: any) => c.id === pipedriveConnId);
    assert.equal(pConnAfter404.status, "needs_reconnect");
    fake.setOwnership404(false);

    // 7. 403 catalog_unavailable marks catalog unavailable with gateway's message, and Refresh recovers
    fake.setCatalogUnavailableMsg("Activate your trial or paid plan to use the app catalog.");
    const refFail = await builder.post("/api/catalog/refresh");
    assert.equal(refFail.status, 400);
    const stUnavail = await owner.get("/api/catalog/status");
    assert.equal(stUnavail.json.unavailable, true);
    assert.match(stUnavail.json.unavailableReason, /Activate your trial or paid plan/);
    assert.equal((await builder.post("/api/catalog/connect", { slug: "hackernews" })).status, 400);

    fake.setCatalogUnavailableMsg("");
    fake.setPricePerCallEur(0.02);
    const refOk = await builder.post("/api/catalog/refresh");
    assert.equal(refOk.status, 200);
    assert.equal(refOk.json.status.unavailable, false);
    assert.equal(refOk.json.status.pricePerCallEur, 0.02);

    // 8. Token hygiene: managed token NEVER leaked in API responses, tool log or DB
    for (const ep of ["/api/catalog/status", "/api/catalog", "/api/connections", "/api/toollog", "/api/settings", "/api/state"]) {
      const r = await owner.get(ep);
      assert.ok(!JSON.stringify(r.json).includes(MANAGED_TOKEN), `managed token leaked in ${ep}`);
    }
    const allToolLogs = h.app.db.prepare("SELECT * FROM tool_calls").all();
    assert.ok(!JSON.stringify(allToolLogs).includes(MANAGED_TOKEN), "managed token leaked in tool_calls");
    assert.equal((await owner.get("/api/toollog/verify")).json.ok, true);
  } finally {
    await h.close();
    await fake.close();
  }
});

test("managed catalog: _meta failure marks catalog temporarily unavailable without guessing a price", async () => {
  const MANAGED_TOKEN = "cctok_meta_fail_test_12345";
  const fake = await startFakeComposio("unused", undefined, {
    managedToken: MANAGED_TOKEN,
    metaFail: true,
  });
  const h = await startApp({
    composioManagedUrl: fake.apiBase,
    composioManagedToken: MANAGED_TOKEN,
    composioLogoHost: fake.logoHost,
    composioRetryBaseMs: 10,
  });
  try {
    const owner = await setupOwner(h);
    const st = await owner.get("/api/catalog/status");
    assert.equal(st.status, 200);
    assert.equal(st.json.managed, true);
    assert.equal(st.json.unavailable, true);
    assert.equal(st.json.pricePerCallEur, null, "must never guess a price when _meta fails");
    assert.match(st.json.unavailableReason, /temporarily unavailable/i);
    const list = await owner.get("/api/catalog");
    assert.equal(list.json.unavailable, true);
    assert.deepEqual(list.json.apps, []);

    // Recover when _meta comes back up
    fake.setMetaFail(false);
    const ref = await owner.post("/api/catalog/refresh");
    assert.equal(ref.status, 200);
    assert.equal(ref.json.status.unavailable, false);
    assert.equal(ref.json.status.pricePerCallEur, 0.01);
  } finally {
    await h.close();
    await fake.close();
  }
});

test("managed catalog: when the hosting service refuses, the card and the agent say the true reason and don't suggest trying again", async () => {
  const MANAGED_TOKEN = "cctok_refused_test_12345";
  const fake = await startFakeComposio("unused", undefined, {
    managedToken: MANAGED_TOKEN,
    catalogUnavailableMsg: "The app catalog requires an active trial or paid subscription.",
  });
  const h = await startApp({ composioManagedUrl: fake.apiBase, composioManagedToken: MANAGED_TOKEN, composioLogoHost: fake.logoHost, composioRetryBaseMs: 10 });
  try {
    const owner = await setupOwner(h);
    const pip = await mockAgent(owner, "pip");
    const chat = (await owner.post("/api/chats", { dmAgent: pip.id })).json.chat;
    const ask = async (app: string) => {
      const m = (await owner.post(`/api/chats/${chat.id}/messages`, { body: `!tool app_connect {"app":"${app}"}` })).json.message;
      return (await agentReply(owner, chat.id, pip.id, m.ts)).body as string;
    };
    for (const said of [await ask("gmail"), await ask("trello")]) {
      assert.match(said, /Connecting apps needs an active trial or a paid plan\. The owner of this workspace can start one/);
      assert.doesNotMatch(said, /try again|few minutes|can't be reached/i);
    }
    const card = (await owner.get(`/api/chats/${chat.id}/messages`)).json.messages.find((m: any) => m.kind === "connect");
    const step = async () => (await owner.get(`/api/setup-cards/${card.id}/step`)).json.step;
    assert.match((await step()).text, /active trial or a paid plan/);

    // another reason is passed on as it is
    fake.setCatalogUnavailableMsg("The app catalog is only available for active workspaces.");
    await h.app.composio.fetchMeta();
    assert.match((await step()).text, /not open to this workspace: The app catalog is only available for active workspaces\./);

    // only away for a moment: then trying again is right
    fake.setCatalogUnavailableMsg("");
    fake.setMetaFail(true);
    await h.app.composio.fetchMeta();
    assert.match((await step()).text, /can't be reached right now\. Try again in a few minutes/);

    // once it is open again, pressing Try again is enough (checked again after a minute)
    fake.setMetaFail(false);
    (h.app.composio as any).metaTriedAt -= 60_000;
    assert.equal((await step()).way, "catalog");
  } finally {
    await h.close();
    await fake.close();
  }
});
