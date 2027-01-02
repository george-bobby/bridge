/**
 * CI jobs no runner picked up (server/rerun.js), against a fake gh: re-run
 * when every failed check is one, at most twice per head, never for a real
 * failure; wake.look keeps the re-run count for the head it was for.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-rerun-")));
const GH = path.join(tmp, "gh");
const LOG = path.join(tmp, "gh.log");
const STATE = path.join(tmp, "state.json");
// The fake gh answers from state.json (checks; jobs by id) and logs each call.
fs.writeFileSync(
  GH,
  `#!${process.execPath}
const fs = require("fs");
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify(a) + "\\n");
const s = JSON.parse(fs.readFileSync(${JSON.stringify(STATE)}, "utf8"));
if (a[0] === "pr" && a[1] === "checks") process.stdout.write(JSON.stringify(s.checks));
else if (a[0] === "api" && a[1] === "-X") process.stdout.write("");
else if (a[0] === "api") process.stdout.write(JSON.stringify(s.jobs[a[1].split("/").pop()]));
`,
  { mode: 0o755 },
);
process.env.BRIDGE_GH = GH;
const rerun = require("../server/rerun");
const wake = require("../server/wake");

const URL_ = "https://github.com/acme/web/pull/7";
const link = (job) => `https://github.com/acme/web/actions/runs/55/job/${job}`;
const set = (s) => fs.writeFileSync(STATE, JSON.stringify(s));
const calls = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : []);
const reruns = () => calls().filter((a) => a[1] === "-X").map((a) => a[3]);
const pr = { url: URL_, number: 7, head: "abc", checks: "FAILURE" };

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("every failed check a job with no steps: re-run those jobs; a real failure among them: nothing", async () => {
  set({ checks: [{ name: "app", bucket: "cancel", link: link(1) }, { name: "test", bucket: "pass", link: link(2) }], jobs: { 1: { name: "app", steps: [], conclusion: "cancelled" } } });
  const r = await rerun.retry(pr, undefined, {}, 1000);
  assert.deepEqual([r.n, r.at, r.jobs.map((j) => [j.repo, j.job, j.name])], [1, 1000, [["acme/web", "1", "app"]]]);
  assert.deepEqual(reruns(), ["repos/acme/web/actions/jobs/1/rerun"]);

  fs.rmSync(LOG);
  set({ checks: [{ name: "app", bucket: "cancel", link: link(1) }, { name: "lint", bucket: "fail", link: link(3) }], jobs: { 1: { steps: [], conclusion: "cancelled" }, 3: { steps: [{ name: "Set up job" }], conclusion: "cancelled" } } });
  assert.equal(await rerun.retry(pr, undefined, {}, 1000), null, "a job that ran a step got a runner, cancelled or not");
  set({ checks: [{ name: "vercel", bucket: "fail", link: "https://vercel.com/acme/web/abc" }], jobs: {} });
  assert.equal(await rerun.retry(pr, undefined, {}, 1000), null, "not an Actions job");
  // Refused at once with no step (an environment's protection rules): a re-run is refused the same way.
  set({ checks: [{ name: "test-pr / Visual diff", bucket: "fail", link: link(4) }], jobs: { 4: { steps: [], conclusion: "failure" } } });
  assert.equal(await rerun.retry(pr, undefined, {}, 1000), null, "a job that failed without a step was refused, not starved");
  assert.deepEqual(reruns(), [], "nothing re-run");
});

test("at most twice per head; a re-run starting, or nothing failed now, is pending; another head starts over", async () => {
  set({ checks: [{ name: "app", bucket: "cancel", link: link(1) }], jobs: { 1: { steps: [], conclusion: "cancelled" } } });
  const t = 10 * 60_000;
  assert.deepEqual(await rerun.retry(pr, { reran: { head: "abc", n: 1, at: t - 60_000 } }, {}, t), { pending: true }, "within its first minutes");
  assert.equal((await rerun.retry(pr, { reran: { head: "abc", n: 1, at: 0 } }, {}, t)).n, 2);
  assert.equal(await rerun.retry(pr, { reran: { head: "abc", n: 2, at: 0 } }, {}, t), null, "used up for this head");
  assert.equal((await rerun.retry({ ...pr, head: "def" }, { reran: { head: "abc", n: 2, at: 0 } }, {}, t)).n, 1);
  set({ checks: [{ name: "app", bucket: "pending", link: link(1) }], jobs: {} });
  assert.deepEqual(await rerun.retry(pr, undefined, {}, t), { pending: true });
});

test("wake.look keeps the re-run count for its head only", () => {
  const was = { final: "", reviewAt: "", reran: { head: "abc", n: 1, at: 5 } };
  assert.deepEqual(wake.look({ ...pr, checkCounts: {} }, was).seen.reran, { head: "abc", n: 1, at: 5 });
  assert.equal(wake.look({ ...pr, head: "def", checkCounts: {} }, was).seen.reran, undefined);
});
