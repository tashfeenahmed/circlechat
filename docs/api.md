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
| GET | `/api/state` | | `{ setupNeeded, workspace, user, version, emailReset, hosted }`. `user` is set when signed in. |
| GET | `/api/auth/options` | | Returns `{ emailReset, providers }` indicating whether self-service password reset emails are configured and which OAuth sign-in buttons (`"google" \| "microsoft"`) are enabled (empty before first-run setup). |
| POST | `/api/setup` | `{ workspace, name, email, password }` | Creates the owner. Only while there are no users, else 409. Password at least 8 characters. Signs in. |
| POST | `/api/login` | `{ email, password }` | Signs in. 401 on a wrong password, 429 when the limit is reached. |
| POST | `/api/logout` | | Ends the session. |
| POST | `/api/auth/forgot` | `{ email }` | Always returns `{ ok: true }` in constant time (no user enumeration). Emails a 1-hour reset link when the user exists and outgoing email is configured (at most 3 per user per hour). Rate limited per IP. |
| GET | `/api/auth/reset/:token` | | Returns `{ name, email, workspace }` for a valid reset token, or a generic 404. Rate limited per IP. |
| POST | `/api/auth/reset/:token` | `{ password }` | Sets the new password (at least 8 characters, works for OAuth-only accounts too), marks the token used, signs out all existing sessions, keeps personal API keys, and signs in. Rate limited per IP. |
| GET | `/api/invites/accept/:token` | | Returns `{ workspace, invitedBy, role, name?, email? }` for a valid invite, or a generic 404 for unknown, expired, used or revoked tokens. Rate limited per IP. |
| POST | `/api/invites/accept/:token` | `{ name, email, password }` | Creates the user, joins invited chats, marks the invite used and signs in. Rate limited per IP. |
| GET | `/api/oauth/:provider/login` | `?invite=<token>` | Starts OAuth 2.0 PKCE sign-in (or invite acceptance when `invite` is passed) for `google` or `microsoft`. Sets a short-lived `HttpOnly` browser-binding cookie and redirects to the provider. |
| GET | `/api/oauth/:provider/callback` | `?code=&state=` | Unified OAuth 2.0 callback for sign-in, invite acceptance, app connections and OAuth agent mailboxes. Verifies single-use state, browser-binding cookie, PKCE verifier and RS256 ID token. |
| GET | `/api/catalog/callback` | `?state=` | Callback for Composio Connect Link OAuth app connections. Verifies single-use state and `HttpOnly` `cc_cat_bind` cookie, checks connected account status, loads tools and redirects to `/settings/apps`. |
| GET | `/api/public/pages/:token` | | Read-only shared page: returns only `{ title, icon, body, updatedAt, workspace }`, or a generic 404 when unknown, archived, revoked or disabled by an admin. Rate limited per IP, `Cache-Control: no-store`, `X-Robots-Tag: noindex`. |
| GET | `/api/public/pages/:token/files/:id` | | Streams an inline image (`png`, `jpeg`, `gif`, `webp`) referenced by that shared page's body (and belonging to the page's chat, or a chat the sharer can see for workspace pages). Generic 404 otherwise. Rate limited per IP. |
| GET | `/sso?token=...` | | Hosted installs: one-time sign-in from the control plane. Redirects to `/`. |
| GET | `/healthz` | | `200 ok`. |
| POST | `/hooks/:triggerId` | any body | Webhook triggers. See [Integrations](integrations.md#webhooks). Not under `/api`. |
| POST | `/mcp/:token` | MCP (streamable HTTP) | The agents' tool endpoint. The token is issued per agent session. |

## You and people

| Method | Path | Role | Body or query | Notes |
|---|---|---|---|---|
| POST | `/api/me/sign-out-others` | Any (session only) | | Ends your other sessions and their open connections. Returns `{ signedOut }`. |
| GET | `/api/me` | Any | | The signed-in person, including their saved IANA time zone `tz`, `hasPassword`, and linked `authProviders`. |
| PATCH | `/api/me` | Any | `{ name?, tz?, password?, currentPassword?, revokeKeys? }` | `tz` is an IANA time zone name (or `""`). A new password needs the current one, requires a browser session and signs out other sessions (OAuth-only accounts without a password get a clear error pointing to admin reset links). Set `revokeKeys: true` to also revoke your API keys (defaults to keeping them). |
| GET | `/api/keys` | Any (session only) | | Lists your active personal API keys (`id`, `name`, `prefix`, `createdAt`, `lastUsedAt`), never the key value. |
| POST | `/api/keys` | Any (session only) | `{ name }` | Creates a personal API key (`cc_` + 40 url-safe characters). Returns `{ key, token }` once. Up to 10 active keys per user. |
| DELETE | `/api/keys/:id` | Any (session only) | | Revokes one of your API keys. |
| GET | `/api/users` | Any | | `users`: everyone who works here now, with email and role. `former`: people who left (with `leftAt`), only for their names next to old work. |
| POST | `/api/users` | Admin | `{ email, name, role?, password? }` | `role` is `admin`, `builder` or `member` (default). Without a password, returns a `tempPassword`. |
| PATCH | `/api/users/:id` | Admin | `{ role }` | The owner's role can't be changed. |
| DELETE | `/api/users/:id` | Admin (session only) | | Removes a person from the workspace at once: sessions, API keys, live connections, push devices, reset links and the invites they made end, and the schedules they asked for are paused. What they made stays under their name. Not for the owner, yourself or a higher role. An invite to the same address brings the same person back. Returns `{ ok, paused }`. |
| GET | `/api/users/:id/keys` | Admin (session only) | | Lists a user's active API keys (never the key value). |
| DELETE | `/api/users/:id/keys/:keyId` | Admin (session only) | | Revokes one of that user's API keys. |
| POST | `/api/users/:id/reset-link` | Admin (session only) | | Creates a single-use 24-hour password reset link (`/reset/<token>`, works for OAuth-only accounts too) and returns `{ link, expiresAt }` once (cancels older unused links). Admins cannot create a reset link for the owner or a higher role. |
| GET | `/api/invites` | Admin (session only) | | Lists pending, used, expired and revoked invites (never the token), including `emailedAt`. |
| POST | `/api/invites` | Admin (session only) | `{ role?, name?, email?, chats?, send? }` | Creates a single-use 7-day invite link (`role`: `member`, `builder` or `admin`). Returns `{ invite, link }` once. At most 50 pending invites. Set `send: true` with an email address (when outgoing email is configured) to email the link and record `emailedAt`. |
| DELETE | `/api/invites/:id` | Admin (session only) | | Revokes a pending invite. 409 if already used. |
| GET | `/api/push/key` | Any (session only) | | Returns `{ publicKey }`, generating and storing VAPID keys on first use. |
| GET | `/api/push` | Any (session only) | | Lists your subscribed push devices (`id`, `label`, `createdAt`, `lastOkAt`). |
| POST | `/api/push/subscribe` | Any (session only) | `{ endpoint, keys: { p256dh, auth } }` | Registers or updates a Web Push subscription (https endpoint required, at most 10 per user, oldest dropped). |
| DELETE | `/api/push/:id` | Any (session only) | | Removes one of your subscribed push devices. |
| POST | `/api/push/test` | Any (session only) | | Sends a test push notification (`Notifications are on`) to your subscribed devices. Rate limited. |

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
| POST | `/api/agents/:id/cancel` | Builder, or a member of the chat it is working in | | Stops the current turn. The chat gets a line that says so. |
| POST | `/api/agents/:id/new-session` | Builder | `{ chatId? }` | Forgets the session for one chat, or all chats. Memory is kept. |
| GET | `/api/agents/:id/activity` | Any | `?limit=300` | `{ status, activity, queued }`: the activity log and waiting deliveries, limited to chats you are in, also for admins. Engine output with no chat is for builders. |
| GET | `/api/agents/:id/browser` | In the chat the browser was last used in (no exception for admins). Builder when it was never used in a chat | | `{ status, availability, logins, actions }`: live browser status (including `currentAction` and `needsPerson`), workspace availability, saved logins shared with this agent (never secrets), and up to 15 recent browser actions. |
| POST | `/api/agents/:id/browser/start` | As above | | Starts the agent's browser container if stopped. Returns `{ status }`. |
| POST | `/api/agents/:id/browser/stop` | Builder | | Stops the agent's browser container. Returns `{ status }`. |
| POST | `/api/agents/:id/browser/clear` | Builder | | Stops the browser and deletes its persistent profile volume (cookies and sign-ins). Returns `{ status }`. |
| POST | `/api/agents/:id/browser/control` | As above. A person who holds control may always give it back | `{ action: "take" \| "release" }` | Acquires or releases the exclusive human control lock. 409 if someone else holds control. |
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
| GET | `/api/chats` | Any | | Chats you are in, plus the chats between agents that belong to them, pinned chats first then newest first, with the last message, `pinned`, `unread`, `markedUnread` and `unreadDot`, plus `hasSentMessages` (whether you have sent a message anywhere). |
| POST | `/api/chats` | Any | `{ dmAgent }` or `{ name, users?, agents? }` | `dmAgent` finds or creates your DM with that agent. Otherwise creates a group with you in it. |
| GET | `/api/chats/:id` | Member | | `{ chat, agents, startersHidden, hasSentMessage }`. Agents chats are readable by anyone. |
| PATCH | `/api/chats/:id` | Member | `{ name }` | Renames the chat. |
| POST | `/api/chats/:id/members` | Member | `{ type: "user" \| "agent", id, remove? }` | Adds or removes a member, yourself too. The chat says who came or went. |
| GET | `/api/chats/:id/messages` | Member | `?before=<ts>&limit=100` | Up to 200 messages before a timestamp, oldest first, each with `reactions: [{ emoji, count, mine, names }]`. |
| POST | `/api/chats/:id/messages` | Member | `{ body?, replyTo?, files? }` | Posts and routes a message (up to 20000 characters). Optional `replyTo` must be a `text` message id in the same chat; stored in `meta.replyTo` as `{ id, authorType, authorId, authorName, excerpt }`. Optional `files` is up to 10 file ids uploaded by you to this chat and not yet attached; `body` may be empty when `files` is non-empty; stored in `meta.files`. Posting in an agents chat adds you to it. |
| POST | `/api/chats/:id/files` | Member | raw body with `X-File-Name` header, or `multipart/form-data` (`file`) | Uploads a file to the chat (default limit 25 MB, env `CIRCLECHAT_MAX_UPLOAD_MB`). Returns `{ file: { id, chatId, name, mime, size, width?, height?, sha256, createdAt } }`. Unattached files are deleted after 24 hours. |
| GET | `/api/files` | Any | `?chat=&type=image\|document\|spreadsheet\|pdf\|archive\|other&kind=image\|document\|other&from=user\|agent&sender=user:<id>\|agent:<id>&since=<ms\|today\|7d\|30d\|year>&sort=modified\|name\|size&dir=asc\|desc&q=&before=&limit=` | Lists attached files from chats you are a member of (plus agents chats; admins get no extra access), up to 60 per page with `{ files, nextCursor, chats, senders }`. Supports server-side sorting (`modified` default desc, `name`, `size`) with sort-aware keyset paging via `before`, Drive-style `type` buckets (`fileType` on each file), specific `sender`, and `since` time cutoff. Deleted messages' files are excluded. |
| GET | `/api/files/:id` | Member of the file's chat | `?download=1` | Streams the file with `X-Content-Type-Options: nosniff` and `Cache-Control: private`. Serves `inline` only for sniffed PNG, JPEG, GIF or WebP (unless `?download=1`); all other files are served as `attachment` with `application/octet-stream`. |
| GET | `/api/files/:id/view` | Member of the file's chat | | An `.html` file (up to 10 MB) as a page, for the preview in the app. Sent with `Content-Security-Policy: sandbox allow-scripts …; default-src 'none'; connect-src 'none'`, so it has an origin of its own, no session and no network. Other files give 400. |
| POST | `/api/chats/:id/warm` | Member | | Starts the chat's agents in the background. |
| POST | `/api/chats/:id/read` | Member | | Marks the chat as read. |
| GET | `/api/chats/:id/schedules` | Member | | Schedules in this chat (including one-off reminders), with `scheduleText` and `nextRunAt`. |
| PATCH | `/api/chats/:id/schedules/:tid` | See notes | `{ name?, prompt?, schedule?, tz?, untilTs?, runAt?, enabled? }` | Pause, resume or edit a schedule in this chat. Allowed for admins, chat members with role builder and up, or the person who asked for it. |
| DELETE | `/api/chats/:id/schedules/:tid` | See notes | | Deletes a schedule in this chat. Same permission rule as `PATCH`. |
| POST | `/api/chats/:id/unread` | Member | | Marks the chat as unread for you until you open it again. |
| PUT | `/api/chats/:id/pin` | Member | | Pins the chat at the top of your list (up to 20 pins per person). Idempotent. |
| DELETE | `/api/chats/:id/pin` | Member | | Unpins the chat for you. |
| POST | `/api/chats/:id/starters/hide` | Member | | Hides the first-message starter tasks in this chat for you (remembered per person and chat). Idempotent. |
| PUT | `/api/messages/:id/reactions` | Member of the message's chat | `{ emoji }` | Adds a reaction from the fixed set (`👍`, `❤️`, `😂`, `🎉`, `👀`, `✅`), idempotent. Returns `{ reactions }`. Never wakes an agent. |
| DELETE | `/api/messages/:id/reactions/:emoji` | Member of the message's chat | | Removes your own reaction for that emoji. Returns `{ reactions }`. |

## Approvals

| Method | Path | Role | Body or query | Notes |
|---|---|---|---|---|
| GET | `/api/approvals` | Any | `?state=pending` | Approvals in chats you can see and ones you asked for (admins: all), or those in one state (`pending`, `approved`, `denied`, `expired`, `cancelled`). Without a state, the latest 200. |
| POST | `/api/approvals/:id/decide` | See notes | `{ decision, reason? }` | `decision` is `allow_once`, `allow_always` or `deny`. Admins, the person who made the request, or members of the chat. 409 if already decided. A card for a skill can only be saved by Builder or Admin, only with `allow_once`, and takes `skill: { name?, title?, description?, body?, files? }` with changes made first. |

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
| DELETE | `/api/tasks/:id` | Any | | Deletes a task. 404 unless you can see its chat. |
| DELETE | `/api/tasks/:id/comments/:cid` | Own comment or Admin | | Deletes a comment. 404 unless you can see the task's chat. |

## Pages

Pages are living Markdown documents and dashboards (supporting tables, `chart`, `mermaid` and `callout` fenced blocks). Any member who can see a page may edit it and comment on it. Pages with `scope: "chat"` are visible to members of that chat (and admins); pages with `scope: "workspace"` are visible to everyone in the workspace. Limits: title 200 characters, body 200,000 characters, 500 pages per workspace (archived pages count), comment 4,000 characters, newest 100 versions kept per page.

| Method | Path | Role | Body or query | Notes |
|---|---|---|---|---|
| GET | `/api/pages` | Any | `?chat=&q=&archived=` | Visible pages (`archived=1` for archived, `all` for both), newest updated first. |
| POST | `/api/pages` | Any | `{ title, body?, icon?, chatId?, scope?, note? }` | `icon` is one emoji or `""`. `scope` is `"chat"` (default when `chatId` is set) or `"workspace"`. |
| GET | `/api/pages/:id` | Can see page | | `{ page, comments, publicPagesEnabled }`. 404 unless you can see the page. |
| PATCH | `/api/pages/:id` | Can see page | `{ title?, icon?, body?, scope?, archived?, baseVersion?, note? }` | Any member who can see the page may edit it. Returns 409 with `{ error, current }` if `baseVersion` does not match the current version. Consecutive edits by the same author within 5 minutes of their own latest unnoted version replace that version instead of adding a new one, unless a `note` is given. |
| DELETE | `/api/pages/:id` | Creator or Admin | | Deletes the page, its versions and its comments. |
| GET | `/api/pages/:id/versions` | Can see page | | Newest-first list of up to 100 saved versions (`n`, `title`, `authorName`, `note`, `ts`, `length`, `preview`). |
| GET | `/api/pages/:id/versions/:n` | Can see page | | Full text (`title`, `body`) of version `n`. |
| POST | `/api/pages/:id/restore` | Can see page | `{ n }` | Restores `title` and `body` from version `n` as a new version. |
| POST | `/api/pages/:id/comments` | Can see page | `{ body }` | Adds a comment (up to 4,000 characters). Mentioning an agent with `@handle` wakes them in the page's chat with the page title and comment. |
| PATCH | `/api/pages/:id/comments/:cid` | Can see page | `{ resolved }` | Resolves (`true`) or reopens (`false`) a comment. |
| DELETE | `/api/pages/:id/comments/:cid` | Own comment or Admin | | Deletes a comment. |
| POST | `/api/pages/:id/share` | Builder or page creator | | Creates a read-only public link `<origin>/p/<token>` (32 random bytes, SHA-256 stored, shown once). Replacing ends the previous link. Refused if archived or if public sharing is turned off by an admin. |
| DELETE | `/api/pages/:id/share` | Builder or page creator | | Turns public sharing off for the page. |

## Skills

A skill is written know-how for one kind of task. Everyone may read skills. Limits: 300 skills, short name 48 characters, title 80, description 1,024, steps 60,000, 20 text files of up to 100 kB each and 300 kB together, newest 50 versions kept. Text that looks like a password or key is refused. See [Skills](skills.md).

| Method | Path | Role | Body or query | Notes |
|---|---|---|---|---|
| GET | `/api/skills` | Any | `?q=` | `{ skills }` without steps and files; `fileCount` and `hasScripts` say what is there. |
| POST | `/api/skills` | Builder | `{ name, title, description, body, files?, access?, agentIds? }` | `files` is `[{ path, content }]`. `access` is `"all"` (default) or `"chosen"`. |
| GET | `/api/skills/ready` | Any | | `{ ready }`: the ready-made skills with author, licence, source and installs. `skillId` is set when it is already added. |
| GET | `/api/skills/ready/:name` | Any | | `{ skill }`: the full text of one ready-made skill and the names of its files. |
| POST | `/api/skills/ready` | Builder | `{ names }` | Adds ready-made skills. |
| POST | `/api/skills/import/preview` | Builder | `{ url }`, or the raw file with `?filename=` | Reads a SKILL.md, a .zip (up to 5 MB) or a public GitHub link and returns `{ preview }`. Nothing is added. The preview is kept for 30 minutes. |
| POST | `/api/skills/import` | Builder | `{ previewId, picks }` | Adds the chosen skills (`picks` are positions in the preview). A name that is taken gets a number. |
| GET | `/api/skills/:id` | Any | | `{ skill }` with steps and files. |
| PATCH | `/api/skills/:id` | Builder | `{ name?, title?, description?, body?, files?, enabled?, access?, agentIds?, baseVersion?, note? }` | 409 if `baseVersion` is not the version of now. |
| DELETE | `/api/skills/:id` | Builder | | Deletes the skill and its versions. |
| GET | `/api/skills/:id/versions` | Any | | Newest first (`n`, `title`, `author`, `note`, `ts`). |
| GET | `/api/skills/:id/versions/:n` | Any | | `{ version }` with the full text. |
| POST | `/api/skills/:id/restore` | Builder | `{ n }` | Brings version `n` back as a new version. |
| GET | `/api/skills/:id/export` | Any | | A SKILL.md file, or a .zip when the skill has files. |

## Integrations

| Method | Path | Role | Body or query | Notes |
|---|---|---|---|---|
| GET | `/api/apps/catalog` | Any | | The app catalog: ids, names, categories, auth mode (`token` or `oauth`), provider setup status, OAuth actions, fields and token help. `connect` on each app (and in `github`) is the best way to connect it here: `way` is `builtin_oauth`, `catalog`, `token` or `needs_admin`. |
| GET | `/api/connections` | Any | | All connections with grants, policies, account email and scope summary (never tokens). |
| POST | `/api/connections` | Any for `identity: "user"`, Builder for `"agent"` | see below | Creates a token/GitHub/HTTP connection. A personal connection is granted everywhere at once and still only works on its owner's requests. |
| POST | `/api/connections/oauth/start` | Builder | `{ app, identity?, reconnectId?, card? }` | Starts one-tap OAuth connection for a Google or Microsoft catalog app (`access_type=offline` and `prompt=consent` for Google; `offline_access` for Microsoft). Returns `{ url }`, or 400 with `needsSetup: true` if the provider is not configured. `card: { id, scope: "chat" \| "agent" }` finishes a connect card and returns to its chat. |
| PATCH | `/api/connections/:id` | Builder, or the owner of a personal connection | `{ name?, repos?, baseUrl?, secret?, enabled? }` | `enabled: false` turns it off. OAuth connections can't be renamed. |
| PUT | `/api/connections/:id/grants` | Builder | `{ grants: [{ type: "workspace" \| "chat" \| "agent", id? }] }` | Replaces all grants. `[]` is off everywhere. |
| PUT | `/api/connections/:id/policies` | Builder | `{ policies: { "<tool>": "allow" \| "ask" \| "block" } }` | A key `"<tool>@chat:<chat id>"` sets the rule for one chat. |
| POST | `/api/connections/:id/test` | Builder, or the owner of a personal connection | | `{ ok, detail }`. Runs the app's token check (refreshing OAuth tokens first if needed, or checking Composio connected account status and marking `needs_reconnect` when expired). |
| PUT | `/api/connections/:id/tools` | Builder | `{ enabled: string[] }` | Updates which tools are switched on for a Composio catalog connection. |
| POST | `/api/connections/:id/refresh-tools` | Builder | | Re-fetches the tool list for a Composio catalog connection. New tools arrive switched off. |
| DELETE | `/api/connections/:id` | Builder | | Revokes OAuth tokens or Composio connected accounts at the provider (best effort) and deletes the key, grants and policies locally. |
| GET | `/api/catalog/status` | Any | | Role-scoped Composio catalog status (never returns keys or tokens). Members get `{ configured, appCount }` (in managed mode, also `{ managed, pricePerCallEur, unavailable, unavailableReason, outOfCredits }`); builders add sync fields (`lastSyncAt`, `lastSyncError`, `syncing`, `enabledToolCap`); admins add `{ source, projectName, callsToday, callsMonth }` (where `source` is `"managed" \| "settings" \| "env" \| "none"`, plus `costTodayEur` and `costMonthEur` in managed mode). |
| PUT | `/api/catalog/key` | Admin | `{ apiKey }` | Validates the Composio API key, stores it encrypted in the vault, and refreshes the catalog. Returns 400 in managed mode. |
| POST | `/api/catalog/key/test` | Admin | `{ apiKey? }` | Tests a Composio API key (or the saved/env key when omitted) without saving it. In managed mode, checks the managed gateway `/_meta` endpoint instead. |
| DELETE | `/api/catalog/key` | Admin | | Removes the saved Composio API key from the vault (falls back to `CIRCLECHAT_COMPOSIO_KEY` if set). Returns 400 in managed mode. |
| POST | `/api/catalog/refresh` | Builder | | Refreshes `/_meta` (in managed mode) and the cached Composio app catalog now. |
| GET | `/api/catalog` | Any | `?q=&category=&page=&pageSize=` | Searches the cached Composio app catalog (default 24 apps per page, capped at 48, excluding deprecated apps, built-in duplicates and the internal meta-toolkit). Returns `{ configured, managed, unavailable, unavailableReason, syncing, apps, page, pageCount, categories }`. |
| GET | `/api/catalog/apps/:slug` | Any | | Returns details, auth mode, required/optional fields and existing connections for one Composio catalog app. |
| GET | `/api/catalog/logo/:slug` | Any | | Proxies and caches the app's logo image from the allowlisted logo host (200 KB cap, image validation) with a neutral letter-tile SVG fallback. |
| POST | `/api/catalog/connect` | Builder | `{ slug, mode?, identity?, accountLabel?, fields?, reconnectId?, card? }` | Connects a Composio catalog app: returns `{ url, state }` for OAuth Connect Link, or `{ connection }` for no-auth and API-key/Basic/Bearer apps. |
| GET | `/api/setup-cards/:id/step` | Builder in the chat | | How the app on a connect card can be connected now: `{ step: { way, slug?, tokenToo?, text?, setupProvider?, app, reconnectId } }`. |
| POST | `/api/setup-cards/:id/allow` | Builder in the chat | `{ connectionId?, scope: "chat" \| "agent", fresh? }` | Lets the card's agent use a connection, in this chat or everywhere it works, and wakes it. |
| POST | `/api/setup-cards/:id/accept` | Builder in the chat | `{ name?, job?, instructions? }` | Creates or changes the agent on the card, with your edits. Returns `{ ok, agent, chatId? }`. |
| POST | `/api/setup-cards/:id/decline` | Builder in the chat | | Not now. |
| GET | `/api/mcp` | Any | | MCP servers with tools, grants and policies. |
| POST | `/api/mcp` | Builder | `{ name, transport: "http" \| "stdio", url?, command?, args?, secrets? }` | Connects and lists tools, all off. Returns `{ server, refresh }`. |
| POST | `/api/mcp/:id/refresh` | Builder | | Lists tools again. New tools arrive off. Returns `{ tools, added, server }`. |
| PUT | `/api/mcp/:id/grants` | Builder | as for connections | |
| PUT | `/api/mcp/:id/policies` | Builder | `{ policies: { "<server>__<tool>": "allow" \| "ask" \| "block" \| "off" } }` | |
| DELETE | `/api/mcp/:id` | Builder | | Also deletes its secrets, grants and policies. |
| GET | `/api/logins` | Builder | | Lists saved website logins (`id`, `name`, `host`, `username`, `hasTotp`, `notes`, `agents`, `lastUsedAt`, `lastUsedBy`). Never returns passwords or 2FA secrets. |
| POST | `/api/logins` | Builder | `{ name, host, username, password, totpSecret?, notes?, agents? }` | Saves a website login encrypted in the vault (up to 200). `totpSecret` accepts a Base32 key or `otpauth://totp/...` link. |
| PATCH | `/api/logins/:id` | Builder | `{ name?, host?, username?, password?, totpSecret?, clearTotp?, notes?, agents? }` | Updates a website login. Leaving `password` empty keeps the saved password. |
| DELETE | `/api/logins/:id` | Builder | | Deletes the login and its saved agent approval policies. |

Bodies for `POST /api/connections`:

| Kind | Body |
|---|---|
| Catalog app | `{ preset: "linear", secret, fields?: { ... }, name?, identity? }` |
| GitHub | `{ app: "github", name, secret, repos?: ["owner/name"], apiBase?, identity? }` |
| Any HTTP API | `{ app: "http", name, baseUrl, secret?, authHeader?, authScheme?, identity? }` |

## Triggers

| Method | Path | Role | Body or query | Notes |
|---|---|---|---|---|
| GET | `/api/triggers` | Any | | Triggers for chats you can see (admins: all), with `/hooks/` path, `hasSecret`, `tz`, `untilTs`, `pausedReason`, `failStreak`, `runAt`, `createdByType`, `createdById`, `requestedBy`, `watch`, `scheduleText`, `nextRunAt` and the last 5 runs. |
| POST | `/api/triggers` | Builder | `{ kind: "webhook" \| "schedule", name, chatId, agentId, prompt, secret?, schedule?, runAt?, watch?, tz?, untilTs?, filter?, enabled? }` | The agent must be in the chat. Provide `schedule` (5-field cron), `runAt` (future epoch ms within 1 year for a one-off), or `watch: { url, every, after?, before?, ignoreNumbers? }` (`every`: `15m`, `30m`, `1h`, `6h` or `24h`, max 20 active watches per workspace); `tz` is an IANA time zone (`""` = server local); `untilTs` is an optional end timestamp in ms (`0` = none). |
| PATCH | `/api/triggers/:id` | Builder | any of the fields | Re-enabling (`enabled: true`) clears `pausedReason` and `failStreak`. Extending `untilTs` on an ended schedule re-enables it. Updating watch `url`, markers or `ignoreNumbers` resets the stored baseline. |
| POST | `/api/triggers/:id/check` | Builder | | Runs one page-watch check immediately (rate limited: 5 per minute per trigger, 20 per user). Returns `{ result: { status, checkedAt, changedAt?, error? }, trigger }`. 404 unless it is a watch in a chat you can see. |
| DELETE | `/api/triggers/:id` | Builder | | |
| GET | `/api/events/apps` | Builder | `?chatId=&agentId=` | Connected apps that can start this agent in this chat. |
| GET | `/api/events/types` | Builder | `?chatId=&agentId=&connectionId=` | Events of one app, each with `type`, `name`, `description` and `settings`. |
| POST | `/api/events` | Builder | `{ name, prompt, chatId, agentId, connectionId, type, settings?, quiet? }` | Makes an app event. It is a trigger with `event` set, so the other trigger routes work with it. `quiet` is `true` unless you send `false`. |
| POST | `/api/app-events/composio` | None | Signed by Composio | Events for a self-hosted server. 404 until the first catalog event is made. |
| GET, PUT | `/api/agents/:id/checkin` | Any, Builder | `{ mode: "off" \| "mornings" \| "often" }` | An agent's own check-ins. |
| GET | `/api/triggers/:id/runs` | Builder | | The last 50 runs, each with `status`, `summary`, `error` and `ts`. |
| POST | `/api/trigger-runs/:id/replay` | Builder | | Fires the trigger again with that run's body. |

## Web search

All admin only.

| Method | Path | Body | Notes |
|---|---|---|---|
| GET | `/api/web-search` | | Search tools in order, with `hasKey` but never the key. |
| PATCH | `/api/web-search` | `{ enabled?, builtin? }` | Turn web search, or only the built-in search, on or off. |
| PUT, PATCH, DELETE | `/api/web-search/providers/:id` | | Add, change or remove a search tool. |
| POST | `/api/web-search/try` | `{ query }` | Run one search now. |

## Tool log

| Method | Path | Role | Body or query | Notes |
|---|---|---|---|---|
| GET | `/api/toollog` | Any | `?agent=<id>&only=approval\|failed` | The latest 300 calls in chats you can see (admins: all), including `requestId` for Composio calls. |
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
| GET | `/api/settings` | Any | | `{ workspace, monthlyLimitCents, memoryPaused, sandboxMemory, publicPagesEnabled, startersEnabled, browserEnabled, browserIdleMin, browserMax, browserAvailable, browserReason, browserEgressMode, browserDockerAvailable, browserImage, autoApprovalsEnabled, alwaysAskRules }` |
| PUT | `/api/settings` | Admin | `{ workspace?, monthlyLimitCents?, sandboxMemory?, publicPagesEnabled?, startersEnabled?, browserEnabled?, browserIdleMin?, browserMax?, autoApprovalsEnabled?, alwaysAskRules?, resetAlwaysAskRules? }` | `sandboxMemory` like `2g` or `512m`. `publicPagesEnabled` (default `true`) controls public page share links workspace-wide. `startersEnabled` (default `true`) controls first-message starter tasks in new direct chats. `browserIdleMin`: 1 to 120; `browserMax`: 1 to 10. `autoApprovalsEnabled` (default `true`) lets builders switch agents to **Work on its own**. `alwaysAskRules` is up to 100 `{ id, kind: "tool" \| "tag", value, label? }` rules that always show an approval card even in Work on its own mode; `resetAlwaysAskRules: true` restores presets. |
| POST | `/api/browser/build` | Admin | | Checks the hashed browser and proxy Docker images and starts a background build immediately if missing or outdated. Returns `{ ok, image }`. |
| GET | `/api/mail` | Admin | | Outgoing SMTP settings without the password (`configured`, `source`, `host`, `port`, `secure`, `username`, `hasPassword`, `fromName`, `fromEmail`, `updatedAt`). |
| PUT | `/api/mail` | Admin | `{ host, port?, secure?, username?, password?, fromName?, fromEmail }` | Saves SMTP settings to the database (password encrypted in the vault; omitting `password` keeps the saved one). |
| DELETE | `/api/mail` | Admin | | Removes saved database SMTP settings (falls back to environment variables if set). |
| POST | `/api/mail/test` | Admin | | Sends a test email to the signed-in admin's address. Returns `{ ok: true, to }` or `{ ok: false, error }`. Rate limited. |
| GET | `/api/oauth/providers` | Admin | | Lists Google and Microsoft OAuth configuration (never the client secret), including the exact `redirectUrl` (`<origin>/api/oauth/<provider>/callback`). |
| PUT | `/api/oauth/providers/:provider` | Admin | `{ clientId, clientSecret?, tenant?, enabledLogin?, allowedDomains?, autoJoin? }` | Saves or updates `google` or `microsoft` OAuth app credentials (client secret is write-only and encrypted in the vault). Leaving out `clientSecret` keeps the stored secret. |
| DELETE | `/api/oauth/providers/:provider` | Admin | | Removes the `google` or `microsoft` OAuth configuration. |

## Chat apps (Slack, Microsoft Teams and Telegram)

| Method | Path | Role | Body or query | Notes |
|---|---|---|---|---|
| GET | `/api/bridges` | Admin | | Slack bridges with `status` and `error`. |
| POST | `/api/bridges` | Admin | `{ chatId, channel, botToken, appToken }` | Stores both tokens in the vault and starts the Slack bridge. Returns `{ id, started, error? }`. |
| POST | `/api/bridges/slack/channels` | Admin | `{ botToken }` | The channels this token can see, for the setup form. The token is not stored. |
| PATCH | `/api/bridges/:id` | Admin | `{ enabled }` | |
| DELETE | `/api/bridges/:id` | Admin | | |
| GET | `/api/chat-apps` | Any | | Slack and Teams: `{ hosted, slack: { available, link }, teams: { available, link } }`. `available` is false when self-hosted or when CircleChat Cloud does not offer the app. `link.own` is true for your own Slack app. Only admins get channels, errors and the Teams app links. |
| POST | `/api/chat-apps/slack/connect` | Admin (session) | | Returns the Slack page `{ url }` to open. |
| POST | `/api/chat-apps/slack/own` | Admin (session) | `{ botToken, appToken }` | Self-hosted: connects your own Slack app over Socket Mode. Checks both tokens with Slack, puts them in the vault and returns the same as `GET /api/chat-apps`. |
| GET | `/api/chat-apps/slack/finish` | Admin (session) | `?ticket=` | Slack sends the browser back here. The ticket works once, only for the admin who started. |
| GET | `/api/chat-apps/slack/channels` | Admin | | Public channels, and private ones the bot is in. |
| POST | `/api/chat-apps/teams/code` | Admin (session) | | A one-time `{ command, expiresAt }` to send to the bot in Teams. |
| PUT | `/api/chat-apps/:app` | Admin | `{ agentId?, channels?, dm? }` | `app` is `slack` or `teams`. `channels` is a list of Slack channel ids. |
| DELETE | `/api/chat-apps/:app` | Admin | | Disconnects and deletes the token. Chats stay. |
| POST | `/api/chat-apps/events` | Signed by CircleChat Cloud | | Hosted only. HMAC-SHA256 of `v0:<timestamp>:<body>` with the hosting secret, at most 5 minutes old. |
| GET | `/api/telegram/bots` | Any | | Connected Telegram bots with live `status` (`connecting`, `connected`, `rejected`, `unreachable`, `stopped`), `error`, and `links` filtered to chats you can see. Never returns bot tokens. |
| POST | `/api/telegram/bots` | Builder | `{ token }` | Validates the BotFather token with `getMe`, stores it encrypted in the vault, and starts long polling. At most 3 bots per workspace. |
| DELETE | `/api/telegram/bots/:id` | Builder | | Stops polling, removes all linked chats for this bot and deletes its token from the vault. |
| POST | `/api/telegram/bots/:id/link-code` | Builder (chat member) | `{ chatId }` | Generates a single-use 15-minute `/link <code>` command to link a Telegram chat to `chatId`. At most 20 linked chats per bot. |
| GET | `/api/telegram/link-codes/:code` | Builder (chat member) | | Returns `{ code, botId, chatId, used, expired, bridgeId, expiresAt }`. |
| DELETE | `/api/telegram/links/:id` | Builder (chat member) | | Unlinks a linked Telegram chat. |

## Agent mailbox

| Method | Path | Role | Body or query | Notes |
|---|---|---|---|---|
| GET | `/api/agents/:id/mailbox` | Chat member or Builder | | Returns `{ mailbox, policies, oauthProviders }` for that agent (`mailbox` is `null` if none or if a member cannot see the delivery chat). Includes `authKind` (`"password"` or `"oauth_microsoft"`), `hasPassword`, `hasOAuthTokens`, `oauthReauthRequired`, `receivedToday`, `sentToday` and `lastErrorAdvice`. Never returns passwords or OAuth tokens. |
| POST | `/api/agents/:id/mailbox/oauth/start` | Builder (chat member) | `{ provider?, action?, chatId?, instruction?, folder?, mode?, allowFrom?, markRead?, allowNewEmail?, filterFrom?, filterSubject? }` | Starts OAuth 2.0 PKCE mailbox sign-in (`provider`: `"microsoft"`, `action`: `"connect" \| "convert" \| "reauth"`). Returns `{ url }`, or 400 with `needsSetup: true` if the workspace's Microsoft OAuth app is not configured. |
| PUT | `/api/agents/:id/mailbox` | Builder (chat member) | `{ chatId, address, username?, password?, imapHost, imapPort, imapSecure?, smtpHost, smtpPort, smtpSecure?, folder?, mode?, allowFrom?, markRead?, allowNewEmail?, allowPrivateNet?, allowInsecure?, instruction?, filterFrom?, filterSubject? }` | Connects or updates the agent's mailbox (max 5 per workspace; agent must be in `chatId`). Refuses loopback, private and link-local hosts unless self-hosted with `allowPrivateNet: true`. OAuth mailboxes keep their verified address and pinned hosts. |
| POST | `/api/agents/:id/mailbox/test` | Builder | same connection fields plus optional `provider` (`"gmail" \| "outlook" \| "fastmail" \| "icloud" \| "yahoo" \| "other"`), or empty to test saved mailbox | Checks IMAP login and SMTP login (using XOAUTH2 for OAuth mailboxes) and returns `{ ok, imap: { ok, detail, advice? }, smtp: { ok, detail, advice? } }`. When either check fails, `advice` gives a provider-specific `{ code, summary, fix }`. |
| POST | `/api/agents/:id/mailbox/pause` | Builder (chat member) | | Pauses mailbox polling/IDLE. |
| POST | `/api/agents/:id/mailbox/resume` | Builder (chat member) | | Resumes mailbox polling/IDLE, resets failure streak and marks chat pause notices resumed. Refused with 400 if an OAuth mailbox requires signing in again. |
| PUT | `/api/agents/:id/mailbox/policies` | Builder (chat member) | `{ policies: { "<tool>": "allow" \| "ask" \| "block" } }` | Sets sending/reading policies for `email_reply`, `email_send`, `email_list` and `email_get`. |
| DELETE | `/api/agents/:id/mailbox` | Builder (chat member) | | Stops the mailbox and removes its config, messages and policies. |

## Workspace data and hosting

| Method | Path | Role | Body or query | Notes |
|---|---|---|---|---|
| GET | `/api/workspace/export` | Owner | | Downloads the full export as `.tar.gz`. See [Deployment](deployment.md#backups). |
| POST | `/api/workspace/delete` | Owner | `{ password, confirm }` | `confirm` must be the workspace name. Deletes everything and returns the server to first-run setup. Not available on hosted installs. |
| any | `/api/hosting/*` | Admin | | Hosted installs only: forwarded to the control plane with the instance secret added on the server (never the `chat-apps` paths). `GET /api/hosting/` may include optional `payment_failed_until` (ISO timestamp) and `resize_running` (boolean) fields for admin notices, `GET /api/hosting/plan-preview/<plan>` answers with the question before an upgrade (`lines`, and `prorationDate` for a yearly plan), and `POST /api/hosting/plan` starts the move and passes through `409` with the reason when it can't start. |
| GET | `/api/search` | Any | `?q=` (at least 2 characters) | `{ agents, chats, pages, messages, tasks }` from chats you can see. Letters match with and without their marks: `zurek` finds `Żurek`. Messages match body text and attached file names, and include `files` when present. |

## Built-in agent tools (MCP)

Every agent session receives these built-in CircleChat tools over `/mcp/:token` (all default to Allow and are recorded in the tool log):

| Tool | Arguments | Notes |
|---|---|---|
| `chat_history` | `{ limit?, around? }` | Up to 100 recent messages in the current chat, or messages around a message id in a chat the agent is a member of. |
| `chat_search` | `{ query, scope?: "this" \| "mine", from?, to?, author?, limit? }` | Multi-word case-insensitive search (up to 20 hits, default 8) over text, plan and hand-off summaries in the current chat or all chats the agent belongs to. Never returns messages from chats the agent is not in. |
| `chat_post` | `{ text }` | Posts an interim progress update to the chat. |
| `chat_attach` | `{ path, caption?, as_is? }` | Sends a regular file or image from inside the agent's home or work folder (including `~/...`) to this chat as an interim attachment message. Refuses an Excel file whose formulas have no saved results, unless `as_is` is true. |
| `chat_file` | `{ name? }` | Copies a file sent in the current chat to the agent's inbox folder. Lists the files without `name`. |
| `list_agents` | `{}` | Lists agents in the current chat, then the others in the workspace. |
| `handoff` | `{ agent, message, files? }` | Hands work to another agent (up to 5 hops). It answers in this chat when it is in it, or else its answer comes back to the agent that asked. `files` are copied to its inbox folder. |
| `remember` | `{ text, scope? }` | Saves a team, chat or agent memory. |
| `recall` | `{ query? }` | Searches memories visible to the agent in this chat. Notes with any of the words, best match first. |
| `forget` | `{ id }` | Forgets one of those memories. People can bring it back in Memory. |
| `propose_plan` | `{ title, steps }` | Posts a plan checklist and creates tasks. |
| `task_list` | `{ scope?, done? }` | Lists tasks. `scope`: `this` (default) or `mine`. |
| `task_create` | `{ title, assignee?, description?, priority? }` | Creates a task in the current chat. |
| `task_get` | `{ taskId }` | Reads a task's details, description, priority and comments (in chats the agent belongs to). |
| `task_update` | `{ id, status?, title?, assignee?, description?, priority? }` | Updates a task. `assignee` is `me` (the person who asks), or a person or agent in the chat. |
| `task_delete` | `{ id }` | Deletes a task. |
| `task_comment` | `{ taskId, body }` | Adds a Markdown comment to a task in a chat the agent belongs to. |
| `schedule_create` | `{ name, prompt, cron?, at?, watch?, tz?, until? }` | Creates a repeating schedule (`cron`, 5 numeric fields, weekday/month names or macros; min 5 min), one-off reminder (`at`, ISO date-time or natural forms like `"tomorrow 15:30"`, `"15:30"`, `"9am"`, `"in 30 minutes"`), or page change watch (`watch`). Defaults to the requester's time zone and normalizes common zone aliases. Follows autonomy (`ask` asks first). |
| `schedule_list` | `{}` | Lists schedules and page watches in the current chat with their id, schedule, next run and state. |
| `schedule_update` | `{ id, name?, prompt?, cron?, at?, watch?, tz?, until?, enabled?, skip?, unskip? }` | Updates, pauses or resumes a schedule or page watch this agent created in the current chat. `skip` leaves out one date of a repeating schedule (`2026-12-30`, in its time zone; several with commas), `unskip` takes it back. Follows autonomy (`ask` asks first). |
| `schedule_delete` | `{ id }` | Deletes a schedule or page watch this agent created in the current chat. Follows autonomy (`ask` asks first). |
| `page_create` | `{ title, body, icon?, scope? }` | Creates a living page, posts a page card in the current chat, and returns the page id and `/pages/<id>` link. |
| `page_update` | `{ pageId, body?, title?, note? }` | Replaces a page's body and/or title, saves a new version and posts an update card. |
| `page_append` | `{ pageId, text }` | Appends Markdown text to a page the agent can see. |
| `page_replace_section` | `{ pageId, heading, text }` | Replaces a section from that Markdown heading to the next heading of the same or higher level. Errors if missing or duplicated. |
| `page_get` | `{ pageId }` | Reads a page's full body, metadata and comments (chats the agent is in plus workspace pages). |
| `page_list` | `{ query? }` | Lists active pages visible to the agent. |
| `page_comment` | `{ pageId, body }` | Adds a comment to a page the agent can see. |
| `skill_list` | `{ query? }` | Lists the skills this agent may use. |
| `skill_read` | `{ name }` | Returns the steps of a skill and copies its files into the agent's home folder. |
| `skill_save` | `{ name, title, description, body, files?, reason? }` | Asks to add or change a skill. Always posts a card, whatever the autonomy level or policy is, and only a builder or admin can save it. Refused when the work was not started by a person in the workspace, and when the text looks like it has a secret. |
| `email_list` | `{ query?, limit? }` | Agent mailbox tool (in the mailbox's delivery chat, default Allow): lists delivered emails. |
| `email_get` | `{ emailId }` | Agent mailbox tool (default Allow): reads a delivered email (wrapped as untrusted data). |
| `email_reply` | `{ emailId, body, attach? }` | Agent mailbox tool (default Ask): replies in-thread strictly to the original sender with `In-Reply-To`/`References`. |
| `email_send` | `{ to, subject, body, attach? }` | Agent mailbox tool (default Ask): sends a new email (up to 5 recipients) only when "Allow new emails" is enabled on the mailbox. |
| `browser_open` | `{ url, newTab? }` | Opens a public `http:` or `https:` URL in the agent's browser. |
| `browser_back`, `browser_reload`, `browser_tabs`, `browser_switch_tab`, `browser_close_tab` | `{ tab? }` | Navigation and tab management (up to 10 tabs). |
| `browser_read` | `{ mode?: "outline" \| "text" }` | Reads the page as numbered refs (`e1`, `e2`, ...) or plain text, wrapped as untrusted data. Password and vault-filled values are never returned. |
| `browser_click`, `browser_type`, `browser_select`, `browser_press`, `browser_scroll`, `browser_hover`, `browser_wait` | `{ ref?, text?, value?, key?, direction?, amount?, for?, seconds?, submit? }` | Page interaction tools. Clicking/typing/selecting/pressing follow autonomy (`ask` asks first; `act`/`auto` run freely). Password text is never logged. |
| `browser_upload` | `{ ref, path }` | Uploads a file from the agent's own home folder (no symlinks, max 50 MB). Asks a person by default. |
| `browser_screenshot` | `{ fullPage?, toChat? }` | Saves a PNG to the agent's home and optionally attaches it to the chat. Refuses if a vault-filled password is revealed as plain text. |
| `browser_ask_person` | `{ reason }` | Posts a card in chat with an Open browser button and waits until a person gives control back (up to 10 minutes). |
| `login_list` | `{}` | Lists saved website logins shared with this agent (names, hosts, usernames, `hasTotp`; never secrets). |
| `browser_fill_login` | `{ loginId, submit? }` | Fills username and password straight from the vault on matching `https:` host or subdomain (handles two-step forms). Asks a person on first use per agent and login. |
| `browser_fill_code` | `{ loginId }` | Fills the current RFC 6238 2FA code straight into the focused or detected OTP field on matching `https:` host or subdomain. Never returns the code. |
| `app_tool_search` | `{ query, app? }` | Searches enabled tools across Composio catalog connections granted to this agent in this chat (default Allow). |
| `app_tool_run` | `{ tool, arguments? }` | Runs a granted Composio catalog tool found with `app_tool_search` under the same grants, Allow/Ask/Block policy, approval cards and tool log rules as directly loaded tools. |
| `app_connect` | `{ app, reason? }` | Posts a connect card, or says that the app is ready here. Only when a person in CircleChat started the work. |
| `app_list_connected` | `{}` | Names of the connected apps and whether the agent can use them here. |
| `agent_create` | `{ name, job, instructions, reason?, replaces? }` | Posts a card for a new agent. |
| `agent_update` | `{ agent?, name?, job?, instructions?, reason? }` | Posts a card with the change. Without changes, returns the current setup. |

## Websocket

Connect to `/ws` with the session cookie, `?token=<session token or API key>`, or `Authorization: Bearer <token>`. The server sends `{ "type": "hello" }` and then JSON events, only for chats you can see. It pings every 25 seconds. Browser clients may send `{ "type": "presence", "visible": true | false }` so Web Push alerts pause while a CircleChat tab is visible.

For live browser viewing and human control, connect to `/ws/browser/:agentId` (optional `?mode=panel|thumb`, default `panel`) using the same authentication, for people in the chat the browser was last used in. This is checked again for every frame, event and input: when the agent goes on in a chat you are not in, you get a `stopped` status and no more frames. The server sends JSON `{ "type": "status", "status": ... }`, `{ "type": "actions", "actions": [...] }`, `{ "type": "action", "action": ... }` (plain-English tool action events with viewport coordinates; typed text is strictly omitted for password and vault-filled fields) and raw binary JPEG screencast frames (~15 fps adaptive JPEG in `panel` mode, ~2 fps compact in `thumb` mode, dropping frames for slow viewers), and accepts `{ "type": "mode", "mode": "panel" | "thumb" }`, `{ "type": "take_control" }`, `{ "type": "release_control" }` and `{ "type": "input", "event": ... }`.

| Event `type` | Fields |
|---|---|
| `message` | `chatId`, `message` |
| `message_updated` | `chatId`, `message` (for example an approval card, plan card or browser help card that changed) |
| `reaction` | `chatId`, `messageId`, `emoji`, `userId`, `added`, `reactions` (`[{ emoji, count, names }]`) |
| `chat` | `chat` (created, renamed or members changed) |
| `typing` | `chatId`, `agentId`, `on`, `doing?` (`kind`: `search`, `read` or `write`; `text`; `site?`): what the agent does on the web right now |
| `agent_status` | `agentId`, `status` (`state`, `detail`, `since`, `heartbeat`, `chatId?`). When the agent works in a chat you are not in, `detail` is empty, `chatId` is missing and `elsewhere` is `true`. The same holds wherever the API returns an agent |
| `agent_activity` | `agentId`, `chatId`, `entry`, `append?` |
| `browser_status` | `agentId`, `chatId?`, `status` (includes `currentAction` and `needsPerson`) |
| `browser_action` | `agentId`, `chatId?`, `action` (`id`, `ts`, `kind`, `text`, `label?`, `rect?`, `preview?`, `masked?`, `host?`; never includes typed text for masked fields) |
| `approval` | `approval` |
| `task` | `chatId`, `task` |
| `task_comment` | `chatId`, `taskId`, `comment?`, `commentId?`, `deleted?` |
| `memory` | `memory` |
| `delivery` | `delivery` |
| `trigger` | `chatId`, `trigger` (created, updated, paused, resumed or ended) |
| `trigger_deleted` | `chatId`, `triggerId` |
| `page` | `chatId`, `scope`, `page?`, `pageId?`, `deleted?` |
| `page_comment` | `chatId`, `scope`, `pageId`, `comment?`, `commentId?`, `deleted?` |
| `skill` | `skillId`, `deleted?` (read `/api/skills` again) |
| `chat_app` | `app` (`slack` or `teams`; read `/api/chat-apps` again) |
| `telegram_link` | `chatId`, `botId`, `code?`, `link?`, `removedBridgeId?` |
| `mailbox` | `chatId`, `agentId`, `mailbox` (connected, updated, paused, resumed or removed) |
