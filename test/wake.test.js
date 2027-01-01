/**
 * server/wake.js: when a worker's PR is worth a turn. Pure, no server.
 */

const test = require("node:test");
const assert = require("node:assert");
const wake = require("../server/wake");

const pr = (o = {}) => ({ number: 3, head: "h1", checks: "PENDING", checkCounts: { pass: 0, fail: 0, pending: 3, skipped: 0 }, lastReview: null, ...o });
/** Looks in turn, as the tick does, carrying what was seen: the news each one brought. */
function run(...prs) {
  let seen;
  return prs.map((p) => {
    const r = wake.look(p, seen);
    seen = r.seen;
    return r.news;
  });
}

test("the first look only records: a PR already green, or reviewed, before Bridge watched wakes nothing", () => {
  assert.deepEqual(wake.look(pr({ checks: "SUCCESS" }), undefined).news, []);
  assert.deepEqual(wake.look(pr({ lastReview: { by: "coderabbitai", at: "2026-12-27T10:00:00Z", state: "COMMENTED" } }), undefined).news, []);
});

test("checks: pending never wakes; finishing wakes once per head; a new push that finishes wakes again", () => {
  const green = { checks: "SUCCESS", checkCounts: { pass: 3, fail: 0, pending: 0, skipped: 0 } };
  const red = { head: "h2", checks: "FAILURE", checkCounts: { pass: 2, fail: 1, pending: 0, skipped: 0 } };
  assert.deepEqual(run(pr(), pr(), pr(green), pr(green), pr(green), pr({ head: "h2" }), pr(red), pr(red)), [[], [], ["checks passed (3)"], [], [], [], ["checks failed (1 of 3)"], []]);
});

test("a draft's checks passing wake nothing (it waits on a review); failing still do, and so does a review", () => {
  const green = { draft: true, checks: "SUCCESS", checkCounts: { pass: 3 } };
  const red = { draft: true, head: "h2", checks: "FAILURE", checkCounts: { pass: 2, fail: 1 } };
  const r1 = { by: "a-reviewer", at: "2026-12-27T11:00:00Z", state: "COMMENTED" };
  assert.deepEqual(run(pr({ draft: true }), pr(green), pr(red), pr({ ...red, lastReview: r1 })), [[], [], ["checks failed (1 of 3)"], ["a-reviewer reviewed it (commented)"]]);
  assert.deepEqual(run(pr(), pr({ ...green, draft: false })), [[], ["checks passed (3)"]], "ready for review, a pass still wakes it to merge");
});

test("a re-run that ends the same way on the same head doesn't wake twice", () => {
  const green = { checks: "SUCCESS", checkCounts: { pass: 3 } };
  assert.deepEqual(run(pr(), pr(green), pr(), pr(green)), [[], ["checks passed (3)"], [], []]);
});

test("reviews: each new one by someone else wakes once; none from the author ever reaches here", () => {
  const r1 = { by: "coderabbitai", at: "2026-12-27T10:00:00Z", state: "COMMENTED" };
  const r2 = { by: "a-reviewer", at: "2026-12-27T11:00:00Z", state: "CHANGES_REQUESTED" };
  assert.deepEqual(run(pr(), pr({ lastReview: r1 }), pr({ lastReview: r1 }), pr({ lastReview: r2 })), [[], ["coderabbitai reviewed it (commented)"], [], ["a-reviewer reviewed it (changes requested)"]]);
  // The feed's newest review leaves out the PR's author: the worker answering its own threads is no review.
  const node = (reviews) => ({ author: { login: "me" }, reviews: { nodes: reviews } });
  assert.equal(wake.lastReview(node([{ author: { login: "me" }, submittedAt: "2026-12-27T12:00:00Z", state: "COMMENTED" }])), null);
  assert.deepEqual(wake.lastReview(node([{ author: { login: "coderabbitai" }, submittedAt: "2026-12-27T10:00:00Z", state: "COMMENTED" }, { author: { login: "me" }, submittedAt: "2026-12-27T12:00:00Z", state: "COMMENTED" }])), r1);
  assert.equal(wake.lastReview(node([{ author: null, submittedAt: "2026-12-27T12:00:00Z" }])), null, "a deleted account's review is skipped");
});

test("checks and a review landing together are one wake, one message", () => {
  const r1 = { by: "coderabbitai", at: "2026-12-27T10:00:00Z", state: "COMMENTED" };
  const [, news] = run(pr(), pr({ checks: "SUCCESS", checkCounts: { pass: 3 }, lastReview: r1 }));
  assert.deepEqual(news, ["checks passed (3)", "coderabbitai reviewed it (commented)"]);
  assert.equal(wake.text([{ pr: pr(), news }], { merge: true }), "[harness] PR #3: checks passed (3); coderabbitai reviewed it (commented). Carry on toward your definition of done in this turn (fix, answer, merge, the next step you named); end it only when nothing is left or you wait on someone.");
  assert.doesNotMatch(wake.text([{ pr: pr(), news }]), /merge/, "merging is named only for a worker that merges its own PR");
  // Relay on, green checks on a ready report are the orchestrator's merge.
  assert.equal(wake.ready("t-1", "Fix it", [{ pr: pr(), news: ["checks passed (3)"] }]), '[harness] CHECKS · task t-1 · "Fix it"\nPR #3: checks passed (3), and its report is ready: merge it (`merge t-1`) unless the report leaves something open.');
  // A worker with several PRs gets one message for all of them.
  assert.match(wake.text([{ pr: pr(), news: ["checks passed (3)"] }, { pr: pr({ number: 1 }), news: ["checks failed (1 of 2)"] }]), /^\[harness\] PR #3: checks passed \(3\); PR #1: checks failed \(1 of 2\)\. Carry on/);
});
