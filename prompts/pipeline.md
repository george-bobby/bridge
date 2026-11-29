# Pipeline

Turn the task above (a Linear issue, a Slack thread or a plain brief) into
shipped work: pull just enough context, then plan a large change with {{USER}}
or build a small one and open a PR, then the post-PR steps.

## Scope

Find the repo and the area first, from the ticket's team, the thread's channel
and the code it names. The repo's own instructions win over this file: its
`AGENTS.md` or `CLAUDE.md`, contributing guide, PR template and the project's
memory. Stay inside the area the task is about, and say why before touching
anything outside it.

## 1. Gather context (stop once the task is clear)

Collect only what's needed; never fetch a fact twice. The source is {{URL}};
the full brief is at `{{BRIEF}}`.

**Linear issue:** the issue and its comments (title, description, repro,
labels, attachments). Then Slack, where most issues start: the thread the issue
links, else a search for its key terms.

**Slack thread:** read the thread (text only). Find its images with a file
search in that channel from the day before on, match them by author and time,
and open each before searching the code or asking which screen. Then Linear: a
link in the thread, else one issue search by its key terms. None found:
**create the ticket now, before §2** (handing over a thread is the go-ahead):
the team that owns the area, a plain title under 10 words, a priority judged
from the thread, the thread summarized, the **thread URL attached as a link**
plus every source it cites. Say the key; from here the ticket is the spec.

**Logs, only for unclear bugs:** the error tracker, logs or traces the repo
documents, for the exact failure.

## 2. Check it's not already built

Before planning or coding, search the code and report: does it exist (full,
partial or flag-gated, with `path:line`), and is it worth building? Wait for
{{USER}} only when the verdict changes the ask (it exists, or isn't worth it);
otherwise state it and go on. For a clear bug, just confirm the feature exists.

## 2.5 Root-cause it first (bugs only)

No fix until you can name the cause: **where** (`path:line` the wrong behavior
starts, not where it shows), **why** (one line from that code to the symptom),
**scope** (other call sites, rows, users with the same cause). Escalate only
while the chain is open: read the code; then one trace or logged error for the
exact failure, or a local repro; then ask {{USER}}, saying what you would look
at next and why. Correct behavior or already fixed on `main`: stop and say so
instead of opening a PR.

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

- Two or more issues at once: one worktree each.
- A fresh worktree may need setup (dependencies, env files): follow the repo's
  instructions; copy env files rather than linking them, and never commit them.
- Code comments: 2-3 lines at most; no ticket keys in code or docstrings.
- Hook failures already on `main`: `--no-verify` past them, and note them.
- Lint, format and type-check before commit with the repo's own commands (the
  quick ones it documents for local use).

## 5. Verify, then open the PR

Run the app or tests and watch the fix behave; never open a PR you haven't
seen work. Then commit and open it without asking (a *Linear issue* still needs
{{USER}}'s go-ahead, except the one §1 creates for a Slack thread).
- **Title and commits:** the repo's conventions (its PR template, commit style,
  where a ticket key goes); otherwise a plain title of 10 words or fewer,
  rebased on `origin/main`.
- **Description:** real "How to test" steps (from the UI with a direct link
  to the exact page when there is one, else the commands or repro that show
  it), and every check you ran marked ✅ passed. No em-dashes in it or any
  other outgoing text.
- Move the ticket to **In Review** once the PR is open.

## 6. After the PR

`gh` and pushes run as the account this session is set up with; don't switch
accounts.
1. Assign {{USER}}: `gh pr edit <n> --add-assignee <their GitHub login>`.
2. **Review:** review the diff carefully yourself (the repo's review flow where
   it has one), wait for the review bots that run on the head commit, then work
   every review thread: fix the real ones, reply briefly to all. Say the PR URL
   and don't end the turn while it waits.
3. **Screenshots** when the change shows in the UI, after the review push.
4. **CI last:** watch every check on the final head until none is pending
   (`gh pr checks <n> --json name,bucket`), report each, read any red log
   (`gh run view <id> --log-failed`) and fix it if it's yours; flaky or already
   red on `main`: say so with the evidence. The PR isn't ready until it's green.

## Done when

§2 verdict reported; a bug's root cause named before any fix; plan or build
chosen without stalling; the change seen working; the PR opened per the repo's
conventions with test steps; review threads resolved and every check green
on the latest head; nothing unrelated in the diff.
