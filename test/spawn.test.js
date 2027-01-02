/**
 * Starting chats: models and windows, stop, late closes, link starts, bin/bridge spawn.
 * End to end on test/rig.js: a real server, a scratch repo, the stub agent.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const PORT = 27500 + Math.floor(Math.random() * 198);
const { ROOT, tmp, DATA, REPO, ENV, git, api, cliAs, waitFor, meta, statusIs, idle, spawnTask, stubLines, argvOf, up, replies, release, collectDeltas } = require("./rig")(PORT);

test("spawn pins a worker to the model named for its agent, every turn on, and refuses one the agent doesn't list", async () => {
  const spawned = (r) => r.out.split(/\s+/)[0];
  // All four started at once, each checked once it has reported.
  const devin = cliAs({ BRIDGE_ROLE: "orchestrator" }, "spawn", "--repo", REPO, "--title", "on swe max", "--brief", "stub:report=ready-for-review", "--agent", "devin", "--agent-model", "swe-2-1-max", "--mode", "full");
  assert.equal(devin.code, 0, devin.err);
  const codex = cliAs({ BRIDGE_ROLE: "orchestrator" }, "spawn", "--repo", REPO, "--title", "on luna", "--brief", "stub:report=ready-for-review", "--agent", "codex", "--agent-model", "gpt-6-luna", "--effort", "max");
  assert.equal(codex.code, 0, codex.err);
  const cursor = cliAs({ BRIDGE_ROLE: "orchestrator" }, "spawn", "--repo", REPO, "--title", "on opus max", "--brief", "stub:report=ready-for-review", "--agent", "cursor", "--agent-model", "claude-opus-5-5-max");
  assert.equal(cursor.code, 0, cursor.err);
  // No --agent: the project's, Claude here, gets the model (it used to go to the other agents' slot).
  const claude = cliAs({ BRIDGE_ROLE: "orchestrator" }, "spawn", "--repo", REPO, "--title", "on opus", "--brief", "stub:report=ready-for-review", "--agent-model", "opus");
  assert.equal(claude.code, 0, claude.err);
  const [dv, cx, cu, cl] = [devin, codex, cursor, claude].map(spawned);

  await waitFor(statusIs(dv, "ready-for-review"), 15000, "report");
  await waitFor(idle(dv), 5000, "idle");
  assert.equal((await api("POST", `/api/runs/${dv}/followup`, { text: "again" })).ok, true);
  await waitFor(() => argvOf(dv).length === 2, 10000, "the next turn");
  await waitFor(idle(dv), 10000, "idle");
  for (const a of argvOf(dv)) assert.equal(a[a.indexOf("--model") + 1], "swe-2-1-max");

  await waitFor(statusIs(cx, "ready-for-review"), 15000, "report");
  const codexStarts = stubLines(cx).filter((l) => l.rpc === "thread/start" || l.rpc === "turn/start");
  assert.deepEqual(codexStarts.map((l) => l.params.model), ["gpt-6-luna", "gpt-6-luna"]);
  assert.equal(codexStarts.find((l) => l.rpc === "turn/start").params.effort, "max", "--effort is pinned from the first turn");

  await waitFor(statusIs(cu, "ready-for-review"), 15000, "report");
  const [cuArgv] = argvOf(cu);
  assert.equal(cuArgv[cuArgv.indexOf("--model") + 1], "claude-opus-5-5-max");

  await waitFor(statusIs(cl, "ready-for-review"), 15000, "report");
  const [clArgv] = argvOf(cl);
  assert.equal(clArgv[clArgv.indexOf("--model") + 1], "opus");
  assert.equal((await api("GET", `/api/runs/${cl}`)).run.opts.model, "opus");

  const before = fs.readdirSync(path.join(DATA, "tasks")).length;
  const wrong = cliAs({ BRIDGE_ROLE: "orchestrator" }, "spawn", "--repo", REPO, "--title", "on a typo", "--brief", "x", "--agent", "devin", "--agent-model", "swe-9");
  assert.equal(wrong.code, 1);
  assert.equal(wrong.err.trim(), 'bridge: Devin has no model "swe-9". Its models: swe-2.1, glm-5.2');
  assert.equal(fs.readdirSync(path.join(DATA, "tasks")).length, before, "nothing made for it");
  const switched = cliAs({ BRIDGE_ROLE: "orchestrator" }, "agent", dv, "codex", "--model", "gpt-9");
  assert.equal(switched.code, 1);
  assert.match(switched.err, /Codex has no model "gpt-9". Its models: gpt-5, gpt-6-luna/);
  assert.equal((await api("GET", `/api/runs/${dv}`)).run.opts.agent, "devin", "a refused switch changes nothing");
  for (const id of [dv, cx, cu, cl]) await api("POST", `/api/runs/${id}/archive`, {});
});

test("a worker on a fixed agent and model gets its effort from the task on every agent; --effort wins", async () => {
  await api("GET", "/api/agents");
  const spawn = (agent, model, ...more) => {
    const r = cliAs({ BRIDGE_ROLE: "orchestrator" }, "spawn", "--repo", REPO, "--title", `effort on ${agent}`, "--brief", "Refactor the architecture.", "--agent", agent, "--agent-model", model, "--no-start", ...more);
    assert.equal(r.code, 0, r.err);
    return r.out.split(/\s+/)[0];
  };
  // A complex task with capacity unknown asks for high: the nearest lighter level where the model stops short of it.
  const picked = [["claude", "opus", "high"], ["codex", "gpt-6-luna", "high"], ["cursor", "claude-opus-5-5-medium", "medium"], ["devin", "swe-2.1", "medium"]];
  for (const [agent, model, effort] of picked) {
    const run = (await api("GET", `/api/runs/${spawn(agent, model)}`)).run;
    assert.equal(run.opts.agent, agent);
    assert.equal(run.opts[agent === "claude" ? "model" : "agentModel"], model, `${agent} keeps its model`);
    assert.equal(run.opts.effort, effort, agent);
    assert.ok(run.messages.some((m) => m.phase === "agent" && m.text.startsWith("Adaptive: ") && m.text.includes(` · ${effort[0].toUpperCase()}${effort.slice(1)}** — Complex task`)), `${agent} says why`);
  }
  const manual = (await api("GET", `/api/runs/${spawn("codex", "gpt-6-luna", "--effort", "low")}`)).run;
  assert.equal(manual.opts.effort, "low", "an explicit --effort is kept");
  assert.ok(!manual.messages.some((m) => m.phase === "agent" && /^Adaptive:/.test(m.text)));
});

test("every chat runs in its model's largest window (Claude's [1m], Codex's long context, Devin's 1M variant) unless it picks the standard one", async () => {
  await api("GET", "/api/agents"); // the catalog, as the app fetches it when it connects
  const big = await spawnTask("claude in 1M", "stub:report=ready-for-review");
  const small = await spawnTask("claude in 200k", "stub:report=ready-for-review", { opts: { window: "standard" } });
  const codex = await spawnTask("codex long", "stub:report=ready-for-review", { opts: { agent: "codex", agentModel: "gpt-5" } });
  const devin = await spawnTask("devin 1M", "stub:report=ready-for-review", { opts: { agent: "devin", agentModel: "glm-5.2", permissionMode: "bypass" } });
  for (const t of [big, small, codex, devin]) await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, t.taskId);
  const flag = (argv, f) => argv[argv.indexOf(f) + 1];
  const [b] = argvOf(big.taskId);
  assert.equal(flag(b, "--model"), "opus[1m]", "Claude Code's 1M window: the model API lists the stub's opus at 1M");
  assert.equal(JSON.parse(flag(b, "--settings")).autoCompactWindow, undefined);
  const [s] = argvOf(small.taskId);
  assert.equal(flag(s, "--model"), "opus");
  assert.equal(JSON.parse(flag(s, "--settings")).autoCompactWindow, 200000, "the standard window compacts before 200k");
  assert.equal((await replies(small.taskId)).at(-1).contextWindow, 200000, "and the meter reads 200k");
  assert.deepEqual(argvOf(codex.taskId)[0].slice(0, 3), ["app-server", "-c", "model_context_window=872000"], "then the guard's hook");
  assert.equal(flag(argvOf(devin.taskId)[0], "--model"), "glm-5-2-1m");
  for (const t of [big, small, codex, devin]) await api("POST", `/api/runs/${t.taskId}/archive`, {});
});

test("the meter's reading arrives mid-turn: each Cursor call's prompt in its listed window, Claude's window from the start", async () => {
  await api("GET", "/api/agents"); // the catalog, as the app fetches it when it connects
  const { deltas, stop } = await collectDeltas();
  try {
    const cu = await spawnTask("cursor calls", "stub:calls=3\nstub:report=ready-for-review", { opts: { agent: "cursor", agentModel: "claude-opus-5-5-medium", permissionMode: "run-everything" } });
    const cl = await spawnTask("claude standard", "stub:wait=30\nstub:report=ready-for-review", { opts: { window: "standard" } });
    await waitFor(async () => ((await replies(cl.taskId)).at(-1) || {}).state === "running", 10000, "Claude's turn to start");
    assert.equal((await replies(cl.taskId)).at(-1).contextWindow, 200000, "Claude's window before its result says it");
    release(cl.taskId);
    for (const t of [cu, cl]) await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, t.taskId);
    await waitFor(idle(cu.taskId), 5000, "idle");
    const m = (await replies(cu.taskId)).at(-1);
    assert.equal(m.usage.context, 50010, "the last call's prompt");
    assert.equal(m.usage.cacheRead, 120000, "the turn's sum is still what it cost");
    assert.equal(m.contextWindow, 1000000, "Cursor's list calls it Claude Opus 5.5 1M, its stream Claude Opus 5.5");
    assert.equal(m.session, (await api("GET", `/api/runs/${cu.taskId}`)).run.agentSessions.cursor, "the session it ran in");
    const live = deltas.filter((d) => d.runId === cu.taskId && d.msgId === m.id && d.usage && !d.done);
    assert.deepEqual(live.map((d) => [d.usage.context, d.contextWindow]), [[30010, 1000000], [40010, 1000000], [50010, 1000000]], "each call as it ends");
    const c = (await replies(cl.taskId)).at(-1);
    assert.equal(c.session, (await api("GET", `/api/runs/${cl.taskId}`)).run.sessionId);
    for (const t of [cu, cl]) await api("POST", `/api/runs/${t.taskId}/archive`, {});
  } finally {
    await stop();
  }
});

test("a stop you ask for ends the turn as stopped, not as an error", async () => {
  const t = await spawnTask("stoppy", "stub:wait=30");
  await waitFor(async () => (await api("GET", "/api/state")).jobs.running.includes(t.taskId), 10000, "running");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/stop`)).ok, true);
  await waitFor(idle(t.taskId), 10000, "idle");
  const m = (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((x) => x.role === "assistant").pop();
  assert.equal(m.state, "stopped");
  assert.equal(m.error, undefined);
});

test("a turn's late close (a tool's orphan held stdout) doesn't end the next turn", async () => {
  const t = await spawnTask("orphan", "stub:orphan=7\nstub:report=ready-for-review");
  await waitFor(idle(t.taskId), 12000, "first turn ended by its exit");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "stub:wait=30" })).ok, true);
  // The orphan's `sleep 7` lets go of the first process's stdout during the second turn.
  const closed = stubLines(t.taskId).find((l) => l.argv).at + 7000;
  await new Promise((r) => setTimeout(r, Math.max(0, closed + 500 - Date.now())));
  assert.ok((await api("GET", "/api/state")).jobs.running.includes(t.taskId), "the second turn is still running after the first one's close");
  release(t.taskId);
  await waitFor(idle(t.taskId), 15000, "second turn ends");
});

test("bridge spawn --repo resolves a relative path from where it's run", async () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, "bin", "bridge"), "spawn", "--repo", ".", "--title", "relative", "--brief", "x", "--no-start"], { env: ENV, cwd: REPO, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(meta(r.stdout.split(/\s/)[0]).repo, REPO);
});

test("a Slack or Linear link start answers before the slow part; one that fails needs you; a thread's chat is never made twice", async () => {
  // A scratch repo whose fetch takes 2s, and one whose worktrees can't be made.
  const slow = path.join(tmp, "slow");
  const broken = path.join(tmp, "broken");
  for (const dir of [slow, broken]) {
    fs.mkdirSync(dir, { recursive: true });
    git(["init", "-q", "-b", "main"], dir);
    git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], dir);
  }
  git(["remote", "add", "origin", "ssh://slow.invalid/x.git"], slow);
  git(["config", "core.sshCommand", "sh -c 'sleep 2; exit 1'"], slow);
  const [ps, brokenProject] = [(await api("POST", "/api/projects", { path: slow })).project.id, (await api("POST", "/api/projects", { path: broken })).project];
  const pb = brokenProject.id;
  fs.mkdirSync(path.dirname(brokenProject.worktrees), { recursive: true });
  fs.writeFileSync(brokenProject.worktrees, "a file where the worktrees go\n");
  const start = async (text, project) => {
    const at = Date.now();
    const r = await api("POST", "/api/runs", { text, project, wait: false });
    assert.equal(r.ok, true, r.error);
    assert.ok(Date.now() - at < 1500, `answered in ${Date.now() - at}ms, before the 2s fetch`);
    return r;
  };
  const run = async (id) => (await api("GET", `/api/runs/${id}`)).run;
  const status = async (id) => (await api("GET", "/api/runs")).runs.find((r) => r.runId === id).status;

  // Linear: the chat is there at once, named from the link; its issue's branch and worktree follow.
  await api("GET", "/api/agents");
  await api("POST", `/api/projects/${ps}`, { agents: { worker: { mode: "adaptive-model", agent: "codex" } } });
  const lin = await start("https://linear.app/acme/issue/WEB-801/slow-export stub:report=ready-for-review", ps);
  assert.equal(lin.kind, "linear");
  assert.equal(lin.branch, "");
  assert.equal((await run(lin.runId)).setup, "pending");
  assert.equal(await status(lin.runId), "progress");
  assert.equal((await api("POST", `/api/runs/${lin.runId}/opts`, { opts: { agent: "devin", agentModel: "glm-5.2", effort: "high" } })).ok, true);
  await waitFor(statusIs(lin.runId, "ready-for-review"), 20000, "the Linear worker's report");
  assert.equal(meta(lin.runId).branch, "web-801-slow-export");
  assert.equal(meta(lin.runId).title, "WEB-801 Slow export");
  assert.ok(fs.existsSync(meta(lin.runId).worktree));
  assert.deepEqual([(await run(lin.runId)).opts.agent, (await run(lin.runId)).opts.agentModel, (await run(lin.runId)).opts.effort], ["devin", "glm-5.2", "high"], "a choice made while setup loads wins over delayed adaptation");
  // Plan picked, relay on: delayed adaptation keeps it, never relay's working mode.
  await api("POST", `/api/projects/${ps}`, { relay: true });
  const planned = await api("POST", "/api/runs", { text: "https://linear.app/acme/issue/WEB-803/plan-first stub:report=ready-for-review", project: ps, wait: false, opts: { permissionMode: "plan" } });
  assert.equal(planned.ok, true, planned.error);
  const opening = await waitFor(async () => stubLines(planned.runId).find((l) => l.rpc === "turn/start"), 20000, "the planned worker's first turn");
  assert.equal((opening.params.collaborationMode || {}).mode, "plan", "its first turn plans");
  await waitFor(async () => stubLines(planned.runId).filter((l) => l.rpc === "turn/start").length >= 2, 20000, "relay approves the plan and it builds");
  await waitFor(idle(planned.runId), 20000, "built");
  await api("POST", `/api/projects/${ps}`, { relay: false });

  // Slack: the thread's chat at once, your words in it; pasting it again while it sets up opens the same chat.
  const thread = "https://acme.slack.com/archives/C0SLOW001/p1798100000000100";
  const first = await start(`${thread} stub:report=ready-for-review`, ps);
  assert.equal(first.kind, "slack");
  assert.equal(first.started, true);
  const again = await start(`${thread} also this`, ps);
  assert.equal(again.runId, first.runId);
  assert.equal(again.started, false);
  assert.equal(again.sent, true);
  assert.ok((await run(first.runId)).messages.some((m) => m.role === "user" && /stub:report/.test(m.text)), "your words are in the chat at once");
  await waitFor(statusIs(first.runId, "ready-for-review"), 20000, "the Slack worker's report");
  await waitFor(async () => (await run(first.runId)).messages.some((m) => m.role === "user" && /also this$/.test(m.text)) && !(await api("GET", "/api/state")).jobs.running.includes(first.runId), 20000, "the queued words ran");
  assert.equal((await api("GET", "/api/runs")).runs.filter((r) => r.permalink === thread || r.runId === first.runId).length, 1, "one chat for the thread");
  // Once it has run, the link opens it again with your words as its next message.
  const later = await start(`${thread} one more`, ps);
  assert.deepEqual([later.runId, later.started, later.sent], [first.runId, false, true]);

  // Failures: the chat stays with the reason and needs you; the thread's link tries it again.
  const failedLinear = await start("https://linear.app/acme/issue/WEB-802/broken", pb);
  const failedThread = "https://acme.slack.com/archives/C0SLOW001/p1798100000000200";
  const failedSlack = await start(failedThread, pb);
  for (const id of [failedLinear.runId, failedSlack.runId]) {
    const r = await waitFor(async () => ((await run(id)).setup === "failed" ? run(id) : null), 10000, `${id} fails`);
    assert.ok(r.messages.some((m) => m.phase === "setup" && /^Couldn't set up its worktree/.test(m.text)), id);
    assert.equal(await status(id), "needs");
    assert.ok(!stubLines(id).some((l) => l.argv), "no agent ran");
  }
  fs.rmSync(brokenProject.worktrees);
  const retry = await start(failedThread, pb);
  assert.deepEqual([retry.runId, retry.started], [failedSlack.runId, true]);
  await waitFor(async () => !(await run(retry.runId)).setup && meta(retry.runId).worktree, 10000, "the retried thread's worktree");
});

test("bridge spawn --brief - reads the brief from stdin, every line of it, and refuses an empty one", async () => {
  const run = (input) => spawnSync(process.execPath, [path.join(ROOT, "bin", "bridge"), "spawn", "--repo", REPO, "--title", "from stdin", "--brief", "-", "--no-start"], { env: ENV, input, encoding: "utf8" });
  const r = run("First line.\n\n- second\n- third\n");
  assert.equal(r.status, 0, r.stderr);
  const id = r.stdout.split(/\s/)[0];
  assert.equal(fs.readFileSync(path.join(DATA, "tasks", id, "brief.md"), "utf8"), "# from stdin\n\nFirst line.\n\n- second\n- third\n");
  for (const input of ["", "  \n\n"]) {
    const e = run(input);
    assert.equal(e.status, 1);
    assert.match(e.stderr, /no brief given/);
  }
});
