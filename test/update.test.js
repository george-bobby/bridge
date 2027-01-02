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
const { execFileSync, spawn } = require("child_process");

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

// origin is https://github.com/acme/<name>.git, which git reads from remotes/<name>.git.
const remotes = path.join(tmp, "remotes");
function remote(name) {
  git(clone, "remote", "set-url", "origin", `https://github.com/acme/${name}.git`);
}

function setup() {
  git(tmp, "init", "-q", "--bare", "-b", "main", origin);
  git(tmp, "clone", "-q", origin, clone);
  fs.mkdirSync(remotes);
  for (const n of ["bridge", "open", "team"]) fs.symlinkSync(origin, path.join(remotes, `${n}.git`));
  git(clone, "config", `url.${remotes}/.insteadOf`, "https://github.com/acme/");
  remote("bridge");
  git(clone, "checkout", "-qb", "main");
  // What build.sh stamps: app/, scripts/ and package.json.
  for (const d of ["app", "scripts"]) {
    fs.mkdirSync(path.join(clone, d));
    fs.writeFileSync(path.join(clone, d, "x"), d);
  }
  fs.writeFileSync(path.join(clone, "package.json"), JSON.stringify({ version: "1.0.0" }));
  git(clone, "add", "app", "scripts", "package.json");
  commit("one");
  git(clone, "tag", "v1.9.0");
  commit("two");
  git(clone, "tag", "v1.10.0");
  git(clone, "push", "-q", "origin", "main", "--tags");
  git(clone, "reset", "-q", "--hard", "v1.9.0");
}

// A downloaded app (no checkout baked in), or a source build of `root` at its HEAD.
function installed(version, root = "") {
  const stamp = root ? ["app", "scripts", "package.json"].map((t) => git(root, "rev-parse", `HEAD:${t}`)).join("-") : "";
  fs.mkdirSync(path.join(app, "Contents"), { recursive: true });
  fs.writeFileSync(path.join(app, "Contents", "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>BridgeRoot</key><string>${root}</string>
  <key>BridgeSourceStamp</key><string>${stamp}</string>
</dict></plist>`);
}

function release(tag) {
  fs.writeFileSync(releases, JSON.stringify({ tag_name: tag, assets: [{ name: `Bridge-${tag.slice(1)}.dmg`, browser_download_url: `https://example.test/${tag}/Bridge.dmg` }] }));
}

// LAUNCHD_LABEL names no job, so a run that gets past its guards can't restart a real server.
// BRIDGE_GH is no gh at all unless a test hands it the fake (test/gh.js).
const { GH_TOKEN, GH_HOST, ...inherited } = process.env;
const env = (extra = {}) => ({ ...inherited, BRIDGE_ROOT: clone, BRIDGE_APP_DST: app, BRIDGE_RELEASES_URL: `file://${releases}`, BRIDGE_PORT: "1", LAUNCHD_LABEL: "bridge-test-no-such-job", BRIDGE_GH: path.join(tmp, "no-gh"), ...extra });
const fakeGh = path.join(tmp, "gh");
fs.writeFileSync(fakeGh, `#!/bin/sh\nexec "${process.execPath}" "${path.join(__dirname, "gh.js")}" "$@"\n`, { mode: 0o755 });

function plan(url = `file://${releases}`, extra = {}) {
  return JSON.parse(execFileSync("bash", [script, "plan"], { encoding: "utf8", env: env({ BRIDGE_RELEASES_URL: url, ...extra }) }));
}

const freePort = () =>
  new Promise((r) => {
    const l = require("net").createServer().listen(0, "127.0.0.1", () => {
      const p = l.address().port;
      l.close(() => r(p));
    });
  });

// A fake server, spawned (the plans run synchronously), once it answers.
async function up(url) {
  for (let i = 0; i < 50 && !(await fetch(url).then(() => true, () => false)); i++) await new Promise((r) => setTimeout(r, 100));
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

test("the same version is up to date once the clone sits at main", { skip }, () => {
  git(clone, "merge", "-q", "--ff-only", "v1.10.0");
  installed("1.10.0");
  const p = plan();
  assert.strictEqual(p.newer, false);
  assert.strictEqual(p.install, "");
  assert.strictEqual(p.merge, false);
  assert.match(p.reason, /already up to date with main/);
});

test("an app newer than the release isn't downgraded, and a clone past main isn't pulled", { skip }, () => {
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

test("a feed behind origin's newest release tag is an old answer, not up to date", { skip }, () => {
  release("v1.9.0");
  const p = plan();
  assert.strictEqual(p.ok, false);
  assert.match(p.error, /says the latest release is v1\.9\.0, but origin already has v1\.10\.0: that's an old copy \(BRIDGE_RELEASES_URL is set/);
  release("v1.10.0");
  assert.strictEqual(plan().ok, true);
  // A tag origin doesn't list (made here, never pushed) isn't a newer release.
  git(clone, "tag", "v1.11.0", "origin/main");
  assert.strictEqual(plan().ok, true);
  git(clone, "tag", "-d", "v1.11.0");
});

test("GitHub turning the check away says why: the hourly limit, a private repo, an outage, no network", { skip }, async (t) => {
  const reset = Math.floor(Date.now() / 1000) + 600;
  const port = await freePort();
  // A release-shaped body on every answer: the status decides, not the body.
  const body = JSON.stringify({ tag_name: "v1.10.0", assets: [{ name: "Bridge-1.10.0.dmg", browser_download_url: "https://example.test/v1.10.0/Bridge.dmg" }] });
  const fake = spawn(process.execPath, ["-e", `require("http").createServer((q, s) => {
    const [code, headers] = { "/ok": [200, { "x-ratelimit-remaining": "59", "x-ratelimit-reset": "${reset}" }], "/limited": [403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "${reset}" }], "/secondary": [403, { "retry-after": "60" }], "/private": [404, {}], "/down": [502, {}] }[q.url] || [500, {}];
    s.writeHead(code, { "content-type": "application/json", ...headers }).end(${JSON.stringify(body)});
  }).listen(${port}, "127.0.0.1")`], { stdio: "ignore" });
  t.after(() => fake.kill());
  await up(`http://127.0.0.1:${port}/`);
  const ok = plan(`http://127.0.0.1:${port}/ok`);
  assert.deepStrictEqual([ok.ok, ok.error, ok.latest, ok.dmg], [true, "", "1.10.0", "https://example.test/v1.10.0/Bridge.dmg"]);
  const error = (p) => plan(`http://127.0.0.1:${port}${p}`).error;
  const at = new Date(reset * 1000).toTimeString().slice(0, 5);
  assert.strictEqual(error("/limited"), `GitHub's hourly limit for requests without a sign-in is used up on this network; try again after ${at}`);
  assert.strictEqual(error("/secondary"), "GitHub turned the check away (HTTP 403); try again later");
  assert.match(error("/private"), /^GitHub has no release at .*: none is published, or the repo is private and gh isn't installed to sign in with$/);
  assert.match(plan(`http://127.0.0.1:${port}/private`, { BRIDGE_GH: "/usr/bin/false" }).error, /or the repo is private and gh isn't signed in \(gh auth login\)$/);
  assert.match(error("/down"), /^GitHub answered HTTP 502 for .*; try again later$/);
  fake.kill();
  await new Promise((r) => fake.once("exit", r));
  assert.match(error("/limited"), /^couldn't reach .*; check the connection and try again$/);
});

test("a source build rebuilds when only the version moved (a docs-only release), not otherwise", { skip }, () => {
  git(clone, "checkout", "-q", "main");
  git(clone, "merge", "-q", "--ff-only", "v1.10.0");
  installed("1.9.0", clone);
  const p = plan();
  assert.strictEqual(p.install, "build");
  assert.strictEqual(p.newer, true);
  installed("1.10.0", clone);
  assert.strictEqual(plan().install, "");
});

test("a run stops untouched when the checkout moved since the confirm", { skip }, () => {
  installed("1.9.0", clone);
  const head = git(clone, "rev-parse", "HEAD");
  assert.throws(
    () => execFileSync("bash", [script], { encoding: "utf8", stdio: "pipe", env: env({ BRIDGE_UPDATE_TAG: "v1.10.0", BRIDGE_UPDATE_HEAD: "0".repeat(40), BRIDGE_UPDATE_RESTART: "1" }) }),
    (e) => /changed since you confirmed/.test(e.stdout),
  );
  assert.strictEqual(git(clone, "rev-parse", "HEAD"), head);
});

test("a plan never rewrites a local tag that differs from origin's", { skip }, () => {
  const theirs = git(clone, "ls-remote", "origin", "refs/tags/v1.9.0").split(/\s/)[0];
  const ours = git(clone, "rev-parse", "v1.10.0^{commit}");
  git(clone, "tag", "-f", "v1.9.0", ours);
  plan();
  assert.strictEqual(git(clone, "rev-parse", "v1.9.0^{commit}"), ours);
  git(clone, "tag", "-f", "v1.9.0", theirs);
});

test("a failed DMG download leaves no temporary files behind", { skip }, () => {
  const scratch = fs.mkdtempSync(path.join(tmp, "tmpdir-"));
  installed("1.9.0");
  fs.writeFileSync(releases, JSON.stringify({ tag_name: "v1.10.0", assets: [{ name: "Bridge-1.10.0.dmg", browser_download_url: `file://${path.join(tmp, "no-such.dmg")}` }] }));
  const p = plan();
  assert.strictEqual(p.install, "dmg");
  assert.throws(
    () => execFileSync("bash", [script], { encoding: "utf8", stdio: "pipe", env: env({ TMPDIR: scratch, BRIDGE_UPDATE_TAG: "v1.10.0", BRIDGE_UPDATE_HEAD: p.head, BRIDGE_UPDATE_RESTART: p.restart ? "1" : "0" }) }),
    (e) => /couldn't download/.test(e.stdout),
  );
  assert.deepStrictEqual(fs.readdirSync(scratch), []);
});

test("only a change to what the server runs restarts it: an app or scripts release leaves it running", { skip }, async (t) => {
  git(clone, "checkout", "-q", "main");
  git(clone, "reset", "-q", "--hard", "v1.10.0");
  installed("1.10.0");
  // A server answering /api/state with the commit it started on.
  const headFile = path.join(tmp, "served-head");
  const serve = (rev) => fs.writeFileSync(headFile, git(clone, "rev-parse", rev));
  serve("v1.10.0");
  const port = await freePort();
  // And what changed on disk since it started (restart.stale): a file of names, one per line.
  const staleFile = path.join(tmp, "served-stale");
  fs.writeFileSync(staleFile, "");
  const fake = spawn(process.execPath, ["-e", `const fs = require("fs"); require("http").createServer((q, s) => s.end(JSON.stringify({ meta: { head: fs.readFileSync(${JSON.stringify(headFile)}, "utf8") }, restart: { stale: fs.readFileSync(${JSON.stringify(staleFile)}, "utf8").split("\\n").filter(Boolean) } }))).listen(${port}, "127.0.0.1")`], { stdio: "ignore" });
  t.after(() => fake.kill());
  await up(`http://127.0.0.1:${port}/api/state`);
  const cut = (tag, files) => {
    for (const f of files) {
      fs.mkdirSync(path.dirname(path.join(clone, f)), { recursive: true });
      fs.writeFileSync(path.join(clone, f), tag);
      git(clone, "add", f);
    }
    git(clone, "commit", "-qm", tag);
    git(clone, "tag", tag);
    git(clone, "push", "-q", "origin", "main", "--tags");
    release(tag);
  };
  const planAt = () => JSON.parse(execFileSync("bash", [script, "plan"], { encoding: "utf8", env: env({ BRIDGE_PORT: String(port) }) }));

  cut("v1.11.0", ["app/x", "scripts/build.sh", "bin/bridge", "prompts/worker.md", "hooks/guard.js", "package.json"]);
  git(clone, "reset", "-q", "--hard", "v1.10.0");
  let p = planAt();
  assert.strictEqual(p.serverUp, true);
  assert.strictEqual(p.merge, true);
  assert.strictEqual(p.restart, false, "app, scripts, bin, prompts and hooks need no restart");

  git(clone, "reset", "-q", "--hard", "v1.11.0");
  cut("v1.12.0", ["server/index.js"]);
  git(clone, "reset", "-q", "--hard", "v1.10.0");
  p = planAt();
  assert.strictEqual(p.restart, true, "the server's own code does");

  // A merge that changes only the server makes no release: the check still takes it, and restarts for it.
  git(clone, "reset", "-q", "--hard", "v1.12.0");
  serve("v1.12.0");
  fs.writeFileSync(path.join(clone, "server", "jobs.js"), "merged\n");
  git(clone, "add", "server/jobs.js");
  git(clone, "commit", "-qm", "server only");
  git(clone, "push", "-q", "origin", "main");
  git(clone, "reset", "-q", "--hard", "v1.12.0");
  installed("1.12.0");
  p = planAt();
  assert.deepStrictEqual([p.latest, p.merge, p.behind, p.newer, p.restart], ["1.12.0", true, 1, true, true]);
  assert.strictEqual(p.head, git(clone, "rev-parse", "origin/main"));

  // Up to date with main, but .env changed since the server started: the check restarts it.
  git(clone, "merge", "-q", "--ff-only", "origin/main");
  serve("HEAD");
  assert.strictEqual(planAt().restart, false);
  fs.writeFileSync(staleFile, ".env\n");
  assert.strictEqual(planAt().restart, true, "what changed on disk since it started");

  // A merge that changes only the job launchd runs it as (its ProcessType, say) restarts it too.
  fs.writeFileSync(staleFile, "");
  serve("HEAD");
  fs.mkdirSync(path.join(clone, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(clone, "scripts", "launchd.plist"), "job\n");
  git(clone, "add", "scripts/launchd.plist");
  git(clone, "commit", "-qm", "job only");
  git(clone, "push", "-q", "origin", "main");
  git(clone, "reset", "-q", "--hard", "HEAD~1");
  assert.strictEqual(planAt().restart, true, "the job launchd runs it as");
});

test("launchd runs the server unthrottled, as it does an app", () => {
  const plist = fs.readFileSync(path.join(__dirname, "..", "scripts", "launchd.plist"), "utf8");
  assert.match(plist, /<key>ProcessType<\/key>\s*<string>Interactive<\/string>/);
});

test("the check reads as gh's active account and says plainly whether it can see the repo", { skip }, async (t) => {
  const port = await freePort();
  // The token goes to GitHub only: this feed isn't GitHub, so a request carrying one gets a 400.
  const body = JSON.stringify({ tag_name: "v1.12.0", assets: [{ name: "Bridge-1.12.0.dmg", url: "https://api.example.test/assets/1", browser_download_url: "https://example.test/v1.12.0/Bridge.dmg" }] });
  const fake = spawn(process.execPath, ["-e", `require("http").createServer((q, s) => {
    const leaked = !!q.headers.authorization;
    s.writeHead(leaked ? 400 : 200, { "content-type": "application/json" }).end(leaked ? "{}" : ${JSON.stringify(body)});
  }).listen(${port}, "127.0.0.1")`], { stdio: "ignore" });
  t.after(() => fake.kill());
  await up(`http://127.0.0.1:${port}/`);
  const url = `http://127.0.0.1:${port}/latest`;
  const as = (name, gh = fakeGh) => {
    remote(name);
    return plan(url, { BRIDGE_GH: gh });
  };

  let p = as("bridge");
  assert.deepStrictEqual([p.ok, p.access, p.login, p.others], [false, "denied", "alex", ["alex-work"]]);
  assert.strictEqual(p.error, "gh's active account alex can't see acme/bridge (it's private, or gone), but alex-work can: run gh auth switch --user alex-work, then check again (git fetch origin works with the clone's own credentials, so git pull by hand still does)");

  p = as("secret");
  assert.strictEqual(p.access, "denied");
  assert.match(p.error, /nor can gh's other accounts: ask its owner to invite alex, or gh auth login as an account that can$/);

  p = as("team");
  assert.deepStrictEqual([p.ok, p.access, p.latest], [true, "private", "1.12.0"]);
  assert.strictEqual(p.note, "acme/team is private; gh's active account alex can read it");
  assert.strictEqual(p.dmg, "https://api.example.test/assets/1", "a private repo's DMG comes from its API URL");

  p = as("open");
  assert.deepStrictEqual([p.ok, p.access, p.dmg], [true, "public", "https://example.test/v1.12.0/Bridge.dmg"]);
  assert.strictEqual(p.note, "acme/open is public; checked as gh's active account alex");

  p = as("team", path.join(tmp, "no-gh"));
  assert.deepStrictEqual([p.ok, p.access], [true, "no-gh"]);
  assert.match(p.note, /^gh isn't installed/);

  // gh can read the repo but git can't fetch it: the plan says which side fails.
  fs.unlinkSync(path.join(remotes, "team.git"));
  t.after(() => fs.existsSync(path.join(remotes, "team.git")) || fs.symlinkSync(origin, path.join(remotes, "team.git")));
  p = as("team");
  assert.strictEqual(p.ok, true);
  assert.match(p.reason, /^git fetch origin failed \(.+\), though gh's alex can read acme\/team: git signs in to https on its own; gh auth setup-git has it sign in as gh's account$/);
  fs.symlinkSync(origin, path.join(remotes, "team.git"));
  remote("bridge");
});
