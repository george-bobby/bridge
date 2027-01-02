/**
 * The load watch (server/load.js): ps as macOS and Linux write it, each
 * session's tree, the strain on two looks running, what a process is called,
 * an open call's own processes and which of an ended turn's are left over.
 */

const test = require("node:test");
const assert = require("node:assert");
const load = require("../server/load");

const NOW = Date.parse("2026-12-30T12:00:00Z");
const UID = process.getuid();

// pid ppid pgid uid stat %cpu rss(KB) cputime elapsed comm
const MAC = [
  "    1     0     1     0 Ss     0.1  24144  38:23.52 02-09:13:09 /sbin/launchd",
  "  512     1   512   308 Rs    93.7 608368  63:01.52 02-09:00:01 /System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/Metadata.framework/Versions/A/Support/mds_stores",
  `  700     1   700  ${UID} S      2.0 300000   1:00.00    01:00:00 /Users/someone/.local/bin/claude`,
  `  710   700   710  ${UID} S      0.0  10000   0:00.10       10:00 /bin/zsh`,
  `  720   710   710  ${UID} R    350.0 900000  20:00.00       09:00 /opt/homebrew/bin/python3.12`,
  `  721   720   710  ${UID} Z      0.0      0   0:00.00       09:00 <defunct>`,
  `  730   700   730  ${UID} S      0.5  50000   0:01.00    01:00:00 /usr/local/bin/node`,
  `  800     1   800  ${UID} S      0.0   8000   0:00.01       30:00 /Applications/Some App.app/Contents/MacOS/Some App`,
].join("\n");

test("parse: macOS and Linux lines, names with spaces, cputime and elapsed in both forms", () => {
  const procs = load.parse(MAC, NOW);
  assert.equal(procs.length, 8);
  const py = procs.find((p) => p.pid === 720);
  assert.deepEqual([py.ppid, py.pgid, py.stat, py.cpu, py.rss, py.time, py.start, py.comm], [710, 710, "R", 350, 900000 * 1024, 1200, NOW - 9 * 60_000, "python3.12"]);
  assert.equal(procs.find((p) => p.pid === 800).comm, "Some App");
  assert.equal(procs.find((p) => p.pid === 1).start, NOW - (2 * 86400 + 9 * 3600 + 13 * 60 + 9) * 1000);
  const linux = load.parse("  4242  4200  4242  1001 Sl+  12.5  20480 1-02:03:04 02:03:04 pytest", NOW)[0];
  assert.deepEqual([linux.pid, linux.time, linux.start, linux.comm], [4242, 86400 + 7384, NOW - 7384_000, "pytest"]);
  assert.deepEqual(load.parse("garbage\n\n  12 x", NOW), []);
});

test("owners: every process under a session's agent is that session's, the agent too; others none", () => {
  const procs = load.parse(MAC, NOW);
  const owner = load.owners(procs, new Map([[700, "t-a"]]));
  assert.deepEqual([...owner].sort((a, b) => a[0] - b[0]), [[700, "t-a"], [710, "t-a"], [720, "t-a"], [721, "t-a"], [730, "t-a"]]);
});

test("sessions: CPU, memory, unreaped children and the open call's own processes (born after it opened)", () => {
  const procs = load.parse(MAC, NOW);
  const owner = load.owners(procs, new Map([[700, "t-a"]]));
  const { byRun, outside } = load.sessions({ procs, owner }, [{ runId: "t-a", pid: 700, toolAt: NOW - 9.5 * 60_000 }]);
  const s = byRun.get("t-a");
  assert.deepEqual([s.cpu, s.procs, s.zombies], [2 + 0 + 350 + 0.5, 4, 1]);
  assert.deepEqual(s.heavy.map((p) => p.pid), [720, 730, 710], "its processes by CPU, not its agent");
  // The shell (10 min) began before the call (9.5 min ago); python (9 min) after it.
  assert.deepEqual([s.tool.procs, s.tool.cpu, s.tool.pids.map((p) => p.pid)], [1, 1200, [720]]);
  assert.deepEqual(outside.map((p) => p.comm), ["mds_stores"], "only heavy ones outside every session");
});

test("judge: on after two hot looks, off after two cool ones; memory pressure counts", () => {
  const cores = 14;
  let s = { on: false };
  const at = (load1, pressure = 1) => (s = load.judge(s, { load1, cores, pressure }, NOW));
  at(30);
  assert.equal(s.on, false, "one look isn't a strain");
  at(10);
  at(30);
  assert.equal(s.on, false, "a dip in between starts over");
  at(25);
  assert.deepEqual([s.on, s.why], [true, ["cpu"]]);
  at(16);
  assert.equal(s.on, true, "between the cores and 1.5x: still on");
  at(12);
  assert.equal(s.on, true, "one cool look isn't the end");
  at(12);
  assert.equal(s.on, false);
  at(3, 4);
  at(3, 2);
  assert.deepEqual([s.on, s.why], [true, ["memory"]], "pressure at warn or critical, load low");
});

test("nameOf: an interpreter's script or module, else the executable", () => {
  assert.equal(load.nameOf("/repo/.venv/bin/python3 -m pytest -n 8 tests"), "pytest");
  assert.equal(load.nameOf("/repo/.venv/bin/python /repo/.venv/bin/pytest -x"), "pytest");
  assert.equal(load.nameOf("node --max-old-space-size=12288 /repo/node_modules/typescript/bin/tsc --noEmit"), "tsc");
  assert.equal(load.nameOf("node /repo/node_modules/vitest/vitest.mjs run"), "vitest");
  assert.equal(load.nameOf("/usr/bin/swift-frontend -frontend -c"), "swift-frontend");
  // Inline code is no script.
  assert.equal(load.nameOf("perl -e $t=time; 1 while time-$t<180"), "perl");
  assert.equal(load.nameOf("/usr/bin/python3 -c import time; time.sleep(9999)"), "python3");
  assert.equal(load.nameOf("node -e setTimeout(() => {}, 60000)"), "node");
});

test("orphans: an ended turn's process still the same one (pid, start, name), yours, and in no running session", () => {
  const procs = load.parse(MAC, NOW);
  const r = (pid, start, comm) => ({ pid, start, comm });
  const ended = [
    { runId: "t-old", procs: [r(720, NOW - 9 * 60_000, "python3.12"), r(710, NOW - 5 * 60_000, "zsh"), r(721, NOW - 9 * 60_000, "<defunct>"), r(999, NOW, "gone"), r(512, NOW - (2 * 86400 + 9 * 3600 + 1) * 1000, "mds_stores")] },
  ];
  // Nobody owns 720 now: left over. 710 is another process by its start time; 721 is unreaped; 999 is gone; 512 isn't yours.
  assert.deepEqual(load.orphans(ended, { procs, owner: new Map() }, UID).map((o) => [o.runId, o.procs.map((p) => p.pid)]), [["t-old", [720]]]);
  // A running session owns it now: never stopped.
  assert.deepEqual(load.orphans(ended, { procs, owner: new Map([[720, "t-new"]]) }, UID), []);
});

test("strays: re-parented to launchd during the task's job, in its worktree, and everything under it", () => {
  const p = (pid, ppid, start, comm, extra = {}) => ({ pid, ppid, pgid: pid, uid: UID, stat: "S", cpu: 0, rss: 0, time: 0, start, comm, ...extra });
  const from = NOW - 10 * 60_000;
  const procs = [
    p(800, 1, NOW - 5 * 60_000, "perl"), // `nohup perl … &` from the worker: its shell exited
    p(801, 800, NOW - 5 * 60_000, "sleep"), // under it
    p(802, 1, NOW - 60 * 60_000, "esbuild"), // started before the job
    p(803, 1, NOW - 4 * 60_000, "node"), // in another folder
    p(804, 1, NOW - 4 * 60_000, "vite"), // owned by a running session now
    p(805, 1, NOW - 4 * 60_000, "tsserver", { uid: UID + 1 }), // not yours
    p(806, 1, NOW - 4 * 60_000, "make", { stat: "Z" }), // unreaped
    p(807, 1, NOW - 3 * 60_000, "jest"), // already in the tree
    p(808, 1, NOW + 60_000, "pytest"), // after the job ended
  ];
  const dir = "/tmp/wt/web-131";
  const cwd = new Map([[800, dir], [802, dir], [803, "/tmp/wt/web-124"], [804, dir], [805, dir], [806, dir], [807, dir], [808, `${dir}/api`]]);
  const e = { from, at: NOW, dir, procs: [{ pid: 807, start: NOW - 3 * 60_000, comm: "jest" }] };
  const sample = { procs, owner: new Map([[804, "t-new"]]) };
  assert.deepEqual(load.strays(e, sample, cwd, UID).map((x) => x.pid), [800, 801]);
  // The worktree as recorded can be a symlinked path (macOS's /tmp): its real path counts too.
  const real = new Map([...cwd].map(([pid, d]) => [pid, d.replace("/tmp/", "/private/tmp/")]));
  assert.deepEqual(load.strays(e, sample, real, UID).map((x) => x.pid), []);
  assert.deepEqual(load.strays({ ...e, real: "/private/tmp/wt/web-131" }, sample, real, UID).map((x) => x.pid), [800, 801]);
  // A chat without a worktree of its own: only its tree counts.
  assert.deepEqual(load.strays({ ...e, dir: "" }, sample, cwd, UID), []);
});

test("status: ok under the cores, busy from the cores or memory pressure at warn, strained only once the strain is on", () => {
  const at = (load1, pressure = 1, on = false) => load.status({ on, load1, cores: 14, pressure });
  assert.equal(at(13.9), "ok");
  assert.equal(at(14), "busy");
  assert.equal(at(40), "busy", "one look at 40 isn't the two a strain takes");
  assert.equal(at(3, 2), "busy");
  assert.equal(at(3, 1, true), "strained");
});

test("parseSwap: macOS's vm.swapusage and Linux's meminfo, in bytes", () => {
  assert.deepEqual(load.parseSwap("total = 3072.00M  used = 1798.25M  free = 1273.75M  (encrypted)"), { used: 1798.25 * 2 ** 20, total: 3072 * 2 ** 20 });
  assert.deepEqual(load.parseSwap("total = 0.00M  used = 0.00M  free = 0.00M"), { used: 0, total: 0 });
  assert.deepEqual(load.parseSwap("MemTotal:  100 kB\nSwapTotal:   2048 kB\nSwapFree:   1024 kB\n"), { used: 1024 * 1024, total: 2048 * 1024 });
  assert.deepEqual(load.parseSwap(""), { used: 0, total: 0 });
});

test("mac: each chat's share of the Mac with its leftovers, Bridge against the rest by name, and whom to stop", () => {
  const SELF = 4000;
  const text = [
    MAC,
    `  900     1   900  ${UID} S      1.0  60000   0:01.00    02:00:00 /Users/someone/.local/bin/claude`,
    `  950     1   950  ${UID} S     40.0 400000   1:00.00       30:00 /repo/node_modules/.bin/next-server`,
    `  960     1   960  ${UID} R     50.0 100000   1:00.00       30:00 /opt/homebrew/bin/python3.12`,
    `  961     1   961  ${UID} R     50.0 100000   1:00.00       30:00 /opt/homebrew/bin/python3.12`,
    ` ${SELF}     1  ${SELF}  ${UID} S      3.0  90000   0:10.00    05:00:00 /opt/homebrew/bin/node`,
  ].join("\n");
  const procs = load.parse(text, NOW);
  const owner = load.owners(procs, new Map([[700, "t-a"], [900, "orch"]]));
  const turns = [{ runId: "t-a", pid: 700, role: "task", tool: "Bash (pytest -n 8)" }, { runId: "orch", pid: 900, role: "orchestrator", tool: "" }];
  const { byRun, outside } = load.sessions({ procs, owner }, turns);
  const l = { at: NOW, cores: 4, load1: 7, load5: 5, load15: 3, pressure: 2, swap: { used: 2 ** 30, total: 2 * 2 ** 30 }, memory: 16 * 2 ** 30, procs, owner, byRun, outside, turns, names: new Map([[720, "pytest"]]) };
  // t-b's turn ended and left its dev server (950) running; 999 is gone since.
  const kept = new Map([["t-b", [{ pid: 950, start: NOW - 30 * 60_000, comm: "next-server" }, { pid: 999, start: NOW, comm: "gone" }]]]);
  const m = load.mac(l, { on: true, since: NOW - 60_000, kept, also: ["t-paused"], self: SELF });

  assert.deepEqual(m.chats.map((c) => [c.runId, c.state, c.cores, c.procs, c.leftovers]), [
    ["t-a", "running", 3.5, 4, 0],
    ["t-b", "ended", 0.4, 1, 1],
    ["orch", "running", 0, 1, 0],
    ["t-paused", "idle", 0, 0, 0],
  ]);
  const a = m.chats[0];
  assert.deepEqual([a.share, a.zombies, a.top, a.tool], [88, 1, "pytest, node, zsh", "Bash (pytest -n 8)"], "352% of 400%; the zombie isn't counted");
  assert.equal(m.chats[1].leftoverTop, "next-server");
  // Bridge: t-a 352.5, orch 1, t-b's leftover 40, the server 3 = 396.5 of the 400% in use, all rounded.
  assert.deepEqual(m.cpu, { bridge: 99, other: 1 });
  // Outside: the two loose python3.12 (100%) and Spotlight (93.7%), named; launchd and Some App are under a tenth of a core.
  assert.deepEqual(m.other.map((o) => [o.name, o.count, o.cores]), [["python3.12", 2, 1], ["Spotlight indexing", 1, 0.9]]);
  assert.match(m.other[1].hint, /Spotlight/);
  assert.deepEqual([m.status, m.pressure, m.load, m.busyAt, m.strainedAt, m.swap, m.memory], ["strained", "warn", [7, 5, 3], 4, 6, { used: 1, total: 2 }, 16]);
  assert.deepEqual(m.suggest, { runId: "t-a", action: "stop", share: 88, procs: 4 });

  // Never the orchestrator; a finished chat's leftovers are the suggestion when it's the heaviest worker.
  const onlyLeft = load.mac({ ...l, turns: [turns[1]] }, { on: true, kept, self: SELF });
  assert.deepEqual(onlyLeft.suggest, { runId: "t-b", action: "leftovers", share: 10, procs: 1 });
  assert.equal(load.mac(l, { on: false, kept, self: SELF }).suggest, null, "nothing suggested while not strained");
  assert.equal(load.mac(l, { on: false, kept, self: SELF }).status, "busy");
});

test("stop: a chat's leftovers go by exact PID and start time; another process that took a number, or one never attributed, is left alone", async () => {
  const { spawn } = require("node:child_process");
  const child = (ms) => spawn(process.execPath, ["-e", `setTimeout(() => {}, ${ms})`], { stdio: "ignore" });
  const kept = child(60_000);
  const other = child(60_000);
  const gone = (c) => new Promise((resolve) => (c.exitCode !== null || c.signalCode ? resolve() : c.once("exit", resolve)));
  try {
    // Wait for ps to see both with an elapsed time.
    await new Promise((r) => setTimeout(r, 1200));
    const startOf = async (pid) => {
      const out = require("node:child_process").execFileSync("ps", ["-o", "etime=", "-p", String(pid)], { encoding: "utf8" });
      return Date.now() - load.seconds(out.trim()) * 1000;
    };
    load.kept.set("t-left", [{ pid: kept.pid, start: await startOf(kept.pid), comm: "node" }]);
    load.kept.set("t-stale", [{ pid: other.pid, start: Date.now() - 3_600_000, comm: "node" }]);
    assert.deepEqual(load.leftovers("t-none"), []);
    // A pid whose start doesn't match is another process now: never signalled.
    assert.deepEqual(await load.stop(load.leftovers("t-stale")), []);
    assert.equal(other.exitCode, null);
    assert.equal(other.signalCode, null);
    assert.deepEqual(await load.stop(load.leftovers("t-left")), [kept.pid]);
    await gone(kept);
    assert.equal(kept.signalCode, "SIGTERM");
    assert.equal(other.signalCode, null, "the process Bridge never attributed keeps running");
    load.forget("t-left", [kept.pid]);
    assert.deepEqual(load.leftovers("t-left"), []);
  } finally {
    load.kept.clear();
    for (const c of [kept, other]) if (c.exitCode === null && !c.signalCode) c.kill("SIGKILL");
  }
});
