/**
 * Schedules (server/schedules.js): the repeats and the missed-run rule on a
 * fake clock, in a time zone with daylight saving; then against a real
 * server and the stub agent: follow-ups and new tasks at their time, a run
 * skipped while its last one goes, pause, edit, delete, and restarts that
 * neither repeat a run nor lose one. Nothing here touches the real data/.
 */

process.env.TZ = "America/New_York";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, execFileSync } = require("child_process");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-schedules-")));
process.env.BRIDGE_DATA_DIR = path.join(tmp, "unit");
process.env.BRIDGE_ENV_FILE = path.join(tmp, "none.env");
const { parseCron, next, plan } = require("../server/schedules");

const MIN = 60_000;
const HOUR = 60 * MIN;
const at = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();
const show = (t) => (t == null ? null : new Date(t).toString().slice(0, 21));

/* ------------------------------------------------------------- fake clock */

test("cron lines: fields, names, steps, lists, shortcuts, and errors that say what's wrong", () => {
  const c = parseCron("*/15 9-17 * jan,jul mon-fri");
  assert.deepEqual([...c.minute], [0, 15, 30, 45]);
  assert.deepEqual([...c.hour], [9, 10, 11, 12, 13, 14, 15, 16, 17]);
  assert.deepEqual([...c.month], [1, 7]);
  assert.deepEqual([...c.dow], [1, 2, 3, 4, 5]);
  assert.deepEqual([...parseCron("5/20 * * * 7").minute], [5, 25, 45], "a start with a step runs to the end");
  assert.deepEqual([...parseCron("0 0 * * 7").dow], [0], "7 is Sunday too");
  assert.deepEqual([...parseCron("@daily").hour], [0]);
  for (const [bad, why] of [["61 * * * *", /isn't a valid minute/], ["* * * *", /five fields/], ["0 9 * * funday", /isn't a valid day of the week/], ["0 17-9 * * *", /backwards/], ["*/0 * * * *", /step/]]) {
    assert.throws(() => parseCron(bad), why, bad);
  }
});

test("each repeat's next run, in local time", () => {
  const daily = { kind: "daily", time: "09:00" };
  assert.equal(show(next(daily, at(2026, 12, 24, 8, 59))), "Thu Dec 24 2026 09:00");
  assert.equal(show(next(daily, at(2026, 12, 24, 9, 0))), "Fri Dec 25 2026 09:00", "strictly after");
  assert.equal(show(next({ kind: "weekdays", time: "09:00" }, at(2026, 12, 25, 10))), "Mon Dec 28 2026 09:00");
  assert.equal(show(next({ kind: "weekly", days: [1, 3], time: "10:30" }, at(2026, 12, 28, 11))), "Wed Dec 30 2026 10:30");
  assert.equal(show(next({ kind: "hours", every: 3, time: "09:00", from: at(2026, 12, 24, 9) }, at(2026, 12, 24, 23, 30))), "Fri Dec 25 2026 00:00", "every N hours carries on past midnight");
  assert.equal(show(next({ kind: "hours", every: 2, time: "09:00", from: at(2026, 12, 24, 9) }, at(2026, 12, 24, 7))), "Thu Dec 24 2026 09:00");
  assert.equal(next({ kind: "once", at: at(2026, 12, 24, 15) }, at(2026, 12, 24, 15)), null, "a one-off that ran is done");
  // Both day fields restricted: either matching will do (cron's rule).
  assert.equal(show(next({ kind: "cron", cron: "0 9 1 * mon" }, at(2027, 1, 1, 10))), "Mon Jan 04 2027 09:00");
  assert.equal(show(next({ kind: "cron", cron: "0 9 1 * *" }, at(2027, 1, 1, 10))), "Mon Feb 01 2027 09:00");
  assert.equal(next({ kind: "cron", cron: "0 0 30 2 *" }, at(2026, 12, 24)), null, "February 30th never comes");
});

test("daylight saving: a skipped time waits a day, a repeated one runs once, every N hours keeps its hours", () => {
  // 2026-03-08 02:00 jumps to 03:00; 2026-11-01 02:00 falls back to 01:00.
  assert.equal(show(next({ kind: "cron", cron: "30 2 * * *" }, at(2026, 3, 7, 3))), "Mon Mar 09 2026 02:30");
  const first = next({ kind: "daily", time: "01:30" }, at(2026, 11, 1, 0));
  assert.equal(new Date(first).getTimezoneOffset(), 240, "the first 1:30, in daylight time");
  assert.equal(show(next({ kind: "daily", time: "01:30" }, first)), "Mon Nov 02 2026 01:30", "not again an hour later");
  let t = at(2026, 11, 1, 0, 50);
  const halves = [];
  for (let i = 0; i < 4; i++) halves.push(show((t = next({ kind: "cron", cron: "*/30 * * * *" }, t))).slice(-5));
  assert.deepEqual(halves, ["01:00", "01:30", "02:00", "02:30"], "the repeated hour once");
  const every2 = { kind: "hours", every: 2, time: "09:00", from: at(2026, 3, 7, 9) };
  assert.deepEqual([at(2026, 3, 8, 0, 30), at(2026, 3, 8, 3, 30)].map((a) => show(next(every2, a)).slice(-5)), ["01:00", "05:00"], "odd hours either side of the jump");
});

test("missed runs: the latest runs if it's fresh (under 12 hours, nearer its time than the next), never more than one", () => {
  const daily = (nextAt) => ({ when: { kind: "daily", time: "09:00" }, nextAt });
  const nine = at(2026, 12, 24, 9);
  assert.equal(plan(daily(nine), nine - 1), null, "not due yet");
  assert.deepEqual(plan(daily(nine), nine + 300), { run: nine, missed: 0, missedAt: null, nextAt: at(2026, 12, 25, 9) }, "on time");
  assert.equal(plan(daily(nine), nine + 40 * MIN).run, nine, "the lid opened at 9:40");
  const late = plan(daily(nine), at(2026, 12, 24, 21, 30));
  assert.deepEqual([late.run, late.missed, late.missedAt, show(late.nextAt)], [null, 1, nine, "Fri Dec 25 2026 09:00"], "12.5 hours late: skipped");
  // A week asleep: one line for the six missed, the seventh runs.
  const week = plan(daily(at(2026, 12, 18, 9)), nine + 20 * MIN);
  assert.deepEqual([week.run, week.missed, week.missedAt], [nine, 6, at(2026, 12, 23, 9)]);
  const friday = plan({ when: { kind: "weekdays", time: "09:00" }, nextAt: at(2026, 12, 25, 9) }, at(2026, 12, 26, 10));
  assert.equal(friday.run, null, "Friday's 9:00 never runs on Saturday");
  const every2 = { when: { kind: "hours", every: 2, time: "09:00", from: nine }, nextAt: nine };
  assert.equal(show(plan(every2, at(2026, 12, 24, 17, 40)).run), "Thu Dec 24 2026 17:00", "nearer 17:00 than 19:00");
  assert.equal(plan(every2, at(2026, 12, 24, 18, 10)).run, null, "past halfway to 19:00: wait for it");
  const once = { when: { kind: "once", at: nine }, nextAt: nine };
  assert.deepEqual([plan(once, nine + 3 * HOUR).run, plan(once, nine + 3 * HOUR).nextAt], [nine, null], "a one-off 3 hours late runs, then it's done");
  assert.equal(plan(once, nine + 13 * HOUR).run, null, "13 hours late: missed");
  assert.equal(plan({ ...daily(nine), paused: true }, nine + 1), null, "paused");
});

/* --------------------------------------------------------------- a server */

const STUB = path.join(__dirname, "stub.js");
const DATA = path.join(tmp, "data");
const REPO = path.join(tmp, "repo");
const PORT = 31200 + Math.floor(Math.random() * 400);
const URL_ = `http://127.0.0.1:${PORT}`;
const ENV = {
  ...process.env,
  BRIDGE_DATA_DIR: DATA,
  CLAUDE_BIN: STUB,
  BRIDGE_PORT: String(PORT),
  BRIDGE_ENV_FILE: path.join(tmp, "test.env"),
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
};

let server = null;
let exited = null;
function startServer() {
  server = spawn(process.execPath, [path.join(__dirname, "..", "server")], { env: ENV, stdio: ["ignore", "pipe", "pipe"] });
  server.stderr.on("data", (d) => process.env.BRIDGE_TEST_VERBOSE && process.stderr.write(d));
  exited = new Promise((r) => server.on("exit", r));
  return waitFor(async () => fetch(`${URL_}/api/state`).then((r) => r.ok).catch(() => false), 10000, "server up");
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const git = (args, cwd = REPO) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const running = async (id) => (await api("GET", "/api/state")).jobs.running.includes(id);
const idle = (id) => waitFor(async () => !(await running(id)), 20000, `${id} idle`);
const schedule = async (id) => (await api("GET", "/api/schedules")).schedules.find((s) => s.id === id);
/** The chat's messages a schedule sent. */
const sent = async (chat, id) => (await api("GET", `/api/runs/${chat}`)).run.messages.filter((m) => m.schedule === id);
const create = async (body) => {
  const r = await api("POST", "/api/schedules", body);
  assert.equal(r.ok, true, r.error);
  return r.schedule;
};

let chat = "";
let project = "";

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
  project = (await api("POST", "/api/projects", { path: REPO })).project.id;
  // A chat you come back to: every turn of it takes three seconds.
  const t = await api("POST", "/api/tasks", { repo: REPO, title: "daily chat", brief: "stub:wait=3\nstub:noreport" });
  chat = t.taskId;
  await waitFor(() => running(chat), 5000, "first turn");
  await idle(chat);
});
test.after(async () => {
  await stopServer();
  if (!process.env.BRIDGE_TEST_KEEP) fs.rmSync(tmp, { recursive: true, force: true });
});

test("a one-off follows up its chat once, at its time, as the schedule's message", async () => {
  const s = await create({ name: "Ping", prompt: "scheduled ping", target: { kind: "chat", runId: chat }, when: { kind: "once", at: Date.now() + 1500 } });
  assert.ok(s.nextAt > Date.now());
  const msgs = await waitFor(async () => (await sent(chat, s.id)).length && sent(chat, s.id), 6000, "the scheduled message");
  assert.deepEqual(msgs.map((m) => [m.role, m.text]), [["user", "scheduled ping"]]);
  const after = await waitFor(async () => ((await schedule(s.id)).last ? schedule(s.id) : null), 3000, "its run logged");
  assert.deepEqual([after.last.result, after.nextAt], ["started", null]);
  await idle(chat);
  assert.equal((await sent(chat, s.id)).length, 1);
});

test("a run still going is skipped, not stacked: Run now answers 409 and the timer logs a skip", async () => {
  const s = await create({ prompt: "slow one", target: { kind: "chat", runId: chat }, when: { kind: "daily", time: "09:00" } });
  assert.equal(s.name, "slow one", "named from its prompt");
  const r = await api("POST", `/api/schedules/${s.id}/run`);
  assert.deepEqual([r.ok, r.run.result], [true, "started"]);
  assert.equal((await api("POST", `/api/schedules/${s.id}/run`)).status, 409);
  // Due again in a second, while the three-second turn still runs.
  await api("POST", `/api/schedules/${s.id}`, { when: { kind: "once", at: Date.now() + 1000 } });
  const skipped = await waitFor(async () => {
    const x = await schedule(s.id);
    return x.last && x.last.result === "skipped" && x;
  }, 5000, "the skip");
  assert.match(skipped.last.note, /still going/);
  await idle(chat);
  assert.equal((await sent(chat, s.id)).length, 1, "one message, not two");
});

test("pause stops a run; a resume counts from now and a passed one-off asks for a new time", async () => {
  const s = await create({ prompt: "paused ping", target: { kind: "chat", runId: chat }, when: { kind: "once", at: Date.now() + 1500 } });
  const p = await api("POST", `/api/schedules/${s.id}`, { paused: true });
  assert.deepEqual([p.schedule.paused, p.schedule.nextAt], [true, null]);
  await sleep(2500);
  assert.equal((await sent(chat, s.id)).length, 0);
  const back = await api("POST", `/api/schedules/${s.id}`, { paused: false });
  assert.equal(back.status, 400);
  assert.match(back.error, /passed/);
  const d = await create({ prompt: "daily", target: { kind: "chat", runId: chat }, when: { kind: "weekdays", time: "07:15" }, paused: true });
  assert.equal(d.nextAt, null);
  const resumed = (await api("POST", `/api/schedules/${d.id}`, { paused: false })).schedule;
  assert.equal(show(resumed.nextAt).slice(-5), "07:15");
  // A rename leaves its time alone.
  assert.equal((await api("POST", `/api/schedules/${d.id}`, { name: "Morning", when: { kind: "weekdays", time: "07:15" } })).schedule.nextAt, resumed.nextAt);
});

test("a task schedule starts a new worker in its project, on its agent", async () => {
  const s = await create({ name: "Audit", prompt: "stub:wait=3\nstub:noreport", target: { kind: "task", project, agent: "claude", model: "haiku" }, when: { kind: "once", at: Date.now() + 1000 } });
  const done = await waitFor(async () => {
    const x = await schedule(s.id);
    return x.last && x;
  }, 6000, "the new task");
  assert.equal(done.last.result, "started");
  const id = done.last.runId;
  const task = await api("GET", `/api/tasks/${id}`);
  assert.equal(task.meta.schedule, s.id);
  assert.match(task.meta.title, /^Audit · /);
  const run = (await api("GET", `/api/runs/${id}`)).run;
  assert.deepEqual([run.opts.agent, run.opts.model, run.messages[0].schedule], ["claude", "haiku", s.id]);
  assert.equal((await api("POST", `/api/schedules/${s.id}/run`)).status, 409, "its worker still runs");
  await idle(id);
});

test("a restart neither repeats a run nor loses one, and a run missed too long ago is only logged", async () => {
  await idle(chat);
  // Daily at the time it was 13 hours ago: its next run is 11 hours away.
  const then = new Date(Date.now() - 13 * HOUR);
  const time = `${String(then.getHours()).padStart(2, "0")}:${String(then.getMinutes()).padStart(2, "0")}`;
  const daily = await create({ prompt: "every day", target: { kind: "chat", runId: chat }, when: { kind: "daily", time } });
  const s = await create({ prompt: "across a restart", target: { kind: "chat", runId: chat }, when: { kind: "once", at: Date.now() + 2000 } });
  await stopServer();
  await sleep(3000);
  // Came due while the server was down: the next one runs it at boot.
  await startServer();
  await waitFor(async () => (await sent(chat, s.id)).length, 5000, "the missed run");
  assert.equal((await schedule(daily.id)).nextAt, daily.nextAt, "the daily run kept its time");
  await idle(chat);
  await stopServer();
  // As if the server had been down since its run 13 hours ago: too late to run.
  const file = path.join(DATA, "schedules.json");
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  saved.schedules.find((x) => x.id === daily.id).nextAt = daily.nextAt - 24 * HOUR;
  fs.writeFileSync(file, JSON.stringify(saved));
  await startServer();
  const missed = await schedule(daily.id);
  assert.deepEqual([missed.last.result, missed.nextAt], ["missed", daily.nextAt]);
  await sleep(500);
  assert.deepEqual([(await sent(chat, s.id)).length, (await sent(chat, daily.id)).length], [1, 0]);
});

test("bad repeats and targets are refused with the reason; preview lists the next runs; delete", async () => {
  const bad = async (body, why) => {
    const r = await api("POST", "/api/schedules", { prompt: "x", target: { kind: "chat", runId: chat }, ...body });
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match(r.error, why);
  };
  await bad({ when: { kind: "cron", cron: "0 25 * * *" } }, /isn't a valid hour/);
  await bad({ when: { kind: "once", at: Date.now() - 1000 } }, /passed/);
  await bad({ when: { kind: "weekly", days: [], time: "09:00" } }, /at least one day/);
  await bad({ when: { kind: "daily", time: "9am" } }, /HH:MM/);
  await bad({ target: { kind: "chat", runId: "nope" }, when: { kind: "daily", time: "09:00" } }, /no such chat/);
  await bad({ target: { kind: "task", project: "nope" }, when: { kind: "daily", time: "09:00" } }, /no such project/);
  const p = await api("POST", "/api/schedules/preview", { when: { kind: "weekdays", time: "09:00" } });
  assert.equal(p.next.length, 3);
  assert.ok(p.next[0] < p.next[1] && p.next[1] < p.next[2] && p.next.every((t) => [1, 2, 3, 4, 5].includes(new Date(t).getDay())));
  assert.equal((await api("POST", "/api/schedules/preview", { when: { kind: "cron", cron: "nope" } })).status, 400);
  const long = await create({ prompt: "Summarize what changed in this repo since yesterday in three bullets please", target: { kind: "chat", runId: chat }, when: { kind: "daily", time: "09:00" } });
  assert.equal(long.name, "Summarize what changed in this repo since yesterday in three…", "named from the prompt, cut at a word");
  await api("DELETE", `/api/schedules/${long.id}`);
  const s = await create({ prompt: "doomed", target: { kind: "chat", runId: chat }, when: { kind: "daily", time: "09:00" } });
  assert.equal((await api("DELETE", `/api/schedules/${s.id}`)).deleted, true);
  assert.equal(await schedule(s.id), undefined);
  assert.equal((await api("POST", `/api/schedules/${s.id}`, { name: "x" })).status, 404);
});

test("a chat that's archived pauses its schedule with the reason", async () => {
  await idle(chat);
  const s = await create({ prompt: "after archive", target: { kind: "chat", runId: chat }, when: { kind: "daily", time: "09:00" } });
  assert.equal((await api("POST", `/api/runs/${chat}/archive`, { archived: true })).ok, true);
  const r = await api("POST", `/api/schedules/${s.id}/run`);
  assert.deepEqual([r.run.result, r.schedule.paused, r.schedule.nextAt], ["failed", true, null]);
  assert.match(r.run.note, /archived/);
  assert.equal((await sent(chat, s.id)).length, 0);
});
