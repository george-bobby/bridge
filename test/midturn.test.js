/**
 * Changing a chat's agent, model, effort or mode while a turn runs: the turn
 * finishes as it started, and the next one runs on the new picks.
 * End to end on test/rig.js: a real server, a scratch repo, the stub agent.
 */

const test = require("node:test");
const assert = require("node:assert");

const PORT = 30000 + Math.floor(Math.random() * 400);
const { api, cliAs, waitFor, idle, spawnTask, stubLines, argvOf, running, replies, release } = require("./rig")(PORT);

const opts = (id, o) => api("POST", `/api/runs/${id}/opts`, { opts: o });
const prompts = (id) => stubLines(id).map((l) => l.prompt || (l.params && l.params.prompt && JSON.stringify(l.params.prompt)) || "").filter(Boolean);
const settled = (id, n) => async () => {
  const all = await replies(id);
  return all.length >= n && all.every((m) => m.state !== "running") && (await idle(id)());
};

for (const [from, to] of [["claude", "codex"], ["codex", "devin"], ["devin", "cursor"], ["cursor", "claude"]]) {
  test(`${from} switched to ${to} mid-turn: the turn finishes on ${from}, the queued message goes to ${to} with a handoff`, async () => {
    const t = await spawnTask(`${from} to ${to}`, "stub:wait=30\nstub:report=ready-for-review", { opts: { agent: from, permissionMode: "bypassPermissions" } });
    await waitFor(running(t.taskId), 5000, "running");
    assert.equal((await opts(t.taskId, { agent: to })).ok, true);
    const q = await api("POST", `/api/runs/${t.taskId}/followup`, { text: "then the docs", mode: "queue" });
    assert.equal(q.queued, true, q.error);
    const [now] = await replies(t.taskId);
    assert.deepEqual([now.agent, now.state], [from, "running"], "the running turn is left alone");
    release(t.taskId);
    await waitFor(settled(t.taskId, 2), 20000, "both turns");
    const [first, second] = await replies(t.taskId);
    assert.deepEqual([first.agent, first.state], [from, "done"]);
    assert.deepEqual([second.agent, second.state], [to, "done"], second.error);
    const run = (await api("GET", `/api/runs/${t.taskId}`)).run;
    assert.ok(run.messages.some((m) => m.role === "event" && m.phase === "handoff"), "handed over");
    const said = prompts(t.taskId).find((p) => p.includes("then the docs"));
    assert.ok(said && said.includes("# Handoff"), `${to} got the briefing with the message: ${said}`);
    assert.equal(said.split("then the docs").length, 2, "the message once, under Now, not in the briefing's conversation too");
  });
}

test("two changes in a row mid-turn (agent, then model and effort) both reach the next turn", async () => {
  const t = await spawnTask("two changes", "stub:wait=30\nstub:report=ready-for-review", { opts: { permissionMode: "bypassPermissions" } });
  await waitFor(running(t.taskId), 5000, "running");
  await opts(t.taskId, { agent: "codex" });
  await opts(t.taskId, { agentModel: "gpt-6-luna", effort: "high" });
  await api("POST", `/api/runs/${t.taskId}/followup`, { text: "next", mode: "queue" });
  release(t.taskId);
  await waitFor(settled(t.taskId, 2), 20000, "both turns");
  const start = stubLines(t.taskId).find((l) => l.rpc === "turn/start").params;
  assert.deepEqual([start.model, start.effort], ["gpt-6-luna", "high"]);
  const [, second] = await replies(t.taskId);
  assert.deepEqual([second.agent, second.model, second.effort], ["codex", "gpt-6-luna", "high"]);
});

test("Claude's model, effort and mode changed mid-turn: the turn keeps its flags, the next process gets the new ones", async () => {
  const t = await spawnTask("retuned", "stub:wait=30\nstub:report=ready-for-review", { opts: { model: "opus", effort: "low", permissionMode: "acceptEdits" } });
  await waitFor(running(t.taskId), 5000, "running");
  await opts(t.taskId, { model: "sonnet" });
  await opts(t.taskId, { effort: "high", permissionMode: "bypassPermissions" });
  await api("POST", `/api/runs/${t.taskId}/followup`, { text: "next", mode: "queue" });
  release(t.taskId);
  await waitFor(settled(t.taskId, 2), 20000, "both turns");
  const [a, b] = argvOf(t.taskId);
  const flag = (argv, f) => argv[argv.indexOf(f) + 1];
  assert.deepEqual(["--model", "--effort", "--permission-mode"].map((f) => flag(a, f)), ["opus", "low", "acceptEdits"]);
  assert.deepEqual(["--model", "--effort"].map((f) => flag(b, f)), ["sonnet", "high"]);
  assert.ok(b.includes("--dangerously-skip-permissions") && !b.includes("--permission-mode"), "full access");
});

test("a steer after an agent switch goes into the running turn; interrupt and send starts the new agent", async () => {
  const t = await spawnTask("steer then switch", "stub:wait=30\nstub:report=ready-for-review", { opts: { permissionMode: "bypassPermissions" } });
  await waitFor(running(t.taskId), 5000, "running");
  await opts(t.taskId, { agent: "codex" });
  const s = await api("POST", `/api/runs/${t.taskId}/followup`, { text: "mind the empty case", mode: "steer" });
  assert.equal(s.steered, true, JSON.stringify(s));
  await waitFor(() => prompts(t.taskId).includes("mind the empty case"), 5000, "steered in");
  const i = await api("POST", `/api/runs/${t.taskId}/followup`, { text: "stop and do the docs", mode: "interrupt" });
  assert.equal(i.ok, true, i.error);
  release(t.taskId);
  await waitFor(settled(t.taskId, 2), 20000, "both turns");
  const [first, second] = await replies(t.taskId);
  assert.deepEqual([first.agent, first.state], ["claude", "stopped"]);
  assert.deepEqual([second.agent, second.state], ["codex", "done"], second.error);
  const said = prompts(t.taskId).find((p) => p.includes("stop and do the docs"));
  assert.match(said, /# Handoff/);
  // Interrupted before its next step, Claude never read the steer: it goes to Codex once, as a message, not in the briefing too.
  assert.equal(said.split("mind the empty case").length - 1, 1, said);
});

test("bridge agent says what happens to a running turn only when one runs", async () => {
  const t = await spawnTask("agent event", "stub:wait=30\nstub:report=ready-for-review", { opts: { permissionMode: "bypassPermissions" } });
  await waitFor(running(t.taskId), 5000, "running");
  assert.equal(cliAs({ BRIDGE_ROLE: "orchestrator" }, "agent", t.taskId, "codex").code, 0);
  release(t.taskId);
  await waitFor(idle(t.taskId), 15000, "idle");
  assert.equal(cliAs({ BRIDGE_ROLE: "orchestrator" }, "agent", t.taskId, "devin").code, 0);
  const events = (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.phase === "agent" && m.text.startsWith("Agent changed")).map((m) => m.text);
  assert.deepEqual(events, ["Agent changed from Claude to Codex; the current turn will finish and the next turn will use Codex; mode Bypass permissions → Full Access", "Agent changed from Codex to Devin; the next turn will use Devin; mode Full Access → Bypass Permissions"]);
});
