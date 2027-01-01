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
- the guard (`hooks/guard.js`) is loaded per session with `claude --settings`
  and Codex's `-c`, never written into `~/.claude`; Cursor and Devin read hooks
  only from their files, so it sits there and speaks only in a session Bridge
  started (`BRIDGE_GUARD`).

Plain files are the source of truth: `data/tasks/<id>/{brief.md, meta.json,
report.md, system.md}` and `data/tasks/{decisions.json, todos.json, events.log}`.

## Defaults

- **Worktrees**: `<bridge>/worktrees/<project>/<branch without its user/>`, one
  git-ignored folder in Bridge's checkout, so Bridge keeps every checkout it made in one
  place, on branches named from the task or Linear issue (`-2`, `-3` when taken).
  Inside the checkout, its AGENTS.md is a parent of every worktree: Claude Code
  reads a parent's AGENTS.md where no CLAUDE.md is found and Cursor reads every
  one up to `/`, so Claude sessions there get `claudeMdExcludes` and the
  checkout's .cursorignore names it; Codex stops at the worktree's `.git` and
  Devin reads only its workspace. Setup is the
  worker's, following the repo's CLAUDE.md.
- **Permissions**: Bypass permissions, where Bridge holds nothing back: the
  user found approvals on a full-access chat were friction, and wants the
  agent's own judgment there, outward writes included. Every mode behaves as
  the agent's own (Claude Code's, Codex's presets and plan mode, Devin's
  modes): Bridge adds no ask of its own in any mode, and what the agent
  itself asks reaches you as its card. Only the guard's rails (secrets,
  kills, an `rm -r` of a home) and Bridge's own API and state still refuse
  a session, in every mode, since a session must not loosen its guard. What
  relay decides instead of you, and why: docs/dev/harness.md › Outcomes.
- **Capacity**: no worker cap and no lock on shared resources (ports, DBs):
  every task starts right away in its own worktree.
- **Secrets**: workers copy env files by name and never print them; the guard
  refuses env dumps, `.env` reads, argv listings and a bare `gh auth token`.

## Outcomes

`report` · `idle-without-report` (after one automatic nudge) ·
`worker-gone` (crashed, or the server restarted mid-turn) ·
`usage-limit` · `agent-error` (the agent failed the turn; one that passes on
its own is `retrying` and runs again once the agent answers, in the same
session, instead of a nudge for a report the worker never had a chance to
write). Each goes to `events.log`, the task's chat, the Inbox (questions
and action requests become decisions, For-you bullets to-dos; an ask you
dismiss becomes a to-do), a notification when it needs you, or a relay turn
instead when relay covers the work.

Nothing waits on you only in a chat's prose: a For-you line in a report, an
orchestrator's "I left point 3 for you" and an imported chat ending on
"Decisions for you" were all missed that way. So For-you bullets are to-dos
(relay can't do them, so they notify you whatever relay says), the
orchestrator files its own asks and to-dos (`bridge ask|todo`, which no session
or relay answers), and a chat without the report contract that ends a turn
asking you gets one Inbox question, read off its last reply by a heuristic
(`tasks.asking`). Workers aren't read that way: their report is the contract,
and guessing at their prose would file their questions twice.

## Stuck turns

A turn can stop moving without ending: Devin's ACP session froze after a tool
came back "Tool rejected" and nothing came for 95 minutes; another froze at
the start of a turn for 70; a worker polled CodeRabbit in `sleep 590` loops for
hours and never reported; messages queued behind them waited all that time.
No outcome fires, since the turn hasn't ended, so the harness's tick looks
(`server/stuck.js`). Silence counts only when no tool call is open, else an
hour: a tool's own runtime (tests, a CI wait) streams nothing for Claude. The
lines come from Devin's own store of two months of turns, not guesses, and
only time awake counts, since a laptop asleep overnight makes every turn look
frozen at once. A stuck turn isn't an outcome or an ask: the turn may yet move,
so Bridge only says so (one event and notification, or the orchestrator under
relay) and leaves Resume, Stop or Dismiss to whoever has it.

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

## Transcripts

A chat's run file (`data/runs/<id>.json`) is what the app shows and pages,
not a second copy of the conversation: a tool result is its first 900
characters, a call's input its first 4,000, and an imported chat keeps no
more. The whole conversation stays in the agent's own history; a run file
comes to about 1% of its Devin session's rows in `sessions.db` and 5% of a
Claude Code session's `.jsonl` (December 2026). Bridge doesn't show a chat
from those instead: Claude Code deletes a transcript left unused for
`cleanupPeriodDays` (30 by default), which would blank the chat, and none of
them holds Bridge's own lines (events, asks, checkpoints, usage). The old
Devin adapter's `--export` wrote a session twice more (the task's
`devin-export.json` and Devin's `transcripts/`); the ACP adapter writes neither.

## Artifacts

None of the agents' own artifact features reaches a session Bridge runs, so
Bridge renders artifacts itself (checked December 2026):

- claude.ai's Artifacts and Claude Code's built-in `Artifact` tool (which
  publishes a file to a private `claude.ai/code/artifact` page) need the
  claude.ai apps or an interactive session: `claude -p`, Bridge's mode, lists
  no `Artifact` tool in its init, and Anthropic's own plugin says so.
- Cursor's Canvas is a `.canvas.tsx` the Cursor IDE compiles against its own
  closed `cursor/canvas` runtime (only `.d.ts` files ship); its skill is for
  the IDE and cloud, not `cursor-agent`.
- Codex's Visualize plugin has the agent write an HTML fragment and reply with
  `visualize{"path": …}`, which only the Codex app renders; under `codex exec`
  it is text.
- Devin's CLI has nothing of the kind; its cloud VM browser and Desktop's dev
  server preview aren't artifacts.

What every agent can do is write a file and run a command, so that is the
contract: one file beside the report, `bridge artifact <file>`, and the app
renders it. HTML is the core format, as in claude.ai: charts, diagrams and
React all fit in one page through CDN scripts; .md and .mmd stay because
agents write them anyway (Codex and Cursor tell their models to use Mermaid
for diagrams), and SVG, images and PDFs cost nothing (WebKit shows them as
they are). A separate React format was cut: it was a compiler shell for what
an HTML page does. CDN scripts are allowed (as Codex allows the same four) because
inlining a charting library into every file wastes the agent's tokens, and
with `connect-src` closed a page can't send anything out; it holds only what
the agent wrote anyway.

Only workers make them. An orchestrator's reply sits in the panel, which has
no tabs, so its picture could only open in whichever chat was in front, and
drawing is work that keeps you waiting on the one chat meant to answer fast:
the server refuses its `bridge artifact`, and it asks a worker. A new artifact
opens beside its chat by itself when that chat is on screen, which is what
`bridge artifact` tells the agent; otherwise its card and the Artifacts page
hold it, so it never covers a pane you're using.

Agents forget to show what they make: a Cursor worker wrote its session
guide into the folder, said where it was, and never ran `bridge artifact`,
so the app had no trace of it. So a file left directly in the folder is
found when its turn ends (and at boot, for a turn a restart cut) and gets a
card like a shown one, with the same formats and refusals. It doesn't open
beside the chat by itself: nobody asked for it to, and workers leave PR
screenshots there too. Subfolders are left alone, because agents keep the
sources an artifact is built from in them.

A version is a reply's edits, not every write: the agent edits a file many
times a turn, and a copy per save would number half-written states. Bridge
copies it when it's shown and when a turn ends with it changed, as Claude
counts one version per update; in between, the tab follows the file live as
the newest, being edited. The copies sit beside `artifacts/`, where the
session can't write, so a version is what was there, not what an agent made
of it later. They're capped by size, not count: 25 MB per artifact keeps
every version of a text artifact, while a 10 MB image or PDF can't fill the
disk 50 copies at a time.

They live on a page of their own under Overview, not in the sidebar: a
sidebar group of every artifact grew with each chat, pushed Projects down and
had to start folded to stay out of the way, while a page has room for each
one's kind, file, chat and age, filters like Sessions, and costs the sidebar
one row. It is a grid of cards, newest first, as Claude's gallery is, rather
than a list grouped by chat: most chats make one artifact, so the groups were
a header for every row. A card draws the artifact's kind, not the artifact:
a thumbnail would mean rendering every page outside its tab's sandbox, or a
web view per card. A chat's + menu keeps its own list, for the artifact you
want while you're in that chat.

Write-ups are HTML pages, not Markdown: agents wrote a report as `.md` and
then a page of it to share or open in a browser, two copies that drifted. One
standalone page renders the same in the tab, a browser and a shared link, and
holds real tables; a new `.md` in the chat's folder is refused, while old ones
and a repo's own Markdown still render.

Sharing goes to Vercel alone. Gists split it by format (Markdown and Mermaid
there, everything else on Vercel), showed HTML as source and needed a second
account; Vercel takes the page the app renders, the same file Open in
Browser shows (CSP in), or an image or PDF as it is. One project per team, `bridge-artifacts`,
holds every shared page under an unguessable path of its production domain,
rather than a project per artifact cluttering a company team; the team's
Vercel Authentication (an Enterprise team can protect every deployment) is
turned off for that project alone, so its root and `a/` are blank pages and
nothing is indexed: a link reaches only the page it names. Share's panel says
where it goes and who can open it before anything goes up, and nothing is
published until you click Publish.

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
- **A hook's `deny` holds in every mode.** A `PreToolUse` hook returning
  `permissionDecision: "deny"` blocks the call with the reason shown to the
  model, `--dangerously-skip-permissions` included; the guard rests on this.
  A hook's `ask` would raise a prompt even under full access, which is why
  the guard never returns one: an ask Bridge adds is a mode that no longer
  behaves as Claude Code's own. Claude Code still asks on its own, even on
  full access, for an rm whose target it can't resolve (a `$(...)`, an empty
  variable); Bridge allows those on Bypass and, with relay on in the other
  modes, refuses them with its reason.
- **Codex's and Devin's own prompts reach the app as Claude's do.** Codex's
  app server asks over JSON-RPC (`item/commandExecution/requestApproval`,
  `item/fileChange/requestApproval`, `item/tool/requestUserInput`) once its
  approvals aren't `never`, and Devin's ACP sends `session/request_permission`
  (leaving plan mode too, with `plan_bypass` / `plan_accept_edits` options);
  the adapters hand each to stream.js as a `can_use_tool` control request and
  answer in the agent's protocol. Codex's plan mode is its `plan`
  collaboration mode (experimental API); its app asks "Implement this plan?"
  itself, so Bridge does at the plan turn's end. Devin's ACP lists no Normal
  mode, so Ask before acting runs as its read-only Ask.
- **Reports are written loosely.** Workers write `pr: none (...)` and bullets
  like "None. (aside)": the parser takes only URLs as PRs and a leading "None"
  as none.
