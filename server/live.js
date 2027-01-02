/**
 * What runs right now: the job per chat (`running`), the messages queued
 * behind it (`pending`), the lifecycle events the harness listens to, and the
 * readers over them. Shared by server/jobs.js (starting and queueing turns)
 * and server/stream.js (folding a turn's output); held in memory only.
 */

const { EventEmitter } = require("events");

const bus = require("./bus");
const asks = require("./asks");

/**
 * Job lifecycle, for server/harness.js: `start` and `end` per job. The watcher is
 * what turns "a job ended" into a harness outcome (report, idle-without-report,
 * usage-limit, ...), so it listens here rather than being called from wire().
 */
const events = new EventEmitter();

/** Follow-ups that arrived while a job was mid-turn, delivered when it ends.
 *  The harness's equivalent of "wait until the worker is idle, then type". */
const pending = new Map(); // runId -> [{ id, text, label, role, at }]

// One in-flight job per chat. A second send while the first is streaming would
// resume the same session id concurrently, which is a good way to corrupt it.
const running = new Map(); // runId -> { child, msgId, kind, startedAt, lastEventAt, openTool, asks, ... }

const isRunning = (runId) => running.has(runId);

// Chats a retry is putting back files in: no turn starts there until it's done.
const reserved = new Set();
// Chats whose failed turn waits for its agent to answer again (harness.agentFailed):
// what's queued meanwhile goes after that turn has run again. A start of
// your own (a retry, a relaunch, an interrupt) goes at once and ends the wait.
const retrying = new Set();

const awaitAgent = (runId, on) => (on ? retrying.add(runId) : retrying.delete(runId));
/** Hold `runId` for a rewind; returns the release. */
function reserve(runId) {
  if (running.has(runId) || reserved.has(runId)) throw new Error("this chat is busy: stop its turn first");
  reserved.add(runId);
  return () => reserved.delete(runId);
}
const runningIds = () => [...running.keys()];
/** Seed the app's message/done stream on reconnect. A process can outlive its reply. */
const activeTurns = () => Object.fromEntries([...running].filter(([, j]) => j.replyRunning?.()).map(([id, j]) => [id, { id: j.msgId, agent: j.agent || "claude" }]));
/** Each running job's agent pid -> its run id: server/caller.js traces a request to the session it came from. */
const sessionPids = () => new Map([...running].filter(([, j]) => j.child && j.child.pid).map(([id, j]) => [j.child.pid, id]));
/** What a live job was last seen doing, for `bridge status`. */
function activity(runId) {
  const j = running.get(runId);
  if (!j) return null;
  return {
    lastEventAt: j.lastEventAt,
    tool: j.openTool || "",
    awaiting: !!(j.asks && j.asks.size),
  };
}
/** Every turn running now, as the stuck and load watches read it
 *  (server/stuck.js, server/load.js): its agent's pid and start, last event, open tool
 *  calls (since when) and last one, whether it waits on you or only on its
 *  background work, and what's queued behind it. */
const turns = () =>
  [...running].map(([runId, j]) => ({
    runId,
    msgId: j.msgId,
    role: j.role,
    agent: j.agent || "claude",
    session: j.session || "",
    pid: (j.child && j.child.pid) || 0,
    startedAt: j.startedAt || 0,
    lastEventAt: j.lastEventAt,
    calls: j.calls ? j.calls.size : 0,
    toolAt: j.calls && j.calls.size ? j.toolAt || 0 : 0,
    tool: j.openTool || "",
    input: j.openInput || "",
    last: j.lastTool ? j.lastTool() : null,
    awaiting: !!(j.asks && j.asks.size),
    idle: !!(j.idle && j.idle()),
    stopping: !!(j.stopped || j.interrupting),
    queued: (pending.get(runId) || []).map(({ id, at }) => ({ id, at })),
  }));
/** Chats with a session sitting blocked on a question. Drives the top-bar
 *  indicator without the app having to scan every run summary. */
const isAwaiting = (runId) => !!(running.has(runId) && running.get(runId).asks && running.get(runId).asks.size);
const awaitingIds = () => runningIds().filter(isAwaiting);
require("./status").use({ isRunning, isAwaiting });
/** A turn started: the app's live chats, and their statuses (server/status.js) with them. */
function announceStart() {
  bus.broadcast("jobs", { running: runningIds(), awaiting: awaitingIds() });
  bus.runsChanged();
}
/** Sessions only waiting on their background work or a /loop (wire's idle): no turn runs. */
const waitingIds = () => [...running.entries()].filter(([, j]) => j.idle && j.idle()).map(([id]) => id);

/** Tools whose ask is a question or a plan, not an allow/deny on a tool call. */
const NOT_PERMISSION = new Set(["AskUserQuestion", "ExitPlanMode"]);

/**
 * Every allow/deny prompt a live session is blocked on, oldest first: the
 * Inbox's Approval items. `always` is offered only when the agent sent
 * permission suggestions (Claude Code's own prompts); Codex's and Devin's
 * come without any, so they are allowed once at a time. `routine`: the
 * Inbox's Approve All may allow it (relay.routine).
 */
function pendingPermissions() {
  return liveAsks()
    .filter((p) => !NOT_PERMISSION.has(p.tool))
    .map(({ questions, plan, ...p }) => p);
}

/** Every prompt a live session is blocked on, its questions and plans too, oldest first (the browser Inbox, server/mobile.js). */
function liveAsks() {
  const out = [];
  for (const [runId, j] of running) {
    for (const [askId, e] of j.asks || []) {
      if (!e.ask || e.auto) continue;
      const a = e.ask;
      out.push({ runId, askId, tool: a.tool, display: a.display, detail: a.detail, description: a.description, reason: a.reason, blockedPath: a.blockedPath, command: commandOf(e.input), summary: askSummary(a), askedAt: a.askedAt, always: a.suggestions.length > 0, routine: !!e.routine, questions: a.questions, plan: a.plan, ...(a.message ? { message: a.message } : {}) });
    }
  }
  return out.sort((x, y) => x.askedAt - y.askedAt);
}

/** The exact thing being allowed: a command, a path, or the raw input. */
function commandOf(input) {
  const i = input || {};
  const v = i.command || i.file_path || i.path || i.url || i.pattern;
  return String(v || JSON.stringify(i)).slice(0, 4000);
}

/** The Inbox lists live prompts; harness is required late (it requires this module). */
const inboxChanged = () => setImmediate(() => bus.broadcast("inbox", require("./harness").inbox()));

const pendingCount = (runId) => (pending.get(runId) || []).filter((m) => !m.quiet).length;

/**
 * One line naming what the session wants, for the notification and the sidebar.
 *
 * The tool name alone ("Bash") is useless at a glance; the tool name and its
 * first argument ("Bash: git push --force") is the whole decision. Paths are
 * cut to the last two segments because the interesting part of
 * `/Users/you/Development/repo/src/api/export.js` is `api/export.js`, and the
 * rest is the same for everything the run touches.
 */
function askSummary(ask) {
  if (ask.tool === "AskUserQuestion") {
    const q = (ask.questions || [])[0];
    return q ? asks.oneLine(q.question, 120) : "a question for you";
  }
  if (ask.tool === "ExitPlanMode") return "approve the plan?";
  let detail = String(ask.detail || ask.description || "");
  if (detail.startsWith("/")) detail = `…/${detail.split("/").slice(-2).join("/")}`;
  if (detail.length > 70) detail = `${detail.slice(0, 69)}…`;
  return detail ? `${ask.display}: ${detail}` : `run ${ask.display}?`;
}

/** Imported chats whose current turn carries Bridge's instructions inline. */
const briefingImport = new Set();

module.exports = {
  events,
  pending,
  running,
  isRunning,
  reserved,
  retrying,
  awaitAgent,
  reserve,
  runningIds,
  activeTurns,
  sessionPids,
  activity,
  turns,
  isAwaiting,
  awaitingIds,
  announceStart,
  waitingIds,
  NOT_PERMISSION,
  pendingPermissions,
  liveAsks,
  inboxChanged,
  pendingCount,
  askSummary,
  briefingImport,
};
