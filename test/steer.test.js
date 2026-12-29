/**
 * Steers: into the running turn, from bin/bridge and the app.
 * End to end on test/rig.js: a real server, a scratch repo, the stub agent.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");

const PORT = 28800 + Math.floor(Math.random() * 198);
const { ENV, api, cli, waitFor, statusIs, idle, spawnTask, stubLines, worker, running, replies, release } = require("./rig")(PORT);

test("bridge followup mid-turn steers into the running turn; --queue queues it for after, and each says which", async () => {
  const t = await spawnTask("busy", "stub:wait=30\nstub:report=ready-for-review");
  await waitFor(async () => (await api("GET", "/api/state")).jobs.running.includes(t.taskId), 5000);
  let r = cli("followup", t.taskId, "also handle the empty case");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^steered \(\d+ characters\): read at the worker's next step/);
  r = cli("followup", t.taskId, "--queue", "then tag the release");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^queued \(id \w+\): goes with the worker's next turn/);
  await waitFor(() => stubLines(t.taskId).some((l) => l.prompt === "also handle the empty case"), 5000, "the steer written in");
  release(t.taskId);
  await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.some((m) => m.role === "user" && m.text === "then tag the release"), 15000, "the queued one delivered after");
  await waitFor(idle(t.taskId), 15000, "idle");
  const [first] = (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "assistant");
  assert.deepEqual(first.steps.find((x) => x.kind === "steer"), { kind: "steer", text: "also handle the empty case", state: "read" }, "the steer in the first turn");
});

test("a Cursor worker can't take a steer: bridge followup queues it, and says why", async () => {
  const t = await spawnTask("cursor busy", "stub:wait=30\nstub:report=ready-for-review", { opts: { agent: "cursor" } });
  await waitFor(running(t.taskId), 5000, "running");
  const r = cli("followup", t.taskId, "and the docs");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^queued \(id \w+; not steered: Cursor can't take a message mid-turn\): goes with the worker's next turn/);
  release(t.taskId);
  await waitFor(async () => stubLines(t.taskId).some((l) => l.prompt === "and the docs"), 15000, "its next turn");
  await waitFor(idle(t.taskId), 10000, "idle");
});

test("a Cursor worker's edits keep each one's own file and diff as JSON the app can draw, never the whole file", async () => {
  const t = await spawnTask("cursor edits", "stub:cursoredits\nstub:report=ready-for-review", { opts: { agent: "cursor", permissionMode: "bypassPermissions" } });
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "report");
  await waitFor(idle(t.taskId), 10000, "idle");
  const edits = (await replies(t.taskId))[0].steps.filter((s) => s.kind === "tool" && s.name === "Edit");
  assert.equal(edits.length, 10);
  for (const s of edits) assert.ok(s.raw.length <= 4000, `${s.id}: ${s.raw.length}`);
  const raws = edits.map((s) => JSON.parse(s.raw));
  assert.ok(!JSON.stringify(edits).includes("def test_case_"), "nor any of the file around them");
  // Six in a row on one file: each its own diff and counts, the long one cut to whole lines.
  assert.deepEqual(raws.slice(0, 6).map((r) => [r.added, r.removed, r.diff.split("\n")[2].slice(0, 2)]), [[4, 1, "@@"], [9, 0, "@@"], [10, 0, "@@"], [0, 4, "@@"], [126, 0, "@@"], [1, 1, "@@"]]);
  assert.deepEqual(edits.slice(0, 6).map((s) => [s.ok, s.detail === raws[0].file_path]), Array(6).fill([true, true]));
  assert.ok(raws[4].cut > 0 && raws[4].diff.endsWith(","), "the long one: whole lines, the rest counted");
  // Refused and failed in Cursor's words, the text it sent still there; nothing changed; never finished.
  assert.deepEqual(edits.slice(6, 8).map((s, i) => [s.ok, s.result, !!raws[6 + i].streamContent]), [[false, "Rejected: The user rejected this edit", true], [false, "The string to replace was not found in the file", true]]);
  assert.deepEqual([raws[8].diff, edits[8].ok], ["", true]);
  assert.deepEqual([edits[9].ok, raws[9].streamContent.split("\n").length], [undefined, 2]);
});

test("a steer lands in the running turn, read at its next step", async () => {
  const t = await spawnTask("steery", "stub:wait=30\nstub:report=ready-for-review");
  await waitFor(running(t.taskId), 5000, "running");
  const r = await api("POST", `/api/runs/${t.taskId}/followup`, { text: "also mind the empty case", mode: "steer" });
  assert.equal(r.steered, true);
  await waitFor(() => stubLines(t.taskId).some((l) => l.prompt === "also mind the empty case"), 5000, "the steer written in");
  release(t.taskId);
  await waitFor(idle(t.taskId), 15000, "turn ends");
  const all = await replies(t.taskId);
  assert.equal(all.length, 1, "no extra turn");
  const m = all[0];
  assert.equal(m.state, "done");
  assert.deepEqual(m.steps.find((s) => s.kind === "steer"), { kind: "steer", text: "also mind the empty case", state: "read" });
  const said = fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").map(JSON.parse).filter((l) => l.prompt === "also mind the empty case");
  assert.equal(said.length, 1, "written to the session once");
  const argv = fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").map(JSON.parse).filter((l) => l.argv && l.env.BRIDGE_TASK_ID === t.taskId)[0].argv;
  assert.ok(argv.includes("--replay-user-messages"));
});

test("a steer read only after the turn's result keeps the turn open for it", async () => {
  const t = await spawnTask("late-steer", "stub:stream=120");
  await waitFor(running(t.taskId), 5000, "running");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "one more thing", mode: "steer" })).steered, true);
  await waitFor(idle(t.taskId), 20000, "turn ends");
  const all = await replies(t.taskId);
  assert.equal(all.length, 1, "the steer's turn is part of this reply");
  assert.equal(all[0].state, "done");
  assert.equal(all[0].turns, 2, "both results counted");
  assert.equal(all[0].steps.find((s) => s.kind === "steer").state, "read");
});
