/**
 * Restarts that don't cut off running work. One asked for while turns run
 * waits for them, holding every new turn meanwhile (jobs.hold: queued, and
 * kept in data/held.json for the next server, which starts them), and goes
 * ahead once none is running, when it's forced, or after WAIT_MS regardless,
 * cutting off what still runs.
 *
 * Both ways to ask are POST /api/restart:
 *   - the app (Settings): this process exits once ready, and launchd
 *     (KeepAlive) starts the next one.
 *   - scripts/idle.js, for `npm start`/`npm restart` and Check for Updates:
 *     `{hold: true}` every second, and the script restarts the server itself
 *     once `ready`. A hold is a lease: a script that stops asking (^C) lets
 *     the held turns go, unless the app asked too.
 * A session asking (its `npm restart`) names itself in `except`, so the wait
 * isn't for its own turn.
 *
 * Also what a restart would apply: `stale` names server/ and .env when they
 * changed since this process started. prompts/ and hooks/ need none: they are
 * read fresh on every turn and tool call.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const env = require("./env");
const jobs = require("./jobs");
const bus = require("./bus");
const store = require("./store");
const projects = require("./projects");

const WAIT_MS = 10 * 60_000;
const LEASE_MS = 10_000;

let plan = null; // { since, deadline, exit, leaseUntil, forced, except: Set }
let timer = null;
let sent = "";

function title(runId) {
  const s = store.runSummary(runId) || {};
  if (s.kind === "orchestrator") return `${(projects.get(s.project || projects.DEFAULT) || {}).name || "Default"} orchestrator`;
  return String((s.task && s.task.title) || s.title || (s.who && s.who !== "Slack thread" ? s.who : s.text) || runId).replace(/\s+/g, " ").slice(0, 80);
}

const scripted = () => !!plan && plan.leaseUntil > Date.now();

/** The pending restart, or null: what it waits on, and whether it goes now. A
 *  session only waiting on its background work or a /loop runs no turn: it
 *  isn't waited for, and goes down with the server. */
function status() {
  if (!plan) return null;
  const awaiting = new Set(jobs.awaitingIds());
  const idle = new Set(jobs.waitingIds());
  const waiting = jobs.runningIds().filter((id) => !plan.except.has(id) && !idle.has(id)).map((runId) => ({ runId, title: title(runId), awaiting: awaiting.has(runId) }));
  const ready = plan.forced || !waiting.length || Date.now() >= plan.deadline;
  return { since: plan.since, deadline: plan.deadline, forced: plan.forced, scripted: scripted(), ready, waiting, held: jobs.heldCount() };
}

/** The `restart` part of /api/state and the `restart` event. */
const view = () => ({ plan: status(), stale: stale() });

function announce() {
  const v = view();
  // The deadline's countdown is the app's to draw: only a change is news.
  const key = JSON.stringify([v.stale, v.plan && { ...v.plan, waiting: v.plan.waiting.map((w) => [w.runId, w.awaiting]) }]);
  if (key === sent) return;
  sent = key;
  bus.broadcast("restart", v);
}

function tick() {
  if (!plan) return;
  const s = status();
  // A script that stopped asking, with the app not asking either.
  if (!s.scripted && !plan.exit) return cancel();
  announce();
  // The script restarts the server; asked by the app, this process goes,
  // and launchd starts the next one, which takes up what was held.
  if (s.ready && plan.exit && !s.scripted) {
    clearInterval(timer);
    console.log(`restarting${s.waiting.length ? `, cutting off ${s.waiting.map((w) => w.title).join(", ")}` : ""}`);
    setTimeout(() => {
      // What the sessions ran, so the next server stops what outlives them (server/load.js).
      require("./load").save();
      jobs.killAll();
      process.exit(0);
    }, 250);
  }
}

/**
 * Ask for a restart, or renew a script's hold (`renew`: null once it was
 * called off). `now` forces it; `except` is the asking session's own chat;
 * `wait` (seconds) moves the bound.
 */
function request({ now = false, hold = false, renew = false, except = "", wait = null } = {}) {
  const t = Date.now();
  if (!plan && renew) return null;
  if (!plan) {
    plan = { since: t, deadline: t + WAIT_MS, exit: false, leaseUntil: 0, forced: false, except: new Set() };
    jobs.hold(true);
    timer = setInterval(tick, 1000);
    timer.unref();
  }
  if (hold) plan.leaseUntil = t + LEASE_MS;
  else plan.exit = true;
  if (now) plan.forced = true;
  if (except && store.safeId(except)) plan.except.add(except);
  if (Number.isFinite(wait)) plan.deadline = plan.since + Math.min(Math.max(wait, 0), 3600) * 1000;
  const s = status();
  tick();
  return s;
}

/** Call a pending restart off: held turns start here. */
function cancel() {
  if (!plan) return false;
  plan = null;
  clearInterval(timer);
  jobs.hold(false);
  announce();
  return true;
}

/* ------------------------------------------------------------------ stale */

// What a restart applies: the server's own code, and .env, read once at boot.
const SOURCES = [
  ["server/", () => fs.readdirSync(__dirname).sort().map((f) => path.join(__dirname, f))],
  [".env", () => [env.ENV_FILE]],
];

const stats = (files) =>
  files
    .map((f) => {
      try {
        const st = fs.statSync(f);
        return `${f}:${st.size}:${st.mtimeMs}`;
      } catch {
        return `${f}:-`;
      }
    })
    .join("\n");

function digest(files) {
  const h = crypto.createHash("sha1");
  for (const f of files) {
    h.update(`${path.basename(f)}\0`);
    try {
      h.update(fs.readFileSync(f));
    } catch {}
  }
  return h.digest("hex");
}

const area = (list) => {
  const files = list();
  return { stamp: stats(files), hash: digest(files) };
};
const booted = SOURCES.map(([, list]) => area(list));
const seen = booted.map((b) => ({ ...b }));

/** The sources changed since this process started: ["server/", ".env"]. Hashed only when their stats move. */
function stale() {
  return SOURCES.filter(([, list], i) => {
    const files = list();
    const stamp = stats(files);
    if (stamp !== seen[i].stamp) seen[i] = { stamp, hash: digest(files) };
    return seen[i].hash !== booted[i].hash;
  }).map(([name]) => name);
}

module.exports = { request, cancel, status, view, announce, stale };
