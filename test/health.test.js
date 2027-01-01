/**
 * Settings › Health end to end on test/rig.js (`GET /api/health`): a route
 * that throws lands in the server's log once, with one Inbox to-do; an agent
 * CLI that won't start is logged against its agent; and each agent's week
 * counts the real turns the stub fails.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");

const PORT = 31800 + Math.floor(Math.random() * 98);
const { api, waitFor, statusIs, worker, spawnTask, down, up, idle, ENV } = require("./rig")(PORT, { tick: 100 });

const health = () => api("GET", "/api/health");
const week = async (agent) => (await health()).agents.find((a) => a.agent === agent);

test("a route that throws is logged once with a count, and a new kind is one Inbox to-do", async () => {
  for (let i = 0; i < 2; i++) assert.equal((await api("GET", "/api/runs/%E0%A4%A/archive")).status, 500);
  const h = await health();
  const route = h.errors.filter((e) => e.kind === "route");
  assert.deepEqual(route.map((e) => [e.source, e.message, e.count]), [["GET /api/runs/:id/archive", "URI malformed", 2]]);
  assert.ok(route[0].stack.some((l) => l.includes("server/index.js")), "where in Bridge it threw");
  const todos = (await api("GET", "/api/inbox")).todos.filter((t) => t.key.startsWith("health:"));
  assert.deepEqual(todos.map((t) => t.text), ["Bridge's server hit a new error: URI malformed (GET /api/runs/:id/archive). Settings › Health has the details."]);
  assert.deepEqual(h.crashes, [], "no crash reports in a scratch home");
});

test("an agent CLI that exits before saying anything is logged against its agent and chat", async (t0) => {
  const stub = fs.readFileSync(ENV.CURSOR_AGENT_BIN, "utf8");
  t0.after(() => fs.writeFileSync(ENV.CURSOR_AGENT_BIN, stub));
  fs.writeFileSync(ENV.CURSOR_AGENT_BIN, "#!/bin/sh\necho 'cursor-agent: unknown option --force' >&2\nexit 3\n");
  const t = await worker("cursor won't start", "stub:report=ready-for-review", { agent: "cursor", permissionMode: "bypassPermissions" });
  const entry = await waitFor(async () => (await health()).errors.find((e) => e.kind === "spawn"), 15000, "the spawn failure");
  assert.deepEqual([entry.source, entry.taskId, entry.message], ["Cursor", t.taskId, "exit 3: cursor-agent: unknown option --force"]);
});

test("an orchestrator turn that fails for good counts too", async (t0) => {
  t0.after(up);
  await waitFor(idle("orchestrator"), 15000, "orchestrator idle");
  const before = (await week("claude")).errors;
  down("bad");
  assert.equal((await api("POST", "/api/runs/orchestrator/followup", { text: "where are we" })).ok, true);
  await waitFor(async () => (await week("claude")).errors === before + 1, 15000, "the failure counted");
  up();
  await waitFor(idle("orchestrator"), 15000, "orchestrator idle");
  assert.equal((await week("claude")).errors, before + 1, "once");
});

test("each agent's week counts the turns it failed, the limits it hit and Bridge's retries", async (t0) => {
  t0.after(up);
  const limited = await spawnTask("out of usage", "stub:limit");
  await waitFor(statusIs(limited.taskId, "usage-limit"), 15000, "usage-limit");
  assert.deepEqual(await week("claude"), { agent: "claude", label: "Claude", errors: 1, stuck: 0, limits: 1, retries: 0, failovers: 0 });

  down();
  const t = await worker("devin down", "stub:report=ready-for-review", { agent: "devin", permissionMode: "bypassPermissions" });
  await waitFor(statusIs(t.taskId, "retrying"), 15000, "retrying");
  up();
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "the turn again, once Devin answers");
  assert.deepEqual(await week("devin"), { agent: "devin", label: "Devin", errors: 1, stuck: 0, limits: 0, retries: 1, failovers: 0 });
  assert.deepEqual((await week("claude")).limits, 1, "the other agents' counts stay theirs");
});
