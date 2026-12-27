/**
 * Artifacts (`bridge artifact <file>`): which files qualify (server/artifacts.js),
 * then end to end against a real server and the stub agent: a worker writes a
 * chart beside its report, shows it, and the card lands in its reply.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, execFileSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-artifacts-")));
const DATA = path.join(tmp, "data");
const REPO = path.join(tmp, "repo");
const PORT = 30500 + Math.floor(Math.random() * 500);
const URL_ = `http://127.0.0.1:${PORT}`;
process.env.BRIDGE_DATA_DIR = DATA;
process.env.BRIDGE_ENV_FILE = path.join(tmp, "none.env");

const artifacts = require("../server/artifacts");

const ENV = {
  ...process.env,
  BRIDGE_DATA_DIR: DATA,
  CLAUDE_BIN: path.join(__dirname, "stub.js"),
  BRIDGE_PORT: String(PORT),
  BRIDGE_ENV_FILE: path.join(tmp, "none.env"),
  SLACK_USER_NAME: "Alex",
  BRANCH_PREFIX: "test",
  BRIDGE_TICK_MS: "300",
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude-home"),
  BRIDGE_MCP_HOME: path.join(tmp, "home"),
  // Default's folder, where Explain looks for an /explain skill: none here.
  DEFAULT_DIR: REPO,
  BRIDGE_URL: URL_,
  BRIDGE_TASK_ID: "",
  GH_TOKEN: "",
};

let server = null;
async function api(method, p, body) {
  const r = await fetch(URL_ + p, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
}
async function waitFor(fn, ms = 15000, what = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`timed out waiting for ${what}`);
}

test.after(async () => {
  if (server) await new Promise((r) => (server.on("exit", r), server.kill("SIGTERM")));
  fs.rmSync(tmp, { recursive: true, force: true });
});

const write = (rel, text) => {
  const f = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
  return f;
};

test("which files show: a format by extension, a title from the file, the same file keeps its id", () => {
  const run = { runId: "t-unit", messages: [] };
  const html = artifacts.step(run, { path: write("out/latency.html", "<!doctype html><title>Checkout &amp; latency</title><p>x</p>") });
  assert.deepEqual([html.kind, html.format, html.title, html.path], ["artifact", "html", "Checkout & latency", fs.realpathSync(path.join(tmp, "out/latency.html"))]);
  assert.match(html.id, /^[0-9a-f]{8}$/);
  assert.equal(artifacts.step(run, { path: write("out/plan.md", "Intro\n\n# Rollout *plan*\n\n## Steps\n") }).title, "Rollout plan");
  assert.equal(artifacts.step(run, { path: write("out/flow.mmd", "---\ntitle: Order flow\n---\nflowchart LR\n  a --> b\n") }).title, "Order flow");
  const named = artifacts.step(run, { path: write("out/picker.html", "<title>Picker</title>"), title: "  Pick a <b>region</b> " });
  assert.deepEqual([named.format, named.title], ["html", "Pick a region"]);
  assert.equal(artifacts.step(run, { path: write("out/shot.PNG", "png") }).format, "image");
  assert.equal(artifacts.step(run, { path: write("out/notes.svg", "<svg/>") }).title, "notes", "no title: the file's name");

  // Shown again: same id, so the app's tab follows it; a later title wins.
  run.messages.push({ role: "assistant", steps: [html] });
  const again = artifacts.step(run, { path: path.join(tmp, "out", ".", "latency.html"), title: "p95 by region" });
  assert.deepEqual([again.id, again.title], [html.id, "p95 by region"]);
  assert.notEqual(artifacts.step(run, { path: write("out/other.html", "<p>") }).id, html.id);
});

test("what never shows: other formats, dotfiles, folders, missing or huge files, Bridge's own state", () => {
  const run = { runId: "t-unit", messages: [] };
  const refuse = (args, re) => assert.throws(() => artifacts.step(run, args), re);
  refuse({}, /needs a file/);
  refuse({ path: write("out/app.js", "x") }, /can't show app\.js: use \.html/);
  refuse({ path: write("out/widget.jsx", "export default () => null") }, /React too, from esm\.sh/);
  refuse({ path: write("out/.secret.html", "x") }, /dotfile/);
  refuse({ path: path.join(tmp, "out", "gone.html") }, /no file at/);
  fs.mkdirSync(path.join(tmp, "dir.html"));
  refuse({ path: path.join(tmp, "dir.html") }, /isn't a file/);
  const big = write("out/big.html", "");
  fs.truncateSync(big, artifacts.MAX_BYTES + 1);
  refuse({ path: big }, /under 10 MB/);
  // In data/, only the chat's own artifacts folder.
  for (const rel of ["data/runs/t-unit.md", "data/tasks/t-unit/report.md", "data/tasks/t-other/artifacts/x.html", "data/tasks/t-unit/artifacts/deep/x.html"]) refuse({ path: write(rel, "# x") }, /Bridge's own state/);
  assert.equal(artifacts.step(run, { path: write("data/tasks/t-unit/artifacts/ok.md", "# Fine") }).title, "Fine");
  // A link into data/ is where it leads.
  fs.symlinkSync(path.join(DATA, "tasks", "t-unit", "report.md"), path.join(tmp, "out", "report-link.md"));
  refuse({ path: path.join(tmp, "out", "report-link.md") }, /Bridge's own state/);
});

test("versions: a copy only when the file changed; a document keeps every one, numbers never reused", () => {
  const file = write("data/tasks/t-keep/artifacts/plan.md", "# v1");
  const a = { id: "abc123", path: file };
  assert.equal(artifacts.keep("t-keep", a), 1);
  assert.equal(artifacts.keep("t-keep", a), null, "unchanged: no new version");
  for (let i = 2; i <= 60; i++) {
    fs.writeFileSync(file, `# v${i}`);
    assert.equal(artifacts.keep("t-keep", a), i);
  }
  const dir = artifacts.versionsDir("t-keep", "abc123");
  const index = () => JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"));
  assert.deepEqual([index().length, index()[0].n, index().at(-1).n], [60, 1, 60], "text versions are all kept, past what a count cap would allow");
  assert.equal(artifacts.keep("t-keep", { id: "../x", path: file }), null, "an id is hex, never a path");
  // A turn's end: every artifact the chat showed, its latest card's file, kept once if it changed.
  const run = { runId: "t-keep", messages: [{ steps: [{ kind: "artifact", id: "abc123", path: file }] }, { steps: [{ kind: "artifact", id: "abc123", path: file }] }] };
  fs.writeFileSync(file, "# after the turn");
  artifacts.keepAll(run);
  artifacts.keepAll(run);
  assert.equal(index().at(-1).n, 61);
  assert.equal(artifacts.versions(run, "abc123").dropped, 0);
});

test("versions: an artifact's copies stay under MAX_VERSION_BYTES, the oldest going first and the newest always kept", () => {
  const MB = 1024 * 1024;
  const file = write("data/tasks/t-big/artifacts/scan.pdf", "");
  const a = { id: "def456", path: file };
  const run = { runId: "t-big", messages: [{ steps: [{ kind: "artifact", ...a }] }] };
  const dir = artifacts.versionsDir("t-big", "def456");
  const size = () => fs.readdirSync(dir).filter((f) => f !== "index.json").reduce((sum, f) => sum + fs.statSync(path.join(dir, f)).size, 0);
  // Five 9 MB versions: two fit in 25 MB (18), three don't (27).
  for (let i = 1; i <= 5; i++) {
    fs.writeFileSync(file, Buffer.alloc(9 * MB, i));
    assert.equal(artifacts.keep("t-big", a), i);
    assert.ok(size() <= artifacts.MAX_VERSION_BYTES, `after v${i}: ${size()} bytes on disk`);
  }
  const v = artifacts.versions(run, "def456");
  assert.deepEqual([v.versions.map((x) => x.n), v.dropped], [[4, 5], 3]);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["4.pdf", "5.pdf", "index.json"], "the dropped copies are gone from disk");
  assert.equal(fs.readFileSync(v.versions[1].path)[0], 5, "the newest is the file as it was last kept");
  // A small newest still pushes out only what it must.
  fs.writeFileSync(file, Buffer.alloc(MB, 6));
  assert.equal(artifacts.keep("t-big", a), 6);
  assert.deepEqual([artifacts.versions(run, "def456").versions.map((x) => x.n), artifacts.versions(run, "def456").dropped], [[4, 5, 6], 3]);
});

test("a worker shows a chart: the card lands in its reply, the same file keeps one id, and only a running turn takes one; an orchestrator makes none", async () => {
  fs.mkdirSync(REPO, { recursive: true });
  for (const a of [["init", "-q", "-b", "main"], ["config", "user.email", "t@example.com"], ["config", "user.name", "t"], ["config", "commit.gpgsign", "false"]]) execFileSync("git", a, { cwd: REPO });
  fs.writeFileSync(path.join(REPO, "README.md"), "scratch\n");
  execFileSync("git", ["add", "."], { cwd: REPO });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: REPO });
  server = spawn(process.execPath, [path.join(ROOT, "server")], { env: ENV, stdio: ["ignore", "pipe", "pipe"] });
  server.stderr.on("data", (d) => process.env.BRIDGE_TEST_VERBOSE && process.stderr.write(d));
  await waitFor(async () => (await fetch(`${URL_}/api/state`).then((r) => r.ok).catch(() => false)), 10000, "server up");
  await api("POST", "/api/projects", { path: REPO });

  const t = await api("POST", "/api/tasks", { repo: REPO, title: "latency chart", brief: "Chart it.\nstub:artifact\nstub:noreport" });
  assert.equal(t.status, 200, JSON.stringify(t));
  const reply = await waitFor(async () => {
    const run = (await api("GET", `/api/runs/${t.taskId}`)).run;
    const m = run && run.messages.filter((x) => x.role === "assistant").pop();
    return m && m.state !== "running" && m;
  }, 20000, "the turn to end");
  const cards = reply.steps.filter((s) => s.kind === "artifact");
  const file = path.join(fs.realpathSync(DATA), "tasks", t.taskId, "artifacts", "chart.html");
  assert.equal(cards.length, 2, JSON.stringify(reply.steps));
  assert.deepEqual(cards.map((c) => [c.format, c.path, c.title]), [["html", file, "Checkout latency"], ["html", file, "Latency by region"]]);
  assert.equal(cards[0].id, cards[1].id, "one artifact, two cards");
  const tool = reply.steps.findIndex((s) => s.kind === "tool" && s.name === "Bash");
  assert.ok(tool >= 0 && tool < reply.steps.indexOf(reply.steps.find((s) => s.kind === "artifact")), "the card follows the call that showed it");
  assert.match(reply.steps[tool].result || "", /showing "Checkout latency" \(html\): its card in your reply and its row on the Artifacts page open it as a tab of this chat/);
  // The Artifacts page: each one once, with its latest card's title.
  const listed = (await api("GET", "/api/runs")).runs.find((r) => r.runId === t.taskId).artifacts;
  assert.deepEqual(listed.map((a) => [a.id, a.path, a.format, a.title]), [[cards[0].id, file, "html", "Latency by region"]]);

  // Versions: one when it was shown (shown again unchanged, none); an edit since is `changed` until a version keeps it.
  const vers = () => api("GET", `/api/runs/${t.taskId}/artifacts/${cards[0].id}/versions`);
  let v = await vers();
  assert.deepEqual([v.versions.map((x) => x.n), v.changed], [[1], false]);
  assert.equal(fs.readFileSync(v.versions[0].path, "utf8"), fs.readFileSync(file, "utf8"));
  assert.ok(!v.versions[0].path.startsWith(path.dirname(file) + path.sep), "copies live outside the folder the session writes");
  fs.writeFileSync(file, "<!doctype html><title>Checkout latency</title><p>p95 by region, EU added</p>\n");
  assert.equal((await vers()).changed, true);
  await api("POST", `/api/runs/${t.taskId}/followup`, { text: "Thanks.\nstub:noreport" });
  v = await waitFor(async () => {
    const x = await vers();
    return x.versions.length === 2 && x;
  }, 20000, "the next turn to keep a version");
  assert.deepEqual([v.versions.map((x) => x.n), v.changed], [[1, 2], false]);
  assert.match(fs.readFileSync(v.versions[1].path, "utf8"), /EU added/);
  assert.match(fs.readFileSync(v.versions[0].path, "utf8"), /p95 by region<\/p>/);
  assert.equal((await api("GET", `/api/runs/${t.taskId}/artifacts/0000/versions`)).status, 404);
  await waitFor(async () => !(await api("GET", "/api/state")).jobs.running.includes(t.taskId), 15000, "the follow-up to end");
  // Edited during a turn that doesn't show it again: its end keeps the version (jobs' `end`, server/index.js).
  const t3 = await api("POST", "/api/tasks", { repo: REPO, title: "edits it", brief: "Edit it.\nstub:wait=2\nstub:noreport" });
  await waitFor(async () => (await api("GET", "/api/state")).jobs.running.includes(t3.taskId), 10000, "the editing turn");
  const other = path.join(fs.realpathSync(DATA), "tasks", t3.taskId, "artifacts", "plan.md");
  fs.mkdirSync(path.dirname(other), { recursive: true });
  fs.writeFileSync(other, "# Plan\n");
  const shown = await api("POST", `/api/runs/${t3.taskId}/artifact`, { path: other });
  fs.writeFileSync(other, "# Plan\n\nRevised before the turn ended.\n");
  const v3 = await waitFor(async () => {
    const x = await api("GET", `/api/runs/${t3.taskId}/artifacts/${shown.id}/versions`);
    return x.versions && x.versions.length === 2 && x;
  }, 20000, "the turn's end to keep the edit");
  assert.match(fs.readFileSync(v3.versions[1].path, "utf8"), /Revised/);

  // Between turns there is no reply to put a card in.
  const late = await api("POST", `/api/runs/${t.taskId}/artifact`, { path: file });
  assert.deepEqual([late.status, late.ok], [409, false]);
  assert.match(late.error, /no turn is running/);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/artifact`, { path: path.join(REPO, "README.txt") })).status, 400);

  // Explain's built-in prompt asks the orchestrator for words only.
  assert.equal((await api("POST", "/api/explain", { orchestrator: "orchestrator", runId: t.taskId })).runId, "orchestrator");
  const orch = () => api("GET", "/api/runs/orchestrator").then((r) => r.run);
  const asked = await waitFor(async () => (await orch()).messages.find((m) => m.role === "user" && /^Explain chat/.test(m.text)), 10000, "the explain message");
  assert.ok(asked.text.endsWith("5. Open questions, if any."), asked.text);
  assert.doesNotMatch(asked.text, /also make one|artifact <file>/);
  await waitFor(async () => !(await api("GET", "/api/state")).jobs.running.includes("orchestrator"), 15000, "explain's turn to end");
  // An orchestrator's `bridge artifact` is refused, saying who draws instead, and leaves no card.
  await api("POST", "/api/runs/orchestrator/followup", { text: "Chart it.\nstub:artifact" });
  const said = await waitFor(async () => (await orch()).messages.filter((m) => m.role === "assistant" && m.state !== "running").flatMap((m) => m.steps || []).find((s) => s.kind === "tool" && /artifact/.test(s.detail || "")), 15000, "the orchestrator's call");
  assert.match(said.result || "", /orchestrators don't make artifacts: answer in text, or ask a worker to make one/);
  assert.ok(!(await orch()).messages.some((m) => (m.steps || []).some((s) => s.kind === "artifact")), "no card in its reply");
  // Nor into a worker's turn, with its id as `by`.
  const t2 = await api("POST", "/api/tasks", { repo: REPO, title: "a long one", brief: "Wait.\nstub:wait=3\nstub:noreport" });
  await waitFor(async () => (await api("GET", "/api/state")).jobs.running.includes(t2.taskId), 10000, "the worker's turn");
  const theirs = await api("POST", `/api/runs/${t2.taskId}/artifact`, { path: file, by: "orchestrator" });
  assert.deepEqual([theirs.status, theirs.ok], [403, false]);
  assert.match(theirs.error, /orchestrators don't make artifacts/);
});

/* Share (server/share.js), against a fake gh and a fake vercel that log what they're asked. */

const fakeBin = (name, body) => {
  const f = path.join(tmp, "bin", name);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, `#!${process.execPath}\nconst fs = require("fs"), path = require("path");\nconst args = process.argv.slice(2), log = ${JSON.stringify(path.join(tmp, `${name}.log`))};\nfs.appendFileSync(log, JSON.stringify({ args, cwd: process.cwd(), token: !!process.env.GH_TOKEN || !!process.env.VERCEL_TOKEN }) + "\\n");\n${body}\n`);
  fs.chmodSync(f, 0o755);
  return f;
};
const calls = (name) => (fs.existsSync(path.join(tmp, `${name}.log`)) ? fs.readFileSync(path.join(tmp, `${name}.log`), "utf8").trim().split("\n").map(JSON.parse) : []);

test("Share: Markdown and Mermaid as a secret gist on gh's active account, again as a revision of the same gist", async () => {
  process.env.BRIDGE_GH = fakeBin(
    "gh",
    `if (args[0] === "api" && args[1] === "user") { console.log(process.env.GH_TOKEN ? "token-account" : "ada"); process.exit(0); }
if (args[0] === "gist" && args[1] === "create") { fs.copyFileSync(args[2], log + ".body"); console.log("https://gist.github.com/ada/0123456789abcdef0123456789abcdef"); process.exit(0); }
if (args[0] === "gist" && args[1] === "edit") { fs.copyFileSync(args[5], log + ".body"); process.exit(0); }
process.exit(1);`,
  );
  process.env.GH_TOKEN = "not-the-active-account";
  const share = require("../server/share");
  const run = "t-share";
  const doc = write("data/tasks/t-share/artifacts/plan.md", "# Rollout plan\n\nShip it.\n");
  const flow = write("data/tasks/t-share/artifacts/flow.mmd", "flowchart LR\n  a --> b\n");
  fs.mkdirSync(path.join(DATA, "runs"), { recursive: true });
  const steps = [artifacts.step({ runId: run, messages: [] }, { path: doc }), artifacts.step({ runId: run, messages: [] }, { path: flow })];
  fs.writeFileSync(path.join(DATA, "runs", `${run}.json`), JSON.stringify({ runId: run, messages: [{ id: "m1", role: "assistant", steps }] }));

  assert.deepEqual((await share.targets({ refresh: true })).gist, { account: "ada" }, "the account the gist goes up as, not a GH_TOKEN's");
  const first = await share.publish(run, steps[0].id);
  assert.deepEqual(first, { url: "https://gist.github.com/ada/0123456789abcdef0123456789abcdef", to: "gist", updated: false });
  const create = calls("gh").find((c) => c.args[1] === "create");
  assert.deepEqual([create.args[3], create.args[4], create.token], ["--desc", "Rollout plan", false], "secret (gh's default), described, as the active account");
  assert.ok(!create.args.includes("--public"));
  assert.equal(fs.readFileSync(path.join(tmp, "gh.log.body"), "utf8"), "# Rollout plan\n\nShip it.\n");
  const again = await share.publish(run, steps[0].id);
  assert.deepEqual([again.url, again.updated], [first.url, true], "the same link");
  assert.deepEqual(calls("gh").filter((c) => c.args[1] === "edit").pop().args.slice(0, 5), ["gist", "edit", "0123456789abcdef0123456789abcdef", "--filename", "rollout-plan.md"]);

  await share.publish(run, steps[1].id);
  assert.equal(fs.readFileSync(path.join(tmp, "gh.log.body"), "utf8"), "```mermaid\nflowchart LR\n  a --> b\n```\n", "Mermaid in a block GitHub draws");
  await assert.rejects(share.publish(run, steps[0].id, { to: "vercel:acme" }), /Markdown and Mermaid share as a gist/);
  assert.deepEqual(Object.keys(share.shares(run)).sort(), steps.map((s) => s.id).sort());
  delete process.env.GH_TOKEN;
});

test("Share: pages to the team's bridge-artifacts project on Vercel, opened to anyone, the same link again; SSO and a team that keeps its login", async () => {
  const state = path.join(tmp, "protection.json");
  fs.writeFileSync(state, JSON.stringify({ acme: { ssoProtection: { deploymentType: "all" } }, locked: { ssoProtection: { deploymentType: "all" } } }));
  process.env.BRIDGE_VERCEL = fakeBin(
    "vercel",
    `const scope = args.includes("--scope") ? args[args.indexOf("--scope") + 1] : "";
const st = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, "utf8"));
const say = (o) => { console.log(JSON.stringify(o)); process.exit(0); };
if (args[0] === "api" && args[1] === "/v2/user") say({ user: { username: "ada", version: "northstar", defaultTeamId: "team_own" } });
if (args[0] === "api" && args[1] === "/v2/teams" && st.teamsDown) { console.error("Error: the teams couldn't be read"); process.exit(1); }
if (args[0] === "api" && args[1] === "/v2/user" && st.noTeams) say({ user: { username: "ada", version: "northstar" } });
if (args[0] === "api" && args[1] === "/v2/teams" && st.noTeams) say({ teams: [] });
if (args[0] === "api" && args[1] === "/v2/teams") say({ teams: [{ id: "team_acme", slug: "acme", name: "Acme" }, { id: "team_own", slug: "adas-projects", name: "Ada's projects" }, { id: "team_sso", slug: "corp", name: "Corp", saml: { enforced: true } }, { id: "team_locked", slug: "locked", name: "Locked" }] });
if (args[0] === "api" && args[1] === "/v9/projects" && scope === "corp") { console.error("Error: SAML re-authentication is required for corp scope, but … non-interactive"); process.exit(1); }
if (args[0] === "api" && args[1] === "/v9/projects/bridge-artifacts") say({ targets: { production: { alias: ["bridge-artifacts-" + scope + "-git-main.vercel.app", "bridge-artifacts-" + scope + ".vercel.app"] } } });
if (args[0] === "deploy") { if (scope === "corp") { console.error("SAML re-authentication is required for corp scope"); process.exit(1); } const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.relative(process.cwd(), path.join(d, e.name))])); fs.writeFileSync(log + ".files", JSON.stringify(walk(process.cwd()))); console.log("https://bridge-artifacts-abc.vercel.app"); process.exit(0); }
if (args[0] === "project" && args[2] === "status") say({ ssoProtection: (st[scope] || {}).ssoProtection || null, passwordProtection: null });
if (args[0] === "project" && args[2] === "disable") { if (scope !== "locked") st[scope] = {}; fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(st)); process.exit(0); }
process.exit(1);`,
  );
  process.env.VERCEL_TOKEN = "never-read";
  const share = require("../server/share");
  const t = await share.targets({ refresh: true });
  assert.deepEqual(t.vercel, { teams: [{ slug: "acme", name: "Acme" }, { slug: "adas-projects", name: "Ada's projects" }, { slug: "corp", name: "Corp", needsSso: true }, { slug: "locked", name: "Locked" }], team: "adas-projects" }, "your own team by default; Corp needs SSO; none published to yet");

  const run = "t-page";
  const page = write("data/tasks/t-page/artifacts/latency.html", "<!doctype html><title>Latency</title><p>raw</p>");
  // The app's copies live in ~/Library/Caches: a scratch home here.
  const home = process.env.HOME;
  process.env.HOME = path.join(tmp, "home");
  const copies = path.join(os.homedir(), "Library", "Caches", "Bridge", "artifacts", "test-share");
  fs.mkdirSync(copies, { recursive: true });
  const copy = path.join(copies, "Latency.html");
  fs.writeFileSync(copy, "<!doctype html><meta name=color-scheme content='light dark'><title>Latency</title><p>with Bridge's colors</p>");
  const step = artifacts.step({ runId: run, messages: [] }, { path: page });
  fs.writeFileSync(path.join(DATA, "runs", `${run}.json`), JSON.stringify({ runId: run, messages: [{ id: "m1", role: "assistant", steps: [step] }] }));
  try {
    const out = await share.publish(run, step.id, { to: "vercel:acme", file: copy });
    const deploy = calls("vercel").find((c) => c.args[0] === "deploy");
    assert.deepEqual(deploy.args, ["deploy", "--prod", "--yes", "--project", "bridge-artifacts", "--create-if-missing", "--scope", "acme"]);
    assert.equal(deploy.cwd, fs.realpathSync(path.join(DATA, "shares", "acme")));
    assert.equal(deploy.token, false, "the CLI's own login, never VERCEL_TOKEN");
    const [file] = JSON.parse(fs.readFileSync(path.join(tmp, "vercel.log.files"), "utf8"));
    const key = file.split("/")[1];
    assert.match(file, /^a\/[0-9a-f]{24}\/index\.html$/, "an unguessable path, the page as its index");
    assert.match(fs.readFileSync(path.join(DATA, "shares", "acme", file), "utf8"), /with Bridge's colors/, "the app's copy, colors in");
    assert.deepEqual(out, { url: `https://bridge-artifacts-acme.vercel.app/a/${key}/`, to: "vercel:acme", updated: false }, "the production domain, not a deployment's");
    assert.ok(calls("vercel").some((c) => c.args.join(" ") === "project protection disable bridge-artifacts --vercel-authentication --scope acme"), "Vercel Authentication off on Bridge's own project");
    const again = await share.publish(run, step.id, { to: "vercel:acme" });
    assert.deepEqual([again.url, again.updated], [out.url, true], "the same link, redeployed");
    assert.equal((await share.targets({ refresh: true })).vercel.teams.find((x) => x.slug === "acme").ready, true, "published to: no first-time question");
    assert.match(fs.readFileSync(path.join(DATA, "shares", "acme", file), "utf8"), /raw/, "no copy from the app: the file itself");

    // A copy from anywhere but the app's folder is ignored.
    const stray = write("elsewhere/secret.html", "SECRET");
    await share.publish(run, step.id, { to: "vercel:acme", file: stray });
    assert.doesNotMatch(fs.readFileSync(path.join(DATA, "shares", "acme", file), "utf8"), /SECRET/);

    // Share checked one team, and the default has moved on since (an account switch, a team picked in Settings): nothing goes up, and the answer names where it would have.
    const deploys = () => calls("vercel").filter((c) => c.args[0] === "deploy").length;
    const before = deploys();
    await assert.rejects(share.publish(run, step.id, { to: "", team: "acme" }), (e) => e.team === "adas-projects" && /pages now share to adas-projects, not acme/.test(e.message));
    await assert.rejects(share.publish(run, step.id, { to: "", team: "" }), (e) => e.team === "adas-projects", "nor when it knew no team yet");
    assert.equal(deploys(), before, "nothing deployed");
    assert.equal((await share.publish(run, step.id, { to: "", team: "adas-projects" })).to, "vercel:adas-projects", "asked again about the new one: it goes there");
    assert.equal((await share.publish(run, step.id, { to: "vercel:acme", team: "acme" })).to, "vercel:acme", "a team picked from the menu is the one checked");
    // Vercel's teams that can't be read are that error, never a changed team to ask about.
    const st = JSON.parse(fs.readFileSync(state, "utf8"));
    fs.writeFileSync(state, JSON.stringify({ ...st, teamsDown: true }));
    await share.targets({ refresh: true });
    await assert.rejects(share.publish(run, step.id, { to: "", team: "adas-projects" }), (e) => e.team === undefined && /couldn't be read/.test(e.message));
    assert.equal(deploys(), before + 2, "nothing more deployed");
    // Read fine, but no team at all: no destination, and nothing to ask about either.
    fs.writeFileSync(state, JSON.stringify({ ...st, noTeams: true }));
    await share.targets({ refresh: true });
    await assert.rejects(share.publish(run, step.id, { to: "", team: "adas-projects" }), (e) => e.team === undefined && /no Vercel team to share to/.test(e.message));
    assert.equal(deploys(), before + 2, "nothing more deployed");
    fs.writeFileSync(state, JSON.stringify(st));
    await share.targets({ refresh: true });

    await assert.rejects(share.publish(run, step.id, { to: "vercel:corp" }), (e) => e.needsSso && /corp needs SSO/.test(e.message));
    await assert.rejects(share.publish(run, step.id, { to: "vercel:locked" }), /locked keeps bridge-artifacts behind a Vercel login/);
    await assert.rejects(share.publish(run, step.id, { to: "gist" }), /share on Vercel/);
  } finally {
    process.env.HOME = home;
    delete process.env.VERCEL_TOKEN;
  }
});
