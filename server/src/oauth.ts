// SPDX-License-Identifier: AGPL-3.0-only
// Zero-dependency OAuth 2.0 + OIDC client (PKCE S256, JWKS RS256 verification, token refresh).
// Provider endpoints are fixed constants and are never taken from user input.
import { createHash, createPublicKey, randomBytes, verify as cryptoVerify, type KeyObject } from "node:crypto";
import type { DB } from "./db.ts";
import { json, now } from "./db.ts";
import { safeEqual, type Vault } from "./crypto.ts";

export type OAuthProviderId = "google" | "microsoft";
export const OAUTH_PROVIDERS: readonly OAuthProviderId[] = ["google", "microsoft"];

export const OAUTH_STATE_TTL_MS = 10 * 60_000;

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const TENANT_NAMED = new Set(["common", "organizations", "consumers"]);
export const MS_CONSUMERS_TID = "9188040d-6c67-4c5b-b112-36a304b66dad";
const EMAIL_RE = /^[^@\s]+@[^@\s]+$/;

export function isOAuthProvider(v: string): v is OAuthProviderId {
  return v === "google" || v === "microsoft";
}

export function providerDisplayName(p: OAuthProviderId): string {
  return p === "google" ? "Google" : "Microsoft";
}

export function normalizeMicrosoftTenant(raw: unknown): string {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return "common";
  if (TENANT_NAMED.has(s) || GUID_RE.test(s) || DOMAIN_RE.test(s)) return s;
  throw new Error("Microsoft tenant must be 'common', 'organizations', 'consumers', a tenant ID or a domain");
}

export function parseAllowedDomains(raw: unknown): string[] {
  const items = Array.isArray(raw) ? raw.map(String) : typeof raw === "string" ? raw.split(/[\s,]+/) : [];
  const out: string[] = [];
  for (const item of items) {
    const d = item.trim().toLowerCase().replace(/^@/, "");
    if (!d) continue;
    if (!DOMAIN_RE.test(d)) throw new Error(`Invalid email domain "${d}"`);
    if (!out.includes(d)) out.push(d);
    if (out.length > 50) throw new Error("At most 50 allowed email domains");
  }
  return out;
}

export interface ProviderEndpoints {
  authUrl: string;
  tokenUrl: string;
  jwksUrl: string;
  revokeUrl: string;
}

export function providerEndpoints(provider: OAuthProviderId, tenant = "common"): ProviderEndpoints {
  if (provider === "google") {
    return {
      authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      jwksUrl: "https://www.googleapis.com/oauth2/v3/certs",
      revokeUrl: "https://oauth2.googleapis.com/revoke",
    };
  }
  const t = normalizeMicrosoftTenant(tenant);
  return {
    authUrl: `https://login.microsoftonline.com/${t}/oauth2/v2.0/authorize`,
    tokenUrl: `https://login.microsoftonline.com/${t}/oauth2/v2.0/token`,
    jwksUrl: `https://login.microsoftonline.com/${t}/discovery/v2.0/keys`,
    revokeUrl: "",
  };
}

// ---------------------------------------------------------------- PKCE

export function generateCodeVerifier(): string {
  return randomBytes(32).toString("base64url");
}

export function codeChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export function buildAuthorizationUrl(opts: {
  provider: OAuthProviderId;
  clientId: string;
  tenant?: string;
  redirectUri: string;
  scopes: string[];
  state: string;
  verifier: string;
  nonce?: string;
  offline?: boolean;
}): string {
  const ep = providerEndpoints(opts.provider, opts.tenant);
  const scopes = [...opts.scopes];
  if (opts.provider === "microsoft" && opts.offline && !scopes.includes("offline_access")) {
    scopes.push("offline_access");
  }
  const params = new URLSearchParams({
    client_id: opts.clientId,
    redirect_uri: opts.redirectUri,
    response_type: "code",
    scope: scopes.join(" "),
    state: opts.state,
    code_challenge: codeChallenge(opts.verifier),
    code_challenge_method: "S256",
  });
  if (opts.nonce) params.set("nonce", opts.nonce);
  if (opts.provider === "google") {
    if (opts.offline) {
      params.set("access_type", "offline");
      params.set("prompt", "consent");
    } else {
      params.set("prompt", "select_account");
    }
  } else {
    params.set("response_mode", "query");
    params.set("prompt", opts.offline ? "consent" : "select_account");
  }
  return `${ep.authUrl}?${params.toString()}`;
}

// ---------------------------------------------------------------- token exchange & refresh

export interface TokenResponse {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  idToken: string;
  scope: string;
  tokenType: string;
}

export class OAuthInvalidGrantError extends Error {
  code = "invalid_grant";
  constructor(message = "Authorization expired or was revoked") {
    super(message);
    this.name = "OAuthInvalidGrantError";
  }
}

export class OAuthTokenError extends Error {
  oauthError: string;
  constructor(oauthError: string, message: string) {
    super(message);
    this.name = "OAuthTokenError";
    this.oauthError = oauthError;
  }
}

async function postTokenEndpoint(
  tokenUrl: string,
  form: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<TokenResponse> {
  const res = await fetchImpl(tokenUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form).toString(),
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let j: any = null;
  try {
    j = text ? JSON.parse(text) : null;
  } catch {
    j = null;
  }
  if (!res.ok || j?.error) {
    const errCode = typeof j?.error === "string" ? j.error : `http_${res.status}`;
    const desc = typeof j?.error_description === "string" ? j.error_description : `Token request failed (${res.status})`;
    if (errCode === "invalid_grant") throw new OAuthInvalidGrantError(desc);
    throw new OAuthTokenError(errCode, desc);
  }
  if (!j || typeof j.access_token !== "string" || !j.access_token) {
    throw new OAuthTokenError("invalid_response", "Provider did not return an access token");
  }
  return {
    accessToken: j.access_token,
    refreshToken: typeof j.refresh_token === "string" ? j.refresh_token : "",
    expiresIn: Math.max(60, Math.round(Number(j.expires_in) || 3600)),
    idToken: typeof j.id_token === "string" ? j.id_token : "",
    scope: typeof j.scope === "string" ? j.scope : "",
    tokenType: typeof j.token_type === "string" ? j.token_type : "Bearer",
  };
}

export async function exchangeAuthorizationCode(
  opts: {
    provider: OAuthProviderId;
    clientId: string;
    clientSecret: string;
    tenant?: string;
    code: string;
    redirectUri: string;
    verifier: string;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<TokenResponse> {
  const ep = providerEndpoints(opts.provider, opts.tenant);
  return postTokenEndpoint(
    ep.tokenUrl,
    {
      grant_type: "authorization_code",
      code: opts.code,
      redirect_uri: opts.redirectUri,
      client_id: opts.clientId,
      client_secret: opts.clientSecret,
      code_verifier: opts.verifier,
    },
    fetchImpl,
  );
}

export async function refreshAccessToken(
  opts: {
    provider: OAuthProviderId;
    clientId: string;
    clientSecret: string;
    tenant?: string;
    refreshToken: string;
    scopes?: string[];
  },
  fetchImpl: typeof fetch = fetch,
): Promise<TokenResponse> {
  const ep = providerEndpoints(opts.provider, opts.tenant);
  const form: Record<string, string> = {
    grant_type: "refresh_token",
    refresh_token: opts.refreshToken,
    client_id: opts.clientId,
    client_secret: opts.clientSecret,
  };
  if (opts.provider === "microsoft" && opts.scopes?.length) {
    const sc = opts.scopes.includes("offline_access") ? opts.scopes : [...opts.scopes, "offline_access"];
    form.scope = sc.join(" ");
  }
  return postTokenEndpoint(ep.tokenUrl, form, fetchImpl);
}

export async function revokeProviderToken(
  opts: { provider: OAuthProviderId; token: string },
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (!opts.token) return;
  const ep = providerEndpoints(opts.provider);
  if (!ep.revokeUrl) return;
  try {
    await fetchImpl(ep.revokeUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: opts.token }).toString(),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    // Best-effort revocation; local deletion always proceeds.
  }
}

// ---------------------------------------------------------------- JWKS cache & ID token verification

interface JwkEntry {
  kid: string;
  key: KeyObject;
}

interface JwksBucket {
  keys: JwkEntry[];
  fetchedAt: number;
  expiresAt: number;
}

export class JwksCache {
  private buckets = new Map<string, JwksBucket>();
  private ttlMs: number;

  constructor(ttlMs = 3600_000) {
    this.ttlMs = ttlMs;
  }

  clear(): void {
    this.buckets.clear();
  }

  async getKeys(jwksUrl: string, fetchImpl: typeof fetch, forceRefresh = false): Promise<JwkEntry[]> {
    const t = now();
    const existing = this.buckets.get(jwksUrl);
    if (existing && !forceRefresh && existing.expiresAt > t) return existing.keys;
    if (existing && forceRefresh && t - existing.fetchedAt < 10_000) return existing.keys;
    const res = await fetchImpl(jwksUrl, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`Could not fetch signing keys (${res.status})`);
    const body = (await res.json()) as { keys?: any[] };
    if (!body || !Array.isArray(body.keys)) throw new Error("Invalid JWKS response");
    const keys: JwkEntry[] = [];
    for (const jwk of body.keys.slice(0, 32)) {
      if (!jwk || jwk.kty !== "RSA" || !jwk.n || !jwk.e) continue;
      if (jwk.use && jwk.use !== "sig") continue;
      try {
        keys.push({
          kid: typeof jwk.kid === "string" ? jwk.kid : "",
          key: createPublicKey({ key: jwk, format: "jwk" }),
        });
      } catch {
        // skip malformed key
      }
    }
    this.buckets.set(jwksUrl, { keys, fetchedAt: t, expiresAt: t + this.ttlMs });
    return keys;
  }
}

export interface VerifiedIdToken {
  subject: string;
  email: string;
  emailVerified: boolean;
  name: string;
  tenantId?: string;
}

function decodeJwtPart(seg: string): any {
  if (!/^[A-Za-z0-9_-]+$/.test(seg)) throw new Error("Malformed ID token");
  return JSON.parse(Buffer.from(seg, "base64url").toString("utf8"));
}

function issuerMatches(provider: OAuthProviderId, tenant: string, iss: unknown, tid: unknown): boolean {
  if (typeof iss !== "string" || !iss) return false;
  if (provider === "google") {
    return iss === "https://accounts.google.com" || iss === "accounts.google.com";
  }
  const t = normalizeMicrosoftTenant(tenant);
  const tidStr = typeof tid === "string" ? tid.toLowerCase() : "";
  if (!GUID_RE.test(tidStr)) return false;
  if (GUID_RE.test(t) && tidStr !== t) return false;
  if (t === "consumers" && tidStr !== MS_CONSUMERS_TID) return false;
  if (t === "organizations" && tidStr === MS_CONSUMERS_TID) return false;
  return iss.toLowerCase() === `https://login.microsoftonline.com/${tidStr}/v2.0`;
}

export async function verifyIdToken(
  opts: {
    idToken: string;
    provider: OAuthProviderId;
    clientId: string;
    tenant?: string;
    expectedNonce?: string;
    jwksCache: JwksCache;
    clockNowMs?: number;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<VerifiedIdToken> {
  const parts = String(opts.idToken || "").split(".");
  if (parts.length !== 3) throw new Error("Malformed ID token");
  const [headerB64, payloadB64, sigB64] = parts;
  if (!/^[A-Za-z0-9_-]+$/.test(sigB64)) throw new Error("Malformed ID token signature");

  const header = decodeJwtPart(headerB64);
  const payload = decodeJwtPart(payloadB64);
  if (header?.alg !== "RS256") throw new Error("Unsupported ID token algorithm");

  const ep = providerEndpoints(opts.provider, opts.tenant);
  const kid = typeof header.kid === "string" ? header.kid : "";
  let keys = await opts.jwksCache.getKeys(ep.jwksUrl, fetchImpl, false);
  let candidates = kid ? keys.filter((k) => k.kid === kid) : keys;
  if (!candidates.length) {
    keys = await opts.jwksCache.getKeys(ep.jwksUrl, fetchImpl, true);
    candidates = kid ? keys.filter((k) => k.kid === kid) : keys;
  }
  if (!candidates.length) throw new Error("No matching signing key for ID token");

  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, "utf8");
  const signature = Buffer.from(sigB64, "base64url");
  const sigValid = candidates.some((k) => {
    try {
      return cryptoVerify("RSA-SHA256", signingInput, k.key, signature);
    } catch {
      return false;
    }
  });
  if (!sigValid) throw new Error("Invalid ID token signature");

  if (!issuerMatches(opts.provider, opts.tenant ?? "common", payload.iss, payload.tid)) {
    throw new Error("ID token issuer mismatch");
  }

  const audOk =
    payload.aud === opts.clientId ||
    (Array.isArray(payload.aud) && payload.aud.includes(opts.clientId) && (payload.aud.length === 1 || payload.azp === opts.clientId));
  if (!audOk) throw new Error("ID token audience mismatch");

  const t = opts.clockNowMs ?? now();
  const skewMs = 60_000;
  if (typeof payload.exp !== "number" || payload.exp * 1000 <= t - skewMs) {
    throw new Error("ID token has expired");
  }
  if (payload.nbf !== undefined && (typeof payload.nbf !== "number" || payload.nbf * 1000 > t + skewMs)) {
    throw new Error("ID token is not valid yet");
  }

  if (opts.expectedNonce) {
    if (typeof payload.nonce !== "string" || !safeEqual(payload.nonce, opts.expectedNonce)) {
      throw new Error("ID token nonce mismatch");
    }
  }

  const subject = typeof payload.sub === "string" ? payload.sub.trim() : "";
  if (!subject || subject.length > 255) throw new Error("ID token missing subject");

  const rawEmail =
    typeof payload.email === "string"
      ? payload.email
      : opts.provider === "microsoft" && typeof payload.preferred_username === "string"
        ? payload.preferred_username
        : "";
  const email = rawEmail.trim().toLowerCase();
  const validEmail = EMAIL_RE.test(email) ? email : "";

  let emailVerified = false;
  if (opts.provider === "google") {
    emailVerified = payload.email_verified === true && !!validEmail;
  } else {
    // Microsoft: accept explicit email_verified === true, or Entra xms_edov === true when email_verified is not false.
    emailVerified =
      payload.email_verified !== false &&
      (payload.email_verified === true || payload.xms_edov === true) &&
      !!validEmail;
  }

  const name = typeof payload.name === "string" ? payload.name.trim().slice(0, 60) : "";
  const tenantId = typeof payload.tid === "string" && payload.tid.trim() ? payload.tid.trim().toLowerCase() : undefined;
  return tenantId ? { subject, email: validEmail, emailVerified, name, tenantId } : { subject, email: validEmail, emailVerified, name };
}

// ---------------------------------------------------------------- DB helpers for oauth_providers

export interface StoredOAuthProvider {
  id: OAuthProviderId;
  clientId: string;
  hasSecret: boolean;
  tenant: string;
  enabledLogin: boolean;
  allowedDomains: string[];
  autoJoin: boolean;
  createdBy: string;
  updatedAt: number;
}

export interface DecryptedOAuthProvider extends StoredOAuthProvider {
  clientSecret: string;
}

export function getOAuthProvider(db: DB, provider: OAuthProviderId): StoredOAuthProvider | undefined {
  const r = db.prepare("SELECT * FROM oauth_providers WHERE id = ?").get(provider) as any;
  if (!r) return undefined;
  return {
    id: r.id as OAuthProviderId,
    clientId: r.client_id,
    hasSecret: !!r.client_secret_enc,
    tenant: r.id === "microsoft" ? r.tenant || "common" : "",
    enabledLogin: !!r.enabled_login,
    allowedDomains: json<string[]>(r.allowed_domains, []),
    autoJoin: !!r.auto_join,
    createdBy: r.created_by,
    updatedAt: r.updated_at,
  };
}

export function getDecryptedOAuthProvider(db: DB, vault: Vault, provider: OAuthProviderId): DecryptedOAuthProvider | undefined {
  const r = db.prepare("SELECT * FROM oauth_providers WHERE id = ?").get(provider) as any;
  if (!r || !r.client_id || !r.client_secret_enc) return undefined;
  const box = json<{ iv: string; tag: string; data: string } | null>(r.client_secret_enc, null);
  if (!box?.iv || !box?.tag || !box?.data) return undefined;
  const clientSecret = vault.open(box);
  return {
    id: r.id as OAuthProviderId,
    clientId: r.client_id,
    clientSecret,
    hasSecret: true,
    tenant: r.id === "microsoft" ? r.tenant || "common" : "",
    enabledLogin: !!r.enabled_login,
    allowedDomains: json<string[]>(r.allowed_domains, []),
    autoJoin: !!r.auto_join,
    createdBy: r.created_by,
    updatedAt: r.updated_at,
  };
}

export function listOAuthProviders(db: DB, origin: string): Array<StoredOAuthProvider & { configured: boolean; redirectUrl: string }> {
  return OAUTH_PROVIDERS.map((pid) => {
    const p = getOAuthProvider(db, pid);
    const base: StoredOAuthProvider = p ?? {
      id: pid,
      clientId: "",
      hasSecret: false,
      tenant: pid === "microsoft" ? "common" : "",
      enabledLogin: false,
      allowedDomains: [],
      autoJoin: false,
      createdBy: "",
      updatedAt: 0,
    };
    return {
      ...base,
      configured: !!(base.clientId && base.hasSecret),
      redirectUrl: `${origin}/api/oauth/${pid}/callback`,
    };
  });
}

export function upsertOAuthProvider(
  db: DB,
  vault: Vault,
  input: {
    id: OAuthProviderId;
    clientId: string;
    clientSecret?: string;
    tenant?: string;
    enabledLogin?: boolean;
    allowedDomains?: unknown;
    autoJoin?: boolean;
    updatedBy: string;
  },
): StoredOAuthProvider {
  const existing = db.prepare("SELECT * FROM oauth_providers WHERE id = ?").get(input.id) as any;
  const clientId = String(input.clientId ?? "").trim();
  if (!clientId || clientId.length > 256 || /\s/.test(clientId)) {
    throw new Error("Client ID is required and must not contain spaces");
  }
  let secretEnc = existing?.client_secret_enc ?? "";
  if (typeof input.clientSecret === "string" && input.clientSecret.trim()) {
    const rawSecret = input.clientSecret.trim();
    if (rawSecret.length > 512) throw new Error("Client secret is too long");
    secretEnc = JSON.stringify(vault.seal(rawSecret));
  }
  if (!secretEnc) throw new Error("Client secret is required");
  const tenant = input.id === "microsoft" ? normalizeMicrosoftTenant(input.tenant ?? existing?.tenant ?? "common") : "";
  const enabledLogin = input.enabledLogin !== undefined ? (input.enabledLogin ? 1 : 0) : (existing?.enabled_login ?? 0);
  const allowedDomains = input.allowedDomains !== undefined ? parseAllowedDomains(input.allowedDomains) : json<string[]>(existing?.allowed_domains, []);
  const autoJoin = input.autoJoin !== undefined ? (input.autoJoin ? 1 : 0) : (existing?.auto_join ?? 0);
  if (autoJoin && allowedDomains.length === 0) {
    throw new Error("Add at least one allowed email domain when automatic joining is on");
  }
  const ts = now();
  db.prepare(
    `INSERT INTO oauth_providers(id, client_id, client_secret_enc, tenant, enabled_login, allowed_domains, auto_join, created_by, updated_at)
     VALUES(?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET
       client_id = excluded.client_id,
       client_secret_enc = excluded.client_secret_enc,
       tenant = excluded.tenant,
       enabled_login = excluded.enabled_login,
       allowed_domains = excluded.allowed_domains,
       auto_join = excluded.auto_join,
       updated_at = excluded.updated_at`,
  ).run(input.id, clientId, secretEnc, tenant, enabledLogin, JSON.stringify(allowedDomains), autoJoin, existing?.created_by || input.updatedBy, ts);
  return getOAuthProvider(db, input.id)!;
}

export function deleteOAuthProvider(db: DB, provider: OAuthProviderId): void {
  db.prepare("DELETE FROM oauth_providers WHERE id = ?").run(provider);
}
