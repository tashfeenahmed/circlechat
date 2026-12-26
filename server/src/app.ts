// SPDX-License-Identifier: AGPL-3.0-only
// Wires everything together. Used by the server entry point and by tests.
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { openDb, getSetting, setSetting, json, type DB } from "./db.ts";
import { Vault, token } from "./crypto.ts";
import { Bus } from "./bus.ts";
import { Services } from "./services.ts";
import { Gateway } from "./gateway.ts";
import { AgentRuntime } from "./agents/runtime.ts";
import { ENGINES, dockerfileFor, REPO_ROOT, type EngineContext, type LaunchSpec, type ModelProvider } from "./agents/engines.ts";
import { Triggers } from "./triggers.ts";
import { PushService } from "./push.ts";
import { SlackBridge } from "./bridges/slack.ts";
import { TelegramManager, defaultPublicBaseUrl } from "./bridges/telegram.ts";
import { ChatApps } from "./bridges/chatApps.ts";
import { hosting, hostingFetch } from "./hosting.ts";
import { MailboxManager, type MailClientFactory } from "./bridges/mailbox.ts";
import { maxUploadBytes } from "./files.ts";
import { PageStore } from "./pages.ts";
import { SkillStore } from "./skills.ts";
import { JwksCache } from "./oauth.ts";
import { BrowserManager } from "./browser/manager.ts";
import type { BrowserBackend } from "./browser/types.ts";
import { LoginVault } from "./logins.ts";
import { ComposioService } from "./composio.ts";
import { AppEvents } from "./events.ts";
import { WebSearch, type BuiltinSearch, type SearchProviderId } from "./websearch.ts";
import type { WatchDeps } from "./watch.ts";
import { SetupCards } from "./setupCards.ts";

const execFileP = promisify(execFile);

export interface AppConfig {
  dataDir: string;
  masterKey: string; // base64url, 32 bytes
  idleSleepMs?: number;
  turnTimeoutMs?: number;
  sessionOpenTimeoutMs?: number;
  /** Test seam only: override engine launch command to simulate failing or wedged engines. */
  engineLaunchOverride?: (engineId: string, ctx: EngineContext) => LaunchSpec | undefined;
  approvalTtlMs?: number;
  /** how long an agent waits on an approval card before it goes on with other things */
  approvalPatienceMs?: number;
  /** honour X-Forwarded-Proto/Host from a TLS reverse proxy (CIRCLECHAT_TRUST_PROXY=1) */
  trustProxy?: boolean;
  /** start the most recently used agents at boot so the first reply is quick */
  warmOnBoot?: boolean;
  /** max upload size in MB (default 25, env CIRCLECHAT_MAX_UPLOAD_MB) */
  maxUploadMb?: number;
  /** injectable fetch seam for OAuth token/JWKS/API calls in tests */
  oauthFetch?: typeof fetch;
  /** Telegram long-poll timeout in seconds (default 25; shorter in tests) */
  telegramPollTimeoutSec?: number;
  /** Telegram error backoff base in ms (default 1000; shorter in tests) */
  telegramBackoffBaseMs?: number;
  /** Test seam: Slack Web API base for one-click Slack. */
  slackApiUrl?: string;
  /** Test seam: first wait before Slack is connected again. */
  slackReconnectMs?: number;
  /** Mailbox poll interval in ms (default 2 minutes) */
  mailPollIntervalMs?: number;
  /** Mailbox OAuth refresh lead time in ms (default 2 minutes; shorter in tests) */
  mailOAuthRefreshWindowMs?: number;
  /** Injected IMAP/SMTP client factory (for tests) */
  mailClientFactory?: MailClientFactory;
  /** agent network egress policy (shared with agent browsers) */
  egressMode?: "open" | "none" | "allowlist";
  egressAllow?: string[];
  /** Test/demo seam only: pluggable browser backend (never settable via config or API). */
  browserBackend?: BrowserBackend;
  /** Test-only timeout overrides for the browser manager. */
  browserIdleMs?: number;
  browserSlotWaitMs?: number;
  browserControlIdleMs?: number;
  browserAskTimeoutMs?: number;
  browserBuildDelayMs?: number;
  browserBuildRetryBaseMs?: number;
  browserBuildWaitMs?: number;
  /** Test seams for the Composio app catalog. */
  composioBaseUrl?: string;
  composioManagedUrl?: string;
  composioManagedToken?: string;
  composioMetaRefreshIntervalMs?: number;
  composioLogoHost?: string;
  composioFetch?: typeof fetch;
  /** fetch seam for skill imports from GitHub (tests) */
  skillsFetch?: typeof fetch;
  composioRetryBaseMs?: number;
  composioEnvKey?: () => string;
  /** Test seams for web search. */
  searchBuiltin?: BuiltinSearch | null;
  searchProviderBase?: Partial<Record<SearchProviderId, string>>;
  searchAllowLoopback?: boolean;
  searchWatchDeps?: WatchDeps;
  /** Test seams for app events. */
  eventBatchMs?: number;
  eventPollMs?: number;
  eventTickMs?: number;
}

export interface StoredProvider {
  id: string;
  kind: ModelProvider["kind"];
  baseUrl: string;
  secretId: string; // "" = no key
  models: string[];
  label: string;
}

export class App {
  db: DB;
  bus = new Bus();
  vault: Vault;
  svc: Services;
  pages: PageStore;
  skills: SkillStore;
  gateway: Gateway;
  runtime: AgentRuntime;
  triggers: Triggers;
  push: PushService;
  browser: BrowserManager;
  logins: LoginVault;
  composio: ComposioService;
  web: WebSearch;
  events: AppEvents;
  setup: SetupCards;
  bridges = new Map<string, SlackBridge>();
  telegram: TelegramManager;
  chatApps: ChatApps;
  mailboxes: MailboxManager;
  engineJobs = new Map<string, { state: "running" | "done" | "error"; log: string }>();
  jwksCache = new JwksCache();
  oauthFetch: typeof fetch;
  private orphanTimer?: NodeJS.Timeout;
  private searchTimer?: NodeJS.Timeout;
  private bootPromise?: Promise<void>;
  private stopped = false;

  get isStopped(): boolean {
    return this.stopped;
  }

  cfg: AppConfig;

  constructor(cfg: AppConfig) {
    this.cfg = cfg;
    this.oauthFetch = cfg.oauthFetch ?? fetch;
    this.db = openDb(join(cfg.dataDir, "circlechat.db"));
    this.vault = new Vault(cfg.masterKey);
    this.svc = new Services(this.db, this.bus);
    this.pages = new PageStore(this.db, this.svc, this.bus);
    this.skills = new SkillStore(this.db, this.svc, this.bus);
    this.gateway = new Gateway(this.db, this.svc, this.vault, {
      approvalTimeoutMs: cfg.approvalTtlMs,
      approvalPatienceMs: cfg.approvalPatienceMs,
      dataDir: cfg.dataDir,
      maxUploadBytes: maxUploadBytes(cfg.maxUploadMb),
    });
    this.gateway.pages = this.pages;
    this.gateway.skills = this.skills;
    this.runtime = new AgentRuntime(this.db, this.svc, this.gateway, this.bus, {
      dataDir: cfg.dataDir,
      idleSleepMs: cfg.idleSleepMs ?? 15 * 60_000,
      turnTimeoutMs: cfg.turnTimeoutMs ?? 20 * 60_000,
      sessionOpenTimeoutMs: cfg.sessionOpenTimeoutMs,
      engineLaunchOverride: cfg.engineLaunchOverride,
      providers: () => this.providers(true) as ModelProvider[],
      workspaceName: () => getSetting(this.db, "workspace_name") ?? "CircleChat",
    });
    this.runtime.approvalTtlMs = cfg.approvalTtlMs;
    this.triggers = new Triggers(this.db, this.svc);
    this.triggers.onSoon = (agentId, chatId) => void this.runtime.warmInTurn(agentId, chatId);
    this.gateway.triggers = this.triggers;
    const isHosted = () => {
      const h = json<{ consoleUrl?: string; instanceId?: string; secretId?: string }>(getSetting(this.db, "hosting") ?? "", {});
      return !!(h.consoleUrl && h.instanceId && h.secretId);
    };
    this.push = new PushService(this.db, this.svc, this.gateway);
    this.gateway.getOAuthFetch = () => this.oauthFetch;
    this.telegram = new TelegramManager(this.db, this.svc, this.bus, this.gateway, {
      dataDir: cfg.dataDir,
      maxUploadBytes: maxUploadBytes(cfg.maxUploadMb),
      pollTimeoutSec: cfg.telegramPollTimeoutSec,
      backoffBaseMs: cfg.telegramBackoffBaseMs,
      publicBaseUrl: () => defaultPublicBaseUrl(this.db, this.gateway.publicUrl),
    });
    this.chatApps = new ChatApps(this.db, this.svc, this.bus, this.gateway, {
      hosting: () => hosting(this),
      call: (path, init) => hostingFetch(this, path, { ...init, timeoutMs: 20_000 }),
      publicBaseUrl: () => defaultPublicBaseUrl(this.db, this.gateway.publicUrl),
      slackApiUrl: cfg.slackApiUrl,
      slackReconnectMs: cfg.slackReconnectMs,
    });
    this.mailboxes = new MailboxManager(this.db, this.svc, this.bus, this.vault, {
      dataDir: cfg.dataDir,
      maxUploadBytes: maxUploadBytes(cfg.maxUploadMb),
      pollIntervalMs: cfg.mailPollIntervalMs,
      oauthRefreshWindowMs: cfg.mailOAuthRefreshWindowMs,
      clientFactory: cfg.mailClientFactory,
      getOAuthFetch: () => this.oauthFetch,
      isHosted,
    });
    this.gateway.mailboxes = this.mailboxes;
    this.browser = new BrowserManager(this.db, this.svc, this.bus, {
      dataDir: cfg.dataDir,
      isHosted,
      egressMode: cfg.egressMode,
      egressAllow: cfg.egressAllow,
      backend: cfg.browserBackend,
      idleMsOverride: cfg.browserIdleMs,
      slotWaitMs: cfg.browserSlotWaitMs,
      controlIdleMs: cfg.browserControlIdleMs,
      askPersonTimeoutMs: cfg.browserAskTimeoutMs,
      buildDelayMs: cfg.browserBuildDelayMs,
      buildRetryBaseMs: cfg.browserBuildRetryBaseMs,
      buildWaitMs: cfg.browserBuildWaitMs,
    });
    this.gateway.browser = this.browser;
    this.logins = new LoginVault(this.db, this.vault);
    this.gateway.logins = this.logins;
    this.composio = new ComposioService(this.db, this.vault, {
      dataDir: cfg.dataDir,
      baseUrl: cfg.composioBaseUrl,
      managedUrl: cfg.composioManagedUrl,
      managedToken: cfg.composioManagedToken,
      metaRefreshIntervalMs: cfg.composioMetaRefreshIntervalMs,
      logoHost: cfg.composioLogoHost,
      fetchImpl: cfg.composioFetch,
      retryBaseMs: cfg.composioRetryBaseMs,
      getEnvKey: cfg.composioEnvKey,
    });
    this.gateway.composio = this.composio;
    this.web = new WebSearch(this.db, {
      isHosted,
      getSecret: (sid) => this.gateway.getSecret(sid),
      putSecret: (name, value) => this.gateway.putSecret(name, value),
      deleteSecret: (sid) => this.gateway.deleteSecret(sid),
      scope: cfg.dataDir,
      ...(cfg.egressMode ? { egress: () => ({ mode: cfg.egressMode!, allow: cfg.egressAllow ?? [] }) } : {}),
      watchDeps: () => cfg.searchWatchDeps ?? {},
      builtin: cfg.searchBuiltin,
      providerBase: cfg.searchProviderBase,
      allowLoopback: cfg.searchAllowLoopback,
    });
    this.gateway.web = this.web;
    this.events = new AppEvents({
      db: this.db,
      svc: this.svc,
      triggers: this.triggers,
      gateway: this.gateway,
      composio: this.composio,
      isHosted,
      publicBaseUrl: () => defaultPublicBaseUrl(this.db, this.gateway.publicUrl),
      batchMs: cfg.eventBatchMs,
      pollMs: cfg.eventPollMs,
    });
    this.gateway.events = this.events;
    this.setup = new SetupCards(this.db, this.svc, this.gateway, this.composio);
    this.gateway.setup = this.setup;
  }

  start(): void {
    this.stopped = false;
    // leftovers from a crash go first, then queued work and the warm-up start fresh containers
    const swept = this.cfg.warmOnBoot
      ? Promise.all([this.runtime.sweepContainers().catch(() => 0), this.browser.sweepOrphans().catch(() => 0)]).then(([a, b]) => a + b)
      : Promise.resolve(0);
    const bootSweep = swept
      .then((n) => {
        if (this.stopped) return;
        if (n) console.log(`Removed ${n} agent container${n === 1 ? "" : "s"} left from the last run.`);
        this.runtime.resume();
        if (this.cfg.warmOnBoot && !this.stopped) return this.runtime.warmRecent().catch(() => undefined);
      })
      .catch(() => {});
    this.triggers.start();
    this.events.start(this.cfg.eventTickMs);
    this.push.start();
    const bootBridges = this.startBridges().catch(() => {});
    this.bootPromise = Promise.all([bootSweep, bootBridges]).then(() => undefined);
    this.telegram.startAll();
    this.chatApps.start();
    this.mailboxes.startAll();
    this.composio.start();
    this.browser.start();
    this.svc.cleanupOrphanFiles(this.cfg.dataDir);
    this.orphanTimer = setInterval(() => {
      if (!this.stopped) this.svc.cleanupOrphanFiles(this.cfg.dataDir);
    }, 3600_000);
    this.orphanTimer.unref();
    // Hosted: fetch CircleChat's own search ahead of the first question, a while after start-up.
    if (this.cfg.warmOnBoot && this.web.builtin && hosting(this)) {
      this.searchTimer = setTimeout(() => {
        if (!this.stopped && this.web.canSearch()) void this.web.builtin?.prepare().catch(() => {});
      }, 3 * 60_000);
      this.searchTimer.unref();
    }
  }
  async stop(): Promise<void> {
    // 1. Stop accepting new work and clear periodic timers first.
    this.stopped = true;
    clearInterval(this.orphanTimer);
    this.orphanTimer = undefined;
    clearTimeout(this.searchTimer);
    this.runtime.beginShutdown();
    this.push.beginStop();
    this.triggers.stop();
    this.browser.beginShutdown();
    for (const b of this.bridges.values()) b.stop();

    // 2. Abort and await in-flight deliveries, gateway waiters, browser, push, pollers, watches and catalog tasks.
    await this.runtime.shutdown();
    await this.gateway.closeAll();
    await this.browser.shutdown({ permanent: true });
    await Promise.all([
      this.push.stop(),
      this.triggers.shutdown(),
      this.telegram.stopAll(),
      this.chatApps.stop(),
      this.mailboxes.stopAll(),
      this.composio.stop(),
      this.web.stop(),
      this.events.stop(),
      this.bootPromise?.catch(() => {}),
    ]);

    // 3. Close the database only after every worker and timer has settled.
    try {
      this.db.close();
    } catch {}
  }

  // ---------------------------------------------------------------- model providers (keys live in the vault)
  providers(decrypt = false): (StoredProvider | ModelProvider)[] {
    const list = json<StoredProvider[]>(getSetting(this.db, "providers"), []);
    if (!decrypt) return list.map((p) => ({ ...p, hasKey: !!p.secretId, secretId: undefined }) as any);
    return list.map((p) => ({ id: p.id, kind: p.kind, baseUrl: p.baseUrl, models: p.models, apiKey: p.secretId ? this.gateway.getSecret(p.secretId) : "" }));
  }
  upsertProvider(p: { id: string; kind: ModelProvider["kind"]; baseUrl: string; apiKey?: string; models: string[]; label?: string }): void {
    const list = json<StoredProvider[]>(getSetting(this.db, "providers"), []);
    const existing = list.find((x) => x.id === p.id);
    let secretId = existing?.secretId ?? "";
    if (p.apiKey !== undefined) {
      if (secretId) this.gateway.deleteSecret(secretId);
      secretId = p.apiKey ? this.gateway.putSecret(`provider:${p.id}`, p.apiKey) : "";
    }
    const next: StoredProvider = { id: p.id, kind: p.kind, baseUrl: p.baseUrl, models: p.models, secretId, label: p.label ?? p.id };
    setSetting(this.db, "providers", JSON.stringify([...list.filter((x) => x.id !== p.id), next]));
  }
  removeProvider(pid: string): void {
    const list = json<StoredProvider[]>(getSetting(this.db, "providers"), []);
    const p = list.find((x) => x.id === pid);
    if (p?.secretId) this.gateway.deleteSecret(p.secretId);
    setSetting(this.db, "providers", JSON.stringify(list.filter((x) => x.id !== pid)));
  }

  // ---------------------------------------------------------------- engines
  async engineStatus(): Promise<any[]> {
    const out: any[] = [];
    for (const e of ENGINES) {
      if (e.id.startsWith("mock")) continue;
      let installed = false,
        version = "";
      if (e.image) {
        try {
          const { stdout } = await execFileP("docker", ["image", "inspect", e.image, "--format", '{{index .Config.Labels "circlechat.engine.version"}}'], {
            timeout: 5000,
          });
          installed = true;
          version = stdout.trim();
        } catch {}
      }
      const agents = this.svc
        .agents()
        .filter((a) => a.engine === e.id)
        .map((a) => a.id);
      out.push({
        id: e.id,
        name: e.name,
        vendor: e.vendor,
        description: e.description,
        protocol: e.protocol,
        image: e.image,
        installed,
        version,
        dockerfile: !!dockerfileFor(e.id),
        agents,
        job: this.engineJobs.get(e.id) ?? null,
        providerKinds: e.providerKinds,
      });
    }
    return out;
  }
  installEngine(eid: string): void {
    const e = ENGINES.find((x) => x.id === eid);
    const df = dockerfileFor(eid);
    if (!e || !df) throw new Error("no Dockerfile for that engine");
    if (this.engineJobs.get(eid)?.state === "running") return;
    const job = { state: "running" as const, log: "" };
    this.engineJobs.set(eid, job);
    const p = execFile("docker", ["build", "-t", e.image, "-f", df, join(REPO_ROOT, "engines", eid)], { maxBuffer: 50 * 1024 * 1024 });
    const add = (s: string) => (job.log = (job.log + s).slice(-20000));
    p.stdout?.on("data", add);
    p.stderr?.on("data", add);
    p.on("exit", (code) => this.engineJobs.set(eid, { state: code === 0 ? "done" : "error", log: job.log }));
  }

  // ---------------------------------------------------------------- bridges
  async startBridges(): Promise<void> {
    const rows = this.db.prepare("SELECT * FROM bridges WHERE enabled = 1 AND kind = 'slack'").all() as any[];
    for (const r of rows) await this.startBridge(r.id).catch(() => {});
  }
  async startBridge(bid: string): Promise<void> {
    const r = this.db.prepare("SELECT * FROM bridges WHERE id = ?").get(bid) as any;
    if (!r) throw new Error("no such bridge");
    this.bridges.get(bid)?.stop();
    const cfg = json<any>(r.config, {});
    const tokens = JSON.parse(this.gateway.getSecret(r.secret_id));
    const b = new SlackBridge(
      { id: r.id, chatId: r.chat_id, channel: r.external_id, botToken: tokens.botToken, appToken: tokens.appToken, apiBase: cfg.apiBase },
      this.svc,
      this.bus,
      (aid) => this.svc.agent(aid)?.name ?? "Agent",
    );
    this.bridges.set(bid, b);
    await b.start();
  }
}

export function newMasterKey(): string {
  return token(32);
}
