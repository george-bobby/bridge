/**
 * What a session started (`bridge started`) and the check turn before a ready
 * report stands with one of them failed or cut off (harness.onJobEnd).
 * End to end on test/rig.js: a real server, a scratch repo, the stub agent.
 */

const test = require("node:test");
const assert = require("node:assert");

const PORT = 30000 + Math.floor(Math.random() * 498);
const { api, waitFor, statusIs, idle, spawnTask, messagesOf, eventsOf, meta, relay, cli, cliAs, ticks } = require("./rig")(PORT);

const userTexts = async (id) => (await messagesOf(id)).filter((m) => m.role === "user" || m.role === "harness").map((m) => m.text);
const started = async (id) => api("GET", `/api/runs/${id}/started`);
const checks = async (id) => (await messagesOf(id)).filter((m) => m.role === "harness" && m.text.startsWith("[harness] Check what you started"));
const listOf = async (id) => ((await api("GET", "/api/runs")).runs.find((r) => r.runId === id) || {}).plan || [];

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
  assert.match(eventsOf(t.taskId).find((e) => e.name === "nudged").text, /ended a turn with 1 task\(s\) it started failed or cut off/);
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

test("a turn from your message that leaves task-list items open gets one check turn; a list all done gets none", async () => {
  const open = await spawnTask("open items", "stub:todo=Fix the header|Fix the footer");
  await waitFor(async () => (await checks(open.taskId)).length === 1, 15000, "the check turn");
  await waitFor(idle(open.taskId), 10000, "idle");
  const [c] = await checks(open.taskId);
  assert.match(c.text, /Still open on your task list:\n1\. \[ \] Fix the header\n2\. \[ \] Fix the footer\n/);
  assert.match(c.text, /plan done\|skip <n>`, then stop\.$/);
  assert.equal((await checks(open.taskId)).length, 1, "none after its own");
  assert.deepEqual((await listOf(open.taskId)).map((x) => [x.text, x.status]), [["Fix the header", "pending"], ["Fix the footer", "pending"]], "the agent's TodoWrite is the chat's list");

  const done = await spawnTask("all done", "stub:todo=Fix it\nstub:tododone");
  await waitFor(async () => (await listOf(done.taskId)).length === 1, 10000, "its list");
  await waitFor(idle(done.taskId), 10000, "idle");
  assert.deepEqual(await checks(done.taskId), []);
});

test("an orchestrator's spawn is an item on its list that ticks once the worker is Done; its own items get checked after your message", async () => {
  const as = { BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: "orchestrator" };
  assert.equal(cliAs(as, "plan", "clear").out, "(no items)\n", "test 3 spawned one");
  const r = cliAs(as, "plan", "set", "Check the logs", "Fix the header");
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, "1. [ ] Check the logs\n2. [ ] Fix the header\n");
  const w = await spawnTask("header", "stub:report=ready-for-review\nstub:pr=https://github.com/acme/web/pull/901", { by: "orchestrator", item: "2" });
  const bare = await spawnTask("footer", "stub:report=ready-for-review\nstub:pr=https://github.com/acme/web/pull/902", { by: "orchestrator" });
  assert.equal((await api("POST", "/api/tasks", { title: "x", brief: "y", by: "orchestrator", item: "9" })).status, 400, "an item it doesn't have");
  let list = await listOf("orchestrator");
  assert.deepEqual(list.map((x) => [x.text, x.status, x.worker || ""]), [["Check the logs", "pending", ""], ["Fix the header", "in_progress", w.taskId], ["footer", "in_progress", bare.taskId]]);
  for (const t of [w, bare]) await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "its report");
  for (const t of [w, bare]) await waitFor(idle(t.taskId), 15000, "idle");
  assert.equal((await listOf("orchestrator"))[1].status, "in_progress", "in review: not done yet");
  assert.equal((await api("POST", `/api/runs/${w.taskId}/status`, { status: "done" })).ok, true);
  await waitFor(async () => (await listOf("orchestrator"))[1].status === "completed", 5000, "its item ticked");
  assert.match(cliAs(as, "plan").out, /^1\. \[ \] Check the logs\n2\. \[x\] Fix the header \(worker `t-/);

  // Your message to it, one item of its own left open: one check.
  assert.equal((await api("POST", "/api/runs/orchestrator/followup", { text: "What's left?" })).ok, true);
  await waitFor(async () => (await checks("orchestrator")).length === 1, 15000, "the orchestrator's check");
  const [c] = await checks("orchestrator");
  assert.match(c.text, /Still open on your task list:\n1\. \[ \] Check the logs$/m);
  assert.doesNotMatch(c.text, /footer|header/, "a worker's item is its worker's");
  await waitFor(idle("orchestrator"), 15000, "idle");
  assert.equal((await checks("orchestrator")).length, 1);

  // Your next message with that item still open: no check again; a new item gets one, naming only it.
  const replies = async () => (await messagesOf("orchestrator")).filter((m) => m.role === "assistant").length;
  const before = await replies();
  assert.equal((await api("POST", "/api/runs/orchestrator/followup", { text: "And now?" })).ok, true);
  await waitFor(async () => (await replies()) > before, 15000, "its reply");
  await waitFor(idle("orchestrator"), 15000, "idle");
  await ticks(4);
  await waitFor(idle("orchestrator"), 15000, "idle");
  assert.equal(await replies(), before + 1, "no check turn");
  assert.equal((await checks("orchestrator")).length, 1, "the same open item isn't checked twice");
  cliAs(as, "plan", "add", "Answer the question");
  assert.equal((await api("POST", "/api/runs/orchestrator/followup", { text: "One more thing" })).ok, true);
  await waitFor(async () => (await checks("orchestrator")).length === 2, 15000, "a check for the new item");
  assert.match((await checks("orchestrator"))[1].text, /Still open on your task list:\n4\. \[ \] Answer the question$/m);
  await waitFor(idle("orchestrator"), 15000, "idle");
});

test("a long message gets a note to list each ask", () => {
  const { asksLine } = require("../server/session");
  assert.equal(asksLine("user", "fix it"), "");
  assert.match(asksLine("user", "a\nb\nc"), /list each separate ask/);
  assert.match(asksLine("user", "x".repeat(300)), /list each separate ask/);
  assert.equal(asksLine("relay", "x".repeat(300)), "");
  assert.equal(asksLine("user", `/compact ${"x".repeat(300)}`), "");
  assert.equal(asksLine("user", "[from Alex]\nfirst\n\n---\n\n[from the orchestrator]\nsecond"), "", "queued ones together, each short");
  assert.match(asksLine("user", `[from Alex]\nfirst\n\n---\n\n[from Alex]\n${"y".repeat(300)}`), /list each separate ask/);
  assert.equal(asksLine("user", `[from Alex]\nfirst\n\n---\n\n[from the orchestrator]\n${"y".repeat(300)}`), "", "the orchestrator's isn't yours");
});
