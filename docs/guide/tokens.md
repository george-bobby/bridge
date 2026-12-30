# Tokens and usage

Every turn a session takes is paid in tokens: its instructions, the conversation so far and the tools it loads go with every call. Bridge shows what you have left and what you spent, lets you cut what each session carries, and keeps what it adds to a session small.

## Plan usage

- The gauge at the bottom of the sidebar shows how much of your plan is used.
- The Usage page (Go › Usage, or `⌘K`) shows each agent's plan limits, such as Claude's 5-hour and weekly windows or Devin's monthly ACUs, and what Bridge ran on each over the last 7 and 30 days.
- Bridge reads usage with each agent's own login on your Mac, and never stores or refreshes those logins. If a request fails after a successful reading, Bridge marks that previous reading stale and shows when it was read instead of presenting it as current; a missing, expired or rejected login is shown as unavailable. Devin's is what the Devin CLI fetched the last time a Devin session started, the same figure as its `/usage`; its ACUs reset at the start of each month.

## Spend

Settings › Spend shows what the agents on this Mac spent today, over 7 or 30 days or this month, by agent, model, project and activity. It comes from CodeBurn, which reads each agent's local session logs and prices them: install it (`brew install codeburn`) to see this section. Its first run on a long history can take a minute.

Bridge doesn't show a cost per session: your plan usage is the budget to watch.

## MCP servers in Bridge sessions

A session sends the tool names of every MCP server it loads with every call, so a server with hundreds of tools can cost thousands of tokens a call. The top of Settings › Servers sets which servers Bridge's own sessions load, and shows what each choice costs a call:

- **Orchestrator**: none by default. It delegates, so work that needs a server goes to a worker.
- **Workers**: all by default.

Pick All, None or only the servers you tick. This applies to Claude Code sessions, from their next turn. The servers themselves (add, edit, turn off per project) are in Settings › Servers.

A project can load its own set instead (Settings › Projects). To keep a huge server (say a company gateway with a thousand tools) out of every project but the ones that use it, untick it here and tick it in those projects, or leave it here and pick a set without it in the others. The count is of tool names only; servers that send instructions cost more.

## Token savers

Settings › Tokens has three token savers. They're off until you turn them on; each switch shows you the commands it will run first, and new sessions pick up the change. Turning Caveman or Ponytail off uninstalls its plugin from each agent rather than only disabling it.

- **RTK**: compresses shell output (tests, git, builds, logs) before the agent reads it. Works with every agent but Devin. For Cursor, Bridge runs RTK's hook through its own small script, which keeps RTK from asking you to approve each rewritten command: a Cursor session Bridge runs can't answer, so the command would be refused. The RTK.md it gives the agent says to re-run a command unfiltered only when its output is unusable; Bridge adds "and when you need it exact" (a patch to apply, a check that counts), and does it again whenever Bridge runs RTK's setup (switching RTK on, or changing its agent instructions).
- **Caveman**: makes the agent's replies terse, keeping code, commands and exact errors. A Claude Code plugin.
- **Ponytail**: pushes the agent toward the smallest change that works. A Claude Code plugin.

Below the switches are one saver's options (the tabs beside the title pick which), read from and saved to the file the saver itself reads (shown under its name). Each change tells you what it writes or runs before it does.

- **RTK** (its `config.toml`): how much the agent's instructions say about RTK, commands it never rewrites, where it keeps cut output for `rtk recall`, savings tracking and history, telemetry, the folders and files it skips, and how many grep matches and `git status` files it shows. Changing the instructions level re-runs `rtk init -g` for each agent RTK is on for.
- **Caveman** (`~/.config/caveman/config.json`): the mode each session starts in (Caveman, Ultracave, Megacave, Manual or Off), and whether it adds a one-line reminder every turn.
- **Ponytail** (`~/.config/ponytail/config.json`): the level each session starts in (Lite, Full, Ultra or Off) and its status-line badge; once its Claude Code plugin is installed, also the plugin's own options (task board, webhook URL and token, task names), saved with `claude plugin configure`. The webhook token goes to the keychain and is never shown.

## Keep long chats lean

- The context meter under the message box shows how full a chat's context is: what the last model call sent, against that model's own window (1M for a 1M-context model), and it fills while a turn runs, for every agent. When the latest turn didn't say, it shows the last reading from the same agent, model and session as "Last 45%", muted; after you switch agent, model or window, start a new session or compact without a figure, it shows "No reading" or "Compacted" (a dotted ring) until the next turn reports, and a model whose window nobody named shows its tokens without a percentage. A narrow message box keeps the ring. Click it to compact: Claude Code, Codex and Devin replace the conversation with their own summary in the same session, as their `/compact` does (Codex and Devin don't say how full the window is after, so the meter waits for the next turn). Cursor can't compact a session it runs headless, so Bridge summarizes the chat and its next turn starts a new session from that summary; the same goes for `/compact` with a focus on Codex or Devin, whose own compaction takes none. Every agent also compacts on its own near the end of its window.
- When a finished turn re-read 100k tokens or more, a note beside Explain and Summary over the message box says so (hover it for the details): every call of your next message pays for that whole context. Compact from the note, or start a new task for unrelated work; its close button hides it for that chat until you restart the app.
- Keep a long chat on one model: a switch loses the prompt cache, so a cheaper model can end up costing more.
- Start a new task for unrelated work rather than adding it to a long chat.
- Bridge sends only the changes to the orchestrator's list of chats. When you resume the conversation, a short reminder tells it to delegate coding work to workers.
