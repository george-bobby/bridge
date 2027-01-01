/**
 * What a session started (`bridge started`) and the check turn before a ready
 * report stands with one of them failed or cut off (harness.onJobEnd).
 * End to end on test/rig.js: a real server, a scratch repo, the stub agent.
 */

const test = require("node:test");
const assert = require("node:assert");

const PORT = 30000 + Math.floor(Math.random() * 498);
const { api, waitFor, statusIs, idle, spawnTask, messagesOf, eventsOf, meta, relay, cli } = require("./rig")(PORT);

const userTexts = async (id) => (await messagesOf(id)).filter((m) => m.role === "user" || m.role === "harness").map((m) => m.text);
const started = async (id) => api("GET", `/api/runs/${id}/started`);

test("a ready report with a failed background command gets one check turn, then stands with it flagged to the orchestrator", async () => {
  const project = await relay(true);
  const t = await spawnTask("failing", "stub:failtask\nstub:report=ready-for-review");
  await waitFor(async () => (await userTexts(t.taskId)).some((x) => x.startsWith("[harness] Check what you started")), 15000, "the check turn");
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "the report, after it");
  await waitFor(idle(t.taskId), 10000, "idle");
  const check = (await userTexts(t.taskId)).filter((x) => x.startsWith("[harness] Check what you started"));
  assert.equal(check.length, 1, "once");
  assert.match(check[0], /- bash `npm test`: failed \(Background command "Run the tests" failed \(exit code 1\)\)/);
  const names = eventsOf(t.taskId).map((e) => e.name);
  assert.ok(names.indexOf("nudged") < names.indexOf("report"), names.join(" "));
  assert.match(eventsOf(t.taskId).find((e) => e.name === "nudged").text, /reported ready-for-review with 1 task\(s\) it started failed or cut off/);
  const m = meta(t.taskId);
  assert.deepEqual([m.checkedTasks, m.failedTasks, m.checkFrom], [["bf1"], ["bf1"], null]);

  const out = await started(t.taskId);
  assert.equal(out.total, 1);
  assert.deepEqual([out.tasks[0].what, out.tasks[0].status, out.tasks[0].cut], ["npm test", "failed", false]);
  assert.match(out.markdown, /^## Tasks started in this chat \(1\)\n- bash `npm test`: failed/);

  // Relay on: the orchestrator's OUTCOME says what's still failed.
  const orch = `orchestrator-${project.id}`;
  await waitFor(async () => ((await messagesOf(orch).catch(() => [])) || []).some((x) => x.role === "relay" && /OUTCOME report · task /.test(x.text || "") && x.text.includes(t.taskId)), 15000, "the relay turn");
  const relayed = (await messagesOf(orch)).find((x) => x.role === "relay" && (x.text || "").includes(t.taskId));
  assert.match(relayed.text, new RegExp(`tasks it started that failed or were cut off: 1 \\(\`bridge started ${t.taskId}\`\\)`));
  await waitFor(idle(orch), 15000, "the orchestrator's turn over");
  await relay(false);
});

test("a failed command rerun until it passes, or a report that waits on you, gets no check turn", async () => {
  const rerun = await spawnTask("rerun", "stub:failtask=rerun\nstub:report=ready-for-review");
  const waiting = await spawnTask("waits", "stub:failtask\nstub:report=needs-input\nstub:question=Which one?");
  for (const t of [rerun, waiting]) {
    await waitFor(async () => eventsOf(t.taskId).some((e) => e.name === "report"), 15000, "its report");
    await waitFor(idle(t.taskId), 10000, "idle");
    assert.ok(!(await userTexts(t.taskId)).some((x) => x.startsWith("[harness] Check")), t.taskId);
  }
  assert.deepEqual((await started(rerun.taskId)).tasks.map((x) => [x.id, x.status]), [["bf2", "completed"], ["bf1", "failed"]], "newest first");
});

test("an orchestrator's worker records who spawned it; one from the app doesn't", async () => {
  const mine = await spawnTask("mine", "stub:report=ready-for-review", { by: "orchestrator" });
  const app = await spawnTask("app's", "stub:report=ready-for-review");
  assert.equal(meta(mine.taskId).spawnedBy, "orchestrator");
  assert.equal(meta(app.taskId).spawnedBy, undefined);
  await waitFor(statusIs(mine.taskId, "ready-for-review"), 15000, "its report");
  const out = await started("orchestrator");
  assert.deepEqual(out.workers.map((w) => w.id), [mine.taskId]);
  assert.match(out.markdown, new RegExp(`## Workers it spawned \\(1\\)\\n- \`${mine.taskId}\` \\*\\*mine\\*\\* \\(ready-for-review, report ready-for-review\\)`));
  assert.equal((await api("GET", "/api/runs/nope/started")).status, 404);
  for (const t of [mine, app]) await waitFor(idle(t.taskId), 10000, "idle");
});

test("a background command its session's end cut off is marked cut; `bridge started` says so", async () => {
  const t = await spawnTask("cut", "stub:background=60\nstub:report=ready-for-review");
  await waitFor(async () => (await started(t.taskId)).tasks.some((x) => x.status === "running"), 10000, "the command running");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/stop`, {})).ok, true);
  await waitFor(idle(t.taskId), 10000, "stopped");
  const task = (await started(t.taskId)).tasks[0];
  assert.deepEqual([task.status, task.cut], ["stopped", true]);
  const printed = cli("started", t.taskId).out;
  assert.match(printed, /- bash `gh pr checks 1 --watch`: cut off \(its session ended\)/);
});
