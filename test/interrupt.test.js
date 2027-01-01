/**
 * Interrupt and send, and the queue's order around it.
 * End to end on test/rig.js: a real server, a scratch repo, the stub agent.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");

const PORT = 25800 + Math.floor(Math.random() * 198);
const { REPO, ENV, api, cliAs, waitFor, statusIs, idle, spawnTask, stubLines, running, replies, release, waiting } = require("./rig")(PORT);

test("interrupt and send, and ↑ on a queued message: it goes first, the rest of the queue with it in one turn, every part keeping its sender", async () => {
  const t = await spawnTask("interrupt all", "stub:wait=30");
  const orch = (await api("POST", `/api/projects/${(await api("GET", "/api/projects")).projects.find((p) => p.path === REPO).id}/orchestrator`, {})).runId;
  await waitFor(running(t.taskId), 5000, "running");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "queued first", mode: "queue" })).queued, true);
  const qid = /id (\w+)/.exec(cliAs({ BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: orch }, "followup", t.taskId, "--queue", "the lead's, sent now").out)[1];
  assert.equal((await api("POST", `/api/runs/${t.taskId}/queue/${qid}/send`)).interrupted, true);
  const prompts = () => stubLines(t.taskId).filter((l) => typeof l.prompt === "string").map((l) => l.prompt);
  await waitFor(() => prompts().length === 2, 15000, "the next turn");
  assert.equal(prompts()[1], "[from the orchestrator]\nthe lead's, sent now\n\n---\n\n[from Alex]\nqueued first");
  assert.equal((await replies(t.taskId))[0].state, "stopped");
  assert.deepEqual((await api("GET", `/api/runs/${t.taskId}`)).queue, []);
  // ⌥↩ with a steer just gathered: the interrupt first, the steer behind it, nothing lost.
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "mind the tests", mode: "steer" })).steered, true);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "stop, do this instead", mode: "interrupt" })).interrupted, true);
  await waitFor(() => prompts().length === 3, 15000, "the turn after the interrupt");
  assert.equal(prompts()[2], "[from Alex]\nstop, do this instead\n\n---\n\n[from Alex]\nmind the tests");
  await api("POST", `/api/runs/${t.taskId}/stop`);
  await waitFor(idle(t.taskId), 10000, "idle");
});

test("you steer a message you queued from the strip: out of the queue, into the running turn, nothing stopped", async () => {
  const t = await spawnTask("steer from the strip", "stub:wait=30\nstub:report=ready-for-review");
  await waitFor(running(t.taskId), 5000, "running");
  const q = await api("POST", `/api/runs/${t.taskId}/followup`, { text: "on second thought, now", mode: "queue" });
  assert.equal(q.queued, true);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/queue/${q.id}/steer`)).steered, true);
  assert.deepEqual((await api("GET", `/api/runs/${t.taskId}`)).queue, [], "out of the queue");
  assert.match((await api("POST", `/api/runs/${t.taskId}/queue/${q.id}/steer`)).error, /already gone out/);
  await waitFor(() => stubLines(t.taskId).some((l) => l.prompt === "on second thought, now"), 5000, "the steer written in");
  release(t.taskId);
  await waitFor(idle(t.taskId), 15000, "idle");
  const all = await replies(t.taskId);
  assert.equal(all.length, 1, "no turn of its own");
  assert.deepEqual(all[0].steps.find((x) => x.kind === "steer"), { kind: "steer", text: "on second thought, now", state: "read" });
  assert.equal(all[0].state, "done", "the turn ran on");
});

test("the orchestrator's steer goes in headed as its own, and its echo still marks it read", async () => {
  const t = await spawnTask("orchestrator steer read", "stub:wait=30\nstub:report=ready-for-review");
  const orch = (await api("POST", `/api/projects/${(await api("GET", "/api/projects")).projects.find((p) => p.path === REPO).id}/orchestrator`, {})).runId;
  await waitFor(waiting(t.taskId), 5000, "in its wait");
  assert.match(cliAs({ BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: orch }, "followup", t.taskId, "keep going").out, /^steered/);
  await waitFor(() => stubLines(t.taskId).some((l) => l.prompt === "[from the orchestrator]\nkeep going"), 5000, "the steer written in");
  release(t.taskId);
  await waitFor(idle(t.taskId), 15000, "idle");
  const all = await replies(t.taskId);
  assert.equal(all.length, 1, "no turn of its own");
  assert.deepEqual(all[0].steps.find((x) => x.kind === "steer"), { kind: "steer", text: "keep going", state: "read", by: orch });
});

test("a queued message steered in but refused goes back to the queue as it was: ahead of the rest, still the orchestrator's", async () => {
  const t = await spawnTask("codex refuses a queued one", "stub:wait=30\nstub:steerlate", { opts: { agent: "codex" } });
  const orch = (await api("POST", `/api/projects/${(await api("GET", "/api/projects")).projects.find((p) => p.path === REPO).id}/orchestrator`, {})).runId;
  await waitFor(() => fs.existsSync(ENV.STUB_LOG) && stubLines(t.taskId).some((l) => l.rpc === "turn/start"), 10000, "the turn running");
  const qid = /id (\w+)/.exec(cliAs({ BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: orch }, "followup", t.taskId, "--queue", "steer me").out)[1];
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "and mine", mode: "queue" })).queued, true);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/queue/${qid}/steer`, { turn: "m-older" })).status, 409, "not the turn the strip showed");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/queue/${qid}/steer`, {})).steered, true);
  await waitFor(() => stubLines(t.taskId).some((l) => typeof l.prompt === "string" && l.prompt.includes("and mine")), 20000, "the next turn");
  release(t.taskId);
  await waitFor(idle(t.taskId), 15000, "idle");
  assert.equal(stubLines(t.taskId).filter((l) => typeof l.prompt === "string").pop().prompt, "[from the orchestrator]\nsteer me\n\n---\n\n[from Alex]\nand mine");
});

test("a message never jumps the queue, even when nothing runs to drain it", async () => {
  // A usage limit leaves what's queued waiting (another turn would hit it too).
  const t = await spawnTask("queue stuck", "stub:wait=30\nstub:limit");
  await waitFor(running(t.taskId), 5000, "running");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "older", mode: "queue" })).queued, true);
  release(t.taskId);
  await waitFor(statusIs(t.taskId, "usage-limit"), 15000, "usage limit");
  await waitFor(idle(t.taskId), 5000, "idle");
  assert.deepEqual((await api("GET", `/api/runs/${t.taskId}`)).queue.map((q) => q.text), ["older"]);
  const r = await api("POST", `/api/runs/${t.taskId}/followup`, { text: "newer", mode: "queue" });
  assert.equal(r.queued, false, "it goes, with the older one ahead of it");
  const users = async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "user").map((m) => m.text).slice(1);
  await waitFor(async () => (await users()).length, 10000, "the queue moves");
  assert.deepEqual(await users(), ["older\n\nnewer"], "the older one first, the newer with it");
  // A send with no mode waits its turn too.
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "newest" })).queued, true);
  assert.deepEqual((await api("GET", `/api/runs/${t.taskId}`)).queue.map((q) => q.text), ["newest"]);
  await api("POST", `/api/runs/${t.taskId}/stop`);
  await waitFor(idle(t.taskId), 10000, "idle");
});

test("interrupt and send stops the turn, then sends in the same chat", async () => {
  const t = await spawnTask("interrupty", "stub:wait=30");
  await waitFor(waiting(t.taskId), 5000, "in its wait");
  const q = await api("POST", `/api/runs/${t.taskId}/followup`, { text: "keep me queued", mode: "queue" });
  const r = await api("POST", `/api/runs/${t.taskId}/queue/${q.id}/send`);
  assert.equal(r.interrupted, true);
  await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.some((m) => m.role === "user" && m.text === "keep me queued"), 15000, "sent after the stop");
  const all = await replies(t.taskId);
  assert.equal(all[0].state, "stopped");
  assert.equal(all.length, 2, "a new turn started");
  assert.deepEqual((await api("GET", `/api/runs/${t.taskId}`)).queue, [], "sent from the queue, not twice");
  await api("POST", `/api/runs/${t.taskId}/stop`);
  await waitFor(idle(t.taskId), 10000, "idle");
});

test("the orchestrator steers, queues or interrupts: each stored as the orchestrator's, yours without a sender", async () => {
  const t = await spawnTask("orchestrator modes", "stub:wait=30");
  const orch = (await api("POST", `/api/projects/${(await api("GET", "/api/projects")).projects.find((p) => p.path === REPO).id}/orchestrator`, {})).runId;
  const as = (...args) => cliAs({ BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: orch }, "followup", t.taskId, ...args);
  await waitFor(waiting(t.taskId), 5000, "in its wait");
  assert.match(as("--queue", "--interrupt", "both").err, /--queue or --interrupt, not both/);
  assert.match(as("mind the tests").out, /^steered/);
  const steer = await waitFor(async () => ((await replies(t.taskId))[0].steps || []).find((s) => s.kind === "steer"), 5000, "the steer");
  assert.deepEqual(steer, { kind: "steer", text: "mind the tests", state: "sent", by: orch });
  assert.match(as("--queue", "then open the PR").out, /^queued \(id \w+\)/);
  assert.deepEqual((await api("GET", `/api/runs/${t.taskId}`)).queue.map((q) => [q.text, q.from]), [["then open the PR", "orchestrator"]]);
  assert.match(as("--interrupt", "wrong file, fix server.js instead").out, /^interrupted: /);
  const prompts = () => stubLines(t.taskId).filter((l) => typeof l.prompt === "string").map((l) => l.prompt);
  await waitFor(() => prompts().length === 3, 15000, "the turn after the interrupt");
  assert.deepEqual(prompts()[1], "[from the orchestrator]\nmind the tests", "the steer, written in mid-turn, says whose it is");
  assert.equal(prompts()[2], "[from the orchestrator]\nwrong file, fix server.js instead\n\n---\n\n[from the orchestrator]\nthen open the PR");
  const [stopped, next] = await replies(t.taskId);
  assert.equal(stopped.state, "stopped", "the interrupted turn's reply stays");
  release(t.taskId);
  await waitFor(idle(t.taskId), 15000, "idle");
  assert.ok(next);
  // One message alone: the turn's prompt names its sender; yours names none.
  assert.match(as("one more thing").out, /^sent/);
  release(t.taskId);
  await waitFor(idle(t.taskId), 15000, "idle again");
  assert.equal(prompts().pop(), "[from the orchestrator]\none more thing");
  // Retried, it is still the orchestrator's.
  const solo = (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "user").pop();
  assert.equal((await api("POST", `/api/runs/${t.taskId}/retry`, { message: solo.id })).started, true);
  release(t.taskId);
  await waitFor(idle(t.taskId), 15000, "idle after the retry");
  assert.equal(prompts().pop(), "[from the orchestrator]\none more thing", "retried, still headed");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "and mine", mode: "steer" })).ok, true);
  release(t.taskId);
  await waitFor(idle(t.taskId), 15000, "idle at last");
  assert.equal(prompts().pop(), "and mine", "yours goes as you wrote it");
  const users = (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "user").slice(1);
  assert.deepEqual(users.map((m) => [m.text, m.by || "", (m.parts || []).map((p) => p.by || "")]), [
    ["wrong file, fix server.js instead", "", [orch, orch]],
    ["one more thing", orch, []],
    ["and mine", "", []],
  ]);
});
