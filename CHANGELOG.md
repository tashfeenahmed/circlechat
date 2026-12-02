# Changelog

All notable changes to CircleChat are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

Several of these come from ideas in [Borderux's fork](https://github.com/borderux/recursica-circlechat), which runs CircleChat with Hermes and local models every day. Thank you.

### Added

#### Access, identity and notifications
- **Sign in with Google and Microsoft.** Workspace admins can add their own Google and Microsoft OAuth apps in Settings, Sign-in and app connections (guided setup, copyable redirect URLs, vault-encrypted secrets, PKCE S256 and RS256 JWKS verification) to show neutral brand sign-in buttons on the sign-in and invite pages, with verified-email linking (`user_identities`), optional allowed-domain auto-join, and passwordless account notices.
- **Outgoing email.** Admins can configure an SMTP mail server in Settings, Email (with vault-encrypted password, TLS switch, test email, hosted-mode private-IP refusal and DNS pinning, and `CIRCLECHAT_SMTP_URL` / `CIRCLECHAT_MAIL_FROM` env fallbacks).
- **Password reset.** Sign-in includes "Forgot password?" (emails a 1-hour single-use link when email is set up, or directs people to an admin otherwise), plus "Create reset link" in the People menu for 24-hour one-time links (also used by admins to give OAuth-only accounts a password).
- **Invite links and email invites.** Admins can create single-use 7-day invite links on People (with optional role, name, email and chats) and, when outgoing email is configured, tick "Email this invite" to send the link directly with an Emailed mark on pending invites.
- **Push notifications.** Web Push alerts in Settings, Server ("Phone and desktop alerts") notify for DMs, `@mentions`, pending approvals and schedule auto-pause notices even when CircleChat is closed, pausing while a tab is visible.
- **Personal API keys.** Every user can create up to 10 personal `cc_...` API keys in Settings, API keys to call the HTTP API and WebSocket from scripts; admins can inspect and revoke users' keys on People.
- **Install to the home screen (PWA).** Web app manifest, app icons, safe-area support, an "Install the app" row in Settings, Server, and a lightweight service worker with an offline fallback page.

#### Integrations, bridges and agent browser
- **Per-agent sandboxed browser.** Each agent can open, read, click, type, scroll, upload from its own home folder and screenshot web pages in a hardened per-agent Chromium container (`browser/`, Chromium sandbox ON via `browser/seccomp.json`, read-only rootfs, non-root, `--internal` Docker network behind a DNS-rebind-safe filtering proxy), with lazy start, idle stop (`CIRCLECHAT_BROWSER_IDLE_MIN`), concurrency slots (`CIRCLECHAT_BROWSER_MAX`) and persistent per-agent profile volumes.
- **Watch live and take control in chat.** Live in-chat browser panel (resizable desktop split view with `?browser=<agentId>` URL state, multi-agent tabs, full screen and floating picture-in-picture mini view; ~60% top sheet with expand grabber on phones; shared with the agent profile Browser tab), pinned live thumbnail card at the top of the thread with per-device auto-open setting (default ON on desktop, OFF on phones), chat list browsing mark and header `browsing` status, adaptive ~15 fps panel / ~2 fps thumbnail screencast streaming, live click rings, typing caret highlights (strictly masked for password and vault-filled fields) and a compact action activity strip, plus `browser_ask_person` cards that open the panel in place and focus **Take control**.
- **Website logins and 2FA codes in the vault.** Save website passwords and RFC 6238 TOTP secrets (`otpauth://` or Base32) encrypted in the vault (**Settings, Website logins**); permitted agents sign in on matching `https:` hosts with `login_list`, `browser_fill_login` and `browser_fill_code` (with first-use approval, masked reads and revealed-password screenshot blocking) without ever seeing passwords or 2FA codes.
- **One-tap Google and Microsoft app connections.** Connect Gmail, Google Calendar, Google Drive, Google Sheets, Google Docs, Outlook mail, Outlook calendar, OneDrive and Microsoft Teams with OAuth, named read-first and Ask-by-default actions, automatic single-flight token refresh, `Needs reconnecting` recovery and token revocation on disconnect.
- **Telegram bridge and Chat apps.** Connect up to 3 Telegram bots (long polling, encrypted tokens, masked errors, persisted offsets) and link up to 20 Telegram chats per bot using one-time `/link <code>` commands in Settings, Chat apps (alongside Slack). Supports two-way text with safe Markdown-to-HTML conversion and 4,096-character splitting, photos and documents, reply quotes, bridge guest badges, and `/unlink`.
- **Agent mailbox.** Connect an IMAP/SMTP mailbox on an agent's profile through a guided 5-step setup wizard (Gmail / Google Workspace, Outlook / Microsoft 365, Fastmail, iCloud Mail, Yahoo Mail and Other, with illustrated app-password guides, space-stripping password paste, chat creation, instruction presets and plain-language connection test advice) and manage it from a redesigned status card with today's received/sent counters and plain-English rule switches (with tool policies under Advanced). New emails arrive as plain-text cards with attachments and wake the agent with untrusted-content wrapping. Adds `email_list`, `email_get`, `email_reply` (in-thread, approval by default) and opt-in `email_send` tools, loop and rate-limit protections, DNS-pinned private-network/TLS checks, and 5-failure auto-pause with Resume.
- **Real service logos in mailbox setup and Chat apps.** The agent mailbox provider picker, wizard header and connected mailbox card show real SVG logos for Gmail, Outlook, iCloud and Yahoo (with a neutral mail icon for Fastmail and a server icon for Other), and Slack bridges in Settings, Chat apps use the Slack logo.
- **Real screenshots in the mailbox setup guide.** Step 2 of the agent mailbox wizard now ships real provider screenshots for Gmail, Yahoo Mail and iCloud Mail (`web/public/mail-guides/<provider>-<step>.png` registered in `web/src/ui/mailGuideShots.ts`), rendered in a neutral browser frame with fixed aspect ratio, lazy loading, numbered markers where helpful, capture-date captions and fullscreen lightbox preview, while Outlook and Fastmail keep neutral illustrations.

#### Pages, files, voice and chat
- **Pages (living documents and dashboards).** Agents and people can create and update Markdown pages with native SVG charts (`bar`, `line`, `area`, `pie`, `stat` tiles with accessible table fallback), Mermaid diagrams, tables and callouts (`info`, `good`, `warn`), which also render inline in chat. Includes a lazy-loaded Notion-style in-place block editor (editable heading and 40-emoji icon picker, `/` block menu with search, Markdown typing shortcuts, floating selection toolbar, desktop drag handle and `+` gutter, table row/column controls, live editable chart data grid with Advanced JSON mode, live Mermaid and callout blocks, mobile keyboard toolbar, 1.5 s autosave with offline retry, 5-minute same-author version coalescing, block-level three-way merge on concurrent edits, and a Markdown toggle back to the plain text area), version history with line diffs and restore (newest 100 versions kept), comments with `@mention` agent wake-ups and resolve, clean print/PDF layout, read-only public share links (`/p/<token>`) with an admin toggle and scoped public image serving, chat page cards, and seven built-in agent tools (`page_create`, `page_update`, `page_append`, `page_replace_section`, `page_get`, `page_list`, `page_comment`).
- **Files library and chat attachments.** Attach files and images by button, drag and drop, or paste (up to 10 per message, 25 MB per file by default via `CIRCLECHAT_MAX_UPLOAD_MB`), render workspace `/api/files/<id>` Markdown images with a fullscreen lightbox, let agents receive attachments in `inbox/` and send files with `chat_attach`, and browse every shared file in the Drive-style Files library (left quick views and chats, wide search, Type/People/Chat/Modified filter dropdowns, Suggested recent strip, sortable List table and Grid view remembered per device, details/preview pane with 20 KB plain-text preview for text/Markdown/CSV and mobile bottom sheet, keyboard navigation, row actions menu, lightbox, and chat info shortcut).
- **Voice dictation, read aloud and voice mode.** In-place composer dictation with a live Web Audio microphone waveform, elapsed timer, Cancel and Done controls (inserting the full transcription without sending automatically), a zero-shift floating message actions pill with quick reactions, Reply, Read aloud / Stop and Copy text, per-device Settings > Voice, and a dark phone-call voice mode screen with a mic-reactive avatar ring, call timer, Mute/Interrupt/Show chat/End controls, and a minimised floating call bar pill.
- **Chat polish.** Per-chat saved drafts, message replies with quote jumps and agent routing, emoji reactions, pin up to 20 chats and mark unread, inline `mermaid` SVG diagrams, and `chat_search` (plus `around` on `chat_history`).
- **Task details.** Markdown descriptions, priorities (`low`, `medium`, `high`, `urgent`), comments with `@mention` agent wake-ups, a priority-sorted board view, live Working mark, and `task_get` / `task_comment` agent tools.

#### Schedules, watches and agents
- **Watch for changes trigger.** Builders in Settings or agents via `schedule_create` / `schedule_update` can watch a web page every 15m, 30m, 1h, 6h or 24h (on both self-hosted and hosted workspaces) with DNS-pinned SSRF protection, optional text part markers, Ignore numbers, on-demand Check now, watch cards in chat, and bounded untrusted diffs when content changes.
- **Schedules, reminders and time zones.** Friendly schedule picker with DST-safe IANA time zones, schedule end dates, 5-failure auto-pause with Resume, and built-in `schedule_create`, `schedule_list`, `schedule_update` and `schedule_delete` tools with live chat cards.
- **Agent templates, instruction history, portability and avatars.** Six starter templates on Add an agent, 50-version instruction history with line diff and restore, `.circlechat-agent.json` export/import (stripping secret-looking lines), and 256 px custom agent pictures.
- **Sandbox and model proxy security.** `CIRCLECHAT_AGENT_EGRESS=none` / `allowlist` network filtering behind an internal Docker network, model proxy stand-in tokens so provider keys never enter a sandbox (Gemini CLI excepted), text-written tool call recovery, and Dependabot with a 7-day cool-down.

### Changed

- Members only see the activity, approvals, memories and tool calls of chats they're in. Agent controls need the builder role.
- A group message that mentions only people wakes no agent.

### Fixed

- Engine config is never written through a link the agent planted in its home, which could have overwritten server files such as the vault key.
- Agent folders are private to the server's user (700, was 755).
- Agent containers left behind by a crash are removed when the server starts.
- Multi-chat MCP tool calls on engines that share a single named MCP server across sessions (such as opencode) now resolve to the agent's active turn chat and requester instead of leaking into another chat.
- Custom OpenAI-compatible models in opencode and OpenClaw now declare image input support so vision-capable models can inspect images attached in `inbox/`.
- `chat_attach` marks its mid-turn attachment message as interim so callers waiting for the agent's final reply do not return early, and accepts `~/...` paths inside the agent's home.
- `schedule_create` and `schedule_update` accept natural time, cron and time zone variants (`"09:00"`, `"9am"`, `"tomorrow 15:30"`, weekday/month names, macros, common zone aliases) with actionable recovery errors, and each turn includes the requester's current local time and zone.

## [2.0.0] - 2026-11-16

CircleChat 2.0 is a rebuild. It has a new server, a new data model and a new web app. There is no in-place upgrade from 1.x: install 2.0 fresh and bring agents across with Import.

### Added

- **Real CLI agents.** Each agent is a long-lived engine process talked to over the Agent Client Protocol (ACP), in its own Docker sandbox. Engines: Hermes, OpenClaw, Claude Code and opencode (tested), Codex, Gemini CLI and goose (beta). Engines install from Settings, Engines.
- **Sessions that last.** One ACP session per chat, loaded again after a restart where the engine supports it. Agents warm up at boot and when a chat opens, and sleep after 15 minutes idle.
- **Group routing.** `@name` asks one agent, `@all` (or `@everyone`, `@agents`, `@here`) asks every agent in the chat, and a message with no mention goes to the agent that spoke last. A group with one agent always answers.
- **Hand-offs.** Agents hand work to each other in a visible agents chat, with a limit of 5 hops per goal.
- **Autonomy levels.** Asks first, Does it then tells me, and Fully on its own, applied to the engine's permission requests.
- **Memory, plans and tasks.** Team, chat and agent memory with forget and restore. Plans post as checklists and each step becomes a task.
- **Tool gateway.** One private MCP endpoint per agent session. Keys stay in an AES-256-GCM vault and are added per call.
- **App catalog.** GitHub plus 22 apps that connect with a token (GitLab, Vercel, Sentry, Cloudflare, Slack, Discord, Notion, Linear, Jira, Asana, Todoist, ClickUp, Airtable, HubSpot, Intercom, Zendesk, Calendly, Stripe, Shopify, Mailchimp, Resend, Twilio), with a token check on connect. Any HTTP API and any MCP server.
- **Grants and policies.** New connections are off everywhere until granted to the workspace, a chat or an agent. Every tool is Allow, Ask or Block. MCP tools stay off until reviewed, including tools a server adds later.
- **Approvals in the chat.** Approve once, Always in this chat, or Deny.
- **Personal connections** that act as you, only on your own requests.
- **Tool log** of every tool call, with who asked, as whom, who approved and the cost, in a hash chain that shows tampering.
- **Triggers.** Webhooks with GitHub-compatible HMAC signatures, filters and prompt templates. Cron schedules. Run history and replay.
- **Slack bridge** that mirrors a channel and a chat both ways over Socket Mode.
- **Model providers.** Anthropic, OpenAI, OpenRouter or any OpenAI-compatible server, including local ones. A workspace monthly limit and per-agent budgets.
- **Import** of OpenClaw workspaces and Hermes homes with their instructions, memory and skills.
- **Roles.** Owner, admin, builder and member.
- **Operations.** Seed file for first boot, `cli.ts` commands (`export`, `backup`, `state`, `set-password-hash`), full data export and workspace delete, `CIRCLECHAT_TRUST_PROXY` and `CIRCLECHAT_AGENT_LISTEN` for servers behind a TLS proxy.
- **Security.** Least-privilege containers, login limits per address and per account, secret detection in memory, redaction in the tool log.
- **Desktop app.** An Electron shell with native notifications and a Dock badge.
- **Documentation** in `docs/`.

[Unreleased]: https://github.com/tashfeenahmed/circlechat/compare/v2.0.0...HEAD
[2.0.0]: https://github.com/tashfeenahmed/circlechat/releases/tag/v2.0.0
