/**
 * Orchestrator and worker messages: a worker's `bridge tell` (its name on it,
 * quiet or waking, capped), a relayed report under the worker's name, `bridge ping`.
 * End to end on test/rig.js: a real server, a scratch repo, the stub agent.
 */

const test = require("node:test");
const assert = require("node:assert");

const PORT = 31000 + Math.floor(Math.random() * 198);
const { REPO, api, cliAs, waitFor, idle, relay, spawnTask, stubLines, eventsOf, statusIs } = require("./rig")(PORT);

const orchestrator = async () => (await api("POST", `/api/projects/${(await api("GET", "/api/projects")).projects.find((p) => p.path === REPO).id}/orchestrator`, {})).runId;
/** Who each of the orchestrator's stored messages (or their parts) came from, by worker id. */
const fromOf = async (orch) => (await api("GET", `/api/runs/${orch}`)).run.messages.flatMap((m) => (m.parts ? m.parts : [m])).filter((m) => m.from).map((m) => [m.from, m.text]);

test("bridge tell: a worker's word reaches its orchestrator under its name, riding its next turn or waking it, capped; an orchestrator and a worker's followup can't", async () => {
  const orch = await orchestrator();
  const t = await spawnTask("teller", "stub:report=ready-for-review");
  await waitFor(idle(t.taskId), 15000, "worker idle");
  const as = (...args) => cliAs({ BRIDGE_ROLE: "task", BRIDGE_TASK_ID: t.taskId }, ...args);
  const head = `[from worker ${t.taskId} · "teller"]\n`;

  // A worker's followup would say it as you: bin/bridge sends it nowhere.
  let r = as("followup", orch, "are you there?");
  assert.equal(r.code, 1);
  assert.match(r.err, /a worker messages its orchestrator with tell/);

  r = as("tell", "Which store do I use?");
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim(), "told the orchestrator: it reads it with its next turn. Don't wait for a reply; 3 more this hour");
  assert.equal((await api("GET", "/api/state")).jobs.running.includes(orch), false, "quiet: no turn of its own");

  r = as("tell", "--now", "Blocked: the staging key expired");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^told the orchestrator: it reads it now, in a turn of its own\. Don't wait for a reply; 2 more this hour/);
  await waitFor(() => stubLines(orch).some((l) => l.prompt != null), 15000, "the orchestrator woken");
  await waitFor(idle(orch), 15000, "orchestrator idle");
  const prompt = stubLines(orch).filter((l) => l.prompt != null).pop().prompt;
  assert.ok(prompt.includes(`${head}Which store do I use?`), prompt);
  assert.ok(prompt.includes(`${head}Blocked: the staging key expired`), prompt);
  assert.deepEqual(await fromOf(orch), [[t.taskId, `${head}Which store do I use?`], [t.taskId, `${head}Blocked: the staging key expired`]], "stored under the worker's name, for the app");

  // Two wakes an hour: a third --now rides the next turn, and four messages is all.
  assert.match(as("tell", "--now", "Also: CI is red on main").out, /it reads it now/);
  await waitFor(idle(orch), 15000, "orchestrator idle again");
  r = as("tell", "--now", "One more thing");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /with its next turn \(you've woken it twice this hour already\)\. Don't wait for a reply; 0 more this hour/);
  r = as("tell", "A fifth");
  assert.equal(r.code, 1);
  assert.match(r.err, /messaged the orchestrator 4 times this hour: put the rest in your report/);
  assert.deepEqual(eventsOf(t.taskId).filter((e) => e.name === "told").map((e) => e.text), ["Which store do I use?", "Blocked: the staging key expired", "Also: CI is red on main", "One more thing"]);

  // Only a worker tells, one message at a time, from a chat that's live.
  const o = cliAs({ BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: orch }, "tell", "hello");
  assert.equal(o.code, 1);
  assert.match(o.err, /tell is a worker's/);
  for (const from of [orch, "nope", ""]) assert.equal((await api("POST", "/api/tell", { from, text: "x" })).status, 403, from);
  const quiet = await spawnTask("quiet one", "x", { start: false });
  assert.match((await api("POST", "/api/tell", { from: quiet.taskId, text: "x".repeat(1001) })).error, /at most 1000 characters/);
  assert.equal((await api("POST", `/api/runs/${quiet.taskId}/archive`, { archived: true })).ok, true);
  assert.match((await api("POST", "/api/tell", { from: quiet.taskId, text: "x" })).error, /archived/);
});

test("relay on, a worker's report reaches the orchestrator under the worker's name", async () => {
  const orch = await orchestrator();
  await relay(true);
  try {
    const t = await spawnTask("reporter", "stub:report=ready-for-review");
    await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "report");
    await waitFor(async () => (await fromOf(orch)).some(([from, text]) => from === t.taskId && /^\[harness\] OUTCOME report/.test(text)), 15000, "the OUTCOME, from the worker");
    await waitFor(idle(orch), 15000, "orchestrator idle");
  } finally {
    await relay(false);
  }
});

test("bridge ping: an idle chat says so, with nothing queued; an unknown one is refused", async () => {
  const orch = await orchestrator();
  const t = await spawnTask("pinged", "stub:report=ready-for-review");
  await waitFor(idle(t.taskId), 15000, "idle");
  const as = (...args) => cliAs({ BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: orch }, ...args);
  const r = as("ping", t.taskId);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim(), `${t.taskId}  pinged  idle: no turn running`);
  const j = JSON.parse(as("ping", t.taskId, "--json").out);
  assert.deepEqual([j.turn, j.stuck, j.queue, j.shells], [null, null, [], []]);
  assert.equal(as("ping", "t-nope").code, 1);
  assert.equal(stubLines(t.taskId).filter((l) => l.prompt != null).length, 1, "a ping starts no turn");
});
