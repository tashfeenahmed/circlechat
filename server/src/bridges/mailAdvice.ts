// SPDX-License-Identifier: AGPL-3.0-only
// Plain-language error advice for agent mailbox connection tests and status cards.

export type MailProviderId = "gmail" | "outlook" | "fastmail" | "icloud" | "yahoo" | "other";

export const MAIL_PROVIDER_IDS: readonly MailProviderId[] = ["gmail", "outlook", "fastmail", "icloud", "yahoo", "other"];

export type MailErrorCode =
  | "oauth_reauth"
  | "app_password"
  | "imap_disabled"
  | "two_step_missing"
  | "admin_blocked"
  | "host_unreachable"
  | "tls_error"
  | "private_network"
  | "folder_missing"
  | "unknown";

export interface MailErrorAdvice {
  code: MailErrorCode;
  summary: string;
  fix: string;
}

export function normalizeProviderId(raw: unknown): MailProviderId | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim().toLowerCase();
  return (MAIL_PROVIDER_IDS as readonly string[]).includes(s) ? (s as MailProviderId) : undefined;
}

export function inferMailProvider(host?: string, address?: string): MailProviderId {
  const h = String(host ?? "").trim().toLowerCase();
  if (h.includes("gmail.com") || h.includes("googlemail.com")) return "gmail";
  if (h.includes("office365.com") || h.includes("outlook.") || h.includes("hotmail.") || h.includes("live.com")) return "outlook";
  if (h.includes("fastmail.")) return "fastmail";
  if (h.includes("mail.me.com") || h.includes("icloud.com")) return "icloud";
  if (h.includes("yahoo.")) return "yahoo";

  const domain = String(address ?? "").trim().toLowerCase().split("@")[1] ?? "";
  if (domain === "gmail.com" || domain === "googlemail.com") return "gmail";
  if (["outlook.com", "hotmail.com", "live.com", "msn.com"].includes(domain)) return "outlook";
  if (domain === "fastmail.com" || domain === "fastmail.fm") return "fastmail";
  if (["icloud.com", "me.com", "mac.com"].includes(domain)) return "icloud";
  if (domain.startsWith("yahoo.") || domain === "ymail.com") return "yahoo";

  return "other";
}

export function mapMailboxErrorToAdvice(
  rawError: string,
  opts: { provider?: MailProviderId; host?: string; address?: string; channel?: "imap" | "smtp" } = {},
): MailErrorAdvice {
  const msg = String(rawError ?? "").trim();
  const low = msg.toLowerCase();
  const provider = opts.provider ?? inferMailProvider(opts.host, opts.address);
  const channel = opts.channel ?? "imap";

  if (/invalid_grant|sign in with microsoft again|authorization expired or was revoked/.test(low)) {
    return {
      code: "oauth_reauth",
      summary: "Needs attention: sign in again.",
      fix: "Microsoft access expired or was revoked. Click Sign in again to reconnect this mailbox.",
    };
  }

  if (/private, loopback|private or loopback|link-local|private network mail servers are not allowed/.test(low)) {
    const hosted = /hosted/.test(low);
    return {
      code: "private_network",
      summary: "This mail server is on a private network.",
      fix: hosted
        ? "Hosted workspaces can only connect to public mail servers."
        : "Open Server details and tick 'This server is on my private network' if you host this server yourself.",
    };
  }

  if (
    /smtpclientauthentication is disabled|5\.7\.139|disabled for tenant|basic auth|blocked by your administrator|admin has disabled|organization policy|imap is disabled by|less secure app/.test(
      low,
    )
  ) {
    if (provider === "outlook") {
      return {
        code: "admin_blocked",
        summary: "Your work or school account is blocking mail access for other apps.",
        fix: "Some companies block mail access for other apps. Ask your Microsoft 365 admin to allow IMAP and SMTP for this mailbox.",
      };
    }
    if (provider === "gmail") {
      return {
        code: "admin_blocked",
        summary: "Your Google Workspace admin is blocking app passwords or IMAP.",
        fix: "Ask your Google Workspace admin to allow 2-Step Verification, app passwords and IMAP access for this account.",
      };
    }
    return {
      code: "admin_blocked",
      summary: "Your email administrator is blocking this connection.",
      fix: "Ask your email administrator to turn on IMAP and SMTP sign-in for this mailbox.",
    };
  }

  if (/imap access is disabled|not enabled for imap|imap is disabled|enable imap|imap access not enabled|imap disabled/.test(low)) {
    if (provider === "gmail") {
      return {
        code: "imap_disabled",
        summary: "IMAP is turned off on this Gmail account.",
        fix: "Open Gmail settings, go to Forwarding and POP/IMAP, turn on IMAP, and save changes.",
      };
    }
    if (provider === "outlook") {
      return {
        code: "imap_disabled",
        summary: "IMAP is turned off on this Outlook account.",
        fix: "Open Outlook web settings, go to Mail, Sync email, and turn on IMAP access.",
      };
    }
    if (provider === "yahoo") {
      return {
        code: "imap_disabled",
        summary: "IMAP is turned off on this Yahoo account.",
        fix: "Open Yahoo Mail settings and make sure IMAP access is enabled.",
      };
    }
    return {
      code: "imap_disabled",
      summary: "IMAP access is turned off for this mailbox.",
      fix: "Sign in to your email provider settings and turn on IMAP access.",
    };
  }

  if (
    /webloginrequired|invalidsecondfactor|application-specific password|app-specific password|2-step verification|two-step|two-factor|must use an app password|requires an app password/.test(
      low,
    )
  ) {
    if (provider === "gmail") {
      return {
        code: "two_step_missing",
        summary: "Google needs 2-Step Verification and an app password.",
        fix: "Turn on 2-Step Verification in your Google Account, create a 16-character app password, and paste it here instead of your normal password.",
      };
    }
    if (provider === "icloud") {
      return {
        code: "two_step_missing",
        summary: "iCloud needs an app-specific password.",
        fix: "Sign in at account.apple.com, open Sign-In and Security, create an App-Specific Password, and paste it here.",
      };
    }
    if (provider === "outlook") {
      return {
        code: "two_step_missing",
        summary: "Microsoft needs two-step verification and an app password.",
        fix: "Turn on two-step verification in Microsoft security settings, create an app password, and paste it here.",
      };
    }
    if (provider === "yahoo") {
      return {
        code: "two_step_missing",
        summary: "Yahoo needs a generated app password.",
        fix: "Open Yahoo Account security, generate an app password for CircleChat, and paste it here.",
      };
    }
    if (provider === "fastmail") {
      return {
        code: "two_step_missing",
        summary: "Fastmail needs a dedicated app password.",
        fix: "Open Fastmail Settings, Privacy and Security, App passwords, and create a new app password with Mail access.",
      };
    }
    return {
      code: "two_step_missing",
      summary: "Your email provider needs an app password.",
      fix: "Turn on two-step verification with your provider, generate an app password, and enter it instead of your regular password.",
    };
  }

  if (
    /authentication failed|authenticationfailed|invalid credentials|invalid login|username and password not accepted|bad credentials|auth fail|login failed|eauth|\b535\b|\b530\b|\b534\b|password is required/.test(
      low,
    )
  ) {
    if (provider === "gmail") {
      return {
        code: "app_password",
        summary: "Google did not accept that email or app password.",
        fix: "Make sure you created an app password (not your regular Google password), paste all 16 characters, and check the email address.",
      };
    }
    if (provider === "outlook") {
      return {
        code: "app_password",
        summary: "Microsoft did not accept that sign-in.",
        fix: "Microsoft no longer accepts passwords for most Outlook accounts. Sign in with Microsoft instead. Work accounts may also need a Microsoft 365 admin to allow IMAP and SMTP.",
      };
    }
    if (provider === "fastmail") {
      return {
        code: "app_password",
        summary: "Fastmail did not accept that email or app password.",
        fix: "Check your Fastmail address and make sure the app password has Mail (IMAP and SMTP) access.",
      };
    }
    if (provider === "icloud") {
      return {
        code: "app_password",
        summary: "iCloud did not accept that email or app-specific password.",
        fix: "Use your Apple Account email address and an App-Specific Password from account.apple.com.",
      };
    }
    if (provider === "yahoo") {
      return {
        code: "app_password",
        summary: "Yahoo did not accept that email or app password.",
        fix: "Create a fresh app password in Yahoo Account security and check your full Yahoo email address.",
      };
    }
    return {
      code: "app_password",
      summary: "The mail server did not accept that email or password.",
      fix: "Check your email address, username and password. If your provider uses two-step sign-in, use an app password.",
    };
  }

  if (/no such mailbox|mailbox does not exist|doesn't exist|nonexistent|unknown folder/.test(low)) {
    return {
      code: "folder_missing",
      summary: "That mail folder could not be found.",
      fix: "Open Server details and set Folder to INBOX.",
    };
  }

  if (/self_signed|cert_has_expired|certificate|wrong version number|eproto|starttls|altnames|\bssl\b|\btls\b/.test(low)) {
    return {
      code: "tls_error",
      summary: "Could not start a secure connection to the mail server.",
      fix: "Check the port and TLS setting under Server details (usually 993 with TLS for IMAP, and 465 with TLS or 587 without TLS for SMTP).",
    };
  }

  if (/enotfound|econnrefused|etimedout|ehostunreach|econnreset|timed out|timeout|getaddrinfo|socket hang up|could not resolve|dns/.test(low)) {
    return {
      code: "host_unreachable",
      summary: channel === "smtp" ? "Could not reach the outgoing mail server." : "Could not reach the incoming mail server.",
      fix:
        provider === "other"
          ? "Check the server host and port under Server details, and make sure the mail server is online."
          : "Check your internet connection and the server settings, then try again.",
    };
  }

  return {
    code: "unknown",
    summary: channel === "smtp" ? "Could not connect to send mail." : "Could not connect to receive mail.",
    fix: "Check your email address, app password and server details, then test again.",
  };
}
