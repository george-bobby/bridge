<p align="center">
  <img src="app/icon.png" width="88" alt="Bridge" />
</p>

<h1 align="center">Bridge</h1>

<p align="center">
  A native macOS command center for coding agents.<br/>
  Every session, pull request, issue and Slack thread you have in flight, on one screen.
</p>

<p align="center">
  <img src="docs/screenshots/board.png" width="100%" alt="The board: every session as a card" />
</p>

Hand Bridge a task and a worker (Claude Code, Codex, Cursor or Devin) does it in
its own git worktree, opens the pull request, and stops to ask you only where a
decision is yours. Each project's orchestrator writes the briefs, starts the
workers and tells you what came back. The SwiftUI app is where you watch and
steer all of it.

## Features

- **An orchestrator per project**: it writes the briefs, starts the workers and says what came back, in a panel beside every chat; turn on Relay and it handles their outcomes without you.
- **Every agent, tuned per chat**: Claude Code, Codex, Cursor and Devin, each with its model, thinking level and a context meter in one picker, or picked for you from what your plans have left.
- **An Inbox for what's yours**: questions a chat can't go on without, to-dos a session left you, sessions stuck mid-turn, and what Bridge settled while you were away.
- **A board of sessions** that move themselves: Pinned, Needs you, In Progress, In Review, Done, in step with a linked Linear issue.
- **Chats like a chat app**: streaming, steer or queue a message mid-turn, inline diffs, tool output, selectable text and Allow/Deny cards.
- **Retry, fork and resume**: send a prompt again with the files it changed put back, fork a chat from any reply into a worktree of its own, or pick up a turn that failed partway.
- **Artifacts**: a chart, page or write-up an agent makes renders beside the chat, sandboxed, and leaves your Mac only when you publish it.
- **Split panes and terminals**: chats, diffs, browsers and terminals side by side, and a chat's Terminal tab picks up the agent's own session.
- **Feeds**: GitHub, Linear, Slack, Vercel, incident.io, Granola, Datadog, Modal and AWS, cross-linked to the sessions working on them.
- **A memory per project**, shared by every agent: they propose what they learned, you approve or discard it.
- **On your phone**: every chat in the [Paseo](https://paseo.sh) app, paired with a QR code, or the Inbox in any browser on your Wi-Fi.
- **Local**: a zero-dependency Node server on `127.0.0.1`, plain files for state. No account, no cloud.

## Screens

| | |
| --- | --- |
| ![Session](docs/screenshots/chat.png) **Session**: the transcript, the worker's report, and the orchestrator beside it | ![Home](docs/screenshots/home.png) **Home**: what's running, what needs you, pull requests and issues |
| ![Inbox](docs/screenshots/inbox.png) **Inbox**: what needs you, to-dos to tick off, activity | ![Command menu](docs/screenshots/palette.png) **⌘K**: commands and full-text search |
| ![Vercel](docs/screenshots/vercel.png) **Vercel**: deployments across your teams, next to the session on that branch | ![Connect](docs/screenshots/connect.png) **On your phone**: scan a code with Paseo and every chat comes with you |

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
