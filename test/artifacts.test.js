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

test("a worker shows a chart: the card lands in its reply, the same file keeps one id, and only a running turn takes one; Explain may draw one too", async () => {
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
  assert.match(reply.steps[tool].result || "", /showing "Checkout latency" \(html\) beside the chat/);

  // Between turns there is no reply to put a card in.
  const late = await api("POST", `/api/runs/${t.taskId}/artifact`, { path: file });
  assert.deepEqual([late.status, late.ok], [409, false]);
  assert.match(late.error, /no turn is running/);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/artifact`, { path: path.join(REPO, "README.txt") })).status, 400);

  // Explain's built-in prompt offers the orchestrator a picture, in its own folder.
  assert.equal((await api("POST", "/api/explain", { orchestrator: "orchestrator", runId: t.taskId })).runId, "orchestrator");
  const orch = () => api("GET", "/api/runs/orchestrator").then((r) => r.run);
  const asked = await waitFor(async () => (await orch()).messages.find((m) => m.role === "user" && /^Explain chat/.test(m.text)), 10000, "the explain message");
  assert.ok(asked.text.endsWith(`If a diagram or page explains it better than text, also make one: a file in \`${path.join(DATA, "tasks", "orchestrator", "artifacts")}/\`, then \`${path.join(ROOT, "bin", "bridge")} artifact <file>\`.`), asked.text);
  await waitFor(async () => !(await api("GET", "/api/state")).jobs.running.includes("orchestrator"), 15000, "explain's turn to end");
  // And an orchestrator's artifact lands in its reply like a worker's.
  await api("POST", "/api/runs/orchestrator/followup", { text: "Chart it.\nstub:artifact" });
  const drawn = await waitFor(async () => (await orch()).messages.filter((m) => m.role === "assistant").flatMap((m) => m.steps || []).find((s) => s.kind === "artifact"), 15000, "the orchestrator's card");
  assert.equal(drawn.path, path.join(fs.realpathSync(DATA), "tasks", "orchestrator", "artifacts", "chart.html"));
});
