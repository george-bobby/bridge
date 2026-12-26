/**
 * Restarts that wait for running turns (server/restart.js, jobs.hold,
 * scripts/idle.js) against a real dashboard process and the stub agent.
 * The test plays launchd: it stops the exact server it started and starts
 * the next one. Nothing here touches the real data/ or a real server.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, execFileSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const STUB = path.join(__dirname, "stub.js");
const IDLE = path.join(ROOT, "scripts", "idle.js");
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-restart-")));
const DATA = path.join(tmp, "data");
const REPO = path.join(tmp, "repo");
const PORT = 22000 + Math.floor(Math.random() * 1000);
const URL_ = `http://127.0.0.1:${PORT}`;
const ENV_FILE = path.join(tmp, "test.env");

const ENV = {
  ...process.env,
  BRIDGE_DATA_DIR: DATA,
  CLAUDE_BIN: STUB,
  BRIDGE_PORT: String(PORT),
  BRIDGE_ENV_FILE: ENV_FILE,
  SLACK_USER_NAME: "Alex",
  BRANCH_PREFIX: "test",
  BRIDGE_TICK_MS: "300",
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude-home"),
  BRIDGE_MCP_HOME: path.join(tmp, "home"),
  BRIDGE_URL: URL_,
  BRIDGE_TASK_ID: "",
  BRIDGE_GH: path.join(tmp, "no-gh"),
  GH_TOKEN: "",
  STUB_LOG: path.join(tmp, "stub.log"),
  // Anthropic's API never answers here, so a retry waiting on Claude waits.
  ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
};

const git = (args, cwd = REPO) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

let server = null;
let exited = null;
function startServer() {
  server = spawn(process.execPath, [path.join(ROOT, "server")], { env: ENV, stdio: ["ignore", "pipe", "pipe"] });
  server.stderr.on("data", (d) => process.env.BRIDGE_TEST_VERBOSE && process.stderr.write(d));
  exited = new Promise((r) => server.on("exit", r));
  return waitFor(async () => (await fetch(`${URL_}/api/state`).then((r) => r.ok).catch(() => false)), 10000, "server up");
}
function stopServer() {
  if (!server) return Promise.resolve();
  const s = server;
  server = null;
  if (s.exitCode != null || s.signalCode) return Promise.resolve();
  s.kill("SIGTERM"); // the exact PID this test started
  return exited;
}

async function api(method, p, body) {
  const r = await fetch(URL_ + p, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, ...j };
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
const running = (id) => async () => (await api("GET", "/api/state")).jobs.running.includes(id);
const runOf = async (id) => (await api("GET", `/api/runs/${id}`)).run;
const events = async (id, phase) => (await runOf(id)).messages.filter((m) => m.role === "event" && (!phase || m.phase === phase)).map((m) => m.text);
const HELD = path.join(DATA, "held.json");

async function spawnTask(title, brief) {
  const r = await api("POST", "/api/tasks", { repo: REPO, title, brief });
  assert.equal(r.ok, true, r.error);
  return r;
}

/** scripts/idle.js against this server: its output so far, and its exit. */
function idle(...args) {
  const p = spawn(process.execPath, [IDLE, String(PORT), ...args], { env: ENV, stdio: ["ignore", "pipe", "pipe"] });
  const out = { text: "", code: null };
  p.stdout.on("data", (d) => (out.text += d));
  p.stderr.on("data", (d) => (out.text += d));
  out.exit = new Promise((r) => p.on("exit", (code) => r((out.code = code))));
  out.proc = p;
  return out;
}

async function settle() {
  const plan = (await api("GET", "/api/restart")).plan;
  if (plan) await api("DELETE", "/api/restart");
  for (const id of (await api("GET", "/api/state")).jobs.running) await api("POST", `/api/runs/${id}/stop`);
  await waitFor(async () => !(await api("GET", "/api/state")).jobs.running.length, 10000, "nothing running");
}

test.before(async () => {
  fs.mkdirSync(REPO, { recursive: true });
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "t@example.com"]);
  git(["config", "user.name", "t"]);
  git(["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(REPO, "README.md"), "scratch\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "init"]);
  fs.mkdirSync(DATA, { recursive: true });
  await startServer();
  await api("POST", "/api/projects", { path: REPO });
});
test.after(async () => {
  await stopServer();
  if (!process.env.BRIDGE_TEST_KEEP) fs.rmSync(tmp, { recursive: true, force: true });
});

test("a restart waits for the running turn and holds new ones; the next server starts them", async () => {
  const busy = await spawnTask("busy worker", "stub:wait=3\nstub:report=ready-for-review");
  await waitFor(running(busy.taskId), 5000, "busy running");

  // A script's hold (npm restart, Check for Updates): it waits on the busy turn.
  let { plan } = await api("POST", "/api/restart", { hold: true });
  assert.equal(plan.ready, false);
  assert.deepEqual(plan.waiting.map((w) => [w.runId, w.title]), [[busy.taskId, "busy worker"]]);

  // Meanwhile a new worker and a message to an idle chat are held, not started or dropped.
  const later = await spawnTask("later worker", "stub:report=ready-for-review");
  assert.equal(later.state, "held");
  assert.equal(await running(later.taskId)(), false);
  assert.deepEqual(await events(later.taskId, "restart"), ["Starts once Bridge's server has restarted"]);
  const sent = await api("POST", "/api/runs/orchestrator/followup", { text: "what's waiting?" });
  assert.equal(sent.queued, true);
  assert.equal(sent.held, true);
  assert.deepEqual((await api("GET", "/api/runs/orchestrator")).queue.map((q) => q.text), ["what's waiting?"]);
  const held = JSON.parse(fs.readFileSync(HELD, "utf8"));
  assert.deepEqual(held.starts.map((s) => s.runId), [later.taskId]);
  assert.deepEqual(held.queues.orchestrator.map((q) => q.text), ["what's waiting?"]);

  // The busy turn ends on its own: ready, and nothing new started meanwhile.
  plan = await waitFor(async () => {
    const p = (await api("POST", "/api/restart", { hold: true, renew: true })).plan;
    return p && p.ready && p;
  }, 15000, "ready");
  assert.deepEqual(plan.waiting, []);
  assert.equal(plan.held, 2);
  await waitFor(statusIs(busy.taskId, "ready-for-review"), 5000, "busy reported");
  assert.deepEqual((await api("GET", "/api/state")).jobs.running, []);

  // The restart; the next server starts what was held.
  await stopServer();
  await startServer();
  await waitFor(statusIs(later.taskId, "ready-for-review"), 15000, "held worker ran");
  await waitFor(async () => (await runOf("orchestrator")).messages.some((m) => m.role === "user" && m.text === "what's waiting?"), 10000, "held message delivered");
  assert.equal(fs.existsSync(HELD), false);
  assert.equal(meta(busy.taskId).status, "ready-for-review", "a turn that ended before the restart isn't worker-gone");
  assert.deepEqual(await events(busy.taskId, "restart"), []);
  assert.equal((await api("GET", "/api/restart")).plan, null);
  await settle();
});

test("asked by the app, the server exits once ready; forced, it cuts the turn off with a restart line and relay resumes it", async () => {
  const project = (await api("GET", "/api/projects")).projects.find((p) => p.path === REPO);
  await api("POST", `/api/projects/${project.id}`, { relay: true });
  const long = await spawnTask("long worker", "stub:wait=60");
  await waitFor(running(long.taskId), 5000, "long running");

  const { plan } = await api("POST", "/api/restart", {});
  assert.equal(plan.ready, false);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(server.exitCode, null, "still up while the turn runs");

  await api("POST", "/api/restart", { now: true });
  assert.equal(await exited, 0, "it exits for launchd to start the next one");
  server = null;
  // Its sessions went down with it, as under launchd.
  const pid = fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").map(JSON.parse).find((l) => l.argv && l.env.BRIDGE_TASK_ID === long.taskId).pid;
  await waitFor(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  }, 5000, "the cut-off session gone");
  await startServer();

  await waitFor(async () => (await events(long.taskId, "restart")).length === 2, 10000, "restart lines");
  assert.deepEqual(await events(long.taskId, "restart"), ["Stopped by a server restart (the session didn't crash)", "Resumed automatically after a restart"]);
  const turns = (await runOf(long.taskId)).messages.filter((m) => m.role === "assistant");
  assert.equal(turns[0].state, "stopped");
  // The orchestrator hears the same.
  const orch = `orchestrator-${project.id}`;
  const relayed = await waitFor(async () => (await runOf(orch) || { messages: [] }).messages.find((m) => m.role === "relay" && m.text.includes(long.taskId)), 10000, "relayed");
  assert.match(relayed.text, /OUTCOME worker-gone/);
  assert.match(relayed.text, /stopped by a server restart \(the session didn't crash\); relay resumed it automatically/);
  assert.doesNotMatch(relayed.text, /Inbox:/, "nothing for the Inbox");
  const file = path.join(DATA, "tasks", "decisions.json");
  const all = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
  assert.ok(!all.some((d) => d.taskId === long.taskId && d.kind === "resume"), "relay resumed it: no Resume item, even for a moment");
  await api("POST", `/api/projects/${project.id}`, { relay: false });
  await settle();
});

test("at the bound it goes anyway; a session's own turn isn't waited for; a lapsed or called-off hold lets held turns go", async () => {
  const long = await spawnTask("slow worker", "stub:wait=60");
  await waitFor(running(long.taskId), 5000, "slow running");

  let { plan } = await api("POST", "/api/restart", { hold: true, wait: 1 });
  assert.equal(plan.ready, false);
  await new Promise((r) => setTimeout(r, 1300));
  plan = (await api("POST", "/api/restart", { hold: true, renew: true })).plan;
  assert.equal(plan.ready, true, "the bound passed");
  assert.deepEqual(plan.waiting.map((w) => w.runId), [long.taskId], "what it cuts off");
  await api("DELETE", "/api/restart");

  // `npm restart` run by that session itself.
  plan = (await api("POST", "/api/restart", { hold: true, except: long.taskId })).plan;
  assert.equal(plan.ready, true);
  const held = await spawnTask("held worker", "stub:report=ready-for-review");
  assert.equal(held.state, "held");
  assert.equal((await api("DELETE", "/api/restart")).cancelled, true);
  await waitFor(statusIs(held.taskId, "ready-for-review"), 15000, "released when called off");

  // A script that stops asking: its lease lapses and the held turn starts.
  await api("POST", "/api/restart", { hold: true });
  const lapsed = await spawnTask("lapsed worker", "stub:report=ready-for-review");
  assert.equal(lapsed.state, "held");
  await waitFor(statusIs(lapsed.taskId, "ready-for-review"), 20000, "released when the lease lapsed");
  assert.equal((await api("GET", "/api/restart")).plan, null);
  assert.equal(fs.existsSync(HELD), false);
  await settle();
});

test("a session only waiting on its background work doesn't hold a restart", async () => {
  const w = await spawnTask("waiting worker", "stub:background=60");
  await waitFor(async () => {
    const r = (await api("GET", `/api/runs/${w.taskId}`)).run;
    const m = r && r.messages.filter((x) => x.role === "assistant").pop();
    return m && m.state === "done" && (m.tasks || []).some((x) => x.status === "running");
  }, 10000, "its turn done, its command running");
  assert.ok((await api("GET", "/api/state")).jobs.running.includes(w.taskId), "its process is still there");
  const { plan } = await api("POST", "/api/restart", { hold: true });
  assert.equal(plan.ready, true, "no turn to wait for");
  assert.deepEqual(plan.waiting, []);
  await api("DELETE", "/api/restart");
  await settle();
});

test("a chat retrying a failed turn keeps its held queue behind the retry across a restart", async () => {
  const t = await spawnTask("retrying worker", "stub:report=ready-for-review");
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "report");
  await waitFor(async () => !(await running(t.taskId)()), 5000, "idle");
  await stopServer();
  // As the last server left it: its turn failed, Bridge waits to run it again, and a message waits behind that.
  const file = path.join(DATA, "runs", `${t.taskId}.json`);
  const run = JSON.parse(fs.readFileSync(file, "utf8"));
  Object.assign(run.messages.filter((m) => m.role === "assistant").pop(), { state: "error", error: "API Error: Connection refused" });
  fs.writeFileSync(file, JSON.stringify(run));
  fs.writeFileSync(path.join(DATA, "tasks", t.taskId, "meta.json"), JSON.stringify({ ...meta(t.taskId), status: "retrying" }));
  fs.writeFileSync(HELD, JSON.stringify({ queues: { [t.taskId]: [{ id: "q1", text: "after the retry", label: "follow-up", role: "user", at: Date.now() }] }, starts: [] }));
  await startServer();
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(await running(t.taskId)(), false, "the queue waits for the retry");
  assert.deepEqual((await api("GET", `/api/runs/${t.taskId}`)).queue.map((q) => q.text), ["after the retry"]);
  // Your own send goes at once.
  assert.equal((await api("POST", `/api/runs/${t.taskId}/queue/q1/send`)).ok, true);
  await waitFor(async () => (await runOf(t.taskId)).messages.some((m) => m.role === "user" && m.text === "after the retry"), 10000, "sent");
  await settle();
});

test("a report written while the server was down ends the retry, and what was held behind it goes", async () => {
  const t = await spawnTask("reported while down", "stub:report=ready-for-review");
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "report");
  await waitFor(async () => !(await running(t.taskId)()), 5000, "idle");
  await stopServer();
  const file = path.join(DATA, "runs", `${t.taskId}.json`);
  const run = JSON.parse(fs.readFileSync(file, "utf8"));
  Object.assign(run.messages.filter((m) => m.role === "assistant").pop(), { state: "error", error: "API Error: Connection refused" });
  fs.writeFileSync(file, JSON.stringify(run));
  fs.writeFileSync(path.join(DATA, "tasks", t.taskId, "meta.json"), JSON.stringify({ ...meta(t.taskId), status: "retrying" }));
  fs.writeFileSync(path.join(DATA, "tasks", t.taskId, "report.md"), "---\nstatus: ready-for-review\n---\n## TL;DR\nFinished while Bridge was down.\n");
  fs.writeFileSync(HELD, JSON.stringify({ queues: { [t.taskId]: [{ id: "q2", text: "after the report", label: "follow-up", role: "user", at: Date.now() }] }, starts: [] }));
  await startServer();
  await waitFor(async () => (await runOf(t.taskId)).messages.some((m) => m.role === "user" && m.text === "after the report"), 10000, "the held message, sent");
  await settle();
});

test("scripts/idle.js: waits and says on what, --now goes at once, ^C or Cancel calls it off", async () => {
  const w = await spawnTask("brief worker", "stub:wait=2\nstub:report=ready-for-review");
  await waitFor(running(w.taskId), 5000, "running");
  const run = idle();
  await waitFor(() => run.text.includes("brief worker"), 5000, "the waiting list");
  assert.match(run.text, /waiting for a turn to end before restarting/);
  assert.equal(await run.exit, 0);
  assert.match(run.text, /no turn running: restarting/);
  await api("DELETE", "/api/restart");

  const x = await spawnTask("cut worker", "stub:wait=60");
  await waitFor(running(x.taskId), 5000, "running");
  const forced = idle("--now");
  assert.equal(await forced.exit, 0);
  assert.match(forced.text, /restarting now, cutting off cut worker/);
  await api("DELETE", "/api/restart");

  const stopped = idle();
  await waitFor(async () => (await api("GET", "/api/restart")).plan, 5000, "holding");
  const held = await spawnTask("after ^C", "stub:report=ready-for-review");
  assert.equal(held.state, "held");
  stopped.proc.kill("SIGINT");
  assert.equal(await stopped.exit, 130);
  await waitFor(statusIs(held.taskId, "ready-for-review"), 15000, "released by ^C");

  const cancelled = idle();
  await waitFor(async () => (await api("GET", "/api/restart")).plan, 5000, "holding");
  await api("DELETE", "/api/restart");
  assert.equal(await cancelled.exit, 1);
  assert.match(cancelled.text, /called off in Bridge/);
  await settle();

  // No server: nothing to wait for.
  const free = await new Promise((r) => {
    const l = require("net").createServer().listen(0, "127.0.0.1", () => {
      const { port } = l.address();
      l.close(() => r(port));
    });
  });
  const none = spawn(process.execPath, [IDLE, String(free)], { stdio: "ignore" });
  assert.equal(await new Promise((r) => none.on("exit", r)), 0);
});

test("stale names what a restart would apply: .env changed since the server started", async () => {
  assert.deepEqual((await api("GET", "/api/restart")).stale, []);
  fs.writeFileSync(ENV_FILE, "BRANCH_PREFIX=other\n");
  assert.deepEqual((await api("GET", "/api/restart")).stale, [".env"]);
  assert.deepEqual((await api("GET", "/api/state")).restart.stale, [".env"]);
  fs.rmSync(ENV_FILE);
  assert.deepEqual((await api("GET", "/api/restart")).stale, []);
});
