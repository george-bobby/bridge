/**
 * Schedules: a prompt that runs at a set time or on a repeat, either as a
 * follow-up in a chat or as a new task in a project, on whatever agent that
 * chat or task runs on. The server owns the timers (it is the long-running
 * process that starts every turn), and a run goes through the same paths as
 * a message you send (harness.followup) or New task (harness.spawnTask), so
 * relay, the guard and permission modes apply as they do there.
 *
 * Kept in data/schedules.json. Times are local. A run is claimed (`nextAt`
 * moved on and saved) before it starts, so a restart never fires one twice.
 * Runs missed while the Mac slept or the server was down never stack: the
 * latest one runs when Bridge is back if it's under 12 hours late and nearer
 * its own time than the next run's (`plan`); otherwise it's logged as missed.
 * A run whose previous one is still going (running, or queued in its chat)
 * is skipped. The timer looks again at least every 30 seconds on the wall
 * clock, because Node's timers stand still while the Mac sleeps.
 */

const crypto = require("crypto");
const path = require("path");

const env = require("./env");
const bus = require("./bus");
const { clip, readJson, writeJson } = require("./text");

const FILE = path.join(env.dataDir, "schedules.json");
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** A missed run older than this is skipped, however long until the next. */
const GRACE = 12 * HOUR;
/** The longest the timer sleeps before looking at the wall clock again. */
const CHECK = 30_000;
const HISTORY = 20;
const MAX = 200;

/* ------------------------------------------------------------------- cron */

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MACROS = { "@yearly": "0 0 1 1 *", "@annually": "0 0 1 1 *", "@monthly": "0 0 1 * *", "@weekly": "0 0 * * 0", "@daily": "0 0 * * *", "@midnight": "0 0 * * *", "@hourly": "0 * * * *" };
const FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of the month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12, names: MONTHS },
  { name: "day of the week", min: 0, max: 7, names: DAYS },
];

function value(s, f) {
  const named = f.names ? f.names.indexOf(s) : -1;
  const v = named >= 0 ? named + f.min : /^\d+$/.test(s) ? Number(s) : NaN;
  if (!(v >= f.min && v <= f.max)) throw new Error(`${s} isn't a valid ${f.name} (${f.min}-${f.max})`);
  return v;
}

/** One field: `*`, `5`, `1-5`, `mon-fri`, `*\/15`, `5/15` (from 5 to the end), lists of those. */
function field(text, f) {
  const out = new Set();
  for (const part of text.split(",")) {
    const m = /^(\*|[a-z0-9]+(?:-[a-z0-9]+)?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`"${part}" isn't a valid ${f.name}`);
    const step = m[2] === undefined ? 1 : Number(m[2]);
    if (!step) throw new Error(`"${part}": a step is 1 or more`);
    const [a, b] = m[1] === "*" ? [] : m[1].split("-");
    const lo = m[1] === "*" ? f.min : value(a, f);
    const hi = m[1] === "*" ? f.max : b !== undefined ? value(b, f) : m[2] !== undefined ? f.max : lo;
    if (lo > hi) throw new Error(`"${part}" runs backwards`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

/** A five-field cron line (or @daily and friends) as sets of what matches. */
function parseCron(expr) {
  const raw = String(expr || "").trim().toLowerCase();
  const parts = (MACROS[raw] || raw).split(/\s+/).filter(Boolean);
  if (parts.length !== 5) throw new Error("a cron line has five fields: minute, hour, day of the month, month, day of the week");
  const [minute, hour, dom, month, dow] = parts.map((p, i) => field(p, FIELDS[i]));
  if (dow.delete(7)) dow.add(0);
  // Cron's rule: with both day fields restricted, either one matching will do.
  return { minute, hour, dom, month, dow, either: !parts[2].startsWith("*") && !parts[4].startsWith("*") };
}

const dayMatches = (c, d) => (c.either ? c.dom.has(d.getDate()) || c.dow.has(d.getDay()) : c.dom.has(d.getDate()) && c.dow.has(d.getDay()));
const wall = (t) => {
  const d = new Date(t);
  return d.getHours() * 60 + d.getMinutes();
};

/**
 * The first minute after `after` the spec matches, in local time, or null
 * within eight years. Steps forward through real time, so a clock change
 * can't send it backwards: a time a spring-forward skips doesn't run that
 * day, and one a fall-back repeats runs only the first time round.
 */
function nextCron(c, after) {
  let t = Math.floor(after / MIN) * MIN + MIN;
  const end = after + 8 * 366 * DAY;
  while (t <= end) {
    const d = new Date(t);
    if (!c.month.has(d.getMonth() + 1)) t = new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime();
    else if (!dayMatches(c, d)) t = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
    else if (!c.hour.has(d.getHours())) t += (60 - d.getMinutes()) * MIN;
    else if (!c.minute.has(d.getMinutes()) || wall(t - HOUR) === wall(t)) t += MIN;
    else return t;
  }
  return null;
}

/* ------------------------------------------------------------------ repeats */

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
const ALL_DOM = new Set(Array.from({ length: 31 }, (_, i) => i + 1));
const ALL_MONTHS = new Set(Array.from({ length: 12 }, (_, i) => i + 1));

function hm(time) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(time || "").trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error("a time is HH:MM, like 09:00");
  return [Number(m[1]), Number(m[2])];
}

function spec(w) {
  if (w.kind === "cron") return parseCron(w.cron);
  const [h, m] = hm(w.time);
  const days = w.kind === "weekdays" ? [1, 2, 3, 4, 5] : w.kind === "weekly" ? w.days : EVERY_DAY;
  return { minute: new Set([m]), hour: new Set([h]), dom: ALL_DOM, month: ALL_MONTHS, dow: new Set(days), either: false };
}

/**
 * When a repeat next runs after `after` (ms), or null when it never will
 * again (a one-off that has run). Every N hours counts on the wall clock from
 * its anchor (`from`), each run from the anchor itself, so "every 2 hours
 * from 9:00" stays on odd hours across a clock change.
 */
function next(w, after) {
  if (w.kind === "once") return w.at > after ? w.at : null;
  if (w.kind === "hours") {
    const a = new Date(w.from);
    const at = (k) => new Date(a.getFullYear(), a.getMonth(), a.getDate(), a.getHours() + k * w.every, a.getMinutes()).getTime();
    let k = Math.max(0, Math.floor((after - w.from) / (w.every * HOUR)) - 2);
    while (at(k) <= after) k++;
    return at(k);
  }
  return nextCron(spec(w), after);
}

/**
 * What's due at `now`: `run` is the occurrence to start (null: none, it was
 * too late), `missed` how many went by without running (the latest of them
 * at `missedAt`), `nextAt` the one after. Null when nothing is due.
 */
function plan(s, now) {
  if (s.paused || s.nextAt == null || s.nextAt > now) return null;
  let last = s.nextAt;
  let n = next(s.when, last);
  let missed = 0;
  let missedAt = null;
  while (n != null && n <= now) {
    if (++missed > 10_000) return { run: null, missed, missedAt: last, nextAt: next(s.when, now) };
    missedAt = last;
    last = n;
    n = next(s.when, last);
  }
  const fresh = now - last < Math.min(GRACE, n == null ? Infinity : (n - last) / 2);
  return fresh ? { run: last, missed, missedAt, nextAt: n } : { run: null, missed: missed + 1, missedAt: last, nextAt: n };
}

/* -------------------------------------------------------------- validation */

const KINDS = ["once", "daily", "weekdays", "weekly", "hours", "cron"];
const timeOf = (t) => hm(t).map((v) => String(v).padStart(2, "0")).join(":");

/** A repeat as the app sends it, checked and normalized; `from` anchors every N hours at today's time. */
function cleanWhen(w, now) {
  w = w && typeof w === "object" ? w : {};
  const kind = String(w.kind || "");
  if (kind === "once") {
    const at = Math.round(Number(w.at) / 1000) * 1000;
    if (!Number.isFinite(at) || at <= now) throw new Error("pick a time that hasn't passed yet");
    return { kind, at };
  }
  if (kind === "daily" || kind === "weekdays") return { kind, time: timeOf(w.time) };
  if (kind === "weekly") {
    const days = [...new Set((Array.isArray(w.days) ? w.days : []).map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort();
    if (!days.length) throw new Error("pick at least one day");
    return { kind, days, time: timeOf(w.time) };
  }
  if (kind === "hours") {
    const every = Number(w.every);
    if (!Number.isInteger(every) || every < 1 || every > 24) throw new Error("every 1 to 24 hours");
    const time = timeOf(w.time);
    const [h, m] = hm(time);
    const d = new Date(now);
    return { kind, every, time, from: new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m).getTime() };
  }
  if (kind === "cron") {
    const cron = String(w.cron || "").trim().replace(/\s+/g, " ");
    if (cron.length > 120) throw new Error("that cron line is too long");
    if (nextCron(parseCron(cron), now) == null) throw new Error("that cron line never runs");
    return { kind, cron };
  }
  throw new Error(`repeat is one of ${KINDS.join(", ")}`);
}

/** The same repeat, whatever its anchor: an edit that keeps it keeps its runs (and a one-off that ran stays valid). */
const sameWhen = (a, b) => !!a && !!b && ["kind", "at", "time", "every", "cron"].every((k) => a[k] === b[k]) && JSON.stringify(a.days || null) === JSON.stringify(b.days || null);

function cleanTarget(t) {
  t = t && typeof t === "object" ? t : {};
  const store = require("./store");
  const projects = require("./projects");
  if (t.kind === "chat") {
    const runId = store.safeId(String(t.runId || ""));
    const run = runId && store.runSummary(runId);
    if (!run) throw new Error("no such chat");
    if (run.archived) throw new Error("that chat is archived");
    return { kind: "chat", runId };
  }
  if (t.kind === "task") {
    const project = String(t.project || projects.DEFAULT);
    if (!projects.get(project)) throw new Error(`no such project: ${project}`);
    const o = store.sanitizeJobOpts({ agent: t.agent, agentModel: t.model });
    return { kind: "task", project, workspace: t.workspace === "local" ? "local" : "worktree", ...(o.agent ? { agent: o.agent } : {}), ...(o.agent && o.agentModel ? { model: o.agentModel } : {}) };
  }
  throw new Error("a schedule follows up a chat or starts a task");
}

/** A name from the prompt's first line, cut at a word. */
function nameFrom(prompt) {
  const line = (String(prompt).split("\n").find((l) => l.trim()) || "Schedule").trim().replace(/\s+/g, " ");
  return line.length <= 60 ? line : `${clip(line, 61).replace(/\s+\S*$/, "")}…`;
}

/** The fields a create or an edit sets, checked against what's there. */
function clean(input, prev, now) {
  const out = {};
  const has = (k) => !prev || input[k] !== undefined;
  if (has("prompt")) {
    const p = String(input.prompt || "").trim();
    if (!p) throw new Error("a schedule needs a prompt");
    if (p.length > 20000) throw new Error("prompt too long");
    out.prompt = p;
  }
  if (has("name") || out.prompt) out.name = String(input.name === undefined && prev ? prev.name : input.name || "").replace(/\s+/g, " ").trim().slice(0, 80) || nameFrom(out.prompt || prev.prompt);
  if (has("target")) out.target = cleanTarget(input.target);
  if (has("when") && !(prev && sameWhen(input.when, prev.when))) out.when = cleanWhen(input.when, now);
  if (input.paused !== undefined) out.paused = input.paused === true;
  return out;
}

/* ------------------------------------------------------------------- store */

let all = null;

function load() {
  if (all) return all;
  const raw = readJson(FILE, null);
  all = (raw && Array.isArray(raw.schedules) ? raw.schedules : []).filter((s) => s && s.id && s.prompt && s.when && s.target);
  const now = Date.now();
  for (const s of all) {
    s.paused = s.paused === true;
    // Written without one (the demo's): due from now on.
    if (s.nextAt === undefined) s.nextAt = s.paused ? null : next(s.when, now);
  }
  return all;
}

const list = () => load().map((s) => ({ ...s }));

function save() {
  writeJson(FILE, { schedules: load() });
  bus.broadcast("schedules", { schedules: list() });
  arm();
}

function find(id) {
  const s = load().find((x) => x.id === id);
  if (!s) throw Object.assign(new Error("no such schedule"), { missing: true });
  return s;
}

function create(input = {}) {
  if (load().length >= MAX) throw new Error(`at most ${MAX} schedules`);
  const now = Date.now();
  const s = { id: `s-${crypto.randomBytes(4).toString("hex")}`, ...clean(input, null, now), createdAt: now, updatedAt: now, last: null, history: [] };
  s.paused = input.paused === true;
  s.nextAt = s.paused ? null : next(s.when, now);
  load().push(s);
  save();
  return { ...s };
}

/** An edit: a new repeat, or a resume, counts from now (what a pause skipped doesn't run). */
function update(id, patch = {}) {
  const s = find(id);
  const now = Date.now();
  const change = clean(patch, s, now);
  const when = change.when || s.when;
  const paused = change.paused === undefined ? !!s.paused : change.paused;
  const resumed = !!s.paused && !paused;
  let nextAt = s.nextAt;
  if (paused) nextAt = null;
  else if (change.when || resumed) nextAt = next(when, now);
  if (!paused && nextAt == null && when.kind === "once" && (resumed || change.when)) throw new Error("that time has passed: pick a new one");
  Object.assign(s, change, { paused, nextAt, updatedAt: now });
  save();
  return { ...s };
}

function remove(id) {
  find(id);
  all = load().filter((s) => s.id !== id);
  save();
  return true;
}

/** The next three runs of a repeat the editor is showing. */
function preview(w) {
  const now = Date.now();
  const c = cleanWhen(w, now);
  const out = [];
  for (let t = now; out.length < 3; ) {
    t = next(c, t);
    if (t == null) break;
    out.push(t);
  }
  return out;
}

/* -------------------------------------------------------------------- runs */

const firing = new Set();
const halt = (message) => Object.assign(new Error(message), { pause: true });
const BRIEF = /^\/brief(?:\s+(\d{1,3}[mhd]))?$/;

/** Its previous run is still going: the turn it started runs or waits in the chat's queue, or the worker it started is running. */
function busy(s) {
  const jobs = require("./jobs");
  if (firing.has(s.id)) return true;
  if (s.target.kind === "chat") return jobs.scheduleBusy(s.target.runId, s.id);
  return !!s.runId && jobs.isRunning(s.runId);
}

/** Run now: once, at once; a one-off runs now instead of at its time. */
async function runNow(id) {
  const s = find(id);
  if (busy(s)) throw Object.assign(new Error("its last run is still going"), { busy: true });
  if (s.when.kind === "once") s.nextAt = null;
  return { run: await fire(s, Date.now(), { manual: true }), schedule: { ...find(id) } };
}

async function fire(s, at, { manual = false } = {}) {
  if (busy(s)) return record(s, { at, result: "skipped", note: "its last run was still going", manual });
  firing.add(s.id);
  try {
    const out = s.target.kind === "chat" ? await followUp(s) : await newTask(s, at);
    return record(s, { at, manual, ...out });
  } catch (e) {
    return record(s, { at, manual, result: "failed", note: clip(String(e.message || e), 300) }, { pause: !!e.pause });
  } finally {
    firing.delete(s.id);
  }
}

/** A follow-up in its chat, queued behind a turn that runs; `/brief [since]` in an orchestrator is its Summary. */
async function followUp(s) {
  const store = require("./store");
  const harness = require("./harness");
  const id = s.target.runId;
  const run = store.runSummary(id);
  if (!run) throw halt("paused: the chat is gone");
  if (run.archived) throw halt("paused: the chat was archived");
  const b = require("./projects").isOrchestrator(id) && BRIEF.exec(s.prompt);
  const out = b ? await harness.brief({ since: b[1] || "8h", orchestrator: id, schedule: s.id }) : await harness.followup(id, s.prompt, { schedule: s.id });
  return { result: out.held ? "held" : out.queued ? "queued" : "started", runId: id };
}

/** A new worker in its project, titled with the run's date. */
async function newTask(s, at) {
  const projects = require("./projects");
  const p = projects.get(s.target.project);
  if (!p) throw halt("paused: its project was removed");
  const agent = s.target.agent || "";
  const model = agent && s.target.model ? { [agent === "claude" ? "model" : "agentModel"]: s.target.model } : {};
  const d = new Date(at);
  const stamp = d.toLocaleDateString("en-US", { month: "short", day: "numeric" }) + (["hours", "cron"].includes(s.when.kind) ? ` ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}` : "");
  const out = await require("./harness").spawnTask({
    repo: p.path || projects.rootDir(),
    title: `${s.name} · ${stamp}`,
    brief: s.prompt,
    workspace: s.target.workspace === "local" ? "local" : "",
    opts: { ...(agent ? { agent } : {}), ...model },
    schedule: s.id,
  });
  return { result: out.state === "held" ? "held" : "started", runId: out.taskId };
}

/** A run's line in its history (newest first); the schedule may have gone meanwhile. */
function record(s, entry, { pause = false } = {}) {
  const e = { at: entry.at, ranAt: Date.now(), result: entry.result, ...(entry.runId ? { runId: entry.runId } : {}), ...(entry.note ? { note: entry.note } : {}), ...(entry.manual ? { manual: true } : {}) };
  const cur = load().find((x) => x.id === s.id);
  if (!cur) return e;
  cur.last = e;
  cur.history = [e, ...(cur.history || [])].slice(0, HISTORY);
  if (entry.runId) cur.runId = entry.runId;
  if (pause) Object.assign(cur, { paused: true, nextAt: null });
  save();
  return e;
}

/** Start what's due at `now` and log what was missed. Each is claimed and saved before it starts. */
function tick(now = Date.now()) {
  for (const s of load()) {
    const p = plan(s, now);
    if (!p) continue;
    s.nextAt = p.nextAt;
    if (p.missed) {
      const e = { at: p.missedAt, ranAt: now, result: "missed", note: `${p.missed > 1 ? `${p.missed} runs` : "missed"} while the Mac slept or Bridge was down` };
      s.history = [e, ...(s.history || [])].slice(0, HISTORY);
      if (p.run == null) s.last = e;
    }
    save();
    if (p.run != null) fire(s, p.run).catch((e) => console.error(`schedule ${s.id}:`, e.message));
  }
}

let timer = null;
let started = false;

/** Sleep until the soonest run, but never past CHECK: the wall clock moves on while the Mac sleeps and timers don't. */
function arm() {
  if (!started) return;
  clearTimeout(timer);
  const soon = load().reduce((m, s) => (!s.paused && s.nextAt != null ? Math.min(m, s.nextAt) : m), Infinity);
  timer = setTimeout(
    () => {
      try {
        tick();
      } catch (e) {
        console.error("schedules:", e.message);
      }
      arm();
    },
    Math.max(200, Math.min(CHECK, soon - Date.now()))
  );
  timer.unref();
}

/** At boot, after held turns and recovery: what came due while the server was down, then the timer. */
function start() {
  if (started) return;
  started = true;
  tick();
  arm();
}

module.exports = { parseCron, next, plan, list, create, update, remove, preview, runNow, tick, start, FILE };
