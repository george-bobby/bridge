/**
 * Auto-archive of merged chats (harness.autoArchive), in-process on scratch
 * data with a fixture pulls feed: the wait in days, off, running, pinned,
 * asking, still-open and hand-unarchived chats left alone. Archive and delete on a scratch repo:
 * the chat leaves the lists before its worktree goes, and comes back on a failure.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-archive-")));
Object.assign(process.env, { BRIDGE_DATA_DIR: path.join(tmp, "data"), BRIDGE_ENV_FILE: path.join(tmp, "none.env"), BRIDGE_DEMO: "" });

const store = require("../server/store");
const harness = require("../server/harness");
const tasks = require("../server/tasks");
const status = require("../server/status");
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const DAY = 86400_000;
const NOW = Date.parse("2026-11-28T12:00:00Z");
const GH = "https://github.com/acme/web/pull";
const chat = (id, prUrl) => store.saveRun({ ...store.blankRun(id), kind: "task", prUrl });
const merged = (n, ago) => ({ url: `${GH}/${n}`, state: "MERGED", mergedAt: new Date(NOW - ago).toISOString() });
const archived = (id) => !!store.loadRun(id).archivedAt;
const pulls = { merged: [merged(1, 2 * DAY), merged(2, 3 * 3600_000), merged(3, 5 * DAY)] };

test("defaults to one day, clamps to the feed's 14-day window, 0 is off", () => {
  assert.strictEqual(store.readConfig().harness.autoArchiveDays, 1);
  assert.strictEqual(store.writeConfig({ harness: { autoArchiveDays: 40 } }).harness.autoArchiveDays, 14);
  assert.strictEqual(store.writeConfig({ harness: { autoArchiveDays: -2 } }).harness.autoArchiveDays, 0);
  assert.strictEqual(store.writeConfig({ harness: { autoArchiveDays: "" } }).harness.autoArchiveDays, 0, "blank keeps the value");
});

test("archives chats whose PR merged at least N days ago, and only those", async () => {
  status.feed("pulls", pulls);
  chat("old", `${GH}/1/`); // trailing slash: matched like the app does
  chat("fresh", `${GH}/2`);
  chat("open", `${GH}/9`);
  chat("partial", `${GH}/1`);
  store.setLinks("partial", { prs: [`${GH}/9`] });
  chat("none", "");
  chat("back", `${GH}/3`);
  store.setArchived("back", true);
  store.setArchived("back", false); // unarchived by hand: stays

  store.writeConfig({ harness: { autoArchiveDays: 0 } });
  assert.deepStrictEqual(await harness.autoArchive(pulls, NOW), [], "off");

  store.writeConfig({ harness: { autoArchiveDays: 1 } });
  assert.deepStrictEqual(await harness.autoArchive(pulls, NOW), ["old"]);
  assert.ok(archived("old"));
  for (const id of ["fresh", "open", "partial", "none", "back"]) assert.ok(!archived(id), `${id} kept`);

  assert.deepStrictEqual(await harness.autoArchive(pulls, NOW + DAY), ["fresh"], "a day later the fresh one goes too");
  assert.deepStrictEqual(await harness.autoArchive(pulls, NOW + DAY), [], "nothing twice");

  store.writeConfig({ harness: { autoArchiveDays: 3 } });
  chat("two-days", `${GH}/1`);
  assert.deepStrictEqual(await harness.autoArchive(pulls, NOW), [], "merged 2 days ago waits for 3");
  assert.deepStrictEqual(await harness.autoArchive({}, NOW), [], "no feed, nothing");
});

test("only a Done chat goes: never a pinned one, one asking you, or one whose Linear issue is still open", async () => {
  store.writeConfig({ harness: { autoArchiveDays: 1 } });
  status.feed("linear", { issues: [{ key: "WEB-5", state: "In Review", stateType: "started", prs: [] }] });
  chat("pinned", `${GH}/3`);
  store.setPinned("pinned", true);
  chat("asking", `${GH}/3`);
  store.saveRun({ ...store.loadRun("asking"), pendingAsk: { id: "a1", summary: "Ship it?" } });
  store.saveRun({ ...store.blankRun("linked"), kind: "task", prUrl: `${GH}/3`, linearUrl: "https://linear.app/acme/issue/WEB-5" });
  chat("done", `${GH}/3`);
  // two-days, from the test above, is due at one day too.
  assert.deepStrictEqual((await harness.autoArchive(pulls, NOW)).sort(), ["done", "two-days"]);
  for (const id of ["pinned", "asking", "linked"]) assert.ok(!archived(id), `${id} kept`);
  status.feed("linear", { issues: [] });
});

test("only its own PR merging archives a chat, not one it shows for its Linear issue", async () => {
  store.writeConfig({ harness: { autoArchiveDays: 1 } });
  const issuePr = { ...merged(4, 5 * DAY), issueKey: "WEB-8" };
  status.feed("pulls", { login: "", mine: [], review: [], merged: [issuePr], closed: [] });
  store.saveRun({ ...store.blankRun("issue-only"), kind: "task", messages: [{ id: "m1", role: "assistant", text: "done", state: "done" }], action: "acted", linearUrl: "https://linear.app/acme/issue/WEB-8" });
  assert.equal(store.runSummary("issue-only").prUrl, `${GH}/4`, "it shows the issue's PR");
  assert.equal(store.runSummary("issue-only").status, "done");
  assert.deepStrictEqual(await harness.autoArchive({ merged: [issuePr] }, NOW), []);
  assert.ok(!archived("issue-only"));
  status.feed("pulls", { login: "", mine: [], review: [], merged: [], closed: [] });
});

test("archive and delete: the chat leaves at once, the worktree goes after; a failure brings it back as it was", async () => {
  const repo = path.join(tmp, "repo");
  const git = (...args) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: repo, stdio: "pipe" });
  fs.mkdirSync(repo);
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  const make = (id) => {
    const worktree = path.join(tmp, `wt-${id}`);
    git("worktree", "add", "-q", "-b", id, worktree);
    tasks.writeMeta(id, { kind: "task", title: id, repo, worktree, branch: id, status: "new" });
    chat(id, "");
    tasks.addDecision({ taskId: id, kind: "question", text: `Ship ${id}?` });
    return worktree;
  };
  const open = (id) => tasks.openDecisions().some((d) => d.taskId === id);
  const removing = tasks.removeWorktree;
  test.after(() => (tasks.removeWorktree = removing));

  // No remote, so its commit counts as unpushed: the dialog's tick sends force.
  const wt = make("gone");
  let release;
  const held = new Promise((r) => (release = r));
  tasks.removeWorktree = async (o) => (await held, removing(o));
  const done = harness.archive("gone", true, { deleteWorktree: true, force: true });
  assert.ok(archived("gone"), "out of the lists before anything is checked or deleted");
  assert.ok(fs.existsSync(wt) && open("gone"), "worktree and Inbox untouched so far");
  await assert.rejects(harness.archive("gone", false), /still being deleted/, "no unarchive mid-delete");
  release();
  assert.strictEqual((await done).worktree.removed, true);
  assert.ok(!fs.existsSync(wt) && archived("gone") && !open("gone"));

  // A worktree removal that fails: the chat comes back, its Inbox items open, not marked unarchived by hand.
  make("stuck");
  tasks.removeWorktree = async () => {
    throw new Error("failed to delete 'wt-stuck': Permission denied");
  };
  await assert.rejects(harness.archive("stuck", true, { deleteWorktree: true, force: true }), /Permission denied/);
  assert.ok(!archived("stuck") && open("stuck"));
  assert.ok(!store.loadRun("stuck").unarchivedAt, "auto-archive still applies to it");
  assert.strictEqual(tasks.readMeta("stuck").archived, false);

  // Without force, unpushed work refuses the same way.
  tasks.removeWorktree = removing;
  await assert.rejects(harness.archive("stuck", true, { deleteWorktree: true }), (e) => e.refused);
  assert.ok(!archived("stuck") && open("stuck"));
});
