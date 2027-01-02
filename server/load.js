/**
 * The Mac under the sessions (harness.checkLoad, on the tick): one `ps` per
 * look, while a turn runs, leftovers wait, a turn is held for the strain or
 * Settings › Health is open (`want`), never while Bridge is idle.
 *
 *   strain     load at 1.5x the cores, or macOS memory pressure at warn or
 *              worse, on two looks running; over once load is under the
 *              cores and pressure normal on two looks. Each session's tree
 *              (its agent's descendants, as server/caller.js walks them) is
 *              summed, so the heaviest are named, with the processes outside
 *              every session that weigh most (Spotlight, a backup agent)
 *   tool CPU   the CPU time of the processes an open tool call started (born
 *              after it opened): the stuck watch's `hung` (server/stuck.js)
 *   leftovers  a process seen in a session's tree while its turn ran (kept
 *              after its shell exits), or one re-parented to launchd during
 *              a task's job with its working folder in the task's worktree,
 *              still there once its agent has gone and no running session
 *              owns it, is stopped (exact PID, the same start time), unless
 *              it listens on a TCP port, or anything in its process group
 *              does: a dev server stays, kept against its chat (`kept`) for
 *              Health's Stop Leftovers. A restart's cut-off turns are kept
 *              in leftovers.json for the next server to look after.
 *   mac        Settings › Health's This Mac (`health`): the load against
 *              the cores, memory pressure and swap, Bridge's share of the
 *              CPU, each chat's, and the rest by name
 *
 * The parsing and judging are pure (`parse`, `owners`, `judge`, `orphans`,
 * `strays`, `status`, `mac`, `parseSwap`); `look` and `stop` run the commands.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");

const env = require("./env");

const TICK = Number(process.env.BRIDGE_TICK_MS) || 30000;
// A look at most every tick and never more than once a second (tests tick every 50ms).
const EVERY = Math.max(TICK, 1000);
const HOT = 1.5;
const COOL = 1;
const HEAVY_CPU = 200; // percent of one core: two cores
const HEAVY_RSS = 4 * 2 ** 30;
const SHOWN_CPU = 100;
const SHOWN_RSS = 2 * 2 ** 30;
const OUTSIDE_CPU = 50;
// A turn's leftovers are looked for a couple of ticks after it ended: what was on its way out has gone.
const GRACE = 2 * TICK;
// Health read this recently is open: the watch keeps looking with nothing running.
const WANTED = 3 * 60_000;
// Outside Bridge, Health lists this many names, each at a tenth of a core or more.
const OTHERS = 5;
const OTHER_CPU = 10;

const PS = ["-ww", "-A", "-o", "pid=,ppid=,pgid=,uid=,stat=,%cpu=,rss=,time=,etime=,comm="];

/** A command's output, or null when it didn't run to its end. */
const run = (cmd, args, timeout = 5000) => new Promise((resolve) => execFile(cmd, args, { timeout, maxBuffer: 16e6 }, (e, out) => resolve(e && !(e.code === 1 && !e.killed) ? null : String(out || ""))));

/** `[[dd-]hh:]mm:ss[.cc]`, as ps writes cputime and elapsed time on macOS and Linux, in seconds. */
function seconds(s) {
  const [d, rest] = String(s).includes("-") ? String(s).split("-") : ["0", String(s)];
  return Number(d) * 86400 + rest.split(":").reduce((n, p) => n * 60 + Number(p), 0);
}

/** `ps` lines: pid, ppid, process group, uid, state, CPU %, memory (bytes), CPU time (s), start (ms) and the executable's name. */
function parse(text, now = Date.now()) {
  const out = [];
  for (const line of String(text).split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!m) continue;
    out.push({ pid: +m[1], ppid: +m[2], pgid: +m[3], uid: +m[4], stat: m[5], cpu: +m[6], rss: +m[7] * 1024, time: seconds(m[8]), start: now - seconds(m[9]) * 1000, comm: path.basename(m[10].trim()) });
  }
  return out;
}

/** Each process inside a session's tree -> that session (`roots`: agent pid -> run id); the agent itself too. */
function owners(procs, roots) {
  const parent = new Map(procs.map((p) => [p.pid, p.ppid]));
  const owner = new Map();
  for (const p of procs) {
    for (let q = p.pid, hops = 0; q > 1 && hops < 200; q = parent.get(q), hops++) {
      if (roots.has(q)) {
        owner.set(p.pid, roots.get(q));
        break;
      }
    }
  }
  return owner;
}

/**
 * The strain on two looks running (`s`: what it was; `at`: now): `on` with
 * its `since` and `why` (cpu, memory). Answers the next state.
 */
function judge(s, { load1, cores, pressure }, at) {
  const cpu = load1 >= HOT * cores;
  const memory = pressure >= 2;
  const hot = cpu || memory ? (s.hot || 0) + 1 : 0;
  const cool = load1 < COOL * cores && !memory ? (s.cool || 0) + 1 : 0;
  let { on = false, since = 0 } = s;
  if (!on && hot >= 2) [on, since] = [true, at];
  else if (on && cool >= 2) [on, since] = [false, at];
  const why = on ? [load1 >= COOL * cores ? "cpu" : "", memory ? "memory" : ""].filter(Boolean) : [];
  return { on, since, hot, cool, why };
}

/** What a process is, from its command line: an interpreter's script or module (`pytest`, `tsc`), else its executable. */
function nameOf(args) {
  const words = String(args).trim().split(/\s+/);
  const first = path.basename(words[0] || "");
  if (/^(python[\d.]*|Python|node|ruby|bun|deno|java|perl)$/.test(first)) {
    const m = words.indexOf("-m");
    if (m > 0 && words[m + 1]) return words[m + 1];
    const at = words.slice(1).findIndex((w) => !w.startsWith("-"));
    // Inline code (`python3 -c …`, `perl -e …`) has no script to name.
    if (at >= 0 && !words.slice(1, at + 1).some((w) => /^-[ce]$/.test(w))) return path.basename(words[at + 1]).replace(/\.(m?js|cjs|py)$/, "");
  }
  return first;
}

/** Known heavyweights outside the sessions, and the one-time fix. */
const KNOWN = [
  [/^(mds|mds_stores|mdworker|mdworker_shared|mdsync)$/, "Spotlight indexing", "Exclude your code folders from Spotlight (System Settings › Spotlight › Search Privacy)"],
  [/^(CrashPlanService|backupd|bztransmit|bzfilelist|Arq Agent|Backblaze)$/i, "Backup", "Exclude worktrees and build folders from your backup"],
];

/**
 * One look summed up (`sample`: procs, owner; `turns`: jobs.turns()): each
 * session's CPU (% of a core), memory, process count, unreaped children and
 * its heaviest processes (pids, for naming), and the open tool call's own
 * processes (`tool`); the heaviest processes outside every session.
 */
function sessions(sample, turns) {
  const byRun = new Map();
  const toolAt = new Map(turns.map((t) => [t.runId, t.toolAt || 0]));
  const roots = new Set(turns.map((t) => t.pid).filter(Boolean));
  for (const p of sample.procs) {
    const runId = sample.owner.get(p.pid);
    if (!runId) continue;
    const s = byRun.get(runId) || { runId, cpu: 0, rss: 0, procs: 0, zombies: 0, heavy: [], tool: { procs: 0, cpu: 0, pids: [] } };
    byRun.set(runId, s);
    if (/Z/.test(p.stat)) {
      s.zombies++;
      continue;
    }
    s.cpu += p.cpu;
    s.rss += p.rss;
    s.procs++;
    if (!roots.has(p.pid)) s.heavy.push(p);
    const at = toolAt.get(runId);
    if (at && !roots.has(p.pid) && p.start >= at - 2000) {
      s.tool.procs++;
      s.tool.cpu += p.time;
      s.tool.pids.push({ pid: p.pid, start: p.start });
    }
  }
  for (const s of byRun.values()) s.heavy = s.heavy.sort((a, b) => b.cpu - a.cpu).slice(0, 40);
  const outside = sample.procs.filter((p) => !sample.owner.has(p.pid) && p.pid !== process.pid && p.cpu >= OUTSIDE_CPU).sort((a, b) => b.cpu - a.cpu).slice(0, 3);
  return { byRun, outside };
}

/* ------------------------------------------------------------- leftovers */

/**
 * The processes left from ended turns (`ended`: [{ runId, procs }]) that
 * are still the same process (pid, start within 2s, name), are yours, and
 * belong to no running session now. Answers [{ runId, procs }].
 */
function orphans(ended, sample, uid = process.getuid()) {
  const alive = new Map(sample.procs.map((p) => [p.pid, p]));
  const out = [];
  for (const e of ended) {
    const procs = e.procs.filter((r) => {
      const p = alive.get(r.pid);
      return p && p.uid === uid && !/Z/.test(p.stat) && Math.abs(p.start - r.start) < 2000 && p.comm === r.comm && !sample.owner.has(p.pid) && p.pid !== process.pid && p.pid > 1;
    });
    if (procs.length) out.push({ runId: e.runId, procs: procs.map((r) => ({ ...alive.get(r.pid) })) });
  }
  return out;
}

/**
 * What an ended task's turn left that its tree never caught (`e`: { from,
 * at, dir, procs }): a process re-parented to launchd or init (its shell
 * exited, as `nohup x &` does) between the job's start and its end, yours,
 * not a zombie, owned by no running session, whose working folder (`cwd`:
 * pid -> path) is inside the task's worktree (`dir`, or its real path
 * `real`: macOS's /tmp is /private/tmp), and every process under one.
 * Answers [{ pid, start, comm }] not already in `e.procs`.
 */
function strays(e, sample, cwd, uid = process.getuid()) {
  if (!e.dir) return [];
  const known = new Set(e.procs.map((p) => p.pid));
  const free = (p) => p.uid === uid && !/Z/.test(p.stat) && !sample.owner.has(p.pid) && p.pid !== process.pid && !known.has(p.pid);
  const dirs = [e.dir, e.real].filter(Boolean);
  const inside = (d) => dirs.some((dir) => d === dir || String(d || "").startsWith(dir + "/"));
  const roots = new Set(sample.procs.filter((p) => p.ppid === 1 && free(p) && p.start >= e.from - 2000 && p.start <= e.at + 2000 && inside(cwd.get(p.pid))).map((p) => p.pid));
  const parent = new Map(sample.procs.map((p) => [p.pid, p.ppid]));
  const under = (pid) => {
    for (let q = pid, hops = 0; q > 1 && hops < 200; q = parent.get(q), hops++) if (roots.has(q)) return true;
    return false;
  };
  return sample.procs.filter((p) => free(p) && under(p.pid)).map((p) => ({ pid: p.pid, start: p.start, comm: p.comm }));
}

/** The working folder of each of `pids` (yours): pid -> path. */
async function cwds(pids) {
  const out = new Map();
  if (!pids.length) return out;
  if (process.platform === "linux") {
    for (const pid of pids) {
      try {
        out.set(pid, fs.readlinkSync(`/proc/${pid}/cwd`));
      } catch {}
    }
    return out;
  }
  const text = await run("lsof", ["-nP", "-a", "-d", "cwd", "-Fpn", "-p", pids.join(",")]);
  let pid = 0;
  for (const l of String(text || "").split("\n")) {
    if (l[0] === "p") pid = Number(l.slice(1));
    else if (l[0] === "n" && pid) out.set(pid, l.slice(1));
  }
  return out;
}

/**
 * Which of `procs` have anything listening on TCP in their process group
 * (`all`: every process in the look): a dev server stays. A group the server
 * itself is in (agents aren't spawned detached) is judged by each process
 * alone, as the server listens. Answers a predicate.
 */
async function listening(procs, all) {
  const own = (all.find((p) => p.pid === process.pid) || {}).pgid;
  const key = (p) => (p.pgid === own ? `p${p.pid}` : `g${p.pgid}`);
  const groups = new Set(procs.filter((p) => p.pgid !== own).map((p) => p.pgid));
  const members = [...new Set([...all.filter((p) => groups.has(p.pgid)).map((p) => p.pid), ...procs.filter((p) => p.pgid === own).map((p) => p.pid)])];
  if (!members.length) return () => false;
  const out = await run("lsof", ["-nP", "-a", "-p", members.join(","), "-iTCP", "-sTCP:LISTEN", "-Fp"]);
  if (out == null) return () => true; // can't tell: leave them all be
  const byPid = new Map(all.map((p) => [p.pid, p]));
  const loud = new Set(out.split("\n").filter((l) => l[0] === "p").map((l) => byPid.get(Number(l.slice(1)))).filter(Boolean).map(key));
  return (p) => loud.has(key(p));
}

/* ------------------------------------------------------------------ state */

let strain = { on: false, since: 0, hot: 0, cool: 0, why: [] };
let last = null; // the latest look: { at, cores, load1, pressure, procs, owner, byRun, outside, names }
const trees = new Map(); // running run id -> Map(pid -> { pid, start, comm }): every process seen in its tree, while still there
const info = new Map(); // running run id -> { from, dir }: its job's start, and its task's worktree
let ended = []; // [{ runId, at, from, dir, procs }]: turns whose leftovers are looked for once GRACE has passed
const kept = new Map(); // run id -> [{ pid, start, comm }]: its leftovers spared for listening, while still the same process
let wantedAt = 0;

const FILE = () => path.join(env.dataDir, "leftovers.json");

/** Whether there's a reason to look with no turn running. */
const waiting = () => ended.length > 0;

/** Settings › Health read the watch: it keeps looking while that was lately. */
const want = (at = Date.now()) => (wantedAt = at);
const wanted = (now = Date.now()) => now - wantedAt < WANTED;

/** A running job, as kept for its leftovers look. */
const entry = (runId, at) => {
  const t = trees.get(runId);
  const i = info.get(runId) || { from: 0, dir: "" };
  return { runId, at, from: i.from, dir: i.dir, procs: t ? [...t.values()] : [] };
};

/** A job's agent exited: its tree's processes, and strays in its worktree, are looked for once GRACE has passed. */
function ended_(runId, at = Date.now()) {
  if (!trees.has(runId) && !info.has(runId)) return;
  const e = entry(runId, at);
  trees.delete(runId);
  info.delete(runId);
  if (e.procs.length || e.dir) ended.push(e);
}

/** Nothing runs and nothing is left to look for: no strain to show. True when that changed anything. */
function reset() {
  const was = strain.on;
  strain = { on: false, since: 0, hot: 0, cool: 0, why: [] };
  last = null;
  return was;
}

/** Before a restart kills every session: their trees, for the next server's leftovers look. */
function save() {
  const out = [...new Set([...trees.keys(), ...info.keys()])].map((runId) => entry(runId, Date.now())).filter((e) => e.procs.length || e.dir);
  try {
    if (out.length) fs.writeFileSync(FILE(), JSON.stringify(out));
  } catch {}
}

/** At boot: the trees the last server saved before it went. */
function restore() {
  try {
    const saved = JSON.parse(fs.readFileSync(FILE(), "utf8"));
    fs.rmSync(FILE(), { force: true });
    if (Array.isArray(saved)) ended.push(...saved.filter((e) => e && e.runId && Array.isArray(e.procs)).map((e) => ({ from: 0, dir: "", ...e })));
  } catch {}
}

async function pressureNow() {
  if (process.platform !== "darwin") return 0;
  const out = await run("sysctl", ["-n", "kern.memorystatus_vm_pressure_level"]);
  return Number(String(out || "").trim()) || 0;
}

/** Swap in bytes, from macOS's `sysctl vm.swapusage` ("total = 3072.00M  used = 1798.25M …") or Linux's /proc/meminfo. */
function parseSwap(text) {
  const unit = { K: 2 ** 10, M: 2 ** 20, G: 2 ** 30 };
  const mac = (k) => {
    const m = new RegExp(`${k} = ([\\d.]+)([KMG])`).exec(text);
    return m ? Number(m[1]) * unit[m[2]] : null;
  };
  if (mac("total") != null) return { used: mac("used") || 0, total: mac("total") };
  const kb = (k) => Number((new RegExp(`^${k}:\\s+(\\d+) kB`, "m").exec(text) || [])[1] || 0) * 1024;
  return { used: Math.max(0, kb("SwapTotal") - kb("SwapFree")), total: kb("SwapTotal") };
}

async function swapNow() {
  if (process.platform === "darwin") return parseSwap((await run("sysctl", ["-n", "vm.swapusage"])) || "");
  try {
    return parseSwap(fs.readFileSync("/proc/meminfo", "utf8"));
  } catch {
    return { used: 0, total: 0 };
  }
}

/**
 * One look (`turns`: jobs.turns(), each with its task's worktree as `dir`).
 * Answers what changed: `started` and `cleared` (the strain), `orphans` to
 * stop ([{ runId, procs }]).
 */
async function look(turns, now = Date.now()) {
  const [text, pressure, swap] = await Promise.all([run("ps", PS), pressureNow(), swapNow()]);
  if (text == null) return { started: false, cleared: false, orphans: [] };
  const procs = parse(text, now);
  const roots = new Map(turns.filter((t) => t.pid).map((t) => [t.pid, t.runId]));
  const owner = owners(procs, roots);
  const cores = os.cpus().length || 1;
  const [load1, load5, load15] = os.loadavg();
  const before = strain.on;
  strain = judge(strain, { load1, cores, pressure }, now);
  const { byRun, outside } = sessions({ procs, owner }, turns);
  last = { at: now, cores, load1, load5, load15, pressure, swap, memory: os.totalmem(), procs, owner, byRun, outside, turns, names: (last && last.names) || new Map() };
  // Every process seen in a running session's tree, while it's still the same process
  // and no other session has it: its leftovers once it ends, even if its shell exited first.
  const live = new Set(turns.map((t) => t.runId));
  for (const id of new Set([...trees.keys(), ...info.keys()])) if (!live.has(id)) ended_(id, now);
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  for (const t of turns) {
    info.set(t.runId, { from: t.startedAt || now, dir: t.dir || "" });
    const tree = new Map();
    for (const [pid, r] of trees.get(t.runId) || []) {
      const p = byPid.get(pid);
      if (p && Math.abs(p.start - r.start) < 2000 && !/Z/.test(p.stat) && (owner.get(pid) || t.runId) === t.runId) tree.set(pid, r);
    }
    for (const [pid, runId] of owner) {
      if (runId !== t.runId || pid === t.pid) continue;
      const p = byPid.get(pid);
      if (!/Z/.test(p.stat)) tree.set(pid, { pid, start: p.start, comm: p.comm });
    }
    trees.set(t.runId, tree);
  }
  for (const [runId, list] of kept) {
    const still = list.filter((r) => {
      const p = byPid.get(r.pid);
      return p && Math.abs(p.start - r.start) < 2000 && !/Z/.test(p.stat) && !owner.has(r.pid);
    });
    if (still.length) kept.set(runId, still);
    else kept.delete(runId);
  }
  if (strain.on || wanted(now)) await name(now);
  const due = ended.filter((e) => now - e.at >= GRACE);
  ended = ended.filter((e) => now - e.at < GRACE);
  const sample = { procs, owner };
  const spans = due.filter((e) => e.dir);
  for (const e of spans) {
    try {
      e.real = fs.realpathSync(e.dir);
    } catch {}
  }
  const within = (p) => spans.some((e) => p.start >= e.from - 2000 && p.start <= e.at + 2000);
  const lone = procs.filter((p) => p.ppid === 1 && !owner.has(p.pid) && p.uid === process.getuid() && within(p)).map((p) => p.pid);
  const cwd = await cwds(lone);
  for (const e of due) e.procs = [...e.procs, ...strays(e, sample, cwd)];
  let found = orphans(due, sample);
  if (found.length) {
    const loud = await listening(found.flatMap((f) => f.procs), procs);
    for (const f of found) {
      const spared = f.procs.filter(loud).map(({ pid, start, comm }) => ({ pid, start, comm }));
      const had = new Set((kept.get(f.runId) || []).map((r) => r.pid));
      if (spared.length) kept.set(f.runId, [...(kept.get(f.runId) || []), ...spared.filter((r) => !had.has(r.pid))]);
    }
    found = found.map((f) => ({ ...f, procs: f.procs.filter((p) => !loud(p)) })).filter((f) => f.procs.length);
  }
  return { started: !before && strain.on, cleared: before && !strain.on, orphans: found };
}

/** While strained: what the heaviest sessions' and outside processes are, from their command lines. */
async function name(now) {
  const pids = [...[...last.byRun.values()].flatMap((s) => s.heavy.slice(0, 6)), ...last.outside].map((p) => p.pid).filter((pid) => !last.names.has(pid));
  if (pids.length) {
    const out = await run("ps", ["-ww", "-o", "pid=,args=", "-p", pids.join(",")]);
    for (const line of String(out || "").split("\n")) {
      const m = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (m) last.names.set(Number(m[1]), nameOf(m[2]));
    }
  }
  // Names of processes gone since drop out.
  const alive = new Set(last.procs.map((p) => p.pid));
  for (const pid of last.names.keys()) if (!alive.has(pid)) last.names.delete(pid);
  last.namedAt = now;
}

/**
 * Stop exact processes (`procs`: [{ pid, start }]): SIGTERM to each still the
 * same process, SIGKILL 5s later to any that is still there. Answers the pids signalled.
 */
async function stop(procs, uid = process.getuid()) {
  const same = async () => {
    const out = await run("ps", ["-o", "pid=,uid=,etime=", "-p", procs.map((p) => p.pid).join(",")]);
    const now = Date.now();
    const seen = new Map();
    for (const line of String(out || "").split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\S+)/.exec(line);
      if (m && Number(m[2]) === uid) seen.set(Number(m[1]), now - seconds(m[3]) * 1000);
    }
    return procs.filter((p) => p.pid > 1 && p.pid !== process.pid && seen.has(p.pid) && Math.abs(seen.get(p.pid) - p.start) < 2000);
  };
  if (!procs.length) return [];
  const hit = [];
  for (const p of await same()) {
    try {
      process.kill(p.pid, "SIGTERM"); // exact PID, never a group or pattern
      hit.push(p.pid);
    } catch {}
  }
  if (hit.length) {
    setTimeout(async () => {
      for (const p of await same()) {
        try {
          process.kill(p.pid, "SIGKILL");
        } catch {}
      }
    }, 5000).unref();
  }
  return hit;
}

/* ------------------------------------------------------------------ views */

const GB = 2 ** 30;
const half = (n) => Math.round(n * 2) / 2;
const PRESSURE = { 2: "high", 4: "critical" };

/** "pytest ×8, node": a session's heaviest processes by name. */
function topOf(s, names = last.names) {
  const groups = new Map();
  for (const p of s.heavy) {
    const n = names.get(p.pid) || p.comm;
    const g = groups.get(n) || { n, count: 0, cpu: 0 };
    g.count++;
    g.cpu += p.cpu;
    groups.set(n, g);
  }
  return [...groups.values()].sort((a, b) => b.cpu - a.cpu).slice(0, 3).map((g) => (g.count > 1 ? `${g.n} ×${g.count}` : g.n)).join(", ");
}

/** A session at least this heavy is one the strain is blamed on (and nudged). */
const heavy = (s) => s.cpu >= HEAVY_CPU || s.rss >= HEAVY_RSS;

/**
 * The strain for the app (the `watches` feed's `load`) and the orchestrator:
 * null while there's none. Rounded so a look that moves nothing sends nothing.
 */
function view() {
  if (!strain.on || !last) return null;
  const sessions = [...last.byRun.values()]
    .filter((s) => s.cpu >= SHOWN_CPU || s.rss >= SHOWN_RSS)
    .sort((a, b) => b.cpu - a.cpu)
    .slice(0, 5)
    .map((s) => ({ runId: s.runId, cores: half(s.cpu / 100), memory: Math.round((s.rss / GB) * 10) / 10, procs: s.procs, zombies: s.zombies, top: topOf(s), heavy: heavy(s) }));
  const outside = last.outside.map((p) => {
    const what = last.names.get(p.pid) || p.comm;
    const known = KNOWN.find(([re]) => re.test(p.comm));
    return { name: known ? known[1] : what, what, cores: half(p.cpu / 100), hint: known ? known[2] : "" };
  });
  return { since: Math.floor(strain.since / 1000), load: Math.round(last.load1), cores: last.cores, pressure: PRESSURE[last.pressure] || "", why: strain.why, sessions, outside };
}

/** The heavy sessions now: [{ runId, cores, top }]. */
function heavies() {
  if (!last) return [];
  return [...last.byRun.values()].filter(heavy).map((s) => ({ runId: s.runId, cores: half(s.cpu / 100), top: topOf(s) }));
}

/** The open tool call's own processes in a session, by the latest look: { at, procs, cpu, pids } or null. */
function tool(runId) {
  const s = last && last.byRun.get(runId);
  return s && s.tool.procs ? { at: last.at, ...s.tool } : null;
}

const on = () => strain.on;

/** The latest look's load, cores and pressure, in view()'s words. */
const stats = () => (last ? { load: Math.round(last.load1), cores: last.cores, pressure: PRESSURE[last.pressure] || "" } : null);

/**
 * How loaded the Mac is, by the same lines as the strain: `strained` while
 * it's on (two looks), `busy` from a look with the load at the cores or
 * memory pressure at warn, else `ok`.
 */
const status = ({ on, load1, cores, pressure }) => (on ? "strained" : load1 >= COOL * cores || pressure >= 2 ? "busy" : "ok");

const tenth = (n) => Math.round(n * 10) / 10;
const gb = (bytes) => tenth(bytes / GB);

/**
 * Settings › Health's This Mac from one look (`l`: `last`'s shape; `kept`:
 * run id -> its leftovers spared; `self`: the server's pid). CPU is in % of
 * the whole Mac (every core), Bridge's being its chats' trees, their kept
 * leftovers and its own server. A chat is listed while a turn runs (or its
 * process waits on background work), it has leftovers or it's in `also`
 * (paused or held: `idle`), heaviest first; outside Bridge, the heaviest
 * names with a count. While strained, `suggest` is the worker to stop (its
 * turn, or its leftovers).
 */
function mac(l, { on, since = 0, kept: spared = new Map(), also = [], self = process.pid } = {}) {
  const capacity = l.cores * 100;
  const pct = (cpu) => Math.min(100, Math.round((cpu / capacity) * 100));
  const byPid = new Map(l.procs.map((p) => [p.pid, p]));
  const left = new Map([...spared].map(([runId, list]) => [runId, list.map((r) => byPid.get(r.pid)).filter((p) => p && !/Z/.test(p.stat))]));
  const leftPids = new Set([...left.values()].flat().map((p) => p.pid));
  let total = 0;
  let bridge = 0;
  let bridgeRss = 0;
  const others = new Map();
  for (const p of l.procs) {
    if (/Z/.test(p.stat)) continue;
    total += p.cpu;
    if (l.owner.has(p.pid) || leftPids.has(p.pid) || p.pid === self) {
      bridge += p.cpu;
      bridgeRss += p.rss;
      continue;
    }
    const known = KNOWN.find(([re]) => re.test(p.comm));
    const name = known ? known[1] : p.comm;
    const g = others.get(name) || { name, count: 0, cpu: 0, rss: 0, hint: known ? known[2] : "" };
    g.count++;
    g.cpu += p.cpu;
    g.rss += p.rss;
    others.set(name, g);
  }
  const used = Math.min(total, capacity);
  const turns = new Map((l.turns || []).map((t) => [t.runId, t]));
  const chats = [...new Set([...turns.keys(), ...[...left].filter(([, lo]) => lo.length).map(([id]) => id), ...also])]
    .map((runId) => {
      const s = l.byRun.get(runId) || { cpu: 0, rss: 0, procs: 0, zombies: 0, heavy: [] };
      const t = turns.get(runId);
      const lo = left.get(runId) || [];
      const cpu = s.cpu + lo.reduce((n, p) => n + p.cpu, 0);
      return {
        runId,
        state: t ? (t.idle ? "background" : "running") : lo.length ? "ended" : "idle",
        role: t ? t.role || "" : "",
        tool: t ? t.tool || "" : "",
        share: pct(cpu),
        cores: tenth(cpu / 100),
        memory: gb(s.rss + lo.reduce((n, p) => n + p.rss, 0)),
        procs: s.procs + lo.length,
        zombies: s.zombies,
        top: topOf(s, l.names || new Map()),
        leftovers: lo.length,
        leftoverTop: topOf({ heavy: lo }, l.names || new Map()),
      };
    })
    .sort((a, b) => b.cores - a.cores || b.procs - a.procs);
  const other = [...others.values()]
    .filter((g) => g.cpu >= OTHER_CPU)
    .sort((a, b) => b.cpu - a.cpu)
    .slice(0, OTHERS)
    .map((g) => ({ name: g.name, count: g.count, share: pct(g.cpu), cores: tenth(g.cpu / 100), memory: gb(g.rss), hint: g.hint }));
  const worst = on ? chats.find((c) => c.role !== "orchestrator" && c.share >= 5 && c.state !== "idle") : null;
  return {
    at: Math.floor(l.at / 1000),
    status: status({ on, load1: l.load1, cores: l.cores, pressure: l.pressure }),
    since: on ? Math.floor(since / 1000) : 0,
    cores: l.cores,
    load: [l.load1, l.load5, l.load15].map((n) => tenth(n || 0)),
    busyAt: COOL * l.cores,
    strainedAt: HOT * l.cores,
    pressure: l.pressure >= 4 ? "critical" : l.pressure >= 2 ? "warn" : "normal",
    memory: gb(l.memory || 0),
    swap: { used: gb((l.swap || {}).used || 0), total: gb((l.swap || {}).total || 0) },
    cpu: { bridge: pct(bridge), other: Math.max(0, pct(used) - pct(bridge)) },
    bridgeMemory: gb(bridgeRss),
    chats,
    other,
    suggest: worst ? { runId: worst.runId, action: worst.state === "ended" ? "leftovers" : "stop", share: worst.share, procs: worst.procs } : null,
  };
}

/** Health's This Mac by the latest look (`also`: chats to list idle), or null before one. */
const health = (also = []) => (last ? mac(last, { on: strain.on, since: strain.since, kept, also }) : null);

/** When the latest look was (ms), 0 before one. */
const lookedAt = () => (last ? last.at : 0);

/** A chat's leftovers spared for listening, still the same processes at the latest look. */
const leftovers = (runId) => kept.get(runId) || [];

/** Those of `pids` stopped: no longer a chat's leftovers. */
function forget(runId, pids) {
  const rest = leftovers(runId).filter((r) => !pids.includes(r.pid));
  if (rest.length) kept.set(runId, rest);
  else kept.delete(runId);
}

module.exports = { EVERY, GRACE, parse, seconds, owners, judge, nameOf, sessions, orphans, strays, look, stop, view, heavies, tool, on, stats, ended: ended_, reset, save, restore, waiting, want, wanted, status, mac, health, lookedAt, parseSwap, leftovers, forget, kept };
