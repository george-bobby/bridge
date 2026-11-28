# Pipeline

Turn the task above (a Linear issue, a Slack thread or a plain brief) into
shipped work: pull just enough context, then plan a large change with {{USER}}
or build a small one and open a PR, then the post-PR steps.

## Scope

Detect the app first, from the ticket's team, the thread's channel and the code
it names (`~/.claude/skills/capture/SKILL.md` §0a has each app's repo, start
alias, Linear team, PR title and `gh` account):
- **Expert Studio** (gym repo, `expert_studio/`): Linear team Deeptune, its prod
  DB / Modal apps / PostHog "Studio" project. Never touch files outside
  `expert_studio/`.
- **Mercor Studio** (`~/Development/studio`, `rl-studio/` + archipelago): Linear
  team Studio (`RLS`). Its `CLAUDE.md` and `.agents/rules/` win over this file,
  plus the Studio memories `feedback-pr-conventions` and
  `feedback-git-workflow-worktree-branch`.
- **Any other repo** (Bridge itself, a side project): its own `CLAUDE.md` /
  `AGENTS.md`; the Studio steps below don't apply.

## 1. Gather context (stop once the task is clear)

Collect only what's needed; never fetch a fact twice. The source is {{URL}};
the full brief is at `{{BRIEF}}`.

**Linear issue:** `get_issue` + `list_comments` (title, description, repro,
labels, attachments). Then Slack, where most issues start: the thread the issue
links, else `slack_search_public_and_private` by its key terms.

**Slack thread:** `slack_read_thread` on the URL (text only). Find its images
with `slack_search_public_and_private` (`content_types="files"`, query
`in:#<channel> type:images after:<day before>`), match them by author and time,
and open each with `slack_download_file` before searching the code or asking
which screen. Then Linear: a link in the thread, else one `list_issues` search
by its key terms. None found: **create the ticket now, before §2** (handing
over a thread is the go-ahead): team by app (Deeptune or `RLS`), a plain title
under 10 words, a priority judged from the thread, the thread summarized, the
**thread URL attached as a link** (`save_issue` `links`) plus every source it
cites. Say the key; from here the ticket is the spec.

**Logs, only for unclear bugs:** Modal (`mcp-modal`) for stack traces; Expert
Studio: PostHog ("Studio") errors and event counts; Mercor Studio: Datadog
(`service:rl-studio env:prod`, `service:modal.function-logs`; see
`docs/guides/trajectory-and-modal-debugging-runbook.md`).

## 2. Check it's not already built

Before planning or coding, search the code and report: does it exist (full,
partial or flag-gated, with `path:line`), and is it worth building? Wait for
{{USER}} only when the verdict changes the ask (it exists, or isn't worth it);
otherwise state it and go on. For a clear bug, just confirm the feature exists.

## 2.5 Root-cause it first (bugs only)

No fix until you can name the cause: **where** (`path:line` the wrong behavior
starts, not where it shows), **why** (one line from that code to the symptom),
**scope** (other call sites, rows, users with the same cause). Escalate only
while the chain is open: read the code; then one Modal trace or PostHog error
for the exact failure, or a local repro; then `/root` on the Slack thread, only
after asking {{USER}} and saying why. Correct behavior or already fixed on
`main`: stop and say so instead of opening a PR.

## 3. Decide the path

Never end the turn asking whether to plan or build.
- **Big → plan:** several areas or services, a schema or DB migration,
  auth/permissions, real architectural choices, ambiguous scope. Ask the open
  questions, then a full plan for approval before coding.
- **Simple → build now:** a clear bug or a well-scoped feature (UI/copy, one
  component/route/endpoint, contained backend logic, no schema change).
- **Borderline:** build if a wrong first try is cheap to redo; plan if it would
  bake in a design {{USER}} might reject.

## 4. Implement

- Two or more issues at once: one worktree and one subagent each.
- Mercor Studio setup: a new worktree has no `node_modules` or `.env`; if
  `pnpm install` 403s (npm firewall), copy (don't symlink) the main checkout's
  `rl-studio/frontend/node_modules` and `.env`; never commit them.
- Code comments: 2-3 lines at most; no ticket keys in code or docstrings.
- Hook failures already on `main`: `--no-verify` past them, and note them.
- Lint/format before commit. Expert Studio: Ruff (Python); ESLint + Prettier
  (frontend). Mercor Studio: `mise run check:branch` in `rl-studio/server` and
  `pnpm check:fast` in `rl-studio/frontend` (out of memory:
  `NODE_OPTIONS=--max-old-space-size=8192`); backend API changes also need
  `mise openapi`. Never `mise check` or `pnpm type-check` locally.

## 5. Verify, then open the PR

Run the app or tests and watch the fix behave; never open a PR you haven't
seen work. Then commit and open it without asking (a *Linear issue* still needs
{{USER}}'s go-ahead, except the one §1 creates for a Slack thread).
- **Mercor Studio:** title `type(scope): <Linear title, lightly adapted>
  (RLS-NNNNN)`, e.g. `fix(modules): hide the pass rate target card in Deeptune
  review (RLS-12986)`; a Studio PR needs a ticket (none: draft one and get the
  go-ahead). One squashed, signed commit with the PR title as its message,
  rebased on `origin/main`.
  Open with `GH_TOKEN=$(gh auth token --user george-mercor) gh pr create --repo
  Mercor-io/studio --base main --label preview-url --body-file <file>`, ready
  (not draft), assigned to george-mercor. Body per the repo template and
  `.agents/rules/pr-descriptions.md`: under 200 words of prose
  (`python3 .github/scripts/check_pr_body_length.py`), a 2-3 sentence summary
  first, UI click-through steps, only checks actually run, caveats that affect
  merging. Move the ticket to **In Review** once it's open.
- **Expert Studio:** title `[PRIORITY] <title>`: `[URGENT]` (1), `[HIGH]` (2),
  `[MED]` (3, never `[MEDIUM]`), `[LOW]` (4), from the ticket (set a priority in
  Linear first if it has none). With a ticket, the Linear title character for
  character (rename the ticket first if it's wrong); without, 10 words or
  fewer. No ticket key, colon or emoji; frozen once open, except to restore
  that shape.
- **Other repos:** their own conventions; a plain title.
- **Description:** real "How to test from the UI" steps, a direct link to the
  exact page, and every check you ran marked ✅ passed. No em-dashes in it or
  any other outgoing text.

## 6. After the PR

`gh` and pushes run as **george-mercor** on the Studio repos (`gh auth switch
--user george-mercor` if a push or edit 404s).
1. Assign {{USER}}: `gh pr edit <n> --add-assignee <that account>`.
2. **`/review <pr> low`** (Expert Studio and Mercor Studio) owns the review
   cycle: Expert Studio requests Codex, runs `/rules` and `/code-review`, waits
   for Codex, then `/resolve`; Mercor Studio has no Codex (Devin Review and
   Cursor Bugbot run on their own), so `/review` runs `/rules` and
   `/code-review`, waits for both bots on the head commit, then `/resolve`. Say
   the PR URL and don't end the turn while it waits.
3. **`/capture`** when the change shows in the UI (screenshots only), after
   `/review`'s push.
4. **CI last:** watch every check on the final head until none is pending
   (`gh pr checks <n> --json name,bucket`), report each, read any red log
   (`gh run view <id> --log-failed`) and fix it if it's yours; flaky or already
   red on `main`: say so with the evidence. The PR isn't ready until it's green.

## Done when

§2 verdict reported; a bug's root cause named before any fix; plan or build
chosen without stalling; the change seen working; the PR opened per the app's
conventions with UI test steps; review threads resolved and every check green
on the latest head; nothing unrelated in the diff.
