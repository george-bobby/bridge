const test = require("node:test");
const assert = require("node:assert");
const { parseReport } = require("../server/tasks");

test("a report's pr field is just its URL, whatever follows it", () => {
  const { firstUrl } = require("../server/tasks");
  const pr = (v) => parseReport(`---\nstatus: ready-for-review\npr: ${v}\n---\n## TL;DR\nx\n`).fields.pr;
  assert.equal(pr("https://github.com/o/r/pull/58 (merged)"), "https://github.com/o/r/pull/58");
  assert.equal(pr("<https://github.com/o/r/pull/7>."), "https://github.com/o/r/pull/7");
  assert.equal(pr("https://github.com/o/r/pull/9"), "https://github.com/o/r/pull/9");
  assert.equal(pr("none yet"), "none yet");
  assert.equal(firstUrl(""), "");
});

test("parseReport reads the contract and is lenient about the rest", () => {
  const r = parseReport(`---
status: needs-input
pr: none (not opened)
---
## TL;DR
Half done.

## Open questions
- CSV or JSON? I recommend CSV
  because the export page already speaks it.
- Allow-list next=?

## Action requests
- None. Pushing was not requested; say so and I will push.
`);
  assert.equal(r.status, "needs-input");
  assert.equal(r.tldr, "Half done.");
  assert.equal(r.questions.length, 2);
  assert.match(r.questions[0], /because the export page/);
  assert.deepEqual(r.actions, []);
  assert.equal(r.fields.pr, "none (not opened)");

  assert.equal(parseReport("just prose, no frontmatter").status, "unknown");
  assert.deepEqual(parseReport("## Open questions\nNone\n").questions, []);
  assert.deepEqual(parseReport("## Action requests\n1. Post 'hi' in #eng\n").actions, ["Post 'hi' in #eng"]);
});

test("asks carry their options; old one-line asks still read", () => {
  const { parseAsk } = require("../server/tasks");
  const r = parseReport(`## Open questions
- Per API key or per IP?
  Why: B2B customers share an IP.
  A) Per key (recommended)
  B) Per IP
- Also limit v1?
  - A) Yes
  - B) No [recommended]

## For you
- Add \`CDN_TOKEN\` to .env.
`);
  assert.equal(r.questions.length, 2);
  assert.deepEqual(r.yours, ["Add `CDN_TOKEN` to .env."]);
  const a = parseAsk(r.questions[0]);
  assert.equal(a.question, "Per API key or per IP?");
  assert.equal(a.detail, "B2B customers share an IP.");
  assert.deepEqual(a.options, [
    { key: "A", label: "Per key", recommended: true },
    { key: "B", label: "Per IP", recommended: false },
  ]);
  assert.deepEqual(parseAsk(r.questions[1]).options.map((o) => [o.key, o.recommended]), [["A", false], ["B", true]]);
  const old = parseAsk("Build Option A? Recommended: yes, steps 1 to 3.");
  assert.equal(old.question, "Build Option A? Recommended: yes, steps 1 to 3.");
  assert.deepEqual(old.options, []);
});

test("an Open questions bullet that records a decision asks nothing; a real question that starts the same way does", () => {
  const r = parseReport(`## Open questions
- Settled by relay: the ten imported chats stay as they are, and each answer's two copies are left alone.
- **Decided:** keep the old route for one release.
- Relay picked A for the schedule sheet.
- Decided to keep the route; should I also drop v0?
- Resolve the conflict now or after #142?
`);
  assert.deepEqual(r.questions, ["Decided to keep the route; should I also drop v0?", "Resolve the conflict now or after #142?"]);
});

test("a For-you bullet that's a note for the orchestrator or another worker is one of the report's Notes, never a to-do", () => {
  const r = parseReport(`## For you
- Add \`CDN_TOKEN\` to .env.
- The combining worker should know that commit de44e1e changes server/store.js's summary cache.
- When #142 lands on main, this branch needs a rebase onto it.
- Left for other areas: the transcript logs a layout warning in Chat.swift.
- Tell me when #142 has merged, so I can start phase 2.
- Once this merges, discard the pending memory proposal bridge-ask-options.md.

## Notes
- The performance worker touches the same function.
`);
  assert.deepEqual(r.yours, ["Add `CDN_TOKEN` to .env.", "Once this merges, discard the pending memory proposal bridge-ask-options.md."]);
  assert.deepEqual(r.notes, [
    "The performance worker touches the same function.",
    "The combining worker should know that commit de44e1e changes server/store.js's summary cache.",
    "When #142 lands on main, this branch needs a rebase onto it.",
    "Left for other areas: the transcript logs a layout warning in Chat.swift.",
    "Tell me when #142 has merged, so I can start phase 2.",
  ]);
});

test("a task's title skips a pasted file path in front of the ask", () => {
  const tasks = require("../server/tasks");
  assert.strictEqual(tasks.titleFrom("/Users/me/Downloads/CleanShot 2026-11-27 at 12.54.57 AM.png\n\nLet me reorder projects"), "Let me reorder projects");
  assert.strictEqual(tasks.titleFrom("# Fix login\nbody"), "Fix login");
  assert.strictEqual(tasks.titleFrom("Use /tmp/x.png here"), "Use /tmp/x.png here");
  assert.strictEqual(tasks.titleFrom("[Attached image, read it with your file tool: /Users/me/Library/Application Support/Bridge/attachments/pasted-ab12.png]\n\nWhy is this red?"), "Why is this red?");
  assert.strictEqual(tasks.titleFrom("[Attached image, read it with your file tool: /tmp/pasted-ab12.png]"), "Attached image");
  assert.strictEqual(tasks.titleFrom("/tmp/notes.txt"), "Attached file");
});

test("what a chat's last reply asks you: a section handed to you, else a last paragraph that asks", () => {
  const { asking, parseAsk } = require("../server/tasks");
  // Seen in real chats: a label before a list, a heading over one, a label with its ask inline.
  assert.equal(asking("Calibration is restored.\n\n**Decisions for you:**\n1. Update #39 from main?\n2. Add the change to #39, or a new PR?\n\nThe test chats are kept."), "Decisions for you\n1. Update #39 from main?\n2. Add the change to #39, or a new PR?");
  assert.equal(asking("## Decisions for you\n1. **Ticket:** move it?\n\n2. **Findings:** post them?\n\nThe worktree is x.\n\n## Notes\nwhy?"), "Decisions for you\n1. **Ticket:** move it?\n\n2. **Findings:** post them?\n\nThe worktree is x.");
  assert.equal(asking("Done.\n\nStill waiting on you: the bypass question.\n\nNothing else."), "Still waiting on you: the bypass question.");
  assert.equal(asking("**Decision for you:** merge #66 now? I would.\n\nCI is green."), "Decision for you: merge #66 now? I would.");
  // A last paragraph with a question in it, one line however it wraps; a list keeps its lines.
  assert.equal(asking("Merged.\n\nWant me to tag a\nrelease?"), "Want me to tag a release?");
  assert.equal(parseAsk(asking("Two things need you:\n- Ship **it**?\n- Or wait?")).question, "Two things need you:");
  // Asking nothing: statements, code, quotes, a question earlier on.
  for (const none of ["All done. Let me know if you want more.", "```\nwhy?\n```\nDone.", "> did you mean X?\nYes, done.", "Why did it fail? A stale cache.\n\nFixed it.", "Open questions are tracked in the report.", ""]) assert.equal(asking(none), "", none);
});

test("a bullet that only says there's nothing files nothing: in Open questions, action requests and For you", () => {
  const { asking, nothing } = require("../server/tasks");
  // Seen: "- None left." under Open questions filed an Inbox question that read "None left.".
  const r = parseReport(`## Open questions
- None left.
- **None** for now.
- None of the tests cover pagination: should I add one?

## Action requests
- N/A
- None. Pushing was not requested.

## For you
- Nothing.
- None yet (the review is still open).
- No open questions.
- Nothing else changes, but rotate the token.
`);
  assert.deepEqual(r.questions, ["None of the tests cover pagination: should I add one?"]);
  assert.deepEqual(r.actions, []);
  assert.deepEqual(r.yours, ["Nothing else changes, but rotate the token."]);
  for (const none of ["None", "None left.", "Nothing yet", "n/a", "No action requests.", "-", "(none)", "None: the token is already set."]) assert.ok(nothing(none), none);
  for (const real of ["None of them pass", "Nothing works without the token: add it?", "No-op the old route?", "No blockers: should I enable the production flag?"]) assert.ok(!nothing(real), real);
  // A chat's section that only says so asks nothing either; its last paragraph still can.
  assert.equal(asking("Done.\n\n## Open questions\n- None left."), "");
  assert.equal(asking("Done.\n\nOpen questions: none.\n\nWant me to merge?"), "Want me to merge?");
  assert.equal(asking("## Open questions\n- None left.\n- Ship it?"), "Open questions\n- None left.\n- Ship it?");
});
