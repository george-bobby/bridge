/**
 * A chat's task list (server/plan.js): `bridge plan`'s ops, the agent's
 * to-do calls folded in, an orchestrator's items for its workers.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-plan-")));
process.env.BRIDGE_DATA_DIR = path.join(tmp, "data");
process.env.BRIDGE_ENV_FILE = path.join(tmp, "none.env");

const plan = require("../server/plan");
const store = require("../server/store");

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const texts = (id) => plan.read(id).items.map((x) => [x.text, x.status]);

test("bridge plan: set, add, start, done, skip, clear, by number; a worker's item survives set", () => {
  plan.op("a", "set", ["Reproduce", "Fix", "Test"]);
  plan.op("a", "start", ["2"]);
  plan.op("a", "done", ["1"]);
  plan.op("a", "add", ["Ship  it"]);
  plan.op("a", "skip", ["4"]);
  assert.deepEqual(texts("a"), [["Reproduce", "completed"], ["Fix", "in_progress"], ["Test", "pending"], ["Ship it", "cancelled"]]);
  assert.deepEqual(plan.read("a").items.map((x) => x.id), ["1", "2", "3", "4"]);
  assert.throws(() => plan.op("a", "done", ["9"]), /no item 9: the list has 4/);
  assert.throws(() => plan.op("a", "bogus"), /plan show\|set/);
  plan.link("a", "t-w", "Worker's part");
  plan.op("a", "set", ["Only this"]);
  assert.deepEqual(texts("a"), [["Worker's part", "in_progress"], ["Only this", "pending"]]);
  assert.deepEqual(plan.lines(plan.read("a").items), ["1. [>] Worker's part (worker `t-w`)", "2. [ ] Only this"]);
  plan.op("a", "clear");
  assert.deepEqual(texts("a"), []);
});

test("an agent's to-do call replaces the items no worker owns; Cursor's merge updates and appends", () => {
  plan.link("b", "t-w", "Delegated");
  plan.fold("b", { todos: [{ content: "Read the files", status: "in_progress" }, { content: "Add them", status: "pending" }] });
  const before = plan.read("b").items;
  plan.fold("b", { todos: [{ content: "Read the files", status: "completed" }, { content: "Add them", status: "in_progress" }, { content: "Test", status: "pending" }] });
  const after = plan.read("b").items;
  assert.deepEqual(after.map((x) => [x.text, x.status]), [["Read the files", "completed"], ["Add them", "in_progress"], ["Test", "pending"], ["Delegated", "in_progress"]]);
  assert.equal(after[0].id, before.find((x) => x.text === "Read the files").id, "the same item keeps its id");
  // Codex's update_plan arrives as TodoWrite; its `plan` form reads the same.
  plan.fold("b", { plan: [{ step: "One step", status: "inProgress" }] });
  assert.deepEqual(texts("b"), [["One step", "in_progress"], ["Delegated", "in_progress"]]);
  plan.fold("b", { todos: [{ id: "c1", content: "Cursor's", status: "TODO_STATUS_PENDING" }], merge: true });
  plan.fold("b", { todos: [{ id: "c1", status: "completed" }], merge: true });
  assert.deepEqual(texts("b").at(-1), ["Cursor's", "completed"]);
  plan.fold("b", { todos: [] });
  assert.deepEqual(texts("b"), [["Delegated", "in_progress"]], "an empty list clears the agent's items, never a worker's");
  plan.fold("b", "nonsense");
  assert.equal(plan.read("b").items.length, 1);
});

test("a worker's item reads as its worker stands; open lists only what no worker owns", () => {
  const w = store.blankRun("t-own", { who: "w", text: "w", action: "pending" });
  w.kind = "task";
  store.saveRun(w);
  plan.op("o", "add", ["Mine"]);
  plan.link("o", "t-own", "Theirs");
  plan.link("o", "t-gone", "", "1");
  assert.throws(() => plan.link("o", "t-x", "", "7"), /no item 7/);
  let items = plan.view("o");
  assert.deepEqual(items.map((x) => [x.text, x.status]), [["Mine", "in_progress"], ["Theirs", "in_progress"]]);
  assert.deepEqual(plan.open(items), [], "both are workers' now");
  store.setArchived("t-own", true);
  items = plan.view("o");
  assert.equal(items[1].status, "completed", "archived: done");
  assert.equal(items[0].status, "in_progress", "a chat that's gone keeps what it had");
  plan.op("o", "add", ["Left"]);
  assert.deepEqual(plan.open(plan.view("o")).map((x) => x.text), ["Left"]);
  assert.equal(plan.checked("o", "k1"), false);
  assert.equal(plan.checked("o", "k1"), true, "once per key");

  // A check names each open item once; a new item, or one reworded, is named again.
  const open = () => plan.unlisted("o", plan.open(plan.view("o"))).map((x) => x.text);
  assert.deepEqual(open(), ["Left"]);
  plan.checked("o", "k2", plan.open(plan.view("o")));
  assert.deepEqual(open(), [], "named by the last check");
  plan.op("o", "add", ["Next"]);
  plan.fold("o", { merge: true, todos: [{ id: "x", content: "Also this" }] });
  assert.deepEqual(open(), ["Next", "Also this"]);
  assert.equal(plan.read("o").listed.length, 1, "what it named survives every write");
});
