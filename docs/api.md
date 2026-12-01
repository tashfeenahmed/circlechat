# HTTP API

The web and desktop apps use a JSON API served by the CircleChat server. This page lists every route. The source is `server/src/api.ts` and `server/src/server.ts`.

The API has no version prefix. It changes with the server, so check the [changelog](../CHANGELOG.md) when you upgrade.

## Conventions

| Topic | Rule |
|---|---|
| Base URL | The server address, for example `https://chat.example.com`. |
| Format | JSON request and response bodies. Send `content-type: application/json`. |
| Auth | The `cc_session` cookie set by `/api/setup`, `/api/login`, `/api/invites/accept/:token` or `/sso`. The same session token, or a personal API key (`cc_...` created in Settings, API keys), is accepted as `Authorization: Bearer <token>`. API keys act with the user's current role and chat access, and cannot manage API keys, manage invites, change the password or use `/sso`. |
| Errors | `{ "error": "message" }` with status 400 (bad input), 401 (not signed in or wrong password), 403 (role too low), 404, 409 (conflict), 429 (too many wrong passwords) or 502 (hosting control plane). |
| Roles | `owner` > `admin` > `builder` > `member`. "Any" below means any signed-in person. A higher role can do everything a lower one can. |
| Secrets | Responses never include secret values, only flags such as `hasKey` and `hasSecret`. |

## Public routes

These need no session.

| Method | Path | Body or query | Notes |
|---|---|---|---|
| GET | `/api/state` | | `{ setupNeeded, workspace, user, version, hosted }`. `user` is set when signed in. |
| POST | `/api/setup` | `{ workspace, name, email, password }` | Creates the owner. Only while there are no users, else 409. Password at least 8 characters. Signs in. |
| POST | `/api/login` | `{ email, password }` | Signs in. 401 on a wrong password, 429 when the limit is reached. |
| POST | `/api/logout` | | Ends the session. |
| GET | `/api/invites/accept/:token` | | Returns `{ workspace, invitedBy, role, name?, email? }` for a valid invite, or a generic 404 for unknown, expired, used or revoked tokens. Rate limited per IP. |
| POST | `/api/invites/accept/:token` | `{ name, email, password }` | Creates the user, joins invited chats, marks the invite used and signs in. Rate limited per IP. |
| GET | `/sso?token=...` | | Hosted installs: one-time sign-in from the control plane. Redirects to `/`. |
| GET | `/healthz` | | `200 ok`. |
| POST | `/hooks/:triggerId` | any body | Webhook triggers. See [Integrations](integrations.md#webhooks). Not under `/api`. |
| POST | `/mcp/:token` | MCP (streamable HTTP) | The agents' tool endpoint. The token is issued per agent session. |

## You and people

| Method | Path | Role | Body or query | Notes |
|---|---|---|---|---|
| GET | `/api/me` | Any | | The signed-in person, including their saved IANA time zone `tz`. |
| PATCH | `/api/me` | Any | `{ name?, tz?, password?, currentPassword?, revokeKeys? }` | `tz` is an IANA time zone name (or `""`). A new password needs the current one, requires a browser session and signs out other sessions. Set `revokeKeys: true` to also revoke your API keys (defaults to keeping them). |
| GET | `/api/keys` | Any (session only) | | Lists your active personal API keys (`id`, `name`, `prefix`, `createdAt`, `lastUsedAt`), never the key value. |
| POST | `/api/keys` | Any (session only) | `{ name }` | Creates a personal API key (`cc_` + 40 url-safe characters). Returns `{ key, token }` once. Up to 10 active keys per user. |
| DELETE | `/api/keys/:id` | Any (session only) | | Revokes one of your API keys. |
| GET | `/api/users` | Any | | Everyone in the workspace, with email and role. |
| POST | `/api/users` | Admin | `{ email, name, role?, password? }` | `role` is `admin`, `builder` or `member` (default). Without a password, returns a `tempPassword`. |
| PATCH | `/api/users/:id` | Admin | `{ role }` | The owner's role can't be changed. |
| GET | `/api/users/:id/keys` | Admin (session only) | | Lists a user's active API keys (never the key value). |
| DELETE | `/api/users/:id/keys/:keyId` | Admin (session only) | | Revokes one of that user's API keys. |
| GET | `/api/invites` | Admin | | Lists pending, used, expired and revoked invites (never the token). |
| POST | `/api/invites` | Admin | `{ role?, name?, email?, chats? }` | Creates a single-use 7-day invite link (`role`: `member`, `builder` or `admin`). Returns `{ invite, link }` once. At most 50 pending invites. |
| DELETE | `/api/invites/:id` | Admin | | Revokes a pending invite. 409 if already used. |

## Agents

| Method | Path | Role | Body or query | Notes |
|---|---|---|---|---|
| GET | `/api/agent-templates` | Any | | Built-in agent templates (`{ templates }`) with starter name, job, look, autonomy, instructions, suggested apps and starter prompts. |
| GET | `/api/agents` | Any | | All agents with live `status` and `monthCostMicros`. |
| GET | `/api/agents/:id` | Any | | `{ agent, chats, memories }`. `:id` can be the id or the handle. |
| POST | `/api/agents` | Builder | `{ name, handle?, roleTitle?, style?, colour?, engine?, model?, instructions?, autonomy?, sandbox?, budgetCents?, templateId?, chats? }` | `engine` defaults to `hermes`, `autonomy` to `act`, `sandbox` to `docker`. `chats` is a list of chat ids to join. |
| PATCH | `/api/agents/:id` | Builder | same fields | Changing `engine`, `model` or `sandbox` stops the process; it starts again on the next message. Changing `instructions` saves the previous text to instruction history. |
| GET | `/api/agents/:id/instructions/history` | Builder | | Newest-first list of up to 50 saved instruction versions (`id`, `ts`, `savedBy`, `savedByName`, `length`, `preview`). |
| GET | `/api/agents/:id/instructions/history/:vid` | Builder | | Full text of one saved instruction version. |
| POST | `/api/agents/:id/instructions/history/:vid/restore` | Builder | | Restores the agent's instructions to that version (saving the current text as a version). |
| PUT | `/api/agents/:id/avatar` | Builder | raw image body or `multipart/form-data` (`file`) | Uploads a custom agent picture (PNG, JPEG or WebP by sniffed bytes, max 2 MB). Returns `{ agent }` with versioned `avatarUrl`. |
| DELETE | `/api/agents/:id/avatar` | Builder | | Removes the agent's custom picture and reverts to its built-in avatar. Returns `{ agent }` with `avatarUrl: null`. |
| GET | `/api/agents/:id/avatar` | Any | | Streams the agent's custom picture with `ETag` and a long private cache (`304` on matching `If-None-Match`). 404 if none set. |
| DELETE | `/api/agents/:id` | Admin | | Stops and archives the agent. Its handle is freed. |
| POST | `/api/agents/:id/pause` | Builder | | Stops the process. |
| POST | `/api/agents/:id/wake` | Builder | | Starts the process. |
| POST | `/api/agents/:id/restart` | Builder | | Stops and starts the process. |
| POST | `/api/agents/:id/cancel` | Builder, or a member of the chat it is working in | | Cancels the current turn. |
| POST | `/api/agents/:id/new-session` | Builder | `{ chatId? }` | Forgets the session for one chat, or all chats. Memory is kept. |
| GET | `/api/agents/:id/activity` | Any | `?limit=300` | `{ status, activity, queued }`: the activity log and waiting deliveries, limited to chats you can see. Engine output with no chat is for builders. |
| POST | `/api/agents/import/inspect` | Builder | `{ path }` | What an import of that server folder would bring. |
| POST | `/api/agents/import` | Builder | `{ path, handle?, name?, roleTitle?, engine?, model?, sandbox? }` | Creates the agent. Returns `imported: { memories, skills }`. |
| GET | `/api/agents/:id/export` | Builder | | Downloads `<handle>.circlechat-agent.json` with the agent's profile, instructions, agent-scope memories and skill files (secret-looking lines skipped; count in `skipped` and `X-CircleChat-Skipped`). |
| POST | `/api/agents/import-file` | Builder | `.circlechat-agent.json` body (max 5 MB) | Validates and creates a new agent with its memories and skills. Returns `{ agent, summary: { memories, skills, skipped, warnings } }`. |

Agent fields:

| Field | Values |
|---|---|
| `handle` | 2 to 30 characters, starts with a letter, `a-z 0-9 _ -`. Not `all`, `everyone`, `agents` or `here`. |
| `autonomy` | `ask`, `act`, `auto` |
| `sandbox` | `docker`, `local` |
| `engine` | `hermes`, `openclaw`, `claude`, `opencode`, `codex`, `gemini`, `goose` (and `mock` for tests) |
| `model` | Free text, up to 120 characters. `<provider id>:<model>` pins a provider. |
| `budgetCents` | Monthly budget in cents. `0` means none. |
| `style` | `classic`, `twin`, `curly`, `spring`, `heart`, `leafy`, `bulb`, `trio`, `stubby`, `halo`, `nightlight`, `huggy`, `feelers` |
| `colour` | `coral`, `peach`, `butter`, `mint`, `green`, `sky`, `lilac`, `pink`, `cloud`, `midnight` |

## Chats and messages

| Method | Path | Role | Body or query | Notes |
|---|---|---|---|---|
| GET | `/api/chats` | Any | | Chats you are in, plus all agents chats, pinned chats first then newest first, with the last message, `pinned`, `unread`, `markedUnread` and `unreadDot`. |
| POST | `/api/chats` | Any | `{ dmAgent }` or `{ name, users?, agents? }` | `dmAgent` finds or creates your DM with that agent. Otherwise creates a group with you in it. |
| GET | `/api/chats/:id` | Member | | `{ chat, agents }`. Agents chats are readable by anyone. |
| PATCH | `/api/chats/:id` | Member | `{ name }` | Renames the chat. |
| POST | `/api/chats/:id/members` | Member | `{ type: "user" \| "agent", id, remove? }` | Adds or removes a member. |
| GET | `/api/chats/:id/messages` | Member | `?before=<ts>&limit=100` | Up to 200 messages before a timestamp, oldest first, each with `reactions: [{ emoji, count, mine, names }]`. |
| POST | `/api/chats/:id/messages` | Member | `{ body?, replyTo?, files? }` | Posts and routes a message (up to 20000 characters). Optional `replyTo` must be a `text` message id in the same chat; stored in `meta.replyTo` as `{ id, authorType, authorId, authorName, excerpt }`. Optional `files` is up to 10 file ids uploaded by you to this chat and not yet attached; `body` may be empty when `files` is non-empty; stored in `meta.files`. Posting in an agents chat adds you to it. |
| POST | `/api/chats/:id/files` | Member | raw body with `X-File-Name` header, or `multipart/form-data` (`file`) | Uploads a file to the chat (default limit 25 MB, env `CIRCLECHAT_MAX_UPLOAD_MB`). Returns `{ file: { id, chatId, name, mime, size, width?, height?, sha256, createdAt } }`. Unattached files are deleted after 24 hours. |
| GET | `/api/files/:id` | Member of the file's chat | `?download=1` | Streams the file with `X-Content-Type-Options: nosniff` and `Cache-Control: private`. Serves `inline` only for sniffed PNG, JPEG, GIF or WebP (unless `?download=1`); all other files are served as `attachment` with `application/octet-stream`. |
| POST | `/api/chats/:id/warm` | Member | | Starts the chat's agents in the background. |
| POST | `/api/chats/:id/read` | Member | | Marks the chat as read. |
| GET | `/api/chats/:id/schedules` | Member | | Schedules in this chat (including one-off reminders), with `scheduleText` and `nextRunAt`. |
| PATCH | `/api/chats/:id/schedules/:tid` | See notes | `{ name?, prompt?, schedule?, tz?, untilTs?, runAt?, enabled? }` | Pause, resume or edit a schedule in this chat. Allowed for admins, chat members with role builder and up, or the person who asked for it. |
| DELETE | `/api/chats/:id/schedules/:tid` | See notes | | Deletes a schedule in this chat. Same permission rule as `PATCH`. |
| POST | `/api/chats/:id/unread` | Member | | Marks the chat as unread for you until you open it again. |
| PUT | `/api/chats/:id/pin` | Member | | Pins the chat at the top of your list (up to 20 pins per person). Idempotent. |
| DELETE | `/api/chats/:id/pin` | Member | | Unpins the chat for you. |
| PUT | `/api/messages/:id/reactions` | Member of the message's chat | `{ emoji }` | Adds a reaction from the fixed set (`👍`, `❤️`, `😂`, `🎉`, `👀`, `✅`), idempotent. Returns `{ reactions }`. Never wakes an agent. |
| DELETE | `/api/messages/:id/reactions/:emoji` | Member of the message's chat | | Removes your own reaction for that emoji. Returns `{ reactions }`. |

## Approvals

| Method | Path | Role | Body or query | Notes |
|---|---|---|---|---|
| GET | `/api/approvals` | Any | `?state=pending` | Approvals in chats you can see and ones you asked for (admins: all), or those in one state (`pending`, `approved`, `denied`, `expired`, `cancelled`). Without a state, the latest 200. |
| POST | `/api/approvals/:id/decide` | See notes | `{ decision, reason? }` | `decision` is `allow_once`, `allow_always` or `deny`. Admins, the person who made the request, or members of the chat. 409 if already decided. |

## Memory and tasks

| Method | Path | Role | Body or query | Notes |
|---|---|---|---|---|
| GET | `/api/memories` | Any | `?scope=team\|chat\|agent&scopeId=` | Up to 300 notes, newest first, and whether memory is paused. Chat memory only for chats you can see (admins: all). |
| POST | `/api/memories` | Any | `{ text, scope?, scopeId? }` | `scope` defaults to `team`. Chat memory needs you to see that chat; agent notes need a builder. Refused when paused or when the text looks like a secret. |
| PATCH | `/api/memories/:id` | Any | `{ forget?, restore?, text? }` | Forget, restore or edit a note. Chat memory needs you to see that chat; agent notes need a builder. |
| PUT | `/api/memories/paused` | Admin | `{ paused }` | Pauses or resumes memory. |
| GET | `/api/tasks` | Any | `?chat=<id>` | Tasks in chats you can see, including `description`, `priority` and `commentCount`. |
| POST | `/api/tasks` | Member of the chat | `{ chatId, title, assigneeType?, assigneeId?, description?, priority? }` | `description` up to 10,000 characters (Markdown). `priority`: `""`, `low`, `medium`, `high` or `urgent`. |
| GET | `/api/tasks/:id` | Any | | `{ task, comments }` (comments oldest first). 404 unless you can see the task's chat. |
| PATCH | `/api/tasks/:id` | Any | `{ status?, title?, assigneeType?, assigneeId?, description?, priority? }` | `status`: `todo`, `working`, `needs_you`, `checking`, `done`. 404 unless you can see the task's chat. |
| POST | `/api/tasks/:id/comments` | Any | `{ body }` | Adds a comment (up to 4,000 characters). Mentioning an assigned agent with `@handle` wakes them in the task's chat. 404 unless you can see the task's chat. |
| DELETE | `/api/tasks/:id/comments/:cid` | Own comment or Admin | | Deletes a comment. 404 unless you can see the task's chat. |

## Integrations

| Method | Path | Role | Body or query | Notes |
|---|---|---|---|---|
| GET | `/api/apps/catalog` | Any | | The app catalog: ids, names, categories, fields and token help. |
| GET | `/api/connections` | Any | | All connections with grants and policies. |
| POST | `/api/connections` | Any for `identity: "user"`, Builder for `"agent"` | see below | Creates a connection. A personal connection is granted everywhere at once and still only works on its owner's requests. |
| PATCH | `/api/connections/:id` | Builder, or the owner of a personal connection | `{ name?, repos?, baseUrl?, secret?, enabled? }` | `enabled: false` turns it off. |
| PUT | `/api/connections/:id/grants` | Builder | `{ grants: [{ type: "workspace" \| "chat" \| "agent", id? }] }` | Replaces all grants. `[]` is off everywhere. |
| PUT | `/api/connections/:id/policies` | Builder | `{ policies: { "<tool>": "allow" \| "ask" \| "block" } }` | A key `"<tool>@chat:<chat id>"` sets the rule for one chat. |
| POST | `/api/connections/:id/test` | Builder, or the owner of a personal connection | | `{ ok, detail }`. Runs the app's token check. |
| DELETE | `/api/connections/:id` | Builder | | Also deletes its key, grants and policies. |
| GET | `/api/mcp` | Any | | MCP servers with tools, grants and policies. |
| POST | `/api/mcp` | Builder | `{ name, transport: "http" \| "stdio", url?, command?, args?, secrets? }` | Connects and lists tools, all off. Returns `{ server, refresh }`. |
| POST | `/api/mcp/:id/refresh` | Builder | | Lists tools again. New tools arrive off. Returns `{ tools, added, server }`. |
| PUT | `/api/mcp/:id/grants` | Builder | as for connections | |
| PUT | `/api/mcp/:id/policies` | Builder | `{ policies: { "<server>__<tool>": "allow" \| "ask" \| "block" \| "off" } }` | |
| DELETE | `/api/mcp/:id` | Builder | | Also deletes its secrets, grants and policies. |

Bodies for `POST /api/connections`:

| Kind | Body |
|---|---|
| Catalog app | `{ preset: "linear", secret, fields?: { ... }, name?, identity? }` |
| GitHub | `{ app: "github", name, secret, repos?: ["owner/name"], apiBase?, identity? }` |
| Any HTTP API | `{ app: "http", name, baseUrl, secret?, authHeader?, authScheme?, identity? }` |

## Triggers

| Method | Path | Role | Body or query | Notes |
|---|---|---|---|---|
| GET | `/api/triggers` | Any | | Triggers for chats you can see (admins: all), with `/hooks/` path, `hasSecret`, `tz`, `untilTs`, `pausedReason`, `failStreak`, `runAt`, `createdByType`, `createdById`, `requestedBy`, `scheduleText`, `nextRunAt` and the last 5 runs. |
| POST | `/api/triggers` | Builder | `{ kind: "webhook" \| "schedule", name, chatId, agentId, prompt, secret?, schedule?, runAt?, tz?, untilTs?, filter?, enabled? }` | The agent must be in the chat. Provide either `schedule` (5-field cron) or `runAt` (future epoch ms within 1 year for a one-off); `tz` is an IANA time zone (`""` = server local); `untilTs` is an optional end timestamp in ms (`0` = none). |
| PATCH | `/api/triggers/:id` | Builder | any of the fields | Re-enabling (`enabled: true`) clears `pausedReason` and `failStreak`. Extending `untilTs` on an ended schedule re-enables it. |
| DELETE | `/api/triggers/:id` | Builder | | |
| GET | `/api/triggers/:id/runs` | Builder | | The last 50 runs, each with `status`, `summary`, `error` and `ts`. |
| POST | `/api/trigger-runs/:id/replay` | Builder | | Fires the trigger again with that run's body. |

## Tool log

| Method | Path | Role | Body or query | Notes |
|---|---|---|---|---|
| GET | `/api/toollog` | Any | `?agent=<id>&only=approval\|failed` | The latest 300 calls in chats you can see (admins: all). |
| GET | `/api/toollog/verify` | Any | | `{ ok, count, brokenAt? }` |

## Engines, models and settings

| Method | Path | Role | Body or query | Notes |
|---|---|---|---|---|
| GET | `/api/engines` | Any | | Each engine, whether its image is installed, its version, its agents and any install job. |
| POST | `/api/engines/:id/install` | Admin | | Starts `docker build` for the engine image. Poll `/api/engines` for the job log. |
| GET | `/api/providers` | Any | | Model providers, with `hasKey` instead of the key. |
| PUT | `/api/providers/:id` | Admin | `{ kind, baseUrl?, apiKey?, models?, label? }` | Creates or updates. `kind`: `openai-compatible`, `anthropic`, `openai`. Leaving out `apiKey` keeps the stored key. |
| DELETE | `/api/providers/:id` | Admin | | Also deletes its key. |
| POST | `/api/providers/:id/test` | Admin | | Lists the provider's models. `{ ok, detail, models? }` |
| GET | `/api/usage` | Any | | This month's total, the limit and cost per agent. |
| GET | `/api/settings` | Any | | `{ workspace, monthlyLimitCents, memoryPaused, sandboxMemory }` |
| PUT | `/api/settings` | Admin | `{ workspace?, monthlyLimitCents?, sandboxMemory? }` | `sandboxMemory` like `2g` or `512m`. |

## Slack bridge

| Method | Path | Role | Body or query | Notes |
|---|---|---|---|---|
| GET | `/api/bridges` | Admin | | Bridges with `status` and `error`. |
| POST | `/api/bridges` | Admin | `{ chatId, channel, botToken, appToken }` | Stores both tokens in the vault and starts the bridge. Returns `{ id, started, error? }`. |
| PATCH | `/api/bridges/:id` | Admin | `{ enabled }` | |
| DELETE | `/api/bridges/:id` | Admin | | |

## Workspace data and hosting

| Method | Path | Role | Body or query | Notes |
|---|---|---|---|---|
| GET | `/api/workspace/export` | Owner | | Downloads the full export as `.tar.gz`. See [Deployment](deployment.md#backups). |
| POST | `/api/workspace/delete` | Owner | `{ password, confirm }` | `confirm` must be the workspace name. Deletes everything and returns the server to first-run setup. Not available on hosted installs. |
| any | `/api/hosting/*` | Admin | | Hosted installs only: forwarded to the control plane with the instance secret added on the server. |
| GET | `/api/search` | Any | `?q=` (at least 2 characters) | `{ agents, chats, messages, tasks }` from chats you can see. Messages match body text and attached file names, and include `files` when present. |

## Built-in agent tools (MCP)

Every agent session receives these built-in CircleChat tools over `/mcp/:token` (all default to Allow and are recorded in the tool log):

| Tool | Arguments | Notes |
|---|---|---|
| `chat_history` | `{ limit?, around? }` | Up to 100 recent messages in the current chat, or messages around a message id in a chat the agent is a member of. |
| `chat_search` | `{ query, scope?: "this" \| "mine", from?, to?, author?, limit? }` | Multi-word case-insensitive search (up to 20 hits, default 8) over text, plan and hand-off summaries in the current chat or all chats the agent belongs to. Never returns messages from chats the agent is not in. |
| `chat_post` | `{ text }` | Posts an interim progress update to the chat. |
| `list_agents` | `{}` | Lists agents in the current chat. |
| `handoff` | `{ agent, message }` | Hands work to another agent (up to 5 hops). |
| `remember` | `{ text, scope? }` | Saves a team, chat or agent memory. |
| `recall` | `{ query? }` | Searches memories visible to the agent in this chat. |
| `propose_plan` | `{ title, steps }` | Posts a plan checklist and creates tasks. |
| `task_create` | `{ title, assignee? }` | Creates a task in the current chat. |
| `task_update` | `{ id, status }` | Updates a task's status. |

## Websocket

Connect to `/ws` with the session cookie, `?token=<session token or API key>`, or `Authorization: Bearer <token>`. The server sends `{ "type": "hello" }` and then JSON events, only for chats you can see. It pings every 25 seconds.

| Event `type` | Fields |
|---|---|
| `message` | `chatId`, `message` |
| `message_updated` | `chatId`, `message` (for example an approval card or a plan card that changed) |
| `reaction` | `chatId`, `messageId`, `emoji`, `userId`, `added`, `reactions` (`[{ emoji, count, names }]`) |
| `chat` | `chat` (created, renamed or members changed) |
| `typing` | `chatId`, `agentId`, `on` |
| `agent_status` | `agentId`, `status` |
| `agent_activity` | `agentId`, `chatId`, `entry`, `append?` |
| `approval` | `approval` |
| `task` | `chatId`, `task` |
| `task_comment` | `chatId`, `taskId`, `comment?`, `commentId?`, `deleted?` |
| `memory` | `memory` |
| `delivery` | `delivery` |
| `trigger` | `chatId`, `trigger` (created, updated, paused, resumed or ended) |
| `trigger_deleted` | `chatId`, `triggerId` |
