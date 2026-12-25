// SPDX-License-Identifier: AGPL-3.0-only
// Outgoing SMTP email: database settings (with Vault-encrypted password) first,
// falling back to CIRCLECHAT_SMTP_URL and CIRCLECHAT_MAIL_FROM.
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import nodemailer from "nodemailer";
import type { DB } from "./db.ts";
import { getSetting, json, now } from "./db.ts";
import type { Vault } from "./crypto.ts";
import { resolvePinnedHost } from "./watch.ts";

export interface MailSettingsPublic {
  configured: boolean;
  source: "settings" | "env" | "none";
  host: string;
  port: number;
  secure: boolean;
  username: string;
  hasPassword: boolean;
  fromName: string;
  fromEmail: string;
  updatedAt: number | null;
}

interface ResolvedMailConfig {
  source: "settings" | "env";
  host: string;
  port: number;
  secure: boolean;
  username: string;
  password: string;
  hasPassword: boolean;
  fromName: string;
  fromEmail: string;
  updatedAt: number | null;
}

export interface SentMail {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  attachments?: { filename: string; path: string; cid: string; contentDisposition: "inline" }[];
}

export interface MailTransportTarget {
  /** IP address (pinned in hosted mode) or hostname passed to nodemailer. */
  host: string;
  /** Original hostname for TLS SNI / certificate check (omitted for IP literals). */
  servername?: string;
  port: number;
  secure: boolean;
  tls?: { servername?: string };
}

export type TestMailTransport = (msg: SentMail, target: MailTransportTarget) => void | Promise<void>;
export type MailHostResolver = (host: string) => Promise<string[]>;

const MAIL_TIMEOUT_MS = 15_000;
const EMAIL_RE = /^[^@\s<>,"]+@[^@\s<>,"]+$/;

let testTransport: TestMailTransport | null = null;
let testResolver: MailHostResolver | null = null;

/** Test seam: capture outgoing messages without touching the network. */
export function setMailTransportForTests(fn: TestMailTransport | null): void {
  testTransport = fn;
}

/** Test seam: override DNS lookups for hosted-mode SSRF and pinning checks. */
export function setMailResolverForTests(fn: MailHostResolver | null): void {
  testResolver = fn;
}

function isHostedDb(db: DB): boolean {
  const h = json<{ consoleUrl?: string; instanceId?: string; secretId?: string }>(getSetting(db, "hosting") ?? "", {});
  return !!(h.consoleUrl && h.instanceId && h.secretId);
}

export function isValidEmail(s: string): boolean {
  return typeof s === "string" && s.length > 0 && s.length <= 254 && !/[\r\n]/.test(s) && EMAIL_RE.test(s);
}

function parseFromHeader(raw: string): { fromName: string; fromEmail: string } | null {
  const clean = raw.replace(/[\r\n]/g, "").trim();
  if (!clean) return null;
  const angled = /^(.+?)\s*<([^<>]+)>$/.exec(clean);
  if (angled) {
    const email = angled[2].trim().toLowerCase();
    if (!isValidEmail(email)) return null;
    const name = angled[1].trim().replace(/^["']|["']$/g, "").trim().slice(0, 100);
    return { fromName: name, fromEmail: email };
  }
  const email = clean.toLowerCase();
  if (!isValidEmail(email)) return null;
  return { fromName: "", fromEmail: email };
}

function parseSmtpEnv(): ResolvedMailConfig | null {
  const rawUrl = (process.env.CIRCLECHAT_SMTP_URL ?? "").trim();
  if (!rawUrl) return null;
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  if (u.protocol !== "smtp:" && u.protocol !== "smtps:") return null;
  const host = u.hostname.trim();
  if (!host || host.length > 255) return null;
  const secure = u.protocol === "smtps:";
  const port = u.port ? Number(u.port) : secure ? 465 : 587;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const username = decodeURIComponent(u.username || "").slice(0, 255);
  const password = decodeURIComponent(u.password || "").slice(0, 500);
  const parsedFrom = parseFromHeader(process.env.CIRCLECHAT_MAIL_FROM ?? "");
  const fromEmail = parsedFrom?.fromEmail ?? (isValidEmail(username) ? username.toLowerCase() : "");
  const fromName = parsedFrom?.fromName ?? "";
  if (!fromEmail) return null;
  return {
    source: "env",
    host,
    port,
    secure,
    username,
    password,
    hasPassword: !!password,
    fromName,
    fromEmail,
    updatedAt: null,
  };
}

function resolveMailConfig(db: DB, vault: Vault): ResolvedMailConfig | null {
  const row = db.prepare("SELECT * FROM mail_settings WHERE id = 1").get() as any;
  if (row && row.host && row.from_email) {
    let password = "";
    if (row.password_enc) {
      try {
        password = vault.open(JSON.parse(row.password_enc));
      } catch {
        password = "";
      }
    }
    return {
      source: "settings",
      host: String(row.host),
      port: Number(row.port) || 587,
      secure: !!row.secure,
      username: String(row.username ?? ""),
      password,
      hasPassword: !!row.password_enc,
      fromName: String(row.from_name ?? ""),
      fromEmail: String(row.from_email),
      updatedAt: row.updated_at ? Number(row.updated_at) : null,
    };
  }
  return parseSmtpEnv();
}

export function mailConfigured(db: DB, vault: Vault): boolean {
  return !!resolveMailConfig(db, vault);
}

export function getMailSettings(db: DB, vault: Vault): MailSettingsPublic {
  const cfg = resolveMailConfig(db, vault);
  if (!cfg) {
    return {
      configured: false,
      source: "none",
      host: "",
      port: 587,
      secure: false,
      username: "",
      hasPassword: false,
      fromName: "",
      fromEmail: "",
      updatedAt: null,
    };
  }
  return {
    configured: true,
    source: cfg.source,
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    username: cfg.username,
    hasPassword: cfg.hasPassword,
    fromName: cfg.fromName,
    fromEmail: cfg.fromEmail,
    updatedAt: cfg.updatedAt,
  };
}

export async function saveMailSettings(
  db: DB,
  vault: Vault,
  input: {
    host?: unknown;
    port?: unknown;
    secure?: unknown;
    username?: unknown;
    password?: unknown;
    fromName?: unknown;
    fromEmail?: unknown;
  },
  updatedBy: string,
): Promise<MailSettingsPublic> {
  const host = typeof input.host === "string" ? input.host.trim() : "";
  if (!host) throw new Error("mail server host is required");
  if (host.length > 255 || /[\s\r\n\x00-\x1f]/.test(host)) throw new Error("mail server host is not valid");

  if (isHostedDb(db)) {
    await resolvePinnedHost(host, {
      allowPrivate: false,
      requireResolved: false,
      resolveHost: testResolver ?? undefined,
      invalidError: "mail server host is not valid",
      privateError: "Private, loopback and link-local mail servers are not allowed on hosted workspaces",
      dnsPrivateError: "That mail host resolves to a private or loopback address, which is not allowed on hosted workspaces",
    });
  }

  const rawPort = input.port === undefined || input.port === "" || input.port === null ? 587 : Number(input.port);
  if (!Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) throw new Error("port must be a number between 1 and 65535");

  const secure = input.secure === undefined ? rawPort === 465 : !!input.secure;

  const username = typeof input.username === "string" ? input.username.trim().slice(0, 255) : "";
  if (/[\r\n\x00-\x1f]/.test(username)) throw new Error("username is not valid");

  const fromName = typeof input.fromName === "string" ? input.fromName.replace(/[\r\n\x00-\x1f]/g, "").trim().slice(0, 100) : "";
  const fromEmail = typeof input.fromEmail === "string" ? input.fromEmail.trim().toLowerCase() : "";
  if (!isValidEmail(fromEmail)) throw new Error("from address doesn't look right");

  const existing = db.prepare("SELECT password_enc FROM mail_settings WHERE id = 1").get() as { password_enc: string } | undefined;
  let passwordEnc = existing?.password_enc ?? "";
  if (input.password !== undefined) {
    if (typeof input.password !== "string") throw new Error("password must be text");
    if (input.password.length > 500) throw new Error("password is too long");
    passwordEnc = input.password ? JSON.stringify(vault.seal(input.password)) : "";
  }

  db.prepare(
    `INSERT INTO mail_settings(id, host, port, secure, username, password_enc, from_name, from_email, updated_by, updated_at)
     VALUES(1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       host = excluded.host,
       port = excluded.port,
       secure = excluded.secure,
       username = excluded.username,
       password_enc = excluded.password_enc,
       from_name = excluded.from_name,
       from_email = excluded.from_email,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
  ).run(host, rawPort, secure ? 1 : 0, username, passwordEnc, fromName, fromEmail, updatedBy, now());

  return getMailSettings(db, vault);
}

export function deleteMailSettings(db: DB): void {
  db.prepare("DELETE FROM mail_settings WHERE id = 1").run();
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch);
}

/** The logo travels inside the email, so a reader's mail app never calls our servers. */
const LOGO_CID = "circlechat-logo";
const LOGO_FILE = join(dirname(fileURLToPath(import.meta.url)), "assets", "email-logo.png");

/**
 * Build a short HTML email (and matching plain-text body) with all values escaped.
 * Same look as the CircleChat Cloud emails: logo, one soft grey box, footer. The
 * workspace sends these from its own address, so the footer names the workspace
 * and not our company. Tables and inline styles, because mail apps ignore most CSS.
 */
export function renderEmail(opts: {
  heading: string;
  body: string;
  ctaLabel?: string;
  ctaUrl?: string;
  footer?: string;
  /** Who sends it and why it came, last line of the email. */
  why?: string;
}): { text: string; html: string } {
  const safeUrl = opts.ctaUrl && /^https?:\/\//i.test(opts.ctaUrl) ? opts.ctaUrl : "";
  const heading = opts.heading.trim();
  const body = opts.body.trim();
  const footer = (opts.footer ?? "").trim();
  const why = (opts.why ?? "").trim();

  const textParts = [heading, "", body];
  if (safeUrl) {
    textParts.push("", opts.ctaLabel ? `${opts.ctaLabel}: ${safeUrl}` : safeUrl);
  }
  if (footer) textParts.push("", footer);
  if (why) textParts.push("", why);

  const font = "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;text-align:left;";
  const table = `<table role="presentation" cellpadding="0" cellspacing="0" border="0"`;
  const small = (html: string) => `<p style="margin:0 0 12px;font-size:14px;line-height:1.6;color:#5B5E6D">${html}</p>`;
  const button = safeUrl
    ? `${table} style="margin:26px 0 0"><tr><td align="center" bgcolor="#17181F" style="background-color:#17181F;border-radius:27px">` +
      `<a href="${escapeHtml(safeUrl)}" style="display:inline-block;padding:15px 30px;font-size:16px;line-height:24px;font-weight:600;color:#FFFFFF;text-decoration:none;border-radius:27px;${font}">${escapeHtml(opts.ctaLabel || "Open link")}</a></td></tr></table>`
    : "";
  const notes =
    (footer ? small(escapeHtml(footer)) : "") +
    (safeUrl ? small(`Button not working? Copy this link into your browser:<br><span style="word-break:break-all">${escapeHtml(safeUrl)}</span>`) : "") +
    (why ? `<p style="margin:18px 0 0;font-size:12.5px;line-height:1.8;color:#5B5E6D">${escapeHtml(why)}</p>` : "");

  const html =
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light only"><title>${escapeHtml(heading)}</title>` +
    `<style>:root{color-scheme:light only}@media (max-width:520px){.page{padding:28px 12px 36px !important}.box{padding:30px 24px 32px !important;border-radius:28px !important}.side{padding-left:24px !important;padding-right:24px !important}.h{font-size:24px !important}}</style></head>` +
    `<body style="margin:0;padding:0;background-color:#FFFFFF">` +
    `${table} width="100%" bgcolor="#FFFFFF" style="background-color:#FFFFFF"><tr><td align="center" class="page" style="padding:44px 20px 52px">` +
    `${table} width="540" style="max-width:540px;width:100%">` +
    `<tr><td class="side" style="padding:0 40px 22px">${table}><tr><td><img src="cid:${LOGO_CID}" width="38" height="38" alt="" style="display:block;border:0"></td>` +
    `<td style="padding:0 10px;font-size:18px;font-weight:700;letter-spacing:-0.2px;color:#17181F;${font}">CircleChat</td></tr></table></td></tr>` +
    `<tr><td class="box" bgcolor="#F4F5F8" style="background-color:#F4F5F8;border-radius:36px;padding:40px 40px 42px;${font}">` +
    `<h1 class="h" style="margin:0 0 14px;font-size:28px;line-height:1.22;font-weight:700;letter-spacing:-0.4px;color:#17181F">${escapeHtml(heading)}</h1>` +
    `<p style="margin:0;font-size:16px;line-height:1.6;color:#17181F">${escapeHtml(body)}</p>${button}</td></tr>` +
    (notes ? `<tr><td class="side" style="padding:28px 40px 0;${font}">${notes}</td></tr>` : "") +
    `</table></td></tr></table></body></html>`;

  return { text: textParts.join("\n"), html };
}

function shortenMailError(err: unknown, password?: string): string {
  const raw =
    (err && typeof err === "object" && "response" in err && typeof (err as any).response === "string" && (err as any).response) ||
    (err instanceof Error ? err.message : String(err ?? "mail error"));
  let cleaned = raw.replace(/\s+/g, " ").trim();
  if (password) cleaned = cleaned.split(password).join("[redacted]");
  if (!cleaned) cleaned = "Could not send email";
  return cleaned.length > 180 ? cleaned.slice(0, 177).trimEnd() + "..." : cleaned;
}

function formatFrom(fromName: string, fromEmail: string): string {
  if (!fromName) return fromEmail;
  const safeName = fromName.replace(/["\\\r\n]/g, "").trim();
  return safeName ? `"${safeName}" <${fromEmail}>` : fromEmail;
}

export async function sendMail(
  db: DB,
  vault: Vault,
  msg: { to: string; subject: string; text: string; html: string },
): Promise<void> {
  const cfg = resolveMailConfig(db, vault);
  if (!cfg) throw new Error("Email is not configured");
  const to = String(msg.to ?? "").trim();
  if (!isValidEmail(to)) throw new Error("Recipient email doesn't look right");
  const subject = String(msg.subject ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 200);
  if (!subject) throw new Error("Subject is required");

  const payload: SentMail = {
    from: formatFrom(cfg.fromName, cfg.fromEmail),
    to,
    subject,
    text: String(msg.text ?? ""),
    html: String(msg.html ?? ""),
  };
  if (payload.html.includes(`cid:${LOGO_CID}`)) {
    payload.attachments = [{ filename: "circlechat.png", path: LOGO_FILE, cid: LOGO_CID, contentDisposition: "inline" }];
  }

  const hosted = isHostedDb(db);
  let target: MailTransportTarget;
  if (hosted) {
    const pinned = await resolvePinnedHost(cfg.host, {
      allowPrivate: false,
      requireResolved: true,
      resolveHost: testResolver ?? undefined,
      invalidError: "Mail server host is not valid",
      privateError: "Private, loopback and link-local mail servers are not allowed on hosted workspaces",
      dnsPrivateError: "That mail host resolves to a private or loopback address, which is not allowed on hosted workspaces",
    });
    target = {
      host: pinned.connectHost,
      servername: pinned.servername,
      port: cfg.port,
      secure: cfg.secure,
      tls: pinned.servername ? { servername: pinned.servername } : undefined,
    };
  } else {
    const cleanHost = cfg.host.replace(/^\[|\]$/g, "");
    const servername = isIP(cleanHost) ? undefined : cleanHost;
    target = {
      host: cfg.host,
      servername,
      port: cfg.port,
      secure: cfg.secure,
      tls: servername ? { servername } : undefined,
    };
  }

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Mail server timed out after 15 seconds")), MAIL_TIMEOUT_MS);
    timer.unref();
  });

  if (testTransport) {
    try {
      const work = Promise.resolve().then(() => testTransport!(payload, target));
      void work.catch(() => {});
      await Promise.race([work, timeout]);
      return;
    } catch (e) {
      throw new Error(shortenMailError(e, cfg.password));
    } finally {
      clearTimeout(timer);
    }
  }

  const transport = nodemailer.createTransport({
    host: target.host,
    servername: target.servername,
    port: target.port,
    secure: target.secure,
    tls: target.tls,
    auth: cfg.username || cfg.password ? { user: cfg.username, pass: cfg.password } : undefined,
    connectionTimeout: MAIL_TIMEOUT_MS,
    greetingTimeout: MAIL_TIMEOUT_MS,
    socketTimeout: MAIL_TIMEOUT_MS,
  });

  try {
    const work = transport.sendMail(payload);
    void work.catch(() => {});
    await Promise.race([work, timeout]);
  } catch (e) {
    throw new Error(shortenMailError(e, cfg.password));
  } finally {
    clearTimeout(timer);
    try {
      transport.close();
    } catch {}
  }
}
