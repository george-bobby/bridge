# Harness notes

Why the harness works the way it does, and the quirks it is built around.

## The server is the harness

Workers are headless agent sessions the server spawns and reads over Claude
Code's stream-json protocol (with `--permission-prompt-tool stdio`), not
terminal tabs watched by scraping the screen. So:

- busy and idle are read off the live events (`jobs.activity()`); the
  server's job start and end events and a boot pass replace a watcher process
  per worker, and nothing can be left unwatched because the watcher is the
  process that owns the workers;
- permission prompts and `AskUserQuestion` reach the app as cards;
- each project has a pinned orchestrator chat; with the project's relay on, the
  outcomes of every worker in the project start a relay turn in it;
- `bin/bridge <cmd>` is the agents' client for the server's API;
- the guard (`hooks/guard.js`) is loaded per session with `claude --settings`,
  never written into `~/.claude`.

Plain files are the source of truth: `data/tasks/<id>/{brief.md, meta.json,
report.md, system.md}` and `data/tasks/{decisions.json, todos.json, events.log}`.

## Defaults

- **Worktrees**: `<repo>-worktrees/<branch without its user/>`,
  on branches `<BRANCH_PREFIX>/<slug>` (the prefix
  defaults to your GitHub login; `-2`, `-3` when taken). Setup is the
  worker's, following the repo's CLAUDE.md.
- **Permissions**: full access plus the guard: the hard limits (a force-push
  that can reach main, deleting data, an `--admin` merge) are denied, and a
  Slack, Linear or doc write waits for you on its exact payload. What relay
  decides instead, and why: docs/dev/harness.md › Outcomes.
- **Capacity**: no worker cap and no lock on shared resources (ports, DBs):
  every task starts right away in its own worktree.
- **Secrets**: workers copy env files by name and never print them; the guard
  refuses env dumps, `.env` reads, argv listings and a bare `gh auth token`.

## Outcomes

`report` · `idle-without-report` (after one automatic nudge) ·
`worker-gone` (crashed, or the server restarted mid-turn) ·
`usage-limit`. Each goes to `events.log`, the task's chat, the Inbox (questions
and action requests become decisions; an ask you dismiss becomes a to-do), a
notification when it needs you, or a relay turn instead when relay covers the
work.

## Recovery

Workers are children of the server and die with it, so a restart waits for
the turns running (`server/restart.js`): new ones are held meanwhile and the
next server starts them, and only a forced restart, or one past its
ten-minute bound, cuts a turn off. At boot every turn the last process left
running ends as stopped, keeping what it streamed, with a line saying a
restart stopped it (not a crash), and every pending ask is cancelled
(`store.settleInterrupted`); a task still marked working becomes
`worker-gone` with a Resume decision, which relay takes itself, and a report
written while the server was down is caught up (`harness.recover`). Resume is
a relaunch of the same session (`--resume`, with a note to check git state),
not a reattach. Sessions surviving a restart (detached from the server) was
considered and left out.

## Checkpoints

Retry and fork put a worker's files back from git snapshots Bridge takes at
the start of every turn (`server/checkpoint.js`), not from an agent's own
checkpointing: Claude Code's covers only its edit tools and only Claude, and
the others have none. A snapshot goes through a scratch index and a ref under
`refs/bridge/`, so it never touches the checkout's index, stash or branches,
and it catches what a shell command or you changed too. The agent's session
is cut with Claude's `--resume-session-at` on a forked copy; the other agents
can't cut theirs, so they start over from a briefing.

## Schedules

Bridge's server owns the timers (`server/schedules.js`), not the agents or
launchd. Claude Code's `/loop` and `CronCreate` fire only while an
interactive session sits idle, and a Bridge turn is a headless process that
exits at its result; its `/schedule` makes cloud tasks on Anthropic's side.
Codex's and Cursor's CLIs have no scheduler (Codex's desktop app and
Cursor's and Devin's clouds do, outside Bridge's sessions). Paseo's schedules
start fresh Paseo agents and need its daemon; none of these can follow up a
Bridge chat. launchd's calendar jobs would mean a plist per schedule and a
curl that fails while the server is down. A run goes through the same paths
as a message you send or New task, so it works on all four agents with
relay, the guard and permission modes as they are.

Missed runs: the latest runs once when Bridge is back if it's under 12 hours
late and nearer its own time than the next run's, else it's logged as missed.
That keeps a 9:00 catch-up when the lid opens at 9:20, without Friday's
running on Saturday or yesterday's landing just before today's.

## Quirks

- **Long argv kills node on this machine.** Any `node script.js <arg>` with an
  argument over about 1000 characters is SIGKILLed instantly, inside the tool
  sandbox and outside it (probably endpoint security). `node -e` and native
  binaries are fine, and `claude` is a native binary. The appended system
  prompt therefore goes by file (`--append-system-prompt-file`, which also
  leaves `data/tasks/<id>/system.md` to inspect), and `.js` agent binaries are
  run as `node <file>` instead of through `#!/usr/bin/env node`, which
  resolves to a mise shim.
- **A hook's `ask` reaches the server even under full access.** A
  `PreToolUse` hook returning `permissionDecision: "ask"` produces a
  `can_use_tool` control request on stdio despite
  `--dangerously-skip-permissions`, and `deny` blocks the call with the reason
  shown to the model. The write policy rests on this. The hook's payload
  carries the session's `permission_mode` (`bypassPermissions` under the skip
  flag), which is how the guard knows a session has full access. Claude Code
  still asks on its own, even then, for an rm whose target it can't resolve
  (a `$(...)`, an empty variable); Bridge refuses those with its reason.
- **Reports are written loosely.** Workers write `pr: none (...)` and bullets
  like "None. (aside)": the parser takes only URLs as PRs and a leading "None"
  as none.
