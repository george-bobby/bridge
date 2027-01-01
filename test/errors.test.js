/**
 * Settings › Health's sources, in-process on scratch data and a scratch home
 * (server/errors.js, server/health.js): the error log keeps no secret, groups
 * repeats and drops the oldest past its cap, and files one Inbox to-do per new
 * kind; crash reports are read and a new one is one to-do; each agent's week
 * is counted from Activity.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-errors-")));
const HOME = path.join(tmp, "home");
const LINEAR = "lin_api_Zq8rT2vK9mW4xN7pL3sD6fH1jB5cG0aE";
Object.assign(process.env, { BRIDGE_DATA_DIR: path.join(tmp, "data"), BRIDGE_ENV_FILE: path.join(tmp, "none.env"), BRIDGE_DEMO: "", HOME, LINEAR_API_KEY: LINEAR });

const errors = require("../server/errors");
const health = require("../server/health");
const tasks = require("../server/tasks");
const store = require("../server/store");
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const ROOT = path.join(__dirname, "..");
const REPORTS = path.join(HOME, "Library", "Logs", "DiagnosticReports");
const saved = () => (errors.flush(), fs.readFileSync(errors.FILE, "utf8"));
const healthTodos = (kind) => tasks.todos().filter((t) => !t.done && t.key.startsWith(`health:${kind}:`));
health.watch();

test("a failure is kept without a secret, a request's body or your home's path", () => {
  assert.equal(process.env.LINEAR_API_KEY, undefined, "env.js stripped it from the environment");
  const GH = "ghp_R4nd0mT0k3nV4lu3F0rT3st1ngOnly1234";
  const e = new Error(`Linear refused ${LINEAR}; gh sent ${GH}; token=s3cr3tvalu3 from https://alex:hunter22@git.example.com/x; as Bearer zYx9.wVu8-tsr7\nAuthorization: Basic QWxleDpodW50ZXIy`);
  e.stack = `Error: ${e.message}\n    at push (${HOME}/Development/app/push.js:12:3)\n    at handle (${ROOT}/server/index.js:40:5)`;
  const entry = errors.record({ kind: "route", source: "POST /api/runs/:id/push", error: e, taskId: "t-1" });
  let body;
  try {
    JSON.parse("hunter99 is my password");
  } catch (err) {
    body = err;
  }
  const parse = errors.record({ kind: "route", source: "POST /api/config", error: body });
  const text = saved();
  for (const secret of [LINEAR, GH, "s3cr3tvalu3", "hunter22", "zYx9.wVu8-tsr7", "QWxleDpodW50ZXIy", "hunter99"]) assert.ok(!text.includes(secret), `no ${secret}`);
  assert.equal(entry.message, "Linear refused [redacted]; gh sent [redacted]; token=[redacted] from https://[redacted]@git.example.com/x; as Bearer [redacted]\nAuthorization: [redacted]");
  assert.equal(parse.message, 'Unexpected token \'h\', "…"... is not valid JSON', "a body quoted back is dropped");
  assert.deepEqual(entry.stack, ["at push (~/Development/app/push.js:12:3)", "at handle (server/index.js:40:5)"], "your home as ~, Bridge's own files by their path in it");
  assert.equal(entry.taskId, "t-1");
});

test("a quoted secret goes whole, a message's lines never pass for frames, and only a real chat's id is kept", () => {
  assert.equal(errors.redact(`password="correct horse battery" then {"api_key": "a b\\"c d"} and secret='x y`), `password="[redacted]" then {"api_key": "[redacted]"} and secret='[redacted]'`);
  assert.equal(errors.redact(`password="first\nsecond" done`), `password="[redacted]" done`);
  assert.equal(errors.redact(`password="first\\\nsecond" done`), `password="[redacted]" done`);
  assert.equal(errors.redact(`token="open ended\nnext line`), `token="[redacted]"\nnext line`);
  const body = new Error('bad body: {"note": "fine\n    at hunter77 (leak.js:1:1)"}');
  const entry = errors.record({ kind: "route", source: "POST /api/multiline", error: body });
  assert.ok(entry.stack.length > 0 && !entry.stack.some((l) => l.includes("hunter77")), "only the stack's own frames");
  store.saveRun(store.blankRun("t-real"));
  assert.equal(errors.taskOf("/api/runs/t-real/queue"), "t-real");
  assert.equal(errors.taskOf("/api/runs/t-not-a-chat/queue"), "", "a chat that doesn't exist");
  assert.equal(errors.taskOf(`/api/runs/${LINEAR}/queue`), "", "a secret in the path");
});

test("an error no listener took yet is told once one registers, and a listener that threw gets it again", () => {
  let fail = true;
  const heard = [];
  const off = errors.onNew((e) => {
    if (fail) throw new Error("to-do write failed");
    heard.push(e.source);
  });
  const e = errors.record({ kind: "harness", source: "told later", message: "boom" });
  assert.equal(e.told, undefined, "a listener threw: not told");
  off();
  fail = false;
  const before = healthTodos("error").length;
  errors.onNew((x) => heard.push(x.source));
  assert.ok(heard.includes("told later") && e.told, "told when a listener registers");
  errors.record({ kind: "harness", source: "told later", message: "boom" });
  assert.equal(healthTodos("error").length, before, "the to-do it already had is the only one");
  assert.equal(heard.filter((s) => s === "told later").length, 1);
});

test("the same failure is one entry with a count; a new kind is one Inbox to-do", () => {
  const before = healthTodos("error").length;
  for (const n of [1, 2, 3]) errors.record({ kind: "harness", source: "pull requests", error: new Error(`gh failed on PR #${n}`) });
  const [e] = errors.list().filter((x) => x.source === "pull requests");
  assert.deepEqual([e.count, e.message, errors.list().filter((x) => x.source === "pull requests").length], [3, "gh failed on PR #3", 1], "numbers don't tell them apart");
  assert.equal(healthTodos("error").length, before + 1, "one to-do for the new kind, not one per time");
  assert.match(healthTodos("error").at(-1).text, /^Bridge's server hit a new error: gh failed on PR #1 \(pull requests\)\. Settings › Health has the details\.$/);
  errors.record({ kind: "harness", source: "stuck turns", error: new Error("stuck look failed") });
  assert.equal(healthTodos("error").length, before + 2, "another kind is another");
});

test("past its cap the log drops what was seen longest ago", () => {
  for (let i = 0; i < errors.MAX + 5; i++) errors.record({ kind: "route", source: `cap ${i}`, message: "cap" });
  const kept = JSON.parse(saved()).errors;
  assert.equal(kept.length, errors.MAX);
  assert.ok(kept.some((e) => e.source === `cap ${errors.MAX + 4}`), "the newest stays");
  assert.ok(!kept.some((e) => e.source === "POST /api/runs/:id/push"), "the oldest went");
});

test("a harness job that throws is logged, sync or async, and doesn't throw on", async () => {
  errors.guard("load", () => {
    throw new Error("load look broke");
  });
  errors.guard("pull requests", async () => {
    throw new Error("prs broke");
  });
  await new Promise((r) => setImmediate(r));
  const logged = errors.list().filter((e) => /broke$/.test(e.message)).map((e) => [e.kind, e.source, e.message]);
  assert.deepEqual(logged.sort(), [["harness", "load", "load look broke"], ["harness", "pull requests", "prs broke"]]);
});

/** A crash report as macOS writes one: a header line, then the report. */
function ips(name, at, { exception, frames, backtrace, asi }) {
  fs.mkdirSync(REPORTS, { recursive: true });
  const images = [{ name: "Bridge" }, { name: "SwiftUI" }, { name: "libswiftCore.dylib" }];
  const frame = ([i, symbol]) => ({ imageIndex: i, ...(symbol ? { symbol } : { imageOffset: 4096 }) });
  const body = { exception, faultingThread: 1, threads: [{ frames: [] }, { triggered: true, frames: frames.map(frame) }], usedImages: images, ...(asi ? { asi } : {}), ...(backtrace ? { lastExceptionBacktrace: backtrace.map(frame) } : {}) };
  fs.writeFileSync(path.join(REPORTS, name), `${JSON.stringify({ app_name: "Bridge", app_version: "2.2.0", timestamp: at })}\n${JSON.stringify(body)}`);
}

test("the app's crash reports: newest first, the crashed thread's top frames, one Inbox to-do per new report", () => {
  ips("Bridge-2026-12-20-101500.ips", "2026-12-20 10:15:00.00 +0000", { exception: { type: "EXC_BAD_ACCESS", signal: "SIGSEGV" }, frames: [[1, "ViewGraph.update()"], [0, "ChatView.body.getter"], [0]] });
  ips("Keynote-2026-12-21-090000.ips", "2026-12-21 09:00:00.00 +0000", { exception: { type: "EXC_CRASH" }, frames: [] });
  ips("BridgeDebug-2026-12-21-090000.ips", "2026-12-21 09:00:00.00 +0000", { exception: { type: "EXC_CRASH" }, frames: [] });
  assert.equal(health.crashDir(), REPORTS);
  health.scanCrashes();
  assert.equal(healthTodos("crash").length, 0, "reports from before Bridge looked aren't news");

  ips("Bridge-2026-12-22-120000.ips", "2026-12-22 12:00:00.00 +0530", { exception: { type: "EXC_BREAKPOINT", signal: "SIGTRAP" }, asi: { "libswiftCore.dylib": ["Fatal error: Index out of range"] }, frames: [[2, "abort"]], backtrace: [[2, "_assertionFailure"], [0, "Transcript.rows(for:)"]] });
  fs.writeFileSync(path.join(REPORTS, "BridgeServer-2026-12-23-080000.crash"), "Process:               BridgeServer [4242]\nVersion:               2.2.0\nDate/Time:             2026-12-23 08:00:00 +0000\nException Type:        EXC_BAD_ACCESS (SIGSEGV)\n\nThread 0 Crashed:\n0   libsystem_kernel.dylib        0x00000001 __pthread_kill + 8\n1   BridgeServer                  0x00000002 main + 120\n");
  health.scanCrashes();
  const { list } = health.crashes();
  assert.deepEqual(list.map((c) => c.file), ["BridgeServer-2026-12-23-080000.crash", "Bridge-2026-12-22-120000.ips", "Bridge-2026-12-20-101500.ips"], "Bridge's own, newest first");
  const [server, abort, segv] = list;
  assert.deepEqual([server.app, server.type, server.frames], ["BridgeServer", "EXC_BAD_ACCESS (SIGSEGV)", ["libsystem_kernel.dylib  __pthread_kill", "BridgeServer  main"]]);
  assert.deepEqual([abort.type, abort.reason, abort.frames, abort.at], ["EXC_BREAKPOINT · SIGTRAP", "Fatal error: Index out of range", ["libswiftCore.dylib  _assertionFailure", "Bridge  Transcript.rows(for:)"], Date.UTC(2026, 11, 22, 6, 30) / 1000], "an exception's own backtrace");
  assert.deepEqual([segv.type, segv.frames], ["EXC_BAD_ACCESS · SIGSEGV", ["SwiftUI  ViewGraph.update()", "Bridge  ChatView.body.getter", "Bridge  +4096"]]);
  assert.deepEqual(healthTodos("crash").map((t) => t.text).sort(), ["Bridge crashed at " + new Date(abort.at * 1000).toTimeString().slice(0, 5) + " (EXC_BREAKPOINT · SIGTRAP). Settings › Health has its report.", "BridgeServer crashed at " + new Date(server.at * 1000).toTimeString().slice(0, 5) + " (EXC_BAD_ACCESS (SIGSEGV)). Settings › Health has its report."].sort());
  health.scanCrashes();
  assert.equal(healthTodos("crash").length, 2, "each report once");
  assert.ok(!JSON.stringify(health.view()).includes(HOME), "no path to your home in the answer");

  // More new reports than the page shows: each still gets its to-do.
  for (let i = 0; i < 22; i++) ips(`Bridge-2026-12-24-1000${String(i).padStart(2, "0")}.ips`, `2026-12-24 10:00:${String(i).padStart(2, "0")}.00 +0000`, { exception: { type: "EXC_CRASH" }, frames: [] });
  health.scanCrashes();
  assert.equal(healthTodos("crash").length, 24);
  assert.equal(health.crashes().list.length, 20, "the page shows the newest 20");

  // A to-do that couldn't be saved is filed on the next look.
  ips("Bridge-2026-12-25-080000.ips", "2026-12-25 08:00:00.00 +0000", { exception: { type: "EXC_CRASH" }, frames: [] });
  const addTodo = tasks.addTodo;
  tasks.addTodo = () => {
    throw new Error("disk full");
  };
  assert.throws(() => health.scanCrashes(), /disk full/);
  tasks.addTodo = addTodo;
  health.scanCrashes();
  assert.equal(healthTodos("crash").length, 25);
});

test("each agent's week: failed turns, stuck turns, usage-limit stops, Bridge's retries and failovers", () => {
  const t = Math.floor(Date.now() / 1000);
  const ev = (name, agent, extra = {}) => tasks.appendEvent({ taskId: "t-week", name, text: name, ...(agent ? { agent } : {}), ...extra });
  ev("agent-error", "claude", { status: "retrying" });
  ev("retried", "claude", { auto: true });
  ev("agent-error", "claude", { turn: false, text: "Claude still fails after 30 checks" });
  ev("retried", "codex", { text: "you retried it" });
  ev("agent-error", "codex");
  ev("relaunched", "codex", { auto: true });
  ev("usage-limit", "claude");
  ev("failover", "claude", { to: "cursor" });
  ev("failover", "devin", { to: "claude" });
  ev("stuck", "cursor");
  ev("stuck", "devin");
  ev("nudged", "devin");
  ev("agent-error", "");
  const week = Object.fromEntries(health.agents(t).map((r) => [r.agent, [r.errors, r.stuck, r.limits, r.retries, r.failovers]]));
  assert.deepEqual(week, { claude: [1, 0, 1, 1, 1], codex: [1, 0, 0, 1, 0], cursor: [0, 1, 0, 0, 0], devin: [0, 1, 0, 0, 1] });
  assert.deepEqual(health.agents(t + 8 * 86400).map((r) => r.errors + r.stuck + r.limits + r.retries + r.failovers), [0, 0, 0, 0], "a week on, none of it counts");
});
