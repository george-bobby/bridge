# Getting started

Bridge runs coding agents for you on your Mac. Hand it a task and a worker (Claude Code, Codex, Cursor or Devin) does it in its own git worktree, opens the pull request and stops to ask you only where a decision is yours. Each project has an orchestrator you talk to: it writes the briefs, starts the workers and tells you what came back.

Bridge itself runs on your Mac: a small Node server on `127.0.0.1` and the app that talks to it. There's no account and no cloud, and Bridge's state is plain files in its folder. Your code still leaves the Mac the way it does without Bridge: each agent sends its prompts and the code it reads to its own provider, and workers push branches and open pull requests on GitHub.

## What you need

- macOS 15 or later
- The Xcode Command Line Tools: `xcode-select --install`
- Node 22.13 or later
- Claude Code, signed in
- The GitHub CLI, `gh`, signed in

The other agents are optional (for Cursor, its agent CLI, `cursor-agent`): install and sign in to the ones you want workers on. Keys for Linear, Slack and the other feeds are optional too (see [Feeds](feeds.md)).

## Install

```bash
git clone https://github.com/george-bobby/bridge.git && cd bridge
cp .env.example .env      # your keys go here; it can stay empty
npm start                 # starts the server under launchd
npm run app               # builds Bridge.app, installs it to ~/Applications and opens it
```

Instead of `npm run app` you can download the app: each release on the repo's Releases page has a `Bridge-<version>.dmg` for Apple silicon. Drag Bridge to Applications and open it. It isn't notarized, so macOS blocks the first open: allow it in System Settings › Privacy & Security › Open Anyway. If the server isn't running yet, the app asks for the folder you cloned Bridge into and starts it from there. The server still runs from the clone, so you need it either way.

There's no `npm install`: the server uses only Node's standard library. The app and the server are set up for this folder, so if you move it, run `npm start` and `npm run app` again.

The server keeps running when the app is closed, and restarts if it stops. If the app can't reach it, the app starts it.

## Sign in

Bridge uses the logins already on your Mac and never asks for a password.

- **GitHub**: press **Log in** in Settings › Feeds › GitHub, which runs `gh auth login` in a terminal (or run it yourself). It then says "Signed in as @you". Bridge reads and opens pull requests as that account.
- **Claude Code**: run `claude` once and log in.
- **Other agents**: log in to each one's CLI.

Settings › Agents lists the agents Bridge finds on your `PATH`, with their versions.

## Your first project

1. Click **+** next to Projects in the sidebar and choose a git checkout.
2. A project with no chats yet opens on an empty page, with its orchestrator in the panel on the right.
3. Tell it what you want built. Or press `⌘N` for a new task and start a worker yourself.

**Default**, first in the sidebar, is for work outside a repository: its sessions run in your home folder. See [Projects and orchestrators](projects.md).

## Find your way around

- **Sidebar**: New task, Search, Home, Inbox, Sessions, Artifacts (every chart, diagram and write-up, by the chat that made it), Schedules, Memory, the feeds you connected, pinned chats, your projects with their chats, and Settings. A click on the Feeds or Pinned label folds it, as a project's chevron folds its chats; folded, Feeds keeps a red dot while one of them has something failing or waiting on you. The gauge at the bottom is your plan usage. Drag its right edge to make it wider or narrower (double-click the edge to reset it); Bridge remembers the width.
- **Home**: what needs you, what's running, pull requests that are failing or waiting on your review, your Linear issues and the dev servers running on your Mac.
- **Inbox**: questions and approvals waiting on you. See [Inbox and relay](inbox.md).
- **Sessions**: every worker as a card on a board, or as a list.
- **Memory**: notes agents propose for a project's memory, to approve, and each project's memory to read or edit. See [Projects and orchestrators](projects.md).
- **Project settings**: the gear beside each project's New task button in the sidebar: its agents, GitHub account, Linear team, MCP servers and automation. See [Projects and orchestrators](projects.md).
- **Orchestrator panel**: on the right, for the project you're in.
- **Search** (`⌘K`): commands, chats, pull requests, issues and settings, and full-text search over every transcript.

The first time you open Home, Sessions, Schedules, Inbox, Memory, a chat or New task, a short walkthrough points out its parts. Settings › General › Help › Restart walkthroughs brings them back.

## Try the demo

The demo is a separate server with a fictional team and a stub agent: it doesn't touch your data or spend any usage. `npm run demo` keeps running in its terminal, so open the app from a second one, with the command it prints: that one opens without the walkthroughs, and leaves them as they are in your own app. Restart walkthroughs in its Settings still brings them back.

```bash
npm run demo                                                       # terminal 1: keeps running
BRIDGE_PORT=4420 ~/Applications/Bridge.app/Contents/MacOS/Bridge -walkthroughs.seen '(home,sessions,schedules,inbox,memory,compose,chat)'   # terminal 2
```

## Update

Bridge never checks on its own: choose Help › Check for Updates… or the Check for updates button in Settings. That one action brings Bridge up to date. It tells you what will change, then brings Bridge's folder up to `main` (only when it has no work of your own: on `main`, nothing uncommitted, nothing unpushed; otherwise it leaves the folder alone and says why), replaces the app with the latest release (its download, or a rebuild if you built Bridge yourself), restarts the server if anything it runs changed (in the new code, or `.env` since it started), once no chat is mid-turn, and reopens, saying what it did. The check asks GitHub as gh's active account (without signing in when gh isn't set up) and says whether that account can see the repo: when it can't, it names another gh account that can (`gh auth switch --user <it>`) or says to ask for an invite. When `git fetch` fails though gh's account can read the repo, it says the clone's own sign-in (https or ssh) is the one failing. When GitHub turns the check away (its hourly limit, or a private repo without a sign-in) or can't be reached, it says it couldn't check and why, never that you're up to date. By hand: `git pull`, then `npm restart` and `npm run app`.

## Restarting the server

Bridge never updates or restarts in between: the server keeps running what it started with until you choose Check for updates (above), **Save & restart** in Settings, or run `npm restart`. Each waits until no chat is mid-turn. New messages wait meanwhile: a message you send is queued, a new task waits to start, and they go out once the server is back. While it waits, a card above Settings in the sidebar names the chats it waits on: **Don't restart** calls it off and lets the waiting messages go, **Restart now** stops the running chats. After ten minutes it restarts anyway.

Nothing is lost either way. Every chat a restart stops picks up where it left off once the server is back, with or without relay: a worker, an orchestrator, a chat that was asking you something (it asks again), one waiting on background work (it starts that again), and any message it hadn't read yet or you queued. None is left marked working with nothing running.

In a terminal, `npm restart` prints the chats it waits on, `npm restart -- --now` doesn't wait, and `⌃C` calls it off. `npm run app` never restarts the server; it says when the server still runs code from before your changes.

## Where things live

- `.env`: your keys and overrides, with connection keys managed in Settings › Feeds
- `data/`: chats, tasks, reports, memories and settings
- `logs/`: the server's logs
- Worktrees: every worker's, in one folder beside Bridge's (`bridge-worktrees/<project>/<branch>` for a `bridge` folder). If you move the Bridge folder, move that one with it and run `git worktree repair` in each project's checkout
