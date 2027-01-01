/**
 * Worktrees, cleanup, archive, restart and branch names.
 * End to end on test/rig.js: a real server, a scratch repo, the stub agent.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const PORT = 28600 + Math.floor(Math.random() * 198);
const { tmp, DATA, REPO, URL_, ENV, git, startServer, stopServer, api, cli, cliAs, waitFor, meta, statusIs, idle, spawnTask, stubLines, up } = require("./rig")(PORT);

test("workspaces: a worktree from any branch, or the main checkout, which cleanup leaves alone", async () => {
  git(["branch", "feature"]);
  git(["commit", "-q", "--allow-empty", "-m", "feature work"], REPO);
  git(["branch", "-f", "feature", "HEAD"]);
  git(["reset", "-q", "--hard", "HEAD~1"]);
  const proj = (await api("GET", "/api/projects")).projects.find((p) => p.path === REPO);
  const info = await api("GET", `/api/git?project=${proj.id}`);
  assert.equal(info.default, "main");
  assert.ok(info.branches.some((b) => b.name === "feature" && !b.remote));
  assert.ok(info.worktrees.some((w) => w.main && w.path === REPO));

  const t = await spawnTask("from feature", "stub:report=ready-for-review", { base: "feature" });
  assert.equal(git(["log", "-1", "--format=%s"], t.worktree), "feature work");
  assert.equal(meta(t.taskId).base, "feature");
  assert.equal((await api("POST", "/api/tasks", { repo: REPO, title: "x", brief: "x", base: "nope", start: false })).ok, false);

  const l = await spawnTask("in place", "stub:report=ready-for-review", { workspace: "local" });
  assert.equal(l.worktree, REPO);
  assert.equal(meta(l.taskId).adopted, "local");
  await waitFor(statusIs(l.taskId, "ready-for-review"), 15000, "report");
  await waitFor(idle(l.taskId), 10000, "idle");
  const c = await api("POST", `/api/tasks/${l.taskId}/cleanup`, {});
  assert.equal(c.ok, true, c.error);
  assert.ok(fs.existsSync(path.join(REPO, "README.md")), "the main checkout stays");
  git(["branch", "-D", "feature"]);
});

test("New task's start answers before its worktree is made; one that can't be made leaves the chat failed, running nothing", async () => {
  const t = await spawnTask("quick start", "stub:report=ready-for-review", { wait: false });
  assert.equal(t.state, "setting-up");
  assert.equal(t.branch, "");
  const first = (await api("GET", "/api/runs")).runs.find((r) => r.runId === t.taskId);
  assert.ok(first, "the chat is there at once");
  if (first.setup === "pending") assert.equal(first.status, "progress");
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "report");
  const m = meta(t.taskId);
  assert.ok(m.worktree && m.worktree !== REPO && fs.existsSync(m.worktree), m.worktree);
  const run = (await api("GET", `/api/runs/${t.taskId}`)).run;
  assert.equal(run.setup, undefined);
  assert.equal(run.opts.workdir, m.worktree);
  assert.ok(run.messages.some((x) => x.phase === "setup" && x.text === "Setting up its worktree"));
  // Claude reaches bin/bridge and the data folder, never the checkout holding every worktree.
  const argv = stubLines(t.taskId).find((l) => l.argv).argv;
  const added = argv.flatMap((a, i) => (argv[i - 1] === "--add-dir" ? [a] : []));
  assert.deepEqual(added, [path.join(__dirname, "..", "bin"), DATA]);

  // A named branch that's taken is refused before any chat is made.
  const taken = await api("POST", "/api/tasks", { repo: REPO, title: "taken", brief: "x", branch: m.branch, wait: false });
  assert.equal(taken.ok, false);
  assert.match(taken.error, /already exists/);

  const bad = await spawnTask("no such base", "stub:report=ready-for-review", { base: "nope", wait: false });
  assert.equal(bad.state, "setting-up");
  const failed = await waitFor(async () => {
    const r = (await api("GET", `/api/runs/${bad.taskId}`)).run;
    return r.setup === "failed" && r;
  }, 15000, "setup failed");
  assert.ok(failed.messages.some((x) => x.phase === "setup" && /no branch called nope/.test(x.text)));
  assert.equal((await api("GET", "/api/runs")).runs.find((r) => r.runId === bad.taskId).status, "needs", "a failed setup waits on you");
  const f = await api("POST", `/api/runs/${bad.taskId}/followup`, { text: "go on", mode: "queue" });
  assert.equal(f.ok, false);
  assert.match(f.error, /couldn't be set up/);
  assert.ok(!stubLines(bad.taskId).some((l) => l.argv), "no agent ran");
});

test("no cap: every task starts at once", async () => {
  const a = await spawnTask("cap a", "stub:wait=1\nstub:report=ready-for-review");
  const b = await spawnTask("cap b", "stub:wait=1\nstub:report=ready-for-review");
  const c = await spawnTask("cap c", "stub:report=ready-for-review");
  assert.deepEqual([a.state, b.state, c.state], ["started", "started", "started"]);
  await waitFor(statusIs(c.taskId, "ready-for-review"), 20000, "third task ran");
});

test("a stale running chat with no process behind it stops when asked", async () => {
  const t = await spawnTask("ghost", "stub:report=ready-for-review");
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000);
  await waitFor(idle(t.taskId), 5000, "idle");
  const file = path.join(DATA, "runs", `${t.taskId}.json`);
  const run = JSON.parse(fs.readFileSync(file, "utf8"));
  run.action = "running";
  run.messages.filter((m) => m.role === "assistant").pop().state = "running";
  fs.writeFileSync(file, JSON.stringify(run));
  assert.equal((await api("POST", `/api/runs/${t.taskId}/stop`)).ok, true);
  const after = (await api("GET", `/api/runs/${t.taskId}`)).run;
  assert.equal(after.action, "pending");
  assert.equal(after.messages.filter((m) => m.role === "assistant").pop().state, "stopped");
});

test("only a loopback Host gets an answer, GETs included", async () => {
  const http = require("http");
  const status = (host) => new Promise((resolve, reject) => http.get({ host: "127.0.0.1", port: PORT, path: "/api/runs", headers: { Host: host } }, (r) => resolve(r.statusCode)).on("error", reject));
  assert.equal(await status(`evil.example:${PORT}`), 403);
  assert.equal(await status(`127.0.0.1:${PORT}`), 200);
  // Another localhost port (a dev server in a browser tab) is another origin, reads included.
  const from = (origin, method = "GET", extra = {}) => fetch(`${URL_}/api/runs`, { method, headers: { Origin: origin, ...extra }, body: method === "POST" ? "{}" : undefined }).then((r) => r.status);
  assert.equal(await from("http://localhost:3000"), 403);
  assert.equal(await from("http://localhost:3000", "POST"), 403);
  assert.equal(await from("null"), 403);
  assert.equal(await from(`http://127.0.0.1:${PORT}`), 200);
  assert.equal((await fetch(`${URL_}/api/runs`, { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  const bad = await fetch(`${URL_}/api/runs/%E0%A4%A`);
  assert.ok(bad.status >= 400 && bad.status < 600, "a malformed id is an error, not a crash");
  assert.equal((await fetch(`${URL_}/api/state`)).status, 200, "still up");
});

test("cleanup refuses unpushed work, removes with --force, keeps the branch", async () => {
  const t = await spawnTask("committer", "stub:report=ready-for-review");
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000);
  await waitFor(idle(t.taskId), 5000);
  fs.writeFileSync(path.join(t.worktree, "new.txt"), "x\n");
  git(["add", "."], t.worktree);
  git(["commit", "-q", "-m", "local only"], t.worktree);

  const refused = cli("cleanup", t.taskId);
  assert.equal(refused.code, 3);
  assert.match(refused.err, /unpushed/);
  assert.ok(fs.existsSync(t.worktree));

  // An orchestrator never forces it, through bin/bridge or the route.
  const orch = (await api("POST", "/api/projects/default/orchestrator", {})).runId;
  assert.match(cliAs({ BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: orch }, "cleanup", t.taskId, "--force").err, /cleanup --force is the app's/);
  assert.equal((await api("POST", `/api/tasks/${t.taskId}/cleanup`, { force: true, by: orch })).status, 409, "force is the app's");
  assert.ok(fs.existsSync(t.worktree), "worktree kept");

  const forced = cli("cleanup", t.taskId, "--force");
  assert.equal(forced.code, 0, forced.err);
  assert.ok(!fs.existsSync(t.worktree));
  assert.equal(git(["rev-parse", "--verify", "--quiet", `refs/heads/${t.branch}`]).length > 0, true, "branch kept");

  // A pushed, clean worktree goes without --force.
  const u = await spawnTask("pusher", "stub:report=ready-for-review");
  await waitFor(statusIs(u.taskId, "ready-for-review"), 15000);
  await waitFor(idle(u.taskId), 5000);
  assert.equal(cli("cleanup", u.taskId).code, 0);

  // Cleaning up takes the task's to-dos and decisions out of the Inbox.
  const inbox = await api("GET", "/api/inbox");
  assert.deepEqual([...inbox.decisions, ...inbox.todos].filter((x) => x.taskId === t.taskId || x.taskId === u.taskId), []);
});

test("cleanup removes only a linked worktree: a meta naming any other folder can't make it stop what runs there", async () => {
  const plain = path.join(tmp, "not-a-worktree");
  fs.mkdirSync(plain, { recursive: true });
  const sleeper = spawn("sleep", ["60"], { cwd: plain, stdio: "ignore" });
  const alive = () => {
    try {
      process.kill(sleeper.pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const writeMeta = (id, m) => {
    const dir = path.join(DATA, "tasks", id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id, ...m }));
  };
  try {
    // A folder that isn't a worktree: the archive dialog doesn't offer it and cleanup refuses, even forced.
    const id = "1790000000.000100";
    writeMeta(id, { kind: "task", repo: REPO, worktree: plain, branch: "test/x", status: "new" });
    assert.equal((await api("GET", `/api/runs/${id}/archive`)).worktree.owned, false);
    const r = await api("POST", `/api/tasks/${id}/cleanup`, { force: true });
    assert.equal(r.status, 409);
    assert.match(r.error, /isn't a git worktree/);
    await new Promise((done) => setTimeout(done, 300));
    assert.ok(alive(), "nothing in the folder was stopped");
    assert.ok(fs.existsSync(plain));
    // A copy of a worktree's .git file doesn't make another folder a worktree: git's registration points back at the real one.
    const wt = path.join(tmp, "wt", "real-worktree");
    git(["worktree", "add", "-q", "-b", "test/real-worktree", wt]);
    const plain2 = path.join(tmp, "copied-git");
    fs.mkdirSync(plain2, { recursive: true });
    fs.copyFileSync(path.join(wt, ".git"), path.join(plain2, ".git"));
    writeMeta("1790000000.000300", { kind: "task", repo: REPO, worktree: plain2, branch: "test/y", status: "new" });
    assert.match((await api("POST", `/api/tasks/1790000000.000300/cleanup`, { force: true })).error || "", /isn't a git worktree/);
    await new Promise((done) => setTimeout(done, 300));
    assert.ok(alive(), "nothing in the folder was stopped");
    // A linked worktree recorded in meta is the archive's and cleanup's target.
    const pid = "1790000000.000200";
    writeMeta(pid, { kind: "task", repo: REPO, worktree: wt, branch: "test/real-worktree", status: "new" });
    assert.equal((await api("GET", `/api/runs/${pid}/archive`)).worktree.owned, true);
    const c = await api("POST", `/api/tasks/${pid}/cleanup`, {});
    assert.equal(c.ok, true, c.error);
    assert.ok(!fs.existsSync(wt));
  } finally {
    sleeper.kill(); // the exact PID this test started
  }
});

test("a worktree another task holds isn't cleaned up through a chat whose meta names it", async () => {
  const w = await spawnTask("holder", "stub:wait=20");
  await waitFor(async () => (await api("GET", "/api/state")).jobs.running.includes(w.taskId), 10000, "worker running");
  const s = "1790000000.000400";
  const dir = path.join(DATA, "tasks", s);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id: s, kind: "task", repo: REPO, worktree: w.worktree, branch: "test/claim", status: "new" }));
  assert.equal((await api("GET", `/api/runs/${s}/archive`)).worktree.owned, false);
  const r = await api("POST", `/api/tasks/${s}/cleanup`, { force: true });
  assert.equal(r.status, 409);
  assert.match(r.error, new RegExp(`${w.taskId} is working in`));
  assert.ok(fs.existsSync(w.worktree));
  assert.ok((await api("GET", "/api/state")).jobs.running.includes(w.taskId), "the worker still runs");
  await api("POST", `/api/runs/${w.taskId}/stop`);
  await waitFor(idle(w.taskId), 10000, "worker idle");
});

test("restart: a worker lost mid-turn is reported and resumable; reports written while down are caught up", async () => {
  const lost = await spawnTask("long", "stub:wait=60");
  await waitFor(async () => (await api("GET", "/api/state")).jobs.running.includes(lost.taskId), 5000);
  const quiet = await spawnTask("offline report", "stub:noreport\nstub:edit");
  await waitFor(statusIs(quiet.taskId, "idle-without-report"), 15000);

  await stopServer();
  fs.writeFileSync(path.join(DATA, "tasks", quiet.taskId, "report.md"), "---\nstatus: blocked\n---\n## TL;DR\nWritten while the dashboard was down.\n");
  await startServer();

  await waitFor(statusIs(lost.taskId, "worker-gone"), 5000, "lost → gone");
  await waitFor(statusIs(quiet.taskId, "blocked"), 5000, "caught up");
  // Its turn ends stopped, not "Working…" forever.
  const turn = (await api("GET", `/api/runs/${lost.taskId}`)).run.messages.filter((m) => m.role === "assistant").pop();
  assert.equal(turn.state, "stopped");
  assert.equal((await api("GET", "/api/runs")).runs.find((r) => r.runId === lost.taskId).live, false);
  const d = (await api("GET", "/api/inbox")).decisions.find((x) => x.taskId === lost.taskId && x.kind === "resume");
  assert.ok(d, "resume decision");
  assert.equal(cli("relaunch", lost.taskId).code, 0);
  await waitFor(statusIs(lost.taskId, "ready-for-review"), 15000, "resumed → report");
  const argvs = fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").map(JSON.parse).filter((l) => l.argv && l.env.BRIDGE_TASK_ID === lost.taskId).map((l) => l.argv);
  const minted = argvs[0][argvs[0].indexOf("--session-id") + 1];
  const resumed = argvs[argvs.length - 1];
  assert.equal(resumed[resumed.indexOf("--resume") + 1], minted, "the relaunch resumes the interrupted session");
});

test("archiving a chat clears its Inbox items and hides it; unarchiving brings it back", async () => {
  const mine = async (id) => {
    const i = await api("GET", "/api/inbox");
    return [...i.decisions, ...i.todos].filter((x) => x.taskId === id);
  };
  const summary = async (id) => (await api("GET", "/api/runs")).runs.find((r) => r.runId === id);
  const t = await spawnTask("archive me", "stub:report=ready-for-review\nstub:question=Merge it?\nstub:question=And tag it?");
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000);
  await waitFor(idle(t.taskId), 5000);
  await api("POST", `/api/decisions/${(await mine(t.taskId))[0].id}`, { action: "todo" });
  assert.deepEqual((await mine(t.taskId)).map((x) => x.text), ["And tag it?", "Merge it?"], "an open ask and a to-do");

  assert.equal((await api("POST", `/api/runs/${t.taskId}/archive`, {})).archived, true);
  assert.deepEqual(await mine(t.taskId), []);
  assert.equal((await summary(t.taskId)).archived, true, "the chat is kept, marked archived");
  assert.ok(!(await api("GET", "/api/tasks")).tasks.some((x) => x.id === t.taskId), "out of bridge status");
  assert.ok(!(await api("GET", "/api/sessions")).sessions.some((x) => x.id === t.taskId), "out of the roster");
  assert.equal(meta(t.taskId).status, "ready-for-review", "status kept");
  assert.equal(JSON.parse(fs.readFileSync(path.join(DATA, "tasks", "todos.json"), "utf8")).find((x) => x.taskId === t.taskId).done, true, "its to-do closed");

  assert.equal((await api("POST", `/api/runs/${t.taskId}/archive`, { archived: false })).archived, false);
  assert.equal((await summary(t.taskId)).archived, false);
  assert.ok((await api("GET", "/api/tasks")).tasks.some((x) => x.id === t.taskId), "back in bridge status");
  assert.equal((await api("POST", "/api/runs/orchestrator/archive", {})).status, 409, "the orchestrator stays");
});

test("automatic branches use prompt words or one ticket anywhere in the brief, ignoring a stale BRANCH_PREFIX", async () => {
  const make = (brief, title) => spawnTask(title, brief, { start: false });
  assert.equal((await make("Fix search results on mobile")).branch, "fix-search-results-on-mobile");
  assert.equal((await make("🛠")).branch, "task");
  assert.equal((await make("Check WEB-701", "Repair export")).branch, "web-701-repair-export");
  const url = "https://linear.app/acme/issue/WEB-702/export-csv";
  assert.equal((await make(`Read this first.\n${"More context. ".repeat(40)}\n${url}`, "Repair export")).branch, "web-702-export-csv");
  assert.equal((await make(`Compare ${url} with WEB-703`, "Compare exports")).branch, "compare-exports");
  assert.equal((await make(`Compare ${url} with ${url.replace("acme", "other")}`, "Compare workspaces")).branch, "compare-workspaces");
});

test("a late Linear link renames only a private automatic branch, keeping the checkout in place", async () => {
  const make = (name, opts) => spawnTask(name, "x", { start: false, ...opts });
  const attach = async (t, n, expected = t.branch) => {
    const linear = `https://linear.app/acme/issue/WEB-${n}/fix-export`;
    const out = await api("POST", `/api/runs/${t.taskId}/links`, { linear });
    assert.equal(out.links.linear, linear);
    assert.equal(meta(t.taskId).branch, expected);
    assert.equal(meta(t.taskId).worktree, t.worktree);
    assert.equal(git(["branch", "--show-current"], t.worktree), expected);
  };
  const own = await make("Private checkout");
  await attach(own, 705, "web-705-fix-export");
  await attach(own, 706, "web-705-fix-export");
  await attach(await make("Explicit name", { branch: "chosen" }), 707);
  const titled = await make("Investigate exports");
  await api("POST", `/api/runs/${titled.taskId}/title`, { title: "WEB-714 Export dialog" });
  assert.equal(git(["branch", "--show-current"], titled.worktree), "web-714-export-dialog");
  const published = await make("Already pushed");
  git(["push", "origin", "HEAD"], published.worktree);
  git(["branch", "-dr", `origin/${published.branch}`]);
  await attach(published, 708);
  const linked = await make("Linked PR");
  await api("POST", `/api/runs/${linked.taskId}/links`, { linear: "https://linear.app/acme/issue/WEB-712", prs: ["https://github.com/o/r/pull/7"] });
  assert.equal(git(["branch", "--show-current"], linked.worktree), linked.branch);
  const shared = await make("Shared checkout");
  await make("Borrow it", { workspace: shared.worktree });
  await attach(shared, 709);
  const collision = await make("Collision");
  git(["branch", "web-713-fix-export"]);
  await attach(collision, 713);
  const changed = await make("Switched checkout");
  git(["switch", "-c", "elsewhere"], changed.worktree);
  await api("POST", `/api/runs/${changed.taskId}/links`, { linear: "https://linear.app/acme/issue/WEB-710" });
  assert.equal(git(["branch", "--show-current"], changed.worktree), "elsewhere");
  assert.equal(meta(changed.taskId).branch, changed.branch);
});

test("a Linear link attached mid-turn waits for the worker to finish", async () => {
  const t = await spawnTask("In flight", "stub:wait=1\nstub:report=ready-for-review");
  const linear = "https://linear.app/acme/issue/WEB-711/new-export";
  await api("POST", `/api/runs/${t.taskId}/links`, { linear });
  assert.equal(meta(t.taskId).branch, t.branch);
  await waitFor(() => meta(t.taskId).branch === "web-711-new-export", 10000, "branch rename after turn");
  assert.equal(git(["branch", "--show-current"], t.worktree), "web-711-new-export");
});

test("worktrees live at worktrees/<project>/<branch minus user/>; a taken name moves on to -2", async () => {
  const WT = (await api("GET", "/api/projects")).projects.find((p) => p.path === REPO).worktrees;
  assert.equal(WT, path.join(path.dirname(DATA), "worktrees", path.basename(WT)), "in the folder holding the data folder");
  const named = await spawnTask("named", "x", { branch: "alex/foo", start: false });
  assert.equal(named.worktree, path.join(WT, "foo"));
  assert.equal(named.branch, "alex/foo");
  assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"], named.worktree), "alex/foo");

  // A named branch must be free; only its folder moves on when one is in the way.
  assert.equal((await api("POST", "/api/tasks", { repo: REPO, title: "x", brief: "x", branch: "alex/foo", start: false })).ok, false);
  const other = await spawnTask("other user", "x", { branch: "someone/foo", start: false });
  assert.equal(other.worktree, path.join(WT, "foo-2"));

  // Bridge's own names: `<slug>`, no random suffix; a repeat title takes -2 for both.
  git(["branch", "repairs/sidebar"]);
  assert.equal((await spawnTask("Repairs", "x", { start: false })).branch, "repairs-2");
  git(["push", "origin", "HEAD:refs/heads/remote-only"]);
  assert.equal((await spawnTask("Remote only", "x", { start: false })).branch, "remote-only-2");
  const a = await spawnTask("Same Title", "x", { start: false });
  const b = await spawnTask("Same Title", "x", { start: false });
  assert.deepEqual([a.branch, a.worktree], ["same-title", path.join(WT, "same-title")]);
  assert.deepEqual([b.branch, b.worktree], ["same-title-2", path.join(WT, "same-title-2")]);
});

test("archive can delete the worktree Bridge made: refuses on unpushed work unless forced, keeps the chat and branch", async () => {
  const summary = async (id) => (await api("GET", "/api/runs")).runs.find((r) => r.runId === id);
  const clean = await spawnTask("archive and delete", "x", { start: false });
  const pre = await api("GET", `/api/runs/${clean.taskId}/archive`);
  assert.equal(pre.worktree.owned, true);
  assert.equal(pre.worktree.path, clean.worktree);
  const out = await api("POST", `/api/runs/${clean.taskId}/archive`, { deleteWorktree: true });
  assert.equal(out.ok, true, out.error);
  assert.equal(out.worktree.removed, true);
  assert.ok(!fs.existsSync(clean.worktree), "worktree deleted");
  assert.ok(git(["rev-parse", "--verify", "--quiet", `refs/heads/${clean.branch}`]), "branch kept");
  assert.equal((await summary(clean.taskId)).archived, true, "the chat is kept");
  assert.equal((await api("GET", `/api/runs/${clean.taskId}/archive`)).worktree.owned, false, "nothing left to delete");
  // Unarchiving a chat whose worktree is gone still works and its transcript loads.
  assert.equal((await api("POST", `/api/runs/${clean.taskId}/archive`, { archived: false })).archived, false);
  assert.ok((await api("GET", `/api/runs/${clean.taskId}`)).run.messages.length > 0);

  // Uncommitted and unpushed work: refused, nothing archived or deleted, until forced.
  const dirty = await spawnTask("archive dirty", "x", { start: false });
  fs.writeFileSync(path.join(dirty.worktree, "a.txt"), "a\n");
  git(["add", "."], dirty.worktree);
  git(["commit", "-q", "-m", "local only"], dirty.worktree);
  fs.writeFileSync(path.join(dirty.worktree, "b.txt"), "b\n");
  const st = (await api("GET", `/api/runs/${dirty.taskId}/archive`)).worktree;
  assert.deepEqual([st.owned, st.dirty, st.dirtyFiles, st.unpushed], [true, true, 1, 1]);
  const refused = await api("POST", `/api/runs/${dirty.taskId}/archive`, { deleteWorktree: true });
  assert.equal(refused.status, 409);
  assert.equal(refused.refused, true);
  assert.ok(fs.existsSync(dirty.worktree), "worktree kept");
  assert.ok(!(await summary(dirty.taskId)).archived, "not archived either");
  const forced = await api("POST", `/api/runs/${dirty.taskId}/archive`, { deleteWorktree: true, force: true });
  assert.equal(forced.ok, true, forced.error);
  assert.ok(!fs.existsSync(dirty.worktree));
  assert.equal((await summary(dirty.taskId)).archived, true);

  // A checkout Bridge didn't make (the main checkout) is never offered or deleted.
  const local = await spawnTask("archive local", "x", { workspace: "local", start: false });
  const lst = (await api("GET", `/api/runs/${local.taskId}/archive`)).worktree;
  assert.equal(lst.owned, false);
  assert.match(lst.reason, /main checkout/);
  assert.equal((await api("POST", `/api/runs/${local.taskId}/archive`, { deleteWorktree: true })).archived, true);
  assert.ok(fs.existsSync(path.join(REPO, "README.md")), "the main checkout stays");
});
