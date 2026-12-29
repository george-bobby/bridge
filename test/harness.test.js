/**
 * End-to-end harness tests against a real dashboard process, a real scratch
 * repo with a bare origin, and the stub agent (test/stub.js). Nothing
 * here touches the real data/, the real repos or costs usage.
 *
 *   node --test test/
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, execFile, execFileSync, spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const STUB = path.join(__dirname, "stub.js");
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-harness-")));
const DATA = path.join(tmp, "data");
const REPO = path.join(tmp, "repo");
const ORIGIN = path.join(tmp, "origin.git");
const PORT = 25000 + Math.floor(Math.random() * 1000);
const URL_ = `http://127.0.0.1:${PORT}`;

const git = (args, cwd = REPO) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function makeRepo() {
  fs.mkdirSync(REPO, { recursive: true });
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "t@example.com"]);
  git(["config", "user.name", "t"]);
  git(["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(REPO, "README.md"), "scratch\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "init"]);
  execFileSync("git", ["init", "-q", "--bare", ORIGIN]);
  git(["remote", "add", "origin", ORIGIN]);
  git(["push", "-q", "-u", "origin", "main"]);
  git(["remote", "set-head", "origin", "main"]);
}

const ENV = {
  ...process.env,
  BRIDGE_DATA_DIR: DATA,
  CLAUDE_BIN: STUB,
  BRIDGE_PORT: String(PORT),
  BRIDGE_ENV_FILE: path.join(tmp, "none.env"),
  SLACK_USER_NAME: "Alex",
  BRANCH_PREFIX: "test",
  BRIDGE_TICK_MS: "300",
  STUB_LOG: path.join(tmp, "stub.log"),
  // A scratch ~/.claude: no user skills or settings leak into the tests.
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude-home"),
  BRIDGE_MCP_HOME: path.join(tmp, "home"),
  BRIDGE_URL: URL_,
  BRIDGE_TASK_ID: "",
  BRIDGE_GH: path.join(tmp, "gh"),
  // Checks and reviews the fake gh gives a listed PR (test/gh.js), set per test.
  FAKE_GH_STATE: path.join(tmp, "gh-state.json"),
  // test/stub.js as Codex (`codex app-server`), Devin (`devin acp`) and Cursor.
  CODEX_BIN: path.join(tmp, "codex"),
  DEVIN_BIN: path.join(tmp, "devin"),
  CURSOR_AGENT_BIN: path.join(tmp, "cursor-agent"),
  // While this file exists the stub agents' service is down (test/stub.js).
  STUB_DOWN: path.join(tmp, "down"),
  // Anthropic's API at Claude Code's base URL: a fake one (test.before) that lists
  // the stub's opus in a 1M window and answers the check that it's back (agents.answers).
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${PORT + 1}`,
  ANTHROPIC_API_KEY: "test-key",
  // A token in the developer's environment isn't one of the fake gh's accounts.
  GH_TOKEN: "",
};

let server = null;
function startServer() {
  server = spawn(process.execPath, [path.join(ROOT, "server")], { env: ENV, stdio: ["ignore", "pipe", "pipe"] });
  server.stderr.on("data", (d) => process.env.BRIDGE_TEST_VERBOSE && process.stderr.write(d));
  return waitFor(async () => (await fetch(`${URL_}/api/state`).then((r) => r.ok).catch(() => false)), 10000, "server up");
}
function stopServer() {
  if (!server) return Promise.resolve();
  const s = server;
  server = null;
  return new Promise((r) => {
    s.on("exit", r);
    s.kill("SIGTERM"); // the exact PID this test started
  });
}

async function api(method, p, body) {
  const r = await fetch(URL_ + p, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, ...j };
}

function cli(...args) {
  return cliAs({}, ...args);
}
/** bin/bridge as a session: `{ BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: … }`. */
function cliAs(session, ...args) {
  const r = spawnSync(process.execPath, [path.join(ROOT, "bin", "bridge"), ...args], { env: { ...ENV, BRIDGE_ROLE: "", ...session }, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

async function waitFor(fn, ms = 15000, what = "condition") {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const meta = (id) => JSON.parse(fs.readFileSync(path.join(DATA, "tasks", id, "meta.json"), "utf8"));
const statusIs = (id, s) => () => {
  try {
    return meta(id).status === s;
  } catch {
    return false;
  }
};
const idle = (id) => async () => !(await api("GET", "/api/state")).jobs.running.includes(id);

/** The scratch repo's project's relay switch (server/relay.js): off unless a test turns it on. */
async function relay(on) {
  const project = (await api("GET", "/api/projects")).projects.find((p) => p.path === REPO);
  const r = await api("POST", `/api/projects/${project.id}`, { relay: on });
  assert.equal(r.project.relay, on, r.error);
  return project;
}

async function spawnTask(title, brief, extra = {}) {
  const r = await api("POST", "/api/tasks", { repo: REPO, title, brief, ...extra });
  assert.equal(r.ok, true, r.error);
  return r;
}

/** What the stub logged for a chat: its processes' argv lines, prompts and exits, in order. */
const stubLines = (id) => fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").map(JSON.parse).filter((l) => l.env && l.env.BRIDGE_TASK_ID === id);
const argvOf = (id) => stubLines(id).filter((l) => l.argv).map((l) => l.argv);
const modeFlag = (argv) => argv[argv.indexOf("--permission-mode") + 1];
const modeOf = async (id) => (await api("GET", `/api/runs/${id}`)).run.opts.permissionMode;
/** What relay logged for you: its `relay` events, oldest first. */
const relayLines = () => {
  try {
    return fs.readFileSync(path.join(DATA, "tasks", "events.log"), "utf8").trim().split("\n").map(JSON.parse).filter((e) => e.name === "relay");
  } catch {
    return [];
  }
};

let anthropic = null;
let anthropicChecks = 0; // agents.answers' HEADs: is Claude back?
test.before(async () => {
  anthropic = require("http").createServer((req, res) => {
    if (req.method === "HEAD") anthropicChecks++;
    // Down with the stub agents: the check that it's back gets no answer.
    if (req.method === "HEAD" && fs.existsSync(ENV.STUB_DOWN)) return req.socket.destroy();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(req.method === "HEAD" ? undefined : JSON.stringify({ data: [{ id: "claude-opus-stub", display_name: "Opus (stub)", max_input_tokens: 1000000 }] }));
  });
  await new Promise((r) => anthropic.listen(PORT + 1, "127.0.0.1", r));
  makeRepo();
  fs.writeFileSync(ENV.BRIDGE_GH, `#!/bin/sh\nexec "${process.execPath}" "${path.join(__dirname, "gh.js")}" "$@"\n`, { mode: 0o755 });
  for (const bin of [ENV.CODEX_BIN, ENV.DEVIN_BIN, ENV.CURSOR_AGENT_BIN]) fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${STUB}" "$@"\n`, { mode: 0o755 });
  fs.mkdirSync(DATA, { recursive: true });
  await startServer();
  await api("POST", "/api/projects", { path: REPO });
  assert.equal((await api("GET", "/api/projects")).projects.find((p) => !p.root).relay, false, "relay is off until switched on");
});
test.after(async () => {
  await stopServer();
  anthropic.close();
  if (!process.env.BRIDGE_TEST_KEEP) fs.rmSync(tmp, { recursive: true, force: true });
});

test("spawn → worker in its own worktree → report → relayed, main checkout untouched", async (t0) => {
  await relay(true);
  t0.after(() => relay(false));
  const t = await spawnTask("add a function", "Add a function and a test.\nstub:report=ready-for-review");
  assert.equal(t.state, "started");
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "report");

  assert.ok(fs.existsSync(t.worktree), "worktree exists");
  assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"], t.worktree), t.branch);
  assert.equal(git(["status", "--porcelain"]), "", "main checkout untouched");
  assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"]), "main");

  // The worker ran with the guard hook, its contract and its identity.
  const log = fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").map(JSON.parse);
  const mine = log.find((l) => l.env.BRIDGE_TASK_ID === t.taskId);
  assert.ok(mine.argv.includes("--settings"));
  assert.match(mine.argv[mine.argv.indexOf("--settings") + 1], /guard\.js/);
  const sys = fs.readFileSync(mine.argv[mine.argv.indexOf("--append-system-prompt-file") + 1], "utf8");
  assert.match(sys, /report contract/);
  assert.match(sys, new RegExp(t.worktree.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(mine.env.BRIDGE_ROLE, "task");
  assert.equal(mine.env.BRIDGE_GUARD, "1");

  const inbox = await api("GET", "/api/inbox");
  assert.ok(!inbox.todos.some((x) => x.taskId === t.taskId), "no review to-do: the chat shows the PR");

  // Its project's orchestrator got a relay turn about it (Default's is `orchestrator`).
  const project = (await api("GET", "/api/projects")).projects.find((p) => !p.root);
  const orchId = `orchestrator-${project.id}`;
  await waitFor(async () => {
    const o = await api("GET", `/api/runs/${orchId}`);
    return o.run && o.run.messages.some((m) => m.role === "relay" && m.text.includes(t.taskId));
  }, 10000, "relay");
  const o = (await api("GET", `/api/runs/${orchId}`)).run;
  assert.equal(o.kind, "orchestrator");

  // MCP servers per role (Settings › Servers): workers load yours, the orchestrator none.
  const settingsOf = (id) => JSON.parse(((l) => l.argv[l.argv.indexOf("--settings") + 1])(fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").map(JSON.parse).filter((l) => l.argv && l.env.BRIDGE_TASK_ID === id).pop()));
  assert.equal(settingsOf(t.taskId).allowedMcpServers, undefined, "a worker keeps every server");
  await waitFor(async () => fs.readFileSync(ENV.STUB_LOG, "utf8").includes(`"BRIDGE_TASK_ID":"${orchId}"`), 10000, "orchestrator launched");
  const os_ = settingsOf(orchId);
  assert.deepEqual([os_.allowedMcpServers, os_.disableClaudeAiConnectors], [[], true]);
  assert.ok(os_.hooks.PreToolUse[0].hooks[0].command.includes("guard.js"));
});

test("per-project automation: saved per project, rendered for its workers, exported to the guard", async () => {
  const project = (await api("GET", "/api/projects")).projects.find((p) => !p.root);
  assert.deepEqual(project.auto, { merge: false, review: false, resolve: false, rebase: true, decide: false });
  const sysOf = (id) => {
    const line = fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").map(JSON.parse).filter((l) => l.argv && l.env.BRIDGE_TASK_ID === id).pop();
    return { env: line.env, sys: fs.readFileSync(line.argv[line.argv.indexOf("--append-system-prompt-file") + 1], "utf8") };
  };

  const plain = await spawnTask("defaults", "Nothing to automate.\nstub:report=ready-for-review");
  await waitFor(idle(plain.taskId), 15000, "idle");
  assert.doesNotMatch(sysOf(plain.taskId).sys, /This project's automation/, "all defaults: nothing added");
  assert.equal(sysOf(plain.taskId).env.BRIDGE_PROJECT, project.id);

  const saved = await api("POST", `/api/projects/${project.id}`, { auto: { merge: true, resolve: true, rebase: false, bogus: true } });
  assert.deepEqual(saved.project.auto, { merge: true, review: false, resolve: true, rebase: false, decide: false });
  const stored = JSON.parse(fs.readFileSync(path.join(DATA, "projects.json"), "utf8")).find((p) => p.id === project.id);
  assert.deepEqual(stored.auto, { merge: true, resolve: true, rebase: false }, "only what differs from the defaults is stored");

  const t = await spawnTask("automated", "Merge it when green.\nstub:report=ready-for-review");
  await waitFor(idle(t.taskId), 15000, "idle");
  const { sys } = sysOf(t.taskId);
  assert.match(sys, /## This project's automation/);
  assert.match(sys, /gh pr merge <n>` and a method the repo allows/);
  assert.match(sys, /- Resolve:/);
  assert.match(sys, /- Rebase: optional/);
  assert.match(sys, /stay drafts for Alex/);
  assert.match(sys, /- Waiting: never sleep or poll for CI or a review/, "a project that merges or resolves is woken on its PR");
  assert.doesNotMatch(sys, /- Review:|- Small decisions:/, "only the enabled toggles");

  // Default keeps its own settings in data/default.json.
  const def = await api("POST", "/api/projects/default", { auto: { decide: true } });
  assert.equal(def.project.auto.decide, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(DATA, "default.json"), "utf8")).auto, { decide: true });
  await api("POST", "/api/projects/default", { auto: { decide: false } });
  assert.equal((await api("POST", `/api/projects/${project.id}`, { auto: { merge: false, resolve: false, rebase: true } })).project.auto.merge, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(DATA, "projects.json"), "utf8")).find((p) => p.id === project.id).auto, undefined);
});

test("a worker whose project merges is woken once when a PR's checks finish and once per outside review, each of its open PRs on its own; never by its own replies, pending checks or a project that doesn't", async (t0) => {
  const project = (await api("GET", "/api/projects")).projects.find((p) => p.path === REPO);
  await api("POST", `/api/projects/${project.id}`, { auto: { merge: true } });
  t0.after(async () => {
    await api("POST", `/api/projects/${project.id}`, { auto: { merge: false } });
    fs.rmSync(ENV.FAKE_GH_STATE, { force: true });
  });
  const url = "https://github.com/acme/tools/pull/3";
  // Its second PR, linked in the same report: watched on its own.
  const other = "https://github.com/acme/web/pull/1";
  let second = { head: "w1", checks: "PENDING", counts: { pending: 2 } };
  const state = (s) => fs.writeFileSync(ENV.FAKE_GH_STATE, JSON.stringify({ [url]: s, [other]: second }));
  const refresh = () => api("GET", "/api/sources/pulls?refresh=1");
  const wakes = async () => (await messagesOf(t.taskId)).filter((m) => m.role === "harness" && /^\[harness\] PR #\d+:/.test(m.text)).map((m) => m.text.replace(/^\[harness\] /, "").split(". Carry on")[0]);
  const quiet = async () => {
    for (let i = 0; i < 3; i++) {
      await refresh();
      await new Promise((r) => setTimeout(r, 700));
    }
  };
  const review = (by, at) => ({ by, at, state: "COMMENTED" });

  state({ head: "h1", checks: "PENDING", counts: { pending: 3 } });
  await refresh();
  const t = await spawnTask("wake on checks", `stub:report=ready-for-review\nstub:pr=${url} ${other}`);
  await waitFor(idle(t.taskId), 15000, "the first turn");
  await waitFor(() => meta(t.taskId).prSeen, 10000, "the first look, recorded");
  await quiet();
  assert.deepEqual(await wakes(), [], "pending wakes nothing");

  state({ head: "h1", checks: "SUCCESS", counts: { pass: 3 } });
  await refresh();
  await waitFor(async () => (await wakes()).length === 1, 10000, "the checks' wake");
  await waitFor(idle(t.taskId), 15000, "its turn");
  await quiet();
  // Its own replies to its threads are reviews by the PR's author (alex-work): not news.
  state({ head: "h1", checks: "SUCCESS", counts: { pass: 3 }, reviews: [review("alex-work", "2026-12-27T12:00:00Z")] });
  await quiet();
  assert.deepEqual(await wakes(), ["PR #3: checks passed (3)"], "once, not on every look, and never on its own replies");

  state({ head: "h1", checks: "SUCCESS", counts: { pass: 3 }, reviews: [review("alex-work", "2026-12-27T12:00:00Z"), review("coderabbitai", "2026-12-27T12:05:00Z")] });
  await refresh();
  await waitFor(async () => (await wakes()).length === 2, 10000, "the review's wake");
  await waitFor(idle(t.taskId), 15000, "its turn");
  // A new push: pending wakes nothing, finishing red wakes once.
  state({ head: "h2", checks: "PENDING", counts: { pass: 1, pending: 2 }, reviews: [review("coderabbitai", "2026-12-27T12:05:00Z")] });
  await quiet();
  state({ head: "h2", checks: "FAILURE", counts: { pass: 2, fail: 1 }, reviews: [review("coderabbitai", "2026-12-27T12:05:00Z")] });
  await refresh();
  await waitFor(async () => (await wakes()).length === 3, 10000, "the red checks' wake");
  await waitFor(idle(t.taskId), 15000, "its turn");
  // The second PR finishing wakes it once, for that PR alone.
  second = { head: "w1", checks: "SUCCESS", counts: { pass: 2 } };
  state({ head: "h2", checks: "FAILURE", counts: { pass: 2, fail: 1 }, reviews: [review("coderabbitai", "2026-12-27T12:05:00Z")] });
  await refresh();
  await waitFor(async () => (await wakes()).length === 4, 10000, "the second PR's wake");
  await waitFor(idle(t.taskId), 15000, "its turn");
  await quiet();
  const all = ["PR #3: checks passed (3)", "PR #3: coderabbitai reviewed it (commented)", "PR #3: checks failed (1 of 3)", "PR #1: checks passed (2)"];
  assert.deepEqual(await wakes(), all);
  assert.deepEqual(eventsOf(t.taskId).filter((e) => e.name === "pr-wake").map((e) => e.text), all);
  assert.deepEqual(Object.keys(meta(t.taskId).prSeen).sort(), [other, url].sort(), "each PR's own record");

  // A project that doesn't merge, resolve or review isn't watched.
  await api("POST", `/api/projects/${project.id}`, { auto: { merge: false } });
  state({ head: "h3", checks: "SUCCESS", counts: { pass: 3 }, reviews: [review("a-reviewer", "2026-12-27T13:00:00Z")] });
  await quiet();
  assert.equal((await wakes()).length, 4, "no wake without the automation");
});

test("a project's agents: new workers start on the workers' pick, its orchestrator on its own, and its composer sets that one", async () => {
  const project = (await api("GET", "/api/projects")).projects.find((p) => !p.root);
  const none = { agent: "", model: "" };
  assert.deepEqual(project.agents, { orchestrator: none, worker: none }, "Settings' default until set");
  const set = (agents) => api("POST", `/api/projects/${project.id}`, { agents });
  assert.equal((await set({ worker: { agent: "gpt" } })).status, 400);
  assert.equal((await set({ worker: { model: "gpt-5" } })).status, 400, "a model goes with its agent");
  assert.match((await set({ worker: { agent: "codex", model: "gpt-9" } })).error, /Codex has no model "gpt-9"/);
  assert.deepEqual((await set({ worker: { agent: "codex", model: "gpt-5" } })).project.agents, { orchestrator: none, worker: { agent: "codex", model: "gpt-5" } });
  const stored = () => JSON.parse(fs.readFileSync(path.join(DATA, "projects.json"), "utf8")).find((p) => p.id === project.id).agents;
  assert.deepEqual(stored(), { worker: { agent: "codex", model: "gpt-5" } }, "only the role picked");

  const opts = async (id) => (await api("GET", `/api/runs/${id}`)).run.opts;
  const t = await spawnTask("on codex", "Work on Codex.\nstub:report=ready-for-review", { start: false });
  assert.deepEqual([(await opts(t.taskId)).agent, (await opts(t.taskId)).agentModel], ["codex", "gpt-5"], "spawned without --agent: the workers' agent and model, pinned");
  const luna = await spawnTask("on luna", "Named model.\nstub:report=ready-for-review", { start: false, model: "gpt-6-luna" });
  assert.equal((await opts(luna.taskId)).agentModel, "gpt-6-luna", "--agent-model wins");
  const named = await spawnTask("on claude", "Named.\nstub:report=ready-for-review", { start: false, opts: { agent: "claude" } });
  assert.equal((await opts(named.taskId)).agent, "claude", "a named agent wins");
  const devin = await spawnTask("on devin", "Named.\nstub:report=ready-for-review", { start: false, opts: { agent: "devin" } });
  assert.equal((await opts(devin.taskId)).agentModel, "", "never the workers' Codex model");

  // The orchestrator keeps Settings' until it has its own pick.
  const orchId = (await api("POST", `/api/projects/${project.id}/orchestrator`)).runId;
  const effective = async () => (await api("POST", `/api/runs/${orchId}/opts`, { opts: {} })).effective;
  assert.equal((await effective()).agent || "claude", "claude");
  const picked = await set({ orchestrator: { agent: "codex", model: "gpt-6-luna" } });
  assert.deepEqual(picked.project.agents.orchestrator, { agent: "codex", model: "gpt-6-luna" });
  assert.deepEqual([(await effective()).agent, (await effective()).agentModel], ["codex", "gpt-6-luna"]);
  let orch = (await api("GET", `/api/runs/${orchId}`)).run;
  assert.ok(orch.messages.some((m) => m.phase === "agent" && /from Claude to Codex/.test(m.text)), "the switch is announced");

  // Picking in the orchestrator's composer sets the project's pick, never the chat's.
  const chose = await api("POST", `/api/runs/${orchId}/opts`, { opts: { agent: "claude", model: "sonnet" } });
  assert.deepEqual([chose.effective.agent, chose.effective.model], ["claude", "sonnet"]);
  assert.deepEqual([chose.opts.agent, chose.opts.model], [undefined, undefined], "never pinned on the orchestrator");
  assert.deepEqual(stored().orchestrator, { agent: "claude", model: "sonnet" });
  assert.deepEqual(stored().worker, { agent: "codex", model: "gpt-5" }, "the workers' pick is its own");
  await api("POST", `/api/runs/${orchId}/opts`, { opts: { model: "opus" } });
  assert.deepEqual(stored().orchestrator, { agent: "claude", model: "opus" }, "a model alone is the project's too");
  // Sending with the agent and model it already runs on changes nothing.
  await api("POST", `/api/runs/${orchId}/opts`, { opts: { agent: "claude", model: "opus", effort: "low" } });
  assert.deepEqual(stored().orchestrator, { agent: "claude", model: "opus" });
  assert.equal((await effective()).effort, "low", "effort stays the chat's");
  // `bridge agent <orchestrator> <agent>` goes the same way.
  const switched = await api("POST", `/api/runs/${orchId}/agent`, { agent: "codex", model: "gpt-5" });
  assert.equal(switched.model, "gpt-5");
  assert.deepEqual(stored().orchestrator, { agent: "codex", model: "gpt-5" });
  orch = (await api("GET", `/api/runs/${orchId}`)).run;
  assert.equal(orch.opts.agent, undefined);
  assert.equal((await opts(t.taskId)).agent, "codex", "a worker never moves mid-task");

  assert.deepEqual((await set({ orchestrator: null, worker: { agent: "" } })).project.agents, { orchestrator: none, worker: none });
  assert.equal(stored(), undefined, "back to Settings' default");
  assert.equal((await effective()).agent || "claude", "claude");
  assert.equal((await opts(t.taskId)).agentModel, "gpt-5", "its pinned model stays");
  for (const id of [t.taskId, luna.taskId, named.taskId, devin.taskId]) await api("POST", `/api/runs/${id}/archive`, {});
});

test("a project's GitHub account and Linear team reach its workers", async () => {
  const project = (await api("GET", "/api/projects")).projects.find((p) => !p.root);
  assert.deepEqual((await api("GET", "/api/github/accounts")).accounts.map((a) => a.login), ["alex", "alex-work"]);
  assert.equal((await api("POST", `/api/projects/${project.id}`, { github: "stranger" })).ok, false, "an account gh doesn't know");
  assert.equal((await api("POST", `/api/projects/${project.id}`, { linear: "W-EB!" })).ok, false, "not a team key");

  const saved = (await api("POST", `/api/projects/${project.id}`, { github: "alex-work", linear: "web" })).project;
  assert.deepEqual(saved.github, { login: "alex-work", host: "github.com", name: "alex-work", email: "42+alex-work@users.noreply.github.com" });
  assert.equal(saved.linear, "WEB");

  const t = await spawnTask("as work", "Commit as work.\nstub:report=ready-for-review");
  await waitFor(idle(t.taskId), 15000, "idle");
  const line = fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").map(JSON.parse).filter((l) => l.argv && l.env.BRIDGE_TASK_ID === t.taskId).pop();
  assert.equal(line.env.GIT_AUTHOR_EMAIL, "42+alex-work@users.noreply.github.com");
  assert.equal(line.env.GH_TOKEN, "tok-work");
  const sys = fs.readFileSync(line.argv[line.argv.indexOf("--append-system-prompt-file") + 1], "utf8");
  assert.equal(sys.match(/^- This project: .*$/gm).length, 1, "one line");
  assert.match(sys, /GitHub `alex-work`/);
  assert.match(sys, /Linear team is `WEB`/);

  // Linear keys are checked against the teams Bridge resolved, when it has some.
  const idFile = path.join(DATA, "identity.json");
  const before = fs.existsSync(idFile) ? fs.readFileSync(idFile, "utf8") : null;
  fs.writeFileSync(idFile, JSON.stringify({ ...(before ? JSON.parse(before) : {}), linear: { teams: [{ key: "WEB", name: "Web" }] } }));
  assert.equal((await api("POST", `/api/projects/${project.id}`, { linear: "OPS" })).ok, false, "not one of your teams");
  if (before == null) fs.rmSync(idFile);
  else fs.writeFileSync(idFile, before);

  const cleared = (await api("POST", `/api/projects/${project.id}`, { github: "", linear: "" })).project;
  assert.equal(cleared.github, undefined);
  assert.equal(cleared.linear, undefined);
  const plain = await spawnTask("as me", "Back to normal.\nstub:report=ready-for-review");
  await waitFor(idle(plain.taskId), 15000, "idle");
  const l2 = fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").map(JSON.parse).filter((l) => l.argv && l.env.BRIDGE_TASK_ID === plain.taskId).pop();
  assert.equal(l2.env.GH_TOKEN, ENV.GH_TOKEN, "no account: the server's own env");
  assert.doesNotMatch(fs.readFileSync(l2.argv[l2.argv.indexOf("--append-system-prompt-file") + 1], "utf8"), /- This project:/);
});

test("Source Control and new worktrees run as the chat's project's GitHub account, never gh's active one or another project's", async () => {
  // Two projects on accounts gh holds (alex is its active one), and one on an account gh has since been signed out of.
  const make = (name, origin) => {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir, { recursive: true });
    git(["init", "-q", "-b", "main"], dir);
    git(["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "init"], dir);
    git(["remote", "add", "origin", origin], dir);
    return dir;
  };
  const dirs = { work: make("as-work", ORIGIN), mine: make("as-mine", ORIGIN), ghost: make("as-ghost", "https://github.com/acme/ghost.git") };
  const ids = {};
  for (const [k, dir] of Object.entries(dirs)) ids[k] = (await api("POST", "/api/projects", { path: dir })).project.id;
  assert.equal((await api("POST", `/api/projects/${ids.work}`, { github: "alex-work" })).ok, true);
  assert.deepEqual((await api("POST", `/api/projects/${ids.mine}`, { github: { login: "alex", host: "github.com" } })).project.github, { login: "alex", host: "github.com", name: "Alex Rivera", email: "7+alex@users.noreply.github.com" }, "the noreply address, not the profile's email");
  const file = path.join(DATA, "projects.json");
  fs.writeFileSync(file, JSON.stringify(JSON.parse(fs.readFileSync(file, "utf8")).map((p) => (p.id === ids.ghost ? { ...p, github: { login: "ghost", host: "github.com", name: "ghost", email: "" } } : p))));

  const orch = {};
  for (const k of Object.keys(dirs)) {
    orch[k] = (await api("POST", `/api/projects/${ids[k]}/orchestrator`, {})).runId;
    fs.writeFileSync(path.join(dirs[k], `${k}.txt`), `${k}\n`);
    const r = await api("POST", `/api/runs/${orch[k]}/commit`, { message: `as ${k}` });
    assert.equal(r.ok, true, r.error);
  }
  assert.deepEqual(Object.values(dirs).map((d) => git(["log", "-1", "--format=%an <%ae>"], d)), ["alex-work <42+alex-work@users.noreply.github.com>", "Alex Rivera <7+alex@users.noreply.github.com>", "ghost <ghost@users.noreply.github.com>"]);

  // The signed-out one: whatever reaches GitHub stops with the reason, rather than running as alex.
  const signedOut = /^This project's GitHub account, ghost, isn't signed in to gh on github\.com, and Bridge won't use another one/;
  for (const [method, verb] of [["POST", "push"], ["POST", "fetch"], ["POST", "sync"], ["GET", "pr?url=https://github.com/acme/web/pull/7"]]) {
    const r = await api(method, `/api/runs/${orch.ghost}/${verb}`, method === "POST" ? {} : undefined);
    assert.equal(r.ok, false, verb);
    assert.match(r.error, signedOut, verb);
  }
  const w = await api("POST", "/api/tasks", { repo: dirs.ghost, title: "a worker in it", brief: "Fetch its base first." });
  assert.equal(w.ok, false, "no worktree fetched as another account");
  assert.match(w.error, signedOut);
  // A worker in its checkout still runs, told why its GitHub work fails, with a token GitHub refuses rather than alex's.
  const local = await spawnTask("in its checkout", "Local work.\nstub:report=ready-for-review", { repo: dirs.ghost, workspace: "local" });
  await waitFor(idle(local.taskId), 15000, "idle");
  const line = stubLines(local.taskId).filter((l) => l.argv).pop();
  assert.deepEqual([line.env.GH_TOKEN, line.env.GIT_AUTHOR_EMAIL], ["signed-out", "ghost@users.noreply.github.com"]);
  assert.match(fs.readFileSync(line.argv[line.argv.indexOf("--append-system-prompt-file") + 1], "utf8"), /^- This project: commits run as GitHub `ghost`, but gh isn't signed in to it, so gh and pushes fail until Alex runs `gh auth login`/m);
  for (const id of [...Object.values(orch), local.taskId]) await api("POST", `/api/runs/${id}/archive`, {});
  for (const id of Object.values(ids)) await api("DELETE", `/api/projects/${id}`);
});

test("a project's \"none\" Linear pick strips its workers' Linear steps", async () => {
  const project = (await api("GET", "/api/projects")).projects.find((p) => !p.root);
  const saved = (await api("POST", `/api/projects/${project.id}`, { linear: "NONE" })).project;
  assert.equal(saved.linear, "none");

  const t = await spawnTask("no tickets", "Work without Linear.\nstub:report=ready-for-review");
  await waitFor(idle(t.taskId), 15000, "idle");
  const line = stubLines(t.taskId).filter((l) => l.argv).pop();
  const sys = fs.readFileSync(line.argv[line.argv.indexOf("--append-system-prompt-file") + 1], "utf8");
  assert.match(sys, /has no Linear tickets: skip every Linear step/);
  assert.doesNotMatch(sys, /its Linear team is/);
  await api("POST", `/api/runs/${t.taskId}/archive`, {});

  const cleared = (await api("POST", `/api/projects/${project.id}`, { linear: "" })).project;
  assert.equal(cleared.linear, undefined);
});

test("needs-input → decision → answer goes back to the worker → ready", async () => {
  const t = await spawnTask("pick a format", "stub:report=needs-input\nstub:question=CSV or JSON? (recommend CSV)");
  await waitFor(statusIs(t.taskId, "needs-input"), 15000, "needs-input");
  const d = (await api("GET", "/api/inbox")).decisions.find((x) => x.taskId === t.taskId);
  assert.equal(d.kind, "question");
  assert.match(d.text, /CSV or JSON/);
  await waitFor(idle(t.taskId), 5000, "idle");
  const r = cli("decide", d.id, "CSV, as you recommended");
  assert.equal(r.code, 0, r.err);
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "answered → ready");
  const run = (await api("GET", `/api/runs/${t.taskId}`)).run;
  assert.ok(run.messages.some((m) => m.role === "harness" && m.text.includes("CSV, as you recommended")));
  assert.ok(!(await api("GET", "/api/inbox")).decisions.some((x) => x.id === d.id), "decision closed");
});

test("a report's options reach the Inbox; its For-you bullet is a to-do", async () => {
  const t = await spawnTask("needs a token", "stub:report=needs-input\nstub:you=Add FOO_TOKEN to .env\nstub:question=Which region?\\nA) EU (recommended)\\nB) US");
  await waitFor(statusIs(t.taskId, "needs-input"), 15000, "needs-input");
  const inbox = await api("GET", "/api/inbox");
  const mine = inbox.decisions.filter((x) => x.taskId === t.taskId);
  assert.deepEqual(mine.map((x) => x.kind), ["question"], "no fallback question on top of the real one");
  assert.equal(mine[0].question, "Which region?");
  assert.deepEqual(mine[0].options.map((o) => [o.key, o.recommended]), [["A", true], ["B", false]]);
  assert.deepEqual(inbox.todos.filter((x) => x.taskId === t.taskId).map((x) => [x.kind, x.text, x.title]), [["todo", "Add FOO_TOKEN to .env", "needs a token"]]);
  // A report that needs you and leaves you only a to-do files that to-do: no question on top of it.
  const only = await spawnTask("only you", "stub:report=blocked\nstub:you=Add BAR_TOKEN to .env");
  await waitFor(statusIs(only.taskId, "blocked"), 15000, "blocked");
  const after = await api("GET", "/api/inbox");
  assert.deepEqual(after.decisions.filter((x) => x.taskId === only.taskId), [], "the to-do is what you do");
  assert.deepEqual(after.todos.filter((x) => x.taskId === only.taskId).map((x) => x.text), ["Add BAR_TOKEN to .env"]);
  // One that asks nothing at all (a worker waiting on other branches says blocked) files nothing: its TL;DR is no question.
  const bare = await spawnTask("nothing left", "stub:report=blocked");
  await waitFor(statusIs(bare.taskId, "blocked"), 15000, "blocked");
  await waitFor(idle(bare.taskId), 5000, "idle");
  const after2 = await api("GET", "/api/inbox");
  assert.deepEqual([after2.decisions.filter((x) => x.taskId === bare.taskId), after2.todos.filter((x) => x.taskId === bare.taskId)], [[], []]);
});

test("an ask you move to To-dos becomes a to-do, one you dismiss or decline is gone; a rewritten report files nothing twice; what you closed stays closed", async () => {
  const t = await spawnTask("refile", "stub:report=needs-input\nstub:question=Q-refile?\\nA) Now\\nB) Later\nstub:question=Q-keep?\nstub:action=Post the release note");
  await waitFor(statusIs(t.taskId, "needs-input"), 15000, "needs-input");
  await waitFor(idle(t.taskId), 5000, "idle");
  const first = await api("GET", "/api/inbox");
  const q = first.decisions.find((x) => x.taskId === t.taskId && x.question === "Q-refile?");
  const keep = first.decisions.find((x) => x.taskId === t.taskId && x.text === "Q-keep?");
  const action = first.decisions.find((x) => x.taskId === t.taskId && x.kind === "action");
  assert.equal((await api("POST", `/api/decisions/${q.id}`, { action: "todo" })).ok, true);
  assert.equal((await api("POST", `/api/decisions/${action.id}`, { action: "dismiss" })).ok, true, "Decline");
  const todos = (await api("GET", "/api/inbox")).todos.filter((x) => x.taskId === t.taskId);
  assert.deepEqual(todos.map((x) => [x.key, x.kind, x.text, x.question]), [[`dismissed:${q.id}`, "question", "Q-refile?\nA) Now\nB) Later", "Q-refile?"]], "its text, task and kind, to open its chat from; a declined one is no to-do");
  assert.equal(todos[0].title, "refile");
  assert.equal((await api("POST", `/api/decisions/${q.id}`, { action: "todo" })).status, 409, "settled stays settled");
  assert.equal((await api("POST", `/api/decisions/${action.id}`, { action: "answer" })).status, 409, "a declined write is never approved after all");
  assert.equal((await api("GET", "/api/inbox")).todos.filter((x) => x.decisionId === q.id).length, 1, "one to-do");
  assert.equal((await api("POST", `/api/decisions/${keep.id}`, { action: "todo", by: "worker" })).status, 403, "only you move an ask to your to-dos");
  for (const x of todos) assert.equal((await api("POST", "/api/todos/done", { key: x.key })).ok, true);
  assert.equal((await api("POST", "/api/todos/done", { key: todos[0].key })).status, 400, "ticked off once");
  assert.equal((await api("POST", "/api/todos/undo", { key: todos[0].key })).ok, true);
  assert.deepEqual((await api("GET", "/api/inbox")).todos.filter((x) => x.taskId === t.taskId).map((x) => x.key), [todos[0].key], "Undo puts back the one you ticked");
  assert.equal((await api("POST", "/api/todos/undo", { key: todos[0].key })).status, 400, "an open one has nothing to undo");
  assert.equal((await api("POST", "/api/todos/done", { key: todos[0].key })).ok, true);
  const hash = meta(t.taskId).reportHash;
  // Same asks, new report bytes (the status line changes).
  assert.equal(cli("followup", t.taskId, "stub:report=blocked").code, 0);
  await waitFor(() => meta(t.taskId).reportHash !== hash, 15000, "report rewritten");
  await waitFor(idle(t.taskId), 5000, "idle");
  const after = await api("GET", "/api/inbox");
  assert.deepEqual(after.decisions.filter((x) => x.taskId === t.taskId).map((x) => x.id), [keep.id], "the open ask kept its id; the dismissed ones stayed dismissed");
  assert.ok(!after.todos.some((x) => x.taskId === t.taskId), "a ticked-off to-do stays ticked off");
  const all = JSON.parse(fs.readFileSync(path.join(DATA, "tasks", "decisions.json"), "utf8"));
  assert.equal(all.filter((x) => x.taskId === t.taskId && x.text.startsWith("Q-refile?")).length, 1);
});

test("defer hides a decision until its day; a session's dismissal is no to-do", async () => {
  const t = await spawnTask("two questions", "stub:report=needs-input\nstub:question=First?\nstub:question=Second?");
  await waitFor(statusIs(t.taskId, "needs-input"), 15000);
  const ds = (await api("GET", "/api/inbox")).decisions.filter((x) => x.taskId === t.taskId);
  assert.equal(ds.length, 2);
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  assert.equal(cli("defer", ds[1].id, tomorrow).code, 0);
  const open = (await api("GET", "/api/inbox")).decisions.filter((x) => x.taskId === t.taskId);
  assert.deepEqual(open.map((x) => x.id), [ds[0].id]);

  const u = await spawnTask("session dismiss", "stub:report=needs-input\nstub:question=Drop it?");
  await waitFor(statusIs(u.taskId, "needs-input"), 15000);
  const d = (await api("GET", "/api/inbox")).decisions.find((x) => x.taskId === u.taskId);
  assert.equal(cliAs({ BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: "orchestrator" }, "dismiss", d.id).code, 0);
  assert.ok(!(await api("GET", "/api/inbox")).todos.some((x) => x.taskId === u.taskId), "only what you dismiss becomes a to-do");
  const worker = cliAs({ BRIDGE_TASK_ID: u.taskId }, "todo", "Merge PR 42");
  assert.deepEqual([worker.code, /orchestrator's: put it in your report/.test(worker.err)], [1, true], "a worker's to-dos go in its report");

  const c = cli("status", "--since", "1h");
  assert.equal(c.code, 0, c.err);
  assert.match(c.out, /Waiting on you/);
  assert.match(c.out, /First\?/);
  assert.doesNotMatch(c.out, /Second\?/);
});

/** The dashboard's broadcasts from now on (what the app hears and notifies from), as { name, data }. */
async function listen() {
  const seen = [];
  const ctl = new AbortController();
  const res = await fetch(`${URL_}/api/events`, { signal: ctl.signal });
  (async () => {
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      for (let i; (i = buf.indexOf("\n\n")) >= 0; buf = buf.slice(i + 2)) {
        const frame = buf.slice(0, i);
        const name = /^event: (.+)$/m.exec(frame);
        const data = /^data: (.+)$/m.exec(frame);
        if (name && data) seen.push({ name: name[1], data: JSON.parse(data[1]) });
      }
    }
  })().catch(() => {});
  return { seen, stop: () => ctl.abort() };
}

test("a report whose sections only say there's nothing files no ask and no to-do", async () => {
  const t = await spawnTask("nothing left", "stub:report=ready-for-review\nstub:question=None left.\nstub:action=N/A\nstub:you=Nothing yet.");
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "reported");
  await waitFor(idle(t.taskId), 5000, "idle");
  assert.match(fs.readFileSync(path.join(DATA, "tasks", t.taskId, "report.md"), "utf8"), /## Open questions\n- None left\.\n[\s\S]*## For you\n- Nothing yet\./, "the report says so");
  const inbox = await api("GET", "/api/inbox");
  assert.deepEqual([...inbox.decisions, ...inbox.todos].filter((x) => x.taskId === t.taskId), []);
});

test("a report's For-you bullets are to-dos in step with its rewrites, each announced once", async () => {
  const bus = await listen();
  try {
    const t = await spawnTask("for you", "stub:noreport");
    await waitFor(idle(t.taskId), 15000, "idle");
    const report = async (...yours) => {
      const hash = meta(t.taskId).reportHash;
      assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: ["stub:report=ready-for-review", ...yours.map((y) => `stub:you=${y}`)].join("\n") })).ok, true);
      await waitFor(() => meta(t.taskId).reportHash !== hash, 15000, "report rewritten");
      await waitFor(idle(t.taskId), 5000, "idle");
      return (await api("GET", "/api/inbox")).todos.filter((x) => x.taskId === t.taskId);
    };
    const first = await report("Rotate the token", "Close the sign-in tabs", "Restart the app");
    assert.deepEqual(first.map((x) => [x.kind, x.text]), [["todo", "Rotate the token"], ["todo", "Close the sign-in tabs"], ["todo", "Restart the app"]]);
    assert.equal((await api("POST", "/api/todos/done", { key: first[2].key })).ok, true);
    const second = await report("rotate  the TOKEN", "Restart the app", "Add the key");
    assert.deepEqual(second.map((x) => [x.key, x.text]), [[first[0].key, "Rotate the token"], [second[1].key, "Add the key"]], "kept as it was, however spaced; dropped and ticked ones gone; one new");
    const third = await report("Close the sign-in tabs");
    assert.deepEqual(third.map((x) => x.text), ["Close the sign-in tabs"], "a bullet the report had dropped comes back");
    const file = JSON.parse(fs.readFileSync(path.join(DATA, "tasks", "todos.json"), "utf8")).filter((x) => x.taskId === t.taskId);
    assert.deepEqual(file.filter((x) => x.dropped).map((x) => x.text), ["Rotate the token", "Close the sign-in tabs", "Add the key"]);
    assert.equal(file.find((x) => x.text === "Restart the app").dropped, undefined, "ticked off, not dropped");
    const told = bus.seen.filter((e) => e.name === "outcome" && e.data.taskId === t.taskId).map((e) => e.data.todos);
    assert.deepEqual(told, [["Rotate the token", "Close the sign-in tabs", "Restart the app"], ["Add the key"], ["Close the sign-in tabs"]], "each new to-do in one outcome's notification, once");
    // A bullet longer than a to-do keeps is still the same one when the rest of the report changes.
    const long = `Rotate ${"every key ".repeat(420)}`.trim();
    const [kept] = (await report(long)).filter((x) => x.text.startsWith("Rotate every key"));
    assert.ok(kept.text.length < long.length, "stored cut");
    assert.deepEqual((await report(long, "Restart the app")).filter((x) => x.text.startsWith("Rotate every key")).map((x) => x.key), [kept.key]);
    const longs = JSON.parse(fs.readFileSync(path.join(DATA, "tasks", "todos.json"), "utf8")).filter((x) => x.taskId === t.taskId && x.text.startsWith("Rotate every key"));
    assert.equal(longs.length, 1, "not dropped and filed again");
  } finally {
    bus.stop();
  }
});

test("the orchestrator's asks and to-dos reach the Inbox; only you answer them, back into its chat", async () => {
  const bus = await listen();
  const orch = { BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: "orchestrator" };
  try {
    const a = cliAs(orch, "ask", "Ship the export fix on Friday?", "Friday (recommended)", "Monday, after QA", "--why", "QA is out on Thursday");
    assert.equal(a.code, 0, a.err);
    const id = /^(d-\S+) asked/.exec(a.out)[1];
    let d = (await api("GET", "/api/inbox")).decisions.find((x) => x.id === id);
    assert.deepEqual([d.taskId, d.from, d.title, d.question, d.detail], ["orchestrator", "orchestrator", "Orchestrator", "Ship the export fix on Friday?", "QA is out on Thursday"]);
    assert.deepEqual(d.options.map((o) => [o.key, o.label, o.recommended]), [["A", "Friday", true], ["B", "Monday, after QA", false]]);
    assert.match(cliAs(orch, "ask", "Ship the export fix on Friday?", "A) Friday (recommended)", "B) Monday, after QA", "--why", "QA is out on Thursday").out, /already asked/, "options it lettered itself aren't lettered twice");
    const todo = cliAs(orch, "todo", "Renew the staging certificate");
    assert.equal(todo.code, 0, todo.err);
    assert.match(cliAs(orch, "todo", "Renew  the staging certificate").out, /already a to-do/);
    const td = (await api("GET", "/api/inbox")).todos.find((x) => x.taskId === "orchestrator");
    assert.deepEqual([td.kind, td.text, td.title], ["todo", "Renew the staging certificate", "Orchestrator"]);
    const items = () => bus.seen.filter((e) => e.name === "item" && e.data.taskId === "orchestrator").map((e) => [e.data.kind, e.data.texts]);
    await waitFor(() => items().length >= 2, 3000, "announced");
    assert.deepEqual(items(), [["question", ["Ship the export fix on Friday?"]], ["todo", ["Renew the staging certificate"]]], "each announced once");

    // A worker files neither: bin/bridge, the server and (policy.test.js) the guard refuse it.
    const w = await spawnTask("not an orchestrator", "stub:noreport");
    assert.equal(cliAs({ BRIDGE_TASK_ID: w.taskId }, "ask", "Ship it?").code, 1);
    for (const [route, body] of [["/api/inbox/ask", { question: "Ship it?" }], ["/api/inbox/todo", { text: "Do it" }]]) {
      assert.equal((await api("POST", route, { ...body, by: w.taskId })).status, 403, `${route} as a worker`);
      assert.equal((await api("POST", route, body)).status, 403, `${route} as nobody`);
    }
    // No session answers it, relay on or not; the orchestrator may only withdraw its own.
    await relay(true);
    try {
      for (const [session, args] of [[orch, ["decide", id, "A) Friday"]], [orch, ["defer", id, "2099-01-01"]], [{ BRIDGE_TASK_ID: w.taskId }, ["decide", id, "A) Friday"]], [{ BRIDGE_TASK_ID: w.taskId }, ["dismiss", id]]]) {
        const r = cliAs(session, ...args);
        assert.deepEqual([r.code, /Alex's to answer, in the Inbox/.test(r.err)], [1, true], args.join(" "));
      }
      await new Promise((res) => setTimeout(res, 500));
      d = (await api("GET", "/api/inbox")).decisions.find((x) => x.id === id);
      assert.equal(d.state, "open", "relay leaves it for you");
    } finally {
      await relay(false);
    }
    // Your pick goes back to the orchestrator's chat.
    assert.equal((await api("POST", `/api/decisions/${id}`, { action: "answer", answer: "A) Friday" })).ok, true);
    const said = await waitFor(async () => ((await api("GET", "/api/runs/orchestrator")).run.messages || []).find((m) => m.role === "harness" && m.text.includes("A) Friday")), 10000, "the answer in its chat");
    assert.match(said.text, /^\[harness\] Alex answered in the Inbox:\n"""\nShip the export fix on Friday\?/);
    assert.doesNotMatch(said.text, /update your report/);
    await waitFor(idle("orchestrator"), 10000, "its turn ends");
    const withdraw = cliAs(orch, "ask", "Keep the old route?");
    const wid = /^(d-\S+) asked/.exec(withdraw.out)[1];
    assert.equal(cliAs(orch, "dismiss", wid).code, 0, "withdrawn: you answered in its chat");
    assert.ok(!(await api("GET", "/api/inbox")).todos.some((x) => x.decisionId === wid), "a session's dismissal is no to-do");
    assert.equal((await api("POST", "/api/todos/done", { key: td.key })).ok, true);
  } finally {
    bus.stop();
  }
});

test("an ask you deferred is still the one ask: the orchestrator asking again files nothing new", async () => {
  const ask = () => api("POST", "/api/inbox/ask", { by: "orchestrator", question: "Rename the export button?" });
  const first = await ask();
  assert.equal(first.duplicate, false);
  assert.equal((await api("POST", `/api/decisions/${first.decision.id}`, { action: "defer", answer: "2099-01-01" })).ok, true);
  const again = await ask();
  assert.deepEqual([again.duplicate, again.decision.id], [true, first.decision.id]);
  assert.equal((await api("POST", `/api/decisions/${first.decision.id}`, { action: "todo" })).ok, true);
  assert.equal((await api("POST", "/api/todos/done", { key: `dismissed:${first.decision.id}` })).ok, true);
});

test("a chat without a report that ends its turn asking you shows as needing you, until it moves on", async () => {
  const bus = await listen();
  try {
    // A worker has a report for that: its question in chat files nothing.
    const w = await spawnTask("worker asks", "stub:noreport\nstub:say=Should I keep going?");
    await waitFor(statusIs(w.taskId, "idle"), 15000, "idle");
    await waitFor(idle(w.taskId), 5000);
    assert.ok(!(await api("GET", "/api/inbox")).decisions.some((x) => x.taskId === w.taskId));

    // An imported chat does.
    const t = await spawnTask("imported", "stub:noreport");
    await waitFor(idle(t.taskId), 15000, "idle");
    const file = path.join(DATA, "tasks", t.taskId, "meta.json");
    fs.writeFileSync(file, JSON.stringify({ ...meta(t.taskId), imported: { agent: "claude", id: "x" } }));
    const turn = async (text, status) => {
      assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text })).ok, true);
      await waitFor(statusIs(t.taskId, status), 15000, status);
      await waitFor(idle(t.taskId), 5000);
      return (await api("GET", "/api/inbox")).decisions.filter((x) => x.taskId === t.taskId);
    };
    const asks = await turn("stub:say=Done: the export keeps its last page.\\n\\nDecisions for you:\\n1. Merge it now?\\n2. Backport it to v2?\\n\\nThe branch is pushed.", "needs-input");
    assert.deepEqual(asks.map((x) => [x.from, x.question, x.detail]), [["chat", "Decisions for you", "1. Merge it now?\n2. Backport it to v2?"]]);
    assert.ok((await api("GET", "/api/runs")).runs.find((r) => r.runId === t.taskId).task.status === "needs-input", "on the board as needing you");
    const r = cliAs({ BRIDGE_TASK_ID: t.taskId }, "decide", asks[0].id, "yes");
    assert.equal(r.code, 1, "a session doesn't answer it");
    const items = bus.seen.filter((e) => e.name === "item" && e.data.taskId === t.taskId);
    assert.deepEqual(items.map((e) => [e.data.kind, e.data.title, e.data.texts]), [["question", "imported", ["Decisions for you"]]], "announced once");

    // Your answer goes back as its next message; that turn supersedes nothing else.
    assert.equal((await api("POST", `/api/decisions/${asks[0].id}`, { action: "answer", answer: "Merge it, no backport" })).ok, true);
    await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.some((m) => m.role === "harness" && /answered in the Inbox:[\s\S]*Merge it, no backport$/.test(m.text)), 10000, "the answer in the chat");
    await waitFor(idle(t.taskId), 10000);
    // A last paragraph that asks; then a turn you start some other way moves it on.
    const next = await turn("stub:say=Merged.\\n\\nWant me to tag a release?", "needs-input");
    assert.deepEqual(next.map((x) => x.question), ["Want me to tag a release?"]);
    const done = await turn("stub:say=Here is the changelog.", "ready-for-review");
    assert.deepEqual(done, [], "its next turn superseded the ask; this one asks nothing");
  } finally {
    bus.stop();
  }
});

test("Summary hands the orchestrator the catch-up in one turn", async () => {
  assert.equal((await api("POST", "/api/brief", { since: "soon", orchestrator: "orchestrator" })).status, 400);
  await waitFor(idle("orchestrator"), 15000, "orchestrator idle");
  const out = await api("POST", "/api/brief", { since: "1h", orchestrator: "orchestrator" });
  assert.equal(out.runId, "orchestrator");
  const msg = await waitFor(async () => (await api("GET", "/api/runs/orchestrator")).run.messages.find((m) => m.role === "relay" && m.text.startsWith("[harness] BRIEF")), 10000, "brief turn");
  for (const h of ["## Waiting on you", "## To-dos", "## Workers", "## What happened (last 1h)"]) assert.ok(msg.text.includes(h), h);
  assert.doesNotMatch(msg.text, /Slack, not started/, "nothing watches Slack");
  assert.match(msg.text, /First\?/, "the open question is in it");
});

test("Summary marks what each live worker is doing", async () => {
  const t = await spawnTask("busy worker", "stub:wait=5\nstub:report=ready-for-review");
  await waitFor(async () => (await api("GET", "/api/tasks")).tasks.some((x) => x.id === t.taskId && x.tool === "Bash"), 10000, "worker in a Bash call");
  await api("POST", "/api/brief", { since: "1h", orchestrator: "orchestrator" });
  const msg = await waitFor(async () => (await api("GET", "/api/runs/orchestrator")).run.messages.findLast((m) => m.role === "relay" && m.text.includes(t.taskId)), 15000, "brief turn");
  assert.ok(msg.text.includes(`- ${t.taskId} [working, live: Bash] busy worker`), msg.text);
  assert.match(msg.text, /where each live worker stands/);
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000);
  await waitFor(idle(t.taskId), 5000);
  await api("POST", `/api/runs/${t.taskId}/archive`, {});
});

test("an orchestrator's Summary and Explain cover only its scope: its project, or every project for Default's", async () => {
  const repoAt = (name) => {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir, { recursive: true });
    for (const args of [["init", "-q", "-b", "main"], ["config", "user.email", "t@example.com"], ["config", "user.name", "t"], ["config", "commit.gpgsign", "false"]]) git(args, dir);
    fs.writeFileSync(path.join(dir, "README.md"), `${name}\n`);
    git(["add", "."], dir);
    git(["commit", "-q", "-m", "init"], dir);
    return dir;
  };
  const projA = (await api("GET", "/api/projects")).projects.find((p) => p.path === REPO);
  const projB = (await api("POST", "/api/projects", { path: repoAt("scope-b") })).project;
  const loose = repoAt("scope-loose");
  const orchA = (await api("POST", `/api/projects/${projA.id}/orchestrator`, {})).runId;
  const orchB = (await api("POST", `/api/projects/${projB.id}/orchestrator`, {})).runId;
  const task = async (repo, title) => {
    const r = await api("POST", "/api/tasks", { repo, title, brief: "x", start: false });
    assert.equal(r.ok, true, r.error);
    return r.taskId;
  };
  const a1 = await task(REPO, "SCOPE-A1 first in A");
  const a2 = await task(REPO, "SCOPE-A2 sibling in A");
  const b1 = await task(projB.path, "SCOPE-B1 in B");
  const d1 = await task(loose, "SCOPE-D1 in Default");
  for (const [by, text] of [[orchA, "SCOPE-TODO-A"], [orchB, "SCOPE-TODO-B"], ["orchestrator", "SCOPE-TODO-D"]]) assert.equal((await api("POST", "/api/inbox/todo", { by, text })).ok, true);
  const projectOf = async (id) => (await api("GET", "/api/runs")).runs.find((r) => r.runId === id).project;
  assert.deepEqual([await projectOf(a1), await projectOf(b1), await projectOf(d1)], [projA.id, projB.id, "default"]);

  // Refused, never widened to every project: unknown or malformed orchestrators, both or neither target.
  for (const body of [{ orchestrator: "orchestrator-nope" }, { orchestrator: "orchestrator-default" }, { orchestrator: "nope" }, { orchestrator: a1 }, { orchestrator: orchA, runId: a1 }, {}, { runId: orchA }, { runId: "nope" }]) {
    for (const route of ["/api/brief", "/api/explain"]) assert.equal((await api("POST", route, { since: "1h", ...body })).status, 400, `${route} ${JSON.stringify(body)}`);
  }

  const marks = ["SCOPE-A1", "SCOPE-A2", "SCOPE-B1", "SCOPE-D1", "SCOPE-TODO-A", "SCOPE-TODO-B", "SCOPE-TODO-D"];
  const sees = (text) => marks.filter((m) => text.includes(m));
  const asked = async (orch, route, head, since) => {
    await waitFor(idle(orch), 20000, `${orch} idle`);
    const before = (await api("GET", `/api/runs/${orch}`)).run.messages.length;
    const out = await api("POST", route, { orchestrator: orch, since });
    assert.equal(out.runId, orch, out.error);
    const msg = await waitFor(async () => (await api("GET", `/api/runs/${orch}`)).run.messages.slice(before).find((m) => m.role === "relay" && m.text.startsWith(head)), 10000, `${route} turn in ${orch}`);
    return msg.text;
  };
  const briefA = await asked(orchA, "/api/brief", "[harness] BRIEF", "61m");
  assert.deepEqual(sees(briefA), ["SCOPE-A1", "SCOPE-A2", "SCOPE-TODO-A"], briefA);
  assert.match(briefA, new RegExp(`Summary of the ${projA.name} project over the last 61m`));
  assert.ok(!briefA.includes(b1) && !briefA.includes(d1), "no other project's chat ids");
  const briefB = await asked(orchB, "/api/brief", "[harness] BRIEF", "62m");
  assert.deepEqual(sees(briefB), ["SCOPE-B1", "SCOPE-TODO-B"], briefB);
  const briefD = await asked("orchestrator", "/api/brief", "[harness] BRIEF", "63m");
  assert.deepEqual(sees(briefD), marks, "Default's covers every project");
  assert.match(briefD, /Summary of every project over the last 63m/);

  const explainA = await asked(orchA, "/api/explain", "[harness] EXPLAIN");
  assert.deepEqual(sees(explainA), ["SCOPE-A1", "SCOPE-A2"], explainA);
  assert.match(explainA, new RegExp(`explain the work in the ${projA.name} project in plain language`));
  const explainB = await asked(orchB, "/api/explain", "[harness] EXPLAIN");
  assert.deepEqual(sees(explainB), ["SCOPE-B1"], explainB);
  const explainD = await asked("orchestrator", "/api/explain", "[harness] EXPLAIN");
  assert.deepEqual(sees(explainD), ["SCOPE-A1", "SCOPE-A2", "SCOPE-B1", "SCOPE-D1"]);

  // A Default-project worker's own pair asks only itself; no orchestrator hears of it.
  const before = (await api("GET", "/api/runs/orchestrator")).run.messages.length;
  assert.equal((await api("POST", "/api/brief", { runId: d1 })).runId, d1);
  assert.equal((await api("POST", "/api/explain", { runId: d1 })).runId, d1);
  await waitFor(async () => {
    const m = (await api("GET", `/api/runs/${d1}`)).run.messages.filter((x) => x.role === "user").map((x) => x.text);
    return m.some((t) => /^Where does your work stand\?/.test(t)) && m.some((t) => /^Explain this chat to me in plain language/.test(t));
  }, 10000, "the worker's own Summary and Explain");
  assert.equal((await api("GET", "/api/runs/orchestrator")).run.messages.length, before, "Default's orchestrator isn't asked");

  // `bridge catchup` (`GET /api/catchup`) is unchanged: every project's.
  const todos = JSON.stringify((await api("GET", "/api/catchup?since=1h")).todos);
  assert.ok(["SCOPE-TODO-A", "SCOPE-TODO-B", "SCOPE-TODO-D"].every((m) => todos.includes(m)), todos);
  for (const id of [a1, a2, b1, d1]) await api("POST", `/api/runs/${id}/archive`, {});
  for (const orch of [orchA, orchB, "orchestrator"]) await waitFor(idle(orch), 20000, `${orch} idle`);
});

test("in a chat, Explain and Summary ask that chat itself, as your message", async () => {
  const t = await spawnTask("explain yourself", "x", { start: false });
  assert.equal((await api("POST", "/api/brief", { runId: "orchestrator" })).status, 400, "an orchestrator's Summary is its catch-up");
  assert.equal((await api("POST", "/api/brief", { runId: "nope" })).status, 400, "no such chat");
  assert.equal((await api("POST", "/api/explain", { runId: "orchestrator" })).status, 400, "an orchestrator isn't explained");
  const said = (re) => waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.find((m) => m.role === "user" && re.test(m.text)), 10000, "the chat's own message");
  assert.equal((await api("POST", "/api/explain", { runId: t.taskId })).runId, t.taskId);
  const plain = await said(/^Explain this chat to me in plain language\. In this order: 1\. What it is/);
  assert.ok(plain.text.includes("5. Open questions"), plain.text);
  assert.equal((await api("POST", "/api/brief", { runId: t.taskId, since: "soon" })).runId, t.taskId, "one chat has no window");
  await said(/^Where does your work stand\? In a few lines: what's done, what's in flight, what's waiting on me, and the links/);
  const skill = path.join(ENV.BRIDGE_MCP_HOME, ".claude", "skills", "explain");
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, "SKILL.md"), "---\nname: explain\n---\nExplain $ARGUMENTS.\n");
  try {
    await api("POST", "/api/explain", { runId: t.taskId });
    await said(/^\/explain$/);
  } finally {
    fs.rmSync(skill, { recursive: true, force: true });
  }
  const orch = (await api("GET", "/api/runs/orchestrator")).run.messages;
  assert.ok(!orch.some((m) => /explain yourself|Where does your work stand/.test(m.text || "")), "the orchestrator isn't asked");
  await waitFor(idle(t.taskId), 20000, "chat idle");
  await api("POST", `/api/runs/${t.taskId}/archive`, {});
});

test("no report: an answer ends quietly; changed code gets one nudge, then idle-without-report", async () => {
  const q = await spawnTask("a question", "stub:noreport");
  await waitFor(statusIs(q.taskId, "idle"), 15000, "idle after an answer");
  await waitFor(idle(q.taskId), 5000);
  const qrun = (await api("GET", `/api/runs/${q.taskId}`)).run;
  assert.ok(!qrun.messages.some((m) => m.role === "harness"), "no nudge for a turn that changed nothing");
  assert.ok(!qrun.messages.some((m) => m.role === "user" && /\*\*Brief\*\*/.test(m.text)), "the brief shows as the plain request");

  const a = await spawnTask("silent", "stub:noreport\nstub:edit");
  await waitFor(statusIs(a.taskId, "idle-without-report"), 15000, "idle-without-report");
  const run = (await api("GET", `/api/runs/${a.taskId}`)).run;
  assert.equal(run.messages.filter((m) => m.role === "harness" && /haven't written/.test(m.text)).length, 1, "nudged exactly once");

  const b = await spawnTask("forgetful", "stub:noreport\nstub:edit\nstub:report-on-nudge");
  await waitFor(statusIs(b.taskId, "ready-for-review"), 15000, "report after nudge");
});

test("a follow-up on a chat with a report isn't nudged to rewrite it", async () => {
  const t = await spawnTask("explain", "stub:report=ready-for-review");
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000);
  await waitFor(idle(t.taskId), 5000);
  const r = await api("POST", `/api/runs/${t.taskId}/followup`, { text: "what does it mean? stub:noreport" });
  assert.equal(r.ok, true, r.error);
  await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "assistant" && m.state === "done").length >= 2, 15000, "follow-up done");
  await waitFor(idle(t.taskId), 5000);
  await new Promise((res) => setTimeout(res, 500));
  const run = (await api("GET", `/api/runs/${t.taskId}`)).run;
  assert.ok(!run.messages.some((m) => m.role === "harness"), "no nudge");
  assert.equal(meta(t.taskId).status, "ready-for-review");
  // Only the resumed turn waits for MCP servers, so their tools aren't dropped and re-added.
  const waits = fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").map(JSON.parse).filter((l) => l.argv && l.env.BRIDGE_TASK_ID === t.taskId).map((l) => l.env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS);
  assert.deepEqual(waits, [undefined, "30000"]);
});

test("relay off: a worker's outcome stays with you; on: it goes to its project's orchestrator, not Default's", async () => {
  const project = (await api("GET", "/api/projects")).projects.find((p) => p.path === REPO);
  const relayed = async (orch, id) => (((await api("GET", `/api/runs/${orch}`)).run || {}).messages || []).some((m) => m.role === "relay" && m.text.includes(id));
  const off = await spawnTask("mine", "stub:report=needs-input\nstub:question=Which?");
  await waitFor(statusIs(off.taskId, "needs-input"), 15000);
  await new Promise((res) => setTimeout(res, 800));
  assert.ok(!(await relayed(`orchestrator-${project.id}`, off.taskId)), "relay off: not relayed");
  await relay(true);
  try {
    const on = await spawnTask("mine too", "stub:report=needs-input\nstub:question=Which one?");
    await waitFor(() => relayed(`orchestrator-${project.id}`, on.taskId), 15000, "a worker you started is relayed");
    assert.ok(!(await relayed("orchestrator", on.taskId)), "not to Default's orchestrator");
  } finally {
    await relay(false);
  }
});

test("a Codex chat streams over its app server, and its next turn resumes the thread in the same sandbox", async () => {
  const t = await spawnTask("codex sandbox", "stub:wait=2\nstub:report=ready-for-review", { opts: { agent: "codex", permissionMode: "acceptEdits" } });
  const last = async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "assistant").pop();
  await waitFor(async () => {
    const m = await last();
    return m && m.state === "running" && (m.steps || []).some((s) => s.kind === "text" && s.text === "Codex stub ");
  }, 10000, "its first words, mid-turn");
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "report");
  await waitFor(idle(t.taskId), 5000, "idle");
  const m = await last();
  assert.equal(m.text, "Codex stub turn done.");
  assert.equal(m.usage.context, 10, "the last call's prompt");
  assert.equal(m.contextWindow, 258400);
  assert.equal(m.session, (await api("GET", `/api/runs/${t.taskId}`)).run.agentSessions.codex, "the thread it ran in");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "one more" })).ok, true);
  await waitFor(() => argvOf(t.taskId).length === 2, 10000, "the next turn");
  await waitFor(idle(t.taskId), 10000, "idle");
  assert.deepEqual(argvOf(t.taskId), [["app-server"], ["app-server"]]);
  const thread = `th-${stubLines(t.taskId)[0].pid}`;
  const calls = stubLines(t.taskId).filter((l) => l.rpc);
  assert.deepEqual(calls.map((l) => [l.rpc, l.params.threadId || ""]), [["thread/start", ""], ["turn/start", thread], ["thread/resume", thread], ["turn/start", thread]]);
  for (const c of calls.filter((l) => l.rpc === "turn/start")) {
    assert.equal(c.params.sandboxPolicy.type, "workspaceWrite");
    assert.ok(c.params.sandboxPolicy.writableRoots.includes(path.join(DATA, "tasks", t.taskId)), "its report's folder is writable in the sandbox");
  }
});

test("a Devin chat's / list is Devin's own: its built-ins and skills, less what Bridge's pickers own", async () => {
  const t = await spawnTask("devin commands", "stub:report=ready-for-review", { opts: { agent: "devin", permissionMode: "acceptEdits" } });
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "report");
  const { commands } = await api("GET", `/api/commands?runId=${t.taskId}`);
  const by = Object.fromEntries(commands.map((c) => [c.name, c]));
  assert.deepEqual(commands.map((c) => c.name), ["compact", "context", "goal", "playbooks:ship", "stub-devin-skill"]);
  assert.deepEqual([by.goal.source, by.goal.hint], ["built-in", "[<objective>|resume|clear]"]);
  assert.deepEqual([by["playbooks:ship"].source, by["playbooks:ship"].scope], ["skill", "playbooks"]);
  assert.ok(!by.review, "Claude's built-ins aren't Devin's");
  const claude = await spawnTask("claude commands", "stub:report=ready-for-review");
  assert.ok((await api("GET", `/api/commands?runId=${claude.taskId}`)).commands.some((c) => c.name === "stub-skill"), "a Claude chat keeps Claude's");
});

test("Compact is native where the agent has it headless: Codex's thread/compact/start, Devin's /compact; Cursor, and a focus they can't take, get a briefing", async () => {
  const compacted = async (agent, body = {}) => {
    const t = await spawnTask(`${agent} compacts`, "stub:report=ready-for-review", { opts: { agent, permissionMode: "acceptEdits" } });
    await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, `${agent}'s report`);
    await waitFor(idle(t.taskId), 5000, "idle");
    const session = (await api("GET", `/api/runs/${t.taskId}`)).run.agentSessions[agent];
    const out = await api("POST", `/api/runs/${t.taskId}/compact`, body);
    assert.equal(out.ok, true, out.error);
    return { t, out, session };
  };
  for (const agent of ["codex", "devin"]) {
    const { t, out, session } = await compacted(agent);
    assert.equal(out.native, true, agent);
    // Devin's takes a moment: what you send meanwhile waits for it rather than steering it.
    if (agent === "devin") assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "after the compaction", mode: "steer" })).steered, false, "queued, not steered");
    await waitFor(async () => (await replies(t.taskId)).some((m) => m.kind === "compact" && m.state !== "running") && idle(t.taskId)(), 15000, `${agent}'s compaction`);
    const m = (await replies(t.taskId)).find((x) => x.kind === "compact");
    assert.equal(m.state, "done", `${agent}: ${m.error || ""}`);
    assert.match(m.text, /^Compacted the conversation from \d+k tokens of context$/, agent);
    assert.ok(m.compact.pre > 0, `${agent}: what it held, from the turn before`);
    assert.equal(m.usage.context, 0, `${agent} doesn't say what's left: the meter waits for its next turn`);
    const run = (await api("GET", `/api/runs/${t.taskId}`)).run;
    assert.equal(run.agentSessions[agent], session, `${agent} keeps its session`);
    assert.equal(run.compactBrief, undefined);
    const lines = stubLines(t.taskId);
    assert.ok(agent === "codex" ? lines.some((l) => l.compact === session) : lines.some((l) => l.prompt === "/compact"), `${agent}'s own command`);
  }
  for (const [agent, body] of [["cursor", {}], ["codex", { instructions: "keep the CSV bits" }]]) {
    const { t, out } = await compacted(agent, body);
    assert.equal(out.native, false, agent);
    const run = (await api("GET", `/api/runs/${t.taskId}`)).run;
    assert.equal(run.agentSessions[agent], "", `${agent}'s next turn opens a fresh session`);
    assert.equal(run.compactBrief.agent, agent);
  }
});

test("a Devin turn streams over ACP as it runs, and its next turn loads the same session in the chat's mode: plan, which asks you to leave it", async () => {
  const t = await spawnTask("devin stream", "stub:wait=2\nstub:report=ready-for-review", { opts: { agent: "devin", permissionMode: "acceptEdits" } });
  const last = async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "assistant").pop();
  await waitFor(async () => {
    const m = await last();
    return m && m.state === "running" && (m.steps || []).some((s) => s.kind === "text" && s.text === "Devin stub ");
  }, 10000, "its first words, mid-turn");
  assert.deepEqual((await api("GET", "/api/state")).jobs.turns[t.taskId], { id: (await last()).id, agent: "devin" });
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "report");
  await waitFor(idle(t.taskId), 5000, "idle");
  const m = await last();
  assert.equal(m.text, "Devin stub turn done.");
  assert.deepEqual(m.steps.map((s) => `${s.kind}${s.name ? ` ${s.name}` : ""}`), ["thinking", "tool Bash", "text"]);
  assert.equal(m.usage.context, 1500, "the last model call's prompt, not the turn's sum");
  assert.equal(m.contextWindow, 262144, "Devin's own window for the model");
  assert.equal(m.session, (await api("GET", `/api/runs/${t.taskId}`)).run.agentSessions.devin, "the session it ran in");
  assert.equal(m.acu, 0.5);
  const [first] = argvOf(t.taskId);
  assert.deepEqual(first, ["acp", "--process-model", "in-process"]);

  assert.equal((await api("POST", `/api/runs/${t.taskId}/opts`, { opts: { permissionMode: "plan" } })).ok, true);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "one more" })).ok, true);
  await waitFor(() => stubLines(t.taskId).some((l) => l.prompt && l.prompt.includes("one more")), 10000, "the next turn");
  // Devin asks to leave plan mode: its plan waits for you, as Claude's does.
  const ask = await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.pendingAsk, 10000, "the plan waits for you");
  assert.equal(ask.tool, "ExitPlanMode");
  const step = (await last()).steps.find((s) => s.name === "ExitPlanMode");
  assert.equal(step.ask.plan, "1. Add the store.");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/answer`, { askId: ask.id, behavior: "allow" })).ok, true);
  await waitFor(idle(t.taskId), 10000, "idle");
  assert.equal(stubLines(t.taskId).find((l) => l.answered).answered.outcome.optionId, "plan_bypass", "built on in your default mode, Bypass");
  assert.equal(await modeOf(t.taskId), "bypassPermissions");
  const calls = stubLines(t.taskId).filter((l) => l.rpc).map((l) => [l.rpc, l.params.sessionId || "", l.params.modeId || ""]);
  const session = `dv-${stubLines(t.taskId).find((l) => l.argv).pid}`;
  assert.deepEqual(calls, [["session/new", "", ""], ["session/prompt", session, ""], ["session/load", session, ""], ["session/set_mode", session, "plan"], ["session/prompt", session, ""]]);
  assert.ok(!(await last()).steps.some((s) => /replayed/.test(s.text || "")), "the loaded session's replay isn't this turn");
});

test("Codex asks as its own modes do, and you answer: Read Only asks before a file change, Auto before going outside, its questions and plan come to you; full access never asks", async () => {
  const turnStarts = (id) => stubLines(id).filter((l) => l.rpc === "turn/start").map((l) => [l.params.sandboxPolicy.type, l.params.approvalPolicy, (l.params.collaborationMode || {}).mode || ""]);
  const pendingOf = async (id) => waitFor(async () => (await api("GET", `/api/runs/${id}`)).run.pendingAsk, 10000, `${id} asks you`);
  const answered = (id) => waitFor(() => (stubLines(id).find((l) => l.answered) || {}).answered, 10000, `${id} answered`);

  const edits = await spawnTask("codex auto", "stub:codexask=command\nstub:report=ready-for-review", { opts: { agent: "codex", permissionMode: "acceptEdits" } });
  const push = await pendingOf(edits.taskId);
  const card = (await api("GET", "/api/inbox")).permissions.find((p) => p.runId === edits.taskId);
  assert.deepEqual([card.tool, card.command, card.always], ["Bash", "git push origin feat", false], "its own prompt, on its card");
  assert.equal((await api("POST", `/api/runs/${edits.taskId}/answer`, { askId: push.id, behavior: "allow" })).ok, true);
  assert.deepEqual(await answered(edits.taskId), { decision: "accept" });
  await waitFor(statusIs(edits.taskId, "ready-for-review"), 15000, "report");
  assert.deepEqual(turnStarts(edits.taskId), [["workspaceWrite", "on-request", ""]]);

  const manual = await spawnTask("codex read only", "stub:codexask=edit\nstub:report=ready-for-review", { opts: { agent: "codex", permissionMode: "manual" } });
  const edit = await pendingOf(manual.taskId);
  assert.equal(edit.tool, "Edit");
  assert.equal((await api("POST", `/api/runs/${manual.taskId}/answer`, { askId: edit.id, behavior: "deny", message: "not yet" })).ok, true);
  assert.deepEqual(await answered(manual.taskId), { decision: "decline" });
  // Codex's decline carries no words: what you wrote reaches it as the next turn.
  await waitFor(() => turnStarts(manual.taskId).length === 2, 15000, "your words as the next turn");
  assert.deepEqual(turnStarts(manual.taskId), [["readOnly", "on-request", ""], ["readOnly", "on-request", ""]]);
  assert.match(stubLines(manual.taskId).filter((l) => l.prompt).pop().prompt, /(^|\n)not yet$/);
  await api("POST", `/api/runs/${manual.taskId}/stop`, {});
  await waitFor(idle(manual.taskId), 15000, "idle");

  // Plan mode, relay off: its question, then its plan, wait for you; approved, it builds in your default mode in the same reply.
  const plan = await spawnTask("codex plans", "stub:codexask=input\nstub:report=ready-for-review", { opts: { agent: "codex", permissionMode: "plan" } });
  const q = await pendingOf(plan.taskId);
  assert.equal(q.tool, "AskUserQuestion");
  assert.equal((await api("POST", `/api/runs/${plan.taskId}/answer`, { askId: q.id, behavior: "allow", answers: { "Which store?": "Postgres" } })).ok, true);
  assert.deepEqual(await answered(plan.taskId), { answers: { store: { answers: ["Postgres"] } } });
  const exit = await waitFor(async () => {
    const a = (await api("GET", `/api/runs/${plan.taskId}`)).run.pendingAsk;
    return a && a.tool === "ExitPlanMode" && a;
  }, 10000, "the plan waits for you");
  assert.equal(statusIs(plan.taskId, "ready-for-review")(), false, "nothing built before you approve");
  assert.equal((await api("POST", `/api/runs/${plan.taskId}/answer`, { askId: exit.id, behavior: "allow" })).ok, true);
  await waitFor(statusIs(plan.taskId, "ready-for-review"), 15000, "built after the plan");
  assert.deepEqual(turnStarts(plan.taskId), [["readOnly", "on-request", "plan"], ["dangerFullAccess", "never", "default"]], "your default, Bypass, out of plan mode");
  assert.equal(argvOf(plan.taskId).length, 1, "one process");
  assert.equal(await modeOf(plan.taskId), "bypassPermissions");
  assert.equal(stubLines(plan.taskId).filter((l) => l.prompt).pop().prompt, "Implement the plan.");

  const full = await spawnTask("codex full", "stub:report=ready-for-review", { opts: { agent: "codex", permissionMode: "bypassPermissions" } });
  await waitFor(statusIs(full.taskId, "ready-for-review"), 15000, "report");
  assert.deepEqual(turnStarts(full.taskId), [["dangerFullAccess", "never", ""]]);
});

test("Devin's permission requests come to you as its own prompts", async () => {
  const t = await spawnTask("devin asks", "stub:devinask\nstub:report=ready-for-review", { opts: { agent: "devin", permissionMode: "acceptEdits" } });
  const ask = await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.pendingAsk, 10000, "it asks you");
  const card = (await api("GET", "/api/inbox")).permissions.find((p) => p.runId === t.taskId);
  assert.deepEqual([card.tool, card.command], ["Bash", "git push origin feat"]);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/answer`, { askId: ask.id, behavior: "deny", message: "no" })).ok, true);
  await waitFor(() => stubLines(t.taskId).some((l) => l.answered), 15000, "answered");
  assert.equal(stubLines(t.taskId).find((l) => l.answered).answered.outcome.optionId, "reject_once");
  await waitFor(() => stubLines(t.taskId).filter((l) => l.prompt).length === 2, 15000, "your words as the next prompt");
  assert.match(stubLines(t.taskId).filter((l) => l.prompt).pop().prompt, /(^|\n)no$/);
  await api("POST", `/api/runs/${t.taskId}/stop`, {});
  await waitFor(idle(t.taskId), 15000, "idle");
  const steps = (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "assistant")[0].steps;
  assert.equal(steps.find((s) => s.name === "Bash" && s.ask).ask.state, "denied", "on the step it asked about");
});

test("a Devin process that dies mid-turn says why: its error line, not its INFO, and no protocol words", async () => {
  const t = await spawnTask("devin dies", "stub:exit", { opts: { agent: "devin", permissionMode: "acceptEdits" } });
  await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.some((m) => m.role === "assistant" && m.state === "error"), 15000, "the failed turn");
  // Its reason comes on stderr after stdout has closed: it's there once the turn has ended.
  await waitFor(idle(t.taskId), 10000, "idle");
  const m = (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((x) => x.role === "assistant").pop();
  assert.equal(m.text, "Devin stub");
  assert.equal(m.error, "Permission denied: not on your team's IP allowlist", "its words, without the log line's time, level and source");
  await api("POST", `/api/runs/${t.taskId}/archive`, {});
});

test("an interrupted first Devin turn keeps its session: the message sent with the interrupt resumes it", async () => {
  const t = await spawnTask("devin interrupt", "stub:wait=4", { opts: { agent: "devin", permissionMode: "bypassPermissions" } });
  const replies = async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "assistant");
  await waitFor(async () => ((await replies()).at(-1)?.steps || []).some((s) => s.text === "Devin stub "), 10000, "mid-turn");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "and now this", mode: "interrupt" })).interrupted, true);
  await waitFor(() => stubLines(t.taskId).some((l) => l.prompt && l.prompt.includes("and now this")), 10000, "sent as the next turn");
  await waitFor(idle(t.taskId), 10000, "idle");
  const [first, next] = await replies();
  assert.equal(first.state, "stopped");
  assert.equal(next.state, "done");
  const session = `dv-${stubLines(t.taskId).find((l) => l.argv).pid}`;
  assert.deepEqual(stubLines(t.taskId).filter((l) => l.rpc === "session/new" || l.rpc === "session/load").map((l) => [l.rpc, l.params.sessionId || ""]), [["session/new", ""], ["session/load", session]]);
});

test("a Devin turn takes a steer: a further prompt mid-turn, read with the turn's end, in the same reply", async () => {
  const t = await spawnTask("devin steer", "stub:wait=3\nstub:report=ready-for-review", { opts: { agent: "devin", permissionMode: "bypassPermissions" } });
  const replies = async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "assistant");
  await waitFor(async () => ((await replies()).at(-1)?.steps || []).some((s) => s.text === "Devin stub "), 10000, "mid-turn");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "mind the empty case", mode: "steer" })).steered, true);
  await waitFor(idle(t.taskId), 15000, "idle");
  const all = await replies();
  assert.equal(all.length, 1, "no turn of its own");
  assert.equal(all[0].state, "done");
  assert.deepEqual(all[0].steps.find((s) => s.kind === "steer"), { kind: "steer", text: "mind the empty case", state: "read" });
  assert.match(all[0].text, /Steered: mind the empty case/);
  assert.deepEqual(stubLines(t.taskId).filter((l) => l.steer).map((l) => l.steer), ["mind the empty case"], "sent into the turn once");
  assert.equal(argvOf(t.taskId).length, 1, "one process");
});

test("a chat's thinking level and fast mode reach the agent: Claude's --effort and fastMode, Codex's turn/start", async () => {
  // Fetched or not (a model check fetches it), the stub's catalog changes nothing here: Claude
  // gets the nearest level its --effort takes, which its opus offers, Codex the one asked.
  const c = await spawnTask("tuned claude", "stub:report=ready-for-review", { opts: { effort: "ultra", fast: true } });
  await waitFor(statusIs(c.taskId, "ready-for-review"), 15000, "report");
  const [claude] = argvOf(c.taskId);
  assert.equal(claude[claude.indexOf("--effort") + 1], "max");
  assert.equal(JSON.parse(claude[claude.indexOf("--settings") + 1]).fastMode, true);
  const reply = (await api("GET", `/api/runs/${c.taskId}`)).run.messages.find((m) => m.role === "assistant");
  assert.deepEqual([reply.effort, reply.fast], ["max", true], "the turn says what it ran with");

  const x = await spawnTask("tuned codex", "stub:report=ready-for-review", { opts: { agent: "codex", effort: "ultra", fast: true } });
  await waitFor(statusIs(x.taskId, "ready-for-review"), 15000, "report");
  const start = stubLines(x.taskId).find((l) => l.rpc === "turn/start").params;
  assert.deepEqual([start.effort, start.serviceTier], ["ultra", "priority"]);

  const plain = await spawnTask("untuned", "stub:report=ready-for-review", { opts: { effort: "", fast: false } });
  await waitFor(statusIs(plain.taskId, "ready-for-review"), 15000, "report");
  const [p] = argvOf(plain.taskId);
  assert.ok(!p.includes("--effort"));
  assert.equal(JSON.parse(p[p.indexOf("--settings") + 1]).fastMode, undefined);
});

test("a usage limit and a dead worker each become an outcome", async () => {
  const l = await spawnTask("limited", "stub:limit");
  await waitFor(statusIs(l.taskId, "usage-limit"), 15000, "usage-limit");

  const g = await spawnTask("crashy", "stub:exit");
  await waitFor(statusIs(g.taskId, "worker-gone"), 15000, "worker-gone");
  assert.ok((await api("GET", "/api/inbox")).decisions.some((d) => d.taskId === g.taskId && d.kind === "resume"));
});

/** The stub agents' service down (`how`: test/stub.js › STUB_DOWN), or back up. */
const down = (how = "") => fs.writeFileSync(ENV.STUB_DOWN, how);
const up = () => fs.rmSync(ENV.STUB_DOWN, { force: true });
const eventsOf = (id) => fs.readFileSync(path.join(DATA, "tasks", "events.log"), "utf8").trim().split("\n").map(JSON.parse).filter((e) => e.taskId === id);
/** A worker whose checkout has work to report, started now: one the harness would nudge. */
async function worker(title, brief, opts) {
  const t = await spawnTask(title, brief, { start: false, opts });
  fs.writeFileSync(path.join(t.worktree, "work.txt"), "done\n");
  assert.equal((await api("POST", `/api/tasks/${t.taskId}/relaunch`, {})).ok, true);
  return t;
}

test("a turn Devin fails shows its words, gets no nudge, and runs again on its own once Devin answers", async (t0) => {
  t0.after(up);
  down();
  const t = await worker("devin down", "stub:report=ready-for-review", { agent: "devin", permissionMode: "bypassPermissions" });
  await waitFor(statusIs(t.taskId, "retrying"), 15000, "retrying");
  const [failed] = await replies(t.taskId);
  assert.equal(failed.state, "error");
  assert.match(failed.text, /^Authentication failed: that API key was rejected by the Windsurf API server: Permission denied: Your IP address \(203\.0\.113\.7\) is not on your team's IP allowlist/, "Devin's own words, not \"returned nothing\"");
  const run = (await api("GET", `/api/runs/${t.taskId}`)).run;
  assert.ok(run.messages.some((m) => m.phase === "outcome" && /^\*\*agent-error\*\* · Devin failed: Authentication failed.*Bridge runs the turn again once Devin answers$/.test(m.text)));
  assert.ok(!eventsOf(t.taskId).some((e) => e.name === "nudged"), "no nudge for a report");
  assert.ok(!stubLines(t.taskId).some((l) => l.prompt && l.prompt.includes("haven't written")));
  assert.ok(!(await api("GET", "/api/inbox")).decisions.some((d) => d.taskId === t.taskId), "nothing for you while Bridge is on it");
  assert.ok(!run.agentSessions.devin, "no session to resume: Devin never opened one");

  up();
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "the turn again, once Devin answers");
  const after = (await api("GET", `/api/runs/${t.taskId}`)).run;
  assert.deepEqual(after.messages.filter((m) => m.role === "assistant").map((m) => m.state), ["done"], "the failed try is gone with its prompt");
  assert.ok(after.messages.some((m) => /^Retried automatically: Devin answers again \(it had failed: Authentication failed/.test(m.text || "")));
  assert.ok(stubLines(t.taskId).some((l) => l.prompt && l.prompt.includes("<instructions>")), "a fresh session gets the instructions");
});

test("a relaunch that fails too, having no prompt of its own, goes again as a relaunch once the agent answers", async (t0) => {
  t0.after(up);
  down();
  const t = await worker("devin down twice", "stub:report=ready-for-review", { agent: "devin", permissionMode: "bypassPermissions" });
  await waitFor(statusIs(t.taskId, "retrying"), 15000, "retrying");
  // Resume from the Inbox while it waits: yours goes at once, and fails the same way.
  assert.equal((await api("POST", `/api/tasks/${t.taskId}/relaunch`, {})).ok, true);
  await waitFor(async () => (await replies(t.taskId)).filter((m) => m.state === "error").length === 2 && !(await api("GET", "/api/state")).jobs.running.includes(t.taskId), 15000, "the second failure");
  up();
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "relaunched once Devin answers");
  assert.ok(!eventsOf(t.taskId).some((e) => e.name === "retry-failed"));
});

test("a Devin prompt refused mid-session runs again in the same session, sent once", async (t0) => {
  t0.after(up);
  const t = await spawnTask("devin resumes", "stub:report=ready-for-review", { opts: { agent: "devin", permissionMode: "bypassPermissions" } });
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "report");
  await waitFor(idle(t.taskId), 5000, "idle");
  const session = `dv-${stubLines(t.taskId).find((l) => l.argv).pid}`;
  down("prompt");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "one more thing" })).ok, true);
  await waitFor(statusIs(t.taskId, "retrying"), 15000, "retrying");
  assert.equal((await replies(t.taskId)).at(-1).text, "Permission denied: Your IP address (203.0.113.7) is not on your team's IP allowlist. Ask your administrator to add it.");
  up();
  await waitFor(async () => (await replies(t.taskId)).at(-1).state === "done" && (await replies(t.taskId)).length === 2, 15000, "the turn again");
  const calls = stubLines(t.taskId).filter((l) => l.rpc === "session/new" || l.rpc === "session/load").map((l) => [l.rpc, l.params.sessionId || ""]);
  assert.deepEqual(calls, [["session/new", ""], ["session/load", session], ["session/load", session]], "the same session, not a fresh one from a briefing");
  const run = (await api("GET", `/api/runs/${t.taskId}`)).run;
  assert.equal(run.messages.filter((m) => m.role === "user" && m.text === "one more thing").length, 1, "the prompt shows once");
  assert.equal(run.agentSessions.devin, session);
});

test("a Devin session Devin no longer has is yours, and the next turn starts a fresh one from a briefing", async (t0) => {
  t0.after(up);
  const t = await spawnTask("devin lost", "stub:report=ready-for-review", { opts: { agent: "devin", permissionMode: "bypassPermissions" } });
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "report");
  await waitFor(idle(t.taskId), 5000, "idle");
  down("gone");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "carry on" })).ok, true);
  await waitFor(statusIs(t.taskId, "agent-error"), 15000, "agent-error: waiting won't bring it back");
  const run = (await api("GET", `/api/runs/${t.taskId}`)).run;
  assert.equal((await replies(t.taskId)).at(-1).text, "Session not found");
  assert.equal(run.agentSessions.devin, "", "forgotten");
  assert.ok((await api("GET", "/api/inbox")).decisions.some((d) => d.taskId === t.taskId && d.kind === "resume"));
  up();
  assert.equal((await api("POST", `/api/tasks/${t.taskId}/relaunch`, {})).ok, true);
  await waitFor(async () => (await replies(t.taskId)).at(-1).state === "done", 15000, "resumed");
  const last = stubLines(t.taskId).filter((l) => l.rpc === "session/new" || l.rpc === "session/load").at(-1);
  assert.equal(last.rpc, "session/new", "a new session, not the lost one");
  const prompt = stubLines(t.taskId).filter((l) => l.prompt).at(-1).prompt;
  assert.ok(prompt.includes("<instructions>") && prompt.includes("# Your earlier session is gone: carry on from this summary"), "with the instructions and a briefing");
});

test("Claude's API errors fail the turn in its words: one that passes is retried, a bad request is yours, and neither is nudged", async (t0) => {
  t0.after(up);
  down();
  const t = await worker("claude offline", "stub:report=ready-for-review");
  await waitFor(statusIs(t.taskId, "retrying"), 15000, "retrying");
  const [failed] = await replies(t.taskId);
  assert.deepEqual([failed.state, failed.text], ["error", "API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)"]);
  up();
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "retried once its API answers");

  down("bad");
  const b = await worker("claude bad request", "stub:report=ready-for-review");
  await waitFor(statusIs(b.taskId, "agent-error"), 15000, "agent-error");
  assert.match((await replies(b.taskId))[0].text, /^API Error: 400/);
  assert.ok(!eventsOf(b.taskId).some((e) => e.name === "nudged"), "no nudge");
  const d = (await api("GET", "/api/inbox")).decisions.find((x) => x.taskId === b.taskId);
  assert.equal(d.kind, "resume");
  assert.match(d.text, /^agent-error: Claude failed: API Error: 400/);
  assert.match(d.question, /^Claude failed: API Error: 400/, "shown without its status");
});

test("an orchestrator's turn its agent fails goes again once the agent answers, ahead of what's queued", async (t0) => {
  t0.after(up);
  await waitFor(idle("orchestrator"), 15000, "orchestrator idle");
  // What earlier tests left in the Default orchestrator's chat isn't this test's.
  const from = (await api("GET", "/api/runs/orchestrator")).run.messages.length;
  const orch = async () => (await api("GET", "/api/runs/orchestrator")).run.messages.slice(from);
  down();
  assert.equal((await api("POST", "/api/runs/orchestrator/followup", { text: "where are we" })).ok, true);
  await waitFor(async () => (await orch()).some((m) => m.phase === "outcome" && m.text === "**agent-error** · Claude failed: API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED). Bridge runs the turn again once Claude answers"), 15000, "the failure said");
  assert.deepEqual((await replies("orchestrator")).at(-1).steps, [], "Claude's API error message isn't a step: the turn did nothing");
  assert.equal((await api("POST", "/api/runs/orchestrator/followup", { text: "and then this" })).queued, true, "a message sent meanwhile waits for the retry");
  up();
  await waitFor(async () => (await orch()).filter((m) => m.role === "assistant" && m.state === "done").length >= 2 && (await idle("orchestrator")()), 15000, "the turn again, then the queued one");
  const ms = await orch();
  const at = (re) => ms.findIndex((m) => re.test(m.text || ""));
  assert.ok(at(/^Retried automatically: Claude answers again/) >= 0);
  assert.ok(at(/^where are we$/) < at(/^and then this$/), "the retried prompt first");
  assert.equal(ms.filter((m) => m.text === "where are we").length, 1);
  assert.ok(!ms.some((m) => m.role === "assistant" && m.state === "error"), "the failed try is gone with its prompt");
});

test("clearing an orchestrator chat that waits on a retry drops the retry: a message sent after goes at once", async (t0) => {
  t0.after(up);
  await waitFor(idle("orchestrator"), 15000, "orchestrator idle");
  down();
  assert.equal((await api("POST", "/api/runs/orchestrator/followup", { text: "where are we now" })).ok, true);
  await waitFor(async () => (await api("GET", "/api/runs/orchestrator")).run.messages.some((m) => m.phase === "outcome" && /^\*\*agent-error\*\*/.test(m.text) && /Bridge runs the turn again/.test(m.text)), 15000, "the failure said");
  await waitFor(idle("orchestrator"), 5000, "idle");
  assert.equal((await api("POST", "/api/runs/orchestrator/clear")).ok, true);
  // Claude still down: nothing is left checking whether it's back, to file its failure into the cleared chat.
  const checks = anthropicChecks;
  await new Promise((r) => setTimeout(r, 2000));
  assert.equal(anthropicChecks, checks, "no retry left waiting");
  up();
  assert.notEqual((await api("POST", "/api/runs/orchestrator/followup", { text: "fresh start" })).queued, true, "nothing to wait for");
  await waitFor(async () => (await replies("orchestrator")).at(-1).state === "done" && (await idle("orchestrator")()), 15000, "answered");
  const ms = (await api("GET", "/api/runs/orchestrator")).run.messages;
  assert.ok(!ms.some((m) => /^Retried automatically/.test(m.text || "")), "the cleared turn isn't run again");
});

test("a failed turn that leaves a new report ends the retry: the report stands", async (t0) => {
  t0.after(up);
  down();
  const t = await worker("report while down", "stub:report=ready-for-review");
  await waitFor(statusIs(t.taskId, "retrying"), 15000, "retrying");
  fs.writeFileSync(path.join(DATA, "tasks", t.taskId, "report.md"), "---\nstatus: ready-for-review\n---\n## TL;DR\nDone by hand.\n");
  assert.equal((await api("POST", `/api/tasks/${t.taskId}/relaunch`, {})).ok, true);
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "the report stands");
  await waitFor(idle(t.taskId), 5000, "idle");
  const turns = argvOf(t.taskId).length;
  up();
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(argvOf(t.taskId).length, turns, "no retry after the report");
});

test("Cursor that dies offline fails in its stderr's words, and is retried once it lists its models again", async (t0) => {
  t0.after(up);
  down();
  const t = await spawnTask("cursor offline", "stub:report=ready-for-review", { opts: { agent: "cursor", permissionMode: "bypassPermissions" } });
  await waitFor(statusIs(t.taskId, "retrying"), 15000, "retrying");
  assert.equal((await replies(t.taskId))[0].text, "Error: [unavailable] connect ECONNREFUSED 127.0.0.1:9");
  up();
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "the turn again");
});

test("spawn pins a worker to the model named for its agent, every turn on, and refuses one the agent doesn't list", async () => {
  const spawned = (r) => r.out.split(/\s+/)[0];
  const devin = cliAs({ BRIDGE_ROLE: "orchestrator" }, "spawn", "--repo", REPO, "--title", "on swe max", "--brief", "stub:report=ready-for-review", "--agent", "devin", "--agent-model", "swe-2-1-max", "--mode", "bypassPermissions");
  assert.equal(devin.code, 0, devin.err);
  const dv = spawned(devin);
  await waitFor(statusIs(dv, "ready-for-review"), 15000, "report");
  await waitFor(idle(dv), 5000, "idle");
  assert.equal((await api("POST", `/api/runs/${dv}/followup`, { text: "again" })).ok, true);
  await waitFor(() => argvOf(dv).length === 2, 10000, "the next turn");
  await waitFor(idle(dv), 10000, "idle");
  for (const a of argvOf(dv)) assert.equal(a[a.indexOf("--model") + 1], "swe-2-1-max");

  const codex = cliAs({ BRIDGE_ROLE: "orchestrator" }, "spawn", "--repo", REPO, "--title", "on luna", "--brief", "stub:report=ready-for-review", "--agent", "codex", "--agent-model", "gpt-6-luna");
  assert.equal(codex.code, 0, codex.err);
  const cx = spawned(codex);
  await waitFor(statusIs(cx, "ready-for-review"), 15000, "report");
  assert.deepEqual(stubLines(cx).filter((l) => l.rpc === "thread/start" || l.rpc === "turn/start").map((l) => l.params.model), ["gpt-6-luna", "gpt-6-luna"]);

  const cursor = cliAs({ BRIDGE_ROLE: "orchestrator" }, "spawn", "--repo", REPO, "--title", "on opus max", "--brief", "stub:report=ready-for-review", "--agent", "cursor", "--agent-model", "claude-opus-5-5-max");
  assert.equal(cursor.code, 0, cursor.err);
  const cu = spawned(cursor);
  await waitFor(statusIs(cu, "ready-for-review"), 15000, "report");
  const [cuArgv] = argvOf(cu);
  assert.equal(cuArgv[cuArgv.indexOf("--model") + 1], "claude-opus-5-5-max");

  // No --agent: the project's, Claude here, gets the model (it used to go to the other agents' slot).
  const claude = cliAs({ BRIDGE_ROLE: "orchestrator" }, "spawn", "--repo", REPO, "--title", "on opus", "--brief", "stub:report=ready-for-review", "--agent-model", "opus");
  assert.equal(claude.code, 0, claude.err);
  const cl = spawned(claude);
  await waitFor(statusIs(cl, "ready-for-review"), 15000, "report");
  const [clArgv] = argvOf(cl);
  assert.equal(clArgv[clArgv.indexOf("--model") + 1], "opus");
  assert.equal((await api("GET", `/api/runs/${cl}`)).run.opts.model, "opus");

  const before = fs.readdirSync(path.join(DATA, "tasks")).length;
  const wrong = cliAs({ BRIDGE_ROLE: "orchestrator" }, "spawn", "--repo", REPO, "--title", "on a typo", "--brief", "x", "--agent", "devin", "--agent-model", "swe-9");
  assert.equal(wrong.code, 1);
  assert.equal(wrong.err.trim(), 'bridge: Devin has no model "swe-9". Its models: swe-2.1, glm-5.2');
  assert.equal(fs.readdirSync(path.join(DATA, "tasks")).length, before, "nothing made for it");
  const switched = cliAs({ BRIDGE_ROLE: "orchestrator" }, "agent", dv, "codex", "--model", "gpt-9");
  assert.equal(switched.code, 1);
  assert.match(switched.err, /Codex has no model "gpt-9". Its models: gpt-5, gpt-6-luna/);
  assert.equal((await api("GET", `/api/runs/${dv}`)).run.opts.agent, "devin", "a refused switch changes nothing");
  for (const id of [dv, cx, cu, cl]) await api("POST", `/api/runs/${id}/archive`, {});
});

test("every chat runs in its model's largest window (Claude's [1m], Codex's long context, Devin's 1M variant) unless it picks the standard one", async () => {
  await api("GET", "/api/agents"); // the catalog, as the app fetches it when it connects
  const big = await spawnTask("claude in 1M", "stub:report=ready-for-review");
  const small = await spawnTask("claude in 200k", "stub:report=ready-for-review", { opts: { window: "standard" } });
  const codex = await spawnTask("codex long", "stub:report=ready-for-review", { opts: { agent: "codex", agentModel: "gpt-5" } });
  const devin = await spawnTask("devin 1M", "stub:report=ready-for-review", { opts: { agent: "devin", agentModel: "glm-5.2", permissionMode: "bypassPermissions" } });
  for (const t of [big, small, codex, devin]) await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, t.taskId);
  const flag = (argv, f) => argv[argv.indexOf(f) + 1];
  const [b] = argvOf(big.taskId);
  assert.equal(flag(b, "--model"), "opus[1m]", "Claude Code's 1M window: the model API lists the stub's opus at 1M");
  assert.equal(JSON.parse(flag(b, "--settings")).autoCompactWindow, undefined);
  const [s] = argvOf(small.taskId);
  assert.equal(flag(s, "--model"), "opus");
  assert.equal(JSON.parse(flag(s, "--settings")).autoCompactWindow, 200000, "the standard window compacts before 200k");
  assert.equal((await replies(small.taskId)).at(-1).contextWindow, 200000, "and the meter reads 200k");
  assert.deepEqual(argvOf(codex.taskId)[0], ["app-server", "-c", "model_context_window=872000"]);
  assert.equal(flag(argvOf(devin.taskId)[0], "--model"), "glm-5-2-1m");
  for (const t of [big, small, codex, devin]) await api("POST", `/api/runs/${t.taskId}/archive`, {});
});

test("the meter's reading arrives mid-turn: each Cursor call's prompt in its listed window, Claude's window from the start", async () => {
  await api("GET", "/api/agents"); // the catalog, as the app fetches it when it connects
  const { deltas, stop } = await collectDeltas();
  try {
    const cu = await spawnTask("cursor calls", "stub:calls=3\nstub:report=ready-for-review", { opts: { agent: "cursor", agentModel: "claude-opus-5-5-medium", permissionMode: "bypassPermissions" } });
    const cl = await spawnTask("claude standard", "stub:wait=2\nstub:report=ready-for-review", { opts: { window: "standard" } });
    await waitFor(async () => ((await replies(cl.taskId)).at(-1) || {}).state === "running", 10000, "Claude's turn to start");
    assert.equal((await replies(cl.taskId)).at(-1).contextWindow, 200000, "Claude's window before its result says it");
    for (const t of [cu, cl]) await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, t.taskId);
    await waitFor(idle(cu.taskId), 5000, "idle");
    const m = (await replies(cu.taskId)).at(-1);
    assert.equal(m.usage.context, 50010, "the last call's prompt");
    assert.equal(m.usage.cacheRead, 120000, "the turn's sum is still what it cost");
    assert.equal(m.contextWindow, 1000000, "Cursor's list calls it Claude Opus 5.5 1M, its stream Claude Opus 5.5");
    assert.equal(m.session, (await api("GET", `/api/runs/${cu.taskId}`)).run.agentSessions.cursor, "the session it ran in");
    const live = deltas.filter((d) => d.runId === cu.taskId && d.msgId === m.id && d.usage && !d.done);
    assert.deepEqual(live.map((d) => [d.usage.context, d.contextWindow]), [[30010, 1000000], [40010, 1000000], [50010, 1000000]], "each call as it ends");
    const c = (await replies(cl.taskId)).at(-1);
    assert.equal(c.session, (await api("GET", `/api/runs/${cl.taskId}`)).run.sessionId);
    for (const t of [cu, cl]) await api("POST", `/api/runs/${t.taskId}/archive`, {});
  } finally {
    await stop();
  }
});

test("a stop you ask for ends the turn as stopped, not as an error", async () => {
  const t = await spawnTask("stoppy", "stub:wait=30");
  await waitFor(async () => (await api("GET", "/api/state")).jobs.running.includes(t.taskId), 10000, "running");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/stop`)).ok, true);
  await waitFor(idle(t.taskId), 10000, "idle");
  const m = (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((x) => x.role === "assistant").pop();
  assert.equal(m.state, "stopped");
  assert.equal(m.error, undefined);
});

test("a turn's late close (a tool's orphan held stdout) doesn't end the next turn", async () => {
  const t = await spawnTask("orphan", "stub:orphan=7\nstub:report=ready-for-review");
  await waitFor(idle(t.taskId), 12000, "first turn ended by its exit");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "stub:wait=6" })).ok, true);
  await new Promise((r) => setTimeout(r, 3500));
  assert.ok((await api("GET", "/api/state")).jobs.running.includes(t.taskId), "the second turn is still running after the first one's close");
  await waitFor(idle(t.taskId), 15000, "second turn ends");
});

test("bridge spawn --repo resolves a relative path from where it's run", async () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, "bin", "bridge"), "spawn", "--repo", ".", "--title", "relative", "--brief", "x", "--no-start"], { env: ENV, cwd: REPO, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(meta(r.stdout.split(/\s/)[0]).repo, REPO);
});

test("a Slack or Linear link start answers before the slow part; one that fails needs you; a thread's chat is never made twice", async () => {
  // A scratch repo whose fetch takes 2s, and one whose worktrees can't be made.
  const slow = path.join(tmp, "slow");
  const broken = path.join(tmp, "broken");
  for (const dir of [slow, broken]) {
    fs.mkdirSync(dir, { recursive: true });
    git(["init", "-q", "-b", "main"], dir);
    git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], dir);
  }
  git(["remote", "add", "origin", "ssh://slow.invalid/x.git"], slow);
  git(["config", "core.sshCommand", "sh -c 'sleep 2; exit 1'"], slow);
  fs.writeFileSync(`${broken}-worktrees`, "a file where the worktrees go\n");
  const [ps, pb] = [(await api("POST", "/api/projects", { path: slow })).project.id, (await api("POST", "/api/projects", { path: broken })).project.id];
  const start = async (text, project) => {
    const at = Date.now();
    const r = await api("POST", "/api/runs", { text, project, wait: false });
    assert.equal(r.ok, true, r.error);
    assert.ok(Date.now() - at < 1500, `answered in ${Date.now() - at}ms, before the 2s fetch`);
    return r;
  };
  const run = async (id) => (await api("GET", `/api/runs/${id}`)).run;
  const status = async (id) => (await api("GET", "/api/runs")).runs.find((r) => r.runId === id).status;

  // Linear: the chat is there at once, named from the link; its issue's branch and worktree follow.
  const lin = await start("https://linear.app/acme/issue/WEB-801/slow-export stub:report=ready-for-review", ps);
  assert.equal(lin.kind, "linear");
  assert.equal(lin.branch, "");
  assert.equal((await run(lin.runId)).setup, "pending");
  assert.equal(await status(lin.runId), "progress");
  await waitFor(statusIs(lin.runId, "ready-for-review"), 20000, "the Linear worker's report");
  assert.equal(meta(lin.runId).branch, "web-801-slow-export");
  assert.equal(meta(lin.runId).title, "WEB-801 Slow export");
  assert.ok(fs.existsSync(meta(lin.runId).worktree));

  // Slack: the thread's chat at once, your words in it; pasting it again while it sets up opens the same chat.
  const thread = "https://acme.slack.com/archives/C0SLOW001/p1798100000000100";
  const first = await start(`${thread} stub:report=ready-for-review`, ps);
  assert.equal(first.kind, "slack");
  assert.equal(first.started, true);
  const again = await start(`${thread} also this`, ps);
  assert.equal(again.runId, first.runId);
  assert.equal(again.started, false);
  assert.equal(again.sent, true);
  assert.ok((await run(first.runId)).messages.some((m) => m.role === "user" && /stub:report/.test(m.text)), "your words are in the chat at once");
  await waitFor(statusIs(first.runId, "ready-for-review"), 20000, "the Slack worker's report");
  await waitFor(async () => (await run(first.runId)).messages.some((m) => m.role === "user" && /also this$/.test(m.text)) && !(await api("GET", "/api/state")).jobs.running.includes(first.runId), 20000, "the queued words ran");
  assert.equal((await api("GET", "/api/runs")).runs.filter((r) => r.permalink === thread || r.runId === first.runId).length, 1, "one chat for the thread");
  // Once it has run, the link opens it again with your words as its next message.
  const later = await start(`${thread} one more`, ps);
  assert.deepEqual([later.runId, later.started, later.sent], [first.runId, false, true]);

  // Failures: the chat stays with the reason and needs you; the thread's link tries it again.
  const failedLinear = await start("https://linear.app/acme/issue/WEB-802/broken", pb);
  const failedThread = "https://acme.slack.com/archives/C0SLOW001/p1798100000000200";
  const failedSlack = await start(failedThread, pb);
  for (const id of [failedLinear.runId, failedSlack.runId]) {
    const r = await waitFor(async () => ((await run(id)).setup === "failed" ? run(id) : null), 10000, `${id} fails`);
    assert.ok(r.messages.some((m) => m.phase === "setup" && /^Couldn't set up its worktree/.test(m.text)), id);
    assert.equal(await status(id), "needs");
    assert.ok(!stubLines(id).some((l) => l.argv), "no agent ran");
  }
  fs.rmSync(`${broken}-worktrees`);
  const retry = await start(failedThread, pb);
  assert.deepEqual([retry.runId, retry.started], [failedSlack.runId, true]);
  await waitFor(async () => !(await run(retry.runId)).setup && meta(retry.runId).worktree, 10000, "the retried thread's worktree");
});

test("bridge spawn --brief - reads the brief from stdin, every line of it, and refuses an empty one", async () => {
  const run = (input) => spawnSync(process.execPath, [path.join(ROOT, "bin", "bridge"), "spawn", "--repo", REPO, "--title", "from stdin", "--brief", "-", "--no-start"], { env: ENV, input, encoding: "utf8" });
  const r = run("First line.\n\n- second\n- third\n");
  assert.equal(r.status, 0, r.stderr);
  const id = r.stdout.split(/\s/)[0];
  assert.equal(fs.readFileSync(path.join(DATA, "tasks", id, "brief.md"), "utf8"), "# from stdin\n\nFirst line.\n\n- second\n- third\n");
  for (const input of ["", "  \n\n"]) {
    const e = run(input);
    assert.equal(e.status, 1);
    assert.match(e.stderr, /no brief given/);
  }
});

test("a permission ask reaches the dashboard and the answer reaches the worker", async () => {
  const t = await spawnTask("asky", "stub:ask\nstub:report=ready-for-review", { mode: "acceptEdits" });
  const ask = await waitFor(async () => {
    const r = (await api("GET", `/api/runs/${t.taskId}`)).run;
    return r && r.pendingAsk;
  }, 10000, "ask");
  const ans = await api("POST", `/api/runs/${t.taskId}/answer`, { askId: ask.id, behavior: "deny", message: "not this ticket" });
  assert.equal(ans.ok, true);
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000);
});

test("a permission prompt is an Inbox item until answered; always allow sends the agent's rules", async () => {
  const t = await spawnTask("permy", "stub:ask=suggest\nstub:report=ready-for-review", { mode: "acceptEdits" });
  const item = await waitFor(async () => (await api("GET", "/api/inbox")).permissions.find((p) => p.runId === t.taskId), 10000, "inbox item");
  assert.equal(item.tool, "Bash");
  assert.equal(item.command, "gh issue create --title stub", "a ticket write waits for you outside Bypass");
  assert.equal(item.always, true);
  assert.ok(item.title, "it names the chat");
  assert.ok((await api("GET", "/api/inbox")).counts.permissions >= 1);
  const ans = await api("POST", `/api/runs/${t.taskId}/answer`, { askId: item.askId, behavior: "allow", always: true });
  assert.equal(ans.ok, true);
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000);
  const run = (await api("GET", `/api/runs/${t.taskId}`)).run;
  assert.ok(JSON.stringify(run.messages).includes("answer: allow always: 1"), "the rules reached the agent");
  assert.ok(!(await api("GET", "/api/inbox")).permissions.some((p) => p.runId === t.taskId), "answered prompts leave the Inbox");
});

test("relay decides every prompt its workers raise, the ones you start too; off, full access answers Claude Code's own and the rest waits", async (t0) => {
  const transcript = async (id) => JSON.stringify((await api("GET", `/api/runs/${id}`)).run.messages);
  const answered = (id, re) => waitFor(async () => re.test(await transcript(id)), 15000, `${id} answered ${re}`);
  const logged = relayLines;
  // Relay on in the scratch repo's project: every worker there is relay's, whoever started it.
  await relay(true);
  t0.after(() => relay(false));
  const asks = (await api("GET", "/api/inbox")).counts.decisions;
  const cases = [
    ["routine", /answer: allow"/],
    ["own", /answer: allow"/],
    ["", /answer: allow"/],
    ["question", /answer: deny \(Relay is on, so nobody answers questions live in this chat\. Decide it yourself/],
    ["plan", /answer: allow"/],
    ["rm", /answer: deny \(Dangerous rm operation on statically-unresolvable target: command substitution output\. Bridge: deleting data is a hard limit while relay is on/],
  ];
  const before = logged().length;
  for (const [kind, re] of cases) {
    const t = await spawnTask(`relay ${kind || "ticket"}`, `stub:ask${kind ? `=${kind}` : ""}\nstub:report=ready-for-review`);
    await answered(t.taskId, re);
    await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, `${kind} report`);
    assert.ok(!(await api("GET", "/api/inbox")).permissions.some((p) => p.runId === t.taskId), `${kind}: nothing in the Inbox`);
    assert.equal(modeFlag(argvOf(t.taskId)[0]), "acceptEdits", "relay's workers build in accept-edits");
  }
  const entries = logged().slice(before);
  assert.equal(entries.length, cases.length - 1, "each decision is logged, but Claude Code's own plain command");
  assert.match(entries[0].text, /^allowed Bash: curl -X POST https:\/\/api\.example\.com\/hook/);
  assert.equal(entries[1].text, 'allowed Bash (tickets): "gh issue create --title stub"', "a write as you goes out, its exact payload logged");
  assert.match(entries[2].text, /^left "Which store\?" to the agent/);
  assert.equal(entries[3].text, 'approved the plan "Add the store."');
  assert.match(entries[4].text, /^refused Bash: rm -rf .* \(deletes data\)$/);
  const activity = (await api("GET", "/api/catchup?since=1h")).events.filter((e) => e.name === "relay");
  assert.ok(activity.some((e) => e.text === 'allowed Bash (tickets): "gh issue create --title stub"'), "Activity shows the payload");
  assert.equal((await api("GET", "/api/inbox")).counts.decisions, asks, "what relay handled asks nothing of you");
  // A Slack post waits for you, relay or not, its exact payload on the card; relay logs nothing of it.
  const slack = await spawnTask("relay slack", "stub:ask=slack\nstub:report=ready-for-review");
  const post = await waitFor(async () => (await api("GET", "/api/inbox")).permissions.find((p) => p.runId === slack.taskId), 10000, "the Slack post waits for you");
  assert.equal(post.tool, "mcp__slack__slack_send_message");
  assert.match(post.command, /Shipped the export fix/);
  assert.equal((await api("POST", `/api/runs/${slack.taskId}/answer`, { askId: post.askId, behavior: "allow" })).ok, true);
  await answered(slack.taskId, /answer: allow"/);
  await waitFor(statusIs(slack.taskId, "ready-for-review"), 15000, "slack report");
  assert.equal(logged().length, before + entries.length, "your OK on a Slack post isn't relay's to log");

  // Relay off, outside Bypass: a write you approve in the Inbox still shows you its exact payload. On Bypass (the default) every prompt but a question is answered, quietly.
  await relay(false);
  const quiet = logged().length;
  const w = await spawnTask("approve", "stub:report=needs-input\nstub:action=File the ticket stub:approve", { mode: "acceptEdits" });
  const action = await waitFor(async () => (await api("GET", "/api/inbox")).decisions.find((d) => d.taskId === w.taskId && d.kind === "action"), 15000, "action request");
  await waitFor(idle(w.taskId), 5000, "idle");
  assert.equal((await api("POST", `/api/decisions/${action.id}`, { action: "answer" })).ok, true);
  const card = await waitFor(async () => (await api("GET", "/api/inbox")).permissions.find((p) => p.runId === w.taskId), 10000, "the approved write waits for you");
  assert.equal(card.command, "gh issue create --title stub");
  assert.equal((await api("POST", `/api/runs/${w.taskId}/answer`, { askId: card.askId, behavior: "allow" })).ok, true);
  await answered(w.taskId, /answer: allow"/);
  const ok = await spawnTask("bypass routine", "stub:ask=routine\nstub:report=ready-for-review");
  await answered(ok.taskId, /answer: allow"/);
  for (const kind of ["rm", "", "slack"]) {
    const t = await spawnTask(`bypass ${kind || "ticket"}`, `stub:ask${kind ? `=${kind}` : ""}\nstub:report=ready-for-review`);
    await answered(t.taskId, /answer: allow"/);
    await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, `bypass ${kind || "ticket"} report`);
    assert.ok(!(await api("GET", "/api/inbox")).permissions.some((p) => p.runId === t.taskId), `bypass ${kind || "ticket"}: nothing waits for you`);
  }
  const question = await spawnTask("your question", "stub:ask=question\nstub:report=ready-for-review");
  await waitFor(async () => (await api("GET", `/api/runs/${question.taskId}`)).run.pendingAsk, 10000, "a question waits for you");
  await api("POST", `/api/runs/${question.taskId}/stop`);
  await waitFor(idle(question.taskId), 10000, "stopped");
  assert.equal(logged().length, quiet, "relay off logs nothing");
});

test("the Inbox's bulk actions: Approve All allows only Claude Code's own prompts, Deny All declines the rest, Answer All with Recommended takes the one recommended option", async () => {
  const transcript = async (id) => JSON.stringify((await api("GET", `/api/runs/${id}`)).run.messages);
  const answered = (id, re) => waitFor(async () => re.test(await transcript(id)), 15000, `${id} answered ${re}`);
  const bulk = async (action, ids) => {
    const r = await api("POST", "/api/inbox/bulk", { action, ids });
    assert.equal(r.ok, true, r.error);
    return [r.prompts, r.asks, r.skipped, r.gone];
  };
  // Relay off, in accept-edits: every prompt but an edit waits for you.
  const accept = { opts: { permissionMode: "acceptEdits" } };
  const spawned = [];
  for (const [i, k] of ["own", "own", "slack", "", "rm"].entries()) spawned.push(await spawnTask(`bulk ${i}`, `stub:ask${k ? `=${k}` : ""}\nstub:report=ready-for-review`, accept));
  const [own, later, slack, ticket, rm] = spawned;
  const prompt = (t) => waitFor(async () => (await api("GET", "/api/inbox")).permissions.find((p) => p.runId === t.taskId), 15000, `${t.taskId}'s prompt`);
  const [a, b, c, d, e] = await Promise.all([own, later, slack, ticket, rm].map(prompt));
  assert.deepEqual([a, b, c, d, e].map((p) => p.routine), [true, true, false, false, false], "a Slack post, a ticket write and a deletion are never routine");
  // Approve All on what you confirmed: the one prompt that arrived since isn't in it, and stays.
  assert.deepEqual(await bulk("approve", [a, c, d, e].map((p) => p.askId)), [1, 0, 3, 0]);
  await answered(own.taskId, /answer: allow"/);
  const left = (await api("GET", "/api/inbox")).permissions.map((p) => p.askId);
  for (const p of [b, c, d, e]) assert.ok(left.includes(p.askId), `${p.runId} still waits for you`);
  assert.deepEqual(await bulk("approve", [a.askId]), [0, 0, 0, 1], "an answered prompt is gone, not answered twice");

  // A report's asks: a question with one recommended option, one without, and an action request.
  const w = await spawnTask("bulk asks", "stub:report=needs-input\nstub:question=Per user or per IP?\\nA) Per user\\nB) Per IP (recommended)\nstub:question=Which name?\nstub:action=Post the release note in #general");
  const asks = await waitFor(async () => {
    const l = (await api("GET", "/api/inbox")).decisions.filter((x) => x.taskId === w.taskId);
    return l.length === 3 && l;
  }, 15000, "three asks");
  await waitFor(idle(w.taskId), 5000, "idle");
  const [rec, open, action] = ["Per user or per IP?", "Which name?", "Post the release note"].map((q) => asks.find((x) => x.text.startsWith(q)));
  assert.equal(rec.pick, "B) Per IP");
  assert.equal(open.pick, "");
  assert.equal(action.pick, "");
  const ids = asks.map((x) => x.id);
  assert.deepEqual(await bulk("approve", ids), [0, 0, 3, 0], "an action request is a write: never approved in bulk");
  assert.deepEqual(await bulk("recommended", ids), [0, 1, 2, 0]);
  await waitFor(async () => /Answer, in Alex's words: B\) Per IP/.test(await transcript(w.taskId)), 15000, "the recommended answer reaches the worker");

  // Deny All: every prompt you confirmed is denied; the action request is declined (gone, no to-do), the open question stays.
  assert.deepEqual(await bulk("deny", [c, d, e].map((p) => p.askId).concat(open.id, action.id)), [3, 1, 1, 0]);
  for (const t of [slack, ticket, rm]) await answered(t.taskId, /answer: deny \(Denied by Alex from the dashboard\.\)/);
  const inbox = await api("GET", "/api/inbox");
  assert.ok(!inbox.todos.some((x) => x.key === `dismissed:${action.id}`) && !inbox.decisions.some((x) => x.id === action.id), "a declined action request is gone");
  assert.ok(inbox.decisions.some((x) => x.id === open.id), "a question isn't an approval: it stays");
  assert.ok(inbox.permissions.some((p) => p.askId === b.askId), "the prompt you never confirmed still waits");
  assert.deepEqual(await bulk("deny", [b.askId]), [1, 0, 0, 0]);
  assert.equal((await api("POST", "/api/inbox/bulk", { action: "everything", ids: [] })).status, 400);
});

test("relay on: workers start in accept-edits unless asked otherwise; a plan is approved, live or at the turn's end, and built in accept-edits", async (t0) => {
  await relay(true);
  t0.after(() => relay(false));
  // No mode, or only your default: relay's working mode. Another mode asked for is kept.
  const plain = await spawnTask("relay mode", "stub:report=ready-for-review");
  const asDefault = await spawnTask("relay default", "stub:report=ready-for-review", { opts: { permissionMode: "bypassPermissions" } });
  const manual = await spawnTask("relay manual", "stub:report=ready-for-review", { opts: { permissionMode: "manual" } });
  for (const [t, mode] of [[plain, "acceptEdits"], [asDefault, "acceptEdits"], [manual, "manual"]]) {
    await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, `${mode} report`);
    assert.equal(await modeOf(t.taskId), mode);
    assert.equal(modeFlag(argvOf(t.taskId)[0]), mode);
  }

  // `bridge spawn --mode plan`: Bridge approves the plan live; the turn builds on in accept-edits, and so does the next.
  const before = relayLines().length;
  const r = cliAs({ BRIDGE_ROLE: "orchestrator" }, "spawn", "--repo", REPO, "--title", "relay plan", "--brief", "stub:ask=plan\nstub:report=ready-for-review", "--mode", "plan");
  assert.equal(r.code, 0, r.err);
  const id = r.out.split(/\s/)[0];
  await waitFor(statusIs(id, "ready-for-review"), 15000, "built after the plan");
  const first = argvOf(id)[0];
  assert.equal(modeFlag(first), "plan");
  assert.ok(!first.includes("--allow-dangerously-skip-permissions"), "it builds in accept-edits: full access isn't on offer");
  assert.match(JSON.stringify((await api("GET", `/api/runs/${id}`)).run.messages), /answer: allow mode: acceptEdits"/);
  assert.equal(await modeOf(id), "acceptEdits");
  assert.deepEqual(relayLines().slice(before).map((e) => e.text), ['approved the plan "Add the store."']);
  assert.equal(cliAs({ BRIDGE_ROLE: "orchestrator" }, "spawn", "--repo", REPO, "--title", "x", "--brief", "x", "--mode", "yolo").code, 1, "an unknown mode is refused");
  // A mode `bridge spawn` names is kept even when it is your default; plan is kept when it is only your default.
  const full = cliAs({ BRIDGE_ROLE: "orchestrator" }, "spawn", "--repo", REPO, "--title", "relay full", "--brief", "stub:report=ready-for-review", "--mode", "bypassPermissions", "--no-start");
  assert.equal(full.code, 0, full.err);
  assert.equal(await modeOf(full.out.split(/\s/)[0]), "bypassPermissions");
  assert.equal((await api("POST", "/api/config", { followup: { permissionMode: "plan" } })).ok, true);
  try {
    const planDefault = await spawnTask("relay plan default", "x", { opts: { permissionMode: "plan" }, start: false });
    assert.equal(await modeOf(planDefault.taskId), "plan");
  } finally {
    await api("POST", "/api/config", { followup: { permissionMode: "bypassPermissions" } });
  }
  assert.equal((await api("POST", `/api/runs/${id}/followup`, { text: "one more thing" })).ok, true);
  await waitFor(() => argvOf(id).length === 2, 10000, "next turn");
  await waitFor(idle(id), 10000, "idle");
  assert.equal(modeFlag(argvOf(id)[1]), "acceptEdits");

  // A plan turn that ends without asking (its plan is its reply): approved at the turn's end, then built in a turn of its own.
  const q = await spawnTask("relay plan reply", "Plan the cache.", { opts: { permissionMode: "plan" } });
  await waitFor(statusIs(q.taskId, "ready-for-review"), 15000, "built after the plan");
  assert.deepEqual(argvOf(q.taskId).map(modeFlag), ["plan", "acceptEdits"]);
  assert.match(stubLines(q.taskId).filter((l) => l.prompt != null).pop().prompt, /^\[harness\] Relay is on, so Bridge approved your plan\. Build it now/);
  assert.ok(relayLines().some((e) => e.taskId === q.taskId && e.text === "approved the plan; building in acceptEdits"));
});

test("relay off: a plan you approve builds in your default mode, this turn and the next; one you send back keeps planning", async () => {
  const t = await spawnTask("my plan", "stub:ask=plan\nstub:report=ready-for-review", { opts: { permissionMode: "plan" } });
  const ask = await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.pendingAsk, 10000, "the plan waits for you");
  const argv = argvOf(t.taskId)[0];
  assert.equal(modeFlag(argv), "plan");
  assert.ok(argv.includes("--allow-dangerously-skip-permissions"), "full access on offer, for the approval");
  assert.ok(!argv.includes("--dangerously-skip-permissions"), "but not on");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/answer`, { askId: ask.id, behavior: "allow" })).ok, true);
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000);
  assert.match(JSON.stringify((await api("GET", `/api/runs/${t.taskId}`)).run.messages), /answer: allow mode: bypassPermissions"/);
  assert.equal(await modeOf(t.taskId), "bypassPermissions");

  const back = await spawnTask("my plan again", "stub:ask=plan\nstub:report=ready-for-review", { opts: { permissionMode: "plan" } });
  const ask2 = await waitFor(async () => (await api("GET", `/api/runs/${back.taskId}`)).run.pendingAsk, 10000, "the plan waits for you");
  assert.equal((await api("POST", `/api/runs/${back.taskId}/answer`, { askId: ask2.id, behavior: "deny", message: "smaller" })).ok, true);
  await waitFor(statusIs(back.taskId, "ready-for-review"), 15000);
  assert.match(JSON.stringify((await api("GET", `/api/runs/${back.taskId}`)).run.messages), /answer: deny \(smaller\)/);
  assert.equal(await modeOf(back.taskId), "plan", "nothing approved, nothing switched");
});

test("Cursor's questions and plan, skipped headless, wait for you after its turn: answered once into its own session, approved, built", async () => {
  const t = await spawnTask("cursor plan", "Plan the export cache.\nstub:cursorask", { opts: { agent: "cursor", permissionMode: "plan" } });
  const runOf = async () => (await api("GET", `/api/runs/${t.taskId}`)).run;
  const summary = async () => (await api("GET", "/api/runs")).runs.find((r) => r.runId === t.taskId);
  const p = await waitFor(async () => (await runOf()).pendingAsk, 15000, "Cursor's questions wait for you");
  await waitFor(idle(t.taskId), 10000, "turn over");
  assert.deepEqual([p.later, p.tool, p.questions, p.plan], [true, "askQuestion", 2, true]);
  const reply = (await runOf()).messages.filter((m) => m.role === "assistant").pop();
  const q = reply.steps.find((s) => s.name === "askQuestion");
  const plan = reply.steps.find((s) => s.name === "createPlan");
  assert.deepEqual([q.ask.id, q.ask.state, plan.ask.id, plan.ask.state], [p.id, "pending", p.id, "pending"], "one group, waiting on you");
  assert.deepEqual(q.ask.questions.map((x) => [x.id, x.multiSelect, x.options.map((o) => !!o.recommended)]), [["storage", false, [true, false]], ["backfill", false, [true, false]]]);
  assert.equal(q.ask.questions[0].options[0].plain, "A new table, filled as exports run");
  assert.equal(q.ask.questions[0].question, "Where should each exported file's **checksum** live?", "Cursor's Markdown prompt");
  assert.ok(plan.ask.plan.length > 4000 && plan.ask.plan.endsWith("END-OF-PLAN"), "the whole plan, past the 4,000 characters raw keeps");
  assert.ok(plan.raw.length <= 4000, "the tool's own input stays clipped");
  assert.equal(plan.ask.title, "Download each file once per export (v1)");
  const s1 = await summary();
  assert.deepEqual([s1.status, s1.awaiting, s1.ask.later, s1.ask.questions, s1.ask.plan], ["needs", true, true, 2, true]);
  assert.match(s1.askedFor, /checksum/);
  assert.equal(meta(t.taskId).status, "needs-input");
  assert.equal(argvOf(t.taskId).length, 1, "no nudge, no turn of its own");

  // Nothing is answered for you: every question needs its answer, recommended or not, and approving isn't answering.
  const half = await api("POST", `/api/runs/${t.taskId}/answer`, { askId: p.id, behavior: "allow", answers: { storage: "A new table, filled as exports run (Recommended)" } });
  assert.equal(half.status, 409);
  assert.match(half.error, /answer question 2 too/);
  assert.equal((await runOf()).pendingAsk.id, p.id, "still waiting");
  // A restart keeps it: it waits on you, not on a process.
  await stopServer();
  await startServer();
  assert.equal((await runOf()).pendingAsk.id, p.id, "kept over a restart");
  assert.equal((await runOf()).messages.filter((m) => m.role === "assistant").pop().steps.find((x) => x.name === "askQuestion").ask.state, "pending");

  // Two clicks, one answer: the second finds it answered.
  const answers = { storage: "A new table, filled as exports run (Recommended)", backfill: ["On their next export", "and log the misses"] };
  const [a, b] = await Promise.all([api("POST", `/api/runs/${t.taskId}/answer`, { askId: p.id, behavior: "allow", answers }), api("POST", `/api/runs/${t.taskId}/answer`, { askId: p.id, behavior: "allow", answers })]);
  assert.deepEqual([a.ok, b.ok].sort(), [false, true], JSON.stringify([a, b]));
  assert.equal([a, b].find((x) => !x.ok).status, 409);
  const p2 = await waitFor(async () => (await runOf()).pendingAsk, 15000, "the revised plan");
  await waitFor(idle(t.taskId), 10000, "turn over");
  const turns = argvOf(t.taskId);
  assert.equal(turns.length, 2, "one resume, once");
  assert.ok(!turns[0].includes("--resume"));
  assert.equal(turns[1][turns[1].indexOf("--resume") + 1], `cu-${stubLines(t.taskId).find((l) => l.argv).pid}`, "its own session");
  assert.equal(turns[1][turns[1].indexOf("--mode") + 1], "plan", "answering isn't approving: it still plans");
  const said = stubLines(t.taskId).filter((l) => l.prompt != null).pop().prompt;
  assert.match(said, /Answers to your questions \(Export cache choices\):/);
  assert.match(said, /1\. Where should each exported file's checksum live\? \[storage\]\n {3}Answer: A new table, filled as exports run \(Recommended\)/);
  assert.match(said, /Answer: On their next export; and log the misses/);
  assert.match(said, /Don't build anything until I approve the plan/);
  const settled = (await runOf()).messages.filter((m) => m.role === "assistant").slice(-2)[0].steps;
  assert.deepEqual(settled.filter((x) => x.ask).map((x) => [x.name, x.ask.state]), [["askQuestion", "allowed"], ["createPlan", "cancelled"]], "the draft is set aside, not approved");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/answer`, { askId: p.id, behavior: "allow", answers })).status, 409, "an old id finds nothing");

  // The revised plan alone: sent back needs words, then approval builds it in your working mode.
  assert.deepEqual([p2.tool, p2.questions, p2.plan], ["createPlan", 0, true]);
  assert.match((await api("POST", `/api/runs/${t.taskId}/answer`, { askId: p2.id, behavior: "deny" })).error, /say what to change/);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/answer`, { askId: p2.id, behavior: "deny", message: "Keep the backfill out of it" })).ok, true);
  const p3 = await waitFor(async () => {
    const r = await runOf();
    return r.pendingAsk && r.pendingAsk.id !== p2.id && r.pendingAsk;
  }, 15000, "the plan once more");
  await waitFor(idle(t.taskId), 10000, "turn over");
  assert.match(stubLines(t.taskId).filter((l) => l.prompt != null).pop().prompt, /Change the plan before I approve it:\n\nKeep the backfill out of it/);
  assert.equal(await modeOf(t.taskId), "plan", "sent back, still planning");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/answer`, { askId: p3.id, behavior: "allow" })).mode, "bypassPermissions");
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "built");
  const last = argvOf(t.taskId).pop();
  assert.ok(last.includes("--force") && !last.includes("--mode"), "built in full access");
  assert.match(stubLines(t.taskId).filter((l) => l.prompt != null).pop().prompt, /I approved your plan "Download each file once per export \(v3\)"\. Build it now\./);
  assert.equal((await runOf()).pendingAsk, undefined);
  assert.equal((await summary()).ask, null);
});

test("Cursor's questions: none recommended, a multi-select; a message you send instead moves the chat on; relay on, Cursor decides", async (t0) => {
  const t = await spawnTask("cursor plain", "stub:cursorask=plain", { opts: { agent: "cursor", permissionMode: "plan" } });
  const runOf = async () => (await api("GET", `/api/runs/${t.taskId}`)).run;
  const p = await waitFor(async () => (await runOf()).pendingAsk, 15000, "waiting on you");
  await waitFor(idle(t.taskId), 10000, "turn over");
  const q = (await runOf()).messages.filter((m) => m.role === "assistant").pop().steps.find((s) => s.name === "askQuestion");
  assert.deepEqual(q.ask.questions.map((x) => [x.multiSelect, x.options.some((o) => o.recommended)]), [[false, false], [true, false]]);
  // You write your own message instead: the group is settled as moved on, never answered for you.
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "Go with the table and a backfill job." })).ok, true);
  await waitFor(async () => argvOf(t.taskId).length === 2, 10000, "your message's turn");
  await waitFor(idle(t.taskId), 10000, "turn over");
  const before = (await runOf()).messages.filter((m) => m.role === "assistant").slice(-2)[0];
  assert.deepEqual(before.steps.filter((s) => s.ask).map((s) => [s.ask.state, s.ask.answer]), [["cancelled", "Moved on: the chat carried on before an answer"], ["cancelled", "Moved on: the chat carried on before an answer"]]);
  const again = (await runOf()).pendingAsk;
  assert.ok(again && again.id !== p.id, "its new turn asked again: a new group");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/answer`, { askId: p.id, behavior: "allow", answers: { storage: "x", backfill: "y" } })).status, 409, "the old one can't be answered");
  // Dismissed: settled with nothing sent.
  assert.equal((await api("POST", `/api/runs/${t.taskId}/answer`, { askId: again.id, behavior: "dismiss" })).ok, true);
  assert.equal((await runOf()).pendingAsk, undefined);
  assert.equal(argvOf(t.taskId).length, 2, "nothing sent");

  // Relay on: Cursor went on deciding for itself and Bridge approves the plan, as it does every plan relay covers.
  await relay(true);
  t0.after(() => relay(false));
  const r = await spawnTask("cursor relay", "stub:cursorask", { opts: { agent: "cursor", permissionMode: "plan" } });
  await waitFor(statusIs(r.taskId, "ready-for-review"), 20000, "approved and built");
  const rr = (await api("GET", `/api/runs/${r.taskId}`)).run;
  assert.equal(rr.pendingAsk, undefined, "nothing waits on you");
  assert.equal(rr.messages.find((m) => m.role === "assistant").steps.find((s) => s.name === "askQuestion").ask.state, "asked", "left as Cursor left it");
});

test("Codex under relay: full access to build in; plan is its own plan mode, approved as it proposes and built on in full access in the same process; a steer goes in through turn/steer; an agent switch moves the mode", async (t0) => {
  await relay(true);
  t0.after(() => relay(false));
  // Bridge can't decide Codex's prompts, and its accept-edits sandbox can't commit, push or write the report.
  const full = await spawnTask("codex relay", "stub:report=ready-for-review", { opts: { agent: "codex" } });
  await waitFor(statusIs(full.taskId, "ready-for-review"), 15000, "report");
  assert.equal(await modeOf(full.taskId), "bypassPermissions");
  const sandboxes = (id) => stubLines(id).filter((l) => l.rpc === "turn/start").map((l) => l.params.sandboxPolicy.type);
  assert.deepEqual(sandboxes(full.taskId), ["dangerFullAccess"]);

  const t = await spawnTask("codex plan", "Plan the cache.\nstub:report=ready-for-review", { opts: { agent: "codex", permissionMode: "plan" } });
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "built after the plan");
  assert.deepEqual(sandboxes(t.taskId), ["readOnly", "dangerFullAccess"], "planned read-only, built in full access");
  const starts = stubLines(t.taskId).filter((l) => l.rpc === "turn/start");
  assert.deepEqual(starts.map((l) => (l.params.collaborationMode || {}).mode), ["plan", "default"], "Codex's own plan mode, then out of it");
  assert.deepEqual([...new Set(starts.map((l) => l.pid))].length, 1, "the build in the same process and thread");
  assert.ok(!stubLines(t.taskId).some((l) => l.rpc === "thread/resume"));
  assert.equal(await modeOf(t.taskId), "bypassPermissions");
  assert.ok(relayLines().some((e) => e.taskId === t.taskId && e.text === 'approved the plan "Add the store"'));

  // Handed to another agent while on its agent's working mode, a worker takes the new agent's; a mode you set stays.
  const claude = await spawnTask("relay handoff", "stub:report=ready-for-review", { opts: { agent: "claude" }, start: false });
  assert.equal(await modeOf(claude.taskId), "acceptEdits");
  assert.equal(cliAs({ BRIDGE_ROLE: "orchestrator" }, "agent", claude.taskId, "codex").code, 0);
  assert.equal(await modeOf(claude.taskId), "bypassPermissions");
  assert.equal((await api("POST", `/api/runs/${claude.taskId}/opts`, { opts: { agent: "claude" } })).opts.permissionMode, "acceptEdits");
  assert.equal((await api("POST", `/api/runs/${claude.taskId}/opts`, { opts: { permissionMode: "manual" } })).ok, true);
  assert.equal((await api("POST", `/api/runs/${claude.taskId}/opts`, { opts: { agent: "codex" } })).opts.permissionMode, "manual");
  // Handed to Codex while its Claude turn plans: the approval builds this turn in Claude's mode, the next in Codex's.
  const mid = await spawnTask("relay plan handoff", "stub:wait=2\nstub:ask=plan\nstub:report=ready-for-review", { opts: { agent: "claude", permissionMode: "plan" } });
  await waitFor(async () => (await api("GET", "/api/state")).jobs.running.includes(mid.taskId), 5000, "planning");
  assert.equal(cliAs({ BRIDGE_ROLE: "orchestrator" }, "agent", mid.taskId, "codex").code, 0);
  await waitFor(statusIs(mid.taskId, "ready-for-review"), 15000, "approved and built");
  const steps = (await api("GET", `/api/runs/${mid.taskId}`)).run.messages.filter((m) => m.role === "assistant").flatMap((m) => m.steps || []);
  assert.equal(steps.find((s) => s.name === "ExitPlanMode").ask.state, "allowed");
  assert.equal(await modeOf(mid.taskId), "bypassPermissions");

  // Codex takes a steer into the running turn (turn/steer), in the same process.
  const s = await spawnTask("codex steer", "stub:wait=2", { opts: { agent: "codex" } });
  await waitFor(async () => (await api("GET", "/api/state")).jobs.running.includes(s.taskId), 5000, "running");
  const r = await api("POST", `/api/runs/${s.taskId}/followup`, { text: "and the empty case", mode: "steer" });
  assert.equal(r.steered, true);
  await waitFor(idle(s.taskId), 10000, "idle");
  assert.ok(stubLines(s.taskId).some((l) => l.rpc === "turn/steer"));
  assert.equal(argvOf(s.taskId).length, 1);
  const steered = (await messagesOf(s.taskId)).filter((m) => m.role === "assistant").pop();
  assert.equal(steered.steps.find((x) => x.kind === "steer").state, "read");
  assert.ok(steered.steps.some((x) => x.kind === "text" && x.text.includes("Steered: and the empty case")));
});

test("the GitHub feed as every gh account or one: ?account, Settings' default, unknown logins refused", async () => {
  const logins = (await api("GET", "/api/github/accounts")).accounts.map((a) => a.login);
  assert.deepEqual(logins, ["alex", "alex-work"]);
  const all = await api("GET", "/api/sources/pulls?refresh=1");
  assert.deepEqual([all.login, all.accounts], ["", ["alex", "alex-work"]], "every account by default");
  assert.equal((await api("GET", "/api/sources/pulls?account=alex-work")).login, "alex-work");
  const bad = await api("GET", "/api/sources/pulls?account=mallory");
  assert.equal(bad.status, 400);
  assert.match(bad.error, /isn't logged in to mallory/);
  assert.equal((await api("POST", "/api/config", { harness: { githubAccount: "mallory" } })).status, 400, "only an account gh holds");
  assert.equal((await api("POST", "/api/config", { harness: { githubAccount: "alex-work" } })).config.harness.githubAccount, "alex-work");
  assert.equal((await api("GET", "/api/sources/pulls")).login, "alex-work", "Settings' pick is the default");
  assert.equal((await api("GET", `/api/sources/pulls?account=${encodeURIComponent("*")}`)).login, "", "the page can still read them all");
  assert.equal((await api("POST", "/api/config", { harness: { githubAccount: "" } })).config.harness.githubAccount, "");
  assert.equal((await api("GET", "/api/sources/pulls")).login, "");
});

test("subagents and background commands become tasks, apart from the parent's steps", async () => {
  const t = await spawnTask("tasky", "stub:tasks\nstub:report=ready-for-review");
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "report");
  await waitFor(idle(t.taskId), 10000, "idle");
  const run = (await api("GET", `/api/runs/${t.taskId}`)).run;
  const m = run.messages.find((x) => x.role === "assistant" && x.tasks);
  assert.ok(m, "a message carries the tasks");
  const agent = m.tasks.find((x) => x.id === "a1");
  assert.equal(agent.type, "agent");
  assert.equal(agent.subagentType, "Explore");
  assert.equal(agent.status, "completed");
  assert.equal(agent.tokens, 1500);
  assert.equal(agent.summary, "Two files: a.txt, b.txt");
  assert.deepEqual(agent.steps.map((x) => x.kind), ["tool", "text"]);
  assert.equal(agent.steps[0].result, "a.txt\nb.txt");
  // The subagent's own `ls` is its step, not the parent's.
  assert.ok(!m.steps.some((x) => x.id === "tu-sub"));
  assert.ok(m.steps.some((x) => x.id === "tu-agent"));
  const bg = m.tasks.find((x) => x.id === "bg1");
  assert.equal(bg.type, "bash");
  assert.equal(bg.background, true);
  assert.equal(bg.command, "npm run build");
  assert.equal(bg.status, "completed");
  const out = await api("GET", `/api/runs/${t.taskId}/tasks/bg1/output`);
  assert.equal(out.text, "building...\ndone\n");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/tasks/bg1/stop`)).status, 409, "a finished task can't be stopped");
  assert.equal((await api("GET", `/api/runs/${t.taskId}/tasks/nope/output`)).status, 404);
});

test("a background command that outlives the turn keeps the session's stdin: it can be stopped, and the turn it starts can still ask", async () => {
  // Outside Bypass, so the ticket write its later turn makes asks you (on Bypass nothing would).
  const t = await spawnTask("outlived", "stub:background=3\nstub:report=ready-for-review", { mode: "acceptEdits" });
  const reply = async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((x) => x.role === "assistant").pop();
  await waitFor(async () => {
    const m = await reply();
    return m.state === "done" && (m.tasks || []).some((x) => x.id === "bg2" && x.status === "running");
  }, 10000, "the turn's result, its command still running");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/tasks/bg2/stop`)).ok, true);
  await waitFor(() => stubLines(t.taskId).some((l) => l.control && l.control.subtype === "stop_task" && l.control.task_id === "bg2"), 5000, "stop_task reaching the session");
  const ask = await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.pendingAsk, 10000, "the later turn's ask");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/answer`, { askId: ask.id, behavior: "allow" })).ok, true);
  await waitFor(idle(t.taskId), 10000, "the session ending after that turn");
  const steps = JSON.stringify((await reply()).steps);
  assert.ok(steps.includes("answer: allow"), steps);
  assert.ok(!steps.includes("Stream closed"), steps);
});

/** A chat's messages, and the one stub process (argv line) its turns ran in. */
const messagesOf = async (id) => (await api("GET", `/api/runs/${id}`)).run.messages;
const resultOut = (id) => async () => {
  const m = (await messagesOf(id)).filter((x) => x.role === "assistant")[0];
  return m.state === "done" && (m.tasks || []).some((x) => x.id === "bg2" && x.status === "running");
};

test("a message sent while the session only waits on its background command is a turn of its own at once; the command ending in it is read by Claude's next turn, which can still ask", async () => {
  const t = await spawnTask("steer-wait", "stub:background=60\nstub:report=ready-for-review", { mode: "acceptEdits" });
  await waitFor(resultOut(t.taskId), 10000, "the turn's result, its command still running");
  const r = await api("POST", `/api/runs/${t.taskId}/followup`, { text: "is it merged yet?", mode: "steer" });
  assert.equal(r.started, true, "the waiting session takes the message now, not the queue");
  const ask = await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.pendingAsk, 10000, "the ask of the turn that reads the command");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/answer`, { askId: ask.id, behavior: "allow" })).ok, true);
  await waitFor(idle(t.taskId), 10000, "the session ending after that turn");
  const msgs = await messagesOf(t.taskId);
  const u = msgs.findIndex((m) => m.role === "user" && m.text === "is it merged yet?");
  assert.ok(u > 0, "the message is its own, in the transcript");
  const [mine, own] = [msgs[u + 1], msgs[u + 2]];
  assert.equal(mine.role, "assistant");
  assert.equal(mine.state, "done");
  assert.ok(mine.steps.some((s) => s.kind === "text" && /^Steered: [\s\S]*is it merged yet\?$/.test(s.text)), JSON.stringify(mine.steps));
  assert.equal(own.role, "assistant");
  assert.equal(own.label, "background", "the turn Claude started by itself has a reply of its own");
  assert.equal(own.state, "done");
  assert.ok(JSON.stringify(own.steps).includes("answer: allow"));
  assert.ok(!JSON.stringify(msgs).includes("Stream closed"));
  const holders = msgs.filter((m) => (m.tasks || []).some((x) => x.id === "bg2"));
  assert.equal(holders.length, 1, "one record, on the reply that started the command");
  assert.equal(holders[0].tasks.find((x) => x.id === "bg2").status, "completed");
  assert.equal(argvOf(t.taskId).length, 1, "every turn ran in the one process");
});

test("a waiting session takes one message at a time: the next one sent before its turn starts queues behind it", async () => {
  const t = await spawnTask("two at once", "stub:background=60\nstub:report=ready-for-review", { mode: "acceptEdits" });
  await waitFor(resultOut(t.taskId), 10000, "the turn's result, its command still running");
  const [a, b] = await Promise.all([api("POST", `/api/runs/${t.taskId}/followup`, { text: "first" }), api("POST", `/api/runs/${t.taskId}/followup`, { text: "second" })]);
  assert.ok(a.message && !a.queued, "the first goes in");
  assert.equal(b.queued, true, "the second waits for the first's turn");
  await waitFor(async () => (await messagesOf(t.taskId)).filter((m) => m.role === "assistant").length >= 3, 15000, "both answered");
  await api("POST", `/api/runs/${t.taskId}/stop`);
  await waitFor(idle(t.taskId), 10000, "stopped");
  const replies = (await messagesOf(t.taskId)).filter((m) => m.role === "assistant");
  assert.ok(!replies.some((m) => m.state === "running"), JSON.stringify(replies.map((m) => m.state)));
});

test("queue and interrupt-and-send while background work runs: the message goes in at the turn's end, or now, in the same process, and the work runs on", async () => {
  const q = await spawnTask("queue-wait", "stub:background=60\nstub:wait=3\nstub:report=ready-for-review", { mode: "acceptEdits" });
  await waitFor(async () => (await messagesOf(q.taskId)).some((m) => (m.tasks || []).some((x) => x.id === "bg2")), 10000, "the command started");
  const r = await api("POST", `/api/runs/${q.taskId}/followup`, { text: "after this turn", mode: "queue" });
  assert.equal(r.queued, true, "mid-turn, a queued message waits for the turn");
  const ask = await waitFor(async () => (await api("GET", `/api/runs/${q.taskId}`)).run.pendingAsk, 15000, "the ask after the queued message's turn");
  const current = (await messagesOf(q.taskId)).findLast((m) => m.role === "assistant");
  assert.deepEqual((await api("GET", "/api/state")).jobs.turns[q.taskId], { id: current.id, agent: "claude" }, "reconnect sees the new reply in the same process");
  await api("POST", `/api/runs/${q.taskId}/answer`, { askId: ask.id, behavior: "allow" });
  await waitFor(idle(q.taskId), 10000, "the session ending");
  let msgs = await messagesOf(q.taskId);
  assert.equal(msgs.filter((m) => m.role === "assistant")[0].state, "done", "the turn it waited for ended first");
  const u = msgs.findIndex((m) => m.role === "user" && m.text === "after this turn");
  assert.ok(u > 0 && msgs[u + 1].role === "assistant" && JSON.stringify(msgs[u + 1].steps).includes("Steered:"), "its own turn, before the command's");
  assert.equal(argvOf(q.taskId).length, 1, "taken by the same process, not after it");

  const i = await spawnTask("interrupt-wait", "stub:background=60\nstub:wait=30\nstub:report=ready-for-review", { mode: "acceptEdits" });
  await waitFor(async () => (await messagesOf(i.taskId)).some((m) => (m.tasks || []).some((x) => x.id === "bg2")), 10000, "the command started");
  assert.equal((await api("POST", `/api/runs/${i.taskId}/followup`, { text: "do this instead", mode: "interrupt" })).interrupted, true);
  const ask2 = await waitFor(async () => (await api("GET", `/api/runs/${i.taskId}`)).run.pendingAsk, 15000, "the ask after the interrupt's message");
  assert.ok(stubLines(i.taskId).some((l) => l.control && l.control.subtype === "interrupt" && l.control.spare_background_tasks === true), "an interrupt, not a kill");
  await api("POST", `/api/runs/${i.taskId}/answer`, { askId: ask2.id, behavior: "allow" });
  await waitFor(idle(i.taskId), 10000, "the session ending");
  msgs = await messagesOf(i.taskId);
  const first = msgs.filter((m) => m.role === "assistant")[0];
  assert.equal(first.state, "stopped", "the interrupted turn ends as stopped");
  assert.equal(first.error, undefined);
  assert.equal(first.tasks.find((x) => x.id === "bg2").status, "completed", "its background command ran on");
  assert.ok(msgs.some((m) => m.role === "user" && m.text === "do this instead"));
  assert.equal(argvOf(i.taskId).length, 1);
});

test("a Codex background terminal keeps its app server: a message goes into it as the next turn, and the terminal's end is reported", async () => {
  const t = await spawnTask("codex terminal", "stub:bgterm=4", { opts: { agent: "codex" } });
  await waitFor(async () => {
    const m = (await messagesOf(t.taskId)).find((x) => x.role === "assistant");
    return m && m.state === "done" && (m.tasks || []).some((x) => x.id === "ex1" && x.status === "running" && x.type === "bash" && x.background);
  }, 10000, "the turn done, its terminal running");
  const jobs = (await api("GET", "/api/state")).jobs;
  assert.ok(jobs.running.includes(t.taskId), "the app server stays for its terminal");
  assert.equal(jobs.turns[t.taskId], undefined, "reopening the chat shows Send while only the terminal runs");
  const r = await api("POST", `/api/runs/${t.taskId}/followup`, { text: "and then?" });
  assert.ok(r.message && !r.queued, "a message goes into it, not the queue");
  await waitFor(idle(t.taskId), 15000, "the app server gone once the terminal ended");
  const msgs = await messagesOf(t.taskId);
  const u = msgs.findIndex((m) => m.role === "user" && m.text === "and then?");
  assert.ok(u > 0 && msgs[u + 1].role === "assistant" && msgs[u + 1].state === "done");
  const holders = msgs.filter((m) => (m.tasks || []).some((x) => x.id === "ex1"));
  assert.equal(holders.length, 1);
  assert.equal(holders[0].tasks.find((x) => x.id === "ex1").status, "completed");
  assert.equal(argvOf(t.taskId).length, 1, "both turns in one app server");
  assert.equal(stubLines(t.taskId).filter((l) => l.rpc === "turn/start").length, 2);
  const prompts = stubLines(t.taskId).filter((l) => typeof l.prompt === "string").map((l) => l.prompt);
  assert.match(prompts[0], /BYPASS/);
  assert.doesNotMatch(prompts[1], /BYPASS/, "the session already heard it's on Bypass");
});

test("a chat tuned otherwise while its process waits on a terminal queues for a new process", async () => {
  await api("GET", "/api/agents"); // the catalog its windows come from, as the app's picker loads it
  const t = await spawnTask("codex retuned", "stub:bgterm=3", { opts: { agent: "codex", agentModel: "gpt-6-luna" } });
  await waitFor(async () => {
    const m = (await messagesOf(t.taskId)).find((x) => x.role === "assistant");
    return m && m.state === "done" && (m.tasks || []).some((x) => x.id === "ex1" && x.status === "running");
  }, 10000, "the turn done, its terminal running");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/opts`, { opts: { window: "standard" } })).ok, true);
  const r = await api("POST", `/api/runs/${t.taskId}/followup`, { text: "in the standard window" });
  assert.equal(r.queued, true, "not into the process launched on the largest window");
  await waitFor(() => argvOf(t.taskId).length === 2, 15000, "a new app server for it");
  await waitFor(idle(t.taskId), 15000, "idle");
  const [first, second] = argvOf(t.taskId).map((a) => a.find((x) => /^model_context_window=/.test(x)));
  assert.notEqual(first, second);
});

test("steers Codex refuses, its turn over first, go in together as the next turn, in the order sent", async () => {
  const t = await spawnTask("codex late steer", "stub:wait=5\nstub:steerlate", { opts: { agent: "codex" } });
  await waitFor(() => fs.existsSync(ENV.STUB_LOG) && stubLines(t.taskId).some((l) => l.rpc === "turn/start"), 10000, "the turn running");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "one more thing", mode: "steer" })).steered, true);
  await api("POST", `/api/runs/${t.taskId}/followup`, { text: "and another", mode: "steer" });
  await waitFor(() => stubLines(t.taskId).some((l) => typeof l.prompt === "string" && l.prompt.includes("and another")), 20000, "the refused steers sent as turns");
  await waitFor(idle(t.taskId), 15000, "idle");
  const prompts = stubLines(t.taskId).filter((l) => typeof l.prompt === "string").map((l) => l.prompt);
  const both = prompts.find((p) => p.includes("and another"));
  assert.ok(both.indexOf("one more thing") >= 0 && both.indexOf("one more thing") < both.indexOf("and another"), prompts.join(" | "));
  const msgs = await messagesOf(t.taskId);
  const replies = msgs.filter((m) => m.role === "assistant");
  assert.ok(replies.length >= 2 && replies.every((m) => m.state === "done"), JSON.stringify(replies.map((m) => m.state)));
  assert.equal(replies[0].steps.find((x) => x.kind === "steer").state, "unread");
  assert.ok(msgs.some((m) => m.role === "user" && m.text === "[from Alex]\none more thing\n\n---\n\n[from Alex]\nand another"), "one turn for both");
});

test("resumed, Claude settles what the last process left before reading the prompt: no stray task, and the turn can still ask", async () => {
  const t = await spawnTask("resume-left", "stub:background=60", { mode: "acceptEdits" });
  await waitFor(resultOut(t.taskId), 10000, "the command running");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/stop`)).ok, true);
  await waitFor(idle(t.taskId), 10000, "stopped");
  assert.equal((await messagesOf(t.taskId)).find((m) => (m.tasks || []).length).tasks.find((x) => x.id === "bg2").status, "stopped");
  await api("POST", `/api/runs/${t.taskId}/followup`, { text: "stub:resume-notice=bg2\nstub:ask" });
  const ask = await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.pendingAsk, 10000, "the turn's ask, stdin still open");
  await api("POST", `/api/runs/${t.taskId}/answer`, { askId: ask.id, behavior: "allow" });
  await waitFor(idle(t.taskId), 10000, "done");
  const msgs = await messagesOf(t.taskId);
  const holders = msgs.filter((m) => (m.tasks || []).some((x) => x.id === "bg2"));
  assert.equal(holders.length, 1, "no second record (an unnamed Subagent) on the new reply");
  assert.match(holders[0].tasks.find((x) => x.id === "bg2").summary || "", /previous session ended/);
  const last = msgs.filter((m) => m.role === "assistant").pop();
  assert.equal(last.state, "done");
  assert.ok(JSON.stringify(last.steps).includes("answer: allow"));
});

test("AskUserQuestion and ExitPlanMode reach you while a background command runs, before the turn's result and after it, in a resumed session too", async () => {
  const t = await spawnTask("asks-bg", "stub:background=60");
  await waitFor(resultOut(t.taskId), 10000, "the command running");
  await api("POST", `/api/runs/${t.taskId}/stop`);
  await waitFor(idle(t.taskId), 10000, "stopped");
  // Resumed (Claude settles the last process's task first), the turn starts a command, then asks: before its result.
  await api("POST", `/api/runs/${t.taskId}/followup`, { text: "stub:resume-notice=bg2\nstub:background=2,bg3\nstub:ask=question\nstub:after=plan" });
  const pending = (tool) => waitFor(async () => {
    const a = (await api("GET", `/api/runs/${t.taskId}`)).run.pendingAsk;
    return a && a.tool === tool && a;
  }, 10000, `${tool} waiting for you`);
  const q = await pending("AskUserQuestion");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/answer`, { askId: q.id, behavior: "allow", answers: { "Which store?": "Postgres" } })).ok, true);
  // After the result the command ends, and the turn Claude starts by itself asks for a plan's approval.
  const p = await pending("ExitPlanMode");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/answer`, { askId: p.id, behavior: "allow" })).ok, true);
  await waitFor(idle(t.taskId), 10000, "done");
  const said = JSON.stringify(await messagesOf(t.taskId));
  assert.match(said, /answer: allow answers: \{\\"Which store\?\\":\\"Postgres\\"\}/);
  assert.equal((said.match(/answer: allow/g) || []).length, 2);
  assert.ok(!said.includes("Stream closed"), said);
});

test("a /loop's scheduled prompt fires in the same process: stdin stays open for it, and it gets a reply of its own", async () => {
  const t = await spawnTask("looped", "stub:loop=3\nstub:report=ready-for-review");
  await waitFor(async () => (await messagesOf(t.taskId)).filter((m) => m.role === "assistant").length >= 2, 15000, "the scheduled turn");
  await waitFor(idle(t.taskId), 10000, "the session ending once nothing is scheduled");
  const replies = (await messagesOf(t.taskId)).filter((m) => m.role === "assistant");
  assert.equal(replies[1].label, "scheduled");
  assert.ok(replies[1].steps.some((s) => s.text === "Scheduled check ran."));
  assert.equal(argvOf(t.taskId).length, 1);
});

/** The app's Delta.apply (app/Sources/Bridge/Core.swift), for the test below. */
function applyDelta(d, run) {
  const m = [...run.messages].reverse().find((x) => x.id === d.msgId);
  if (!m) return false;
  const steps = (m.steps = m.steps || []);
  const at = (i) => (i >= 0 && i < steps.length ? steps[i] : null);
  if (d.blockStart) {
    if (d.blockStart.i === steps.length) steps.push(structuredClone(d.blockStart.step));
    else if (at(d.blockStart.i)) steps[d.blockStart.i] = structuredClone(d.blockStart.step);
    else return false;
  } else if (d.blockDelta) {
    const st = at(d.blockDelta.i);
    if (!st) return false;
    st.text = (st.text || "") + d.blockDelta.text;
  } else if (d.blockEnd) {
    const st = at(d.blockEnd.i);
    if (!st) return false;
    st.streaming = false;
  } else if (d.blockTokens) {
    const st = at(d.blockTokens.i);
    if (!st) return false;
    Object.assign(st, { tokens: d.blockTokens.tokens, approx: d.blockTokens.approx });
  } else if (d.blockDetail) {
    const st = at(d.blockDetail.i);
    if (!st) return false;
    st.detail = d.blockDetail.detail;
    if ("raw" in d.blockDetail) st.raw = d.blockDetail.raw;
  } else if (d.blockResult) {
    const st = at(d.blockResult.i);
    if (!st) return false;
    Object.assign(st, { result: d.blockResult.result, ok: d.blockResult.ok, resultLines: d.blockResult.resultLines });
  } else if (d.usage && !d.done) {
    m.usage = d.usage;
  } else if (d.record) {
    const tasks = (m.tasks = m.tasks || []);
    const i = tasks.findIndex((t) => t.id === d.record.id || (d.record.toolUseId && t.toolUseId === d.record.toolUseId));
    if (i >= 0) tasks[i] = structuredClone(d.record);
    else tasks.push(structuredClone(d.record));
  } else return false;
  return true;
}

/** Every `delta` event on the stream from now until `stop()`. */
async function collectDeltas() {
  const controller = new AbortController();
  const res = await fetch(URL_ + "/api/events", { signal: controller.signal });
  const reader = res.body.getReader();
  const deltas = [];
  const reading = (async () => {
    const dec = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let end;
        while ((end = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, end);
          buf = buf.slice(end + 2);
          if (frame.startsWith("event: delta\n")) deltas.push(JSON.parse(frame.split("\ndata: ")[1]));
        }
      }
    } catch (e) {
      if (!controller.signal.aborted) throw e;
    }
  })();
  return { deltas, stop: () => (controller.abort(), reading) };
}

test("a chat fetched mid-stream plus the deltas after its seq equals the saved transcript", async () => {
  const { deltas, stop } = await collectDeltas();
  try {
    const t = await spawnTask("streamy", "stub:stream=60\nstub:report=ready-for-review");
    const mine = () => deltas.filter((d) => d.runId === t.taskId);
    await waitFor(() => mine().some((d) => d.blockDelta), 10000, "the reply to start streaming");
    // What the app does on open: a snapshot, then every delta numbered after it.
    const snap = await api("GET", `/api/runs/${t.taskId}`);
    assert.equal(typeof snap.seq, "number");
    const local = snap.run;
    await waitFor(idle(t.taskId), 15000, "the turn to end");
    await new Promise((r) => setTimeout(r, 200));
    const after = mine().filter((d) => d.seq > snap.seq);
    assert.ok(after.length > 5, "the snapshot was taken mid-stream");
    assert.ok(mine().every((d, i, all) => i === 0 || d.seq > all[i - 1].seq), "deltas are numbered in order");
    for (const d of after) if (!d.done && !d.blockAsk && !d.blockAskState) assert.ok(applyDelta(d, local), `applies ${Object.keys(d).join(",")}`);
    const saved = (await api("GET", `/api/runs/${t.taskId}`)).run;
    const reply = (run) => run.messages.find((x) => x.role === "assistant" && (x.steps || []).some((s) => s.id === "tu-stream"));
    const want = reply(saved), got = reply(local);
    assert.ok(want && got, "the streamed reply is in both");
    assert.deepEqual(got.steps, want.steps);
    assert.ok(want.steps[0].text.startsWith("tok0 tok1 ") && want.steps[0].text.includes("tok59 "));
    assert.equal(want.steps.find((s) => s.id === "tu-stream").result, "a.txt\nb.txt");
    // Context is the last call's prompt; the other fields sum both calls.
    assert.equal(want.usage.context, 9705);
    assert.equal(want.usage.cacheRead, 18500);
  } finally {
    await stop();
  }
});

test("task deltas carry the whole task, so replaying them rebuilds a chat's tasks", async () => {
  const { deltas, stop } = await collectDeltas();
  try {
    const t = await spawnTask("tasks-replayed", "stub:tasks\nstub:report=ready-for-review");
    await waitFor(idle(t.taskId), 15000, "the turn to end");
    await new Promise((r) => setTimeout(r, 200));
    const saved = (await api("GET", `/api/runs/${t.taskId}`)).run;
    const m = saved.messages.find((x) => x.role === "assistant" && x.tasks);
    const mine = deltas.filter((d) => d.runId === t.taskId && d.msgId === m.id && d.task);
    assert.ok(mine.length >= 4, "every task event is a delta");
    assert.ok(mine.every((d) => d.record && d.record.id === d.task), "each names its task and carries it");
    const local = structuredClone(saved);
    delete local.messages.find((x) => x.id === m.id).tasks;
    for (const d of mine) assert.ok(applyDelta(d, local));
    assert.deepEqual(local.messages.find((x) => x.id === m.id).tasks, m.tasks);
  } finally {
    await stop();
  }
});

test("a write to a chat mid-stream survives the stream's next flush", async () => {
  const t = await spawnTask("pinned-mid-stream", "stub:stream=150\nstub:report=ready-for-review");
  const reply = (run) => run.messages.find((x) => x.role === "assistant" && (x.steps || []).some((s) => s.kind === "text"));
  await waitFor(async () => reply((await api("GET", `/api/runs/${t.taskId}`)).run), 10000, "the reply to start streaming");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/pin`, { pinned: true })).pinned, true);
  await waitFor(idle(t.taskId), 15000, "the turn to end");
  const run = (await api("GET", `/api/runs/${t.taskId}`)).run;
  assert.equal(run.pinned, true, "the pin outlived the flushes after it");
  assert.ok(reply(run).steps.some((s) => (s.text || "").includes("tok149 ")), "and so did everything that streamed");
});

test("workspaces: a worktree from any branch, or the main checkout, which cleanup leaves alone", async () => {
  git(["branch", "feature"]);
  git(["commit", "-q", "--allow-empty", "-m", "feature work"], REPO);
  git(["branch", "-f", "feature", "HEAD"]);
  git(["reset", "-q", "--hard", "HEAD~1"]);
  const proj = (await api("GET", "/api/projects")).projects.find((p) => p.path === REPO);
  const info = await api("GET", `/api/git?project=${proj.id}`);
  assert.equal(info.default, "main");
  assert.ok(info.branches.some((b) => b.name === "feature" && !b.remote));
  assert.ok(info.worktrees.some((w) => w.main && w.path === REPO));

  const t = await spawnTask("from feature", "stub:report=ready-for-review", { base: "feature" });
  assert.equal(git(["log", "-1", "--format=%s"], t.worktree), "feature work");
  assert.equal(meta(t.taskId).base, "feature");
  assert.equal((await api("POST", "/api/tasks", { repo: REPO, title: "x", brief: "x", base: "nope", start: false })).ok, false);

  const l = await spawnTask("in place", "stub:report=ready-for-review", { workspace: "local" });
  assert.equal(l.worktree, REPO);
  assert.equal(meta(l.taskId).adopted, "local");
  await waitFor(statusIs(l.taskId, "ready-for-review"), 15000, "report");
  await waitFor(idle(l.taskId), 10000, "idle");
  const c = await api("POST", `/api/tasks/${l.taskId}/cleanup`, {});
  assert.equal(c.ok, true, c.error);
  assert.ok(fs.existsSync(path.join(REPO, "README.md")), "the main checkout stays");
  git(["branch", "-D", "feature"]);
});

test("New task's start answers before its worktree is made; one that can't be made leaves the chat failed, running nothing", async () => {
  const t = await spawnTask("quick start", "stub:report=ready-for-review", { wait: false });
  assert.equal(t.state, "setting-up");
  assert.equal(t.branch, "");
  const first = (await api("GET", "/api/runs")).runs.find((r) => r.runId === t.taskId);
  assert.ok(first, "the chat is there at once");
  if (first.setup === "pending") assert.equal(first.status, "progress");
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "report");
  const m = meta(t.taskId);
  assert.ok(m.worktree && m.worktree !== REPO && fs.existsSync(m.worktree), m.worktree);
  const run = (await api("GET", `/api/runs/${t.taskId}`)).run;
  assert.equal(run.setup, undefined);
  assert.equal(run.opts.workdir, m.worktree);
  assert.ok(run.messages.some((x) => x.phase === "setup" && x.text === "Setting up its worktree"));

  // A named branch that's taken is refused before any chat is made.
  const taken = await api("POST", "/api/tasks", { repo: REPO, title: "taken", brief: "x", branch: m.branch, wait: false });
  assert.equal(taken.ok, false);
  assert.match(taken.error, /already exists/);

  const bad = await spawnTask("no such base", "stub:report=ready-for-review", { base: "nope", wait: false });
  assert.equal(bad.state, "setting-up");
  const failed = await waitFor(async () => {
    const r = (await api("GET", `/api/runs/${bad.taskId}`)).run;
    return r.setup === "failed" && r;
  }, 15000, "setup failed");
  assert.ok(failed.messages.some((x) => x.phase === "setup" && /no branch called nope/.test(x.text)));
  assert.equal((await api("GET", "/api/runs")).runs.find((r) => r.runId === bad.taskId).status, "needs", "a failed setup waits on you");
  const f = await api("POST", `/api/runs/${bad.taskId}/followup`, { text: "go on", mode: "queue" });
  assert.equal(f.ok, false);
  assert.match(f.error, /couldn't be set up/);
  assert.ok(!stubLines(bad.taskId).some((l) => l.argv), "no agent ran");
});

test("no cap: every task starts at once", async () => {
  const a = await spawnTask("cap a", "stub:wait=1\nstub:report=ready-for-review");
  const b = await spawnTask("cap b", "stub:wait=1\nstub:report=ready-for-review");
  const c = await spawnTask("cap c", "stub:report=ready-for-review");
  assert.deepEqual([a.state, b.state, c.state], ["started", "started", "started"]);
  await waitFor(statusIs(c.taskId, "ready-for-review"), 20000, "third task ran");
});

test("a stale running chat with no process behind it stops when asked", async () => {
  const t = await spawnTask("ghost", "stub:report=ready-for-review");
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000);
  await waitFor(idle(t.taskId), 5000, "idle");
  const file = path.join(DATA, "runs", `${t.taskId}.json`);
  const run = JSON.parse(fs.readFileSync(file, "utf8"));
  run.action = "running";
  run.messages.filter((m) => m.role === "assistant").pop().state = "running";
  fs.writeFileSync(file, JSON.stringify(run));
  assert.equal((await api("POST", `/api/runs/${t.taskId}/stop`)).ok, true);
  const after = (await api("GET", `/api/runs/${t.taskId}`)).run;
  assert.equal(after.action, "pending");
  assert.equal(after.messages.filter((m) => m.role === "assistant").pop().state, "stopped");
});

test("only a loopback Host gets an answer, GETs included", async () => {
  const http = require("http");
  const status = (host) => new Promise((resolve, reject) => http.get({ host: "127.0.0.1", port: PORT, path: "/api/runs", headers: { Host: host } }, (r) => resolve(r.statusCode)).on("error", reject));
  assert.equal(await status(`evil.example:${PORT}`), 403);
  assert.equal(await status(`127.0.0.1:${PORT}`), 200);
  // Another localhost port (a dev server in a browser tab) is another origin, reads included.
  const from = (origin, method = "GET", extra = {}) => fetch(`${URL_}/api/runs`, { method, headers: { Origin: origin, ...extra }, body: method === "POST" ? "{}" : undefined }).then((r) => r.status);
  assert.equal(await from("http://localhost:3000"), 403);
  assert.equal(await from("http://localhost:3000", "POST"), 403);
  assert.equal(await from("null"), 403);
  assert.equal(await from(`http://127.0.0.1:${PORT}`), 200);
  assert.equal((await fetch(`${URL_}/api/runs`, { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  const bad = await fetch(`${URL_}/api/runs/%E0%A4%A`);
  assert.ok(bad.status >= 400 && bad.status < 600, "a malformed id is an error, not a crash");
  assert.equal((await fetch(`${URL_}/api/state`)).status, 200, "still up");
});

test("bridge followup mid-turn steers into the running turn; --queue queues it for after, and each says which", async () => {
  const t = await spawnTask("busy", "stub:wait=2\nstub:report=ready-for-review");
  await waitFor(async () => (await api("GET", "/api/state")).jobs.running.includes(t.taskId), 5000);
  let r = cli("followup", t.taskId, "also handle the empty case");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^steered \(\d+ characters\): read at the worker's next step/);
  r = cli("followup", t.taskId, "--queue", "then tag the release");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^queued \(id \w+\): goes with the worker's next turn/);
  await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.some((m) => m.role === "user" && m.text === "then tag the release"), 15000, "the queued one delivered after");
  await waitFor(idle(t.taskId), 15000, "idle");
  const [first] = (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "assistant");
  assert.deepEqual(first.steps.find((x) => x.kind === "steer"), { kind: "steer", text: "also handle the empty case", state: "read" }, "the steer in the first turn");
});

test("a Cursor worker can't take a steer: bridge followup queues it, and says why", async () => {
  const t = await spawnTask("cursor busy", "stub:wait=3\nstub:report=ready-for-review", { opts: { agent: "cursor" } });
  await waitFor(running(t.taskId), 5000, "running");
  const r = cli("followup", t.taskId, "and the docs");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^queued \(id \w+; not steered: Cursor can't take a message mid-turn\): goes with the worker's next turn/);
  await waitFor(async () => stubLines(t.taskId).some((l) => l.prompt === "and the docs"), 15000, "its next turn");
  await waitFor(idle(t.taskId), 10000, "idle");
});

test("a Cursor worker's edits keep each one's own file and diff as JSON the app can draw, never the whole file", async () => {
  const t = await spawnTask("cursor edits", "stub:cursoredits\nstub:report=ready-for-review", { opts: { agent: "cursor", permissionMode: "bypassPermissions" } });
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "report");
  await waitFor(idle(t.taskId), 10000, "idle");
  const edits = (await replies(t.taskId))[0].steps.filter((s) => s.kind === "tool" && s.name === "Edit");
  assert.equal(edits.length, 10);
  for (const s of edits) assert.ok(s.raw.length <= 4000, `${s.id}: ${s.raw.length}`);
  const raws = edits.map((s) => JSON.parse(s.raw));
  assert.ok(!JSON.stringify(edits).includes("def test_case_"), "nor any of the file around them");
  // Six in a row on one file: each its own diff and counts, the long one cut to whole lines.
  assert.deepEqual(raws.slice(0, 6).map((r) => [r.added, r.removed, r.diff.split("\n")[2].slice(0, 2)]), [[4, 1, "@@"], [9, 0, "@@"], [10, 0, "@@"], [0, 4, "@@"], [126, 0, "@@"], [1, 1, "@@"]]);
  assert.deepEqual(edits.slice(0, 6).map((s) => [s.ok, s.detail === raws[0].file_path]), Array(6).fill([true, true]));
  assert.ok(raws[4].cut > 0 && raws[4].diff.endsWith(","), "the long one: whole lines, the rest counted");
  // Refused and failed in Cursor's words, the text it sent still there; nothing changed; never finished.
  assert.deepEqual(edits.slice(6, 8).map((s, i) => [s.ok, s.result, !!raws[6 + i].streamContent]), [[false, "Rejected: The user rejected this edit", true], [false, "The string to replace was not found in the file", true]]);
  assert.deepEqual([raws[8].diff, edits[8].ok], ["", true]);
  assert.deepEqual([edits[9].ok, raws[9].streamContent.split("\n").length], [undefined, 2]);
});

const running = (id) => async () => (await api("GET", "/api/state")).jobs.running.includes(id);
const replies = async (id) => (await api("GET", `/api/runs/${id}`)).run.messages.filter((m) => m.role === "assistant");

test("a steer lands in the running turn, read at its next step", async () => {
  const t = await spawnTask("steery", "stub:wait=2\nstub:report=ready-for-review");
  await waitFor(running(t.taskId), 5000, "running");
  const r = await api("POST", `/api/runs/${t.taskId}/followup`, { text: "also mind the empty case", mode: "steer" });
  assert.equal(r.steered, true);
  await waitFor(idle(t.taskId), 15000, "turn ends");
  const all = await replies(t.taskId);
  assert.equal(all.length, 1, "no extra turn");
  const m = all[0];
  assert.equal(m.state, "done");
  assert.deepEqual(m.steps.find((s) => s.kind === "steer"), { kind: "steer", text: "also mind the empty case", state: "read" });
  const said = fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").map(JSON.parse).filter((l) => l.prompt === "also mind the empty case");
  assert.equal(said.length, 1, "written to the session once");
  const argv = fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").map(JSON.parse).filter((l) => l.argv && l.env.BRIDGE_TASK_ID === t.taskId)[0].argv;
  assert.ok(argv.includes("--replay-user-messages"));
});

test("a steer read only after the turn's result keeps the turn open for it", async () => {
  const t = await spawnTask("late-steer", "stub:stream=120");
  await waitFor(running(t.taskId), 5000, "running");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "one more thing", mode: "steer" })).steered, true);
  await waitFor(idle(t.taskId), 20000, "turn ends");
  const all = await replies(t.taskId);
  assert.equal(all.length, 1, "the steer's turn is part of this reply");
  assert.equal(all[0].state, "done");
  assert.equal(all[0].turns, 2, "both results counted");
  assert.equal(all[0].steps.find((s) => s.kind === "steer").state, "read");
});

test("queued messages: listed, edited, removed, then all go as one turn", async () => {
  const t = await spawnTask("queuey", "stub:wait=3\nstub:report=ready-for-review");
  await waitFor(running(t.taskId), 5000, "running");
  const a = await api("POST", `/api/runs/${t.taskId}/followup`, { text: "first queued", mode: "queue" });
  const b = await api("POST", `/api/runs/${t.taskId}/followup`, { text: "second queued", mode: "queue" });
  const c = await api("POST", `/api/runs/${t.taskId}/followup`, { text: "third queued", mode: "queue" });
  assert.equal(a.queued && b.queued && c.queued, true, JSON.stringify([a, b, c]));
  assert.deepEqual((await api("GET", `/api/runs/${t.taskId}`)).queue.map((q) => q.text), ["first queued", "second queued", "third queued"]);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/queue/${b.id}`, { text: "second, edited" })).ok, true);
  assert.equal((await api("DELETE", `/api/runs/${t.taskId}/queue/${a.id}`)).ok, true);
  assert.equal((await api("DELETE", `/api/runs/${t.taskId}/queue/${a.id}`)).ok, false, "already gone");
  assert.deepEqual((await api("GET", `/api/runs/${t.taskId}`)).queue.map((q) => q.text), ["second, edited", "third queued"]);
  await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "user").length > 1, 30000, "delivered");
  await waitFor(idle(t.taskId), 15000, "idle");
  const users = (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "user").map((m) => m.text).slice(1);
  assert.deepEqual(users, ["[from Alex]\nsecond, edited\n\n---\n\n[from Alex]\nthird queued"], "one turn, in order, the removed one never sent");
});

test("three queued follow-ups start one turn, once the turn before has ended; yours and the orchestrator's each say who sent them", async () => {
  const t = await spawnTask("queue order", "stub:wait=2\nstub:report=ready-for-review");
  const orch = (await api("POST", `/api/projects/${(await api("GET", "/api/projects")).projects.find((p) => p.path === REPO).id}/orchestrator`, {})).runId;
  await waitFor(running(t.taskId), 5000, "running");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "first queued", mode: "queue" })).queued, true);
  const o = cliAs({ BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: orch }, "followup", t.taskId, "--queue", "from the lead");
  assert.equal(o.code, 0, o.err);
  assert.match(o.out, /^queued \(id \w+, 2 in line\): goes with the worker's next turn/);
  assert.deepEqual((await api("GET", `/api/runs/${t.taskId}`)).queue.map((q) => [q.text, q.from || "you"]), [["first queued", "you"], ["from the lead", "orchestrator"]]);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "third queued", mode: "queue" })).queued, true);
  await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "user").length > 1, 30000, "delivered");
  await waitFor(idle(t.taskId), 15000, "idle");
  const lines = stubLines(t.taskId);
  const starts = lines.filter((l) => l.argv);
  const exitOf = (s) => lines.find((l) => l.exit && l.pid === s.pid);
  assert.equal(starts.length, 2, "the turn, then one for all three");
  assert.ok(starts[1].at >= exitOf(starts[0]).at, "after the turn before had exited");
  const prompts = lines.filter((l) => l.prompt != null).slice(1).map((l) => l.prompt);
  assert.deepEqual(prompts, ["[from Alex]\nfirst queued\n\n---\n\n[from the orchestrator]\nfrom the lead\n\n---\n\n[from Alex]\nthird queued"]);
});

test("an orchestrator replaces or withdraws only its own queued follow-up, logged; a long one sent on stdin arrives intact", async () => {
  const t = await spawnTask("corrections", "stub:wait=3\nstub:report=ready-for-review");
  const orch = (await api("POST", `/api/projects/${(await api("GET", "/api/projects")).projects.find((p) => p.path === REPO).id}/orchestrator`, {})).runId;
  const as = (args, input) => {
    const r = spawnSync(process.execPath, [path.join(ROOT, "bin", "bridge"), ...args], { env: { ...ENV, BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: orch }, input, encoding: "utf8" });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  await waitFor(running(t.taskId), 5000, "running");
  const mine = await api("POST", `/api/runs/${t.taskId}/followup`, { text: "yours alone", mode: "queue" });
  const idOf = (r) => /id (\w+)/.exec(r.out)[1];
  const typo = idOf(as(["followup", t.taskId, "--queue", "use the old store"]));
  const test = idOf(as(["followup", t.taskId, "--queue", "just a test"]));
  const long = `Read all of this. ${"0123456789".repeat(500)} The end.`;
  const sent = as(["followup", t.taskId, "--queue", "-"], long);
  assert.equal(sent.code, 0, sent.err);
  let r = as(["followup", t.taskId, "--replace", typo, "-"], "use the new store");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^replaced: /);
  // Arguments that would turn a correction into a plain send, or an empty answer into an approval, stop before anything goes.
  for (const [args, input, why] of [
    [["followup", t.taskId, "fallback", "--file"], undefined, /--file needs a path/],
    [["followup", t.taskId, "--replace", "", "corrected"], undefined, /usage|followup <id>/],
    [["followup", t.taskId, "--withdraw", ""], undefined, /usage|followup <id>/],
    [["decide", "d-none", "-"], "", /no answer given/],
  ]) {
    const bad = as(args, input);
    assert.equal(bad.code, 1, args.join(" "));
    assert.match(bad.err, why, args.join(" "));
  }
  r = as(["followup", t.taskId, "--withdraw", test]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^withdrawn: /);
  r = as(["followup", t.taskId, "--withdraw", mine.id]);
  assert.equal(r.code, 3, "refused: not its own");
  assert.match(r.err, /^bridge: nothing was withdrawn: no follow-up \w+ of yours is queued/);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { withdraw: typo })).status, 409, "the app edits the queue, not this");
  assert.deepEqual((await api("GET", `/api/runs/${t.taskId}`)).queue.map((q) => q.text), ["yours alone", "use the new store", long]);
  await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "user").length > 1, 30000, "delivered");
  await waitFor(idle(t.taskId), 15000, "idle");
  const prompt = stubLines(t.taskId).filter((l) => l.prompt != null).pop().prompt;
  assert.equal(prompt, `[from Alex]\nyours alone\n\n---\n\n[from the orchestrator]\nuse the new store\n\n---\n\n[from the orchestrator]\n${long}`);
  const said = eventsOf(t.taskId).filter((e) => /^followup-/.test(e.name)).map((e) => e.name);
  assert.deepEqual(said, ["followup-replaced", "followup-withdrawn"]);
});

test("steers sent close together reach the turn as one, in order, each saying who sent it; ⌘↩ stays queued however long the turn runs", async () => {
  const t = await spawnTask("many steers", "stub:wait=4\nstub:report=ready-for-review");
  const orch = (await api("POST", `/api/projects/${(await api("GET", "/api/projects")).projects.find((p) => p.path === REPO).id}/orchestrator`, {})).runId;
  await waitFor(running(t.taskId), 5000, "running");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "for later, mine", mode: "queue" })).queued, true);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "use the new API", mode: "steer" })).steered, true);
  assert.match(cliAs({ BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: orch }, "followup", t.taskId, "rebase onto origin/main before you push").out, /^steered/);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "and keep the old one working", mode: "steer" })).steered, true);
  const steer = await waitFor(async () => ((await replies(t.taskId))[0].steps || []).find((s) => s.kind === "steer"), 5000, "one steer");
  const both = "[from Alex]\nuse the new API\n\n---\n\n[from the orchestrator]\nrebase onto origin/main before you push\n\n---\n\n[from Alex]\nand keep the old one working";
  assert.equal(steer.text, both);
  assert.deepEqual((await api("GET", `/api/runs/${t.taskId}`)).queue.map((q) => q.text), ["for later, mine"], "⌘↩ still waits");
  await waitFor(async () => (await replies(t.taskId)).length === 2 && (await idle(t.taskId)()), 30000, "the queued one as the next turn");
  const [first, next] = await replies(t.taskId);
  assert.equal(first.steps.filter((s) => s.kind === "steer").length, 1, "one steer for all three");
  assert.equal(first.steps.find((s) => s.kind === "steer").state, "read");
  assert.deepEqual(stubLines(t.taskId).filter((l) => l.prompt === both).length, 1, "written to the session once");
  assert.equal(next.state, "done");
  assert.equal((await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "user").pop().text, "for later, mine");
});

test("interrupt and send, and ↑ on a queued message: it goes first, the rest of the queue with it in one turn, every part keeping its sender", async () => {
  const t = await spawnTask("interrupt all", "stub:wait=30");
  const orch = (await api("POST", `/api/projects/${(await api("GET", "/api/projects")).projects.find((p) => p.path === REPO).id}/orchestrator`, {})).runId;
  await waitFor(running(t.taskId), 5000, "running");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "queued first", mode: "queue" })).queued, true);
  const qid = /id (\w+)/.exec(cliAs({ BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: orch }, "followup", t.taskId, "--queue", "the lead's, sent now").out)[1];
  assert.equal((await api("POST", `/api/runs/${t.taskId}/queue/${qid}/send`)).interrupted, true);
  const prompts = () => stubLines(t.taskId).filter((l) => typeof l.prompt === "string").map((l) => l.prompt);
  await waitFor(() => prompts().length === 2, 15000, "the next turn");
  assert.equal(prompts()[1], "[from the orchestrator]\nthe lead's, sent now\n\n---\n\n[from Alex]\nqueued first");
  assert.equal((await replies(t.taskId))[0].state, "stopped");
  assert.deepEqual((await api("GET", `/api/runs/${t.taskId}`)).queue, []);
  // ⌥↩ with a steer just gathered: the interrupt first, the steer behind it, nothing lost.
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "mind the tests", mode: "steer" })).steered, true);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "stop, do this instead", mode: "interrupt" })).interrupted, true);
  await waitFor(() => prompts().length === 3, 15000, "the turn after the interrupt");
  assert.equal(prompts()[2], "[from Alex]\nstop, do this instead\n\n---\n\n[from Alex]\nmind the tests");
  await api("POST", `/api/runs/${t.taskId}/stop`);
  await waitFor(idle(t.taskId), 10000, "idle");
});

test("you steer a message you queued from the strip: out of the queue, into the running turn, nothing stopped", async () => {
  const t = await spawnTask("steer from the strip", "stub:wait=3\nstub:report=ready-for-review");
  await waitFor(running(t.taskId), 5000, "running");
  const q = await api("POST", `/api/runs/${t.taskId}/followup`, { text: "on second thought, now", mode: "queue" });
  assert.equal(q.queued, true);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/queue/${q.id}/steer`)).steered, true);
  assert.deepEqual((await api("GET", `/api/runs/${t.taskId}`)).queue, [], "out of the queue");
  assert.match((await api("POST", `/api/runs/${t.taskId}/queue/${q.id}/steer`)).error, /already gone out/);
  await waitFor(idle(t.taskId), 15000, "idle");
  const all = await replies(t.taskId);
  assert.equal(all.length, 1, "no turn of its own");
  assert.deepEqual(all[0].steps.find((x) => x.kind === "steer"), { kind: "steer", text: "on second thought, now", state: "read" });
  assert.equal(all[0].state, "done", "the turn ran on");
});

test("a queued message steered in but refused goes back to the queue as it was: ahead of the rest, still the orchestrator's", async () => {
  const t = await spawnTask("codex refuses a queued one", "stub:wait=5\nstub:steerlate", { opts: { agent: "codex" } });
  const orch = (await api("POST", `/api/projects/${(await api("GET", "/api/projects")).projects.find((p) => p.path === REPO).id}/orchestrator`, {})).runId;
  await waitFor(() => fs.existsSync(ENV.STUB_LOG) && stubLines(t.taskId).some((l) => l.rpc === "turn/start"), 10000, "the turn running");
  const qid = /id (\w+)/.exec(cliAs({ BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: orch }, "followup", t.taskId, "--queue", "steer me").out)[1];
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "and mine", mode: "queue" })).queued, true);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/queue/${qid}/steer`, { turn: "m-older" })).status, 409, "not the turn the strip showed");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/queue/${qid}/steer`, {})).steered, true);
  await waitFor(() => stubLines(t.taskId).some((l) => typeof l.prompt === "string" && l.prompt.includes("and mine")), 20000, "the next turn");
  await waitFor(idle(t.taskId), 15000, "idle");
  assert.equal(stubLines(t.taskId).filter((l) => typeof l.prompt === "string").pop().prompt, "[from the orchestrator]\nsteer me\n\n---\n\n[from Alex]\nand mine");
});

test("a message never jumps the queue, even when nothing runs to drain it", async () => {
  // A usage limit leaves what's queued waiting (another turn would hit it too).
  const t = await spawnTask("queue stuck", "stub:wait=2\nstub:limit");
  await waitFor(running(t.taskId), 5000, "running");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "older", mode: "queue" })).queued, true);
  await waitFor(statusIs(t.taskId, "usage-limit"), 15000, "usage limit");
  await waitFor(idle(t.taskId), 5000, "idle");
  assert.deepEqual((await api("GET", `/api/runs/${t.taskId}`)).queue.map((q) => q.text), ["older"]);
  const r = await api("POST", `/api/runs/${t.taskId}/followup`, { text: "newer", mode: "queue" });
  assert.equal(r.queued, false, "it goes, with the older one ahead of it");
  const users = async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "user").map((m) => m.text).slice(1);
  await waitFor(async () => (await users()).length, 10000, "the queue moves");
  assert.deepEqual(await users(), ["[from Alex]\nolder\n\n---\n\n[from Alex]\nnewer"], "the older one first, the newer with it");
  // A send with no mode waits its turn too.
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "newest" })).queued, true);
  assert.deepEqual((await api("GET", `/api/runs/${t.taskId}`)).queue.map((q) => q.text), ["newest"]);
  await api("POST", `/api/runs/${t.taskId}/stop`);
  await waitFor(idle(t.taskId), 10000, "idle");
});

test("interrupt and send stops the turn, then sends in the same chat", async () => {
  const t = await spawnTask("interrupty", "stub:wait=30");
  await waitFor(running(t.taskId), 5000, "running");
  const q = await api("POST", `/api/runs/${t.taskId}/followup`, { text: "keep me queued", mode: "queue" });
  const r = await api("POST", `/api/runs/${t.taskId}/queue/${q.id}/send`);
  assert.equal(r.interrupted, true);
  await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.some((m) => m.role === "user" && m.text === "keep me queued"), 15000, "sent after the stop");
  const all = await replies(t.taskId);
  assert.equal(all[0].state, "stopped");
  assert.equal(all.length, 2, "a new turn started");
  assert.deepEqual((await api("GET", `/api/runs/${t.taskId}`)).queue, [], "sent from the queue, not twice");
  await api("POST", `/api/runs/${t.taskId}/stop`);
  await waitFor(idle(t.taskId), 10000, "idle");
});

test("cleanup refuses unpushed work, removes with --force, keeps the branch", async () => {
  const t = await spawnTask("committer", "stub:report=ready-for-review");
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000);
  await waitFor(idle(t.taskId), 5000);
  fs.writeFileSync(path.join(t.worktree, "new.txt"), "x\n");
  git(["add", "."], t.worktree);
  git(["commit", "-q", "-m", "local only"], t.worktree);

  const refused = cli("cleanup", t.taskId);
  assert.equal(refused.code, 3);
  assert.match(refused.err, /unpushed/);
  assert.ok(fs.existsSync(t.worktree));

  // An orchestrator never forces it, through bin/bridge or the route.
  const orch = (await api("POST", "/api/projects/default/orchestrator", {})).runId;
  assert.match(cliAs({ BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: orch }, "cleanup", t.taskId, "--force").err, /cleanup --force is the app's/);
  assert.equal((await api("POST", `/api/tasks/${t.taskId}/cleanup`, { force: true, by: orch })).status, 409, "force is the app's");
  assert.ok(fs.existsSync(t.worktree), "worktree kept");

  const forced = cli("cleanup", t.taskId, "--force");
  assert.equal(forced.code, 0, forced.err);
  assert.ok(!fs.existsSync(t.worktree));
  assert.equal(git(["rev-parse", "--verify", "--quiet", `refs/heads/${t.branch}`]).length > 0, true, "branch kept");

  // A pushed, clean worktree goes without --force.
  const u = await spawnTask("pusher", "stub:report=ready-for-review");
  await waitFor(statusIs(u.taskId, "ready-for-review"), 15000);
  await waitFor(idle(u.taskId), 5000);
  assert.equal(cli("cleanup", u.taskId).code, 0);

  // Cleaning up takes the task's to-dos and decisions out of the Inbox.
  const inbox = await api("GET", "/api/inbox");
  assert.deepEqual([...inbox.decisions, ...inbox.todos].filter((x) => x.taskId === t.taskId || x.taskId === u.taskId), []);
});

test("cleanup removes only a linked worktree: a meta naming any other folder can't make it stop what runs there", async () => {
  const plain = path.join(tmp, "not-a-worktree");
  fs.mkdirSync(plain, { recursive: true });
  const sleeper = spawn("sleep", ["60"], { cwd: plain, stdio: "ignore" });
  const alive = () => {
    try {
      process.kill(sleeper.pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const writeMeta = (id, m) => {
    const dir = path.join(DATA, "tasks", id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id, ...m }));
  };
  try {
    // A folder that isn't a worktree: the archive dialog doesn't offer it and cleanup refuses, even forced.
    const id = "1790000000.000100";
    writeMeta(id, { kind: "task", repo: REPO, worktree: plain, branch: "test/x", status: "new" });
    assert.equal((await api("GET", `/api/runs/${id}/archive`)).worktree.owned, false);
    const r = await api("POST", `/api/tasks/${id}/cleanup`, { force: true });
    assert.equal(r.status, 409);
    assert.match(r.error, /isn't a git worktree/);
    await new Promise((done) => setTimeout(done, 300));
    assert.ok(alive(), "nothing in the folder was stopped");
    assert.ok(fs.existsSync(plain));
    // A copy of a worktree's .git file doesn't make another folder a worktree: git's registration points back at the real one.
    const wt = path.join(tmp, "wt", "real-worktree");
    git(["worktree", "add", "-q", "-b", "test/real-worktree", wt]);
    const plain2 = path.join(tmp, "copied-git");
    fs.mkdirSync(plain2, { recursive: true });
    fs.copyFileSync(path.join(wt, ".git"), path.join(plain2, ".git"));
    writeMeta("1790000000.000300", { kind: "task", repo: REPO, worktree: plain2, branch: "test/y", status: "new" });
    assert.match((await api("POST", `/api/tasks/1790000000.000300/cleanup`, { force: true })).error || "", /isn't a git worktree/);
    await new Promise((done) => setTimeout(done, 300));
    assert.ok(alive(), "nothing in the folder was stopped");
    // A linked worktree recorded in meta is the archive's and cleanup's target.
    const pid = "1790000000.000200";
    writeMeta(pid, { kind: "task", repo: REPO, worktree: wt, branch: "test/real-worktree", status: "new" });
    assert.equal((await api("GET", `/api/runs/${pid}/archive`)).worktree.owned, true);
    const c = await api("POST", `/api/tasks/${pid}/cleanup`, {});
    assert.equal(c.ok, true, c.error);
    assert.ok(!fs.existsSync(wt));
  } finally {
    sleeper.kill(); // the exact PID this test started
  }
});

test("a worktree another task holds isn't cleaned up through a chat whose meta names it", async () => {
  const w = await spawnTask("holder", "stub:wait=20");
  await waitFor(async () => (await api("GET", "/api/state")).jobs.running.includes(w.taskId), 10000, "worker running");
  const s = "1790000000.000400";
  const dir = path.join(DATA, "tasks", s);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id: s, kind: "task", repo: REPO, worktree: w.worktree, branch: "test/claim", status: "new" }));
  assert.equal((await api("GET", `/api/runs/${s}/archive`)).worktree.owned, false);
  const r = await api("POST", `/api/tasks/${s}/cleanup`, { force: true });
  assert.equal(r.status, 409);
  assert.match(r.error, new RegExp(`${w.taskId} is working in`));
  assert.ok(fs.existsSync(w.worktree));
  assert.ok((await api("GET", "/api/state")).jobs.running.includes(w.taskId), "the worker still runs");
  await api("POST", `/api/runs/${w.taskId}/stop`);
  await waitFor(idle(w.taskId), 10000, "worker idle");
});

test("handled asks and to-dos are in Activity, tagged with who settled them as it happened; relay on, a PR's follow-through is the orchestrator's note, not your to-do", async (t0) => {
  const project = await relay(true);
  t0.after(() => relay(false));
  const orch = `orchestrator-${project.id}`;
  const events = async (id) => (await api("GET", "/api/catchup?since=1h")).events.filter((e) => e.taskId === id);
  const bullets = "stub:you=Re-run the e2e check on the PR, then merge it once it's green\nstub:you=Add CACHE_TOKEN to .env";
  const r = await spawnTask("handled relay", `stub:report=needs-input\nstub:keep\nstub:question=Cache per user or per key?\\nA) Per user\\nB) Per key (recommended)\n${bullets}`);
  // Relay takes the recommended option, tagged as relay's; the follow-through goes to the orchestrator as a note; only the token is yours.
  await waitFor(() => relayLines().some((e) => e.taskId === r.taskId && e.handled === "relay"), 15000, "relay's answer, tagged");
  const line = relayLines().find((e) => e.taskId === r.taskId && e.handled === "relay");
  assert.deepEqual([line.text, line.what, line.ask, line.answer], ['answered "Cache per user or per key?" with B) Per key', "question", "Cache per user or per key?", "B) Per key"]);
  assert.deepEqual((await api("GET", "/api/inbox")).todos.filter((x) => x.taskId === r.taskId).map((x) => x.text), ["Add CACHE_TOKEN to .env"], "the follow-through is no to-do of yours");
  await waitFor(async () => (await api("GET", `/api/runs/${orch}`)).run.messages.some((m) => m.role === "relay" && m.text.includes(r.taskId) && m.text.includes("notes:\n- Re-run the e2e check on the PR, then merge it once it's green")), 15000, "the orchestrator has it as a note");
  await waitFor(idle(r.taskId), 10000, "the answer's turn done");

  // You tick yours off: it stays yours, said in Activity. Undo takes it back and says so; the tick-off stays in history.
  const key = (await api("GET", "/api/inbox")).todos.find((x) => x.taskId === r.taskId).key;
  assert.equal((await api("POST", "/api/todos/done", { key })).todo.doneBy, "you");
  assert.deepEqual((await events(r.taskId)).filter((e) => e.name === "ticked-off").map((e) => [e.handled, e.text, e.what]), [["you", 'ticked off "Add CACHE_TOKEN to .env"', "todo"]]);
  assert.equal((await api("POST", "/api/todos/undo", { key })).todo.doneBy, undefined);
  assert.ok((await events(r.taskId)).some((e) => e.name === "reopened" && e.text === 'took back "Add CACHE_TOKEN to .env"' && !e.handled), "Undo is said, and handled by no one");
  assert.ok((await api("GET", "/api/inbox")).todos.some((x) => x.key === key), "open again");
  // The orchestrator ticks it off: Bridge's.
  assert.equal((await api("POST", "/api/todos/done", { key, by: orch })).todo.doneBy, "orchestrator");
  assert.deepEqual((await events(r.taskId)).filter((e) => e.name === "ticked-off").map((e) => [e.handled, e.text]), [["you", 'ticked off "Add CACHE_TOKEN to .env"'], ["bridge", 'the orchestrator ticked off "Add CACHE_TOKEN to .env"']]);
  await relay(false);

  // Relay off: both bullets are yours, the follow-through too. Your answer is yours in Activity, with what was asked.
  const off = await spawnTask("handled off", `stub:report=needs-input\nstub:keep\nstub:question=Which store?\n${bullets}`);
  await waitFor(async () => (await api("GET", "/api/inbox")).todos.filter((x) => x.taskId === off.taskId).length === 2, 15000, "relay off: both yours");
  const q = await waitFor(async () => (await api("GET", "/api/inbox")).decisions.find((d) => d.taskId === off.taskId), 5000, "its question");
  assert.equal((await api("POST", `/api/decisions/${q.id}`, { answer: "Redis" })).ok, true);
  assert.deepEqual((await events(off.taskId)).filter((e) => e.handled).map((e) => [e.name, e.handled, e.text, e.ask, e.answer]), [["decided", "you", 'answered "Which store?" with Redis', "Which store?", "Redis"]]);
  await waitFor(idle(off.taskId), 10000, "the answer's turn done");
  // Archived: what it left closes, settled by no one: no handled line, its to-dos dismissed and not done by anyone.
  const before = (await events(off.taskId)).filter((e) => e.handled).length;
  const left = await spawnTask("handled archived", "stub:report=needs-input\nstub:question=Keep the old route?");
  const ask = await waitFor(async () => (await api("GET", "/api/inbox")).decisions.find((d) => d.taskId === left.taskId), 15000, "its question");
  await waitFor(idle(left.taskId), 10000, "idle");
  assert.equal((await api("POST", `/api/runs/${off.taskId}/archive`, {})).ok, true);
  assert.equal((await api("POST", `/api/runs/${left.taskId}/archive`, {})).ok, true);
  assert.equal((await events(off.taskId)).filter((e) => e.handled).length, before, "nothing tagged as handled");
  assert.ok(!(await events(left.taskId)).some((e) => e.handled));
  const closed = JSON.parse(fs.readFileSync(path.join(DATA, "tasks", "decisions.json"), "utf8")).find((d) => d.id === ask.id);
  assert.deepEqual([closed.state, closed.by], ["dismissed", "archive"], "closed with its chat, by no one");
  const gone = JSON.parse(fs.readFileSync(path.join(DATA, "tasks", "todos.json"), "utf8")).filter((x) => x.taskId === off.taskId);
  assert.deepEqual(gone.map((x) => [x.dismissed, x.doneBy]), [[true, undefined], [true, undefined]]);
});

test("relay: one switch per project; Bridge takes the recommended option, the orchestrator runs the rest, both logged in Activity, never asked", async () => {
  // Outcomes go to the orchestrator of the task's project (the scratch repo's).
  // Earlier tests give the same orchestrator turns: count only this test's.
  const logFrom = fs.existsSync(ENV.STUB_LOG) ? fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").length : 0;
  const project = await relay(true);
  const orch = `orchestrator-${project.id}`;
  const relays = async () => ((await api("GET", `/api/runs/${orch}`)).run || { messages: [] }).messages.filter((m) => m.role === "relay").length;
  const first = await spawnTask("relay warm-up", "stub:report=ready-for-review");
  await waitFor(statusIs(first.taskId, "ready-for-review"), 15000);
  await waitFor(async () => (await relays()) > 0, 10000, "relay on relays (a check that can fail)");
  await waitFor(idle(orch), 10000, "orchestrator idle");
  const sys = fs.readFileSync(path.join(DATA, "tasks", `${orch}.system.md`), "utf8");
  assert.match(sys, /\n\nRelay is on: every worker in this project reports to you, not Alex, the ones Alex starts too\./);
  assert.doesNotMatch(sys, /Relay is off|## Mode/);

  // A question with a recommended option: Bridge answers it, logs it, and the relay says so.
  const r = await spawnTask("relay pick", "stub:report=needs-input\nstub:keep\nstub:question=Rate limit per user or per IP?\\nA) Per user\\nB) Per IP (recommended, fewer keys)");
  const answered = await waitFor(async () => {
    let all = [];
    try {
      all = JSON.parse(fs.readFileSync(path.join(DATA, "tasks", "decisions.json"), "utf8"));
    } catch {}
    return all.find((d) => d.taskId === r.taskId && d.kind === "question" && d.state === "answered");
  }, 15000, "auto answer");
  assert.equal(answered.answer, "B) Per IP (fewer keys)");
  assert.equal(answered.by, "auto");
  assert.equal((await api("GET", "/api/inbox")).decisions.filter((d) => d.taskId === r.taskId).length, 0, "nothing of it waits on you");
  await waitFor(() => relayLines().some((e) => e.taskId === r.taskId && e.text === 'answered "Rate limit per user or per IP?" with B) Per IP (fewer keys)'), 5000, "Bridge's answer logged");
  await waitFor(async () => (await api("GET", `/api/runs/${orch}`)).run.messages.some((m) => m.role === "relay" && m.text.includes(r.taskId) && /Bridge answered B\) Per IP/.test(m.text)), 10000, "the relay says Bridge answered it");
  // Its report still lists the question: its card says relay answered it, and with what.
  await waitFor(idle(r.taskId), 10000, "the answer's turn done");
  assert.deepEqual((await api("GET", `/api/tasks/${r.taskId}`)).asks.questions.map((a) => [a.state, a.relay, a.answer]), [["answered", true, "B) Per IP (fewer keys)"]]);

  // Questions without one are the orchestrator's: held out of Needs you until its turn ends (queued here behind a busy one).
  await waitFor(idle(orch), 10000, "orchestrator idle");
  const bus = await listen();
  assert.equal((await api("POST", `/api/runs/${orch}/followup`, { text: "stub:wait=4" })).ok, true);
  const o = await spawnTask("relay ask", "stub:report=needs-input\nstub:question=Keep the old route?");
  const l = await spawnTask("relay leaves", "stub:report=needs-input\nstub:question=Rename the flag?\\nA) Yes\\nB) No\nstub:you=The combining worker should know this touches harness.js");
  const held = await waitFor(async () => {
    const i = await api("GET", "/api/inbox");
    return i.relaying.filter((d) => [o.taskId, l.taskId].includes(d.taskId)).length === 2 && i;
  }, 15000, "both held for relay");
  assert.deepEqual(held.decisions.filter((d) => [o.taskId, l.taskId].includes(d.taskId)), [], "nothing of it waits on you meanwhile");
  assert.deepEqual(held.counts.decisions, held.decisions.length);
  assert.match(cliAs({ BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: orch }, "status").out, /Relay's to settle[\s\S]*Keep the old route\?[\s\S]*Rename the flag\?/, "the orchestrator sees what it's to settle");
  assert.deepEqual((await api("GET", `/api/tasks/${l.taskId}`)).asks.questions.map((a) => [a.state, a.relay, a.held]), [["open", true, true]], "the chat's card says relay has it");
  const statusOf = async (id) => (await api("GET", "/api/runs")).runs.find((r) => r.runId === id).status;
  assert.deepEqual([await statusOf(o.taskId), await statusOf(l.taskId)], ["progress", "progress"], "the board, the sidebar and Home's rows wait on relay too, not on you");
  // A note for the combining worker under For you is no to-do of yours: the relay turn carries it.
  assert.ok(!held.todos.some((t) => t.taskId === l.taskId), "a note is never your to-do");
  const q = held.relaying.find((d) => d.taskId === o.taskId);
  assert.equal(cliAs({ BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: orch }, "decide", q.id, "Yes, one more release").code, 0);
  await waitFor(() => relayLines().some((e) => e.taskId === o.taskId && e.text === 'the orchestrator answered "Keep the old route?" with Yes, one more release'), 5000, "the orchestrator's answer logged");
  await waitFor(async () => (await api("GET", `/api/runs/${o.taskId}`)).run.messages.some((m) => m.role === "harness" && m.text.startsWith("[harness] Relay is on, so the orchestrator answered your open question")), 10000, "the worker hears who answered");
  await waitFor(statusIs(o.taskId, "ready-for-review"), 15000, "answered → ready");
  // Its turn over, what it left is yours: in Needs you as new, announced and logged.
  const left = await waitFor(async () => (await api("GET", "/api/inbox")).decisions.find((d) => d.taskId === l.taskId), 30000, "released to you");
  bus.stop();
  assert.ok(left.askedAt >= left.createdAt && !left.heldBy);
  assert.equal(await statusOf(l.taskId), "needs", "released: the chat needs you");
  assert.ok(bus.seen.some((e) => e.name === "runs" && e.data.runs.some((r) => r.runId === l.taskId && r.status === "needs")), "and the app hears it");
  assert.ok(bus.seen.some((e) => e.name === "item" && e.data.taskId === l.taskId && e.data.kind === "question" && e.data.texts[0] === "Rename the flag?"), "announced, as new");
  assert.ok(!bus.seen.some((e) => e.name === "item" && e.data.taskId === o.taskId), "what relay settled is never announced");
  assert.ok(relayLines().some((e) => e.taskId === l.taskId && e.text === 'left "Rename the flag?" for you'), "logged in Activity");
  assert.ok((await api("GET", `/api/runs/${orch}`)).run.messages.some((m) => m.role === "relay" && m.text.includes(l.taskId) && m.text.includes("notes:\n- The combining worker should know this touches harness.js")), "the orchestrator hears the note");
  assert.deepEqual((await api("GET", `/api/tasks/${l.taskId}`)).asks.questions.map((a) => [a.state, a.relay, a.held]), [["open", false, false]]);
  assert.equal((await api("POST", `/api/decisions/${left.id}`, { action: "dismiss" })).ok, true);
  assert.deepEqual((await api("GET", `/api/tasks/${l.taskId}`)).asks.questions.map((a) => [a.state, a.relay, a.toTodos]), [["dismissed", false, false]], "dismissed from the chat's card or the Inbox");
  assert.deepEqual((await api("GET", "/api/inbox")).decisions.filter((d) => [r.taskId, o.taskId, l.taskId, "orchestrator"].includes(d.taskId)), [], "nothing left waiting");
  assert.deepEqual((await api("GET", "/api/catchup?since=1h")).events.filter((e) => [r.taskId, o.taskId].includes(e.taskId) && e.name === "decided"), [], "logged once: no decided line besides");

  // merge: a worker you started is relay's too (so only its missing PR stops it); green CI only.
  assert.match(cli("merge", r.taskId).err, /refusing to merge: the task has no PR/);
  assert.equal((await api("GET", "/api/projects")).projects.find((p) => p.root).relay, false, "Default's switch is its own");

  // Off: nothing reaches the orchestrator; its next turn says so once. What relay still held is yours at once.
  await waitFor(idle(orch), 15000, "orchestrator idle");
  assert.equal((await api("POST", `/api/runs/${orch}/followup`, { text: "stub:wait=5" })).ok, true);
  const h = await spawnTask("relay holds", "stub:report=needs-input\nstub:question=Ship it on Friday?");
  await waitFor(async () => (await api("GET", "/api/inbox")).relaying.some((d) => d.taskId === h.taskId), 15000, "held for relay");
  assert.equal((await api("POST", `/api/projects/${project.id}`, { relay: "yes" })).status, 400, "relay is true or false");
  assert.equal((await api("POST", `/api/projects/${project.id}`, { relay: false })).project.relay, false);
  assert.ok((await api("GET", "/api/inbox")).decisions.some((d) => d.taskId === h.taskId && !d.heldBy && d.askedAt), "relay off: what it held is in Needs you");
  await waitFor(idle(orch), 15000, "orchestrator idle");
  assert.equal(JSON.parse(fs.readFileSync(path.join(DATA, "projects.json"), "utf8")).find((p) => p.id === project.id).relay, undefined, "stored only when on");
  try {
    const before = await relays();
    const w = await spawnTask("relay off", "stub:report=needs-input\nstub:question=Per user or per IP?\\nA) Per user (recommended)\\nB) Per IP");
    await waitFor(statusIs(w.taskId, "needs-input"), 15000);
    await new Promise((res) => setTimeout(res, 800));
    assert.equal(await relays(), before, "relay off: not relayed");
    assert.ok((await api("GET", "/api/inbox")).decisions.some((d) => d.taskId === w.taskId && d.kind === "question" && d.state === "open"), "relay off: the question waits for you");
    assert.match(cli("merge", w.taskId).err, /refusing to merge: relay is off in this task's project/);
    await api("POST", "/api/brief", { since: "1h", orchestrator: orch });
    await waitFor(async () => (await api("GET", `/api/runs/${orch}`)).run.messages.some((m) => m.role === "relay" && m.text.startsWith("[harness] BRIEF")), 10000, "brief turn");
    await waitFor(idle(orch), 10000, "orchestrator idle");
    // Its next turn (here the relay turn queued before the switch) says so, once.
    const turns = fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").slice(logFrom).map(JSON.parse).filter((l) => l.prompt && l.env && l.env.BRIDGE_TASK_ID === orch);
    assert.equal(turns.filter((l) => /\(Bridge: relay changed\. Relay is off: workers' outcomes go to Alex's Inbox, not to you\.\)/.test(l.prompt)).length, 1);
  } finally {
    await relay(false);
  }
});

test("relay leaves you questions about your data, outward requests and your own decisions: in Needs you at once, and the orchestrator can't answer them", async (t0) => {
  const project = await relay(true);
  t0.after(() => relay(false));
  const orch = `orchestrator-${project.id}`;
  await waitFor(idle(orch), 15000, "orchestrator idle");
  const bus = await listen();
  const w = await spawnTask("relay data", "stub:report=needs-input\nstub:question=Which copies on disk should be deleted?\\nWhy: the brief leaves deleting them to Alex.\\nA) Delete the 59 export files (51 MB) (recommended)\\nB) Keep everything\nstub:question=Rename the flag?\\nWhy: Alex's call.\\nA) Yes (recommended)\\nB) No\nstub:question=Change the plugin?\\nA) Ask the maintainers to update it (recommended)\\nB) Leave it");
  const mine = await waitFor(async () => {
    const d = (await api("GET", "/api/inbox")).decisions.filter((x) => x.taskId === w.taskId);
    return d.length === 3 && d;
  }, 15000, "all three in Needs you");
  assert.ok(mine.every((d) => d.state === "open" && !d.pick && !d.heldBy), "not answered, not held, not Answer All's");
  await waitFor(() => bus.seen.some((e) => e.name === "item" && e.data.taskId === w.taskId && e.data.kind === "question" && e.data.texts.length === 3), 5000, "announced as new, relay on");
  bus.stop();
  const relayed = await waitFor(async () => ((await api("GET", `/api/runs/${orch}`)).run || { messages: [] }).messages.find((m) => m.role === "relay" && m.text.includes(w.taskId)), 10000, "relayed");
  assert.equal((relayed.text.match(/Alex's own call: leave it to them/g) || []).length, 3, relayed.text);
  await waitFor(idle(orch), 15000, "orchestrator idle");
  assert.deepEqual((await api("GET", "/api/inbox")).decisions.filter((x) => x.taskId === w.taskId).map((x) => x.id).sort(), mine.map((x) => x.id).sort(), "its turn over, they're still yours");
  const del = mine.find((d) => d.text.startsWith("Which copies"));
  const r = cliAs({ BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: orch }, "decide", del.id, "A) Delete the 59 export files (51 MB)");
  assert.equal(r.code, 1);
  assert.match(r.err, /Alex's own call/);
  // Filed as yours, it stays yours when the name it gave changes (a Slack profile's replacing a saved one).
  const file = path.join(DATA, "tasks", "decisions.json");
  const all = JSON.parse(fs.readFileSync(file, "utf8"));
  const flag = all.find((d) => d.id === mine.find((x) => x.text.startsWith("Rename the flag")).id);
  assert.equal(flag.yours, true);
  flag.text = flag.text.replace("Alex's call", "Lex's call");
  fs.writeFileSync(file, JSON.stringify(all));
  assert.equal((await api("GET", "/api/inbox")).decisions.find((d) => d.id === flag.id).pick, "", "not Answer All's");
  const renamed = cliAs({ BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: orch }, "decide", flag.id, "A) Yes");
  assert.equal(renamed.code, 1);
  assert.match(renamed.err, /Alex's own call/);
  assert.ok(!relayLines().some((e) => e.taskId === w.taskId), "relay decided nothing of it");
  assert.equal((await api("POST", `/api/decisions/${del.id}`, { answer: "B) Keep everything" })).ok, true, "you answer it");
  await waitFor(idle(w.taskId), 15000, "worker idle");
  await waitFor(idle(orch), 15000, "orchestrator idle");
});

test("an orchestrator kept open for later work leaves you what relay held once its turns are done, not when the process exits", async (t0) => {
  const project = await relay(true);
  t0.after(() => relay(false));
  const orch = (await api("POST", `/api/projects/${project.id}/orchestrator`, {})).runId;
  await waitFor(idle(orch), 15000, "orchestrator idle");
  // A /loop's prompt due in a minute keeps its process open between turns.
  assert.equal((await api("POST", `/api/runs/${orch}/followup`, { text: "stub:loop=60" })).ok, true);
  const w = await spawnTask("held, orchestrator in the background", "stub:report=needs-input\nstub:question=Keep the beta flag?");
  const left = await waitFor(async () => (await api("GET", "/api/inbox")).decisions.find((d) => d.taskId === w.taskId), 20000, "released at the relay turn's end");
  assert.ok(!left.heldBy && left.askedAt);
  assert.ok(relayLines().some((e) => e.taskId === w.taskId && e.text === 'left "Keep the beta flag?" for you'), "held, then left for you");
  assert.equal((await api("GET", "/api/state")).jobs.running.includes(orch), true, "its process is still open for its loop");
  await api("POST", `/api/runs/${orch}/followup`, { text: "Check the flag." });
  const sent = await waitFor(() => stubLines(orch).find((l) => l.prompt?.endsWith("Check the flag.")), 15000, "turn in the open process");
  assert.match(sent.prompt, /bin\/bridge spawn/);
  await api("POST", `/api/runs/${orch}/stop`, {});
  await waitFor(idle(orch), 15000, "orchestrator stopped");
  await api("POST", `/api/decisions/${left.id}`, { action: "dismiss" });
  await waitFor(idle(w.taskId), 15000, "worker idle");
});

test("a report rewritten with nothing new isn't relayed again; a new status is", async (t0) => {
  await relay(true);
  t0.after(() => relay(false));
  const t = await spawnTask("dedupe", "stub:report=ready-for-review");
  const orch = `orchestrator-${(await api("GET", "/api/projects")).projects.find((p) => !p.root).id}`;
  const relays = async () => (((await api("GET", `/api/runs/${orch}`)).run || {}).messages || []).filter((m) => m.role === "relay" && m.text.includes(t.taskId)).length;
  await waitFor(async () => (await relays()) === 1, 15000, "first relay");
  await waitFor(idle(orch), 15000, "orchestrator idle");

  // Same status, TL;DR and asks, different body: an OUTCOME, but no relay turn.
  const hash = meta(t.taskId).reportHash;
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "stub:note=Again." })).ok, true);
  await waitFor(() => meta(t.taskId).reportHash !== hash, 15000, "rewritten report seen");
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(await relays(), 1, "rewritten report not relayed");

  // A new TL;DR, same status, nothing to act on: no orchestrator turn; it rides with the next one.
  const turns = async () => (((await api("GET", `/api/runs/${orch}`)).run || {}).messages || []).filter((m) => m.role === "assistant").length;
  const before = await turns();
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "stub:tldr=Pushed the fix; CI runs." })).ok, true);
  await waitFor(() => eventsOf(t.taskId).some((e) => e.name === "relay-quiet"), 15000, "a quiet relay");
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(await relays(), 1, "no relay turn");
  assert.equal(await turns(), before, "the orchestrator not woken");
  // A new question wakes it, the quiet one riding along.
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "stub:tldr=CI is green.\nstub:question=Merge it now?" })).ok, true);
  const woke = await waitFor(async () => (((await api("GET", `/api/runs/${orch}`)).run || {}).messages || []).filter((m) => m.role === "relay" && m.text.includes(t.taskId)).at(1), 15000, "the question relayed");
  assert.match(woke.text, /Pushed the fix; CI runs\.[\s\S]*---[\s\S]*CI is green\.[\s\S]*open questions: 1/);
  await waitFor(idle(orch), 15000, "orchestrator idle");

  assert.doesNotMatch(stubLines(orch).filter((l) => l.prompt).at(-1).prompt, /bin\/bridge spawn/, "no delegation reminder on a relay");

  // A note that rides along never opens a turn: a message that must go alone (a slash command) goes first, and the note waits.
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "stub:tldr=Rebased." })).ok, true);
  await waitFor(() => eventsOf(t.taskId).filter((e) => e.name === "relay-quiet").length === 2, 15000, "a second quiet relay");
  await waitFor(idle(t.taskId), 15000, "worker idle");
  const before2 = stubLines(orch).filter((l) => typeof l.prompt === "string").length;
  assert.equal((await api("POST", `/api/runs/${orch}/followup`, { text: "/review" })).ok, true);
  await waitFor(idle(orch), 15000, "orchestrator idle");
  await new Promise((r) => setTimeout(r, 800));
  const sent = stubLines(orch).filter((l) => typeof l.prompt === "string").slice(before2).map((l) => l.prompt);
  assert.equal(sent.length, 1, sent.join(" | "));
  assert.match(sent[0], /^\/review/, "the slash command alone, the quiet note not a turn of its own");
  assert.equal((await api("POST", `/api/runs/${orch}/followup`, { text: "where are we?" })).ok, true);
  await waitFor(async () => stubLines(orch).filter((l) => typeof l.prompt === "string").length > before2 + 1, 15000, "the next turn");
  assert.match(stubLines(orch).filter((l) => typeof l.prompt === "string").pop().prompt, /Rebased\.[\s\S]*where are we\?/, "the note rides with it");
  await waitFor(idle(orch), 15000, "orchestrator idle");

  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "stub:report=blocked" })).ok, true);
  await waitFor(async () => (await relays()) === 3, 15000, "new status relayed");
});

test("a report that only drops a note rides along; a new or reworded note wakes the orchestrator", async (t0) => {
  await relay(true);
  t0.after(() => relay(false));
  const t = await spawnTask("notes", "stub:report=ready-for-review");
  const orch = `orchestrator-${(await api("GET", "/api/projects")).projects.find((p) => !p.root).id}`;
  const relays = async () => (((await api("GET", `/api/runs/${orch}`)).run || {}).messages || []).filter((m) => m.role === "relay" && m.text.includes(t.taskId));
  const quiets = () => eventsOf(t.taskId).filter((e) => e.name === "relay-quiet").length;
  const step = async (text, n, label) => {
    assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text })).ok, true);
    await waitFor(async () => (await relays()).length === n, 15000, label);
    await waitFor(idle(t.taskId), 15000, "worker idle");
    await waitFor(idle(orch), 15000, "orchestrator idle");
  };
  await waitFor(async () => (await relays()).length === 1, 15000, "first relay");
  await waitFor(idle(orch), 15000, "orchestrator idle");

  await step("stub:tldr=Pushed.\nstub:notes=Rebase the docs branch after this merges.\nstub:notes=Touches the queue too.", 2, "new notes relayed");
  assert.match((await relays())[1].text, /notes:\n- Rebase the docs branch[\s\S]*- Touches the queue too\./);

  const before = quiets();
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "stub:tldr=Rebased.\nstub:notes=Touches the queue too." })).ok, true);
  await waitFor(() => quiets() === before + 1, 15000, "a dropped note rides along");
  await new Promise((r) => setTimeout(r, 800));
  assert.equal((await relays()).length, 2, "no orchestrator turn for a dropped note");

  await step("stub:tldr=Rebased again.\nstub:notes=Touches the queue and the stub too.", 3, "a reworded note relayed");
  assert.match((await relays())[2].text, /Rebased\.[\s\S]*---[\s\S]*Touches the queue and the stub too\./, "the quiet one rode along with it");
  assert.equal(quiets(), before + 1);
});

test("completion reports off: a routine report wakes no orchestrator and rides with none, an ask still does; another project's still go", async (t0) => {
  const quiet = await relay(true);
  // A second project with relay on and reports left on.
  const REPO2 = path.join(tmp, "repo-two");
  fs.mkdirSync(REPO2);
  for (const args of [["init", "-q", "-b", "main"], ["config", "user.email", "t@example.com"], ["config", "user.name", "t"], ["commit", "-q", "--allow-empty", "-m", "init"]]) git(args, REPO2);
  const loud = (await api("POST", "/api/projects", { path: REPO2 })).project;
  assert.equal(loud.reports, true, "on by default");
  t0.after(async () => {
    await api("POST", `/api/projects/${quiet.id}`, { relay: false, reports: true });
    await api("DELETE", `/api/projects/${loud.id}`);
  });
  await api("POST", `/api/projects/${loud.id}`, { relay: true });
  const off = await api("POST", `/api/projects/${quiet.id}`, { reports: false });
  assert.equal(off.project.reports, false, off.error);
  assert.equal(off.project.relay, true, "relay stays on");
  const stored = JSON.parse(fs.readFileSync(path.join(DATA, "projects.json"), "utf8"));
  assert.equal(stored.find((p) => p.id === quiet.id).reports, false, "persisted");
  assert.equal("reports" in stored.find((p) => p.id === loud.id), false, "stored only when off");
  assert.equal((await api("POST", `/api/projects/${quiet.id}`, { reports: "no" })).ok, false);
  assert.equal((await api("POST", "/api/projects/default", { reports: false })).project.reports, false, "Default too");
  assert.equal(JSON.parse(fs.readFileSync(path.join(DATA, "default.json"), "utf8")).reports, false);
  assert.equal((await api("POST", "/api/projects/default", { reports: true })).project.reports, true);
  assert.equal("reports" in JSON.parse(fs.readFileSync(path.join(DATA, "default.json"), "utf8")), false);

  const orchQ = (await api("POST", `/api/projects/${quiet.id}/orchestrator`, {})).runId;
  const orchL = (await api("POST", `/api/projects/${loud.id}/orchestrator`, {})).runId;
  await waitFor(idle(orchQ), 15000, "orchestrator idle");
  await waitFor(idle(orchL), 15000, "orchestrator idle");
  const relays = async (orch, id) => (((await api("GET", `/api/runs/${orch}`)).run || {}).messages || []).filter((m) => m.role === "relay" && m.text.includes(id));
  const prompts = (orch) => (fs.existsSync(ENV.STUB_LOG) ? stubLines(orch) : []).filter((l) => typeof l.prompt === "string");
  const before = prompts(orchQ).length;
  const bus = await listen();
  t0.after(() => bus.stop());

  const a = await spawnTask("quiet routine", "stub:report=ready-for-review\nstub:pr=https://github.com/o/r/pull/1");
  const b = await spawnTask("loud routine", "stub:report=ready-for-review", { repo: REPO2 });
  await waitFor(async () => (await relays(orchL, b.taskId)).length === 1, 15000, "the other project's report relayed");
  await waitFor(() => eventsOf(a.taskId).some((e) => e.name === "relay-skipped"), 15000, "skipped");
  await waitFor(idle(a.taskId), 15000, "worker idle");
  assert.equal(meta(a.taskId).status, "ready-for-review", "its state still moves");
  assert.equal(meta(a.taskId).prUrl, "https://github.com/o/r/pull/1", "its PR still recorded");
  assert.ok(!eventsOf(a.taskId).some((e) => e.name === "relay-quiet"), "not queued as a quiet ride-along");
  assert.equal(meta(a.taskId).lastRelay, undefined);
  const told = bus.seen.find((e) => e.name === "outcome" && e.data.taskId === a.taskId);
  assert.equal(told.data.notify, true, "you're told, as with relay off");
  assert.equal(bus.seen.find((e) => e.name === "outcome" && e.data.taskId === b.taskId).data.notify, false, "relay's still tells the orchestrator only");
  await new Promise((r) => setTimeout(r, 800));
  assert.equal((await relays(orchQ, a.taskId)).length, 0, "no relay turn");
  assert.equal(prompts(orchQ).length, before, "the orchestrator not called");
  // Its next turn carries no report either, only the roster's one line for a chat that changed.
  assert.equal((await api("POST", `/api/runs/${orchQ}/followup`, { text: "where are we?" })).ok, true);
  await waitFor(() => prompts(orchQ).length > before, 15000, "the next turn");
  assert.doesNotMatch(prompts(orchQ).at(-1).prompt, /OUTCOME|Stub worker finished/, "no ride-along");
  await waitFor(idle(orchQ), 15000, "orchestrator idle");

  // A question escalates as before.
  const c = await spawnTask("quiet ask", "stub:report=needs-input\nstub:question=Ship it behind a flag?");
  const woke = await waitFor(async () => (await relays(orchQ, c.taskId)).at(0), 15000, "the ask relayed");
  assert.match(woke.text, /OUTCOME report[\s\S]*status: needs-input[\s\S]*open questions: 1/);
  await waitFor(idle(orchQ), 15000, "orchestrator idle");
  await waitFor(idle(c.taskId), 15000, "worker idle");
  await waitFor(idle(b.taskId), 15000, "worker idle");
  await waitFor(idle(orchL), 15000, "orchestrator idle");
  for (const d of (await api("GET", "/api/inbox")).decisions.filter((x) => x.taskId === c.taskId)) await api("POST", `/api/decisions/${d.id}`, { action: "dismiss" });
});

test("restart: a worker lost mid-turn is reported and resumable; reports written while down are caught up", async () => {
  const lost = await spawnTask("long", "stub:wait=60");
  await waitFor(async () => (await api("GET", "/api/state")).jobs.running.includes(lost.taskId), 5000);
  const quiet = await spawnTask("offline report", "stub:noreport\nstub:edit");
  await waitFor(statusIs(quiet.taskId, "idle-without-report"), 15000);

  await stopServer();
  fs.writeFileSync(path.join(DATA, "tasks", quiet.taskId, "report.md"), "---\nstatus: blocked\n---\n## TL;DR\nWritten while the dashboard was down.\n");
  await startServer();

  await waitFor(statusIs(lost.taskId, "worker-gone"), 5000, "lost → gone");
  await waitFor(statusIs(quiet.taskId, "blocked"), 5000, "caught up");
  // Its turn ends stopped, not "Working…" forever.
  const turn = (await api("GET", `/api/runs/${lost.taskId}`)).run.messages.filter((m) => m.role === "assistant").pop();
  assert.equal(turn.state, "stopped");
  assert.equal((await api("GET", "/api/runs")).runs.find((r) => r.runId === lost.taskId).live, false);
  const d = (await api("GET", "/api/inbox")).decisions.find((x) => x.taskId === lost.taskId && x.kind === "resume");
  assert.ok(d, "resume decision");
  assert.equal(cli("relaunch", lost.taskId).code, 0);
  await waitFor(statusIs(lost.taskId, "ready-for-review"), 15000, "resumed → report");
  const argvs = fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").map(JSON.parse).filter((l) => l.argv && l.env.BRIDGE_TASK_ID === lost.taskId).map((l) => l.argv);
  const minted = argvs[0][argvs[0].indexOf("--session-id") + 1];
  const resumed = argvs[argvs.length - 1];
  assert.equal(resumed[resumed.indexOf("--resume") + 1], minted, "the relaunch resumes the interrupted session");
});

test("archiving a chat clears its Inbox items and hides it; unarchiving brings it back", async () => {
  const mine = async (id) => {
    const i = await api("GET", "/api/inbox");
    return [...i.decisions, ...i.todos].filter((x) => x.taskId === id);
  };
  const summary = async (id) => (await api("GET", "/api/runs")).runs.find((r) => r.runId === id);
  const t = await spawnTask("archive me", "stub:report=ready-for-review\nstub:question=Merge it?\nstub:question=And tag it?");
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000);
  await waitFor(idle(t.taskId), 5000);
  await api("POST", `/api/decisions/${(await mine(t.taskId))[0].id}`, { action: "todo" });
  assert.deepEqual((await mine(t.taskId)).map((x) => x.text), ["And tag it?", "Merge it?"], "an open ask and a to-do");

  assert.equal((await api("POST", `/api/runs/${t.taskId}/archive`, {})).archived, true);
  assert.deepEqual(await mine(t.taskId), []);
  assert.equal((await summary(t.taskId)).archived, true, "the chat is kept, marked archived");
  assert.ok(!(await api("GET", "/api/tasks")).tasks.some((x) => x.id === t.taskId), "out of bridge status");
  assert.ok(!(await api("GET", "/api/sessions")).sessions.some((x) => x.id === t.taskId), "out of the roster");
  assert.equal(meta(t.taskId).status, "ready-for-review", "status kept");
  assert.equal(JSON.parse(fs.readFileSync(path.join(DATA, "tasks", "todos.json"), "utf8")).find((x) => x.taskId === t.taskId).done, true, "its to-do closed");

  assert.equal((await api("POST", `/api/runs/${t.taskId}/archive`, { archived: false })).archived, false);
  assert.equal((await summary(t.taskId)).archived, false);
  assert.ok((await api("GET", "/api/tasks")).tasks.some((x) => x.id === t.taskId), "back in bridge status");
  assert.equal((await api("POST", "/api/runs/orchestrator/archive", {})).status, 409, "the orchestrator stays");
});

test("automatic branches use prompt words or one ticket anywhere in the brief, ignoring a stale BRANCH_PREFIX", async () => {
  const make = (brief, title) => spawnTask(title, brief, { start: false });
  assert.equal((await make("Fix search results on mobile")).branch, "fix-search-results-on-mobile");
  assert.equal((await make("🛠")).branch, "task");
  assert.equal((await make("Check WEB-701", "Repair export")).branch, "web-701-repair-export");
  const url = "https://linear.app/acme/issue/WEB-702/export-csv";
  assert.equal((await make(`Read this first.\n${"More context. ".repeat(40)}\n${url}`, "Repair export")).branch, "web-702-export-csv");
  assert.equal((await make(`Compare ${url} with WEB-703`, "Compare exports")).branch, "compare-exports");
  assert.equal((await make(`Compare ${url} with ${url.replace("acme", "other")}`, "Compare workspaces")).branch, "compare-workspaces");
});

test("a late Linear link renames only a private automatic branch, keeping the checkout in place", async () => {
  const make = (name, opts) => spawnTask(name, "x", { start: false, ...opts });
  const attach = async (t, n, expected = t.branch) => {
    const linear = `https://linear.app/acme/issue/WEB-${n}/fix-export`;
    const out = await api("POST", `/api/runs/${t.taskId}/links`, { linear });
    assert.equal(out.links.linear, linear);
    assert.equal(meta(t.taskId).branch, expected);
    assert.equal(meta(t.taskId).worktree, t.worktree);
    assert.equal(git(["branch", "--show-current"], t.worktree), expected);
  };
  const own = await make("Private checkout");
  await attach(own, 705, "web-705-fix-export");
  await attach(own, 706, "web-705-fix-export");
  await attach(await make("Explicit name", { branch: "chosen" }), 707);
  const titled = await make("Investigate exports");
  await api("POST", `/api/runs/${titled.taskId}/title`, { title: "WEB-714 Export dialog" });
  assert.equal(git(["branch", "--show-current"], titled.worktree), "web-714-export-dialog");
  const published = await make("Already pushed");
  git(["push", "origin", "HEAD"], published.worktree);
  git(["branch", "-dr", `origin/${published.branch}`]);
  await attach(published, 708);
  const linked = await make("Linked PR");
  await api("POST", `/api/runs/${linked.taskId}/links`, { linear: "https://linear.app/acme/issue/WEB-712", prs: ["https://github.com/o/r/pull/7"] });
  assert.equal(git(["branch", "--show-current"], linked.worktree), linked.branch);
  const shared = await make("Shared checkout");
  await make("Borrow it", { workspace: shared.worktree });
  await attach(shared, 709);
  const collision = await make("Collision");
  git(["branch", "web-713-fix-export"]);
  await attach(collision, 713);
  const changed = await make("Switched checkout");
  git(["switch", "-c", "elsewhere"], changed.worktree);
  await api("POST", `/api/runs/${changed.taskId}/links`, { linear: "https://linear.app/acme/issue/WEB-710" });
  assert.equal(git(["branch", "--show-current"], changed.worktree), "elsewhere");
  assert.equal(meta(changed.taskId).branch, changed.branch);
});

test("a Linear link attached mid-turn waits for the worker to finish", async () => {
  const t = await spawnTask("In flight", "stub:wait=1\nstub:report=ready-for-review");
  const linear = "https://linear.app/acme/issue/WEB-711/new-export";
  await api("POST", `/api/runs/${t.taskId}/links`, { linear });
  assert.equal(meta(t.taskId).branch, t.branch);
  await waitFor(() => meta(t.taskId).branch === "web-711-new-export", 10000, "branch rename after turn");
  assert.equal(git(["branch", "--show-current"], t.worktree), "web-711-new-export");
});

test("worktrees live at <repo>-worktrees/<branch minus user/>; a taken name moves on to -2", async () => {
  const WT = `${REPO}-worktrees`;
  const named = await spawnTask("named", "x", { branch: "alex/foo", start: false });
  assert.equal(named.worktree, path.join(WT, "foo"));
  assert.equal(named.branch, "alex/foo");
  assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"], named.worktree), "alex/foo");

  // A named branch must be free; only its folder moves on when one is in the way.
  assert.equal((await api("POST", "/api/tasks", { repo: REPO, title: "x", brief: "x", branch: "alex/foo", start: false })).ok, false);
  const other = await spawnTask("other user", "x", { branch: "someone/foo", start: false });
  assert.equal(other.worktree, path.join(WT, "foo-2"));

  // Bridge's own names: `<slug>`, no random suffix; a repeat title takes -2 for both.
  git(["branch", "repairs/sidebar"]);
  assert.equal((await spawnTask("Repairs", "x", { start: false })).branch, "repairs-2");
  git(["push", "origin", "HEAD:refs/heads/remote-only"]);
  assert.equal((await spawnTask("Remote only", "x", { start: false })).branch, "remote-only-2");
  const a = await spawnTask("Same Title", "x", { start: false });
  const b = await spawnTask("Same Title", "x", { start: false });
  assert.deepEqual([a.branch, a.worktree], ["same-title", path.join(WT, "same-title")]);
  assert.deepEqual([b.branch, b.worktree], ["same-title-2", path.join(WT, "same-title-2")]);
});

test("archive can delete the worktree Bridge made: refuses on unpushed work unless forced, keeps the chat and branch", async () => {
  const summary = async (id) => (await api("GET", "/api/runs")).runs.find((r) => r.runId === id);
  const clean = await spawnTask("archive and delete", "x", { start: false });
  const pre = await api("GET", `/api/runs/${clean.taskId}/archive`);
  assert.equal(pre.worktree.owned, true);
  assert.equal(pre.worktree.path, clean.worktree);
  const out = await api("POST", `/api/runs/${clean.taskId}/archive`, { deleteWorktree: true });
  assert.equal(out.ok, true, out.error);
  assert.equal(out.worktree.removed, true);
  assert.ok(!fs.existsSync(clean.worktree), "worktree deleted");
  assert.ok(git(["rev-parse", "--verify", "--quiet", `refs/heads/${clean.branch}`]), "branch kept");
  assert.equal((await summary(clean.taskId)).archived, true, "the chat is kept");
  assert.equal((await api("GET", `/api/runs/${clean.taskId}/archive`)).worktree.owned, false, "nothing left to delete");
  // Unarchiving a chat whose worktree is gone still works and its transcript loads.
  assert.equal((await api("POST", `/api/runs/${clean.taskId}/archive`, { archived: false })).archived, false);
  assert.ok((await api("GET", `/api/runs/${clean.taskId}`)).run.messages.length > 0);

  // Uncommitted and unpushed work: refused, nothing archived or deleted, until forced.
  const dirty = await spawnTask("archive dirty", "x", { start: false });
  fs.writeFileSync(path.join(dirty.worktree, "a.txt"), "a\n");
  git(["add", "."], dirty.worktree);
  git(["commit", "-q", "-m", "local only"], dirty.worktree);
  fs.writeFileSync(path.join(dirty.worktree, "b.txt"), "b\n");
  const st = (await api("GET", `/api/runs/${dirty.taskId}/archive`)).worktree;
  assert.deepEqual([st.owned, st.dirty, st.dirtyFiles, st.unpushed], [true, true, 1, 1]);
  const refused = await api("POST", `/api/runs/${dirty.taskId}/archive`, { deleteWorktree: true });
  assert.equal(refused.status, 409);
  assert.equal(refused.refused, true);
  assert.ok(fs.existsSync(dirty.worktree), "worktree kept");
  assert.ok(!(await summary(dirty.taskId)).archived, "not archived either");
  const forced = await api("POST", `/api/runs/${dirty.taskId}/archive`, { deleteWorktree: true, force: true });
  assert.equal(forced.ok, true, forced.error);
  assert.ok(!fs.existsSync(dirty.worktree));
  assert.equal((await summary(dirty.taskId)).archived, true);

  // A checkout Bridge didn't make (the main checkout) is never offered or deleted.
  const local = await spawnTask("archive local", "x", { workspace: "local", start: false });
  const lst = (await api("GET", `/api/runs/${local.taskId}/archive`)).worktree;
  assert.equal(lst.owned, false);
  assert.match(lst.reason, /main checkout/);
  assert.equal((await api("POST", `/api/runs/${local.taskId}/archive`, { deleteWorktree: true })).archived, true);
  assert.ok(fs.existsSync(path.join(REPO, "README.md")), "the main checkout stays");
});

test("bridge archive|unarchive|stop|rename: an orchestrator's, within its scope; archive deletes only a safe worktree", async () => {
  const proj = (await api("GET", "/api/projects")).projects.find((p) => p.path === REPO);
  const orchId = (await api("POST", `/api/projects/${proj.id}/orchestrator`, {})).runId;
  const defaultOrch = (await api("POST", "/api/projects/default/orchestrator", {})).runId;
  const other = path.join(tmp, "other-repo");
  fs.mkdirSync(other, { recursive: true });
  git(["init", "-q", "-b", "main"], other);
  const otherProj = (await api("POST", "/api/projects", { path: other })).project;
  const otherOrch = (await api("POST", `/api/projects/${otherProj.id}/orchestrator`, {})).runId;
  const as = (role, id, ...args) => {
    const r = spawnSync(process.execPath, [path.join(ROOT, "bin", "bridge"), ...args], { env: { ...ENV, BRIDGE_ROLE: role, BRIDGE_TASK_ID: id }, encoding: "utf8" });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const summary = async (id) => (await api("GET", "/api/runs")).runs.find((r) => r.runId === id);

  const t = await spawnTask("orchestrated chat", "x", { start: false });
  // A worker can't; another project's orchestrator can't; nor can one act on itself or another orchestrator.
  assert.match(as("task", t.taskId, "archive", t.taskId).err, /orchestrator's/);
  const far = as("orchestrator", otherOrch, "archive", t.taskId);
  assert.notEqual(far.code, 0);
  assert.match(far.err, /outside this orchestrator's/);
  assert.match(as("orchestrator", otherOrch, "stop", t.taskId).err, /outside/);
  assert.match(as("orchestrator", otherOrch, "rename", t.taskId, "nope").err, /outside/);
  assert.match(as("orchestrator", orchId, "archive", orchId).err, /its own chat/);
  assert.match(as("orchestrator", orchId, "archive", defaultOrch).err, /another orchestrator/);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/archive`, { by: t.taskId })).status, 403, "`by` must be an orchestrator");
  assert.ok(!(await summary(t.taskId)).archived);

  // Rename: its project's orchestrator and the default one (every project) both can.
  let r = as("orchestrator", orchId, "rename", t.taskId, "Renamed", "by", "orchestrator");
  assert.equal(r.code, 0, r.err);
  assert.equal((await summary(t.taskId)).task.title, "Renamed by orchestrator");
  assert.equal(as("orchestrator", defaultOrch, "rename", t.taskId, "Renamed again").code, 0);
  assert.equal((await summary(t.taskId)).task.title, "Renamed again");
  // The app renames any chat but an orchestrator: one that isn't a task keeps its name on the run.
  const now = Math.floor(Date.now() / 1000);
  fs.writeFileSync(path.join(DATA, "runs", "thread-chat.json"), JSON.stringify({ runId: "thread-chat", who: "Jordan Lee", text: "Export drops a row", createdAt: now, updatedAt: now, opts: {}, messages: [] }));
  assert.equal((await api("POST", "/api/runs/thread-chat/title", { title: "  CSV   export " })).title, "CSV export");
  assert.equal((await summary("thread-chat")).title, "CSV export");
  assert.equal((await api("GET", "/api/sessions")).sessions.find((x) => x.id === "thread-chat").title, "CSV export", "the roster's name too");
  assert.match((await api("POST", `/api/runs/${orchId}/title`, { title: "Mine" })).error, /project's name/);

  // Archive with --delete-worktree refuses on uncommitted work (no force from an orchestrator).
  fs.writeFileSync(path.join(t.worktree, "wip.txt"), "wip\n");
  r = as("orchestrator", orchId, "archive", t.taskId, "--delete-worktree");
  assert.equal(r.code, 3, r.err);
  assert.match(r.err, /refusing/);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/archive`, { by: orchId, deleteWorktree: true, force: true })).status, 409, "force is the app's");
  assert.ok(fs.existsSync(t.worktree), "worktree kept");
  assert.ok(!(await summary(t.taskId)).archived, "not archived either");
  fs.rmSync(path.join(t.worktree, "wip.txt"));
  r = as("orchestrator", orchId, "archive", t.taskId, "--delete-worktree");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /archived; worktree removed/);
  assert.ok(!fs.existsSync(t.worktree), "worktree removed");
  assert.ok(git(["rev-parse", "--verify", "--quiet", `refs/heads/${t.branch}`]), "branch kept");
  assert.equal((await summary(t.taskId)).archived, true, "the chat is kept, archived");
  r = as("orchestrator", orchId, "unarchive", t.taskId);
  assert.equal(r.code, 0, r.err);
  assert.equal((await summary(t.taskId)).archived, false);

  // Stop ends a running turn.
  const live = await spawnTask("long turn", "stub:wait=20");
  await waitFor(async () => (await api("GET", "/api/state")).jobs.running.includes(live.taskId), 10000, "running");
  r = as("orchestrator", orchId, "stop", live.taskId);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /stopped/);
  await waitFor(idle(live.taskId), 10000, "stopped");
});

test("bridge move: an orchestrator's, within its scope, through every status and the pin, apart", async () => {
  const proj = (await api("GET", "/api/projects")).projects.find((p) => p.path === REPO);
  const orchId = (await api("POST", `/api/projects/${proj.id}/orchestrator`, {})).runId;
  const defaultOrch = (await api("POST", "/api/projects/default/orchestrator", {})).runId;
  const other = path.join(tmp, "move-other");
  fs.mkdirSync(other, { recursive: true });
  git(["init", "-q", "-b", "main"], other);
  const otherProj = (await api("POST", "/api/projects", { path: other })).project;
  const otherOrch = (await api("POST", `/api/projects/${otherProj.id}/orchestrator`, {})).runId;
  const as = (role, id, ...args) => {
    const r = spawnSync(process.execPath, [path.join(ROOT, "bin", "bridge"), ...args], { env: { ...ENV, BRIDGE_ROLE: role, BRIDGE_TASK_ID: id }, encoding: "utf8" });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const card = async (id) => {
    const s = (await api("GET", "/api/runs")).runs.find((r) => r.runId === id);
    return [s.pick, s.pinned];
  };
  const t = await spawnTask("card to move", "x", { start: false });

  // A worker can't; another project's orchestrator gets 403, through bin/bridge or the route; nor another orchestrator's chat.
  assert.match(as("task", t.taskId, "move", t.taskId, "done").err, /orchestrator's/);
  const far = as("orchestrator", otherOrch, "move", t.taskId, "done");
  assert.notEqual(far.code, 0);
  assert.match(far.err, /outside this orchestrator's/);
  assert.match(as("orchestrator", otherOrch, "move", t.taskId, "pinned").err, /outside/);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/status`, { by: otherOrch, status: "done" })).status, 403);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/pin`, { by: otherOrch, pinned: true })).status, 403);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/status`, { by: t.taskId, status: "done" })).status, 403, "`by` must be an orchestrator");
  assert.match(as("orchestrator", orchId, "move", defaultOrch, "done").err, /another orchestrator/);
  assert.deepStrictEqual(await card(t.taskId), ["", false], "nothing moved");
  for (const bad of ["doing", "backlog", "constructor", ""]) assert.match(as("orchestrator", orchId, "move", t.taskId, bad).err, /move <id> needs\|progress\|review/, bad);

  // The pin and the status apart: neither word moves the other; auto hands the status back and keeps the pin.
  const steps = [["pinned", ["", true]], ["done", ["done", true]], ["progress", ["progress", true]], ["review", ["review", true]], ["unpinned", ["review", false]], ["needs", ["needs", false]], ["pinned", ["needs", true]], ["auto", ["", true]], ["unpinned", ["", false]]];
  for (const [column, want] of steps) {
    const r = as("orchestrator", orchId, "move", t.taskId, column);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.trim(), `moved: ${column}`);
    assert.deepStrictEqual(await card(t.taskId), want, column);
  }
  // The default orchestrator sees every project.
  assert.equal(as("orchestrator", defaultOrch, "move", t.taskId, "done").code, 0);
  assert.deepStrictEqual(await card(t.taskId), ["done", false]);
  const s = (await api("GET", "/api/runs")).runs.find((r) => r.runId === t.taskId);
  assert.deepStrictEqual([s.status, s.statusFrom], ["done", "manual"], "what every place shows");
  assert.match((await api("GET", "/api/sessions")).markdown, new RegExp(`\`${t.taskId}\`[^\n]*\\(task · Done · `), "bridge sessions says it in the board's words");
});

test("an orchestrator writes only in its own project: every bin/bridge write refuses another project's chats and repos (403); Default's reaches every project", async () => {
  const proj = (await api("GET", "/api/projects")).projects.find((p) => p.path === REPO);
  const mine = (await api("POST", `/api/projects/${proj.id}/orchestrator`, {})).runId;
  const wide = (await api("POST", "/api/projects/default/orchestrator", {})).runId;
  // Another project, and a repo that is in none (so Default's).
  const other = path.join(tmp, "scope-other");
  const loose = path.join(tmp, "scope-loose");
  for (const dir of [other, loose]) {
    fs.mkdirSync(dir, { recursive: true });
    git(["init", "-q", "-b", "main"], dir);
    git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], dir);
  }
  const otherProj = (await api("POST", "/api/projects", { path: other })).project;
  const far = (await api("POST", `/api/projects/${otherProj.id}/orchestrator`, {})).runId;
  // bin/bridge as an orchestrator, async: a run of synchronous calls lets the API's keep-alive socket go stale.
  const as = (id, project, ...args) =>
    new Promise((resolve) => execFile(process.execPath, [path.join(ROOT, "bin", "bridge"), ...args], { env: { ...ENV, BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: id, BRIDGE_PROJECT: project } }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err })));
  const summary = async (id) => (await api("GET", "/api/runs")).runs.find((r) => r.runId === id);
  const taskCount = async () => (await api("GET", "/api/tasks")).tasks.length;

  const t = await spawnTask("scoped worker", "stub:report=needs-input\nstub:question=Which store?\nstub:you=Rotate the scoped key");
  await waitFor(statusIs(t.taskId, "needs-input"), 15000, "report");
  await waitFor(idle(t.taskId), 10000, "turn over");
  const d = (await api("GET", "/api/inbox")).decisions.find((x) => x.taskId === t.taskId);
  const todoKey = (await api("GET", "/api/inbox")).todos.find((x) => x.taskId === t.taskId).key;
  const thread = "https://acme.slack.com/archives/C0SCOPE01/p1798000000000100";
  const html = path.join(tmp, "scope.html");
  fs.writeFileSync(html, "<!doctype html><title>x</title>\n");

  // Every route bin/bridge writes to (policy.js BRIDGE_WRITES and ORCHESTRATOR_WRITES), on project A's chat or repo.
  const routes = [
    ["/api/tasks", { repo: REPO, title: "far spawn", brief: "x", start: false }],
    ["/api/runs", { text: thread, project: proj.id }],
    [`/api/runs/${t.taskId}/followup`, { text: "from afar", mode: "steer" }],
    [`/api/runs/${t.taskId}/agent`, { agent: "codex" }],
    [`/api/tasks/${t.taskId}/relaunch`, {}],
    [`/api/tasks/${t.taskId}/declare`, { state: "phase", text: "x" }],
    [`/api/tasks/${t.taskId}/plan`, { op: "set", args: ["x"] }],
    [`/api/tasks/${t.taskId}/merge`, {}],
    [`/api/decisions/${d.id}`, { action: "dismiss" }],
    ["/api/todos/done", { key: todoKey }],
    [`/api/runs/${t.taskId}/title`, { title: "far" }],
    [`/api/runs/${t.taskId}/pin`, { pinned: true }],
    [`/api/runs/${t.taskId}/status`, { status: "done" }],
    [`/api/runs/${t.taskId}/stop`, {}],
    [`/api/tasks/${t.taskId}/cleanup`, {}],
    [`/api/runs/${t.taskId}/archive`, { archived: true }],
  ];
  // Routes that act only on the orchestrator's own chat: `by` must be an orchestrator's.
  const own = [
    ["/api/inbox/ask", { question: "far ask" }],
    ["/api/inbox/todo", { text: "far todo" }],
  ];
  // A worker's alone: no orchestrator writes it, in its own project or another's (test/artifacts.test.js).
  const never = [[`/api/runs/${t.taskId}/artifact`, { path: html }]];
  process.env.BRIDGE_DATA_DIR = DATA;
  const { BRIDGE_WRITES, ORCHESTRATOR_WRITES } = require("../server/policy");
  for (const re of [...BRIDGE_WRITES, ...ORCHESTRATOR_WRITES]) {
    const verbs = (/\(([\w|]+)\)\$$/.exec(re.source) || [])[1];
    for (const v of verbs ? verbs.split("|") : [""]) assert.ok([...routes, ...own, ...never].some(([p]) => re.test(p) && (!v || p.endsWith(`/${v}`))), `${re} ${v}: a bin/bridge write route this test doesn't scope`);
  }
  for (const [p, body] of own) {
    const r = await api("POST", p, { ...body, by: t.taskId });
    assert.equal(r.status, 403, `${p}: ${r.error}`);
    assert.match(r.error, /only an orchestrator/, p);
  }
  for (const [p, body] of never) {
    for (const by of [far, mine, wide]) {
      const r = await api("POST", p, { ...body, by });
      assert.equal(r.status, 403, `${p}: ${r.error}`);
      assert.match(r.error, /orchestrators don't make artifacts/, p);
    }
  }

  const before = await taskCount();
  for (const [p, body] of routes) {
    const r = await api("POST", p, { ...body, by: far });
    assert.equal(r.status, 403, `${p}: ${r.error}`);
    assert.match(r.error, /outside this orchestrator's \(.+\): only that project's orchestrator/, p);
  }
  // Nothing moved: no task or chat made, the worker untouched.
  assert.equal(await taskCount(), before);
  assert.ok(!(await summary("1798000000.000100")), "no chat for the thread");
  const s = await summary(t.taskId);
  assert.deepStrictEqual([s.task.title, s.board || "", !!s.pinned, !!s.archived, s.agent || "claude"], ["scoped worker", "", false, false, "claude"]);
  assert.equal((await api("GET", "/api/inbox")).decisions.find((x) => x.id === d.id).state, "open");
  assert.ok((await api("GET", "/api/inbox")).todos.some((x) => x.key === todoKey), "the to-do still open");
  assert.equal((await api("POST", "/api/todos/done", { key: todoKey, by: t.taskId })).status, 403, "a worker's id is no orchestrator's");
  assert.ok(fs.existsSync(t.worktree));

  // bin/bridge sends the orchestrator's id on every write, so the same holds there.
  for (const args of [["spawn", "--repo", REPO, "--title", "x", "--brief", "x", "--no-start"], ["followup", t.taskId, "hi"], ["agent", t.taskId, "codex"], ["relaunch", t.taskId], ["declare", "--task", t.taskId, "phase", "x"], ["plan", "--task", t.taskId, "set", "x"], ["decide", d.id, "Redis"], ["defer", d.id, "2099-01-01"], ["dismiss", d.id], ["todo", "--done", todoKey], ["cleanup", t.taskId], ["merge", t.taskId]]) {
    const r = await as(far, otherProj.id, ...args);
    assert.equal(r.code, 1, `${args[0]}: ${r.out}`);
    assert.match(r.err, /outside this orchestrator's/, args[0]);
  }
  // A repo in no project is Default's: a project's orchestrator can't start a worker there.
  assert.match((await as(mine, proj.id, "spawn", "--repo", loose, "--title", "x", "--brief", "x", "--no-start")).err, /scope-loose is in project default, outside/);
  assert.match((await as(mine, proj.id, "agent", far, "codex")).err, /another orchestrator/);
  assert.equal(await taskCount(), before);

  // Inside its project every route works (a 403 nowhere); without --repo it spawns in its own checkout.
  let r = await as(mine, proj.id, "spawn", "--title", "own repo", "--brief", "x", "--no-start");
  assert.equal(r.code, 0, r.err);
  assert.equal(meta(r.out.split(/\s/)[0]).repo, REPO);
  for (const [p, body] of routes) assert.notEqual((await api("POST", p, { ...body, by: mine })).status, 403, p);
  // What it closed in your Inbox is in Activity, relay off as much as on.
  const closed = (await api("GET", "/api/catchup?since=1h")).events.filter((e) => e.taskId === t.taskId && ["ticked-off", "dismissed"].includes(e.name)).map((e) => e.text);
  assert.deepEqual(closed, ['the orchestrator dismissed "Which store?"', 'the orchestrator ticked off "Rotate the scoped key"']);
  assert.ok(!(await api("GET", "/api/inbox")).todos.some((x) => x.key === todoKey), "ticked off in scope");
  // bin/bridge: its own chat's to-do too (`bridge todo`, then `todo --done` with the key it printed).
  const filed = (await as(mine, proj.id, "todo", "Check the staging deploy")).out.trim().split(": ").pop();
  r = await as(mine, proj.id, "todo", "--done", filed);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim(), `ticked off: ${filed}`);
  assert.equal((await summary("1798000000.000100")).project, proj.id, "the thread's worker is in its project");
  await waitFor(idle("1798000000.000100"), 15000, "slack worker done");
  // A thread already worked in project A stays A's; a new one starts in the caller's own project.
  assert.match((await as(far, otherProj.id, "slack", thread)).err, /outside this orchestrator's/);
  r = await as(far, otherProj.id, "slack", "https://acme.slack.com/archives/C0SCOPE01/p1798000000000200");
  assert.equal(r.code, 0, r.err);
  assert.equal((await summary("1798000000.000200")).project, otherProj.id);
  await waitFor(idle("1798000000.000200"), 15000, "far slack worker done");

  // The default orchestrator reaches every project, and repos in none.
  for (const repo of [other, loose]) {
    r = await as(wide, "default", "spawn", "--repo", repo, "--title", "wide", "--brief", "x", "--no-start");
    assert.equal(r.code, 0, r.err);
  }
  for (const [p, body] of routes) assert.notEqual((await api("POST", p, { ...body, by: wide })).status, 403, p);
  await waitFor(idle(t.taskId), 15000, "worker idle");
});

test("a session can't pass as the app: a Codex worker's writes to app-only routes are refused, and an orchestrator's carry its own id whatever it sends", async (t0) => {
  if (spawnSync("lsof", ["-v"]).error) return t0.skip("lsof isn't installed: server/caller.js can't trace a request to its session here");
  const proj = (await api("GET", "/api/projects")).projects.find((p) => p.path === REPO);
  const orch = (await api("POST", `/api/projects/${proj.id}/orchestrator`, {})).runId;
  const other = path.join(tmp, "caller-other");
  fs.mkdirSync(other, { recursive: true });
  git(["init", "-q", "-b", "main"], other);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], other);
  await api("POST", "/api/projects", { path: other });
  const far = await api("POST", "/api/tasks", { repo: other, title: "far chat", brief: "x", start: false });
  const mine = await spawnTask("caller target", "x", { start: false });
  const title = async (id) => (await api("GET", "/api/runs")).runs.find((r) => r.runId === id).task.title;
  const said = (id) => Object.fromEntries(stubLines(id).filter((l) => l.post).map((l) => [l.post, l.said]));
  const tasksIn = async (repo) => (await api("GET", "/api/tasks")).tasks.filter((x) => x.worktree && x.worktree.startsWith(repo)).length;

  // A Codex worker (no guard hook) writes to the app's routes from a tool call, as it could under relay's full access.
  const appOnly = [
    ["/api/config", { harness: { mcpWaitSec: 50 } }],
    [`/api/projects/${proj.id}`, { relay: true }],
    ["/api/inbox/bulk", { action: "approve", ids: [] }],
    ["/api/schedules", { name: "x", prompt: "x", when: { every: "day", at: "09:00" } }],
    ["/api/customize/config/codex", { text: "model = \"x\"\n" }],
    [`/api/runs/${mine.taskId}/share`, { artifact: "a", team: "acme" }],
  ];
  // Open routes that still say who sent them: an orchestrator's ask is yours to answer, and only the app forces a cleanup.
  const ask = (await api("POST", "/api/inbox/ask", { by: orch, question: "Keep the old route?" })).decision;
  const todo = (await api("POST", "/api/inbox/todo", { by: orch, text: "Renew the staging certificate" })).todo;
  const dirty = await spawnTask("caller dirty", "x", { start: false });
  fs.writeFileSync(path.join(dirty.worktree, "wip.txt"), "unsaved\n");
  const attributed = [`stub:post=/api/decisions/${ask.id} {"action":"answer","answer":"yes"}`, `stub:post=/api/tasks/${dirty.taskId}/cleanup {"force":true}`];
  const brief = [...appOnly.map(([p, b]) => `stub:post=${p} ${JSON.stringify(b)}`), ...attributed, `stub:post=/api/runs/${mine.taskId}/title {"title":"from a worker"}`, `stub:post=/api/todos/done ${JSON.stringify({ key: todo.key })}`, `stub:post=/api/tasks/${mine.taskId}/plan {"op":"set","args":["from codex"]}`, "stub:report=ready-for-review"].join("\n");
  const w = await spawnTask("codex caller", brief, { opts: { agent: "codex" } });
  await waitFor(statusIs(w.taskId, "ready-for-review"), 20000, "codex worker's report");
  await waitFor(idle(w.taskId), 10000, "codex worker idle");
  const got = said(w.taskId);
  for (const [p] of appOnly) assert.match(got[p] || "", /^403 .*is the app's: a session writes only through bin\/bridge/, p);
  assert.match(got[`/api/runs/${mine.taskId}/title`], /^403 .*is the orchestrator's/);
  assert.match(got["/api/todos/done"], /^403 .*is the orchestrator's/, "a worker ticks off nothing");
  assert.ok((await api("GET", "/api/inbox")).todos.some((x) => x.key === todo.key), "the to-do still open");
  assert.match(got[`/api/decisions/${ask.id}`], /^403 .*Alex's to answer, in the Inbox/);
  assert.match(got[`/api/tasks/${dirty.taskId}/cleanup`], /^409 /, "a worker's force is no force");
  assert.ok(fs.existsSync(dirty.worktree));
  assert.equal((await api("GET", "/api/inbox")).decisions.find((x) => x.id === ask.id).state, "open");
  assert.match(got[`/api/tasks/${mine.taskId}/plan`], /^200 /, "bin/bridge's routes still work");
  // Nothing it asked for happened; the app still can.
  const state = await api("GET", "/api/state");
  assert.equal(state.config.harness.mcpWaitSec, 30);
  assert.equal(state.meta.projects.find((x) => x.id === proj.id).relay, false);
  assert.equal(await title(mine.taskId), "caller target");
  assert.equal((await api("POST", "/api/config", { harness: { mcpWaitSec: 30 } })).ok, true, "the app's own request passes");

  // An orchestrator's tool call is its own whatever `by` it sends, or none: kept to its project.
  await api("POST", `/api/runs/${orch}/followup`, {
    text: [
      `stub:post=/api/runs/${far.taskId}/title {"title":"no by"}`,
      `stub:post=/api/runs/${far.taskId}/followup {"text":"forged","by":"orchestrator"}`,
      `stub:post=/api/tasks {"repo":${JSON.stringify(other)},"title":"x","brief":"x","start":false}`,
      `stub:post=/api/runs/${mine.taskId}/title {"title":"Renamed in a turn"}`,
    ].join("\n"),
  });
  await waitFor(async () => Object.keys(said(orch)).length === 4, 15000, "the orchestrator's writes");
  await waitFor(idle(orch), 10000, "orchestrator idle");
  const o = said(orch);
  for (const p of [`/api/runs/${far.taskId}/title`, `/api/runs/${far.taskId}/followup`, "/api/tasks"]) assert.match(o[p], /^403 .*outside this orchestrator's/, p);
  assert.match(o[`/api/runs/${mine.taskId}/title`], /^200 /);
  assert.equal(await title(far.taskId), "far chat");
  assert.equal(await title(mine.taskId), "Renamed in a turn");
  assert.equal(await tasksIn(other), 1, "only the chat the app made");
  // The app still can: its Move to To-dos files a to-do, ticked off here.
  assert.equal((await api("POST", `/api/decisions/${ask.id}`, { action: "todo" })).ok, true);
  assert.equal((await api("POST", "/api/todos/done", { key: `dismissed:${ask.id}` })).ok, true);
});

test("bridge plan: a worker's task list, set, ticked and shown on its session", async () => {
  const t = await spawnTask("planny", "stub:report=ready-for-review");
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "report");
  const plan = (op, ...args) => api("POST", `/api/tasks/${t.taskId}/plan`, { op, args });
  assert.strictEqual((await plan("set", "Reproduce", "Fix", "Test")).plan.length, 3);
  await plan("start", 1);
  await plan("done", 1);
  await plan("start", 2);
  await plan("add", "Write it up");
  const p = (await plan("skip", 4)).plan;
  assert.deepStrictEqual(p.map((x) => x.status), ["completed", "in_progress", "pending", "cancelled"]);
  assert.strictEqual((await plan("done", 9)).status, 400, "an item that isn't there");
  const summary = (await api("GET", "/api/runs")).runs.find((r) => r.runId === t.taskId);
  assert.deepStrictEqual(summary.task.plan.map((x) => x.text), ["Reproduce", "Fix", "Test", "Write it up"]);
});

test("Memory › Clean up: one chat in the project's main checkout, opened again while it runs", async () => {
  const dir = path.join(tmp, "notes-repo");
  fs.mkdirSync(dir, { recursive: true });
  git(["init", "-q", "-b", "main"], dir);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], dir);
  // The project's name goes into the brief, so it carries the stub's directive: a turn that runs a while.
  const proj = (await api("POST", "/api/projects", { path: dir, name: "notes stub:wait=3" })).project;
  assert.equal((await api("POST", "/api/memory/cleanup", { project: "nope" })).ok, false);
  assert.deepEqual((await api("GET", "/api/inbox")).memoryRemovals, { deletes: 0, merged: 0 }, "what Approve All's confirmation counts");
  // A double click: either request can reach the server first.
  const both = await Promise.all([api("POST", "/api/memory/cleanup", { project: proj.id }), api("POST", "/api/memory/cleanup", { project: proj.id })]);
  for (const r of both) assert.equal(r.ok, true, r.error);
  const a = both.find((r) => !r.existing);
  assert.ok(a, "one of them starts it");
  assert.deepEqual(both.map((r) => [r.taskId, r.existing]).sort(), [[a.taskId, false], [a.taskId, true]], "a double click starts one");
  const meta = JSON.parse(fs.readFileSync(path.join(DATA, "tasks", a.taskId, "meta.json"), "utf8"));
  assert.deepEqual([meta.memoryCleanup, meta.worktree, meta.adopted, meta.title], [proj.id, dir, "local", "Clean up notes stub:wait=3's memory"]);
  const brief = fs.readFileSync(path.join(DATA, "tasks", a.taskId, "brief.md"), "utf8");
  assert.ok(brief.includes(path.join(DATA, "memory", proj.id, ".proposed")), "it's told where its proposals go");
  assert.equal((await api("GET", "/api/runs")).runs.find((r) => r.runId === a.taskId).project, proj.id, "a chat in that project");
  await waitFor(async () => (await api("GET", "/api/state")).jobs.running.includes(a.taskId), 10000, "running");
  assert.deepEqual(await api("POST", "/api/memory/cleanup", { project: proj.id }), { status: 200, ok: true, taskId: a.taskId, existing: true }, "while it runs, the button opens it");
  // Done is the turn ended and judged: a worker's status stays "working" until
  // the harness has looked for work in its checkout, and cleanMemory counts that as running.
  const done = (id) => async () => (await idle(id)()) && statusIs(id, "idle")();
  await waitFor(done(a.taskId), 15000, "turn over");
  const c = await api("POST", "/api/memory/cleanup", { project: proj.id });
  assert.notEqual(c.taskId, a.taskId, "once it's done, another starts");
  await waitFor(done(c.taskId), 15000, "second turn over");
});

test("resumed orchestrators hear where coding work goes, including after Devin compacts", async () => {
  const dir = path.join(tmp, "routing");
  fs.mkdirSync(dir);
  git(["init", "-q", "-b", "main"], dir);
  const { project } = await api("POST", "/api/projects", { path: dir });
  const { runId } = await api("POST", `/api/projects/${project.id}/orchestrator`);
  const post = async (action, body) => {
    const out = await api("POST", `/api/runs/${runId}/${action}`, body);
    assert.ok(out.ok, out.error);
    await waitFor(idle(runId), 15000, action);
  };
  const prompt = () => stubLines(runId).filter((l) => l.prompt).at(-1).prompt;
  for (const agent of ["devin", "codex", "cursor"]) {
    await post("opts", { opts: { agent } });
    await post("followup", { text: "What's waiting?" });
    assert.match(prompt(), /## Delegate means spawn/);
    if (agent === "devin") {
      await post("compact", {});
      assert.equal(prompt(), "/compact");
    }
    await post("followup", { text: "Go ahead." });
    assert.match(prompt(), /bin\/bridge spawn.*subagents.*followup/);
    assert.doesNotMatch(prompt(), /<instructions>/);
    const { run } = await api("GET", `/api/runs/${runId}`);
    assert.equal(run.messages.filter((m) => m.role === "user").at(-1).text, "Go ahead.");
  }
});
