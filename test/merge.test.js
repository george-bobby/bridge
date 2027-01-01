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
// EXTRA_PATH holds a fake gh; the last test drops gh's real dir from PATH, as launchd does.
const extra = path.join(tmp, "extra");
Object.assign(process.env, { BRIDGE_DATA_DIR: path.join(tmp, "data"), BRIDGE_ENV_FILE: path.join(tmp, "none.env"), BRIDGE_DEMO: "", EXTRA_PATH: extra });

const store = require("../server/store");
const tasks = require("../server/tasks");
const projects = require("../server/projects");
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
let how = "";
// `per` overrides one PR URL's fields; `open` is what `gh pr list` finds open on the branch.
const gh = (over = {}, repoAllows = {}, { per = {}, open = [] } = {}) => async (args) => {
  if (args[1] === "merge") return merged.push(args[2]), (how = args[3]), "";
  if (args[1] === "list") return open.map((url) => ({ url }));
  if (args[0] === "repo") return repoAllows;
  return { state: "OPEN", isDraft: false, mergeable: "MERGEABLE", headRefName: "alex/fix-login", isCrossRepository: false, number: 7, statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }], ...over, ...per[args[2]] };
};
const landed = (...urls) => ({ per: Object.fromEntries(urls.map((u) => [u, { state: "MERGED" }])) });

test("merges only with relay on, for any worker in the project", async () => {
  projects.update("default", { relay: false });
  task("t-relay-off", "https://github.com/acme/web/pull/7");
  await assert.rejects(harness.merge("t-relay-off", { gh: gh() }), /relay is off in this task's project/);
  assert.deepStrictEqual(merged, []);
  projects.update("default", { relay: true });
  task("t-yours", "https://github.com/acme/web/pull/7");
  const told = [];
  const stop = require("../server/bus").listen((e, d) => told.push([e, d]));
  assert.strictEqual((await harness.merge("t-yours", { gh: gh() })).merged, true, "a worker you started is relay's too");
  stop();
  assert.ok(told.some(([e, d]) => e === "feed" && d.name === "pulls"), "the merge has the app read the GitHub feed again");
  merged.length = 0;
});

test("squashes, or rebases, where the repo allows no merge commits", async () => {
  projects.update("default", { relay: true });
  task("t-squash", "https://github.com/acme/web/pull/7");
  await harness.merge("t-squash", { gh: gh({}, { mergeCommitAllowed: false, squashMergeAllowed: true }) });
  assert.strictEqual(how, "--squash");
  task("t-rebase", "https://github.com/acme/web/pull/7");
  await harness.merge("t-rebase", { gh: gh({}, { mergeCommitAllowed: false, squashMergeAllowed: false }) });
  assert.strictEqual(how, "--rebase");
  merged.length = 0;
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
  assert.strictEqual(out.merged, true);
  assert.deepStrictEqual(merged, ["https://github.com/ACME/web/pull/7"]);
});

test("a merge marks the task merged and leaves archiving to auto-archive", async (t) => {
  projects.update("default", { relay: true });
  const url = "https://github.com/acme/web/pull/7";
  task("t-done", url);
  await harness.merge("t-done", { gh: gh() });
  assert.ok(!store.loadRun("t-done").archivedAt, "not archived on merge");
  const meta = tasks.readMeta("t-done");
  assert.strictEqual(meta.status, "merged");
  assert.ok(!meta.archived);

  const status = require("../server/status");
  status.feed("pulls", { merged: [{ url, state: "MERGED", mergedAt: new Date().toISOString() }] });
  t.after(() => status.feed("pulls", {}));
  assert.strictEqual(store.runSummary("t-done").status, "done", "Done once the feed reads the merge");
  store.writeConfig({ harness: { autoArchiveDays: 0 } });
  assert.ok(!(await harness.autoArchive(Date.now() + 30 * 86400_000)).includes("t-done"), "auto-archive off: the merged chat stays");
  store.writeConfig({ harness: { autoArchiveDays: 1 } });
  assert.ok(!(await harness.autoArchive(Date.now() + 3600_000)).includes("t-done"), "not before the day is up");
  assert.ok((await harness.autoArchive(Date.now() + 2 * 86400_000)).includes("t-done"), "archived once Done for a day");
  assert.ok(store.loadRun("t-done").archivedAt);
});

test("merges the first open PR: the report's primary, else the next one, else the newest open on its branch", async () => {
  projects.update("default", { relay: true });
  const [pr7, pr8, pr9] = [7, 8, 9].map((n) => `https://github.com/acme/web/pull/${n}`);
  task("t-pair", `${pr7} ${pr8}`);
  await harness.merge("t-pair", { gh: gh() });
  assert.equal(merged.at(-1), pr7, "both open: the primary");

  task("t-second", `${pr7} ${pr8}`);
  assert.strictEqual((await harness.merge("t-second", { gh: gh({}, {}, landed(pr7)) })).url, pr8);
  assert.equal(merged.at(-1), pr8);

  // The meta still points at the first, merged PR; the report names the second.
  task("t-stale", pr8);
  tasks.writeMeta("t-stale", { prUrl: pr7 });
  assert.strictEqual((await harness.merge("t-stale", { gh: gh({}, {}, landed(pr7)) })).url, pr8);

  // A second PR it never reported, found open on its branch.
  task("t-unreported", pr7);
  assert.strictEqual((await harness.merge("t-unreported", { gh: gh({}, {}, { ...landed(pr7), open: [pr9] }) })).url, pr9);
  assert.deepStrictEqual(tasks.readMeta("t-unreported").prUrls, [pr9], "the chat tracks the PR it merged");

  // Someone else's open PR linked to the chat doesn't stand in for its own.
  task("t-linked", pr7);
  store.setLinks("t-linked", { prs: [pr8] });
  const linked = { per: { [pr7]: { state: "MERGED" }, [pr8]: { headRefName: "someone/else" } }, open: [pr9] };
  assert.strictEqual((await harness.merge("t-linked", { gh: gh({}, {}, linked) })).url, pr9);

  merged.length = 0;
  task("t-none-open", pr7);
  await assert.rejects(harness.merge("t-none-open", { gh: gh({}, {}, landed(pr7)) }), /none of its PRs is open \(https:\/\/github\.com\/acme\/web\/pull\/7 merged\)/);
  assert.deepStrictEqual(merged, []);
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
  execFileSync("git", ["remote", "set-url", "origin", "git@github.com:acme/web.git"], { cwd: repo });
});

test("merges as the task's project's GitHub account, and not at all when gh is signed out of it", async (t) => {
  // test/gh.js holds alex (its active account) and alex-work.
  const fake = path.join(tmp, "gh-accounts");
  fs.writeFileSync(fake, `#!/bin/sh\nexec "${process.execPath}" "${path.join(__dirname, "gh.js")}" "$@"\n`, { mode: 0o755 });
  process.env.BRIDGE_GH = fake;
  t.after(() => {
    delete process.env.BRIDGE_GH;
    projects.update("default", { github: "" });
  });
  projects.update("default", { relay: true, github: { login: "alex-work", host: "github.com", name: "alex-work", email: "42+alex-work@users.noreply.github.com" } });
  const as = [];
  const recorded = (inner) => async (args, o = {}) => (as.push(o.env && o.env.GH_TOKEN), inner(args, o));
  task("t-as-work", "https://github.com/acme/web/pull/7");
  assert.strictEqual((await harness.merge("t-as-work", { gh: recorded(gh()) })).merged, true);
  assert.deepStrictEqual(as, ["tok-work", "tok-work", "tok-work"], "view, repo and merge as alex-work");

  projects.update("default", { github: { login: "ghost", host: "github.com", name: "ghost", email: "" } });
  merged.length = 0;
  task("t-as-ghost", "https://github.com/acme/web/pull/7");
  await assert.rejects(harness.merge("t-as-ghost", { gh: gh() }), /ghost, isn't signed in to gh on github\.com, and Bridge won't use another one/);
  assert.deepStrictEqual(merged, []);
});

test("the real gh is found through EXTRA_PATH when the server's PATH lacks it", async (t) => {
  projects.update("default", { relay: true });
  const log = path.join(tmp, "gh.log");
  const pr = JSON.stringify({ state: "OPEN", isDraft: false, mergeable: "MERGEABLE", headRefName: "alex/fix-login", isCrossRepository: false, number: 7, statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }] });
  fs.mkdirSync(extra, { recursive: true });
  fs.writeFileSync(path.join(extra, "gh"), `#!/bin/sh\necho "$*" >> '${log}'\n[ "$2" = view ] && echo '${pr}'\nexit 0\n`, { mode: 0o755 });
  // PATH: only git (the merge reads the origin), no gh.
  const sys = path.join(tmp, "sys");
  fs.mkdirSync(sys);
  fs.symlinkSync(execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(), path.join(sys, "git"));
  const saved = process.env.PATH;
  process.env.PATH = sys;
  t.after(() => (process.env.PATH = saved));
  task("t-extra-path", "https://github.com/acme/web/pull/7");
  assert.strictEqual((await harness.merge("t-extra-path")).merged, true);
  assert.match(fs.readFileSync(log, "utf8"), /^pr merge https:\/\/github\.com\/acme\/web\/pull\/7 --merge$/m);
});
