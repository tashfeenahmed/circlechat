// SPDX-License-Identifier: AGPL-3.0-only
// Website logins and 2FA secrets stored in the encrypted vault.
// Values are write-only via the API; agents never see passwords or TOTP secrets.
import type { DB } from "./db.ts";
import { hasLeft, json, now, userName } from "./db.ts";
import { id, type Vault } from "./crypto.ts";
import { isBlockedHost, normalizeHost } from "./browser/ipfilter.ts";
import { parseTotpInput, type TotpAlgo } from "./totp.ts";

export const MAX_LOGINS = 200;

export interface LoginSummary {
  id: string;
  name: string;
  host: string;
  username: string;
  hasTotp: boolean;
  notes: string;
  agents: string[];
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
  lastUsedBy: string;
  /** Who saved it, when that person has left: no agent can use it until somebody saves the password again. */
  leftBy?: string;
}

export interface DecryptedLogin {
  id: string;
  name: string;
  host: string;
  username: string;
  password: string;
  hasTotp: boolean;
  totp?: { secret: string; digits: 6 | 8; period: number; algo: TotpAlgo };
}

/** Normalize a website host or URL into a validated public hostname. */
export function normalizeLoginHost(raw: string): string {
  const s = String(raw ?? "").trim();
  if (!s || s.length > 500) throw new Error("website address is required");
  let host = s;
  if (s.includes("://")) {
    let u: URL;
    try {
      u = new URL(s);
    } catch {
      throw new Error("enter a valid website address, for example dashboard.stripe.com");
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("website address must be an http or https host");
    host = u.hostname;
  } else {
    host = s.split("/")[0].split(":")[0];
  }
  host = normalizeHost(host);
  if (!host || !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host)) {
    throw new Error("enter a valid website host, for example dashboard.stripe.com");
  }
  if (isBlockedHost(host)) {
    throw new Error("website address must be a public host name");
  }
  return host;
}

function toSummary(r: any): LoginSummary {
  return {
    id: r.id,
    name: r.name,
    host: r.host,
    username: r.username,
    hasTotp: !!r.totp_secret_enc,
    notes: r.notes ?? "",
    agents: json<string[]>(r.agents, []),
    createdBy: r.created_by ?? "",
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastUsedAt: r.last_used_at ?? null,
    lastUsedBy: r.last_used_by ?? "",
  };
}

export class LoginVault {
  private db: DB;
  private vault: Vault;

  constructor(db: DB, vault: Vault) {
    this.db = db;
    this.vault = vault;
  }

  private seal(plain: string): string {
    return JSON.stringify(this.vault.seal(plain));
  }

  private open(enc: string): string {
    const box = json<{ iv: string; tag: string; data: string } | null>(enc, null);
    if (!box?.iv || !box?.tag || !box?.data) throw new Error("corrupt vault entry");
    return this.vault.open(box);
  }

  list(): LoginSummary[] {
    return (this.db.prepare("SELECT * FROM logins ORDER BY name COLLATE NOCASE, created_at").all() as any[]).map((r) => this.summary(r));
  }

  listForAgent(agentId: string): LoginSummary[] {
    return this.list().filter((l) => l.agents.includes(agentId) && !l.leftBy);
  }

  get(loginId: string): LoginSummary | undefined {
    const r = this.db.prepare("SELECT * FROM logins WHERE id = ?").get(loginId) as any;
    return r ? this.summary(r) : undefined;
  }
  private summary(r: any): LoginSummary {
    return { ...toSummary(r), ...(hasLeft(this.db, r.created_by) ? { leftBy: userName(this.db, r.created_by) || "Someone" } : {}) };
  }

  private sanitizeAgents(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const v of raw) {
      const aid = String(v ?? "").trim();
      if (!aid || seen.has(aid)) continue;
      if (this.db.prepare("SELECT 1 FROM agents WHERE id = ? AND archived = 0").get(aid)) {
        seen.add(aid);
        out.push(aid);
      }
    }
    return out;
  }

  create(
    input: { name: string; host: string; username: string; password: string; totpSecret?: string; notes?: string; agents?: string[] },
    userId: string,
  ): LoginSummary {
    const count = (this.db.prepare("SELECT COUNT(*) AS n FROM logins").get() as any).n;
    if (count >= MAX_LOGINS) throw new Error(`Too many saved logins (limit: ${MAX_LOGINS})`);

    const name = String(input.name ?? "").trim().slice(0, 80);
    if (!name) throw new Error("name is required");
    const host = normalizeLoginHost(input.host);
    const username = String(input.username ?? "").trim().slice(0, 200);
    if (!username) throw new Error("username is required");
    const password = String(input.password ?? "");
    if (!password || password.length > 1000) throw new Error("password is required");

    let totpEnc = "";
    let totpDigits: 6 | 8 = 6;
    let totpPeriod = 30;
    let totpAlgo: TotpAlgo = "SHA1";
    const rawTotp = String(input.totpSecret ?? "").trim();
    if (rawTotp) {
      const parsed = parseTotpInput(rawTotp);
      totpEnc = this.seal(parsed.secret);
      totpDigits = parsed.digits;
      totpPeriod = parsed.period;
      totpAlgo = parsed.algo;
    }

    const notes = String(input.notes ?? "").trim().slice(0, 500);
    const agents = this.sanitizeAgents(input.agents);
    const lid = id("lgn_");
    const t = now();
    this.db
      .prepare(
        `INSERT INTO logins(id, name, host, username, password_enc, totp_secret_enc, totp_digits, totp_period, totp_algo, notes, agents, created_by, created_at, updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(lid, name, host, username, this.seal(password), totpEnc, totpDigits, totpPeriod, totpAlgo, notes, JSON.stringify(agents), userId, t, t);
    return this.get(lid)!;
  }

  update(
    loginId: string,
    patch: { name?: string; host?: string; username?: string; password?: string; totpSecret?: string; clearTotp?: boolean; notes?: string; agents?: string[] },
    userId = "",
  ): LoginSummary {
    const r = this.db.prepare("SELECT * FROM logins WHERE id = ?").get(loginId) as any;
    if (!r) throw new Error("login not found");

    const name = patch.name !== undefined ? String(patch.name).trim().slice(0, 80) : r.name;
    if (!name) throw new Error("name is required");
    const host = patch.host !== undefined ? normalizeLoginHost(patch.host) : r.host;
    const username = patch.username !== undefined ? String(patch.username).trim().slice(0, 200) : r.username;
    if (!username) throw new Error("username is required");

    let passwordEnc = r.password_enc;
    let createdBy = r.created_by;
    if (typeof patch.password === "string" && patch.password.length > 0) {
      if (patch.password.length > 1000) throw new Error("password is too long");
      passwordEnc = this.seal(patch.password);
      // a new password from somebody who works here: the login is theirs now
      if (userId && hasLeft(this.db, createdBy)) createdBy = userId;
    }

    let totpEnc = r.totp_secret_enc;
    let totpDigits = r.totp_digits;
    let totpPeriod = r.totp_period;
    let totpAlgo = r.totp_algo;
    if (patch.clearTotp) {
      totpEnc = "";
      totpDigits = 6;
      totpPeriod = 30;
      totpAlgo = "SHA1";
    } else if (typeof patch.totpSecret === "string" && patch.totpSecret.trim().length > 0) {
      const parsed = parseTotpInput(patch.totpSecret.trim());
      totpEnc = this.seal(parsed.secret);
      totpDigits = parsed.digits;
      totpPeriod = parsed.period;
      totpAlgo = parsed.algo;
    }

    const notes = patch.notes !== undefined ? String(patch.notes).trim().slice(0, 500) : r.notes;
    const agents = patch.agents !== undefined ? this.sanitizeAgents(patch.agents) : json<string[]>(r.agents, []);

    this.db
      .prepare(
        `UPDATE logins
            SET name = ?, host = ?, username = ?, password_enc = ?, totp_secret_enc = ?, totp_digits = ?, totp_period = ?, totp_algo = ?, notes = ?, agents = ?, created_by = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(name, host, username, passwordEnc, totpEnc, totpDigits, totpPeriod, totpAlgo, notes, JSON.stringify(agents), createdBy, now(), loginId);
    return this.get(loginId)!;
  }

  remove(loginId: string): boolean {
    const r = this.db.prepare("SELECT id FROM logins WHERE id = ?").get(loginId);
    if (!r) return false;
    this.db.prepare("DELETE FROM policies WHERE resource_type = 'login' AND resource_id = ?").run(loginId);
    this.db.prepare("DELETE FROM logins WHERE id = ?").run(loginId);
    return true;
  }

  /** Decrypt credentials strictly for an agent explicitly permitted to use this login. */
  openForAgent(loginId: string, agentId: string): DecryptedLogin {
    const r = this.db.prepare("SELECT * FROM logins WHERE id = ?").get(loginId) as any;
    if (!r) throw new Error("No such saved login");
    const allowed = json<string[]>(r.agents, []);
    if (!allowed.includes(agentId)) throw new Error("You are not allowed to use that login");
    if (hasLeft(this.db, r.created_by)) throw new Error("The person who saved this login has left, so it can't be used. Ask a builder or an admin to save the password again in Settings, Website logins.");
    const password = this.open(r.password_enc);
    const hasTotp = !!r.totp_secret_enc;
    const totp = hasTotp
      ? {
          secret: this.open(r.totp_secret_enc),
          digits: (r.totp_digits === 8 ? 8 : 6) as 6 | 8,
          period: Number(r.totp_period) || 30,
          algo: (r.totp_algo === "SHA256" || r.totp_algo === "SHA512" ? r.totp_algo : "SHA1") as TotpAlgo,
        }
      : undefined;
    return { id: r.id, name: r.name, host: r.host, username: r.username, password, hasTotp, totp };
  }

  markUsed(loginId: string, agentId: string): void {
    this.db.prepare("UPDATE logins SET last_used_at = ?, last_used_by = ? WHERE id = ?").run(now(), agentId, loginId);
  }
}
