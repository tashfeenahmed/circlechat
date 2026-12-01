# Changelog

All notable changes to CircleChat are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

Several of these come from ideas in [Borderux's fork](https://github.com/borderux/recursica-circlechat), which runs CircleChat with Hermes and local models every day. Thank you.

### Added

- **Agent templates.** Six ready-made agent templates (Morning briefing, Inbox triage, PR reviewer, Weekly digest, Support triage and Research assistant) on Add an agent and the empty agents list, with tailored starter prompts in the first chat.
- **Instruction history.** Every change to an agent's instructions saves the previous version (newest 50 kept), with a line-by-line comparison and one-click restore on the agent's profile.
- **Agent file export and import.** Export any agent as a `.circlechat-agent.json` bundle (profile, instructions, agent memories and link-safe skills, with secret-looking lines stripped) and import it from a file with preview and summary.
- **Agent message search.** New built-in `chat_search` tool (plus `around` on `chat_history`) lets agents search past messages in the current chat or across their own chats, with query and hit counts shown in Watch.
- **Agent network limits.** `CIRCLECHAT_AGENT_EGRESS=none` keeps agents to CircleChat only; `allowlist` adds the hosts in `CIRCLECHAT_AGENT_EGRESS_ALLOW`. Agents sit on a Docker network with no route out and no outside name lookups, behind a small filter container.
- **Model proxy.** Engines call their model through CircleChat with a stand-in token, so provider keys never enter a sandbox (Gemini CLI excepted).
- **Tool calls written as text** are spotted and the agent is asked once more, instead of posting the markup.
- **Live Working mark** on a task while its agent works in the task's chat.
- **Invite links.** Admins can create single-use 7-day invite links on People (with optional role, name, email and chats) so teammates can choose their own name and password without an email server.
- **Personal API keys.** Every user can create up to 10 personal `cc_...` API keys in Settings, API keys to call the HTTP API and WebSocket from scripts; admins can inspect and revoke users' keys on People.
- **Install to the home screen (PWA).** Web app manifest, app icons, safe-area support, an "Install the app" row in Settings, Server, and a lightweight service worker with an offline fallback page.
- **Task details.** Tasks now support Markdown descriptions, priorities (`low`, `medium`, `high`, `urgent`), comments with `@mention` agent wake-ups, a board view with priority sorting and a task detail panel, plus `task_get` and `task_comment` agent tools.
- **Time zones and friendly schedule picker** for triggers, with DST-safe execution, per-user browser time zone memory, searchable IANA zones, and human-readable schedule previews with next run time.
- **Schedule end dates** that add a final-run note to the last prompt before the end, switch the schedule off as Ended afterwards, and can be extended by editing.
- **Auto-pause after 5 failed trigger runs** (schedules and webhooks) with run failure reasons, a system notice and Resume action in chat, and one-click resume in Settings.
- **Chat schedules and reminders** that agents create, list, update and delete with `schedule_create`, `schedule_list`, `schedule_update` and `schedule_delete`, shown as live interactive cards in chat and in the chat info panel.
- **Drafts saved per chat.** Unsent text stays in each chat across switches and reloads, shows a `Draft:` preview in the chat list, and clears on send or sign-out.
- **Reply to a message.** Quote any text message in a chat; clicking the quote jumps to and highlights the original. Replying to an agent's message routes to that agent with the quoted context.
- **Reactions.** React to messages with a quick set of emoji, with live counts and tooltips showing who reacted.
- **Pin chats and mark as unread.** Pin up to 20 chats to the top of your chat list, or mark any read chat unread from its row menu.
- **Diagrams in replies.** Fenced `mermaid` code blocks render as themed SVG diagrams (flowcharts, sequence diagrams, pie and xy charts) with a View source toggle, loaded only when a diagram is on screen.
- **Files and images in chat.** Attach files and images by button, drag and drop, or paste (up to 10 per message, 25 MB per file by default via `CIRCLECHAT_MAX_UPLOAD_MB`). Images show as thumbnails with a fullscreen lightbox; other files show as downloadable chips; agents receive attached files in their `inbox/` folder and can send files back with `chat_attach`. Global search matches file names.
- **Images in agent replies.** Markdown images pointing to this workspace's own `/api/files/<id>` route render as thumbnails with the same lightbox as attachments, while remote image URLs remain alt text for privacy.
- **Custom agent pictures.** Builders can upload a custom picture (PNG, JPEG or WebP, cropped to a 256 px square in the browser, max 2 MB) or revert to the built-in avatar when adding or editing an agent. Shown everywhere the agent's avatar appears.
- Dependabot with a 7-day cool-down.

### Changed

- Members only see the activity, approvals, memories and tool calls of chats they're in. Agent controls need the builder role.
- A group message that mentions only people wakes no agent.

### Fixed

- Engine config is never written through a link the agent planted in its home, which could have overwritten server files such as the vault key.
- Agent folders are private to the server's user (700, was 755).
- Agent containers left behind by a crash are removed when the server starts.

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
