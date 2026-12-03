// SPDX-License-Identifier: AGPL-3.0-only
// Email provider presets, setup guide steps and links for the agent mailbox wizard.
// Keep wording and external URLs here so they are easy to review and update.
import type { MailProviderId, OAuthProviderId } from "../api.ts";

export const OUTLOOK_MAILBOX_PERMISSIONS = [
  "https://outlook.office.com/IMAP.AccessAsUser.All",
  "https://outlook.office.com/SMTP.Send",
] as const;

export type GuideSceneId =
  | "gmail-twosv"
  | "gmail-create"
  | "gmail-copy"
  | "outlook-admin"
  | "outlook-signin"
  | "fastmail-menu"
  | "fastmail-create"
  | "fastmail-copy"
  | "icloud-security"
  | "icloud-create"
  | "icloud-copy"
  | "yahoo-security"
  | "yahoo-create"
  | "yahoo-copy"
  | "other-imap"
  | "other-hosts"
  | "other-pass";

export interface MailGuideStep {
  number: number;
  text: string;
  linkLabel?: string;
  linkUrl?: string;
  pageUrl: string;
  scene: GuideSceneId;
  /** Shown only when the workspace OAuth provider is not set up yet. */
  onlyWhenProviderUnconfigured?: boolean;
  /** Optional list of permissions to display with copy buttons. */
  permissions?: readonly string[];
}

export interface MailProvider {
  id: MailProviderId;
  name: string;
  shortName: string;
  subtitle: string;
  logo?: string;
  authMode: "password" | "oauth";
  oauthProvider?: OAuthProviderId;
  /** Brand rules: Fastmail does not allow product screenshots inside third-party apps; Outlook uses OAuth illustrations only. */
  screenshotsAllowed: boolean;
  checked: string;
  imapHost: string;
  imapPort: number;
  imapSecure: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  stripSpaces: boolean;
  emailPlaceholder: string;
  passwordLabel: string;
  passwordPlaceholder: string;
  guideTitle: string;
  note?: string;
  steps: MailGuideStep[];
}

export const MAIL_PROVIDERS_CHECKED = "2026-12-02";

export const MAIL_PROVIDERS: MailProvider[] = [
  {
    id: "gmail",
    name: "Gmail / Google Workspace",
    shortName: "Gmail",
    subtitle: "Personal Gmail or Google Workspace",
    logo: "/apps/gmail.svg",
    authMode: "password",
    screenshotsAllowed: true,
    checked: MAIL_PROVIDERS_CHECKED,
    imapHost: "imap.gmail.com",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.gmail.com",
    smtpPort: 465,
    smtpSecure: true,
    stripSpaces: true,
    emailPlaceholder: "you@gmail.com",
    passwordLabel: "App password",
    passwordPlaceholder: "16-character app password",
    guideTitle: "Get an app password from Google",
    steps: [
      {
        number: 1,
        text: 'Open "Security & sign-in" in your Google Account and make sure "2-Step Verification" is on.',
        linkLabel: "Open 2-Step Verification",
        linkUrl: "https://myaccount.google.com/signinoptions/twosv",
        pageUrl: "myaccount.google.com/signinoptions/twosv",
        scene: "gmail-twosv",
      },
      {
        number: 2,
        text: 'Open "App passwords", type a name (for example CircleChat), and press "Create". The name in the picture is only an example.',
        linkLabel: "Open App passwords",
        linkUrl: "https://myaccount.google.com/apppasswords",
        pageUrl: "myaccount.google.com/apppasswords",
        scene: "gmail-create",
      },
      {
        number: 3,
        text: 'Copy the 16-character password from "Generated app password", then press "Done".',
        pageUrl: "myaccount.google.com/apppasswords",
        scene: "gmail-copy",
      },
    ],
  },
  {
    id: "outlook",
    name: "Outlook / Microsoft 365",
    shortName: "Outlook",
    subtitle: "Outlook.com, Hotmail or Microsoft 365",
    logo: "/apps/outlook_mail.svg",
    authMode: "oauth",
    oauthProvider: "microsoft",
    screenshotsAllowed: false,
    checked: MAIL_PROVIDERS_CHECKED,
    imapHost: "outlook.office365.com",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.office365.com",
    smtpPort: 587,
    smtpSecure: false,
    stripSpaces: false,
    emailPlaceholder: "you@outlook.com",
    passwordLabel: "Password",
    passwordPlaceholder: "",
    guideTitle: "Sign in with Microsoft",
    note: "Some companies block mail access for other apps. If sign-in is refused, ask your Microsoft 365 admin to allow IMAP and SMTP for this mailbox.",
    steps: [
      {
        number: 1,
        text: "An admin adds a Microsoft app once",
        pageUrl: "entra.microsoft.com",
        scene: "outlook-admin",
        onlyWhenProviderUnconfigured: true,
        permissions: OUTLOOK_MAILBOX_PERMISSIONS,
      },
      {
        number: 2,
        text: "Sign in with Microsoft and approve access to mail",
        pageUrl: "login.microsoftonline.com",
        scene: "outlook-signin",
      },
    ],
  },
  {
    id: "fastmail",
    name: "Fastmail",
    shortName: "Fastmail",
    subtitle: "Fastmail personal or team mail",
    authMode: "password",
    screenshotsAllowed: false,
    checked: MAIL_PROVIDERS_CHECKED,
    imapHost: "imap.fastmail.com",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.fastmail.com",
    smtpPort: 465,
    smtpSecure: true,
    stripSpaces: true,
    emailPlaceholder: "you@fastmail.com",
    passwordLabel: "App password",
    passwordPlaceholder: "16-character app password",
    guideTitle: "Get an app password from Fastmail",
    steps: [
      {
        number: 1,
        text: "Open Settings, then Privacy & Security, then App passwords.",
        linkLabel: "Open Fastmail settings",
        linkUrl: "https://app.fastmail.com/settings/security/apps",
        pageUrl: "app.fastmail.com/settings/security/apps",
        scene: "fastmail-menu",
      },
      {
        number: 2,
        text: "Click New app password, name it CircleChat, and allow Mail (IMAP and SMTP).",
        pageUrl: "app.fastmail.com/settings/security/apps",
        scene: "fastmail-create",
      },
      {
        number: 3,
        text: "Copy the 16-character password shown on screen.",
        pageUrl: "app.fastmail.com/settings/security/apps",
        scene: "fastmail-copy",
      },
    ],
  },
  {
    id: "icloud",
    name: "iCloud Mail",
    shortName: "iCloud",
    subtitle: "Apple iCloud email",
    logo: "/apps/icloud.svg",
    authMode: "password",
    screenshotsAllowed: true,
    checked: MAIL_PROVIDERS_CHECKED,
    imapHost: "imap.mail.me.com",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.mail.me.com",
    smtpPort: 587,
    smtpSecure: false,
    stripSpaces: true,
    emailPlaceholder: "you@icloud.com",
    passwordLabel: "App-specific password",
    passwordPlaceholder: "xxxx-xxxx-xxxx-xxxx",
    guideTitle: "Get an app-specific password from Apple",
    steps: [
      {
        number: 1,
        text: 'Sign in to your Apple Account, open "Sign-In and Security", then select "App-Specific Passwords".',
        linkLabel: "Open Apple Account",
        linkUrl: "https://account.apple.com",
        pageUrl: "account.apple.com",
        scene: "icloud-security",
      },
      {
        number: 2,
        text: 'Type a name (for example CircleChat) and press "Create". The name in the picture is only an example.',
        pageUrl: "account.apple.com",
        scene: "icloud-create",
      },
      {
        number: 3,
        text: 'Copy the password shown under "Your app-specific password is", then press "Done".',
        pageUrl: "account.apple.com",
        scene: "icloud-copy",
      },
    ],
  },
  {
    id: "yahoo",
    name: "Yahoo Mail",
    shortName: "Yahoo",
    subtitle: "Yahoo Mail accounts",
    logo: "/apps/yahoo_mail.svg",
    authMode: "password",
    screenshotsAllowed: true,
    checked: MAIL_PROVIDERS_CHECKED,
    imapHost: "imap.mail.yahoo.com",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.mail.yahoo.com",
    smtpPort: 465,
    smtpSecure: true,
    stripSpaces: true,
    emailPlaceholder: "you@yahoo.com",
    passwordLabel: "App password",
    passwordPlaceholder: "16-character app password",
    guideTitle: "Get an app password from Yahoo",
    steps: [
      {
        number: 1,
        text: 'Open the "Security" tab in your Yahoo Account and make sure "2-step verification" is ON.',
        linkLabel: "Open Yahoo security",
        linkUrl: "https://login.yahoo.com/myaccount/security",
        pageUrl: "login.yahoo.com/myaccount/security",
        scene: "yahoo-security",
      },
      {
        number: 2,
        text: 'Under "External connections", choose "Create app password", type a name (for example CircleChat), and press "Generate password". The name in the picture is only an example.',
        pageUrl: "login.yahoo.com/myaccount/security",
        scene: "yahoo-create",
      },
      {
        number: 3,
        text: 'Copy the password from "Your app password", then press "Done".',
        pageUrl: "login.yahoo.com/myaccount/security",
        scene: "yahoo-copy",
      },
    ],
  },
  {
    id: "other",
    name: "Other",
    shortName: "Other",
    subtitle: "Any IMAP and SMTP mail server",
    authMode: "password",
    screenshotsAllowed: true,
    checked: MAIL_PROVIDERS_CHECKED,
    imapHost: "",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "",
    smtpPort: 465,
    smtpSecure: true,
    stripSpaces: false,
    emailPlaceholder: "support@company.com",
    passwordLabel: "Password or app password",
    passwordPlaceholder: "Mailbox password",
    guideTitle: "What you need from your mail provider",
    steps: [
      {
        number: 1,
        text: "Open your email provider settings and make sure IMAP access is turned on.",
        pageUrl: "mail.yourprovider.com/settings",
        scene: "other-imap",
      },
      {
        number: 2,
        text: "Find your incoming (IMAP) and outgoing (SMTP) server addresses and ports.",
        pageUrl: "mail.yourprovider.com/settings",
        scene: "other-hosts",
      },
      {
        number: 3,
        text: "If your provider uses two-step sign-in, generate an app password to use here.",
        pageUrl: "mail.yourprovider.com/security",
        scene: "other-pass",
      },
    ],
  },
];

export const DEFAULT_MAILBOX_INSTRUCTION = "Read this email. Draft a reply and ask before sending.";

export const MAILBOX_INSTRUCTION_PRESETS: { label: string; text: string }[] = [
  {
    label: "Draft a reply and ask me",
    text: "Read this email. Draft a reply and ask before sending.",
  },
  {
    label: "Summarise and flag urgent ones",
    text: "Read this email. Post a short summary, flag anything urgent, and wait for my instructions before replying.",
  },
];

export function getMailProvider(id: MailProviderId): MailProvider {
  return MAIL_PROVIDERS.find((p) => p.id === id) ?? MAIL_PROVIDERS[0];
}

export function matchProviderByHosts(imapHost: string, smtpHost: string): MailProviderId {
  const ih = imapHost.trim().toLowerCase();
  const sh = smtpHost.trim().toLowerCase();
  const hit = MAIL_PROVIDERS.find((p) => p.id !== "other" && p.imapHost === ih && p.smtpHost === sh);
  if (hit) return hit.id;
  if (ih.includes("gmail") || sh.includes("gmail")) return "gmail";
  if (ih.includes("office365") || ih.includes("outlook") || sh.includes("office365") || sh.includes("outlook")) return "outlook";
  if (ih.includes("fastmail")) return "fastmail";
  if (ih.includes("mail.me.com") || ih.includes("icloud")) return "icloud";
  if (ih.includes("yahoo")) return "yahoo";
  return "other";
}

/** Strips spaces Google and other providers show inside app passwords. */
export function cleanAppPassword(raw: string, providerId: MailProviderId): string {
  const p = getMailProvider(providerId);
  return p.stripSpaces ? raw.replace(/\s+/g, "") : raw;
}
