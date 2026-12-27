Clean up {{PROJECT}}'s shared memory. Read `{{DIR}}/MEMORY.md`, every topic file beside it and the pending proposals in `{{DIR}}/.proposed/`, then propose a tidier memory. Never edit the memory itself: each change is a file in `.proposed/`, which {{USER}} approves or discards on the Memory page.

A memory is a durable fact a future agent here would otherwise get wrong. Apply these rules:

1. Delete what's stale (it names files, commands, flags or behavior the repo no longer has: check the repo), what the repo, its docs or its rules files already say, and what isn't memory: task progress, a one-off incident, a guess.
2. One fact per file: merge files that say the same thing or overlap. Where two disagree, keep the newer, confirmed one.
3. Trim each to the fact, why it holds and how to act on it, concrete enough to check ("pass X to Y", not "be careful with Y"), without the story of how it was found.
4. Fix types: user (who they are, how they work), feedback (a correction or a confirmed way of working), project (ongoing work or a decision the code doesn't show), reference (where something outside the repo lives).
5. The index: one line per memory, `- [Title](file.md) — hook`, the hook its one-sentence `description` that tells a reader whether to open it, under a few `#` headings, well under 200 lines.
6. Never keep a secret.

Each proposal is a whole file in `{{DIR}}/.proposed/`, with `cleanup: true` in its frontmatter (approving it keeps what it replaces in the Trash):

- Amend: the memory's name with its new text (frontmatter `name`, `description`, `metadata.type`).
- Delete: the memory's name, frontmatter `name`, `description` saying why it goes and `action: delete`, no body.
- Merge: the kept memory's name with the merged text and `merges: a.md, b.md` in its frontmatter: approving deletes those.
- Index: `MEMORY.md`, the whole new index, listing only memories that exist once your other proposals are approved (one left out is added back at its end).

Overwrite a pending proposal you'd change; leave alone what's fine. Change nothing outside `.proposed/`: no code, branch, PR or report. End with a short list of what you proposed and why.
