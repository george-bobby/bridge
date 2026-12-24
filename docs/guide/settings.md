# Settings

Settings opens in the window (`⌘,`, or Settings at the bottom of the sidebar), one pane per area. Its search box finds any setting, and `⌘K` finds settings too.

## General

- **Theme**: light, dark, or follow macOS.
- **Hide merged chats**: on by default. Merged chats leave their project in the sidebar; Sessions and `⌘K` still list them, and pinned ones stay pinned.
- **Jump to the latest message when I send**: off by default, so sending keeps your place and the chat follows the reply only if you were already at the end.
- **Keep the Mac awake**: so sessions keep working while you're away from it.
- **Auto-archive merged chats**: archive a chat once its PR has been merged for the days you set (up to 14). Its worktree stays.

## Docs

This guide, and below Troubleshooting the Changelog: every pull request merged into Bridge, newest first, read from GitHub. Click one to unfold what it changed.

## Agents

- **Installed agents**: Claude Code, Codex, Cursor and Devin as found on your `PATH`, with their versions.
- **New sessions start with**: the agent, model, permissions and thinking a new session gets. A project can run on another agent (Settings › Projects › Agent). A chat you change in its own pickers keeps its choices.

## Rules

The house rules, in plain Markdown, that every agent follows in every repository: work in a worktree off a fresh `main`, rebase before each push, verify on the running app, keep posts as drafts, and how to work a Linear issue or Slack thread through to a reviewed PR. A repository's own `CLAUDE.md` or `AGENTS.md` wins where it's stricter. Leave it blank to turn it off, or reset it to Bridge's default.

Bridge writes them into each agent's own instructions, so Claude Code, Codex, Cursor and Devin follow them when you start them yourself too: `~/.claude/CLAUDE.md` (Claude Code, Devin), `~/.codex/AGENTS.md` (Codex) and `~/.cursor/rules/bridge-rules.mdc` (Cursor). The line under the title says where they are. Everything else in those files stays yours. When Bridge can't write there (the demo, say), it adds them to every session it starts instead.

A project's own way of working a ticket (its team, its PR title format, a skill to follow) goes in that project's memory, which its workers read too.

## Servers

Every agent's MCP servers, written to the agent's own config so it applies outside Bridge too: add or edit one, turn it on or off (Claude Code's per project, the others' everywhere), and see its status and tools.

## Skills

Every agent's skills, yours or a project's, in the agent's own folders: edit one, create one, open its folder, or delete it (to the Trash).

## Plugins

Each agent's plugins, through its own CLI: install, enable, disable and remove Claude Code's; remove Codex's and Devin's. Cursor's are listed read-only.

## Tokens

Spend, and the MCP servers the orchestrator and workers load. See [Tokens and usage](tokens.md).

## Savers

The token savers (RTK, Caveman, Ponytail): switch each on for your agents, and set its own options. See [Tokens and usage](tokens.md).

## Sources

GitHub, Linear, Slack, Vercel, incident.io, Granola, Datadog, Modal and AWS, connected ones first: connect each one and choose which show in the sidebar. Vercel, Modal and AWS log in through their command-line tool (Log in, Log in again); Vercel picks its teams, AWS its profiles and regions; a Vercel team that needs SSO and each AWS profile have their own Log in. See [Sources](sources.md) and [Connecting Slack](slack.md).

## Projects

Every project, Add project, and each project's agent, GitHub account, Linear team and automation. See [Projects and orchestrators](projects.md).

## Notifications

The macOS notifications Bridge sends: when a session needs you, when a worker reports, when an agent proposes a memory, and the Dock badge. Banner style and sound are in System Settings.

## Connect

Bridge on your phone through Paseo: pair a phone with a QR code, get the Paseo app, and set up Bridge's own Paseo host on this Mac, with its plugin and relay. See [Bridge on your phone](phone.md).

Below it, the browser Inbox for any browser on your Wi-Fi: turn it on, see its address, show a pairing code, and revoke a paired browser. See [The Inbox in a browser](mobile.md).

## Shortcuts

Every keyboard shortcut, and a way to change each one. See [Keyboard shortcuts](shortcuts.md).

## Advanced

Every key set in your `.env`, by section. Values stay hidden until you reveal them, and secrets can only be replaced or removed. **Add key** sets another documented key as an override, such as the branch prefix or an extra `PATH`. Changes to `.env` apply when the server restarts.
