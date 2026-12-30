/**
 * Nudges (server/nudge.js): a long `sleep` found in a shell call, each kind
 * said once per turn, and the words a heavy session and the orchestrators get.
 */

const test = require("node:test");
const assert = require("node:assert");
const nudge = require("../server/nudge");

const turn = (o = {}) => ({ runId: "r", msgId: "m1", calls: 1, last: { name: "Bash", detail: "sleep 600; gh pr checks 12" }, awaiting: false, idle: false, stopping: false, ...o });

test("sleepFor: the longest sleep in a command, not a word that ends in it", () => {
  assert.equal(nudge.sleepFor("sleep 600 && gh pr checks 1"), 600);
  assert.equal(nudge.sleepFor("until gh run view; do sleep 30; done; sleep 240"), 240);
  assert.equal(nudge.sleepFor("(sleep 5)"), 5);
  assert.equal(nudge.sleepFor("npx deepsleep 900"), 0);
  assert.equal(nudge.sleepFor(""), 0);
});

test("sleeps: a shell call sleeping 2 min or more, told once a turn; a short one, a finished call or another tool never", () => {
  assert.deepEqual(nudge.sleeps([turn()]).map((x) => [x.t.runId, x.seconds]), [["r", 600]]);
  nudge.mark(turn(), "sleep");
  assert.deepEqual(nudge.sleeps([turn()]), [], "once per turn");
  assert.equal(nudge.sleeps([turn({ msgId: "m2" })]).length, 1, "a new turn may be told again");
  nudge.ended("r");
  assert.equal(nudge.sleeps([turn()]).length, 1, "an ended turn forgets");
  assert.deepEqual(nudge.sleeps([turn({ last: { name: "Bash", detail: "sleep 60" } }), turn({ runId: "b", calls: 0 }), turn({ runId: "c", last: { name: "Read", detail: "sleep 600" } }), turn({ runId: "d", awaiting: true })]), []);
});

test("due and mark: one kind said doesn't use up another", () => {
  const t = turn({ runId: "k" });
  nudge.mark(t, "load");
  assert.deepEqual([nudge.due(t, "load"), nudge.due(t, "sleep")], [false, true]);
});

test("words: the heavy session's, the orchestrators' when it starts and when it clears, a sleeper's", () => {
  const v = { load: 35, cores: 14, pressure: "high" };
  assert.equal(nudge.loadText(v, { cores: 6, top: "pytest ×8" }), "[harness] The Mac is overloaded (load 35 on 14 cores, memory pressure high) and your processes use 6 cores (pytest ×8). Run only the tests you changed, with less parallelism (e.g. pytest -n 2, no full release builds), and start nothing else heavy while it lasts.");
  assert.equal(
    nudge.strainedText(v, [{ title: "Export worker", runId: "t-1", cores: 6, top: "pytest ×8" }, { title: "Types", runId: "t-2", cores: 2.5, top: "" }]),
    '[harness] The Mac is overloaded: load 35 on 14 cores, memory pressure high. Heaviest: "Export worker" (t-1: pytest ×8, 6 cores); "Types" (t-2: 2.5 cores). Hold off spawning heavy work (test suites, release builds) until Bridge says it has cleared.',
  );
  assert.equal(nudge.clearedText({ load: 9, cores: 14, pressure: "" }), "[harness] The Mac's load has cleared (load 9 on 14 cores): heavy work can start again.");
  assert.match(nudge.sleepText(true), /Bridge starts your next one when your PR's checks finish/);
  assert.match(nudge.sleepText(false), /say what you're waiting on/);
});
