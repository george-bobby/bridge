/**
 * server/pages.js: where a run file's messages are, read from its bytes.
 */

const test = require("node:test");
const assert = require("node:assert");

const { spans } = require("../server/pages");

const read = (text) => {
  const buf = Buffer.from(text);
  const s = spans(buf);
  if (!s) return null;
  const items = [];
  for (let i = 2; i < s.length; i += 2) items.push(JSON.parse(buf.toString("utf8", s[i], s[i + 1])));
  return { head: buf.toString("utf8", 0, s[0]) + "[]" + buf.toString("utf8", s[1] + 1), items };
};

test("each message's bytes, strings, escapes and nesting respected", () => {
  const run = {
    who: "messages",
    note: 'a "messages": [ { trap } ] \\ and ] } [ {',
    messages: [{ id: "1", text: 'he said "]}" \\\\', steps: [{ kind: "tool", raw: '{"a":[1,{"b":"}"}]}' }] }, { id: "2", nested: [[[]], { x: { y: [] } }] }, { id: "3", text: "😀 ünï" }],
    kind: "task",
  };
  for (const text of [JSON.stringify(run), JSON.stringify(run, null, 1), JSON.stringify(run, null, "\t")]) {
    const r = read(text);
    assert.deepStrictEqual(r.items, run.messages);
    assert.deepStrictEqual(JSON.parse(r.head), { ...run, messages: [] });
  }
});

test("a run with no messages, or none at all", () => {
  assert.deepStrictEqual(read('{"messages":[],"who":"x"}').items, []);
  assert.strictEqual(read('{"who":"messages"}'), null);
  assert.strictEqual(read('{"other":{"messages":[{"id":"1"}]}}'), null, "only the top level's");
});

test("a message's rows are what the app draws: a run of tool calls and thoughts folds into one", () => {
  const { rowsOf } = require("../server/pages");
  const call = (name, more = {}) => ({ kind: "tool", name, id: more.id || `${name}-${Math.random()}`, ok: true, result: "x", ...more });
  const think = (text = "why") => ({ kind: "thinking", text });
  const say = (text = "done") => ({ kind: "text", text });
  const rows = (steps, tasks) => rowsOf({ role: "assistant", steps, ...(tasks ? { tasks } : {}) });
  assert.strictEqual(rows([]), 1, "the message itself");
  assert.strictEqual(rows([think(), call("Bash"), think(), call("Read"), call("Grep"), say()]), 3, "one fold and the agent's words");
  assert.strictEqual(rows([call("Bash"), say()]), 3, "a lone call stays its row");
  assert.strictEqual(rows([think(""), call("Bash")]), 2, "an empty thought draws nothing, so the call is alone");
  assert.strictEqual(rows([think(), think(), say()]), 4, "thoughts alone don't fold");
  assert.strictEqual(rows([call("Bash"), call("Bash"), call("Edit"), call("Bash"), call("mcp__x__y")]), 4, "an edit stays between two folds");
  assert.strictEqual(rows([call("Bash", { ok: false }), call("Bash"), say()]), 3, "a failed call the agent moved past folds");
  assert.strictEqual(rows([call("Bash"), call("Bash"), call("Bash", { ok: false }), say()]), 4, "one that ends the run before its words stays");
  assert.strictEqual(rows([call("Bash"), call("Bash", { ask: { state: "pending" } })]), 3, "an ask waiting on you stays");
  assert.strictEqual(rows([call("Bash"), call("Bash", { ask: { state: "allowed" } })]), 2, "a settled one folds with its call");
  assert.strictEqual(rows([call("Bash"), call("Agent", { id: "a" }), call("Bash", { id: "b" }), call("Bash", { id: "c" })], [{ toolUseId: "a", type: "agent", status: "completed" }, { toolUseId: "b", type: "bash", status: "running" }]), 5, "subagents and running commands stay");
  assert.strictEqual(rows([call("Bash", { id: "b" }), call("Bash")], [{ toolUseId: "b", type: "bash", status: "completed" }]), 2, "a finished command folds");
  assert.strictEqual(rows([call("Bash"), { kind: "note", text: "Command finished" }, { kind: "artifact", id: "x" }, { kind: "steer", text: "hi" }]), 4, "a note folds, artifacts and steers stay");
});
