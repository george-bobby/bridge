# Settings

Settings opens in the window (`⌘,`, or Settings at the bottom of the sidebar), one pane per area, the most used first. Its search box finds any setting, and `⌘K` finds settings too.

## General

- **Theme**: light, dark, or follow macOS.
- **Zoom**: the size of everything in the window, text and controls, from 75% to 200%; 100% by default. `⌘+`, `⌘-` and `⌘0` change it too (View › Zoom In, Zoom Out, Actual Size).
- **Hide Done chats**: on by default. A chat that finished leaves its project in the sidebar: one you marked Done, one whose Linear issue is done, one whose own pull requests all merged, or a worker that ended with no pull request (it reported, or was stopped or cleaned up). Chats in review, ones with an open pull request, new, imported or forked chats you haven't worked in, pinned ones and ones you unarchived stay. Sessions and `⌘K` still list every chat.
- **Auto-archive Done chats**: archive a finished chat the days you pick after it finished and went quiet (up to 30), or Off; one day by default. A new message starts the wait again. Running, asking, pinned chats, ones with an open or unread pull request, with plan steps left or with messages queued never go, and a chat you unarchive stays. Sessions › Archived has every archived chat, with Unarchive.
- **Remove their worktrees when safe**: off by default, shown while auto-archive is on. When Bridge archives a chat it also removes its worktree, only when Bridge made it, no other chat uses it, it has no uncommitted or untracked changes, every commit is on a remote, its pull requests merged, nothing is running in it and it holds no ignored files of its own (the env files Bridge copied in don't count). Never forced; the branch and the chat stay. Any other worktree is left as it is, and the chat's Activity says why.
- **Jump to the latest message when I send**: off by default, so sending keeps your place and the chat follows the reply only if you were already at the end.
- **Show tool calls in full**: off by default, so a run of commands, reads, searches and thoughts folds into one line that counts them ("Ran 12 commands, read 5 files, 1 failed"); click it to see each one. Turn it on to see every tool call as it happens, in every chat at once. See [Workers and sessions](workers.md).
- **Prompt suggestions**: On by default. Press `Tab` to put a suggestion in the empty message box. Type or press `Esc` to dismiss it. `Return` never sends an unaccepted suggestion. Suggestions count toward plan usage. Claude Code uses its native suggestions. For a visible Codex, Cursor or Devin chat, Bridge asks that agent once per reply using a lightweight model it lists. If none is available, Bridge skips the suggestion. The request uses the end of the reply, recent short prompts from this chat a short list of next steps it keeps from each reply (never shown), the chat's task list and its background tasks still running, with likely secrets removed, so it tends to suggest the next open item or checking on a running task. A suggestion is never a prompt you already sent in this chat, or an item its task list has done.
- **Notifications**: the macOS notifications Bridge sends: when a session needs you, when a worker reports, when an agent proposes a memory, and the Dock badge. **System Settings** beside the title opens their banner style and sound.
- **Keep the Mac awake**: so sessions keep working while you're away from it. While a turn is running the display stays on too, so you come back to the work on screen; once nothing is running the display goes back to sleeping on the Mac's own schedule (System Settings › Lock Screen › Turn display off when inactive), and Bridge never changes that setting. Bridge also does less on its own when the Mac is on battery, in Low Power Mode or left alone: feeds are read less often and chats you aren't looking at are let go of, and everything catches up the moment you come back.
- **Heavy commands at once** (2): how many of the projects' heavy commands (Project settings › Heavy commands) run at the same time, from every session together. The rest wait their turn, first come first served, and only one runs while the Mac is already strained. The chat's background button shows each one running or waiting for a slot.
- **Walkthroughs**: the first time you open Home, Sessions, Schedules, Inbox, Memory, a chat or New task, a short walkthrough points at its parts one at a time (`←` and `→` step, `Esc` skips). Finishing or skipping one ends it for good; leaving the page before the end shows it again next time. The ones on New task, a chat and Schedules end with **Try it**, which fills in a starter prompt for you to send yourself. **Restart walkthroughs** shows every one again the next time you open its page.

## Agents

- **Installed agents**: the agents found on your `PATH`, each with its version and whether a newer one is out. **Check** looks for one, **Update** puts it in, and **Check all** and **Update all** beside the title do every agent. An update waits until none of that agent's turns is running and no process of it is still open for background work; while it installs, new turns of that agent wait until the update attempt ends (a few seconds, at most five minutes), then start on whatever version is installed: the new one, or the old one when the update failed. A turn already running keeps the version it started with. Claude, Codex, Cursor and Devin update through their own updaters; one installed with npm gets the newest release that's at least a week old, through your own npm settings, and the row says when a newer one follows. One installed with Homebrew is only offered, and one that came with an editor or another app says so and updates there. A failed check or update says why in its row, with **Retry**.
- **Restart** on an agent's row restarts that agent for every chat on it, so each loads its MCP servers, plugins, skills and settings file again; other agents' chats carry on. Its new turns wait meanwhile, a turn it was in the middle of stops and picks up in the same session once it's back, and its background work stops. The row says "restarted" with how many turns it resumed. A new turn already loads everything fresh, so a restart only matters for chats that are running: when you add, remove or switch an MCP server, plugin, skill or token saver, or save an agent's settings file, while chats on it run, its row says it needs a restart (and Settings › Servers, Skills, Plugins and Tokens show a banner with the button), until they've finished or you restart it.
- **Update automatically**: on by default. Bridge checks every agent every 6 hours, and soon after it starts, either way; with this on it also puts the updates in by itself, except for an agent whose own settings turn its auto-update off. A row says "updated automatically" for a day afterwards.
- **Config** opens an agent's own settings file to edit in Bridge: `~/.claude/settings.json` (Claude Code), `~/.codex/config.toml` (Codex), `~/.cursor/cli-config.json` (Cursor's agent CLI) or `~/.config/devin/config.json` (Devin). **Save** writes it only when it's valid JSON or TOML (Devin's file may have comments), keeps the copy it replaces beside it as `<name>.bridge.bak`, and won't overwrite a change made on disk while it was open: **Reload** shows that change, **Keep mine** saves yours over it. **Reveal in Finder** shows the file.
- **When usage runs out**: an orchestrator whose agent has nearly or fully used up its plan (95% of a limit, or on pace to run out within half an hour) always moves to the next agent in **Fallback order** (Claude, Cursor, Codex, Devin unless you change it; a pick moves that agent first). It skips the one that ran out, any not installed or signed out, any nearly spent too and any that hit its limit in the last hour. **Fail over when usage runs out** (off) does the same for every other chat; a project can turn it on or off for its own (Project settings). The switch happens between turns: before a turn starts on a nearly spent agent, or right after a turn stops on a usage limit, which the next agent then picks up with a briefing of the session, queued messages after it. The new agent runs its own default model at the chat's thinking level. The chat says "Switched from Devin to Cursor" and why, and so does Inbox › Activity; with relay on, the worker's orchestrator hears of it with its next turn. With no agent left, the usage limit waits for you as before.
- **New sessions start with**: the agent, model, thinking, context window (the largest each model offers, or its standard one) and permissions a new session gets; a new worker's thinking is picked from its task instead, where its model's levels are known. A project can pick its own agent and model for its orchestrator and for its workers (Project settings, the gear by a project in the sidebar). A chat you change in its own pickers keeps its choices.

## Rules

The house rules, in plain Markdown, that every agent follows in every repository: work in a worktree off a fresh `main`, rebase before each push, verify on the running app, keep posts as drafts, and how to work a Linear issue or Slack thread through to a reviewed PR. A repository's own `CLAUDE.md` or `AGENTS.md` wins where it's stricter. Leave it blank to turn it off, or reset it to Bridge's default.

Bridge writes them into each agent's own instructions, so your agents follow them when you start them yourself too: `~/.claude/bridge-rules.md`, which `~/.claude/CLAUDE.md` imports (Claude Code), `~/.codex/AGENTS.md` (Codex) and `~/.cursor/rules/bridge-rules.mdc` (Cursor and Devin, which reads `CLAUDE.md` without its imports, so each agent reads them once). The line under the title says where they are. Everything else in those files stays yours. When Bridge can't write there (the demo, say), it adds them to every session it starts instead.

A project's own way of working a ticket (its team, its PR title format, a skill to follow) goes in that project's memory, which its workers read too.

## Skills

Every agent's skills, yours or a project's, in the agent's own folders: edit one, create one, open its folder, or delete it (to the Trash).

## Servers

First, which of Claude's MCP servers Bridge's orchestrators and workers load (a project can pick its own in Project settings), with what each choice costs a call. Then every agent's MCP servers, written to the agent's own config so it applies outside Bridge too: add or edit one, turn it on or off (Claude Code's per project, the others' everywhere), and see its status and tools. The editor closes as soon as you save; if an agent refuses the server, it opens again as you left it, with the reason (or, when another editor is open by then, the next time you open that one).

Across agents lists each server set up in more than one agent with what every agent makes of it: Connected (a live check saw its tools), Signed in (the agent holds a sign-in, but Bridge can't list tools through it), Needs sign-in, Needs client ID (the server's sign-in provider has no client for that agent: ask the provider for one, then add it to the agent's entry, `auth.CLIENT_ID` for Cursor or `oauthClientId` for Devin, or, if the server takes a key, add it as an `Authorization` header in Edit), Can't connect, Off or Not set up. Click one to open that agent's list.

Each agent's list is its own: a change there is written to that agent's config only. Devin also loads servers from other tools' configs (Cursor's and Claude Code's); they're listed under From other tools, and turning one off or editing it there writes Devin's own entry, so Cursor and Claude Code keep theirs. (Run from your home folder, Devin reads Cursor's file over its own, so Bridge says so instead of switching it there.)

In an agent's list, switching one server on or off changes only its row; the others keep their status. Test checks that one server's connection now (Retry when it can't connect), without running a tool or starting a sign-in. Sign in opens the agent's own sign-in in your browser; it isn't offered where it can't work yet. Codex can report a stored sign-in its sessions can't use (one from before its provider changed): its log says so, and the row reads Needs sign-in.

## Plugins

Each agent's plugins, through its own CLI: install, enable, disable and remove Claude Code's; remove Codex's and Devin's. Cursor's are listed read-only.

## Spend

What the agents on this Mac spent. See [Tokens and usage](tokens.md).

## Tokens

The token savers (RTK, Caveman, Ponytail): switch each on for your agents, and set its options (the tabs beside the options' title pick the saver). See [Tokens and usage](tokens.md).

## Feeds

Manage your Linear and Granola API keys here. Saved secrets can be replaced or removed, never revealed. If `.env` contains an old Vercel token, manage it under Vercel. It does not sign you in. Bridge gets your GitHub login from the active `gh` account and your name from the connected Slack profile.

GitHub, Linear, Slack, Vercel, incident.io, Granola, Datadog, Modal and AWS, connected ones first: connect each one and choose which show in the sidebar. Vercel, Modal and AWS log in through their command-line tool (Log in, Log in again); Vercel picks its teams and **Share artifacts to**, the team Share's panel starts on for an artifact not shared before (one shared before starts on the team it went to last, and the panel can pick another; see [Artifacts](artifacts.md)); AWS picks its profiles and regions; a Vercel team that needs SSO and each AWS profile have their own Log in. See [Feeds](feeds.md) and [Connecting Slack](slack.md).

## Remote

Bridge on your phone through Paseo: a switch to turn the phone remote off (it stops Bridge's own Paseo daemon and plugin, and stays off until you turn it back on), pair a phone with a QR code (the pairing dialog links the Paseo app), and set up Bridge's own Paseo host on this Mac, with its plugin and its encrypted relay. See [Bridge on your phone](phone.md).

Below it, the browser Inbox for any browser on your Wi-Fi: turn it on, see its address, show a pairing code, and revoke a paired browser. See [The Inbox in a browser](mobile.md).

## Shortcuts

Every keyboard shortcut, and a way to change each one. See [Keyboard shortcuts](shortcuts.md).

## Health

How loaded this Mac is, which chats load it, and what went wrong, kept only here: nothing is sent anywhere.

- **This Mac**: OK, Busy or Strained, with the load averages against your cores (busy from one per core, strained from one and a half on two looks running, or memory pressure at warn), memory pressure and swap, and how much of the CPU in use is Bridge's chats against everything else. While it's strained, a line suggests the worker to stop and has the button for it: Bridge only suggests.
- **Hold workers while the Mac is strained** (on by default): while Bridge's own workers are what strains the Mac, a worker an orchestrator started waits to start its next turn, up to 20 minutes, and its chat says so. Your own messages, orchestrators and chats you started yourself never wait.
- **By chat**: each chat with a turn running, with what it's running now, its share of the Mac, memory and process count. Click one to open it. Stop ends its turn; Pause Turns in its ⋯ menu holds its new turns (the orchestrator's and relay's too) until you resume it or write to it yourself. A turn that ended and left a dev server running shows it as leftovers, and Stop Leftovers stops exactly those processes. Other leftovers Bridge stops by itself a minute after the turn ends.
- **Outside Bridge**: what else uses the CPU, by name, with a hint for Spotlight and backups.
- **Server errors**: each request that failed, agent that wouldn't start and background job that threw, with how many times it happened and when it last did. Click one for where in Bridge it failed, and Open Session when it was a chat's. Identical errors count as one; keys, tokens and passwords are removed before anything is kept, and request bodies never are.
- **App crashes**: the crash reports macOS kept for Bridge, newest first, with what happened and the crashed thread's top lines. Click one to see them and to reveal the report in Finder, to attach it to a bug report.
- **Agents, last 7 days**: for Claude, Codex, Cursor and Devin, the turns that failed, the turns that stopped moving, the usage-limit stops, Bridge's automatic retries and the chats it moved to another agent.

A strain that lasts ten minutes, naming the chat using the most, a new kind of error or a new crash also puts one to-do in your Inbox, not one per time it happens. The page keeps itself current while it's open.

## Docs

This guide, its pages by section.

## Changelog

Every pull request merged into Bridge, newest first, read from GitHub. Click one to unfold what it changed.
