// server/toml.js: Settings › Agents › Config saves Codex's config.toml only
// when this parses it, so it takes all of TOML 1.0 and refuses what Codex's
// own parser would, naming the line and never the value.
const test = require("node:test");
const assert = require("node:assert/strict");
const { parse } = require("../server/toml");

test("a Codex config with every kind of value parses to what it says", () => {
  const t = parse(`# Codex
model = "gpt-6.1"
approval_policy = 'on-request'
[mcp_servers.github]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-github"]
env = { GITHUB_TOKEN = "t", "with space" = 2, nested.deep = true }
[plugins."figma@openai"]
enabled = true
[[profiles]]
name = "fast"
[[profiles]]
name = "slow"
when = 1979-05-27 07:32:00Z
day = 1979-05-27
at = 07:32:00.5
big = 1_000
hex = 0xDEAD_beef
neg = -6.02e+23
off = -inf
notes = """
one \\
    two"""
path = '''C:\\no\\escapes'''
list = [
  1, # comments between values
  "two",
  [3],
]
fruit.apple.color = "red"
fruit.apple.taste.sweet = true
[profiles.extra]
`);
  assert.equal(t.model, "gpt-6.1");
  assert.deepEqual(t.mcp_servers.github.args, ["-y", "@modelcontextprotocol/server-github"]);
  assert.equal(t.mcp_servers.github.env["with space"], 2);
  assert.equal(t.mcp_servers.github.env.nested.deep, true);
  assert.equal(t.plugins["figma@openai"].enabled, true);
  assert.deepEqual(t.profiles.map((p) => p.name), ["fast", "slow"]);
  assert.equal(t.profiles[1].big, 1000);
  assert.equal(t.profiles[1].hex, 0xdeadbeef);
  assert.equal(t.profiles[1].off, -Infinity);
  assert.equal(t.profiles[1].notes, "one two");
  assert.equal(t.profiles[1].path, "C:\\no\\escapes");
  assert.deepEqual(t.profiles[1].list, [1, "two", [3]]);
  assert.equal(t.profiles[1].fruit.apple.taste.sweet, true);
  assert.ok(t.profiles[1].extra);
  assert.deepEqual(Object.keys(parse("")), []);
  assert.equal(parse("\r\na = 1\r\n").a, 1, "CRLF lines");
});

test("[table] can add a sub-table under one made by dotted keys, and claim one a header only implied", () => {
  assert.doesNotThrow(() => parse("[fruit]\napple.color = 'red'\n[fruit.apple.texture]\nsmooth = true"));
  assert.doesNotThrow(() => parse("[a.b]\nc = 1\n[a]\nd = 2"));
});

test("what an agent would refuse is refused, by line, without the value", () => {
  const bad = {
    "a = 1\na = 2": /line 2: duplicate key a/,
    "[a]\n[a]": /line 2: table a is defined twice/,
    "a.b = 1\n[a]": /line 2: table a is defined twice/,
    "[fruit]\napple.color = 1\n[fruit.apple]": /line 3: table fruit.apple is defined twice/,
    "[a.b]\nc = 1\n[a]\nb.d = 2": /line 4: b is already defined/,
    "b = 1\nb.c = 2": /line 2: b is already defined/,
    "a = [1]\n[[a]]": /line 2: a is already defined/,
    "a = {b = 1}\n[a.c]": /line 2: a is already defined/,
    "a = {b = 1,}": /trailing comma/,
    "a = {\nb = 1}": /line 1/,
    'a = "open': /doesn't end on its line/,
    'a = """never': /never ends/,
    'a = "\\q"': /unknown escape/,
    "a = 00": /not a valid value/,
    "a = 1979-13-01": /not a valid date/,
    "a = 25:00:00": /not a valid time/,
    "a = 1 2": /expected the end of the line/,
    "[[a]\n": /expected \]\] to close the header/,
    "= 1": /expected a key/,
    "a = ": /expected a value/,
  };
  for (const [text, why] of Object.entries(bad)) assert.throws(() => parse(text), why, JSON.stringify(text));
  assert.throws(() => parse("token = sk-live-1234"), (e) => !e.message.includes("sk-live") && /line 1/.test(e.message));
});
