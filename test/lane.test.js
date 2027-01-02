/**
 * The heavy lane (server/lane.js, `bridge lane`): heavy commands from every
 * session queue for the Mac's slots, first come first served, fewer under
 * strain, and a gone process frees its place.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const PORT = 31000 + Math.floor(Math.random() * 198);
const R = require("./rig")(PORT, { tick: 200 });
const { api, spawnTask, waitFor, ROOT, ENV, tmp, cliAs, DATA } = R;

process.env.BRIDGE_DATA_DIR = DATA;
process.env.BRIDGE_ENV_FILE = ENV.BRIDGE_ENV_FILE;
const lane = require("../server/lane");

const e = (id, o = {}) => ({ id, pid: 100, born: 0, task: "t", label: id, at: 0, ...o });
const ids = (s) => [s.run.map((x) => x.id), s.wait.map((x) => x.id)];

test("decide: first come first served into free slots; under strain only into an empty lane", () => {
  const s = { run: [e("a")], wait: [e("b"), e("c"), e("d")] };
  assert.deepEqual(ids(lane.decide(s, { slots: 2, strained: false })), [["a", "b"], ["c", "d"]]);
  assert.deepEqual(ids(lane.decide(s, { slots: 4, strained: false })), [["a", "b", "c", "d"], []]);
  assert.deepEqual(ids(lane.decide(s, { slots: 2, strained: true })), [["a"], ["b", "c", "d"]], "strain holds the rest while one runs");
  assert.deepEqual(ids(lane.decide({ run: [], wait: [e("b"), e("c")] }, { slots: 2, strained: true })), [["b"], ["c"]], "never stalls: one always runs");
  assert.equal(lane.decide({ run: [], wait: [e("b")] }, { slots: 1, strained: false }, 42).run[0].started, 42);
});

test("prune: a process gone, or its pid now another's, loses its place", () => {
  const s = { run: [e("a", { pid: 1, born: 1000 })], wait: [e("b", { pid: 2, born: 1000 }), e("c", { pid: 3, born: 1000 })] };
  const alive = new Map([
    [1, 1500],
    [3, 90000],
  ]);
  assert.deepEqual(ids(lane.prune(s, alive)), [["a"], []]);
});

test("slots: 2 by default, 1 to 8 from Settings", () => {
  assert.equal(lane.slotsOf({}), 2);
  assert.equal(lane.slotsOf({ harness: { laneSlots: 5 } }), 5);
  assert.equal(lane.slotsOf({ harness: { laneSlots: 40 } }), 8);
  assert.equal(lane.slotsOf({ harness: { laneSlots: 0 } }), 2);
});

test("strain holds the line only while sessions are among the load watch's heavies", async () => {
  const load = require("../server/load");
  const { on, heavies } = load;
  let heavy = [{ runId: "t-heavy", cores: 6, top: "xcodebuild" }];
  load.on = () => true;
  load.heavies = () => heavy;
  const held = [];
  try {
    const a = await lane.join("t-a", { pid: process.pid, label: "a" });
    held.push(a.id);
    assert.equal(a.state, "run", "an empty lane always takes one");
    const b = await lane.join("t-b", { pid: process.pid, label: "b" });
    held.push(b.id);
    assert.deepEqual([b.state, b.ahead], ["wait", 0]);
    heavy = [];
    assert.equal((await lane.poll(b.id)).state, "run", "strain from outside Bridge's sessions doesn't hold it");
  } finally {
    Object.assign(load, { on, heavies });
    for (const id of held) await lane.leave(id);
  }
});

// A failed wait must not leave a gate waiting for its go file: the file's run would never end.
const gates = [];
test.after(() => gates.filter((p) => p.exitCode == null && p.signalCode == null).forEach((p) => p.kill("SIGTERM")));

/** `bin/bridge lane` for chat `id`, running a node script that marks `<name>-started`, waits for `<name>-go`, then exits `code`. */
function gate(id, name, code = 0) {
  const mark = (f) => JSON.stringify(path.join(tmp, f));
  const js = `require("fs").writeFileSync(${mark(`${name}-started`)}, ""); setInterval(() => { if (require("fs").existsSync(${mark(`${name}-go`)})) process.exit(${code}); }, 50);`;
  const p = spawn(process.execPath, [path.join(ROOT, "bin", "bridge"), "lane", "--task", id, "--label", name, "--", process.execPath, "-e", js], { env: { ...ENV, BRIDGE_ROLE: "" }, stdio: ["ignore", "pipe", "pipe"] });
  p.err = "";
  p.stderr.on("data", (d) => (p.err += d));
  gates.push(p);
  p.done = new Promise((r) => p.on("exit", (c, sig) => r(c != null ? c : sig)));
  return p;
}
const started = (name) => () => fs.existsSync(path.join(tmp, `${name}-started`));
const go = (name) => fs.writeFileSync(path.join(tmp, `${name}-go`), "");
const watched = async () => (await api("GET", "/api/state")).watches.lane;

test("bridge lane: one slot, the second waits its turn and the third's killed wait frees its place", async () => {
  assert.equal((await api("POST", "/api/config", { harness: { laneSlots: 1 } })).config.harness.laneSlots, 1);
  const t = await spawnTask("gates", "x", { start: false });
  const a = gate(t.taskId, "a");
  await waitFor(started("a"), 15000, "a to start");
  const b = gate(t.taskId, "b", 3);
  const c = gate(t.taskId, "c");
  await waitFor(async () => ((await watched()) || { wait: [] }).wait.length === 2, 15000, "b and c to queue");
  const l = await watched();
  assert.deepEqual([l.slots, l.run.map((x) => x.label), l.wait.map((x) => x.label).sort()], [1, ["a"], ["b", "c"]]);
  await waitFor(() => /waiting for a slot, \d ahead \(running: [^)]*: a\)/.test(b.err), 15000, "b to say it waits");
  assert.ok(!started("b")() && !started("c")(), "nothing else runs while a holds the one slot");
  c.kill("SIGKILL");
  await waitFor(async () => (await watched()).wait.length === 1, 15000, "c's place to go with its process");
  go("a");
  assert.equal(await a.done, 0);
  await waitFor(started("b"), 15000, "b to start once a left");
  go("b");
  assert.equal(await b.done, 3, "the command's exit code is lane's");
  await waitFor(async () => (await watched()) === null, 15000, "the lane to empty");
  assert.ok(!started("c")());
});

test("bridge lane: a chat that isn't there, or no command, is refused", () => {
  assert.match(cliAs({}, "lane", "--task", "t-none", "--", "true").err, /no such chat/);
  assert.match(cliAs({}, "lane", "--task", "t-none").err, /lane \[--label/);
});
