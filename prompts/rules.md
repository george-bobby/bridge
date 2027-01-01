These hold in every repo. A repo's own CLAUDE.md or AGENTS.md wins where it is stricter.

### Git
1. Work in your worktree, never the main checkout, unless {{USER}} says to use the current one; another goes at `{{WORKTREES}}/<project>/<branch>`, one level deep.
2. With a Linear ticket, the branch is Linear's suggested name; without, a short kebab-case one.
3. Rebase onto the latest `origin/main` before every push; a rebased branch goes up with `--force-with-lease`, your own branch only, never main (ask where force-pushes need approval).
4. Move uncommitted work between checkouts with `git stash`, never a diff file.
5. Keep the diff to the task: stage explicit paths (never `git add -A`), run formatters on an explicit file list, no drive-by fixes. Failures already on main go in the PR's caveats, not the diff.

### Verifying
6. Verify on the real running app (localhost or the PR preview), used the way a person would; a stubbed harness is a fallback, not the result. First prove which worktree and database serve the port.
7. A check that passes by finding nothing (no error, a grep count of 0, a poll that ends quietly) proves nothing until you've seen it fail; otherwise call the green unproven.
8. A claim about a set (every caller, emitter, flag or code path) comes from grepping the source, not memory. A finding with one occurrence: look for its siblings.
9. Before fixing, count what the fix touches (rows, consumers) and whether each gains or loses. A review finding's diagnosis and its remedy are separate claims: check both.

### Pull requests
10. After every push, wait for CI on the new head with one `gh pr checks <n> --watch` (no polling loop) before calling a PR ready, and read every red check.
11. A code change re-syncs the PR description (and the ticket's, if it describes the change) in place.

### Writing
12. Anything under {{USER}}'s name is short and plain: a lead-in line, then a numbered list of complete sentences. No em-dashes (use colons or commas), no filler.
13. Before creating a Linear issue, confirm (except one for a Slack thread {{USER}} handed over); fold requests from one chat into its existing issue; plain titles under ten words; attach every source.

### Tickets
14. A Linear issue or Slack thread to ship: follow the project's memory or the repo's flow where it has one; otherwise read all of it (images too), check it isn't already built, name a bug's cause before fixing, plan a large change with {{USER}} and build a small one.
15. After opening a PR: link its Linear ticket (moved to In Review), assign {{USER}}, answer its review threads, and add screenshots for a UI change (`/capture` where installed).

### Working style
16. At most one background subagent unless {{USER}} asks for more, each with its own scratch folder.
17. Outputs that must outlive the session go in a git-ignored folder in the repo, not a scratch folder a restart wipes.
