// Text bound for JSON never carries a lone surrogate: half an emoji, cut by a
// truncation, makes strict parsers (the app's, the Anthropic API) refuse it all.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-text-"));
process.env.BRIDGE_DATA_DIR = tmp;
process.env.BRIDGE_ENV_FILE = path.join(tmp, "none.env");
const { json, wellFormed, clip, oneLine, limit, readJson, writeJson, writeAtomic } = require("../server/text");
const store = require("../server/store");
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const half = "ok 😀".slice(0, 4); // "ok " and a lone high surrogate
const lone = /\\ud[89a-f][0-9a-f]{2}/i;
const strict = (s) => !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s);

test("json writes a lone surrogate as U+FFFD and keeps everything else", () => {
  assert.match(JSON.stringify({ t: half }), lone, "plain JSON.stringify escapes it");
  const out = json({ t: half, emoji: "😀", text: "a literal \\ud83d stays", tail: "😀 x".slice(1) });
  assert.doesNotMatch(out.replace(/\\\\/g, ""), lone);
  const back = JSON.parse(out);
  assert.equal(back.t, "ok \ufffd");
  assert.equal(back.emoji, "😀");
  assert.equal(back.text, "a literal \\ud83d stays");
  assert.equal(back.tail, "\ufffd x");
  assert.ok(strict(out));
  // An escaped pair (another writer's JSON) is a whole character, kept.
  assert.equal(wellFormed('"\\ud83d\\ude00 \\ud83d"'), '"\\ud83d\\ude00 \\ufffd"');
  assert.equal(json(undefined), undefined);
});

test("clip never ends in half a pair", () => {
  assert.equal(clip("ab😀", 3), "ab");
  assert.equal(clip("ab😀", 4), "ab😀");
  assert.equal(clip("abc😀", 4, "…"), "abc…");
  assert.equal(clip("ab😀c", 4, "…"), "ab…");
  assert.equal(clip(null, 3), "");
  assert.ok(strict(clip("😀😀😀", 5)));
});

test("a run with a cut emoji is saved and served well-formed, whoever wrote the file", () => {
  const run = store.blankRun("cut");
  store.appendMessage(run, { role: "assistant", text: half, state: "done" });
  store.saveRun(run);
  const file = path.join(store.PATHS.runs, "cut.json");
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), lone, "on disk");
  assert.equal(store.loadRun("cut").messages[0].text, "ok \ufffd");

  // A file written by anything but store (a hand edit, another tool) can hold the escape.
  fs.writeFileSync(file, JSON.stringify({ ...run, messages: [{ id: "m", role: "assistant", text: half }] }));
  assert.match(fs.readFileSync(file, "utf8"), lone);
  const bytes = store.runBytes("cut").toString("utf8");
  assert.doesNotMatch(bytes, lone);
  assert.equal(JSON.parse(bytes).messages[0].text, "ok \ufffd");
});

test("files are replaced in one rename, folder made on the way, nothing left beside them", () => {
  const file = path.join(tmp, "new", "deep", "a.json");
  assert.equal(readJson(file, "none"), "none", "missing: the fallback");
  writeJson(file, { a: "\ud83d" });
  assert.equal(fs.readFileSync(file, "utf8"), '{\n  "a": "\\ufffd"\n}\n', "indented, well-formed");
  writeJson(file, { b: 1 }, { compact: true });
  assert.deepEqual(readJson(file), { b: 1 });
  fs.writeFileSync(file, "{ half");
  assert.equal(readJson(file, null), null, "won't parse: the fallback");
  writeAtomic(path.join(tmp, "new", "secret"), "x", { mode: 0o600 });
  assert.equal(fs.statSync(path.join(tmp, "new", "secret")).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.join(tmp, "new", "deep")), ["a.json"]);
});

test("oneLine folds whitespace and clips; limit runs a few at a time, results in order", async () => {
  assert.equal(oneLine("  a\n\n b\tc "), "a b c");
  assert.equal(oneLine(null), "");
  assert.equal(oneLine("ab 😀", 4), "ab ", "never half a pair");
  let live = 0;
  let most = 0;
  const job = (v) => async () => {
    most = Math.max(most, ++live);
    await new Promise((r) => setTimeout(r, 5));
    live--;
    return v;
  };
  assert.deepEqual(await limit([1, 2, 3, 4, 5].map(job), 2), [1, 2, 3, 4, 5]);
  assert.equal(most, 2);
});
