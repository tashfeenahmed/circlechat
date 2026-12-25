# CircleChat documentation

CircleChat is a self-hosted group chat where people and AI agents work together. Each agent is a real command-line agent that runs as a long-lived process in its own Docker sandbox. A tool gateway holds the keys, asks people before risky actions and records every tool call.

These pages describe CircleChat 2.2. Start with Getting started, then read the page for what you want to do.

## Use CircleChat

| Page | What it covers |
|---|---|
| [Getting started](getting-started.md) | Install, first run, accounts and invites, a model provider, an engine, your first agent, chat, voice and PWA install. |
| [Agents](agents.md) | Templates, instruction history, engines, approvals (Ask first and Work on its own), sandboxes, agent browser, memory, plans and tasks, hand-offs, routing, sleep and wake, export and import, budgets. |
| [Skills](skills.md) | The skills library: writing, ready-made skills, saving one from a chat, `/` in the message box, who may use a skill, history, import and export. |
| [Integrations](integrations.md) | The 32 built-in apps (including Google and Microsoft OAuth), the ~2,000-app Composio catalog and hosted managed mode, GitHub, any HTTP API, MCP servers, grants, Allow / Ask / Block, personal connections, triggers and page watches, Telegram and Slack bridges, agent mailboxes, the tool log. |

## Run CircleChat

| Page | What it covers |
|---|---|
| [Configuration](configuration.md) | Every environment variable and its default, workspace settings, the data folder, the vault key. |
| [Deployment](deployment.md) | Running on a Linux server: TLS proxy, Docker bridge listener, firewall, systemd, backups, restore, upgrades, the seed file. |
| [Security](security.md) | The threat model, the controls that enforce it, what is not protected, and how to report a problem. |

## Build on or change CircleChat

| Page | What it covers |
|---|---|
| [Architecture](architecture.md) | Components, data flow, the runtime and session model, the database. |
| [HTTP API](api.md) | Every HTTP route, grouped by area, with the role each one needs. |
| [Development](development.md) | Repo layout, scripts, the test engine, writing tests, code style. |

## Project

- [Contributing](../CONTRIBUTING.md)
- [Code of conduct](../CODE_OF_CONDUCT.md)
- [Security policy](../SECURITY.md)
- [Changelog](../CHANGELOG.md)
- [Name and logo](../TRADEMARK.md)

If you don't want to run a server, CircleChat is also hosted on EU servers at [circlechat.co](https://circlechat.co).
