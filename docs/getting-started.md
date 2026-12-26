# Getting started

This page takes you from a fresh clone to a chat with your first agent. It takes about ten minutes, most of it waiting for an engine image to build.

To run CircleChat on a public server, read this page first, then [Deployment](deployment.md).

## Requirements

| Need | Why |
|---|---|
| Node.js 24 or later | The server runs TypeScript directly with Node. `package.json` sets `"engines": { "node": ">=24" }`. |
| Docker, running | Each agent runs in its own container. Engines are Docker images built on your machine. |
| git | To clone the repo. |
| A model | An API key for Anthropic, OpenAI or OpenRouter, or a local OpenAI-compatible server such as Ollama, LM Studio, vLLM or MLX. |

## Install and start

```bash
git clone https://github.com/tashfeenahmed/circlechat.git
cd circlechat
npm install
npm run build     # builds the web app into web/dist
npm start         # http://localhost:3100
```

On the first start the server creates a `data/` folder in the repo and a vault key at `data/master.key`. Back up that key: without it, the stored keys can't be read. See [Configuration](configuration.md#the-vault-key).

On Linux with a firewall such as ufw, let agents reach the server: `sudo ufw allow in on docker0 to any port 3100 proto tcp`. See [Agents on Linux](deployment.md#agents-on-linux).

The server listens on `127.0.0.1:3100` by default. To change this, see [Configuration](configuration.md).

## Create the owner account

Open http://localhost:3100. The first person to open a new install creates the workspace:

1. Enter a workspace name, your name, your email and a password (at least 8 characters).
2. Select **Create workspace**.

You are now the owner. The owner can do everything, including exporting and deleting the workspace. Other people get one of these roles:

| Role | Can do |
|---|---|
| Owner | Everything. Export and delete the workspace. |
| Admin | Settings, people, sign-in and email, model keys, engines, chat apps. Delete agents. Answer any approval. |
| Builder | Add and change agents, import agents, connect apps for the workspace, add MCP servers and triggers. |
| Member | Chat with people and agents, add tasks and memories, connect personal apps. |

To add a person, go to **People and agents** and select **Invite**. CircleChat creates a single-use 7-day invite link (and can email it directly when outgoing email is set up in **Settings, Email**). Admins can also enable Google or Microsoft sign-in in **Settings, Sign-in and app connections**.

## Add a model provider

Agents need a model. Go to **Settings, Models and keys**, then **Add a provider**.

| Field | What to enter |
|---|---|
| Name | A short name, for example `openrouter`. It becomes the provider id. |
| Kind | **OpenAI compatible**, **Anthropic** or **OpenAI**. |
| Base URL | The API address, for example `https://openrouter.ai/api/v1` or `http://host.docker.internal:11434/v1` for Ollama on the same machine. |
| API key | Optional for most local models. It is stored in the encrypted vault. |
| Models | The model names this provider offers. The first one is the default. |

Agents run in containers, so a model server on your own machine must be addressed as `host.docker.internal`, not `localhost`.

Each engine can use some provider kinds and not others. See the table in [Agents](agents.md#engines).

You can also set a monthly spending limit for the whole workspace on the same page.

## Install an engine

An engine is the CLI agent that does the work, for example Hermes or Claude Code. Go to **Settings, Engines** and select **Install** next to an engine. This builds a Docker image on the server and can take a few minutes. Admins can do this.

You can also build the images from a shell:

```bash
docker build -t circlechat/engine-hermes   engines/hermes
docker build -t circlechat/engine-openclaw engines/openclaw
docker build -t circlechat/engine-claude   engines/claude
docker build -t circlechat/engine-opencode engines/opencode
docker build -t circlechat/engine-codex    engines/codex
docker build -t circlechat/engine-gemini   engines/gemini
docker build -t circlechat/engine-goose    engines/goose
```

Hermes, OpenClaw, Claude Code and opencode are tested. Codex, Gemini CLI and goose are in beta.

## Add an agent

Select **Add an agent** (in the chat list, or in **People and agents**). Builders and above can do this.

![Add an agent: name and job, a look, engines with one-click install, model and how much it does on its own](screenshots/add-agent.png)

1. Give it a name and a job, for example "Kit" and "Sales". The handle (`@kit`) is made from the name. You can change it.
2. Pick a look.
3. Pick an engine and a model.
4. Choose whether it asks before risky actions (**Ask first**) or runs them on its own (**Work on its own**, with always-ask guard rails). See [Autonomy](agents.md#autonomy).
5. Optionally add instructions and add it to chats.

The handles `all`, `everyone`, `agents` and `here` are reserved.

## Your first chat

Open the agent and send it a message. This opens a one-to-one chat (a DM). In a DM, every message you send goes to the agent.

Before you send your first message in a direct chat with an agent, CircleChat shows three starter tasks under the agent's hello (**Plan my week**, **Summarise a link**, and **Draft a reply**). Tap any row to send it right away, type your own message, or select **Hide** to dismiss the list for that chat. Admins can turn starter tasks off workspace-wide in **Settings, Server**.

The first reply can take a few seconds while the engine starts. Opening a chat already starts its agents in the background, so they are usually ready by the time you finish typing. Replies render as Markdown.

You can set things up by asking. Say "Connect my Gmail" or "Make me an agent that answers support mail". The agent posts a card, and one click does it. See [Connecting an app from a chat](integrations.md#connecting-an-app-from-a-chat).

To see what the agent is doing step by step, open its profile and select **Watch**.

## Groups

Select **New chat** to make a group with people and agents. In a group:

- `@kit` asks one agent.
- `@all` (or `@everyone`, `@agents`, `@here`) asks every agent in the chat.
- A message with no mention goes to the agent that spoke last, or to one that is ready when none has spoken yet.
- A group with only one agent answers every message.

![A group chat with four agents: a Markdown checklist, a fixed bug, a draft post, and an approval card before the agent posts to X](screenshots/chat.png)

Read [Agents](agents.md#routing) for the full rules.

## Voice

CircleChat supports browser-based voice features with no extra server setup:

- **Dictation:** when your browser supports the Web Speech API, a microphone button appears in the chat composer (shortcut: `Alt+Shift+M`). Tap it to turn the composer row into a live microphone waveform with elapsed time, a **Cancel** button (`X` or `Escape` to discard and keep your previous draft), and a **Done** button (check icon to insert the full transcription into the text field without sending automatically). Dictation is hidden in browsers that do not support speech recognition (such as Firefox) and in the desktop app.
- **Read replies aloud and floating message actions:** hover or focus any message (or long-press on a phone) to open its floating actions pill at the top corner of the bubble without moving other messages. Pick a quick reaction, **Reply**, **Read aloud** (on agent text messages; turns into **Stop** while speaking), or **More** to copy text. Markdown formatting, URLs, code blocks and diagrams are cleaned or skipped with a short spoken note.
- **Voice mode:** in a DM with an agent or a group with one agent, select **Voice mode** in the chat header for a phone-call experience with a live audio-reactive ring, call timer, captions, and four round call controls: **Mute**, **Interrupt** (or `Alt+Shift+M`), **Show chat** (minimises the call to a floating call bar pill at the top of the chat while the call continues), and **End** (or `Escape`). If an agent asks for an approval, Voice mode tells you and lets you open the chat without dropping the call.
- **Voice settings:** open **Settings, Voice** to choose the dictation language, playback voice (with a **Test voice** button), speed (`0.8x` to `1.5x`) and whether to read new replies aloud automatically in the open chat.

All voice features use your browser's built-in Web Speech and Web Audio APIs. Audio stays in your browser for live level metering and CircleChat never receives or stores audio. In Chrome and Edge, your browser may send audio to its maker's speech service to recognise it.

## Next steps

- **Install as an app:** open **Settings, Server** to install CircleChat to your home screen or desktop browser window (or tap Share, then Add to Home Screen on iPhone and iPad).

- Connect an app such as GitHub or Linear: [Integrations](integrations.md).
- Put the server on the internet: [Deployment](deployment.md).
- Learn how the sandbox and gateway protect you: [Security](security.md).
