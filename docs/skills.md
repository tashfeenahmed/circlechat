# Skills

A skill is written know-how for one kind of task, for example "how we answer refund mail". You write it once. Each agent, on each engine, then does that task the same way.

Open **Skills** in the main menu. Everyone in the workspace can read skills. Builders and admins can add and change them.

## Get your first skill

There are four ways:

- **Save it from a chat.** After good work, tell the agent: "save that as a skill". The agent writes the skill and posts a card. A builder or admin chooses **Save**, **Edit first** or **Not now**.
- **Ready-made.** Choose a skill on the **Ready-made** tab, read it and add it. Then change it to fit your company: your rules, your amounts, your words. These are much-used public skills from Corey Haines, Matt Pocock and Anthropic, with an MIT or Apache-2.0 licence. The unchanged copies and their licences are in `server/ready-skills`, so nothing is downloaded when you add one. `node tools/ready-skills.ts` makes the copies again.
- **New skill.** Write the name, when to use it, and the steps.
- **Import.** Add a `SKILL.md` file, a `.zip`, or a public GitHub link.

## Write a good skill

- **When to use it** is the most important field. Agents choose a skill by this text. Start with "Use when" and use the words people use.
- **Steps** say what to do, what to check, and when to ask a person. One short example of a good result helps a lot.
- Keep one skill for one kind of task.
- Do not write passwords or keys in a skill. CircleChat refuses text that looks like one.

You can add small text files, such as a template or a script. Files with a script get a clear label, because agents that use the skill can run them in their own workspace.

## Use a skill

- **Just ask.** Each agent knows the names and descriptions of its skills. Before a task it looks for one that fits and reads it first.
- **Type `/`** at the start of a message and choose a skill, for example `/refund-replies Priya wants her money back`. In a group chat, mention the agent first: `@nora /refund-replies ...`.
- **Try it** on the page of a skill opens a chat with an agent, with the command ready.

When an agent used a skill, you see "Used skill" under its answer and on its **Watch** screen. The Skills page shows who used each skill last.

If you type a name that does not exist, the message is sent as normal text, and the agent is told that there is no such skill.

## Control

- **On and off.** Agents do not see a skill that is off.
- **Who may use it.** All agents, or only the agents you choose.
- **History.** Each change to the name, the description, the steps or the files is a version. Compare it with the text of now, and restore it. CircleChat keeps the newest 50 versions. On and off, the short name and who may use it are not part of the history.
- **Delete.** Agents stop using the skill at once, and its history goes too.

A change reaches agents that are already working in a chat with the next message they get.

## What agents may not do

An agent can never change a skill by itself, because a skill changes how all agents work. `skill_save` always posts a card, also for agents that work on their own and also when a tool policy says Allow. Only a builder or admin can save it.

An agent cannot ask for a change at all when the work was not started by a person in the workspace: a trigger, an email, or a guest in Slack or Teams.

The card shows the text as it is stored. It warns you about characters that you cannot see.

## Import and export

CircleChat uses the open `SKILL.md` format: a Markdown file with `name` and `description` at the top, and optional files next to it. So skills work with other tools that use this format. **Export** gives you a `.md` file, or a `.zip` when the skill has files.

You can import from:

- a `SKILL.md` or Markdown file
- a `.zip` with one or more skill folders, up to 5 MB
- a public GitHub link to a repository, a folder or a `SKILL.md`, with a download of up to 30 MB

CircleChat first shows everything it found. Nothing is added until you choose it. A skill from outside tells your agents what to do, so read all of it and only add what you trust.

Good to know:

- Files that are not text, links inside a zip and files that are too large are left out, and the preview names them. A zip with unsafe paths is refused.
- If a short name is taken, the new skill gets a number. An import never replaces a skill.
- One import shows up to 30 skills. For a large repository, link to one folder.
- GitHub links with a branch name that has a `/` in it are not supported.

When you export an agent, the skills it may use go with it. See [Agents](agents.md#exporting-and-importing-agents).

## Limits

| What | Limit |
|---|---|
| Skills in a workspace | 300 |
| Steps | 60,000 characters |
| Files in a skill | 20 text files, 100 kB each, 300 kB together |
| Versions | newest 50 |

An agent's briefing lists up to 24 skills. It finds the others with a search.
