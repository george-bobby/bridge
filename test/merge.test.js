/**
 * `bridge merge` (harness.merge) merges only the task's own PR. The worker
 * writes the report that names it, so a PR in another repo, from a fork or
 * from another branch is refused, green CI and relay or not. In-process, on
 * scratch data, with a fake gh.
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
const projects = require("../server/projects");
const harness = require("../server/harness");
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const repo = path.join(tmp, "web");
fs.mkdirSync(repo);
execFileSync("git", ["init", "-q", "-b", "alex/fix-login"], { cwd: repo });
execFileSync("git", ["remote", "add", "origin", "git@github.com:acme/web.git"], { cwd: repo });

function task(id, pr, by = "orchestrator") {
  store.saveRun({ ...store.blankRun(id), kind: "task" });
  tasks.writeMeta(id, { kind: "task", repo, worktree: repo, branch: "alex/fix-login", status: "ready-for-review", ...(by ? { by } : {}) });
  fs.writeFileSync(tasks.paths(id).report, `---\nstatus: ready-for-review\npr: ${pr}\n---\n\n## TL;DR\nDone.\n`);
}

const merged = [];
const gh = (over = {}) => async (args) => {
  if (args[1] === "merge") return merged.push(args[2]), "";
  return { state: "OPEN", isDraft: false, mergeable: "MERGEABLE", headRefName: "alex/fix-login", isCrossRepository: false, number: 7, statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }], ...over };
};

test("merges only what relay covers: the orchestrator's workers, in a project with relay on", async () => {
  projects.update("default", { relay: false });
  task("t-relay-off", "https://github.com/acme/web/pull/7");
  await assert.rejects(harness.merge("t-relay-off", { gh: gh() }), /relay doesn't cover this task/);
  projects.update("default", { relay: true });
  task("t-yours", "https://github.com/acme/web/pull/7", "");
  await assert.rejects(harness.merge("t-yours", { gh: gh() }), /relay doesn't cover this task/, "a chat you started stays yours");
  assert.deepStrictEqual(merged, []);
});

test("merges the task's own PR, never another one its report names", async () => {
  projects.update("default", { relay: true });
  task("t-other-repo", "https://github.com/acme/payments/pull/9");
  await assert.rejects(harness.merge("t-other-repo", { gh: gh() }), /isn't in this task's repo/);
  task("t-fork", "https://github.com/acme/web/pull/8");
  await assert.rejects(harness.merge("t-fork", { gh: gh({ isCrossRepository: true }) }), /isn't from this task's branch/);
  task("t-branch", "https://github.com/acme/web/pull/6");
  await assert.rejects(harness.merge("t-branch", { gh: gh({ headRefName: "someone/else" }) }), /isn't from this task's branch/);
  assert.deepStrictEqual(merged, []);

  task("t-other-host", "https://ghe.example.com/acme/web/pull/5");
  await assert.rejects(harness.merge("t-other-host", { gh: gh() }), /isn't in this task's repo/, "the same owner/name on another host is another repo");
  assert.deepStrictEqual(merged, []);

  task("t-own", "https://github.com/ACME/web/pull/7");
  const out = await harness.merge("t-own", { gh: gh() });
  assert.deepStrictEqual([out.merged, out.archived], [true, true], "relay archives the chat it merged");
  assert.deepStrictEqual(merged, ["https://github.com/ACME/web/pull/7"]);
});

test("an origin's SSH and HTTPS forms are the same repo", async () => {
  projects.update("default", { relay: true });
  const forms = ["https://github.com/acme/web.git", "https://alex@github.com/acme/web", "ssh://git@github.com/acme/web.git", "ssh://git@ssh.github.com:443/acme/web.git", "git@github.com:acme/web.git"];
  for (const [i, origin] of forms.entries()) {
    execFileSync("git", ["remote", "set-url", "origin", origin], { cwd: repo });
    task(`t-form-${i}`, "https://github.com/acme/web/pull/7");
    assert.strictEqual((await harness.merge(`t-form-${i}`, { gh: gh() })).merged, true, origin);
  }
  execFileSync("git", ["remote", "set-url", "origin", "git@ghe.example.com:acme/web.git"], { cwd: repo });
  task("t-form-ghe", "https://github.com/acme/web/pull/7");
  await assert.rejects(harness.merge("t-form-ghe", { gh: gh() }), /isn't in this task's repo/);
});
