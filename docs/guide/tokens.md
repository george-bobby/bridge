# Tokens and usage

Every turn a session takes is paid in tokens: its instructions, the conversation so far and the tools it loads go with every call. Bridge shows what you have left and what you spent, lets you cut what each session carries, and keeps what it adds to a session small.

## Plan usage

- The gauge at the bottom of the sidebar shows how much of your plan is used.
- The Usage page (Go › Usage, or `⌘K`) shows each agent's plan limits, such as Claude's 5-hour and weekly windows, and what Bridge ran on each over the last 7 and 30 days.
- Bridge reads usage with each agent's own login on your Mac, and never stores or refreshes those logins.

## Spend

Settings › Tokens › Spend shows what the agents on this Mac spent today, over 7 or 30 days or this month, by agent, model, project and activity. It comes from CodeBurn, which reads each agent's local session logs and prices them: install it (`brew install codeburn`) to see this section. Its first run on a long history can take a minute.

Bridge doesn't show a cost per session: your plan usage is the budget to watch.

## MCP servers in Bridge sessions

A session sends the tool names of every MCP server it loads with every call, so a server with hundreds of tools can cost thousands of tokens a call. Settings › Tokens sets which servers Bridge's own sessions load, and shows what each choice costs a call:

- **Orchestrator**: none by default. It delegates, so work that needs a server goes to a worker.
- **Workers**: all by default.

Pick All, None or only the servers you tick. This applies to Claude Code sessions, from their next turn. The servers themselves (add, edit, turn off per project) are in Settings › MCP servers.

## Token savers

Settings › Tokens also has three token savers. They're off until you turn them on; each switch shows you the commands it will run first, and new sessions pick up the change.

- **RTK**: compresses shell output (tests, git, builds, logs) before the agent reads it. Works with Claude Code, Codex and Cursor.
- **Caveman**: makes the agent's replies terse, keeping code, commands and exact errors. A Claude Code plugin.
- **Ponytail**: pushes the agent toward the smallest change that works. A Claude Code plugin.

## Keep long chats lean

- The context meter under the message box shows how full a chat's context is. Click it to compact: Claude Code replaces the conversation with its own summary (`/compact`); for other agents, Bridge summarizes the session and the next turn starts fresh from that summary.
- When a finished turn re-read 100k tokens or more, a note over the message box says so: every call of your next message pays for that whole context. Compact from the note, or start a new task for unrelated work; its close button hides it for that chat until you restart the app.
- Keep a long chat on one model: a switch loses the prompt cache, so a cheaper model can end up costing more.
- Start a new task for unrelated work rather than adding it to a long chat.
- The orchestrator gets only what changed since its last turn, and compacts itself before its context grows large.
