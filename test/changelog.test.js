/**
 * Settings › Docs › Changelog (GET /api/changelog, sources.changelog): Bridge's
 * merged PRs from its checkout's origin through the fake gh (test/gh.js), as
 * gh's active account and then its other accounts, newest first, descriptions
 * cleaned for reading, cached ten minutes.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-changelog-")));
const GH = path.join(tmp, "gh");
fs.writeFileSync(GH, `#!/bin/sh\nexec "${process.execPath}" "${path.join(__dirname, "gh.js")}" "$@"\n`, { mode: 0o755 });
const LOG = path.join(tmp, "gh.log");
Object.assign(process.env, { BRIDGE_DATA_DIR: path.join(tmp, "data"), BRIDGE_ENV_FILE: path.join(tmp, "none.env"), BRIDGE_GH: GH, FAKE_GH_LOG: LOG, BRIDGE_DEMO: "" });
delete process.env.GH_TOKEN;

const sources = require("../server/sources");
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** A checkout whose origin is `remote`. */
function checkout(name, remote) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  if (remote) execFileSync("git", ["remote", "add", "origin", remote], { cwd: dir });
  return dir;
}
const calls = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse).filter((c) => c.kind === "pr list") : []);

test("merged PRs newest first, read as the account that can see the repo, bodies cleaned", async () => {
  const root = checkout("ssh", "git@github.com:acme/bridge.git");
  const out = await sources.changelog({ root, refresh: true });
  assert.equal(out.repo, "acme/bridge");
  assert.deepEqual(out.prs.map((p) => p.number), [3, 2, 1], "newest merge first");
  assert.equal(typeof out.prs[0].mergedAt, "number");
  assert.ok(Math.abs(out.prs[0].mergedAt - (Date.now() / 1000 - 86400)) < 60, "epoch seconds");
  assert.deepEqual(Object.keys(out.prs[0]).sort(), ["body", "mergedAt", "number", "title", "url"]);
  assert.equal(out.prs[0].url, "https://github.com/acme/bridge/pull/3");
  assert.equal(out.prs[0].body, "- One\n- Two", "no Summary heading, Test plan or anything after it");
  assert.equal(out.prs[1].body, "A short paragraph.", "a Devin sign-off and the rule before it go");
  assert.equal(out.prs[2].body, "Plain words.", "a Co-Authored-By trailer goes");
  assert.deepEqual(calls().map((c) => c.as), ["alex", "alex-work"], "gh's active account first, then the one that can see it");
});

test("cached ten minutes; ?refresh reads again; an https origin works too", async () => {
  const root = checkout("https", "https://github.com/acme/bridge");
  fs.rmSync(LOG, { force: true });
  await sources.changelog({ root });
  assert.equal(calls().length, 2);
  await sources.changelog({ root });
  assert.equal(calls().length, 2, "served from the cache");
  await sources.changelog({ root, refresh: true });
  assert.equal(calls().length, 4);
});

test("no GitHub origin, or no account can see the repo: an error, never an empty list", async () => {
  await assert.rejects(sources.changelog({ root: checkout("none", ""), refresh: true }), /no GitHub origin/);
  await assert.rejects(sources.changelog({ root: checkout("gitlab", "https://gitlab.com/acme/bridge.git"), refresh: true }), /no GitHub origin/);
  await assert.rejects(sources.changelog({ root: checkout("hidden", "git@github.com:acme/secret.git"), refresh: true }), /Could not resolve to a Repository/);
});
