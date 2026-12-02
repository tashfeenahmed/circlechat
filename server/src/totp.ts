// SPDX-License-Identifier: AGPL-3.0-only
// RFC 6238 TOTP generator and otpauth:// / Base32 parser using node:crypto only.
import { createHmac } from "node:crypto";

export type TotpAlgo = "SHA1" | "SHA256" | "SHA512";

export interface ParsedTotp {
  secret: string; // canonical uppercase unpadded base32
  digits: 6 | 8;
  period: number;
  algo: TotpAlgo;
}

const B32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const B32_MAP = new Map<string, number>([...B32_ALPHABET].map((ch, i) => [ch, i]));

/** Decode RFC 4648 Base32 (ignores whitespace and hyphens, case-insensitive). Throws on invalid chars. */
export function base32Decode(raw: string): Buffer {
  const clean = String(raw ?? "")
    .replace(/[\s-]+/g, "")
    .toUpperCase()
    .replace(/=+$/, "");
  if (!clean) throw new Error("2FA secret is empty");
  const bytes: number[] = [];
  let bits = 0;
  let val = 0;
  for (const ch of clean) {
    const idx = B32_MAP.get(ch);
    if (idx === undefined) throw new Error("2FA secret must be valid Base32 (A-Z and 2-7)");
    val = (val << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((val >>> bits) & 0xff);
    }
  }
  if (!bytes.length) throw new Error("2FA secret is too short");
  return Buffer.from(bytes);
}

/** Parse either an otpauth://totp/... URI or a raw Base32 secret. */
export function parseTotpInput(raw: string): ParsedTotp {
  const input = String(raw ?? "").trim();
  if (!input) throw new Error("2FA secret is required");

  let secretRaw = input;
  let digits: 6 | 8 = 6;
  let period = 30;
  let algo: TotpAlgo = "SHA1";

  if (input.toLowerCase().startsWith("otpauth://")) {
    let u: URL;
    try {
      u = new URL(input);
    } catch {
      throw new Error("Invalid otpauth link");
    }
    const kind = (u.hostname || u.pathname.replace(/^\/+/, "").split("/")[0]).toLowerCase();
    if (kind !== "totp") throw new Error("Only time-based (totp) otpauth links are supported");
    secretRaw = u.searchParams.get("secret") ?? "";
    if (!secretRaw) throw new Error("otpauth link is missing the secret parameter");

    const d = u.searchParams.get("digits");
    if (d !== null) {
      const dn = Number(d);
      if (dn !== 6 && dn !== 8) throw new Error("2FA digits must be 6 or 8");
      digits = dn;
    }
    const p = u.searchParams.get("period");
    if (p !== null) {
      const pn = Number(p);
      if (!Number.isInteger(pn) || pn < 15 || pn > 120) throw new Error("2FA period must be between 15 and 120 seconds");
      period = pn;
    }
    const a = u.searchParams.get("algorithm");
    if (a !== null) {
      const au = a.toUpperCase().replace(/^HMAC-?/, "");
      if (au !== "SHA1" && au !== "SHA256" && au !== "SHA512") throw new Error("2FA algorithm must be SHA1, SHA256 or SHA512");
      algo = au;
    }
  }

  const decoded = base32Decode(secretRaw);
  if (decoded.length < 8) throw new Error("2FA secret is too short (need at least 13 Base32 characters)");
  if (decoded.length > 128) throw new Error("2FA secret is too long");

  const canonical = secretRaw
    .replace(/[\s-]+/g, "")
    .toUpperCase()
    .replace(/=+$/, "");
  return { secret: canonical, digits, period, algo };
}

/** Generate a TOTP code per RFC 6238. `key` may be a raw Buffer (for RFC vectors) or a Base32 string. */
export function generateTotp(opts: {
  key: Buffer | string;
  digits?: number;
  period?: number;
  algo?: TotpAlgo;
  timeMs?: number;
}): string {
  const keyBuf = Buffer.isBuffer(opts.key) ? opts.key : base32Decode(opts.key);
  const digits = opts.digits === 8 ? 8 : 6;
  const period = opts.period && opts.period > 0 ? opts.period : 30;
  const algo: TotpAlgo = opts.algo === "SHA256" || opts.algo === "SHA512" ? opts.algo : "SHA1";
  const timeSec = Math.floor((opts.timeMs ?? Date.now()) / 1000);
  const counter = BigInt(Math.floor(timeSec / period));

  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(counter, 0);

  const hashName = algo === "SHA256" ? "sha256" : algo === "SHA512" ? "sha512" : "sha1";
  const mac = createHmac(hashName, keyBuf).update(msg).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const bin =
    ((mac[offset] & 0x7f) << 24) |
    ((mac[offset + 1] & 0xff) << 16) |
    ((mac[offset + 2] & 0xff) << 8) |
    (mac[offset + 3] & 0xff);
  const mod = 10 ** digits;
  return String(bin % mod).padStart(digits, "0");
}
