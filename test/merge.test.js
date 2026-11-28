/**
 * `bridge merge` (harness.merge) merges only the task's own PR. The worker
 * writes the report that names it, so a PR in another repo, from a fork or
 * from another branch is refused, green CI and away mode or not. In-process,
 * on scratch data, with a fake gh.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-merge-")));
Object.assign(process.env, { BRIDGE_DATA_DIR: path.join(tmp, "data"), BRIDGE_ENV_FILE: path.join(tmp, "none.env"), BRIDGE_DEMO: "" });

const store = require("../server/store");
const tasks = require("../server/tasks");
const harness = require("../server/harness");
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const repo = path.join(tmp, "web");
fs.mkdirSync(repo);
execFileSync("git", ["init", "-q", "-b", "alex/fix-login"], { cwd: repo });
execFileSync("git", ["remote", "add", "origin", "git@github.com:acme/web.git"], { cwd: repo });

function task(id, pr) {
  store.saveRun({ ...store.blankRun(id), kind: "task" });
  tasks.writeMeta(id, { kind: "task", repo, worktree: repo, branch: "alex/fix-login", status: "ready-for-review" });
  fs.writeFileSync(tasks.paths(id).report, `---\nstatus: ready-for-review\npr: ${pr}\n---\n\n## TL;DR\nDone.\n`);
}

const merged = [];
const gh = (over = {}) => async (args) => {
  if (args[1] === "merge") return merged.push(args[2]), "";
  return { state: "OPEN", isDraft: false, mergeable: "MERGEABLE", headRefName: "alex/fix-login", isCrossRepository: false, number: 7, statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }], ...over };
};

test("merges the task's own PR, never another one its report names", async () => {
  store.writeConfig({ harness: { mode: "away" } });
  task("t-other-repo", "https://github.com/acme/payments/pull/9");
  await assert.rejects(harness.merge("t-other-repo", { gh: gh() }), /isn't in this task's repo/);
  task("t-fork", "https://github.com/acme/web/pull/8");
  await assert.rejects(harness.merge("t-fork", { gh: gh({ isCrossRepository: true }) }), /isn't from this task's branch/);
  task("t-branch", "https://github.com/acme/web/pull/6");
  await assert.rejects(harness.merge("t-branch", { gh: gh({ headRefName: "someone/else" }) }), /isn't from this task's branch/);
  assert.deepStrictEqual(merged, []);

  task("t-own", "https://github.com/ACME/web/pull/7");
  const out = await harness.merge("t-own", { gh: gh() });
  assert.deepStrictEqual([out.merged, out.archived], [true, true], "away archives the chat it merged");
  assert.deepStrictEqual(merged, ["https://github.com/ACME/web/pull/7"]);
});
