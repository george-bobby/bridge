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

test("This Mac: the load against the cores and each running chat's row, Pause Turns listing it idle after, Stop Leftovers only for a chat with some", async () => {
  const t = await spawnTask("a mac row", "stub:wait=30\nstub:report=ready-for-review");
  const row = async () => ((await health()).mac.chats || []).find((c) => c.runId === t.taskId);
  const r = await waitFor(async () => {
    const x = await row();
    return x && x.state === "running" && x.procs >= 1 && x.tool && x;
  }, 15000, "its row while its turn runs, with what it's running: the open Bash call");
  assert.match(r.tool, /Bash/);
  const m = (await health()).mac;
  assert.ok(["ok", "busy", "strained"].includes(m.status), m.status);
  assert.deepEqual([m.load.length, m.busyAt, m.strainedAt, m.hold], [3, m.cores, 1.5 * m.cores, true]);
  assert.ok(m.cpu.bridge >= 0 && m.cpu.bridge + m.cpu.other <= 100);

  assert.deepEqual(await api("POST", "/api/health/pause", { runId: t.taskId }), { status: 200, ok: true, paused: true });
  assert.equal((await row()).paused, true);
  await api("POST", `/api/runs/${t.taskId}/stop`, {});
  await waitFor(async () => (await row()).state === "idle", 15000, "listed idle once stopped, so it can be resumed");
  assert.deepEqual(await api("POST", "/api/health/pause", { runId: t.taskId, paused: false }), { status: 200, ok: true, paused: false });
  assert.equal(await row(), undefined, "resumed and idle: no row");

  const none = await api("POST", "/api/health/leftovers", { runId: t.taskId });
  assert.deepEqual([none.status, none.error], [409, "that chat has no leftover processes"]);
  assert.equal((await api("POST", "/api/health/pause", { runId: "t-nope" })).status, 409);
});

test("a strain that lasts ten minutes is one to-do naming the chat using the most, else what's outside Bridge", () => {
  const { strainText } = require("../server/health");
  const now = Date.now();
  const mac = { status: "strained", since: Math.floor((now - 12 * 60_000) / 1000), load: [31.4, 20, 10], cores: 12, pressure: "warn", chats: [{ runId: "orchestrator-x", share: 2, procs: 3, state: "running" }], other: [] };
  const title = (id) => ({ "t-a": "Rate-limit search", "t-b": "CDN" })[id] || id;
  assert.equal(strainText({ ...mac, since: Math.floor((now - 9 * 60_000) / 1000) }, title, now), "", "not yet ten minutes");
  assert.equal(strainText({ ...mac, status: "busy" }, title, now), "");
  const top = { ...mac, chats: [{ runId: "t-a", share: 38, procs: 12, state: "running" }, ...mac.chats] };
  assert.equal(strainText(top, title, now), "The Mac has been strained for 12 min (load 31 on 12 cores, memory pressure warn). Rate-limit search uses the most: 38% of the Mac with 12 processes. Settings › Health shows what to stop or pause.");
  const left = { ...mac, pressure: "normal", chats: [{ runId: "t-b", share: 6, procs: 1, state: "ended" }] };
  assert.match(strainText(left, title, now), /\(load 31 on 12 cores\)\. CDN uses the most: 6% of the Mac with 1 process, left over from a finished turn\./);
  const outside = { ...mac, other: [{ name: "Spotlight indexing", count: 3, share: 17 }] };
  assert.match(strainText(outside, title, now), /Most of it is outside Bridge: Spotlight indexing ×3 at 17%\./);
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
