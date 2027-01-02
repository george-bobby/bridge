/**
 * The heavy lane (`bridge lane -- <command>`): full test gates, release builds
 * and the like, from every session on this Mac, take a slot in one queue, so
 * parallel workers' gates queue instead of swapping the Mac to a crawl.
 *
 *   slots    `laneSlots` (Settings, 2 by default) run at once
 *   order    first come, first served; the first in line starts once a slot
 *            is free and the load watch (server/load.js) sees no strain from
 *            sessions, and always when nothing holds a slot
 *   entries  each is its bin/bridge process (pid and start time, from ps):
 *            one that has gone, holding a slot or waiting, is dropped at the
 *            next look, so a killed wait or a crashed gate frees its place
 *
 * bin/bridge waits in its own loop (a local call every few seconds, no model
 * call), runs the command in a process group of its own once let in, and
 * leaves when it ends. Kept in data/lane.json, so a restart keeps the order.
 * `decide` and `prune` are pure; `join`, `poll` and `leave` read ps.
 */

const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");

const env = require("./env");
const load = require("./load");
const { readJson, writeJson } = require("./text");

const FILE = () => path.join(env.dataDir, "lane.json");
const SLOTS = 2;
// A pid whose start time moved this much is another process that took the number.
const SAME_START = 3000;

const read = () => {
  const s = readJson(FILE(), null) || {};
  return { run: Array.isArray(s.run) ? s.run : [], wait: Array.isArray(s.wait) ? s.wait : [] };
};
const write = (s) => writeJson(FILE(), s);

/** `ps`'s elapsed time, `[[dd-]hh:]mm:ss`, in seconds. */
function seconds(s) {
  const [d, rest] = String(s).includes("-") ? String(s).split("-") : ["0", String(s)];
  return Number(d) * 86400 + rest.split(":").reduce((n, p) => n * 60 + Number(p), 0);
}

/** Every process's start time (ms) by pid, or null when ps didn't answer. */
const procs = (now = Date.now()) =>
  new Promise((resolve) =>
    execFile("ps", ["-A", "-o", "pid=,etime="], { timeout: 5000, maxBuffer: 16e6 }, (e, out) => {
      if (e) return resolve(null);
      const m = new Map();
      for (const line of String(out).split("\n")) {
        const [pid, etime] = line.trim().split(/\s+/);
        if (pid && etime) m.set(Number(pid), now - seconds(etime) * 1000);
      }
      resolve(m);
    }),
  );

/** `s` without the entries whose process has gone (`alive`: pid -> start ms). */
function prune(s, alive) {
  const here = (e) => alive.has(e.pid) && Math.abs(alive.get(e.pid) - e.born) < SAME_START;
  return { run: s.run.filter(here), wait: s.wait.filter(here) };
}

/** `s` with the first in line let in while a slot is free: under strain, only into an empty lane. */
function decide(s, { slots, strained }, now = Date.now()) {
  const run = [...s.run];
  const wait = [...s.wait];
  while (wait.length && run.length < slots && (!strained || !run.length)) run.push({ ...wait.shift(), started: now });
  return { run, wait };
}

/** The load watch's strain, with a session among its heavies: holding the lane only helps when sessions cause it. */
const strained = () => load.on() && load.heavies().length > 0;

const slotsOf = (config) => Math.min(8, Math.max(1, Math.round(Number(((config || {}).harness || {}).laneSlots)) || SLOTS));

// One look at a time: two joins at once must not both take the last slot.
let chain = Promise.resolve();
const serial = (fn) => {
  const next = chain.then(fn, fn);
  chain = next.catch(() => {});
  return next;
};

/** Drop the gone, let the next in, save: the state after. */
async function settle(change = (s) => s) {
  const alive = await procs();
  let s = change(read());
  if (alive) s = prune(s, alive);
  s = decide(s, { slots: slotsOf(require("./store").readConfig()), strained: strained() });
  write(s);
  return s;
}

/** Where entry `id` stands: run (its slot is held), wait (with how many ahead) or gone. */
function status(s, id) {
  const running = s.run.map((e) => ({ task: e.task, label: e.label }));
  if (s.run.some((e) => e.id === id)) return { id, state: "run", running };
  const i = s.wait.findIndex((e) => e.id === id);
  return i < 0 ? { id, state: "gone", running } : { id, state: "wait", ahead: i, running };
}

/** bin/bridge process `pid` (of task `task`) asks for a slot for `label`. */
const join = (task, { pid, label }) =>
  serial(async () => {
    const alive = await procs();
    const born = alive && alive.get(Number(pid));
    if (!born) throw new Error(`no process ${pid} on this Mac`);
    const id = crypto.randomBytes(6).toString("hex");
    const entry = { id, pid: Number(pid), born, task: String(task), label: String(label || "").slice(0, 200), at: Date.now() };
    return status(await settle((s) => ({ ...s, wait: [...s.wait, entry] })), id);
  });

/** Where `id` stands now: its wait loop asks every few seconds. */
const poll = (id) => serial(async () => status(await settle(), String(id)));

/** `id` is done (its command ended, or its wait was given up): the next may start. */
const leave = (id) => serial(async () => status(await settle((s) => ({ run: s.run.filter((e) => e.id !== id), wait: s.wait.filter((e) => e.id !== id) })), String(id)));

/** Whether task `task` has a command waiting for a slot: a wait the stuck watch doesn't count. */
const waiting = (task) => read().wait.some((e) => e.task === task);

/** The lane for the app and `bridge status`: what runs (since when) and what waits, in order. */
function view(config = require("./store").readConfig()) {
  const s = read();
  const row = (e) => ({ task: e.task, label: e.label, at: e.started || e.at });
  return { slots: slotsOf(config), run: s.run.map(row), wait: s.wait.map(row) };
}

module.exports = { SLOTS, prune, decide, slotsOf, join, poll, leave, waiting, view, seconds };
