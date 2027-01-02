/**
 * Projects: a worker's first run, per-project automation, its PR wakes, agents and accounts.
 * End to end on test/rig.js: a real server, a scratch repo, the stub agent.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const PORT = 25000 + Math.floor(Math.random() * 198);
const { tmp, DATA, REPO, ORIGIN, ENV, git, api, waitFor, meta, statusIs, idle, relay, spawnTask, stubLines, eventsOf, worker, messagesOf, ticks, release } = require("./rig")(PORT, { tick: 100 });

test("spawn → worker in its own worktree → report → relayed, main checkout untouched", async (t0) => {
  await relay(true);
  t0.after(() => relay(false));
  const t = await spawnTask("add a function", "Add a function and a test.\nstub:report=ready-for-review");
  assert.equal(t.state, "started");
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "report");

  assert.ok(fs.existsSync(t.worktree), "worktree exists");
  assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"], t.worktree), t.branch);
  assert.equal(git(["status", "--porcelain"]), "", "main checkout untouched");
  assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"]), "main");

  // The worker ran with the guard hook, its contract and its identity.
  const log = fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").map(JSON.parse);
  const mine = log.find((l) => l.env.BRIDGE_TASK_ID === t.taskId);
  assert.ok(mine.argv.includes("--settings"));
  assert.match(mine.argv[mine.argv.indexOf("--settings") + 1], /guard\.js/);
  const sys = fs.readFileSync(mine.argv[mine.argv.indexOf("--append-system-prompt-file") + 1], "utf8");
  assert.match(sys, /report contract/);
  assert.match(sys, new RegExp(t.worktree.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(mine.env.BRIDGE_ROLE, "task");
  assert.equal(mine.env.BRIDGE_GUARD, "1");

  const inbox = await api("GET", "/api/inbox");
  assert.ok(!inbox.todos.some((x) => x.taskId === t.taskId), "no review to-do: the chat shows the PR");

  // Its project's orchestrator got a relay turn about it (Default's is `orchestrator`).
  const project = (await api("GET", "/api/projects")).projects.find((p) => !p.root);
  const orchId = `orchestrator-${project.id}`;
  await waitFor(async () => {
    const o = await api("GET", `/api/runs/${orchId}`);
    return o.run && o.run.messages.some((m) => m.role === "relay" && m.text.includes(t.taskId));
  }, 10000, "relay");
  const o = (await api("GET", `/api/runs/${orchId}`)).run;
  assert.equal(o.kind, "orchestrator");

  // MCP servers per role (Settings › Servers): workers load yours, the orchestrator none.
  const settingsOf = (id) => JSON.parse(((l) => l.argv[l.argv.indexOf("--settings") + 1])(fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").map(JSON.parse).filter((l) => l.argv && l.env.BRIDGE_TASK_ID === id).pop()));
  assert.equal(settingsOf(t.taskId).allowedMcpServers, undefined, "a worker keeps every server");
  await waitFor(async () => fs.readFileSync(ENV.STUB_LOG, "utf8").includes(`"BRIDGE_TASK_ID":"${orchId}"`), 10000, "orchestrator launched");
  const os_ = settingsOf(orchId);
  assert.deepEqual([os_.allowedMcpServers, os_.disableClaudeAiConnectors], [[], true]);
  assert.ok(os_.hooks.PreToolUse[0].hooks[0].command.includes("guard.js"));
});

test("per-project automation: saved per project, rendered for its workers, exported to the guard", async () => {
  const project = (await api("GET", "/api/projects")).projects.find((p) => !p.root);
  assert.deepEqual(project.auto, { merge: false, review: false, resolve: false, rebase: true, decide: false });
  const sysOf = (id) => {
    const line = fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").map(JSON.parse).filter((l) => l.argv && l.env.BRIDGE_TASK_ID === id).pop();
    return { env: line.env, sys: fs.readFileSync(line.argv[line.argv.indexOf("--append-system-prompt-file") + 1], "utf8") };
  };

  const plain = await spawnTask("defaults", "Nothing to automate.\nstub:report=ready-for-review");
  await waitFor(idle(plain.taskId), 15000, "idle");
  assert.doesNotMatch(sysOf(plain.taskId).sys, /This project's automation/, "all defaults: nothing added");
  assert.equal(sysOf(plain.taskId).env.BRIDGE_PROJECT, project.id);

  const saved = await api("POST", `/api/projects/${project.id}`, { auto: { merge: true, resolve: true, rebase: false, bogus: true } });
  assert.deepEqual(saved.project.auto, { merge: true, review: false, resolve: true, rebase: false, decide: false });
  const stored = JSON.parse(fs.readFileSync(path.join(DATA, "projects.json"), "utf8")).find((p) => p.id === project.id);
  assert.deepEqual(stored.auto, { merge: true, resolve: true, rebase: false }, "only what differs from the defaults is stored");

  const t = await spawnTask("automated", "Merge it when green.\nstub:report=ready-for-review");
  await waitFor(idle(t.taskId), 15000, "idle");
  const { sys } = sysOf(t.taskId);
  assert.match(sys, /## This project's automation/);
  assert.match(sys, /gh pr merge <n>` and a method the repo allows/);
  assert.match(sys, /- Resolve:/);
  assert.match(sys, /- Rebase: optional/);
  assert.match(sys, /stay drafts for Alex/);
  assert.match(sys, /- Waiting: never sleep or poll for CI or a review/, "a project that merges or resolves is woken on its PR");
  assert.doesNotMatch(sys, /- Review:|- Small decisions:/, "only the enabled toggles");

  // Default keeps its own settings in data/default.json.
  const def = await api("POST", "/api/projects/default", { auto: { decide: true } });
  assert.equal(def.project.auto.decide, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(DATA, "default.json"), "utf8")).auto, { decide: true });
  await api("POST", "/api/projects/default", { auto: { decide: false } });
  assert.equal((await api("POST", `/api/projects/${project.id}`, { auto: { merge: false, resolve: false, rebase: true } })).project.auto.merge, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(DATA, "projects.json"), "utf8")).find((p) => p.id === project.id).auto, undefined);
});

test("a worker whose project merges is woken once when a PR's checks finish and once per outside review, each of its open PRs on its own; never by its own replies, pending checks or a project that doesn't", async (t0) => {
  const project = (await api("GET", "/api/projects")).projects.find((p) => p.path === REPO);
  await api("POST", `/api/projects/${project.id}`, { auto: { merge: true } });
  t0.after(async () => {
    await api("POST", `/api/projects/${project.id}`, { auto: { merge: false } });
    fs.rmSync(ENV.FAKE_GH_STATE, { force: true });
  });
  const url = "https://github.com/acme/tools/pull/3";
  // Its second PR, linked in the same report: watched on its own.
  const other = "https://github.com/acme/web/pull/1";
  let second = { head: "w1", checks: "PENDING", counts: { pending: 2 } };
  const state = (s) => fs.writeFileSync(ENV.FAKE_GH_STATE, JSON.stringify({ [url]: s, [other]: second }));
  const refresh = () => api("GET", "/api/sources/pulls?refresh=1");
  const wakes = async () => (await messagesOf(t.taskId)).filter((m) => m.role === "harness" && /^\[harness\] PR #\d+:/.test(m.text)).map((m) => m.text.replace(/^\[harness\] /, "").split(". Carry on")[0]);
  const quiet = async () => {
    for (let i = 0; i < 3; i++) {
      await refresh();
      await ticks(3); // three looks at the feed
    }
  };
  const review = (by, at) => ({ by, at, state: "COMMENTED" });

  state({ head: "h1", checks: "PENDING", counts: { pending: 3 } });
  await refresh();
  const t = await spawnTask("wake on checks", `stub:report=ready-for-review\nstub:pr=${url} ${other}`);
  await waitFor(idle(t.taskId), 15000, "the first turn");
  await waitFor(() => meta(t.taskId).prSeen, 10000, "the first look, recorded");
  await quiet();
  assert.deepEqual(await wakes(), [], "pending wakes nothing");
  // The app's background strip hears what's watched: each open PR, its checks, why.
  const watched = async () => (await api("GET", "/api/state")).watches.pr.filter((w) => w.runId === t.taskId);
  const shown = await watched();
  assert.deepEqual(shown.map((w) => [w.number, w.checks]).sort(), [[1, "PENDING"], [3, "PENDING"]]);
  assert.deepEqual(shown[0].auto, ["merge"]);
  const looked = (await api("GET", "/api/state")).watches.lookedAt;
  assert.ok(looked > 0, "when it last looked");
  // GitHub unreadable: the strip keeps what it last saw, says it couldn't read it, and still counts to the next look.
  fs.writeFileSync(ENV.FAKE_GH_STATE, JSON.stringify({ fail: true }));
  await refresh();
  await waitFor(async () => {
    const w = (await api("GET", "/api/state")).watches;
    return /^Couldn't read GitHub/.test(w.error) && w.lookedAt > looked;
  }, 10000, "the failed look shown");
  assert.equal((await watched()).length, 2, "what it last saw stays");
  // A PR you hide meanwhile goes from it, though GitHub still can't be read.
  await api("POST", `/api/runs/${t.taskId}/links`, { hidden: [other] });
  await waitFor(async () => (await watched()).length === 1, 10000, "the hidden PR gone");
  assert.equal((await watched())[0].number, 3);
  await api("POST", `/api/runs/${t.taskId}/links`, { hidden: [] });

  state({ head: "h1", checks: "SUCCESS", counts: { pass: 3 } });
  await refresh();
  await waitFor(async () => (await wakes()).length === 1, 10000, "the checks' wake");
  await waitFor(idle(t.taskId), 15000, "its turn");
  await quiet();
  // Its own replies to its threads are reviews by the PR's author (alex-work): not news.
  state({ head: "h1", checks: "SUCCESS", counts: { pass: 3 }, reviews: [review("alex-work", "2026-12-27T12:00:00Z")] });
  await quiet();
  assert.deepEqual(await wakes(), ["PR #3: checks passed (3)"], "once, not on every look, and never on its own replies");

  state({ head: "h1", checks: "SUCCESS", counts: { pass: 3 }, reviews: [review("alex-work", "2026-12-27T12:00:00Z"), review("coderabbitai", "2026-12-27T12:05:00Z")] });
  await refresh();
  await waitFor(async () => (await wakes()).length === 2, 10000, "the review's wake");
  await waitFor(idle(t.taskId), 15000, "its turn");
  // A new push: pending wakes nothing, finishing red wakes once.
  state({ head: "h2", checks: "PENDING", counts: { pass: 1, pending: 2 }, reviews: [review("coderabbitai", "2026-12-27T12:05:00Z")] });
  await quiet();
  state({ head: "h2", checks: "FAILURE", counts: { pass: 2, fail: 1 }, reviews: [review("coderabbitai", "2026-12-27T12:05:00Z")] });
  await refresh();
  await waitFor(async () => (await wakes()).length === 3, 10000, "the red checks' wake");
  await waitFor(idle(t.taskId), 15000, "its turn");
  // The second PR finishing wakes it once, for that PR alone.
  second = { head: "w1", checks: "SUCCESS", counts: { pass: 2 } };
  state({ head: "h2", checks: "FAILURE", counts: { pass: 2, fail: 1 }, reviews: [review("coderabbitai", "2026-12-27T12:05:00Z")] });
  await refresh();
  await waitFor(async () => (await wakes()).length === 4, 10000, "the second PR's wake");
  await waitFor(idle(t.taskId), 15000, "its turn");
  await quiet();
  const all = ["PR #3: checks passed (3)", "PR #3: coderabbitai reviewed it (commented)", "PR #3: checks failed (1 of 3)", "PR #1: checks passed (2)"];
  assert.deepEqual(await wakes(), all);
  assert.deepEqual(eventsOf(t.taskId).filter((e) => e.name === "pr-wake").map((e) => e.text), all);
  assert.deepEqual(Object.keys(meta(t.taskId).prSeen).sort(), [other, url].sort(), "each PR's own record");

  // A project that doesn't merge, resolve or review isn't watched.
  await api("POST", `/api/projects/${project.id}`, { auto: { merge: false } });
  state({ head: "h3", checks: "SUCCESS", counts: { pass: 3 }, reviews: [review("a-reviewer", "2026-12-27T13:00:00Z")] });
  await quiet();
  assert.equal((await wakes()).length, 4, "no wake without the automation");
  assert.deepEqual(await watched(), [], "nor a watch shown");
});

test("relay on: the worker hears the orchestrator merges, green checks on its ready report go to the orchestrator, red ones wake it without a merge, and a failing check no rule requires waits on the required ones", async (t0) => {
  const project = await relay(true);
  await api("POST", `/api/projects/${project.id}`, { auto: { merge: true } });
  t0.after(async () => {
    await relay(false);
    await api("POST", `/api/projects/${project.id}`, { auto: { merge: false } });
    fs.rmSync(ENV.FAKE_GH_STATE, { force: true });
  });
  // The fake feed lists acme/tools#3; the wake test's worker links it too, and its news stays its own.
  const url = "https://github.com/acme/tools/pull/3";
  const state = (s) => fs.writeFileSync(ENV.FAKE_GH_STATE, JSON.stringify({ [url]: s }));
  const refresh = () => api("GET", "/api/sources/pulls?refresh=1");
  state({ head: "r1", checks: "PENDING", counts: { pending: 3 } });
  await refresh();
  const t = await spawnTask("relay merge owner", `stub:report=ready-for-review\nstub:pr=${url}`);
  await waitFor(idle(t.taskId), 15000, "the first turn");
  await waitFor(() => meta(t.taskId).prSeen, 10000, "the first look, recorded");

  const line = fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").map(JSON.parse).filter((l) => l.argv && l.env.BRIDGE_TASK_ID === t.taskId).pop();
  const sys = fs.readFileSync(line.argv[line.argv.indexOf("--append-system-prompt-file") + 1], "utf8");
  assert.doesNotMatch(sys, /merge it yourself/, "relay's orchestrator merges, not the worker");
  assert.match(sys, /- Relay: your report goes to the orchestrator, which merges your PR once CI is green: never merge it or tell Alex to\./);

  const orchId = `orchestrator-${project.id}`;
  const told = async () => ((await api("GET", `/api/runs/${orchId}`)).run.messages || []).filter((m) => m.role === "relay" && m.text.startsWith(`[harness] CHECKS · task ${t.taskId}`));
  const wakes = async () => (await messagesOf(t.taskId)).filter((m) => m.role === "harness" && /^\[harness\] PR #\d+:/.test(m.text));
  state({ head: "r1", checks: "SUCCESS", counts: { pass: 3 } });
  await refresh();
  await waitFor(async () => (await told()).length === 1, 10000, "the orchestrator told");
  assert.match((await told())[0].text, /\nPR #3: checks passed \(3\), and its report is ready: merge it \(`merge t-/);
  await ticks(3);
  assert.deepEqual(await wakes(), [], "no turn for the worker: nothing is left for it");
  assert.deepEqual(eventsOf(t.taskId).filter((e) => e.name === "pr-ready").map((e) => e.text), ["PR #3: checks passed (3); told the orchestrator"]);

  // A new push finishing red is the worker's to fix, and its wake says nothing of merging.
  state({ head: "r2", checks: "FAILURE", counts: { pass: 2, fail: 1 } });
  await refresh();
  await waitFor(async () => (await wakes()).length === 1, 10000, "the red checks' wake");
  assert.match((await wakes())[0].text, /^\[harness\] PR #3: checks failed \(1 of 3\)\. Carry on toward your definition of done in this turn \(fix, answer, the next step you named\)/);
  await waitFor(idle(t.taskId), 15000, "its turn");
  assert.equal((await told()).length, 1);

  // Only a check branch protection doesn't require failing: no wake; once the required ones pass, they're the news.
  const visual = { name: "test-pr / Visual diff", bucket: "fail" };
  state({ head: "r3", checks: "FAILURE", counts: { pass: 1, fail: 1, pending: 1 }, required: [{ name: "lint", bucket: "pass" }, { name: "test", bucket: "pending" }], optional: [visual] });
  await refresh();
  for (let i = 0; i < 3; i++) {
    await refresh();
    await ticks(3);
  }
  assert.equal((await wakes()).length, 1, "nothing for the worker to fix");
  assert.equal((await told()).length, 1, "nor passed yet");
  state({ head: "r3", checks: "FAILURE", counts: { pass: 2, fail: 1 }, required: [{ name: "lint", bucket: "pass" }, { name: "test", bucket: "pass" }], optional: [visual] });
  await refresh();
  await waitFor(async () => (await told()).length === 2, 10000, "the orchestrator told");
  assert.match((await told())[1].text, /\nPR #3: checks passed \(2 required; 1 not required failed\), and its report is ready: `merge` never merges red CI, so the merge is Alex's: say so\.$/);
  await refresh();
  await ticks(3);
  assert.equal((await told()).length, 2, "said once");
  assert.equal((await wakes()).length, 1);
  // A required one re-run on the same head and failing is the worker's again.
  state({ head: "r3", checks: "FAILURE", counts: { pass: 1, fail: 1, pending: 1 }, required: [{ name: "lint", bucket: "pass" }, { name: "test", bucket: "pending" }], optional: [visual] });
  await refresh();
  await waitFor(() => (meta(t.taskId).prSeen[url].optional || {}).at === "r3:1/1/1", 10000, "the re-run seen pending");
  state({ head: "r3", checks: "FAILURE", counts: { pass: 1, fail: 2 }, required: [{ name: "lint", bucket: "pass" }, { name: "test", bucket: "fail" }], optional: [visual] });
  await refresh();
  await waitFor(async () => (await wakes()).length === 2, 10000, "the same head's required check's wake");
  // The required ones are read live, the counts from the feed as last read: either look may come first.
  assert.match((await wakes())[1].text, /^\[harness\] PR #3: checks failed \([12] of 3\)\./);
  await waitFor(idle(t.taskId), 15000, "its turn");
  // One turning red as another turns green leaves the counts as they were: the required ones are asked again all the same.
  const audit = { name: "test-pr / Audit", bucket: "pass" };
  state({ head: "r4", checks: "FAILURE", counts: { pass: 3, fail: 1 }, required: [{ name: "lint", bucket: "pass" }, { name: "test", bucket: "pass" }], optional: [visual, audit] });
  await refresh();
  await waitFor(async () => (await told()).length === 3, 10000, "the new head's required checks passed");
  const swapped = { head: "r4", checks: "FAILURE", counts: { pass: 3, fail: 1 }, required: [{ name: "lint", bucket: "pass" }, { name: "test", bucket: "fail" }], optional: [{ ...visual, bucket: "pass" }, audit] };
  // gh failing to read them keeps what it last found, and asks again.
  state({ ...swapped, checksDown: true });
  await refresh();
  await ticks(25);
  assert.equal((await wakes()).length, 2, "a failed read wakes nobody");
  state(swapped);
  await refresh();
  await waitFor(async () => (await wakes()).length === 3, 10000, "the required check's wake, the counts unchanged");
  assert.match((await wakes())[2].text, /^\[harness\] PR #3: checks failed \(1 of 4\)\./);
  await waitFor(idle(t.taskId), 15000, "its turn");
  // And on a new head.
  state({ head: "r5", checks: "FAILURE", counts: { pass: 1, fail: 2 }, required: [{ name: "lint", bucket: "pass" }, { name: "test", bucket: "fail" }], optional: [visual] });
  await refresh();
  await waitFor(async () => (await wakes()).length === 4, 10000, "the required check's wake");
  assert.match((await wakes())[3].text, /^\[harness\] PR #3: checks failed \(2 of 3\)\./);
  await waitFor(idle(t.taskId), 15000, "its turn");
});

test("a project's agents: new workers start on the workers' pick, its orchestrator on its own, and its composer sets that one", async () => {
  const project = (await api("GET", "/api/projects")).projects.find((p) => !p.root);
  const none = { agent: "", model: "" };
  assert.deepEqual(project.agents, { orchestrator: none, worker: none }, "Settings' default until set");
  const set = (agents) => api("POST", `/api/projects/${project.id}`, { agents });
  assert.equal((await set({ worker: { agent: "gpt" } })).status, 400);
  assert.equal((await set({ worker: { model: "gpt-5" } })).status, 400, "a model goes with its agent");
  assert.equal((await set({ worker: { mode: "adaptive-model" } })).status, 400, "adaptive model needs an agent");
  assert.equal((await set({ worker: { mode: "adaptive-agent", agent: "codex" } })).status, 400, "adaptive agent chooses the agent too");
  assert.equal((await set({ worker: { mode: "adaptive-agent", model: "gpt-5" } })).status, 400, "adaptive roles never pin a model");
  assert.equal((await set({ worker: { agent: "codex", allowFast: true } })).status, 400, "fast opt-in belongs to an adaptive role");
  assert.match((await set({ worker: { agent: "codex", model: "gpt-9" } })).error, /Codex has no model "gpt-9"/);
  assert.deepEqual((await set({ worker: { agent: "codex", model: "gpt-5" } })).project.agents, { orchestrator: none, worker: { agent: "codex", model: "gpt-5" } });
  const stored = () => JSON.parse(fs.readFileSync(path.join(DATA, "projects.json"), "utf8")).find((p) => p.id === project.id).agents;
  assert.deepEqual(stored(), { worker: { agent: "codex", model: "gpt-5" } }, "only the role picked");

  const opts = async (id) => (await api("GET", `/api/runs/${id}`)).run.opts;
  const t = await spawnTask("on codex", "Work on Codex.\nstub:report=ready-for-review", { start: false });
  assert.deepEqual([(await opts(t.taskId)).agent, (await opts(t.taskId)).agentModel], ["codex", "gpt-5"], "spawned without --agent: the workers' agent and model, pinned");
  const luna = await spawnTask("on luna", "Named model.\nstub:report=ready-for-review", { start: false, model: "gpt-6-luna" });
  assert.equal((await opts(luna.taskId)).agentModel, "gpt-6-luna", "--agent-model wins");
  const named = await spawnTask("on claude", "Named.\nstub:report=ready-for-review", { start: false, opts: { agent: "claude" } });
  assert.equal((await opts(named.taskId)).agent, "claude", "a named agent wins");
  const devin = await spawnTask("on devin", "Named.\nstub:report=ready-for-review", { start: false, opts: { agent: "devin" } });
  assert.equal((await opts(devin.taskId)).agentModel, "", "never the workers' Codex model");

  // The orchestrator keeps Settings' until it has its own pick.
  const orchId = (await api("POST", `/api/projects/${project.id}/orchestrator`)).runId;
  const effective = async () => (await api("POST", `/api/runs/${orchId}/opts`, { opts: {} })).effective;
  assert.equal((await effective()).agent || "claude", "claude");
  const picked = await set({ orchestrator: { agent: "codex", model: "gpt-6-luna" } });
  assert.deepEqual(picked.project.agents.orchestrator, { agent: "codex", model: "gpt-6-luna" });
  assert.deepEqual([(await effective()).agent, (await effective()).agentModel], ["codex", "gpt-6-luna"]);
  let orch = (await api("GET", `/api/runs/${orchId}`)).run;
  assert.ok(orch.messages.some((m) => m.phase === "agent" && /from Claude to Codex/.test(m.text)), "the switch is announced");

  // Picking in the orchestrator's composer sets the project's pick, never the chat's.
  const chose = await api("POST", `/api/runs/${orchId}/opts`, { opts: { agent: "claude", model: "sonnet" } });
  assert.deepEqual([chose.effective.agent, chose.effective.model], ["claude", "sonnet"]);
  assert.deepEqual([chose.opts.agent, chose.opts.model], [undefined, undefined], "never pinned on the orchestrator");
  assert.deepEqual(stored().orchestrator, { agent: "claude", model: "sonnet" });
  assert.deepEqual(stored().worker, { agent: "codex", model: "gpt-5" }, "the workers' pick is its own");
  await api("POST", `/api/runs/${orchId}/opts`, { opts: { model: "opus" } });
  assert.deepEqual(stored().orchestrator, { agent: "claude", model: "opus" }, "a model alone is the project's too");
  // Sending with the agent and model it already runs on changes nothing.
  await api("POST", `/api/runs/${orchId}/opts`, { opts: { agent: "claude", model: "opus", effort: "low" } });
  assert.deepEqual(stored().orchestrator, { agent: "claude", model: "opus" });
  assert.equal((await effective()).effort, "low", "effort stays the chat's");
  // `bridge agent <orchestrator> <agent>` goes the same way.
  const switched = await api("POST", `/api/runs/${orchId}/agent`, { agent: "codex", model: "gpt-5" });
  assert.equal(switched.model, "gpt-5");
  assert.deepEqual(stored().orchestrator, { agent: "codex", model: "gpt-5" });
  orch = (await api("GET", `/api/runs/${orchId}`)).run;
  assert.equal(orch.opts.agent, undefined);
  assert.equal((await opts(t.taskId)).agent, "codex", "a worker never moves mid-task");

  // Adaptive model keeps its agent, picks and pins a concrete model and effort,
  // and explains the choice. Fast variants still need enough headroom.
  await api("GET", "/api/agents");
  const adaptive = await set({ worker: { mode: "adaptive-model", agent: "codex", allowFast: true } });
  assert.deepEqual(adaptive.project.agents.worker, { agent: "codex", model: "", mode: "adaptive-model", allowFast: true });
  assert.deepEqual(stored().worker, { mode: "adaptive-model", agent: "codex", allowFast: true });
  const pickedWorker = await spawnTask("adaptive worker", "Refactor the architecture.\nstub:report=ready-for-review", { start: false, mode: "plan" });
  const pickedOpts = await opts(pickedWorker.taskId);
  assert.deepEqual([pickedOpts.agent, pickedOpts.agentModel, pickedOpts.effort, pickedOpts.fast], ["codex", "gpt-5", "high", false]);
  const pickedRun = (await api("GET", `/api/runs/${pickedWorker.taskId}`)).run;
  assert.ok(pickedRun.messages.some((m) => m.phase === "agent" && /^Adaptive:/.test(m.text) && /Complex task/.test(m.text)), "the pinned choice and why are in its chat");
  const manual = await spawnTask("manual effort", "Refactor the architecture.\nstub:report=ready-for-review", { start: false, opts: { effort: "max" } });
  const manualRun = (await api("GET", `/api/runs/${manual.taskId}`)).run;
  assert.deepEqual([manualRun.opts.agent, manualRun.opts.agentModel, manualRun.opts.effort], ["codex", "", "max"], "an explicit tuning choice bypasses adaptation");
  assert.ok(!manualRun.messages.some((m) => m.phase === "agent" && /^Adaptive:/.test(m.text)));

  // Its orchestrator resolves afresh for a turn but keeps the project adaptive.
  const beforeAdaptive = (await api("GET", `/api/runs/${orchId}`)).run.messages.length;
  await set({ orchestrator: { mode: "adaptive-agent" } });
  assert.equal((await api("GET", `/api/runs/${orchId}`)).run.messages.length, beforeAdaptive, "enabling adaptive selection never announces a false concrete switch");
  await set({ orchestrator: { mode: "adaptive-model", agent: "codex" } });
  await api("POST", `/api/runs/${orchId}/followup`, { text: "Where is the project picker?" });
  await waitFor(idle(orchId), 10000, "adaptive orchestrator turn");
  orch = (await api("GET", `/api/runs/${orchId}`)).run;
  const answer = orch.messages.filter((m) => m.role === "assistant").at(-1);
  assert.deepEqual([answer.agent, answer.model, answer.effort], ["codex", "gpt-6-luna", "low"]);
  assert.equal(stored().orchestrator.mode, "adaptive-model", "a turn's concrete choice never replaces the setting");
  assert.ok(orch.messages.some((m) => m.phase === "agent" && /^Adaptive:/.test(m.text) && /Simple task/.test(m.text)));

  await api("POST", `/api/runs/${orchId}/followup`, { text: "Where is it?\nstub:wait=30" });
  await waitFor(async () => (await api("GET", "/api/state")).jobs.running.includes(orchId), 10000, "adaptive orchestrator running");
  assert.equal((await api("POST", `/api/runs/${orchId}/followup`, { text: "Where is the other file?", mode: "queue" })).queued, true);
  assert.ok((await api("GET", "/api/state")).jobs.running.includes(orchId), "queueing during its turn never retires the active process");
  release(orchId);
  await waitFor(idle(orchId), 10000, "queued adaptive turn");

  const fixedAgain = await api("POST", `/api/runs/${orchId}/opts`, { opts: { agent: "codex", agentModel: "" } });
  assert.equal(fixedAgain.effective.agent, "codex");
  assert.deepEqual(stored().orchestrator, { agent: "codex" }, "picking the displayed default explicitly exits adaptive mode too");

  assert.deepEqual((await set({ orchestrator: null, worker: { agent: "" } })).project.agents, { orchestrator: none, worker: none });
  assert.equal(stored(), undefined, "back to Settings' default");
  assert.equal((await effective()).agent || "claude", "claude");
  assert.equal((await opts(t.taskId)).agentModel, "gpt-5", "its pinned model stays");
  for (const id of [t.taskId, luna.taskId, named.taskId, devin.taskId, pickedWorker.taskId, manual.taskId]) await api("POST", `/api/runs/${id}/archive`, {});
});

test("a project's GitHub account and Linear team reach its workers", async () => {
  const project = (await api("GET", "/api/projects")).projects.find((p) => !p.root);
  assert.deepEqual((await api("GET", "/api/github/accounts")).accounts.map((a) => a.login), ["alex", "alex-work"]);
  assert.equal((await api("POST", `/api/projects/${project.id}`, { github: "stranger" })).ok, false, "an account gh doesn't know");
  assert.equal((await api("POST", `/api/projects/${project.id}`, { linear: "W-EB!" })).ok, false, "not a team key");

  const saved = (await api("POST", `/api/projects/${project.id}`, { github: "alex-work", linear: "web" })).project;
  assert.deepEqual(saved.github, { login: "alex-work", host: "github.com", name: "alex-work", email: "42+alex-work@users.noreply.github.com" });
  assert.equal(saved.linear, "WEB");

  const t = await spawnTask("as work", "Commit as work.\nstub:report=ready-for-review");
  await waitFor(idle(t.taskId), 15000, "idle");
  const line = fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").map(JSON.parse).filter((l) => l.argv && l.env.BRIDGE_TASK_ID === t.taskId).pop();
  assert.equal(line.env.GIT_AUTHOR_EMAIL, "42+alex-work@users.noreply.github.com");
  assert.equal(line.env.GH_TOKEN, "tok-work");
  const sys = fs.readFileSync(line.argv[line.argv.indexOf("--append-system-prompt-file") + 1], "utf8");
  assert.equal(sys.match(/^- This project: .*$/gm).length, 1, "one line");
  assert.match(sys, /GitHub `alex-work`/);
  assert.match(sys, /Linear team is `WEB`/);

  // The Terminal tab resumes it as the same account, reading the token from gh when it runs.
  const { command } = await api("GET", `/api/runs/${t.taskId}/terminal`);
  assert.doesNotMatch(command, /tok-work/, "no token written out");
  const probe = command.slice(0, command.lastIndexOf(" claude --model")) + ` sh -c 'echo "$GH_TOKEN $GIT_AUTHOR_EMAIL $GIT_CONFIG_COUNT"'`;
  assert.equal(execFileSync("sh", ["-c", probe], { encoding: "utf8" }).trim(), "tok-work 42+alex-work@users.noreply.github.com 4");

  // Linear keys are checked against the teams Bridge resolved, when it has some.
  const idFile = path.join(DATA, "identity.json");
  const before = fs.existsSync(idFile) ? fs.readFileSync(idFile, "utf8") : null;
  fs.writeFileSync(idFile, JSON.stringify({ ...(before ? JSON.parse(before) : {}), linear: { teams: [{ key: "WEB", name: "Web" }] } }));
  assert.equal((await api("POST", `/api/projects/${project.id}`, { linear: "OPS" })).ok, false, "not one of your teams");
  if (before == null) fs.rmSync(idFile);
  else fs.writeFileSync(idFile, before);

  const cleared = (await api("POST", `/api/projects/${project.id}`, { github: "", linear: "" })).project;
  assert.equal(cleared.github, undefined);
  assert.equal(cleared.linear, undefined);
  const plain = await spawnTask("as me", "Back to normal.\nstub:report=ready-for-review");
  await waitFor(idle(plain.taskId), 15000, "idle");
  const l2 = fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").map(JSON.parse).filter((l) => l.argv && l.env.BRIDGE_TASK_ID === plain.taskId).pop();
  assert.equal(l2.env.GH_TOKEN, ENV.GH_TOKEN, "no account: the server's own env");
  assert.doesNotMatch((await api("GET", `/api/runs/${plain.taskId}/terminal`)).command, /GH_TOKEN/);
  assert.doesNotMatch(fs.readFileSync(l2.argv[l2.argv.indexOf("--append-system-prompt-file") + 1], "utf8"), /- This project:/);
});

test("Source Control and new worktrees run as the chat's project's GitHub account, never gh's active one or another project's", async () => {
  // Two projects on accounts gh holds (alex is its active one), and one on an account gh has since been signed out of.
  const make = (name, origin) => {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir, { recursive: true });
    git(["init", "-q", "-b", "main"], dir);
    git(["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "init"], dir);
    git(["remote", "add", "origin", origin], dir);
    return dir;
  };
  const dirs = { work: make("as-work", ORIGIN), mine: make("as-mine", ORIGIN), ghost: make("as-ghost", "https://github.com/acme/ghost.git") };
  const ids = {};
  for (const [k, dir] of Object.entries(dirs)) ids[k] = (await api("POST", "/api/projects", { path: dir })).project.id;
  assert.equal((await api("POST", `/api/projects/${ids.work}`, { github: "alex-work" })).ok, true);
  assert.deepEqual((await api("POST", `/api/projects/${ids.mine}`, { github: { login: "alex", host: "github.com" } })).project.github, { login: "alex", host: "github.com", name: "Alex Rivera", email: "7+alex@users.noreply.github.com" }, "the noreply address, not the profile's email");
  const file = path.join(DATA, "projects.json");
  fs.writeFileSync(file, JSON.stringify(JSON.parse(fs.readFileSync(file, "utf8")).map((p) => (p.id === ids.ghost ? { ...p, github: { login: "ghost", host: "github.com", name: "ghost", email: "" } } : p))));

  const orch = {};
  for (const k of Object.keys(dirs)) {
    orch[k] = (await api("POST", `/api/projects/${ids[k]}/orchestrator`, {})).runId;
    fs.writeFileSync(path.join(dirs[k], `${k}.txt`), `${k}\n`);
    const r = await api("POST", `/api/runs/${orch[k]}/commit`, { message: `as ${k}` });
    assert.equal(r.ok, true, r.error);
  }
  assert.deepEqual(Object.values(dirs).map((d) => git(["log", "-1", "--format=%an <%ae>"], d)), ["alex-work <42+alex-work@users.noreply.github.com>", "Alex Rivera <7+alex@users.noreply.github.com>", "ghost <ghost@users.noreply.github.com>"]);

  // The signed-out one: whatever reaches GitHub stops with the reason, rather than running as alex.
  const signedOut = /^This project's GitHub account, ghost, isn't signed in to gh on github\.com, and Bridge won't use another one/;
  for (const [method, verb] of [["POST", "push"], ["POST", "fetch"], ["POST", "sync"], ["GET", "pr?url=https://github.com/acme/web/pull/7"]]) {
    const r = await api(method, `/api/runs/${orch.ghost}/${verb}`, method === "POST" ? {} : undefined);
    assert.equal(r.ok, false, verb);
    assert.match(r.error, signedOut, verb);
  }
  const w = await api("POST", "/api/tasks", { repo: dirs.ghost, title: "a worker in it", brief: "Fetch its base first." });
  assert.equal(w.ok, false, "no worktree fetched as another account");
  assert.match(w.error, signedOut);
  // A worker in its checkout still runs, told why its GitHub work fails, with a token GitHub refuses rather than alex's.
  const local = await spawnTask("in its checkout", "Local work.\nstub:report=ready-for-review", { repo: dirs.ghost, workspace: "local" });
  await waitFor(idle(local.taskId), 15000, "idle");
  const line = stubLines(local.taskId).filter((l) => l.argv).pop();
  assert.deepEqual([line.env.GH_TOKEN, line.env.GIT_AUTHOR_EMAIL], ["signed-out", "ghost@users.noreply.github.com"]);
  assert.match(fs.readFileSync(line.argv[line.argv.indexOf("--append-system-prompt-file") + 1], "utf8"), /^- This project: commits run as GitHub `ghost`, but gh isn't signed in to it, so gh and pushes fail until Alex runs `gh auth login`/m);
  for (const id of [...Object.values(orch), local.taskId]) await api("POST", `/api/runs/${id}/archive`, {});
  for (const id of Object.values(ids)) await api("DELETE", `/api/projects/${id}`);
});

test("a project's heavy commands: empty until set, then named in its workers' prompt", async () => {
  const project = (await api("GET", "/api/projects")).projects.find((p) => !p.root);
  assert.deepEqual(project.heavy, []);
  const sysOf = async (title) => {
    const t = await spawnTask(title, "Nothing.\nstub:report=ready-for-review");
    await waitFor(idle(t.taskId), 15000, "idle");
    const line = stubLines(t.taskId).filter((l) => l.argv).pop();
    await api("POST", `/api/runs/${t.taskId}/archive`, {});
    return fs.readFileSync(line.argv[line.argv.indexOf("--append-system-prompt-file") + 1], "utf8");
  };
  assert.doesNotMatch(await sysOf("no list"), /Heavy commands/);
  assert.equal((await api("POST", `/api/projects/${project.id}`, { heavy: Array.from({ length: 21 }, (_, i) => `gate ${i}`) })).ok, false, "at most 20");
  const saved = (await api("POST", `/api/projects/${project.id}`, { heavy: "npm test\n  ./scripts/gate.sh   *\n\nnpm test" })).project;
  assert.deepEqual(saved.heavy, ["npm test", "./scripts/gate.sh *"]);
  assert.match(await sysOf("listed"), /^- Heavy commands \(`npm test`, `\.\/scripts\/gate\.sh \*`\) run only in the Mac's lane: `.+\/bin\/bridge lane -- <command>` waits for a free slot, then runs it\.$/m);
  assert.deepEqual((await api("POST", `/api/projects/${project.id}`, { heavy: [] })).project.heavy, []);
});

test("a project's \"none\" Linear pick strips its workers' Linear steps", async () => {
  const project = (await api("GET", "/api/projects")).projects.find((p) => !p.root);
  const saved = (await api("POST", `/api/projects/${project.id}`, { linear: "NONE" })).project;
  assert.equal(saved.linear, "none");

  const t = await spawnTask("no tickets", "Work without Linear.\nstub:report=ready-for-review");
  await waitFor(idle(t.taskId), 15000, "idle");
  const line = stubLines(t.taskId).filter((l) => l.argv).pop();
  const sys = fs.readFileSync(line.argv[line.argv.indexOf("--append-system-prompt-file") + 1], "utf8");
  assert.match(sys, /has no Linear tickets: skip every Linear step/);
  assert.doesNotMatch(sys, /its Linear team is/);
  await api("POST", `/api/runs/${t.taskId}/archive`, {});

  const cleared = (await api("POST", `/api/projects/${project.id}`, { linear: "" })).project;
  assert.equal(cleared.linear, undefined);
});
