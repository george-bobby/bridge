/**
 * What a session started and where each one stands (`bridge started`): its
 * subagents and background commands (the `tasks` on its replies, every agent's
 * alike, server/stream.js) and the workers it spawned (task meta `spawnedBy`).
 * `unchecked` is what the harness asks a worker to check before its ready
 * report stands (harness.onJobEnd): the tasks of a turn whose last run failed
 * or was cut off by its session ending (`cut`), never one stopped on purpose.
 */

const store = require("./store");
const tasks = require("./tasks");
const roster = require("./roster");
const { oneLine } = require("./text");

const MAX = 30;

const what = (t) => oneLine(t.command || t.description || t.subagentType || t.id, 120);
const bad = (t) => t.status === "failed" || !!t.cut;
const stateOf = (t) => (t.cut ? "cut off (its session ended)" : t.status || "?");

/** Every task on a chat's replies started from `since` (ms) on: newest last. */
function of(run, since = 0) {
  return (run.messages || [])
    .filter((m) => m.role === "assistant")
    .flatMap((m) => (Array.isArray(m.tasks) ? m.tasks : []))
    .filter((t) => (t.startedAt || 0) >= since)
    .sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
}

/** The tasks since `since` whose latest run of the same command ended failed or cut off. */
function unchecked(run, since = 0) {
  const latest = new Map();
  for (const t of of(run, since)) if (t.status !== "running") latest.set(what(t), t);
  return [...latest.values()].filter(bad);
}

/** One task as a line: the harness's check turn and `bridge started`. */
function line(t) {
  const out = t.outputFile ? ` · output ${t.outputFile}` : "";
  const summary = t.summary ? ` (${oneLine(t.summary, 200)})` : "";
  return `- ${t.type || "task"} \`${what(t)}\`: ${stateOf(t)}${summary}${out}`;
}

/** What chat `runId` started: its tasks (running first, then newest) and the workers it spawned. */
function list(runId, { isRunning = () => false } = {}) {
  const run = store.loadRun(runId);
  const all = run ? of(run) : [];
  const sorted = [...all].reverse().sort((a, b) => (b.status === "running") - (a.status === "running"));
  const workers = roster
    .list({ all: true, self: runId, isRunning })
    .map((s) => ({ s, meta: tasks.readMeta(s.id) || {} }))
    .filter(({ meta }) => meta.spawnedBy === runId)
    .map(({ s, meta }) => ({ id: s.id, title: s.title, status: s.status, live: s.live, reportStatus: s.reportStatus, pr: s.pr, failedTasks: (meta.failedTasks || []).length }));
  return {
    total: all.length,
    tasks: sorted.slice(0, MAX).map((t) => ({ id: t.id, type: t.type || "", what: what(t), status: t.status || "", cut: !!t.cut, startedAt: t.startedAt || 0, endedAt: t.endedAt || 0, summary: oneLine(t.summary || "", 200), outputFile: t.outputFile || "" })),
    workers,
  };
}

/** `list` as `bridge started` prints it. */
function markdown({ total, tasks: ts, workers }) {
  const out = [`## Tasks started in this chat (${total}${total > ts.length ? `, the latest ${ts.length}` : ""})`];
  if (!ts.length) out.push("(none)");
  for (const t of ts) out.push(line({ ...t, command: t.what }));
  if (workers.length) {
    out.push("", `## Workers it spawned (${workers.length})`);
    for (const w of workers) {
      const facts = [w.status, w.live && "LIVE", w.reportStatus ? `report ${w.reportStatus}` : "no report", w.pr && `PR ${w.pr}`, w.failedTasks && `${w.failedTasks} task(s) it started failed or were cut off`].filter(Boolean).join(", ");
      out.push(`- \`${w.id}\` **${w.title}** (${facts})`);
    }
  }
  return out.join("\n");
}

module.exports = { list, unchecked, line, markdown };
