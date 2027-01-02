/**
 * Stuck turns (Inbox › Stuck): a chat whose turn has stopped moving, looked
 * for on the harness's tick (every 30s, so well within the hour):
 *
 *   quiet   no event from its agent for 20 min with no tool call open, or
 *           60 min with one open: in two months of turns the longest silence
 *           between a tool's result and the model's next word was 7 min, and
 *           the longest tool call 45 min (a test run or CI wait ends sooner).
 *           Cursor's `await` on a background command says how long it
 *           blocks (`blockUntilMs`): 20 min past that
 *   long    3 h of the turn's own time: a call whose processes are at work
 *           (a build, a test run) or Cursor's `await` on a background command
 *           it started isn't counted, `quiet` and `hung` judge those; healthy
 *           Cursor turns on long local gates run 4 to 8 h. Polling (a `sleep`
 *           or a watch on CI) counts: the PR watch wakes a turn that ends
 *   hung    a tool call open whose own processes (the ones it started,
 *           server/load.js `tool`) have used no CPU for 15 min: a test run
 *           or a push that deadlocked. A wait (`sleep`, a `--watch`, `tail
 *           -f`, anywhere in the command) is left to `quiet`, and so is a
 *           call with no process
 *
 * Only time awake counts: each tick adds at most two ticks, so a Mac that
 * slept overnight wakes up to no stuck turns, and a hung call's quiet adds
 * up only over looks that are fresh.
 *
 * Messages waiting behind a turn don't make it stuck: they were queued to go
 * after it (an orchestrator's follow-up steers by default, read at the turn's next step).
 *
 * A turn waiting on you (a card),
 * a process only waiting on its background work and a stop under way are not
 * stuck. Activity is read from the agent's live events (jobs `lastEventAt`:
 * any line Claude Code, or Codex's, Cursor's or Devin's adapter, emits); a
 * quiet Devin turn is checked against Devin's own session store too
 * (`last_activity_at`, read-only, `witness`): one Devin wrote to meanwhile
 * isn't stuck.
 *
 * One per turn: raised once (the harness files the event, one notification
 * or, for a worker relay covers, an OUTCOME to its orchestrator), listed while
 * it holds, and left alone once dismissed or resumed, until the turn ends.
 */

const TICK = Number(process.env.BRIDGE_TICK_MS) || 30000;
// A minute at the 30s tick: tests scale every threshold down with BRIDGE_TICK_MS.
const MIN = TICK * 2;
const QUIET = 20 * MIN;
const QUIET_TOOL = 60 * MIN;
const LONG = 180 * MIN;
const HUNG = 15 * MIN;
// Commands that wait on purpose: no CPU is what they're meant to use.
const WAITS = /(^|[\s;&|(])(sleep|wait|watch|tail\s+-[fF])\b|\s--watch\b|\bgh\s+run\s+watch\b/;

const watch = new Map(); // runId -> what this turn has done since it was first seen
let lastTick = 0;

/** 25 min, 1 h, 3 h 10 min. */
function span(ms) {
  const m = Math.max(1, Math.round(ms / MIN));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}
const clock = (ms) => new Date(ms).toTimeString().slice(0, 5);

/** The open call's input, from its `raw` JSON (a step's detail stops at 200 characters); cut short, the raw text as its command. */
function input(last) {
  try {
    const x = JSON.parse(last.raw);
    if (x && typeof x === "object") return x;
  } catch {}
  return { command: String(last.raw || "").replace(/\\[nt]/g, " ") };
}

/**
 * The open call: its tool and input as the job keeps them (`tool`, `input`),
 * never a capped transcript's last step, which is an earlier call's; with
 * neither, the transcript's last step.
 */
function open(t) {
  if (!t.calls) return null;
  if (!t.tool) return t.last || null;
  const same = !t.input && t.last && t.last.name === t.tool;
  return { name: t.tool, raw: t.input || "", detail: (same && t.last.detail) || "" };
}

/** Cursor's wait on a background command the turn started. */
const awaits = (t) => !!open(t) && open(t).name === "await";

/** The open call waits on purpose: a wait command anywhere in it, or Cursor's `await`. */
function waiting(t) {
  const last = open(t);
  if (!last) return false;
  if (awaits(t)) return true;
  const c = input(last).command;
  return WAITS.test(`${Array.isArray(c) ? c.join(" ") : String(c || "")} ${last.detail || ""}`);
}

/** How long the turn may go without an event. */
function quietFor(t) {
  if (!t.calls) return QUIET;
  const block = awaits(t) ? Number(input(open(t)).blockUntilMs) || 0 : 0;
  return Math.max(QUIET_TOOL, block + QUIET);
}

/** Why a turn is stuck, or null. */
function judge(t, w) {
  if (t.awaiting || t.idle || t.stopping || t.laneWait) return null;
  if (t.calls && w.idle >= HUNG) return { kind: "hung", ms: w.idle };
  if (w.quiet >= quietFor(t)) return { kind: "quiet", ms: w.quiet };
  if (w.turn >= LONG) return { kind: "long", ms: w.turn };
  return null;
}

/**
 * One look at every running turn (`turns`: jobs.turns()). `witness(t)`: when
 * Devin last wrote to the turn's session, by its own store (ms, 0 unknown).
 * Answers the runs newly stuck, and whether the list changed.
 */
function step(turns, now = Date.now(), witness = () => 0) {
  const dt = lastTick ? Math.max(0, Math.min(now - lastTick, 2 * TICK)) : 0;
  lastTick = now;
  const raised = [];
  let changed = false;
  const live = new Set(turns.map((t) => t.runId));
  for (const [id, w] of watch) {
    if (live.has(id)) continue;
    watch.delete(id);
    changed = changed || shown(w);
  }
  for (const t of turns) {
    let w = watch.get(t.runId);
    if (!w || w.msgId !== t.msgId) {
      changed = changed || (!!w && shown(w));
      watch.set(t.runId, (w = { msgId: t.msgId, event: t.lastEventAt, quiet: 0, turn: 0, idle: 0, cpu: 0, procs: 0, toolAt: 0, startedAt: now, why: null }));
    }
    // A command waiting its turn in the heavy lane (server/lane.js) waits on purpose, like a card.
    const busy = t.awaiting || t.idle || t.stopping || t.laneWait;
    if (t.lastEventAt !== w.event) {
      w.event = t.lastEventAt;
      w.quiet = Math.max(0, Math.min(dt, now - t.lastEventAt));
    } else if (!busy) w.quiet += dt;
    idleness(w, t, busy, dt, now);
    // A poll's own processes may use CPU too: still polling.
    if (!busy && !awaits(t) && !(w.working && !waiting(t))) w.turn += dt;
    w.tool = t.tool;
    w.last = t.last;
    w.calls = t.calls;
    w.agent = t.agent;
    w.queued = t.queued.length;
    let why = judge(t, w);
    // Devin moved on its own record since its last event here: not stuck yet.
    if (why && why.kind === "quiet" && t.agent === "devin") {
      const seen = witness(t);
      if (seen) w.devinAt = seen;
      if (seen > t.lastEventAt + 1000) {
        w.quiet = Math.min(w.quiet, Math.max(0, now - seen));
        why = judge(t, w);
      }
    }
    w.why = why;
    if (why && !w.raisedAt && !w.dismissed && !w.resumed) {
      w.raisedAt = now;
      raised.push(t.runId);
    }
    // Listed or not, and its words: each minute it stays stuck reads anew.
    const said = shown(w) ? words(w) : "";
    if (said !== (w.said || "")) changed = true;
    w.said = said;
  }
  return { raised, changed };
}

// A look older than two of the load watch's own is stale: no quiet adds up on it.
const FRESH = 2 * Math.max(TICK, 1000) + 1000;

/**
 * How long the open call's own processes have used no CPU (`w.idle`):
 * `t.toolCpu` is the latest look's { at, procs, cpu (s), pids }. Starts over
 * when the call changes, a process comes or goes, or they used half a second.
 * `w.working`: since the look before, in the same call, they used half a
 * second (a poll loop's short-lived processes are gone before a look sums them).
 */
function idleness(w, t, busy, dt, now) {
  const c = t.toolCpu;
  if (busy || !t.calls || !c || now - c.at > FRESH) w.working = false;
  else if (c.at !== w.lookAt) {
    w.working = w.lookTool === t.toolAt && c.cpu - w.lookCpu >= 0.5;
    Object.assign(w, { lookAt: c.at, lookTool: t.toolAt, lookCpu: c.cpu });
  }
  if (busy || !t.calls || !c || waiting(t) || t.toolAt !== w.toolAt || c.procs !== w.procs || c.cpu - w.cpu >= 0.5 || c.cpu < w.cpu) {
    w.idle = 0;
    w.toolAt = t.toolAt;
    w.procs = c ? c.procs : 0;
    w.cpu = c ? c.cpu : 0;
  } else if (now - c.at <= FRESH) w.idle += dt;
  w.pids = c && t.calls ? c.pids : [];
}

const shown = (w) => !!w.why && !w.dismissed && !w.resumed;

/** What a stuck turn is doing, in words: "No output for 25 min since Bash came back". */
function words(w) {
  const { kind, ms } = w.why;
  const detail = w.last && String(w.last.detail || "").replace(/\s+/g, " ").trim();
  const last = w.last ? `${w.last.name}${detail ? ` (${detail.length > 60 ? `${detail.slice(0, 59)}…` : detail})` : ""}` : "";
  if (kind === "long") return `Running for ${span(ms)}${last ? `, ${w.calls ? "now in" : "last"} ${last}` : ""}`;
  if (kind === "hung") return `${last || "A tool call"} has used no CPU for ${span(ms)}`;
  const lead = `No output for ${span(ms)}`;
  const where = w.calls && last ? `, ${last} still running` : last ? ` since ${last} came back` : " since the turn started";
  return `${lead}${where}${w.agent === "devin" && w.devinAt ? `; Devin's own session last moved at ${clock(w.devinAt)}` : ""}`;
}

/** When it stopped moving, as a wall-clock time (ms). */
function since(w) {
  return w.why.kind === "quiet" ? w.event : w.why.kind === "hung" ? lastTick - w.idle : w.startedAt;
}

/** The stuck turns to show: `relay` once its orchestrator has been told. */
function list() {
  const out = [];
  for (const [runId, w] of watch) {
    if (!shown(w)) continue;
    out.push({ runId, turn: w.msgId, kind: w.why.kind, text: words(w), since: Math.floor(since(w) / 1000), at: Math.floor(w.raisedAt / 1000), agent: w.agent, queued: w.queued, relay: !!w.relay });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** A chat's stuck turn, if it shows (`turn`: the reply it is, when the caller names one; another turn is no match). */
function get(runId, turn = "") {
  const w = watch.get(runId);
  return w && shown(w) && (!turn || w.msgId === turn) ? { runId, turn: w.msgId, kind: w.why.kind, text: words(w), relay: !!w.relay, agent: w.agent } : null;
}

/** Its orchestrator was told (relay covers it): the tab shows it handled by relay. */
function relayed(runId) {
  const w = watch.get(runId);
  if (w) w.relay = true;
}

/** Leave it be (Dismiss): not listed again until the turn ends. False when it isn't stuck (or `turn` isn't the one that is). */
function dismiss(runId, turn = "") {
  const w = watch.get(runId);
  if (!w || !shown(w) || (turn && w.msgId !== turn)) return false;
  w.dismissed = true;
  return true;
}

/** Its turn is being stopped and resumed: off the list now. */
function resumed(runId) {
  const w = watch.get(runId);
  if (w) w.resumed = true;
}

/** A hung call's own processes ([{ pid, start }]), for Stop command; null when the turn (`turn`, when named) isn't hung. */
function hungProcs(runId, turn = "") {
  const w = watch.get(runId);
  return w && shown(w) && w.why.kind === "hung" && (!turn || w.msgId === turn) && w.pids.length ? w.pids : null;
}

/** Its hung command was stopped: off the list now; the turn goes on. */
function commandStopped(runId) {
  const w = watch.get(runId);
  if (!w) return;
  w.idle = 0;
  w.why = null;
  w.said = "";
}

/** The turn ended: true when it was listed. */
function ended(runId) {
  const w = watch.get(runId);
  watch.delete(runId);
  return !!w && shown(w);
}

module.exports = { step, list, get, relayed, dismiss, resumed, hungProcs, commandStopped, ended, span, MIN };
