// SPDX-License-Identifier: AGPL-3.0-only
// Integration & unit tests for Outlook OAuth (XOAUTH2) agent mailboxes.
// Uses the fake IMAP/SMTP factory and fake OAuth fetch (no real network calls).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createSign, generateKeyPairSync } from "node:crypto";
import { startApp, setupOwner, mockAgent, waitFor, Client } from "./helpers.ts";
import { openDb } from "../server/src/db.ts";
import { MS_CONSUMERS_TID } from "../server/src/oauth.ts";
import {
  OUTLOOK_IMAP_HOST,
  OUTLOOK_IMAP_SCOPE,
  OUTLOOK_PERSONAL_SMTP_HOST,
  OUTLOOK_SMTP_SCOPE,
  OUTLOOK_WORK_SMTP_HOST,
  getOAuthMailboxSpecByOAuthProvider,
} from "../server/src/bridges/mailboxOAuth.ts";
import {
  mapMailboxErrorToAdvice,
  type MailClientAuthConfig,
  type MailClientFactory,
  type SmtpSendOptions,
} from "../server/src/bridges/mailbox.ts";

function makeTestRsa(kid = "ms-mb-kid") {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pubJwk = { ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid, use: "sig", alg: "RS256" };
  const signJwt = (payload: Record<string, unknown>) => {
    const header = { alg: "RS256", typ: "JWT", kid };
    const h = Buffer.from(JSON.stringify(header)).toString("base64url");
    const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const signer = createSign("RSA-SHA256");
    signer.update(`${h}.${p}`);
    const sig = signer.sign(privateKey).toString("base64url");
    return `${h}.${p}.${sig}`;
  };
  return { jwks: { keys: [pubJwk] }, signJwt };
}

function extractCookie(setCookieHeaders: string[], name: string): string {
  for (const h of setCookieHeaders) {
    const first = h.split(";")[0];
    if (first.startsWith(name + "=")) return first;
  }
  return "";
}

function getSetCookies(res: Response): string[] {
  const anyHeaders = res.headers as any;
  if (typeof anyHeaders.getSetCookie === "function") return anyHeaders.getSetCookie();
  const single = res.headers.get("set-cookie");
  return single ? [single] : [];
}

function makeFakeOAuthMailFactory(opts: { supportsIdle?: boolean } = {}) {
  const imapCalls: MailClientAuthConfig[] = [];
  const smtpCalls: MailClientAuthConfig[] = [];
  const sent: SmtpSendOptions[] = [];
  let idleAborts = 0;
  let imapFail: string | null = null;
  let smtpFail: string | null = null;

  const factory: MailClientFactory = {
    async resolveHost(host: string) {
      if (host === OUTLOOK_IMAP_HOST) return ["52.96.10.10"];
      if (host === OUTLOOK_PERSONAL_SMTP_HOST) return ["52.96.20.20"];
      if (host === OUTLOOK_WORK_SMTP_HOST) return ["52.96.30.30"];
      return ["93.184.216.34"];
    },
    createImap(cfg) {
      imapCalls.push({ ...cfg });
      return {
        async connect() {
          if (imapFail) throw new Error(imapFail);
        },
        async mailboxOpen() {
          if (imapFail) throw new Error(imapFail);
          return { uidValidity: 100, uidNext: 2, exists: 1 };
        },
        async fetchSince() {
          return [];
        },
        async markSeen() {},
        supportsIdle() {
          return !!opts.supportsIdle;
        },
        async idle(signal: AbortSignal) {
          await new Promise<void>((resolve) => {
            if (signal.aborted) {
              idleAborts++;
              return resolve();
            }
            signal.addEventListener(
              "abort",
              () => {
                idleAborts++;
                resolve();
              },
              { once: true },
            );
          });
        },
        async logout() {},
        close() {},
      };
    },
    createSmtp(cfg) {
      smtpCalls.push({ ...cfg });
      return {
        async verify() {
          if (smtpFail) throw new Error(smtpFail);
        },
        async sendMail(msg) {
          if (smtpFail) throw new Error(smtpFail);
          sent.push(msg);
          return { messageId: msg.messageId };
        },
        close() {},
      };
    },
  };

  return {
    factory,
    imapCalls,
    smtpCalls,
    sent,
    get idleAborts() {
      return idleAborts;
    },
    setImapFail(v: string | null) {
      imapFail = v;
    },
    setSmtpFail(v: string | null) {
      smtpFail = v;
    },
  };
}

test("outlook mailbox OAuth unit: personal vs work endpoint resolution, required scopes, reauth error advice and DB migration", () => {
  const spec = getOAuthMailboxSpecByOAuthProvider("microsoft");
  assert.ok(spec);

  const personal = spec.resolveEndpoints({
    subject: "sub-p",
    email: "maya@outlook.com",
    emailVerified: true,
    name: "Maya",
    tenantId: MS_CONSUMERS_TID,
  });
  assert.equal(personal.imapHost, OUTLOOK_IMAP_HOST);
  assert.equal(personal.imapPort, 993);
  assert.equal(personal.imapSecure, true);
  assert.equal(personal.smtpHost, OUTLOOK_PERSONAL_SMTP_HOST);
  assert.equal(personal.smtpPort, 587);
  assert.equal(personal.smtpSecure, false);
  assert.equal(personal.accountKind, "personal");

  const work = spec.resolveEndpoints({
    subject: "sub-w",
    email: "maya@contoso.com",
    emailVerified: true,
    name: "Maya",
    tenantId: "11111111-2222-3333-4444-555555555555",
  });
  assert.equal(work.imapHost, OUTLOOK_IMAP_HOST);
  assert.equal(work.smtpHost, OUTLOOK_WORK_SMTP_HOST);
  assert.equal(work.smtpPort, 587);
  assert.equal(work.smtpSecure, false);
  assert.equal(work.accountKind, "work");

  assert.equal(spec.hasRequiredScopes([OUTLOOK_IMAP_SCOPE, OUTLOOK_SMTP_SCOPE, "offline_access"]), true);
  assert.equal(spec.hasRequiredScopes(["IMAP.AccessAsUser.All", "SMTP.Send"]), true);
  assert.equal(spec.hasRequiredScopes([OUTLOOK_IMAP_SCOPE]), false);

  const advice = mapMailboxErrorToAdvice("Sign in with Microsoft again. Your authorization expired or was revoked.", { provider: "outlook" });
  assert.equal(advice.code, "oauth_reauth");
  assert.match(advice.summary, /sign in again/i);

  // Migration: an older DB created without the 5 OAuth mailbox columns opens cleanly.
  const dir = mkdtempSync(join(tmpdir(), "cc-mb-mig-"));
  try {
    const dbPath = join(dir, "old.db");
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE mailboxes (
        id TEXT PRIMARY KEY, agent_id TEXT UNIQUE NOT NULL, chat_id TEXT NOT NULL, address TEXT NOT NULL,
        imap_host TEXT NOT NULL, imap_port INTEGER NOT NULL DEFAULT 993, imap_secure INTEGER NOT NULL DEFAULT 1,
        smtp_host TEXT NOT NULL, smtp_port INTEGER NOT NULL DEFAULT 465, smtp_secure INTEGER NOT NULL DEFAULT 1,
        username TEXT NOT NULL, password_enc TEXT NOT NULL, folder TEXT NOT NULL DEFAULT 'INBOX',
        mode TEXT NOT NULL DEFAULT 'all', allow_from TEXT NOT NULL DEFAULT '', mark_read INTEGER NOT NULL DEFAULT 0,
        allow_new_email INTEGER NOT NULL DEFAULT 0, allow_private_net INTEGER NOT NULL DEFAULT 0,
        allow_insecure INTEGER NOT NULL DEFAULT 0, instruction TEXT NOT NULL DEFAULT '', filter_from TEXT NOT NULL DEFAULT '',
        filter_subject TEXT NOT NULL DEFAULT '', last_uid INTEGER NOT NULL DEFAULT 0, uid_validity INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'stopped', last_error TEXT NOT NULL DEFAULT '', fail_streak INTEGER NOT NULL DEFAULT 0,
        last_checked_at INTEGER NOT NULL DEFAULT 0, last_email_at INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL, paused_at INTEGER
      );
    `);
    raw.close();

    const migrated = openDb(dbPath);
    const cols = (migrated.prepare("PRAGMA table_info(mailboxes)").all() as { name: string }[]).map((c) => c.name);
    for (const c of ["auth_kind", "oauth_tokens_enc", "oauth_expires_at", "oauth_scopes", "oauth_reauth_required"]) {
      assert.ok(cols.includes(c), `migrated mailboxes table has ${c}`);
    }
    migrated.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("outlook mailbox OAuth integration: provider-not-set-up, roles, start/callback, state/replay/wrong account type, XOAUTH2 pinned hosts, refresh, IDLE reconnect, invalid_grant pause, conversion, and zero token leaks", async () => {
  const rsa = makeTestRsa("ms-mb-kid");
  const ACCESS_1 = "EwAoA8l6BAAU_outlook_access_token_1111";
  const ACCESS_2 = "EwAoA8l6BAAU_outlook_access_token_2222";
  const ACCESS_3 = "EwAoA8l6BAAU_outlook_access_token_3333";
  const REFRESH_1 = "M.R3_BL2_outlook_refresh_token_secret_1111";
  const REFRESH_2 = "M.R3_BL2_outlook_refresh_token_secret_2222";
  const CLIENT_SECRET = "ms-client-secret-very-private-999";
  const ORG_TID = "22222222-3333-4444-5555-666666666666";

  const mail = makeFakeOAuthMailFactory({ supportsIdle: true });
  let tokenExchangeHandler: (form: URLSearchParams) => { status: number; body: any } = () => ({ status: 200, body: {} });
  let refreshHandler: (form: URLSearchParams) => Promise<{ status: number; body: any }> | { status: number; body: any } = () => ({ status: 200, body: {} });
  let refreshCount = 0;

  const fakeFetch = (async (url: any, init: any) => {
    const u = String(url);
    if (u.includes("/discovery/v2.0/keys")) {
      return new Response(JSON.stringify(rsa.jwks), { status: 200 });
    }
    if (u.includes("/oauth2/v2.0/token")) {
      const form = new URLSearchParams(String(init?.body ?? ""));
      const gt = form.get("grant_type");
      if (gt === "authorization_code") {
        const out = tokenExchangeHandler(form);
        return new Response(JSON.stringify(out.body), { status: out.status });
      }
      if (gt === "refresh_token") {
        refreshCount++;
        const out = await refreshHandler(form);
        return new Response(JSON.stringify(out.body), { status: out.status });
      }
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const h = await startApp({
    mailClientFactory: mail.factory,
    mailPollIntervalMs: 30_000,
    mailOAuthRefreshWindowMs: 120,
  });
  h.app.oauthFetch = fakeFetch;

  try {
    const owner = await setupOwner(h);
    const juno = await mockAgent(owner, "juno");
    const wren = await mockAgent(owner, "wren");
    const support = (await owner.post("/api/chats", { name: "Support", agents: [juno.id, wren.id] })).json.chat;

    // Create a member (always refused) and a builder NOT in Support (refused for Support).
    await owner.post("/api/users", { email: "mem@lumen.test", name: "Pat", role: "member", password: "password123" });
    await owner.post("/api/users", { email: "bld@lumen.test", name: "Sam", role: "builder", password: "password123" });
    const member = new Client(h.url);
    await member.post("/api/login", { email: "mem@lumen.test", password: "password123" });
    const outsiderBuilder = new Client(h.url);
    await outsiderBuilder.post("/api/login", { email: "bld@lumen.test", password: "password123" });

    // 1. Provider-not-set-up path: GET reports configured:false, start returns 400 with needsSetup:true.
    const beforeGet = await owner.get(`/api/agents/${juno.id}/mailbox`);
    assert.equal(beforeGet.status, 200);
    assert.equal(beforeGet.json.oauthProviders.microsoft.configured, false);

    const notSetUp = await owner.post(`/api/agents/${juno.id}/mailbox/oauth/start`, { provider: "microsoft", chatId: support.id });
    assert.equal(notSetUp.status, 400);
    assert.equal(notSetUp.json.needsSetup, true);
    assert.equal(notSetUp.json.provider, "microsoft");

    // 2. Configure Microsoft OAuth provider (tenant = common).
    const provSave = await owner.put("/api/oauth/providers/microsoft", {
      clientId: "ms-app-client-id",
      clientSecret: CLIENT_SECRET,
      tenant: "common",
      enabledLogin: false,
    });
    assert.equal(provSave.status, 200);
    assert.equal((await owner.get(`/api/agents/${juno.id}/mailbox`)).json.oauthProviders.microsoft.configured, true);

    // 3. Role & membership checks: member -> 403; builder not in chat -> 403; bad provider -> 400.
    assert.equal(
      (await member.post(`/api/agents/${juno.id}/mailbox/oauth/start`, { provider: "microsoft", chatId: support.id })).status,
      403,
    );
    assert.equal(
      (await outsiderBuilder.post(`/api/agents/${juno.id}/mailbox/oauth/start`, { provider: "microsoft", chatId: support.id })).status,
      403,
    );
    assert.equal(
      (await owner.post(`/api/agents/${juno.id}/mailbox/oauth/start`, { provider: "google", chatId: support.id })).status,
      400,
    );

    // Helper to run start -> callback with real cookies.
    const startOAuth = async (client: Client, agentId: string, body: Record<string, unknown>) => {
      const r = await fetch(`${h.url}/api/agents/${agentId}/mailbox/oauth/start`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: client.cookie },
        body: JSON.stringify(body),
      });
      const jsonBody = await r.json();
      const bindCookie = extractCookie(getSetCookies(r), "cc_oauth_bind");
      return { status: r.status, json: jsonBody, bindCookie };
    };

    const hitCallback = async (client: Client, bindCookie: string, query: string) => {
      const cookies = [client.cookie, bindCookie].filter(Boolean).join("; ");
      const r = await fetch(`${h.url}/api/oauth/microsoft/callback?${query}`, {
        method: "GET",
        headers: cookies ? { cookie: cookies } : {},
        redirect: "manual",
      });
      return { status: r.status, location: r.headers.get("location") ?? "" };
    };

    const makeIdToken = (claims: { sub: string; email?: string; tid: string; nonce?: string }) =>
      rsa.signJwt({
        iss: `https://login.microsoftonline.com/${claims.tid}/v2.0`,
        aud: "ms-app-client-id",
        tid: claims.tid,
        sub: claims.sub,
        ...(claims.email !== undefined ? { email: claims.email } : {}),
        ...(claims.nonce ? { nonce: claims.nonce } : {}),
        exp: Math.floor(Date.now() / 1000) + 600,
      });

    // 4. Start route checks scopes + PKCE + nonce; missing/bad bind cookie rejected; state replay rejected.
    const s1 = await startOAuth(owner, juno.id, { provider: "microsoft", chatId: support.id });
    assert.equal(s1.status, 200);
    assert.ok(s1.bindCookie, "sets cc_oauth_bind cookie");
    const authUrl = new URL(s1.json.url);
    assert.equal(authUrl.origin + authUrl.pathname, "https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
    const reqScopes = (authUrl.searchParams.get("scope") ?? "").split(" ");
    assert.ok(reqScopes.includes("offline_access"));
    assert.ok(reqScopes.includes(OUTLOOK_IMAP_SCOPE));
    assert.ok(reqScopes.includes(OUTLOOK_SMTP_SCOPE));
    assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
    const state1 = authUrl.searchParams.get("state")!;
    const nonce1 = authUrl.searchParams.get("nonce")!;

    // Missing bind cookie fails and consumes state.
    const badBind = await hitCallback(owner, "", `code=c1&state=${encodeURIComponent(state1)}`);
    assert.equal(badBind.status, 302);
    assert.equal(badBind.location, `/agents/${juno.id}?mailbox_oauth_error=state_invalid`);

    // Replaying the consumed state even WITH the right bind cookie fails.
    const replay = await hitCallback(owner, s1.bindCookie, `code=c1&state=${encodeURIComponent(state1)}`);
    assert.equal(replay.status, 302);
    assert.match(replay.location, /oauth_error=state_invalid/);

    // 5. Wrong account type: tenant=organizations rejects a personal Outlook.com account (MS_CONSUMERS_TID).
    await owner.put("/api/oauth/providers/microsoft", {
      clientId: "ms-app-client-id",
      tenant: "organizations",
      enabledLogin: false,
    });
    const sWrongType = await startOAuth(owner, juno.id, { provider: "microsoft", chatId: support.id });
    const uWrong = new URL(sWrongType.json.url);
    tokenExchangeHandler = () => ({
      status: 200,
      body: {
        access_token: ACCESS_1,
        refresh_token: REFRESH_1,
        expires_in: 3600,
        scope: `${OUTLOOK_IMAP_SCOPE} ${OUTLOOK_SMTP_SCOPE} offline_access`,
        id_token: makeIdToken({ sub: "ms-personal-1", email: "maya@outlook.com", tid: MS_CONSUMERS_TID, nonce: uWrong.searchParams.get("nonce")! }),
      },
    });
    const cbWrong = await hitCallback(owner, sWrongType.bindCookie, `code=c_wrong&state=${encodeURIComponent(uWrong.searchParams.get("state")!)}`);
    assert.equal(cbWrong.status, 302);
    assert.equal(cbWrong.location, `/agents/${juno.id}?mailbox_oauth_error=wrong_account_type`);
    assert.equal((await owner.get(`/api/agents/${juno.id}/mailbox`)).json.mailbox, null);

    // Switch back to tenant=common so personal Outlook.com accounts work.
    await owner.put("/api/oauth/providers/microsoft", {
      clientId: "ms-app-client-id",
      tenant: "common",
      enabledLogin: false,
    });

    // 6. Complete personal Outlook.com mailbox sign-in with short expiry to test XOAUTH2 + IDLE reconnect!
    const sPersonal = await startOAuth(owner, juno.id, { provider: "microsoft", chatId: support.id, instruction: "Triage Outlook mail." });
    const uPersonal = new URL(sPersonal.json.url);
    tokenExchangeHandler = () => ({
      status: 200,
      body: {
        access_token: ACCESS_1,
        refresh_token: REFRESH_1,
        expires_in: 3600,
        scope: `${OUTLOOK_IMAP_SCOPE} ${OUTLOOK_SMTP_SCOPE} offline_access`,
        id_token: makeIdToken({ sub: "ms-personal-1", email: "maya@outlook.com", tid: MS_CONSUMERS_TID, nonce: uPersonal.searchParams.get("nonce")! }),
      },
    });
    const cbOk = await hitCallback(owner, sPersonal.bindCookie, `code=c_ok&state=${encodeURIComponent(uPersonal.searchParams.get("state")!)}`);
    assert.equal(cbOk.status, 302);
    assert.equal(cbOk.location, `/agents/${juno.id}?mailbox_oauth=connected`);

    await waitFor(async () => (await owner.get(`/api/agents/${juno.id}/mailbox`)).json.mailbox?.state === "connected", "juno outlook connected");
    const mbView = (await owner.get(`/api/agents/${juno.id}/mailbox`)).json.mailbox;
    assert.equal(mbView.address, "maya@outlook.com");
    assert.equal(mbView.authKind, "oauth_microsoft");
    assert.equal(mbView.hasOAuthTokens, true);
    assert.equal(mbView.hasPassword, false);
    assert.equal(mbView.imapHost, OUTLOOK_IMAP_HOST);
    assert.equal(mbView.imapPort, 993);
    assert.equal(mbView.imapSecure, true);
    assert.equal(mbView.smtpHost, OUTLOOK_PERSONAL_SMTP_HOST);
    assert.equal(mbView.smtpPort, 587);
    assert.equal(mbView.smtpSecure, false);
    assert.equal(mbView.instruction, "Triage Outlook mail.");

    // Verify XOAUTH2 options + pinned host reached the IMAP client factory.
    assert.ok(mail.imapCalls.length >= 1);
    const firstImap = mail.imapCalls[0];
    assert.equal(firstImap.host, "52.96.10.10", "IMAP connects to DNS-pinned IP");
    assert.equal(firstImap.servername, OUTLOOK_IMAP_HOST, "IMAP TLS SNI pinned to outlook.office365.com");
    assert.equal(firstImap.user, "maya@outlook.com");
    assert.equal(firstImap.accessToken, ACCESS_1);
    assert.equal(firstImap.pass, undefined);

    // Sending email passes XOAUTH2 accessToken + pinned personal SMTP host.
    await h.app.mailboxes.sendEmail({
      mailboxId: mbView.id,
      agentId: juno.id,
      to: ["alex@acme.test"],
      subject: "Hello from Outlook OAuth",
      body: "Testing XOAUTH2 SMTP",
    });
    assert.equal(mail.smtpCalls.length, 1);
    assert.equal(mail.smtpCalls[0].host, "52.96.20.20", "SMTP connects to DNS-pinned IP");
    assert.equal(mail.smtpCalls[0].servername, OUTLOOK_PERSONAL_SMTP_HOST);
    assert.equal(mail.smtpCalls[0].port, 587);
    assert.equal(mail.smtpCalls[0].secure, false);
    assert.equal(mail.smtpCalls[0].requireTls, true);
    assert.equal(mail.smtpCalls[0].accessToken, ACCESS_1);
    assert.equal(mail.smtpCalls[0].pass, undefined);

    // Cannot alter address or hosts of an OAuth mailbox via PUT, but CAN update rules.
    const badHostEdit = await owner.put(`/api/agents/${juno.id}/mailbox`, {
      chatId: support.id,
      address: "someoneelse@outlook.com",
      imapHost: "evil.example.com",
      smtpHost: OUTLOOK_PERSONAL_SMTP_HOST,
    });
    assert.equal(badHostEdit.status, 400);
    const ruleEdit = await owner.put(`/api/agents/${juno.id}/mailbox`, {
      chatId: support.id,
      allowNewEmail: true,
      markRead: true,
    });
    assert.equal(ruleEdit.status, 200);
    assert.equal(ruleEdit.json.mailbox.allowNewEmail, true);
    assert.equal(ruleEdit.json.mailbox.markRead, true);
    assert.equal(ruleEdit.json.mailbox.address, "maya@outlook.com");

    // 7. Token refresh before expiry: single-flight deduplication + IDLE reconnect with the new token!
    const nearExpiry = Date.now() + 260;
    const sealedNear = JSON.stringify(
      h.app.vault.seal(JSON.stringify({ accessToken: ACCESS_1, refreshToken: REFRESH_1, expiresAt: nearExpiry, tokenType: "Bearer" })),
    );
    h.app.db.prepare("UPDATE mailboxes SET oauth_tokens_enc = ?, oauth_expires_at = ? WHERE id = ?").run(sealedNear, nearExpiry, mbView.id);

    refreshCount = 0;
    refreshHandler = async (form) => {
      assert.equal(form.get("refresh_token"), REFRESH_1);
      assert.ok((form.get("scope") ?? "").includes(OUTLOOK_IMAP_SCOPE));
      assert.ok((form.get("scope") ?? "").includes(OUTLOOK_SMTP_SCOPE));
      await new Promise((r) => setTimeout(r, 30));
      return {
        status: 200,
        body: { access_token: ACCESS_2, refresh_token: REFRESH_2, expires_in: 3600 },
      };
    };

    // Restart runner so IDLE starts with the short expiry and automatically wakes to refresh & reconnect!
    const callsBeforeIdle = mail.imapCalls.length;
    h.app.mailboxes.startRunner(mbView.id);
    await waitFor(
      () => mail.imapCalls.slice(callsBeforeIdle).some((c) => c.accessToken === ACCESS_2),
      "IMAP IDLE reconnected with refreshed access token",
      5000,
    );
    assert.equal(refreshCount, 1, "exactly one refresh happened during IDLE reconnect");
    assert.ok(mail.idleAborts >= 1, "previous IDLE aborted before expiry");

    // Single-flight concurrent refresh check: two overlapping calls trigger only 1 token request.
    h.app.mailboxes.pause(juno.id);
    const expiredTs = Date.now() - 10_000;
    const sealedExpired = JSON.stringify(
      h.app.vault.seal(JSON.stringify({ accessToken: ACCESS_2, refreshToken: REFRESH_2, expiresAt: expiredTs, tokenType: "Bearer" })),
    );
    h.app.db.prepare("UPDATE mailboxes SET oauth_tokens_enc = ?, oauth_expires_at = ? WHERE id = ?").run(sealedExpired, expiredTs, mbView.id);
    refreshCount = 0;
    refreshHandler = async () => {
      await new Promise((r) => setTimeout(r, 40));
      return { status: 200, body: { access_token: ACCESS_3, refresh_token: REFRESH_2, expires_in: 3600 } };
    };
    const [tA, tB] = await Promise.all([h.app.mailboxes.getOAuthAccessToken(mbView.id), h.app.mailboxes.getOAuthAccessToken(mbView.id)]);
    assert.equal(tA.accessToken, ACCESS_3);
    assert.equal(tB.accessToken, ACCESS_3);
    assert.equal(refreshCount, 1, "concurrent refreshes deduplicated to 1 request");

    // 8. invalid_grant pauses mailbox, sets oauthReauthRequired=true, posts auto-pause chat notice, and blocks plain resume.
    h.app.mailboxes.resume(juno.id);
    h.app.db.prepare("UPDATE mailboxes SET oauth_tokens_enc = ?, oauth_expires_at = ? WHERE id = ?").run(sealedExpired, expiredTs, mbView.id);
    refreshHandler = async () => ({
      status: 400,
      body: { error: "invalid_grant", error_description: "AADSTS70000: Refresh token expired or revoked." },
    });
    assert.equal(await h.app.mailboxes.checkOnce(mbView.id), false);

    const reauthView = (await owner.get(`/api/agents/${juno.id}/mailbox`)).json.mailbox;
    assert.equal(reauthView.state, "paused");
    assert.equal(reauthView.oauthReauthRequired, true);
    assert.equal(reauthView.lastErrorAdvice?.code, "oauth_reauth");
    // Plain resume is refused until signed in again.
    const badResume = await owner.post(`/api/agents/${juno.id}/mailbox/resume`);
    assert.equal(badResume.status, 400);

    const msgsAfterInvalidGrant = (await owner.get(`/api/chats/${support.id}/messages`)).json.messages;
    const pauseNotice = msgsAfterInvalidGrant.find((m: any) => m.kind === "system" && m.meta?.reason === "mailbox_paused" && m.meta?.reauthRequired);
    assert.ok(pauseNotice, "auto-pause chat notice posted on invalid_grant");
    assert.equal(pauseNotice.meta.resumed, false);

    // Reauth with a DIFFERENT account is rejected with account_mismatch.
    const sMismatch = await startOAuth(owner, juno.id, { provider: "microsoft", action: "reauth" });
    const uMismatch = new URL(sMismatch.json.url);
    tokenExchangeHandler = () => ({
      status: 200,
      body: {
        access_token: ACCESS_3,
        refresh_token: REFRESH_2,
        expires_in: 3600,
        scope: `${OUTLOOK_IMAP_SCOPE} ${OUTLOOK_SMTP_SCOPE} offline_access`,
        id_token: makeIdToken({ sub: "ms-other", email: "other@outlook.com", tid: MS_CONSUMERS_TID, nonce: uMismatch.searchParams.get("nonce")! }),
      },
    });
    const cbMismatch = await hitCallback(owner, sMismatch.bindCookie, `code=c_mis&state=${encodeURIComponent(uMismatch.searchParams.get("state")!)}`);
    assert.equal(cbMismatch.location, `/agents/${juno.id}?mailbox_oauth_error=account_mismatch`);

    // Reauth with the matching account clears oauthReauthRequired and marks the pause notice resumed!
    const sReauth = await startOAuth(owner, juno.id, { provider: "microsoft", action: "reauth" });
    const uReauth = new URL(sReauth.json.url);
    tokenExchangeHandler = () => ({
      status: 200,
      body: {
        access_token: ACCESS_3,
        refresh_token: REFRESH_2,
        expires_in: 3600,
        scope: `${OUTLOOK_IMAP_SCOPE} ${OUTLOOK_SMTP_SCOPE} offline_access`,
        id_token: makeIdToken({ sub: "ms-personal-1", email: "maya@outlook.com", tid: MS_CONSUMERS_TID, nonce: uReauth.searchParams.get("nonce")! }),
      },
    });
    const cbReauth = await hitCallback(owner, sReauth.bindCookie, `code=c_re&state=${encodeURIComponent(uReauth.searchParams.get("state")!)}`);
    assert.equal(cbReauth.location, `/agents/${juno.id}?mailbox_oauth=reconnected`);
    const afterReauth = (await owner.get(`/api/agents/${juno.id}/mailbox`)).json.mailbox;
    assert.equal(afterReauth.oauthReauthRequired, false);
    const updatedNotice = (await owner.get(`/api/chats/${support.id}/messages`)).json.messages.find((m: any) => m.id === pauseNotice.id);
    assert.equal(updatedNotice.meta.resumed, true, "auto-pause notice marked resumed after re-sign-in");

    // 9. Convert an existing password Outlook mailbox in place to Microsoft 365 OAuth (work account -> smtp.office365.com).
    const oldPw = "legacy-outlook-pw-9999";
    const legacySave = await owner.put(`/api/agents/${wren.id}/mailbox`, {
      chatId: support.id,
      address: "wren@contoso.com",
      username: "wren@contoso.com",
      password: oldPw,
      imapHost: "outlook.office365.com",
      imapPort: 993,
      imapSecure: true,
      smtpHost: "smtp.office365.com",
      smtpPort: 587,
      smtpSecure: false,
      allowNewEmail: true,
      instruction: "Keep my custom instruction.",
    });
    assert.equal(legacySave.status, 200);
    const legacyId = legacySave.json.mailbox.id;
    assert.equal(legacySave.json.mailbox.authKind, "password");
    assert.equal(legacySave.json.mailbox.hasPassword, true);

    const sConvert = await startOAuth(owner, wren.id, { provider: "microsoft", action: "convert" });
    assert.equal(sConvert.status, 200);
    const uConv = new URL(sConvert.json.url);
    tokenExchangeHandler = () => ({
      status: 200,
      body: {
        access_token: ACCESS_2,
        refresh_token: REFRESH_2,
        expires_in: 3600,
        scope: `${OUTLOOK_IMAP_SCOPE} ${OUTLOOK_SMTP_SCOPE} offline_access`,
        id_token: makeIdToken({ sub: "ms-work-1", email: "wren@contoso.com", tid: ORG_TID, nonce: uConv.searchParams.get("nonce")! }),
      },
    });
    const cbConv = await hitCallback(owner, sConvert.bindCookie, `code=c_conv&state=${encodeURIComponent(uConv.searchParams.get("state")!)}`);
    assert.equal(cbConv.location, `/agents/${wren.id}?mailbox_oauth=converted`);

    const converted = (await owner.get(`/api/agents/${wren.id}/mailbox`)).json.mailbox;
    assert.equal(converted.id, legacyId, "converted in place preserving mailbox id");
    assert.equal(converted.authKind, "oauth_microsoft");
    assert.equal(converted.hasPassword, false, "old password cleared");
    assert.equal(converted.hasOAuthTokens, true);
    assert.equal(converted.allowNewEmail, true, "existing rules preserved");
    assert.equal(converted.instruction, "Keep my custom instruction.");
    assert.equal(converted.smtpHost, OUTLOOK_WORK_SMTP_HOST, "work account uses smtp.office365.com");

    // 10. Zero token leaks in API responses, testConnection errors, toollog, and workspace export!
    mail.setImapFail(`IMAP failed with Bearer ${ACCESS_2} and ${REFRESH_2}`);
    const testFail = await owner.post(`/api/agents/${wren.id}/mailbox/test`, {});
    assert.equal(testFail.status, 200);
    const testDump = JSON.stringify(testFail.json);
    for (const secret of [ACCESS_1, ACCESS_2, ACCESS_3, REFRESH_1, REFRESH_2, CLIENT_SECRET, oldPw]) {
      assert.ok(!testDump.includes(secret), `secret not in test response`);
    }
    mail.setImapFail(null);

    const apiDump = JSON.stringify([
      (await owner.get(`/api/agents/${juno.id}/mailbox`)).json,
      (await owner.get(`/api/agents/${wren.id}/mailbox`)).json,
      (await owner.get("/api/toollog")).json,
    ]);
    for (const secret of [ACCESS_1, ACCESS_2, ACCESS_3, REFRESH_1, REFRESH_2, CLIENT_SECRET, oldPw]) {
      assert.ok(!apiDump.includes(secret), `secret not in mailbox/toollog API responses`);
    }

    // Export workspace tar.gz and verify workspace.json contains NO tokens or oauth_tokens_enc!
    const expRes = await fetch(`${h.url}/api/workspace/export`, { headers: { cookie: owner.cookie } });
    assert.equal(expRes.status, 200);
    const tarBuf = Buffer.from(await expRes.arrayBuffer());
    const tmpExp = mkdtempSync(join(tmpdir(), "cc-exp-mb-"));
    try {
      const tgzPath = join(tmpExp, "exp.tar.gz");
      writeFileSync(tgzPath, tarBuf);
      execFileSync("tar", ["-xzf", tgzPath, "-C", tmpExp]);
      const wsJson = readFileSync(join(tmpExp, "circlechat-export", "workspace.json"), "utf8");
      assert.ok(!wsJson.includes("oauth_tokens_enc"), "oauth_tokens_enc stripped from workspace.json");
      for (const secret of [ACCESS_1, ACCESS_2, ACCESS_3, REFRESH_1, REFRESH_2, CLIENT_SECRET, oldPw]) {
        assert.ok(!wsJson.includes(secret), `secret not in workspace.json export`);
      }
      const parsed = JSON.parse(wsJson);
      const exportedJuno = parsed.tables.mailboxes.find((m: any) => m.agent_id === juno.id);
      assert.equal(exportedJuno.auth_kind, "oauth_microsoft");
      assert.equal(exportedJuno.has_oauth_tokens, true);
    } finally {
      rmSync(tmpExp, { recursive: true, force: true });
    }
  } finally {
    await h.close();
  }
});
