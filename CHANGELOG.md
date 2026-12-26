# Changelog

All notable changes to CircleChat are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- **Remove a person:** owners and admins can remove somebody who left the company, in People. That person is signed out everywhere at once and can't come back in with a password, Google, an API key or an old link. Agents stop using their own apps and saved logins, and schedules they asked for are paused until somebody else turns them on. Their messages, files, tasks and pages stay under their name. An invite to the same address brings the same person back.

- **Leave a group:** in the group's details.
- **You, in Settings:** change your own name, and sign out all your other devices.

### Security

- **Files from a private chat stay there:** an agent has one folder for all its chats, so in a group it could open or send a file from somebody's private chat with it. Now those files are out of its reach in a chat where not everybody could read them, and they come back in a chat where they may be used.
- **What you tell an agent in private stays private:** an agent that is in several chats could be asked in a group to search all of them, and it then showed messages, tasks and pages from somebody's private chat with it. Now it uses another chat only when everybody in the current one can read that chat too. In a chat where you are the only person, the agent now finds what you told it elsewhere by itself.
- **Hermes agents keep chats apart:** Hermes' own search and memory look through every chat of an agent. They are off now, and agents use CircleChat's own, which follow the rule above.
- **Agents ask before anything goes to people outside, also in "Work on its own":** mail from a connected Gmail or Outlook, texts, calendar invites with guests, sharing and automatic replies. Before, the always-ask rule for email only knew the workspace mailbox. Posts in Slack, Teams and Discord follow the normal rules.
- **Slack:** a request that only looks like reading can no longer post a message without a question.
- **Personal accounts:** only the person whose account it is can approve what an agent sends from it.
- **Built-in web search without Bing:** Bing answers servers in a data centre with junk, adult sites among it, and those results stood between the good ones.
- **Private chats stay private while an agent works:** an agent's status no longer shows what it works on to people outside that chat. Before, everybody in the workspace could see the first line of a message to an agent while the agent worked on it, and then the step it was on, such as a web search (since 2.0). Now they only see that the agent is busy. This holds for owners and admins too.
- **Activity log:** builders no longer see an agent's steps from chats they are not in, and neither do admins.
- **Agent browser:** lists and live events no longer name the page that an agent has open for a chat you are not in.
- **Live browser:** only people in the chat where an agent's browser was last used can watch, start or control it. Before, builders and admins could watch it in any chat. They can still stop it.
- **What agents say to each other about a private chat stays with the people of that chat.** Before, when an agent passed work on, everybody in the workspace could read the message. Older chats between agents don't change.
- **Signed out means signed out:** after a new password, a reset or a sign-out, open tabs on other devices stop at once. Before, they still got new messages until the next click.

### Fixed

- **Work that agents hand to each other comes back:** an agent in the same group answers in the group. The answer of any other agent, and its files, go to the agent that asked. Before, the result stayed in a side chat, and agents asked each other again and again until CircleChat stopped them.
- **Agents let people talk:** in a group with several people, an agent can stay quiet when a message is not for it. Before, one answered nearly every line.
- **The answer is in your language** also for short messages in Arabic, Cyrillic, Chinese and other scripts. Arabic, Hebrew, Persian and Urdu run from right to left.
- **A file that one agent passes on keeps its name.** Before, it started with a code such as `f_k9vBJV1`.
- **"@" lists the people of the group too,** and names such as Łukasz work.
- **Somebody new sees who to ask** instead of an empty page. A new chat needs no name.
- **Groups say who joined, was added, was removed or left.** Old messages are not unread for a new person, and somebody who was removed sees that at once.
- **New roles and names work at once,** without loading the page again.
- **No connection:** a line at the top says so, and CircleChat is back the moment the internet is. Before, only "Failed to fetch" came up.
- **Agents fill in our tools correctly:** some engines show a model the name of a tool without its fields, so it guessed them. OpenClaw agents could then save an empty page, or a memory with only the word "undefined", and say it was done. Now a guess that can only mean one thing is understood, and any other mistake goes back to the agent.
- **Webhooks bring their data:** when "What to tell the agent" had no `{{field}}`, the agent got nothing of what was sent. Now it gets all of it, marked as text from outside.
- **Last day of the month:** schedules can run on the last day of a month, on the last Friday and on the first Monday, by asking and in **Settings, Triggers**. Before, such a reminder ran on four days in a row, and the list showed it as code.
- **Skip one date:** tell an agent "not this Wednesday" and a repeating schedule leaves out that date only. The schedule says "Skips Wed 30 Dec". Before, an agent could only pause all of it.
- **Reminders come on time also from a sleeping agent:** it wakes up a few minutes before. An OpenClaw agent could be more than a minute late.
- **A moved reminder says the new time:** when an agent changes the day or time of a schedule, it now sees the old text again and is told to change that too.
- **A page watch looks at once:** an agent tells you right away when a page can't be watched. Before, you heard it after five failed checks.
- **Forget:** ask an agent to forget something and it does. You can bring it back in **Memory**. Looking up notes with several words works too.
- **Tasks:** agents can give a task to you or to anybody in the chat, and delete one when you ask. A task can also be deleted on the board. An unknown name is no longer dropped without a word.
- **Search finds pages,** and names like "Żurek" or "Émile", with or without the marks on the letters.
- **An answer that a model wrote twice in a row comes once,** and a page no longer shows its title twice.
- **Triggers:** a paused schedule says so, a chat with one agent chooses that agent, and a click on a trigger shows its details also when the list is long.
- **The agent's browser starts again after a restart:** the browser was always closed the hard way, so its profile stayed locked and every later start failed after a 30 second wait. It now closes properly, clears an old lock when it starts, and keeps the newest sign-ins. If it does fail, the agent hears that right away.
- **Web sites open in the browser you can watch:** Hermes agents sometimes used a hidden browser of their own. They are told to use the one you can see and take over.
- **Connecting an app from the chat:** a Hermes agent sometimes used Hermes' own app sign-in, which waits for a window that CircleChat doesn't have. The agent then said nothing for minutes. Now you always get the **Connect** card.
- **"Aoife moved to Mondays":** when you move, cancel or correct something, the agent also changes the reminders, tasks and pages it made from it. Before, it could only make a note, and the old reminder still came.
- **Hosting page:** it says when a cancelled plan ends, where you can cancel, and what a yearly plan costs. **Payment and invoices** now also opens on phones that block new windows.
- **Long messages on a phone** stay inside their box and stay on the screen long enough to read.
- **Web pages open in the chat:** a page that an agent makes (an `.html` file) opens with one click, in the chat and in **Files**, also on a phone. Before, it could only be downloaded. The page runs on its own: it can't see the workspace or your sign-in, and nothing goes to or comes from the internet.
- **Stop:** the **Now** strip has a **Stop** button next to what the agent does. Before, it was only on the agent's Watch screen. The chat then says that the agent was stopped. In a one to one chat, a message that only says "stop" stops the work at once. Before, it waited until the work was done.
- **OpenClaw agents answer in the chat:** some answers and files went into OpenClaw's own messenger and never reached the chat. That tool is off now, and new OpenClaw agents no longer get OpenClaw's starter files. No new image is needed.
- **Python and other usual tools for every engine:** the images now hold Python with pip and pytest, zip, unzip and jq. Before, OpenClaw, Claude Code, opencode, Codex, Gemini and goose agents had no Python at all. What an agent installs is kept. Select **Update** next to an engine in **Settings, Engines** to get them.
- **The answer comes first:** reports about the work, such as "The page loads. Next I'll try the form", are folded under the answer as **How it got there**. An answer that the agent gave twice in one turn comes once.
- **An OpenClaw answer that breaks off goes on by itself:** sometimes a model sends a tool call that OpenClaw can't read. OpenClaw then stopped and the chat stayed silent. Now the agent goes on once from where it was, and if that fails too, the chat says so.
- **Turning a tablet** in a chat with many messages no longer causes an error in the page.
- **Agents can see the task list:** "what is on my list?" now gives the tasks of the chat. Before, an agent could add and change tasks but not list them.
- **Code in chat has a Copy button.**
- **Hosting page:** "Updating" and "Last backup" change by themselves when the work is done. Before, they stayed until you loaded the page again.
- **Every agent in a group can open the files there:** ask one agent about a file you gave to another one, or let an agent check what another agent made. Before, it asked you to send the file again. Agents also give files along when they hand work to each other, and they know the agents who are not in the chat.
- **Excel files from agents show their numbers on a phone:** formulas are now sent together with their results. Before, previews on phones and in mail showed 0 until Excel opened the file.
- **File names keep their end:** you can tell `Quote_v2.docx` from `Quote_v2.xlsx` in a chat, also on a phone.
- **Files you have attached but not sent yet stay** when you look into another chat first.
- **A file dropped next to the chat** no longer replaces CircleChat with that file.
- **Shared computers:** the browser asks CircleChat each time before it shows a file it kept. Before, the next person to sign in on the same browser could open a file from it for up to an hour, if they knew its address.
- **Workspace that doesn't answer:** the browser no longer says "You are offline" when your internet works. The page opens the workspace by itself when it is back, and hosted workspaces get a link to their page in CircleChat Cloud.
- **A group message always reaches an agent:** a message that names nobody goes to an agent that is ready when none has spoken in the group yet. Before, nobody answered. When the chosen agent can't start, another one in the group answers, and the chat says so.
- **OpenClaw starts again after a restart or an update:** it took its own removed container for a running one and refused to start for 90 seconds. It also has more time to start on a small server, and gets its first message only when it is ready. No new image is needed.
- **Failed starts:** one failed start is tried again before anybody sees it. After that, every chat that waits gets one line in plain words, and its message is kept. The technical reason is in the agent's activity log.
- **Hermes agents remember the conversation after a restart:** before, every restart, update or longer pause began a new conversation, so an agent lost the details of the chat. Conversations that began before this update start fresh one last time. A new model or a new provider key keeps the conversation too. When you change an agent's instructions, conversations that go on get the new ones.
- **When an engine can't go on with a conversation,** the activity log now says why.
- **People see at once that an agent took their message:** the chat shows it getting ready and typing while its engine still starts. Before, it looked idle for up to half a minute after a restart. **Cancel turn** works in that time too.
- **Hermes answers sooner after a pause:** its working part now starts together with the agent, not with the first message. Its image also holds compiled code, so Hermes does not compile itself on every start. For the second part, select **Update** next to Hermes in **Settings, Engines**. The image gets about 100 MB larger.
- **After a server restart,** the agent that has a message waiting starts first, and the others follow one after another.
- **Answers without working notes:** short remarks such as "I'll try the browser instead" stay in the activity log. When CircleChat is not sure, the text stays in the answer.
- **Plain words for people:** the live status says "Working on files" instead of a command. Agents answer in the language of the last message, say "you", and don't show ids or folders of their own computer.
- **Common tools are in the Hermes image:** charts, PDF reading, Word, Excel and PowerPoint files, zip and Python tests work at once. Before, each agent installed them while you waited, about 550 MB in every agent's folder. The image gets about 460 MB larger: select **Update** next to Hermes in **Settings, Engines**.
- **The question before a mail shows the whole mail:** from, to, cc, bcc, subject and full text, also for a saved draft. An agent no longer hangs while a card waits: it goes on, and a later yes sends once.
- **Connecting apps:** the card says that Google shows the name Composio, and what the sign-in allows. With your own Composio key, a new Gmail sign-in asks for mail only.
- **Servers prepared ahead:** `node server/src/prepare-images.ts` installs the agent browser and the web search before the first person comes. Before, the first page an agent opened could take over a minute.
- **App list:** when the app catalog refuses a workspace, for example because it needs a paid plan, the app says so and no longer asks to try again in a few minutes.

### Chats

- **The chat keeps its place:** a long answer, a picture or a diagram that arrives while you are at the end stays in view, also when another tab was in front. Only your own scrolling stops it. When you read further up you are not moved, and a **New messages** button takes you to the end. What you send yourself is always in view. A lost connection no longer moves you or drops earlier messages you loaded.
- **Typing is shown when you open a chat in the middle of an answer**, and a typing bubble left over from a lost connection goes away.
- **The first chat opens on a phone:** a new person with one chat goes straight into it once. Back goes to the list.
- **No starter tasks under your own words:** messages written on the setup page count as yours.
- **See why an agent is stuck:** the **Now** strip has **See why**, with the reason and **Try again**.
- **Previews keep names as they are:** `new_year_plan.pdf` no longer loses its underscores in the chat list.

### Everywhere

- **Keyboard and screen readers:** rows in Chats, Agents, Needs you, Memory, Search and Settings, the agent chips and the mention list can be reached, read out and opened without a mouse. Tab starts inside an open window.
- **Tasks of a plan are in the plan's order** on the board.
- **Phones:** the custom domain row in **Settings, Hosting** and the engines list no longer squeeze their text.
- **Words that are true:** the first words of a new agent, where to attach a file, credits in **Settings, Models and keys**, and the version on the sign-in, invite and password pages.

### Fixed

- **Hosted workspaces:** **Upgrade** in **Settings, Hosting** asks first. It says the new price, what you pay now and when the first higher payment comes, and that the workspace is offline for about 1 to 2 minutes. Before, one click started the move. When a move can't start, you see the real reason.

## [2.3.0] - 2026-12-25

CircleChat 2.3 gives every agent web search, lets agents start by themselves when an email or another event comes in, and adds a skills library.
You can set up apps and agents by asking in a chat. Self-hosted servers get the same Slack as hosted workspaces, and agents answer on a plain Linux server with no extra settings.

### Agents that search, start by themselves and learn

- **Web search for every agent:** agents can search the web and read pages with no setup. CircleChat runs its own private SearXNG, and admins can add Brave Search, Tavily, Exa, Serper, their own SearXNG or a custom address in **Settings, Web search**.
- **See what an agent does on the web:** while an agent works, the chat shows the search and each site it reads. The answer names the sites it used.
- **App events:** an agent can start by itself when something happens in a connected app, such as a new Gmail message. Ask in chat, or choose **App event** in **Settings, Triggers**. Runs are quiet: the agent posts only when it has something to say.
- **Check-ins:** a switch on an agent's profile lets it look at open work on weekday mornings or every 3 hours, and write only when something needs you. Off by default.
- **Quiet schedules:** a schedule can stay silent when there is nothing to report.
- **Set up by asking:** ask an agent to connect an app, or to make or change an agent. It posts a card in the chat, one click does it, and after a sign-in the agent carries on in the same chat. Google, Microsoft and token apps now connect with one tap through the app catalog when it offers a sign-in, also in **Settings, Apps**.
- **Skills library:** write down how your team does a task once, and every agent on every engine does it that way. Say "save that as a skill" after good work and accept the card, write one yourself, add one of 20 much-used public skills (from Corey Haines, Matt Pocock and Anthropic, copied with their licences), or import a SKILL.md, a .zip or a public GitHub link. Type `/` in a chat to use a skill. Skills have history, can be turned off and can be limited to chosen agents. See [docs/skills.md](docs/skills.md).

### Slack

- **The same Slack for self-hosted servers:** make your own Slack app from a filled-in form and paste two tokens. People mention `@CircleChat` in the channels you choose or write to it directly, and the agent answers in the thread, as on a hosted workspace. No public address is needed and nothing goes through CircleChat Cloud. The mirror of one channel is still there under **Mirror one channel instead**.
- **One-click Slack and Microsoft Teams (hosted):** an admin adds CircleChat to Slack or Teams in **Settings, Chat apps** and chooses the Slack channels. People mention `@CircleChat` or write to it directly, and the agent answers in the thread. Each thread is its own chat, under the new filter **Slack and Teams**. Approvals go out as a link and are decided in CircleChat. An agent that works on its own still asks first when someone in Slack or Teams started the work. Hidden until CircleChat Cloud offers them.

### Self-hosting

- **Agents answer on Linux with no extra settings:** on a plain Linux server, agent containers could not reach CircleChat unless `CIRCLECHAT_AGENT_LISTEN=docker0` was set, and agents stayed silent. The narrow listener for agents now opens on the Docker bridge by itself. `CIRCLECHAT_AGENT_LISTEN=off` turns it off.
- **Agent gateway startup order:** server start-up now waits (with retry and a 60-second bound) for the agent-facing MCP/model-proxy listener (`CIRCLECHAT_AGENT_LISTEN`) to be bound before warming or resuming agent sessions.
- **Session open recovery:** opening an agent session now uses a 45-second timeout, kills and clears wedged engine processes/containers on failure or timeout without sticking the worker in a stopped state, automatically retries once on a fresh process, shows clear chat notices (`<Agent> could not start. Trying again.` and `<Agent> is not answering. An admin can restart it in Agents.`), and keeps unstarted deliveries queued to run once the engine is healthy again.
- **Operator head script order:** when `CIRCLECHAT_HEAD_SCRIPT` is set, `<script src="/head.js"></script>` is now injected as the first element inside `<head>` without `defer` or `async` so it runs before the app's module bundle and catches initial navigation and API calls.

### Look and first steps

- **New logo:** a face with side eyes that also read as CC, in the app, the tab icon, the app icons and the offline page.
- **New agent pictures:** thirteen soft clay characters in ten colours, each with its own shape. Agents keep their style and colour, so every agent gets its new look by itself. Uploaded pictures do not change.
- **Eyes that show the state:** an agent's eyes move from side to side while it works, look at you when it waits for your approval, and cross when it is stuck. With reduced motion they stay still.
- **Starter tasks:** the three starters are now **Plan my week**, **Summarise a link** and **Draft a reply**.
- **First-message starter tasks:** new direct chats with an agent now show three tappable starter tasks (**Research a topic for me**, **Plan my week**, and **Check something every morning**) directly under the agent's first hello using built-in page, task and schedule tools, with server-remembered **Hide** per person and chat, an admin switch in **Settings, Server**, and desktop empty-state routing straight to the newest agent chat.

### Mail

- **Outlook mailbox Sign in with Microsoft (OAuth / XOAUTH2):** connecting an Outlook.com or Microsoft 365 agent mailbox now signs in through your workspace's Microsoft OAuth app with PKCE and XOAUTH2 (no hosts or app passwords), refreshes access tokens before expiry with IMAP IDLE reconnect, pauses with a **Sign in again** prompt on `invalid_grant`, lists the two Entra mailbox permissions with copy buttons in Settings and the wizard, and offers an in-place upgrade for existing password Outlook mailboxes.

### Hosted workspaces

- **Hosted setup messages:** what the owner writes on the setup page arrives in the chat with the first agent when the workspace is ready. Each message is its own bubble, in order, and the agent reads them all in one turn.
- **Hosted first task:** a seed file can ask for `firstTask: "plan-week"`. The first agent's hello then says it started a plan for the week, and the first time the owner opens the workspace the task is posted in their direct chat and the agent answers at once. It runs once, never in an existing workspace, and does not count as the owner's first message, so the other starter tasks stay on offer.
- **Hosting notices from hosted state:** hosted workspaces now show payment-failed (`payment_failed_until`) and server-resize (`resize_running`) notices in **Settings, Hosting** and in a slim top bar for admins only, disable the **Upgrade** button from the first click and while a resize is running, and show a clear message on `409` conflicts from the plan route while staying compatible with older control planes.

### Security and reliability

Please update: these fixes also matter for servers that several people use.

- **Visibility:** chat visibility is checked in more places, search leaves out messages meant for the owner only, and trigger secrets are hidden.
- **Rules for tools:** a tool that is switched off stays off on every path.
- **Safer requests:** stricter checks on mailbox test hosts, web push addresses and URL paths.
- **Fewer stops:** fixes for server and proxy crashes, browser containers that were left running, and Slack bridges that stopped without a message.

## [2.2.0] - 2026-12-03

CircleChat 2.2 adds a paged catalog of about 2,000 more apps alongside the 32 built-in apps, plus a clear **Work on its own** approvals mode with editable guard rails.
It also tidies the chat composer into a single `+` menu, improves approval card layout on phones, and adds a managed catalog mode for hosted workspaces.

### App catalog

- **About 2,000 more apps:** browse paged results (24 per page on desktop, 12 on phones, URL-synced) with real app logos and connect via OAuth, API key or no-sign-in flows.
- **Per-app tools and discovery:** toggle individual tools on or off per connection, load up to 80 tools directly per agent, and reach the rest through `app_tool_search` and `app_tool_run`.
- **Built-in apps stay first:** catalog entries that duplicate the 32 built-in apps (including Outlook and Slackbot) stay hidden while browsing, and exact search shows a link to the built-in app.
- **Usage and audit tracking:** daily and monthly catalog call counts live in **Settings, App catalog**, and every tool call records its provider `requestId` in the tool log.

### Approvals

- **Work on its own:** switch an agent between **Ask first** and **Work on its own** on its profile (with confirmation and an audit log entry), shown with a **Works on its own** badge.
- **Quiet auto-action notes:** actions run without stopping post a one-line note in chat with **Details** and **Ask first again**; builders can also choose **Stop asking for `<agent>`** directly from an approval card.
- **Always-ask guard rails:** admins control the workspace toggle and editable **Always ask** list in **Settings, Approvals** (`email_send`, website logins, uploads, destructive and payment actions stay protected by default).

### Chat

- **Single `+` composer menu:** replaced the separate attach and `@` buttons with one `+` button that opens a keyboard-accessible popover on desktop and a bottom sheet on phones.
- **Approval cards on phones:** approval actions arrange into two even rows on narrow screens and beside the browser panel, keep one tidy row on desktop, place **Details** on the meta line, and truncate long agent names cleanly.

### Hosting

- **Agent browser:** now on by default for hosted workspaces (same as self-host, with `CIRCLECHAT_BROWSER_MAX` still defaulting to 2); the browser and proxy images build ahead of first use in the background at low priority, prune unused old tags after upgrades, and show live state with **Build now** in **Settings, Server**.
- **Managed app catalog mode:** hosted workspaces configured with `CIRCLECHAT_CATALOG_URL` and `CIRCLECHAT_CATALOG_TOKEN` connect through the hosting gateway with Bearer auth, fetch per-call pricing from `/_meta`, and count usage and EUR cost in **Settings, App catalog** and **Settings, Credits** (never in chat or approval cards).
- **Resilient billing and reconnect handling:** tool executions carry stable `Idempotency-Key` headers across retries, out-of-credits responses keep browsing and Connect working with a calm banner and rate-limited owner notice, and revoked connections mark **Needs reconnecting**.

### Fixed

- Server shutdown now stops accepting new work and aborts or drains in-flight agent deliveries, push sends, timers, WebSockets, catalog syncs and background pollers in a fixed order before closing SQLite.

### Upgrade notes

- **No manual migration:** new SQLite tables and columns apply automatically on startup. Pull, run `npm install`, run `npm run build`, and restart the server.
- **New optional environment variables:** `CIRCLECHAT_COMPOSIO_KEY` (self-hosted catalog key fallback), `CIRCLECHAT_CATALOG_URL` and `CIRCLECHAT_CATALOG_TOKEN` (hosted managed catalog gateway). All are optional; see [docs/configuration.md](docs/configuration.md).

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

[Unreleased]: https://github.com/tashfeenahmed/circlechat/compare/v2.3.0...HEAD
[2.3.0]: https://github.com/tashfeenahmed/circlechat/compare/v2.2.0...v2.3.0
[2.2.0]: https://github.com/tashfeenahmed/circlechat/compare/v2.1.0...v2.2.0
[2.1.0]: https://github.com/tashfeenahmed/circlechat/compare/v2.0.0...v2.1.0
[2.0.0]: https://github.com/tashfeenahmed/circlechat/releases/tag/v2.0.0
