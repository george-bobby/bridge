/**
 * `npm run lint`'s private-word check (scripts/lint.js): the repo is public,
 * so a word from the user's own world must never reach a tracked file or a
 * branch name, and the words themselves stay outside the repo. Two runs of
 * the real script: `node --check` on every server file makes each a slow one.
 */

const test = require("node:test");
const assert = require("node:assert");
const path = require("path");
const { spawnSync, execFileSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const lint = (words) => spawnSync(process.execPath, [path.join(ROOT, "scripts", "lint.js")], { cwd: ROOT, encoding: "utf8", env: { ...process.env, BRIDGE_PRIVATE_WORDS: words } });

test("a private word in a tracked file or the branch name fails lint, and the word is never printed", () => {
  // "storefront" is the demo's fictional repo, in plenty of files: a stand-in for a real one.
  const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
  // A detached HEAD (how CI checks a pull request out) has no branch name to read.
  const word = branch === "HEAD" ? "" : branch.split(/[^A-Za-z0-9]+/).find((w) => w.length >= 3) || "";
  const r = lint(["storefront", word].filter(Boolean).join(","));
  assert.strictEqual(r.status, 1, r.stdout + r.stderr);
  const lines = r.stderr.trim().split("\n").filter((l) => l.includes("a private word"));
  assert.ok(lines.length > 0, "the files holding it are named");
  assert.match(lines[0], /^[^:]+:\d+: a private word \(BRIDGE_PRIVATE_WORDS\), in: /);
  if (word) assert.match(r.stderr, /the branch name holds a private word/);
  assert.ok(!new RegExp(["storefront", word].filter(Boolean).join("|"), "i").test(r.stderr + r.stdout), "every match is blanked out, so no terminal or CI log repeats the word");
});

test("words that are nowhere pass, and lint says how many it checked", () => {
  // Joined, never written out: a literal would make this file a tracked one holding the word.
  const r = lint(["qzjvx" + "-nowhere", "qzjvx" + "-nor-here"].join(", "));
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /2 private words checked/);
});
