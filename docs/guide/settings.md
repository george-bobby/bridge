# Settings

Settings opens in the window (`⌘,`, or Settings at the bottom of the sidebar), one pane per area. Its search box finds any setting, and `⌘K` finds settings too.

## General

- **Theme**: light, dark, or follow macOS.
- **Hide merged chats**: on by default. Merged chats leave their project in the sidebar; Sessions and `⌘K` still list them, and pinned ones stay pinned.
- **Jump to the latest message when I send**: off by default, so sending keeps your place and the chat follows the reply only if you were already at the end.
- **Keep the Mac awake**: so sessions keep working while you're away from it.
- **Auto-archive merged chats**: archive a chat once its PR has been merged for the days you set (up to 14). Its worktree stays.

## Docs

This guide.

## Agents

- **Installed agents**: Claude Code, Codex, Cursor and Devin as found on your `PATH`, with their versions.
- **New sessions start with**: the agent, model, permissions and thinking a new session gets. A project can run on another agent (Settings › Projects › Agent). A chat you change in its own pickers keeps its choices.

## Instructions

The house rules and the pipeline, side by side, both in plain Markdown. Leave one blank to turn it off, or reset it to Bridge's default.

- **House rules**: added to every worker's and orchestrator's instructions, in every repository: work in a worktree off a fresh `main`, rebase before each push, verify on the running app, keep posts as drafts. A repository's own `CLAUDE.md` or `AGENTS.md` wins where it's stricter.
- **Pipeline**: the steps every new worker follows on its task: gather context, check it isn't built, plan or build, verify, open the PR and see it through review and CI. Add your team's own steps here.

## Customize

What each agent loads, side by side, written to the agent's own folders and config, so it applies outside Bridge too:

- **MCP servers**: every agent's servers: add or edit one, turn it on or off per project, and see its tools.
- **Skills**: every agent's skills, yours or a project's: edit one, create one, open its folder, or delete it (to the Trash).

## Plugins

Each agent's plugins, through its own CLI: install, enable, disable and remove Claude Code's; remove Codex's and Devin's. Cursor's are listed read-only.

## Tokens

Spend, the MCP servers the orchestrator and workers load, and token savers. See [Tokens and usage](tokens.md).

## Sources

GitHub, Linear, Slack, Vercel, incident.io, Granola, Datadog and Modal, connected ones first: connect each one and choose which show in the sidebar. See [Sources](sources.md) and [Connecting Slack](slack.md).

## Projects

Every project, Add project, and each project's agent, GitHub account, Linear team and automation. See [Projects and orchestrators](projects.md).

## Notifications

The macOS notifications Bridge sends: when a session needs you, when a worker reports, when something new reaches you on Slack, and the Dock badge. Banner style and sound are in System Settings.

## Connect

Bridge on your phone through Paseo: pair a phone with a QR code, get the Paseo app, and set up Bridge's own Paseo host on this Mac, with its plugin and relay. See [Bridge on your phone](phone.md).

## Shortcuts

Every keyboard shortcut, and a way to change each one. See [Keyboard shortcuts](shortcuts.md).

## Advanced

Every key set in your `.env`, by section. Values stay hidden until you reveal them, and secrets can only be replaced or removed. **Add key** sets another documented key as an override, such as the branch prefix or an extra `PATH`. Changes to `.env` apply when the server restarts.
