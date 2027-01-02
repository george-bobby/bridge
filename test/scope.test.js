/**
 * An orchestrator's scope over bin/bridge writes, a session posing as the app, plans, memory.
 * End to end on test/rig.js: a real server, a scratch repo, the stub agent.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { execFile, spawnSync } = require("child_process");

const PORT = 25400 + Math.floor(Math.random() * 198);
const { ROOT, tmp, DATA, REPO, ENV, git, api, waitFor, meta, statusIs, idle, relay, spawnTask, stubLines } = require("./rig")(PORT);

test("bridge archive|unarchive|stop|rename: an orchestrator's, within its scope; archive deletes only a safe worktree", async () => {
  const proj = (await api("GET", "/api/projects")).projects.find((p) => p.path === REPO);
  const orchId = (await api("POST", `/api/projects/${proj.id}/orchestrator`, {})).runId;
  const defaultOrch = (await api("POST", "/api/projects/default/orchestrator", {})).runId;
  const other = path.join(tmp, "other-repo");
  fs.mkdirSync(other, { recursive: true });
  git(["init", "-q", "-b", "main"], other);
  const otherProj = (await api("POST", "/api/projects", { path: other })).project;
  const otherOrch = (await api("POST", `/api/projects/${otherProj.id}/orchestrator`, {})).runId;
  const as = (role, id, ...args) => {
    const r = spawnSync(process.execPath, [path.join(ROOT, "bin", "bridge"), ...args], { env: { ...ENV, BRIDGE_ROLE: role, BRIDGE_TASK_ID: id }, encoding: "utf8" });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const summary = async (id) => (await api("GET", "/api/runs")).runs.find((r) => r.runId === id);

  const t = await spawnTask("orchestrated chat", "x", { start: false });
  // A worker can't; another project's orchestrator can't; nor can one act on itself or another orchestrator.
  assert.match(as("task", t.taskId, "archive", t.taskId).err, /orchestrator's/);
  const far = as("orchestrator", otherOrch, "archive", t.taskId);
  assert.notEqual(far.code, 0);
  assert.match(far.err, /outside this orchestrator's/);
  assert.match(as("orchestrator", otherOrch, "stop", t.taskId).err, /outside/);
  assert.match(as("orchestrator", otherOrch, "rename", t.taskId, "nope").err, /outside/);
  assert.match(as("orchestrator", orchId, "archive", orchId).err, /its own chat/);
  assert.match(as("orchestrator", orchId, "archive", defaultOrch).err, /another orchestrator/);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/archive`, { by: t.taskId })).status, 403, "`by` must be an orchestrator");
  assert.ok(!(await summary(t.taskId)).archived);

  // Rename: its project's orchestrator and the default one (every project) both can.
  let r = as("orchestrator", orchId, "rename", t.taskId, "Renamed", "by", "orchestrator");
  assert.equal(r.code, 0, r.err);
  assert.equal((await summary(t.taskId)).task.title, "Renamed by orchestrator");
  assert.equal(as("orchestrator", defaultOrch, "rename", t.taskId, "Renamed again").code, 0);
  assert.equal((await summary(t.taskId)).task.title, "Renamed again");
  // The app renames any chat but an orchestrator: one that isn't a task keeps its name on the run.
  const now = Math.floor(Date.now() / 1000);
  fs.writeFileSync(path.join(DATA, "runs", "thread-chat.json"), JSON.stringify({ runId: "thread-chat", who: "Jordan Lee", text: "Export drops a row", createdAt: now, updatedAt: now, opts: {}, messages: [] }));
  assert.equal((await api("POST", "/api/runs/thread-chat/title", { title: "  CSV   export " })).title, "CSV export");
  assert.equal((await summary("thread-chat")).title, "CSV export");
  assert.equal((await api("GET", "/api/sessions")).sessions.find((x) => x.id === "thread-chat").title, "CSV export", "the roster's name too");
  assert.match((await api("POST", `/api/runs/${orchId}/title`, { title: "Mine" })).error, /project's name/);

  // Archive with --delete-worktree refuses on uncommitted work (no force from an orchestrator).
  fs.writeFileSync(path.join(t.worktree, "wip.txt"), "wip\n");
  r = as("orchestrator", orchId, "archive", t.taskId, "--delete-worktree");
  assert.equal(r.code, 3, r.err);
  assert.match(r.err, /refusing/);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/archive`, { by: orchId, deleteWorktree: true, force: true })).status, 409, "force is the app's");
  assert.ok(fs.existsSync(t.worktree), "worktree kept");
  assert.ok(!(await summary(t.taskId)).archived, "not archived either");
  fs.rmSync(path.join(t.worktree, "wip.txt"));
  r = as("orchestrator", orchId, "archive", t.taskId, "--delete-worktree");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /archived; worktree removed/);
  assert.ok(!fs.existsSync(t.worktree), "worktree removed");
  assert.ok(git(["rev-parse", "--verify", "--quiet", `refs/heads/${t.branch}`]), "branch kept");
  assert.equal((await summary(t.taskId)).archived, true, "the chat is kept, archived");
  r = as("orchestrator", orchId, "unarchive", t.taskId);
  assert.equal(r.code, 0, r.err);
  assert.equal((await summary(t.taskId)).archived, false);

  // Stop ends a running turn.
  const live = await spawnTask("long turn", "stub:wait=20");
  await waitFor(async () => (await api("GET", "/api/state")).jobs.running.includes(live.taskId), 10000, "running");
  r = as("orchestrator", orchId, "stop", live.taskId);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /stopped/);
  await waitFor(idle(live.taskId), 10000, "stopped");
});

test("bridge move: an orchestrator's, within its scope, through every status and the pin, apart", async () => {
  const proj = (await api("GET", "/api/projects")).projects.find((p) => p.path === REPO);
  const orchId = (await api("POST", `/api/projects/${proj.id}/orchestrator`, {})).runId;
  const defaultOrch = (await api("POST", "/api/projects/default/orchestrator", {})).runId;
  const other = path.join(tmp, "move-other");
  fs.mkdirSync(other, { recursive: true });
  git(["init", "-q", "-b", "main"], other);
  const otherProj = (await api("POST", "/api/projects", { path: other })).project;
  const otherOrch = (await api("POST", `/api/projects/${otherProj.id}/orchestrator`, {})).runId;
  const as = (role, id, ...args) => {
    const r = spawnSync(process.execPath, [path.join(ROOT, "bin", "bridge"), ...args], { env: { ...ENV, BRIDGE_ROLE: role, BRIDGE_TASK_ID: id }, encoding: "utf8" });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const card = async (id) => {
    const s = (await api("GET", "/api/runs")).runs.find((r) => r.runId === id);
    return [s.pick, s.pinned];
  };
  const t = await spawnTask("card to move", "x", { start: false });

  // A worker can't; another project's orchestrator gets 403, through bin/bridge or the route; nor another orchestrator's chat.
  assert.match(as("task", t.taskId, "move", t.taskId, "done").err, /orchestrator's/);
  const far = as("orchestrator", otherOrch, "move", t.taskId, "done");
  assert.notEqual(far.code, 0);
  assert.match(far.err, /outside this orchestrator's/);
  assert.match(as("orchestrator", otherOrch, "move", t.taskId, "pinned").err, /outside/);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/status`, { by: otherOrch, status: "done" })).status, 403);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/pin`, { by: otherOrch, pinned: true })).status, 403);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/status`, { by: t.taskId, status: "done" })).status, 403, "`by` must be an orchestrator");
  assert.match(as("orchestrator", orchId, "move", defaultOrch, "done").err, /another orchestrator/);
  assert.deepStrictEqual(await card(t.taskId), ["", false], "nothing moved");
  for (const bad of ["doing", "backlog", "constructor", ""]) assert.match(as("orchestrator", orchId, "move", t.taskId, bad).err, /move <id> needs\|progress\|review/, bad);

  // The pin and the status apart: neither word moves the other; auto hands the status back and keeps the pin.
  const steps = [["pinned", ["", true]], ["done", ["done", true]], ["progress", ["progress", true]], ["review", ["review", true]], ["unpinned", ["review", false]], ["needs", ["needs", false]], ["pinned", ["needs", true]], ["auto", ["", true]], ["unpinned", ["", false]]];
  for (const [column, want] of steps) {
    const r = as("orchestrator", orchId, "move", t.taskId, column);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.trim(), `moved: ${column}`);
    assert.deepStrictEqual(await card(t.taskId), want, column);
  }
  // The default orchestrator sees every project.
  assert.equal(as("orchestrator", defaultOrch, "move", t.taskId, "done").code, 0);
  assert.deepStrictEqual(await card(t.taskId), ["done", false]);
  const s = (await api("GET", "/api/runs")).runs.find((r) => r.runId === t.taskId);
  assert.deepStrictEqual([s.status, s.statusFrom], ["done", "manual"], "what every place shows");
  assert.match((await api("GET", "/api/sessions")).markdown, new RegExp(`\`${t.taskId}\`[^\n]*\\(task · Done · `), "bridge sessions says it in the board's words");
});

test("an orchestrator writes only in its own project: every bin/bridge write refuses another project's chats and repos (403); Default's reaches every project", async () => {
  const proj = (await api("GET", "/api/projects")).projects.find((p) => p.path === REPO);
  const mine = (await api("POST", `/api/projects/${proj.id}/orchestrator`, {})).runId;
  const wide = (await api("POST", "/api/projects/default/orchestrator", {})).runId;
  // Another project, and a repo that is in none (so Default's).
  const other = path.join(tmp, "scope-other");
  const loose = path.join(tmp, "scope-loose");
  for (const dir of [other, loose]) {
    fs.mkdirSync(dir, { recursive: true });
    git(["init", "-q", "-b", "main"], dir);
    git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], dir);
  }
  const otherProj = (await api("POST", "/api/projects", { path: other })).project;
  const far = (await api("POST", `/api/projects/${otherProj.id}/orchestrator`, {})).runId;
  // bin/bridge as an orchestrator, async: a run of synchronous calls lets the API's keep-alive socket go stale.
  const as = (id, project, ...args) =>
    new Promise((resolve) => execFile(process.execPath, [path.join(ROOT, "bin", "bridge"), ...args], { env: { ...ENV, BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: id, BRIDGE_PROJECT: project } }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err })));
  const summary = async (id) => (await api("GET", "/api/runs")).runs.find((r) => r.runId === id);
  const taskCount = async () => (await api("GET", "/api/tasks")).tasks.length;

  const t = await spawnTask("scoped worker", "stub:report=needs-input\nstub:question=Which store?\nstub:you=Rotate the scoped key");
  await waitFor(statusIs(t.taskId, "needs-input"), 15000, "report");
  await waitFor(idle(t.taskId), 10000, "turn over");
  const d = (await api("GET", "/api/inbox")).decisions.find((x) => x.taskId === t.taskId);
  const todoKey = (await api("GET", "/api/inbox")).todos.find((x) => x.taskId === t.taskId).key;
  const thread = "https://acme.slack.com/archives/C0SCOPE01/p1798000000000100";
  const html = path.join(tmp, "scope.html");
  fs.writeFileSync(html, "<!doctype html><title>x</title>\n");

  // Every route bin/bridge writes to (policy.js BRIDGE_WRITES and ORCHESTRATOR_WRITES), on project A's chat or repo.
  const routes = [
    ["/api/tasks", { repo: REPO, title: "far spawn", brief: "x", start: false }],
    ["/api/runs", { text: thread, project: proj.id }],
    [`/api/runs/${t.taskId}/followup`, { text: "from afar", mode: "steer" }],
    [`/api/runs/${t.taskId}/agent`, { agent: "codex" }],
    [`/api/tasks/${t.taskId}/relaunch`, {}],
    [`/api/tasks/${t.taskId}/plan`, { op: "set", args: ["x"] }],
    [`/api/tasks/${t.taskId}/merge`, {}],
    [`/api/tasks/${t.taskId}/lane`, { op: "poll", id: "x" }],
    [`/api/decisions/${d.id}`, { action: "dismiss" }],
    ["/api/todos/done", { key: todoKey }],
    [`/api/runs/${t.taskId}/title`, { title: "far" }],
    [`/api/runs/${t.taskId}/pin`, { pinned: true }],
    [`/api/runs/${t.taskId}/status`, { status: "done" }],
    [`/api/runs/${t.taskId}/stop`, {}],
    [`/api/tasks/${t.taskId}/cleanup`, {}],
    [`/api/runs/${t.taskId}/archive`, { archived: true }],
  ];
  // Routes that act only on the orchestrator's own chat: `by` must be an orchestrator's.
  const own = [
    ["/api/inbox/ask", { question: "far ask" }],
    ["/api/inbox/todo", { text: "far todo" }],
  ];
  // A worker's alone: no orchestrator writes it, in its own project or another's (test/artifacts.test.js, test/messages.test.js).
  const never = [
    [`/api/runs/${t.taskId}/artifact`, { path: html }, /orchestrators don't make artifacts/],
    ["/api/tell", { text: "far tell" }, /bridge tell is a worker's/],
  ];
  process.env.BRIDGE_DATA_DIR = DATA;
  const { BRIDGE_WRITES, ORCHESTRATOR_WRITES } = require("../server/policy");
  for (const re of [...BRIDGE_WRITES, ...ORCHESTRATOR_WRITES]) {
    const verbs = (/\(([\w|]+)\)\$$/.exec(re.source) || [])[1];
    for (const v of verbs ? verbs.split("|") : [""]) assert.ok([...routes, ...own, ...never].some(([p]) => re.test(p) && (!v || p.endsWith(`/${v}`))), `${re} ${v}: a bin/bridge write route this test doesn't scope`);
  }
  for (const [p, body] of own) {
    const r = await api("POST", p, { ...body, by: t.taskId });
    assert.equal(r.status, 403, `${p}: ${r.error}`);
    assert.match(r.error, /only an orchestrator/, p);
  }
  for (const [p, body, why] of never) {
    for (const by of [far, mine, wide]) {
      const r = await api("POST", p, { ...body, by, from: by });
      assert.equal(r.status, 403, `${p}: ${r.error}`);
      assert.match(r.error, why, p);
    }
  }

  const before = await taskCount();
  for (const [p, body] of routes) {
    const r = await api("POST", p, { ...body, by: far });
    assert.equal(r.status, 403, `${p}: ${r.error}`);
    assert.match(r.error, /outside this orchestrator's \(.+\): only that project's orchestrator/, p);
  }
  // Nothing moved: no task or chat made, the worker untouched.
  assert.equal(await taskCount(), before);
  assert.ok(!(await summary("1798000000.000100")), "no chat for the thread");
  const s = await summary(t.taskId);
  assert.deepStrictEqual([s.task.title, s.board || "", !!s.pinned, !!s.archived, s.agent || "claude"], ["scoped worker", "", false, false, "claude"]);
  assert.equal((await api("GET", "/api/inbox")).decisions.find((x) => x.id === d.id).state, "open");
  assert.ok((await api("GET", "/api/inbox")).todos.some((x) => x.key === todoKey), "the to-do still open");
  assert.equal((await api("POST", "/api/todos/done", { key: todoKey, by: t.taskId })).status, 403, "a worker's id is no orchestrator's");
  assert.ok(fs.existsSync(t.worktree));

  // bin/bridge sends the orchestrator's id on every write, so the same holds there.
  for (const args of [["spawn", "--repo", REPO, "--title", "x", "--brief", "x", "--no-start"], ["followup", t.taskId, "hi"], ["agent", t.taskId, "codex"], ["relaunch", t.taskId], ["plan", "--task", t.taskId, "set", "x"], ["decide", d.id, "Redis"], ["defer", d.id, "2099-01-01"], ["dismiss", d.id], ["todo", "--done", todoKey], ["cleanup", t.taskId], ["merge", t.taskId], ["lane", "--task", t.taskId, "--", "true"]]) {
    const r = await as(far, otherProj.id, ...args);
    assert.equal(r.code, 1, `${args[0]}: ${r.out}`);
    assert.match(r.err, /outside this orchestrator's/, args[0]);
  }
  // A repo in no project is Default's: a project's orchestrator can't start a worker there.
  assert.match((await as(mine, proj.id, "spawn", "--repo", loose, "--title", "x", "--brief", "x", "--no-start")).err, /scope-loose is in project default, outside/);
  assert.match((await as(mine, proj.id, "agent", far, "codex")).err, /another orchestrator/);
  assert.equal(await taskCount(), before);

  // Inside its project every route works (a 403 nowhere); without --repo it spawns in its own checkout.
  let r = await as(mine, proj.id, "spawn", "--title", "own repo", "--brief", "x", "--no-start");
  assert.equal(r.code, 0, r.err);
  assert.equal(meta(r.out.split(/\s/)[0]).repo, REPO);
  for (const [p, body] of routes) assert.notEqual((await api("POST", p, { ...body, by: mine })).status, 403, p);
  // What it closed in your Inbox is in Activity, relay off as much as on.
  const closed = (await api("GET", "/api/catchup?since=1h")).events.filter((e) => e.taskId === t.taskId && ["ticked-off", "dismissed"].includes(e.name)).map((e) => e.text);
  assert.deepEqual(closed, ['the orchestrator dismissed "Which store?"', 'the orchestrator ticked off "Rotate the scoped key"']);
  assert.ok(!(await api("GET", "/api/inbox")).todos.some((x) => x.key === todoKey), "ticked off in scope");
  // bin/bridge: its own chat's to-do too (`bridge todo`, then `todo --done` with the key it printed).
  const filed = (await as(mine, proj.id, "todo", "Check the staging deploy")).out.trim().split(": ").pop();
  r = await as(mine, proj.id, "todo", "--done", filed);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim(), `ticked off: ${filed}`);
  assert.equal((await summary("1798000000.000100")).project, proj.id, "the thread's worker is in its project");
  await waitFor(idle("1798000000.000100"), 15000, "slack worker done");
  // A thread already worked in project A stays A's; a new one starts in the caller's own project.
  assert.match((await as(far, otherProj.id, "slack", thread)).err, /outside this orchestrator's/);
  r = await as(far, otherProj.id, "slack", "https://acme.slack.com/archives/C0SCOPE01/p1798000000000200");
  assert.equal(r.code, 0, r.err);
  assert.equal((await summary("1798000000.000200")).project, otherProj.id);
  await waitFor(idle("1798000000.000200"), 15000, "far slack worker done");

  // The default orchestrator reaches every project, and repos in none.
  for (const repo of [other, loose]) {
    r = await as(wide, "default", "spawn", "--repo", repo, "--title", "wide", "--brief", "x", "--no-start");
    assert.equal(r.code, 0, r.err);
  }
  for (const [p, body] of routes) assert.notEqual((await api("POST", p, { ...body, by: wide })).status, 403, p);
  await waitFor(idle(t.taskId), 15000, "worker idle");
});

test("a session can't pass as the app: a Codex worker's writes to app-only routes are refused, and an orchestrator's carry its own id whatever it sends", async (t0) => {
  if (spawnSync("lsof", ["-v"]).error) return t0.skip("lsof isn't installed: server/caller.js can't trace a request to its session here");
  const proj = (await api("GET", "/api/projects")).projects.find((p) => p.path === REPO);
  const orch = (await api("POST", `/api/projects/${proj.id}/orchestrator`, {})).runId;
  const other = path.join(tmp, "caller-other");
  fs.mkdirSync(other, { recursive: true });
  git(["init", "-q", "-b", "main"], other);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], other);
  await api("POST", "/api/projects", { path: other });
  const far = await api("POST", "/api/tasks", { repo: other, title: "far chat", brief: "x", start: false });
  const mine = await spawnTask("caller target", "x", { start: false });
  const title = async (id) => (await api("GET", "/api/runs")).runs.find((r) => r.runId === id).task.title;
  const said = (id) => Object.fromEntries(stubLines(id).filter((l) => l.post).map((l) => [l.post, l.said]));
  const tasksIn = async (repo) => (await api("GET", "/api/tasks")).tasks.filter((x) => x.repo === repo && x.worktree).length;

  // A Codex worker (no guard hook) writes to the app's routes from a tool call, as it could under relay's full access.
  const appOnly = [
    ["/api/config", { harness: { mcpWaitSec: 50 } }],
    [`/api/projects/${proj.id}`, { relay: true }],
    ["/api/inbox/bulk", { action: "approve", ids: [] }],
    ["/api/schedules", { name: "x", prompt: "x", when: { every: "day", at: "09:00" } }],
    ["/api/customize/config/codex", { text: "model = \"x\"\n" }],
    [`/api/runs/${mine.taskId}/share`, { artifact: "a", team: "acme" }],
  ];
  // Open routes that still say who sent them: an orchestrator's ask is yours to answer, and only the app forces a cleanup.
  const ask = (await api("POST", "/api/inbox/ask", { by: orch, question: "Keep the old route?" })).decision;
  const todo = (await api("POST", "/api/inbox/todo", { by: orch, text: "Renew the staging certificate" })).todo;
  const dirty = await spawnTask("caller dirty", "x", { start: false });
  fs.writeFileSync(path.join(dirty.worktree, "wip.txt"), "unsaved\n");
  const attributed = [`stub:post=/api/decisions/${ask.id} {"action":"answer","answer":"yes"}`, `stub:post=/api/tasks/${dirty.taskId}/cleanup {"force":true}`];
  const brief = [...appOnly.map(([p, b]) => `stub:post=${p} ${JSON.stringify(b)}`), ...attributed, `stub:post=/api/runs/${mine.taskId}/title {"title":"from a worker"}`, `stub:post=/api/todos/done ${JSON.stringify({ key: todo.key })}`, `stub:post=/api/tasks/${mine.taskId}/plan {"op":"set","args":["from codex"]}`, `stub:post=/api/tell {"text":"from codex","from":"${mine.taskId}"}`, "stub:report=ready-for-review"].join("\n");
  const w = await spawnTask("codex caller", brief, { opts: { agent: "codex" } });
  await waitFor(statusIs(w.taskId, "ready-for-review"), 30000, "codex worker's report");
  await waitFor(idle(w.taskId), 10000, "codex worker idle");
  const got = said(w.taskId);
  for (const [p] of appOnly) assert.match(got[p] || "", /^403 .*is the app's: a session writes only through bin\/bridge/, p);
  assert.match(got[`/api/runs/${mine.taskId}/title`], /^403 .*is the orchestrator's/);
  assert.match(got["/api/todos/done"], /^403 .*is the orchestrator's/, "a worker ticks off nothing");
  assert.ok((await api("GET", "/api/inbox")).todos.some((x) => x.key === todo.key), "the to-do still open");
  assert.match(got[`/api/decisions/${ask.id}`], /^403 .*Alex's to answer, in the Inbox/);
  assert.match(got[`/api/tasks/${dirty.taskId}/cleanup`], /^409 /, "a worker's force is no force");
  assert.ok(fs.existsSync(dirty.worktree));
  assert.equal((await api("GET", "/api/inbox")).decisions.find((x) => x.id === ask.id).state, "open");
  assert.match(got[`/api/tasks/${mine.taskId}/plan`], /^200 /, "bin/bridge's routes still work");
  // A worker messages its orchestrator as itself, whatever worker it names.
  assert.match(got["/api/tell"], /^200 /);
  const told = fs.readFileSync(path.join(DATA, "tasks", "events.log"), "utf8").trim().split("\n").map(JSON.parse).filter((e) => e.name === "told");
  assert.deepEqual(told.map((e) => [e.taskId, e.text]), [[w.taskId, "from codex"]]);
  // Nothing it asked for happened; the app still can.
  const state = await api("GET", "/api/state");
  assert.equal(state.config.harness.mcpWaitSec, 30);
  assert.equal(state.meta.projects.find((x) => x.id === proj.id).relay, false);
  assert.equal(await title(mine.taskId), "caller target");
  assert.equal((await api("POST", "/api/config", { harness: { mcpWaitSec: 30 } })).ok, true, "the app's own request passes");

  // An orchestrator's tool call is its own whatever `by` it sends, or none: kept to its project.
  await api("POST", `/api/runs/${orch}/followup`, {
    text: [
      `stub:post=/api/runs/${far.taskId}/title {"title":"no by"}`,
      `stub:post=/api/runs/${far.taskId}/followup {"text":"forged","by":"orchestrator"}`,
      `stub:post=/api/tasks {"repo":${JSON.stringify(other)},"title":"x","brief":"x","start":false}`,
      `stub:post=/api/runs/${mine.taskId}/title {"title":"Renamed in a turn"}`,
      `stub:post=/api/tell {"text":"as a worker","from":"${mine.taskId}"}`,
    ].join("\n"),
  });
  await waitFor(async () => Object.keys(said(orch)).length === 5, 15000, "the orchestrator's writes");
  await waitFor(idle(orch), 10000, "orchestrator idle");
  const o = said(orch);
  for (const p of [`/api/runs/${far.taskId}/title`, `/api/runs/${far.taskId}/followup`, "/api/tasks"]) assert.match(o[p], /^403 .*outside this orchestrator's/, p);
  assert.match(o[`/api/runs/${mine.taskId}/title`], /^200 /);
  assert.match(o["/api/tell"], /^403 .*bridge tell is a worker's/, "an orchestrator's call is its own, whatever worker it names");
  assert.equal(await title(far.taskId), "far chat");
  assert.equal(await title(mine.taskId), "Renamed in a turn");
  assert.equal(await tasksIn(other), 1, "only the chat the app made");
  // The app still can: its Move to To-dos files a to-do, ticked off here.
  assert.equal((await api("POST", `/api/decisions/${ask.id}`, { action: "todo" })).ok, true);
  assert.equal((await api("POST", "/api/todos/done", { key: `dismissed:${ask.id}` })).ok, true);
});

test("bridge plan: a worker's task list, set, ticked and shown on its session", async () => {
  const t = await spawnTask("planny", "stub:report=ready-for-review");
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "report");
  const plan = (op, ...args) => api("POST", `/api/tasks/${t.taskId}/plan`, { op, args });
  assert.strictEqual((await plan("set", "Reproduce", "Fix", "Test")).plan.length, 3);
  await plan("start", 1);
  await plan("done", 1);
  await plan("start", 2);
  await plan("add", "Write it up");
  const p = (await plan("skip", 4)).plan;
  assert.deepStrictEqual(p.map((x) => x.status), ["completed", "in_progress", "pending", "cancelled"]);
  assert.strictEqual((await plan("done", 9)).status, 400, "an item that isn't there");
  const summary = (await api("GET", "/api/runs")).runs.find((r) => r.runId === t.taskId);
  assert.deepStrictEqual(summary.plan.map((x) => x.text), ["Reproduce", "Fix", "Test", "Write it up"]);
});

test("Memory › Clean up: one chat in the project's main checkout, opened again while it runs", async () => {
  const dir = path.join(tmp, "notes-repo");
  fs.mkdirSync(dir, { recursive: true });
  git(["init", "-q", "-b", "main"], dir);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], dir);
  // The project's name goes into the brief, so it carries the stub's directive: a turn that runs a while.
  const proj = (await api("POST", "/api/projects", { path: dir, name: "notes stub:wait=3" })).project;
  assert.equal((await api("POST", "/api/memory/cleanup", { project: "nope" })).ok, false);
  assert.deepEqual((await api("GET", "/api/inbox")).memoryRemovals, { deletes: 0, merged: 0 }, "what Approve All's confirmation counts");
  // A double click: either request can reach the server first.
  const both = await Promise.all([api("POST", "/api/memory/cleanup", { project: proj.id }), api("POST", "/api/memory/cleanup", { project: proj.id })]);
  for (const r of both) assert.equal(r.ok, true, r.error);
  const a = both.find((r) => !r.existing);
  assert.ok(a, "one of them starts it");
  assert.deepEqual(both.map((r) => [r.taskId, r.existing]).sort(), [[a.taskId, false], [a.taskId, true]], "a double click starts one");
  const meta = JSON.parse(fs.readFileSync(path.join(DATA, "tasks", a.taskId, "meta.json"), "utf8"));
  assert.deepEqual([meta.memoryCleanup, meta.worktree, meta.adopted, meta.title], [proj.id, dir, "local", "Clean up notes stub:wait=3's memory"]);
  const brief = fs.readFileSync(path.join(DATA, "tasks", a.taskId, "brief.md"), "utf8");
  assert.ok(brief.includes(path.join(DATA, "memory", proj.id, ".proposed")), "it's told where its proposals go");
  assert.equal((await api("GET", "/api/runs")).runs.find((r) => r.runId === a.taskId).project, proj.id, "a chat in that project");
  await waitFor(async () => (await api("GET", "/api/state")).jobs.running.includes(a.taskId), 10000, "running");
  assert.deepEqual(await api("POST", "/api/memory/cleanup", { project: proj.id }), { status: 200, ok: true, taskId: a.taskId, existing: true }, "while it runs, the button opens it");
  // Done is the turn ended and judged: a worker's status stays "working" until
  // the harness has looked for work in its checkout, and cleanMemory counts that as running.
  const done = (id) => async () => (await idle(id)()) && statusIs(id, "idle")();
  await waitFor(done(a.taskId), 15000, "turn over");
  const c = await api("POST", "/api/memory/cleanup", { project: proj.id });
  assert.notEqual(c.taskId, a.taskId, "once it's done, another starts");
  await waitFor(done(c.taskId), 15000, "second turn over");
});

test("resumed orchestrators hear where coding work goes, including after Devin compacts", async () => {
  const dir = path.join(tmp, "routing");
  fs.mkdirSync(dir);
  git(["init", "-q", "-b", "main"], dir);
  const { project } = await api("POST", "/api/projects", { path: dir });
  const { runId } = await api("POST", `/api/projects/${project.id}/orchestrator`);
  const post = async (action, body) => {
    const out = await api("POST", `/api/runs/${runId}/${action}`, body);
    assert.ok(out.ok, out.error);
    await waitFor(idle(runId), 15000, action);
  };
  const prompt = () => stubLines(runId).filter((l) => l.prompt).at(-1).prompt;
  for (const agent of ["devin", "codex", "cursor"]) {
    await post("opts", { opts: { agent } });
    await post("followup", { text: "What's waiting?" });
    assert.match(prompt(), /## Delegate means spawn/);
    if (agent === "devin") {
      await post("compact", {});
      assert.equal(prompt(), "/compact");
    }
    await post("followup", { text: "Go ahead." });
    assert.match(prompt(), /bin\/bridge spawn.*subagents.*followup/);
    assert.doesNotMatch(prompt(), /<instructions>/);
    const { run } = await api("GET", `/api/runs/${runId}`);
    assert.equal(run.messages.filter((m) => m.role === "user").at(-1).text, "Go ahead.");
  }
});
