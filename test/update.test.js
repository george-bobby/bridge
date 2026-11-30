/**
 * `scripts/update.sh plan`: what Check for Updates offers. A scratch clone of
 * a local bare origin, a fake latest-release JSON (BRIDGE_RELEASES_URL) and a
 * fake installed app (BRIDGE_APP_DST); nothing is fetched from GitHub and
 * nothing moves. macOS only (it reads the app's Info.plist with PlistBuddy).
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const script = path.join(__dirname, "..", "scripts", "update.sh");
const skip = process.platform !== "darwin" && "reads Info.plist with PlistBuddy";
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-update-")));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const origin = path.join(tmp, "origin.git");
const clone = path.join(tmp, "clone");
const app = path.join(tmp, "apps", "Bridge.app");
const releases = path.join(tmp, "latest.json");

function commit(msg) {
  fs.writeFileSync(path.join(clone, "server.txt"), msg);
  git(clone, "add", "server.txt");
  git(clone, "commit", "-qm", msg);
}

function setup() {
  git(tmp, "init", "-q", "--bare", "-b", "main", origin);
  git(tmp, "clone", "-q", origin, clone);
  git(clone, "checkout", "-qb", "main");
  commit("one");
  git(clone, "tag", "v1.9.0");
  commit("two");
  git(clone, "tag", "v1.10.0");
  git(clone, "push", "-q", "origin", "main", "--tags");
  git(clone, "reset", "-q", "--hard", "v1.9.0");
}

// A downloaded app: a version, no checkout baked in.
function installed(version) {
  fs.mkdirSync(path.join(app, "Contents"), { recursive: true });
  fs.writeFileSync(path.join(app, "Contents", "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>BridgeRoot</key><string></string>
</dict></plist>`);
}

function release(tag) {
  fs.writeFileSync(releases, JSON.stringify({ tag_name: tag, assets: [{ name: `Bridge-${tag.slice(1)}.dmg`, browser_download_url: `https://example.test/${tag}/Bridge.dmg` }] }));
}

function plan(url = `file://${releases}`) {
  const out = execFileSync("bash", [script, "plan"], {
    encoding: "utf8",
    env: { ...process.env, BRIDGE_ROOT: clone, BRIDGE_APP_DST: app, BRIDGE_RELEASES_URL: url, BRIDGE_PORT: "1" },
  });
  return JSON.parse(out);
}

test("an older downloaded app is offered the release's DMG and the clone's fast-forward to its tag", { skip }, () => {
  setup();
  installed("1.9.0");
  release("v1.10.0");
  const p = plan();
  assert.strictEqual(p.ok, true);
  assert.strictEqual(p.latest, "1.10.0");
  assert.strictEqual(p.current, "1.9.0");
  assert.strictEqual(p.newer, true);
  assert.strictEqual(p.install, "dmg");
  assert.strictEqual(p.dmg, "https://example.test/v1.10.0/Bridge.dmg");
  assert.strictEqual(p.merge, true);
  assert.strictEqual(p.behind, 1);
  assert.strictEqual(p.head, git(clone, "rev-parse", "v1.10.0"));
});

test("the same version is up to date once the clone sits at the tag", { skip }, () => {
  git(clone, "merge", "-q", "--ff-only", "v1.10.0");
  installed("1.10.0");
  const p = plan();
  assert.strictEqual(p.newer, false);
  assert.strictEqual(p.install, "");
  assert.strictEqual(p.merge, false);
  assert.match(p.reason, /already at v1\.10\.0/);
});

test("an app newer than the release isn't downgraded, and a clone past the tag isn't pulled", { skip }, () => {
  commit("three");
  installed("1.11.0");
  const p = plan();
  assert.strictEqual(p.newer, false);
  assert.strictEqual(p.install, "");
  assert.strictEqual(p.behind, 0);
});

test("a clone behind the release is newer even when the app is current, and stays put off main", { skip }, () => {
  git(clone, "reset", "-q", "--hard", "v1.9.0");
  installed("1.10.0");
  assert.strictEqual(plan().merge, true);
  git(clone, "checkout", "-qb", "alex/wip");
  const p = plan();
  assert.strictEqual(p.merge, false);
  assert.match(p.reason, /on branch alex\/wip/);
});

test("an unreachable release feed is an error, not an update", { skip }, () => {
  const p = plan(`file://${path.join(tmp, "missing.json")}`);
  assert.strictEqual(p.ok, false);
  assert.match(p.error, /couldn't reach/);
  assert.strictEqual(p.newer, false);
});
