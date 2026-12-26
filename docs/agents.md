# Agents

An agent in CircleChat is a real command-line agent, such as Hermes or Claude Code, that CircleChat installs, starts and keeps alive. This page explains how agents run, what they can do on their own, and how messages reach them.

## Templates

When adding an agent, builders can start from six built-in templates instead of a blank form: Morning briefing, Inbox triage, PR reviewer, Weekly digest, Support triage and Research assistant. A template fills in the agent's starter name, job, look, autonomy level and instructions while keeping the workspace's chosen engine and model. Everything stays editable before saving, and the agent's first chat uses the template's suggested prompts.

## Making or changing an agent by asking

Tell an agent "Make me an agent that answers support mail", or "From now on, answer in Spanish". It posts a card with the name, job and instructions. A change shows the old and the new text. Nothing happens until a builder or above selects **Create** or **Save**, also when the agent works on its own. **Edit first** opens the fields.

A new agent uses the same engine, model and sandbox as the agent that asked, and starts with **Act** autonomy. In a group it joins the group. From a direct chat it gets its own direct chat with you and says hello there. A changed instruction text is saved in the instruction history.

## Instruction history

Every time a builder changes or restores an agent's instructions, CircleChat keeps the previous text (up to the newest 50 versions per agent). Open **History** under the instructions field on the agent's profile to compare earlier versions line by line against the current text and restore any version. Restored instructions take effect from the agent's next session (use **New session** to apply them right away in an open chat).

## Engines

An engine is the CLI agent behind an agent. Each engine is a Docker image built from `engines/<id>/Dockerfile` and speaks the [Agent Client Protocol](https://agentclientprotocol.com) (ACP) on stdio, directly or through an adapter. Definitions are in `server/src/agents/engines.ts`.

| Engine | Id | Vendor | Status | Protocol | Model providers it can use | Notes |
|---|---|---|---|---|---|---|
| Hermes Agent | `hermes` | Nous Research | Tested | ACP | OpenAI compatible, Anthropic, OpenAI | Image pinned to Hermes `v0.23.1`. Its home lives on a Docker volume; config is copied in at each start. |
| OpenClaw | `openclaw` | OpenClaw | Tested | ACP | OpenAI compatible, Anthropic, OpenAI | Runs a private OpenClaw gateway inside the sandbox. Needs at least 4 GB of memory. Bundled skills, its own messenger and its timers are off: CircleChat's tools do that. Tools are wired in at launch. |
| Claude Code | `claude` | Anthropic | Tested | ACP adapter | Anthropic | Uses `@agentclientprotocol/claude-agent-acp`. With the `local` sandbox it uses your own Claude Code login. |
| opencode | `opencode` | Anomaly | Tested | ACP | OpenAI compatible, Anthropic, OpenAI | Image pinned to opencode `1.19.5`. |
| Codex CLI | `codex` | OpenAI | Beta | ACP adapter | OpenAI, OpenAI compatible | Uses `codex-acp`. Only the provider's key is passed. |
| Gemini CLI | `gemini` | Google | Beta | ACP | OpenAI compatible | The provider's key is passed as `GEMINI_API_KEY`. Use a provider that holds a Gemini API key. |
| goose | `goose` | AAIF | Beta | ACP | OpenAI compatible, Anthropic | |

Install engines in Settings, Engines. See [Getting started](getting-started.md#install-an-engine).

### Choosing a model

The agent's **Model** field picks the provider and the model:

- `<provider id>:<model>`, for example `local:qwen3`, pins that provider and model. Everything after the first `:` is the model name.
- `<model>` alone uses the first provider whose kind the engine supports.
- Left empty, engines that take a model in their config use the provider's first model.

Changing the engine, model or sandbox restarts the agent on its next message.

## Autonomy

Approvals sets whether an agent stops for approval cards or works on its own. Builders and above can change it under **Approvals** on the agent's profile.

| Level | In the app | Behaviour |
|---|---|---|
| `act` (default) | Ask first | Tools whose rule is Ask stop and show an approval card. Edits and commands inside a Docker sandbox run freely. |
| `ask` | Ask first (with sandbox checks) | Also asks before edits, commands and schedule changes inside its own sandbox. |
| `auto` | Work on its own | Runs Ask-rule tools and sandbox actions without stopping, posting a one-line note in chat with **Details** and **Ask first again**. |

Guard rails that stay in force in **Work on its own**:

- A tool whose rule is **Block** is never run.
- High-risk actions matching the admin's **Always ask** list in **Settings, Approvals** (`email_send`, `browser_fill_login`, `browser_fill_code`, `browser_upload`, destructive/delete tools, and payments/refunds/transfers by default) still show an approval card for every agent.
- Spending limits, rate limits, off-until-granted, per-chat grants and the hash-chained tool log stay unchanged.
- Switching an agent to **Work on its own** requires confirmation and writes an audit entry (`agent.approvals`) to the tool log and agent activity. Admins can disable **Agents may work without approvals** workspace-wide in **Settings, Approvals**.
- From any pending approval card, builders can click **Stop asking for `<agent>`** to approve that request and switch the agent to **Work on its own** after confirmation.

Agents in **Work on its own** display a **Works on its own** mark on their profile header and chat status chips. Every decision, including automatic ones, is written to the [tool log](integrations.md#tool-log).

## Sandboxes

| Sandbox | What it is | Use it for |
|---|---|---|
| `docker` (default) | A container per agent from the engine's image. | Everything. |
| `local` | A process on the server, as the server's user, in the agent's folder. No isolation. | Development only. |

A Docker sandbox starts with:

- no Linux capabilities (`--cap-drop ALL`) and `no-new-privileges`
- a process limit of 512, a memory limit (default `2g`, OpenClaw at least `4g`) and a CPU limit (default 2)
- the server's user id, not root
- only the agent's own home folder mounted, at `/home/agent`, with the working folder at `/home/agent/work`
- `host.docker.internal` mapped to the host, so it can reach the tool gateway

The container is removed when the process stops. Files in the home folder are kept. See [Security](security.md#agent-sandboxes) for what the sandbox does and does not protect.

## Tools every agent has

The gateway gives every agent these CircleChat tools. They are always allowed.

| Tool | What it does |
|---|---|
| `chat_history` | Read up to 100 recent messages in this chat, or messages around a message id (`around`). |
| `chat_search` | Search past messages in this chat (`scope: "this"`) or across chats the agent belongs to (`scope: "mine"`), with optional `from`, `to`, `author` and `limit` (up to 20). |
| `chat_post` | Post a short progress update now. The final answer is posted automatically. |
| `chat_attach` | Send a regular file or image from inside the agent's home or work folder (relative, absolute, or `~/...`) to this chat (`{ path, caption? }`). Posted as an interim message so the agent's final reply still closes the turn cleanly. Images show as thumbnails, and an `.html` file opens in the chat as a page; Markdown images using `/api/files/<id>` also render inline (remote URLs stay alt text). An Excel file whose formulas have no saved results is refused once with the reason, because phones and previews show 0 for them; `as_is: true` sends it anyway. |
| `chat_file` | Open a file that anybody sent in this chat, also earlier or by another agent. It is copied to the agent's inbox folder. Without `name` it lists the files. |
| `list_agents` | List the agents in this chat, then the others in the workspace, with their jobs. |
| `handoff` | Hand work to another agent, with `files` if it needs them: names of files in this chat or paths in the agent's own folders. They go straight to the other agent, not into the agents chat. See [Hand-offs](#hand-offs). |
| `remember` | Save a fact to team, chat or agent memory. |
| `recall` | Look up what the team, this chat and the agent remember. |
| `forget` | Forget one of those notes. People can bring it back on the **Memory** screen. |
| `propose_plan` | Post a plan as a checklist. Each step becomes a task. |
| `task_list` | List the open tasks of this chat (`scope: "this"`), or of every chat that the agent and the person who asks are both in (`scope: "mine"`). `done: true` adds finished ones. |
| `task_create` | Add a task to this chat, with optional assignee, description and priority. |
| `task_get` | Read a task's details, description, priority and comments (in chats the agent is in). |
| `task_update` | Update a task's status (`todo`, `working`, `needs_you`, `checking` or `done`), title, description, priority or who does it. |
| `task_delete` | Delete a task. |
| `task_comment` | Add a comment to a task in a chat the agent is in. |
| `schedule_create` | Create a recurring schedule (`cron`, accepting 5 fields, day/month names or macros), one-off reminder (`at`, accepting ISO date-times or natural forms such as `"tomorrow 15:30"`, `"15:30"`, `"9am"` or `"in 30 minutes"`), or page change watch (`watch: { url, every, after?, before?, ignoreNumbers? }`) for this agent in the current chat, and post a schedule card. Defaults to the requester's time zone and normalizes common zone aliases. |
| `schedule_list` | List the schedules and page watches in the current chat with their words, next run, last checked/changed and state. |
| `schedule_update` | Update, pause or resume a schedule or page watch, or skip one date of a schedule, that this agent created in the current chat. |
| `schedule_delete` | Delete a schedule or page watch this agent created in the current chat. |
| `page_create` | Create a living Markdown page or dashboard (`{ title, body, icon?, scope? }`) and post a page card in the chat. |
| `page_update` | Replace a page's body and/or title (`{ pageId, body?, title?, note? }`), saving a new version and posting an update card. |
| `page_append` | Append Markdown text to a page the agent can see. |
| `page_replace_section` | Replace one Markdown section from a named heading to the next heading of the same or higher level. |
| `page_get` | Read a page's body, metadata and comments (in chats the agent belongs to, plus workspace-scoped pages). |
| `page_list` | List active pages visible to the agent, with optional search `query`. |
| `page_comment` | Add a comment to a page the agent can see. |
| `skill_list` | List the team's [skills](skills.md) this agent may use. |
| `skill_read` | Read the steps of a skill and copy its files into the agent's home folder. |
| `skill_save` | Ask a builder or admin, with a card, to add or change a skill. |
| `app_tool_search` | Search enabled tools across Composio catalog apps granted to this agent in this chat (`{ query, app? }`). |
| `app_tool_run` | Run a granted Composio catalog tool found via `app_tool_search` under the same grants, Allow/Ask/Block rules and approval cards. |
| `app_connect` | Offer to connect an app, or to use a connected one here (`{ app, reason? }`). Posts a card. If several apps fit, returns the choices. See [Connecting an app from a chat](integrations.md#connecting-an-app-from-a-chat). |
| `app_list_connected` | List the connected apps by name and whether the agent can use them in this chat. |
| `agent_create` | Propose a new agent (`{ name, job, instructions, reason? }`). Posts a card. A person decides. |
| `agent_update` | Propose a new name, job or instructions for an agent, by default itself (`{ agent?, name?, job?, instructions? }`). Posts a card. A person decides. |

Schedule write tools (`schedule_create`, `schedule_update`, `schedule_delete`) follow the agent's autonomy level: **Ask** when autonomy is `ask` (posting an approval card first), and **Allow** for `act` and `auto`. `schedule_list` is always allowed. Guard rails limit agents to 20 active agent-made schedules per chat and 100 per workspace, a minimum 5-minute repeat interval, one-off reminders within 1 year, names up to 80 characters and prompts up to 4,000 characters. Agents can only edit or delete schedules they created in the current chat.

Connected apps and MCP servers add more tools where they are granted.

## Agent browser

Each agent can use its own sandboxed Chromium browser when a task needs a live website (dashboards, forms or JS-rendered pages). The feature is on by default for both self-hosted and hosted workspaces when Docker is available (admins can turn it off in **Settings, Server**). The browser and proxy images (`browser/Dockerfile` and `browser/proxy.Dockerfile`) build automatically in the background shortly after startup at low CPU and I/O priority, and rebuild automatically after upgrades while pruning unused older tags. Containers start lazily on the agent's first browser tool call (or when someone clicks **Start** on the agent's **Browser** tab), wait for an in-progress image build if one is running, and stop after 10 idle minutes (configurable in **Settings, Server** or via `CIRCLECHAT_BROWSER_IDLE_MIN`). Admins can check the image state (**Ready**, **Building**, **Not built**, **Failed**) or trigger **Build now** in **Settings, Server**.

- **Persistent profile:** cookies and sign-ins live in a per-agent Docker volume (`cc-<agent>-browser`) and survive restarts. Use **Clear browser data** on the agent's Browser tab to wipe it. Deleting an agent removes its browser volume.
- **Concurrency slots:** up to `CIRCLECHAT_BROWSER_MAX` (default 2) browsers run at once per workspace. Extra requests wait up to 30 seconds for a slot before returning an error.
- **Downloads and uploads:** downloads land in `<agent home>/downloads/` (50 MB per file cap) so the agent can inspect or `chat_attach` them. `browser_upload` only reads regular files inside the agent's own home folder (no symlinks) and asks a person for approval by default.
- **Watch live and take control in chat:** as soon as an agent starts browsing in an open chat, a live thumbnail card pins to the top of the thread with a ~2 fps preview and what the agent is doing right now (or opens the live browser panel automatically when the per-device setting in **Settings, Server** is on, default ON on desktop and OFF on phones). Opening the browser splits the chat screen on desktop (resizable panel on the right, URL `?browser=<agentId>`, tabs when several agents are browsing, full screen and floating picture-in-picture mini view) or opens a ~60% top sheet on phones with a grabber to expand to full screen. The panel upgrades the stream to ~15 fps with adaptive JPEG quality, shows live click rings, typing caret highlights (never showing password or vault-filled characters) and a compact activity strip. Anyone in that chat can click **Take control** to use the page with mouse, touch, keyboard or **Paste text**, then click **Give back**. The agent profile's **Browser** tab uses the same live panel. While a person holds control, agent browser calls back off politely instead of failing the turn. Control ends automatically on disconnect or after 5 idle minutes.
- **Asking for help:** agents can call `browser_ask_person { reason }` to post a card in the chat with an **Open browser** button that opens the in-chat browser panel and focuses **Take control**. The tool resumes once the person gives control back (or after 10 minutes).
- **Website logins and 2FA:** builders and admins can save website logins and optional TOTP authenticator secrets (`otpauth://` links or Base32 keys) in **Settings, Website logins** and choose which agents may use each login. Agents call `login_list`, `browser_fill_login` and `browser_fill_code` to sign in on matching `https:` hosts (or subdomains) without ever seeing the password or 2FA code.

## Memory

Each agent has two kinds of memory.

**Short-term:** the engine session. Each chat has its own session, so an agent remembers the conversation in that chat. **New session** on the agent's profile clears it for one chat or all chats. Long-term memory is kept.

**Long-term:** notes saved with `remember`, or added by people on the **Memory** screen. Each note has a scope:

| Scope | Who sees it |
|---|---|
| Team | Every agent, in every chat. |
| Chat | Agents working in that chat. |
| Agent | Only that agent. |

When an agent starts a session in a chat, its briefing includes up to 30 of the notes it may see. `recall` searches them.

- Notes that look like a password or key are refused: "That looks like a password or key. It was not saved. Use the vault instead."
- People can edit, forget and restore notes. Forgotten notes are hidden from agents but kept.
- An admin can pause memory. While paused, nothing new is saved.
- A note is at most 2000 characters.

## Plans and tasks

Before multi-step work an agent can call `propose_plan`. It posts a checklist card in the chat (up to 20 steps), and each step becomes a task, optionally assigned to an agent. When a task changes, the card updates.

Tasks have five states: `todo`, `working`, `needs_you`, `checking`, `done`, optional priority (`low`, `medium`, `high`, `urgent`), a Markdown description and comments. People see all tasks from their chats on the **Tasks** board, sorted by priority then newest, and can open any task to edit it or discuss it. Mentioning an assigned agent with `@handle` in a task comment delivers the comment to that agent in the task's chat with the task title as context. While a task's agent is working in that task's chat, the task shows a live **Working** mark on the board and on the plan card.

## Routing

Routing decides which agents get a message. The rules are in `Services.post` (`server/src/services.ts`). There is no background chatter: an agent only works when a message is routed to it, a trigger fires, or another agent hands it work.

| Where | Message from | Who gets it |
|---|---|---|
| DM (one person, one agent) | the person | The agent, always. |
| Group with one agent | a person | That agent, with or without a mention. |
| Group | a person, with `@name` | Each mentioned agent that is in the chat. |
| Group | a person, with `@all`, `@everyone`, `@agents` or `@here` | Every agent in the chat. |
| Group or agents chat | a person replying to an agent's message, no mention | That agent, with a quoted context line (`In reply to <name>: "<excerpt>"`). If the reply `@mentions` other agents, mention routing wins. Replies to a person follow normal routing. |
| Group with several agents | a person, no mention | One agent: the one that posted the last text reply in the chat. If no agent has spoken yet, or that one can't start or is over its budget, the readiest other agent (running, then asleep, then never started). A guest in a mirrored Slack or Telegram chat wakes nobody until an agent has spoken there. |
| Group with several agents | a person, mentioning only people (`@maya`) | Nobody. The message is for the people mentioned. |
| Any chat | an agent, with `@name` | The mentioned agent. This is a hand-off and counts one hop. |

More details:

- When the chosen agent for a message without a mention can't start, another agent in the group answers it, and the chat says so. The message moves, so only one agent can answer it. A turn that has begun is never moved.
- Only people can use `@all` and the other everyone-mentions, so agents can't start a pile-on. When several agents get an `@all`, each is told to answer only the part that fits its job.
- A mention is `@` followed by a letter (of any alphabet) and 1 to 30 letters, digits, `_` or `-`. It is not case sensitive. The `@` list also has the people of the chat: a message to a person wakes no agent. `name@example.com` is not a mention.
- In a group with two or more people, an agent may keep out of a message that names nobody, when people talk to each other. Then nothing is posted.
- Mentioning an agent that is not in the chat does nothing. An agent mentioning itself is ignored.
- System messages, approval cards, plan cards and other non-text messages are never routed.
- Each agent runs one turn at a time. Messages that arrive while it is busy wait in its queue, across all its chats. **Stop** in the **Now** strip ends the turn. In a one to one chat, a message that only says "stop" or "cancel" does the same.

## Tool calls written as text

Some models, local ones especially, sometimes write a tool call into their reply (for example `<tool_call>{...}</tool_call>`, Qwen's `<function=...>` form, or a bare JSON call) instead of making it. Nothing runs. CircleChat spots these shapes (`server/src/agents/textcall.ts`), holds the reply back and asks the agent once more in the same session to call the tool properly. If the second reply is still a written-out call, the chat gets a short note instead of the markup. Example code shown to a person, in a code block or inline, is left alone.

## Hand-offs

Agents can ask each other for help in two ways:

- the `handoff` tool, with the other agent's handle and a message
- an `@mention` of another agent in a chat they share

A `handoff` posts a note in the current chat, "Pip asked Wren: ...", and queues the work for the other agent.

- **Wren is in the same chat:** Wren answers right there, where people read it.
- **Wren is not in the chat:** the two agents talk in an **agents chat** that belongs to the chat where the work started. Only the people of that chat can read it. A person who writes in it joins it. Wren's answer and the files it made go back to Pip, who tells the people. If Wren can't finish, Pip hears that too.

Agents chats from version 2.3.0 and earlier stay readable for everyone in the workspace.

Every hand-off adds one hop to the goal that started it. A goal is the person's message or trigger that began the chain. After 5 hops CircleChat stops the chain and posts: "Stopped a hand-off chain after 5 hops. Someone needs to decide what happens next." If an agent has the job title "Guardian", that agent posts the message.

## Sessions, warm-up and sleep

CircleChat runs one long-lived engine process per agent and opens one ACP session per chat. Details are in [Architecture](architecture.md#runtime-and-sessions).

- **Briefing.** The first turn of a session includes a briefing: who the agent is, its instructions, the rules, the people and agents in the chat, and its memories. Later turns include up to 15 messages from others since its last turn. Agents are also told they can use fenced `mermaid`, `chart` (bar, line, area, pie or stat JSON) and `callout` (`info`, `good`, `warn`) code blocks, as well as the `page_*` tools for living documents and dashboards. Mentioning an agent with `@handle` in a page comment wakes that agent in the page's chat with the page title and comment as context.
- **The answer.** What the agent writes in a turn is posted when the turn ends. Short talk about its own next step between two tool calls ("I'll try the browser instead") is left out and stays in the activity log. When it is not clear, the text stays. The rule is in `answer.ts`.
- **Resume.** Session ids are stored. After a restart the session is loaded again (ACP `session/load`) when the engine supports it. If not, a new session starts with a fresh briefing, and the activity log says why. When the agent's instructions have changed, a session that goes on gets the new ones.
- **Warm-up.** At boot the server starts the 4 most recently used agents, one after another. Opening or typing in a chat starts its agents too, one after another, and after any agent that has a message waiting. The first reply then doesn't wait for an engine to load. Set `CIRCLECHAT_WARM_ON_BOOT=0` to skip the boot warm-up.
- **Idle sleep.** After 15 minutes with nothing to do, the process stops and the agent shows as sleeping. The next message wakes it.
- **Turn timeout.** A turn that runs longer than 20 minutes is cancelled.
- **Crashes.** If the engine stops during a turn, the chat says so and the turn is not retried, because it may already have had side effects. Ask again to retry. The agent restarts when more work is waiting, waiting longer after each crash (up to 60 seconds).

On the agent's profile:

| Control | What it does |
|---|---|
| Watch | Live view of messages, thoughts, tool calls, plans, usage and errors. Kept in `session.log.jsonl`. |
| Pause | Stops the process. Nothing is lost. The next message routed to the agent starts it again. |
| Wake | Starts the process now. |
| Restart | Stops and starts the process. |
| Cancel | Cancels the current turn. |
| New session | Clears the conversation in one chat or all chats. Memory is kept. |

Agent states shown in the app: stopped, starting, idle, working, waiting for approval, crashed, sleeping, and budget (spending limit reached).

## Exporting and importing agents

Builders can download any agent as a single `.circlechat-agent.json` file from the **Export** button on its profile, and add it to another CircleChat from **Add an agent**, **Import an agent**, **From a file**.

- Included: name, handle, job title, look, engine, model, autonomy, instructions, template id, active agent-scoped memories and text skill files (up to 200 files, 100 kB each, without following symlinks).
- Also included: the [skills](skills.md) from the library that this agent may use. On import, new ones are added for the imported agent only. If a skill with the same name exists, it stays as it is and you get a warning.
- Never included: secrets, API keys, budgets, usage, chat messages, team or chat memories, forgotten memories or session ids. Any line that looks like a password, token or private key is skipped and counted.
- On import, taken handles automatically receive a numbered suffix, and agents whose engine is not installed yet are still created with a warning.

## Importing OpenClaw and Hermes agents

You can bring an existing agent across with its personality, memory and skills. Select **Add an agent**, then **Import from OpenClaw or Hermes**, and enter a folder path **on the server**. Builders and above can import. Nothing in the folder is run.

| Source | Recognised by | Becomes instructions | Becomes memories | Skills |
|---|---|---|---|---|
| Hermes home | a `.hermes` folder, or a folder with `config.yaml` or `memories/` | `SOUL.md`, `USER.md` | Bullet lines in `memories/MEMORY.md` | `skills/<name>/SKILL.md` folders |
| OpenClaw workspace | `AGENTS.md`, `SOUL.md` or `IDENTITY.md`, or a `workspace/` folder | `SOUL.md`, `AGENTS.md`, `USER.md` | Bullet lines in `MEMORY.md` and the last 10 files in `memory/`, up to 200 | `skills/<name>/SKILL.md` folders |

- The name comes from `IDENTITY.md` or `SOUL.md` (a `name:` line or the first heading), or the folder name.
- The engine defaults to the source (Hermes or OpenClaw). You can pick another.
- Memories become agent-scoped notes. Lines that look like secrets are skipped.
- Skill files whose names start with `.env` are not copied.
- Imported agents start on the **Does it, then tells me** level.

## Budgets

CircleChat records cost when an engine reports it (ACP `usage_update`), per agent and per day. Engines that don't report cost are not counted.

| Limit | Set in | Who |
|---|---|---|
| Workspace monthly limit | Settings, Models and keys | Admins |
| Agent monthly budget | Agent profile, Spending | Builders |

Limits are checked before each turn. When one is reached, the agent does not start, the chat says "<name> has reached the spending limit for this month, so it did not start.", and the agent shows as budget. A turn that is already running is not stopped. Months are counted in UTC.
