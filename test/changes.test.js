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
const accounts = require("../server/accounts");

const ID = ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main"];
const git = (cwd, ...a) => execFileSync("git", [...ID, ...a], { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
const commit = (cwd, file, text, msg) => {
  fs.writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", msg);
};
// No auto maintenance: after a commit of many files git repacks in the background, and a commit racing it can't read HEAD.
const configure = (dir) => {
  for (const [k, v] of [["user.email", "t@t"], ["user.name", "t"], ["commit.gpgsign", "false"], ["maintenance.auto", "false"], ["gc.auto", "0"]]) git(dir, "config", k, v);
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

  assert.strictEqual((await changes.show(a, st.commits[0].sha)).subject, "fourth from a");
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

test("PR activity strips HTML comments and hides entries left empty", () => {
  const pr = changes.shapeActivity({
    number: 7,
    title: "Seven",
    url: "https://github.com/acme/web/pull/7",
    state: "OPEN",
    comments: [
      { author: { login: "coderabbitai" }, body: "<!-- coderabbit-ai-generated:v1 -->\nUseful summary", createdAt: "2026-12-30T08:00:00Z" },
      { author: { login: "coderabbitai" }, body: "<!-- This is an auto-generated comment: summarize by coderabbit.ai -->", createdAt: "2026-12-30T08:01:00Z" },
    ],
    reviews: [{ author: { login: "coderabbitai" }, state: "COMMENTED", body: "<!-- review metadata -->", submittedAt: "2026-12-30T08:02:00Z" }],
    statusCheckRollup: [],
  }, [{ user: { login: "reviewer" }, body: "Keep this\n<!-- hidden marker -->", created_at: "2026-12-30T08:03:00Z" }]);
  assert.deepEqual(pr.conversation.map((c) => c.body), ["Useful summary", "Keep this"]);
  assert.equal(pr.reviewers[0].author, "coderabbitai", "an empty review body still contributes its verdict");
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

test("a picked commit: message, files and its PR read as the project's account, never a whole patch", async (t) => {
  const repo = path.join(tmp, "shop");
  fs.mkdirSync(path.join(repo, "src", "a"), { recursive: true });
  fs.mkdirSync(path.join(repo, "src", "b"), { recursive: true });
  git(tmp, "init", "-q", "-b", "main", repo);
  configure(repo);
  git(repo, "remote", "add", "origin", "git@github.com:acme/shop.git");
  commit(repo, "README.md", "# Shop\n", "Start the shop");
  const root = git(repo, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(repo, "src", "a", "index.ts"), "export const a = 1;\n".repeat(3));
  fs.writeFileSync(path.join(repo, "src", "b", "index.ts"), "export const b = 2;\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "Grid rows (#12)\n\nRows render lazily.\n\nCo-authored-by: Maya Chen <maya@example.com>\nSigned-off-by: t <t@t>");
  const rows = git(repo, "rev-parse", "HEAD");
  git(repo, "mv", "src/a/index.ts", "src/a/main.ts");
  fs.appendFileSync(path.join(repo, "src", "a", "main.ts"), "export const c = 3;\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "Name the grid's entry main\n\nA 72-column wrap broke\nthis sentence.\n\n- a list\n- keeps its lines");
  const renamed = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-qb", "feature");
  commit(repo, "feature.txt", "f\n", "A feature");
  git(repo, "checkout", "-q", "main");
  git(repo, "merge", "-q", "--no-ff", "-m", "Merge feature", "feature");
  const merge = git(repo, "rev-parse", "HEAD");
  fs.mkdirSync(path.join(repo, "gen"));
  for (let i = 0; i < 1200; i++) fs.writeFileSync(path.join(repo, "gen", `f${i}.ts`), `export const v${i} = ${i};\n`);
  fs.writeFileSync(path.join(repo, "huge.txt"), "x".repeat(120) + "\n".repeat(1) + ("y".repeat(99) + "\n").repeat(3000));
  fs.writeFileSync(path.join(repo, "cjk.txt"), "中\n".repeat(50_000));
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "Generate the client");
  const big = git(repo, "rev-parse", "HEAD");
  commit(repo, "notes.txt", "n\n".repeat(5), "Add notes");
  git(repo, "mv", "notes.txt", "notes.md");
  fs.appendFileSync(path.join(repo, "notes.md"), "more notes\n");
  fs.mkdirSync(path.join(repo, "notes.txt"));
  fs.writeFileSync(path.join(repo, "notes.txt", "extra.txt"), "e".repeat(99) + "\n".repeat(1) + ("e".repeat(99) + "\n").repeat(3000));
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "Move the notes, and a folder where they were");
  const moved2 = git(repo, "rev-parse", "HEAD");
  commit(repo, "local.txt", "l\n", "Only here");
  const local = git(repo, "rev-parse", "HEAD");
  git(repo, "mv", "local.txt", "kept.txt");
  git(repo, "commit", "-qm", "Rename the local note");
  const pure = git(repo, "rev-parse", "HEAD");
  git(repo, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},old-sub`);
  git(repo, "commit", "-qm", "Add a submodule");
  git(repo, "update-index", "--force-remove", "old-sub");
  git(repo, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},new-sub`);
  git(repo, "commit", "-qm", "Move the submodule");
  const subMoved = git(repo, "rev-parse", "HEAD");

  // A fake gh: each account's token, and per commit the PRs GitHub ties to it, seen only by tokens in `seen`.
  const bin = path.join(tmp, "fake-gh-show");
  const log = path.join(tmp, "fake-gh-show.log");
  const answers = path.join(tmp, "fake-gh-show.json");
  fs.mkdirSync(bin, { recursive: true });
  const pr = (number, state, o = {}) => ({ number, title: `PR ${number}`, body: "", html_url: `https://github.com/acme/shop/pull/${number}`, state, merged_at: null, draft: false, user: { login: "alex" }, head: { ref: `b${number}` }, base: { ref: "main" }, ...o });
  const answer = (patch) => fs.writeFileSync(answers, JSON.stringify({ ...JSON.parse(fs.readFileSync(answers, "utf8")), ...patch }));
  fs.writeFileSync(
    answers,
    JSON.stringify({
      active: "alex",
      signedOut: [],
      [rows]: { seen: ["tok-work", ""], pulls: [pr(15, "open"), pr(12, "closed", { merged_at: "2026-01-01T00:00:00Z", merge_commit_sha: rows, body: "Rows render lazily.\r\n\r\n- [x] unit\r\n- [ ] e2e\r\n\r\n<!-- template -->\r\n<details><summary>Numbers</summary>\r\n\r\n60 fps\r\n</details>\r\n\r\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\r\n\r\nCo-Authored-By: Claude <noreply@anthropic.com>" })] },
      [root]: { seen: ["tok-work"], pulls: [] },
      [renamed]: { seen: ["tok-work"], pulls: [], sleep: 1200 },
      [merge]: { seen: ["tok-work"], pulls: [pr(20, "closed", { merged_at: "2026-01-02T00:00:00Z", merge_commit_sha: merge })] },
      [big]: { seen: ["tok-work"], pulls: [] },
    }),
  );
  const script = `#!${process.execPath}
const fs = require("fs");
const a = process.argv.slice(2);
const token = process.env.GH_TOKEN || "";
fs.appendFileSync(${JSON.stringify(log)}, token + "|" + a.join(" ") + "\\n");
const state = JSON.parse(fs.readFileSync(${JSON.stringify(answers)}, "utf8"));
if (a[0] === "auth" && a[1] === "status") {
  process.stdout.write(JSON.stringify({ hosts: { "github.com": ["alex", "alex-work"].map((login) => ({ login, active: login === state.active, state: "success" })) } }));
} else if (a[0] === "auth" && a[1] === "token") {
  const user = a[a.indexOf("--user") + 1];
  const t = { alex: "tok-alex", "alex-work": "tok-work" }[user];
  if (!t || state.signedOut.includes(user)) process.exit(1);
  process.stdout.write(t + "\\n");
} else if (a[0] === "api") {
  const m = a[1].match(/^repos\\/acme\\/shop\\/commits\\/([0-9a-f]+)\\/pulls$/);
  const ans = m && JSON.parse(fs.readFileSync(${JSON.stringify(answers)}, "utf8"))[m[1]];
  if (!ans) { process.stderr.write("gh: No commit found for SHA: " + (m ? m[1] : "") + " (HTTP 422)\\n"); process.exit(1); }
  if (!ans.seen.includes(token)) { process.stderr.write("gh: Not Found (HTTP 404)\\n"); process.exit(1); }
  setTimeout(() => process.stdout.write(JSON.stringify(ans.pulls)), ans.sleep || 0);
} else process.exit(1);
`;
  fs.writeFileSync(path.join(bin, "gh"), script, { mode: 0o755 });
  const saved = [env.extraPath, env.shellPath, process.env.GH_TOKEN, process.env.BRIDGE_GH, Date.now];
  t.after(() => {
    [env.extraPath, env.shellPath, , , Date.now] = saved;
    for (const [k, v] of [["GH_TOKEN", saved[2]], ["BRIDGE_GH", saved[3]]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  env.extraPath = bin;
  env.shellPath = "";
  delete process.env.GH_TOKEN;
  process.env.BRIDGE_GH = path.join(bin, "gh");
  const work = { login: "alex-work", host: "github.com" };
  const calls = () => fs.readFileSync(log, "utf8").split("\n").filter((l) => l.includes("|api "));

  // The merged PR whose squash commit this is, over an open one that carries it; description cleaned, trailers out.
  const [c, again] = await Promise.all([changes.show(repo, rows, work), changes.show(repo, rows, work)]);
  assert.strictEqual(calls().length, 1, "one read for two looks at once");
  assert.deepStrictEqual(again, c);
  assert.deepStrictEqual([c.sha, c.subject, c.body, c.coAuthors, c.author], [rows, "Grid rows (#12)", "Rows render lazily.", ["Maya Chen"], git(repo, "log", "-1", "--format=%aN", rows)]);
  assert.deepStrictEqual(c.github.pr, { number: 12, title: "PR 12", body: "Rows render lazily.\n\n- ☑ unit\n- ☐ e2e\n\n**Numbers**\n\n60 fps", url: "https://github.com/acme/shop/pull/12", files: "https://github.com/acme/shop/pull/12/files", state: "merged", draft: false, author: "alex", branch: "b12", base: "main" });
  assert.deepStrictEqual([c.github.state, c.github.repo, c.github.url], ["pr", "acme/shop", `https://github.com/acme/shop/commit/${rows}`]);
  assert.deepStrictEqual(c.files, [
    { path: "src/a/index.ts", kind: "added", additions: 3, deletions: 0 },
    { path: "src/b/index.ts", kind: "added", additions: 1, deletions: 0 },
  ]);
  assert.deepStrictEqual([c.filesTotal, c.counted, c.additions, c.deletions], [2, true, 4, 0]);
  assert.ok(!("diff" in c), "no patch until a file is opened");
  assert.ok(calls().every((l) => l.startsWith("tok-work|")), "read with the project's account's token");

  // The project's account can't see the repo: said so, and no other account is tried.
  fs.writeFileSync(log, "");
  const blind = await changes.show(repo, rows, { login: "alex", host: "github.com" });
  assert.deepStrictEqual([blind.github.state, blind.github.error, blind.github.url], ["error", "alex can't see acme/shop on github.com. In Settings › Projects, pick a GitHub account that can.", ""]);
  assert.deepStrictEqual(calls().map((l) => l.split("|")[0]), ["tok-alex"]);
  // No account: gh's active account, pinned for the read too, and its answer is kept as that account's.
  fs.writeFileSync(log, "");
  answer({ active: "alex-work" });
  await accounts.list({ refresh: true });
  assert.strictEqual((await changes.show(repo, rows, null)).github.pr.number, 12);
  assert.strictEqual((await changes.show(repo, rows, null)).github.pr.number, 12);
  assert.deepStrictEqual(calls().map((l) => l.split("|")[0]), ["tok-work"], "read once, as the active account");
  answer({ active: "alex" });
  await accounts.list({ refresh: true });
  assert.strictEqual((await changes.show(repo, rows, null)).github.error, "alex can't see acme/shop on github.com. In Settings › Projects, give this project a GitHub account that can.");
  assert.deepStrictEqual(calls().map((l) => l.split("|")[0]), ["tok-work", "tok-alex"], "another active account reads it again, as itself");
  // gh signed out of the project's account: said so, and nothing is read as another.
  fs.writeFileSync(log, "");
  const ghost = await changes.show(repo, rows, { login: "ghost", host: "github.com" });
  assert.match(ghost.github.error, /This project's GitHub account, ghost, isn't signed in to gh on github\.com, and Bridge won't use another one/);
  assert.strictEqual(calls().length, 0);
  // The project's account signed out after its PR was cached (the token's cache gone too): said so, not the cached PR.
  answer({ signedOut: ["alex-work"] });
  Date.now = () => saved[4]() + 6 * 60_000;
  assert.match((await changes.show(repo, rows, work)).github.error, /This project's GitHub account, alex-work, isn't signed in to gh on github\.com/);
  Date.now = saved[4];
  answer({ signedOut: [] });
  await accounts.tokenFor("alex-work");
  // An account on another host is never used for github.com.
  fs.writeFileSync(log, "");
  const elsewhere = await changes.show(repo, rows, { login: "alex-work", host: "ghe.acme.dev" });
  assert.match(elsewhere.github.error, /alex-work, is on ghe\.acme\.dev, and this checkout's remote is on github\.com/);
  assert.strictEqual(calls().length, 0);

  // GitHub has the commit and no PR: a link to the commit. Not there yet: no link at all.
  const first = await changes.show(repo, root, work);
  assert.deepStrictEqual([first.github.state, first.github.url, first.parents], ["none", `https://github.com/acme/shop/commit/${root}`, []]);
  assert.deepStrictEqual(first.files, [{ path: "README.md", kind: "added", additions: 1, deletions: 0 }]);
  const mine = await changes.show(repo, local, work);
  assert.deepStrictEqual([mine.github.state, mine.github.url, mine.github.pr], ["local", "", undefined]);
  // Pushed (or a PR opened, merged): what GitHub said about every commit is read again.
  answer({ [local]: { seen: ["tok-work"], pulls: [] } });
  assert.strictEqual((await changes.show(repo, local, work)).github.state, "local", "kept a minute");
  changes.forget([]);
  assert.strictEqual((await changes.show(repo, local, work)).github.state, "none");

  // A rename keeps its old path; a merge lists what it brought in against its first parent.
  const moved = await changes.show(repo, renamed, work, { wait: 200 });
  assert.deepStrictEqual(moved.files, [{ path: "src/a/main.ts", from: "src/a/index.ts", kind: "renamed", additions: 1, deletions: 0 }]);
  assert.strictEqual(moved.body, "A 72-column wrap broke this sentence.\n\n- a list\n- keeps its lines");
  assert.deepStrictEqual([moved.github.state, moved.github.late], ["error", true], "a slow GitHub doesn't hold the commit back");
  // A look willing to wait joins the read still going (its gh answers in 1.2s); then a quick look finds it kept.
  assert.strictEqual((await changes.show(repo, renamed, work, { wait: 60_000 })).github.state, "none");
  assert.strictEqual((await changes.show(repo, renamed, work, { wait: 200 })).github.state, "none", "its answer is kept for the next look");
  assert.strictEqual(calls().filter((l) => l.includes(renamed)).length, 1, "read once for all three looks");
  const merged = await changes.show(repo, merge, work);
  assert.deepStrictEqual([merged.parents.length, merged.files.map((f) => f.path), merged.github.pr.number], [2, ["feature.txt"], 20]);

  // A commit past SHOW_FILES lists the first ones only, without line counts.
  const t0 = Date.now();
  const gen = await changes.show(repo, big, work);
  assert.deepStrictEqual([gen.files.length, gen.filesTotal, gen.counted, gen.additions], [1000, 1202, false, 0]);
  assert.ok(gen.files.every((f) => !("additions" in f)));
  assert.ok(Date.now() - t0 < 5000, `${Date.now() - t0} ms`);

  // One file's patch on demand: a rename with its old path, a root commit, and a cut for a huge one.
  assert.match((await changes.showFile(repo, renamed, "src/a/main.ts", "src/a/index.ts")).diff, /^diff --git a\/src\/a\/index\.ts b\/src\/a\/main\.ts\n[\s\S]*^\+export const c = 3;$/m);
  assert.match((await changes.showFile(repo, root, "README.md")).diff, /^\+\+\+ b\/README\.md\n@@ -0,0 \+1 @@\n\+# Shop$/m);
  const huge = await changes.showFile(repo, big, "huge.txt");
  assert.deepStrictEqual([huge.cut, huge.diff.length], [true, 200_000]);
  const cjk = await changes.showFile(repo, big, "cjk.txt");
  assert.ok(cjk.cut && Buffer.byteLength(cjk.diff) <= 200_000 && Buffer.byteLength(cjk.diff) > 199_990 && !cjk.diff.includes("\uFFFD"), "cut at 200 KB of bytes, on a whole character");
  const pair = await changes.showFile(repo, moved2, "notes.md", "notes.txt");
  assert.match(pair.diff, /^diff --git a\/notes\.txt b\/notes\.md\n[\s\S]*^\+more notes$/m);
  assert.ok(!pair.cut && !pair.diff.includes("extra"), "only the renamed pair, not the 300 KB file now under its old name");
  assert.deepStrictEqual(await changes.showFile(repo, pure, "kept.txt", "local.txt"), { diff: "rename from local.txt\nrename to kept.txt\n", cut: false });
  // A submodule's commits aren't in this repository: its rename is read by path.
  assert.deepStrictEqual((await changes.show(repo, subMoved, work)).files, [{ path: "new-sub", from: "old-sub", kind: "renamed", additions: 0, deletions: 0 }]);
  assert.match((await changes.showFile(repo, subMoved, "new-sub", "old-sub")).diff, /^rename from old-sub\nrename to new-sub$/m);
  assert.deepStrictEqual(await changes.showFile(repo, rows, ":(glob)**"), { diff: "", cut: false }, "pathspec magic is a literal name");
  await assert.rejects(changes.show(repo, "HEAD; rm -rf /"), /not a commit id/);
  await assert.rejects(changes.show(repo, "abcdef1234"), /This checkout has no commit abcdef1234/);

  // Off GitHub: what git has, and gh is never asked.
  fs.writeFileSync(log, "");
  git(repo, "remote", "set-url", "origin", "https://gitlab.com/acme/shop.git");
  const lab = await changes.show(repo, rows, work);
  assert.deepStrictEqual([lab.github, lab.remote, lab.hasRemote, lab.subject], [null, "gitlab.com", true, "Grid rows (#12)"]);
  git(repo, "remote", "set-url", "origin", "https://gitlab.com/acme/web/shop.git");
  assert.deepStrictEqual([(await changes.show(repo, rows, work)).remote], ["gitlab.com"], "a nested group still names its host");
  git(repo, "remote", "set-url", "origin", "/srv/git/shop.git");
  const path_ = await changes.show(repo, rows, work);
  assert.deepStrictEqual([path_.github, path_.remote, path_.hasRemote], [null, "", true]);
  git(repo, "remote", "remove", "origin");
  const none = await changes.show(repo, rows, work);
  assert.deepStrictEqual([none.remote, none.hasRemote, calls().length], ["", false, 0]);
});
