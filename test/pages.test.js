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
