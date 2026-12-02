// SPDX-License-Identifier: AGPL-3.0-only
// Tests for S1 (OAuth providers + client), S2 (Google/Microsoft sign-in), and S3 (OAuth app connections).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import { startApp, setupOwner, mockAgent, agentReply, fakeServer, waitFor, Client } from "./helpers.ts";
import { OAUTH_APPS, isOAuthAppPreset } from "../server/src/apps.ts";
import {
  JwksCache,
  OAuthInvalidGrantError,
  buildAuthorizationUrl,
  codeChallenge,
  exchangeAuthorizationCode,
  generateCodeVerifier,
  normalizeMicrosoftTenant,
  parseAllowedDomains,
  refreshAccessToken,
  verifyIdToken,
} from "../server/src/oauth.ts";

/** Generate an RSA keypair and helper to mint signed RS256 ID tokens + JWKS payload for tests. */
export function makeTestRsa(kid = "test-kid-1") {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pubJwk = { ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid, use: "sig", alg: "RS256" };
  const signJwt = (payload: Record<string, unknown>, headerOverrides: Record<string, unknown> = {}) => {
    const header = { alg: "RS256", typ: "JWT", kid, ...headerOverrides };
    const h = Buffer.from(JSON.stringify(header)).toString("base64url");
    const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const signer = createSign("RSA-SHA256");
    signer.update(`${h}.${p}`);
    const sig = signer.sign(privateKey).toString("base64url");
    return `${h}.${p}.${sig}`;
  };
  return { kid, jwk: pubJwk, jwks: { keys: [pubJwk] }, signJwt };
}

test("S1 unit: PKCE, auth URLs, tenant/domain validation, token exchange, refresh and JWKS RS256 verification", async () => {
  const verifier = generateCodeVerifier();
  assert.ok(verifier.length >= 43);
  const chal = codeChallenge(verifier);
  assert.ok(/^[A-Za-z0-9_-]{43}$/.test(chal));

  const gUrl = new URL(
    buildAuthorizationUrl({
      provider: "google",
      clientId: "gid.apps.googleusercontent.com",
      redirectUri: "https://chat.lumen.test/api/oauth/google/callback",
      scopes: ["openid", "email", "https://www.googleapis.com/auth/gmail.readonly"],
      state: "st_1",
      verifier,
      nonce: "n_1",
      offline: true,
    }),
  );
  assert.equal(gUrl.origin + gUrl.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.equal(gUrl.searchParams.get("code_challenge"), chal);
  assert.equal(gUrl.searchParams.get("code_challenge_method"), "S256");
  assert.equal(gUrl.searchParams.get("access_type"), "offline");
  assert.equal(gUrl.searchParams.get("prompt"), "consent");
  assert.equal(gUrl.searchParams.get("nonce"), "n_1");

  const msUrl = new URL(
    buildAuthorizationUrl({
      provider: "microsoft",
      clientId: "ms-client-id",
      tenant: "organizations",
      redirectUri: "https://chat.lumen.test/api/oauth/microsoft/callback",
      scopes: ["openid", "email", "Mail.Read"],
      state: "st_2",
      verifier,
      offline: true,
    }),
  );
  assert.equal(msUrl.origin + msUrl.pathname, "https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize");
  assert.ok(msUrl.searchParams.get("scope")!.includes("offline_access"));
  assert.equal(msUrl.searchParams.get("prompt"), "consent");

  // Tenant and domain validation
  assert.equal(normalizeMicrosoftTenant(""), "common");
  assert.equal(normalizeMicrosoftTenant("11111111-2222-3333-4444-555555555555"), "11111111-2222-3333-4444-555555555555");
  assert.throws(() => normalizeMicrosoftTenant("../evil.com"));
  assert.throws(() => normalizeMicrosoftTenant("common/../../foo"));
  assert.deepEqual(parseAllowedDomains("Lumen.IO, @acme.com"), ["lumen.io", "acme.com"]);
  assert.throws(() => parseAllowedDomains(["not a domain"]));
  assert.throws(() => parseAllowedDomains(Array.from({ length: 51 }, (_, i) => `d${i}.example.com`)));

  // JWKS RS256 ID token verification + caching + error cases
  const rsa1 = makeTestRsa("k1");
  const rsa2 = makeTestRsa("k2");
  let jwksHits = 0;
  let currentJwks = rsa1.jwks;
  const fakeFetch = (async (url: any, init: any) => {
    const u = String(url);
    if (u.includes("/certs") || u.includes("/keys")) {
      jwksHits++;
      return new Response(JSON.stringify(currentJwks), { status: 200 });
    }
    if (u.includes("/token")) {
      const form = new URLSearchParams(String(init?.body ?? ""));
      if (form.get("grant_type") === "refresh_token" && form.get("refresh_token") === "revoked_rt") {
        return new Response(JSON.stringify({ error: "invalid_grant", error_description: "Token has been expired or revoked." }), { status: 400 });
      }
      return new Response(
        JSON.stringify({ access_token: "at_fresh", refresh_token: "rt_new", expires_in: 3600, scope: "openid email" }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const cache = new JwksCache();
  const exp = Math.floor(Date.now() / 1000) + 600;
  const goodTok = rsa1.signJwt({
    iss: "https://accounts.google.com",
    aud: "gid",
    sub: "google-sub-1",
    email: "Maya@Lumen.io",
    email_verified: true,
    name: "Maya",
    nonce: "nonce-ok",
    exp,
  });
  const verified = await verifyIdToken(
    { idToken: goodTok, provider: "google", clientId: "gid", expectedNonce: "nonce-ok", jwksCache: cache },
    fakeFetch,
  );
  assert.deepEqual(verified, { subject: "google-sub-1", email: "maya@lumen.io", emailVerified: true, name: "Maya" });
  assert.equal(jwksHits, 1);

  // Second verification uses cache
  await verifyIdToken({ idToken: goodTok, provider: "google", clientId: "gid", expectedNonce: "nonce-ok", jwksCache: cache }, fakeFetch);
  assert.equal(jwksHits, 1, "JWKS cached");

  // Tampered payload rejected
  const parts = goodTok.split(".");
  const tamperedPayload = Buffer.from(JSON.stringify({ iss: "https://accounts.google.com", aud: "gid", sub: "evil", email: "admin@lumen.io", email_verified: true, nonce: "nonce-ok", exp })).toString("base64url");
  await assert.rejects(
    () => verifyIdToken({ idToken: `${parts[0]}.${tamperedPayload}.${parts[2]}`, provider: "google", clientId: "gid", expectedNonce: "nonce-ok", jwksCache: cache }, fakeFetch),
    /signature/i,
  );

  // alg=none rejected
  const noneTok = rsa1.signJwt({ iss: "https://accounts.google.com", aud: "gid", sub: "s", email: "a@b.com", email_verified: true, exp }, { alg: "none" });
  await assert.rejects(() => verifyIdToken({ idToken: noneTok, provider: "google", clientId: "gid", jwksCache: cache }, fakeFetch), /algorithm/i);

  // Wrong iss, aud, exp, nonce rejected
  await assert.rejects(
    () => verifyIdToken({ idToken: rsa1.signJwt({ iss: "https://evil.example", aud: "gid", sub: "s", email: "a@b.com", email_verified: true, exp }), provider: "google", clientId: "gid", jwksCache: cache }, fakeFetch),
    /issuer/i,
  );
  await assert.rejects(
    () => verifyIdToken({ idToken: rsa1.signJwt({ iss: "https://accounts.google.com", aud: "other", sub: "s", email: "a@b.com", email_verified: true, exp }), provider: "google", clientId: "gid", jwksCache: cache }, fakeFetch),
    /audience/i,
  );
  await assert.rejects(
    () => verifyIdToken({ idToken: rsa1.signJwt({ iss: "https://accounts.google.com", aud: "gid", sub: "s", email: "a@b.com", email_verified: true, exp: Math.floor(Date.now() / 1000) - 300 }), provider: "google", clientId: "gid", jwksCache: cache }, fakeFetch),
    /expired/i,
  );
  await assert.rejects(
    () => verifyIdToken({ idToken: goodTok, provider: "google", clientId: "gid", expectedNonce: "wrong-nonce", jwksCache: cache }, fakeFetch),
    /nonce/i,
  );

  // Unverified email flagged emailVerified = false
  const unv = await verifyIdToken(
    { idToken: rsa1.signJwt({ iss: "https://accounts.google.com", aud: "gid", sub: "s", email: "a@b.com", email_verified: false, exp }), provider: "google", clientId: "gid", jwksCache: cache },
    fakeFetch,
  );
  assert.equal(unv.emailVerified, false);

  // Microsoft issuer + tid validation
  const msTid = "11111111-2222-3333-4444-555555555555";
  const msTok = rsa1.signJwt({
    iss: `https://login.microsoftonline.com/${msTid}/v2.0`,
    tid: msTid,
    aud: "ms-cid",
    sub: "ms-sub-1",
    email: "sam@lumen.io",
    email_verified: true,
    name: "Sam",
    exp,
  });
  const msVerified = await verifyIdToken({ idToken: msTok, provider: "microsoft", clientId: "ms-cid", tenant: "common", jwksCache: cache }, fakeFetch);
  assert.equal(msVerified.email, "sam@lumen.io");
  assert.equal(msVerified.emailVerified, true);
  // Specific tenant mismatch rejected
  await assert.rejects(
    () => verifyIdToken({ idToken: msTok, provider: "microsoft", clientId: "ms-cid", tenant: "99999999-2222-3333-4444-555555555555", jwksCache: cache }, fakeFetch),
    /issuer/i,
  );

  // Token exchange and invalid_grant on refresh
  const ex = await exchangeAuthorizationCode(
    { provider: "google", clientId: "gid", clientSecret: "gsec", code: "c1", redirectUri: "http://127.0.0.1/cb", verifier },
    fakeFetch,
  );
  assert.equal(ex.accessToken, "at_fresh");
  assert.equal(ex.refreshToken, "rt_new");

  await assert.rejects(
    () => refreshAccessToken({ provider: "google", clientId: "gid", clientSecret: "gsec", refreshToken: "revoked_rt" }, fakeFetch),
    (e: unknown) => e instanceof OAuthInvalidGrantError,
  );

  void rsa2;
  void currentJwks;
});

test("S1 integration: admin OAuth provider CRUD, redirect URLs, proxy trust, secret redaction and role checks", async () => {
  const h = await startApp({ trustProxy: true });
  try {
    const owner = await setupOwner(h);
    // Create builder and member users to test role checks
    await owner.post("/api/users", { email: "bob@lumen.test", name: "Bob", role: "builder", password: "builder password" });
    await owner.post("/api/users", { email: "mel@lumen.test", name: "Mel", role: "member", password: "member password" });
    const builder = new Client(h.url);
    await builder.post("/api/login", { email: "bob@lumen.test", password: "builder password" });
    const member = new Client(h.url);
    await member.post("/api/login", { email: "mel@lumen.test", password: "member password" });

    // Non-admins refused
    assert.equal((await member.get("/api/oauth/providers")).status, 403);
    assert.equal((await builder.get("/api/oauth/providers")).status, 403);
    assert.equal((await builder.put("/api/oauth/providers/google", { clientId: "a", clientSecret: "b" })).status, 403);
    assert.equal((await builder.del("/api/oauth/providers/google")).status, 403);

    // Owner gets both providers with exact redirect URLs
    const g0 = await owner.get("/api/oauth/providers");
    assert.equal(g0.status, 200);
    assert.equal(g0.json.providers.length, 2);
    const gGoogle0 = g0.json.providers.find((p: any) => p.id === "google");
    const gMs0 = g0.json.providers.find((p: any) => p.id === "microsoft");
    assert.equal(gGoogle0.configured, false);
    assert.equal(gGoogle0.redirectUrl, `${h.url}/api/oauth/google/callback`);
    assert.equal(gMs0.redirectUrl, `${h.url}/api/oauth/microsoft/callback`);
    assert.equal(gMs0.tenant, "common");

    // Proxy trust honours X-Forwarded-Proto and X-Forwarded-Host for redirectUrl
    const proxyRes = await fetch(`${h.url}/api/oauth/providers`, {
      headers: { cookie: owner.cookie, "x-forwarded-proto": "https", "x-forwarded-host": "chat.lumen.io" },
    });
    const proxyJson = (await proxyRes.json()) as any;
    assert.equal(proxyJson.providers[0].redirectUrl, "https://chat.lumen.io/api/oauth/google/callback");

    // Validation errors
    assert.equal((await owner.put("/api/oauth/providers/github", { clientId: "x", clientSecret: "y" })).status, 400);
    assert.equal((await owner.put("/api/oauth/providers/google", { clientId: "cid-1" })).status, 400, "secret required on first save");
    assert.equal(
      (await owner.put("/api/oauth/providers/google", { clientId: "cid-1", clientSecret: "sec-1", enabledLogin: true, autoJoin: true, allowedDomains: [] })).status,
      400,
      "autoJoin needs at least one domain",
    );

    // Save Google provider
    const SECRET = "GOCSPX-super-secret-value-123";
    const putG = await owner.put("/api/oauth/providers/google", {
      clientId: "12345.apps.googleusercontent.com",
      clientSecret: SECRET,
      enabledLogin: true,
      autoJoin: true,
      allowedDomains: ["Lumen.io"],
    });
    assert.equal(putG.status, 200);
    assert.equal(putG.json.provider.configured, true);
    assert.equal(putG.json.provider.hasSecret, true);
    assert.deepEqual(putG.json.provider.allowedDomains, ["lumen.io"]);
    assert.ok(!JSON.stringify(putG.json).includes(SECRET), "secret never in PUT response");

    // GET never returns secret
    const g1 = await owner.get("/api/oauth/providers");
    assert.ok(!JSON.stringify(g1.json).includes(SECRET), "secret never in GET response");

    // Update without re-sending secret preserves existing secret
    const putG2 = await owner.put("/api/oauth/providers/google", {
      clientId: "12345.apps.googleusercontent.com",
      enabledLogin: false,
      autoJoin: false,
      allowedDomains: ["lumen.io"],
    });
    assert.equal(putG2.status, 200);
    assert.equal(putG2.json.provider.hasSecret, true);
    assert.equal(putG2.json.provider.enabledLogin, false);

    // DB stores encrypted secret, not plaintext
    const rawRow = h.app.db.prepare("SELECT client_secret_enc FROM oauth_providers WHERE id = 'google'").get() as any;
    assert.ok(rawRow.client_secret_enc && !rawRow.client_secret_enc.includes(SECRET), "encrypted at rest");

    // Delete removes provider
    const delG = await owner.del("/api/oauth/providers/google");
    assert.equal(delG.status, 200);
    const g2 = await owner.get("/api/oauth/providers");
    assert.equal(g2.json.providers.find((p: any) => p.id === "google").configured, false);
  } finally {
    await h.close();
  }
});

/** Helper to simulate a browser following /api/oauth/:provider/login -> callback with a fake provider. */
async function runOAuthBrowserFlow(
  baseUrl: string,
  startPath: string,
  opts: {
    code?: string;
    overrideState?: string;
    dropCookie?: boolean;
    providerError?: string;
    extraHeaders?: Record<string, string>;
  } = {},
): Promise<{ startLocation: string; callbackStatus: number; callbackLocation: string; sessionCookie: string; bindCookie: string; state: string; nonce: string }> {
  const startRes = await fetch(baseUrl + startPath, { redirect: "manual", headers: opts.extraHeaders });
  assert.equal(startRes.status, 302, `expected 302 from ${startPath}, got ${startRes.status}`);
  const startLocation = startRes.headers.get("location") ?? "";
  const setCookies = startRes.headers.getSetCookie?.() ?? (startRes.headers.get("set-cookie") ? [startRes.headers.get("set-cookie")!] : []);
  const bindCookie = setCookies.find((x) => x.startsWith("cc_oauth_bind="))?.split(";")[0] ?? "";
  const authUrl = new URL(startLocation);
  const state = authUrl.searchParams.get("state") ?? "";
  const nonce = authUrl.searchParams.get("nonce") ?? "";
  const redirectUri = new URL(authUrl.searchParams.get("redirect_uri")!);

  const cbUrl = new URL(baseUrl + redirectUri.pathname);
  if (opts.providerError) {
    cbUrl.searchParams.set("error", opts.providerError);
    cbUrl.searchParams.set("state", opts.overrideState ?? state);
  } else {
    cbUrl.searchParams.set("code", opts.code ?? "fake-code-1");
    cbUrl.searchParams.set("state", opts.overrideState ?? state);
  }

  const cbRes = await fetch(cbUrl.toString(), {
    redirect: "manual",
    headers: {
      ...(opts.dropCookie ? {} : bindCookie ? { cookie: bindCookie } : {}),
    },
  });
  const cbSetCookies = cbRes.headers.getSetCookie?.() ?? (cbRes.headers.get("set-cookie") ? [cbRes.headers.get("set-cookie")!] : []);
  const sessionCookie = cbSetCookies.find((x) => x.startsWith("cc_session="))?.split(";")[0] ?? "";
  return {
    startLocation,
    callbackStatus: cbRes.status,
    callbackLocation: cbRes.headers.get("location") ?? "",
    sessionCookie,
    bindCookie,
    state,
    nonce,
  };
}

test("S2 integration: Google and Microsoft sign-in, subject linking, unverified refusal, auto-join, invites, passwordless handling and reset links", async () => {
  const rsa = makeTestRsa("s2-kid");
  const msTid = "22222222-3333-4444-5555-666666666666";
  let nextClaims: Record<string, unknown> = {};
  let nextNonceOverride: string | undefined;
  let lastStateNonce = "";

  const fakeFetch = (async (url: any, init: any) => {
    const u = String(url);
    if (u.includes("/certs") || u.includes("/keys")) {
      return new Response(JSON.stringify(rsa.jwks), { status: 200 });
    }
    if (u.includes("/token")) {
      const form = new URLSearchParams(String(init?.body ?? ""));
      assert.ok(form.get("code_verifier"), "PKCE code_verifier sent on token exchange");
      const isMs = u.includes("microsoftonline.com");
      const exp = Math.floor(Date.now() / 1000) + 600;
      const idToken = rsa.signJwt({
        iss: isMs ? `https://login.microsoftonline.com/${msTid}/v2.0` : "https://accounts.google.com",
        ...(isMs ? { tid: msTid } : {}),
        aud: isMs ? "ms-client" : "google-client",
        exp,
        nonce: nextNonceOverride ?? lastStateNonce,
        ...nextClaims,
      });
      return new Response(JSON.stringify({ access_token: "at_login", expires_in: 3600, id_token: idToken, scope: "openid email profile" }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const h = await startApp();
  h.app.oauthFetch = fakeFetch;
  try {
    // Before setup, /api/auth/options is empty
    const opt0 = await new Client(h.url).get("/api/auth/options");
    assert.deepEqual(opt0.json.providers, []);

    const owner = await setupOwner(h);
    // Enable both Google and Microsoft for login
    await owner.put("/api/oauth/providers/google", {
      clientId: "google-client",
      clientSecret: "google-secret",
      enabledLogin: true,
      autoJoin: false,
      allowedDomains: [],
    });
    await owner.put("/api/oauth/providers/microsoft", {
      clientId: "ms-client",
      clientSecret: "ms-secret",
      tenant: "common",
      enabledLogin: true,
      autoJoin: false,
      allowedDomains: [],
    });

    const opt1 = await new Client(h.url).get("/api/auth/options");
    assert.deepEqual(opt1.json.providers, ["google", "microsoft"]);

    // Helper to capture nonce from login redirect before token exchange
    const loginFlow = async (provider: "google" | "microsoft", claims: Record<string, unknown>, opts: Parameters<typeof runOAuthBrowserFlow>[2] & { invite?: string } = {}) => {
      nextClaims = claims;
      nextNonceOverride = undefined;
      const startPath = `/api/oauth/${provider}/login${opts.invite ? `?invite=${encodeURIComponent(opts.invite)}` : ""}`;
      const startRes = await fetch(h.url + startPath, { redirect: "manual" });
      assert.equal(startRes.status, 302);
      const startLoc = startRes.headers.get("location")!;
      const authUrl = new URL(startLoc);
      lastStateNonce = authUrl.searchParams.get("nonce") ?? "";
      const state = authUrl.searchParams.get("state") ?? "";
      const setCookies = startRes.headers.getSetCookie?.() ?? [];
      const bindCookie = setCookies.find((x) => x.startsWith("cc_oauth_bind="))?.split(";")[0] ?? "";
      const cbUrl = new URL(`${h.url}/api/oauth/${provider}/callback`);
      if (opts.providerError) {
        cbUrl.searchParams.set("error", opts.providerError);
        cbUrl.searchParams.set("state", opts.overrideState ?? state);
      } else {
        cbUrl.searchParams.set("code", opts.code ?? "code-ok");
        cbUrl.searchParams.set("state", opts.overrideState ?? state);
      }
      const cbRes = await fetch(cbUrl.toString(), {
        redirect: "manual",
        headers: opts.dropCookie ? {} : bindCookie ? { cookie: bindCookie } : {},
      });
      const cbSet = cbRes.headers.getSetCookie?.() ?? [];
      const sessionCookie = cbSet.find((x) => x.startsWith("cc_session="))?.split(";")[0] ?? "";
      return { status: cbRes.status, location: cbRes.headers.get("location") ?? "", sessionCookie, state, bindCookie };
    };

    // 1. Existing owner signs in with Google -> links user_identities
    const ownerSignIn = await loginFlow("google", { sub: "g-owner-sub", email: "tash@lumen.test", email_verified: true, name: "Tash" });
    assert.equal(ownerSignIn.status, 302);
    assert.equal(ownerSignIn.location, "/chats");
    assert.ok(ownerSignIn.sessionCookie.startsWith("cc_session="));
    const ownerOauthClient = new Client(h.url);
    ownerOauthClient.cookie = ownerSignIn.sessionCookie;
    const meOwner = await ownerOauthClient.get("/api/me");
    assert.equal(meOwner.json.user.email, "tash@lumen.test");
    assert.equal(meOwner.json.user.role, "owner");
    assert.deepEqual(meOwner.json.user.authProviders, ["google"]);

    // Subsequent sign-in matches by subject even if provider reports a different email
    const ownerBySub = await loginFlow("google", { sub: "g-owner-sub", email: "tash-renamed@lumen.test", email_verified: true, name: "Tash" });
    assert.equal(ownerBySub.location, "/chats");
    const cSub = new Client(h.url);
    cSub.cookie = ownerBySub.sessionCookie;
    assert.equal((await cSub.get("/api/me")).json.user.id, meOwner.json.user.id);

    // 2. Unverified email refused
    const unv = await loginFlow("google", { sub: "g-unv", email: "tash@lumen.test", email_verified: false, name: "Fake" });
    assert.equal(unv.location, "/?oauth_error=unverified_email");
    assert.equal(unv.sessionCookie, "");

    // 3. Unknown user refused when autoJoin is off ("Ask a workspace admin for an invite")
    const stranger = await loginFlow("google", { sub: "g-stranger", email: "newbie@lumen.io", email_verified: true, name: "Newbie" });
    assert.equal(stranger.location, "/?oauth_error=invite_required");
    assert.equal(stranger.sessionCookie, "");

    // 4. Security checks: wrong state, missing bind cookie, replayed state, cancelled
    const badState = await loginFlow("google", { sub: "g-owner-sub", email: "tash@lumen.test", email_verified: true }, { overrideState: "wrong-state" });
    assert.equal(badState.location, "/?oauth_error=state_invalid");
    assert.equal(badState.sessionCookie, "");

    const noCookie = await loginFlow("google", { sub: "g-owner-sub", email: "tash@lumen.test", email_verified: true }, { dropCookie: true });
    assert.equal(noCookie.location, "/?oauth_error=state_invalid");
    assert.equal(noCookie.sessionCookie, "");

    const cancelled = await loginFlow("google", {}, { providerError: "access_denied" });
    assert.equal(cancelled.location, "/?oauth_error=cancelled");

    // Replay same state fails
    const replayRes = await fetch(`${h.url}/api/oauth/google/callback?code=c&state=${encodeURIComponent(ownerSignIn.state)}`, {
      redirect: "manual",
      headers: { cookie: ownerSignIn.bindCookie },
    });
    assert.equal(replayRes.headers.get("location"), "/?oauth_error=state_invalid");

    // 5. Auto-join enabled for lumen.io: matching domain joins as member, other domain refused
    await owner.put("/api/oauth/providers/google", {
      clientId: "google-client",
      enabledLogin: true,
      autoJoin: true,
      allowedDomains: ["lumen.io"],
    });
    const otherDomain = await loginFlow("google", { sub: "g-ext", email: "outsider@other.org", email_verified: true, name: "Outsider" });
    assert.equal(otherDomain.location, "/?oauth_error=invite_required");

    const autoJoined = await loginFlow("google", { sub: "g-auto-1", email: "maya@lumen.io", email_verified: true, name: "Maya" });
    assert.equal(autoJoined.location, "/chats");
    const maya = new Client(h.url);
    maya.cookie = autoJoined.sessionCookie;
    const mayaMe = await maya.get("/api/me");
    assert.equal(mayaMe.json.user.role, "member");
    assert.equal(mayaMe.json.user.hasPassword, false);
    assert.deepEqual(mayaMe.json.user.authProviders, ["google"]);

    // Passwordless account cannot log in with empty password or use PATCH /api/me password change
    assert.equal((await new Client(h.url).post("/api/login", { email: "maya@lumen.io", password: "" })).status, 401);
    const pwChange = await maya.patch("/api/me", { currentPassword: "", password: "new password 123" });
    assert.equal(pwChange.status, 400);
    assert.match(pwChange.json.error, /You sign in with Google/i);

    // Admin-made reset link gives OAuth-only account a password (wired to /api/auth/reset/:token)
    const rstLinkRes = await owner.post(`/api/users/${mayaMe.json.user.id}/reset-link`);
    assert.equal(rstLinkRes.status, 200);
    const rstTok = new URL(rstLinkRes.json.link).pathname.split("/reset/")[1];
    const rstInfo = await new Client(h.url).get(`/api/auth/reset/${rstTok}`);
    assert.equal(rstInfo.status, 200);
    assert.equal(rstInfo.json.email, "maya@lumen.io");
    const rstDone = await new Client(h.url).post(`/api/auth/reset/${rstTok}`, { password: "maya new password" });
    assert.equal(rstDone.status, 200);
    assert.equal(rstDone.json.user.hasPassword, true);
    // Reset link is single use
    assert.equal((await new Client(h.url).get(`/api/auth/reset/${rstTok}`)).status, 404);
    // Password login now works
    assert.equal((await new Client(h.url).post("/api/login", { email: "maya@lumen.io", password: "maya new password" })).status, 200);

    // 6. Invite link with Microsoft: locked email rejects mismatch, matching email joins invited chat with invited role
    const grp = (await owner.post("/api/chats", { name: "Launch" })).json.chat;
    const inv = await owner.post("/api/invites", { role: "builder", name: "Sam", email: "sam@partner.co", chats: [grp.id] });
    const invTok = new URL(inv.json.link).pathname.split("/invite/")[1];

    const mismatch = await loginFlow("microsoft", { sub: "ms-wrong", email: "wrong@partner.co", email_verified: true, name: "Wrong" }, { invite: invTok });
    assert.equal(mismatch.location, `/invite/${encodeURIComponent(invTok)}?oauth_error=email_mismatch`);
    assert.equal(mismatch.sessionCookie, "");

    const accepted = await loginFlow("microsoft", { sub: "ms-sam", email: "sam@partner.co", email_verified: true, name: "Sam" }, { invite: invTok });
    assert.equal(accepted.location, "/chats");
    const sam = new Client(h.url);
    sam.cookie = accepted.sessionCookie;
    const samMe = await sam.get("/api/me");
    assert.equal(samMe.json.user.role, "builder");
    assert.equal(samMe.json.user.hasPassword, false);
    assert.deepEqual(samMe.json.user.authProviders, ["microsoft"]);
    const samChats = await sam.get("/api/chats");
    assert.ok(samChats.json.chats.some((c: any) => c.id === grp.id), "joined invited chat");
    // Invite is now used
    assert.equal((await new Client(h.url).get(`/api/invites/accept/${invTok}`)).status, 404);
  } finally {
    await h.close();
  }
});

test("S3 unit: OAuth app catalog shape, minimum scopes, 4-8 actions each and path injection guards", () => {
  const expectedIds = [
    "gmail",
    "google_calendar",
    "google_drive",
    "google_sheets",
    "google_docs",
    "outlook_mail",
    "outlook_calendar",
    "onedrive",
    "microsoft_teams",
  ];
  assert.deepEqual(
    OAUTH_APPS.map((a) => a.id),
    expectedIds,
  );
  for (const app of OAUTH_APPS) {
    assert.equal(isOAuthAppPreset(app), true);
    assert.ok(app.provider === "google" || app.provider === "microsoft");
    assert.ok(Array.isArray(app.scopes) && app.scopes.length >= 1, `${app.id} has scopes`);
    assert.ok(Array.isArray(app.actions) && app.actions.length >= 4 && app.actions.length <= 8, `${app.id} has 4 to 8 actions`);
    assert.equal(app.actions[0].category, "read", `${app.id} is read-first`);
    assert.ok(app.actions.some((a) => a.category === "write"), `${app.id} has write actions needing approval`);
  }
  // Path traversal rejected in buildRequest
  const gmail = OAUTH_APPS.find((a) => a.id === "gmail")!;
  const getMsg = gmail.actions!.find((a) => a.tool === "gmail_get_message")!;
  assert.throws(() => getMsg.buildRequest({ id: "../other" }));
  assert.throws(() => getMsg.buildRequest({ id: "a/b" }));
  const onedrive = OAUTH_APPS.find((a) => a.id === "onedrive")!;
  const upload = onedrive.actions!.find((a) => a.tool === "onedrive_upload_text")!;
  assert.throws(() => upload.buildRequest({ path: "../../etc/passwd", content: "x" }));
});

test("S3 integration: OAuth app connect flow, refresh, single-flight, invalid_grant, reconnect, disconnect, fake API tool call, roles and zero token leaks", async () => {
  const rsa = makeTestRsa("s3-kid");
  const ACCESS_1 = "ya29.test_access_token_first_0001";
  const ACCESS_2 = "ya29.test_access_token_refreshed_0002";
  const ACCESS_3 = "ya29.test_access_token_reconnected_0003";
  const REFRESH_1 = "1//test_refresh_token_secret_0001";
  const REFRESH_2 = "1//test_refresh_token_secret_0002";
  const CLIENT_SECRET = "GOCSPX-s3-client-secret-999";

  // Fake upstream API server that verifies Authorization: Bearer <token>
  const fakeApi = await fakeServer((req) => {
    if (req.url.startsWith("/users/me/messages")) {
      return { status: 200, body: { messages: [{ id: "m1", threadId: "t1" }], authSeen: req.headers.authorization } };
    }
    if (req.url.startsWith("/users/me/profile")) {
      return { status: 200, body: { emailAddress: "team@lumen.io" } };
    }
    return { status: 200, body: { ok: true } };
  });

  let nextTokenReply: () => { status: number; body: any } = () => ({ status: 200, body: {} });
  let refreshCalls = 0;
  const revokedTokens: string[] = [];
  const usedCodes = new Set<string>();
  let lastNonce = "";

  const fakeFetch = (async (url: any, init: any) => {
    const u = String(url);
    if (u.startsWith("https://www.googleapis.com/oauth2/v3/certs")) {
      return new Response(JSON.stringify(rsa.jwks), { status: 200 });
    }
    if (u === "https://oauth2.googleapis.com/token") {
      const form = new URLSearchParams(String(init?.body ?? ""));
      const grantType = form.get("grant_type");
      if (grantType === "authorization_code") {
        const code = form.get("code") ?? "";
        if (usedCodes.has(code)) {
          return new Response(JSON.stringify({ error: "invalid_grant", error_description: "Code already used" }), { status: 400 });
        }
        usedCodes.add(code);
        const r = nextTokenReply();
        return new Response(JSON.stringify(r.body), { status: r.status });
      }
      if (grantType === "refresh_token") {
        refreshCalls++;
        // Small delay so concurrent calls overlap and test single-flight deduplication
        await new Promise((res) => setTimeout(res, 40));
        const r = nextTokenReply();
        return new Response(JSON.stringify(r.body), { status: r.status });
      }
    }
    if (u === "https://oauth2.googleapis.com/revoke") {
      const form = new URLSearchParams(String(init?.body ?? ""));
      revokedTokens.push(form.get("token") ?? "");
      return new Response("", { status: 200 });
    }
    // Route Google Gmail REST API calls to our local fakeApi server
    if (u.startsWith("https://gmail.googleapis.com/gmail/v1")) {
      const rest = u.slice("https://gmail.googleapis.com/gmail/v1".length);
      return fetch(fakeApi.url + rest, init);
    }
    return new Response("unexpected url: " + u, { status: 404 });
  }) as typeof fetch;

  const h = await startApp();
  h.app.oauthFetch = fakeFetch;
  try {
    const owner = await setupOwner(h);
    await owner.post("/api/users", { email: "builder@lumen.test", name: "Builder", role: "builder", password: "builder password" });
    await owner.post("/api/users", { email: "member@lumen.test", name: "Member", role: "member", password: "member password" });
    const builder = new Client(h.url);
    await builder.post("/api/login", { email: "builder@lumen.test", password: "builder password" });
    const member = new Client(h.url);
    await member.post("/api/login", { email: "member@lumen.test", password: "member password" });

    // Before Google provider is configured, catalog says providerConfigured: false and start returns needsSetup: true
    const cat0 = await builder.get("/api/apps/catalog");
    const gmailCat0 = cat0.json.apps.find((a: any) => a.id === "gmail");
    assert.equal(gmailCat0.auth, "oauth");
    assert.equal(gmailCat0.provider, "google");
    assert.equal(gmailCat0.providerConfigured, false);
    const startNoSetup = await builder.post("/api/connections/oauth/start", { app: "gmail" });
    assert.equal(startNoSetup.status, 400);
    assert.equal(startNoSetup.json.needsSetup, true);

    // Role check: member cannot start OAuth connection
    await owner.put("/api/oauth/providers/google", { clientId: "g-cid", clientSecret: CLIENT_SECRET, enabledLogin: false });
    assert.equal((await member.post("/api/connections/oauth/start", { app: "gmail" })).status, 403);
    // Cannot create Gmail via pasted token endpoint
    assert.equal((await builder.post("/api/connections", { preset: "gmail", secret: "nope" })).status, 400);

    // Helper to start OAuth connect as builder
    const startConnect = async (appId: string, reconnectId?: string) => {
      const res = await fetch(`${h.url}/api/connections/oauth/start`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: builder.cookie },
        body: JSON.stringify({ app: appId, ...(reconnectId ? { reconnectId } : {}) }),
      });
      assert.equal(res.status, 200);
      const setCookies = res.headers.getSetCookie?.() ?? [];
      const bindCookie = setCookies.find((x) => x.startsWith("cc_oauth_bind="))?.split(";")[0] ?? "";
      const body = (await res.json()) as { url: string };
      const authUrl = new URL(body.url);
      lastNonce = authUrl.searchParams.get("nonce") ?? "";
      return { authUrl, state: authUrl.searchParams.get("state")!, bindCookie };
    };

    // 1. Verify PKCE + access_type=offline + prompt=consent on start URL
    const s1 = await startConnect("gmail");
    assert.equal(s1.authUrl.searchParams.get("access_type"), "offline");
    assert.equal(s1.authUrl.searchParams.get("prompt"), "consent");
    assert.equal(s1.authUrl.searchParams.get("code_challenge_method"), "S256");

    // 2. Callback with wrong state rejected
    const wrongStateRes = await fetch(`${h.url}/api/oauth/google/callback?code=c-wrong&state=bad_state`, {
      redirect: "manual",
      headers: { cookie: `${builder.cookie}; ${s1.bindCookie}` },
    });
    assert.equal(wrongStateRes.headers.get("location"), "/settings/apps?oauth_error=state_invalid");

    // 3. Callback missing refresh_token rejected and no connection saved
    const sNoRt = await startConnect("gmail");
    nextTokenReply = () => ({
      status: 200,
      body: { access_token: ACCESS_1, expires_in: 3600, scope: "https://www.googleapis.com/auth/gmail.readonly" },
    });
    const noRtRes = await fetch(`${h.url}/api/oauth/google/callback?code=c-nort&state=${encodeURIComponent(sNoRt.state)}`, {
      redirect: "manual",
      headers: { cookie: sNoRt.bindCookie },
    });
    assert.equal(noRtRes.headers.get("location"), "/settings/apps?oauth_error=no_refresh_token");
    assert.equal((await builder.get("/api/connections")).json.connections.length, 0);

    // 4. Successful connect flow
    const sOk = await startConnect("gmail");
    const exp = Math.floor(Date.now() / 1000) + 600;
    nextTokenReply = () => ({
      status: 200,
      body: {
        access_token: ACCESS_1,
        refresh_token: REFRESH_1,
        expires_in: 3600,
        id_token: rsa.signJwt({
          iss: "https://accounts.google.com",
          aud: "g-cid",
          sub: "g-sub-team",
          email: "team@lumen.io",
          email_verified: true,
          nonce: lastNonce,
          exp,
        }),
        scope: "openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send",
      },
    });
    const okRes = await fetch(`${h.url}/api/oauth/google/callback?code=c-good-1&state=${encodeURIComponent(sOk.state)}`, {
      redirect: "manual",
      headers: { cookie: sOk.bindCookie },
    });
    const okLoc = okRes.headers.get("location") ?? "";
    assert.match(okLoc, /^\/settings\/apps\?connected=conn_/);

    // 5. Replay same code with a fresh state -> provider rejects replayed code
    const sReplay = await startConnect("gmail");
    const replayRes = await fetch(`${h.url}/api/oauth/google/callback?code=c-good-1&state=${encodeURIComponent(sReplay.state)}`, {
      redirect: "manual",
      headers: { cookie: sReplay.bindCookie },
    });
    assert.equal(replayRes.headers.get("location"), "/settings/apps?oauth_error=failed");

    // Inspect saved connection: closed by default (no grants), accountEmail + scopeSummary set, NO tokens in response!
    const connsRes = await builder.get("/api/connections");
    assert.equal(connsRes.json.connections.length, 1);
    const conn = connsRes.json.connections[0];
    assert.equal(conn.app, "oauth");
    assert.equal(conn.status, "ok");
    assert.equal(conn.config.accountEmail, "team@lumen.io");
    assert.deepEqual(conn.config.scopeSummary, ["Can read mail", "Can send mail"]);
    assert.deepEqual(conn.grants, [], "closed by default");
    // Cannot rename OAuth connection
    assert.equal((await builder.patch(`/api/connections/${conn.id}`, { name: "Renamed" })).status, 400);

    // 6. Agent tool call: closed by default until granted, then reaches fakeApi with right Bearer token
    const pip = await mockAgent(builder, "pip");
    const dm = (await builder.post("/api/chats", { dmAgent: pip.id })).json.chat;

    // Not granted yet -> blocked
    const m0 = (await builder.post(`/api/chats/${dm.id}/messages`, { body: '!tool gmail_list_messages {"q":"is:unread"}' })).json.message;
    const r0 = await agentReply(builder, dm.id, pip.id, m0.ts);
    assert.match(r0.body, /not available/i);

    // Grant to workspace -> read tool runs automatically with ACCESS_1
    await builder.put(`/api/connections/${conn.id}/grants`, { grants: [{ type: "workspace" }] });
    const m1 = (await builder.post(`/api/chats/${dm.id}/messages`, { body: '!tool gmail_list_messages {"q":"is:unread"}' })).json.message;
    const r1 = await agentReply(builder, dm.id, pip.id, m1.ts);
    assert.match(r1.body, /"id":"m1"/);
    assert.equal(fakeApi.calls.at(-1).headers.authorization, `Bearer ${ACCESS_1}`);

    // Write tool (gmail_send_message) defaults to Ask -> creates approval card
    const mAsk = (await builder.post(`/api/chats/${dm.id}/messages`, { body: '!tool gmail_send_message {"to":"a@b.com","subject":"Hi","body":"Hello"}' })).json.message;
    const ap = await waitFor(async () => (await builder.get("/api/approvals?state=pending")).json.approvals.find((x: any) => x.detail?.tool === "gmail_send_message"), "gmail send approval");
    await builder.post(`/api/approvals/${ap.id}/decide`, { decision: "deny", reason: "not now" });
    await agentReply(builder, dm.id, pip.id, mAsk.ts);

    // 7. Refresh: expire token within 2 minutes -> concurrent calls trigger single-flight refresh and send ACCESS_2
    const oldRow = h.app.db.prepare("SELECT secret_id FROM connections WHERE id = ?").get(conn.id) as any;
    const soonSid = h.app.gateway.putSecret(
      `connection:${conn.id}`,
      JSON.stringify({ accessToken: ACCESS_1, refreshToken: REFRESH_1, expiresAt: Date.now() + 30_000, tokenType: "Bearer" }),
    );
    h.app.db.prepare("UPDATE connections SET secret_id = ? WHERE id = ?").run(soonSid, conn.id);
    h.app.gateway.deleteSecret(oldRow.secret_id);

    nextTokenReply = () => ({ status: 200, body: { access_token: ACCESS_2, expires_in: 3600 } });
    refreshCalls = 0;
    const [tokA, tokB] = await Promise.all([h.app.gateway.getOAuthAccessToken(conn.id), h.app.gateway.getOAuthAccessToken(conn.id)]);
    assert.equal(tokA, ACCESS_2);
    assert.equal(tokB, ACCESS_2);
    assert.equal(refreshCalls, 1, "single-flight refresh deduplicated concurrent calls");

    // Next tool call uses refreshed ACCESS_2
    const m2 = (await builder.post(`/api/chats/${dm.id}/messages`, { body: '!tool gmail_list_messages {}' })).json.message;
    await agentReply(builder, dm.id, pip.id, m2.ts);
    assert.equal(fakeApi.calls.at(-1).headers.authorization, `Bearer ${ACCESS_2}`);

    // 8. invalid_grant marks connection needs_reconnect, stops using it, and tells the agent in the tool error
    const rowBeforeFail = h.app.db.prepare("SELECT secret_id FROM connections WHERE id = ?").get(conn.id) as any;
    const expSid = h.app.gateway.putSecret(
      `connection:${conn.id}`,
      JSON.stringify({ accessToken: ACCESS_2, refreshToken: REFRESH_1, expiresAt: Date.now() - 10_000, tokenType: "Bearer" }),
    );
    h.app.db.prepare("UPDATE connections SET secret_id = ? WHERE id = ?").run(expSid, conn.id);
    h.app.gateway.deleteSecret(rowBeforeFail.secret_id);

    nextTokenReply = () => ({ status: 400, body: { error: "invalid_grant", error_description: "Token revoked" } });
    const mFail = (await builder.post(`/api/chats/${dm.id}/messages`, { body: '!tool gmail_list_messages {}' })).json.message;
    const rFail = await agentReply(builder, dm.id, pip.id, mFail.ts);
    assert.match(rFail.body, /needs reconnecting/i);

    const connAfterFail = (await builder.get("/api/connections")).json.connections[0];
    assert.equal(connAfterFail.status, "needs_reconnect");

    // Subsequent call also stops using it and explains to the agent
    const callsBefore = fakeApi.calls.length;
    const mFail2 = (await builder.post(`/api/chats/${dm.id}/messages`, { body: '!tool gmail_list_messages {}' })).json.message;
    const rFail2 = await agentReply(builder, dm.id, pip.id, mFail2.ts);
    assert.match(rFail2.body, /needs reconnecting/i);
    assert.equal(fakeApi.calls.length, callsBefore, "upstream API not called once marked needs_reconnect");

    // 9. Reconnect restores status=ok while keeping grants
    const sRecon = await startConnect("gmail", conn.id);
    nextTokenReply = () => ({
      status: 200,
      body: {
        access_token: ACCESS_3,
        refresh_token: REFRESH_2,
        expires_in: 3600,
        scope: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send",
      },
    });
    const reconRes = await fetch(`${h.url}/api/oauth/google/callback?code=c-recon-1&state=${encodeURIComponent(sRecon.state)}`, {
      redirect: "manual",
      headers: { cookie: sRecon.bindCookie },
    });
    assert.match(reconRes.headers.get("location") ?? "", /reconnected=1/);
    const connRecon = (await builder.get("/api/connections")).json.connections[0];
    assert.equal(connRecon.status, "ok");
    assert.equal(connRecon.grants.length, 1, "grants preserved on reconnect");

    // 10. Assert NO token or secret appears in any API response body
    const allResponses = JSON.stringify([
      (await owner.get("/api/oauth/providers")).json,
      (await builder.get("/api/connections")).json,
      (await builder.get("/api/apps/catalog")).json,
      (await owner.get("/api/toollog")).json,
    ]);
    for (const secret of [ACCESS_1, ACCESS_2, ACCESS_3, REFRESH_1, REFRESH_2, CLIENT_SECRET]) {
      assert.ok(!allResponses.includes(secret), `secret ${secret.slice(0, 10)}... must never appear in API responses`);
    }

    // 11. Disconnect: member refused, builder revokes at provider and deletes locally
    assert.equal((await member.del(`/api/connections/${conn.id}`)).status, 403);
    const delRes = await builder.del(`/api/connections/${conn.id}`);
    assert.equal(delRes.status, 200);
    assert.deepEqual(revokedTokens, [REFRESH_2], "revoked refresh token at provider");
    assert.equal((await builder.get("/api/connections")).json.connections.length, 0);
  } finally {
    await fakeApi.close();
    await h.close();
  }
});

test("combined GET /api/auth/options returns both emailReset and OAuth providers, and sw.js bypasses /api/oauth/*", async () => {
  const h = await startApp();
  try {
    const anon = new Client(h.url);
    // Before setup: emailReset false, providers empty
    assert.deepEqual((await anon.get("/api/auth/options")).json, { emailReset: false, providers: [] });

    const owner = await setupOwner(h);
    assert.deepEqual((await anon.get("/api/auth/options")).json, { emailReset: false, providers: [] });

    // Email only
    await owner.put("/api/mail", { host: "smtp.lumen.test", port: 587, secure: false, fromName: "Lumen", fromEmail: "no@lumen.test" });
    assert.deepEqual((await anon.get("/api/auth/options")).json, { emailReset: true, providers: [] });

    // Add Google with login disabled -> still not in providers
    await owner.put("/api/oauth/providers/google", { clientId: "g-cid", clientSecret: "g-sec", enabledLogin: false, autoJoin: false, allowedDomains: [] });
    assert.deepEqual((await anon.get("/api/auth/options")).json, { emailReset: true, providers: [] });

    // Enable Google login -> both emailReset and Google reported together
    await owner.put("/api/oauth/providers/google", { clientId: "g-cid", enabledLogin: true, autoJoin: false, allowedDomains: [] });
    assert.deepEqual((await anon.get("/api/auth/options")).json, { emailReset: true, providers: ["google"] });

    // Add Microsoft login and remove email -> emailReset false, both providers reported
    await owner.put("/api/oauth/providers/microsoft", { clientId: "m-cid", clientSecret: "m-sec", tenant: "common", enabledLogin: true, autoJoin: false, allowedDomains: [] });
    await owner.del("/api/mail");
    assert.deepEqual((await anon.get("/api/auth/options")).json, { emailReset: false, providers: ["google", "microsoft"] });

    // Confirm service worker bypasses /api/oauth/* callback and login paths
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const swCode = readFileSync(join(import.meta.dirname, "..", "web/public/sw.js"), "utf8");
    const classify = new Function(`${swCode.slice(0, swCode.indexOf("const OFFLINE_HTML"))}; return classifyRequest;`)() as (
      method: string,
      pathname: string,
      mode: string,
      sameOrigin: boolean,
    ) => string;
    assert.equal(classify("GET", "/api/oauth/google/login", "navigate", true), "bypass");
    assert.equal(classify("GET", "/api/oauth/google/callback", "navigate", true), "bypass");
    assert.equal(classify("GET", "/api/oauth/microsoft/callback", "navigate", true), "bypass");
    assert.equal(classify("GET", "/reset/abc", "navigate", true), "bypass");
    assert.equal(classify("GET", "/p/xyz", "navigate", true), "bypass");
  } finally {
    await h.close();
  }
});


