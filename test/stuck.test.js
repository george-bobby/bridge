/**
 * Stuck turns (server/stuck.js): the watch's judgment on a fake clock, then
 * end to end against a real server and the stub agent, every threshold scaled
 * down by BRIDGE_TICK_MS: a frozen turn lands in Inbox › Stuck and Resume
 * picks it up in the same session; a quiet Devin turn is checked against its
 * own session store; a message waiting behind a polling turn; relay hands one
 * to the orchestrator, whose `bridge relaunch` resumes it.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync, execFileSync } = require("child_process");
const { waitFor, client, startServer, stopServer, initRepo } = require("./scratch");

const ROOT = path.join(__dirname, "..");
const STUB = path.join(__dirname, "stub.js");
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-stuck-")));
const DATA = path.join(tmp, "data");
const REPO = path.join(tmp, "repo");
const HOME = path.join(tmp, "home");
const PORT = 27000 + Math.floor(Math.random() * 500);
const URL_ = `http://127.0.0.1:${PORT}`;

const stuck = require("../server/stuck");

/* ------------------------------------------------------------ the watch */

const MIN = stuck.MIN;
let clock = Date.parse("2026-12-26T12:00:00Z");
const turn = (o = {}) => ({ runId: "r", msgId: "m1", agent: "claude", session: "", lastEventAt: 0, calls: 0, tool: "", last: { name: "Bash", detail: "gh pr checks 143" }, awaiting: false, idle: false, stopping: false, queued: [], ...o });
/** Ticks of 30s until `ms` has passed, each with the turns `at(now)` gives; the runs raised. */
function run(ms, at, witness) {
  const raised = [];
  for (const end = clock + ms; clock < end; ) {
    clock += MIN / 2;
    raised.push(...stuck.step([].concat(at(clock)), clock, witness).raised);
  }
  return raised;
}
const fresh = () => stuck.step([], (clock += MIN / 2));
const shown = (id) => stuck.list().find((s) => s.runId === id);

test("quiet: 20 minutes without an event and nothing open, raised once, listed while it holds", () => {
  fresh();
  const t0 = clock;
  assert.deepEqual(run(19 * MIN, () => turn({ runId: "q", lastEventAt: t0 })), []);
  assert.equal(shown("q"), undefined);
  assert.deepEqual(run(MIN, () => turn({ runId: "q", lastEventAt: t0 })), ["q"]);
  assert.deepEqual(shown("q") && [shown("q").kind, shown("q").text, shown("q").since], ["quiet", "No output for 20 min since Bash (gh pr checks 143) came back", Math.floor(t0 / 1000)]);
  assert.deepEqual(run(5 * MIN, () => turn({ runId: "q", lastEventAt: t0 })), [], "raised once per turn");
  assert.equal(shown("q").text, "No output for 25 min since Bash (gh pr checks 143) came back", "its words move with it");
  // It moves again: off the list; quiet again later: back, without a second raise.
  const t1 = clock + MIN / 2;
  assert.deepEqual(run(MIN, () => turn({ runId: "q", lastEventAt: t1 })), []);
  assert.equal(shown("q"), undefined);
  assert.deepEqual(run(20 * MIN, () => turn({ runId: "q", lastEventAt: t1 })), []);
  assert.equal(shown("q").kind, "quiet");
  // The next turn is a new one.
  assert.deepEqual(run(21 * MIN, () => turn({ runId: "q", msgId: "m2", lastEventAt: t1 })), ["q"]);
  assert.equal(stuck.ended("q"), true);
  assert.equal(shown("q"), undefined);
});

test("a tool call open gets an hour; a turn waiting on you, on its background work or being stopped never counts", () => {
  fresh();
  const t0 = clock;
  assert.deepEqual(run(59 * MIN, () => turn({ runId: "tool", lastEventAt: t0, calls: 1, tool: "Bash" })), []);
  assert.deepEqual(run(MIN, () => turn({ runId: "tool", lastEventAt: t0, calls: 1, tool: "Bash" })), ["tool"]);
  assert.equal(shown("tool").text, "No output for 1 h, Bash (gh pr checks 143) still running");
  for (const busy of ["awaiting", "idle", "stopping"]) {
    fresh();
    const t1 = clock;
    assert.deepEqual(run(4 * 60 * MIN, () => turn({ runId: busy, lastEventAt: t1, queued: [{ id: "x", at: t1 }], [busy]: true })), [], busy);
    // Nor does that time count once it goes on.
    assert.deepEqual(run(19 * MIN, () => turn({ runId: busy, lastEventAt: t1, queued: [{ id: "x", at: t1 }] })), [], busy);
    assert.deepEqual(run(MIN, () => turn({ runId: busy, lastEventAt: t1, queued: [{ id: "x", at: t1 }] })), [busy]);
    assert.equal(shown(busy).kind, "quiet");
  }
});

test("time asleep doesn't count: a Mac that slept overnight wakes up to no stuck turns", () => {
  fresh();
  const t0 = clock;
  assert.deepEqual(run(10 * MIN, () => turn({ runId: "nap", lastEventAt: t0 })), []);
  clock += 10 * 60 * MIN;
  assert.deepEqual(stuck.step([turn({ runId: "nap", lastEventAt: t0 })], clock).raised, [], "the wake's tick adds two ticks at most");
  assert.deepEqual(run(8 * MIN, () => turn({ runId: "nap", lastEventAt: t0 })), []);
  assert.deepEqual(run(MIN, () => turn({ runId: "nap", lastEventAt: t0 })), ["nap"]);
  // Since: when it last moved, on the wall clock.
  assert.equal(shown("nap").since, Math.floor(t0 / 1000));
});

test("long: a turn still moving after 3 hours; messages waiting behind a moving turn never make it stuck", () => {
  fresh();
  assert.deepEqual(run(179 * MIN, (now) => turn({ runId: "spin", lastEventAt: now, calls: 1, tool: "Bash" })), []);
  assert.deepEqual(run(MIN, (now) => turn({ runId: "spin", lastEventAt: now, calls: 1, tool: "Bash" })), ["spin"]);
  assert.deepEqual([shown("spin").kind, shown("spin").text], ["long", "Running for 3 h, now in Bash (gh pr checks 143)"]);
  fresh();
  const at = clock;
  assert.deepEqual(run(2 * 60 * MIN, (now) => turn({ runId: "line", lastEventAt: now, queued: [{ id: "a", at }, { id: "b", at: at + 20 * MIN }] })), []);
  assert.equal(shown("line"), undefined);
  assert.equal(stuck.span(3 * 60 * MIN + 10 * MIN), "3 h 10 min");
});

test("Devin's own store is a second witness: a session it wrote to meanwhile isn't stuck yet", () => {
  fresh();
  const t0 = clock;
  let seen = t0 + 10 * MIN;
  const devin = () => turn({ runId: "dv", agent: "devin", session: "wiry-referee", lastEventAt: t0 });
  assert.deepEqual(run(20 * MIN, devin, () => seen), [], "Devin wrote to it 10 minutes ago");
  assert.deepEqual(run(10 * MIN, devin, () => seen), ["dv"], "20 minutes after Devin's own last word");
  const at = new Date(seen).toTimeString().slice(0, 5);
  assert.equal(shown("dv").text, `No output for 20 min since Bash (gh pr checks 143) came back; Devin's own session last moved at ${at}`);
  seen = 0;
});

test("dismissed or resumed: off the list until the turn ends", () => {
  fresh();
  const t0 = clock;
  run(21 * MIN, () => [turn({ runId: "d1", lastEventAt: t0 }), turn({ runId: "d2", lastEventAt: t0 })]);
  assert.ok(shown("d1") && shown("d2"));
  assert.equal(stuck.dismiss("d1"), true);
  stuck.resumed("d2");
  assert.deepEqual([shown("d1"), shown("d2"), stuck.get("d1")], [undefined, undefined, null]);
  assert.equal(stuck.dismiss("d1"), false);
  assert.deepEqual(run(30 * MIN, () => [turn({ runId: "d1", lastEventAt: t0 })]), []);
  assert.equal(shown("d1"), undefined);
});

test("hung: an open call whose own processes used no CPU for 15 min; CPU moving, a wait, no process or a stale look never", () => {
  fresh();
  const t0 = clock;
  const procs = [{ pid: 42, start: t0 }];
  const cpu = (c, o = {}) => ({ at: clock, procs: 1, cpu: c, pids: procs, ...o });
  const open = (runId, o) => turn({ runId, calls: 1, toolAt: t0, lastEventAt: t0, last: { name: "Bash", detail: "pytest -n 8 tests" }, ...o });
  let moving = 0;
  const all = () => [
    open("h", { toolCpu: cpu(3) }),
    open("m", { toolCpu: cpu((moving += 1)) }),
    open("w", { toolCpu: cpu(0), last: { name: "Bash", detail: "sleep 600 && gh pr checks 1" } }),
    open("n", { toolCpu: null }),
    open("s", { toolCpu: cpu(0, { at: t0 - 10 * MIN }) }),
  ];
  // Counted from the first look that saw it open.
  assert.deepEqual(run(15 * MIN, all), []);
  assert.deepEqual(run(MIN / 2, all), ["h"]);
  const s = shown("h");
  assert.deepEqual([s.kind, s.text], ["hung", "Bash (pytest -n 8 tests) has used no CPU for 15 min"]);
  assert.deepEqual(stuck.hungProcs("h"), procs);
  assert.equal(stuck.hungProcs("h", "m-other"), null, "another turn's card stops nothing");
  assert.equal(stuck.hungProcs("m"), null);
  // A process coming starts the count over; its command stopped takes it off the list.
  assert.deepEqual(run(MIN, () => open("h", { toolCpu: cpu(3, { procs: 2 }) })), []);
  assert.equal(shown("h"), undefined);
  run(15 * MIN, () => open("h", { toolCpu: cpu(3, { procs: 2 }) }));
  assert.equal(shown("h").kind, "hung");
  stuck.commandStopped("h");
  assert.equal(shown("h"), undefined);
  // A command waiting for a heavy-lane slot (server/lane.js) waits on purpose: never hung or quiet, however long.
  const lane = (o) => open("l", { toolCpu: cpu(0), last: { name: "Bash", detail: "bin/bridge lane -- npm test" }, ...o });
  assert.deepEqual(run(90 * MIN, () => lane({ laneWait: true })), []);
  assert.equal(shown("l"), undefined);
  assert.deepEqual(run(16 * MIN, () => lane({ laneWait: false })), ["l"], "its slot taken, the command's own CPU counts again");
});

test("a wait past a step's 200-character detail is still a wait; Cursor's await is quiet only 20 min past its own block", () => {
  fresh();
  const t0 = clock;
  // A poll loop whose `sleep` the step's detail cut off: its input has it.
  const loop = `for i in $(seq 1 115); do rg -q "${"x".repeat(180)}" out.log && break; sleep 30; done`;
  const poll = () => turn({ runId: "loop", calls: 1, toolAt: t0, lastEventAt: t0, toolCpu: { at: clock, procs: 1, cpu: 2, pids: [] }, last: { name: "Bash", detail: loop.slice(0, 200), raw: JSON.stringify({ command: loop }) } });
  assert.deepEqual(run(50 * MIN, poll), [], "never hung");
  // Cursor's await on a background command, blocking up to 119 min.
  const wait = () => turn({ runId: "await", agent: "cursor", calls: 1, toolAt: t0, lastEventAt: t0, last: { name: "await", detail: "", raw: JSON.stringify({ taskId: "841071", blockUntilMs: 119 * MIN }) } });
  assert.deepEqual(run(138 * MIN, wait), []);
  assert.deepEqual(run(MIN, wait), ["await"]);
  assert.equal(shown("await").kind, "quiet");
  // Past the transcript's cap, a second await in a row: its own block, as the job keeps its input, not the last step kept.
  fresh();
  const t1 = clock;
  const next = () => turn({ runId: "next", agent: "cursor", calls: 1, toolAt: t1, lastEventAt: t1, tool: "await", input: JSON.stringify({ taskId: "2", blockUntilMs: 5 * MIN }), last: { name: "await", detail: "", raw: JSON.stringify({ taskId: "1", blockUntilMs: 119 * MIN }) } });
  assert.deepEqual(run(59 * MIN, next), []);
  assert.deepEqual(run(MIN, next), ["next"]);
});

test("long: only the turn's own time counts, not a call at work or Cursor's await on its background command; polling still does", () => {
  fresh();
  const t0 = clock;
  let used = 0;
  // A fresh-clone gate: its processes at work for 5 hours.
  const gate = (now) => turn({ runId: "gate", agent: "cursor", lastEventAt: now, calls: 1, tool: "Bash", toolAt: t0, last: { name: "Bash", detail: "make ci" }, toolCpu: { at: now, procs: 4, cpu: (used += 20), pids: [] } });
  assert.deepEqual(run(5 * 60 * MIN, gate), []);
  // Awaits on background commands, 9 minutes in every 10, then its own time only: long at 3 h of that.
  fresh();
  const t1 = clock;
  const awaits = (now) => {
    const m = Math.floor((now - t1) / MIN);
    const waits = m < 4 * 60 && m % 10 < 9;
    return turn({ runId: "awaits", agent: "cursor", lastEventAt: waits ? t1 + (m - (m % 10)) * MIN : now, calls: 1, toolAt: t1, last: waits ? { name: "await", raw: JSON.stringify({ blockUntilMs: 30 * MIN }) } : { name: "Shell", detail: "gh pr checks 1" } });
  };
  assert.deepEqual(run(4 * 60 * MIN + 155 * MIN, awaits), []);
  assert.deepEqual(run(2 * MIN, awaits), ["awaits"]);
  assert.equal(shown("awaits").kind, "long");
  // Polling CI in a loop of waits: its own time, long at 3 h as before.
  fresh();
  const t2 = clock;
  // A poller whose own processes use CPU too.
  let spent = 0;
  const poll = (now) => turn({ runId: "polls", lastEventAt: now, calls: 1, toolAt: t2, last: { name: "Bash", detail: "sleep 590; gh pr checks 1" }, toolCpu: { at: now, procs: 1 + (Math.floor((now - t2) / MIN) % 2), cpu: (spent += 1), pids: [] } });
  assert.deepEqual(run(179 * MIN, poll), []);
  assert.deepEqual(run(MIN, poll), ["polls"]);
  // A capped transcript's last step, an await long done, isn't the call open now.
  fresh();
  const capped = (now) => turn({ runId: "capped", agent: "cursor", lastEventAt: now, calls: 1, tool: "Shell", last: { name: "await", raw: JSON.stringify({ blockUntilMs: 30 * MIN }) } });
  assert.deepEqual(run(179 * MIN, capped), []);
  assert.deepEqual(run(MIN, capped), ["capped"]);
});

/* ---------------------------------------------------- against a server */

const ENV = {
  ...process.env,
  BRIDGE_DATA_DIR: DATA,
  CLAUDE_BIN: STUB,
  DEVIN_BIN: path.join(tmp, "devin"),
  BRIDGE_PORT: String(PORT),
  BRIDGE_ENV_FILE: path.join(tmp, "none.env"),
  SLACK_USER_NAME: "Alex",
  BRANCH_PREFIX: "test",
  // A minute is 100ms: quiet at 2s (6s with a tool open), an orchestrator's queued message steered in at 1s.
  BRIDGE_TICK_MS: "50",
  STUB_LOG: path.join(tmp, "stub.log"),
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude-home"),
  BRIDGE_MCP_HOME: HOME,
  // Devin's session store, read where its CLI keeps it.
  BRIDGE_HISTORY_HOME: HOME,
  BRIDGE_URL: URL_,
  BRIDGE_TASK_ID: "",
  GH_TOKEN: "",
};

let server = null;
const api = client(URL_);
const inbox = async () => (await api("GET", "/api/inbox")).stuck || [];
const listed = (id) => async () => (await inbox()).find((s) => s.runId === id);
const events = (id) => fs.readFileSync(path.join(DATA, "tasks", "events.log"), "utf8").trim().split("\n").map(JSON.parse).filter((e) => e.taskId === id);
const messages = async (id) => (await api("GET", `/api/runs/${id}`)).run.messages;
const idle = (id) => async () => !(await api("GET", "/api/state")).jobs.running.includes(id);
const task = async (title, brief, opts = {}) => {
  const r = await api("POST", "/api/tasks", { repo: REPO, title, brief, opts });
  assert.equal(r.ok, true, r.error);
  return r.taskId;
};

test.before(async () => {
  initRepo(REPO);
  fs.writeFileSync(path.join(REPO, "README.md"), "scratch\n");
  execFileSync("git", ["add", "."], { cwd: REPO });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: REPO });
  fs.writeFileSync(ENV.DEVIN_BIN, `#!/bin/sh\nexec "${process.execPath}" "${STUB}" "$@"\n`, { mode: 0o755 });
  server = await startServer(ENV);
  await api("POST", "/api/projects", { path: REPO });
});

test.after(async () => {
  await stopServer(server);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("a frozen turn shows in Inbox › Stuck, and Resume stops it and picks up in the same session", async () => {
  const id = await task("frozen", "stub:hang=60");
  const s = await waitFor(listed(id), 15000, "the turn to show as stuck");
  assert.equal(s.kind, "quiet");
  assert.match(s.text, /^No output for \d+ min since Bash \(gh pr checks 1\) came back$/);
  assert.deepEqual([s.title, s.relay, (await api("GET", "/api/inbox")).counts.stuck], ["frozen", false, 1]);
  assert.equal(events(id).filter((e) => e.name === "stuck").length, 1, "one event per stuck turn");

  // A chat that isn't stuck can't be dismissed.
  assert.equal((await api("POST", "/api/inbox/stuck", { runId: "t-nope", action: "dismiss" })).status, 400);
  // A card acts on the turn it showed: one that started since is never stopped, resumed or dismissed from it.
  assert.ok(s.turn, "the stuck reply's id");
  assert.equal((await api("POST", `/api/runs/${id}/stop`, { turn: "m-older" })).status, 409);
  assert.equal((await api("POST", `/api/runs/${id}/resume`, { turn: "m-older" })).status, 409);
  assert.equal((await api("POST", "/api/inbox/stuck", { runId: id, action: "dismiss", turn: "m-older" })).status, 400);
  assert.equal((await api("GET", "/api/state")).jobs.running.includes(id), true, "still running, still listed");
  assert.ok(await listed(id)());
  assert.equal((await api("POST", `/api/runs/${id}/resume`, { note: "The checks passed.", turn: s.turn })).ok, true);
  assert.equal((await inbox()).length, 0, "off the list at once");
  await waitFor(idle(id), 15000, "the resumed turn to end");
  const prompts = (await messages(id)).filter((m) => m.role === "harness").map((m) => m.text);
  assert.match(prompts.pop(), /^\[harness\] Your last turn was stuck \(No output for \d+ min since Bash \(gh pr checks 1\) came back\), so Alex stopped it\. Pick up where you left off: check the worktree's git status and your report, then continue toward the definition of done\. The checks passed\.$/);
  const procs = fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").map(JSON.parse).filter((l) => l.argv && l.env.BRIDGE_TASK_ID === id);
  assert.equal(procs.length, 1, "Claude's interrupt ends only the turn: the same process takes the next");
  assert.deepEqual(events(id).filter((e) => e.name === "resumed").map((e) => e.text), ["Alex stopped the stuck turn and resumed it"]);
});

test("a quiet Devin turn reads Devin's own store; Stop ends it", async () => {
  const id = await task("devin frozen", "stub:wait=60", { agent: "devin", permissionMode: "bypassPermissions" });
  const session = await waitFor(async () => ((await api("GET", `/api/runs/${id}`)).run.agentSessions || {}).devin, 10000, "Devin's session id");
  const later = Math.floor(Date.now() / 1000) + 2;
  const db = path.join(HOME, ".local", "share", "devin", "cli", "sessions.db");
  fs.mkdirSync(path.dirname(db), { recursive: true });
  const { DatabaseSync } = require("node:sqlite");
  const conn = new DatabaseSync(db);
  conn.exec("create table sessions (id text primary key, last_activity_at integer not null)");
  conn.prepare("insert into sessions values (?, ?)").run(session, later);
  conn.close();
  const s = await waitFor(listed(id), 20000, "the Devin turn to show as stuck");
  assert.ok(Date.now() / 1000 >= later + 1.5, "not before Devin's own last word was 2 minutes old");
  assert.match(s.text, new RegExp(`^No output for \\d+ min since \\w+ \\(ls\\) came back; Devin's own session last moved at ${new Date(later * 1000).toTimeString().slice(0, 5)}$`));
  assert.equal(s.agent, "devin");
  assert.equal((await api("POST", `/api/runs/${id}/stop`, {})).ok, true);
  await waitFor(async () => !(await listed(id)()), 10000, "Stop to take it off the list");
});

test("a command whose process is idle shows as hung; Stop command ends just that command and the turn goes on", async () => {
  const id = await task("hung", "stub:child=60\nstub:report=ready-for-review");
  const s = await waitFor(async () => {
    const x = await listed(id)();
    return x && x.kind === "hung" && x;
  }, 20000, "the turn to show as hung");
  assert.match(s.text, /^Bash \(node -e .+\) has used no CPU for \d+ min$/);
  assert.equal((await api("POST", "/api/inbox/stuck", { runId: id, action: "stop-command", turn: "m-older" })).status, 400, "a card acts on its own turn");
  const r = await api("POST", "/api/inbox/stuck", { runId: id, action: "stop-command", turn: s.turn });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.stopped.length, 1);
  assert.equal(await listed(id)(), undefined, "off the list at once");
  await waitFor(idle(id), 15000, "the turn to carry on and end");
  const step = (await messages(id)).filter((m) => m.role === "assistant").pop().steps.find((x) => x.name === "Bash");
  assert.deepEqual([step.ok, step.result], [false, "Exit SIGTERM"], "the command failed; the turn wasn't stopped");
  assert.deepEqual(events(id).filter((e) => e.name === "command-stopped").map((e) => e.text), [`Alex stopped its hung command (pids ${r.stopped[0]})`]);
});

test("a process a turn left running is stopped once its agent has gone; one listening on a port stays", async () => {
  const id = await task("leaves two", "stub:leftover=60\nstub:leftover=60,listen\nstub:wait=3\nstub:report=ready-for-review");
  await waitFor(idle(id), 20000, "the turn to end");
  const ev = await waitFor(() => events(id).find((e) => e.name === "leftovers"), 15000, "the leftover stopped");
  assert.match(ev.text, /^stopped 1 process left running after the turn ended: node \(pids \d+\)$/);
  const gone = Number(/pids (\d+)/.exec(ev.text)[1]);
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  await waitFor(() => !alive(gone), 10000, "the leftover to exit");
  const listener = Number(fs.readFileSync(path.join(tmp, `listening-${id}`), "utf8"));
  assert.ok(listener && listener !== gone && alive(listener), "the listening one kept running");
  process.kill(listener, "SIGTERM");
});

test("a message waiting behind a polling turn doesn't make it stuck, and yours is never steered in; Dismiss leaves a stuck turn running", async () => {
  const id = await task("poller", "stub:poll=30");
  await waitFor(async () => (await messages(id)).some((m) => (m.steps || []).some((x) => x.name === "Bash")), 10000, "the poll to start");
  assert.equal((await api("POST", `/api/runs/${id}/followup`, { text: "Stop polling and report." })).queued, true);
  await new Promise((r) => setTimeout(r, 4000));
  assert.equal(await listed(id)(), undefined, "a turn still moving isn't stuck");
  assert.deepEqual((await api("GET", `/api/runs/${id}`)).queue.map((q) => q.text), ["Stop polling and report."], "still queued");
  // Its `sleep 590` calls get the harness's word once (server/nudge.js); yours stays queued.
  const steers = (await messages(id)).filter((m) => m.role === "assistant").pop().steps.filter((x) => x.kind === "steer").map((x) => x.text);
  assert.deepEqual(steers, [require("../server/nudge").sleepText(false)], "only the harness's sleep nudge, once");
  assert.deepEqual(events(id).filter((e) => e.name === "nudged").map((e) => e.text), ["waiting in sleep 590: told to end the turn instead"]);
  await api("POST", `/api/runs/${id}/stop`, {});
  await waitFor(idle(id), 10000, "the stop");

  const frozen = await task("frozen", "stub:hang=60");
  await waitFor(listed(frozen), 15000, "the frozen turn listed");
  assert.equal((await api("POST", "/api/inbox/stuck", { runId: frozen, action: "dismiss" })).ok, true);
  assert.equal(await listed(frozen)(), undefined);
  assert.equal((await api("GET", "/api/state")).jobs.running.includes(frozen), true, "still running");
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(await listed(frozen)(), undefined, "not back for this turn");
  assert.match((await api("POST", `/api/runs/${frozen}/resume`, {})).error, /already running/);
  await api("POST", `/api/runs/${frozen}/stop`, {});
  await waitFor(idle(frozen), 10000, "the stop");
});

test("relay on: the orchestrator gets the outcome, the tab shows it handled by relay, and its `bridge relaunch` resumes it", async () => {
  const project = (await api("GET", "/api/projects")).projects.find((p) => p.path === REPO);
  assert.equal((await api("POST", `/api/projects/${project.id}`, { relay: true })).project.relay, true);
  const id = await task("frozen under relay", "stub:hang=60");
  const s = await waitFor(listed(id), 15000, "the turn to show as stuck");
  assert.deepEqual([s.relay, (await api("GET", "/api/inbox")).counts.stuck], [true, 0], JSON.stringify(await inbox()));
  const orch = `orchestrator-${project.id}`;
  const told = await waitFor(async () => ((await api("GET", `/api/runs/${orch}`)).run || { messages: [] }).messages.find((m) => m.role === "relay" && m.text.includes(`OUTCOME stuck · task ${id}`)), 10000, "the orchestrator's outcome");
  assert.match(told.text, /status: working\nNo output for \d+ min since Bash \(gh pr checks 1\) came back$/);
  // A worker that isn't stuck can't be relaunched mid-turn.
  const busy = await task("busy", "stub:wait=30");
  await waitFor(async () => (await api("GET", "/api/state")).jobs.running.includes(busy), 10000, "the busy worker");
  const cli = (...args) => spawnSync(process.execPath, [path.join(ROOT, "bin", "bridge"), ...args], { env: { ...ENV, BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: orch }, encoding: "utf8" });
  assert.match(cli("relaunch", busy).stderr, /running; send a follow-up instead/);
  const r = cli("relaunch", id, "--note", "Carry on from the checks.");
  assert.equal(r.status, 0, r.stderr);
  await waitFor(idle(id), 15000, "the resumed turn to end");
  const last = (await messages(id)).filter((m) => m.role === "harness").pop().text;
  assert.match(last, /so the orchestrator stopped it\. Pick up where you left off: .*definition of done\. The orchestrator's note: Carry on from the checks\.$/, "its note said as its own, not Bridge's");
  const relayed = events(id).filter((e) => e.name === "relay").map((e) => e.text);
  assert.deepEqual(relayed, ["the orchestrator stopped a stuck turn and resumed it"]);
  await api("POST", `/api/runs/${busy}/stop`, {});
  await api("POST", `/api/projects/${project.id}`, { relay: false });
});

test("relay switched off: a stuck turn it had is yours again, and counts", async () => {
  const project = (await api("GET", "/api/projects")).projects.find((p) => p.path === REPO);
  await api("POST", `/api/projects/${project.id}`, { relay: true });
  const id = await task("frozen, relay then off", "stub:hang=60");
  assert.equal((await waitFor(listed(id), 15000, "the turn to show as stuck")).relay, true);
  await api("POST", `/api/projects/${project.id}`, { relay: false });
  const s = (await inbox()).find((x) => x.runId === id);
  assert.deepEqual([s.relay, (await api("GET", "/api/inbox")).counts.stuck], [false, 1]);
  await api("POST", `/api/runs/${id}/stop`, {});
  await waitFor(idle(id), 15000, "stopped");
});
