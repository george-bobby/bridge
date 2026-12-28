<p align="center">
  <img src="app/icon.png" width="88" alt="Bridge" />
</p>

<h1 align="center">Bridge</h1>

<p align="center">
  A native macOS command center for coding agents.<br/>
  Every session, pull request, Linear issue and Slack thread you have in flight, on one screen.
</p>

<p align="center">
  <img src="docs/screenshots/board.png" width="49%" alt="The board: every session as a card" />
  <img src="docs/screenshots/light.png" width="49%" alt="The board in light mode" />
</p>

Hand Bridge a task or a Slack thread and a worker (Claude Code, Codex, Cursor
or Devin) does it in its own git worktree, opens the PR, and stops to ask you
only where a decision is yours. Each project's orchestrator writes the briefs,
starts the workers and tells you what came back. The SwiftUI app is where you
watch and steer all of it.

- **An orchestrator beside every chat**: a panel on the right that follows the chat's project, with its Source Control a click away, **Explain** for the chat in front of you and **Summary** for where everything stands.
- **Relay**: one switch per project runs its workers on their own: Bridge decides what they ask (Slack posts still wait for you), the orchestrator handles their outcomes, and what relay settles shows in Inbox › Activity without asking for you.
- **An Inbox for what's yours**: what Needs you before a chat can go on, To-dos a session left you or you set aside, sessions Stuck mid-turn (silent 20 minutes, running 3 hours, or a message waiting an hour), one Resume away, and Activity for what happened without you, so nothing waits on you only in a chat; right-click it to mark all read, approve routine prompts or deny all at once.
- **A board of sessions** that move on their own, in Linear's words and in step with a linked issue, or where you or the orchestrator put them: Pinned, Needs you, In Progress, In Review, Done.
- **Chats like a chat app**: streaming, steer or queue a message mid-turn, a stop button, selectable text, inline diffs, tool output, Allow/Deny cards.
- **Prompt suggestions**: your likely next prompt, faded in the empty message box after a turn, Tab to take it: Claude Code's own in Claude chats, a small model's for Codex, Cursor and Devin.
- **Every agent, tuned per chat**: its model, thinking level and fast mode in one picker, each agent streaming live with a context meter on the model's real window.
- **Retry, fork and resume**: send a prompt again, putting back the files it changed if you like (Bridge checkpoints a worker's files every turn), fork a worker's chat from any reply into a worktree of its own, and pick up a turn that failed partway.
- **Artifacts from every agent**: a chart, diagram, page or doc an agent makes renders beside the chat, sandboxed, follows its edits, and shares in one click as a secret gist or a Vercel page.
- **Schedules**: follow up a chat or start a task at a set time or on a repeat (daily, weekdays, chosen days, every few hours or a cron line), on any agent; a run still going is skipped, and one missed while the Mac slept runs once if it's still fresh.
- **Split panes**: chats, diffs, browser and terminal tabs side by side; drag a session or tab onto a pane.
- **Terminals built in**: a chat's Terminal tab resumes the agent's session; a VS Code-style panel (⌃`) sits under every page.
- **Task progress**: the agent's to-do list as a ticking `3/10 tasks` pill, plus live subagents and background commands you can open or stop.
- **Import chats** you had in Claude Code, Codex, Cursor or Devin; each becomes a worker that resumes the same session.
- **Open anywhere**: one click to VS Code, Finder, GitHub, Linear or the Slack thread.
- **Links you can fix**: a session's PRs (its own and its Linear issue's) and Linear issue sit in its Details; add, edit or remove one by hand.
- **Archive, don't delete**: done chats leave the sidebar and come back from Sessions › Archived; merged ones can archive themselves.
- **Feeds**: GitHub (any of your `gh` accounts), Linear, Slack, Vercel, incident.io, Granola, Datadog, Modal and AWS (those three on their CLI's own login), cross-linked to the sessions working on them, plus each PR's preview deployment.
- **Projects**: a memory per project shared by every agent (they propose, you approve or discard on the Memory page, one at a time or all at once), its own GitHub account, Linear team and automation, and **Default** for work outside a repo.
- **Rules**: the house rules every agent follows, in Bridge or not.
- **MCP servers, skills and plugins** for every agent, edited where each agent keeps them.
- **Lean on tokens**: plan usage at a glance, spend by agent and model, the MCP servers each role and project loads with their cost per call, and token savers.
- **You set the leash**: each permission mode is the agent's own, from Bypass permissions (the default), where its judgment decides, outward writes included, to Plan mode; whatever the agent asks comes to you as a card.
- **Yours to tune**: light or dark, zoom from 75% to 200% (⌘+ ⌘− ⌘0), keyboard shortcuts you can change, and the user guide and changelog in the app (Settings › Docs and Changelog).
- **On your phone**: every orchestrator and worker as a chat in the [Paseo](https://paseo.sh) app, paired with a QR code from Settings › Mobile, or the Inbox and a message box in any browser on your Wi-Fi.
- **Local**: a zero-dependency Node server on `127.0.0.1`, plain files for state. No account, no cloud.

## Screens

| | |
| --- | --- |
| ![Session](docs/screenshots/chat.png) **Session**: the transcript, task progress, PR activity and the worker's report | ![Import a chat](docs/screenshots/import.png) **Import a chat** from any agent's history |
| ![Home](docs/screenshots/home.png) **Home**: what's running, what needs you, PRs and issues | ![Inbox](docs/screenshots/inbox.png) **Inbox**: what needs you, to-dos to tick off, activity |
| ![Linear](docs/screenshots/linear.png) **Linear**: your issues with sub-issues as a tree | ![Command menu](docs/screenshots/palette.png) **⌘K**: commands and full-text search |
| ![Connect](docs/screenshots/connect.png) **On your phone**: scan a code with Paseo and every chat comes with you | ![Vercel](docs/screenshots/vercel.png) **Vercel**: deployments across your teams, opened next to the session on that branch |
| ![Orchestrator](docs/screenshots/orchestrator.png) **Orchestrator**: one per project, beside every chat, with Explain and Summary on its message box | ![Rules](docs/screenshots/rules.png) **Rules**: the house rules every session follows |

Every screenshot is the built-in demo (`npm run demo`): a fictional team, no real data.

## Quick start

You need macOS 15+, the Xcode Command Line Tools (`xcode-select --install`),
Node 22.13+, [Claude Code](https://docs.anthropic.com/en/docs/claude-code) signed
in, and [`gh`](https://cli.github.com) signed in. Other agents, Linear,
[Slack](docs/guide/slack.md) and the other feeds are optional.

```bash
git clone https://github.com/george-bobby/bridge.git && cd bridge
cp .env.example .env      # keys live here; leave it empty and connect things in Settings › Feeds
npm start                 # the server, under launchd
npm run app               # build Bridge.app, install it to ~/Applications, open it
```

There's no `npm install`. Rebuild the app after moving the repo (its path is baked in).

Or skip the Swift build: download `Bridge-<version>.dmg` from [Releases](https://github.com/george-bobby/bridge/releases) (Apple silicon), drag Bridge to Applications and point it at your clone on first launch. It isn't notarized, so the first open needs System Settings › Privacy & Security › Open Anyway.

Try it on demo data without touching yours:

```bash
npm run demo                                                       # a fictional team on :4420, stub agent; keeps running
BRIDGE_PORT=4420 ~/Applications/Bridge.app/Contents/MacOS/Bridge -walkthroughs.seen '(home,sessions,schedules,inbox,memory,compose,chat)'   # in a second terminal, no walkthroughs
```

## Docs

The user guide lives in `docs/guide/` (start with [Getting started](docs/guide/start.md))
and in the app under Settings › Docs.

## Development

```
app/      SwiftUI app (SwiftPM)          server/   the Node server (stdlib only)
bin/      bridge, the agents' tool       prompts/  orchestrator, worker and house rules
hooks/    guard.js                       test/     npm test, against a stub agent
paseo/    the Paseo plugin (your phone)
```

```bash
npm run lint && npm test      # no network, no usage
cd app && swift build         # the app
```

House rules and the index of the developer reference (`docs/dev/`) are in
[AGENTS.md](AGENTS.md); more in [CONTRIBUTING.md](CONTRIBUTING.md) and
[NOTES.md](NOTES.md). Every merge to main that changes the app releases it;
bump `version` in `package.json` only for a new major or minor.

## License

MIT, see [LICENSE](LICENSE).
