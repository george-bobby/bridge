/**
 * Checkpoints, retry, fork and resume: server/checkpoint.js on a scratch
 * repo, then end to end against a real server, a scratch repo and the stub
 * agent (test/stub.js). Nothing here touches the real data/ or repos.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { waitFor, client, startServer, stopServer, initRepo } = require("./scratch");

const STUB = path.join(__dirname, "stub.js");
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-rewind-")));
const DATA = path.join(tmp, "data");
const REPO = path.join(tmp, "repo");
const PORT = 29000 + Math.floor(Math.random() * 1000);
const URL_ = `http://127.0.0.1:${PORT}`;

const git = (args, cwd = REPO) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function makeRepo(dir) {
  initRepo(dir);
  fs.writeFileSync(path.join(dir, "README.md"), "scratch\n");
  fs.writeFileSync(path.join(dir, ".gitignore"), "*.log\n");
  git(["add", "."], dir);
  git(["commit", "-q", "-m", "init"], dir);
}

const ENV = {
  ...process.env,
  BRIDGE_DATA_DIR: DATA,
  CLAUDE_BIN: STUB,
  CODEX_BIN: STUB,
  BRIDGE_PORT: String(PORT),
  BRIDGE_ENV_FILE: path.join(tmp, "none.env"),
  SLACK_USER_NAME: "Alex",
  BRANCH_PREFIX: "test",
  BRIDGE_TICK_MS: "300",
  STUB_LOG: path.join(tmp, "stub.log"),
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude-home"),
  BRIDGE_MCP_HOME: path.join(tmp, "home"),
  BRIDGE_URL: URL_,
  BRIDGE_TASK_ID: "",
  GH_TOKEN: "",
};

let server = null;
const api = client(URL_);
const runOf = async (id) => (await api("GET", `/api/runs/${id}`)).run;
const idle = (id) => async () => {
  const run = await runOf(id);
  const last = run && run.messages[run.messages.length - 1];
  return !(await api("GET", "/api/state")).jobs.running.includes(id) && last && last.role === "assistant" && last.state !== "running";
};
const meta = (id) => JSON.parse(fs.readFileSync(path.join(DATA, "tasks", id, "meta.json"), "utf8"));
const stubLines = (id) => fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").map(JSON.parse).filter((l) => l.env && l.env.BRIDGE_TASK_ID === id);
const lastArgv = (id) => stubLines(id).filter((l) => l.argv).pop().argv;
const flag = (argv, f) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined);
const replies = (run) => run.messages.filter((m) => m.role === "assistant");
const lines = (dir) => fs.readFileSync(path.join(dir, "stub-append.txt"), "utf8").trim().split("\n").length;

test.before(async () => {
  makeRepo(REPO);
  fs.mkdirSync(DATA, { recursive: true });
  server = await startServer(ENV);
  await api("POST", "/api/projects", { path: REPO });
});
test.after(async () => {
  await stopServer(server);
  if (!process.env.BRIDGE_TEST_KEEP) for (const d of [tmp, `${tmp}-worktrees`]) fs.rmSync(d, { recursive: true, force: true });
});

test("checkpoint: take, changes, restore, apply and drop leave the checkout's own state alone", async () => {
  const checkpoint = require("../server/checkpoint");
  const dir = path.join(tmp, "unit");
  makeRepo(dir);
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src", "a.txt"), "one\n");
  fs.writeFileSync(path.join(dir, "keep.log"), "ignored\n");
  fs.writeFileSync(path.join(dir, "big.bin"), Buffer.alloc(6 * 1024 * 1024));
  const cp = await checkpoint.take(dir, "t-unit", "m1");
  assert.ok(cp && cp.sha && cp.head, "a checkpoint of a dirty checkout");
  assert.equal(git(["status", "--porcelain"], dir), "?? big.bin\n?? src/", "the index is untouched");
  assert.match(git(["for-each-ref", "refs/bridge/t-unit/"], dir), /refs\/bridge\/t-unit\/m1/);

  fs.writeFileSync(path.join(dir, "src", "a.txt"), "two\n");
  fs.rmSync(path.join(dir, "README.md"));
  fs.mkdirSync(path.join(dir, "new", "deep"), { recursive: true });
  fs.writeFileSync(path.join(dir, "new", "deep", "n.txt"), "n\n");
  fs.writeFileSync(path.join(dir, "more.log"), "ignored too\n");
  fs.writeFileSync(path.join(dir, "big.bin"), "small now\n");
  git(["add", "new"], dir);
  const seen = await checkpoint.changes(dir, cp.sha);
  assert.deepEqual(seen.files.map((f) => `${f.status} ${f.path}`).sort(), ["A new/deep/n.txt", "D README.md", "M src/a.txt"], "a file too big for the checkpoint isn't one it can put back");
  assert.equal(seen.commits, 0);

  assert.equal(await checkpoint.restore(dir, cp.sha), 3);
  assert.equal(fs.readFileSync(path.join(dir, "src", "a.txt"), "utf8"), "one\n");
  assert.ok(fs.existsSync(path.join(dir, "README.md")), "a deleted file comes back");
  assert.ok(!fs.existsSync(path.join(dir, "new")), "an added file goes, with the folders it emptied");
  assert.ok(fs.existsSync(path.join(dir, "keep.log")) && fs.existsSync(path.join(dir, "more.log")), "ignored files are never touched");
  assert.equal(fs.readFileSync(path.join(dir, "big.bin"), "utf8"), "small now\n", "nor removed");
  assert.equal(git(["status", "--porcelain"], dir), "?? big.bin\n?? src/", "nothing left staged");
  assert.deepEqual((await checkpoint.changes(dir, cp.sha)).files, []);

  const other = path.join(tmp, "unit-copy");
  git(["worktree", "add", "-q", "-b", "copy", other, cp.head], dir);
  await checkpoint.apply(other, cp.sha);
  assert.equal(fs.readFileSync(path.join(other, "src", "a.txt"), "utf8"), "one\n", "a fresh checkout takes a checkpoint's files");
  assert.equal(git(["status", "--porcelain"], other), "?? src/");
  fs.rmSync(path.join(dir, "big.bin"));

  // A path is a path: restoring a[1].txt leaves a staged a1.txt staged.
  fs.writeFileSync(path.join(dir, "a[1].txt"), "one\n");
  git(["add", "a[1].txt"], dir);
  git(["commit", "-q", "-m", "brackets"], dir);
  fs.writeFileSync(path.join(dir, "a1.txt"), "staged\n");
  git(["add", "a1.txt"], dir);
  const lit = await checkpoint.take(dir, "t-unit", "m4");
  fs.writeFileSync(path.join(dir, "a[1].txt"), "two\n");
  assert.equal(await checkpoint.restore(dir, lit.sha), 1);
  assert.match(git(["status", "--porcelain"], dir), /^A {2}a1\.txt$/m, "still staged");
  // A file never goes back where a folder now holds files the checkpoint didn't have.
  git(["rm", "-q", "--cached", "a1.txt"], dir);
  fs.rmSync(path.join(dir, "a1.txt"));
  const folder = await checkpoint.take(dir, "t-unit", "m5");
  fs.rmSync(path.join(dir, "README.md"));
  fs.mkdirSync(path.join(dir, "README.md"));
  fs.writeFileSync(path.join(dir, "README.md", "new.txt"), "n\n");
  fs.writeFileSync(path.join(dir, "README.md", "keep.log"), "ignored\n");
  await assert.rejects(checkpoint.restore(dir, folder.sha), /README\.md\/keep\.log/);
  assert.ok(fs.existsSync(path.join(dir, "README.md", "keep.log")) && fs.existsSync(path.join(dir, "README.md", "new.txt")), "and touches nothing");
  fs.rmSync(path.join(dir, "README.md", "keep.log"));
  assert.equal(await checkpoint.restore(dir, folder.sha), 2);
  assert.equal(fs.readFileSync(path.join(dir, "README.md"), "utf8"), "scratch\n", "the folder of added files goes, the file comes back");

  assert.equal(await checkpoint.drop(dir, "t-unit"), 3);
  assert.equal(git(["for-each-ref", "refs/bridge/"], dir), "");
  assert.equal(await checkpoint.take(tmp, "t-unit", "m2"), null, "not a checkout: no checkpoint");
  for (let i = 0; i < 5001; i++) fs.writeFileSync(path.join(dir, "src", `f${i}`), "");
  assert.equal(await checkpoint.take(dir, "t-unit", "m3"), null, "too many untracked files: none rather than part of them");
});

test("retry: a follow-up redone from where it was sent, its files put back first", async () => {
  const t = await api("POST", "/api/tasks", { repo: REPO, title: "retry me", brief: "Append a line.\nstub:append\nstub:report=ready-for-review" });
  assert.equal(t.ok, true, t.error);
  await waitFor(idle(t.taskId), 15000, "first turn");
  const wt = meta(t.taskId).worktree;
  let run = await runOf(t.taskId);
  const first = replies(run)[0];
  assert.ok(first.checkpoint && first.checkpoint.sha, "the turn's checkpoint is on its reply");
  assert.ok(first.uuid && first.session, "and where Claude's session can be cut");

  await api("POST", `/api/runs/${t.taskId}/followup`, { text: "Another line." });
  await waitFor(async () => replies(await runOf(t.taskId)).length === 2 && idle(t.taskId)(), 15000, "second turn");
  assert.equal(lines(wt), 2);
  run = await runOf(t.taskId);
  const ask = run.messages.filter((m) => m.role === "user").pop();

  const preview = await api("GET", `/api/runs/${t.taskId}/rewind?message=${ask.id}`);
  assert.equal(preview.ok, true, preview.error);
  assert.equal(preview.checkpoint, true);
  assert.deepEqual(preview.files.map((f) => `${f.status} ${f.path}`), ["M stub-append.txt"]);
  assert.equal(preview.later, 0);

  const out = await api("POST", `/api/runs/${t.taskId}/retry`, { message: ask.id, revert: true });
  assert.equal(out.ok, true, out.error);
  await waitFor(async () => idle(t.taskId)(), 15000, "retried turn");
  run = await runOf(t.taskId);
  assert.equal(lines(wt), 2, "put back to one line, then the retried turn added its own");
  assert.equal(run.messages.filter((m) => m.role === "user").length, 2, "the retried prompt is sent once more, the old one gone");
  assert.ok(run.messages.some((m) => m.phase === "retry" && /1 file put back/.test(m.text)));
  const argv = lastArgv(t.taskId);
  assert.equal(flag(argv, "--resume"), first.session, "a copy of the session that wrote the reply kept");
  assert.ok(argv.includes("--fork-session"));
  assert.equal(flag(argv, "--resume-session-at"), first.uuid, "cut at that reply");
  assert.equal(flag(argv, "--session-id"), run.sessionId);
  assert.ok(!run.resumeAt, "the copy exists once it answered");

  // The brief retried starts the task over, in a fresh session; no files changed, no checkpoint needed.
  const again = await api("POST", `/api/runs/${t.taskId}/retry`, { message: run.messages[0].id });
  assert.equal(again.ok, true, again.error);
  await waitFor(async () => idle(t.taskId)(), 15000, "restarted task");
  run = await runOf(t.taskId);
  assert.equal(replies(run).length, 1);
  assert.ok(flag(lastArgv(t.taskId), "--session-id") && !lastArgv(t.taskId).includes("--resume"));
  assert.equal(meta(t.taskId).status, "ready-for-review", "an identical replacement report still completes the task");
});

test("retry keeps earlier answers separate and restores only the report that preceded the prompt", async () => {
  const { taskId } = await api("POST", "/api/tasks", { repo: REPO, title: "versions", brief: "stub:noreport" });
  await waitFor(idle(taskId));
  const base = `/api/runs/${taskId}`;
  const report = path.join(DATA, "tasks", taskId, "report.md");
  const first = replies(await runOf(taskId))[0];
  assert.equal(first.versions, undefined);
  const retry = async (message) => {
    const result = await api("POST", `${base}/retry`, { message });
    assert.ok(result.started, result.error);
    await waitFor(idle(taskId));
    return replies(await runOf(taskId)).at(-1);
  };
  fs.writeFileSync(report, "Only in the discarded answer");
  const second = await retry(first.id);
  assert.equal(fs.existsSync(report), false);
  assert.equal(second.versions.length, 1);
  const third = await retry(second.id);
  assert.equal(third.versions.length, 2);
  assert.equal(replies(await runOf(taskId)).length, 1);
  for (const [index, original] of [first, second].entries()) {
    const version = third.versions[index];
    const { reply } = await api("GET", `${base}/version?message=${third.id}&version=${version}`);
    assert.deepEqual(reply.steps, original.steps);
    assert.equal(reply.session, original.session);
    assert.equal((await api("GET", `${base}/version?message=${first.id}&version=${version}`)).status, 404);
  }
  fs.writeFileSync(report, "Before follow-up");
  await api("POST", `${base}/followup`, { text: "One more answer" });
  await waitFor(idle(taskId));
  const followup = replies(await runOf(taskId)).at(-1);
  assert.equal(followup.versions, undefined);
  fs.writeFileSync(report, "After follow-up");
  const replacement = await retry(followup.id);
  assert.equal(replacement.versions.length, 1);
  assert.equal(fs.readFileSync(report, "utf8"), "Before follow-up");
  assert.equal(meta(taskId).reportHash, followup.reportBefore);
  const next = await retry(replacement.id);
  assert.equal(next.versions.length, 2);
  assert.equal((await runOf(taskId)).messages.filter((m) => m.phase === "retry").length, 1);
});

test("fork: a worker carried on in a worktree of its own, from now or from an earlier point", async () => {
  const t = await api("POST", "/api/tasks", { repo: REPO, title: "fork me", brief: "Append a line.\nstub:append\nstub:report=ready-for-review" });
  await waitFor(idle(t.taskId), 15000, "first turn");
  await api("POST", `/api/runs/${t.taskId}/followup`, { text: "Another line." });
  await waitFor(async () => replies(await runOf(t.taskId)).length === 2 && idle(t.taskId)(), 15000, "second turn");
  const src = await runOf(t.taskId);
  const [one, two] = replies(src);

  const f = await api("POST", `/api/runs/${t.taskId}/fork`, {});
  assert.equal(f.ok, true, f.error);
  const twice = await api("POST", `/api/runs/${t.taskId}/fork`, {});
  assert.notEqual(twice.taskId, f.taskId, "two forks in the same second are two chats");
  assert.equal(meta(f.taskId).worktree !== meta(twice.taskId).worktree, true);
  const m = meta(f.taskId);
  assert.equal(m.forkedFrom, t.taskId);
  assert.equal(m.status, "forked");
  assert.notEqual(m.worktree, meta(t.taskId).worktree);
  assert.match(m.branch, /^fork-me-fork/);
  assert.equal(lines(m.worktree), 2, "the files as they are now");
  let fork = await runOf(f.taskId);
  assert.equal(fork.messages.at(-1).phase, "fork");
  assert.ok(!fork.messages.some((x) => x.checkpoint), "checkpoints stay with the original");
  assert.deepEqual(fork.resumeAt && [fork.resumeAt.from, fork.resumeAt.at], [two.session, two.uuid]);

  await api("POST", `/api/runs/${f.taskId}/followup`, { text: "Carry on." });
  await waitFor(idle(f.taskId), 15000, "fork's first turn");
  const argv = lastArgv(f.taskId);
  assert.equal(flag(argv, "--resume-session-at"), two.uuid);
  const prompt = stubLines(f.taskId).filter((l) => l.prompt).pop().prompt;
  assert.match(prompt, new RegExp(`fork of ${t.taskId}`), "told its new worktree and report");
  assert.match(prompt, new RegExp(m.worktree.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  fork = await runOf(f.taskId);
  assert.ok(!fork.resumeAt);
  assert.equal(lines(meta(t.taskId).worktree), 2, "the original is untouched");

  const preview = await api("GET", `/api/runs/${t.taskId}/rewind?message=${one.id}&mode=fork`);
  assert.deepEqual(preview.files.map((x) => x.path), ["stub-append.txt"], "files changed since that point");
  const then = await api("POST", `/api/runs/${t.taskId}/fork`, { message: one.id, files: "then" });
  assert.equal(then.ok, true, then.error);
  assert.equal(lines(meta(then.taskId).worktree), 1, "the files as the next turn found them");
  assert.equal(replies(await runOf(then.taskId)).length, 1);

  const orch = (await api("GET", "/api/projects")).projects.find((p) => p.path === REPO);
  const made = await api("POST", `/api/projects/${orch.id}/orchestrator`, {});
  const refused = await api("POST", `/api/runs/${made.runId}/fork`, {});
  assert.equal(refused.status, 409);
  assert.match(refused.error, /only a worker/);

  const clean = await api("POST", `/api/tasks/${then.taskId}/cleanup`, { force: true });
  assert.equal(clean.ok, true, clean.error);
  assert.equal(git(["for-each-ref", `refs/bridge/${then.taskId}/`]), "", "cleanup drops a chat's checkpoints");
});

test("Codex retries and forks from its own thread: a fork of it through the turn kept, not a briefing", async () => {
  const t = await api("POST", "/api/tasks", { repo: REPO, title: "codex retry", brief: "Say hi.\nstub:report=ready-for-review", opts: { agent: "codex" } });
  assert.equal(t.ok, true, t.error);
  await waitFor(idle(t.taskId), 15000, "first turn");
  await api("POST", `/api/runs/${t.taskId}/followup`, { text: "Once more." });
  await waitFor(async () => replies(await runOf(t.taskId)).length === 2 && idle(t.taskId)(), 15000, "second turn");
  let run = await runOf(t.taskId);
  const [one, two] = replies(run);
  assert.ok(one.session && one.turnId, "a Codex reply says its thread and turn");
  const ask = run.messages.filter((m) => m.role === "user").pop();
  const out = await api("POST", `/api/runs/${t.taskId}/retry`, { message: ask.id });
  assert.equal(out.ok, true, out.error);
  await waitFor(async () => replies(await runOf(t.taskId)).length === 2 && idle(t.taskId)(), 15000, "retried turn");
  const forked = stubLines(t.taskId).filter((l) => l.rpc === "thread/fork");
  assert.equal(forked.length, 1);
  assert.deepEqual([forked[0].params.threadId, forked[0].params.lastTurnId], [one.session, one.turnId], "its thread, through the reply kept");
  run = await runOf(t.taskId);
  assert.ok(!run.resumeAt, "the copy exists once Codex made it");
  assert.equal(run.agentSessions.codex, `${one.session}~${one.turnId}`, "later turns resume the copy");
  const prompt = stubLines(t.taskId).filter((l) => typeof l.prompt === "string").pop().prompt;
  assert.doesNotMatch(prompt, /Earlier in this session/, "no briefing: the thread has it all");
  assert.doesNotMatch(prompt, /<instructions>/, "nor the instructions, which its first turn had");

  // A fork of the chat carries on from the thread as it is now.
  const f = await api("POST", `/api/runs/${t.taskId}/fork`, {});
  assert.equal(f.ok, true, f.error);
  const now = replies(await runOf(t.taskId)).at(-1);
  assert.deepEqual((await runOf(f.taskId)).resumeAt, { agent: "codex", from: now.session, at: now.turnId, note: (await runOf(f.taskId)).resumeAt.note });
  await api("POST", `/api/runs/${f.taskId}/followup`, { text: "Carry on." });
  await waitFor(idle(f.taskId), 15000, "fork's first turn");
  const fp = stubLines(f.taskId).filter((l) => l.rpc === "thread/fork").pop();
  assert.deepEqual([fp.params.threadId, fp.params.lastTurnId], [now.session, now.turnId]);
  assert.match(stubLines(f.taskId).filter((l) => typeof l.prompt === "string").pop().prompt, new RegExp(`fork of ${t.taskId}`));
  assert.ok(two);
});

test("resume: a turn that died partway carries on; nothing rewinds while a turn runs", async () => {
  const t = await api("POST", "/api/tasks", { repo: REPO, title: "crashy", brief: "stub:exit" });
  await waitFor(async () => {
    const run = await runOf(t.taskId);
    return replies(run)[0] && replies(run)[0].state === "error";
  }, 15000, "the crash");
  await waitFor(async () => !(await api("GET", "/api/state")).jobs.running.includes(t.taskId), 5000, "idle");
  const r = await api("POST", `/api/runs/${t.taskId}/resume`, {});
  assert.equal(r.ok, true, r.error);
  await waitFor(async () => stubLines(t.taskId).some((l) => l.prompt && /You were interrupted/.test(l.prompt)), 15000, "the relaunch");

  const w = await api("POST", "/api/tasks", { repo: REPO, title: "busy", brief: "stub:wait=3\nstub:report=ready-for-review" });
  await waitFor(async () => (await api("GET", "/api/state")).jobs.running.includes(w.taskId), 5000, "running");
  const run = await runOf(w.taskId);
  assert.equal((await api("POST", `/api/runs/${w.taskId}/retry`, { message: run.messages[0].id })).status, 409);
  assert.equal((await api("POST", `/api/runs/${w.taskId}/fork`, {})).status, 409);
  await waitFor(idle(w.taskId), 15000, "done");
});
