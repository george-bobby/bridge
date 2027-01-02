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
  assert.equal(parseAsk("Ship it?\nWhy: the release is Friday.\nA) Yes").detail, "The release is Friday.", "a sentence, without its label");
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

test("only what's still open is a question: a None lead-in's bullets, statements and decisions already taken file nothing", () => {
  // t-261226-173404's report: a "None open." lead-in, then two bullets saying what relay settled.
  const perf = parseReport(`## Open questions
None open. Relay settled both with the recommended option:
- The scroll warnings stay as they are. The note about them never reached this session, so I worked from the log: I fixed the popover's duplicate-id warning. "<OnScrollGeometryChange Modifier> tried to update multiple times per frame" shows 9 to 16 times per 8 chat switches before and after, and it's harmless (SwiftUI drops a repeated callback inside one frame). Removing any one of the transcript's four scroll watchers doesn't silence them, and coalescing the end-following scroll gained no speed and removed none, so it was reverted.
- The end-following coalescing and the lazy parsing of Claude history stay out, because neither measured faster.

## For you
- Nothing.
`);
  assert.deepEqual(perf.questions, []);
  // Earlier the same day, each of these filed an Inbox question.
  const r = parseReport(`## Open questions
- Small decision taken: I dropped the end-following coalescing, and the lazy parsing of Claude history, once the numbers showed no gain.
  Why: the brief says to change only what measures slow.
  A) Keep them out (taken)
- Settled by relay: the ten chats already imported stay as they are (only new imports keep the shorter preview), and each assistant answer's two copies inside a message (2.0 MB) are left alone, with no follow-up.
- None left.
- The end-following coalescing and the lazy parsing of Claude history stay out, because neither measured faster.
- Should Update automatically be on by default?
  Why: you asked for automatic updates, but they replace binaries under Bridge's sessions.
  A) On (taken)
  B) Off until you turn it on
- Should the old Devin turns that main's adapter recorded be left to age out? I went with A.
  A) Let them age out, with no code or data change
  B) Rewrite them once in data/runs
- Should ticking off a to-do offer an Undo?
  Why: one click on the circle closes it for good, with no toast, and nothing lists closed to-dos.
  A) Yes: a toast with Undo, and a route that reopens it (recommended)
  B) No, leave it as it is
- Is anything left on WEB-131? My recommendation is no.
- Which name for the tab:
  A) Stuck
  B) Stalled
`);
  assert.deepEqual(r.questions.map((q) => q.split("\n")[0]), ["Should ticking off a to-do offer an Undo?", "Is anything left on WEB-131? My recommendation is no.", "Which name for the tab:"], "only the open ones");
  assert.deepEqual(parseReport("## Open questions\nNone open. The orchestrator answered the four questions:\n- Keep the old route? Yes.\n").questions, [], "a None lead-in settles its bullets, questions or not");
  // A decision taken that goes on to ask is still a question.
  const on = parseReport(`## Open questions
- Decided to keep the route; should I also drop v0? This blocks release.
- I picked CSV for the first export; should the next ones use JSON?
  A) Yes
  B) No, CSV too
`);
  assert.deepEqual(on.questions.map((q) => q.split("\n")[0]), ["Decided to keep the route; should I also drop v0? This blocks release.", "I picked CSV for the first export; should the next ones use JSON?"]);
});

test("a For-you bullet that's a note for the orchestrator or another worker is one of the report's Notes, never a to-do", () => {
  const r = parseReport(`## For you
- Add \`CDN_TOKEN\` to .env.
- The combining worker should know that commit de44e1e changes server/store.js's summary cache.
- When #142 lands on main, this branch needs a rebase onto it.
- Left for other areas: the transcript logs a layout warning in Chat.swift.
- Tell me when #142 has merged, so I can start phase 2.
- Once this merges, discard the pending memory proposal bridge-ask-options.md.
- Add \`CDN_TOKEN\` to .env; this branch needs it to connect.

## Notes
- The performance worker touches the same function.
`);
  assert.deepEqual(r.yours, ["Add `CDN_TOKEN` to .env.", "Once this merges, discard the pending memory proposal bridge-ask-options.md.", "Add `CDN_TOKEN` to .env; this branch needs it to connect."], "an action of yours says why the branch needs it, and stays yours");
  assert.deepEqual(r.notes, [
    "The performance worker touches the same function.",
    "The combining worker should know that commit de44e1e changes server/store.js's summary cache.",
    "When #142 lands on main, this branch needs a rebase onto it.",
    "Left for other areas: the transcript logs a layout warning in Chat.swift.",
    "Tell me when #142 has merged, so I can start phase 2.",
  ]);
});

test("a For-you heading over a list, or a line that only tells you something, is a note, never a to-do", () => {
  // Seen: a report under relay filed each of these three as a to-do.
  const seen = [
    "The lane plan is in the artifact `lane.html`. `bridge lane -- <command>` queues heavy commands for a machine-wide slot. A queued command waits without spending tokens, and the guard refuses a listed one outside the lane.",
    "Decisions, recommended first:\n- Slots: 2 by default, adjustable in Settings, or 1.\n- Your own terminals stay outside the lane.",
    "The load average is about 52 to 65 again, which is what the lane is for.",
  ];
  const actions = [
    "Turn on Apple Pay in the Stripe dashboard (Settings › Payment methods) before #482 ships: the button stays hidden until it is on.",
    "Add these to .env:\n- CACHE_TOKEN\n- CDN_KEY",
    "The gh CLI isn't signed in: run `gh auth login`.",
    "The doc is ready: review it before Friday.",
    "The staging token expires tomorrow.",
    "Drag the sidebar's edge once in this build, then double-click it.",
  ];
  const r = parseReport(`## For you\n${[...seen, ...actions].map((b) => `- ${b.replace(/\n/g, "\n  ")}`).join("\n")}\n`);
  assert.deepEqual(r.yours, actions);
  assert.deepEqual(r.notes, seen);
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

test("a For-you bullet that is only a PR's follow-through is delegated; anything only you can do stays yours", () => {
  const { delegated } = require("../server/tasks");
  const theirs = [
    "Re-run the `e2e` check on #212: it was cancelled with no runner, then merge #212 when it's green.",
    "CI and merge: CI is running on `abc1234`; merge #88 with `--squash` once it's green.",
    "Watch CI on 9f8e7d6 and merge #77 with --squash.",
    "Rebase onto origin/main once #90 lands, then merge it.",
    "Answer the bot threads on #64, then merge it.",
  ];
  const yours = [
    "Merge #61 (squash), then run `npm run app` and `npm restart` to pick it up.",
    "Once #181 merges: `npm run app` and `npm restart` to pick it up.",
    "Sign the agent in to the docs server again: Settings › Servers › Sign in.",
    "Get a code-owner approval on #300 (requested from the platform team).",
    "Ask the team that runs the sign-in provider for a public client ID.",
    "Add CACHE_TOKEN to .env.",
    "Drag the sidebar's edge once in this build, then double-click it.",
    "Merge #180 if you want it: CI is green. A server restart picks it up.",
    "After deploy, run the backfill in production.",
  ];
  assert.deepEqual(theirs.filter(delegated), theirs);
  assert.deepEqual(yours.filter(delegated), []);
});
