/**
 * Setup snags (server/snags.js): which failed shell calls are setup
 * failures, their fingerprints, and the same one in two chats of a project
 * raised once per window.
 */

const test = require("node:test");
const assert = require("node:assert");
const snags = require("../server/snags");

const bash = (detail, result, ok = false) => ({ kind: "tool", name: "Bash", detail, result, ok });
const H = 3600_000;

test("toolOf: the command's tool after cd and variables", () => {
  assert.equal(snags.toolOf("cd web && CI=1 pnpm install --frozen-lockfile"), "pnpm");
  assert.equal(snags.toolOf("/usr/local/bin/swift build -c release"), "swift");
  assert.equal(snags.toolOf(""), "");
});

test("hits: setup failures only; a test that ran and failed, a success or another tool is none", () => {
  const steps = [
    bash("pnpm install", "Internal Error: Error when performing the request to https://registry.npmjs.org/pnpm/-/pnpm-9.1.0.tgz\n    at fetch (corepack/dist/lib/corepack.cjs:22882:11)"),
    bash("uv run pytest", "zsh: command not found: uv"),
    bash("pytest tests/test_export.py", "FAILED tests/test_export.py::test_csv - AssertionError"),
    bash("pnpm build", "ERR_PNPM_NO_SCRIPT  Missing script: build", true),
    { kind: "tool", name: "Read", detail: "x", result: "corepack", ok: false },
    bash("pnpm i", " ERR_PNPM_UNSUPPORTED_ENGINE  Unsupported environment (bad pnpm and/or Node.js version)"),
  ];
  assert.deepEqual(
    snags.hits(steps).map((h) => h.fp),
    ["pnpm · corepack", "uv · not found: uv", "pnpm · pnpm"],
  );
  assert.equal(snags.hits(steps)[1].line, "zsh: command not found: uv");
});

test("fold: two chats of a project raise it once per window; another project or one chat twice never", () => {
  const hit = [{ fp: "pnpm · corepack", tool: "pnpm", line: "corepack failed" }];
  let s = {};
  const at0 = Date.parse("2026-12-30T10:00:00Z");
  let r = snags.fold(s, { project: "web", runId: "t-1", at: at0, hits: hit });
  assert.deepEqual(r.raised, []);
  r = snags.fold((s = r.state), { project: "web", runId: "t-1", at: at0 + H, hits: hit });
  assert.deepEqual(r.raised, [], "the same chat twice is one chat");
  r = snags.fold((s = r.state), { project: "api", runId: "t-9", at: at0 + H, hits: hit });
  assert.deepEqual(r.raised, [], "another project's is its own");
  r = snags.fold((s = r.state), { project: "web", runId: "t-2", at: at0 + 2 * H, hits: hit });
  assert.deepEqual(r.raised.map((x) => [x.fp, x.chats]), [["pnpm · corepack", ["t-1", "t-2"]]]);
  r = snags.fold((s = r.state), { project: "web", runId: "t-3", at: at0 + 3 * H, hits: hit });
  assert.deepEqual(r.raised, [], "raised once per window");
  // Past the window: the old chats drop out, and two new ones raise it again.
  const later = at0 + snags.WINDOW + 4 * H;
  r = snags.fold((s = r.state), { project: "web", runId: "t-4", at: later, hits: hit });
  assert.deepEqual(r.raised, [], "the old chats have dropped out: one chat isn't enough");
  r = snags.fold((s = r.state), { project: "web", runId: "t-5", at: later + snags.WINDOW - 2 * H, hits: hit });
  assert.deepEqual(r.raised.map((x) => x.chats), [["t-4", "t-5"]]);
});

test("text: the orchestrator is asked to have it fixed once; your to-do says the same", () => {
  const r = { fp: "pnpm · corepack", chats: ["t-1", "t-2"], line: "corepack failed" };
  assert.equal(snags.text(r, { orchestrator: true }), '[harness] pnpm · corepack failed the same way in 2 chats of this project ("corepack failed"). Have one worker find the fix and propose a memory (or fix the project\'s setup), so the others stop working it out again.');
  assert.match(snags.text(r, { orchestrator: false }), /^Setup keeps failing: pnpm · corepack failed the same way in 2 chats/);
});
