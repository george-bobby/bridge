/**
 * Failover (server/failover.js): the decision on injected readings, then end
 * to end on test/rig.js with the stub as every agent and Codex's usage read
 * from a scratch CODEX_HOME's session log (no network).
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const CODEX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-failover-codex-"));
const PORT = 31600 + Math.floor(Math.random() * 98);
const { api, waitFor, statusIs, spawnTask, eventsOf, messagesOf, idle } = require("./rig")(PORT, { env: { CODEX_HOME } });
const failover = require("../server/failover");

const NOW = Date.UTC(2027, 0, 1, 12);
const ok = (id, windows) => ({ id, status: "ok", windows });
const win = (id, usedPct, extra = {}) => ({ id, label: id === "acu" ? "Monthly ACUs" : id, usedPct, resetsAt: NOW + 3 * 86400_000, duration: 30 * 86400, ...extra });
const catalog = { agents: ["claude", "codex", "cursor", "devin"].map((id) => ({ id, installed: true })) };

test("nearly spent: 95% of a relevant window, or running out within 30 minutes before it resets", () => {
  const devin = ok("devin", [win("acu", 99.3)]);
  assert.match(failover.nearly(devin, "devin", "", NOW).words, /^Devin's Monthly ACUs limit is 99% used$/);
  assert.equal(failover.nearly(ok("devin", [win("acu", 94)]), "devin", "", NOW), null);
  // A 5-hour window 4h in at 90%: 10% left at 22.5%/h runs out in about 27 minutes, before its reset in an hour.
  const pace = ok("codex", [{ id: "primary", label: "5-hour", usedPct: 90, resetsAt: NOW + 3600_000, duration: 18000 }]);
  assert.match(failover.nearly(pace, "codex", "", NOW).words, /runs out in 2\dm at this pace/);
  // Only the windows that bind the model: Opus's weekly doesn't stop Sonnet.
  const claude = ok("claude", [win("session", 20), win("weekly", 40), win("weekly-opus", 99)]);
  assert.ok(failover.nearly(claude, "claude", "opus", NOW));
  assert.equal(failover.nearly(claude, "claude", "sonnet", NOW), null);
  assert.equal(failover.nearly({ id: "claude", status: "unavailable", reason: "x" }, "claude", "", NOW), null, "nothing known: neutral");
});

test("the next agent: in order, skipping the one that ran out and any not installed, signed out, nearly spent or limited lately", () => {
  const usage = (providers) => ({ providers });
  const none = new Map();
  assert.deepEqual(failover.next({ from: "devin", catalog, usage: usage([]), limited: none, now: NOW }), { agent: "claude" });
  assert.deepEqual(failover.next({ from: "claude", order: ["devin", "codex"], catalog, usage: usage([]), limited: none, now: NOW }), { agent: "devin" });
  const blocked = usage([{ id: "claude", status: "unavailable", reason: "Not signed in to Claude Code" }, ok("cursor", [win("total", 97)])]);
  assert.deepEqual(failover.next({ from: "devin", catalog, usage: blocked, limited: none, now: NOW }), { agent: "codex" });
  const notInstalled = { agents: catalog.agents.map((a) => ({ ...a, installed: a.id !== "claude" })) };
  assert.deepEqual(failover.next({ from: "devin", catalog: notInstalled, usage: usage([]), limited: none, now: NOW }), { agent: "cursor" });
  const lately = new Map([["claude", NOW - 10 * 60_000], ["cursor", NOW - 2 * 3600_000]]);
  assert.deepEqual(failover.next({ from: "devin", catalog, usage: usage([]), limited: lately, now: NOW }), { agent: "cursor" }, "an hour on, a limit no longer counts");
  const spent = usage(["claude", "cursor", "codex"].map((id) => ok(id, [win("w", 99)])));
  assert.equal(failover.next({ from: "devin", catalog, usage: spent, limited: none, now: NOW }), null);
  assert.deepEqual(failover.normalize(["devin", "devin", "nope", "codex"]), ["devin", "codex", "claude", "cursor"]);
  assert.deepEqual(failover.trigger({ agent: "devin", usage: usage([]), limited: new Map([["devin", NOW - 60_000]]), now: NOW }), { why: "Devin hit its usage limit" });
});

const projectOf = async () => (await api("GET", "/api/projects")).projects.find((p) => !p.root);
const setConfig = (harness) => api("POST", "/api/config", { harness });

/** Codex's rate limits as its own session logs keep them (usage.js codexFromLogs), `pct` used of its 5-hour window. */
function codexUsage(pct) {
  const d = new Date();
  const dir = path.join(CODEX_HOME, "sessions", String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0"));
  fs.mkdirSync(dir, { recursive: true });
  const line = { type: "event_msg", payload: { type: "token_count", rate_limits: { primary: { used_percent: pct, window_minutes: 300, resets_in_seconds: 9000 } } } };
  fs.writeFileSync(path.join(dir, "rollout.jsonl"), JSON.stringify(line) + "\n");
}

const lastAgent = async (id) => (await messagesOf(id)).filter((m) => m.role === "assistant").at(-1).agent;
const switched = async (id, re) => (await messagesOf(id)).some((m) => m.role === "event" && re.test(m.text || ""));

test("settings: Settings' switch and order, a project's own switch or null to follow", async () => {
  const c = (await setConfig({ failover: true, failoverOrder: ["devin", "devin", "codex"] })).config || (await api("GET", "/api/config")).config;
  assert.deepEqual([c.harness.failover, c.harness.failoverOrder], [true, ["devin", "codex", "claude", "cursor"]]);
  const p = await projectOf();
  assert.equal(p.failover, null);
  assert.equal((await api("POST", `/api/projects/${p.id}`, { failover: false })).project.failover, false);
  assert.equal((await api("POST", `/api/projects/${p.id}`, { failover: null })).project.failover, null);
  assert.equal((await api("POST", `/api/projects/${p.id}`, { failover: "yes" })).ok, false);
});

test("a worker on a nearly spent plan starts its next turn on the next agent", async () => {
  await setConfig({ failover: true, failoverOrder: ["codex", "claude", "devin", "cursor"] });
  codexUsage(99);
  const t = await spawnTask("spent codex", "stub:report=ready-for-review", { opts: { agent: "codex" } });
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "its first turn, which reads Codex's usage");
  await waitFor(idle(t.taskId), 10000, "idle");
  assert.equal(await lastAgent(t.taskId), "codex");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "Once more." })).ok, true);
  await waitFor(() => switched(t.taskId, /^Switched from Codex to \w+: Codex's 5-hour limit is 99% used$/), 15000, "the switch");
  await waitFor(idle(t.taskId), 15000, "the turn on the next agent");
  assert.notEqual(await lastAgent(t.taskId), "codex");
  assert.ok(eventsOf(t.taskId).some((e) => e.name === "failover"), "in Activity");
});

test("a worker whose agent hits its usage limit carries on on the next agent", async () => {
  await setConfig({ failover: true, failoverOrder: ["codex", "claude", "devin", "cursor"] });
  codexUsage(10);
  const t = await spawnTask("devin out", "stub:devinlimit\nstub:report=ready-for-review", { opts: { agent: "devin" } });
  await waitFor(statusIs(t.taskId, "ready-for-review"), 20000, "the report from Codex");
  assert.ok(await switched(t.taskId, /^Switched from Devin to Codex: Devin hit its usage limit$/));
  assert.equal(await lastAgent(t.taskId), "codex");
  assert.equal((await api("GET", `/api/runs/${t.taskId}`)).run.opts.agent, "codex", "pinned to it");
  assert.ok((await messagesOf(t.taskId)).some((m) => m.role === "assistant" && m.agent === "devin"), "Devin ran the turn that hit the limit");
  assert.ok(eventsOf(t.taskId).some((e) => e.name === "failover"));
});

test("an orchestrator out of usage always fails over, its project's pick with it", async () => {
  await setConfig({ failover: false, failoverOrder: ["codex", "claude", "devin", "cursor"] });
  codexUsage(10);
  const p = await projectOf();
  const orch = (await api("POST", `/api/projects/${p.id}/orchestrator`, {})).runId;
  assert.equal((await api("POST", `/api/runs/${orch}/followup`, { text: "stub:limit" })).ok, true);
  await waitFor(() => switched(orch, /^Switched from Claude to Codex: Claude hit its usage limit$/), 20000, "the switch");
  await waitFor(async () => (await lastAgent(orch)) === "codex" && (await idle(orch)()), 15000, "its turn resumed on Codex");
  assert.ok((await messagesOf(orch)).some((m) => m.role === "assistant" && m.agent === "claude"), "Claude ran the turn that hit the limit");
  assert.equal((await projectOf()).agents.orchestrator.agent, "codex");
  await api("POST", `/api/projects/${p.id}`, { agents: { orchestrator: null } });
});

test("failover off for the project: a usage limit waits for you", async () => {
  await setConfig({ failover: true });
  const p = await projectOf();
  await api("POST", `/api/projects/${p.id}`, { failover: false });
  const t = await spawnTask("no failover", "stub:devinlimit", { opts: { agent: "devin" } });
  await waitFor(statusIs(t.taskId, "usage-limit"), 15000, "usage-limit");
  assert.equal(await lastAgent(t.taskId), "devin");
  await api("POST", `/api/projects/${p.id}`, { failover: null });
});

test.after(() => fs.rmSync(CODEX_HOME, { recursive: true, force: true }));
