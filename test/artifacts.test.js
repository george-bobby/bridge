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
const { execFileSync } = require("child_process");
const { waitFor, client, startServer, stopServer, initRepo } = require("./scratch");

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
const api = client(URL_);

test.after(async () => {
  await stopServer(server);
  for (const d of [tmp, `${tmp}-worktrees`]) fs.rmSync(d, { recursive: true, force: true });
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
  assert.equal(artifacts.step(run, { path: write("data/tasks/t-unit/artifacts/ok.html", "<title>Fine</title>") }).title, "Fine");
  // A write-up there is one HTML page: a new Markdown file is refused, saying so; one shown before still shows, and a repo's own .md as it is.
  const md = write("data/tasks/t-unit/artifacts/notes.md", "# Notes");
  refuse({ path: md }, /write notes\.md as one \.html page instead \(semantic headings, lists and tables\), with no Markdown copy/);
  const old = { kind: "artifact", id: "0ld0ld00", path: fs.realpathSync(md), format: "markdown", title: "Notes" };
  assert.deepEqual([artifacts.step({ runId: "t-unit", messages: [{ steps: [old] }] }, { path: md }).id], [old.id]);
  assert.equal(artifacts.step(run, { path: write("repo/docs/guide.md", "# Guide") }).format, "markdown");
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

test("found at boot: a file left in the chat's artifacts folder without `bridge artifact` gets a card in the reply that was running when it was written, once", () => {
  const id = "t-found";
  const at = (rel, text, secs, run = id) => {
    const f = write(`data/tasks/${run}/artifacts/${rel}`, text);
    fs.utimesSync(f, secs, secs);
    return fs.realpathSync(f);
  };
  const shown = at("shown.html", "<title>Shown</title>", 1200);
  const guide = at("guide.html", "<!doctype html><title>Session guide</title>", 1500);
  const shot = at("shot.png", "png", 2500);
  // Never found: a new .md (refused there as when shown), a format it can't show, a dotfile, a subfolder's sources, a link.
  at("notes.md", "# Notes", 1500);
  at("build.py", "print()", 1500);
  at(".draft.html", "<p>", 1500);
  at("deck-src/page.html", "<title>Source</title>", 1500);
  fs.symlinkSync(write("elsewhere/secret.png", "png"), path.join(path.dirname(guide), "link.png"));
  // Shown under another path to the same file (a link in the data folder's path): still the one shown.
  fs.symlinkSync(DATA, path.join(tmp, "alias"));
  const card = { kind: "artifact", id: "5eed5eed", path: path.join(tmp, "alias", path.relative(DATA, shown)), format: "html", title: "Shown", ts: 1200 };
  const runFile = (run) => path.join(DATA, "runs", `${run}.json`);
  fs.mkdirSync(path.join(DATA, "runs"), { recursive: true });
  fs.writeFileSync(runFile(id), JSON.stringify({ runId: id, messages: [{ id: "a", role: "assistant", ts: 1000, steps: [card] }, { id: "u", role: "user", ts: 2000 }, { id: "b", role: "assistant", ts: 2000 }] }));
  // An orchestrator's chat takes none.
  at("plan.html", "<title>Plan</title>", 1500, "orchestrator-x");
  fs.writeFileSync(runFile("orchestrator-x"), JSON.stringify({ runId: "orchestrator-x", messages: [{ id: "o", role: "assistant", ts: 1000 }] }));

  const store = require("../server/store");
  store.settleInterrupted();
  const run = JSON.parse(fs.readFileSync(runFile(id), "utf8"));
  const cards = (m) => (run.messages.find((x) => x.id === m).steps || []).map((s) => [s.path, s.title, s.format, s.ts, !!s.found]);
  assert.deepEqual(cards("a"), [[card.path, "Shown", "html", 1200, false], [guide, "Session guide", "html", 1500, true]]);
  assert.deepEqual(cards("b"), [[shot, "shot", "image", 2500, true]]);
  assert.deepEqual(artifacts.versions(run, run.messages[0].steps[1].id).versions.map((v) => v.n), [1], "its first version kept");
  assert.equal(JSON.parse(fs.readFileSync(runFile("orchestrator-x"), "utf8")).messages[0].steps, undefined);
  // The next boot finds nothing new.
  store.settleInterrupted();
  assert.deepEqual(JSON.parse(fs.readFileSync(runFile(id), "utf8")).messages, run.messages);
});

test("a worker shows a chart: the card lands in its reply, the same file keeps one id, and only a running turn takes one; an orchestrator makes none", async () => {
  initRepo(REPO);
  fs.writeFileSync(path.join(REPO, "README.md"), "scratch\n");
  execFileSync("git", ["add", "."], { cwd: REPO });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: REPO });
  server = await startServer(ENV);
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
  assert.match(reply.steps[tool].result || "", /showing "Checkout latency" \(html\): its card in your reply and on the Artifacts page opens it as a tab of this chat/);
  // The Artifacts page: each one once, with its latest card's title.
  const listed = (await api("GET", "/api/runs")).runs.find((r) => r.runId === t.taskId).artifacts;
  assert.deepEqual(listed.map((a) => [a.id, a.path, a.format, a.title]), [[cards[0].id, file, "html", "Latency by region"]]);

  // The turn's end keeps what changed once its process is gone: an edit before that would be kept with it.
  await waitFor(async () => !(await api("GET", "/api/state")).jobs.running.includes(t.taskId), 15000, "the process to end");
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
  const other = path.join(fs.realpathSync(DATA), "tasks", t3.taskId, "artifacts", "plan.html");
  fs.mkdirSync(path.dirname(other), { recursive: true });
  fs.writeFileSync(other, "<title>Plan</title>\n");
  const shown = await api("POST", `/api/runs/${t3.taskId}/artifact`, { path: other });
  fs.writeFileSync(other, "<title>Plan</title>\n<p>Revised before the turn ended.</p>\n");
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
  assert.equal((await api("POST", "/api/explain", { orchestrator: "orchestrator" })).runId, "orchestrator");
  const orch = () => api("GET", "/api/runs/orchestrator").then((r) => r.run);
  const asked = await waitFor(async () => (await orch()).messages.find((m) => m.role === "relay" && /^\[harness\] EXPLAIN/.test(m.text)), 10000, "the explain message");
  assert.ok(asked.text.endsWith("say so plainly if there's none."), asked.text);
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

test("a worker that writes a page and never shows it: a card at the end of the turn's reply, listed and kept like a shown one, never found twice", async () => {
  const t = await api("POST", "/api/tasks", { repo: REPO, title: "session guide", brief: "Write it.\nstub:artifact=quiet\nstub:noreport" });
  assert.equal(t.status, 200, JSON.stringify(t));
  const ended = (n) =>
    waitFor(async () => {
      const replies = ((await api("GET", `/api/runs/${t.taskId}`)).run?.messages || []).filter((x) => x.role === "assistant");
      return replies.length === n && replies[n - 1].state !== "running" && replies[n - 1];
    }, 20000, `reply ${n} to end`);
  const reply = await ended(1);
  const file = path.join(fs.realpathSync(DATA), "tasks", t.taskId, "artifacts", "guide.html");
  const cards = reply.steps.filter((s) => s.kind === "artifact");
  assert.deepEqual(cards.map((c) => [c.path, c.title, c.format, c.found]), [[file, "Session guide", "html", true]], "the page alone: no .md, .py, dotfile or subfolder's page");
  assert.equal(reply.steps.at(-1), reply.steps.find((s) => s.kind === "artifact"), "at the end of its reply");
  const listed = (await api("GET", "/api/runs")).runs.find((r) => r.runId === t.taskId).artifacts;
  assert.deepEqual(listed.map((a) => [a.id, a.title]), [[cards[0].id, "Session guide"]]);
  await waitFor(async () => !(await api("GET", "/api/state")).jobs.running.includes(t.taskId), 15000, "the process to end");
  assert.deepEqual((await api("GET", `/api/runs/${t.taskId}/artifacts/${cards[0].id}/versions`)).versions.map((v) => v.n), [1]);
  // The next turn finds it shown already.
  await api("POST", `/api/runs/${t.taskId}/followup`, { text: "Thanks.\nstub:noreport" });
  assert.deepEqual((await ended(2)).steps.filter((s) => s.kind === "artifact"), []);
});

/* Share (server/share.js), against a fake vercel (and a fake gh, which nothing calls any more) that log what they're asked. */

const fakeBin = (name, body) => {
  const f = path.join(tmp, "bin", name);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, `#!${process.execPath}\nconst fs = require("fs"), path = require("path");\nconst args = process.argv.slice(2), log = ${JSON.stringify(path.join(tmp, `${name}.log`))};\nfs.appendFileSync(log, JSON.stringify({ args, cwd: process.cwd(), token: !!process.env.VERCEL_TOKEN }) + "\\n");\n${body}\n`);
  fs.chmodSync(f, 0o755);
  return f;
};
const calls = (name) => (fs.existsSync(path.join(tmp, `${name}.log`)) ? fs.readFileSync(path.join(tmp, `${name}.log`), "utf8").trim().split("\n").map(JSON.parse) : []);

test("Share: every artifact to the team's bridge-artifacts project on Vercel, as the page the app renders (an image or PDF as it is), opened to anyone, the same link again", async () => {
  const state = path.join(tmp, "protection.json");
  fs.writeFileSync(state, JSON.stringify({ acme: { ssoProtection: { deploymentType: "all" } }, locked: { ssoProtection: { deploymentType: "all" } } }));
  process.env.BRIDGE_GH = fakeBin("gh", "process.exit(1);");
  process.env.BRIDGE_VERCEL = fakeBin(
    "vercel",
    `const scope = args.includes("--scope") ? args[args.indexOf("--scope") + 1] : "";
const st = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, "utf8"));
const say = (o) => { console.log(JSON.stringify(o)); process.exit(0); };
if (args[0] === "api" && args[1] === "/v2/teams" && st.teamsDown) { console.error("Error: the teams couldn't be read"); process.exit(1); }
if (args[0] === "api" && args[1] === "/v2/user") say({ user: { username: "ada", version: "northstar", defaultTeamId: "team_own" } });
if (args[0] === "api" && args[1] === "/v2/teams") say({ teams: [{ id: "team_acme", slug: "acme", name: "Acme" }, { id: "team_own", slug: "adas-projects", name: "Ada's projects" }, { id: "team_sso", slug: "corp", name: "Corp", saml: { enforced: true } }, { id: "team_locked", slug: "locked", name: "Locked" }] });
if (args[0] === "api" && args[1] === "/v9/projects" && scope === "corp") { console.error("Error: SAML re-authentication is required for corp scope, but … non-interactive"); process.exit(1); }
if (args[0] === "api" && args[1] === "/v9/projects/bridge-artifacts") say({ targets: { production: { alias: ["bridge-artifacts-" + scope + "-git-main.vercel.app", "bridge-artifacts-" + scope + ".vercel.app"] } } });
if (args[0] === "deploy") { if (scope === "corp") { console.error("SAML re-authentication is required for corp scope"); process.exit(1); } const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.relative(process.cwd(), path.join(d, e.name))])); fs.writeFileSync(log + ".files", JSON.stringify(walk(process.cwd()).sort())); console.log("https://bridge-artifacts-abc.vercel.app"); process.exit(0); }
if (args[0] === "project" && args[2] === "status") say({ ssoProtection: (st[scope] || {}).ssoProtection || null, passwordProtection: null });
if (args[0] === "project" && args[2] === "disable") { if (scope !== "locked") st[scope] = {}; fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(st)); process.exit(0); }
process.exit(1);`,
  );
  process.env.VERCEL_TOKEN = "never-read";
  const share = require("../server/share");
  const t = await share.targets({ refresh: true });
  assert.deepEqual(t, { vercel: { teams: [{ slug: "acme", name: "Acme" }, { slug: "adas-projects", name: "Ada's projects" }, { slug: "corp", name: "Corp", needsSso: true }, { slug: "locked", name: "Locked" }], team: "adas-projects" } }, "Vercel alone; your own team first; Corp needs SSO; none published to yet");

  const run = "t-page";
  const dir = "data/tasks/t-page/artifacts";
  const files = { page: write(`${dir}/latency.html`, "<!doctype html><title>Latency</title><p>raw</p>"), doc: write(`${dir}/plan.md`, "# Rollout plan\n"), flow: write(`${dir}/flow.mmd`, "flowchart LR\n  a --> b\n"), pdf: write(`${dir}/scan.pdf`, "%PDF-1.4"), svg: write(`${dir}/bundle.svg`, "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>") };
  const steps = Object.fromEntries(["page", "flow", "pdf", "svg"].map((k) => [k, artifacts.step({ runId: run, messages: [] }, { path: files[k] })]));
  // A Markdown write-up an agent showed before they were HTML.
  steps.doc = { kind: "artifact", id: "d0c0d0c0", path: fs.realpathSync(files.doc), format: "markdown", title: "Rollout plan", ts: 1 };
  fs.mkdirSync(path.join(DATA, "runs"), { recursive: true });
  fs.writeFileSync(path.join(DATA, "runs", `${run}.json`), JSON.stringify({ runId: run, messages: [{ id: "m1", role: "assistant", steps: Object.values(steps) }] }));
  // A gist shared before Share went Vercel-only: never listed, never touched.
  const sharesFile = path.join(DATA, "tasks", run, "shares.json");
  const gist = { url: "https://gist.github.com/ada/0123456789abcdef0123456789abcdef", to: "gist", at: 1, gist: { id: "0123456789abcdef0123456789abcdef", url: "https://gist.github.com/ada/0123456789abcdef0123456789abcdef", file: "notes.md" } };
  // An SVG shared raw before it went up as its rendered page.
  const legacy = { key: "0123456789abcdef01234567", url: "https://bridge-artifacts-acme.vercel.app/a/0123456789abcdef01234567/bundle.svg" };
  fs.writeFileSync(sharesFile, JSON.stringify({ "0badc0de": gist, [steps.svg.id]: { url: legacy.url, to: "vercel:acme", at: 1, vercel: { acme: legacy } } }));
  // The app's copies (ArtifactDocument.standalone) live in ~/Library/Caches: a scratch home here.
  const home = process.env.HOME;
  process.env.HOME = path.join(tmp, "home");
  const copyOf = (step, text) => {
    const f = path.join(os.homedir(), "Library", "Caches", "Bridge", "artifacts", step.id, `${step.title}.html`);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
    return f;
  };
  const copy = copyOf(steps.page, "<!doctype html><meta http-equiv='Content-Security-Policy' content=\"default-src 'none'\"><title>Latency</title><p>with Bridge's colors</p>");
  const site = path.join(DATA, "shares", "acme");
  const deploys = () => calls("vercel").filter((c) => c.args[0] === "deploy").length;
  const deployed = () => JSON.parse(fs.readFileSync(path.join(tmp, "vercel.log.files"), "utf8"));
  try {
    const out = await share.publish(run, steps.page.id, { team: "acme", file: copy });
    const deploy = calls("vercel").find((c) => c.args[0] === "deploy");
    assert.deepEqual(deploy.args, ["deploy", "--prod", "--yes", "--project", "bridge-artifacts", "--create-if-missing", "--scope", "acme"]);
    assert.equal(deploy.cwd, fs.realpathSync(site));
    assert.equal(deploy.token, false, "the CLI's own login, never VERCEL_TOKEN");
    const key = deployed().find((f) => f.startsWith("a/") && f.split("/").length === 3).split("/")[1];
    assert.match(key, /^[0-9a-f]{24}$/, "an unguessable path");
    assert.deepEqual(deployed(), [`a/${key}/index.html`, "a/index.html", "index.html", "vercel.json"], "the page as its key's index, blank pages where a listing would name the keys, and the site's headers");
    assert.match(fs.readFileSync(path.join(site, "a", key, "index.html"), "utf8"), /with Bridge's colors/, "the app's rendered copy, CSP and colors in");
    for (const blank of ["index.html", "a/index.html"]) assert.doesNotMatch(fs.readFileSync(path.join(site, blank), "utf8"), new RegExp(key));
    const headers = JSON.parse(fs.readFileSync(path.join(site, "vercel.json"), "utf8")).headers[0];
    assert.deepEqual([headers.source, headers.headers.map((h) => `${h.key}: ${h.value}`)], ["/(.*)", ["X-Robots-Tag: noindex, nofollow", "Referrer-Policy: no-referrer", "X-Content-Type-Options: nosniff"]]);
    assert.deepEqual(out, { url: `https://bridge-artifacts-acme.vercel.app/a/${key}/`, team: "acme", updated: false }, "the production domain, not a deployment's");
    assert.ok(calls("vercel").some((c) => c.args.join(" ") === "project protection disable bridge-artifacts --vercel-authentication --scope acme"), "Vercel Authentication off on Bridge's own project");
    assert.equal((await share.targets()).vercel.teams.find((x) => x.slug === "acme").ready, true, "published to: Share says no first-time words, without a refresh");
    const again = await share.publish(run, steps.page.id, { team: "acme", file: copy });
    assert.deepEqual([again.url, again.updated], [out.url, true], "the same link, redeployed");

    // Markdown and Mermaid as the page the app renders, like any other; a PDF as it is.
    const doc = await share.publish(run, steps.doc.id, { team: "acme", file: copyOf(steps.doc, "<!doctype html><title>Rollout plan</title><article class=md>rendered</article>") });
    assert.match(doc.url, /^https:\/\/bridge-artifacts-acme\.vercel\.app\/a\/[0-9a-f]{24}\/$/);
    assert.match(fs.readFileSync(path.join(site, "a", doc.url.split("/")[4], "index.html"), "utf8"), /rendered/);
    await share.publish(run, steps.flow.id, { team: "acme", file: copyOf(steps.flow, "<!doctype html><title>flow</title><main class=diagram></main>") });
    const pdf = await share.publish(run, steps.pdf.id, { team: "acme" });
    assert.match(pdf.url, /\/a\/[0-9a-f]{24}\/scan\.pdf$/);
    assert.equal(fs.readFileSync(path.join(site, "a", pdf.url.split("/")[4], "scan.pdf"), "utf8"), "%PDF-1.4");
    assert.equal(calls("gh").length, 0, "no gist, no GitHub account");
    // That SVG again: its rendered page under the same key, a new address, and the raw file (scripts and all) gone from the site.
    fs.mkdirSync(path.join(site, "a", legacy.key));
    fs.writeFileSync(path.join(site, "a", legacy.key, "bundle.svg"), fs.readFileSync(files.svg));
    const svg = await share.publish(run, steps.svg.id, { team: "acme", file: copyOf(steps.svg, "<!doctype html><title>bundle</title><img class=media src='data:image/svg+xml;base64,'>") });
    assert.deepEqual(svg, { url: `https://bridge-artifacts-acme.vercel.app/a/${legacy.key}/`, team: "acme", updated: false }, "a new link, said so");
    assert.deepEqual(fs.readdirSync(path.join(site, "a", legacy.key)), ["index.html"]);

    // Only this artifact's own rendered copy goes up: never its raw HTML, another artifact's copy or a file from elsewhere.
    const before = deploys();
    const stray = write("elsewhere/secret.html", "SECRET");
    for (const file of ["", stray, copyOf(steps.doc, "OTHER"), path.join(path.dirname(copy), "..", steps.doc.id, `${steps.doc.title}.html`)]) {
      await assert.rejects(share.publish(run, steps.page.id, { team: "acme", file }), /rendered page of it is missing/);
    }
    fs.symlinkSync(stray, path.join(path.dirname(copy), "link.html"));
    await assert.rejects(share.publish(run, steps.page.id, { team: "acme", file: path.join(path.dirname(copy), "link.html") }), /rendered page of it is missing/, "a link out of its folder is where it leads");
    for (const team of ["", "Acme", "../acme"]) await assert.rejects(share.publish(run, steps.page.id, { team, file: copy }), /pick a Vercel team/);
    assert.equal(deploys(), before, "nothing deployed");
    assert.doesNotMatch(fs.readdirSync(path.join(site, "a"), { recursive: true }).map((f) => fs.statSync(path.join(site, "a", f)).isFile() && fs.readFileSync(path.join(site, "a", f), "utf8")).join("\n"), /SECRET|OTHER/);

    // Its links, by team; the old gist is neither listed nor touched.
    const listed = share.shares(run);
    assert.deepEqual(Object.keys(listed).sort(), [steps.page.id, steps.doc.id, steps.flow.id, steps.pdf.id, steps.svg.id].sort());
    assert.deepEqual(listed[steps.page.id], { team: "acme", at: listed[steps.page.id].at, links: { acme: out.url } });
    assert.deepEqual(JSON.parse(fs.readFileSync(sharesFile, "utf8"))["0badc0de"], gist);

    // A first share that fails leaves nothing behind for the next deploy to publish.
    await assert.rejects(share.publish(run, steps.page.id, { team: "corp", file: copy }), (e) => e.needsSso && /corp needs SSO/.test(e.message));
    await assert.rejects(share.publish(run, steps.page.id, { team: "locked", file: copy }), /locked keeps bridge-artifacts behind a Vercel login/);
    // So does one that fails before the deploy, while the site is staged.
    fs.mkdirSync(path.join(DATA, "shares", "staged", "vercel.json"), { recursive: true });
    await assert.rejects(share.publish(run, steps.page.id, { team: "staged", file: copy }), /EISDIR/);
    for (const team of ["corp", "locked", "staged"]) assert.deepEqual(fs.readdirSync(path.join(DATA, "shares", team, "a")), ["index.html"], `${team}: no artifact left in its site`);
    assert.deepEqual((await share.targets()).vercel.teams.filter((x) => x.ready).map((x) => x.slug), ["acme"]);

    // Vercel's teams that can't be read are that error.
    const st = JSON.parse(fs.readFileSync(state, "utf8"));
    fs.writeFileSync(state, JSON.stringify({ ...st, teamsDown: true }));
    assert.deepEqual(await share.targets({ refresh: true }), { vercel: { error: "the teams couldn't be read" } });
    fs.writeFileSync(state, JSON.stringify(st));
    await share.targets({ refresh: true });
  } finally {
    process.env.HOME = home;
    delete process.env.VERCEL_TOKEN;
  }
});
