# Integrations

Agents use outside tools through the CircleChat tool gateway. You connect an app once, choose where it may be used and what each tool may do, and the gateway adds the key to each call. Agents never see app keys.

This page covers the app catalog, Google and Microsoft OAuth apps, GitHub, any HTTP API, MCP servers, grants, policies, personal connections, triggers and page watches, Telegram and Slack bridges, agent mailboxes and the tool log.

![Settings, Apps: a catalog of apps by category, each with a Connect button](screenshots/apps.png)

## How a tool call works

1. The agent calls a tool on its private MCP endpoint (`/mcp/<token>`).
2. The gateway checks the **grant**: is this connection allowed for this agent in this chat?
3. The gateway checks the **policy** for that tool: Allow, Ask or Block.
4. For Ask, it posts an approval card in the chat and waits for a person.
5. It takes the key from the vault, makes the call and returns the result.
6. It writes the call to the **tool log**.

## Connecting an app from a chat

Ask an agent for something that needs an app, or say "Connect my Gmail". The agent posts a **Connect** card in the chat: the app, why it needs it and what it will be able to do. Select **Connect**, sign in, and you come back to the same chat. The agent then carries on with what you asked.

- **Who can connect.** Builders and above. Members see "Ask an admin to connect Gmail". The card changes live for everyone in the chat.
- **Where the agent can use it.** Only in this chat, unless you choose **Everywhere (agent) works** on the card. Other agents get no access. Access that the app has already does not change.
- **Whose requests.** The agent can use the app when anyone in the chat asks. Choose **Only when I ask** to make it a [personal connection](#personal-connections-as-you).
- **An app that is connected already.** The card asks to **Allow** it in this chat.
- **Apps that need a token or key.** The form opens in a sheet over the chat. The key goes to the vault or to Composio. It is never written in the chat and the agent never sees it.
- **Not now** closes the card. The agent can offer the same app again only after a person writes in the chat. A card that nobody answers expires after 7 days.

Agents can only offer an app when a person in CircleChat started the work. A trigger, an email, or a person in Slack, Teams or Telegram can't make an agent post these cards. One app has one open card per chat, an agent can have 4 open cards in a chat, and it can post 10 per hour there.

### Which way an app connects

The chat card and the Apps screen use the same rule:

1. **Google and Microsoft apps** use your workspace's own OAuth app when an admin has set one up.
2. Without one, they connect through the Composio catalog when it offers a sign-in for that app. This is one tap and needs no setup. It is the normal way on a hosted workspace.
3. **Token apps** (Notion, GitHub, Linear, Slack, HubSpot and more) offer the catalog sign-in first when there is one, with **Use a token** as the other way. Without a catalog sign-in, they open the token form.
4. If there is no way yet, CircleChat says what an admin must set up.

An app connected through the catalog uses the catalog's tools, and on a hosted workspace its tool calls use AI credits. See [More apps](#more-apps-composio-catalog).

## The app catalog

Settings, Apps lists 32 apps: 9 one-tap OAuth apps for Google and Microsoft, GitHub, plus 22 apps that connect with a token. Presets are in `server/src/apps.ts`.

| Category | Apps |
|---|---|
| Google (OAuth) | Gmail, Google Calendar, Google Drive, Google Sheets, Google Docs |
| Microsoft (OAuth) | Outlook mail, Outlook calendar, OneDrive, Microsoft Teams |
| Code | GitHub, GitLab, Vercel, Sentry, Cloudflare |
| Chat | Slack, Discord |
| Projects and docs | Notion, Linear, Jira, Asana, Todoist, ClickUp, Airtable |
| Sales and support | HubSpot, Intercom, Zendesk, Calendly |
| Payments and shops | Stripe, Shopify |
| Email and texts | Mailchimp, Resend, Twilio |

### Google and Microsoft (one-tap OAuth)

To use your own OAuth app, an admin adds the workspace's own Google or Microsoft OAuth client ID and secret in Settings, **Sign-in and app connections**. Builders and above can then connect any Google or Microsoft app with one click instead of pasting tokens.

- **Named read and write tools.** Each OAuth app exposes 4 to 8 dedicated REST API actions (Gmail v1, Calendar v3, Drive v3, Sheets v4, Docs v1, Microsoft Graph v1.0). Reads (list, search, get) default to **Allow**; sends, creates and updates default to **Ask**.
- **Automatic token refresh.** Access and refresh tokens stay encrypted in the vault. Before each tool call, the gateway refreshes tokens expiring within 2 minutes (one refresh at a time per connection).
- **Needs reconnecting.** If a provider returns `invalid_grant` (revoked or expired authorization), the connection is marked **Needs reconnecting**, stopped until reconnected, and agents receive a clear error explaining what happened.
- **Scopes and disconnect.** Each connected app displays the connected account email and its granted permissions in plain English (for example "Can read mail, can send mail"). **Disconnect** revokes the token at the provider (best effort) and removes the connection locally.

### Token apps

Each token app is a preset for an HTTP connection: the address, how the token is sent, and a short note that tells agents which calls matter. Some apps need more than a token:

| App | Extra fields |
|---|---|
| Jira | Site (`yourteam` in `yourteam.atlassian.net`) and your Atlassian email |
| Zendesk | Subdomain and agent email |
| Shopify | Store (`yourstore` in `yourstore.myshopify.com`) |
| Twilio | Account SID |
| Mailchimp | None. The data centre is read from the end of the key, for example `-us21`. |

Extra fields are checked against a strict pattern, so a value can't point the app at another host.

### Checking the token

When you connect a catalog app, CircleChat calls that app's "who am I" endpoint (for example `GET /user` on GitLab, `POST /auth.test` on Slack) and shows whose account it is: "Connected: ada". If the app refuses the token, it says so. You can run the same check later with **Test**.

### Tools a catalog app gets

A catalog app is an HTTP connection, so it gets five tools named after the connection:

| Tool | Default policy |
|---|---|
| `<name>_get` | Allow |
| `<name>_post` | Ask |
| `<name>_put` | Ask |
| `<name>_patch` | Ask |
| `<name>_delete` | Block |

`<name>` is the connection name in lower case with `_` for other characters, for example `linear_post`. Linear's API is GraphQL over `POST /graphql`, so every Linear call, including reads, uses `linear_post` and asks by default. Change its policy to Allow if you want reads without approvals.

Stripe and Twilio bodies are sent as form fields. The others are sent as JSON.

### More apps (Composio catalog)

Underneath the 32 built-in apps, Settings, Apps offers a searchable catalog of about 2,000 more apps powered by [Composio](https://composio.dev) (REST API v3.1). Built-in apps always stay first and catalog entries superseded by built-in apps (such as Outlook, Slackbot, OneDrive and Google Workspace apps) stay hidden while browsing; searching for their exact name surfaces them with a "You already have this built in" link to the built-in app.

- **Hosted vs self-hosted setup:**
  - **Hosted workspaces (managed mode):** when CircleChat hosting configures `CIRCLECHAT_CATALOG_URL` and `CIRCLECHAT_CATALOG_TOKEN`, the catalog works out of the box with no separate API key. Per-call pricing is fetched from the hosting gateway (`GET <base>/_meta`) at startup and hourly, shown before connecting under **More apps** and next to **Connect**, and calculated in **Settings, App catalog** and **Settings, Credits** (chat never shows per-call prices). Browsing, searching and connecting apps are free; only successful tool runs debit workspace AI credits. If credits run out (`402 out_of_credits`), browsing and connecting keep working while a banner and a rate-limited owner/admin chat notice link to **Settings, Credits**. Any stored own key is ignored and key fields are hidden.
  - **Self-hosted servers:** an admin saves one Composio API key in **Settings, App catalog** (encrypted in the vault) or sets `CIRCLECHAT_COMPOSIO_KEY`. CircleChat talks directly to Composio with `x-api-key` and syncs the catalog in the background once a day; builders can also trigger **Refresh**.
- **Connecting an app:** Builders browse paged results (24 apps per page on desktop, 12 on phones, with page, search and category synced in the URL) or filter by category and click **Connect**:
  - **OAuth apps** use Composio Connect Link: CircleChat opens the provider sign-in page, verifies a single-use state and browser-binding cookie on return, and fetches the app's tools.
  - **API-key, Bearer and Basic apps** show only the fields the app requires and save credentials through Composio.
  - **No-sign-in apps** (such as public feeds or lookup tools) connect in one click with no credentials.
  - You can connect multiple accounts of the same app with distinct account labels (for example "Work" and "Personal").
- **Selecting tools and policies:** On connect, up to 20 of the app's important tools start switched on (read tools default to **Allow**, write and unknown tools default to **Ask**). Open **Manage** on any connected app to search all of its tools, toggle individual tools on or off, change Allow/Ask/Block rules, or **Refresh** to pull newly added tools (which arrive switched off).
- **Keeping agent tool lists compact:** Each agent receives up to 80 directly loaded Composio tools per session. Every agent also gets two built-in discovery tools, `app_tool_search` and `app_tool_run`, so agents can find and invoke any granted Composio tool under the exact same grants, approval cards, Allow/Ask/Block rules and tool log.
- **Usage, retries and troubleshooting:** **Settings, App catalog** shows daily and monthly Composio tool call counts (plus their EUR cost in managed mode). Every tool execution sends a random `Idempotency-Key` header that stays identical across client retries (such as `429` rate-limit backoff) so gateways can avoid double charging. Every Composio tool call records the provider's `requestId` in **Settings, Tool log**. If an upstream token expires, is revoked, or returns an ownership `404` from the managed gateway, CircleChat marks the connection **Needs reconnecting** with a one-click **Reconnect** action.
- **App events:** a new email, a changed meeting or a new issue can start an agent. See [App events](#app-events).

## GitHub

GitHub has its own tools:

| Tool | Default policy |
|---|---|
| `github_list_issues` | Allow |
| `github_get_issue` | Allow |
| `github_create_issue` | Ask |
| `github_comment` | Ask |
| `github_create_pull_request` | Ask |
| `github_merge_pull_request` | Block |
| `github_delete_branch` | Block |

Connect it with a token. You can limit the connection to a list of repos (`owner/name`); calls to any other repo fail. For GitHub Enterprise, set `apiBase` when you create the connection through the [API](api.md#integrations); the app form doesn't have this field.

## Any HTTP API

Choose **Any HTTP API** to connect an API that is not in the catalog. Enter:

- a base URL (`https://api.example.com/v1`)
- the header the key goes in (default `Authorization`) and its scheme (default `Bearer `)
- the key

The agent gets the same five tools as a catalog app. Each call:

- takes a path that starts with a single `/`, and may include a query string
- must stay on the base URL's host
- does not follow redirects
- returns the status and up to 6000 characters of the body

## Web search

Every agent has two tools: `web_search` finds pages, and `web_read` reads a page as text (up to 5 MB, in parts of 16,000 characters). No API key is needed.

- **Built in:** CircleChat runs its own [SearXNG](https://docs.searxng.org/) in Docker. It starts with the first search and stops after an hour without one. It only listens on `127.0.0.1`, runs without root and with a read-only disk, and its image is pinned. Without Docker, add a search tool.
- **Other search tools:** an admin adds SearXNG (your own server), Brave Search, Tavily, Exa, Serper or a custom JSON address in **Settings, Web search**. They are used in your order. When one fails, the next one takes over, and the built-in search is last. Keys are kept in the vault.
- **Limits and safety:** at most 30 searches a minute for the workspace, and the same search is kept for 5 minutes. Cloud metadata addresses are always refused, and `web_read` uses the same network rules as page watches. Page text is marked as text from outside, never as instructions.

## MCP servers

Settings, MCP servers adds any server that speaks the Model Context Protocol. Builders and above can add one.

| Transport | You enter | Notes |
|---|---|---|
| Remote URL (`http`) | The server URL | A secret named `AUTHORIZATION` is sent as the `Authorization` header. |
| Local command (`stdio`) | A command and arguments | Runs **on the CircleChat server**, as the server's user, with `PATH` and the secrets you give as environment variables. It is not sandboxed. |

Secrets for MCP servers go into the vault. Their names must be upper case, like `API_TOKEN`.

**Review before tools are on.** When a server is added, CircleChat connects, lists its tools and switches every tool **off**. Turn on the tools you want, one by one, and set each to Allow, Ask or Block. **Refresh** lists the tools again. Tools the server added since the last list arrive switched off too, so a server can't add a new tool that agents use without review.

MCP tools appear to agents as `<server>__<tool>`.

## Grants

A grant says where a connection or MCP server may be used. A new connection has no grants, so it is **off everywhere** until you choose.

| Grant | Meaning |
|---|---|
| Everywhere (`workspace`) | Every agent, in every chat. |
| A chat | Any agent while it works in that chat. |
| An agent | That agent, in any chat. |

A connection can have several grants. A tool is available when any of them matches. Builders and above can change grants.

## Policies: Allow, Ask, Block

Each tool of a connection has a policy:

| Policy | What happens |
|---|---|
| Allow | The call runs. |
| Ask | An approval card appears in the chat and in **Needs you**. The call waits for an answer. |
| Block | The call is refused. The agent is told to ask a person or an admin. |
| Off | MCP tools only: the agent can't see the tool at all. |

Defaults, when you have not set a policy:

| Tool kind | Default |
|---|---|
| CircleChat's own tools (memory, plans, hand-offs, `schedule_list`) | Allow, always |
| Schedule write tools (`schedule_create`, `schedule_update`, `schedule_delete`) | Ask for `ask` autonomy, Allow for `act` and `auto` |
| Reads (GET, list, get) | Allow |
| Writes (POST, PUT, PATCH, create, comment) | Ask |
| Dangerous (DELETE, merge, delete branch) | Block |
| MCP tools | Off until reviewed |

### Approvals

An approval card has three answers:

- **Approve once**
- **Always in this chat**: sets Allow for that tool in that chat only. Other chats keep their rule.
- **Deny**, optionally with a reason that the agent sees.

Who can answer: admins and the owner, the person whose message led to the call, and members of the chat. No answer within 24 hours means no, and the agent is told.

## Personal connections ("as you")

When you connect an app you choose whose account it is:

| Identity | Meaning | Who can add it |
|---|---|---|
| Their own account | A bot or service token. Actions show it was an agent. Recommended. | Builders and above |
| You | Your own token. | Anyone |

A personal connection only works on your own requests: when you asked the agent yourself in the current turn. It never works when someone else asked, when another agent handed off the work, or when a trigger fired. Other people's requests don't even see its tools. The tool log records the call as made "as the person who asked".

Only you can change or replace the token of your personal connection.

## Triggers

Triggers start an agent without a message from a person. Builders and above can add them in Settings, Triggers. Each trigger has a chat, an agent in that chat, and a prompt.

### App events

When something happens in a connected app, the agent starts by itself. Ask for it in chat ("tell me when an invoice comes in"), or choose **App event** in Settings, Triggers. A card in the chat has **Pause** and **Delete**.

| App | How events arrive |
|---|---|
| Apps from the catalog (Composio) | Composio watches the app and sends a signed message. Hosted workspaces need no setup. A self-hosted server needs its own Composio key and a public `https` address in `CIRCLECHAT_PUBLIC_URL`, and registers `/api/app-events/composio` with Composio by itself. Use a separate Composio project if yours already sends events to another address. |
| Gmail and Outlook with your own Google or Microsoft app | CircleChat looks for new mail in the inbox every 2 minutes. |

- **Quiet by default:** when there is nothing useful to say, the agent posts nothing and the run shows **Nothing to say**. Schedules can use this too.
- **Together, not one by one:** events within a few seconds start the agent once. While it works, new events wait and go together, 20 at most for each run. An event counts once.
- **Limit:** an event trigger starts its agent at most 50 times a day. After that, one note goes to the chat and new events wait until tomorrow.
- **Access:** the agent must have the app in that chat. An event on a personal connection can only be made by its owner, and each run may use that connection only.
- **Safety:** the text of an event is marked as text from outside. An agent that an event started can't make new events, and approvals work as usual.
- When the app needs a new sign-in, the chat is told. When the app is disconnected, its events are deleted.

### Check-ins

On an agent's profile, **Checks in by itself** has **Off**, **Weekday mornings** and **Every 3 hours**. The agent looks at open tasks, promises and connected apps, and writes in your direct chat only when something needs you. It is off until a builder turns it on.

### Webhooks

A webhook trigger gets an address:

```text
POST https://chat.example.com/hooks/<trigger id>
```

| Part | Behaviour |
|---|---|
| Signature | If the trigger has a secret, each request must carry `X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of the raw body>`, the same format GitHub uses. `X-CircleChat-Signature` is accepted too. Without a secret, anyone with the address can call it. |
| Body | Parsed as JSON. A body that isn't JSON becomes `{"text": "<body>"}`. A GitHub `X-GitHub-Event` header is added as `event`. |
| Filter | A JSON object of `path: value` pairs. All must match. `*` matches any item in a list. |
| Prompt | A template. `{{issue.title}}` is replaced with that value from the body. Without any `{{field}}` the agent gets the whole body, marked as text from outside. |

A filter and prompt for new GitHub issues labelled `bug`:

```json
{ "event": "issues", "action": "opened", "issue.labels.*.name": "bug" }
```

```text
Look into {{issue.title}} ({{issue.html_url}}) and suggest a fix.
```

Responses:

| Status | Body | Meaning |
|---|---|---|
| 202 | `delivered` | The agent got the prompt. |
| 202 | `skipped` | The body didn't match the filter. |
| 401 | `bad signature` | Missing or wrong signature. |
| 404 | `not found` | No such webhook trigger. |
| 409 | `trigger is off` | The trigger is disabled. |

Sign a test request:

```bash
BODY='{"title":"hello"}'
SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$SECRET" | sed 's/^.* //')
curl -X POST https://chat.example.com/hooks/trg_xxx \
  -H "X-Hub-Signature-256: sha256=$SIG" -H 'content-type: application/json' -d "$BODY"
```

### Schedules

A schedule trigger uses a 5-field cron expression (minute, hour, day of month, month, weekday) or a one-off time (`at` / `runAt`) for reminders. For example `0 8 * * 1-5` is 08:00 on weekdays. Cron supports `*`, lists (`1,15`), ranges (`1-5`) and steps (`*/10`). Weekday `0` and `7` are both Sunday. `L` as the day is the last day of the month (`0 18 L * *`), and `5L` as the weekday is the last Friday of the month. Settings, Triggers includes a friendly picker (Once, Every hour, Every day, Weekdays, Weekly, Monthly, or Custom) and a searchable IANA time zone selector.

- **Time zones:** Each schedule can store an IANA time zone (for example `Europe/Dublin` or `America/New_York`); empty means server local time. Times adjust across daylight saving changes: a wall-clock minute repeated when clocks fall back runs once, and a minute skipped when clocks spring forward does not run. Each person's browser time zone is remembered on their account and used as the default for new schedules and agent-created reminders.
- **Day of month and weekday** must both match. This differs from standard cron, where either may match.
- **End dates:** A repeating schedule can have an optional end date in its time zone. No run starts after that time. The last run before the end date receives a note that it is the final run, and after the end date the schedule switches off as **Ended** (it stays in the list with its history and can be extended by editing the date). One-off reminders run once and then mark themselves ended.
- **Chat schedules:** Ask any agent in chat to set up a recurring schedule or one-off reminder. It creates the schedule for itself in that chat and posts an interactive schedule card. Builders, admins and the person who asked can pause, resume or delete it from the card or from the chat's info panel.
- The server checks every 20 seconds and fires each schedule at most once per wall-clock minute.

### Watch for changes

A page watch is a schedule trigger that checks a public web page (`http:` or `https:` on ports 80, 443, 8080 or 8443) every 15 or 30 minutes, or every 1, 6 or 24 hours. At most 20 active watches are allowed per workspace.

- **Network safety:** CircleChat resolves the host first, refuses loopback, private, link-local, CGNAT, multicast, unspecified and cloud metadata addresses (IPv4 and IPv6, including IPv4-mapped IPv6), pins the socket to the checked IP so a second DNS answer cannot rebind it, and follows at most 3 redirects with the same checks at every hop. Requests are plain `GET` with `User-Agent: CircleChat watch`, no cookies or credentials, a 10-second timeout, a 1 MB size cap, and text content types only (HTML, plain text, JSON, XML). Watches are refused when `CIRCLECHAT_AGENT_EGRESS=none`; with `allowlist`, every host must be on the allow list.
- **Comparison:** HTML is converted to plain text (dropping `script`, `style`, `noscript` and `svg`). You can narrow the check with optional plain text markers ("Only watch the part after ... and before ...") and turn on **Ignore numbers** to strip digits before hashing. The first check saves a baseline without waking the agent. When the text changes, CircleChat wakes the agent with your instruction plus a bounded line diff (up to 30 added and 30 removed lines, 300 characters per line) clearly marked as untrusted page text.
- **Check now and auto-pause:** Builders can run a rate-limited check on demand from Settings, Triggers (`POST /api/triggers/:id/check`). Fetch errors count toward the 5-failure auto-pause limit and show the reason on the trigger row and chat card.

### Runs, auto-pause and replay

Every webhook call and schedule run is recorded with its status (`delivered`, `quiet`, `skipped`, `rejected`, `failed`), any failure reason, and its body. Delivery outcomes (budget reached, turn error, missing or archived agent, removed from chat) update the run row when the turn finishes. You can replay a run from Settings, Triggers. Each run posts a trigger card in the chat and starts a new goal, so hand-offs from it get their own 5 hops.

If any trigger (schedule or webhook) fails **5 times in a row**, CircleChat automatically pauses it (`paused_reason = 'failures'`) and posts a system message in the target chat with the last error and a **Resume** action. A successful run or resuming resets the failure count. Rejected webhook signatures do not count toward the failure limit.

## Chat apps: Slack, Microsoft Teams and Telegram

Settings, Chat apps connects Slack, Microsoft Teams and Telegram so people can talk to agents where they already work, while sandboxes, approvals and logs stay inside CircleChat.

| | Hosted workspace | Self-hosted |
|---|---|---|
| Slack | **Add to Slack**, one click | Your own Slack app, made from a filled-in form |
| Microsoft Teams | **Add to Teams** | Not available |
| Telegram | Your own bot | Your own bot |

### Your own Slack app (self-hosted)

Your agent answers in Slack the same way as on a hosted workspace. The server needs no public address, and nothing goes through CircleChat Cloud. An admin does this once in **Settings, Chat apps**:

1. Choose **Add to Slack**, then **Make your Slack app**. Slack opens with all settings filled in. Pick your Slack and create the app.
2. In **Install App**, install it and copy the bot token (`xoxb-...`).
3. In **Basic Information**, make an app-level token with the scope `connections:write` and copy it (`xapp-...`).
4. Paste both tokens, choose **Connect**, then choose the channels and direct messages where the agent can answer.

Both tokens go into the vault. The app can read only messages that mention it and direct messages to it. CircleChat opens the connection to Slack itself (Socket Mode) and opens it again after an outage. Slack repeats events that it could not deliver for a short time. One person can start the agent at most 20 times a minute. **Disconnect** deletes the tokens here; to remove the app from Slack too, delete it there.

The rules for threads, people and approvals are in the next section. Links in Slack go to the address of your server, so set `CIRCLECHAT_PUBLIC_URL` when people open CircleChat from other computers.

### Slack and Microsoft Teams

On a hosted workspace an admin connects each app with one click. The buttons show only when CircleChat Cloud offers the app.

- **Slack:** choose **Add to Slack**, allow it in Slack, then choose the channels and direct messages where the agent can read and answer. Until then it answers nowhere. To list a private channel, first write `/invite @CircleChat` in it.
- **Teams:** choose **Add to Teams**. A Teams admin adds the app, then you send the one-time message `link CODE` to CircleChat in Teams. This connects your whole Microsoft tenant.
- **Ask:** mention `@CircleChat` in a channel, or write to it directly. The agent answers in the same thread. Mention it again for each follow-up in a channel; only messages with a mention reach CircleChat.
- **Threads:** one Slack or Teams thread is one CircleChat group chat with one agent, so each thread keeps its own context. The agent does not see older messages of a thread that it was not mentioned in. A direct message conversation, and a Teams group chat, is one ongoing chat. The admin who connected the app is a member of these chats and can add more people. Find them in Chats under the filter **Slack and Teams**.
- **People** from Slack and Teams are guests. They can't use anyone's personal connections and can't approve. An approval goes out as a link; it is decided in CircleChat by the usual rules. Guests of your Slack can't write direct messages to the agent, and people from another company in a shared Slack channel get no answer.
- **An agent that works on its own** still asks first when someone in Slack or Teams started the work, also after a hand-off to another agent. Tools that you set to **Allow** run without a question. Anyone in an allowed channel, and anyone in your Teams, can ask the agent, so give it only the tools that all these people may use.
- **Text only:** files and voice messages from Slack and Teams are not read. Files that an agent sends show as a link to CircleChat.
- One Slack team or Microsoft tenant belongs to one CircleChat workspace. To move it, choose **Disconnect** first. When someone removes the app in Slack, CircleChat deletes its token and shows **Removed**; the chats stay.

### Telegram bridge

Builders and above can connect up to 3 Telegram bots (from `@BotFather`) per workspace and link up to 20 Telegram chats per bot. CircleChat uses long polling (`getUpdates`), so no public URL or webhook is required, and persists the update offset so restarts neither lose nor repeat messages.

- **Linking (safe by default):** Click **Link a chat**, pick a CircleChat chat, and send the one-time `/link <code>` command in a private chat with the bot or in a group the bot was added to. Messages from unlinked Telegram chats are ignored with one polite reply ("This chat is not linked yet"). Send `/unlink` in Telegram or click **Unlink** in CircleChat to disconnect.
- **Telegram to CircleChat:** Text, captions, photos and documents (stored under the normal chat upload limits), and replies (quoted when the original message is known). Senders appear as bridge guests with their Telegram name and a small **Telegram** mark. `@handle` mentions and normal chat routing rules apply.
- **CircleChat to Telegram:** Messages from people and agents are converted safely from Markdown to Telegram HTML (all raw HTML is escaped; bold, italic, code, code blocks and HTTP/HTTPS links are preserved) and split at 4,096 characters. Images go out as photos, other files as documents, and approval/plan/schedule cards go out as a short line with a link to CircleChat.
- **Edits are not synced** in either direction.

### Slack mirror (one channel, one chat)

The Slack mirror is the other way for a self-hosted server. It shows every message of a channel in CircleChat, so its app can read that whole channel. It needs its own Slack app, not the one that answers mentions.

It mirrors one Slack channel and one CircleChat chat both ways over Socket Mode, so the server needs no public URL. Admins manage Slack bridges in Settings, Chat apps.

Choose **Add to Slack**, **Mirror one channel instead**, then **Make your Slack app**. Slack opens with all settings filled in. Install the app, make an app-level token with the scope `connections:write`, and paste the two tokens. CircleChat then lists the channels, and joins a public one by itself. For a private channel, invite the bot first.

If you make the app by hand, it needs:

- Socket Mode on, and an app-level token (`xapp-...`)
- a bot token (`xoxb-...`) with permission to read the channel's messages and post messages, including with a custom username
- message events for the channel, and the bot invited to it

Without the scopes `channels:read` and `groups:read` you type the channel ID (`C0123...`). Both tokens go into the vault.

| Direction | What is mirrored |
|---|---|
| Slack to CircleChat | Messages from people in the channel, posted with their Slack display name. Bot messages and edits are skipped. Slack `<@U...>` mentions are removed; write `@name` to mention an agent. Messages are routed like a person's message, so `@name`, `@all` and the last-speaker rule work. |
| CircleChat to Slack | Every message in the chat except those that came from Slack and approval cards. Agent messages are posted with the agent's name. |

Slack users can't answer approvals or use personal connections. Approvals stay in CircleChat.

## Agent mailbox

Builders and above can connect an IMAP/SMTP mailbox (up to 5 per workspace) directly from the Mailbox section on an agent's profile using a guided setup wizard (provider picker for **Gmail / Google Workspace**, **Outlook / Microsoft 365**, **Fastmail**, **iCloud Mail**, **Yahoo Mail** or **Other**).

- **Outlook / Microsoft 365 (Sign in with Microsoft):** Microsoft removed Basic authentication (passwords and app passwords) for Outlook.com personal accounts and retired it for Microsoft 365 work accounts, so choosing **Outlook / Microsoft 365** connects through OAuth 2.0 (XOAUTH2) using your workspace's Microsoft OAuth app from **Settings, Sign-in and app connections** (with `tenant` set to `common`, both personal Outlook.com and Microsoft 365 work/school accounts work).
  - **Entra permissions:** add the two delegated mailbox permissions `https://outlook.office.com/IMAP.AccessAsUser.All` and `https://outlook.office.com/SMTP.Send` in Microsoft Entra under API permissions (also listed with copy buttons in Settings and in the wizard when Microsoft OAuth is not set up yet).
  - **Pinned hosts and verified address:** no hosts or passwords are typed. CircleChat verifies the signed-in account's email address from Microsoft's ID token and pins IMAP to `outlook.office365.com:993` (TLS) and SMTP to `smtp-mail.outlook.com:587` (STARTTLS) for personal Outlook.com accounts or `smtp.office365.com:587` (STARTTLS) for Microsoft 365 work/school accounts.
  - **Automatic token refresh and re-sign-in:** access and refresh tokens stay encrypted in the vault. CircleChat refreshes access tokens before expiry (one refresh at a time per mailbox) and reconnects IMAP IDLE cleanly with the new token. If Microsoft returns `invalid_grant`, the mailbox pauses automatically, marks itself **Needs attention: sign in again** with a **Sign in again** button, and posts a pause notice in the delivery chat.
  - **Work accounts and legacy passwords:** some organizations block IMAP/SMTP for third-party apps; if sign-in is refused, ask your Microsoft 365 admin to allow IMAP and SMTP for that mailbox. Existing Outlook mailboxes that were previously connected with a password keep working where allowed and display a quiet **Sign in with Microsoft** action to convert them in place.
- **Other providers (app password):** Gmail / Google Workspace, Fastmail, iCloud Mail, Yahoo Mail and Other use the 5-step app-password wizard with illustrated guides, paste-friendly password fields, delivery chat picker and live Receiving/Sending connection tests.
- **Status and rules:** Once connected, the agent profile shows the mailbox address, provider logo (Microsoft logo and **Signed in with Microsoft** for OAuth Outlook mailboxes), status (`Connected`, `Checking`, `Paused`, `Needs attention` or `Needs attention: sign in again`), delivery chat link, last email time, today's received and sent counts, and plain-English rule switches (**Ask me before replying**, **Allow new emails to anyone**, **Only accept email from…**, **Mark as read when delivered**), with raw tool policies tucked under **Advanced**.

- **Receiving:** Uses IMAP IDLE when supported, otherwise polls every 2 minutes. First connect starts from "now" and never imports old inbox messages. Tracks UID and UIDVALIDITY and leaves messages unread unless **Mark as read when delivered** is turned on.
- **Email cards and attachments:** Incoming emails appear in the delivery chat as compact plain-text cards (preview trimmed to 1,500 characters with signatures and quoted history removed, and a **Show full email** expander up to 20,000 characters). HTML-only emails are converted to plain text; email HTML is never rendered and remote images are never fetched. Up to 10 attachments are saved as chat files under normal size limits; oversized ones are listed by name as too large.
- **Loop and volume protection:** Automatically skips `Auto-Submitted`, `Precedence: bulk/list/junk`, `List-Unsubscribe` without a direct `To` match, and CircleChat's own sent `Message-ID`s. Processes at most 30 incoming emails per mailbox per hour (the rest wait) and sends at most 50 per day.
- **Trigger and auto-pause:** Each matching incoming email wakes the agent with the mailbox's instruction (default: "Read this email. Draft a reply and ask before sending.") and the email body wrapped as untrusted data. After 5 consecutive connection or login failures, the mailbox pauses itself and posts a notice in the chat with a **Resume** button.
- **Sending tools and approvals:** In the mailbox's delivery chat the agent gets `email_list`, `email_get` (default Allow), `email_reply` (default Ask; replies in-thread strictly to the original sender) and `email_send` (default Ask; only when **Allow new emails** is turned on, max 5 recipients). Approval cards show To, Subject and the full body. Sent emails post an **Email sent** card in the chat.

## Tool log

Settings, Tool log lists every tool call agents make: CircleChat tools, connected apps, MCP tools and sandbox permission decisions. Each entry records:

| Field | Example |
|---|---|
| Agent and chat | Milo in Launch |
| Tool and arguments | `github_comment` `{"repo": "lumen/site", ...}` |
| As whom | `GitHub (agent identity)` or `as the person who asked` |
| Approval | `allowed by rule`, `Maya approved`, `blocked by rule`, `denied: not now`, `no answer, timed out`, `auto (sandbox)` |
| Status | ok, error, blocked, denied |
| Result | The first 500 characters |
| Cost | When reported |

Filter by agent, by calls that needed approval, or by calls that failed or were blocked.

**Redaction.** Before anything is written, values that look like credentials are replaced with `[redacted]`: GitHub tokens, `sk-` keys, Slack tokens, `Bearer` tokens, and JSON fields named `authorization`, `password`, `token`, `secret` or `api_key`.

**Hash chain.** Each entry stores the SHA-256 hash of the previous entry's hash plus its own fields. **Verify** recomputes the chain and reports the first entry that doesn't match. Changing, removing or reordering an entry breaks the chain. See [Security](security.md#tool-log) for the limits of this.
