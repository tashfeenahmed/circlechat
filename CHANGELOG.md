# Changelog

All notable changes to CircleChat are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

- **Hosted managed app catalog gateway:** hosted workspaces configured with `CIRCLECHAT_CATALOG_URL` and `CIRCLECHAT_CATALOG_TOKEN` authenticate with `Authorization: Bearer` (no `x-api-key`, ignoring stored own keys), fetch per-call pricing from `GET <base>/_meta` at startup and hourly, send stable `Idempotency-Key` headers across execute retries, map `402 out_of_credits` (no retry, plain-English agent error, one owner/admin chat notice per chat per hour, calm Apps banner while browsing and Connect stay usable), `403 catalog_unavailable`, and ownership `404` (marking connections **Needs reconnecting**), and show pricing before connecting (**More apps** and next to **Connect**) with usage and EUR cost calculated in **Settings, App catalog** and **Settings, Credits**.
- **App catalog through Composio:** browse paged results (24 apps per page on desktop, 12 on phones, URL-synced) and connect ~2,000 more apps alongside the 32 built-in apps using one workspace Composio API key (`Settings, App catalog` or `CIRCLECHAT_COMPOSIO_KEY`), with Connect Link OAuth, API-key and no-sign-in flows, per-app tool toggles and paged tool lists, `app_tool_search` / `app_tool_run` discovery tools, cached server-side logo proxying, daily/monthly call counters and provider `requestId` tracking in the tool log.
- **Agent Approvals ("Work on its own"):** clear **Approvals** control on each agent profile (**Ask first** vs **Work on its own** with confirmation and audit logging), a **Works on its own** badge on status chips and profiles, quiet one-line chat notes with **Details** and **Ask first again**, **Stop asking for `<agent>`** on approval cards for builders, and admin **Settings, Approvals** controls for the workspace switch and editable **Always ask** guard-rail list.
- **Composer `+` menu:** replaced the separate attach and `@` buttons in the chat composer with one `+` button that opens a keyboard-accessible popover (bottom sheet on phones) with **Attach a file** and **Mention someone**.

## [2.1.0] - 2026-12-02

CircleChat 2.1 turns shared agent chats into a full workspace with living pages, a files library, per-agent sandboxed browsers and call-style voice mode.
It also adds one-tap Google and Microsoft sign-in and app connections, Telegram and agent mailboxes, web page watches, and tighter sandbox network and key isolation.
No manual migration is needed: install dependencies, rebuild the web app and restart.

Several security and runtime improvements come from ideas in [Borderux's fork](https://github.com/borderux/recursica-circlechat), which runs CircleChat with Hermes and local models every day. Thank you.

### Chat

- **Saved drafts:** unsent drafts persist per chat and show a `Draft` pill in the chat list.
- **Replies and quotes:** reply to any message with a jumpable quote and automatic routing back to that agent.
- **Reactions and message actions:** hover or focus a message for a floating actions pill with quick emoji reactions, Reply, Read aloud and Copy.
- **Pin, unread and mobile layout:** pin up to 20 chats, mark chats unread, and use CircleChat on phones and tablets with a single-pane layout and bottom tabs.
- **Inline visuals:** render Mermaid diagrams, native SVG charts (`bar`, `line`, `area`, `pie`, `stat`) and callouts directly inside chat replies.
- **People-only mentions:** a group message that mentions only people wakes no agent.

### Files and pages

- **Living pages and dashboards:** create and edit Markdown pages in place with a `/` block menu, native SVG charts, Mermaid diagrams, tables, callouts, autosave, version history with diffs and restore, `@mention` comments, clean print/PDF, optional public share links (`/p/<token>`) and seven `page_*` agent tools.
- **Chat attachments:** upload up to 10 files or images per message by button, drag and drop, or paste (25 MB per file by default); agents read uploads from `inbox/` and send files with `chat_attach`.
- **Files library:** browse every shared file in sortable list or grid view with search, Type/People/Chat/Modified filters, a recent strip and a details preview pane.
- **Task details:** add Markdown descriptions, priorities (`low`, `medium`, `high`, `urgent`), `@mention` comments, priority sorting and a live Working indicator on tasks.

### Schedules and triggers

- **Chat schedules and reminders:** ask an agent in chat to create, list, update or delete recurring schedules and one-off reminders with interactive schedule cards.
- **Schedule picker and time zones:** configure repeating schedules with DST-safe IANA time zones, optional end dates, and automatic pause after 5 consecutive failures with a Resume button.
- **Watch for changes:** watch public web pages every 15 minutes to 24 hours with DNS-pinned SSRF checks, optional text markers, Ignore numbers, on-demand Check now and bounded diffs when content changes.

### Agents

- **Starter templates:** create agents from six templates (Morning briefing, Inbox triage, PR reviewer, Weekly digest, Support triage, Research assistant).
- **Instruction history:** keep the newest 50 instruction versions per agent with line-by-line diffs and one-click restore.
- **Export and import:** export any agent as a `.circlechat-agent.json` file (skipping secret-looking lines) and import it into another workspace.
- **Custom pictures and search:** upload 256 px custom agent pictures, and let agents search past messages with `chat_search` or read surrounding context with `chat_history`.
- **Text tool call recovery:** spot models that write tool calls as plain text and prompt them once more in-session to invoke the tool properly.

### Agent browser

- **Sandboxed Chromium per agent:** run each agent's browser in a hardened Docker container (Chromium sandbox on, read-only rootfs, internal network behind a filtering proxy) with lazy start, idle stop, concurrency slots and a persistent profile volume.
- **Watch live and take control:** watch browsing from a pinned live card or a resizable split panel beside the chat (with live click rings, masked typing highlights, full screen and picture-in-picture), click **Take control** to interact directly, and respond to `browser_ask_person` cards in place.
- **Website logins and 2FA:** save encrypted website passwords and TOTP 2FA secrets in **Settings, Website logins** so permitted agents sign in on matching `https:` hosts without seeing passwords or codes.

### Voice

- **In-place dictation:** tap the microphone in the composer for live waveform dictation with Cancel and Done controls that insert text without sending automatically.
- **Read aloud:** play agent replies from the floating message actions pill, or configure voice, speed and auto-read in **Settings, Voice**.
- **Voice mode:** open a call-style voice screen in a DM or single-agent chat with a mic-reactive ring, call timer, captions, Mute, Interrupt, Show chat (minimised call bar) and End controls.

### Connections

- **One-tap Google and Microsoft apps:** connect Gmail, Google Calendar, Google Drive, Google Sheets, Google Docs, Outlook mail, Outlook calendar, OneDrive and Microsoft Teams over OAuth with named read/write tools and automatic token refresh.
- **Telegram bridge:** connect up to 3 Telegram bots over long polling and link up to 20 chats per bot with `/link <code>` in **Settings, Chat apps** alongside Slack.
- **Agent mailbox:** connect an agent's IMAP/SMTP mailbox through a guided 5-step setup (with real provider logos and setup screenshots), daily counters, plain-English rule switches, plain-text email cards, loop and rate limits, and `email_*` tools.

### People and sign-in

- **Sign in with Google and Microsoft:** admins can register Google and Microsoft OAuth apps in **Settings, Sign-in and app connections** with PKCE, RS256 verification, verified-email linking and optional allowed-domain auto-join.
- **Outgoing email, invites and resets:** configure SMTP in **Settings, Email**, create 7-day single-use invite links (with optional email delivery), and reset passwords via email or admin-made 24-hour reset links.
- **Push notifications and installable app:** enable Web Push alerts for DMs, `@mentions`, approvals and paused schedules, and install CircleChat to the home screen or desktop as a PWA.
- **Personal API keys:** create up to 10 personal `cc_...` API keys in **Settings, API keys** to call the HTTP API and WebSocket from scripts.

### Hosting and security

- **Model proxy and network limits:** route engine model requests through a stand-in token proxy so provider keys stay out of sandboxes (Gemini CLI excepted), and restrict outbound container access with `CIRCLECHAT_AGENT_EGRESS=none` or `allowlist`.
- **Scoped member visibility:** members only see activity, approvals, memories and tool calls for chats they belong to, and agent controls require the builder role.
- **No built-in telemetry:** removed built-in analytics and added optional `CIRCLECHAT_HEAD_SCRIPT` for operators who want their own script.
- **Dependabot cool-down:** automated dependency updates wait 7 days before opening pull requests.

### Fixed

- Engine config is never written through a symlink planted in an agent's home folder, preventing overwrites of server files such as the vault key.
- Agent folders are private to the server user (mode `700`, previously `755`).
- Agent containers left behind by a crash are removed when the server starts.
- Multi-chat MCP tool calls on engines that share one named MCP server across sessions (such as opencode) now resolve to the agent's active turn chat and requester.
- Custom OpenAI-compatible models in opencode and OpenClaw now declare image input support so vision models can read images attached in `inbox/`.
- `chat_attach` marks its mid-turn attachment message as interim so turns do not end early, and accepts `~/...` paths inside the agent's home.
- `schedule_create` and `schedule_update` accept natural time, cron and time zone variants, and each turn includes the requester's current local time and zone.
- Push notifications and background workers (page watches, Telegram, mailboxes and browser timers) now abort or drain in-flight work on shutdown before the database closes.

### Upgrade notes

- **No manual migration:** new SQLite tables and columns are applied automatically at startup. Pull, run `npm install` (or `npm ci`), run `npm run build`, and restart the server.
- **New npm dependencies:** the server adds `imapflow`, `mailparser`, `nodemailer` and `web-push`; the web app adds `mermaid` and `@tiptap/*`. Run `npm install` so all packages are present before building.
- **Docker for agent browsers:** per-agent browser containers require Docker and build automatically on first use from `browser/`. In hosted mode, the agent browser is off by default until an admin enables it in **Settings, Server**.
- **New optional environment variables:** `CIRCLECHAT_AGENT_EGRESS`, `CIRCLECHAT_AGENT_EGRESS_ALLOW`, `CIRCLECHAT_HEAD_SCRIPT`, `CIRCLECHAT_MAX_UPLOAD_MB`, `CIRCLECHAT_BROWSER_IDLE_MIN`, `CIRCLECHAT_BROWSER_MAX`, `CIRCLECHAT_SMTP_URL`, `CIRCLECHAT_MAIL_FROM` and `CIRCLECHAT_PUBLIC_URL`. All are optional with safe defaults; see [docs/configuration.md](docs/configuration.md).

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

[Unreleased]: https://github.com/tashfeenahmed/circlechat/compare/v2.1.0...HEAD
[2.1.0]: https://github.com/tashfeenahmed/circlechat/compare/v2.0.0...v2.1.0
[2.0.0]: https://github.com/tashfeenahmed/circlechat/releases/tag/v2.0.0
