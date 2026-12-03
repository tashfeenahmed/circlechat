// SPDX-License-Identifier: AGPL-3.0-only
// Neutral inline SVG illustrations for the Mailbox empty panel and provider setup guides.
// Uses only CircleChat's own neutral shades and accent colour (no third-party logos or colours).
import type { ReactNode } from "react";
import type { GuideSceneId } from "./mailProviders.ts";

/** Small friendly illustration for the not-connected Mailbox panel on an agent profile. */
export function MailboxHeroIllustration() {
  return (
    <svg className="mb-hero-svg" viewBox="0 0 180 112" width="180" height="112" role="img" aria-label="Email arriving in chat with approval check">
      <rect x="6" y="10" width="168" height="92" rx="22" fill="#F4F5F8" />
      {/* Incoming envelope */}
      <g transform="translate(22 30)">
        <rect x="0" y="0" width="60" height="44" rx="10" fill="#FFFFFF" />
        <rect x="0" y="0" width="60" height="44" rx="10" fill="none" stroke="#DCE0EB" strokeWidth="1.5" />
        <path d="M7 9 L30 25 L53 9" fill="none" stroke="#2F57F5" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
        <circle cx="52" cy="7" r="7" fill="#2F57F5" />
        <path d="M49 7h6M52 4v6" stroke="#FFFFFF" strokeWidth="1.8" strokeLinecap="round" />
      </g>
      {/* Flowing connector */}
      <path d="M88 52 H102" stroke="#2F57F5" strokeWidth="2.2" strokeLinecap="round" strokeDasharray="3 4" />
      <path d="M99 48 L104 52 L99 56" fill="none" stroke="#2F57F5" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      {/* Chat reply bubble */}
      <g transform="translate(108 26)">
        <rect x="0" y="0" width="54" height="42" rx="12" fill="#E9EEFF" />
        <rect x="9" y="12" width="28" height="5" rx="2.5" fill="#2F57F5" opacity="0.85" />
        <rect x="9" y="22" width="36" height="4.5" rx="2.25" fill="#2F57F5" opacity="0.35" />
        <rect x="9" y="30" width="22" height="4.5" rx="2.25" fill="#2F57F5" opacity="0.35" />
        {/* Approval tick badge */}
        <circle cx="46" cy="40" r="11" fill="#178A4C" />
        <path d="M41.5 40 L44.6 43.1 L50.8 36.8" fill="none" stroke="#FFFFFF" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      </g>
    </svg>
  );
}

function BrowserFrame({ url, title, children }: { url: string; title: string; children: ReactNode }) {
  return (
    <svg className="mb-guide-svg" viewBox="0 0 320 156" role="img" aria-label={`Illustration of ${title}`}>
      {/* Outer window */}
      <rect x="1" y="1" width="318" height="154" rx="12" fill="#FFFFFF" />
      {/* Top chrome bar */}
      <path d="M1 13 A12 12 0 0 1 13 1 H307 A12 12 0 0 1 319 13 V28 H1 Z" fill="#ECEEF2" />
      <circle cx="15" cy="14.5" r="3" fill="#C4C8D4" />
      <circle cx="25" cy="14.5" r="3" fill="#C4C8D4" />
      <circle cx="35" cy="14.5" r="3" fill="#C4C8D4" />
      {/* Neutral URL pill */}
      <rect x="50" y="6.5" width="222" height="16" rx="8" fill="#FFFFFF" />
      <text x="60" y="17.5" fontSize="8.5" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#6E7183">
        {url}
      </text>
      {/* Page area */}
      <g transform="translate(0 28)">{children}</g>
    </svg>
  );
}

function Marker({ x, y, n }: { x: number; y: number; n: number }) {
  return (
    <g>
      <circle cx={x} cy={y} r="9.5" fill="#2F57F5" />
      <text
        x={x}
        y={y + 3.4}
        textAnchor="middle"
        fontSize="10"
        fontWeight="700"
        fontFamily="ui-sans-serif, system-ui, sans-serif"
        fill="#FFFFFF"
      >
        {n}
      </text>
    </g>
  );
}

function PasswordPopCard({
  url,
  pageTitle,
  boxTitle,
  code,
  marker,
}: {
  url: string;
  pageTitle: string;
  boxTitle: string;
  code: string;
  marker: number;
}) {
  return (
    <BrowserFrame url={url} title={pageTitle}>
      {/* Dimmed background layout */}
      <rect x="0" y="0" width="320" height="127" rx="0" fill="#F4F5F8" />
      <rect x="16" y="12" width="110" height="8" rx="4" fill="#DCE0EB" />
      <rect x="16" y="28" width="288" height="22" rx="6" fill="#E6E9F0" />
      {/* Modal dialog card */}
      <rect x="44" y="16" width="232" height="96" rx="12" fill="#FFFFFF" />
      <text x="60" y="36" fontSize="10.5" fontWeight="600" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#17181F">
        {boxTitle}
      </text>
      {/* Highlighted 16-char password box */}
      <rect x="60" y="47" width="200" height="32" rx="8" fill="#E9EEFF" stroke="#2F57F5" strokeWidth="1.75" />
      <text
        x="160"
        y="67"
        textAnchor="middle"
        fontSize="12.5"
        fontWeight="700"
        letterSpacing="1.2"
        fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
        fill="#1E3FA8"
      >
        {code}
      </text>
      <text x="60" y="96" fontSize="8.5" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#6E7183">
        Copy this password and paste it in CircleChat
      </text>
      <Marker x={260} y={47} n={marker} />
    </BrowserFrame>
  );
}

export function GuideIllustration({ scene }: { scene: GuideSceneId }) {
  switch (scene) {
    case "gmail-twosv":
      return (
        <BrowserFrame url="myaccount.google.com/signinoptions/twosv" title="2-Step Verification">
          {/* Sidebar */}
          <rect x="12" y="12" width="66" height="104" rx="8" fill="#F4F5F8" />
          <rect x="20" y="24" width="42" height="6" rx="3" fill="#D5D9E4" />
          <rect x="18" y="38" width="54" height="16" rx="6" fill="#E9EEFF" />
          <text x="25" y="49" fontSize="8.5" fontWeight="600" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#2F57F5">
            Security
          </text>
          <rect x="20" y="62" width="46" height="6" rx="3" fill="#D5D9E4" />
          {/* Main content */}
          <text x="92" y="28" fontSize="11.5" fontWeight="700" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#17181F">
            2-Step Verification
          </text>
          <rect x="92" y="37" width="160" height="6" rx="3" fill="#E4E7F0" />
          <rect x="92" y="48" width="128" height="6" rx="3" fill="#E4E7F0" />
          {/* Highlighted button */}
          <rect x="92" y="66" width="154" height="28" rx="14" fill="#E9EEFF" stroke="#2F57F5" strokeWidth="1.75" />
          <text x="169" y="83.5" textAnchor="middle" fontSize="10" fontWeight="600" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#2F57F5">
            Turn on 2-Step Verification
          </text>
          <Marker x={246} y={66} n={1} />
        </BrowserFrame>
      );

    case "gmail-create":
      return (
        <BrowserFrame url="myaccount.google.com/apppasswords" title="App passwords">
          <text x="20" y="26" fontSize="11.5" fontWeight="700" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#17181F">
            App passwords
          </text>
          <text x="20" y="42" fontSize="8.5" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#6E7183">
            App name
          </text>
          {/* App name input */}
          <rect x="20" y="49" width="184" height="28" rx="8" fill="#F4F5F8" stroke="#2F57F5" strokeWidth="1.5" />
          <text x="30" y="66.5" fontSize="10.5" fontWeight="500" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#17181F">
            CircleChat
          </text>
          {/* Create button */}
          <rect x="214" y="49" width="84" height="28" rx="14" fill="#2F57F5" />
          <text x="256" y="66.5" textAnchor="middle" fontSize="10" fontWeight="600" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#FFFFFF">
            Create
          </text>
          <rect x="20" y="92" width="190" height="6" rx="3" fill="#ECEEF2" />
          <rect x="20" y="104" width="140" height="6" rx="3" fill="#ECEEF2" />
          <Marker x={294} y={49} n={2} />
        </BrowserFrame>
      );

    case "gmail-copy":
      return (
        <PasswordPopCard
          url="myaccount.google.com/apppasswords"
          pageTitle="Generated app password"
          boxTitle="Generated app password"
          code="abcd efgh ijkl mnop"
          marker={3}
        />
      );

    case "outlook-admin":
      return (
        <BrowserFrame url="entra.microsoft.com" title="Microsoft app registration">
          <text x="20" y="24" fontSize="11" fontWeight="700" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#17181F">
            App registration
          </text>
          <text x="20" y="38" fontSize="8.5" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#6E7183">
            Delegated mail permissions
          </text>
          <rect x="20" y="46" width="280" height="28" rx="8" fill="#E9EEFF" stroke="#2F57F5" strokeWidth="1.4" />
          <text x="32" y="63.5" fontSize="9.5" fontWeight="600" fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#1E3FA8">
            IMAP.AccessAsUser.All
          </text>
          <circle cx="284" cy="60" r="7" fill="#178A4C" />
          <path d="M280.8 60 L283 62.2 L287.2 57.8" fill="none" stroke="#FFFFFF" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          <rect x="20" y="82" width="280" height="28" rx="8" fill="#E9EEFF" stroke="#2F57F5" strokeWidth="1.4" />
          <text x="32" y="99.5" fontSize="9.5" fontWeight="600" fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#1E3FA8">
            SMTP.Send
          </text>
          <circle cx="284" cy="96" r="7" fill="#178A4C" />
          <path d="M280.8 96 L283 98.2 L287.2 93.8" fill="none" stroke="#FFFFFF" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          <Marker x={296} y={46} n={1} />
        </BrowserFrame>
      );

    case "outlook-signin":
      return (
        <BrowserFrame url="login.microsoftonline.com" title="Approve access to mail">
          <rect x="0" y="0" width="320" height="127" fill="#F4F5F8" />
          <rect x="44" y="14" width="232" height="100" rx="12" fill="#FFFFFF" />
          <text x="60" y="34" fontSize="10.5" fontWeight="700" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#17181F">
            Permissions requested
          </text>
          <circle cx="66" cy="52" r="4" fill="#2F57F5" />
          <text x="76" y="55" fontSize="8.5" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#4A4D5C">
            Read and sync mailbox (IMAP)
          </text>
          <circle cx="66" cy="68" r="4" fill="#2F57F5" />
          <text x="76" y="71" fontSize="8.5" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#4A4D5C">
            Send mail as this account (SMTP)
          </text>
          <rect x="176" y="82" width="84" height="22" rx="11" fill="#2F57F5" />
          <text x="218" y="96" textAnchor="middle" fontSize="9.5" fontWeight="600" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#FFFFFF">
            Accept
          </text>
          <rect x="108" y="82" width="60" height="22" rx="11" fill="#ECEEF2" />
          <text x="138" y="96" textAnchor="middle" fontSize="9" fontWeight="500" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#4A4D5C">
            Cancel
          </text>
        </BrowserFrame>
      );

    case "fastmail-menu":
      return (
        <BrowserFrame url="app.fastmail.com/settings/security/apps" title="Fastmail Privacy and Security">
          <rect x="12" y="12" width="96" height="104" rx="8" fill="#F4F5F8" />
          <rect x="20" y="22" width="56" height="6" rx="3" fill="#D5D9E4" />
          <rect x="18" y="36" width="84" height="22" rx="6" fill="#E9EEFF" stroke="#2F57F5" strokeWidth="1.5" />
          <text x="24" y="50" fontSize="8" fontWeight="600" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#2F57F5">
            Privacy &amp; Security
          </text>
          <rect x="20" y="68" width="60" height="6" rx="3" fill="#D5D9E4" />
          <text x="122" y="28" fontSize="11" fontWeight="700" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#17181F">
            Integrations
          </text>
          <rect x="122" y="40" width="180" height="32" rx="8" fill="#F4F5F8" />
          <text x="132" y="59" fontSize="9.5" fontWeight="600" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#17181F">
            App passwords
          </text>
          <Marker x={102} y={36} n={1} />
        </BrowserFrame>
      );

    case "fastmail-create":
      return (
        <BrowserFrame url="app.fastmail.com/settings/security/apps" title="New app password">
          <text x="20" y="24" fontSize="11" fontWeight="700" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#17181F">
            New app password
          </text>
          <rect x="20" y="34" width="160" height="24" rx="7" fill="#F4F5F8" />
          <text x="28" y="49.5" fontSize="9.5" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#17181F">
            CircleChat
          </text>
          <rect x="20" y="66" width="160" height="22" rx="7" fill="#E9EEFF" />
          <text x="28" y="80" fontSize="8.5" fontWeight="600" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#2F57F5">
            Access: Mail (IMAP / SMTP)
          </text>
          <rect x="196" y="54" width="102" height="28" rx="14" fill="#2F57F5" />
          <text x="247" y="71.5" textAnchor="middle" fontSize="9.5" fontWeight="600" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#FFFFFF">
            Generate
          </text>
          <Marker x={294} y={54} n={2} />
        </BrowserFrame>
      );

    case "fastmail-copy":
      return (
        <PasswordPopCard
          url="app.fastmail.com/settings/security/apps"
          pageTitle="Fastmail app password"
          boxTitle="Your new app password"
          code="wxyz 1234 abcd 5678"
          marker={3}
        />
      );

    case "icloud-security":
      return (
        <BrowserFrame url="account.apple.com" title="Apple Account Sign-In and Security">
          <rect x="12" y="12" width="96" height="104" rx="8" fill="#F4F5F8" />
          <rect x="18" y="22" width="84" height="24" rx="6" fill="#E9EEFF" stroke="#2F57F5" strokeWidth="1.5" />
          <text x="24" y="37" fontSize="8" fontWeight="600" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#2F57F5">
            Sign-In &amp; Security
          </text>
          <rect x="20" y="54" width="60" height="6" rx="3" fill="#D5D9E4" />
          <rect x="20" y="68" width="52" height="6" rx="3" fill="#D5D9E4" />
          <text x="122" y="28" fontSize="11" fontWeight="700" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#17181F">
            Sign-In and Security
          </text>
          <rect x="122" y="40" width="84" height="44" rx="10" fill="#F4F5F8" />
          <rect x="214" y="40" width="90" height="44" rx="10" fill="#E9EEFF" />
          <text x="222" y="58" fontSize="8" fontWeight="600" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#2F57F5">
            App-Specific
          </text>
          <text x="222" y="70" fontSize="8" fontWeight="600" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#2F57F5">
            Passwords
          </text>
          <Marker x={102} y={22} n={1} />
        </BrowserFrame>
      );

    case "icloud-create":
      return (
        <BrowserFrame url="account.apple.com" title="App-Specific Passwords">
          <text x="20" y="26" fontSize="11" fontWeight="700" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#17181F">
            App-Specific Passwords
          </text>
          <rect x="20" y="40" width="280" height="64" rx="10" fill="#F4F5F8" />
          <text x="34" y="60" fontSize="9" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#4A4D5C">
            Label: CircleChat
          </text>
          <rect x="34" y="70" width="128" height="24" rx="12" fill="#2F57F5" />
          <text x="98" y="85.5" textAnchor="middle" fontSize="9.5" fontWeight="600" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#FFFFFF">
            + Generate password
          </text>
          <Marker x={162} y={70} n={2} />
        </BrowserFrame>
      );

    case "icloud-copy":
      return (
        <PasswordPopCard
          url="account.apple.com"
          pageTitle="Apple App-Specific Password"
          boxTitle="App-Specific Password"
          code="abcd-efgh-ijkl-mnop"
          marker={3}
        />
      );

    case "yahoo-security":
      return (
        <BrowserFrame url="login.yahoo.com/myaccount/security" title="Yahoo Account security">
          <text x="20" y="24" fontSize="11" fontWeight="700" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#17181F">
            Account security
          </text>
          <rect x="20" y="36" width="280" height="24" rx="8" fill="#F4F5F8" />
          <rect x="30" y="45" width="120" height="6" rx="3" fill="#D5D9E4" />
          <rect x="20" y="68" width="280" height="38" rx="10" fill="#E9EEFF" stroke="#2F57F5" strokeWidth="1.5" />
          <text x="32" y="85" fontSize="9.5" fontWeight="600" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#17181F">
            External connections
          </text>
          <text x="32" y="97" fontSize="8" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#2F57F5">
            Generate app password
          </text>
          <Marker x={294} y={68} n={1} />
        </BrowserFrame>
      );

    case "yahoo-create":
      return (
        <BrowserFrame url="login.yahoo.com/myaccount/security" title="Generate Yahoo app password">
          <text x="20" y="26" fontSize="11" fontWeight="700" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#17181F">
            Generate app password
          </text>
          <rect x="20" y="42" width="176" height="28" rx="8" fill="#F4F5F8" stroke="#2F57F5" strokeWidth="1.5" />
          <text x="30" y="59.5" fontSize="10" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#17181F">
            CircleChat
          </text>
          <rect x="206" y="42" width="92" height="28" rx="14" fill="#2F57F5" />
          <text x="252" y="59.5" textAnchor="middle" fontSize="9.5" fontWeight="600" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#FFFFFF">
            Generate
          </text>
          <Marker x={294} y={42} n={2} />
        </BrowserFrame>
      );

    case "yahoo-copy":
      return (
        <PasswordPopCard
          url="login.yahoo.com/myaccount/security"
          pageTitle="Yahoo app password"
          boxTitle="Your app password"
          code="mnop qrst uvwx yzab"
          marker={3}
        />
      );

    case "other-imap":
      return (
        <BrowserFrame url="mail.yourprovider.com/settings" title="Enable IMAP access">
          <text x="20" y="26" fontSize="11" fontWeight="700" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#17181F">
            Mail settings
          </text>
          <rect x="20" y="40" width="280" height="44" rx="10" fill="#E9EEFF" stroke="#2F57F5" strokeWidth="1.5" />
          <text x="34" y="59" fontSize="10" fontWeight="600" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#17181F">
            IMAP and SMTP access
          </text>
          <text x="34" y="73" fontSize="8.5" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#4A4D5C">
            Allow mail apps to connect
          </text>
          {/* Toggle switch on */}
          <rect x="250" y="52" width="36" height="20" rx="10" fill="#178A4C" />
          <circle cx="276" cy="62" r="7" fill="#FFFFFF" />
          <Marker x={294} y={40} n={1} />
        </BrowserFrame>
      );

    case "other-hosts":
      return (
        <BrowserFrame url="mail.yourprovider.com/settings" title="IMAP and SMTP server details">
          <text x="20" y="24" fontSize="11" fontWeight="700" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#17181F">
            Server settings
          </text>
          <rect x="20" y="34" width="280" height="34" rx="8" fill="#E9EEFF" stroke="#2F57F5" strokeWidth="1.4" />
          <text x="30" y="49" fontSize="8.5" fontWeight="600" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#2F57F5">
            IMAP (incoming)
          </text>
          <text x="30" y="61" fontSize="9.5" fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#17181F">
            imap.example.com  Port 993 (TLS)
          </text>
          <rect x="20" y="76" width="280" height="34" rx="8" fill="#F4F5F8" />
          <text x="30" y="91" fontSize="8.5" fontWeight="600" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#4A4D5C">
            SMTP (outgoing)
          </text>
          <text x="30" y="103" fontSize="9.5" fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#17181F">
            smtp.example.com  Port 465 (TLS)
          </text>
          <Marker x={294} y={34} n={2} />
        </BrowserFrame>
      );

    case "other-pass":
      return (
        <PasswordPopCard
          url="mail.yourprovider.com/security"
          pageTitle="App password"
          boxTitle="App password (if 2-step is on)"
          code="abcd efgh ijkl mnop"
          marker={3}
        />
      );
  }
}
