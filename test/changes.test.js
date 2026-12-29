/**
 * Source Control for an orchestrator's checkout: ahead/behind, the commit
 * graph, fetch, fast-forward-only pull and sync, against a scratch remote;
 * and the Details panel's PR activity, through a fake gh.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-changes-")));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
// A scratch data dir and no .env: the checkout's own (its identity.json's login
// shell PATH, its EXTRA_PATH) would pick a real gh over the fakes below.
process.env.BRIDGE_DATA_DIR = path.join(tmp, "data");
process.env.BRIDGE_ENV_FILE = path.join(tmp, "none.env");
const env = require("../server/env");
const changes = require("../server/changes");

const ID = ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main"];
const git = (cwd, ...a) => execFileSync("git", [...ID, ...a], { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
const commit = (cwd, file, text, msg) => {
  fs.writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", msg);
};
const configure = (dir) => {
  for (const [k, v] of [["user.email", "t@t"], ["user.name", "t"], ["commit.gpgsign", "false"]]) git(dir, "config", k, v);
};

test("graph, fetch, fast-forward pull, refusal on divergence, and sync", async () => {
  const origin = path.join(tmp, "origin.git");
  git(tmp, "init", "-q", "--bare", "-b", "main", origin);
  const a = path.join(tmp, "a");
  const b = path.join(tmp, "b");
  git(tmp, "clone", "-q", origin, a);
  configure(a);
  commit(a, "one.txt", "1\n", "first");
  git(a, "push", "-q", "-u", "origin", "main");
  git(tmp, "clone", "-q", origin, b);
  configure(b);
  commit(b, "two.txt", "2\n", "second from b");
  git(b, "push", "-q");

  // Fetch sees b's commit: one behind, and the graph shows it under origin/main.
  let st = await changes.fetchRemote(a);
  assert.strictEqual(st.behind, 1);
  assert.strictEqual(st.unpushed, 0);
  const g = await changes.graph(a);
  assert.strictEqual(g.commits[0].subject, "second from b");
  assert.deepStrictEqual(g.commits[0].refs, [{ name: "origin/main", kind: "remote", head: false }]);
  assert.strictEqual(g.commits[1].head, true);
  assert.deepStrictEqual(g.commits[1].refs, [{ name: "main", kind: "branch", head: true }]);
  assert.deepStrictEqual(g.commits[0].parents, [g.commits[1].sha]);

  st = await changes.pull(a);
  assert.strictEqual(st.behind, 0);
  assert.ok(fs.existsSync(path.join(a, "two.txt")), "fast-forwarded");

  // Diverged: pull refuses rather than merging or rebasing, and nothing moves.
  commit(b, "three.txt", "3\n", "third from b");
  git(b, "push", "-q");
  commit(a, "local.txt", "x\n", "local work");
  const before = git(a, "rev-parse", "HEAD");
  await assert.rejects(changes.pull(a), /can't fast-forward/);
  assert.strictEqual(git(a, "rev-parse", "HEAD"), before);
  await assert.rejects(changes.sync(a), /can't fast-forward/, "sync stops at the pull: it never force-pushes");

  // Ahead only: sync pushes.
  git(a, "reset", "-q", "--hard", "origin/main");
  commit(a, "four.txt", "4\n", "fourth from a");
  st = await changes.sync(a);
  assert.strictEqual(st.unpushed, 0);
  assert.strictEqual(git(b, "ls-remote", "origin", "main").split("\t")[0], git(a, "rev-parse", "HEAD"));

  assert.match(await changes.show(a, st.commits[0].sha), /fourth from a/);
  await assert.rejects(changes.show(a, "HEAD; rm -rf /"), /not a commit id/);
});

test("ref names: remote vs a local branch with a slash, tags, other local branches left off", () => {
  const c = changes.shapeCommit(
    ["f".repeat(40), "fffffff", "a b", "HEAD -> refs/heads/alex/web-1, refs/remotes/origin/main, refs/remotes/origin/HEAD, refs/heads/other, tag: refs/tags/v1", "Subject", "Alex", "1700000000"].join("\x1f"),
  );
  assert.deepStrictEqual(c.refs, [
    { name: "alex/web-1", kind: "branch", head: true },
    { name: "origin/main", kind: "remote", head: false },
    { name: "v1", kind: "tag", head: false },
  ]);
  assert.deepStrictEqual(c.parents, ["a", "b"]);
  assert.strictEqual(c.head, true);
});

test("diff: an untracked file shows as added, but a linked folder can't lead out of the checkout", async () => {
  const dir = path.join(tmp, "difflinks");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  git(dir, "init", "-q");
  configure(dir);
  commit(dir, "README.md", "x\n", "init");
  fs.writeFileSync(path.join(dir, "src", "new.ts"), "export const a = 1;\n");
  assert.match(await changes.diff(dir, "src/new.ts"), /^\+\+\+ b\/src\/new\.ts\n@@ -0,0 \+1,2 @@\n\+export const a = 1;/m);
  const outside = path.join(tmp, "outside-secrets");
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "token.txt"), "s3cret\n");
  fs.symlinkSync(outside, path.join(dir, "linked"));
  assert.equal(await changes.diff(dir, "linked/token.txt"), "", "nothing read through the link");
  fs.symlinkSync(path.join(outside, "token.txt"), path.join(dir, "file-link.txt"));
  assert.equal(await changes.diff(dir, "file-link.txt"), "", "nor through a linked file");
  await assert.rejects(changes.diff(dir, "../outside-secrets/token.txt"), /outside the working folder/);
});

test("PR activity reads as the project's account, and a refusal comes back as one sentence with its fix", async (t) => {
  const bin = path.join(tmp, "fake-gh");
  const log = path.join(tmp, "fake-gh.log");
  fs.mkdirSync(bin, { recursive: true });
  const view = JSON.stringify({ number: 7, title: "Seven", url: "https://github.com/acme/web/pull/7", state: "OPEN", comments: [], reviews: [], statusCheckRollup: [] });
  const walled = "GraphQL: Although you appear to have the correct authorization credentials, the `globex` organization has an IP allow list enabled, and your IP address is not permitted to access this resource. (repository)";
  const script = [
    "#!/bin/sh",
    `echo "$GH_TOKEN|$1 $2" >> '${log}'`,
    'case "$*" in',
    `  "auth status --json hosts") echo '{"hosts":{"github.com":[{"login":"alex","active":true,"state":"success"},{"login":"alex-work","active":false,"state":"success"}]}}' ;;`,
    '  "auth token --user alex-work --hostname github.com") echo tok-work ;;',
    '  "auth token --user alex --hostname github.com") echo tok-alex ;;',
    `  "pr view https://github.com/acme/web/pull/9 --json "*) echo "GraphQL: Could not resolve to a PullRequest with the number of 9. (repository.pullRequest)" >&2; exit 1 ;;`,
    `  *globex*) echo '${walled}' >&2; exit 1 ;;`,
    '  "pr view https://github.com/acme/web/pull/7 --json "*)',
    `    if [ "$GH_TOKEN" = tok-work ]; then echo '${view}'; else echo "GraphQL: Could not resolve to a Repository with the name 'acme/web'. (repository)" >&2; exit 1; fi ;;`,
    "  *) exit 1 ;;",
    "esac",
  ];
  fs.writeFileSync(path.join(bin, "gh"), script.join("\n") + "\n", { mode: 0o755 });
  const saved = [env.extraPath, env.shellPath, process.env.PATH];
  t.after(() => ([env.extraPath, env.shellPath, process.env.PATH] = saved));
  env.extraPath = bin;
  env.shellPath = "";

  await assert.rejects(changes.activity("https://github.com/globex/api/pull/12"), (e) => {
    assert.match(e.message, /^globex allows only listed IP addresses, and this Mac's isn't one\. Put a gh wrapper .* first on your login shell's PATH, then restart the server\.$/);
    return true;
  });
  await assert.rejects(changes.activity("https://github.com/acme/web/pull/7", { account: { login: "alex", host: "github.com" } }), /^Error: alex can't see #7 in acme\/web, or it doesn't exist\. In Settings › Projects/);
  const { pr } = await changes.activity("https://github.com/acme/web/pull/7", { account: { login: "alex-work", host: "github.com" } });
  assert.deepStrictEqual([pr.number, pr.title], [7, "Seven"]);
  const calls = fs.readFileSync(log, "utf8");
  assert.ok(calls.includes("tok-work|pr view"), "read with the project's token");
  // No account on the project: gh's accounts in turn, as the GitHub page reads them all.
  fs.writeFileSync(log, "");
  const any = await changes.activity("https://github.com/acme/web/pull/7", { refresh: true });
  assert.strictEqual(any.pr.number, 7);
  assert.deepStrictEqual(fs.readFileSync(log, "utf8").split("\n").filter((l) => l.includes("pr view")).map((l) => l.split("|")[0]), ["tok-alex", "tok-work"], "the active account first, then the one that can see it");
  await assert.rejects(changes.activity("https://github.com/acme/web/pull/9"), /^Error: None of gh's accounts \(alex, alex-work\) can see #9 in acme\/web/);
  assert.ok(!calls.includes("auth switch"));

  env.extraPath = path.join(tmp, "nothing-here");
  env.shellPath = "";
  process.env.PATH = "/nonexistent";
  await assert.rejects(changes.activity("https://github.com/acme/web/pull/8"), /Bridge can't find gh\. Install it or add its folder to your login shell's PATH, then restart the server\./);
  await assert.rejects(changes.activity("https://example.com/acme/web/pull/8"), /isn't a GitHub pull request link/);
});

test("Source Control commits, syncs and opens PRs as each project's account, and stops when gh can't sign in as it", async (t) => {
  // The fake gh's accounts (test/gh.js), as BRIDGE_GH and on EXTRA_PATH: alex is gh's active one. A `git`
  // first on PATH logs whose token each network command carries, then sends github.com/acme/web to a local bare repo.
  const fakes = path.join(tmp, "gh-accounts");
  const gh = path.join(fakes, "gh");
  fs.mkdirSync(fakes);
  fs.writeFileSync(gh, `#!/bin/sh\nexec "${process.execPath}" "${path.join(__dirname, "gh.js")}" "$@"\n`, { mode: 0o755 });
  const bin = path.join(tmp, "net");
  const log = path.join(tmp, "net.log");
  const bare = path.join(tmp, "web.git");
  git(tmp, "init", "-q", "--bare", "-b", "main", bare);
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, "git"),
    [
      "#!/bin/sh",
      'case "$GH_TOKEN" in tok-work) who=alex-work ;; tok-alex) who=alex ;; signed-out) who=signed-out ;; "") who=none ;; *) who=other ;; esac',
      `case "$1" in fetch|push|ls-remote) echo "$who $1" >> '${log}'; exec '${real}' -c 'url.${bare}.insteadOf=https://github.com/acme/web.git' "$@" ;; esac`,
      `exec '${real}' "$@"`,
    ].join("\n") + "\n",
    { mode: 0o755 },
  );
  const saved = [process.env.PATH, process.env.BRIDGE_GH, process.env.FAKE_GH_LOG, env.extraPath, env.shellPath];
  t.after(() => ([process.env.PATH, process.env.BRIDGE_GH, process.env.FAKE_GH_LOG, env.extraPath, env.shellPath] = saved));
  Object.assign(process.env, { PATH: `${bin}:${process.env.PATH}`, BRIDGE_GH: gh, FAKE_GH_LOG: path.join(tmp, "gh-accounts.log") });
  [env.extraPath, env.shellPath] = [fakes, ""];
  const ran = () => fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
  const clone = (name) => {
    const dir = path.join(tmp, name);
    git(tmp, "clone", "-q", bare, dir);
    configure(dir);
    git(dir, "remote", "set-url", "origin", "https://github.com/acme/web.git");
    return dir;
  };

  const work = { login: "alex-work", host: "github.com", name: "Alex Work", email: "42+alex-work@users.noreply.github.com" };
  const mine = { login: "alex", host: "github.com", name: "Alex Rivera", email: "alex@example.com" };
  const a = clone("project-work");
  fs.writeFileSync(path.join(a, "a.txt"), "a\n");
  await changes.commit(a, "from work", work);
  assert.equal(git(a, "log", "-1", "--format=%an <%ae> / %cn <%ce>"), "Alex Work <42+alex-work@users.noreply.github.com> / Alex Work <42+alex-work@users.noreply.github.com>");
  await changes.push(a, work);
  const b = clone("project-mine");
  fs.writeFileSync(path.join(b, "b.txt"), "b\n");
  await changes.commit(b, "from mine", mine);
  assert.equal(git(b, "log", "-1", "--format=%ae"), "alex@users.noreply.github.com", "noreply, never the profile's email");
  await changes.sync(b, mine);
  await changes.fetchRemote(a, work);
  await changes.pull(a, work);
  assert.ok(fs.existsSync(path.join(a, "b.txt")), "pulled through the fake network");
  assert.deepEqual(ran(), ["alex-work push", "alex fetch", "alex push", "alex-work fetch", "alex-work fetch"], "each project's own account, never the other's or gh's active one");
  assert.equal(await changes.openPr(a, { title: "T", body: "B" }, work), "https://github.com/acme/web/pull/99");
  assert.match(fs.readFileSync(process.env.FAKE_GH_LOG, "utf8"), /"as":"alex-work","kind":"pr create"/);

  // gh signed out of the project's account: commits still run, anything that reaches GitHub stops and says why.
  const ghost = { login: "ghost", host: "github.com", name: "Ghost", email: "" };
  fs.writeFileSync(path.join(a, "c.txt"), "c\n");
  await changes.commit(a, "as ghost", ghost);
  assert.equal(git(a, "log", "-1", "--format=%ae"), "ghost@users.noreply.github.com");
  fs.writeFileSync(log, "");
  for (const step of [changes.push, changes.fetchRemote, changes.pull, changes.sync, (d, g) => changes.openPr(d, { title: "T" }, g), (d, g) => changes.activity("https://github.com/acme/web/pull/7", { account: g })]) {
    await assert.rejects(step(a, ghost), /This project's GitHub account, ghost, isn't signed in to gh on github\.com, and Bridge won't use another one/);
  }
  assert.deepEqual(ran(), [], "nothing reached the network as anyone else");
  assert.doesNotMatch(fs.readFileSync(process.env.FAKE_GH_LOG, "utf8"), /"as":"alex"/);
});
