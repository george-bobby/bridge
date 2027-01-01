/**
 * Auto-archive of Done chats (harness.autoArchive), in-process on scratch
 * data with a fixture pulls feed: the wait in days from when a chat finished,
 * off, running, pinned, asking, still-open and hand-unarchived chats left
 * alone, workers done with no PR and no worktree left. Its opt-in worktree
 * cleanup (harness.safeCleanup) on a scratch repo with a remote. Archive and
 * delete on a scratch repo: the chat leaves the lists before its worktree
 * goes, and comes back on a failure.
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
/** `f` as if run at `t`: a run saved there was last active then. */
const at = (t, f) => {
  const real = Date.now;
  Date.now = () => t;
  try {
    return f();
  } finally {
    Date.now = real;
  }
};
const LONG_AGO = NOW - 30 * DAY;
const chat = (id, prUrl, extra = {}) => at(LONG_AGO, () => store.saveRun({ ...store.blankRun(id), kind: "task", prUrl, ...extra }));
const merged = (n, ago) => ({ url: `${GH}/${n}`, state: "MERGED", mergedAt: new Date(NOW - ago).toISOString() });
const archived = (id) => !!store.loadRun(id).archivedAt;
const archivedWhy = (id) => tasks.readEvents({ limit: 1e6 }).findLast((e) => e.taskId === id && e.name === "auto-archived").text;
const pulls = { merged: [merged(1, 2 * DAY), merged(2, 3 * 3600_000), merged(3, 5 * DAY)] };

test("defaults to one day with worktrees kept, clamps to 30 days, 0 is off", () => {
  assert.strictEqual(store.readConfig().harness.autoArchiveDays, 1);
  assert.strictEqual(store.readConfig().harness.autoArchiveCleanup, false);
  assert.strictEqual(store.writeConfig({ harness: { autoArchiveDays: 40 } }).harness.autoArchiveDays, 30);
  assert.strictEqual(store.writeConfig({ harness: { autoArchiveDays: -2 } }).harness.autoArchiveDays, 0);
  assert.strictEqual(store.writeConfig({ harness: { autoArchiveDays: "" } }).harness.autoArchiveDays, 0, "blank keeps the value");
});

test("archives chats whose PR merged at least N days ago and quiet since, and only those", async () => {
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
  assert.deepStrictEqual(await harness.autoArchive(NOW), [], "off");

  store.writeConfig({ harness: { autoArchiveDays: 1 } });
  assert.deepStrictEqual(await harness.autoArchive(NOW), ["old"]);
  assert.ok(archived("old"));
  for (const id of ["fresh", "open", "partial", "none", "back"]) assert.ok(!archived(id), `${id} kept`);

  assert.deepStrictEqual(await harness.autoArchive(NOW + DAY), ["fresh"], "a day later the fresh one goes too");
  assert.deepStrictEqual(await harness.autoArchive(NOW + DAY), [], "nothing twice");

  store.writeConfig({ harness: { autoArchiveDays: 3 } });
  chat("busy", `${GH}/3`);
  at(NOW - DAY, () => store.saveRun(store.loadRun("busy")));
  assert.deepStrictEqual(await harness.autoArchive(NOW), [], "merged 5 days ago, but talked to a day ago");
  assert.deepStrictEqual(await harness.autoArchive(NOW + 2 * DAY), ["busy"]);
  chat("two-days", `${GH}/1`);
  assert.deepStrictEqual(await harness.autoArchive(NOW), [], "merged 2 days ago waits for 3");
  status.feed("pulls", { merged: [] });
  chat("unknown", `${GH}/1`);
  assert.deepStrictEqual(await harness.autoArchive(NOW + 30 * DAY), [], "a PR no feed has read: kept");
  store.setArchived("unknown", true);
  status.feed("pulls", pulls);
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
  assert.deepStrictEqual((await harness.autoArchive(NOW)).sort(), ["done", "two-days"]);
  for (const id of ["pinned", "asking", "linked"]) assert.ok(!archived(id), `${id} kept`);
  status.feed("linear", { issues: [] });
});

test("only its own PR merging archives a chat, not one it shows for its Linear issue", async () => {
  store.writeConfig({ harness: { autoArchiveDays: 1 } });
  const issuePr = { ...merged(4, 5 * DAY), issueKey: "WEB-8" };
  status.feed("pulls", { login: "", mine: [], review: [], merged: [issuePr], closed: [] });
  // A worker that asked you something: the issue's PR landing elsewhere makes it Done, not finished.
  tasks.writeMeta("issue-only", { kind: "task", title: "issue-only", status: "needs-input" });
  chat("issue-only", "", { messages: [{ id: "m1", role: "assistant", text: "done", state: "done" }], action: "acted", linearUrl: "https://linear.app/acme/issue/WEB-8" });
  assert.equal(store.runSummary("issue-only").prUrl, `${GH}/4`, "it shows the issue's PR");
  assert.equal(store.runSummary("issue-only").status, "done");
  assert.ok(!store.runSummary("issue-only").finished);
  assert.deepStrictEqual(await harness.autoArchive(NOW), []);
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

test("workers Done with no PR and no worktree left are finished and go; new, imported, forked, working, planned, restored and closed-PR ones stay", async () => {
  store.writeConfig({ harness: { autoArchiveDays: 1, autoArchiveCleanup: true } });
  status.feed("pulls", { merged: [], closed: [{ url: `${GH}/20`, state: "CLOSED" }] });
  const said = [{ id: "m1", role: "assistant", text: "Done", state: "done" }];
  const worker = (id, st, extra = {}, { plan, ...meta } = {}) => {
    tasks.writeMeta(id, { kind: "task", title: id, repo: tmp, worktree: path.join(tmp, `gone-${id}`), branch: id, status: st, ...meta });
    // Its task list (server/plan.js).
    if (plan) require("../server/plan").fold(id, { todos: plan.map((x) => ({ content: x.text, status: x.status })) });
    chat(id, "", { action: "acted", messages: said, ...extra });
  };
  const old = ["report", "follow-up", "errored", "unstarted-turn", "no-meta"];
  chat("no-meta", "", { action: "acted", messages: said }); // a worker chat with no task record: it answered
  worker("report", "ready-for-review");
  worker("follow-up", "pushed-follow-up");
  worker("errored", "ready-for-review", { action: "error" });
  worker("unstarted-turn", "ready-for-review", { action: "pending" });
  worker("new", "new", { action: "pending", messages: [] });
  worker("imported", "imported", { action: "pending" });
  worker("forked", "forked");
  worker("working", "working");
  worker("planned", "ready-for-review", {}, { plan: [{ text: "Ship", status: "pending" }] });
  worker("restored", "ready-for-review");
  store.setArchived("restored", true);
  store.setArchived("restored", false);
  worker("closed-pr", "ready-for-review", { prUrl: `${GH}/20` });
  worker("marked", "needs-input");
  at(LONG_AGO, () => store.setStatus("marked", "done"));
  at(LONG_AGO, () => store.saveRun({ ...store.blankRun("slack-new"), kind: "slack", action: "pending" }));

  for (const id of old) {
    const s = store.runSummary(id);
    assert.ok(s.status === "done" && s.finished && !s.prUrl, `${id} is finished`);
    assert.strictEqual(s.doneAt, LONG_AGO, `${id} finished when it was last active`);
  }
  for (const id of ["new", "imported", "forked", "working", "planned", "closed-pr", "slack-new"]) assert.ok(!store.runSummary(id).finished, `${id} isn't finished`);
  assert.ok(store.runSummary("restored").finished && store.runSummary("restored").restored, "restored: finished, but yours to keep");

  assert.deepStrictEqual((await harness.autoArchive(NOW)).sort(), [...old, "marked"].sort());
  for (const id of [...old, "marked"]) {
    assert.ok(archived(id) && (tasks.readMeta(id) || {}).status !== "cleaned", `${id} archived, nothing cleaned`);
    if (tasks.exists(id)) assert.ok(/Done for 1 day$/.test(archivedWhy(id)), "no worktree to keep or remove");
  }
  for (const id of ["new", "imported", "forked", "working", "planned", "restored", "closed-pr", "slack-new"]) assert.ok(!archived(id), `${id} kept`);
  store.writeConfig({ harness: { autoArchiveCleanup: false } });
});

test("cleanup on auto-archive: only a clean, pushed, unshared worktree with nothing ignored of its own goes, never forced; its branch stays", async () => {
  const origin = path.join(tmp, "origin.git");
  const repo = path.join(tmp, "main");
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" }).toString();
  execFileSync("git", ["init", "-q", "--bare", origin]);
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".env\nnotes/\n");
  fs.writeFileSync(path.join(repo, ".env"), "KEY=1\n");
  git(repo, "add", ".gitignore");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main");
  const make = (id, then = () => {}) => {
    const wt = path.join(tmp, `wt-${id}`);
    git(repo, "worktree", "add", "-q", "-b", id, wt);
    fs.copyFileSync(path.join(repo, ".env"), path.join(wt, ".env")); // what Bridge copies in
    fs.writeFileSync(path.join(wt, `${id}.txt`), id);
    git(wt, "add", ".");
    git(wt, "commit", "-q", "-m", id);
    tasks.writeMeta(id, { kind: "task", title: id, repo, worktree: wt, branch: id, status: "ready-for-review" });
    chat(id, "", { action: "acted", messages: [{ id: "m1", role: "assistant", text: "Done", state: "done" }] });
    then(wt);
    return wt;
  };
  const pushed = (wt) => git(wt, "push", "-q", "origin", "HEAD");
  const kept = {
    unpushed: [make("unpushed"), /commit on no remote/],
    dirty: [make("dirty", (wt) => (pushed(wt), fs.writeFileSync(path.join(wt, "scratch.txt"), "mine"))), /uncommitted/],
    notes: [make("notes", (wt) => (pushed(wt), fs.mkdirSync(path.join(wt, "notes")), fs.writeFileSync(path.join(wt, "notes", "mine.md"), "mine"))), /ignored files only it holds \(notes\/mine.md\)/],
    shared: [make("shared", pushed), /other is working in it/],
  };
  tasks.writeMeta("other", { kind: "task", title: "other", repo, worktree: kept.shared[0], branch: "shared", status: "working", adopted: "worktree" });
  const tidy = make("tidy", pushed);
  store.writeConfig({ harness: { autoArchiveDays: 1, autoArchiveCleanup: true } });

  assert.deepStrictEqual((await harness.autoArchive(NOW)).sort(), ["dirty", "notes", "shared", "tidy", "unpushed"]);
  assert.ok(!fs.existsSync(tidy) && tasks.readMeta("tidy").status === "cleaned", "the tidy one's worktree went");
  assert.match(git(repo, "branch", "--list", "tidy"), /tidy/, "its branch stays");
  for (const [id, [wt, why]] of Object.entries(kept)) {
    assert.ok(archived(id) && fs.existsSync(wt) && fs.existsSync(path.join(wt, ".env")), `${id} archived, worktree kept`);
    assert.match(archivedWhy(id), why);
  }
  assert.ok(fs.existsSync(path.join(kept.notes[0], "notes", "mine.md")));
  store.writeConfig({ harness: { autoArchiveCleanup: false } });
});
