// SPDX-License-Identifier: AGPL-3.0-only
// Provider-agnostic registry for OAuth-backed agent mailboxes (XOAUTH2 over IMAP/SMTP).
// Currently implements Microsoft (Outlook.com personal + Microsoft 365 work/school);
// additional providers such as Gmail can plug into OAUTH_MAILBOX_SPECS without changing mailbox logic.
import { MS_CONSUMERS_TID, type OAuthProviderId, type VerifiedIdToken } from "../oauth.ts";
import type { MailProviderId } from "./mailAdvice.ts";

export type OAuthMailboxAuthKind = "oauth_microsoft";
export type MailboxAuthKind = "password" | OAuthMailboxAuthKind;

export interface OAuthMailboxEndpoints {
  imapHost: string;
  imapPort: number;
  imapSecure: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  accountKind: "personal" | "work";
}

export interface OAuthMailboxSpec {
  authKind: OAuthMailboxAuthKind;
  mailProviderId: MailProviderId;
  oauthProviderId: OAuthProviderId;
  displayName: string;
  /** Full scope list sent during the authorization code request. */
  scopes: readonly string[];
  /** Resource scopes sent on token refresh (offline_access is ensured automatically). */
  refreshScopes: readonly string[];
  /** Delegated mailbox permissions required in the provider's app registration. */
  requiredPermissions: readonly string[];
  /** Check whether a non-empty provider scope response grants the required mailbox permissions. */
  hasRequiredScopes: (grantedScopes: string[]) => boolean;
  /** Fixed, pinned IMAP/SMTP server settings for the verified account. Never taken from user input. */
  resolveEndpoints: (claims: VerifiedIdToken) => OAuthMailboxEndpoints;
}

export const OUTLOOK_IMAP_HOST = "outlook.office365.com";
export const OUTLOOK_IMAP_PORT = 993;
export const OUTLOOK_PERSONAL_SMTP_HOST = "smtp-mail.outlook.com";
export const OUTLOOK_WORK_SMTP_HOST = "smtp.office365.com";
export const OUTLOOK_SMTP_PORT = 587;

export const OUTLOOK_IMAP_SCOPE = "https://outlook.office.com/IMAP.AccessAsUser.All";
export const OUTLOOK_SMTP_SCOPE = "https://outlook.office.com/SMTP.Send";
export const OUTLOOK_MAILBOX_PERMISSIONS = [OUTLOOK_IMAP_SCOPE, OUTLOOK_SMTP_SCOPE] as const;
export const OUTLOOK_MAILBOX_SCOPES = ["openid", "email", "offline_access", OUTLOOK_IMAP_SCOPE, OUTLOOK_SMTP_SCOPE] as const;
export const OUTLOOK_REFRESH_SCOPES = ["offline_access", OUTLOOK_IMAP_SCOPE, OUTLOOK_SMTP_SCOPE] as const;

function matchesMicrosoftScope(granted: string[], shortName: string, fullUri: string): boolean {
  const shortLow = shortName.toLowerCase();
  const fullLow = fullUri.toLowerCase();
  return granted.some((raw) => {
    const s = raw.trim().toLowerCase();
    return s === fullLow || s === shortLow || s.endsWith("/" + shortLow);
  });
}

export const OAUTH_MAILBOX_SPECS: readonly OAuthMailboxSpec[] = [
  {
    authKind: "oauth_microsoft",
    mailProviderId: "outlook",
    oauthProviderId: "microsoft",
    displayName: "Microsoft",
    scopes: OUTLOOK_MAILBOX_SCOPES,
    refreshScopes: OUTLOOK_REFRESH_SCOPES,
    requiredPermissions: OUTLOOK_MAILBOX_PERMISSIONS,
    hasRequiredScopes(grantedScopes: string[]): boolean {
      if (!grantedScopes.length) return true;
      return (
        matchesMicrosoftScope(grantedScopes, "IMAP.AccessAsUser.All", OUTLOOK_IMAP_SCOPE) &&
        matchesMicrosoftScope(grantedScopes, "SMTP.Send", OUTLOOK_SMTP_SCOPE)
      );
    },
    resolveEndpoints(claims: VerifiedIdToken): OAuthMailboxEndpoints {
      const isPersonal = claims.tenantId?.toLowerCase() === MS_CONSUMERS_TID;
      return {
        imapHost: OUTLOOK_IMAP_HOST,
        imapPort: OUTLOOK_IMAP_PORT,
        imapSecure: true,
        smtpHost: isPersonal ? OUTLOOK_PERSONAL_SMTP_HOST : OUTLOOK_WORK_SMTP_HOST,
        smtpPort: OUTLOOK_SMTP_PORT,
        smtpSecure: false,
        accountKind: isPersonal ? "personal" : "work",
      };
    },
  },
];

export function isOAuthMailboxAuthKind(raw: unknown): raw is OAuthMailboxAuthKind {
  return typeof raw === "string" && OAUTH_MAILBOX_SPECS.some((s) => s.authKind === raw);
}

export function normalizeMailboxAuthKind(raw: unknown): MailboxAuthKind {
  return isOAuthMailboxAuthKind(raw) ? raw : "password";
}

export function getOAuthMailboxSpecByAuthKind(kind: unknown): OAuthMailboxSpec | undefined {
  return OAUTH_MAILBOX_SPECS.find((s) => s.authKind === kind);
}

export function getOAuthMailboxSpecByOAuthProvider(provider: OAuthProviderId): OAuthMailboxSpec | undefined {
  return OAUTH_MAILBOX_SPECS.find((s) => s.oauthProviderId === provider);
}

export function getOAuthMailboxSpecByMailProvider(provider: MailProviderId): OAuthMailboxSpec | undefined {
  return OAUTH_MAILBOX_SPECS.find((s) => s.mailProviderId === provider);
}

export function parseScopeList(rawScope: string): string[] {
  return String(rawScope ?? "")
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}
