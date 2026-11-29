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

- **Worktrees**: `<repo>-worktrees/<branch without its user/>` (`WORKTREE_ROOT`
  for the target repo), on branches `<BRANCH_PREFIX>/<slug>` (the prefix
  defaults to your GitHub login; `-2`, `-3` when taken). Setup is the
  worker's, following the repo's CLAUDE.md.
- **Permissions**: full access plus the guard. Rails are denied outright;
  so are the destructive hard limits (a force-push that can reach main,
  deleting data, an `--admin` merge). Slack, Linear and GitHub issues and
  docs come back as exact-payload approvals; on full access the rest of the
  outward writes (PR merge or close, any other connector write, a force-push
  to your own branch) pass, and without it they ask too (`harness.policy`).
  Workers relay covers (every worker in a project with relay on) run on
  their own. Claude's start in accept-edits, so every other prompt reaches
  Bridge, which decides it and logs it in your digest: hard limits and `gh
  pr merge` (that's `bridge merge`) refused, Linear and doc writes sent with
  their exact payload logged, plans approved, the rest allowed. A Slack post
  is the exception: it waits for you on its exact-payload card in every
  mode. Codex, Cursor and Devin never ask Bridge, so they run in full
  access. PR comments and review replies default to allow
  (`/resolve` posts them). Opening and editing your own PR is allowed.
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

Workers are children of the server and die with it. At boot every turn they
left running ends as stopped, keeping what it streamed, and every pending ask
is cancelled (`store.settleInterrupted`); a task still marked working becomes
`worker-gone` with a Resume decision, and a report written while the server
was down is caught up (`harness.recover`). Resume is a relaunch of the same
session (`--resume`, with a note to check git state), not a reattach.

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
