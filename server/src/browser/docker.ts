// SPDX-License-Identifier: AGPL-3.0-only
// Docker backend for per-agent Chromium browsers.
// Builds browser and proxy images on demand (tagged by folder hash like egress.ts),
// isolates each browser container on its own --internal Docker network behind a
// filtering forward proxy, and relays control calls over 127.0.0.1 with bearer auth.
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import { REPO_ROOT } from "../agents/engines.ts";
import { token } from "../crypto.ts";
import type {
  BrowserActionResult,
  BrowserBackend,
  BrowserFillCodeResult,
  BrowserFillLoginResult,
  BrowserImageCheck,
  BrowserInputEvent,
  BrowserInstance,
  BrowserPageInfo,
  BrowserReadResult,
  BrowserScreencastMode,
  BrowserScreenshotResult,
  BrowserStartOptions,
  BrowserTab,
} from "./types.ts";

const execFileP = promisify(execFile);
const defaultDockerExec = (args: string[], timeout = 60_000) =>
  execFileP("docker", args, { timeout, maxBuffer: 20 * 1024 * 1024 }).then((r) => r.stdout.trim());
const docker = defaultDockerExec;

let cachedPriorityTools: { nice: boolean; ionice: boolean } | null = null;
function detectPriorityTools(): { nice: boolean; ionice: boolean } {
  if (cachedPriorityTools) return cachedPriorityTools;
  const has = (bin: string) => {
    try {
      const r = spawnSync("which", [bin], { stdio: "ignore", timeout: 1_000 });
      return r.status === 0;
    } catch {
      return false;
    }
  };
  cachedPriorityTools = {
    nice: process.platform !== "win32" && has("nice"),
    ionice: process.platform === "linux" && has("ionice"),
  };
  return cachedPriorityTools;
}

/** Wrap a command with lowest CPU/IO priority (`ionice -c3` and/or `nice -n 19`) where available. */
export function wrapLowPriority(
  cmd: string,
  args: string[],
  tools: { nice: boolean; ionice: boolean } = detectPriorityTools(),
): { cmd: string; args: string[] } {
  let c = cmd;
  let a = [...args];
  if (tools.nice) {
    a = ["-n", "19", c, ...a];
    c = "nice";
  }
  if (tools.ionice) {
    a = ["-c3", c, ...a];
    c = "ionice";
  }
  return { cmd: c, args: a };
}

function defaultDockerBuild(
  args: string[],
  opts: { timeoutMs: number; signal?: AbortSignal; lowPriority?: boolean },
): Promise<void> {
  if (opts.signal?.aborted) {
    return Promise.reject(new Error("Build cancelled."));
  }
  const wrapped = opts.lowPriority ? wrapLowPriority("docker", args) : { cmd: "docker", args };
  return new Promise<void>((resolve, reject) => {
    const proc = spawn(wrapped.cmd, wrapped.args, { stdio: ["ignore", "pipe", "pipe"] });
    let tail = "";
    const keep = (chunk: Buffer | string) => {
      tail = (tail + String(chunk)).slice(-1200);
    };
    proc.stdout?.on("data", keep);
    proc.stderr?.on("data", keep);

    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;

    const killChild = () => {
      try {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGTERM");
      } catch {}
      clearTimeout(killTimer);
      killTimer = setTimeout(() => {
        try {
          if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
        } catch {}
      }, 500);
      killTimer.unref();
    };

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", onAbort);
    };

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve();
    };

    const onAbort = () => {
      killChild();
      finish(new Error("Build cancelled."));
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    timeoutTimer = setTimeout(() => {
      killChild();
      finish(new Error("Docker build timed out."));
    }, opts.timeoutMs);
    timeoutTimer.unref();

    proc.once("error", (e) => finish(e));
    proc.once("exit", (code, sig) => {
      if (code === 0) finish();
      else {
        const lastLine =
          tail
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean)
            .slice(-2)
            .join(" ")
            .slice(0, 240) || `exit ${code ?? sig ?? "error"}`;
        finish(new Error(`Docker build failed (${lastLine})`));
      }
    });
  });
}

export interface DockerBrowserTestHooks {
  /** host -> ip overrides inside the filtering proxy (e.g. to prove DNS rebinding is blocked) */
  dnsMap?: Record<string, string>;
  /** hostnames allowed to resolve to private IPs (only for local test login containers) */
  allowPrivateHosts?: string[];
  /** extra TCP ports allowed through proxy in tests */
  allowPorts?: number[];
  /** accept self-signed HTTPS certs in local test login container */
  ignoreHttpsErrors?: boolean;
  /** attach proxy container to an extra Docker network (e.g. a local test server network) */
  extraProxyNetwork?: string;
}

export interface DockerBrowserOptions {
  scope: string;
  egressMode?: "open" | "none" | "allowlist";
  egressAllow?: string[];
  /** Test-only hooks (never wired from env, settings or API). */
  testHooks?: DockerBrowserTestHooks;
  /** Test-only override for the browser/ folder path. */
  browserDir?: string;
  /** Test-only seam to intercept docker CLI reads/removals without running real Docker. */
  dockerExec?: (args: string[], timeoutMs?: number) => Promise<string>;
  /** Test-only seam to intercept docker build invocations. */
  dockerBuild?: (args: string[], opts: { timeoutMs: number; signal?: AbortSignal; lowPriority?: boolean }) => Promise<void>;
}

function hashFiles(dir: string, names: string[]): string {
  const h = createHash("sha256");
  for (const n of names) {
    h.update(n);
    h.update(readFileSync(join(dir, n)));
  }
  return h.digest("hex").slice(0, 12);
}

export function browserVolumeName(agentId: string): string {
  return `cc-${agentId.toLowerCase().replace(/[^a-z0-9]/g, "")}-browser`;
}

function nonRootUidGid(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
  const gid = typeof process.getgid === "function" ? process.getgid() : 1000;
  return uid === 0 ? "1000:1000" : `${uid}:${gid}`;
}

class DockerBrowserInstance implements BrowserInstance {
  readonly sandbox: boolean;
  readonly containerName: string;
  private networkName: string;
  private proxyName: string;
  private ctlPort: number;
  private ctlToken: string;
  private bearerToken: string;
  private closed = false;
  private screencastReq?: http.ClientRequest;
  private screencastListeners = new Set<(jpeg: Buffer) => void>();
  private screencastMode: BrowserScreencastMode = "panel";

  constructor(cfg: {
    containerName: string;
    networkName: string;
    proxyName: string;
    ctlPort: number;
    ctlToken: string;
    bearerToken: string;
    sandbox: boolean;
  }) {
    this.containerName = cfg.containerName;
    this.networkName = cfg.networkName;
    this.proxyName = cfg.proxyName;
    this.ctlPort = cfg.ctlPort;
    this.ctlToken = cfg.ctlToken;
    this.bearerToken = cfg.bearerToken;
    this.sandbox = cfg.sandbox;
  }

  private async req<T = any>(method: "GET" | "POST", path: string, body?: unknown, timeoutMs = 45_000): Promise<T> {
    if (this.closed) throw new Error("browser is stopped");
    const url = `http://127.0.0.1:${this.ctlPort}/ctl/${this.containerName}${path}`;
    const res = await fetch(url, {
      method,
      headers: {
        "x-cc-proxy-token": this.ctlToken,
        authorization: `Bearer ${this.bearerToken}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data: any = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { error: text || `HTTP ${res.status}` };
    }
    if (!res.ok) throw new Error(data.error || `Browser error (${res.status})`);
    return data as T;
  }

  state() {
    return this.req<BrowserPageInfo & { tabs: BrowserTab[]; activeTab: number; sandbox?: boolean }>("GET", "/state");
  }
  open(url: string, newTab?: boolean) {
    return this.req<BrowserPageInfo>("POST", "/open", { url, newTab });
  }
  back() {
    return this.req<BrowserPageInfo>("POST", "/back", {});
  }
  reload() {
    return this.req<BrowserPageInfo>("POST", "/reload", {});
  }
  tabs() {
    return this.req<{ tabs: BrowserTab[]; activeTab: number }>("GET", "/tabs");
  }
  switchTab(tab: number) {
    return this.req<BrowserPageInfo>("POST", "/switch-tab", { tab });
  }
  closeTab(tab?: number) {
    return this.req<BrowserPageInfo>("POST", "/close-tab", { tab });
  }
  read(mode: "outline" | "text") {
    return this.req<BrowserReadResult>("POST", "/read", { mode });
  }
  click(ref: string) {
    return this.req<BrowserActionResult>("POST", "/click", { ref });
  }
  type(ref: string, text: string, submit?: boolean) {
    return this.req<BrowserActionResult>("POST", "/type", { ref, text, submit });
  }
  select(ref: string, value: string) {
    return this.req<BrowserActionResult>("POST", "/select", { ref, value });
  }
  press(key: string) {
    return this.req<BrowserPageInfo>("POST", "/press", { key });
  }
  scroll(direction: string, amount?: number) {
    return this.req<BrowserPageInfo>("POST", "/scroll", { direction, amount });
  }
  hover(ref: string) {
    return this.req<BrowserActionResult>("POST", "/hover", { ref });
  }
  upload(ref: string, filename: string, data: Buffer) {
    return this.req<BrowserActionResult>("POST", "/upload", { ref, filename, dataBase64: data.toString("base64") }, 60_000);
  }
  wait(kind: "load" | "text", text?: string, seconds?: number) {
    return this.req<BrowserPageInfo>("POST", "/wait", { for: kind, text, seconds }, Math.max(40_000, (seconds ?? 10) * 1000 + 10_000));
  }
  async screenshot(fullPage?: boolean): Promise<BrowserScreenshotResult> {
    const r = await this.req<{ url: string; title: string; pngBase64: string }>("POST", "/screenshot", { fullPage });
    return { url: r.url, title: r.title, png: Buffer.from(r.pngBase64, "base64") };
  }
  fillLogin(host: string, username: string, password: string, submit?: boolean) {
    return this.req<BrowserFillLoginResult>("POST", "/fill-login", { host, username, password, submit });
  }
  fillCode(host: string, code: string) {
    return this.req<BrowserFillCodeResult>("POST", "/fill-code", { host, code });
  }
  sendInput(ev: BrowserInputEvent) {
    return this.req<BrowserPageInfo>("POST", "/input", ev, 10_000);
  }

  subscribeScreencast(onFrame: (jpeg: Buffer) => void, mode: BrowserScreencastMode = "panel"): () => void {
    this.screencastMode = mode;
    this.screencastListeners.add(onFrame);
    if (!this.screencastReq && !this.closed) this.openScreencastStream();
    else if (this.screencastReq && !this.closed) this.setScreencastMode(mode);
    return () => {
      this.screencastListeners.delete(onFrame);
      if (this.screencastListeners.size === 0) this.closeScreencastStream();
    };
  }

  setScreencastMode(mode: BrowserScreencastMode): void {
    this.screencastMode = mode;
    if (this.closed || !this.screencastReq) return;
    void this.req("POST", "/screencast-mode", { mode }, 5_000).catch(() => {});
  }

  private openScreencastStream(): void {
    if (this.closed || this.screencastReq) return;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: this.ctlPort,
        method: "GET",
        path: `/ctl/${this.containerName}/screencast?mode=${this.screencastMode}`,
        headers: {
          "x-cc-proxy-token": this.ctlToken,
          authorization: `Bearer ${this.bearerToken}`,
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return;
        }
        let buf: Buffer = Buffer.alloc(0);
        res.on("data", (chunk: Buffer) => {
          buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
          while (buf.length >= 4) {
            const len = buf.readUInt32BE(0);
            if (len === 0 || len > 5 * 1024 * 1024) {
              req.destroy();
              return;
            }
            if (buf.length < 4 + len) break;
            const frame = buf.subarray(4, 4 + len);
            buf = buf.subarray(4 + len);
            for (const fn of [...this.screencastListeners]) fn(frame);
          }
        });
        res.on("end", () => {
          if (this.screencastReq === req) this.screencastReq = undefined;
        });
        res.on("error", () => {
          if (this.screencastReq === req) this.screencastReq = undefined;
        });
      },
    );
    req.on("error", () => {
      if (this.screencastReq === req) this.screencastReq = undefined;
    });
    req.end();
    this.screencastReq = req;
  }

  private closeScreencastStream(): void {
    const req = this.screencastReq;
    this.screencastReq = undefined;
    try {
      req?.destroy();
    } catch {}
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.closeScreencastStream();
    this.screencastListeners.clear();
    // Let Chromium close by itself: it saves the newest sign-ins and unlocks the profile
    await docker(["stop", "-t", "5", this.containerName], 15_000).catch(() => {});
    await docker(["rm", "-f", this.containerName], 30_000).catch(() => {});
    await docker(["network", "disconnect", "-f", this.networkName, this.proxyName], 15_000).catch(() => {});
    await docker(["network", "rm", this.networkName], 15_000).catch(() => {});
  }
}

export class DockerBrowserBackend implements BrowserBackend {
  private opts: DockerBrowserOptions;
  private exec: (args: string[], timeoutMs?: number) => Promise<string>;
  private runBuild: (args: string[], opts: { timeoutMs: number; signal?: AbortSignal; lowPriority?: boolean }) => Promise<void>;
  private browserDir: string;
  private dockerOkCache?: { ok: boolean; at: number };
  private proxyInfo?: { name: string; ctlPort: number; ctlToken: string; configHash: string };
  private buildLock: Promise<unknown> = Promise.resolve();
  private buildingAll?: Promise<{ pruned: string[] }>;

  constructor(opts: DockerBrowserOptions) {
    this.opts = opts;
    this.exec = opts.dockerExec ?? defaultDockerExec;
    this.runBuild = opts.dockerBuild ?? defaultDockerBuild;
    this.browserDir = opts.browserDir ?? join(REPO_ROOT, "browser");
  }

  private serializedBuild<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.buildLock.then(fn, fn);
    this.buildLock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private expectedImageTags(): { browserImage: string; proxyImage: string } {
    const browserTag = hashFiles(this.browserDir, ["Dockerfile", "package.json", "ipfilter.mjs", "server.mjs"]);
    const proxyTag = hashFiles(this.browserDir, ["proxy.Dockerfile", "ipfilter.mjs", "proxy.mjs"]);
    return {
      browserImage: `circlechat/browser:${browserTag}`,
      proxyImage: `circlechat/browser-proxy:${proxyTag}`,
    };
  }

  async isAvailable(): Promise<{ ok: boolean; reason?: string }> {
    const nowMs = Date.now();
    if (this.dockerOkCache && nowMs - this.dockerOkCache.at < 15_000) {
      return this.dockerOkCache.ok ? { ok: true } : { ok: false, reason: "Docker is not available on this server." };
    }
    try {
      await this.exec(["info", "--format", "{{.ServerVersion}}"], 5_000);
      this.dockerOkCache = { ok: true, at: nowMs };
      return { ok: true };
    } catch {
      this.dockerOkCache = { ok: false, at: nowMs };
      return { ok: false, reason: "Docker is not available on this server." };
    }
  }

  async inspectImages(): Promise<BrowserImageCheck> {
    const { browserImage, proxyImage } = this.expectedImageTags();
    const [bId, pId] = await Promise.all([
      this.exec(["images", "-q", browserImage], 15_000).catch(() => ""),
      this.exec(["images", "-q", proxyImage], 15_000).catch(() => ""),
    ]);
    const browserReady = !!bId.trim();
    const proxyReady = !!pId.trim();
    return {
      ready: browserReady && proxyReady,
      browserReady,
      proxyReady,
      browserImage,
      proxyImage,
    };
  }

  /**
   * Remove old `circlechat/browser:*` and `circlechat/browser-proxy:*` tags that are
   * no longer current and not used by any running container.
   */
  async pruneOldImages(currentBrowserImage: string, currentProxyImage: string): Promise<string[]> {
    const keepTags = new Set([currentBrowserImage, currentProxyImage]);
    const inUseRefs = new Set<string>();
    const inUseIds = new Set<string>();
    try {
      const psRefs = await this.exec(["ps", "--no-trunc", "--format", "{{.Image}}"], 15_000);
      for (const line of psRefs.split("\n")) {
        const ref = line.trim();
        if (ref) inUseRefs.add(ref);
      }
      const runningIds = (await this.exec(["ps", "-q"], 15_000))
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      if (runningIds.length > 0) {
        const inspected = await this.exec(["inspect", "--format", "{{.Image}}", ...runningIds], 15_000).catch(() => "");
        for (const line of inspected.split("\n")) {
          const imgId = line.trim();
          if (imgId) inUseIds.add(imgId);
        }
      }
    } catch {
      // If we cannot inspect running containers safely, do not prune anything.
      return [];
    }

    const pruned: string[] = [];
    for (const repo of ["circlechat/browser", "circlechat/browser-proxy"]) {
      let out = "";
      try {
        out = await this.exec(["images", "--no-trunc", "--format", "{{.Repository}}:{{.Tag}} {{.ID}}", repo], 15_000);
      } catch {
        continue;
      }
      for (const line of out.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const [ref, imgId = ""] = trimmed.split(/\s+/);
        if (!ref || ref.endsWith(":<none>")) continue;
        if (keepTags.has(ref)) continue;
        if (inUseRefs.has(ref) || (imgId && inUseIds.has(imgId))) continue;
        try {
          await this.exec(["rmi", ref], 30_000);
          pruned.push(ref);
        } catch {
          // Image may still be referenced by a stopped container; skip quietly.
        }
      }
    }
    return pruned;
  }

  async buildImages(opts: { signal?: AbortSignal; lowPriority?: boolean; onStep?: (step: string) => void } = {}): Promise<{ pruned: string[] }> {
    if (this.buildingAll) return this.buildingAll;
    const lowPriority = opts.lowPriority !== false;
    const p = this.serializedBuild(async () => {
      if (opts.signal?.aborted) throw new Error("Build cancelled.");
      const check = await this.inspectImages();
      let builtAny = false;
      if (!check.proxyReady) {
        opts.onStep?.("Building browser proxy image");
        await this.runBuild(["build", "-t", check.proxyImage, "-f", join(this.browserDir, "proxy.Dockerfile"), this.browserDir], {
          timeoutMs: 10 * 60_000,
          signal: opts.signal,
          lowPriority,
        });
        builtAny = true;
      }
      if (opts.signal?.aborted) throw new Error("Build cancelled.");
      if (!check.browserReady) {
        opts.onStep?.("Building browser image");
        await this.runBuild(["build", "-t", check.browserImage, "-f", join(this.browserDir, "Dockerfile"), this.browserDir], {
          timeoutMs: 15 * 60_000,
          signal: opts.signal,
          lowPriority,
        });
        builtAny = true;
      }
      if (opts.signal?.aborted) throw new Error("Build cancelled.");
      const pruned = builtAny ? await this.pruneOldImages(check.browserImage, check.proxyImage) : [];
      return { pruned };
    }).finally(() => {
      this.buildingAll = undefined;
    });
    this.buildingAll = p;
    return p;
  }

  private async ensureBrowserImage(): Promise<string> {
    await this.buildImages({ lowPriority: false });
    return this.expectedImageTags().browserImage;
  }

  private async ensureProxyImage(): Promise<string> {
    await this.buildImages({ lowPriority: false });
    return this.expectedImageTags().proxyImage;
  }

  private async ensureProxy(egressMode: "open" | "none" | "allowlist", egressAllow: string[]): Promise<{ name: string; ctlPort: number; ctlToken: string }> {
    const proxyImage = await this.ensureProxyImage();
    const h = createHash("sha256").update(this.opts.scope).digest("hex").slice(0, 10);
    const name = `cc-bproxy-${h}`;
    const th = this.opts.testHooks;
    const cfgHash = createHash("sha256")
      .update(JSON.stringify({ proxyImage, egressMode, egressAllow, th: th ?? null }))
      .digest("hex")
      .slice(0, 12);

    if (this.proxyInfo && this.proxyInfo.configHash === cfgHash) {
      const st = await docker(["ps", "-q", "--filter", `name=^${name}$`, "--filter", "status=running"]).catch(() => "");
      if (st) return { name: this.proxyInfo.name, ctlPort: this.proxyInfo.ctlPort, ctlToken: this.proxyInfo.ctlToken };
    }

    await docker(["rm", "-f", name]).catch(() => {});
    // User-defined network ensures Docker's embedded DNS (127.0.0.11) is active in the proxy
    // so it can resolve browser container names on connected --internal networks.
    const proxyNet = `cc-bproxy-net-${h}`;
    if (!(await docker(["network", "ls", "-q", "--filter", `name=^${proxyNet}$`]))) {
      await docker(["network", "create", proxyNet]);
    }
    const ctlToken = token(24);
    const envArgs: string[] = [
      "-e", `MODE=${egressMode}`,
      "-e", `ALLOW=${egressAllow.join(",")}`,
      "-e", `CTL_TOKEN=${ctlToken}`,
    ];
    if (th?.dnsMap && Object.keys(th.dnsMap).length) {
      const encoded = Object.entries(th.dnsMap)
        .map(([k, v]) => `${k}=${v}`)
        .join(",");
      envArgs.push("-e", `TEST_DNS_MAP=${encoded}`);
    }
    if (th?.allowPrivateHosts?.length) envArgs.push("-e", `TEST_ALLOW_PRIVATE=${th.allowPrivateHosts.join(",")}`);
    if (th?.allowPorts?.length) envArgs.push("-e", `TEST_ALLOW_PORTS=${th.allowPorts.join(",")}`);

    await docker([
      "run", "-d",
      "--name", name,
      "--network", proxyNet,
      "--label", `circlechat.bproxy=${h}`,
      "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges",
      "--read-only",
      "--memory", "128m",
      "--pids-limit", "256",
      "-p", "127.0.0.1:0:3129",
      ...envArgs,
      proxyImage,
    ]);
    if (th?.extraProxyNetwork) {
      await docker(["network", "connect", th.extraProxyNetwork, name]);
    }
    const portLine = await docker(["port", name, "3129/tcp"]);
    const m = /:(\d+)\s*$/.exec(portLine.split("\n")[0] ?? "");
    if (!m) throw new Error(`could not determine browser proxy control port (${portLine})`);
    const ctlPort = Number(m[1]);

    // Wait for proxy healthz
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`http://127.0.0.1:${ctlPort}/healthz`, { signal: AbortSignal.timeout(1000) });
        if (r.ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }

    this.proxyInfo = { name, ctlPort, ctlToken, configHash: cfgHash };
    return { name, ctlPort, ctlToken };
  }

  async start(opts: BrowserStartOptions): Promise<BrowserInstance> {
    if (opts.egressMode === "none") {
      throw new Error("Browser is unavailable because agent network access is set to none.");
    }
    const [browserImage, proxy] = await Promise.all([this.ensureBrowserImage(), this.ensureProxy(opts.egressMode, opts.egressAllow)]);
    mkdirSync(opts.downloadsDir, { recursive: true, mode: 0o700 });

    const rand = Math.random().toString(36).slice(2, 8);
    const cleanHandle = opts.handle.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 20) || "agent";
    const containerName = `cc-browser-${cleanHandle}-${rand}`;
    const networkName = `cc-br-${opts.agentId.toLowerCase().replace(/[^a-z0-9]/g, "")}-${rand}`;
    const volumeName = browserVolumeName(opts.agentId);
    const bearerToken = token(24);
    const seccompPath = join(REPO_ROOT, "browser", "seccomp.json");

    // One browser per profile: a container left from before must be gone first
    const old = await docker(["ps", "-aq", "--filter", `label=circlechat.agent=${opts.agentId}`, "--filter", "label=circlechat.browser=1"]).catch(() => "");
    for (const cid of old.split("\n").map((x) => x.trim()).filter(Boolean)) await docker(["rm", "-f", cid]).catch(() => {});

    // Dedicated --internal network: browser container has ZERO direct route to host, internet, or other containers
    await docker(["network", "create", "--internal", "--label", `circlechat.browser.net=${opts.agentId}`, networkName]);
    try {
      await docker(["network", "connect", "--alias", "bproxy", networkName, proxy.name]);

      const th = this.opts.testHooks;
      const envArgs: string[] = [
        "-e", `CONTROL_TOKEN=${bearerToken}`,
        "-e", "PROXY_URL=http://bproxy:3128",
        "-e", `EGRESS_MODE=${opts.egressMode}`,
        "-e", `EGRESS_ALLOW=${opts.egressAllow.join(",")}`,
      ];
      if (th?.allowPrivateHosts?.length) envArgs.push("-e", `TEST_ALLOW_HOSTS=${th.allowPrivateHosts.join(",")}`);
      if (th?.ignoreHttpsErrors) envArgs.push("-e", "TEST_IGNORE_HTTPS_ERRORS=1");

      await docker([
        "run", "-d",
        "--init",
        "--name", containerName,
        "--network", networkName,
        // No outside DNS queries can leave the container; proxy resolves names itself
        "--dns", "127.0.0.1",
        "--memory", "1g",
        "--memory-swap", "1g",
        "--cpus", "1",
        "--pids-limit", "512",
        "--shm-size", "512m",
        "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges",
        "--security-opt", `seccomp=${seccompPath}`,
        "--read-only",
        "--tmpfs", "/tmp:rw,nosuid,nodev,size=128m",
        "--tmpfs", "/home/browser:rw,nosuid,nodev,size=64m",
        "--user", nonRootUidGid(),
        "--label", `circlechat.agent=${opts.agentId}`,
        "--label", "circlechat.browser=1",
        "-v", `${volumeName}:/data/profile`,
        "-v", `${opts.downloadsDir}:/data/downloads`,
        ...envArgs,
        browserImage,
      ]);

      // Wait for control server + Chromium to become ready
      let sandbox = true;
      const deadline = Date.now() + 30_000;
      let ready = false;
      let lastProbe = "";
      while (Date.now() < deadline) {
        try {
          const r = await fetch(`http://127.0.0.1:${proxy.ctlPort}/ctl/${containerName}/healthz`, {
            headers: { "x-cc-proxy-token": proxy.ctlToken },
            signal: AbortSignal.timeout(2000),
          });
          const txt = await r.text();
          lastProbe = `HTTP ${r.status}: ${txt.slice(0, 120)}`;
          if (r.ok) {
            const j: any = JSON.parse(txt);
            if (j?.ok && j?.ready) {
              sandbox = !!j.sandbox;
              ready = true;
              break;
            }
          }
        } catch (e) {
          lastProbe = (e as Error).message;
        }
        // A container that ended won't get ready any more
        if ((await docker(["inspect", "--format", "{{.State.Status}}", containerName]).catch(() => "")).trim() === "exited") {
          lastProbe = "it ended by itself";
          break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      if (!ready) {
        const logs = await docker(["logs", "--tail", "40", containerName]).catch(() => "");
        const plogs = await docker(["logs", "--tail", "20", proxy.name]).catch(() => "");
        throw new Error(`Browser container did not start in time (${lastProbe})${logs ? ` | ctr: ${logs.slice(-200)}` : ""}${plogs ? ` | proxy: ${plogs.slice(-200)}` : ""}`);
      }

      return new DockerBrowserInstance({
        containerName,
        networkName,
        proxyName: proxy.name,
        ctlPort: proxy.ctlPort,
        ctlToken: proxy.ctlToken,
        bearerToken,
        sandbox,
      });
    } catch (e) {
      await docker(["rm", "-f", containerName]).catch(() => {});
      await docker(["network", "disconnect", "-f", networkName, proxy.name]).catch(() => {});
      await docker(["network", "rm", networkName]).catch(() => {});
      throw e;
    }
  }

  async clearData(agentId: string): Promise<void> {
    await docker(["volume", "rm", "-f", browserVolumeName(agentId)], 30_000).catch(() => {});
  }

  async sweepOrphans(knownAgentIds: Set<string>): Promise<number> {
    let removed = 0;
    try {
      const out = await docker(["ps", "-a", "--filter", "label=circlechat.browser=1", "--format", '{{.ID}} {{.Label "circlechat.agent"}}'], 15_000);
      const ids = out
        .split("\n")
        .map((l) => l.trim().split(" "))
        .filter(([cid, aid]) => cid && knownAgentIds.has(aid))
        .map(([cid]) => cid);
      if (ids.length) {
        await docker(["rm", "-f", ...ids], 30_000).catch(() => {});
        removed += ids.length;
      }
    } catch {}
    try {
      const nets = await docker(["network", "ls", "--filter", "label=circlechat.browser.net", "--format", '{{.ID}} {{.Label "circlechat.browser.net"}}'], 15_000);
      const netIds = nets
        .split("\n")
        .map((l) => l.trim().split(" "))
        .filter(([nid, aid]) => nid && knownAgentIds.has(aid))
        .map(([nid]) => nid);
      for (const nid of netIds) {
        await docker(["network", "rm", nid], 15_000).catch(() => {});
      }
    } catch {}
    return removed;
  }

  async shutdown(): Promise<void> {
    if (this.proxyInfo) {
      const name = this.proxyInfo.name;
      const h = createHash("sha256").update(this.opts.scope).digest("hex").slice(0, 10);
      this.proxyInfo = undefined;
      await docker(["rm", "-f", name], 30_000).catch(() => {});
      await docker(["network", "rm", `cc-bproxy-net-${h}`], 15_000).catch(() => {});
    }
  }
}
