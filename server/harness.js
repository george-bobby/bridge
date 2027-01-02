/**
 * The harness: spawn, watch, relay, recover, clean up.
 *
 * The dashboard server *is* the watcher. Every worker is a child of this
 * process, so "is it busy, idle, gone" is read off the live stream rather
 * than scraped from a terminal, and there is no background watcher per worker
 * that can be forgotten, chained untracked, or left un-armed: one process sees
 * every job start and end (server/jobs.js `events`), plus a boot pass for
 * whatever happened while it was down.
 *
 * An outcome is the unit of "this needs attention":
 *
 *   report               a worker wrote or changed report.md
 *   idle-without-report  it changed code but ended without one (after one automatic nudge)
 *   worker-gone          it died, or the dashboard restarted under it
 *   usage-limit          the agent hit a usage limit
 *   agent-error          the agent failed the turn (its API, a login, the network):
 *                        status `retrying` while Bridge waits for it to answer again
 *   stuck                a turn stopped moving (server/stuck.js): still running, so
 *                        only an event, Inbox › Stuck and a notification or relay
 *
 * What slows workers without stopping them is no outcome (checkLoad,
 * checkSleeps, noteSnags, checkPrs): an overloaded Mac (server/load.js) shows
 * on Home and the background strip, nudges the heaviest sessions and rides
 * with the orchestrators' next turn; a sleep loop is nudged; processes a
 * turn left running are stopped; a setup failure in several chats goes to
 * the orchestrator or a to-do; CI jobs no runner picked up are re-run.
 *
 * Each outcome goes to events.log, the task's chat, the Inbox (decisions and
 * to-dos), a notification when it needs you, and, for a worker relay covers
 * (server/relay.js: any worker in a project with relay on), a relay turn in
 * its project's orchestrator chat instead of the notification.
 *
 * What else is left for you reaches the Inbox too: the orchestrator's own
 * questions and to-dos (`bridge ask`, `bridge todo`), and a chat without a
 * report (imported, plain) that ends its turn asking you something.
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const env = require("./env");
const accounts = require("./accounts");
const store = require("./store");
const jobs = require("./jobs");
const tasks = require("./tasks");
const bus = require("./bus");
const projects = require("./projects");
const relay = require("./relay");
const asks = require("./asks");
const agents = require("./agents");
const stuck = require("./stuck");
const load = require("./load");
const lane = require("./lane");
const nudge = require("./nudge");
const snags = require("./snags");
const rerun = require("./rerun");
const wake = require("./wake");
const naming = require("./naming");
const whatStarted = require("./started");
const plan = require("./plan");
const failover = require("./failover");
const errors = require("./errors");
const health = require("./health");
const { spawnTask, importChat, spawnSlack, startSlack, prepareSlack, spawnLinear } = require("./spawn");
const { retryPlan, rewind, retry, fork, resume } = require("./rewind");
const { cleanup, worktreeState, archive, autoArchive, safeCleanup } = require("./archive");
const { oneLine } = require("./text");

const ROOT = path.join(__dirname, "..");
const ORCH = "orchestrator";
const now = () => Math.floor(Date.now() / 1000);
// The watcher's tick: auto-archive, agent-error retries (agentFailed) and the stuck watch run on it.
const TICK = Number(process.env.BRIDGE_TICK_MS) || 30000;

const cfg = () => store.readConfig().harness;

/* --------------------------------------------------------- orchestrator */

/** A project's orchestrator chat. Created on first use; never deleted by the
 *  harness. Default's (the root folder) keeps the original `orchestrator` id. */
function ensureOrchestrator(projectId = projects.DEFAULT) {
  const id = projects.orchestratorId(projectId);
  let run = store.loadRun(id);
  // It works in its project's checkout ("this repo" means the project), with
  // Bridge added as a directory. A chat that already has a session keeps the
  // folder it was minted in, or --resume would no longer find it.
  const p = projects.get(projectId);
  const home = p && p.path && fs.existsSync(p.path) ? p.path : ROOT;
  if (run && run.kind === "orchestrator") {
    const fix = run.project !== projectId || (!store.hasSession(run) && (run.opts || {}).workdir !== home);
    if (fix) {
      run.project = projectId;
      if (!store.hasSession(run)) run.opts = { ...run.opts, workdir: home };
      store.saveRun(run);
    }
    return run;
  }
  run = run || store.blankRun(id, { who: "Orchestrator", action: "acted" });
  run.kind = "orchestrator";
  run.who = "Orchestrator";
  run.project = projectId;
  run.text = "Your second-in-command. Hand it work; it spawns workers and tells you what happened.";
  run.opts = { ...run.opts, workdir: home };
  store.saveRun(run);
  return run;
}

const LABELS = { claude: "Claude", codex: "Codex", cursor: "Cursor", devin: "Devin" };

/**
 * A project's settings (projects.update). Its orchestrator's agent and model
 * (`agents.orchestrator`, set in Settings or picked in its composer) move its
 * chat on its next turn: another agent gets the usual handoff briefing.
 */
function updateProject(projectId, patch) {
  const run = store.loadRun(projects.orchestratorId(projectId));
  const before = projects.get(projectId);
  const on = () => {
    const o = store.jobOpts(store.readConfig(), run);
    return [o.agent || "claude", o.model, o.agentModel];
  };
  const was = run && run.kind === "orchestrator" ? on() : null;
  const project = projects.update(projectId, patch);
  if (!was) return project;
  const adaptiveBefore = before && before.agents && before.agents.orchestrator.mode;
  if (adaptiveBefore) {
    const last = (run.messages || []).filter((m) => m.role === "assistant" && m.agent).at(-1);
    if (last) {
      was[0] = last.agent;
      was[1] = last.agent === "claude" ? last.model : "";
      was[2] = last.agent === "claude" ? "" : last.model;
    }
  }
  if (project.agents.orchestrator.mode) {
    bus.broadcast("run-updated", { runId: run.runId });
    return project;
  }
  const now = on();
  if (now.join() === was.join()) return project;
  if (now[0] !== was[0]) {
    const mode = jobs.agentMode(run, was[0], now[0]);
    const move = jobs.modeMove(run, was[0], now[0], mode);
    if (mode) run.opts = { ...run.opts, permissionMode: mode };
    const text = `Agent changed from ${LABELS[was[0]]} to ${LABELS[now[0]]}; ${jobs.isRunning(run.runId) ? "the current turn will finish and " : ""}the next turn will use ${LABELS[now[0]]}${move}`;
    bus.broadcast("message", { runId: run.runId, message: store.appendMessage(run, { role: "event", phase: "agent", text }) });
    store.saveRun(run);
  }
  bus.broadcast("run-updated", { runId: run.runId });
  return project;
}

/** A task's project, from its cached summary (no transcript parse). */
const projectOf = (taskId) => (store.runSummary(taskId) || {}).project || projects.DEFAULT;

/** The orchestrator a task's outcomes go to: the one for its project. */
const orchestratorFor = (taskId) => ensureOrchestrator(projectOf(taskId)).runId;

/** Whether relay covers a task now (server/relay.js): its project's switch. */
const covered = (taskId, meta = tasks.readMeta(taskId)) => relay.covers(meta, projects.get(projectOf(taskId)));

/* ---------------------------------------------------------------- titles */

function titleOf(taskId) {
  if (projects.isOrchestrator(taskId)) {
    const p = projects.withRoot().find((x) => projects.orchestratorId(x.id) === taskId);
    return p && !p.root ? `Orchestrator · ${p.name}` : "Orchestrator";
  }
  const meta = tasks.readMeta(taskId) || {};
  // The cached summary carries who/text/permalink: no need to parse a
  // transcript that can run to megabytes for its title (the Inbox asks per row).
  const run = store.runSummary(taskId);
  return String(meta.title || (run && (run.title || (run.who !== "Slack thread" ? `${run.who}: ${run.text}` : run.permalink))) || taskId).slice(0, 90);
}

/* -------------------------------------------------------------- outcomes */

const NEEDS_YOU = new Set(["needs-input", "blocked", "idle-without-report", "worker-gone", "usage-limit", "agent-error"]);

/** `info.retry`: Bridge is on it (agentFailed), so it says so in the chat and
 *  events.log and asks nothing: no Inbox item, notification or relay. */
function outcome(taskId, name, info = {}) {
  let parsed = info.parsed || null;
  // Written to meta.json: a report's own status, else the outcome's name.
  const status = name !== "report" ? (info.retry ? "retrying" : name) : parsed ? parsed.status : "unknown";
  const title = titleOf(taskId);
  const text =
    name === "report"
      ? `${status}: ${(parsed && parsed.tldr) || "(no TL;DR)"}`.slice(0, 600)
      : String(info.text || name).slice(0, 600);

  tasks.writeMeta(taskId, { status, lastOutcome: name, lastOutcomeAt: now() });
  // `info.tag`: what Settings › Health counts it by (the agent; `turn: false` when no turn failed here).
  tasks.appendEvent({ taskId, name, status, text, ...info.tag });

  // Relay takes what it can (server/relay.js), and the outcome goes to the
  // orchestrator instead of notifying you. A lost worker it relaunches itself
  // leaves you nothing to resume: only the relaunch's line in Activity.
  const on = !info.retry && covered(taskId);
  const resumes = on && recovers(taskId, name);

  // The Inbox. One ask is one item: a rewritten report keeps what it still
  // asks (answered or dismissed ones stay closed) and drops what it no longer does.
  const created = [];
  let todos = [];
  // Relay on, only what only you can do (tasks.onlyYou: a sign-in, a token, an install…) stays your to-do. A PR's
  // follow-through (tasks.delegated) goes as a note; the rest is `handed` to the orchestrator, which files a
  // `todo` for what it can't do either. Off, every For-you bullet is yours.
  if (on && parsed && parsed.yours.some((b) => !tasks.onlyYou(b))) {
    const theirs = parsed.yours.filter((b) => !tasks.onlyYou(b));
    info = { ...info, parsed: { ...parsed, yours: parsed.yours.filter(tasks.onlyYou), notes: [...parsed.notes, ...theirs.filter(tasks.delegated)], handed: theirs.filter((b) => !tasks.delegated(b)) } };
    parsed = info.parsed;
  }
  if (name === "report" && parsed) {
    // Only what it asks you: a blocked or needs-input report with no open question files none for its TL;DR (a worker waiting on others isn't waiting on you).
    const asks = [...parsed.questions.map((t) => ["question", t]), ...parsed.actions.map((t) => ["action", t])];
    // Its For-you bullets are your to-dos, in step with the report: relay can't do them, so they never go to the orchestrator alone.
    todos = tasks.reportTodos(taskId, parsed.yours);
    const still = new Set(asks.map(([k, t]) => `${k}:${tasks.askText(t)}`));
    tasks.closeTaskDecisions(taskId, ["question", "action", "resume"], "superseded", (d) => still.has(`${d.kind}:${tasks.askText(d.text)}`));
    for (const [kind, t] of asks) {
      // Your own call is marked as filed: a later name (a Slack profile) never hands it to relay.
      const r = tasks.addDecision({ taskId, kind, text: t, fromReport: true, yours: kind === "question" && relay.yours(tasks.parseAsk(t), { user: env.slackUserName }) });
      if (!r.duplicate) created.push(r.decision);
    }
    // Workers write `pr: none` too; only a URL is a PR. The chat shows it; no review to-do.
    if (/^https?:\/\//.test(parsed.fields.pr || "")) {
      const previous = tasks.readMeta(taskId);
      const prUrls = [...new Set([...(parsed.prUrls || []), ...store.prLinks({}, previous)])];
      tasks.writeMeta(taskId, { prUrl: parsed.fields.pr, prUrls });
    }
  } else if (NEEDS_YOU.has(name) && !info.retry) {
    tasks.closeTaskDecisions(taskId, ["resume"]);
    if (!resumes) created.push(tasks.addDecision({ taskId, kind: "resume", text: `${name}: ${text}` }).decision);
  }

  // The chat, for what the worker didn't say itself: a report is already its
  // last message's gist and sits in the Details panel, and a restart's
  // stopped turn has its line already (store.settleInterrupted).
  const run = name === "report" || info.restart ? null : store.loadRun(taskId);
  if (run) {
    const msg = store.appendMessage(run, { role: "event", phase: "outcome", text: `**${name}** · ${text}`.slice(0, 600) });
    store.saveRun(run);
    bus.broadcast("message", { runId: taskId, message: msg });
  }

  // Bridge takes a question's recommended option; the orchestrator settles
  // the rest, which are relay's (held, never in Needs you) until its turn
  // ends (`release`). Both before the Inbox hears of them. One that deletes,
  // rewrites or publishes your data, or is your own call (`relay.yours`), is
  // neither's: it's in Needs you at once.
  const auto = new Map();
  const mine = new Set(created.filter((d) => ownCall(d)).map((d) => d.id));
  for (const d of created) {
    const answer = !mine.has(d.id) && relay.autoAnswer(on, d.kind, tasks.parseAsk(d.text), { user: env.slackUserName });
    if (answer) auto.set(d.id, answer);
  }
  const left = tasks.openDecisions().filter((d) => d.taskId === taskId && !auto.has(d.id));
  const needsYou =
    !info.retry && !resumes && (NEEDS_YOU.has(name) || (parsed && (parsed.actions.length > 0 || parsed.yours.length > 0)) || (NEEDS_YOU.has(status) && (left.length > 0 || !auto.size)));
  // Completion reports off (the project's `reports`): a routine one is a line in its events, no orchestrator turn or ride-along, and notifies you as with relay off.
  const skip = on && projects.get(projectOf(taskId)).reports === false && routine(name, parsed) && !(info.failed || []).length && !(info.open || []).length;
  if (skip) tasks.appendEvent({ taskId, name: "relay-skipped", text: "a routine report: completion reports to the orchestrator are off" });
  if (on && !skip && relayOutcome(taskId, name, { status, text: resumes && info.resumed ? info.resumed : text, title, parsed, decisions: created, auto, mine, todos, failed: info.failed, open: info.open })) {
    tasks.holdDecisions(created.filter((d) => d.kind === "question" && !auto.has(d.id) && !mine.has(d.id)).map((d) => d.id), orchestratorFor(taskId));
  }
  // Relay on, the outcome notifies nobody; a question only you answer is in Needs you now, so it's announced as new.
  const yoursNow = created.filter((d) => mine.has(d.id));
  if (on && yoursNow.length) announce(taskId, "question", yoursNow.map((d) => tasks.parseAsk(d.text).question));
  // Each logged as relay's when it's settled (decide → handled).
  for (const [id, answer] of auto) decide(id, { answer, by: "auto" }).catch((e) => tasks.appendEvent({ taskId, name: "auto-answer-failed", text: e.message }));
  // `todos`: the new to-dos' text, which the app says in this outcome's notification, or on their own when it sends none (relay on).
  bus.broadcast("outcome", { taskId, name, status, text, title, needsYou, notify: (!on || skip) && !info.retry, todos: todos.map((t) => oneLine(t.text, 300)) });
  bus.broadcast("inbox", inbox());
  bus.runsChanged();
  if (name === "report") tasks.writeMeta(taskId, { autoRecoveries: 0 });
  else if (resumes) autoRecover(taskId, { restart: !!info.restart }).catch((e) => tasks.appendEvent({ taskId, name: "auto-recover-failed", text: e.message }));
}

/**
 * Relay relaunches a lost worker itself. A usage limit stays the Inbox's and
 * the orchestrator's: the same agent would hit it again. Twice per report.
 */
function recovers(taskId, name) {
  if (name !== "worker-gone" || jobs.isRunning(taskId)) return false;
  const meta = tasks.readMeta(taskId) || {};
  return (meta.autoRecoveries || 0) < 2 && !meta.archived;
}

async function autoRecover(taskId, { restart = false } = {}) {
  tasks.writeMeta(taskId, { autoRecoveries: ((tasks.readMeta(taskId) || {}).autoRecoveries || 0) + 1 });
  const run = restart && store.loadRun(taskId);
  if (run) {
    const msg = store.appendMessage(run, { role: "event", phase: "restart", text: "Resumed automatically after a restart" });
    store.saveRun(run);
    bus.broadcast("message", { runId: taskId, message: msg });
  }
  await relaunch(taskId, "Picked up automatically (relay is on). Continue toward the definition of done.", { event: false });
  log(restart ? "resumed a worker a restart stopped" : "relaunched a lost worker", { taskId });
}

/* ----------------------------------------------------------------- relay */

function relayText(taskId, name, { status, text, title, parsed, decisions, auto, mine, failed, open }) {
  const lines = [`[harness] OUTCOME ${name} · task ${taskId} · "${title}"`, `status: ${status}`, text];
  // Checked once already (onJobEnd's check turn): what's left is the orchestrator's to weigh.
  if (failed && failed.length) lines.push(`tasks it started that failed or were cut off: ${failed.length} (\`bridge started ${taskId}\`)`);
  if (open && open.length) lines.push(`open task-list items: ${open.length}`);
  if (parsed) {
    if (/^https?:\/\//.test(parsed.fields.pr || "")) lines.push(`PR: ${parsed.fields.pr}`);
    if (parsed.questions.length) lines.push(`open questions: ${parsed.questions.length}`);
    if (parsed.actions.length) lines.push(`action requests: ${parsed.actions.length}`);
    if (parsed.yours.length) lines.push(`for ${env.slackUserName} to do: ${parsed.yours.length} (to-dos in the Inbox)`);
    if ((parsed.handed || []).length) lines.push(`for ${env.slackUserName}, per the worker (yours to handle; \`todo\` only what only they can do):`, ...parsed.handed.map((n) => `- ${oneLine(n, 300)}`));
    // Its Notes are for you and the other workers: never in the Inbox, so they're here.
    if ((parsed.notes || []).length) lines.push("notes:", ...parsed.notes.map((n) => `- ${oneLine(n, 300)}`));
  }
  if (decisions && decisions.length) lines.push(`Inbox: ${decisions.map((d) => `${d.id} (${d.kind}${auto && auto.has(d.id) ? `, Bridge answered ${auto.get(d.id)}` : mine && mine.has(d.id) ? `, ${env.slackUserName}'s own call: leave it to them` : ""})`).join(", ")}`);
  // How to relay, and where the report is, are in the orchestrator's prompt.
  return lines.join("\n");
}

/** A task's open questions and action requests relay leaves its orchestrator to settle (not your own calls). */
const settling = (taskId) => tasks.openDecisions().filter((d) => d.taskId === taskId && (d.kind === "question" || d.kind === "action") && !ownCall(d));

/**
 * The orchestrator acted on this worker (`acted`) after it last wrote its
 * report, say it read the file mid-turn and followed up before the worker's
 * turn ended, and the report leaves it nothing to settle. What the turn's
 * end found (tasks it started that failed, open task-list items) is news.
 */
function actedSince(taskId, meta, info) {
  let written;
  try {
    written = Math.floor(fs.statSync(tasks.paths(taskId).report).mtimeMs / 1000);
  } catch {
    return false;
  }
  if ((info.failed || []).length || (info.open || []).length) return false;
  return (meta.actedAt || 0) > written && !settling(taskId).some((d) => !(info.auto && info.auto.has(d.id)));
}

/** An OUTCOME the orchestrator already acted on, as one line: which task, its status and TL;DR, its PR, how many bullets it handed over and notes, its Inbox ids. */
function fold(text) {
  const [head, , said = "", ...rest] = String(text).split("\n");
  const count = { handed: 0, notes: 0 };
  let under = "";
  for (const l of rest) {
    if (l === "notes:") under = "notes";
    else if (/, per the worker \(/.test(l)) under = "handed";
    else if (l.startsWith("- ") && under) count[under]++;
    else under = "";
  }
  const keep = rest.filter((l) => l.startsWith("PR: ") || l.startsWith("Inbox: "));
  const said2 = [count.handed && `handed to you: ${count.handed}`, count.notes && `notes: ${count.notes}`].filter(Boolean).join(", ");
  return [head, oneLine(said, 200), "already handled: you acted on this worker since", ...keep, said2 && `${said2} (in its report)`].filter(Boolean).join(" · ");
}

/**
 * The orchestrator acted on a worker (a follow-up, an answer, a relaunch) or
 * its PR merged: what it reported so far is handled. Its OUTCOME still queued
 * for the orchestrator folds to one line riding along instead of a turn, and
 * one about a report written before now folds as it's relayed, unless relay
 * leaves the orchestrator a question or action request of it to settle.
 */
function acted(taskId) {
  if (projects.isOrchestrator(taskId) || !tasks.readMeta(taskId)) return;
  tasks.writeMeta(taskId, { actedAt: now() });
  if (settling(taskId).length || !jobs.foldQueued(orchestratorFor(taskId), `report:${taskId}`, fold)) return;
  tasks.appendEvent({ taskId, name: "relay-folded", text: "its OUTCOME waited while the orchestrator acted on it: one line, no turn of its own" });
}

/** A report that's done for now and asks nothing: ready for review or a pushed follow-up, no question, action request, to-do or For-you bullet handed over. */
const routine = (name, parsed) =>
  name === "report" && !!parsed && ["ready-for-review", "pushed-follow-up"].includes(parsed.status) && !parsed.questions.length && !parsed.actions.length && !(parsed.yours || []).length && !(parsed.handed || []).length;

/** An outcome of a worker relay covers, as a turn in its project's orchestrator; true once it's sent. */
function relayOutcome(taskId, name, info) {
  // A report rewritten with the same status, TL;DR and asks says nothing new,
  // and relaying it is a whole orchestrator turn (its instructions and roster
  // included) for a no-op.
  const key = relayKey(name, info);
  const meta = tasks.readMeta(taskId) || {};
  if (meta.lastRelay === key) return false;
  // One with a new TL;DR but the same status and PR, no note the orchestrator
  // hasn't had (one dropped is nothing to act on), and no new ask or to-do,
  // starts no turn: it rides with the orchestrator's next one instead (the
  // latest per task).
  const facts = relayKey(name, { status: info.status, text: "", parsed: info.parsed && { ...info.parsed, questions: [], actions: [], yours: [], notes: [], handed: [] } });
  const notes = [...((info.parsed && info.parsed.notes) || []), ...((info.parsed && info.parsed.handed) || [])].map((n) => crypto.createHash("sha1").update(n).digest("hex").slice(0, 12));
  const known = new Set(meta.lastRelayNotes || []);
  const quiet = name === "report" && meta.lastRelayFacts === facts && notes.every((n) => known.has(n)) && !(info.decisions || []).length && !(info.todos || []).length;
  tasks.writeMeta(taskId, { lastRelay: key, lastRelayFacts: facts, lastRelayNotes: notes });
  if (name === "report" && actedSince(taskId, meta, info)) {
    jobs.ride(orchestratorFor(taskId), fold(relayText(taskId, name, info)), `report:${taskId}`, { from: taskId });
    tasks.appendEvent({ taskId, name: "relay-folded", text: "the orchestrator acted on this worker after it wrote this report: one line, no turn of its own" });
    return true;
  }
  // A report is the worker's own word: its chat's name heads it in the orchestrator's; Bridge's notices (stuck, gone) stay Bridge's.
  const from = name === "report" ? taskId : "";
  if (!quiet) return send(orchestratorFor(taskId), relayText(taskId, name, info), { key: `report:${taskId}`, routine: routine(name, info.parsed), from });
  jobs.ride(orchestratorFor(taskId), relayText(taskId, name, info), `report:${taskId}`, { from });
  tasks.appendEvent({ taskId, name: "relay-quiet", text: "a report with nothing new: no orchestrator turn of its own" });
  return true;
}

/**
 * The orchestrator `orch` has run its relay turns and nothing is left in its
 * queue, or its project's relay went off (none: a restart ended every turn):
 * the report questions relay held for it and it left open are yours now, in
 * Needs you as new, each announced and logged.
 */
function release(orch) {
  const left = tasks.releaseDecisions(orch);
  if (!left.length) return;
  const byTask = new Map();
  for (const d of left) {
    const q = oneLine(tasks.parseAsk(d.text).question, 300);
    byTask.set(d.taskId, [...(byTask.get(d.taskId) || []), q]);
    log(`left "${oneLine(q, 100)}" for you`, { taskId: d.taskId });
  }
  for (const [taskId, qs] of byTask) announce(taskId, "question", qs);
  bus.broadcast("inbox", inbox());
  bus.runsChanged();
}

/** What a relay says, minus Inbox ids (new on every report even when the asks are the same). */
function relayKey(name, { status, text, parsed }) {
  const p = parsed || { fields: {}, questions: [], actions: [], yours: [] };
  const raw = [name, status, text, p.fields.pr || "", p.questions.join("\n"), p.actions.join("\n"), (p.yours || []).join("\n"), (p.notes || []).join("\n"), ...((p.handed || []).length ? [p.handed.join("\n")] : [])].join("\u0001");
  return crypto.createHash("sha1").update(raw).digest("hex").slice(0, 16);
}

/** A turn in an orchestrator chat from Bridge, queued behind one already running; false when it couldn't go. */
function send(orch, text, { key = "", routine = false, from = "" } = {}) {
  try {
    jobs.startFollowup(orch, text, { config: store.readConfig(), role: "relay", label: "relay", queue: true, key, routine, from });
    return true;
  } catch (e) {
    tasks.appendEvent({ taskId: ORCH, name: "relay-failed", text: e.message });
    return false;
  }
}

/* ------------------------------------------------------------- relay log */

/**
 * What Bridge or the orchestrator did on your behalf for work relay covers
 * (prompts decided, questions answered, plans approved, merges, relaunches):
 * a `relay` event, shown in Inbox › Activity. Already handled, so it never
 * asks: no Inbox item, count, badge or notification.
 */
function log(text, { taskId = "", by = "bridge", exact = false, extra = {} } = {}) {
  // Long enough for a write's exact payload (relay.live: up to 2000 characters),
  // whose spacing relay.live keeps on one line: `exact` leaves it as it is.
  const t = exact ? String(text || "").trim().slice(0, 2400) : oneLine(text, 2400);
  if (!t) throw new Error("a log line needs text");
  return tasks.appendEvent({ taskId, name: "relay", text: by === "orchestrator" ? `the orchestrator ${t}` : t, ...extra });
}

/* --------------------------------------------------------------- handled */

/** Who settled an ask or ticked off a to-do, as Activity tags it: you, Bridge (the orchestrator, a session) or Relay (Bridge on relay's own rules). */
const actor = (by) => (!by || by === "you" ? "you" : by === "auto" ? "relay" : "bridge");

/**
 * An ask settled (answered, approved, declined, dismissed, resumed): one
 * Activity line, tagged at the moment it happens with who did it
 * (`handled`), what was asked (`ask`, `what`) and what came of it
 * (`summary`, `answer`), under the chat it came from (`taskId`); `via` the
 * browser Inbox's device. Relay's go in its log as before. Nothing else
 * is ever tagged: an ask superseded by a new report, closed with its archived
 * chat or one that failed to go stays out.
 */
function handled(d, { by = "", action = "answer", answer = "", via = "" }) {
  const question = oneLine(tasks.parseAsk(d.text).question || d.text, 300);
  const q = `"${oneLine(question, 100)}"`;
  const words = oneLine(answer, 120);
  const summary =
    action === "dismiss" ? `${d.kind === "action" ? "declined" : "dismissed"} ${q}` : d.kind === "action" ? `approved ${q}${words && words !== "approved" ? `, adding ${words}` : ""}` : d.kind === "resume" ? `resumed it${words ? `: ${words}` : ""}` : `answered ${q} with ${words}`;
  const tag = { handled: actor(by), what: d.kind, ask: question, summary, ...(words && action !== "dismiss" ? { answer: words } : {}), ...(via ? { via } : {}) };
  if ((by === "auto" || by === "orchestrator") && covered(d.taskId)) return log(summary, { taskId: d.taskId, by, extra: tag });
  return tasks.appendEvent({ taskId: d.taskId, name: action === "dismiss" ? "dismissed" : "decided", text: by === "orchestrator" ? `the orchestrator ${summary}` : summary, ...tag });
}

/** A to-do ticked off, by you (the app; the browser Inbox: `via` its device) or an orchestrator (`by`): who did it stays on it (`doneBy`) and in Activity. */
function tickOff(key, { by = "", via = "" } = {}) {
  const t = tasks.doneTodo(key, by ? "orchestrator" : "you");
  const summary = `ticked off "${oneLine(t.text, 160)}"`;
  tasks.appendEvent({ taskId: t.taskId, name: "ticked-off", text: by ? `the orchestrator ${summary}` : summary, handled: actor(by ? "orchestrator" : ""), what: "todo", ask: oneLine(t.text, 300), summary, ...(via ? { via } : {}) });
  bus.broadcast("inbox", inbox());
  return t;
}

/** Undo: a to-do you ticked off is open again; its tick-off stays in Activity, and this says it came back. */
function untick(key) {
  const t = tasks.reopenTodo(key);
  tasks.appendEvent({ taskId: t.taskId, name: "reopened", text: `took back "${oneLine(t.text, 160)}"`, what: "todo" });
  bus.broadcast("inbox", inbox());
  return t;
}

/* ----------------------------------------------------------------- merge */

/**
 * `bridge merge <task>`: merge its open PR, only for work relay covers and
 * only on green CI, and mark the task merged. The chat stays: it's Done once
 * the feed reads the merge, and auto-archive takes it when Settings says.
 * `gh` is injectable for the tests.
 */
async function merge(taskId, { by = "", gh = ghJson } = {}) {
  const meta = tasks.readMeta(taskId);
  if (!meta) throw new Error(`no such task: ${taskId}`);
  const on = covered(taskId, meta);
  if (!on) return refuse(relay.mergeRefusal(false));
  // As the task's project's GitHub account, if it has one.
  const as = await accounts.ghEnv((projects.get(projects.of(store.loadRun(taskId) || {}, meta)) || {}).github);
  const { url, pr, seen } = await openPr(taskId, meta, (args) => gh(args, { env: as }));
  if (!url) return refuse(seen.length ? `none of its PRs is open (${seen.join(", ")})` : "the task has no PR");
  const why = relay.mergeRefusal(on, { pr }) || (await notOwnPr(meta, url, pr));
  if (why) return refuse(why);
  // A merge commit where the repo allows one, else squash, else rebase.
  const base = (url.match(/github\.com\/([^/]+\/[^/]+)\/pull\//) || [])[1];
  const allows = base ? await gh(["repo", "view", base, "--json", "mergeCommitAllowed,squashMergeAllowed"], { env: as }).catch(() => ({})) : {};
  await gh(["pr", "merge", url, allows.mergeCommitAllowed === false ? (allows.squashMergeAllowed === false ? "--rebase" : "--squash") : "--merge"], { raw: true, env: as });
  require("./sources").prChanged([url]);
  tasks.writeMeta(taskId, { status: "merged", mergedAt: now(), prUrls: [...new Set([...(meta.prUrls || []), url])] });
  acted(taskId);
  log(`merged ${url}`, { taskId, by: by || "bridge" });
  return { merged: true, url };

  function refuse(reason) {
    const err = new Error(`refusing to merge: ${reason}`);
    err.refused = true;
    throw err;
  }
}

const PR_FIELDS = "state,isDraft,mergeable,headRefName,isCrossRepository,statusCheckRollup,number,url";

/**
 * The task's first open PR from its own branch: its report's, primary first,
 * then the others it linked, then the newest open one on its branch (a second
 * PR it never reported); else the first open one it names, which notOwnPr
 * refuses. `seen` is each PR looked at that isn't open, with its state.
 */
async function openPr(taskId, meta, gh) {
  const r = tasks.readReport(taskId);
  const known = [...new Set([...store.prLinks({}, { prUrls: r?.parsed.prUrls }), ...store.prLinks(store.loadRun(taskId) || {}, meta)])].filter((u) => /^https?:\/\//.test(u));
  const seen = [];
  let other = null;
  for (const url of known) {
    const pr = await gh(["pr", "view", url, "--json", PR_FIELDS]);
    if (pr.state !== "OPEN") seen.push(`${url} ${String(pr.state || "unknown").toLowerCase()}`);
    else if (!pr.isCrossRepository && pr.headRefName === meta.branch) return { url, pr, seen };
    else other = other || { url, pr };
  }
  const repo = meta.worktree && meta.branch ? repoKey(await tasks.git(["remote", "get-url", "origin"], meta.worktree).catch(() => "")) : "";
  const [found] = repo ? await gh(["pr", "list", "--repo", repo, "--head", meta.branch, "--state", "open", "--json", "url", "--limit", "1"]).catch(() => []) : [];
  if (found?.url) return { url: found.url, pr: await gh(["pr", "view", found.url, "--json", PR_FIELDS]), seen };
  return { ...(other || { url: "", pr: null }), seen };
}

/**
 * Why a PR isn't the task's own, or "": the worker writes the report that
 * names it, so it must be in the repo the task's checkout pushes to and come
 * from the task's branch, not a fork.
 */
async function notOwnPr(meta, url, pr) {
  const repo = repoKey((/^(https?:\/\/[^/]+\/[^/]+\/[^/]+)\/pull\/\d+/.exec(url) || [])[1]);
  const ours = repoKey(meta.worktree ? await tasks.git(["remote", "get-url", "origin"], meta.worktree).catch(() => "") : "");
  if (!repo || repo !== ours) return `${url} isn't in this task's repo (${ours || "its checkout has no origin"})`;
  if (pr.isCrossRepository || !meta.branch || pr.headRefName !== meta.branch) return `${url} isn't from this task's branch (${meta.branch || "none"})`;
  return "";
}

/**
 * host/owner/name of a git remote or a repo URL, lowercased, or "": an
 * origin's SSH (`git@host:o/r.git`, `ssh://…`, GitHub's ssh.github.com:443)
 * and HTTPS forms give the same answer, another host never does.
 */
function repoKey(remote) {
  const s = String(remote || "").trim();
  const scp = /^[^@/\s]+@([^:/\s]+):\/?(\S+)$/.exec(s);
  let [host, at] = scp ? [scp[1], scp[2]] : ["", ""];
  if (!scp) {
    try {
      const u = new URL(s);
      [host, at] = [u.hostname, u.pathname];
    } catch {
      return "";
    }
  }
  const m = /^\/?([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(at);
  return host && m ? `${host === "ssh.github.com" ? "github.com" : host}/${m[1]}/${m[2]}`.toLowerCase() : "";
}

function ghJson(args, { raw = false, env: extra = {} } = {}) {
  return new Promise((resolve, reject) =>
    // launchd's bare PATH has no gh: the login shell's PATH or EXTRA_PATH names where it lives.
    require("child_process").execFile(env.ghBin(), args, { encoding: "utf8", timeout: 60000, env: env.childEnv(extra) }, (err, out, errOut) => {
      if (err) return reject(new Error(String(errOut || err.message).trim().split("\n").pop()));
      if (raw) return resolve(out);
      try {
        resolve(JSON.parse(out));
      } catch {
        reject(new Error("gh answered something that isn't JSON"));
      }
    })
  );
}

/* ------------------------------------------------------------- job ends */

// A limit that lasts (a plan's usage, a session's or week's): the same agent
// would hit it again. A rate limit passes in a minute: retried (agentFailed).
const LIMIT = /(usage limit|session limit|limit reached|quota exceeded|credit balance is too low|out of (extra )?usage|5-hour limit|weekly limit|hit your \w+ limit)/i;
const RATE = /rate[ -]?limit|too many requests/i;

async function onJobEnd(e) {
  const { runId, msgId, role, why, result, stderr, reportHashBefore, mode } = e;
  if (stuck.ended(runId)) bus.broadcast("inbox", inbox());
  load.ended(runId);
  nudge.ended(runId);
  if (role !== "orchestrator") noteSnags(runId, e.startedAt);
  // Stopped to restart its agent: server/upgrades.js resumes it in its own session.
  if (e.restarting) return;
  const failed = !!(result && result.failed);
  // A turn that ended well, or one you stopped, ends any retry waiting here.
  if (!failed || why === "stopped") forget(runId);
  const said = `${(result && result.error) || ""}\n${(result && result.text) || ""}\n${stderr || ""}`;
  const limit = why !== "stopped" && !RATE.test(said) && LIMIT.test(said) && (!result || result.failed || why !== "closed");
  const limitText = limit ? (said.match(new RegExp(`.{0,120}${LIMIT.source}.{0,120}`, "i")) || [said.trim().slice(-200)])[0] : "";
  let passes = failed && why !== "stopped" && agents.transient(result);

  // Out of usage, an orchestrator always goes on on another agent, where one can take over.
  if (role === "orchestrator" && limit) {
    if (await failsOver(runId, limitText)) return;
    eventLine(runId, "outcome", `**usage-limit** · ${limitText}`);
    tasks.appendEvent({ taskId: runId, name: "usage-limit", text: oneLine(limitText, 300), agent: e.agent });
    passes = false;
  }

  if (role === "orchestrator" || e.kind === "compact") {
    // Its failed turn goes again once its agent answers, ahead of what's queued.
    if (role === "orchestrator" && passes) return agentFailed(runId, result, { retry: true });
    // One that won't pass waits in its reply for you, and counts in Settings › Health.
    if (role === "orchestrator" && failed && !limit && why !== "stopped") {
      const { label } = failedAgent(runId);
      tasks.appendEvent({ taskId: runId, name: "agent-error", status: "agent-error", text: `${label} failed: ${oneLine(result.error || result.text, 300) || "no reason given"}`, agent: e.agent });
    }
    // Nothing queued behind it, so every relay turn has run: what relay held for it and it left is yours.
    if (!jobs.drain(runId) && role === "orchestrator") {
      // Its task list after your message: the items no worker owns, each checked once.
      const run = result && !failed && why !== "stopped" && mode !== "plan" ? store.loadRun(runId) : null;
      const key = run ? checkKey(run, msgId, null) : "";
      const items = key ? plan.view(runId) : [];
      const open = key && plan.read(runId).checked !== key ? plan.unlisted(runId, plan.open(items)) : [];
      if (open.length && !plan.checked(runId, key, open) && (await check(runId, { open, items }))) return;
      release(runId);
      // Cursor's questions and plan wait for you (an orchestrator's chat is yours, relay or not).
      if (result && !failed) jobs.defer(runId, msgId, { planning: mode === "plan" });
    }
    return;
  }
  const meta = tasks.readMeta(runId) || {};

  if (why === "stopped") {
    tasks.writeMeta(runId, { status: "stopped" });
    tasks.appendEvent({ taskId: runId, name: "stopped", text: "its turn was stopped before it finished" });
    bus.broadcast("inbox", inbox());
    // A stop with a message behind it (interrupt and send) starts that next.
    jobs.drain(runId);
    return;
  }

  if (limit) {
    // Failover on: the turn goes on on another agent; else it waits for you, as the same agent would hit it again.
    if (!(await failsOver(runId, limitText))) outcome(runId, "usage-limit", { text: limitText, tag: { agent: e.agent } });
    return;
  }

  const r = tasks.readReport(runId);
  // A failure that passes on its own: the turn goes again once the agent
  // answers, ahead of what's queued. A report it wrote first stands instead.
  if (passes && !(r && r.hash !== meta.reportHash)) return agentFailed(runId, result, { retry: true });
  // A new report stands instead: no retry is left to run the turn again.
  if (failed && r && r.hash !== meta.reportHash) forget(runId);

  // A queued follow-up goes in before judging this turn: the worker is about
  // to get another turn, and it will report at the end of that one.
  if (jobs.drain(runId)) return;
  // A plan the turn ended on is relay's to approve where relay covers the chat, whatever the mode.
  const approved = result && !failed ? approvePlan(runId, { msgId, mode }) : false;
  if (approved === true) return;
  // Cursor's questions and plan, which nobody could answer mid-turn, wait for
  // you; relay on, Cursor carried on deciding for itself and its plan was approved above
  // (one relay couldn't send on waits for you too: a turn never ends on a plan nobody can act on).
  const later = !!(result && !failed && (!covered(runId) || approved === "failed") && jobs.defer(runId, msgId, { planning: mode === "plan" }));

  // One check turn before the turn's end stands: a ready report with something
  // it started that failed or was cut off (once per task, started.unchecked),
  // or task-list items still open after your message or a ready report (once each,
  // and each item in one check only). Not while it waits on you: a plan to approve, or a report that asks.
  const waits = mode === "plan" || (!!r && ["needs-input", "blocked"].includes(r.parsed.status));
  const run = !later && !waits && result && !failed ? store.loadRun(runId) : null;
  const left = run && r ? whatStarted.unchecked(run, meta.checkFrom || e.startedAt) : [];
  const seen = new Set(meta.checkedTasks || []);
  const ready = !!r && READY.has(r.parsed.status);
  const fresh = ready ? left.filter((t) => !seen.has(t.id)) : [];
  const items = run ? plan.view(runId) : [];
  const key = run ? checkKey(run, msgId, ready && r) : "";
  const open = key && plan.read(runId).checked !== key ? plan.unlisted(runId, plan.open(items)) : [];
  if (fresh.length || open.length) {
    if (fresh.length) tasks.writeMeta(runId, { checkedTasks: [...seen, ...fresh.map((t) => t.id)].slice(-100), checkFrom: meta.checkFrom || e.startedAt });
    if (key) plan.checked(runId, key, open);
    if (await check(runId, { failed: fresh, open, items, report: !!r })) return;
  }
  if (meta.checkFrom) tasks.writeMeta(runId, { checkFrom: null, failedTasks: left.map((t) => t.id) });

  const changedThisTurn = r && r.hash !== reportHashBefore;
  if (r && r.hash !== meta.reportHash) {
    tasks.writeMeta(runId, { reportHash: r.hash, nudged: false, failedTasks: left.map((t) => t.id) });
    outcome(runId, "report", { parsed: r.parsed, failed: left, open: plan.open(plan.view(runId)) });
  } else if (later) {
    // It waits on your answer: no nudge (a turn of its own would move past it).
    tasks.writeMeta(runId, { status: "needs-input" });
  } else if (!changedThisTurn) {
    const crashed = !result && why !== "closed";
    const work = !crashed && !failed && !meta.imported && !r && (await hasWork(meta));
    if (jobs.isRunning(runId)) return;
    if (crashed) {
      outcome(runId, "worker-gone", { text: `the session ended without a result (${why}). ${String(stderr || "").trim().split("\n").slice(-2).join(" ")}`.trim() });
    } else if (failed) {
      // The agent failed, not the worker: its reply says why, and no nudge.
      agentFailed(runId, result, { retry: false });
    } else if (!work) {
      // A turn that answered a question, or a follow-up on a chat that already
      // has a report, ends like any chat's: no nudge (a nudge is a whole extra
      // turn), no outcome. An imported chat never took on the report contract.
      // The status goes back to what the report says (a turn sets "working"),
      // unless a chat without one ended asking you something.
      const ask = !worker(meta) && result && !result.failed && tasks.asking(lastReply(runId));
      tasks.writeMeta(runId, { status: ask ? "needs-input" : r ? r.parsed.status : "idle" });
      if (ask) chatAsked(runId, ask);
    } else if (!meta.nudged) {
      // Work in the worktree and no report: one automatic nudge, then it's yours.
      tasks.writeMeta(runId, { nudged: true });
      tasks.appendEvent({ taskId: runId, name: "nudged", text: "ended a turn without a report" });
      try {
        jobs.startFollowup(
          runId,
          `[harness] You changed code but haven't written ${tasks.paths(runId).report}. Write a short one now (status frontmatter, TL;DR, what changed, how you verified it), then stop.`,
          { config: store.readConfig(), role: "harness", label: "nudge" }
        );
        return;
      } catch {}
    } else {
      outcome(runId, "idle-without-report", { text: "changed code but ended without a report, even after a nudge" });
    }
  }
}

/** The reports a check turn comes before: done for now. */
const READY = new Set(["ready-for-review", "pushed-follow-up"]);

const CHECK = "[harness] Check what you started and your task list";

/**
 * What a turn-end check runs for, or "" for none: the user's message that
 * started the turn, else a ready report (its hash). Never after a check of its
 * own, so it can't loop.
 */
function checkKey(run, msgId, report) {
  const i = run.messages.findIndex((m) => m.id === msgId);
  const prompt = i > 0 ? run.messages.slice(0, i).findLast((m) => m.role !== "event") : null;
  if (prompt && prompt.role === "harness" && String(prompt.text || "").startsWith(CHECK)) return "";
  if (prompt && prompt.role === "user") return `prompt:${prompt.id}`;
  return report ? `report:${report.hash}` : "";
}

/** The check turn: each task that ended badly and each item still open, and what to do; true once it's sent. */
async function check(runId, { failed = [], open = [], items = [], report = false }) {
  const bridge = path.join(ROOT, "bin", "bridge");
  const text = [
    `${CHECK} before this turn ends.`,
    ...(failed.length ? ["Ended badly:", ...failed.map(whatStarted.line)] : []),
    ...(open.length ? ["Still open on your task list:", ...plan.lines(open, items)] : []),
    `Finish or rerun each one now, or say in your reply${report ? " and report" : ""} why it's left. Mark items with your to-do tool or \`${bridge} plan done|skip <n>\`, then stop.`,
  ].join("\n");
  const what = [failed.length && `${failed.length} task(s) it started failed or cut off`, open.length && `${open.length} task-list item(s) open`].filter(Boolean).join(", ");
  tasks.appendEvent({ taskId: runId, name: "nudged", text: `ended a turn with ${what}` });
  try {
    jobs.startFollowup(runId, text, { config: store.readConfig(), role: "harness", label: "check" });
    return true;
  } catch {
    return false;
  }
}

/* ----------------------------------------------------------- agent errors */

/**
 * A turn its agent failed (its API refused or couldn't be reached, a login
 * ran out, the process died without an answer): the reply says why in the
 * agent's words, and the worker gets no nudge, since it didn't forget its
 * report. One that passes on its own (agents.transient) goes again once the
 * agent answers (`retries`, checked on the tick, agents.answers): as it was,
 * in the same session, when it failed before doing anything, else picked up
 * where it stopped. Nothing is filed for you meanwhile (status `retrying`).
 * Anything else, or one still failing after RETRY_CHECKS, is an
 * `agent-error` outcome with Resume in the Inbox.
 */
const RETRY_TICKS = [1, 2, 4, 10]; // ticks between checks, the last repeating: 30s, 1m, 2m, then 5m
const RETRY_CHECKS = 30; // about two hours of them
const retries = new Map(); // runId -> { agent, checks, next, why }
/** A retry to make (what's queued in the chat waits for it), or none. */
function arm(runId, r) {
  retries.set(runId, r);
  jobs.awaitAgent(runId, true);
  publishWatches();
}
function forget(runId) {
  retries.delete(runId);
  jobs.awaitAgent(runId, false);
  publishWatches();
}

/** The agent and label of a chat's last reply: the one that failed. */
function failedAgent(runId) {
  const run = store.loadRun(runId);
  const reply = run && [...run.messages].reverse().find((m) => m.role === "assistant");
  const agent = (reply && agents.AGENTS[reply.agent] && reply.agent) || "claude";
  return { agent, label: agents.AGENTS[agent].label, reply };
}

/** `gaveUp`: the retries ran out, with no turn failing now (not counted again in Settings › Health). */
function agentFailed(runId, result, { retry, gaveUp = false }) {
  const { agent, label } = failedAgent(runId);
  const why = oneLine(result.error || result.text, 300).replace(/\.+$/, "") || "no reason given";
  const was = retries.get(runId) || { checks: 0 };
  if (retry && was.checks < RETRY_CHECKS) arm(runId, { agent, checks: was.checks + 1, next: Date.now() + TICK * RETRY_TICKS[Math.min(was.checks, RETRY_TICKS.length - 1)], why });
  else {
    forget(runId);
    retry = false;
  }
  const text = retry ? `${label} failed: ${why}. Bridge runs the turn again once ${label} answers` : was.checks ? `${label} still fails after ${was.checks} checks: ${why}` : `${label} failed: ${why}`;
  const tag = { agent, ...(gaveUp ? { turn: false } : {}) };
  if (projects.isOrchestrator(runId)) {
    eventLine(runId, "outcome", `**agent-error** · ${text}`);
    tasks.appendEvent({ taskId: runId, name: "agent-error", status: retry ? "retrying" : "agent-error", text, ...tag });
  } else outcome(runId, "agent-error", { text, retry, tag });
  // What waited for the retry goes now that there's none.
  if (!retry) jobs.drain(runId);
}

/**
 * A turn that ended on its agent's usage limit, taken over by the next agent
 * that can (server/failover.js) when the chat fails over: resumed there, its
 * launch making the switch; what's queued stays behind it. False when it
 * doesn't fail over or no agent can take over.
 */
async function failsOver(runId, text) {
  const run = store.loadRun(runId);
  const { agent, label } = failedAgent(runId);
  const to = run && (await failover.after(run, agent));
  if (!to) return false;
  forget(runId);
  const note = `${label} hit its usage limit (${oneLine(text, 200)}), so you now run on ${failover.label(to.agent)}`;
  try {
    if (projects.isOrchestrator(runId)) await resume(runId, { note });
    else await relaunch(runId, `${note}.`, { event: false });
    // Only once it moved: a failover that fails leaves the stop to its caller's usage-limit.
    tasks.appendEvent({ taskId: runId, name: "usage-limit", text: oneLine(text, 300), agent });
    return true;
  } catch (e) {
    tasks.appendEvent({ taskId: runId, name: "failover-failed", text: e.message });
    return false;
  }
}

/** An orchestrator's chat started over (`/clear`, the app's Clear): no retry of what it held is left to run. */
function clear(runId) {
  jobs.clear(runId);
  forget(runId);
}

function eventLine(runId, phase, text) {
  const run = store.loadRun(runId);
  if (!run) return;
  const msg = store.appendMessage(run, { role: "event", phase, text: text.slice(0, 600) });
  store.saveRun(run);
  bus.broadcast("message", { runId, message: msg });
}

/** The tick's look at the retries due: one check per agent, then each chat's turn goes again. */
function checkRetries() {
  const asked = new Map();
  const ask = (agent) => {
    if (!asked.has(agent)) asked.set(agent, agents.answers(agent).catch(() => false));
    return asked.get(agent);
  };
  for (const [runId, r] of retries) {
    // Gone or archived: no retry, nor a watch shown for one, waits out its backoff.
    if (!store.loadRun(runId) || (tasks.readMeta(runId) || {}).archived) {
      forget(runId);
      continue;
    }
    // A turn running here ends it or sets the next (onJobEnd).
    if (r.checking || Date.now() < r.next || jobs.isRunning(runId)) continue;
    r.checking = true;
    ask(r.agent)
      .then(async (up) => {
        r.checking = false;
        if (retries.get(runId) !== r || jobs.isRunning(runId)) return;
        if (up) return again(runId, r);
        if (r.checks >= RETRY_CHECKS) return agentFailed(runId, { text: r.why }, { retry: false, gaveUp: true });
        r.next = Date.now() + TICK * RETRY_TICKS[Math.min(r.checks, RETRY_TICKS.length - 1)];
        r.checks++;
        publishWatches();
      })
      .catch((e) => {
        // It couldn't go again (busy, or cut since): it's yours, and what waited for it goes now.
        tasks.appendEvent({ taskId: runId, name: "retry-failed", text: e.message });
        const text = `${agents.AGENTS[r.agent].label} answers again, but its failed turn couldn't run again (${e.message})`;
        if (projects.isOrchestrator(runId)) eventLine(runId, "outcome", `**agent-error** · ${text}`);
        else outcome(runId, "agent-error", { text, tag: { agent: r.agent, turn: false } });
        forget(runId);
        jobs.drain(runId);
      });
  }
}

/** The failed turn, again: as it was when it did nothing (retry, same session), else carried on (resume). */
async function again(runId, r) {
  const { label, reply } = failedAgent(runId);
  // Nothing to run again: a turn since ended well, or the chat was cleared.
  if (!reply || reply.state !== "error") {
    forget(runId);
    return void jobs.drain(runId);
  }
  const note = `Retried automatically: ${label} answers again${r.why ? ` (it had failed: ${r.why})` : ""}`;
  // A turn with no prompt of its own (a relaunch that started the task again) is resumed too.
  let asWas = !(reply.steps || []).length;
  try {
    if (asWas) retryPlan(store.loadRun(runId), reply.id);
  } catch {
    asWas = false;
  }
  const tag = { auto: true, agent: r.agent };
  if (asWas) await retry(runId, { message: reply.id, note, tag });
  else await resume(runId, { note, tag });
  publishWatches();
}

/** A chat Bridge briefed with the report contract: not one imported from an agent's own history, nor a plain chat. */
const worker = (meta) => !!meta && meta.kind === "task" && !meta.imported;

/** A chat's last reply, as the transcript keeps it. */
function lastReply(runId) {
  const msgs = (store.loadRun(runId) || {}).messages || [];
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === "assistant") return String(msgs[i].text || "");
  return "";
}

/**
 * A chat without a report ended its turn asking you something (tasks.asking):
 * one Inbox question, whose answer goes back as its next message. Its next
 * turn, however it starts, supersedes it (`settleChatAsks`).
 */
function chatAsked(taskId, text) {
  const r = tasks.addDecision({ taskId, kind: "question", text, from: "chat" });
  if (r.duplicate) return;
  tasks.appendEvent({ taskId, name: "asked", text: oneLine(tasks.parseAsk(text).question, 300) });
  announce(taskId, "question", [tasks.parseAsk(text).question]);
  bus.broadcast("inbox", inbox());
  bus.runsChanged();
}

/** A new turn in a chat: what it asked at the end of its last one is moot. */
function settleChatAsks(runId) {
  if (tasks.closeTaskDecisions(runId, ["question"], "superseded", (d) => d.from !== "chat")) bus.broadcast("inbox", inbox());
}

/**
 * One notification for new Inbox items no outcome announces (the app's
 * `item`): the orchestrator's asks and to-dos, a chat's question. Each item
 * is announced once, when it's filed.
 */
function announce(taskId, kind, texts) {
  bus.broadcast("item", { taskId, kind, title: titleOf(taskId), texts: texts.map((t) => oneLine(t, 300)) });
}

/** Whether a task's checkout holds work worth a report: uncommitted changes or commits on its branch. */
async function hasWork(meta) {
  const dir = meta.worktree;
  if (!dir || !fs.existsSync(dir)) return false;
  const git = (args) => tasks.git(args, dir, 5000).catch(() => "");
  if (await git(["status", "--porcelain"])) return true;
  const base = meta.from || meta.base;
  return !!base && Number(await git(["rev-list", "--count", `${base}..HEAD`])) > 0;
}

/**
 * A turn of a worker relay covers ended on a plan nobody approved: still in
 * plan mode (its plan in its last reply: a Claude, Codex or Devin turn may
 * end without proposing one, and a proposed plan comes as ExitPlanMode,
 * approved mid-turn in stream.js), or on Cursor's createPlan in any mode
 * (asks.endsOnPlan: Cursor asks nobody headless, Bypass included). Relay
 * approves plans, so Bridge does: a plan-mode chat goes to its working mode,
 * the plan's record says relay approved it, Activity tags it Auto-handled by
 * Relay, and the next turn builds it. true once that turn is on its way;
 * "failed" when it couldn't start (all put back: the plan waits for you);
 * false when it isn't relay's, or there's no plan.
 */
function approvePlan(taskId, { msgId = "", mode = "" } = {}) {
  const run = store.loadRun(taskId);
  if (!run || !covered(taskId)) return false;
  const opts = store.jobOpts(store.readConfig(), run);
  const planning = mode === "plan" && opts.permissionMode === "plan";
  const m = msgId ? (run.messages || []).find((x) => x.id === msgId) : null;
  const step = m ? (planning ? (m.steps || []).filter((s) => s && s.name === "createPlan" && s.ask && s.ask.state === "asked").pop() : asks.endsOnPlan(m)) : null;
  if (!planning && !step) return false;
  const was = { mode: run.opts && run.opts.permissionMode, ask: step && { ...step.ask } };
  const to = planning ? jobs.workingMode(taskId, projectOf(taskId), opts.agent) : "";
  if (to) run.opts = { ...run.opts, permissionMode: to };
  if (step) Object.assign(step.ask, { state: "allowed", by: "relay", decidedAt: now() });
  store.saveRun(run);
  try {
    // Outside plan mode (Cursor's createPlan) nothing waits on a plan: stopping on the next one is a turn for nothing.
    const later = planning ? "" : " Build later asks straight away too: relay approves every plan, so none needs stopping for.";
    jobs.startFollowup(taskId, `[harness] Relay is on, so Bridge approved your plan. Build it now, then update your report.${later}`, { config: store.readConfig(), role: "harness", label: "plan approved", queue: true });
  } catch (e) {
    tasks.appendEvent({ taskId, name: "followup-failed", text: e.message });
    const back = store.loadRun(taskId);
    const again = back && step && (back.messages.find((x) => x.id === msgId) || { steps: [] }).steps.find((s) => s && s.ask && s.ask.id === step.ask.id);
    if (again) again.ask = was.ask;
    if (back && to) back.opts = { ...back.opts, permissionMode: was.mode };
    if (back) store.saveRun(back);
    return "failed";
  }
  bus.broadcast("run-updated", { runId: taskId });
  const title = step && step.ask.title ? oneLine(step.ask.title, 100) : "";
  const did = `approved the plan${title ? ` "${title}"` : ""}; ${to ? `building in ${require("./modes").nameOf(opts.agent || "claude", to)}` : "building it"}`;
  log(did, { taskId, extra: { handled: "relay", what: "plan", ask: title || "the plan", summary: did } });
  return true;
}

/* ----------------------------------------------------------------- stuck */

/** When Devin last wrote to a turn's session, by its own store: the stuck watch's second witness. */
const devinSeen = (t) => (t.agent === "devin" && t.session ? require("./history").devinActivity(t.session) : 0);

/* ------------------------------------------------------------ PR wakes */

/** A worker's PRs (every one it links: its report's, the chat's, ones added in the app), as store.prLinks gives them. */
const prsOf = (m) => store.prLinks(store.runSummary(m.id) || {}, m);

/** The automation that has Bridge wake a worker on its PRs (server/wake.js), as its project has it on: review, resolve, merge. */
function wakesOn(m) {
  const a = projects.automation((projects.get(projectOf(m.id)) || {}).auto);
  return ["review", "resolve", "merge"].filter((k) => a[k]);
}

/** A worker Bridge wakes on its PRs: one whose project has it review, resolve or merge, with a PR. */
function watchesPr(m) {
  if (!m || m.archived || projects.isOrchestrator(m.id) || !prsOf(m).length) return false;
  return wakesOn(m).length > 0;
}

/**
 * What the last look at the watched PRs found, for the app's background
 * strip (`watching`): runId -> [{ url, number, title, draft, checks, counts, review,
 * auto }], one per PR the feed has open (the ones a look can wake it on),
 * when (`at`, ms), and why it couldn't read the feed (`error`).
 */
let prWatch = { at: 0, error: "", runs: {} };
const UNREAD = "Couldn't read GitHub (gh signed out or offline)";

let prsLooking = false;
/** The tick's look at the watched workers' PRs, off the pulls feed's cache (the GitHub page's, refreshed a minute at most): one wake per event. */
async function checkPrs() {
  const watched = tasks.list().filter(watchesPr);
  if (prsLooking) return;
  if (!watched.length) {
    prWatch = { at: 0, error: "", runs: {} };
    return void publishWatches();
  }
  prsLooking = true;
  const norm = (u) => String(u || "").split(/[?#]/)[0].replace(/\/+$/, "").toLowerCase();
  try {
    const feed = await require("./sources").pulls();
    const byUrl = new Map([...(feed.mine || []), ...(feed.review || [])].map((p) => [norm(p.url), p]));
    const runs = {};
    for (const m of watched) {
      // Each open PR it links, watched on its own (`prSeen` per PR); a merged or closed one drops out.
      const prior = (tasks.readMeta(m.id) || {}).prSeen || {};
      const seen = {};
      const woke = [];
      const green = [];
      const auto = wakesOn(m);
      const relayed = covered(m.id, m);
      // Relay on and its report ready: passing checks are the orchestrator's cue to merge, not a turn for the worker.
      const merges = relayed && ["ready-for-review", "pushed-follow-up"].includes(m.status);
      for (const url of prsOf(m)) {
        const pr = byUrl.get(norm(url));
        if (!pr || pr.state !== "OPEN") continue;
        (runs[m.id] = runs[m.id] || []).push({ url, number: pr.number, title: pr.title || "", draft: !!pr.draft, checks: pr.checks || "", counts: pr.checkCounts || {}, review: pr.lastReview || null, decision: pr.review || "", auto });
        const was = prior[norm(url)];
        const r = wake.look(pr, was);
        const failed = () => r.news.some((n) => n.startsWith("checks failed"));
        if (failed() && !recent(was && was.optional, pr)) await rerunStarved(m, pr, was, r);
        if (failed()) await notRequired(m, pr, was, r);
        seen[norm(url)] = r.seen;
        if (r.news.length) (merges && r.news.every((n) => n.startsWith("checks passed")) ? green : woke).push({ pr, news: r.news });
      }
      if (JSON.stringify(seen) !== JSON.stringify(prior)) tasks.writeMeta(m.id, { prSeen: seen });
      if (green.length) {
        for (const w of green) tasks.appendEvent({ taskId: m.id, name: "pr-ready", text: `PR #${w.pr.number}: ${w.news.join("; ")}; told the orchestrator` });
        send(orchestratorFor(m.id), wake.ready(m.id, titleOf(m.id), green, { user: env.slackUserName }), { key: `checks:${m.id}` });
      }
      if (!woke.length) continue;
      for (const w of woke) tasks.appendEvent({ taskId: m.id, name: "pr-wake", text: `PR #${w.pr.number}: ${w.news.join("; ")}` });
      // One message for all its PRs. Mid-turn it waits for the turn's end, with whatever else is queued; idle, it starts one now.
      jobs.startFollowup(m.id, wake.text(woke, { merge: auto.includes("merge") && !relayed }), { config: store.readConfig(), role: "harness", label: "pr", queue: true });
    }
    prWatch = { at: Date.now(), error: feed.stale ? UNREAD : "", runs };
  } catch {
    // No gh login or offline: the next tick looks again. What it last saw stays, for the PRs each chat still links.
    const runs = {};
    for (const m of watched) {
      const linked = new Set(prsOf(m).map(norm));
      const kept = (prWatch.runs[m.id] || []).filter((p) => linked.has(norm(p.url)));
      if (kept.length) runs[m.id] = kept;
    }
    prWatch = { at: Date.now(), error: UNREAD, runs };
  } finally {
    prsLooking = false;
    publishWatches();
  }
}

/**
 * A PR whose failed checks are all CI jobs no runner picked up
 * (server/rerun.js): re-run, its "checks failed" dropped from the wake
 * (`r`, wake.look's, changed in place), and what was seen of its checks
 * kept, so the re-run's result is news.
 */
async function rerunStarved(m, pr, was, r) {
  const as = await accounts.ghEnv((projects.get(projectOf(m.id)) || {}).github).catch(() => ({}));
  const re = await rerun.retry(pr, was, as);
  if (!re) return;
  r.seen.final = (was && was.final) || "";
  r.news = r.news.filter((n) => !n.startsWith("checks failed"));
  if (re.pending) return;
  r.seen.reran = { head: pr.head, n: re.n, at: re.at };
  const names = [...new Set(re.jobs.map((j) => j.name))].join(", ");
  tasks.appendEvent({ taskId: m.id, name: "pr-rerun", text: `PR #${pr.number}: ${names} never got a runner; Bridge re-ran ${re.jobs.length === 1 ? "it" : "them"} (${re.n} of ${rerun.MAX} for this commit)` });
}

/** A PR's head and the feed's check counts: what a look at its required checks holds for until it moves. */
const tally = (pr) => {
  const c = pr.checkCounts || {};
  return `${pr.head}:${c.pass || 0}/${c.fail || 0}/${c.pending || 0}`;
};
// Counts can stand still while one check turns red and another green: the required ones are asked again after this anyway.
const REQUIRED_EVERY = 10 * TICK;
const recent = (o, pr, now = Date.now()) => !!o && o.at === tally(pr) && now - (o.t || 0) < REQUIRED_EVERY;

/**
 * A PR whose failed checks are none of them required (branch protection's):
 * nothing its worker can fix, so no "checks failed" for it. The wake waits
 * on the required ones instead, what was seen of its checks kept meanwhile so
 * a later look asks again, once the counts move or REQUIRED_EVERY has passed (`optional`, per head): passed
 * once they all pass (said once per head), failed if one fails, the same
 * head's too.
 */
async function notRequired(m, pr, was, r) {
  const last = r.seen.optional;
  let req = null;
  if (!recent(last, pr)) {
    const as = await accounts.ghEnv((projects.get(projectOf(m.id)) || {}).github).catch(() => ({}));
    req = await rerun.required(pr.url, as);
    // A read that failed keeps what the last one found, for the next look to ask again; with nothing found yet, it wakes as before.
    if (req && req.error && last) req = null;
    else if (!req || req.error || req.fail) return void delete r.seen.optional;
  }
  r.news = r.news.filter((n) => !n.startsWith("checks failed"));
  r.seen.final = (was && was.final) || "";
  if (!req) return;
  const passed = !req.pending;
  r.seen.optional = { at: tally(pr), t: Date.now(), passed: passed || !!(last && last.passed) };
  if (passed && !(last && last.passed) && !pr.draft) r.news.unshift(`checks passed (${req.pass} required; ${(pr.checkCounts || {}).fail || "some"} not required failed)`);
}

/**
 * What Bridge is watching for chats in the background (the app's strip over
 * the composer, docs/dev/chat.md): each watched open PR (`pr`, the last
 * look's, with `lookedAt`) and each failed turn waiting for its agent to
 * answer again (`retry`: `next` check in ms, `checks` of `max`), and an
 * overloaded Mac (`load`, server/load.js view: null while there's none),
 * and the heavy lane (`lane`, server/lane.js view: null while it's empty).
 * `every`: the tick. Stuck turns and schedules the app has already (the
 * Inbox, schedules).
 */
function watching() {
  if (env.demo) return require("./demo").watches(TICK);
  const pr = Object.entries(prWatch.runs).flatMap(([runId, list]) => list.map((p) => ({ runId, ...p })));
  // A retry whose turn is running again is that turn now, not a wait.
  const retry = [...retries].filter(([runId]) => !jobs.isRunning(runId)).map(([runId, r]) => ({ runId, agent: (agents.AGENTS[r.agent] || {}).label || r.agent, why: r.why || "", checks: r.checks, max: RETRY_CHECKS, next: r.next }));
  const l = lane.view();
  return { every: TICK, lookedAt: prWatch.at, error: prWatch.error, pr, retry, load: load.view(), lane: l.run.length || l.wait.length ? l : null };
}

let watchStamp = "";
/** The app hears `watches` when they change (each look moves `lookedAt` while a PR is watched). */
function publishWatches() {
  const w = watching();
  const s = JSON.stringify(w);
  if (s === watchStamp) return;
  watchStamp = s;
  bus.broadcast("watches", w);
}

/** The tick's look for turns that stopped moving (server/stuck.js), with each open call's own CPU from the load watch. */
function checkStuck() {
  const turns = jobs.turns().map((t) => ({ ...t, toolCpu: load.tool(t.runId), laneWait: lane.waiting(t.runId) }));
  const { raised, changed } = stuck.step(turns, Date.now(), devinSeen);
  for (const runId of raised) raiseStuck(runId);
  if (changed || raised.length) bus.broadcast("inbox", inbox());
  checkSleeps(turns);
}

/** A worker waiting in a long `sleep`: told once a turn to end it instead (server/nudge.js). */
function checkSleeps(turns) {
  for (const { t, seconds } of nudge.sleeps(turns.filter((x) => x.role !== "orchestrator"))) {
    nudge.mark(t, "sleep");
    const m = tasks.list().find((x) => x.id === t.runId);
    if (jobs.nudge(t.runId, nudge.sleepText(watchesPr(m)))) tasks.appendEvent({ taskId: t.runId, name: "nudged", text: `waiting in sleep ${seconds}: told to end the turn instead` });
  }
}

/* ----------------------------------------------------------------- load */

let loadLook = null; // the look under way
let loadAt = 0;
let loadTold = new Set(); // orchestrators told of the strain now on
/**
 * The tick's look at the Mac (server/load.js), at most every load.EVERY, and
 * only while a turn runs, a turn's leftovers wait, a turn is held for the
 * strain or Settings › Health is open; `force` (Health's read) looks now.
 * Turns held for a pause or the strain that may go, go first. A strain that
 * starts with Bridge's own sessions among the heaviest rides with their
 * orchestrators' next turn and nudges each heavy session once a turn; its
 * end rides too. One that lasts is an Inbox to-do (health.noteStrain).
 * Leftovers are stopped.
 */
async function checkLoad({ force = false } = {}) {
  jobs.recheck();
  const turns = jobs.turns();
  if (!force && !turns.length && !load.waiting() && !load.wanted() && !jobs.strainHeld().length) {
    if (load.reset()) publishWatches();
    return;
  }
  if (loadLook) return loadLook;
  if (!force && Date.now() - loadAt < load.EVERY - 25) return;
  loadAt = Date.now();
  loadLook = lookAtLoad(turns).finally(() => (loadLook = null));
  return loadLook;
}

async function lookAtLoad(turns) {
  try {
    const r = await load.look(turns.map((t) => ({ ...t, dir: (tasks.readMeta(t.runId) || {}).worktree || "" })));
    const v = load.view();
    if (r.cleared) {
      const s = load.stats();
      for (const orch of loadTold) jobs.ride(orch, nudge.clearedText(s), "load");
      loadTold = new Set();
    }
    if (v) {
      const heavy = load.heavies().filter((h) => !projects.isOrchestrator(h.runId));
      if (r.started && heavy.length) {
        const text = nudge.strainedText(v, heavy.slice(0, 4).map((h) => ({ ...h, title: titleOf(h.runId) })));
        const orchs = new Set(turns.filter((t) => t.role !== "orchestrator").map((t) => projects.orchestratorId(projectOf(t.runId))).filter((id) => store.loadRun(id)));
        for (const orch of orchs) jobs.ride(orch, text, "load");
        loadTold = orchs;
      }
      const byRun = new Map(turns.map((t) => [t.runId, t]));
      for (const h of heavy) {
        const t = byRun.get(h.runId);
        if (!t || !nudge.due(t, "load")) continue;
        nudge.mark(t, "load");
        if (jobs.nudge(t.runId, nudge.loadText(v, h))) tasks.appendEvent({ taskId: t.runId, name: "nudged", text: `the Mac is overloaded and this session uses ${h.cores} cores: told to run less at once` });
      }
    }
    for (const o of r.orphans) {
      const hit = await load.stop(o.procs);
      if (!hit.length) continue;
      const names = [...o.procs.filter((p) => hit.includes(p.pid)).reduce((m, p) => m.set(p.comm, (m.get(p.comm) || 0) + 1), new Map())].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(", ");
      tasks.appendEvent({ taskId: o.runId, name: "leftovers", text: `stopped ${hit.length} process${hit.length === 1 ? "" : "es"} left running after the turn ended: ${names} (pids ${hit.join(", ")})` });
    }
    if (v) health.noteStrain(load.health(), titleOf);
    if (r.cleared) jobs.recheck();
    publishWatches();
  } catch (e) {
    console.error("harness: load look failed:", e.message);
  }
}

/**
 * Settings › Health's This Mac (`GET /api/health` `mac`): a look now when
 * the last is older than a few seconds, and the watch kept looking while the
 * page stays open. Each chat says whether you paused it (`paused`) or it
 * waits for the strain (`held`); `hold` is the setting. Null before a look.
 */
async function mac() {
  if (env.demo) return require("./demo").mac();
  load.want();
  if (Date.now() - load.lookedAt() > 10_000) await checkLoad({ force: true });
  const held = new Set(jobs.strainHeld());
  const m = load.health([...new Set([...jobs.pausedIds(), ...held])]);
  if (!m) return null;
  return { ...m, hold: !!cfg().strainHold, held: held.size, chats: m.chats.map((c) => ({ ...c, paused: jobs.chatPaused(c.runId), held: held.has(c.runId) })) };
}

/** Health's Stop Leftovers: a chat's leftovers the reaper spared for listening, exact PIDs only. */
async function stopLeftovers(runId) {
  const procs = load.leftovers(runId);
  if (!procs.length) throw new Error("that chat has no leftover processes");
  const hit = await load.stop(procs);
  load.forget(runId, procs.map((p) => p.pid));
  if (!hit.length) throw new Error("its leftovers have already ended");
  const names = [...procs.filter((p) => hit.includes(p.pid)).reduce((m, p) => m.set(p.comm, (m.get(p.comm) || 0) + 1), new Map())].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(", ");
  tasks.appendEvent({ taskId: runId, name: "leftovers", text: `${env.slackUserName} stopped ${hit.length} leftover process${hit.length === 1 ? "" : "es"}: ${names} (pids ${hit.join(", ")})` });
  return { stopped: hit };
}

/** Health's Pause Turns and Resume Turns. */
function pauseChat(runId, on) {
  if (!store.runSummary(runId)) throw new Error("no such chat");
  const changed = jobs.pauseChat(runId, on);
  if (changed) tasks.appendEvent({ taskId: runId, name: on ? "paused" : "resumed", text: on ? `${env.slackUserName} paused its new turns` : `${env.slackUserName} let its turns start again` });
  return { paused: jobs.chatPaused(runId) };
}

/**
 * Stop a hung turn's command (Inbox › Stuck's Stop command): its own
 * processes, exact PIDs, so the call fails and the turn goes on.
 */
async function stopCommand(runId, turn = "") {
  const procs = stuck.hungProcs(runId, turn);
  if (!procs || !jobs.isRunning(runId)) throw new Error("that chat has no hung command");
  const hit = await load.stop(procs);
  if (!hit.length) throw new Error("its command has already ended");
  stuck.commandStopped(runId);
  tasks.appendEvent({ taskId: runId, name: "command-stopped", text: `${env.slackUserName} stopped its hung command (pids ${hit.join(", ")})` });
  bus.broadcast("inbox", inbox());
  return { stopped: hit };
}

/* ---------------------------------------------------------------- snags */

/** A worker's turn ended: its failed setup commands, against the other chats' (server/snags.js). */
function noteSnags(runId, startedAt = 0) {
  try {
    const run = store.loadRun(runId);
    if (!run) return;
    const since = Math.floor((startedAt || 0) / 1000) - 1;
    const steps = (run.messages || []).filter((m) => m.role === "assistant" && (m.ts || 0) >= since).flatMap((m) => m.steps || []);
    const project = projectOf(runId);
    const raised = snags.record({ project, runId, at: Date.now(), hits: snags.hits(steps) });
    for (const r of raised) {
      tasks.appendEvent({ taskId: runId, name: "snag", text: `${r.fp} failed in ${r.chats.length} chats` });
      if (covered(runId)) jobs.ride(orchestratorFor(runId), snags.text(r, { orchestrator: true }), `snag:${r.fp}`);
      else {
        const t = snags.text(r, { orchestrator: false });
        const added = tasks.addTodo({ key: tasks.todoKey(runId, t), text: t, taskId: runId, kind: "todo" });
        if (!added.duplicate) {
          announce(runId, "todo", [t]);
          bus.broadcast("inbox", inbox());
        }
      }
    }
  } catch (e) {
    console.error("harness: snags failed:", e.message);
  }
}

/**
 * A turn newly stuck, once: an event in Activity and one notification (the
 * app's `stuck`) or, for a worker relay covers, an OUTCOME to its
 * orchestrator instead, which can `bridge relaunch` it (unstick). Its turn
 * still runs, so nothing else changes: no status, chat line or Inbox ask.
 */
function raiseStuck(runId) {
  const s = stuck.get(runId);
  if (!s) return;
  const title = titleOf(runId);
  const on = covered(runId);
  tasks.appendEvent({ taskId: runId, name: "stuck", text: s.text, agent: s.agent });
  if (on) {
    stuck.relayed(runId);
    send(orchestratorFor(runId), relayText(runId, "stuck", { status: (tasks.readMeta(runId) || {}).status || "working", text: s.text, title }));
  }
  bus.broadcast("stuck", { taskId: runId, title, kind: s.kind, text: s.text, notify: !on });
}

/**
 * Resume a stuck turn (Inbox › Stuck's Resume, the orchestrator's `bridge
 * relaunch`): stopped, then picked up in the same session, the note ahead of
 * whatever waited behind it (jobs.interrupt).
 */
function unstick(runId, { note = "", by = "" } = {}) {
  const s = stuck.get(runId);
  if (!s || !jobs.isRunning(runId)) throw new Error("that chat isn't stuck");
  const who = by === "orchestrator" ? "the orchestrator" : env.slackUserName;
  const where = worker(tasks.readMeta(runId)) ? ": check the worktree's git status and your report, then continue toward the definition of done" : "";
  const poll = s.kind === "long" ? " If you were waiting on something (CI, a review), don't poll: say where it stands and end the turn." : "";
  stuck.resumed(runId);
  const out = jobs.interrupt(runId, `[harness] Your last turn was stuck (${s.text}), so ${who} stopped it. Pick up where you left off${where}.${poll}${note ? ` ${noteOf(note, by)}` : ""}`, { config: store.readConfig(), role: "harness", label: "resume" });
  if (by === "orchestrator" && covered(runId)) log("stopped a stuck turn and resumed it", { taskId: runId, by });
  else tasks.appendEvent({ taskId: runId, name: "resumed", text: `${who} stopped the stuck turn and resumed it` });
  bus.broadcast("inbox", inbox());
  return out;
}

/** A relaunch's note, said as whose it is: an orchestrator's isn't Bridge's own word. */
const noteOf = (note, by) => (note && by === "orchestrator" ? `The orchestrator's note: ${note}` : note);

/** Leave a stuck turn running (Dismiss): it isn't listed again until it ends. */
function dismissStuck(runId, turn = "") {
  if (!stuck.dismiss(runId, turn)) throw new Error("that chat isn't stuck");
  bus.broadcast("inbox", inbox());
  return { dismissed: true };
}

/* -------------------------------------------------------------- capacity */

// No cap on parallel workers: every task starts right away.
const workingCount = () => jobs.runningIds().filter((id) => !projects.isOrchestrator(id)).length;

/* -------------------------------------------------------------- follow-up */

/**
 * A message into a chat: the composer's, bin/bridge's and the approvals
 * page's (server/mobile.js). While a turn runs, `steer` hands it to that
 * turn, `interrupt` stops it and sends this next; any other send waits its
 * turn, behind the running one and whatever is already queued. A schedule's
 * run (server/schedules.js) comes here too, with its id.
 */
async function followup(id, raw, { mode = "", schedule = "", by = "", replace = "", withdraw = "", promote = "" } = {}) {
  // An orchestrator's correction to what it queued, before it goes: no second turn for the worker.
  if (withdraw || replace) return correct(id, String(withdraw || replace), withdraw ? null : String(raw || "").trim(), by);
  if (promote) return promoteQueued(id, String(promote), mode, by);
  const text = String(raw || "").trim();
  if (!text) throw new Error("empty follow-up");
  if (text.length > 20000) throw new Error("follow-up too long");
  // `/clear` in an orchestrator wipes its chat instead of reaching the agent.
  if (text === "/clear" && projects.isOrchestrator(id)) {
    clear(id);
    bus.runsChanged();
    return { cleared: true };
  }
  // `/compact` typed in the composer compacts for real, whatever the agent.
  const c = /^\/compact(?:\s+([\s\S]*))?$/.exec(text);
  if (c && !jobs.isRunning(id) && !jobs.held()) return { compacted: true, native: jobs.compact(id, { config: store.readConfig(), instructions: c[1] || "" }).native };
  const config = store.readConfig();
  // Acting on a worker, once it's accepted: what it reported so far is handled.
  const did = (out) => (projects.isOrchestrator(by) && acted(id), out);
  if (mode === "steer") return did(jobs.steer(id, text, { config, by }));
  if (mode === "interrupt") return did(jobs.interrupt(id, text, { config, by }));
  // A Slack-thread chat that was never started gets a worktree and a
  // brief first: whatever you type into it lands on an ordinary worker.
  const pre = store.loadRun(id);
  if (pre && !pre.setup && !store.hasSession(pre) && pre.channelId && pre.threadTs && !tasks.exists(id)) await prepareSlack(id, { words: text });
  const msg = did(jobs.startFollowup(id, text, { config, queue: true, by, ...(schedule ? { schedule, label: "schedule" } : {}) }));
  return { message: msg, queued: !!(msg && msg.queued), ...(msg && msg.queued ? { id: msg.id, held: msg.held, position: msg.position } : {}) };
}

/** Replace (`text`) or withdraw (null) a follow-up the orchestrator `by` queued and that hasn't gone out; in the chat's events. */
function correct(id, qid, text, by) {
  if (!by) throw new Error("only an orchestrator replaces or withdraws its own follow-up; the app edits the queue");
  if (text === "") throw new Error("empty follow-up");
  if (text && text.length > 20000) throw new Error("follow-up too long");
  if (!jobs.editQueued(id, qid, text, { by })) throw new Error(`no follow-up ${qid} of yours is queued in ${id}: it has gone out, or was never yours`);
  // Done once the queue changed: a log line that can't be written doesn't make it a failure.
  try {
    tasks.appendEvent({ taskId: id, name: text == null ? "followup-withdrawn" : "followup-replaced", text: text == null ? qid : `${qid}: ${oneLine(text, 200)}` });
  } catch {}
  return text == null ? { withdrawn: qid } : { replaced: qid, queued: true, id: qid };
}

/** Send a follow-up the orchestrator `by` queued now (`bridge queue <id> steer|now <qid>`): steered into the running turn, or sent next with the turn stopped (`interrupt`). Never one of yours. */
function promoteQueued(id, qid, mode, by) {
  if (!by) throw new Error("only an orchestrator sends its own queued follow-up on; the app's queue strip sends any");
  if (!["steer", "interrupt"].includes(mode)) throw new Error("promote a queued follow-up as steer or interrupt");
  const item = jobs.queueOf(id).find((m) => m.id === qid && m.by === by);
  if (!item) throw new Error(`no follow-up ${qid} of yours is queued in ${id}: it has gone out, or was never yours`);
  const out = mode === "steer" ? jobs.steerItem(id, qid, "", { by }) : jobs.interrupt(id, item.text, { config: store.readConfig(), id: qid });
  try {
    tasks.appendEvent({ taskId: id, name: "followup-promoted", text: `${qid} (${mode}): ${oneLine(item.text, 200)}` });
  } catch {}
  return { promoted: qid, ...out };
}

/* -------------------------------------------------------------- relaunch */

/** `tag`: its event's, for Bridge's own retry (rewind.resume). */
async function relaunch(taskId, note = "", { event = true, by = "", tag = null } = {}) {
  const did = (out) => (by === "orchestrator" && acted(taskId), out);
  if (jobs.isRunning(taskId) && stuck.get(taskId)) return did(unstick(taskId, { note, by }));
  if (jobs.isRunning(taskId)) throw new Error("that worker is running; send a follow-up instead");
  const run = store.loadRun(taskId);
  if (!run) throw new Error("unknown task");
  // An unstarted Slack-thread chat relaunches as its worker, before any meta
  // write would make it look set up.
  if (!store.hasSession(run) && !tasks.exists(taskId) && run.channelId) return spawnSlack(taskId);
  tasks.closeTaskDecisions(taskId, ["resume"], "answered");
  tasks.writeMeta(taskId, { nudged: false });
  if (event) tasks.appendEvent({ taskId, name: "relaunched", text: note || "", ...tag });
  // Any agent's session carries on with a note (another agent's gets a handoff);
  // with none at all the task starts over.
  if (!store.hasSession(run)) {
    return did(jobs.startTask(taskId, { config: store.readConfig(), note: "Relaunched." }));
  }
  const meta = tasks.readMeta(taskId) || {};
  return did(
    jobs.startFollowup(
      taskId,
      `[harness] You were interrupted (last state: ${meta.status || "unknown"}). Pick up where you left off: check the worktree's git status and your report, then continue toward the definition of done. ${noteOf(note, by)}`.trim(),
      { config: store.readConfig(), role: "harness", label: "relaunch" }
    )
  );
}

/* --------------------------------------------------------------- answers */

/**
 * Answer a decision. A question's answer goes back to its worker as a
 * follow-up in your words; "do it" on an action sends the worker to make
 * the call, which its own mode may still put to you.
 * `by`: "orchestrator" or "worker" from bin/bridge, "auto" from relay, ""
 * from the app, whose `todo` (Move to To-dos) closes it into your to-dos;
 * `dismiss` only closes it.
 */
async function decide(id, { answer = "", action = "answer", by = "", via = "" } = {}) {
  const d = tasks.decisions().find((x) => x.id === id);
  if (!d) throw new Error(`no such decision: ${id}`);
  // The orchestrator's asks and a chat's own are yours: no session answers
  // them, and the orchestrator only withdraws its own (you answered in its chat).
  if (by && d.from && !(action === "dismiss" && by === "orchestrator" && d.from === "orchestrator")) throw Object.assign(new Error(`${id} is ${env.slackUserName}'s to answer, in the Inbox`), { forbidden: true });
  if (action === "todo" && (by || !["question", "action"].includes(d.kind))) throw Object.assign(new Error(`only ${env.slackUserName} moves a question or approval to their to-dos`), { forbidden: true });
  // Settled stays settled: a dismissed ask is never answered after all.
  if (d.state !== "open" && d.state !== "deferred") throw Object.assign(new Error(`${id} is already ${d.state}`), { refused: true });
  // Relay never answers one that deletes, rewrites or publishes your data, or is your own call: you do, in the Inbox.
  if ((by === "auto" || by === "orchestrator") && !["dismiss", "defer"].includes(action) && covered(d.taskId) && ownCall(d)) {
    throw Object.assign(new Error(`${id} is ${env.slackUserName}'s own call (it deletes, rewrites or publishes their data, or the worker says so): ${env.slackUserName} answers it in the Inbox`), { forbidden: true });
  }
  const rec = await settle(d, { answer, action, by });
  if (by === "orchestrator" && (action === "answer" || action === "dismiss")) acted(d.taskId);
  // Move to To-dos: the ask closes and waits in your to-dos, to tick off later. A plain dismiss just closes it.
  if (action === "todo") tasks.addTodo({ key: `dismissed:${d.id}`, text: d.text, taskId: d.taskId, kind: d.kind, decisionId: d.id });
  // What's settled goes in Activity, tagged with who settled it. Put off or moved to your to-dos, it isn't settled:
  // only the orchestrator's putting off is logged, as before.
  if (action === "answer" || action === "dismiss") handled(d, { by, action, answer: rec.answer || answer, via });
  else if (action === "defer" && by === "orchestrator") {
    const did = `deferred "${oneLine(tasks.parseAsk(d.text).question, 100)}" to ${answer}`;
    if (covered(d.taskId)) log(did, { taskId: d.taskId, by });
    else tasks.appendEvent({ taskId: d.taskId, name: "deferred", text: `the orchestrator ${did}` });
  }
  return rec;
}

/** The orchestrator chat `by` names, or a 403: only an orchestrator files asks and to-dos for you. */
function orchestratorOf(by) {
  const run = store.loadRun(store.safeId(String(by || "")) || "-");
  if (!run || run.kind !== "orchestrator") throw Object.assign(new Error(`only an orchestrator puts asks and to-dos in ${env.slackUserName}'s Inbox`), { forbidden: true });
  return run.runId;
}

/**
 * The orchestrator's question for you (`bridge ask`), so it never lives only
 * in its reply: an Inbox question filed under its chat, options lettered A),
 * B)… as a report's are. Your answer goes back to its chat; relay and
 * sessions never answer it (decide). The same question still open is one item.
 */
function ask({ by, question, why = "", options = [] }) {
  const taskId = orchestratorOf(by);
  const q = oneLine(question, 500);
  if (!q) throw new Error("an ask needs a question");
  const opts = options.map((o) => oneLine(o, 300).replace(/^\(?[A-H][).:]\s+/, "")).filter(Boolean).slice(0, 8);
  const text = [q, why && `Why: ${oneLine(why, 1000)}`, ...opts.map((o, i) => `${"ABCDEFGH"[i]}) ${o}`)].filter(Boolean).join("\n");
  const r = tasks.addDecision({ taskId, kind: "question", text, from: "orchestrator" });
  if (!r.duplicate) {
    tasks.appendEvent({ taskId, name: "asked", text: q });
    announce(taskId, "question", [q]);
    bus.broadcast("inbox", inbox());
  }
  return r;
}

/**
 * A worker's message to its project's orchestrator (`bridge tell`): a
 * blocking question, an overlap, or what you asked it to say. It rides the
 * orchestrator's next turn, or with `now` wakes it. `from` is the worker the
 * server traced the call to. Capped per worker over a rolling hour, in meta
 * `tells`: TELL_MAX messages, TELL_WAKES of them waking it, so a worker and
 * the orchestrator answering each other run at most two round trips an hour.
 */
const TELL_MAX = 4;
const TELL_WAKES = 2;
const TELL_CHARS = 1000;
const HOUR = 3600 * 1000;
function tell(from, raw, { now = false } = {}) {
  const id = store.safeId(String(from || "")) || "";
  const run = id && store.runSummary(id);
  if (!run || projects.isOrchestrator(id) || !tasks.exists(id)) throw Object.assign(new Error("bridge tell is a worker's, from its own session: an orchestrator messages a worker with followup"), { status: 403 });
  if (run.archived) throw Object.assign(new Error("an archived chat tells nobody"), { status: 403 });
  const text = String(raw || "").trim();
  if (!text) throw new Error("tell needs a message");
  if (text.length > TELL_CHARS) throw new Error(`a message to the orchestrator is at most ${TELL_CHARS} characters: put the rest in your report`);
  const at = Date.now();
  const sent = ((tasks.readMeta(id) || {}).tells || []).filter((t) => t && at - t.at < HOUR);
  if (sent.length >= TELL_MAX) throw Object.assign(new Error(`you've messaged the orchestrator ${TELL_MAX} times this hour: put the rest in your report (Notes, or Open questions)`), { status: 429 });
  const wake = !!now && sent.filter((t) => t.wake).length < TELL_WAKES;
  const orch = orchestratorFor(id);
  const said = `[from worker ${id} · "${titleOf(id)}"]\n${text}`;
  if (wake) {
    if (!send(orch, said, { from: id })) throw new Error("the orchestrator couldn't take it: nothing was sent");
  } else jobs.ride(orch, said, `tell:${id}:${at}`, { from: id });
  tasks.writeMeta(id, { tells: [...sent, { at, ...(wake ? { wake: true } : {}) }] });
  tasks.appendEvent({ taskId: id, name: "told", text: oneLine(text, 200) });
  return { woke: wake, capped: !!now && !wake, left: TELL_MAX - sent.length - 1 };
}

/** Something only you can do, from the orchestrator (`bridge todo`): a to-do under its chat, until you tick it off. */
function todo({ by, text }) {
  const taskId = orchestratorOf(by);
  const t = String(text || "").trim().slice(0, 4000);
  if (!t) throw new Error("a to-do needs text");
  const r = tasks.addTodo({ key: tasks.todoKey(taskId, t), text: t, taskId, kind: "todo" });
  if (!r.duplicate) {
    tasks.appendEvent({ taskId, name: "todo", text: oneLine(t, 300) });
    announce(taskId, "todo", [t]);
    bus.broadcast("inbox", inbox());
  }
  return r;
}

/** Who approved an action request, as the worker is told: under relay the orchestrator's approval is its own. */
const approver = (by, relayed) => (relayed && by === "orchestrator" ? "The orchestrator" : env.slackUserName);

async function settle(d, { answer, action, by }) {
  const id = d.id;
  if (action === "dismiss" || action === "todo") return tasks.updateDecision(id, { state: "dismissed", ...(action === "todo" ? { toTodos: true } : {}), ...(by ? { by } : {}) });
  if (action === "defer") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(answer)) throw new Error("defer takes a date: YYYY-MM-DD");
    return tasks.updateDecision(id, { state: "deferred", deferUntil: answer });
  }
  if (d.kind === "resume") {
    await relaunch(d.taskId, answer);
    return tasks.updateDecision(id, { state: "answered", answer: answer || "resumed" });
  }
  const relayed = by === "auto" || (by === "orchestrator" && covered(d.taskId));
  const msg = d.from
    ? `[harness] ${env.slackUserName} answered in the Inbox:\n"""\n${d.text}\n"""\nAnswer, in ${env.slackUserName}'s words: ${answer}`
    : d.kind === "action"
      ? `[harness] ${approver(by, relayed)} approved your action request:\n"""\n${d.text}\n"""\n${answer ? `${approver(by, relayed)} adds: ${answer}\n` : ""}Make exactly this write now, then update your report.`
      : relayed
        ? `[harness] Relay is on, so ${by === "auto" ? "Bridge took the recommended option for" : "the orchestrator answered"} your open question:\n"""\n${d.text}\n"""\nAnswer: ${answer}\n\nContinue, then update your report.`
        : `[harness] ${env.slackUserName} answered your open question:\n"""\n${d.text}\n"""\nAnswer, in ${env.slackUserName}'s words: ${answer}\n\nContinue, then update your report.`;
  if (d.kind === "question" && !String(answer).trim()) throw new Error("an answer needs words");
  const out = jobs.startFollowup(d.taskId, msg, { config: store.readConfig(), role: "harness", label: d.kind === "action" ? "approved" : "answer", queue: true });
  const rec = tasks.updateDecision(id, { state: "answered", answer: answer || "approved", deliveredAs: out && out.queued ? "queued" : "started", ...(by ? { by } : {}) });
  bus.broadcast("inbox", inbox());
  return rec;
}

/**
 * The Inbox's bulk actions (its sidebar row's menu and the page's ⋯), on
 * exactly the items you confirmed: `ids` are decision ids and live prompts'
 * askIds, each judged again here, and nothing that arrived since is touched.
 *   approve      allows routine prompts once (`routine`); an outward or
 *                destructive write, a deletion and every action request
 *                stay for you, one by one
 *   deny         denies every live prompt and declines every action request
 *                (dismissed, as Decline does)
 *   recommended  answers each report question that has one recommended
 *                option with it (`pick`), as relay does
 * Counts what it did: `prompts` and `asks` acted on, `skipped` (not this
 * action's to take) and `gone` (already answered, or its session stopped).
 */
async function bulk(action, ids = []) {
  if (!["approve", "deny", "recommended"].includes(action)) throw new Error(`no such bulk action: ${action}`);
  const want = new Set(ids.map(String));
  const live = jobs.pendingPermissions().filter((p) => want.has(p.askId));
  const asks = tasks.openDecisions().filter((d) => want.has(d.id));
  const out = { prompts: 0, asks: 0, skipped: 0, gone: want.size - live.length - asks.length };
  const run = async (key, fn) => {
    try {
      await fn();
      out[key]++;
    } catch {
      out.gone++;
    }
  };
  for (const p of live) {
    if (action === "recommended" || (action === "approve" && !p.routine)) out.skipped++;
    else await run("prompts", () => jobs.answerAsk(p.runId, p.askId, { behavior: action === "approve" ? "allow" : "deny" }));
  }
  for (const d of asks) {
    const answer = action === "recommended" && !ownCall(d) && relay.pick(d.kind, tasks.parseAsk(d.text), { user: env.slackUserName });
    if (action === "deny" ? d.kind !== "action" : !answer) out.skipped++;
    else await run("asks", () => decide(d.id, answer ? { answer } : { action: "dismiss" }));
  }
  bus.broadcast("inbox", inbox());
  return out;
}

/* -------------------------------------------------------- status/catchup */

function status() {
  return tasks.list().filter((m) => !m.archived).map((m) => {
    const live = jobs.isRunning(m.id);
    const act = jobs.activity(m.id);
    const r = tasks.readReport(m.id);
    const notes = [];
    if (m.status === "working" && !live) notes.push("meta says working but no live job (lost?)");
    if (live && m.status !== "working") notes.push(`a job is live but status is ${m.status}`);
    return {
      id: m.id,
      kind: m.kind || "task",
      title: m.title || m.id,
      status: m.status,
      live,
      awaiting: !!(act && act.awaiting),
      idleSec: act ? Math.round((Date.now() - act.lastEventAt) / 1000) : null,
      tool: act ? act.tool : "",
      reportStatus: r ? r.parsed.status : "",
      tldr: r ? r.parsed.tldr.slice(0, 300) : "",
      pr: [r && r.parsed.fields.pr, m.prUrl].find((u) => /^https?:\/\//.test(u || "")) || "",
      repo: m.repo || "",
      worktree: m.worktree || "",
      branch: m.branch || "",
      queuedFollowups: jobs.pendingCount(m.id),
      notes,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
    };
  });
}

const OUTCOME_LEAD = new RegExp(`^(?:${[...NEEDS_YOU].join("|")}):\\s+(?=\\S)`);
function shownAsk(text) {
  const ask = tasks.parseAsk(text);
  const q = ask.question.replace(OUTCOME_LEAD, "");
  return { ...ask, question: q === ask.question ? q : q[0].toUpperCase() + q.slice(1) };
}

/** A question that is your own call (relay.yours): marked so when filed, or by the name you go by now. */
const ownCall = (d) => d.kind === "question" && (!!d.yours || relay.yours(tasks.parseAsk(d.text), { user: env.slackUserName }));

/** A question relay holds for its orchestrator, while relay still covers its chat. */
const held = (d) => !!d.heldBy && covered(d.taskId);

/**
 * A report's questions and action requests as the Inbox has them, in the
 * report's order (`GET /api/tasks/:id`, the Details panel's cards): each its
 * latest decision's id, state, answer and who settled it (`by`; `relay` when
 * relay held it or answered it, `held` while it still does), or null.
 */
function reportAsks(taskId, parsed) {
  const mine = tasks.decisions().filter((d) => d.taskId === taskId && !d.from);
  const find = (kind, text) => {
    const d = mine.findLast((x) => x.kind === kind && tasks.askText(x.text) === tasks.askText(String(text).slice(0, 4000)));
    if (!d) return null;
    const open = d.state === "open" || d.state === "deferred";
    return { id: d.id, state: d.state, answer: d.answer || "", by: d.by || "", relay: d.by === "auto" || (d.by === "orchestrator" && !!d.heldBy) || (open && held(d)), held: open && held(d), toTodos: !!d.toTodos };
  };
  return { questions: (parsed.questions || []).map((q) => find("question", q)), actions: (parsed.actions || []).map((a) => find("action", a)) };
}

function inbox() {
  const titles = new Map();
  const t = (id) => {
    if (!titles.has(id)) titles.set(id, titleOf(id));
    return titles.get(id);
  };
  // `pick`: the answer Answer All with Recommended sends, for a question with one recommended option.
  const open = tasks.openDecisions().map((d) => {
    const ask = shownAsk(d.text);
    return { ...d, ...ask, pick: (!ownCall(d) && relay.pick(d.kind, ask, { user: env.slackUserName })) || "", title: t(d.taskId) };
  });
  // Needs you: what waits on you. `relaying`: report questions the orchestrator is settling (held while relay is on).
  const decisions = open.filter((d) => !held(d));
  const relaying = open.filter(held);
  const todos = tasks.todos().filter((x) => !x.done).map((x) => ({ ...x, ...shownAsk(x.text), title: x.taskId ? t(x.taskId) : "" }));
  // Allow/deny prompts live sessions are blocked on, answered with POST /api/runs/:id/answer.
  const permissions = (env.demo ? require("./demo").permissions() : jobs.pendingPermissions()).map((p) => ({ ...p, title: p.title || t(p.runId) }));
  // Memory proposals waiting on approval, in every project.
  const memory = require("./memory").pending();
  // What Approve All would delete and merge away, for its confirmation.
  const memoryRemovals = require("./memory").removals(memory);
  // Turns that stopped moving (Inbox › Stuck); `relay`: its orchestrator has it.
  // `relay` only while relay still covers the chat: switched off, the turn is yours again.
  const stalled = (env.demo ? require("./demo").stuck() : stuck.list().map((s) => ({ ...s, relay: s.relay && covered(s.runId) }))).map((s) => ({ ...s, title: t(s.runId) }));
  return {
    decisions,
    relaying,
    todos,
    permissions,
    memory,
    memoryRemovals,
    stuck: stalled,
    counts: { decisions: decisions.length, todos: todos.length, permissions: permissions.length, memory: memory.length, stuck: stalled.filter((s) => !s.relay).length },
  };
}

/**
 * What an orchestrator's Summary and Explain cover: its own project's chats,
 * or every project's for Default's. An id that names no orchestrator of a
 * project that exists is refused, never widened to every project.
 */
function scopeOf(orchestrator) {
  const id = store.safeId(String(orchestrator || ""));
  if (!id || !projects.isOrchestrator(id)) throw new Error("no such orchestrator");
  const pid = id === projects.orchestratorId(projects.DEFAULT) ? projects.DEFAULT : id.slice("orchestrator-".length);
  const p = projects.get(pid);
  if (!p || projects.orchestratorId(pid) !== id) throw new Error("no such orchestrator");
  const run = ensureOrchestrator(pid);
  return pid === projects.DEFAULT ? { runId: run.runId, project: "", name: "every project" } : { runId: run.runId, project: pid, name: `the ${p.name} project` };
}

/** A filter for chat ids in `project`: an orchestrator by its id, any other chat by its summary; an unknown id is outside. */
function inProject(project) {
  const of = new Map(store.listRunSummaries().map((s) => [s.runId, s.project || projects.DEFAULT]));
  return (id) => {
    if (!id) return false;
    if (projects.isOrchestrator(id)) return projects.orchestratorId(project) === id;
    return of.get(id) === project;
  };
}

/** The catch-up since `since`: every project's, or one project's (`project`), filtered before anyone counts or trims it. */
function catchup(since, { project = "" } = {}) {
  const from = tasks.parseSince(since);
  const all = { since: from, ...inbox(), tasks: status().filter((s) => s.status !== "cleaned"), events: tasks.readEvents({ since: from }) };
  if (!project) return all;
  const mine = inProject(project);
  const decisions = all.decisions.filter((d) => mine(d.taskId));
  const todos = all.todos.filter((t) => mine(t.taskId));
  const permissions = all.permissions.filter((p) => mine(p.runId));
  const memory = all.memory.filter((m) => m.project === project);
  const stalled = all.stuck.filter((s) => mine(s.runId));
  return {
    since: from,
    project,
    decisions,
    relaying: all.relaying.filter((d) => mine(d.taskId)),
    todos,
    permissions,
    memory,
    memoryRemovals: require("./memory").removals(memory),
    stuck: stalled,
    counts: { decisions: decisions.length, todos: todos.length, permissions: permissions.length, memory: memory.length, stuck: stalled.filter((s) => !s.relay).length },
    tasks: all.tasks.filter((t) => mine(t.id)),
    events: all.events.filter((e) => mine(e.taskId)),
  };
}

/* ----------------------------------------------------------------- brief */

const SINCE = /^\d{1,3}[mhd]$/;
const doing = (t) => (t.awaiting ? ", waiting on you" : t.live ? `, live${t.tool ? `: ${t.tool}` : ""}` : "");
const ago = (t) => {
  const s = now() - (t || 0);
  return s < 5400 ? `${Math.max(1, Math.round(s / 60))}m` : s < 172800 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
};

/** A chat's own Summary: where its work stands. */
const STANDING = "Where does your work stand? In a few lines: what's done, what's in flight, what's waiting on me, and the links (PR, ticket, preview).";

/** Asked of a chat itself, as if typed in its composer (queued behind a running turn). */
async function askChat(id, text) {
  const out = await followup(id, text);
  return { runId: id, queued: !!out.queued };
}

/** A worker chat Summary or Explain asks about itself: never an orchestrator. */
function ownChat(runId) {
  const id = store.safeId(String(runId || ""));
  if (!id || projects.isOrchestrator(id) || !store.loadRun(id)) throw new Error("no such chat");
  return id;
}

/** Exactly one of a chat (`runId`) or an orchestrator, whose scope the answer covers. */
function oneTarget(orchestrator, runId) {
  if (orchestrator && runId) throw new Error("ask a chat or an orchestrator, not both");
  if (!orchestrator && !runId) throw new Error("name the chat or the orchestrator to ask");
}

const section = (title, rows) => (rows.length ? [`## ${title}`, ...rows, ""] : [`## ${title}`, "none", ""]);
const workerRow = (t) => `- ${t.id} [${t.status || "?"}${doing(t)}] ${oneLine(t.title, 80)}${t.pr ? ` ${t.pr}` : ""}${t.tldr ? `: ${oneLine(t.tldr, 200)}` : ""}`;
const waitingRow = (d) => `- ${d.id} (${d.kind}) ${oneLine(d.title, 80)}: ${oneLine(d.text, 200)}`;

/**
 * Summary (the app's button, `/brief`): the catch-up of the orchestrator's
 * scope (its project, or every project for Default's), gathered here and
 * handed to it in one turn, so it summarises what's already in front of it
 * instead of querying the harness first. Returns its id, and whether the
 * turn queued behind one already running. A chat's own (`runId`) asks it
 * where its work stands: one chat has no stretch of time to catch up on.
 */
async function brief({ since = "8h", orchestrator = "", runId = "", schedule = "" } = {}) {
  oneTarget(orchestrator, runId);
  if (runId) return askChat(ownChat(runId), STANDING);
  if (!SINCE.test(since)) throw new Error("since is like 3h, 45m or 2d");
  const scope = scopeOf(orchestrator);
  const c = catchup(since, { project: scope.project });
  const text = [
    `[harness] BRIEF ${env.slackUserName} asked for a Summary of ${scope.name} over the last ${since}. This is its current state, and only ${scope.name}'s; answer from it.`,
    "",
    ...section("Waiting on you", c.decisions.map(waitingRow)),
    ...section("To-dos", c.todos.map((t) => `- ${t.key}: ${oneLine(t.text, 200)}`)),
    ...section("Workers", c.tasks.map(workerRow)),
    ...section(`What happened (last ${since})`, c.events.slice(-40).map((e) => `- ${ago(e.at)} ago ${e.name} ${e.taskId}: ${oneLine(e.text, 160)}`)),
    `Brief ${env.slackUserName} in a few lines on ${scope.name} only: what needs them first (name the Inbox item or chat), where each live worker stands, then what moved. Skip what they can't act on.`,
  ].join("\n");
  const out = jobs.startFollowup(scope.runId, text, { config: store.readConfig(), role: "relay", label: "brief", queue: true, schedule });
  return { runId: scope.runId, queued: !!(out && out.queued) };
}

/* --------------------------------------------------------------- explain */

const EXPLAIN = `In this order: 1. What it is: 2-4 sentences a non-engineer follows (what's wrong or wanted, who hits it, why it matters). 2. Is there a PR: link, state, ready or not. 3. The fix: what changes in simple terms, then where in the code and any risk. 4. What users see change: each screen or state, before → after (or "nothing visible"). 5. Open questions, if any.`;

/** At most this many workers in an orchestrator's Explain, most recently moved first; `bridge sessions` has the rest. */
const EXPLAIN_MAX = 30;

/**
 * Explain (the app's button), asked as your message. A chat (`runId`)
 * explains itself: your Claude `/explain` skill or command when its folder
 * loads one, else the five parts built in. An orchestrator explains the work
 * in its scope (its project, or every project for Default's) from the
 * workers and asks gathered here, never a chat outside it.
 */
async function explain({ orchestrator = "", runId = "" } = {}) {
  oneTarget(orchestrator, runId);
  if (runId) {
    const id = ownChat(runId);
    const run = store.runSummary(id) || {};
    const link = run.linearUrl || run.permalink || (run.prUrls || [])[0] || "";
    const skill = (store.jobOpts(store.readConfig(), store.loadRun(id)).agent || "claude") === "claude" && require("./customize").hasClaudeCommand("explain", jobs.resolveWorkdir(store.loadRun(id)));
    return askChat(id, skill ? `/explain${link ? ` ${link}` : ""}` : `Explain this chat to me in plain language${link ? ` (${link})` : ""}. ${EXPLAIN}`);
  }
  const scope = scopeOf(orchestrator);
  const c = catchup("0m", { project: scope.project });
  const workers = [...c.tasks].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const more = workers.length > EXPLAIN_MAX ? [`(${workers.length - EXPLAIN_MAX} older not listed: \`${jobs.BRIDGE} sessions\`.)`, ""] : [];
  const text = [
    `[harness] EXPLAIN ${env.slackUserName} asked you to explain the work in ${scope.name} in plain language. This is its current state, and only ${scope.name}'s; answer from it, and read a chat with \`${jobs.BRIDGE} read <id>\` only where this isn't enough.`,
    "",
    ...section("Workers", workers.slice(0, EXPLAIN_MAX).map(workerRow)),
    ...more,
    ...section("Waiting on you", c.decisions.map(waitingRow)),
    `Explain ${scope.name} to ${env.slackUserName} so a non-engineer follows: for each piece of work, what it is and why it matters, whether a PR is open and ready, and what users will see change; then what's open or waiting on them. Only the work listed here; say so plainly if there's none.`,
  ].join("\n");
  const out = jobs.startFollowup(scope.runId, text, { config: store.readConfig(), role: "relay", label: "explain", queue: true });
  return { runId: scope.runId, queued: !!(out && out.queued) };
}

/* -------------------------------------------------------- memory cleanup */

/**
 * Memory › Clean up: a chat in the project's main checkout, on its agent for
 * workers, that reviews its memory and proposes deletes, trims, merges and a
 * new index (prompts/memory.md), each one yours to approve. One per project
 * at a time: while one is running, the button opens it.
 */
const cleaning = new Map(); // project id -> the cleanup being started, so a double click starts one

async function cleanMemory(projectId) {
  const p = projects.get(String(projectId || ""));
  if (!p) throw new Error(`no such project: ${projectId}`);
  const live = tasks.list().find((m) => m.memoryCleanup === p.id && !m.archived && (jobs.isRunning(m.id) || m.status === "new" || m.status === "working"));
  if (live) return { taskId: live.id, existing: true };
  if (cleaning.has(p.id)) return { taskId: (await cleaning.get(p.id)).taskId, existing: true };
  const brief = jobs.fill(fs.readFileSync(path.join(ROOT, "prompts", "memory.md"), "utf8"), { USER: env.slackUserName, PROJECT: p.name, DIR: require("./memory").dirOf(p.id) });
  const started = spawnTask({ repo: p.path, title: `Clean up ${p.name}'s memory`, brief, workspace: "local", meta: { memoryCleanup: p.id } });
  cleaning.set(p.id, started);
  try {
    return { taskId: (await started).taskId, existing: false };
  } finally {
    cleaning.delete(p.id);
  }
}

/* ---------------------------------------------------------------- boot */

const RESTARTED = "stopped by a server restart (the session didn't crash)";

/**
 * After a restart. Every child died with the old process, so a task still
 * marked `working` was lost mid-turn, and a report written while nobody
 * watched is caught up on.
 */
function recover() {
  ensureOrchestrator();
  // What relay held for an orchestrator no turn of which runs after the restart is yours; one the restart resumed (jobs.resumeHeld) settles its own at its turn's end.
  for (const orch of new Set(tasks.decisions().filter((d) => d.heldBy).map((d) => d.heldBy))) if (!jobs.isRunning(orch)) release(orch);
  for (const m of tasks.list()) {
    if (m.status === "cleaned" || m.archived) continue;
    const r = tasks.readReport(m.id);
    if (r && r.hash !== m.reportHash) {
      tasks.writeMeta(m.id, { reportHash: r.hash, nudged: false });
      outcome(m.id, "report", { parsed: r.parsed });
      // It stands instead of the retry the last server waited on: what was held behind that goes now.
      if (m.status === "retrying") {
        forget(m.id);
        jobs.drain(m.id);
      }
      continue;
    }
    // One a held follow-up already resumed (jobs.resumeHeld) wasn't lost.
    if (m.status === "working" && !jobs.isRunning(m.id)) outcome(m.id, "worker-gone", { text: `${RESTARTED}; resume it to continue`, resumed: `${RESTARTED}; relay resumed it automatically`, restart: true });
    // A retry the last server was waiting to make: its checks start over.
    else if (m.status === "retrying" && !jobs.isRunning(m.id)) {
      const { agent, reply } = failedAgent(m.id);
      arm(m.id, { agent, checks: 0, next: Date.now() + TICK, why: oneLine(reply && ((reply.error !== "error" && reply.error) || reply.text), 300) });
    }
  }
}

/* -------------------------------------------------------------- wiring */

// A failed lookup or rename must never prevent saving links or finishing a turn.
async function nameBranch(id) {
  if (await naming.rename(id, jobs.isRunning).catch(() => false)) bus.runsChanged();
}

/** An agent's CLI that never started (not found, or gone before its first word): the error log's. */
function spawnFailed(e) {
  if (e.restarting || !(e.why === "spawn failed" || (/^exit /.test(e.why) && !e.spoke))) return;
  const said = String(e.stderr || "").trim().split("\n").filter(Boolean).slice(-2).join(" ");
  errors.record({ kind: "spawn", source: (agents.AGENTS[e.agent] || {}).label || e.agent, message: `${e.why}${said ? `: ${said}` : ""}`, taskId: e.runId });
}

let started = false;
function start() {
  if (started) return;
  started = true;
  fs.mkdirSync(tasks.DIR, { recursive: true });
  const lookForCrashes = health.watch();
  jobs.events.on("end", spawnFailed);
  jobs.events.on("end", (e) => onJobEnd(e).then(() => {
    if (e.role !== "orchestrator" && e.why === "closed" && !e.result?.failed && e.kind !== "compact") return nameBranch(e.runId);
  }).catch((err) => {
    console.error("harness: job end handling failed:", err);
    errors.record({ kind: "harness", source: "turn end", error: err, taskId: e.runId });
  }));
  // An orchestrator done with its turns but kept open for background work: what relay held for it is yours now.
  jobs.events.on("idle", (e) => e.role === "orchestrator" && release(e.runId));
  jobs.events.on("start", (e) => e.role !== "orchestrator" && e.kind !== "compact" && settleChatAsks(e.runId));
  // A worker at work again reports again: its routine OUTCOME still queued for the orchestrator only rides along.
  jobs.events.on("start", (e) => {
    if (e.role === "orchestrator" || e.kind === "compact" || !covered(e.runId)) return;
    if (jobs.quietQueued(orchestratorFor(e.runId), `report:${e.runId}`)) tasks.appendEvent({ taskId: e.runId, name: "relay-quiet", text: "its report was still queued when it started again: no orchestrator turn of its own" });
  });
  // A live prompt relay took on its own (jobs.onAsk) goes in Activity.
  jobs.events.on("auto", (e) => {
    try {
      // A question or plan relay settled live is tagged Auto-handled by Relay, as one at a turn's end is.
      const tag = asks.asked(e.tool) ? { handled: "relay", what: asks.isPlan(e.tool) ? "plan" : "question", summary: e.text } : {};
      log(e.text, { taskId: e.runId, exact: true, extra: tag });
    } catch {}
  });
  load.restore();
  recover();
  let archivedAt = 0;
  // A job that throws is logged (Settings › Health), and the rest of the tick goes on.
  setInterval(() => {
    errors.guard("retries", checkRetries);
    errors.guard("stuck turns", checkStuck);
    errors.guard("load", checkLoad);
    errors.guard("pull requests", checkPrs);
    errors.guard("crash reports", lookForCrashes);
    // Every ten minutes, after a read of the pulls feed (its cache) so PR states are current; with no gh login or offline, PR chats wait.
    if (cfg().autoArchiveDays && Date.now() - archivedAt > 600_000) {
      archivedAt = Date.now();
      require("./sources")
        .pulls()
        .catch(() => {})
        .then(() => autoArchive())
        .catch(() => {});
    }
  }, TICK).unref();
}

module.exports = {
  start,
  publishWatches,
  clear,
  ensureOrchestrator,
  updateProject,
  importChat,
  spawnTask,
  spawnSlack,
  startSlack,
  spawnLinear,
  nameBranch,
  relaunch,
  followup,
  rewind,
  retry,
  fork,
  resume,
  dismissStuck,
  stopCommand,
  mac,
  stopLeftovers,
  pauseChat,
  decide,
  tickOff,
  untick,
  ask,
  todo,
  tell,
  bulk,
  cleanup,
  archive,
  autoArchive,
  safeCleanup,
  checkPrs,
  watching,
  worktreeState,
  status,
  inbox,
  reportAsks,
  release,
  titleOf,
  catchup,
  brief,
  explain,
  cleanMemory,
  merge,
  workingCount,
  // For server/rewind.js: Resume on a stuck turn.
  unstick,
};
