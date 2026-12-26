// SPDX-License-Identifier: AGPL-3.0-only
// JSON API used by the web and desktop apps.
import { Hono, type Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { readFileSync, existsSync, statSync, createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { join } from "node:path";
import type { App } from "./app.ts";
import { foldText, now, getSetting, setSetting, hasLeft, isActiveUser, json, userName, type DB } from "./db.ts";
import { bringBack, personWhoLeft, removePerson } from "./people.ts";
import { id, token, hashPassword, verifyPassword, sha256 } from "./crypto.ts";
import { appendToolCall, verifyChain } from "./toollog.ts";
import { getAlwaysAskRules, getAutoApprovalsEnabled, resetAlwaysAskRules, saveAlwaysAskRules, setAutoApprovalsEnabled } from "./approvals.ts";
import { ENGINES, agentDirs } from "./agents/engines.ts";
import type { AgentStatus } from "./bus.ts";
import type { BrowserStatus } from "./browser/types.ts";
import { inspectAgentFolder, copySkills, readAgentSkills, writeAgentSkills, validateSkillPath, stripSecretLines, MAX_IMPORT_FILE_BYTES, MAX_IMPORT_MEMORIES, MAX_SKILL_FILES, MAX_SKILL_FILE_BYTES } from "./importer.ts";
import { slug } from "./gateway.ts";
import { MENTION_ALL, looksSecret, isValidPriority, REACTION_SET, toMessageFileMeta, type Agent } from "./services.ts";
import {
  FILE_TYPE_BUCKETS,
  INLINE_IMAGE_MIMES,
  MAX_AVATAR_BYTES,
  FileTooLargeError,
  avatarDiskPath,
  cleanFileName,
  contentDisposition,
  fileDiskPath,
  maxUploadBytes,
  parseAvatarField,
  removeAgentAvatar,
  removeFileOnDisk,
  saveAgentAvatar,
  saveStreamToFile,
  sniffFile,
  isHtmlName,
  HTML_VIEW_CSP,
  MAX_HTML_VIEW_BYTES,
  type FileSortField,
  type FileTypeBucket,
  type SortDir,
} from "./files.ts";
import { isStopWord } from "./agents/answer.ts";
import { APP_CATALOG, preset, presetConfig, checkPreset, isOAuthAppPreset, describeGrantedScopes } from "./apps.ts";
import { AGENT_TEMPLATES, templateById } from "./templates.ts";
import { requestIsHttps, requestOrigin, exportWorkspace, eraseWorkspace, hosting, useSsoToken, hostingFetch } from "./hosting.ts";
import { describeTriggerSchedule, isValidTimeZone, nextTriggerRunAt, watchSummary } from "./triggers.ts";
import { getMailSettings, saveMailSettings, deleteMailSettings, mailConfigured, sendMail, renderEmail } from "./mail.ts";
import { normalizeProviderId } from "./bridges/mailAdvice.ts";
import { ChatAppError, SLACK_API, isChatAppId, listSlackChannels, slackApi } from "./bridges/chatApps.ts";
import { MailboxAccountMismatchError, MAX_MAILBOXES_PER_WORKSPACE, isValidEmailAddress } from "./bridges/mailbox.ts";
import { getOAuthMailboxSpecByOAuthProvider, isOAuthMailboxAuthKind, parseScopeList } from "./bridges/mailboxOAuth.ts";
import { extractPageFileIds, type Page } from "./pages.ts";
import { eventRoutes, eventWebhookRoute } from "./eventRoutes.ts";
import { deliverSetupMessages, startFirstTask } from "./firstTask.ts";
import { builtinApp, connectWay } from "./connectWay.ts";
import { cardScope, setupRoutes } from "./setupRoutes.ts";
import type { CardRef } from "./setupCards.ts";
import { skillRoutes } from "./skillsApi.ts";
import { saveDraft } from "./skillsTools.ts";
import { exportLibrary, importLibrary } from "./skillsAgentFile.ts";
import { SkillError } from "./skills.ts";
import {
  OAUTH_STATE_TTL_MS,
  buildAuthorizationUrl,
  deleteOAuthProvider,
  exchangeAuthorizationCode,
  generateCodeVerifier,
  getDecryptedOAuthProvider,
  getOAuthProvider,
  isOAuthProvider,
  listOAuthProviders,
  providerDisplayName,
  revokeProviderToken,
  upsertOAuthProvider,
  verifyIdToken,
  type OAuthProviderId,
} from "./oauth.ts";
import { safeEqual } from "./crypto.ts";
import { BUILTIN_CATALOG_SLUGS, CATALOG_STATE_TTL_MS, ComposioError, MAX_CATALOG_TOOLS_PER_AGENT, pickDefaultEnabledTools, type CatalogToolDef } from "./composio.ts";

export type Role = "owner" | "admin" | "builder" | "member";
interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  tz: string;
  hasPassword: boolean;
  authProviders: OAuthProviderId[];
}
type Env = { Variables: { user: User; authKind: "session" | "key" } };

/** Authenticate a personal API key (cc_...) and record last_used_at at most once per minute. */
export function authenticateApiKey(db: DB, raw: string): { userId: string; keyId: string } | undefined {
  if (!raw.startsWith("cc_") || raw.length > 200) return undefined;
  const row = db.prepare("SELECT id, user_id, last_used_at FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL").get(sha256(raw)) as any;
  if (!row) return undefined;
  const t = now();
  if (!row.last_used_at || t - row.last_used_at >= 60_000) {
    db.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").run(t, row.id);
  }
  return { userId: row.user_id, keyId: row.id };
}

const STYLES = ["classic", "twin", "curly", "spring", "heart", "leafy", "bulb", "trio", "stubby", "halo", "nightlight", "huggy", "feelers"];
const COLOURS = ["coral", "peach", "butter", "mint", "green", "sky", "lilac", "pink", "cloud", "midnight"];
const RANK: Record<Role, number> = { member: 0, builder: 1, admin: 2, owner: 3 };

/**
 * Who may open, start and control an agent's browser: the people in the chat it was last used in, whatever
 * their role. When no chat is known, builders, and the people in the chat where the agent works now.
 */
export function canViewAgentBrowser(app: App, user: { id: string; role: Role }, agentId: string): boolean {
  if (!isActiveUser(app.db, user.id)) return false;
  const chatId = app.browser.chatOf(agentId);
  if (chatId) return inChat(app, user.id, chatId);
  const working = app.runtime.statusOf(agentId).chatId;
  return RANK[user.role] >= RANK.builder || (!!working && inChat(app, user.id, working));
}

/** The chats a person may read: the ones they are in, and what agents say to each other for those. Admins get no extra here. */
export function inChat(app: App, userId: string, chatId: string): boolean {
  return app.svc.canRead(userId, chatId);
}

/** An agent's status for one person. Outside the chat it works in, they only learn that it is busy. */
export function statusFor(app: App, user: { id: string; role: Role }, s: AgentStatus): AgentStatus {
  if (s.chatId ? inChat(app, user.id, s.chatId) : !s.detail || RANK[user.role] >= RANK.builder) return s;
  return { state: s.state, detail: "", since: s.since, heartbeat: s.since, ...(s.chatId ? { elsewhere: true } : {}) };
}

/** The same for its browser: builders outside the chat learn that it runs, because they may stop it. Members learn nothing. */
export function browserStatusFor(app: App, user: { id: string; role: Role }, agentId: string, s: BrowserStatus): BrowserStatus {
  if (s.state === "stopped" || (s.chatId ? inChat(app, user.id, s.chatId) : canViewAgentBrowser(app, user, agentId))) return s;
  if (RANK[user.role] < RANK.builder) return HIDDEN_BROWSER;
  return { state: s.state, url: "", title: "", controlBy: s.controlBy, viewers: s.viewers, lastActiveAt: s.lastActiveAt };
}

export const HIDDEN_BROWSER: BrowserStatus = { state: "stopped", url: "", title: "", controlBy: null, viewers: 0, lastActiveAt: 0 };

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
const bad = (m: string) => new HttpError(400, m);
const need = (v: any, name: string) => {
  if (v === undefined || v === null || (typeof v === "string" && !v.trim())) throw bad(`${name} is required`);
  return typeof v === "string" ? v.trim() : v;
};

/** Counts wrong passwords in a sliding window. In memory: a restart forgives, which is fine. */
export class FailureLimiter {
  private hits = new Map<string, number[]>();
  private limits: Record<string, number>; // key prefix -> failures allowed per window
  private windowMs: number;
  constructor(limits: Record<string, number>, windowMs = 15 * 60_000) {
    this.limits = limits;
    this.windowMs = windowMs;
  }
  private recent(k: string, now: number): number[] {
    const l = (this.hits.get(k) ?? []).filter((t) => now - t < this.windowMs);
    if (l.length) this.hits.set(k, l);
    else this.hits.delete(k);
    return l;
  }
  /** ms until the caller may try again, or 0 */
  blocked(keys: string[], now = Date.now()): number {
    let wait = 0;
    for (const k of keys) {
      const max = this.limits[k.split(":")[0]] ?? Infinity;
      const l = this.recent(k, now);
      if (l.length >= max) wait = Math.max(wait, l[l.length - max] + this.windowMs - now);
    }
    return wait;
  }
  fail(keys: string[], now = Date.now()): void {
    for (const k of keys) this.hits.set(k, [...this.recent(k, now), now]);
    if (this.hits.size > 50_000) this.hits.clear(); // never grow without bound
  }
  clear(k: string): void {
    this.hits.delete(k);
  }
}

export function buildApi(app: App): Hono<Env> {
  const loginLimiter = new FailureLimiter({ ip: 20, acct: 10 });
  const inviteLimiter = new FailureLimiter({ ip: 20 });
  const resetLimiter = new FailureLimiter({ ip: 20 });
  const forgotLimiter = new FailureLimiter({ ip: 20 });
  const mailTestLimiter = new FailureLimiter({ user: 5, ip: 10 }, 15 * 60_000);
  const pushTestLimiter = new FailureLimiter({ user: 5, ip: 15 }, 15 * 60_000);
  const watchCheckLimiter = new FailureLimiter({ trg: 5, user: 20 }, 60_000);
  const publicPageMissLimiter = new FailureLimiter({ ip: 30 }, 15 * 60_000);
  const publicPageReqLimiter = new FailureLimiter({ ip: 180 }, 60_000);
  const { db, svc, gateway, pages } = app;
  const api = new Hono<Env>();

  api.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status as any);
    console.error(err);
    return c.json({ error: err.message || "server error" }, 500);
  });

  // ---------------------------------------------------------------- auth
  const userProviders = (uid: string): OAuthProviderId[] =>
    (db.prepare("SELECT DISTINCT provider FROM user_identities WHERE user_id = ? ORDER BY provider").all(uid) as { provider: OAuthProviderId }[]).map(
      (r) => r.provider,
    );
  /** A person who works here now. Somebody who left is not found; for a name next to old work use userName(). */
  const userById = (uid: string): User | undefined => {
    const r = db.prepare("SELECT id, email, name, role, tz, pass_hash FROM users WHERE id = ? AND left_at IS NULL").get(uid) as any;
    if (!r) return undefined;
    return {
      id: r.id,
      email: r.email,
      name: r.name,
      role: r.role,
      tz: r.tz,
      hasPassword: !!r.pass_hash,
      authProviders: userProviders(r.id),
    };
  };
  const oauthOrigin = (c: Context) => requestOrigin(c.req.url, (n) => c.req.header(n), !!app.cfg.trustProxy);
  const authUser = (c: Context): { user: User; kind: "session" | "key" } | undefined => {
    const cookieTok = getCookie(c, "cc_session");
    if (cookieTok) {
      const s = db.prepare("SELECT user_id, expires_at FROM sessions WHERE token = ?").get(cookieTok) as any;
      if (s && s.expires_at >= now()) {
        const u = userById(s.user_id);
        if (u) return { user: u, kind: "session" };
      }
    }
    const auth = c.req.header("authorization");
    const bearer = auth && /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, "").trim() : "";
    if (!bearer) return undefined;
    if (bearer.startsWith("cc_")) {
      const k = authenticateApiKey(db, bearer);
      if (!k) return undefined;
      const u = userById(k.userId);
      return u ? { user: u, kind: "key" } : undefined;
    }
    const s = db.prepare("SELECT user_id, expires_at FROM sessions WHERE token = ?").get(bearer) as any;
    if (!s || s.expires_at < now()) return undefined;
    const u = userById(s.user_id);
    return u ? { user: u, kind: "session" } : undefined;
  };
  const requireSession = (c: Context<Env>) => {
    if (c.get("authKind") !== "session") throw new HttpError(403, "API keys can't do that. Sign in with a browser session.");
  };
  const isHttps = (c: Context) => requestIsHttps(c.req.url, (n) => c.req.header(n), !!app.cfg.trustProxy);
  const login = (c: Context, uid: string) => {
    if (!isActiveUser(db, uid)) throw new HttpError(403, "This account can't sign in here any more");
    const t = token();
    db.prepare("INSERT INTO sessions(token, user_id, expires_at) VALUES(?,?,?)").run(t, uid, now() + 30 * 86400_000);
    setCookie(c, "cc_session", t, { httpOnly: true, sameSite: "Lax", path: "/", maxAge: 30 * 86400, secure: isHttps(c) });
    return t;
  };
  /** Somebody came in with an invite: the groups they are in now say so. */
  const tellJoined = (chats: string[], uid: string) => {
    for (const cid of chats) {
      app.bus.emitEvent({ type: "chat", chat: svc.chat(cid) });
      if (svc.chat(cid)?.kind === "group") svc.tellMember(cid, `${app.gateway.authorName("user", uid)} joined.`, { userId: uid });
    }
  };
  const requireRole = (u: User, role: Role) => {
    if (RANK[u.role] < RANK[role]) throw new HttpError(403, `Only ${role}s and above can do that`);
  };  // What a person may see: chats they're in, plus the visible agents-only chats. Admins see everything.
  const isAdmin = (u: User) => RANK[u.role] >= RANK.admin;
  const chatIdsFor = (u: User): Set<string> => new Set(svc.chatsForUser(u.id).map((x: any) => x.id));
  const seesChat = (u: User, cid: string, ids?: Set<string>) => isAdmin(u) || (!!cid && (ids ?? chatIdsFor(u)).has(cid));


  api.get("/api/state", (c) => {
    const users = (db.prepare("SELECT COUNT(*) AS n FROM users").get() as any).n;
    const u = authUser(c)?.user;
    const h = hosting(app);
    return c.json({
      setupNeeded: users === 0,
      workspace: getSetting(db, "workspace_name") ?? "",
      user: u ?? null,
      version: "2.3.0",
      emailReset: mailConfigured(db, app.vault),
      // hosted installs: where to sign in (the control plane), never the secret
      hosted: h ? { signInUrl: `${h.consoleUrl}/login` } : null,
    });
  });

  api.get("/api/auth/options", (c) => {
    const users = (db.prepare("SELECT COUNT(*) AS n FROM users").get() as any).n;
    const providers: OAuthProviderId[] =
      users === 0
        ? []
        : (
            db
              .prepare("SELECT id FROM oauth_providers WHERE enabled_login = 1 AND client_id != '' AND client_secret_enc != '' ORDER BY id")
              .all() as { id: OAuthProviderId }[]
          ).map((r) => r.id);
    return c.json({ emailReset: mailConfigured(db, app.vault), providers });
  });

  api.post("/api/setup", async (c) => {
    if ((db.prepare("SELECT COUNT(*) AS n FROM users").get() as any).n > 0) throw new HttpError(409, "already set up");
    const b = await c.req.json();
    const email = String(need(b.email, "email")).toLowerCase();
    if (!/^[^@\s]+@[^@\s]+$/.test(email)) throw bad("that email doesn't look right");
    if (String(b.password ?? "").length < 8) throw bad("password needs at least 8 characters");
    const uid = id("u_");
    db.prepare("INSERT INTO users(id, email, name, pass_hash, role, created_at) VALUES(?,?,?,?, 'owner', ?)").run(
      uid,
      email,
      need(b.name, "name"),
      hashPassword(b.password),
      now(),
    );
    setSetting(db, "workspace_name", String(b.workspace ?? "My team").slice(0, 60));
    login(c, uid);
    return c.json({ user: userById(uid) });
  });

  // Hosted: the control plane's "Open workspace" lands here with a one-time token.
  api.get("/sso", (c) => {
    if (/^Bearer\s+cc_/i.test(c.req.header("authorization") ?? "")) throw new HttpError(403, "API keys can't use /sso");
    const r = useSsoToken(app, c.req.query("token") ?? "");
    if ("error" in r) {
      console.warn(`[sso] refused: ${r.error}`);
      return c.redirect("/?signin=expired", 302);
    }
    login(c, r.userId);
    return c.redirect("/", 302);
  });

  // Hosted: the control plane hands over the messages the owner wrote during setup.
  api.post("/api/hosted/setup-messages", async (c) => {
    const secret = hosting(app)?.secret;
    const got = (c.req.header("authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (!secret || !safeEqual(got, secret)) throw new HttpError(401, "Not allowed");
    const b = await c.req.json();
    return c.json({ ok: true, posted: deliverSetupMessages(db, svc, b.messages) });
  });

  // Wrong passwords are limited per address and per account, so nobody can guess at speed.
  // A spread-out attack on one account trips the account limit even from many addresses.
  const clientIp = (c: Context): string => {
    if (app.cfg.trustProxy) {
      const f = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
      if (f) return f;
    }
    return (c.env as any)?.incoming?.socket?.remoteAddress ?? "unknown";
  };
  api.post("/api/login", async (c) => {
    const b = await c.req.json();
    const email = String(b.email ?? "").toLowerCase();
    const keys = [`ip:${clientIp(c)}`, `acct:${email}`];
    const wait = loginLimiter.blocked(keys);
    if (wait) throw new HttpError(429, `Too many wrong tries. Wait ${Math.ceil(wait / 60_000)} minutes and try again.`);
    const r = db.prepare("SELECT * FROM users WHERE email = ? AND left_at IS NULL").get(email) as any;
    if (!r || !verifyPassword(String(b.password ?? ""), r.pass_hash)) {
      loginLimiter.fail(keys);
      throw new HttpError(401, "Wrong email or password");
    }
    loginLimiter.clear(`acct:${email}`);
    login(c, r.id);
    return c.json({ user: userById(r.id) });
  });
  api.post("/api/logout", (c) => {
    const t = getCookie(c, "cc_session");
    if (t) {
      const s = db.prepare("SELECT user_id FROM sessions WHERE token = ?").get(t) as { user_id: string } | undefined;
      db.prepare("DELETE FROM sessions WHERE token = ?").run(t);
      if (s) app.bus.emitEvent({ type: "signed_out", userId: s.user_id });
    }
    deleteCookie(c, "cc_session", { path: "/" });
    return c.json({ ok: true });
  });

  // Public invite routes: rate-limited per IP and return a single generic 404 for any dead token.
  const INVITE_DEAD = "This invite link is no longer valid.";
  const COME_BACK = "That address belonged to someone who left. Ask an admin for an invite to this address.";
  const lookupInvite = (c: Context) => {
    const ipKey = `ip:${clientIp(c)}`;
    const wait = inviteLimiter.blocked([ipKey]);
    if (wait) throw new HttpError(429, `Too many tries. Wait ${Math.ceil(wait / 60_000)} minutes and try again.`);
    const raw = c.req.param("token") ?? "";
    if (!raw || raw.length > 200) {
      inviteLimiter.fail([ipKey]);
      throw new HttpError(404, INVITE_DEAD);
    }
    const row = db.prepare("SELECT * FROM invites WHERE token_hash = ?").get(sha256(raw)) as any;
    if (!row || row.used_at || row.revoked_at || row.expires_at <= now()) {
      inviteLimiter.fail([ipKey]);
      throw new HttpError(404, INVITE_DEAD);
    }
    return { row, ipKey };
  };
  api.get("/api/invites/accept/:token", (c) => {
    const { row } = lookupInvite(c);
    const out: Record<string, unknown> = {
      workspace: getSetting(db, "workspace_name") ?? "",
      invitedBy: userName(db, row.created_by),
      role: row.role,
    };
    if (row.name) out.name = row.name;
    if (row.email) out.email = row.email;
    return c.json(out);
  });
  api.post("/api/invites/accept/:token", async (c) => {
    const { row, ipKey } = lookupInvite(c);
    const b = await c.req.json();
    const name = String(need(b.name, "name")).slice(0, 60);
    const email = String(need(b.email, "email")).toLowerCase().slice(0, 120);
    if (!/^[^@\s]+@[^@\s]+$/.test(email)) throw bad("that email doesn't look right");
    if (row.email && email !== row.email) throw bad("This invite is for a different email address");
    const pw = String(b.password ?? "");
    if (pw.length < 8) throw bad("password needs at least 8 characters");
    const passHash = hashPassword(pw);
    // Somebody who left comes back only with an invite that an admin made for that very address:
    // a link for anyone does not prove whose email was typed.
    const former = row.email ? personWhoLeft(db, email) : "";
    const uid = former || id("u_");
    const ts = now();
    const chatIds = json<string[]>(row.chats, []);
    const joined: string[] = [];
    db.exec("BEGIN IMMEDIATE");
    try {
      const claimed = db
        .prepare("UPDATE invites SET used_at = ?, used_by = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?")
        .run(ts, uid, row.id, ts);
      if (claimed.changes !== 1) {
        db.exec("ROLLBACK");
        inviteLimiter.fail([ipKey]);
        throw new HttpError(404, INVITE_DEAD);
      }
      try {
        if (former) bringBack(db, former, { name, passHash, role: row.role });
        else db.prepare("INSERT INTO users(id, email, name, pass_hash, role, created_at) VALUES(?,?,?,?,?,?)").run(uid, email, name, passHash, row.role, ts);
      } catch {
        db.exec("ROLLBACK");
        throw bad(personWhoLeft(db, email) ? COME_BACK : "someone with that email already exists");
      }
      const addMem = db.prepare("INSERT OR IGNORE INTO chat_members(chat_id, member_type, member_id) VALUES(?, 'user', ?)");
      for (const cid of chatIds) {
        const ch = svc.chat(cid);
        if (ch && ch.kind !== "dm") {
          addMem.run(cid, uid);
          joined.push(cid);
        }
      }
      db.exec("COMMIT");
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw e;
    }
    app.bus.emitEvent({ type: "person", userId: uid, left: false });
    tellJoined(joined, uid);
    login(c, uid);
    return c.json({ user: userById(uid) });
  });

  // Public password reset routes: rate-limited per IP, generic 404, no user enumeration.
  const RESET_DEAD = "This reset link is no longer valid.";
  const SELF_RESET_TTL_MS = 3600_000;
  const ADMIN_RESET_TTL_MS = 24 * 3600_000;
  const MAX_SELF_RESETS_PER_HOUR = 3;

  const createResetToken = (userId: string, createdBy: string, ttlMs: number): { rawTok: string; expiresAt: number } => {
    const t = now();
    const rawTok = token(32);
    const rid = id("rst_");
    const expiresAt = t + ttlMs;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("UPDATE password_resets SET expires_at = 0 WHERE user_id = ? AND used_at IS NULL AND expires_at > ?").run(userId, t);
      db.prepare("INSERT INTO password_resets(id, user_id, token_hash, created_by, created_at, expires_at) VALUES(?,?,?,?,?,?)").run(
        rid,
        userId,
        sha256(rawTok),
        createdBy,
        t,
        expiresAt,
      );
      db.exec("COMMIT");
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw e;
    }
    return { rawTok, expiresAt };
  };

  // ---------------------------------------------------------------- OAuth sign-in / callback
  const OAUTH_BIND_COOKIE = "cc_oauth_bind";
  const clearOAuthBind = (c: Context) => deleteCookie(c, OAUTH_BIND_COOKIE, { path: "/" });
  const setOAuthBind = (c: Context, raw: string) =>
    setCookie(c, OAUTH_BIND_COOKIE, raw, { httpOnly: true, sameSite: "Lax", path: "/", maxAge: 600, secure: isHttps(c) });

  const createOAuthState = (
    c: Context,
    opts: { provider: OAuthProviderId; purpose: "login" | "invite" | "connect"; meta?: Record<string, unknown>; withNonce?: boolean },
  ) => {
    const t = now();
    db.prepare("DELETE FROM oauth_states WHERE expires_at <= ?").run(t);
    const state = token(32);
    const verifier = generateCodeVerifier();
    const nonce = opts.withNonce ? token(24) : "";
    const bindRaw = token(24);
    db.prepare(
      "INSERT INTO oauth_states(state, provider, purpose, verifier, nonce, browser_hash, meta, expires_at) VALUES(?,?,?,?,?,?,?,?)",
    ).run(state, opts.provider, opts.purpose, verifier, nonce, sha256(bindRaw), JSON.stringify(opts.meta ?? {}), t + OAUTH_STATE_TTL_MS);
    setOAuthBind(c, bindRaw);
    return { state, verifier, nonce };
  };

  const consumeOAuthState = (c: Context, provider: OAuthProviderId, rawState: string) => {
    const bindCookie = getCookie(c, OAUTH_BIND_COOKIE) ?? "";
    clearOAuthBind(c);
    if (!rawState || rawState.length > 200) return { error: "state_invalid" as const };
    const t = now();
    let row: any;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("DELETE FROM oauth_states WHERE expires_at <= ?").run(t);
      row = db.prepare("SELECT * FROM oauth_states WHERE state = ?").get(rawState) as any;
      if (row) db.prepare("DELETE FROM oauth_states WHERE state = ?").run(rawState);
      db.exec("COMMIT");
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw e;
    }
    if (!row || row.provider !== provider || row.expires_at <= t) return { error: "state_invalid" as const };
    if (!bindCookie || !safeEqual(sha256(bindCookie), row.browser_hash)) {
      return { error: "state_invalid" as const, purpose: row.purpose as "login" | "invite" | "connect", meta: json<any>(row.meta, {}) };
    }
    return {
      row: {
        state: row.state as string,
        provider: row.provider as OAuthProviderId,
        purpose: row.purpose as "login" | "invite" | "connect",
        verifier: row.verifier as string,
        nonce: row.nonce as string,
        meta: json<any>(row.meta, {}),
      },
    };
  };

  api.get("/api/oauth/:provider/login", (c) => {
    const pid = c.req.param("provider");
    if (!isOAuthProvider(pid)) return c.redirect("/?oauth_error=provider_disabled", 302);
    const users = (db.prepare("SELECT COUNT(*) AS n FROM users").get() as any).n;
    if (users === 0) return c.redirect("/?oauth_error=setup_needed", 302);
    const prov = getDecryptedOAuthProvider(db, app.vault, pid);
    if (!prov || !prov.enabledLogin) return c.redirect("/?oauth_error=provider_disabled", 302);

    const inviteTok = c.req.query("invite") ?? "";
    let purpose: "login" | "invite" = "login";
    const meta: Record<string, unknown> = {};
    if (inviteTok) {
      const ipKey = `ip:${clientIp(c)}`;
      if (inviteLimiter.blocked([ipKey])) return c.redirect(`/invite/${encodeURIComponent(inviteTok)}?oauth_error=rate_limited`, 302);
      const inv = inviteTok.length <= 200 ? (db.prepare("SELECT * FROM invites WHERE token_hash = ?").get(sha256(inviteTok)) as any) : null;
      if (!inv || inv.used_at || inv.revoked_at || inv.expires_at <= now()) {
        inviteLimiter.fail([ipKey]);
        return c.redirect(`/invite/${encodeURIComponent(inviteTok)}?oauth_error=invite_invalid`, 302);
      }
      purpose = "invite";
      meta.inviteToken = inviteTok;
    }

    const { state, verifier, nonce } = createOAuthState(c, { provider: pid, purpose, meta, withNonce: true });
    const redirectUri = `${oauthOrigin(c)}/api/oauth/${pid}/callback`;
    const url = buildAuthorizationUrl({
      provider: pid,
      clientId: prov.clientId,
      tenant: prov.tenant,
      redirectUri,
      scopes: ["openid", "email", "profile"],
      state,
      verifier,
      nonce,
      offline: false,
    });
    return c.redirect(url, 302);
  });

  // ---- a sign-in that a card in a chat started goes back to that card (setupCards.ts)
  /** The card a person may use to connect this app, or an error. Kept in the state row as an id, never as a URL. */
  const cardForConnect = (u: User, raw: unknown, fits: (step: ReturnType<typeof app.setup.connectStep>) => boolean): CardRef | undefined => {
    if (raw === undefined || raw === null) return undefined;
    const b = raw as { id?: unknown; scope?: unknown };
    const card = app.setup.card(typeof b.id === "string" ? b.id : "");
    if (!card || !svc.isMember(card.chatId, "user", u.id)) throw new HttpError(404, "no such card");
    if (!app.setup.isOpen(card.id)) throw new HttpError(409, "This card is not open any more.");
    if (!app.setup.appOf(card.id) || !fits(app.setup.connectStep(card.id))) throw bad("This card is for another app.");
    return { id: card.id, scope: cardScope(b.scope) };
  };
  /** Only the person who pressed Connect, still signed in and still allowed to, can finish it. */
  const cardUser = (c: Context, ref: CardRef, userId: unknown): User | undefined => {
    const u = authUser(c)?.user;
    const card = app.setup.card(ref.id);
    return u && card && u.id === userId && RANK[u.role] >= RANK.builder && svc.isMember(card.chatId, "user", u.id) ? u : undefined;
  };
  /** Back to the chat after a sign-in that failed. Null when no card started it. */
  const cardReturn = (c: Context, ref: CardRef | undefined, userId: unknown, code: string): string | null => {
    if (!ref || typeof ref.id !== "string") return null;
    if (cardUser(c, ref, userId)) app.setup.failed(ref.id, code);
    return app.setup.returnPath(ref.id);
  };

  const oauthErrorRedirect = (c: Context, purpose: string | undefined, meta: any, code: string) => {
    if (purpose === "connect" && meta?.kind === "mailbox" && typeof meta?.agentId === "string" && meta.agentId) {
      return `/agents/${encodeURIComponent(meta.agentId)}?mailbox_oauth_error=${encodeURIComponent(code)}`;
    }
    if (purpose === "connect") return cardReturn(c, meta?.card, meta?.userId, code) ?? `/settings/apps?oauth_error=${encodeURIComponent(code)}`;
    if (purpose === "invite" && meta?.inviteToken) return `/invite/${encodeURIComponent(String(meta.inviteToken))}?oauth_error=${encodeURIComponent(code)}`;
    if (!purpose && authUser(c)) return `/settings/apps?oauth_error=${encodeURIComponent(code)}`;
    return `/?oauth_error=${encodeURIComponent(code)}`;
  };

  api.get("/api/oauth/:provider/callback", async (c) => {
    const pid = c.req.param("provider");
    if (!isOAuthProvider(pid)) return c.redirect(oauthErrorRedirect(c, undefined, {}, "failed"), 302);

    const rawState = c.req.query("state") ?? "";
    const providerErr = c.req.query("error") ?? "";
    if (providerErr) {
      const consumed = consumeOAuthState(c, pid, rawState);
      const purpose = "row" in consumed && consumed.row ? consumed.row.purpose : consumed.purpose;
      const meta = "row" in consumed && consumed.row ? consumed.row.meta : consumed.meta;
      const code = providerErr === "access_denied" ? "cancelled" : "failed";
      return c.redirect(oauthErrorRedirect(c, purpose, meta, code), 302);
    }

    const code = c.req.query("code") ?? "";
    const consumed = consumeOAuthState(c, pid, rawState);
    if (!("row" in consumed) || !consumed.row) {
      return c.redirect(oauthErrorRedirect(c, consumed.purpose, consumed.meta, "state_invalid"), 302);
    }
    const { purpose, verifier, nonce, meta } = consumed.row;
    if (!code || code.length > 4000) {
      return c.redirect(oauthErrorRedirect(c, purpose, meta, "failed"), 302);
    }

    const prov = getDecryptedOAuthProvider(db, app.vault, pid);
    if (!prov) {
      return c.redirect(oauthErrorRedirect(c, purpose, meta, "provider_disabled"), 302);
    }

    const redirectUri = `${oauthOrigin(c)}/api/oauth/${pid}/callback`;
    let tok;
    try {
      tok = await exchangeAuthorizationCode(
        {
          provider: pid,
          clientId: prov.clientId,
          clientSecret: prov.clientSecret,
          tenant: prov.tenant,
          code,
          redirectUri,
          verifier,
        },
        app.oauthFetch,
      );
    } catch {
      return c.redirect(oauthErrorRedirect(c, purpose, meta, "failed"), 302);
    }

    if (purpose === "connect") {
      if (meta?.kind === "mailbox") {
        const spec = getOAuthMailboxSpecByOAuthProvider(pid);
        const agentId = typeof meta.agentId === "string" ? meta.agentId : "";
        const chatId = typeof meta.chatId === "string" ? meta.chatId : "";
        if (!spec || meta.authKind !== spec.authKind || !agentId || !chatId) {
          return c.redirect(oauthErrorRedirect(c, purpose, meta, "failed"), 302);
        }
        const signedIn = authUser(c)?.user;
        if (!signedIn || signedIn.id !== meta.userId || RANK[signedIn.role] < RANK.builder || !seesChat(signedIn, chatId)) {
          return c.redirect(oauthErrorRedirect(c, purpose, meta, "unauthorized"), 302);
        }
        if (!tok.refreshToken) {
          return c.redirect(oauthErrorRedirect(c, purpose, meta, "no_refresh_token"), 302);
        }
        if (!tok.idToken) {
          return c.redirect(oauthErrorRedirect(c, purpose, meta, "wrong_account_type"), 302);
        }
        let idClaims;
        try {
          idClaims = await verifyIdToken(
            {
              idToken: tok.idToken,
              provider: pid,
              clientId: prov.clientId,
              tenant: prov.tenant,
              expectedNonce: nonce || undefined,
              jwksCache: app.jwksCache,
            },
            app.oauthFetch,
          );
        } catch (e) {
          const code = /issuer mismatch/i.test((e as Error).message) ? "wrong_account_type" : "failed";
          return c.redirect(oauthErrorRedirect(c, purpose, meta, code), 302);
        }
        if (!idClaims.email || !isValidEmailAddress(idClaims.email)) {
          return c.redirect(oauthErrorRedirect(c, purpose, meta, "wrong_account_type"), 302);
        }
        const grantedScopes = parseScopeList(tok.scope);
        if (!spec.hasRequiredScopes(grantedScopes)) {
          return c.redirect(oauthErrorRedirect(c, purpose, meta, "missing_permissions"), 302);
        }
        const ep = spec.resolveEndpoints(idClaims);
        const ts = now();
        const expiresAt = ts + tok.expiresIn * 1000;
        if (!isActiveUser(db, signedIn.id)) return c.redirect(oauthErrorRedirect(c, purpose, meta, "unauthorized"), 302);
        try {
          const res = await app.mailboxes.upsertOAuth({
            agentId,
            chatId,
            authKind: spec.authKind,
            action: meta.action === "reauth" ? "reauth" : meta.action === "convert" ? "convert" : "connect",
            address: idClaims.email,
            imapHost: ep.imapHost,
            imapPort: ep.imapPort,
            imapSecure: ep.imapSecure,
            smtpHost: ep.smtpHost,
            smtpPort: ep.smtpPort,
            smtpSecure: ep.smtpSecure,
            accessToken: tok.accessToken,
            refreshToken: tok.refreshToken,
            expiresAt,
            tokenType: tok.tokenType || "Bearer",
            scopes: grantedScopes.length ? grantedScopes : [...spec.refreshScopes],
            folder: typeof meta.folder === "string" ? meta.folder : undefined,
            mode: meta.mode === "unread_only" ? "unread_only" : meta.mode === "all" ? "all" : undefined,
            allowFrom: typeof meta.allowFrom === "string" ? meta.allowFrom : undefined,
            markRead: typeof meta.markRead === "boolean" ? meta.markRead : undefined,
            allowNewEmail: typeof meta.allowNewEmail === "boolean" ? meta.allowNewEmail : undefined,
            instruction: typeof meta.instruction === "string" ? meta.instruction : undefined,
            filterFrom: typeof meta.filterFrom === "string" ? meta.filterFrom : undefined,
            filterSubject: typeof meta.filterSubject === "string" ? meta.filterSubject : undefined,
            createdBy: signedIn.id,
          });
          return c.redirect(`/agents/${encodeURIComponent(agentId)}?mailbox_oauth=${encodeURIComponent(res.action)}`, 302);
        } catch (e) {
          if (e instanceof MailboxAccountMismatchError) {
            return c.redirect(oauthErrorRedirect(c, purpose, meta, "account_mismatch"), 302);
          }
          return c.redirect(oauthErrorRedirect(c, purpose, meta, "failed"), 302);
        }
      }
      const p = meta?.app ? preset(String(meta.app)) : undefined;
      if (!p || !isOAuthAppPreset(p) || p.provider !== pid) {
        return c.redirect(oauthErrorRedirect(c, purpose, meta, "failed"), 302);
      }
      if (!tok.refreshToken) {
        return c.redirect(oauthErrorRedirect(c, purpose, meta, "no_refresh_token"), 302);
      }
      const card = meta.card as CardRef | undefined;
      const cardBy = card ? cardUser(c, card, meta.userId) : undefined;
      if (card && !cardBy) return c.redirect(oauthErrorRedirect(c, purpose, meta, "unauthorized"), 302);
      let accountEmail = "";
      if (tok.idToken) {
        try {
          const idClaims = await verifyIdToken(
            {
              idToken: tok.idToken,
              provider: pid,
              clientId: prov.clientId,
              tenant: prov.tenant,
              expectedNonce: nonce || undefined,
              jwksCache: app.jwksCache,
            },
            app.oauthFetch,
          );
          if (idClaims.email) accountEmail = idClaims.email;
        } catch {
          // Fall back to provider profile check below
        }
      }
      if (!accountEmail) {
        try {
          const chk = await checkPreset(p, { baseUrl: p.baseUrl }, tok.accessToken, app.oauthFetch);
          if (chk.ok && chk.detail.startsWith("Connected: ")) {
            accountEmail = chk.detail.slice("Connected: ".length).trim();
          }
        } catch {
          // accountEmail stays empty if profile check fails
        }
      }
      const grantedScopes = tok.scope
        ? tok.scope
            .split(/\s+/)
            .map((s) => s.trim())
            .filter(Boolean)
        : [...(p.scopes ?? [])];
      const scopeSummary = describeGrantedScopes(p, grantedScopes);
      const ts = now();
      const expiresAt = ts + tok.expiresIn * 1000;
      const secretPayload = JSON.stringify({
        accessToken: tok.accessToken,
        refreshToken: tok.refreshToken,
        expiresAt,
        tokenType: tok.tokenType || "Bearer",
      });
      const cfg = {
        preset: p.id,
        provider: pid,
        baseUrl: p.baseUrl,
        accountEmail,
        grantedScopes,
        scopeSummary,
        expiresAt,
      };
      // removed while the sign-in went on: their account is not saved
      if (!isActiveUser(db, String(meta.userId ?? ""))) return c.redirect(oauthErrorRedirect(c, purpose, meta, "unauthorized"), 302);
      const reconnectId = typeof meta.reconnectId === "string" ? meta.reconnectId : "";
      const existing = reconnectId
        ? (db.prepare("SELECT * FROM connections WHERE id = ? AND app = 'oauth'").get(reconnectId) as any)
        : null;
      if (existing && json<any>(existing.config, {}).preset === p.id) {
        const newSid = gateway.putSecret(`connection:${existing.id}`, secretPayload);
        const oldSid = existing.secret_id;
        db.prepare("UPDATE connections SET secret_id = ?, config = ?, status = 'ok' WHERE id = ?").run(newSid, JSON.stringify(cfg), existing.id);
        if (oldSid && oldSid !== newSid) gateway.deleteSecret(oldSid);
        if (card) {
          app.setup.finishApp(card.id, cardBy!, existing.id, card.scope, false);
          return c.redirect(app.setup.returnPath(card.id) ?? "/chats", 302);
        }
        return c.redirect(`/settings/apps?connected=${encodeURIComponent(existing.id)}&reconnected=1`, 302);
      }
      // two tabs, two sign-ins: the first one connected the app, this one adds nothing
      if (card && !app.setup.isOpen(card.id)) return c.redirect(app.setup.returnPath(card.id) ?? "/chats", 302);
      const cid = id("conn_");
      const secretId = gateway.putSecret(`connection:${cid}`, secretPayload);
      const identity = meta.identity === "user" ? "user" : "agent";
      const ownerUserId = identity === "user" && typeof meta.userId === "string" ? meta.userId : "";
      db.prepare("INSERT INTO connections(id, app, name, identity, owner_user_id, secret_id, config, status, created_at) VALUES(?,?,?,?,?,?,?,'ok',?)").run(
        cid,
        "oauth",
        p.name,
        identity,
        ownerUserId,
        secretId,
        JSON.stringify(cfg),
        ts,
      );
      if (card) {
        app.setup.finishApp(card.id, cardBy!, cid, card.scope, true);
        return c.redirect(app.setup.returnPath(card.id) ?? "/chats", 302);
      }
      if (identity === "user") gateway.setGrants("connection", cid, [{ type: "workspace" }]);
      return c.redirect(`/settings/apps?connected=${encodeURIComponent(cid)}`, 302);
    }

    if (!prov.enabledLogin) {
      return c.redirect(oauthErrorRedirect(c, purpose, meta, "provider_disabled"), 302);
    }

    let claims;
    try {
      claims = await verifyIdToken(
        {
          idToken: tok.idToken,
          provider: pid,
          clientId: prov.clientId,
          tenant: prov.tenant,
          expectedNonce: nonce,
          jwksCache: app.jwksCache,
        },
        app.oauthFetch,
      );
    } catch {
      return c.redirect(oauthErrorRedirect(c, purpose, meta, "failed"), 302);
    }

    if (!claims.emailVerified || !claims.email) {
      return c.redirect(oauthErrorRedirect(c, purpose, meta, "unverified_email"), 302);
    }

    const ts = now();
    if (purpose === "invite") {
      const invTok = String(meta.inviteToken ?? "");
      const inv = invTok ? (db.prepare("SELECT * FROM invites WHERE token_hash = ?").get(sha256(invTok)) as any) : null;
      if (!inv || inv.used_at || inv.revoked_at || inv.expires_at <= ts) {
        return c.redirect(oauthErrorRedirect(c, purpose, meta, "invite_invalid"), 302);
      }
      if (inv.email && inv.email.toLowerCase() !== claims.email) {
        return c.redirect(oauthErrorRedirect(c, purpose, meta, "email_mismatch"), 302);
      }
      const existingBySub = db.prepare("SELECT user_id FROM user_identities WHERE provider = ? AND subject = ?").get(pid, claims.subject) as any;
      const existingByEmail = db.prepare("SELECT id FROM users WHERE email = ?").get(claims.email) as any;
      // an invite for this address brings back the person who had it
      const former = inv.email ? personWhoLeft(db, claims.email) : "";
      const others = [existingBySub?.user_id, existingByEmail?.id].filter((x) => x && x !== former);
      if (others.length) {
        return c.redirect(oauthErrorRedirect(c, purpose, meta, others.some((x) => hasLeft(db, x)) ? "left" : "account_exists"), 302);
      }
      const uid = former || id("u_");
      const displayName = (inv.name || claims.name || claims.email.split("@")[0]).slice(0, 60);
      const chatIds = json<string[]>(inv.chats, []);
      const joined: string[] = [];
      db.exec("BEGIN IMMEDIATE");
      try {
        const claimed = db
          .prepare("UPDATE invites SET used_at = ?, used_by = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?")
          .run(ts, uid, inv.id, ts);
        if (claimed.changes !== 1) {
          db.exec("ROLLBACK");
          return c.redirect(oauthErrorRedirect(c, purpose, meta, "invite_invalid"), 302);
        }
        if (former) bringBack(db, former, { name: displayName, passHash: "", role: inv.role });
        else db.prepare("INSERT INTO users(id, email, name, pass_hash, role, created_at) VALUES(?,?,?,'',?,?)").run(uid, claims.email, displayName, inv.role, ts);
        db.prepare("INSERT OR IGNORE INTO user_identities(user_id, provider, subject, email, created_at) VALUES(?,?,?,?,?)").run(
          uid,
          pid,
          claims.subject,
          claims.email,
          ts,
        );
        const addMem = db.prepare("INSERT OR IGNORE INTO chat_members(chat_id, member_type, member_id) VALUES(?, 'user', ?)");
        for (const cid of chatIds) {
          const ch = svc.chat(cid);
          if (ch && ch.kind !== "dm") {
            addMem.run(cid, uid);
            joined.push(cid);
          }
        }
        db.exec("COMMIT");
      } catch {
        try {
          db.exec("ROLLBACK");
        } catch {}
        return c.redirect(oauthErrorRedirect(c, purpose, meta, "account_exists"), 302);
      }
      app.bus.emitEvent({ type: "person", userId: uid, left: false });
      tellJoined(joined, uid);
      login(c, uid);
      return c.redirect("/chats", 302);
    }

    // Standard login: match by (provider, subject) first
    const bySub = db.prepare("SELECT user_id, email FROM user_identities WHERE provider = ? AND subject = ?").get(pid, claims.subject) as any;
    if (hasLeft(db, bySub?.user_id) || personWhoLeft(db, claims.email)) return c.redirect(oauthErrorRedirect(c, purpose, meta, "left"), 302);
    if (bySub) {
      const existingUser = userById(bySub.user_id);
      if (existingUser) {
        if (bySub.email !== claims.email) {
          db.prepare("UPDATE user_identities SET email = ? WHERE provider = ? AND subject = ?").run(claims.email, pid, claims.subject);
        }
        login(c, existingUser.id);
        return c.redirect("/chats", 302);
      }
    }

    // Match by verified email (safe for owner too because email is verified and the owner/admin explicitly enabled this provider)
    const byEmail = db.prepare("SELECT id FROM users WHERE email = ?").get(claims.email) as any;
    if (byEmail) {
      db.prepare("INSERT OR IGNORE INTO user_identities(user_id, provider, subject, email, created_at) VALUES(?,?,?,?,?)").run(
        byEmail.id,
        pid,
        claims.subject,
        claims.email,
        ts,
      );
      login(c, byEmail.id);
      return c.redirect("/chats", 302);
    }

    // No user exists: allow auto-join only when enabled and email domain is in allowed_domains
    const domain = claims.email.split("@")[1] ?? "";
    if (prov.autoJoin && domain && prov.allowedDomains.includes(domain)) {
      const uid = id("u_");
      const displayName = (claims.name || claims.email.split("@")[0]).slice(0, 60);
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("INSERT INTO users(id, email, name, pass_hash, role, created_at) VALUES(?,?,?,'','member',?)").run(uid, claims.email, displayName, ts);
        db.prepare("INSERT INTO user_identities(user_id, provider, subject, email, created_at) VALUES(?,?,?,?,?)").run(
          uid,
          pid,
          claims.subject,
          claims.email,
          ts,
        );
        db.exec("COMMIT");
      } catch {
        try {
          db.exec("ROLLBACK");
        } catch {}
        return c.redirect("/?oauth_error=failed", 302);
      }
      login(c, uid);
      return c.redirect("/chats", 302);
    }

    return c.redirect("/?oauth_error=invite_required", 302);
  });

  const lookupReset = (c: Context) => {
    const ipKey = `ip:${clientIp(c)}`;
    const wait = resetLimiter.blocked([ipKey]);
    if (wait) throw new HttpError(429, `Too many tries. Wait ${Math.ceil(wait / 60_000)} minutes and try again.`);
    const raw = c.req.param("token") ?? "";
    if (!raw || raw.length > 200) {
      resetLimiter.fail([ipKey]);
      throw new HttpError(404, RESET_DEAD);
    }
    const row = db
      .prepare(
        `SELECT r.id, r.user_id, r.expires_at, r.used_at, u.name, u.email
           FROM password_resets r
           JOIN users u ON u.id = r.user_id AND u.left_at IS NULL
          WHERE r.token_hash = ?`,
      )
      .get(sha256(raw)) as any;
    if (!row || row.used_at || row.expires_at <= now()) {
      resetLimiter.fail([ipKey]);
      throw new HttpError(404, RESET_DEAD);
    }
    return { row, ipKey };
  };

  api.post("/api/auth/forgot", async (c) => {
    const ipKey = `ip:${clientIp(c)}`;
    const wait = forgotLimiter.blocked([ipKey]);
    if (wait) throw new HttpError(429, `Too many tries. Wait ${Math.ceil(wait / 60_000)} minutes and try again.`);
    forgotLimiter.fail([ipKey]);
    const start = Date.now();
    let email = "";
    try {
      const b = await c.req.json();
      email = String(b?.email ?? "").trim().toLowerCase().slice(0, 254);
    } catch {}
    if (email && mailConfigured(db, app.vault)) {
      const u = db.prepare("SELECT id, email, name FROM users WHERE email = ? AND left_at IS NULL").get(email) as { id: string; email: string; name: string } | undefined;
      if (u) {
        const recent = (
          db.prepare("SELECT COUNT(*) AS n FROM password_resets WHERE user_id = ? AND created_by = '' AND created_at > ?").get(u.id, now() - 3600_000) as any
        ).n;
        if (recent < MAX_SELF_RESETS_PER_HOUR) {
          const { rawTok } = createResetToken(u.id, "", SELF_RESET_TTL_MS);
          const origin = requestOrigin(c.req.url, (n) => c.req.header(n), !!app.cfg.trustProxy);
          const link = `${origin}/reset/${rawTok}`;
          const workspace = getSetting(db, "workspace_name") || "CircleChat";
          const rendered = renderEmail({
            heading: `Reset your ${workspace} password`,
            body: `Hi ${u.name}, click the button below to choose a new password. This link works once and ends in 1 hour.`,
            ctaLabel: "Reset password",
            ctaUrl: link,
            footer: "If you did not ask for this, you can ignore this email.",
            why: `Sent by ${workspace}. You got this email because you have an account there.`,
          });
          void sendMail(db, app.vault, {
            to: u.email,
            subject: `Reset your ${workspace} password`,
            text: rendered.text,
            html: rendered.html,
          }).catch((err) => {
            console.warn(`[mail] password reset send failed: ${(err as Error).message}`);
          });
        }
      }
    }
    const pad = Math.max(0, 40 - (Date.now() - start));
    if (pad > 0) await new Promise((r) => setTimeout(r, pad));
    return c.json({ ok: true });
  });

  api.get("/api/auth/reset/:token", (c) => {
    const { row } = lookupReset(c);
    return c.json({
      name: row.name,
      email: row.email,
      workspace: getSetting(db, "workspace_name") ?? "",
    });
  });

  api.post("/api/auth/reset/:token", async (c) => {
    const { row, ipKey } = lookupReset(c);
    const b = await c.req.json();
    const pw = String(b.password ?? "");
    if (pw.length < 8) throw bad("password needs at least 8 characters");
    if (pw.length > 1000) throw bad("password is too long");
    const passHash = hashPassword(pw);
    const ts = now();
    db.exec("BEGIN IMMEDIATE");
    try {
      const claimed = db
        .prepare("UPDATE password_resets SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?")
        .run(ts, row.id, ts);
      if (claimed.changes !== 1) {
        db.exec("ROLLBACK");
        resetLimiter.fail([ipKey]);
        throw new HttpError(404, RESET_DEAD);
      }
      db.prepare("UPDATE users SET pass_hash = ? WHERE id = ?").run(passHash, row.user_id);
      db.prepare("DELETE FROM sessions WHERE user_id = ?").run(row.user_id);
      db.exec("COMMIT");
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw e;
    }
    app.bus.emitEvent({ type: "signed_out", userId: row.user_id });
    loginLimiter.clear(`acct:${row.email}`);
    login(c, row.user_id);
    return c.json({ user: userById(row.user_id) });
  });

  // Public shared pages: rate-limited per IP, generic 404, strict minimal payload.
  const PUBLIC_PAGE_DEAD = "Page not found";
  const publicSharingEnabled = () => getSetting(db, "public_pages_enabled") !== "0";
  const lookupPublicPage = (c: Context): Page => {
    const ipKey = `ip:${clientIp(c)}`;
    const waitMiss = publicPageMissLimiter.blocked([ipKey]);
    const waitReq = publicPageReqLimiter.blocked([ipKey]);
    const wait = Math.max(waitMiss, waitReq);
    if (wait) throw new HttpError(429, `Too many requests. Wait ${Math.ceil(wait / 60_000)} minutes and try again.`);
    publicPageReqLimiter.fail([ipKey]);
    if (!publicSharingEnabled()) {
      publicPageMissLimiter.fail([ipKey]);
      throw new HttpError(404, PUBLIC_PAGE_DEAD);
    }
    const raw = c.req.param("token") ?? "";
    const page = pages.getByShareToken(raw);
    if (!page || page.archivedAt) {
      publicPageMissLimiter.fail([ipKey]);
      throw new HttpError(404, PUBLIC_PAGE_DEAD);
    }
    return page;
  };
  api.get("/api/public/pages/:token", (c) => {
    const page = lookupPublicPage(c);
    return new Response(
      JSON.stringify({
        title: page.title,
        icon: page.icon,
        body: page.body,
        updatedAt: page.updatedAt,
        workspace: getSetting(db, "workspace_name") ?? "",
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "x-robots-tag": "noindex, nofollow",
        },
      },
    );
  });
  api.get("/api/public/pages/:token/files/:fid", (c) => {
    const page = lookupPublicPage(c);
    const fid = c.req.param("fid");
    const referenced = extractPageFileIds(page.body);
    if (!referenced.has(fid)) throw new HttpError(404, PUBLIC_PAGE_DEAD);
    const f = svc.file(fid);
    if (!f || !INLINE_IMAGE_MIMES.has(f.mime)) throw new HttpError(404, PUBLIC_PAGE_DEAD);
    // Only allow images from the page's own chat, or (for workspace pages without a chat) chats the sharer can see.
    if (page.chatId) {
      if (f.chatId !== page.chatId) throw new HttpError(404, PUBLIC_PAGE_DEAD);
    } else {
      const sharer = page.shareCreatedBy ? userById(page.shareCreatedBy) : undefined;
      if (!sharer || !seesChat(sharer, f.chatId)) throw new HttpError(404, PUBLIC_PAGE_DEAD);
    }
    let diskPath: string;
    try {
      diskPath = fileDiskPath(app.cfg.dataDir, f.id);
    } catch {
      throw new HttpError(404, PUBLIC_PAGE_DEAD);
    }
    if (!existsSync(diskPath)) throw new HttpError(404, PUBLIC_PAGE_DEAD);
    const st = statSync(diskPath);
    const stream = Readable.toWeb(createReadStream(diskPath)) as unknown as ReadableStream;
    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": f.mime,
        "content-disposition": contentDisposition("inline", f.name),
        "content-length": String(st.size),
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
        "x-robots-tag": "noindex, nofollow",
      },
    });
  });

  // ---------------------------------------------------------------- Composio catalog Connect Link callback
  const CATALOG_BIND_COOKIE = "cc_cat_bind";
  const clearCatalogBind = (c: Context) => deleteCookie(c, CATALOG_BIND_COOKIE, { path: "/" });
  const setCatalogBind = (c: Context, raw: string) =>
    setCookie(c, CATALOG_BIND_COOKIE, raw, { httpOnly: true, sameSite: "Lax", path: "/", maxAge: 600, secure: isHttps(c) });

  const createCatalogState = (
    c: Context,
    opts: {
      slug: string;
      userId: string;
      identity: "agent" | "user";
      composioUserId: string;
      connectedAccountId?: string;
      reconnectId?: string;
      alias?: string;
      card?: CardRef;
    },
  ) => {
    const t = now();
    db.prepare("DELETE FROM catalog_states WHERE expires_at <= ?").run(t);
    const state = token(32);
    const bindRaw = token(24);
    db.prepare(
      `INSERT INTO catalog_states(state, slug, user_id, identity, composio_user_id, connected_account_id, reconnect_id, alias, browser_hash, expires_at, card)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      state,
      opts.slug,
      opts.userId,
      opts.identity,
      opts.composioUserId,
      opts.connectedAccountId ?? "",
      opts.reconnectId ?? "",
      opts.alias ?? "",
      sha256(bindRaw),
      t + CATALOG_STATE_TTL_MS,
      opts.card ? JSON.stringify(opts.card) : "",
    );
    setCatalogBind(c, bindRaw);
    return state;
  };

  const consumeCatalogState = (c: Context, rawState: string) => {
    const bindCookie = getCookie(c, CATALOG_BIND_COOKIE) ?? "";
    clearCatalogBind(c);
    if (!rawState || rawState.length > 200) return null;
    const t = now();
    let row: any;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("DELETE FROM catalog_states WHERE expires_at <= ?").run(t);
      row = db.prepare("SELECT * FROM catalog_states WHERE state = ?").get(rawState) as any;
      if (row) db.prepare("DELETE FROM catalog_states WHERE state = ?").run(rawState);
      db.exec("COMMIT");
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw e;
    }
    if (!row || row.expires_at <= t) return null;
    if (!bindCookie || !safeEqual(sha256(bindCookie), row.browser_hash)) return null;
    return row as {
      state: string;
      slug: string;
      user_id: string;
      identity: "agent" | "user";
      composio_user_id: string;
      connected_account_id: string;
      reconnect_id: string;
      alias: string;
      card: string;
    };
  };

  const uniqueCatalogConnName = (baseName: string, excludeId?: string): string => {
    const existing = (db.prepare("SELECT id, name FROM connections WHERE app = 'composio'").all() as { id: string; name: string }[]).filter(
      (r) => r.id !== excludeId,
    );
    const taken = new Set(existing.map((r) => r.name.toLowerCase()));
    const clean = baseName.trim().slice(0, 52) || "App";
    if (!taken.has(clean.toLowerCase())) return clean;
    for (let i = 2; i < 100; i++) {
      const cand = `${clean} (${i})`.slice(0, 60);
      if (!taken.has(cand.toLowerCase())) return cand;
    }
    return `${clean} (${id("").slice(0, 4)})`.slice(0, 60);
  };

  api.get("/api/catalog/callback", async (c) => {
    const rawState = c.req.query("state") ?? "";
    const errParam = c.req.query("error") ?? "";
    const statusParam = (c.req.query("status") ?? "").toLowerCase();
    // read before it is used up: a sign-in that took too long still goes back to its chat
    const started = rawState && rawState.length <= 200 ? (db.prepare("SELECT card, user_id FROM catalog_states WHERE state = ?").get(rawState) as { card: string; user_id: string } | undefined) : undefined;
    const card = started?.card ? json<CardRef | undefined>(started.card, undefined) : undefined;
    const failTo = (code: string) => c.redirect(cardReturn(c, card, started?.user_id, code) ?? `/settings/apps?catalog_error=${code}`, 302);
    const row = consumeCatalogState(c, rawState);
    if (!row) {
      return failTo("state_invalid");
    }
    if (card && !cardUser(c, card, row.user_id)) return failTo("unauthorized");
    if (errParam || statusParam === "failed" || statusParam === "cancelled" || statusParam === "error") {
      const code = errParam === "access_denied" || statusParam === "cancelled" ? "cancelled" : "failed";
      return failTo(code);
    }
    const caId = row.connected_account_id || (c.req.query("connectedAccountId") ?? c.req.query("connected_account_id") ?? "").trim();
    if (!caId) {
      return failTo("failed");
    }

    let ca: { id: string; status: string; accountLabel: string; toolkitSlug: string };
    try {
      ca = await app.composio.getConnectedAccount(caId);
      // Brief poll in case Composio is still finalizing the OAuth exchange.
      for (let i = 0; i < 3 && (ca.status === "INITIALIZING" || ca.status === "INITIATED"); i++) {
        await new Promise((r) => setTimeout(r, 400));
        ca = await app.composio.getConnectedAccount(caId);
      }
    } catch {
      return failTo("failed");
    }
    if (ca.status !== "ACTIVE") {
      return failTo("not_active");
    }

    let tools: CatalogToolDef[] = [];
    try {
      tools = await app.composio.fetchToolkitTools(row.slug);
    } catch {
      tools = [];
    }
    const cachedApp = app.composio.getCachedApp(row.slug);
    const appName = cachedApp?.name ?? row.slug;
    const accountLabel = (ca.accountLabel.includes("@") ? "" : await app.composio.mailAddress(row.slug, row.composio_user_id, ca.id)) || ca.accountLabel || row.alias || "Connected account";
    const ts = now();

    if (!isActiveUser(db, row.user_id)) return failTo("unauthorized"); // removed while the sign-in went on
    if (row.reconnect_id) {
      const existing = db.prepare("SELECT * FROM connections WHERE id = ? AND app = 'composio'").get(row.reconnect_id) as any;
      if (existing) {
        const oldCfg = json<any>(existing.config, {});
        const validSet = new Set(tools.map((t) => t.toolName));
        const keptEnabled = Array.isArray(oldCfg.enabledTools) ? oldCfg.enabledTools.filter((n: string) => validSet.has(n)) : [];
        const enabledTools = keptEnabled.length > 0 ? keptEnabled : pickDefaultEnabledTools(tools);
        const nextCfg = {
          ...oldCfg,
          slug: row.slug,
          appName,
          connectedAccountId: ca.id,
          composioUserId: row.composio_user_id,
          accountLabel,
          noAuth: false,
          tools,
          enabledTools,
          toolsFetchedAt: ts,
          lastError: "",
        };
        db.prepare("UPDATE connections SET config = ?, status = 'ok' WHERE id = ?").run(JSON.stringify(nextCfg), existing.id);
        const by = card && cardUser(c, card, row.user_id);
        if (card && by) {
          app.setup.finishApp(card.id, by, existing.id, card.scope, false);
          return c.redirect(app.setup.returnPath(card.id) ?? "/chats", 302);
        }
        return c.redirect(`/settings/apps?catalog_connected=${encodeURIComponent(existing.id)}&reconnected=1`, 302);
      }
    }

    // the calls above took time: is the card still open, and may this person still use it?
    const cardBy = card ? cardUser(c, card, row.user_id) : undefined;
    if (card && (!cardBy || !app.setup.isOpen(card.id))) {
      await app.composio.deleteConnectedAccount(ca.id).catch(() => {}); // a second sign-in for the same card is not kept
      return c.redirect(app.setup.returnPath(card.id) ?? "/chats", 302);
    }
    const cid = id("conn_");
    const enabledTools = pickDefaultEnabledTools(tools);
    const cfg = {
      slug: row.slug,
      appName,
      connectedAccountId: ca.id,
      composioUserId: row.composio_user_id,
      accountLabel,
      noAuth: false,
      authScheme: "OAUTH2",
      tools,
      enabledTools,
      toolsFetchedAt: ts,
    };
    const connName = uniqueCatalogConnName(appName);
    db.prepare("INSERT INTO connections(id, app, name, identity, owner_user_id, secret_id, config, status, created_at) VALUES(?,?,?,?,?,?,?,?,?)").run(
      cid,
      "composio",
      connName,
      row.identity,
      row.identity === "user" ? row.user_id : "",
      "",
      JSON.stringify(cfg),
      "ok",
      ts,
    );
    if (card && cardBy) {
      app.setup.finishApp(card.id, cardBy, cid, card.scope, true);
      return c.redirect(app.setup.returnPath(card.id) ?? "/chats", 302);
    }
    if (row.identity === "user") gateway.setGrants("connection", cid, [{ type: "workspace" }]);
    return c.redirect(`/settings/apps?catalog_connected=${encodeURIComponent(cid)}`, 302);
  });

  // ---------------------------------------------------------------- Slack and Teams events (from our control plane only)
  api.post("/api/chat-apps/events", async (c) => {
    if (!hosting(app)) throw new HttpError(404, "not found");
    if (Number(c.req.header("content-length") ?? Infinity) > 256 * 1024) throw new HttpError(413, "too large");
    const raw = await c.req.text();
    if (!app.chatApps.verify(c.req.header("x-circlechat-timestamp") ?? "", c.req.header("x-circlechat-signature") ?? "", raw)) throw new HttpError(401, "Not allowed");
    const ev = json<any>(raw, null);
    if (ev?.app === "catalog") app.events.receiveCatalog(ev);
    else await app.chatApps.onEvent(ev);
    return c.json({ ok: true });
  });
  // The browser comes back from Slack here. The ticket only works for the admin who started.
  api.get("/api/chat-apps/slack/finish", async (c) => {
    if (!hosting(app)) throw new HttpError(404, "not found");
    const a = authUser(c);
    const back = (error: string) => c.redirect(`/settings/chat-apps?${error ? `chat_app_error=${error}` : "slack=connected"}`, 302);
    if (a?.kind !== "session" || RANK[a.user.role] < RANK.admin) return back("signin");
    try {
      return back(await app.chatApps.finishSlack(String(c.req.query("ticket") ?? "").slice(0, 200), a.user.id));
    } catch {
      return back("failed");
    }
  });

  eventWebhookRoute(api, app, (status, message) => new HttpError(status, message));

  // everything below needs a session or personal API key
  api.use("/api/*", async (c, next) => {
    const a = authUser(c);
    if (!a) throw new HttpError(401, "Please sign in");
    c.set("user", a.user);
    c.set("authKind", a.kind);
    // The body of a request can arrive long after its sign-in was checked. Removed in between: nothing is done.
    for (const read of ["json", "text", "formData"] as const) {
      const body = c.req[read].bind(c.req) as () => Promise<any>;
      c.req[read] = async () => {
        const b = await body();
        if (!isActiveUser(db, a.user.id)) throw new HttpError(401, "Please sign in");
        return b;
      };
    }
    await next();
  });

  const noPasswordMessage = (providers: OAuthProviderId[]) => {
    if (providers.length === 1) return `You sign in with ${providerDisplayName(providers[0])}. Ask a workspace admin for a reset link if you want to set a password.`;
    if (providers.length > 1) return "You sign in with Google or Microsoft. Ask a workspace admin for a reset link if you want to set a password.";
    return "Your account does not have a password yet. Ask a workspace admin for a reset link.";
  };

  api.get("/api/me", (c) => c.json({ user: c.get("user") }));
  api.patch("/api/me", async (c) => {
    const u = c.get("user");
    const b = await c.req.json();
    const newName = String(b.name ?? "").trim().slice(0, 60);
    if (newName && newName !== u.name) {
      db.prepare("UPDATE users SET name = ? WHERE id = ?").run(newName, u.id);
      app.bus.emitEvent({ type: "person", userId: u.id, left: false });
    }
    if (b.tz !== undefined) {
      const tz = String(b.tz).trim();
      if (!isValidTimeZone(tz)) throw bad(`unknown time zone "${tz}"`);
      db.prepare("UPDATE users SET tz = ? WHERE id = ?").run(tz, u.id);
    }
    if (b.password !== undefined) {
      requireSession(c);
      const row = db.prepare("SELECT pass_hash FROM users WHERE id = ?").get(u.id) as any;
      if (!row.pass_hash) throw bad(noPasswordMessage(u.authProviders));
      if (!verifyPassword(String(b.currentPassword ?? ""), row.pass_hash)) throw new HttpError(403, "Your current password is wrong");
      if (String(b.password).length < 8) throw bad("password needs at least 8 characters");
      db.prepare("UPDATE users SET pass_hash = ? WHERE id = ?").run(hashPassword(String(b.password)), u.id);
      // sign out other sessions
      const current = getCookie(c, "cc_session") ?? "";
      db.prepare("DELETE FROM sessions WHERE user_id = ? AND token != ?").run(u.id, current);
      if (b.revokeKeys === true) db.prepare("UPDATE api_keys SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").run(now(), u.id);
      app.bus.emitEvent({ type: "signed_out", userId: u.id });
    }
    return c.json({ user: userById(u.id) });
  });
  // a lost phone, or a computer that somebody else uses
  api.post("/api/me/sign-out-others", (c) => {
    requireSession(c);
    const u = c.get("user");
    const r = db.prepare("DELETE FROM sessions WHERE user_id = ? AND token != ?").run(u.id, getCookie(c, "cc_session") ?? "");
    app.bus.emitEvent({ type: "signed_out", userId: u.id });
    return c.json({ ok: true, signedOut: Number(r.changes) });
  });

  // ---------------------------------------------------------------- personal API keys (session only)
  const MAX_API_KEYS = 10;
  const keyOut = (r: any) => ({
    id: r.id,
    name: r.name,
    prefix: r.prefix,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at ?? null,
  });
  api.get("/api/keys", (c) => {
    requireSession(c);
    const rows = db.prepare("SELECT id, name, prefix, created_at, last_used_at FROM api_keys WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC").all(c.get("user").id) as any[];
    return c.json({ keys: rows.map(keyOut) });
  });
  api.post("/api/keys", async (c) => {
    requireSession(c);
    const u = c.get("user");
    const b = await c.req.json();
    const name = String(need(b.name, "name")).slice(0, 60);
    const active = (db.prepare("SELECT COUNT(*) AS n FROM api_keys WHERE user_id = ? AND revoked_at IS NULL").get(u.id) as any).n;
    if (active >= MAX_API_KEYS) throw bad(`You can have at most ${MAX_API_KEYS} active API keys. Revoke one first.`);
    const raw = `cc_${token(30)}`; // cc_ + 40 url-safe base64url chars
    const prefix = raw.slice(0, 7);
    const kid = id("key_");
    const t = now();
    db.prepare("INSERT INTO api_keys(id, user_id, name, prefix, key_hash, created_at) VALUES(?,?,?,?,?,?)").run(kid, u.id, name, prefix, sha256(raw), t);
    const row = db.prepare("SELECT id, name, prefix, created_at, last_used_at FROM api_keys WHERE id = ?").get(kid);
    return c.json({ key: keyOut(row), token: raw });
  });
  api.delete("/api/keys/:id", (c) => {
    requireSession(c);
    const res = db
      .prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL")
      .run(now(), c.req.param("id"), c.get("user").id);
    if (!res.changes) throw new HttpError(404, "not found");
    app.bus.emitEvent({ type: "signed_out", userId: c.get("user").id });
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------- push notifications (session only)
  api.get("/api/push/key", (c) => {
    requireSession(c);
    return c.json({ publicKey: app.push.publicKey() });
  });
  api.get("/api/push", (c) => {
    requireSession(c);
    return c.json({ devices: app.push.listDevices(c.get("user").id) });
  });
  api.post("/api/push/subscribe", async (c) => {
    requireSession(c);
    const u = c.get("user");
    const b = await c.req.json();
    try {
      const device = app.push.subscribe(u.id, b, c.req.header("user-agent") ?? "");
      return c.json({ device });
    } catch (e) {
      throw bad((e as Error).message);
    }
  });
  api.delete("/api/push/:id", (c) => {
    requireSession(c);
    const ok = app.push.unsubscribe(c.get("user").id, c.req.param("id"));
    if (!ok) throw new HttpError(404, "not found");
    return c.json({ ok: true });
  });
  api.post("/api/push/test", async (c) => {
    requireSession(c);
    const u = c.get("user");
    const devices = app.push.listDevices(u.id);
    if (devices.length === 0) throw bad("No devices are subscribed yet");
    const keys = [`user:${u.id}`, `ip:${clientIp(c)}`];
    const wait = pushTestLimiter.blocked(keys);
    if (wait) throw new HttpError(429, `Too many test alerts. Wait ${Math.ceil(wait / 60_000)} minutes and try again.`);
    pushTestLimiter.fail(keys);
    const workspace = getSetting(db, "workspace_name") || "CircleChat";
    const r = await app.push.sendToUser(u.id, {
      chatId: "test",
      title: workspace,
      body: "Notifications are on",
      url: "/settings/server",
    });
    return c.json({ ok: true, sent: r.sent, failed: r.failed });
  });

  // ---------------------------------------------------------------- people
  // `users` are the people who work here now. `former` is only for their names next to old work, never for a choice.
  api.get("/api/users", (c) =>
    c.json({
      users: db.prepare("SELECT id, email, name, role, created_at AS createdAt FROM users WHERE left_at IS NULL ORDER BY created_at").all(),
      former: db.prepare("SELECT id, email, name, role, created_at AS createdAt, left_at AS leftAt FROM users WHERE left_at IS NOT NULL ORDER BY left_at DESC").all(),
    }),
  );
  api.post("/api/users", async (c) => {
    requireRole(c.get("user"), "admin");
    const b = await c.req.json();
    const role: Role = ["admin", "builder", "member"].includes(b.role) ? b.role : "member";
    const pw = b.password || token(9);
    const former = personWhoLeft(db, String(need(b.email, "email")).toLowerCase());
    const uid = former || id("u_");
    try {
      if (former) bringBack(db, former, { name: String(need(b.name, "name")), passHash: hashPassword(pw), role });
      else db.prepare("INSERT INTO users(id, email, name, pass_hash, role, created_at) VALUES(?,?,?,?,?,?)").run(
        uid,
        String(need(b.email, "email")).toLowerCase(),
        need(b.name, "name"),
        hashPassword(pw),
        role,
        now(),
      );
    } catch {
      throw bad("someone with that email already exists");
    }
    app.bus.emitEvent({ type: "person", userId: uid, left: false });
    return c.json({ user: userById(uid), tempPassword: b.password ? undefined : pw });
  });
  api.patch("/api/users/:id", async (c) => {
    const me = c.get("user");
    requireRole(me, "admin");
    const b = await c.req.json();
    const target = userById(c.req.param("id"));
    if (!target) throw new HttpError(404, "not found");
    if (target.role === "owner") throw bad("the owner's role can't be changed");
    if (b.role && b.role !== target.role && ["admin", "builder", "member"].includes(b.role)) {
      db.prepare("UPDATE users SET role = ? WHERE id = ?").run(b.role, target.id);
      app.bus.emitEvent({ type: "person", userId: target.id, left: false });
    }
    return c.json({ user: userById(target.id) });
  });
  api.delete("/api/users/:id", (c) => {
    requireSession(c);
    const me = c.get("user");
    requireRole(me, "admin");
    const target = userById(c.req.param("id"));
    if (!target) throw new HttpError(404, "not found");
    if (target.id === me.id) throw bad("You can't remove yourself");
    if (target.role === "owner") throw new HttpError(403, "The owner can't be removed");
    if (RANK[target.role] > RANK[me.role]) throw new HttpError(403, "You can't remove someone with a higher role");
    const r = removePerson(app, target.id, me.id);
    if (!r) throw new HttpError(404, "not found");
    return c.json({ ok: true, paused: r.paused });
  });
  api.get("/api/users/:id/keys", (c) => {
    requireSession(c);
    requireRole(c.get("user"), "admin");
    const target = userById(c.req.param("id"));
    if (!target) throw new HttpError(404, "not found");
    const rows = db.prepare("SELECT id, name, prefix, created_at, last_used_at FROM api_keys WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC").all(target.id) as any[];
    return c.json({ keys: rows.map(keyOut) });
  });
  api.delete("/api/users/:id/keys/:keyId", (c) => {
    requireSession(c);
    requireRole(c.get("user"), "admin");
    const target = userById(c.req.param("id"));
    if (!target) throw new HttpError(404, "not found");
    const res = db
      .prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL")
      .run(now(), c.req.param("keyId"), target.id);
    if (!res.changes) throw new HttpError(404, "not found");
    app.bus.emitEvent({ type: "signed_out", userId: target.id });
    return c.json({ ok: true });
  });
  api.post("/api/users/:id/reset-link", (c) => {
    requireSession(c);
    const me = c.get("user");
    requireRole(me, "admin");
    const target = userById(c.req.param("id"));
    if (!target) throw new HttpError(404, "not found");
    if (target.role === "owner" && me.role !== "owner") throw new HttpError(403, "Only the owner can create a reset link for the owner");
    if (RANK[target.role] > RANK[me.role]) throw new HttpError(403, "You can't create a reset link for someone with a higher role");
    const { rawTok, expiresAt } = createResetToken(target.id, me.id, ADMIN_RESET_TTL_MS);
    return c.json({ link: `${oauthOrigin(c)}/reset/${rawTok}`, expiresAt });
  });

  // ---------------------------------------------------------------- invites
  const INVITE_TTL_MS = 7 * 86400_000;
  const MAX_PENDING_INVITES = 50;
  const inviteOut = (r: any) => {
    const t = now();
    const status = r.revoked_at ? "revoked" : r.used_at ? "used" : r.expires_at <= t ? "expired" : "pending";
    return {
      id: r.id,
      role: r.role as Role,
      name: r.name,
      email: r.email,
      chats: json<string[]>(r.chats, []),
      createdBy: r.created_by,
      createdByName: userName(db, r.created_by),
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      usedAt: r.used_at ?? null,
      usedBy: r.used_by ?? null,
      usedByName: userName(db, r.used_by ?? ""),
      revokedAt: r.revoked_at ?? null,
      emailedAt: r.emailed_at ?? null,
      status,
    };
  };
  api.get("/api/invites", (c) => {
    requireSession(c);
    requireRole(c.get("user"), "admin");
    const rows = db.prepare("SELECT * FROM invites ORDER BY created_at DESC LIMIT 200").all() as any[];
    return c.json({ invites: rows.map(inviteOut) });
  });
  api.post("/api/invites", async (c) => {
    requireSession(c);
    const me = c.get("user");
    requireRole(me, "admin");
    const b = await c.req.json();
    const roleRaw = b.role ?? "member";
    if (!["member", "builder", "admin"].includes(roleRaw)) throw bad("role must be member, builder or admin");
    const role = roleRaw as Role;
    const name = typeof b.name === "string" ? b.name.trim().slice(0, 60) : "";
    const email = typeof b.email === "string" ? b.email.trim().toLowerCase().slice(0, 120) : "";
    const send = b.send === true;
    if (email) {
      if (!/^[^@\s<>,"]+@[^@\s<>,"]+$/.test(email)) throw bad("that email doesn't look right");
      if (db.prepare("SELECT 1 FROM users WHERE email = ? AND left_at IS NULL").get(email)) throw bad("someone with that email already exists");
    }
    if (send) {
      if (!email) throw bad("An email address is required to send an invite email");
      if (!mailConfigured(db, app.vault)) throw bad("Email is not set up yet. Configure it in Settings, Email first.");
    }
    const rawChats = Array.isArray(b.chats) ? b.chats.slice(0, 50) : [];
    const chats: string[] = [];
    for (const cid of rawChats) {
      const ch = svc.chat(String(cid));
      if (ch && ch.kind !== "dm" && !chats.includes(ch.id)) chats.push(ch.id);
    }
    const t = now();
    const pendingCount = (
      db.prepare("SELECT COUNT(*) AS n FROM invites WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > ?").get(t) as any
    ).n;
    if (pendingCount >= MAX_PENDING_INVITES) throw bad(`At most ${MAX_PENDING_INVITES} pending invites are allowed. Revoke one first.`);
    const rawTok = token(32);
    const iid = id("inv_");
    const origin = requestOrigin(c.req.url, (n) => c.req.header(n), !!app.cfg.trustProxy);
    const link = `${origin}/invite/${rawTok}`;
    db.prepare("INSERT INTO invites(id, token_hash, role, name, email, chats, created_by, created_at, expires_at) VALUES(?,?,?,?,?,?,?,?,?)").run(
      iid,
      sha256(rawTok),
      role,
      name,
      email,
      JSON.stringify(chats),
      me.id,
      t,
      t + INVITE_TTL_MS,
    );
    if (send) {
      const workspace = getSetting(db, "workspace_name") || "CircleChat";
      const greeting = name ? `Hi ${name}, ` : "";
      const rendered = renderEmail({
        heading: `Join ${workspace} on CircleChat`,
        body: `${greeting}${me.name} invited you to join ${workspace}. Use the link below to create your account. It works once and ends in 7 days.`,
        ctaLabel: `Join ${workspace}`,
        ctaUrl: link,
        why: `Sent by ${workspace}. You got this email because ${me.name} invited you. If you do not know them, you can ignore it.`,
      });
      try {
        await sendMail(db, app.vault, {
          to: email,
          subject: `${me.name} invited you to ${workspace}`,
          text: rendered.text,
          html: rendered.html,
        });
        db.prepare("UPDATE invites SET emailed_at = ? WHERE id = ?").run(now(), iid);
      } catch (e) {
        db.prepare("DELETE FROM invites WHERE id = ?").run(iid);
        throw new HttpError(502, `Could not send invite email: ${(e as Error).message}`);
      }
    }
    const row = db.prepare("SELECT * FROM invites WHERE id = ?").get(iid);
    return c.json({ invite: inviteOut(row), link });
  });
  api.delete("/api/invites/:id", (c) => {
    requireSession(c);
    requireRole(c.get("user"), "admin");
    const r = db.prepare("SELECT * FROM invites WHERE id = ?").get(c.req.param("id")) as any;
    if (!r) throw new HttpError(404, "not found");
    if (r.used_at) throw new HttpError(409, "That invite was already used");
    if (!r.revoked_at) db.prepare("UPDATE invites SET revoked_at = ? WHERE id = ?").run(now(), r.id);
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------- agents
  const agentOut = (a: any, u: User) => ({
    ...a,
    status: statusFor(app, u, app.runtime.statusOf(a.id)),
    browser: browserStatusFor(app, u, a.id, app.browser.statusOf(a.id)),
    monthCostMicros: svc.monthCostMicros(a.id),
  });
  api.get("/api/agent-templates", (c) => c.json({ templates: AGENT_TEMPLATES }));
  api.get("/api/agents", (c) => {
    const u = c.get("user");
    return c.json({ agents: svc.agents().map((a) => agentOut(a, u)) });
  });
  api.get("/api/agents/:id", (c) => {
    const a = svc.agent(c.req.param("id"));
    if (!a) throw new HttpError(404, "no such agent");
    const u = c.get("user");
    const ids = chatIdsFor(u);
    // only the chats this person can see, and none of the memories from other chats
    const chats = (db.prepare("SELECT chat_id FROM chat_members WHERE member_type = 'agent' AND member_id = ?").all(a.id) as any[])
      .filter((r) => seesChat(u, r.chat_id, ids))
      .map((r) => svc.chat(r.chat_id));
    return c.json({
      agent: agentOut(a, u),
      chats,
      memories: svc
        .memoriesFor(a.id, "")
        .filter((m: any) => m.scope === "agent" || m.byId === a.id)
        .filter((m: any) => m.scope !== "chat" || seesChat(u, m.scopeId, ids))
        .slice(0, 50),
    });
  });
  const validAgentFields = (b: any, partial: boolean) => {
    const out: any = {};
    if (!partial || b.name !== undefined) out.name = String(need(b.name, "name")).slice(0, 40);
    if (b.handle !== undefined || !partial) {
      const h = String(b.handle ?? b.name ?? "")
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, "")
        .slice(0, 30);
      if (!/^[a-z][a-z0-9_-]{1,29}$/.test(h)) throw bad("handle must start with a letter and be 2-30 characters");
      if (MENTION_ALL.has(h)) throw bad(`@${h} is kept for mentioning every agent in a chat. Pick another handle.`);
      out.handle = h;
    }
    if (b.roleTitle !== undefined) out.role_title = String(b.roleTitle).slice(0, 60);
    if (b.style !== undefined) {
      if (!STYLES.includes(b.style)) throw bad("unknown style");
      out.style = b.style;
    }
    if (b.colour !== undefined) {
      if (!COLOURS.includes(b.colour)) throw bad("unknown colour");
      out.colour = b.colour;
    }
    if (b.engine !== undefined) {
      if (!ENGINES.some((e) => e.id === b.engine)) throw bad("unknown engine");
      out.engine = b.engine;
    }
    if (b.model !== undefined) out.model = String(b.model).slice(0, 120);
    if (b.instructions !== undefined) out.instructions = String(b.instructions).slice(0, 20000);
    if (b.autonomy !== undefined) {
      if (!["ask", "act", "auto"].includes(b.autonomy)) throw bad("autonomy must be ask, act or auto");
      if (b.autonomy === "auto" && !getAutoApprovalsEnabled(db)) {
        throw bad("An admin has turned off working without approvals for this workspace.");
      }
      out.autonomy = b.autonomy;
    }
    if (b.sandbox !== undefined) {
      if (!["docker", "local"].includes(b.sandbox)) throw bad("sandbox must be docker or local");
      out.sandbox = b.sandbox;
    }
    if (b.budgetCents !== undefined) out.budget_cents = Math.max(0, Math.round(Number(b.budgetCents) || 0));
    if (b.templateId !== undefined) {
      const tid = String(b.templateId).trim();
      if (tid && !templateById(tid)) throw bad("unknown template");
      out.template_id = tid;
    }
    return out;
  };
  // also used by the "new agent" and "change agent" cards in a chat (setupRoutes.ts)
  const createAgent = (u: { id: string }, b: any): Agent => {
    const f = validAgentFields(b, false);
    if (svc.agent(f.handle)) throw bad(`@${f.handle} is taken`);
    const aid = id("a_");
    const style = f.style ?? STYLES[Math.floor(Math.random() * STYLES.length)];
    const colour = f.colour ?? COLOURS[Math.floor(Math.random() * COLOURS.length)]; // new agents get a random colour
    db.prepare(
      `INSERT INTO agents(id, handle, name, role_title, style, colour, engine, model, instructions, autonomy, sandbox, email, budget_cents, template_id, created_by, created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      aid,
      f.handle,
      f.name,
      f.role_title ?? "",
      style,
      colour,
      f.engine ?? "hermes",
      f.model ?? "",
      f.instructions ?? "",
      f.autonomy ?? "act",
      f.sandbox ?? "docker",
      `${f.handle}@agents.local`,
      f.budget_cents ?? 0,
      f.template_id ?? "",
      u.id,
      now(),
    );
    agentDirs(app.cfg.dataDir, aid);
    for (const cid of b.chats ?? []) if (svc.chat(cid)) svc.addMember(cid, "agent", aid);
    return svc.agent(aid)!;
  };
  api.post("/api/agents", async (c) => {
    const u = c.get("user");
    requireRole(u, "builder");
    return c.json({ agent: agentOut(createAgent(u, await c.req.json()), u) });
  });
  const updateAgent = async (u: { id: string; name: string }, a: Agent, b: any): Promise<Agent> => {
    const f = validAgentFields(b, true);
    if (f.handle && f.handle !== a.handle && svc.agent(f.handle)) throw bad(`@${f.handle} is taken`);
    if (f.instructions !== undefined && f.instructions !== a.instructions) {
      svc.saveInstructionVersion(a.id, a.instructions, u.id);
    }
    const keys = Object.keys(f);
    if (keys.length) db.prepare(`UPDATE agents SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`).run(...keys.map((k) => f[k]), a.id);
    if (f.autonomy !== undefined && f.autonomy !== a.autonomy) {
      const toLabel = f.autonomy === "auto" ? "Work on its own" : f.autonomy === "ask" ? "Ask first (with sandbox checks)" : "Ask first";
      const fromLabel = a.autonomy === "auto" ? "Work on its own" : a.autonomy === "ask" ? "Ask first (with sandbox checks)" : "Ask first";
      appendToolCall(db, {
        agentId: a.id,
        chatId: "",
        tool: "agent.approvals",
        args: { from: a.autonomy, to: f.autonomy, by: u.name, byUserId: u.id },
        asIdentity: u.name,
        approval: `${u.name} set ${toLabel}`,
        status: "ok",
        result: `${u.name} changed ${a.name} approvals from ${fromLabel} to ${toLabel}.`,
      });
      app.runtime.logLifecycle(a.id, `${u.name} changed approvals from ${fromLabel} to ${toLabel}`);
    }
    // engine, model or sandbox changes need a fresh process
    if (f.engine || f.model !== undefined || f.sandbox) await app.runtime.worker(a.id).stop();
    return svc.agent(a.id)!;
  };
  api.patch("/api/agents/:id", async (c) => {
    const u = c.get("user");
    requireRole(u, "builder");
    const a = svc.agent(c.req.param("id"));
    if (!a) throw new HttpError(404, "no such agent");
    return c.json({ agent: agentOut(await updateAgent(u, a, await c.req.json()), u) });
  });
  api.get("/api/agents/:id/instructions/history", (c) => {
    requireRole(c.get("user"), "builder");
    const a = svc.agent(c.req.param("id"));
    if (!a) throw new HttpError(404, "no such agent");
    return c.json({ versions: svc.instructionVersions(a.id) });
  });
  api.get("/api/agents/:id/instructions/history/:vid", (c) => {
    requireRole(c.get("user"), "builder");
    const a = svc.agent(c.req.param("id"));
    if (!a) throw new HttpError(404, "no such agent");
    const version = svc.instructionVersion(a.id, c.req.param("vid"));
    if (!version) throw new HttpError(404, "no such version");
    return c.json({ version });
  });
  api.post("/api/agents/:id/instructions/history/:vid/restore", (c) => {
    const u = c.get("user");
    requireRole(u, "builder");
    const a = svc.agent(c.req.param("id"));
    if (!a) throw new HttpError(404, "no such agent");
    const updated = svc.restoreInstructionVersion(a.id, c.req.param("vid"), u.id);
    if (!updated) throw new HttpError(404, "no such version");
    return c.json({ agent: agentOut(updated, c.get("user")) });
  });
  api.put("/api/agents/:id/avatar", async (c) => {
    requireRole(c.get("user"), "builder");
    const a = svc.agent(c.req.param("id"));
    if (!a) throw new HttpError(404, "no such agent");
    const ct = (c.req.header("content-type") ?? "").toLowerCase();
    const cl = Number(c.req.header("content-length") ?? 0);
    let saved: { field: string; mime: string; version: string; size: number };
    try {
      if (ct.startsWith("multipart/form-data")) {
        if (cl > MAX_AVATAR_BYTES + 1024 * 1024) throw new FileTooLargeError(MAX_AVATAR_BYTES);
        const form = await c.req.formData();
        let entry: File | null = null;
        for (const k of ["file", "avatar"]) {
          const v = form.get(k);
          if (v instanceof File) {
            entry = v;
            break;
          }
        }
        if (!entry) {
          for (const v of form.values()) {
            if (v instanceof File) {
              entry = v;
              break;
            }
          }
        }
        if (!entry) throw bad("image is required");
        saved = await saveAgentAvatar(app.cfg.dataDir, a.id, entry.stream(), MAX_AVATAR_BYTES);
      } else {
        if (cl > MAX_AVATAR_BYTES) throw new FileTooLargeError(MAX_AVATAR_BYTES);
        const body = c.req.raw.body;
        if (!body) throw bad("image is required");
        saved = await saveAgentAvatar(app.cfg.dataDir, a.id, body, MAX_AVATAR_BYTES);
      }
    } catch (e) {
      if (e instanceof FileTooLargeError) throw new HttpError(413, e.message);
      if (e instanceof HttpError) throw e;
      throw bad((e as Error).message || "could not save picture");
    }
    db.prepare("UPDATE agents SET avatar = ? WHERE id = ?").run(saved.field, a.id);
    return c.json({ agent: agentOut(svc.agent(a.id), c.get("user")) });
  });
  api.delete("/api/agents/:id/avatar", (c) => {
    requireRole(c.get("user"), "builder");
    const a = svc.agent(c.req.param("id"));
    if (!a) throw new HttpError(404, "no such agent");
    db.prepare("UPDATE agents SET avatar = '' WHERE id = ?").run(a.id);
    removeAgentAvatar(app.cfg.dataDir, a.id);
    return c.json({ agent: agentOut(svc.agent(a.id), c.get("user")) });
  });
  api.get("/api/agents/:id/avatar", (c) => {
    const key = c.req.param("id");
    const row = db.prepare("SELECT id, avatar FROM agents WHERE id = ? OR handle = ?").get(key, key.toLowerCase()) as { id: string; avatar?: string } | undefined;
    const parsed = parseAvatarField(row?.avatar);
    if (!row || !parsed) throw new HttpError(404, "no custom picture");
    let diskPath: string;
    try {
      diskPath = avatarDiskPath(app.cfg.dataDir, row.id);
    } catch {
      throw new HttpError(404, "no custom picture");
    }
    if (!existsSync(diskPath)) throw new HttpError(404, "picture missing");
    const etag = `"${parsed.version}"`;
    const cacheHeader = "private, max-age=31536000, immutable";
    const inm = c.req.header("if-none-match") ?? "";
    if (inm && inm.split(",").some((t) => t.trim().replace(/^W\//, "") === etag)) {
      return new Response(null, { status: 304, headers: { etag, "cache-control": cacheHeader } });
    }
    const st = statSync(diskPath);
    const stream = Readable.toWeb(createReadStream(diskPath)) as unknown as ReadableStream;
    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": parsed.mime,
        "content-length": String(st.size),
        etag,
        "cache-control": cacheHeader,
        "x-content-type-options": "nosniff",
      },
    });
  });
  api.delete("/api/agents/:id", async (c) => {
    requireRole(c.get("user"), "admin");
    const a = svc.agent(c.req.param("id"));
    if (!a) throw new HttpError(404, "no such agent");
    await app.browser.removeAgent(a.id);
    await app.runtime.worker(a.id).stop();
    const mb = app.mailboxes.getByAgent(a.id);
    if (mb) app.mailboxes.pause(a.id);
    db.prepare("UPDATE agents SET archived = 1, handle = handle || '-archived-' || ? WHERE id = ?").run(Date.now(), a.id);
    return c.json({ ok: true });
  });
  api.post("/api/agents/:id/:action{pause|wake|restart|cancel}", async (c) => {
    const a = svc.agent(c.req.param("id"));
    if (!a) throw new HttpError(404, "no such agent");
    const w = app.runtime.worker(a.id);
    const action = c.req.param("action");
    // builders run agents; anyone in the chat an agent is working in may stop that turn
    const u = c.get("user");
    const inThatChat = action === "cancel" && !!w.status.chatId && svc.takesPart(u.id, w.status.chatId);
    if (!inThatChat) requireRole(u, "builder");
    if (action === "pause") await w.stop();
    if (action === "cancel") w.cancelTurn();
    const start = () =>
      w.ensureStarted().catch(() => {
        throw new HttpError(502, `${a.name} could not start. The reason is in its activity log.`);
      });
    if (action === "wake") {
      await start();
      if (svc.queued(a.id).length) void w.pump().catch(() => {});
    }
    if (action === "restart") {
      await w.stop();
      await start();
      if (svc.queued(a.id).length) void w.pump().catch(() => {});
    }
    return c.json({ status: statusFor(app, u, app.runtime.statusOf(a.id)) });
  });
  api.post("/api/agents/:id/new-session", async (c) => {
    requireRole(c.get("user"), "builder");
    const a = svc.agent(c.req.param("id"));
    if (!a) throw new HttpError(404, "no such agent");
    const chatId = (await c.req.json()).chatId;
    const scopes = chatId ? [String(chatId)] : (db.prepare("SELECT scope FROM agent_sessions WHERE agent_id = ?").all(a.id) as any[]).map((r) => r.scope);
    for (const s of scopes) await app.runtime.worker(a.id).newSession(s);
    return c.json({ ok: true });
  });
  const BROWSER_OF_OTHERS = "Only people in the chat where this browser was last used can open it.";
  api.get("/api/agents/:id/browser", async (c) => {
    const a = svc.agent(c.req.param("id"));
    if (!a) throw new HttpError(404, "no such agent");
    const u = c.get("user");
    if (!canViewAgentBrowser(app, u, a.id)) throw new HttpError(403, BROWSER_OF_OTHERS);
    const availability = await app.browser.availability();
    const logins = app.logins.listForAgent(a.id).map((l) => ({
      id: l.id,
      name: l.name,
      host: l.host,
      username: l.username,
      hasTotp: l.hasTotp,
      lastUsedAt: l.lastUsedAt,
    }));
    return c.json({ status: app.browser.statusOf(a.id), availability, logins, actions: app.browser.recentActionsOf(a.id) });
  });
  api.post("/api/agents/:id/browser/start", async (c) => {
    const a = svc.agent(c.req.param("id"));
    if (!a) throw new HttpError(404, "no such agent");
    const u = c.get("user");
    if (!canViewAgentBrowser(app, u, a.id)) throw new HttpError(403, BROWSER_OF_OTHERS);
    try {
      const status = await app.browser.startForPerson(a.id);
      return c.json({ status });
    } catch (e) {
      throw bad((e as Error).message);
    }
  });
  api.post("/api/agents/:id/browser/stop", async (c) => {
    requireRole(c.get("user"), "builder");
    const a = svc.agent(c.req.param("id"));
    if (!a) throw new HttpError(404, "no such agent");
    await app.browser.stop(a.id);
    return c.json({ status: app.browser.statusOf(a.id) });
  });
  api.post("/api/agents/:id/browser/clear", async (c) => {
    requireRole(c.get("user"), "builder");
    const a = svc.agent(c.req.param("id"));
    if (!a) throw new HttpError(404, "no such agent");
    await app.browser.clearData(a.id);
    return c.json({ status: app.browser.statusOf(a.id) });
  });
  api.post("/api/agents/:id/browser/control", async (c) => {
    const a = svc.agent(c.req.param("id"));
    if (!a) throw new HttpError(404, "no such agent");
    const u = c.get("user");
    const b = await c.req.json();
    const action = String(b.action ?? "");
    const givesBack = action === "release" && app.browser.statusOf(a.id).controlBy?.userId === u.id;
    if (!givesBack && !canViewAgentBrowser(app, u, a.id)) throw new HttpError(403, BROWSER_OF_OTHERS);
    try {
      if (action === "take") return c.json({ status: app.browser.takeControl(a.id, u.id, u.name) });
      if (action === "release") return c.json({ status: browserStatusFor(app, u, a.id, app.browser.releaseControl(a.id, RANK[u.role] >= RANK.admin ? undefined : u.id)) });
      throw bad("action must be take or release");
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(409, (e as Error).message);
    }
  });
  api.get("/api/agents/:id/activity", (c) => {
    const a = svc.agent(c.req.param("id"));
    if (!a) throw new HttpError(404, "no such agent");
    // entries from chats this person can't see are left out; engine output with no chat is for builders
    const u = c.get("user");
    const ids = chatIdsFor(u);
    const builder = RANK[u.role] >= RANK.builder;
    const ok = (cid: string | undefined) => (cid ? ids.has(cid) : builder);
    return c.json({
      status: statusFor(app, u, app.runtime.statusOf(a.id)),
      activity: app.runtime
        .worker(a.id)
        .recentActivity(Number(c.req.query("limit") ?? 300))
        .filter((e: any) => ok(e.chatId)),
      queued: svc.queued(a.id).filter((d: any) => ok(d.chatId)),
    });
  });
  api.post("/api/agents/import/inspect", async (c) => {
    requireRole(c.get("user"), "builder");
    const b = await c.req.json();
    try {
      return c.json({ found: inspectAgentFolder(String(need(b.path, "path"))) });
    } catch (e) {
      throw bad((e as Error).message);
    }
  });
  api.post("/api/agents/import", async (c) => {
    const u = c.get("user");
    requireRole(u, "builder");
    const b = await c.req.json();
    let found;
    try {
      found = inspectAgentFolder(String(need(b.path, "path")));
    } catch (e) {
      throw bad((e as Error).message);
    }
    const handle =
      String(b.handle ?? found.name)
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, "")
        .slice(0, 30) || "imported";
    if (MENTION_ALL.has(handle)) throw bad(`@${handle} is kept for mentioning every agent in a chat. Pick another handle.`);
    if (svc.agent(handle)) throw bad(`@${handle} is taken`);
    const aid = id("a_");
    db.prepare(
      `INSERT INTO agents(id, handle, name, role_title, style, colour, engine, model, instructions, autonomy, sandbox, email, created_by, created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      aid,
      handle,
      b.name ?? found.name,
      b.roleTitle ?? "",
      STYLES[Math.floor(Math.random() * STYLES.length)],
      COLOURS[Math.floor(Math.random() * COLOURS.length)],
      b.engine ?? found.kind,
      b.model ?? "",
      found.instructions,
      "act",
      b.sandbox ?? "docker",
      `${handle}@agents.local`,
      u.id,
      now(),
    );
    const { home } = agentDirs(app.cfg.dataDir, aid);
    const skills = found.skillsDir ? copySkills(found.skillsDir, home) : 0;
    let mems = 0;
    for (const m of found.memories) {
      try {
        svc.remember({ scope: "agent", scopeId: aid, text: m, source: `imported from ${found.kind}`, byType: "user", byId: u.id });
        mems++;
      } catch {}
    }
    return c.json({ agent: agentOut(svc.agent(aid), c.get("user")), imported: { memories: mems, skills } });
  });
  api.get("/api/agents/:id/export", (c) => {
    requireRole(c.get("user"), "builder");
    const a = svc.agent(c.req.param("id"));
    if (!a) throw new HttpError(404, "no such agent");
    const inst = stripSecretLines(a.instructions);
    let skipped = inst.skipped;
    const rawMems = db
      .prepare("SELECT text, created_at FROM memories WHERE scope = 'agent' AND scope_id = ? AND forgotten_at IS NULL ORDER BY created_at ASC LIMIT 200")
      .all(a.id) as { text: string; created_at: number }[];
    const memories: { text: string; createdAt: number }[] = [];
    for (const m of rawMems) {
      if (looksSecret(m.text)) {
        skipped++;
        continue;
      }
      memories.push({ text: m.text, createdAt: m.created_at });
    }
    const { home } = agentDirs(app.cfg.dataDir, a.id);
    const sk = readAgentSkills(home);
    skipped += sk.skipped;
    const payload = {
      format: "circlechat-agent",
      version: 1,
      exportedAt: new Date().toISOString(),
      skipped,
      agent: {
        name: a.name,
        handle: a.handle,
        roleTitle: a.roleTitle,
        style: a.style,
        colour: a.colour,
        engine: a.engine,
        model: a.model,
        autonomy: a.autonomy,
        instructions: inst.text,
        ...(a.templateId ? { templateId: a.templateId } : {}),
      },
      memories,
      skills: sk.skills,
      librarySkills: exportLibrary(app.skills, a.id),
    };
    return new Response(JSON.stringify(payload, null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="${a.handle}.circlechat-agent.json"`,
        "cache-control": "no-store",
        "x-circlechat-skipped": String(skipped),
      },
    });
  });
  api.post("/api/agents/import-file", async (c) => {
    const u = c.get("user");
    requireRole(u, "builder");
    const lenHdr = Number(c.req.header("content-length") ?? 0);
    if (lenHdr > MAX_IMPORT_FILE_BYTES) throw bad("file is too large (max 5 MB)");
    const raw = await c.req.text();
    if (Buffer.byteLength(raw, "utf8") > MAX_IMPORT_FILE_BYTES) throw bad("file is too large (max 5 MB)");
    let b: any;
    try {
      b = JSON.parse(raw);
    } catch {
      throw bad("file is not valid JSON");
    }
    if (!b || typeof b !== "object" || Array.isArray(b)) throw bad("invalid agent file");
    if (b.format !== "circlechat-agent") throw bad("this file is not a CircleChat agent export");
    if (b.version !== 1) throw bad(`unsupported agent file version (${String(b.version)}); this server supports version 1`);
    if (!b.agent || typeof b.agent !== "object" || Array.isArray(b.agent)) throw bad("missing agent details");

    const f = validAgentFields(b.agent, false);
    const warnings: string[] = [];
    const baseHandle: string = f.handle;
    let handle = baseHandle;
    if (svc.agent(handle)) {
      let n = 2;
      while (svc.agent(handle)) {
        const suffix = String(n++);
        handle = `${baseHandle.slice(0, 30 - suffix.length)}${suffix}`;
      }
      warnings.push(`Handle @${baseHandle} was already taken, so this agent was imported as @${handle}.`);
    }

    const instClean = stripSecretLines(f.instructions ?? "");
    let skipped = instClean.skipped;

    if (b.memories !== undefined && !Array.isArray(b.memories)) throw bad("memories must be a list");
    const rawMemories: any[] = b.memories ?? [];
    if (rawMemories.length > MAX_IMPORT_MEMORIES) {
      warnings.push(`Only the first ${MAX_IMPORT_MEMORIES} memories were imported.`);
    }
    const cleanMemories: string[] = [];
    for (const item of rawMemories.slice(0, MAX_IMPORT_MEMORIES)) {
      const txt = typeof item === "string" ? item : item && typeof item === "object" && typeof item.text === "string" ? item.text : null;
      if (txt === null) throw bad("each memory must have a text string");
      const trimmed = txt.trim().slice(0, 2000);
      if (!trimmed) continue;
      if (looksSecret(trimmed)) {
        skipped++;
        continue;
      }
      cleanMemories.push(trimmed);
    }

    if (b.skills !== undefined && !Array.isArray(b.skills)) throw bad("skills must be a list");
    const rawSkills: any[] = b.skills ?? [];
    if (rawSkills.length > MAX_SKILL_FILES) throw bad(`too many skill files (max ${MAX_SKILL_FILES})`);
    const cleanSkills: { path: string; content: string }[] = [];
    const seenPaths = new Set<string>();
    for (const item of rawSkills) {
      if (!item || typeof item !== "object" || typeof item.content !== "string") throw bad("each skill must have a path and content");
      let rel: string;
      try {
        rel = validateSkillPath(item.path);
      } catch (e) {
        throw bad((e as Error).message);
      }
      if (Buffer.byteLength(item.content, "utf8") > MAX_SKILL_FILE_BYTES) {
        throw bad(`skill file ${rel} is too large (max 100 kB)`);
      }
      if (seenPaths.has(rel)) continue;
      seenPaths.add(rel);
      const cleaned = stripSecretLines(item.content);
      skipped += cleaned.skipped;
      cleanSkills.push({ path: rel, content: cleaned.text });
    }

    const engineId: string = f.engine ?? "hermes";
    if (!engineId.startsWith("mock")) {
      const statuses = await app.engineStatus();
      const eng = statuses.find((e) => e.id === engineId);
      if (eng && !eng.installed) {
        warnings.push(`${eng.name} is not installed yet. Install it in Settings, Engines before chatting.`);
      }
    }

    const aid = id("a_");
    const style = f.style ?? STYLES[Math.floor(Math.random() * STYLES.length)];
    const colour = f.colour ?? COLOURS[Math.floor(Math.random() * COLOURS.length)];
    const sandbox = f.sandbox ?? (engineId.startsWith("mock") ? "local" : "docker");
    db.prepare(
      `INSERT INTO agents(id, handle, name, role_title, style, colour, engine, model, instructions, autonomy, sandbox, email, budget_cents, template_id, created_by, created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      aid,
      handle,
      f.name,
      f.role_title ?? "",
      style,
      colour,
      engineId,
      f.model ?? "",
      instClean.text,
      f.autonomy ?? "act",
      sandbox,
      `${handle}@agents.local`,
      0,
      f.template_id ?? "",
      u.id,
      now(),
    );

    const { home } = agentDirs(app.cfg.dataDir, aid);
    const skillsWritten = writeAgentSkills(home, cleanSkills);

    let memsAdded = 0;
    if (cleanMemories.length && svc.memoryPaused()) {
      warnings.push("Memory is paused, so memories were not imported.");
    } else {
      for (const m of cleanMemories) {
        try {
          svc.remember({ scope: "agent", scopeId: aid, text: m, source: "imported from file", byType: "user", byId: u.id });
          memsAdded++;
        } catch {
          skipped++;
        }
      }
    }

    const library = importLibrary(app.skills, b.librarySkills, aid, u.id);
    warnings.push(...library.warnings);

    return c.json({
      agent: agentOut(svc.agent(aid), c.get("user")),
      summary: { memories: memsAdded, skills: skillsWritten + library.added, skipped, warnings },
    });
  });

  // ---------------------------------------------------------------- chats + messages
  const canSee = (u: User, cid: string) => {
    const chat = svc.chat(cid);
    if (!chat) throw new HttpError(404, "no such chat");
    if (svc.canRead(u.id, cid)) return chat;
    throw new HttpError(403, "You're not in that chat");
  };
  setupRoutes(api, app, {
    decider: (c, chatId) => {
      const u = c.get("user") as User;
      canSee(u, chatId);
      requireRole(u, "builder");
      return u;
    },
    createAgent,
    updateAgent,
    fail: (status, message) => new HttpError(status, message),
  });
  const kickFirstTask = (uid: string) => {
    try {
      startFirstTask(db, svc, uid);
    } catch (e) {
      console.error(`first task failed: ${(e as Error).message}`);
    }
  };
  api.get("/api/chats", (c) => {
    const uid = c.get("user").id;
    kickFirstTask(uid); // a new hosted workspace: the first agent starts its first task on first open
    return c.json({ chats: svc.chatsForUser(uid), hasSentMessages: svc.userHasSentAnywhere(uid) });
  });
  api.post("/api/chats", async (c) => {
    const u = c.get("user");
    const b = await c.req.json();
    if (b.dmAgent) return c.json({ chat: svc.chat(svc.dmWith(u.id, String(b.dmAgent))) });
    const members = [{ type: "user" as const, id: u.id }];
    for (const uid of b.users ?? []) if (userById(uid)) members.push({ type: "user", id: uid });
    for (const aid of b.agents ?? []) if (svc.agent(aid)) members.push({ type: "agent", id: svc.agent(aid)!.id } as any);
    const cid = svc.createChat("group", String(need(b.name, "name")).slice(0, 80), u.id, members);
    return c.json({ chat: svc.chat(cid) });
  });
  api.get("/api/chats/:id", (c) => {
    const u = c.get("user");
    const chat = canSee(u, c.req.param("id"));
    kickFirstTask(u.id);
    return c.json({
      chat,
      agents: svc.chatAgents(chat.id).map((a) => agentOut(a, u)),
      startersHidden: svc.startersHidden(chat.id, u.id),
      hasSentMessage: svc.userHasSentInChat(chat.id, u.id),
    });
  });
  api.patch("/api/chats/:id", async (c) => {
    const chat = canSee(c.get("user"), c.req.param("id"));
    const b = await c.req.json();
    if (b.name) {
      db.prepare("UPDATE chats SET name = ? WHERE id = ?").run(String(b.name).slice(0, 80), chat.id);
      app.bus.emitEvent({ type: "chat", chat: svc.chat(chat.id) });
    }
    return c.json({ chat: svc.chat(chat.id) });
  });
  api.post("/api/chats/:id/members", async (c) => {
    const u = c.get("user");
    const chat = canSee(u, c.req.param("id"));
    const b = await c.req.json();
    const type = b.type === "agent" ? "agent" : "user";
    const mid = type === "agent" ? svc.agent(String(b.id))?.id : userById(String(b.id))?.id;
    if (!mid) throw bad("not found");
    if (!!b.remove === svc.isMember(chat.id, type, mid)) {
      const who = app.gateway.authorName(type, mid);
      if (b.remove) svc.removeMember(chat.id, type, mid);
      else svc.addMember(chat.id, type, mid);
      if (chat.kind === "group")
        svc.tellMember(chat.id, mid === u.id ? `${who} left.` : `${u.name} ${b.remove ? "removed" : "added"} ${who}.`, type === "user" && !b.remove ? { userId: mid } : undefined);
    }
    return c.json({ chat: svc.chat(chat.id) });
  });
  api.get("/api/chats/:id/messages", (c) => {
    const u = c.get("user");
    const chat = canSee(u, c.req.param("id"));
    const before = c.req.query("before") ? Number(c.req.query("before")) : undefined;
    const raw = svc.messagesWithReactions(chat.id, u.id, before, Math.min(Number(c.req.query("limit") ?? 100), 200));
    const messages = RANK[u.role] >= RANK.admin ? raw : raw.filter((m) => !m.meta?.ownerOnly);
    return c.json({ messages });
  });
  api.post("/api/chats/:id/files", async (c) => {
    const u = c.get("user");
    const chat = canSee(u, c.req.param("id"));
    const limit = maxUploadBytes(app.cfg.maxUploadMb);
    const ct = (c.req.header("content-type") ?? "").toLowerCase();
    const cl = Number(c.req.header("content-length") ?? 0);
    const fid = id("f_");
    let rawName = "";
    let saved: { size: number; sha256: string; head: Buffer };
    try {
      if (ct.startsWith("multipart/form-data")) {
        if (cl > limit + 1024 * 1024) throw new FileTooLargeError(limit);
        const form = await c.req.formData();
        let entry: File | null = null;
        const f = form.get("file");
        if (f instanceof File) entry = f;
        else {
          for (const v of form.values()) {
            if (v instanceof File) {
              entry = v;
              break;
            }
          }
        }
        if (!entry) throw bad("file is required");
        rawName = entry.name || String(form.get("name") ?? "file");
        saved = await saveStreamToFile(app.cfg.dataDir, fid, entry.stream(), limit);
      } else {
        if (cl > limit) throw new FileTooLargeError(limit);
        const hdrName = c.req.header("x-file-name") ?? c.req.query("name") ?? "file";
        try {
          rawName = decodeURIComponent(hdrName);
        } catch {
          rawName = hdrName;
        }
        const body = c.req.raw.body;
        const empty = async function* () {
          /* zero-byte file */
        };
        saved = await saveStreamToFile(app.cfg.dataDir, fid, body ?? empty(), limit);
      }
    } catch (e) {
      removeFileOnDisk(app.cfg.dataDir, fid);
      if (e instanceof FileTooLargeError) throw new HttpError(413, e.message);
      if (e instanceof HttpError) throw e;
      throw bad((e as Error).message || "upload failed");
    }
    if (!isActiveUser(db, u.id)) {
      removeFileOnDisk(app.cfg.dataDir, fid); // removed while the file was on its way
      throw new HttpError(401, "Please sign in");
    }
    const name = cleanFileName(rawName);
    const sniffed = sniffFile(saved.head, name);
    const file = svc.insertFile({
      id: fid,
      chatId: chat.id,
      uploaderType: "user",
      uploaderId: u.id,
      name,
      mime: sniffed.mime,
      size: saved.size,
      width: sniffed.width,
      height: sniffed.height,
      sha256: saved.sha256,
    });
    return c.json({ file });
  });
  api.get("/api/files", (c) => {
    const u = c.get("user");
    const chat = (c.req.query("chat") ?? "").trim();
    if (chat) canSee(u, chat);
    const kindRaw = (c.req.query("kind") ?? "").trim();
    if (kindRaw && !["image", "document", "other"].includes(kindRaw)) {
      throw bad("kind must be image, document or other");
    }
    const typeRaw = (c.req.query("type") ?? "").trim();
    if (typeRaw && !(FILE_TYPE_BUCKETS as readonly string[]).includes(typeRaw)) {
      throw bad("type must be image, document, spreadsheet, pdf, archive or other");
    }
    const fromRaw = (c.req.query("from") ?? "").trim();
    if (fromRaw && !["user", "agent"].includes(fromRaw)) {
      throw bad("from must be user or agent");
    }
    const senderRaw = (c.req.query("sender") ?? "").trim();
    let senderType: "user" | "agent" | undefined;
    let senderId: string | undefined;
    if (senderRaw) {
      const m = /^(user|agent):([A-Za-z0-9_-]{1,80})$/.exec(senderRaw);
      if (!m) throw bad("invalid sender");
      senderType = m[1] as "user" | "agent";
      senderId = m[2];
    }
    const sinceRaw = (c.req.query("since") ?? "").trim();
    let sinceTs: number | undefined;
    if (sinceRaw) {
      if (/^\d{1,16}$/.test(sinceRaw)) {
        const n = Number(sinceRaw);
        if (!Number.isSafeInteger(n) || n < 0) throw bad("invalid since");
        sinceTs = n;
      } else if (sinceRaw === "today") {
        const d = new Date();
        d.setHours(0, 0, 0, 0);
        sinceTs = d.getTime();
      } else if (sinceRaw === "7d") {
        sinceTs = Date.now() - 7 * 86400_000;
      } else if (sinceRaw === "30d") {
        sinceTs = Date.now() - 30 * 86400_000;
      } else if (sinceRaw === "year") {
        sinceTs = new Date(new Date().getFullYear(), 0, 1).getTime();
      } else {
        throw bad("invalid since");
      }
    }
    const sortRaw = (c.req.query("sort") ?? "").trim();
    if (sortRaw && !["modified", "name", "size"].includes(sortRaw)) {
      throw bad("sort must be modified, name or size");
    }
    const sort: FileSortField = (sortRaw || "modified") as FileSortField;
    const dirRaw = (c.req.query("dir") ?? "").trim();
    if (dirRaw && !["asc", "desc"].includes(dirRaw)) {
      throw bad("dir must be asc or desc");
    }
    const dir: SortDir = (dirRaw || (sort === "name" ? "asc" : "desc")) as SortDir;
    const q = (c.req.query("q") ?? "").trim().slice(0, 200);
    const limitRaw = (c.req.query("limit") ?? "").trim();
    let limit = 40;
    if (limitRaw) {
      const n = Number(limitRaw);
      if (!Number.isFinite(n) || n < 1) throw bad("limit must be a positive number");
      limit = Math.min(60, Math.floor(n));
    }
    const beforeRaw = (c.req.query("before") ?? "").trim().slice(0, 460);
    let beforeTs: number | undefined;
    let beforeSize: number | undefined;
    let beforeName: string | undefined;
    let beforeId: string | undefined;
    if (beforeRaw) {
      if (sort === "modified") {
        const sep = beforeRaw.indexOf(":");
        const tsStr = sep >= 0 ? beforeRaw.slice(0, sep) : beforeRaw;
        const idStr = sep >= 0 ? beforeRaw.slice(sep + 1) : "";
        const ts = Number(tsStr);
        if (!Number.isFinite(ts) || ts < 0 || !Number.isInteger(ts)) throw bad("invalid cursor");
        if (sep >= 0 && !/^f_[A-Za-z0-9_-]+$/.test(idStr)) throw bad("invalid cursor");
        beforeTs = ts;
        if (idStr) beforeId = idStr;
      } else if (sort === "size") {
        const sep = beforeRaw.indexOf(":");
        if (sep < 1) throw bad("invalid cursor");
        const sizeStr = beforeRaw.slice(0, sep);
        const idStr = beforeRaw.slice(sep + 1);
        const sz = Number(sizeStr);
        if (!Number.isFinite(sz) || sz < 0 || !Number.isInteger(sz)) throw bad("invalid cursor");
        if (!/^f_[A-Za-z0-9_-]+$/.test(idStr)) throw bad("invalid cursor");
        beforeSize = sz;
        beforeId = idStr;
      } else {
        const sep = beforeRaw.indexOf(":");
        if (sep < 1) throw bad("invalid cursor");
        const idStr = beforeRaw.slice(0, sep);
        const nameB64 = beforeRaw.slice(sep + 1);
        if (!/^f_[A-Za-z0-9_-]+$/.test(idStr)) throw bad("invalid cursor");
        if (!/^[A-Za-z0-9_-]*$/.test(nameB64) || nameB64.length > 400) throw bad("invalid cursor");
        const decoded = Buffer.from(nameB64, "base64url").toString("utf8");
        if (decoded.length > 250) throw bad("invalid cursor");
        beforeName = decoded;
        beforeId = idStr;
      }
    }
    return c.json(
      svc.listLibraryFiles({
        userId: u.id,
        chatId: chat || undefined,
        kind: (kindRaw || undefined) as "image" | "document" | "other" | undefined,
        type: (typeRaw || undefined) as FileTypeBucket | undefined,
        from: (fromRaw || undefined) as "user" | "agent" | undefined,
        senderType,
        senderId,
        sinceTs,
        q: q || undefined,
        sort,
        dir,
        beforeTs,
        beforeSize,
        beforeName,
        beforeId,
        limit,
      }),
    );
  });
  api.get("/api/files/:id/view", (c) => {
    const u = c.get("user");
    const f = svc.file(c.req.param("id"));
    if (!f) throw new HttpError(404, "no such file");
    canSee(u, f.chatId);
    if (!isHtmlName(f.name) || f.size > MAX_HTML_VIEW_BYTES) throw bad("this file can't be shown as a page");
    const diskPath = fileDiskPath(app.cfg.dataDir, f.id);
    if (!existsSync(diskPath)) throw new HttpError(404, "file missing");
    return new Response(Readable.toWeb(createReadStream(diskPath)) as unknown as ReadableStream, {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-length": String(statSync(diskPath).size),
        "content-security-policy": HTML_VIEW_CSP,
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "cache-control": "private, max-age=3600",
      },
    });
  });
  api.get("/api/files/:id", (c) => {
    const u = c.get("user");
    const f = svc.file(c.req.param("id"));
    if (!f) throw new HttpError(404, "no such file");
    canSee(u, f.chatId);
    let diskPath: string;
    try {
      diskPath = fileDiskPath(app.cfg.dataDir, f.id);
    } catch {
      throw new HttpError(404, "no such file");
    }
    if (!existsSync(diskPath)) throw new HttpError(404, "file missing");
    // The browser may keep the file but must ask each time: somebody else may use this browser, or the person left the chat.
    const cache = { "cache-control": "private, no-cache", etag: `"${f.sha256}"` };
    if (f.sha256 && (c.req.header("if-none-match") ?? "").includes(f.sha256)) return new Response(null, { status: 304, headers: cache });
    const st = statSync(diskPath);
    const inline = INLINE_IMAGE_MIMES.has(f.mime) && c.req.query("download") !== "1";
    const stream = Readable.toWeb(createReadStream(diskPath)) as unknown as ReadableStream;
    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": inline ? f.mime : "application/octet-stream",
        "content-disposition": contentDisposition(inline ? "inline" : "attachment", f.name),
        "content-length": String(st.size),
        "x-content-type-options": "nosniff",
        ...cache,
      },
    });
  });
  api.post("/api/chats/:id/messages", async (c) => {
    const u = c.get("user");
    const chat = canSee(u, c.req.param("id"));
    if (chat.kind === "agents" && !svc.isMember(chat.id, "user", u.id)) svc.addMember(chat.id, "user", u.id); // stepping in
    const b = await c.req.json();
    let attachedFiles: ReturnType<typeof svc.validatePendingUserFiles> = [];
    if (b.files !== undefined && b.files !== null) {
      try {
        attachedFiles = svc.validatePendingUserFiles(b.files, chat.id, u.id);
      } catch (e) {
        throw bad((e as Error).message);
      }
    }
    const rawBody = typeof b.body === "string" ? b.body.trim() : "";
    if (!rawBody && attachedFiles.length === 0) throw bad("message is required");
    const body = rawBody.slice(0, 20000);
    const meta: Record<string, any> = {};
    if (b.replyTo !== undefined && b.replyTo !== null && b.replyTo !== "") {
      if (typeof b.replyTo !== "string") throw bad("replyTo must be a message id");
      const replyMeta = svc.buildReplyMeta(chat.id, b.replyTo);
      if (!replyMeta) throw bad("replyTo must be a text message in this chat");
      meta.replyTo = replyMeta;
    }
    if (attachedFiles.length) meta.files = attachedFiles.map(toMessageFileMeta);
    const skill = app.skills.slashMeta(body); // "/refund-replies …"
    if (skill) meta.skill = skill;
    if (isStopWord(body) && chat.kind === "dm") app.runtime.stopWorkIn(chat.id);
    const m = svc.post({
      chatId: chat.id,
      authorType: "user",
      authorId: u.id,
      body,
      meta: Object.keys(meta).length ? meta : undefined,
      attachFileIds: attachedFiles.map((f) => f.id),
    });
    svc.markRead(chat.id, u.id);
    return c.json({ message: m });
  });
  api.post("/api/chats/:id/warm", (c) => {
    const chat = canSee(c.get("user"), c.req.param("id"));
    app.runtime.warmChat(chat.id);
    return c.json({ ok: true });
  });
  api.post("/api/chats/:id/read", (c) => {
    const chat = canSee(c.get("user"), c.req.param("id"));
    svc.markRead(chat.id, c.get("user").id);
    return c.json({ ok: true });
  });
  api.post("/api/chats/:id/unread", (c) => {
    const u = c.get("user");
    const chat = canSee(u, c.req.param("id"));
    svc.markUnread(chat.id, u.id);
    return c.json({ ok: true });
  });
  api.put("/api/chats/:id/pin", (c) => {
    const u = c.get("user");
    const chat = canSee(u, c.req.param("id"));
    try {
      svc.pinChat(chat.id, u.id);
    } catch (e) {
      throw bad((e as Error).message);
    }
    return c.json({ pinned: true });
  });
  api.delete("/api/chats/:id/pin", (c) => {
    const u = c.get("user");
    const chat = canSee(u, c.req.param("id"));
    svc.unpinChat(chat.id, u.id);
    return c.json({ pinned: false });
  });
  api.post("/api/chats/:id/starters/hide", (c) => {
    const u = c.get("user");
    const chat = canSee(u, c.req.param("id"));
    svc.hideStarters(chat.id, u.id);
    return c.json({ ok: true, startersHidden: true });
  });
  api.put("/api/messages/:id/reactions", async (c) => {
    const u = c.get("user");
    const msg = svc.message(c.req.param("id"));
    if (!msg) throw new HttpError(404, "no such message");
    canSee(u, msg.chatId);
    const b = await c.req.json();
    const emoji = typeof b.emoji === "string" ? b.emoji : "";
    if (!REACTION_SET.has(emoji)) throw bad("unsupported reaction emoji");
    return c.json({ reactions: svc.addReaction(msg.id, u.id, emoji) });
  });
  api.delete("/api/messages/:id/reactions/:emoji", (c) => {
    const u = c.get("user");
    const msg = svc.message(c.req.param("id"));
    if (!msg) throw new HttpError(404, "no such message");
    canSee(u, msg.chatId);
    const emoji = c.req.param("emoji");
    if (!REACTION_SET.has(emoji)) throw bad("unsupported reaction emoji");
    return c.json({ reactions: svc.removeReaction(msg.id, u.id, emoji) });
  });

  // ---------------------------------------------------------------- approvals ("Needs you")
  api.get("/api/approvals", (c) => {
    const u = c.get("user");
    const ids = chatIdsFor(u);
    const mine = (ap: any) => ap.detail?.requester?.type === "user" && ap.detail.requester.id === u.id;
    return c.json({ approvals: svc.approvals(c.req.query("state") ?? undefined).filter((ap: any) => seesChat(u, ap.chatId, ids) || mine(ap)) });
  });
  api.post("/api/approvals/:id/decide", async (c) => {
    const u = c.get("user");
    const ap = svc.approval(c.req.param("id"));
    if (!ap) throw new HttpError(404, "no such approval");
    if (ap.state !== "pending") throw new HttpError(409, `already ${ap.state}`);
    // who may answer: admins, the person whose request led to this, or anyone in the chat it was asked in
    const requester = ap.detail?.requester;
    if (RANK[u.role] < RANK.admin && !(requester?.type === "user" && requester.id === u.id) && !(ap.chatId && svc.takesPart(u.id, ap.chatId)))
      throw new HttpError(403, "You can't answer this one");
    const b = await c.req.json();
    const decision = String(b.decision);
    // a personal account speaks for its owner: others can stop it, only the owner can say yes
    if (ap.detail?.onlyUser && ap.detail.onlyUser !== u.id && decision !== "deny")
      throw new HttpError(403, `This uses ${app.gateway.authorName("user", ap.detail.onlyUser)}'s own account. Only they can approve it.`);
    if (!["allow_once", "allow_always", "deny"].includes(decision)) throw bad("decision must be allow_once, allow_always or deny");
    if (ap.source === "gateway" && ap.detail?.skill && decision !== "deny") {
      // a skill changes how every agent works: only a builder may save it, one by one
      requireRole(u, "builder");
      if (decision !== "allow_once") throw bad("a skill is saved one at a time");
      const live = svc.approval(ap.id); // the body took a moment to arrive
      if (live.state !== "pending") throw new HttpError(409, `already ${live.state}`);
      if (live.expiresAt < now()) {
        svc.decideApproval(ap.id, "expired", "", "system");
        throw new HttpError(409, "This card is too old. Ask the agent again.");
      }
      try {
        saveDraft(db, app.skills, live, b.skill, { type: "user", id: u.id, name: u.name });
      } catch (e) {
        throw e instanceof SkillError ? new HttpError(e.status, e.message) : e;
      }
    }
    const out = svc.decideApproval(ap.id, decision === "deny" ? "denied" : "approved", decision, u.id, String(b.reason ?? "").slice(0, 500));
    return c.json({ approval: out });
  });

  // ---------------------------------------------------------------- memory
  api.get("/api/memories", (c) => {
    const scope = c.req.query("scope");
    const scopeId = c.req.query("scopeId") ?? "";
    const rows = scope
      ? db.prepare("SELECT id FROM memories WHERE scope = ? AND (? = '' OR scope_id = ?) ORDER BY created_at DESC LIMIT 300").all(scope, scopeId, scopeId)
      : db.prepare("SELECT id FROM memories ORDER BY created_at DESC LIMIT 300").all();
    // a chat's memories stay with the people in that chat
    const u = c.get("user");
    const ids = chatIdsFor(u);
    const memories = (rows as any[]).map((r) => svc.memory(r.id)).filter((m: any) => m && (m.scope !== "chat" || seesChat(u, m.scopeId, ids)));
    return c.json({ memories, paused: svc.memoryPaused() });
  });
  api.post("/api/memories", async (c) => {
    const u = c.get("user");
    const b = await c.req.json();
    if (b.scope === "chat" && !seesChat(u, String(b.scopeId ?? ""))) throw new HttpError(403, "You're not in that chat");
    if (b.scope === "agent") requireRole(u, "builder");
    try {
      return c.json({
        memory: svc.remember({
          scope: b.scope ?? "team",
          scopeId: b.scopeId ?? "",
          text: String(need(b.text, "text")),
          source: "added by hand",
          byType: "user",
          byId: u.id,
        }),
      });
    } catch (e) {
      throw bad((e as Error).message);
    }
  });
  api.patch("/api/memories/:id", async (c) => {
    const b = await c.req.json();
    const m = svc.memory(c.req.param("id"));
    if (!m) throw new HttpError(404, "not found");
    const u = c.get("user");
    if (m.scope === "chat" && !seesChat(u, m.scopeId)) throw new HttpError(404, "not found");
    if (m.scope === "agent") requireRole(u, "builder");
    if (b.forget) svc.forget(m.id, c.get("user").id);
    if (b.restore) svc.restore(m.id);
    if (typeof b.text === "string" && b.text.trim()) db.prepare("UPDATE memories SET text = ? WHERE id = ?").run(b.text.trim().slice(0, 2000), m.id);
    return c.json({ memory: svc.memory(m.id) });
  });
  api.put("/api/memories/paused", async (c) => {
    requireRole(c.get("user"), "admin");
    setSetting(db, "memory_paused", (await c.req.json()).paused ? "1" : "0");
    return c.json({ paused: svc.memoryPaused() });
  });

  // ---------------------------------------------------------------- tasks
  api.get("/api/tasks", (c) => {
    const u = c.get("user");
    const chat = c.req.query("chat");
    if (chat) canSee(u, chat);
    const visible = new Set(svc.chatsForUser(u.id).map((x: any) => x.id));
    return c.json({ tasks: svc.tasks(chat ?? undefined).filter((t) => visible.has(t.chatId)) });
  });
  api.post("/api/tasks", async (c) => {
    const b = await c.req.json();
    canSee(c.get("user"), String(need(b.chatId, "chatId")));
    if (b.priority !== undefined && !isValidPriority(b.priority)) throw bad("priority must be low, medium, high or urgent");
    if (b.description !== undefined && typeof b.description !== "string") throw bad("description must be text");
    return c.json({
      task: svc.createTask({
        chatId: b.chatId,
        title: need(b.title, "title"),
        assigneeType: b.assigneeType,
        assigneeId: b.assigneeId,
        description: b.description,
        priority: b.priority,
        createdBy: c.get("user").id,
      }),
    });
  });
  api.get("/api/tasks/:id", (c) => {
    const t = svc.task(c.req.param("id"));
    if (!t || !seesChat(c.get("user"), t.chatId)) throw new HttpError(404, "no such task");
    return c.json({ task: t, comments: svc.taskComments(t.id) });
  });
  api.patch("/api/tasks/:id", async (c) => {
    const b = await c.req.json();
    if (b.status && !["todo", "working", "needs_you", "checking", "done"].includes(b.status)) throw bad("bad status");
    if (b.priority !== undefined && !isValidPriority(b.priority)) throw bad("priority must be low, medium, high or urgent");
    if (b.description !== undefined && typeof b.description !== "string") throw bad("description must be text");
    const t = svc.task(c.req.param("id"));
    if (!t || !seesChat(c.get("user"), t.chatId)) throw new HttpError(404, "no such task");
    try {
      return c.json({ task: svc.updateTask(t.id, b) });
    } catch (e) {
      throw bad((e as Error).message);
    }
  });
  api.delete("/api/tasks/:id", (c) => {
    const t = svc.task(c.req.param("id"));
    if (!t || !seesChat(c.get("user"), t.chatId)) throw new HttpError(404, "no such task");
    svc.deleteTask(t.id);
    return c.json({ ok: true });
  });
  api.post("/api/tasks/:id/comments", async (c) => {
    const u = c.get("user");
    const t = svc.task(c.req.param("id"));
    if (!t || !seesChat(u, t.chatId)) throw new HttpError(404, "no such task");
    const b = await c.req.json();
    const body = String(need(b.body, "comment")).slice(0, 4000);
    const comment = svc.addTaskComment({ taskId: t.id, authorType: "user", authorId: u.id, body });
    return c.json({ comment, task: svc.task(t.id) });
  });
  api.delete("/api/tasks/:id/comments/:cid", (c) => {
    const u = c.get("user");
    const t = svc.task(c.req.param("id"));
    if (!t || !seesChat(u, t.chatId)) throw new HttpError(404, "no such task");
    const cm = svc.taskComment(c.req.param("cid"));
    if (!cm || cm.taskId !== t.id) throw new HttpError(404, "no such comment");
    if (!(cm.authorType === "user" && cm.authorId === u.id) && !isAdmin(u)) throw new HttpError(403, "You can only delete your own comments");
    svc.deleteTaskComment(cm.id);
    return c.json({ ok: true, task: svc.task(t.id) });
  });

  // ---------------------------------------------------------------- pages
  const seesPage = (u: User, p: Page, ids?: Set<string>): boolean => {
    if (p.scope === "workspace") return true;
    if (isAdmin(u)) return true;
    if (p.chatId) return seesChat(u, p.chatId, ids);
    return p.createdByType === "user" && p.createdById === u.id;
  };
  const requireVisiblePage = (u: User, pid: string): Page => {
    const p = pages.get(pid);
    if (!p || !seesPage(u, p)) throw new HttpError(404, "no such page");
    return p;
  };
  const canSharePage = (u: User, p: Page): boolean => RANK[u.role] >= RANK.builder || (p.createdByType === "user" && p.createdById === u.id);

  api.get("/api/pages", (c) => {
    const u = c.get("user");
    const chat = c.req.query("chat") || undefined;
    if (chat) {
      if (!isAdmin(u)) canSee(u, chat);
      else if (!svc.chat(chat)) throw new HttpError(404, "no such chat");
    }
    const q = c.req.query("q") || undefined;
    const archRaw = c.req.query("archived");
    const archived: "0" | "1" | "all" = archRaw === "1" || archRaw === "true" ? "1" : archRaw === "all" ? "all" : "0";
    const ids = chatIdsFor(u);
    const list = pages
      .list({ chatId: chat, query: q, archived })
      .filter((p) => seesPage(u, p, ids))
      .map((p) => pages.toSummary(p));
    return c.json({ pages: list, publicPagesEnabled: publicSharingEnabled() });
  });
  api.post("/api/pages", async (c) => {
    const u = c.get("user");
    const b = await c.req.json();
    let chatId: string | null = null;
    if (b.chatId !== undefined && b.chatId !== null && b.chatId !== "") {
      chatId = String(b.chatId);
      if (!isAdmin(u)) canSee(u, chatId);
      else if (!svc.chat(chatId)) throw new HttpError(404, "no such chat");
    }
    if (b.scope !== undefined && b.scope !== "chat" && b.scope !== "workspace") throw bad("scope must be chat or workspace");
    try {
      const page = pages.create({
        title: String(need(b.title, "title")),
        body: b.body !== undefined ? String(b.body) : "",
        icon: b.icon !== undefined ? String(b.icon) : "",
        chatId,
        scope: b.scope,
        authorType: "user",
        authorId: u.id,
        note: b.note !== undefined ? String(b.note) : "",
      });
      return c.json({ page });
    } catch (e) {
      throw bad((e as Error).message);
    }
  });
  api.get("/api/pages/:id", (c) => {
    const page = requireVisiblePage(c.get("user"), c.req.param("id"));
    return c.json({ page, comments: pages.comments(page.id), publicPagesEnabled: publicSharingEnabled() });
  });
  api.patch("/api/pages/:id", async (c) => {
    const u = c.get("user");
    const existing = requireVisiblePage(u, c.req.param("id"));
    const b = await c.req.json();
    if (b.baseVersion !== undefined && (!Number.isInteger(Number(b.baseVersion)) || Number(b.baseVersion) < 1)) {
      throw bad("baseVersion must be a positive integer");
    }
    let res: ReturnType<typeof pages.update>;
    try {
      res = pages.update(existing.id, {
        title: b.title !== undefined ? String(b.title) : undefined,
        icon: b.icon !== undefined ? String(b.icon) : undefined,
        body: b.body !== undefined ? String(b.body) : undefined,
        scope: b.scope,
        archived: b.archived !== undefined ? !!b.archived : undefined,
        baseVersion: b.baseVersion !== undefined ? Number(b.baseVersion) : undefined,
        note: b.note !== undefined ? String(b.note) : undefined,
        coalesce: true,
        authorType: "user",
        authorId: u.id,
      });
    } catch (e) {
      throw bad((e as Error).message);
    }
    if ("conflict" in res) {
      return c.json({ error: `${res.conflict.updatedByName} changed this page while you were editing.`, current: res.conflict }, 409);
    }
    return c.json({ page: res.page });
  });
  api.delete("/api/pages/:id", (c) => {
    const u = c.get("user");
    const page = requireVisiblePage(u, c.req.param("id"));
    const isCreator = page.createdByType === "user" && page.createdById === u.id;
    if (!isCreator && !isAdmin(u)) throw new HttpError(403, "Only the creator or an admin can delete this page");
    pages.remove(page.id);
    return c.json({ ok: true });
  });
  api.get("/api/pages/:id/versions", (c) => {
    const page = requireVisiblePage(c.get("user"), c.req.param("id"));
    return c.json({ versions: pages.versions(page.id) });
  });
  api.get("/api/pages/:id/versions/:n", (c) => {
    const page = requireVisiblePage(c.get("user"), c.req.param("id"));
    const n = Number(c.req.param("n"));
    if (!Number.isInteger(n) || n < 1) throw bad("version number must be a positive integer");
    const version = pages.version(page.id, n);
    if (!version) throw new HttpError(404, "no such version");
    return c.json({ version });
  });
  api.post("/api/pages/:id/restore", async (c) => {
    const u = c.get("user");
    const page = requireVisiblePage(u, c.req.param("id"));
    const b = await c.req.json();
    const n = Number(b.n);
    if (!Number.isInteger(n) || n < 1) throw bad("version number n is required");
    if (!pages.version(page.id, n)) throw new HttpError(404, "no such version");
    return c.json({ page: pages.restore(page.id, n, "user", u.id) });
  });
  api.post("/api/pages/:id/comments", async (c) => {
    const u = c.get("user");
    const page = requireVisiblePage(u, c.req.param("id"));
    const b = await c.req.json();
    try {
      const comment = pages.addComment({ pageId: page.id, authorType: "user", authorId: u.id, body: String(need(b.body, "comment")) });
      return c.json({ comment, page: pages.get(page.id) });
    } catch (e) {
      throw bad((e as Error).message);
    }
  });
  api.patch("/api/pages/:id/comments/:cid", async (c) => {
    const u = c.get("user");
    const page = requireVisiblePage(u, c.req.param("id"));
    const cm = pages.comment(c.req.param("cid"));
    if (!cm || cm.pageId !== page.id) throw new HttpError(404, "no such comment");
    const b = await c.req.json();
    if (typeof b.resolved !== "boolean") throw bad("resolved must be true or false");
    return c.json({ comment: pages.setCommentResolved(cm.id, b.resolved) });
  });
  api.delete("/api/pages/:id/comments/:cid", (c) => {
    const u = c.get("user");
    const page = requireVisiblePage(u, c.req.param("id"));
    const cm = pages.comment(c.req.param("cid"));
    if (!cm || cm.pageId !== page.id) throw new HttpError(404, "no such comment");
    if (!(cm.authorType === "user" && cm.authorId === u.id) && !isAdmin(u)) throw new HttpError(403, "You can only delete your own comments");
    pages.deleteComment(cm.id);
    return c.json({ ok: true, page: pages.get(page.id) });
  });
  api.post("/api/pages/:id/share", (c) => {
    const u = c.get("user");
    const page = requireVisiblePage(u, c.req.param("id"));
    if (!canSharePage(u, page)) throw new HttpError(403, "Only builders and up, or the page creator, can share a page");
    if (!publicSharingEnabled()) throw new HttpError(403, "Public share links are turned off by an admin");
    if (page.archivedAt) throw bad("Unarchive this page before sharing it");
    const rawTok = token(32);
    const updated = pages.setShare(page.id, sha256(rawTok), u.id);
    const origin = requestOrigin(c.req.url, (n) => c.req.header(n), !!app.cfg.trustProxy);
    return c.json({ url: `${origin}/p/${rawTok}`, token: rawTok, page: updated });
  });
  api.delete("/api/pages/:id/share", (c) => {
    const u = c.get("user");
    const page = requireVisiblePage(u, c.req.param("id"));
    if (!canSharePage(u, page)) throw new HttpError(403, "Only builders and up, or the page creator, can change sharing");
    const updated = pages.setShare(page.id, null, null);
    return c.json({ ok: true, page: updated });
  });

  // ---------------------------------------------------------------- integrations: connections
  const connOut = (r: any) => {
    const rawCfg = json<any>(r.config, {});
    let cfg = rawCfg;
    if (r.app === "composio" && Array.isArray(rawCfg.tools)) {
      cfg = {
        ...rawCfg,
        tools: rawCfg.tools.map((t: any) => ({
          slug: t.slug,
          toolName: t.toolName,
          name: t.name,
          description: t.description,
          category: t.category,
          important: !!t.important,
        })),
      };
    }
    return {
      id: r.id,
      app: r.app,
      name: r.name,
      identity: r.identity,
      ownerUserId: r.owner_user_id,
      hasSecret: !!r.secret_id,
      config: cfg,
      status: r.status,
      createdAt: r.created_at,
      grants: gateway.grants("connection", r.id),
      policies: gateway.policies("connection", r.id),
    };
  };

  // ---------------------------------------------------------------- Composio app catalog
  // ---------------------------------------------------------------- web search
  const searchCall = async <T>(run: () => T | Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (e) {
      throw bad((e as Error).message.replace(/^./, (x) => x.toUpperCase()));
    }
  };
  api.get("/api/web-search", async (c) => {
    requireRole(c.get("user"), "admin");
    return c.json(await app.web.status());
  });
  api.patch("/api/web-search", async (c) => {
    requireRole(c.get("user"), "admin");
    const b = await c.req.json();
    app.web.setEnabled({
      ...(typeof b.enabled === "boolean" ? { enabled: b.enabled } : {}),
      ...(typeof b.builtin === "boolean" ? { builtin: b.builtin } : {}),
    });
    return c.json(await app.web.status());
  });
  api.put("/api/web-search/providers/:id", async (c) => {
    requireRole(c.get("user"), "admin");
    const b = await c.req.json();
    await searchCall(() =>
      app.web.saveProvider({
        id: c.req.param("id"),
        ...(typeof b.url === "string" ? { url: b.url } : {}),
        ...(typeof b.key === "string" ? { key: b.key } : {}),
        ...(typeof b.header === "string" ? { header: b.header } : {}),
      }),
    );
    return c.json(await app.web.status());
  });
  api.patch("/api/web-search/providers/:id", async (c) => {
    requireRole(c.get("user"), "admin");
    const b = await c.req.json();
    await searchCall(() => {
      if (typeof b.enabled === "boolean") app.web.toggleProvider(c.req.param("id"), b.enabled);
      if (b.first === true) app.web.makeFirst(c.req.param("id"));
    });
    return c.json(await app.web.status());
  });
  api.delete("/api/web-search/providers/:id", async (c) => {
    requireRole(c.get("user"), "admin");
    app.web.removeProvider(c.req.param("id"));
    return c.json(await app.web.status());
  });
  /** A real search, so an admin sees that it works. */
  api.post("/api/web-search/try", async (c) => {
    requireRole(c.get("user"), "admin");
    const b = await c.req.json();
    const out = await searchCall(() => app.web.search({ query: String(b.query ?? ""), limit: 5 }));
    return c.json({ via: out.via, results: out.results, status: await app.web.status() });
  });

  api.get("/api/catalog/status", async (c) => {
    const u = c.get("user");
    await app.composio.ensureMeta();
    return c.json(app.composio.statusFor(u.role));
  });
  api.put("/api/catalog/key", async (c) => {
    const u = c.get("user");
    requireRole(u, "admin");
    if (app.composio.isManaged()) throw bad("App catalog is managed by CircleChat hosting. Custom API keys cannot be set here.");
    const b = await c.req.json();
    const apiKey = String(need(b.apiKey, "apiKey"));
    try {
      const res = await app.composio.setApiKey(apiKey, u.id);
      return c.json({ ok: true, projectName: res.projectName, totalApps: res.totalApps, status: app.composio.statusFor(u.role) });
    } catch (e) {
      throw bad((e as Error).message);
    }
  });
  api.post("/api/catalog/key/test", async (c) => {
    requireRole(c.get("user"), "admin");
    if (app.composio.isManaged()) return c.json(await app.composio.testKey());
    let b: any = {};
    try {
      b = await c.req.json();
    } catch {}
    const override = typeof b?.apiKey === "string" && b.apiKey.trim() ? b.apiKey.trim() : undefined;
    return c.json(await app.composio.testKey(override));
  });
  api.delete("/api/catalog/key", (c) => {
    const u = c.get("user");
    requireRole(u, "admin");
    if (app.composio.isManaged()) throw bad("App catalog is managed by CircleChat hosting.");
    app.composio.removeApiKey();
    return c.json({ ok: true, status: app.composio.statusFor(u.role) });
  });
  api.post("/api/catalog/refresh", async (c) => {
    const u = c.get("user");
    requireRole(u, "builder");
    if (!app.composio.isConfigured()) throw bad("Add a Composio API key first.");
    try {
      const r = await app.composio.syncCatalog(true);
      return c.json({ ok: true, count: r.count, status: app.composio.statusFor(u.role) });
    } catch (e) {
      throw bad((e as Error).message);
    }
  });
  api.get("/api/catalog", async (c) => {
    await app.composio.ensureMeta();
    const q = c.req.query("q") ?? "";
    const category = c.req.query("category") ?? c.req.query("cat") ?? "";
    const page = c.req.query("page") ?? "";
    const pageSize = c.req.query("pageSize") ?? "";
    return c.json(app.composio.searchCatalog({ q, category, page, pageSize }));
  });
  api.get("/api/catalog/apps/:slug", async (c) => {
    const rawSlug = c.req.param("slug");
    const u = c.get("user");
    const detail = await app.composio.getAppDetail(rawSlug, RANK[u.role] >= RANK.builder);
    if (!detail) throw new HttpError(404, "App not found in catalog");
    return c.json({ app: detail });
  });
  api.get("/api/catalog/logo/:slug", async (c) => {
    const rawSlug = c.req.param("slug");
    const logo = await app.composio.getLogo(rawSlug);
    const headers: Record<string, string> = {
      "content-type": logo.mime,
      "content-length": String(logo.data.byteLength),
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      "cache-control": logo.cacheStatus === "fallback" ? "private, max-age=3600" : "private, max-age=604800",
      "x-circlechat-logo": logo.cacheStatus,
    };
    if (logo.reason) headers["x-circlechat-logo-reason"] = logo.reason;
    return new Response(new Uint8Array(logo.data), { status: 200, headers });
  });
  api.post("/api/catalog/connect", async (c) => {
    const u = c.get("user");
    requireRole(u, "builder");
    if (!app.composio.isConfigured()) throw bad("Add a Composio API key first.");
    await app.composio.ensureMeta();
    if (app.composio.isUnavailable()) {
      const reason = String(app.composio.statusFor("member").unavailableReason ?? "");
      throw bad(reason || "The app catalog is temporarily unavailable.");
    }
    const b = await c.req.json();
    const rawSlug = String(need(b.slug, "slug")).trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,80}$/.test(rawSlug)) throw bad("Invalid app slug");
    const detail = await app.composio.getAppDetail(rawSlug, true);
    if (!detail) throw new HttpError(404, "App not found in catalog");

    const reconnectId = typeof b.reconnectId === "string" ? b.reconnectId.trim() : "";
    let existingReconnect: any = null;
    if (reconnectId) {
      existingReconnect = db.prepare("SELECT * FROM connections WHERE id = ? AND app = 'composio'").get(reconnectId) as any;
      if (!existingReconnect || json<any>(existingReconnect.config, {}).slug !== rawSlug) {
        throw new HttpError(404, "Connection not found");
      }
      if (existingReconnect.identity === "user" && existingReconnect.owner_user_id !== u.id) throw new HttpError(403, "Only the owner of this account can sign in again.");
    }

    const identity: "agent" | "user" = existingReconnect
      ? existingReconnect.identity
      : b.identity === "user"
        ? "user"
        : "agent";
    const ownerUserId = existingReconnect ? existingReconnect.owner_user_id : identity === "user" ? u.id : "";
    const composioUserId = app.composio.composioUserIdFor(identity, ownerUserId || u.id);

    // Determine alias when connecting a second account of the same app for the same Composio user
    const existingSame = (db.prepare("SELECT id, config FROM connections WHERE app = 'composio'").all() as any[]).filter((r) => {
      if (existingReconnect && r.id === existingReconnect.id) return false;
      const rc = json<any>(r.config, {});
      return rc.slug === rawSlug && rc.composioUserId === composioUserId;
    });
    const rawAlias = typeof b.alias === "string" ? b.alias.trim().slice(0, 48) : "";
    const alias = rawAlias || (existingSame.length > 0 ? `${rawSlug}_${existingSame.length + 1}` : "");

    // Case 1: No-auth toolkit connects at once
    if (detail.authMode === "no_auth") {
      let tools: CatalogToolDef[];
      try {
        tools = await app.composio.fetchToolkitTools(rawSlug);
      } catch (e) {
        throw bad((e as Error).message);
      }
      const ts = now();
      if (existingReconnect) {
        const oldCfg = json<any>(existingReconnect.config, {});
        const validSet = new Set(tools.map((t) => t.toolName));
        const kept = Array.isArray(oldCfg.enabledTools) ? oldCfg.enabledTools.filter((n: string) => validSet.has(n)) : [];
        const nextCfg = {
          ...oldCfg,
          slug: rawSlug,
          appName: detail.name,
          connectedAccountId: "",
          composioUserId,
          accountLabel: "No sign-in",
          noAuth: true,
          authScheme: "NO_AUTH",
          tools,
          enabledTools: kept.length ? kept : pickDefaultEnabledTools(tools),
          toolsFetchedAt: ts,
          lastError: "",
        };
        db.prepare("UPDATE connections SET config = ?, status = 'ok' WHERE id = ?").run(JSON.stringify(nextCfg), existingReconnect.id);
        return c.json({ mode: "connected", connection: connOut(db.prepare("SELECT * FROM connections WHERE id = ?").get(existingReconnect.id)) });
      }
      const cid = id("conn_");
      const cfg = {
        slug: rawSlug,
        appName: detail.name,
        connectedAccountId: "",
        composioUserId,
        accountLabel: "No sign-in",
        noAuth: true,
        authScheme: "NO_AUTH",
        tools,
        enabledTools: pickDefaultEnabledTools(tools),
        toolsFetchedAt: ts,
      };
      const connName = uniqueCatalogConnName(detail.name);
      db.prepare("INSERT INTO connections(id, app, name, identity, owner_user_id, secret_id, config, status, created_at) VALUES(?,?,?,?,?,?,?,?,?)").run(
        cid,
        "composio",
        connName,
        identity,
        ownerUserId,
        "",
        JSON.stringify(cfg),
        "ok",
        ts,
      );
      if (identity === "user") gateway.setGrants("connection", cid, [{ type: "workspace" }]);
      return c.json({ mode: "connected", connection: connOut(db.prepare("SELECT * FROM connections WHERE id = ?").get(cid)) });
    }

    // Case 2: OAuth / Connect Link flow
    if (detail.authMode === "oauth") {
      const card = cardForConnect(u, b.card, (s) => s.slug === rawSlug && s.reconnectId === reconnectId);
      const state = createCatalogState(c, {
        slug: rawSlug,
        userId: u.id,
        identity,
        composioUserId,
        reconnectId,
        alias,
        card,
      });
      const callbackUrl = `${oauthOrigin(c)}/api/catalog/callback?state=${encodeURIComponent(state)}`;
      try {
        await app.composio.prepareLimitedSignIn(rawSlug);
        const link = await app.composio.startConnectLink({
          slug: rawSlug,
          composioUserId,
          callbackUrl,
          alias: alias || undefined,
        });
        db.prepare("UPDATE catalog_states SET connected_account_id = ? WHERE state = ?").run(link.connectedAccountId, state);
        return c.json({ mode: "redirect", url: link.redirectUrl });
      } catch (e) {
        db.prepare("DELETE FROM catalog_states WHERE state = ?").run(state);
        throw bad((e as Error).message);
      }
    }

    // Case 3: API-key / Basic / Bearer flow (fields forwarded directly to Composio, never stored locally)
    if (detail.authMode === "api_key") {
      const inputFields: Record<string, string> = {};
      const rawFields = b.fields && typeof b.fields === "object" && !Array.isArray(b.fields) ? (b.fields as Record<string, unknown>) : {};
      for (const f of detail.fields) {
        const v = String(rawFields[f.name] ?? "").trim();
        if (f.required && !v) throw bad(`${f.label} is required.`);
        if (v.length > 4000) throw bad(`${f.label} is too long.`);
        if (v) inputFields[f.name] = v;
      }
      // Also allow any extra string fields explicitly provided (capped) if detail.fields was minimal
      for (const [k, rawV] of Object.entries(rawFields)) {
        if (k in inputFields) continue;
        if (!/^[a-z0-9_.-]{1,64}$/i.test(k)) continue;
        const v = String(rawV ?? "").trim();
        if (v && v.length <= 4000) inputFields[k] = v;
      }
      try {
        const ca = await app.composio.connectWithFields({
          slug: rawSlug,
          composioUserId,
          authScheme: detail.authScheme || "API_KEY",
          fields: inputFields,
          alias: alias || undefined,
        });
        const tools = await app.composio.fetchToolkitTools(rawSlug);
        const ts = now();
        if (existingReconnect) {
          const oldCfg = json<any>(existingReconnect.config, {});
          const validSet = new Set(tools.map((t) => t.toolName));
          const kept = Array.isArray(oldCfg.enabledTools) ? oldCfg.enabledTools.filter((n: string) => validSet.has(n)) : [];
          const nextCfg = {
            ...oldCfg,
            slug: rawSlug,
            appName: detail.name,
            connectedAccountId: ca.connectedAccountId,
            composioUserId,
            accountLabel: ca.accountLabel,
            noAuth: false,
            authScheme: detail.authScheme || "API_KEY",
            tools,
            enabledTools: kept.length ? kept : pickDefaultEnabledTools(tools),
            toolsFetchedAt: ts,
            lastError: "",
          };
          db.prepare("UPDATE connections SET config = ?, status = 'ok' WHERE id = ?").run(JSON.stringify(nextCfg), existingReconnect.id);
          return c.json({ mode: "connected", connection: connOut(db.prepare("SELECT * FROM connections WHERE id = ?").get(existingReconnect.id)) });
        }
        const cid = id("conn_");
        const cfg = {
          slug: rawSlug,
          appName: detail.name,
          connectedAccountId: ca.connectedAccountId,
          composioUserId,
          accountLabel: ca.accountLabel,
          noAuth: false,
          authScheme: detail.authScheme || "API_KEY",
          tools,
          enabledTools: pickDefaultEnabledTools(tools),
          toolsFetchedAt: ts,
        };
        const connName = uniqueCatalogConnName(detail.name);
        db.prepare("INSERT INTO connections(id, app, name, identity, owner_user_id, secret_id, config, status, created_at) VALUES(?,?,?,?,?,?,?,?,?)").run(
          cid,
          "composio",
          connName,
          identity,
          ownerUserId,
          "",
          JSON.stringify(cfg),
          "ok",
          ts,
        );
        if (identity === "user") gateway.setGrants("connection", cid, [{ type: "workspace" }]);
        return c.json({ mode: "connected", connection: connOut(db.prepare("SELECT * FROM connections WHERE id = ?").get(cid)) });
      } catch (e) {
        throw bad((e as Error).message);
      }
    }

    throw bad(`${detail.name} uses an authentication method that must be configured directly in Composio.`);
  });
  // The app catalog for Settings > Apps (no secrets, no code: just what the form needs)
  api.get("/api/apps/catalog", (c) => {
    const configuredProviders = new Set<OAuthProviderId>();
    for (const pid of ["google", "microsoft"] as const) {
      const p = getOAuthProvider(db, pid);
      if (p?.clientId && p.hasSecret) configuredProviders.add(pid);
    }
    return c.json({
      github: { connect: connectWay({ db, composio: app.composio }, builtinApp("github")!), catalogSlugs: BUILTIN_CATALOG_SLUGS.github },
      apps: APP_CATALOG.map((p) => ({
        id: p.id,
        connect: connectWay({ db, composio: app.composio }, builtinApp(p.id)!),
        catalogSlugs: BUILTIN_CATALOG_SLUGS[p.id] ?? [],
        name: p.name,
        category: p.category,
        blurb: p.blurb,
        auth: isOAuthAppPreset(p) ? "oauth" : "token",
        ...(p.provider ? { provider: p.provider, providerConfigured: configuredProviders.has(p.provider) } : {}),
        ...(p.actions ? { actions: p.actions.map((a) => ({ tool: a.tool, label: a.label, category: a.category })) } : {}),
        ...(p.scopeLabels ? { scopeSummary: Object.values(p.scopeLabels) } : {}),
        fields: (p.fields ?? []).map((f) => ({ key: f.key, label: f.label, placeholder: f.placeholder, hint: f.hint })),
        secretLabel: p.secretLabel,
        secretPlaceholder: p.secretPlaceholder,
        howTo: p.howTo,
        howToUrl: p.howToUrl,
      })),
    });
  });
  api.post("/api/connections/oauth/start", async (c) => {
    const u = c.get("user");
    requireRole(u, "builder");
    const b = await c.req.json();
    const appId = String(need(b.app, "app"));
    const p = preset(appId);
    if (!p || !isOAuthAppPreset(p) || !p.provider) throw bad("unknown OAuth app");
    const prov = getDecryptedOAuthProvider(db, app.vault, p.provider);
    if (!prov) {
      return c.json(
        {
          error: `${providerDisplayName(p.provider)} OAuth is not set up yet. Ask an admin to add the client ID in Settings.`,
          needsSetup: true,
          provider: p.provider,
        },
        400,
      );
    }
    const reconnectId = typeof b.reconnectId === "string" ? b.reconnectId.trim() : "";
    if (reconnectId) {
      const existing = db.prepare("SELECT * FROM connections WHERE id = ? AND app = 'oauth'").get(reconnectId) as any;
      if (!existing || json<any>(existing.config, {}).preset !== p.id) throw new HttpError(404, "connection not found");
      if (existing.identity === "user" && existing.owner_user_id !== u.id) throw new HttpError(403, "Only the owner of this account can sign in again.");
    }
    const identity = b.identity === "user" ? "user" : "agent";
    const card = cardForConnect(u, b.card, (s) => s.app.id === p.id && s.way === "builtin_oauth" && (!reconnectId || s.reconnectId === reconnectId));
    const { state, verifier, nonce } = createOAuthState(c, {
      provider: p.provider,
      purpose: "connect",
      withNonce: true,
      meta: { app: p.id, userId: u.id, identity, reconnectId, ...(card ? { card } : {}) },
    });
    const redirectUri = `${oauthOrigin(c)}/api/oauth/${p.provider}/callback`;
    const scopes = ["openid", "email", ...(p.scopes ?? [])];
    const url = buildAuthorizationUrl({
      provider: p.provider,
      clientId: prov.clientId,
      tenant: prov.tenant,
      redirectUri,
      scopes,
      state,
      verifier,
      nonce,
      offline: true,
    });
    return c.json({ url });
  });
  api.get("/api/connections", (c) => c.json({ connections: (db.prepare("SELECT * FROM connections ORDER BY created_at").all() as any[]).map(connOut) }));
  api.post("/api/connections", async (c) => {
    const u = c.get("user");
    const b = await c.req.json();
    const p = b.preset ? preset(String(b.preset)) : undefined;
    if (b.preset && !p) throw bad("unknown app");
    if (p && isOAuthAppPreset(p)) throw bad(`${p.name} connects with OAuth. Use /api/connections/oauth/start.`);
    const appKind = p ? "http" : String(need(b.app, "app"));
    if (!["github", "http"].includes(appKind)) throw bad("app must be github or http");
    const identity = b.identity === "user" ? "user" : "agent";
    if (identity === "agent") requireRole(u, "builder");
    const cfg: any = {};
    if (appKind === "github") {
      cfg.repos = (b.repos ?? []).map(String);
      if (b.apiBase) cfg.apiBase = String(b.apiBase);
    }
    if (p) {
      if (!b.secret) throw bad(`${p.secretLabel} is needed`);
      try {
        Object.assign(cfg, presetConfig(p, b.fields ?? {}, String(b.secret)));
      } catch (e) {
        throw bad((e as Error).message);
      }
    } else if (appKind === "http") {
      const base = String(need(b.baseUrl, "baseUrl"));
      let url: URL;
      try {
        url = new URL(base);
      } catch {
        throw bad("baseUrl must be a full URL");
      }
      if (!["https:", "http:"].includes(url.protocol)) throw bad("only http and https");
      cfg.baseUrl = base.replace(/\/+$/, "");
      if (b.authHeader) cfg.authHeader = String(b.authHeader);
      if (b.authScheme !== undefined) cfg.authScheme = String(b.authScheme);
    }
    const cid = id("conn_");
    const secretId = b.secret ? gateway.putSecret(`connection:${cid}`, String(b.secret)) : "";
    db.prepare("INSERT INTO connections(id, app, name, identity, owner_user_id, secret_id, config, created_at) VALUES(?,?,?,?,?,?,?,?)").run(
      cid,
      appKind,
      String(b.name || p?.name || need(b.name, "name")).slice(0, 60),
      identity,
      identity === "user" ? u.id : "",
      secretId,
      JSON.stringify(cfg),
      now(),
    );
    if (identity === "user") gateway.setGrants("connection", cid, [{ type: "workspace" }]); // personal: still only usable on the owner's own requests
    return c.json({ connection: connOut(db.prepare("SELECT * FROM connections WHERE id = ?").get(cid)) });
  });
  api.put("/api/connections/:id/grants", async (c) => {
    requireRole(c.get("user"), "builder");
    const r = db.prepare("SELECT * FROM connections WHERE id = ?").get(c.req.param("id")) as any;
    if (!r) throw new HttpError(404, "not found");
    gateway.setGrants(
      "connection",
      r.id,
      ((await c.req.json()).grants ?? []).filter((g: any) => ["workspace", "chat", "agent"].includes(g.type)),
    );
    return c.json({ connection: connOut(r) });
  });
  api.put("/api/connections/:id/policies", async (c) => {
    requireRole(c.get("user"), "builder");
    const r = db.prepare("SELECT * FROM connections WHERE id = ?").get(c.req.param("id")) as any;
    if (!r) throw new HttpError(404, "not found");
    for (const [tool, d] of Object.entries((await c.req.json()).policies ?? {}))
      if (["allow", "ask", "block"].includes(String(d))) gateway.setPolicy("connection", r.id, tool, d as any);
    return c.json({ connection: connOut(r) });
  });
  api.put("/api/connections/:id/tools", async (c) => {
    requireRole(c.get("user"), "builder");
    const r = db.prepare("SELECT * FROM connections WHERE id = ?").get(c.req.param("id")) as any;
    if (!r || r.app !== "composio") throw new HttpError(404, "not found");
    const b = await c.req.json();
    if (!Array.isArray(b.enabledTools)) throw bad("enabledTools must be a list of tool names");
    const cfg = json<any>(r.config, {});
    const known = new Set<string>((Array.isArray(cfg.tools) ? cfg.tools : []).map((t: any) => String(t.toolName)));
    const next: string[] = [];
    for (const item of b.enabledTools) {
      const name = String(item ?? "");
      if (known.has(name) && !next.includes(name)) next.push(name);
      if (next.length >= 200) break;
    }
    cfg.enabledTools = next;
    db.prepare("UPDATE connections SET config = ? WHERE id = ?").run(JSON.stringify(cfg), r.id);
    const allComposio = db.prepare("SELECT config FROM connections WHERE app = 'composio' AND status = 'ok'").all() as any[];
    const totalEnabled = allComposio.reduce((sum, row) => {
      const rc = json<any>(row.config, {});
      return sum + (Array.isArray(rc.enabledTools) ? rc.enabledTools.length : 0);
    }, 0);
    return c.json({
      connection: connOut(db.prepare("SELECT * FROM connections WHERE id = ?").get(r.id)),
      totalEnabledCatalogTools: totalEnabled,
      enabledToolCap: MAX_CATALOG_TOOLS_PER_AGENT,
    });
  });
  api.post("/api/connections/:id/refresh-tools", async (c) => {
    requireRole(c.get("user"), "builder");
    const r = db.prepare("SELECT * FROM connections WHERE id = ?").get(c.req.param("id")) as any;
    if (!r || r.app !== "composio") throw new HttpError(404, "not found");
    const cfg = json<any>(r.config, {});
    if (!cfg.slug) throw bad("Missing toolkit slug");
    try {
      const tools = await app.composio.fetchToolkitTools(String(cfg.slug));
      const valid = new Set(tools.map((t) => t.toolName));
      const kept = Array.isArray(cfg.enabledTools) ? cfg.enabledTools.filter((n: string) => valid.has(n)) : [];
      cfg.tools = tools;
      cfg.enabledTools = kept.length ? kept : pickDefaultEnabledTools(tools);
      cfg.toolsFetchedAt = now();
      db.prepare("UPDATE connections SET config = ? WHERE id = ?").run(JSON.stringify(cfg), r.id);
      return c.json({ connection: connOut(db.prepare("SELECT * FROM connections WHERE id = ?").get(r.id)) });
    } catch (e) {
      throw bad((e as Error).message);
    }
  });
  api.delete("/api/connections/:id", async (c) => {
    requireRole(c.get("user"), "builder");
    const r = db.prepare("SELECT * FROM connections WHERE id = ?").get(c.req.param("id")) as any;
    if (!r) throw new HttpError(404, "not found");
    if (r.app === "oauth" && r.secret_id) {
      try {
        const cfg = json<any>(r.config, {});
        const stored = json<{ refreshToken?: string; accessToken?: string }>(gateway.getSecret(r.secret_id), {});
        if (isOAuthProvider(String(cfg.provider ?? ""))) {
          await revokeProviderToken({ provider: cfg.provider, token: stored.refreshToken || stored.accessToken || "" }, app.oauthFetch);
        }
      } catch {
        // Best effort revocation; always remove locally.
      }
    }
    if (r.app === "composio") {
      const cfg = json<any>(r.config, {});
      if (cfg.connectedAccountId && app.composio.isConfigured()) {
        try {
          await app.composio.deleteConnectedAccount(String(cfg.connectedAccountId));
        } catch {
          // Best effort at Composio; always remove locally so a revoked key cannot trap a connection.
        }
      }
    }
    if (r.secret_id) gateway.deleteSecret(r.secret_id);
    db.prepare("DELETE FROM grants WHERE resource_type = 'connection' AND resource_id = ?").run(r.id);
    db.prepare("DELETE FROM policies WHERE resource_type = 'connection' AND resource_id = ?").run(r.id);
    db.prepare("DELETE FROM connections WHERE id = ?").run(r.id);
    app.events.connectionRemoved(r.id);
    app.setup.connectionRemoved(r.id);
    return c.json({ ok: true });
  });
  api.patch("/api/connections/:id", async (c) => {
    const u = c.get("user");
    const r = db.prepare("SELECT * FROM connections WHERE id = ?").get(c.req.param("id")) as any;
    if (!r) throw new HttpError(404, "not found");
    if (r.identity === "user" ? r.owner_user_id !== u.id : RANK[u.role] < RANK.builder) throw new HttpError(403, "You can't change this connection");
    const b = await c.req.json();
    const cfg = json<any>(r.config, {});
    if (b.name !== undefined && String(b.name) !== r.name) {
      if (r.app === "oauth") throw bad("OAuth connections can't be renamed");
      if (b.name) db.prepare("UPDATE connections SET name = ? WHERE id = ?").run(String(b.name).slice(0, 60), r.id);
    }
    if (r.app === "github" && Array.isArray(b.repos)) cfg.repos = b.repos.map(String);
    if (r.app === "http" && b.baseUrl) {
      // a catalog app's address is fixed: its token only ever goes to that service
      if (cfg.preset) throw bad("The address of a catalog app can't be changed. Remove it and connect again.");
      let url: URL;
      try { url = new URL(String(b.baseUrl)); } catch { throw bad("baseUrl must be a full URL"); }
      if (!["https:", "http:"].includes(url.protocol)) throw bad("only http and https");
      // moving a stored token to another host needs the token typed again
      const oldHost = (() => { try { return new URL(cfg.baseUrl).host; } catch { return ""; } })();
      if (url.host !== oldHost && r.secret_id && !(typeof b.secret === "string" && b.secret)) throw bad("Enter the token again when you change the address to another host.");
      cfg.baseUrl = String(b.baseUrl).replace(/\/+$/, "");
    }
    db.prepare("UPDATE connections SET config = ? WHERE id = ?").run(JSON.stringify(cfg), r.id);
    if (typeof b.secret === "string" && b.secret && r.app !== "oauth" && r.app !== "composio") {
      if (r.secret_id) gateway.deleteSecret(r.secret_id);
      db.prepare("UPDATE connections SET secret_id = ?, status = 'ok' WHERE id = ?").run(gateway.putSecret(`connection:${r.id}`, b.secret), r.id);
    }
    if (b.enabled !== undefined) {
      const nextStatus = b.enabled ? (r.status === "needs_reconnect" ? "needs_reconnect" : "ok") : "disabled";
      db.prepare("UPDATE connections SET status = ? WHERE id = ?").run(nextStatus, r.id);
    }
    return c.json({ connection: connOut(db.prepare("SELECT * FROM connections WHERE id = ?").get(r.id)) });
  });
  api.post("/api/connections/:id/test", async (c) => {
    const tu = c.get("user");
    const r = db.prepare("SELECT * FROM connections WHERE id = ?").get(c.req.param("id")) as any;
    if (!r) throw new HttpError(404, "not found");
    // a test uses the stored token: builders, or the owner of a personal connection
    if (!(r.identity === "user" && r.owner_user_id === tu.id)) requireRole(tu, "builder");
    if (r.identity === "user" && hasLeft(db, r.owner_user_id)) throw new HttpError(403, "The person this account belongs to has left, so nobody can use it.");
    const cfg = json<any>(r.config, {});
    try {
      if (r.app === "composio") {
        if (!app.composio.isConfigured()) return c.json({ ok: false, detail: "Composio API key is not set." });
        if (cfg.noAuth || !cfg.connectedAccountId) {
          const chk = await app.composio.testKey();
          return c.json({ ok: chk.ok, detail: chk.ok ? "Connected (no sign-in needed)" : chk.detail });
        }
        try {
          const ca = await app.composio.getConnectedAccount(String(cfg.connectedAccountId));
          if (ca.status === "ACTIVE") {
            if (r.status !== "ok") db.prepare("UPDATE connections SET status = 'ok' WHERE id = ?").run(r.id);
            return c.json({ ok: true, detail: ca.accountLabel ? `Connected: ${ca.accountLabel}` : "Connected" });
          }
          db.prepare("UPDATE connections SET status = 'needs_reconnect' WHERE id = ?").run(r.id);
          return c.json({ ok: false, detail: `${r.name} needs reconnecting (status: ${ca.status.toLowerCase()}).` });
        } catch (e) {
          if (e instanceof ComposioError && (e.isExpiredConnection || e.status === 404)) {
            db.prepare("UPDATE connections SET status = 'needs_reconnect' WHERE id = ?").run(r.id);
            return c.json({ ok: false, detail: `${r.name} needs reconnecting.` });
          }
          throw e;
        }
      }
      if (r.app === "oauth") {
        const p = cfg.preset ? preset(cfg.preset) : undefined;
        if (!p) return c.json({ ok: false, detail: "Unknown app" });
        const accessToken = await gateway.getOAuthAccessToken(r.id);
        return c.json(await checkPreset(p, cfg, accessToken, app.oauthFetch));
      }
      if (r.app === "github") {
        const res = await fetch((cfg.apiBase || "https://api.github.com") + "/user", {
          headers: { authorization: `Bearer ${gateway.getSecret(r.secret_id)}`, "user-agent": "circlechat" },
        });
        return c.json({ ok: res.ok, detail: res.ok ? `Signed in as ${(await res.json()).login}` : `GitHub said ${res.status}` });
      }
      const p = cfg.preset ? preset(cfg.preset) : undefined;
      if (p) return c.json(await checkPreset(p, cfg, r.secret_id ? gateway.getSecret(r.secret_id) : ""));
      const res = await fetch(cfg.baseUrl, {
        method: "GET",
        headers: r.secret_id ? { [cfg.authHeader || "Authorization"]: (cfg.authScheme ?? "Bearer ") + gateway.getSecret(r.secret_id) } : {},
      });
      return c.json({ ok: res.status < 500, detail: `${res.status} from ${new URL(cfg.baseUrl).host}` });
    } catch (e) {
      return c.json({ ok: false, detail: (e as Error).message });
    }
  });

  // ---------------------------------------------------------------- website logins (vault, write-only secrets)
  api.get("/api/logins", (c) => {
    requireRole(c.get("user"), "builder");
    return c.json({ logins: app.logins.list() });
  });
  api.post("/api/logins", async (c) => {
    const u = c.get("user");
    requireRole(u, "builder");
    const b = await c.req.json();
    try {
      const login = app.logins.create(
        {
          name: b.name,
          host: b.host,
          username: b.username,
          password: b.password,
          totpSecret: b.totpSecret,
          notes: b.notes,
          agents: b.agents,
        },
        u.id,
      );
      return c.json({ login });
    } catch (e) {
      throw bad((e as Error).message);
    }
  });
  api.patch("/api/logins/:id", async (c) => {
    requireRole(c.get("user"), "builder");
    const lid = c.req.param("id");
    if (!app.logins.get(lid)) throw new HttpError(404, "not found");
    const b = await c.req.json();
    try {
      const login = app.logins.update(lid, {
        name: b.name,
        host: b.host,
        username: b.username,
        password: b.password,
        totpSecret: b.totpSecret,
        clearTotp: !!b.clearTotp,
        notes: b.notes,
        agents: b.agents,
      }, c.get("user").id);
      return c.json({ login });
    } catch (e) {
      throw bad((e as Error).message);
    }
  });
  api.delete("/api/logins/:id", (c) => {
    requireRole(c.get("user"), "builder");
    if (!app.logins.remove(c.req.param("id"))) throw new HttpError(404, "not found");
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------- integrations: MCP servers
  const mcpOut = (r: any) => ({
    id: r.id,
    name: r.name,
    transport: r.transport,
    url: r.url,
    command: r.command,
    args: json(r.args, []),
    secrets: Object.keys(json(r.env_secrets, {})),
    tools: json(r.tools, []),
    status: r.status,
    error: r.error,
    grants: gateway.grants("mcp", r.id),
    policies: gateway.policies("mcp", r.id),
  });
  api.get("/api/mcp", (c) => c.json({ servers: (db.prepare("SELECT * FROM mcp_servers ORDER BY created_at").all() as any[]).map(mcpOut) }));
  api.post("/api/mcp", async (c) => {
    requireRole(c.get("user"), "builder");
    const b = await c.req.json();
    const name = slug(String(need(b.name, "name")));
    const transport = b.transport === "stdio" ? "stdio" : "http";
    if (transport === "http") {
      try {
        new URL(String(need(b.url, "url")));
      } catch {
        throw bad("url must be a full URL");
      }
    }
    if (transport === "stdio") need(b.command, "command");
    const sid = id("mcp_");
    const envSecrets: Record<string, string> = {};
    for (const [k, v] of Object.entries(b.secrets ?? {}))
      if (/^[A-Z_][A-Z0-9_]*$/.test(k) && v) envSecrets[k] = gateway.putSecret(`mcp:${sid}:${k}`, String(v));
    try {
      db.prepare("INSERT INTO mcp_servers(id, name, transport, url, command, args, env_secrets, created_at) VALUES(?,?,?,?,?,?,?,?)").run(
        sid,
        name,
        transport,
        b.url ?? "",
        b.command ?? "",
        JSON.stringify(b.args ?? []),
        JSON.stringify(envSecrets),
        now(),
      );
    } catch {
      throw bad("an MCP server with that name exists");
    }
    let refresh: any = null;
    try {
      refresh = await gateway.refreshMcp(sid);
    } catch (e) {
      refresh = { error: (e as Error).message };
    }
    return c.json({ server: mcpOut(db.prepare("SELECT * FROM mcp_servers WHERE id = ?").get(sid)), refresh });
  });
  api.post("/api/mcp/:id/refresh", async (c) => {
    requireRole(c.get("user"), "builder");
    try {
      const r = await gateway.refreshMcp(c.req.param("id"));
      return c.json({ ...r, server: mcpOut(db.prepare("SELECT * FROM mcp_servers WHERE id = ?").get(c.req.param("id"))) });
    } catch (e) {
      throw bad((e as Error).message);
    }
  });
  api.put("/api/mcp/:id/grants", async (c) => {
    requireRole(c.get("user"), "builder");
    const r = db.prepare("SELECT * FROM mcp_servers WHERE id = ?").get(c.req.param("id")) as any;
    if (!r) throw new HttpError(404, "not found");
    gateway.setGrants(
      "mcp",
      r.id,
      ((await c.req.json()).grants ?? []).filter((g: any) => ["workspace", "chat", "agent"].includes(g.type)),
    );
    return c.json({ server: mcpOut(r) });
  });
  api.put("/api/mcp/:id/policies", async (c) => {
    requireRole(c.get("user"), "builder");
    const r = db.prepare("SELECT * FROM mcp_servers WHERE id = ?").get(c.req.param("id")) as any;
    if (!r) throw new HttpError(404, "not found");
    for (const [tool, d] of Object.entries((await c.req.json()).policies ?? {}))
      if (["allow", "ask", "block", "off"].includes(String(d))) gateway.setPolicy("mcp", r.id, tool, d as any);
    return c.json({ server: mcpOut(r) });
  });
  api.delete("/api/mcp/:id", async (c) => {
    requireRole(c.get("user"), "builder");
    const r = db.prepare("SELECT * FROM mcp_servers WHERE id = ?").get(c.req.param("id")) as any;
    if (!r) throw new HttpError(404, "not found");
    await gateway.closeMcp(r.id);
    for (const sid of Object.values(json<Record<string, string>>(r.env_secrets, {}))) gateway.deleteSecret(sid);
    db.prepare("DELETE FROM grants WHERE resource_type = 'mcp' AND resource_id = ?").run(r.id);
    db.prepare("DELETE FROM policies WHERE resource_type = 'mcp' AND resource_id = ?").run(r.id);
    db.prepare("DELETE FROM mcp_servers WHERE id = ?").run(r.id);
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------- triggers
  const trgOut = (t: any) => ({
    ...t,
    secret: undefined,
    watchUrl: undefined,
    watchConfig: undefined,
    watchState: undefined,
    eventRemote: undefined,
    hasSecret: !!t.secret,
    url: `/hooks/${t.id}`,
    watch: watchSummary(t),
    scheduleText: describeTriggerSchedule(t),
    nextRunAt: nextTriggerRunAt(t),
    runs: app.triggers.runs(t.id, 5),
  });
  const canManageSchedule = (u: User, cid: string, t: any) => {
    if (!svc.chat(cid)) throw new HttpError(404, "no such chat");
    const inChat = svc.canRead(u.id, cid);
    if (!isAdmin(u) && !inChat) throw new HttpError(403, "You're not in that chat");
    if (!t || t.chatId !== cid) throw new HttpError(404, "no such schedule");
    if (isAdmin(u) || (RANK[u.role] >= RANK.builder && inChat) || (t.requestedBy && t.requestedBy === u.id && inChat)) return;
    throw new HttpError(403, "You can't change this schedule");
  };
  api.get("/api/chats/:id/schedules", (c) => {
    const u = c.get("user");
    const cid = c.req.param("id");
    if (!isAdmin(u)) canSee(u, cid);
    else if (!svc.chat(cid)) throw new HttpError(404, "no such chat");
    return c.json({
      schedules: app.triggers
        .listByChat(cid)
        .filter((t) => t.kind === "schedule" || t.event)
        .map(trgOut),
    });
  });
  api.patch("/api/chats/:id/schedules/:tid", async (c) => {
    const u = c.get("user");
    const cid = c.req.param("id");
    const tid = c.req.param("tid");
    const existing = app.triggers.get(tid);
    canManageSchedule(u, cid, existing);
    const b = await c.req.json();
    const patch: any = {};
    if (b.name !== undefined) patch.name = String(need(b.name, "name")).slice(0, 80);
    if (b.prompt !== undefined) patch.prompt = String(need(b.prompt, "prompt")).slice(0, 4000);
    if (b.schedule !== undefined) patch.schedule = String(b.schedule).slice(0, 100);
    if (b.tz !== undefined) patch.tz = String(b.tz).trim();
    if (b.untilTs !== undefined) patch.untilTs = b.untilTs === null || b.untilTs === "" ? 0 : Number(b.untilTs);
    if (b.runAt !== undefined) patch.runAt = b.runAt === null || b.runAt === "" ? 0 : Number(b.runAt);
    if (b.enabled !== undefined) patch.enabled = !!b.enabled;
    if (b.quiet !== undefined) patch.quiet = !!b.quiet;
    try {
      return c.json({ schedule: trgOut(app.triggers.update(tid, patch, u.id)) });
    } catch (e) {
      throw bad((e as Error).message);
    }
  });
  api.delete("/api/chats/:id/schedules/:tid", (c) => {
    const u = c.get("user");
    const cid = c.req.param("id");
    const tid = c.req.param("tid");
    const existing = app.triggers.get(tid);
    canManageSchedule(u, cid, existing);
    app.triggers.remove(tid);
    return c.json({ ok: true });
  });
  eventRoutes(api, app, {
    user: (c) => c.get("user"),
    requireBuilder: (u) => requireRole(u, "builder"),
    seesChat: (u, cid) => seesChat(u, cid),
    trgOut,
    fail: (status, message) => new HttpError(status, message),
  });
  api.get("/api/triggers", (c) => {
    const u = c.get("user");
    const ids = chatIdsFor(u);
    return c.json({ triggers: app.triggers.list().filter((t) => seesChat(u, t.chatId, ids)).map(trgOut) });
  });
  api.post("/api/triggers", async (c) => {
    const u = c.get("user");
    requireRole(u, "builder");
    const b = await c.req.json();
    const chatId = String(need(b.chatId, "chatId"));
    if (!seesChat(u, chatId)) throw new HttpError(403, "You're not in that chat");
    try {
      const untilTs = b.untilTs !== undefined && b.untilTs !== null && b.untilTs !== "" ? Number(b.untilTs) : 0;
      const runAt = b.runAt !== undefined && b.runAt !== null && b.runAt !== "" ? Number(b.runAt) : 0;
      const hasWatch = b.watch !== undefined && b.watch !== null;
      const kind = hasWatch || b.kind === "schedule" ? "schedule" : "webhook";
      const t = app.triggers.create({
        kind,
        name: String(need(b.name, "name")).slice(0, 80),
        secret: String(b.secret ?? "").slice(0, 200),
        schedule: String(b.schedule ?? "").slice(0, 100),
        tz: b.tz !== undefined ? String(b.tz).trim() : "",
        untilTs,
        runAt,
        filter: b.filter ?? {},
        quiet: b.quiet === true,
        chatId,
        agentId: svc.agent(need(b.agentId, "agentId"))?.id ?? b.agentId,
        prompt: String(need(b.prompt, "prompt")).slice(0, 4000),
        enabled: b.enabled,
        watch: hasWatch ? b.watch : undefined,
        createdById: u.id,
      });
      return c.json({ trigger: trgOut(t) });
    } catch (e) {
      throw bad((e as Error).message);
    }
  });
  api.patch("/api/triggers/:id", async (c) => {
    const u = c.get("user");
    requireRole(u, "builder");
    const existing = app.triggers.get(c.req.param("id"));
    if (!existing || !seesChat(u, existing.chatId)) throw new HttpError(404, "no such trigger");
    const b = await c.req.json();
    const patch: any = {};
    if (b.name !== undefined) patch.name = String(need(b.name, "name")).slice(0, 80);
    if (b.secret !== undefined) patch.secret = String(b.secret).slice(0, 200);
    if (b.schedule !== undefined) patch.schedule = String(b.schedule).slice(0, 100);
    if (b.tz !== undefined) patch.tz = String(b.tz).trim();
    if (b.untilTs !== undefined) patch.untilTs = b.untilTs === null || b.untilTs === "" ? 0 : Number(b.untilTs);
    if (b.runAt !== undefined) patch.runAt = b.runAt === null || b.runAt === "" ? 0 : Number(b.runAt);
    if (b.filter !== undefined) patch.filter = b.filter;
    if (b.chatId !== undefined) {
      const nextChatId = String(b.chatId);
      if (!seesChat(u, nextChatId)) throw new HttpError(403, "You're not in that chat");
      patch.chatId = nextChatId;
    }
    if (b.agentId !== undefined) patch.agentId = svc.agent(String(b.agentId))?.id ?? String(b.agentId);
    if (b.prompt !== undefined) patch.prompt = String(need(b.prompt, "prompt")).slice(0, 4000);
    if (b.enabled !== undefined) patch.enabled = !!b.enabled;
    if (b.quiet !== undefined) patch.quiet = !!b.quiet;
    if (b.watch !== undefined && b.watch !== null) patch.watch = b.watch;
    try {
      return c.json({ trigger: trgOut(app.triggers.update(existing.id, patch, u.id)) });
    } catch (e) {
      throw bad((e as Error).message);
    }
  });
  api.post("/api/triggers/:id/check", async (c) => {
    const u = c.get("user");
    requireRole(u, "builder");
    const t = app.triggers.get(c.req.param("id"));
    if (!t || !t.watchUrl) throw new HttpError(404, "no such page watch");
    if (!seesChat(u, t.chatId)) throw new HttpError(404, "no such page watch");
    const keys = [`trg:${t.id}`, `user:${u.id}`];
    const wait = watchCheckLimiter.blocked(keys);
    if (wait) throw new HttpError(429, `Too many checks. Wait ${Math.max(1, Math.ceil(wait / 1000))} seconds and try again.`);
    watchCheckLimiter.fail(keys);
    const result = await app.triggers.checkWatch(t.id, { manual: true });
    const latest = app.triggers.get(t.id);
    return c.json({ result, trigger: latest ? trgOut(latest) : null });
  });
  api.delete("/api/triggers/:id", (c) => {
    const u = c.get("user");
    requireRole(u, "builder");
    const existing = app.triggers.get(c.req.param("id"));
    if (!existing || !seesChat(u, existing.chatId)) throw new HttpError(404, "no such trigger");
    app.triggers.remove(existing.id);
    return c.json({ ok: true });
  });
  api.get("/api/triggers/:id/runs", (c) => {
    const u = c.get("user");
    requireRole(u, "builder");
    const existing = app.triggers.get(c.req.param("id"));
    if (!existing || !seesChat(u, existing.chatId)) throw new HttpError(404, "no such trigger");
    return c.json({ runs: app.triggers.runs(existing.id, 50) });
  });
  api.post("/api/trigger-runs/:id/replay", (c) => {
    const u = c.get("user");
    requireRole(u, "builder");
    const run = db.prepare("SELECT trigger_id FROM trigger_runs WHERE id = ?").get(c.req.param("id")) as { trigger_id: string } | undefined;
    const existing = run ? app.triggers.get(run.trigger_id) : undefined;
    if (!run || !existing || !seesChat(u, existing.chatId)) throw new HttpError(404, "no such run");
    try {
      app.triggers.replay(c.req.param("id"));
      return c.json({ ok: true });
    } catch (e) {
      throw bad((e as Error).message);
    }
  });

  // ---------------------------------------------------------------- tool log
  api.get("/api/toollog", (c) => {
    const agent = c.req.query("agent");
    const only = c.req.query("only");
    let sql = "SELECT * FROM tool_calls WHERE 1=1";
    const args: any[] = [];
    if (agent) {
      sql += " AND agent_id = ?";
      args.push(agent);
    }
    if (only === "approval") sql += " AND (approval LIKE '%approved%' OR status = 'denied')";
    if (only === "failed") sql += " AND status IN ('error','blocked','denied')";
    sql += " ORDER BY seq DESC LIMIT 300";
    // admins see every call; others see the calls made in chats they can see
    const u = c.get("user");
    const ids = chatIdsFor(u);
    const rows = (db.prepare(sql).all(...args) as any[]).filter((r) => seesChat(u, r.chat_id, ids)).map((r) => ({
      id: r.id,
      agentId: r.agent_id,
      chatId: r.chat_id,
      tool: r.tool,
      args: json(r.args, {}),
      asIdentity: r.as_identity,
      approval: r.approval,
      status: r.status,
      result: r.result,
      costMicros: r.cost_micros,
      requestId: r.request_id || undefined,
      ts: r.ts,
    }));
    return c.json({ calls: rows });
  });
  api.get("/api/toollog/verify", (c) => c.json(verifyChain(db)));

  // ---------------------------------------------------------------- engines, models, usage, settings
  api.get("/api/engines", async (c) => c.json({ engines: await app.engineStatus() }));
  api.post("/api/engines/:id/install", (c) => {
    requireRole(c.get("user"), "admin");
    try {
      app.installEngine(c.req.param("id"));
    } catch (e) {
      throw bad((e as Error).message);
    }
    return c.json({ ok: true });
  });
  // Hosted: "CircleChat models" (paid by AI credits) is built in. It can't be edited or removed here.
  const builtin = (pid: string) => pid === "circlechat" && !!hosting(app);
  const providersOut = () => (app.providers(false) as any[]).map((p) => ({ ...p, builtin: builtin(p.id) }));
  api.get("/api/providers", (c) => c.json({ providers: providersOut() }));
  api.put("/api/providers/:id", async (c) => {
    requireRole(c.get("user"), "admin");
    if (builtin(c.req.param("id"))) throw bad("CircleChat models are built in. Add your own provider instead.");
    const b = await c.req.json();
    if (!["openai-compatible", "anthropic", "openai"].includes(b.kind)) throw bad("kind must be openai-compatible, anthropic or openai");
    app.upsertProvider({
      id: c.req
        .param("id")
        .replace(/[^a-z0-9_-]/gi, "")
        .toLowerCase(),
      kind: b.kind,
      baseUrl: String(b.baseUrl ?? ""),
      apiKey: b.apiKey,
      models: (b.models ?? []).map(String),
      label: b.label,
    });
    return c.json({ providers: providersOut() });
  });
  api.delete("/api/providers/:id", (c) => {
    requireRole(c.get("user"), "admin");
    if (builtin(c.req.param("id"))) throw bad("CircleChat models are built in and can't be removed.");
    app.removeProvider(c.req.param("id"));
    return c.json({ providers: providersOut() });
  });
  api.post("/api/providers/:id/test", async (c) => {
    requireRole(c.get("user"), "admin");
    const p = (app.providers(true) as any[]).find((x) => x.id === c.req.param("id"));
    if (!p) throw new HttpError(404, "not found");
    try {
      if (p.kind === "anthropic") {
        const r = await fetch((p.baseUrl || "https://api.anthropic.com") + "/v1/models", {
          headers: { "x-api-key": p.apiKey, "anthropic-version": "2023-06-01" },
        });
        return c.json({ ok: r.ok, detail: `${r.status}` });
      }
      const r = await fetch((p.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "") + "/models", {
        headers: p.apiKey ? { authorization: `Bearer ${p.apiKey}` } : {},
      });
      const j: any = r.ok ? await r.json() : {};
      return c.json({ ok: r.ok, detail: r.ok ? `${(j.data ?? []).length} models` : `${r.status}`, models: (j.data ?? []).map((m: any) => m.id) });
    } catch (e) {
      return c.json({ ok: false, detail: (e as Error).message });
    }
  });
  api.get("/api/usage", (c) => {
    const month = new Date().toISOString().slice(0, 7);
    const rows = db
      .prepare("SELECT agent_id AS agentId, SUM(tokens) AS tokens, SUM(cost_micros) AS costMicros FROM usage WHERE day LIKE ? GROUP BY agent_id")
      .all(month + "%");
    return c.json({ month, total: svc.monthCostMicros(), limitCents: Number(getSetting(db, "monthly_limit_cents") ?? 0), byAgent: rows });
  });
  api.get("/api/settings", async (c) => {
    const br = await app.browser.availability();
    return c.json({
      workspace: getSetting(db, "workspace_name") ?? "",
      monthlyLimitCents: Number(getSetting(db, "monthly_limit_cents") ?? 0),
      memoryPaused: svc.memoryPaused(),
      sandboxMemory: getSetting(db, "sandbox_memory") ?? "2g",
      publicPagesEnabled: publicSharingEnabled(),
      browserEnabled: br.enabled,
      browserIdleMin: br.idleMin,
      browserMax: br.maxBrowsers,
      browserAvailable: br.available,
      browserReason: br.reason,
      browserEgressMode: br.egressMode,
      browserDockerAvailable: br.dockerAvailable,
      browserImage: br.image,
      autoApprovalsEnabled: getAutoApprovalsEnabled(db),
      alwaysAskRules: getAlwaysAskRules(db),
      startersEnabled: svc.startersEnabled(),
    });
  });
  api.post("/api/browser/build", async (c) => {
    requireRole(c.get("user"), "admin");
    try {
      const image = await app.browser.startBuildNow();
      return c.json({ ok: true, image });
    } catch (e) {
      throw bad((e as Error).message);
    }
  });
  api.put("/api/settings", async (c) => {
    requireRole(c.get("user"), "admin");
    const b = await c.req.json();
    if (b.workspace) setSetting(db, "workspace_name", String(b.workspace).slice(0, 60));
    if (b.monthlyLimitCents !== undefined) setSetting(db, "monthly_limit_cents", String(Math.max(0, Math.round(Number(b.monthlyLimitCents) || 0))));
    if (b.sandboxMemory && /^\d+[mg]$/.test(b.sandboxMemory)) setSetting(db, "sandbox_memory", b.sandboxMemory);
    if (b.publicPagesEnabled !== undefined) setSetting(db, "public_pages_enabled", b.publicPagesEnabled ? "1" : "0");
    if (b.startersEnabled !== undefined) setSetting(db, "starters_enabled", b.startersEnabled ? "1" : "0");
    if (b.autoApprovalsEnabled !== undefined) setAutoApprovalsEnabled(db, !!b.autoApprovalsEnabled);
    if (b.resetAlwaysAskRules === true) {
      resetAlwaysAskRules(db);
    } else if (b.alwaysAskRules !== undefined) {
      try {
        saveAlwaysAskRules(db, b.alwaysAskRules);
      } catch (e) {
        throw bad((e as Error).message);
      }
    }
    if (b.browserEnabled !== undefined || b.browserIdleMin !== undefined || b.browserMax !== undefined) {
      app.browser.updateSettings({
        enabled: b.browserEnabled !== undefined ? !!b.browserEnabled : undefined,
        idleMin: b.browserIdleMin !== undefined ? Number(b.browserIdleMin) : undefined,
        maxBrowsers: b.browserMax !== undefined ? Number(b.browserMax) : undefined,
      });
    }
    return c.json({
      ok: true,
      autoApprovalsEnabled: getAutoApprovalsEnabled(db),
      alwaysAskRules: getAlwaysAskRules(db),
      startersEnabled: svc.startersEnabled(),
    });
  });

  // ---------------------------------------------------------------- outgoing email
  api.get("/api/mail", (c) => {
    requireRole(c.get("user"), "admin");
    return c.json(getMailSettings(db, app.vault));
  });
  api.put("/api/mail", async (c) => {
    const u = c.get("user");
    requireRole(u, "admin");
    const b = await c.req.json();
    try {
      return c.json(await saveMailSettings(db, app.vault, b, u.id));
    } catch (e) {
      throw bad((e as Error).message);
    }
  });
  api.delete("/api/mail", (c) => {
    requireRole(c.get("user"), "admin");
    deleteMailSettings(db);
    return c.json(getMailSettings(db, app.vault));
  });
  api.post("/api/mail/test", async (c) => {
    const u = c.get("user");
    requireRole(u, "admin");
    if (!mailConfigured(db, app.vault)) throw bad("Email is not set up yet");
    const keys = [`user:${u.id}`, `ip:${clientIp(c)}`];
    const wait = mailTestLimiter.blocked(keys);
    if (wait) throw new HttpError(429, `Too many test emails. Wait ${Math.ceil(wait / 60_000)} minutes and try again.`);
    mailTestLimiter.fail(keys);
    const workspace = getSetting(db, "workspace_name") || "CircleChat";
    const origin = requestOrigin(c.req.url, (n) => c.req.header(n), !!app.cfg.trustProxy);
    const rendered = renderEmail({
      heading: "Email is working",
      body: `This is a test email from ${workspace}. CircleChat can now send password resets and team invites.`,
      ctaLabel: `Open ${workspace}`,
      ctaUrl: origin,
      why: `Sent by ${workspace} because you tested its email settings.`,
    });
    try {
      await sendMail(db, app.vault, {
        to: u.email,
        subject: `Test email from ${workspace}`,
        text: rendered.text,
        html: rendered.html,
      });
      return c.json({ ok: true, to: u.email });
    } catch (e) {
      return c.json({ ok: false, error: (e as Error).message || "Could not send test email" });
    }
  });

  // ---------------------------------------------------------------- OAuth providers (admin)
  api.get("/api/oauth/providers", (c) => {
    requireRole(c.get("user"), "admin");
    return c.json({ providers: listOAuthProviders(db, oauthOrigin(c)) });
  });
  api.put("/api/oauth/providers/:provider", async (c) => {
    const me = c.get("user");
    requireRole(me, "admin");
    const pid = c.req.param("provider");
    if (!isOAuthProvider(pid)) throw bad("provider must be google or microsoft");
    const b = await c.req.json();
    try {
      upsertOAuthProvider(db, app.vault, {
        id: pid,
        clientId: b.clientId,
        clientSecret: b.clientSecret,
        tenant: b.tenant,
        enabledLogin: b.enabledLogin,
        allowedDomains: b.allowedDomains,
        autoJoin: b.autoJoin,
        updatedBy: me.id,
      });
    } catch (e) {
      throw bad((e as Error).message);
    }
    const providers = listOAuthProviders(db, oauthOrigin(c));
    return c.json({ provider: providers.find((p) => p.id === pid), providers });
  });
  api.delete("/api/oauth/providers/:provider", (c) => {
    requireRole(c.get("user"), "admin");
    const pid = c.req.param("provider");
    if (!isOAuthProvider(pid)) throw bad("provider must be google or microsoft");
    deleteOAuthProvider(db, pid);
    return c.json({ ok: true, providers: listOAuthProviders(db, oauthOrigin(c)) });
  });

  // ---------------------------------------------------------------- bridges
  api.get("/api/bridges", (c) => {
    requireRole(c.get("user"), "admin");
    return c.json({
      bridges: (db.prepare("SELECT id, kind, chat_id AS chatId, external_id AS channel, enabled FROM bridges WHERE kind = 'slack'").all() as any[]).map((b) => ({
        ...b,
        status: app.bridges.get(b.id)?.status ?? "stopped",
        error: app.bridges.get(b.id)?.lastError ?? "",
      })),
    });
  });
  api.post("/api/bridges", async (c) => {
    requireRole(c.get("user"), "admin");
    const b = await c.req.json();
    canSee(c.get("user"), String(need(b.chatId, "chatId")));
    if (app.chatApps.usesAppToken(String(b.appToken ?? "").trim())) throw bad("This Slack app already answers mentions here. Make a second Slack app for the mirror.");
    // Slack sends a bot only the channels it is in. An app without this right is invited by hand, as before.
    await slackApi(b.apiBase || SLACK_API, String(need(b.botToken, "botToken")), "conversations.join", { channel: String(need(b.channel, "channel")) }).catch(() => {});
    const bid = id("br_");
    const sec = gateway.putSecret(`bridge:${bid}`, JSON.stringify({ botToken: need(b.botToken, "botToken"), appToken: need(b.appToken, "appToken") }));
    db.prepare("INSERT INTO bridges(id, kind, chat_id, external_id, secret_id, config, created_at) VALUES(?, 'slack', ?, ?, ?, ?, ?)").run(
      bid,
      b.chatId,
      need(b.channel, "channel"),
      sec,
      JSON.stringify(b.apiBase ? { apiBase: b.apiBase } : {}),
      now(),
    );
    try {
      await app.startBridge(bid);
    } catch (e) {
      return c.json({ id: bid, started: false, error: (e as Error).message });
    }
    return c.json({ id: bid, started: true });
  });

  api.delete("/api/bridges/:id", (c) => {
    requireRole(c.get("user"), "admin");
    const r = db.prepare("SELECT * FROM bridges WHERE id = ? AND kind = 'slack'").get(c.req.param("id")) as any;
    if (!r) throw new HttpError(404, "not found");
    app.bridges.get(r.id)?.stop();
    app.bridges.delete(r.id);
    if (r.secret_id) gateway.deleteSecret(r.secret_id);
    db.prepare("DELETE FROM bridges WHERE id = ?").run(r.id);
    return c.json({ ok: true });
  });
  api.patch("/api/bridges/:id", async (c) => {
    requireRole(c.get("user"), "admin");
    const r = db.prepare("SELECT * FROM bridges WHERE id = ? AND kind = 'slack'").get(c.req.param("id")) as any;
    if (!r) throw new HttpError(404, "not found");
    const on = !!(await c.req.json()).enabled;
    db.prepare("UPDATE bridges SET enabled = ? WHERE id = ?").run(on ? 1 : 0, r.id);
    if (on) await app.startBridge(r.id).catch(() => {});
    else app.bridges.get(r.id)?.stop();
    return c.json({ ok: true });
  });

  // Setup help for the manual bridge: the channels a pasted bot token can see. The token is not stored.
  api.post("/api/bridges/slack/channels", async (c) => {
    requireRole(c.get("user"), "admin");
    const b = await c.req.json();
    const tok = String(need(b.botToken, "botToken"));
    try {
      return c.json({ channels: await listSlackChannels((method, body) => slackApi(app.cfg.slackApiUrl ?? SLACK_API, tok, method, body)) });
    } catch (e) {
      throw bad(e instanceof ChatAppError ? e.message : "Could not reach Slack");
    }
  });

  // ---------------------------------------------------------------- Slack and Microsoft Teams (one click when hosted, your own Slack app when not)
  const chatApp = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (e) {
      throw e instanceof ChatAppError ? bad(e.message) : e;
    }
  };
  api.get("/api/chat-apps", async (c) => c.json(await app.chatApps.view(isAdmin(c.get("user")))));
  api.post("/api/chat-apps/slack/connect", async (c) => {
    requireSession(c);
    const u = c.get("user");
    requireRole(u, "admin");
    return c.json({ url: await chatApp(() => app.chatApps.startSlack(u.id, oauthOrigin(c))) });
  });
  api.post("/api/chat-apps/slack/own", async (c) => {
    requireSession(c);
    const u = c.get("user");
    requireRole(u, "admin");
    const b = await c.req.json();
    await chatApp(() => app.chatApps.connectOwnSlack(String(b.botToken ?? "").trim(), String(b.appToken ?? "").trim(), u.id));
    return c.json(await app.chatApps.view(true));
  });
  api.get("/api/chat-apps/slack/channels", async (c) => {
    requireRole(c.get("user"), "admin");
    return c.json({ channels: await chatApp(() => app.chatApps.slackChannels()) });
  });
  api.post("/api/chat-apps/teams/code", async (c) => {
    requireSession(c);
    const u = c.get("user");
    requireRole(u, "admin");
    return c.json(await chatApp(() => app.chatApps.teamsCode(u.id)));
  });
  api.put("/api/chat-apps/:app", async (c) => {
    requireRole(c.get("user"), "admin");
    const which = c.req.param("app");
    if (!isChatAppId(which)) throw new HttpError(404, "not found");
    const b = await c.req.json();
    if (b.channels !== undefined && !(Array.isArray(b.channels) && b.channels.every((x: unknown) => typeof x === "string"))) throw bad("channels must be a list of ids");
    await chatApp(() =>
      app.chatApps.choose(which, {
        agentId: b.agentId === undefined ? undefined : String(b.agentId),
        channels: b.channels,
        dm: b.dm === undefined ? undefined : b.dm === true,
      }),
    );
    return c.json(await app.chatApps.view(true));
  });
  api.delete("/api/chat-apps/:app", async (c) => {
    requireRole(c.get("user"), "admin");
    const which = c.req.param("app");
    if (!isChatAppId(which)) throw new HttpError(404, "not found");
    await chatApp(() => app.chatApps.disconnect(which));
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------- telegram bridge
  api.get("/api/telegram/bots", (c) => {
    const u = c.get("user");
    const ids = chatIdsFor(u);
    return c.json({ bots: app.telegram.listBots((cid) => seesChat(u, cid, ids)) });
  });
  api.post("/api/telegram/bots", async (c) => {
    const u = c.get("user");
    requireRole(u, "builder");
    const b = await c.req.json();
    try {
      const bot = await app.telegram.addBot({
        token: String(need(b.token, "token")),
        apiBase: typeof b.apiBase === "string" ? b.apiBase : undefined,
        createdBy: u.id,
      });
      const ids = chatIdsFor(u);
      return c.json({ bot: app.telegram.botView(bot.id, (cid) => seesChat(u, cid, ids)) ?? bot });
    } catch (e) {
      throw bad((e as Error).message);
    }
  });
  api.delete("/api/telegram/bots/:id", (c) => {
    requireRole(c.get("user"), "builder");
    try {
      app.telegram.removeBot(c.req.param("id"));
      return c.json({ ok: true });
    } catch (e) {
      throw new HttpError(404, (e as Error).message);
    }
  });
  api.post("/api/telegram/bots/:id/link-code", async (c) => {
    const u = c.get("user");
    requireRole(u, "builder");
    const b = await c.req.json();
    const chatId = String(need(b.chatId, "chatId"));
    if (!seesChat(u, chatId)) throw new HttpError(403, "You're not in that chat");
    if (!svc.chat(chatId)) throw new HttpError(404, "no such chat");
    try {
      return c.json(app.telegram.createLinkCode(c.req.param("id"), chatId, u.id));
    } catch (e) {
      throw bad((e as Error).message);
    }
  });
  api.get("/api/telegram/link-codes/:code", (c) => {
    const u = c.get("user");
    requireRole(u, "builder");
    const info = app.telegram.getLinkCode(c.req.param("code"));
    if (!info || !seesChat(u, info.chatId)) throw new HttpError(404, "not found");
    return c.json(info);
  });
  api.delete("/api/telegram/links/:id", (c) => {
    const u = c.get("user");
    requireRole(u, "builder");
    const r = db.prepare("SELECT chat_id FROM bridges WHERE id = ? AND kind = 'telegram'").get(c.req.param("id")) as { chat_id: string } | undefined;
    if (!r) throw new HttpError(404, "not found");
    if (!seesChat(u, r.chat_id)) throw new HttpError(403, "You're not in that chat");
    app.telegram.unlinkChat(c.req.param("id"));
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------- agent mailbox
  const mailboxOAuthProviders = () => {
    const ms = getOAuthProvider(db, "microsoft");
    return {
      microsoft: { configured: !!(ms?.clientId && ms?.hasSecret) },
    };
  };
  const mailboxOut = (agentId: string) => {
    const mailbox = app.mailboxes.getByAgent(agentId);
    const oauthProviders = mailboxOAuthProviders();
    if (!mailbox) return { mailbox: null, policies: {}, oauthProviders };
    return { mailbox, policies: gateway.policies("mailbox", mailbox.id), oauthProviders };
  };
  api.get("/api/agents/:id/mailbox", (c) => {
    const u = c.get("user");
    const a = svc.agent(c.req.param("id"));
    if (!a) throw new HttpError(404, "no such agent");
    const out = mailboxOut(a.id);
    if (out.mailbox && !seesChat(u, out.mailbox.chatId) && RANK[u.role] < RANK.builder) {
      return c.json({ mailbox: null, policies: {}, oauthProviders: out.oauthProviders });
    }
    return c.json(out);
  });
  api.post("/api/agents/:id/mailbox/oauth/start", async (c) => {
    const u = c.get("user");
    requireRole(u, "builder");
    const a = svc.agent(c.req.param("id"));
    if (!a) throw new HttpError(404, "no such agent");
    const b = await c.req.json().catch(() => ({}));
    const rawProvider = typeof b.provider === "string" ? b.provider.trim().toLowerCase() : "microsoft";
    const oauthPid = rawProvider === "outlook" ? "microsoft" : rawProvider;
    if (!isOAuthProvider(oauthPid)) throw bad("unknown OAuth mailbox provider");
    const spec = getOAuthMailboxSpecByOAuthProvider(oauthPid);
    if (!spec) throw bad("OAuth mailbox sign-in is not supported for that provider");

    const prov = getDecryptedOAuthProvider(db, app.vault, spec.oauthProviderId);
    if (!prov) {
      return c.json(
        {
          error: `${spec.displayName} OAuth is not set up yet. Ask an admin to add a Microsoft app in Settings.`,
          needsSetup: true,
          provider: spec.oauthProviderId,
        },
        400,
      );
    }

    const existing = app.mailboxes.getRecordByAgent(a.id);
    const rawAction = typeof b.action === "string" ? b.action.trim().toLowerCase() : "";
    let action: "connect" | "convert" | "reauth" = "connect";
    if (rawAction === "reauth") {
      if (!existing || existing.authKind !== spec.authKind) throw bad("No matching OAuth mailbox to reconnect");
      action = "reauth";
    } else if (rawAction === "convert") {
      if (!existing || existing.authKind !== "password") throw bad("No password mailbox to convert");
      action = "convert";
    } else if (existing) {
      action = isOAuthMailboxAuthKind(existing.authKind) ? "reauth" : "convert";
    } else {
      const count = (db.prepare("SELECT COUNT(*) AS n FROM mailboxes").get() as { n: number }).n;
      if (count >= MAX_MAILBOXES_PER_WORKSPACE) {
        throw bad(`At most ${MAX_MAILBOXES_PER_WORKSPACE} mailboxes are allowed per workspace`);
      }
    }

    const chatId = String(b.chatId ?? existing?.chatId ?? "").trim();
    if (!chatId) throw bad("chatId is required");
    if (!svc.chat(chatId)) throw bad("unknown chat");
    if (!seesChat(u, chatId)) throw new HttpError(403, "You're not in that chat");
    if (!svc.isMember(chatId, "agent", a.id)) throw bad("That agent is not in the chosen delivery chat");

    const meta: Record<string, unknown> = {
      kind: "mailbox",
      authKind: spec.authKind,
      action,
      agentId: a.id,
      userId: u.id,
      chatId,
    };
    if (typeof b.folder === "string") meta.folder = b.folder.trim().slice(0, 120);
    if (b.mode === "unread_only" || b.mode === "all") meta.mode = b.mode;
    if (typeof b.allowFrom === "string") meta.allowFrom = b.allowFrom.trim().slice(0, 4000);
    if (typeof b.markRead === "boolean") meta.markRead = b.markRead;
    if (typeof b.allowNewEmail === "boolean") meta.allowNewEmail = b.allowNewEmail;
    if (typeof b.instruction === "string") meta.instruction = b.instruction.trim().slice(0, 4000);
    if (typeof b.filterFrom === "string") meta.filterFrom = b.filterFrom.trim().slice(0, 200);
    if (typeof b.filterSubject === "string") meta.filterSubject = b.filterSubject.trim().slice(0, 200);

    const { state, verifier, nonce } = createOAuthState(c, {
      provider: spec.oauthProviderId,
      purpose: "connect",
      withNonce: true,
      meta,
    });
    const redirectUri = `${oauthOrigin(c)}/api/oauth/${spec.oauthProviderId}/callback`;
    const url = buildAuthorizationUrl({
      provider: spec.oauthProviderId,
      clientId: prov.clientId,
      tenant: prov.tenant,
      redirectUri,
      scopes: [...spec.scopes],
      state,
      verifier,
      nonce,
      offline: true,
    });
    return c.json({ url });
  });
  api.put("/api/agents/:id/mailbox", async (c) => {
    const u = c.get("user");
    requireRole(u, "builder");
    const a = svc.agent(c.req.param("id"));
    if (!a) throw new HttpError(404, "no such agent");
    const b = await c.req.json();
    const existingMb = app.mailboxes.getRecordByAgent(a.id);
    const isExistingOAuth = !!existingMb && isOAuthMailboxAuthKind(existingMb.authKind);
    const chatId = String(need(b.chatId ?? existingMb?.chatId, "chatId"));
    if (!seesChat(u, chatId)) throw new HttpError(403, "You're not in that chat");
    try {
      await app.mailboxes.upsert({
        agentId: a.id,
        chatId,
        address: String(need(b.address ?? (isExistingOAuth ? existingMb.address : undefined), "address")),
        imapHost: String(need(b.imapHost ?? (isExistingOAuth ? existingMb.imapHost : undefined), "imapHost")),
        imapPort: Number(b.imapPort ?? (isExistingOAuth ? existingMb.imapPort : 993)),
        imapSecure: b.imapSecure !== undefined ? b.imapSecure !== false : isExistingOAuth ? existingMb.imapSecure : true,
        smtpHost: String(need(b.smtpHost ?? (isExistingOAuth ? existingMb.smtpHost : undefined), "smtpHost")),
        smtpPort: Number(b.smtpPort ?? (isExistingOAuth ? existingMb.smtpPort : 465)),
        smtpSecure: b.smtpSecure !== undefined ? b.smtpSecure !== false : isExistingOAuth ? existingMb.smtpSecure : true,
        username: String(b.username ?? b.address ?? (isExistingOAuth ? existingMb.username : "")),
        password: typeof b.password === "string" && b.password ? b.password : undefined,
        folder: typeof b.folder === "string" ? b.folder : undefined,
        mode: b.mode === "unread_only" ? "unread_only" : "all",
        allowFrom: typeof b.allowFrom === "string" ? b.allowFrom : undefined,
        markRead: !!b.markRead,
        allowNewEmail: !!b.allowNewEmail,
        allowPrivateNet: !!b.allowPrivateNet,
        allowInsecure: !!b.allowInsecure,
        instruction: typeof b.instruction === "string" ? b.instruction : undefined,
        filterFrom: typeof b.filterFrom === "string" ? b.filterFrom : undefined,
        filterSubject: typeof b.filterSubject === "string" ? b.filterSubject : undefined,
        createdBy: u.id,
      });
      return c.json(mailboxOut(a.id));
    } catch (e) {
      throw bad((e as Error).message);
    }
  });
  api.post("/api/agents/:id/mailbox/test", async (c) => {
    const u = c.get("user");
    requireRole(u, "builder");
    const a = svc.agent(c.req.param("id"));
    if (!a) throw new HttpError(404, "no such agent");
    const b = await c.req.json();
    try {
      const result = await app.mailboxes.testConnection(a.id, {
        address: typeof b.address === "string" ? b.address : undefined,
        imapHost: typeof b.imapHost === "string" ? b.imapHost : undefined,
        imapPort: b.imapPort !== undefined ? Number(b.imapPort) : undefined,
        imapSecure: b.imapSecure !== undefined ? !!b.imapSecure : undefined,
        smtpHost: typeof b.smtpHost === "string" ? b.smtpHost : undefined,
        smtpPort: b.smtpPort !== undefined ? Number(b.smtpPort) : undefined,
        smtpSecure: b.smtpSecure !== undefined ? !!b.smtpSecure : undefined,
        username: typeof b.username === "string" ? b.username : undefined,
        password: typeof b.password === "string" && b.password ? b.password : undefined,
        folder: typeof b.folder === "string" ? b.folder : undefined,
        allowPrivateNet: b.allowPrivateNet !== undefined ? !!b.allowPrivateNet : undefined,
        allowInsecure: b.allowInsecure !== undefined ? !!b.allowInsecure : undefined,
        provider: normalizeProviderId(b.provider),
      });
      return c.json(result);
    } catch (e) {
      throw bad((e as Error).message);
    }
  });
  api.post("/api/agents/:id/mailbox/pause", (c) => {
    const u = c.get("user");
    requireRole(u, "builder");
    const a = svc.agent(c.req.param("id"));
    if (!a) throw new HttpError(404, "no such agent");
    const mb = app.mailboxes.getByAgent(a.id);
    if (!mb) throw new HttpError(404, "no mailbox connected");
    if (!seesChat(u, mb.chatId)) throw new HttpError(403, "You're not in that chat");
    app.mailboxes.pause(a.id);
    return c.json(mailboxOut(a.id));
  });
  api.post("/api/agents/:id/mailbox/resume", (c) => {
    const u = c.get("user");
    requireRole(u, "builder");
    const a = svc.agent(c.req.param("id"));
    if (!a) throw new HttpError(404, "no such agent");
    const mb = app.mailboxes.getByAgent(a.id);
    if (!mb) throw new HttpError(404, "no mailbox connected");
    if (!seesChat(u, mb.chatId)) throw new HttpError(403, "You're not in that chat");
    try {
      app.mailboxes.resume(a.id);
      return c.json(mailboxOut(a.id));
    } catch (e) {
      throw bad((e as Error).message);
    }
  });
  api.put("/api/agents/:id/mailbox/policies", async (c) => {
    const u = c.get("user");
    requireRole(u, "builder");
    const a = svc.agent(c.req.param("id"));
    if (!a) throw new HttpError(404, "no such agent");
    const mb = app.mailboxes.getByAgent(a.id);
    if (!mb) throw new HttpError(404, "no mailbox connected");
    if (!seesChat(u, mb.chatId)) throw new HttpError(403, "You're not in that chat");
    const allowedTools = new Set(["email_reply", "email_send", "email_list", "email_get"]);
    for (const [tool, d] of Object.entries((await c.req.json()).policies ?? {})) {
      const baseTool = tool.split("@chat:")[0];
      if (allowedTools.has(baseTool) && ["allow", "ask", "block"].includes(String(d))) {
        gateway.setPolicy("mailbox", mb.id, tool, d as any);
      }
    }
    return c.json(mailboxOut(a.id));
  });
  api.delete("/api/agents/:id/mailbox", (c) => {
    const u = c.get("user");
    requireRole(u, "builder");
    const a = svc.agent(c.req.param("id"));
    if (!a) throw new HttpError(404, "no such agent");
    const mb = app.mailboxes.getByAgent(a.id);
    if (!mb) throw new HttpError(404, "no mailbox connected");
    if (!seesChat(u, mb.chatId)) throw new HttpError(403, "You're not in that chat");
    app.mailboxes.remove(a.id);
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------- your data (export, delete)
  api.get("/api/workspace/export", async (c) => {
    requireRole(c.get("user"), "owner");
    const out = await exportWorkspace(app);
    return new Response(out.stream, {
      headers: { "content-type": "application/gzip", "content-disposition": `attachment; filename="${out.filename}"`, "cache-control": "no-store" },
    });
  });
  api.post("/api/workspace/delete", async (c) => {
    const u = c.get("user");
    requireRole(u, "owner");
    // hosted: deleting must also stop the server and the subscription
    if (hosting(app)) throw bad("This workspace is hosted. Delete it from Settings, Hosting.");
    const b = await c.req.json();
    const row = db.prepare("SELECT pass_hash FROM users WHERE id = ?").get(u.id) as any;
    if (!verifyPassword(String(b.password ?? ""), row.pass_hash)) throw new HttpError(403, "Your password is wrong");
    const name = getSetting(db, "workspace_name") ?? "";
    if (String(b.confirm ?? "").trim() !== name) throw bad("type the workspace name to confirm");
    await eraseWorkspace(app);
    deleteCookie(c, "cc_session", { path: "/" });
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------- hosting (hosted installs only)
  // Settings > Hosting: plan, billing, backups, server, domain, delete. This
  // server forwards to the control plane and adds the instance secret itself,
  // so the browser never sees it. Owners and admins only.
  api.all("/api/hosting/*", async (c) => {
    requireRole(c.get("user"), "admin");
    if (!hosting(app)) throw new HttpError(404, "This workspace isn't hosted by CircleChat");
    const rest = c.req.path.replace(/^\/api\/hosting\/?/, "");
    // These answer with tokens and take a user id from this server's word: never open to a browser.
    if (/chat-apps/i.test(rest)) throw new HttpError(404, "not found");
    const body = ["GET", "HEAD"].includes(c.req.method) ? undefined : await c.req.text();
    let r: Response;
    try {
      r = await hostingFetch(app, rest, { method: c.req.method, body: body || undefined });
    } catch (e) {
      const cause = (e as any)?.cause?.code ?? (e as any)?.cause?.message ?? "";
      throw new HttpError(502, `Couldn't reach CircleChat Cloud: ${(e as Error).message}${cause ? ` (${cause})` : ""}`);
    }
    const headers: Record<string, string> = {};
    for (const k of ["content-type", "content-disposition", "cache-control"]) {
      const v = r.headers.get(k);
      if (v) headers[k] = v;
    }
    // The control plane refusing this workspace is not the browser's session
    // ending: never pass its 401/403 through, or the web app would sign out.
    if (r.status === 401 || r.status === 403) {
      await r.body?.cancel();
      throw new HttpError(502, "CircleChat Cloud didn't accept this workspace's request");
    }
    if (c.req.method === "GET" && rest === "credits" && r.ok) {
      const text = await r.text();
      try {
        const parsed = JSON.parse(text);
        if (typeof parsed?.empty === "boolean") app.composio.setOutOfCredits(parsed.empty);
      } catch {}
      return new Response(text, { status: r.status, headers });
    }
    return new Response(r.body, { status: r.status, headers });
  });

  // ---------------------------------------------------------------- search
  api.get("/api/search", (c) => {
    const u = c.get("user");
    const q = String(c.req.query("q") ?? "").trim().slice(0, 200);
    if (q.length < 2) return c.json({ agents: [], chats: [], pages: [], messages: [], tasks: [] });
    const visibleChats = svc.chatsForUser(u.id);
    const visibleIds = visibleChats.map((x: any) => x.id as string);
    const visible = new Set(visibleIds);
    const has = (text: string) => foldText(text).includes(foldText(q));
    const messages = svc
      .searchMessages({ chatIds: visibleIds, query: q, includeFiles: true, excludeOwnerOnly: !isAdmin(u), limit: 30 })
      .map((m) => {
        const files = Array.isArray(m.meta?.files) ? m.meta.files : [];
        return { id: m.id, chatId: m.chatId, authorType: m.authorType, authorId: m.authorId, body: m.body, ts: m.ts, ...(files.length ? { files } : {}) };
      });
    return c.json({
      agents: svc
        .agents()
        .filter((a) => has(a.name + " " + a.handle + " " + a.roleTitle))
        .map((a) => agentOut(a, u)),
      chats: visibleChats.filter((x: any) => has(x.name)),
      // like the messages: only from chats this person is in, also for an admin
      pages: pages
        .list({ query: q })
        .filter((p) => p.scope === "workspace" || (!!p.chatId && visible.has(p.chatId)))
        .slice(0, 20)
        .map((p) => pages.toSummary(p)),
      messages,
      tasks: svc.tasks().filter((t) => visible.has(t.chatId) && has(t.title)),
    });
  });

  skillRoutes(
    api,
    app,
    (c) => {
      const u = c.get("user") as User;
      requireRole(u, "builder");
      return u;
    },
    (status, message) => new HttpError(status, message),
  );

  return api;
}

export function staticHandler(webDist: string) {
  const types: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript",
    ".css": "text/css",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".json": "application/json",
    ".webmanifest": "application/manifest+json",
    ".woff2": "font/woff2",
    ".ico": "image/x-icon",
  };
  return (path: string): { body: Buffer; type: string } | null => {
    const clean = path.split("?")[0].replace(/\.\.+/g, "");
    let p = join(webDist, clean === "/" ? "index.html" : clean);
    if (!existsSync(p) || !p.startsWith(webDist)) p = join(webDist, "index.html"); // SPA fallback
    if (!existsSync(p)) return null;
    const ext = p.slice(p.lastIndexOf("."));
    return { body: readFileSync(p), type: types[ext] ?? "application/octet-stream" };
  };
}
