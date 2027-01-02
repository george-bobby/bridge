// jobs.pause: while an agent's update installs or it restarts
// (server/upgrades.js), a new turn of that agent waits in its chat's queue and
// starts once the pause ends; another agent's pause leaves it alone. A restart
// stops the agent's chats and resumes each in its own session; a change to
// what it loads marks it while a process from before runs. In-process, on the
// stub agent.
const test = require("node:test");
const assert = require("node:assert/strict");
const { until } = require("./scratch");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-pause-")));
const WORK = path.join(tmp, "work");
fs.mkdirSync(WORK);
Object.assign(process.env, {
  BRIDGE_DATA_DIR: path.join(tmp, "data"),
  BRIDGE_ENV_FILE: path.join(tmp, "none.env"),
  BRIDGE_MCP_HOME: path.join(tmp, "home"),
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude-home"),
  CLAUDE_BIN: path.join(__dirname, "stub.js"),
  STUB_LOG: path.join(tmp, "stub.log"),
  ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
});
const store = require("../server/store");
const jobs = require("../server/jobs");
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("an agent's update holds only its own new turns, and lets them go after", async () => {
  const id = "1799000000.000100";
  const run = store.blankRun(id, { text: "hi" });
  run.opts = { workdir: WORK };
  store.saveRun(run);
  const config = store.readConfig();

  jobs.pause("codex", true);
  jobs.startFollowup(id, "stub:say=first", { config });
  assert.equal(jobs.isRunning(id), true, "Codex's update doesn't hold a Claude chat");
  await until("first turn over", () => !jobs.isRunning(id));
  jobs.pause("codex", false);

  jobs.pause("claude", true);
  const out = jobs.startFollowup(id, "stub:say=second", { config });
  assert.deepEqual([out.queued, out.held], [true, false], "queued, not held for a restart");
  assert.equal(jobs.isRunning(id), false);
  assert.equal(jobs.pendingCount(id), 1);
  assert.ok(fs.existsSync(path.join(tmp, "data", "held.json")), "kept for the next server if this one stops meanwhile");
  jobs.pause("claude", false);
  assert.equal(jobs.isRunning(id), true, "it starts once the new binary is in place");
  assert.equal(jobs.pendingCount(id), 0);
  assert.ok(!fs.existsSync(path.join(tmp, "data", "held.json")));
  await until("second turn over", () => !jobs.isRunning(id));
  assert.match(store.loadRun(id).messages.filter((m) => m.role === "assistant").map((m) => m.text).join("\n"), /second/);
});

const chat = (id, meta) => {
  const run = store.blankRun(id, { text: "hi" });
  run.opts = { workdir: WORK };
  store.saveRun(run);
  if (meta) require("../server/tasks").writeMeta(id, meta);
};
const said = (id) => store.loadRun(id).messages.filter((m) => m.role === "assistant").map((m) => m.text).join("\n");

test("a paused chat's new turns wait, the orchestrator's and the harness's too, until you resume it or write to it yourself", async () => {
  const config = store.readConfig();
  const id = "1799000000.000400";
  chat(id);
  assert.equal(jobs.pauseChat(id, true), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tmp, "data", "paused.json"), "utf8")), [id], "kept for the next server");
  assert.equal(jobs.startFollowup(id, "stub:say=from-orchestrator", { config, by: "orchestrator-x" }).queued, true);
  jobs.startFollowup(id, "stub:say=a-nudge", { config, role: "harness", queue: true });
  jobs.recheck(config);
  assert.deepEqual([jobs.isRunning(id), jobs.pendingCount(id)], [false, 2], "the tick's recheck leaves a paused chat alone");
  assert.deepEqual(jobs.pausedIds(), [id]);
  jobs.pauseChat(id, false);
  assert.equal(jobs.isRunning(id), true, "resumed, what waited goes at once");
  await until("both ran", () => !jobs.isRunning(id) && jobs.pendingCount(id) === 0);
  assert.match(JSON.stringify(store.loadRun(id).messages.filter((m) => m.role !== "assistant")), /from-orchestrator[\s\S]*a-nudge/, "both went, as one turn");

  // Your own message to a paused chat resumes it, and starts without a queue of its own.
  jobs.pauseChat(id, true);
  jobs.startFollowup(id, "stub:say=still-waiting", { config, by: "orchestrator-x" });
  jobs.startFollowup(id, "stub:say=mine", { config });
  assert.deepEqual([jobs.chatPaused(id), jobs.isRunning(id), jobs.pendingCount(id)], [false, true, 1]);
  await until("mine ran", () => !jobs.isRunning(id));
  // The turn's end hands the chat to its queue (harness.onJobEnd).
  jobs.drain(id);
  await until("then what waited", () => !jobs.isRunning(id) && jobs.pendingCount(id) === 0 && /still-waiting/.test(said(id)));
  assert.match(said(id), /mine[\s\S]*still-waiting/);
});

test("while workers strain the Mac, an orchestrator's worker's new turns wait; yours, a chat of your own's and an off switch don't", async () => {
  const load = require("../server/load");
  const { on, heavies } = load;
  let strained = true;
  let heavy = [{ runId: "t-heavy", cores: 6, top: "pytest ×8" }];
  load.on = () => strained;
  load.heavies = () => heavy;
  try {
    const config = store.readConfig();
    assert.equal(config.harness.strainHold, true, "on by default");
    const w = "t-270101-000001-strain-worker";
    const own = "t-270101-000002-own-task";
    chat(w, { spawnedBy: "orchestrator-x" });
    chat(own, {});
    // A worker's first turn and a follow-up from its orchestrator wait, and say why.
    assert.equal(jobs.startTask(w, { config }), null);
    assert.match(store.loadRun(w).messages.at(-1).text, /less loaded/);
    assert.deepEqual(jobs.strainHeld(), [w]);
    // A chat you started yourself isn't held.
    jobs.startFollowup(own, "stub:say=own-chat", { config, by: "orchestrator-x" });
    assert.equal(jobs.isRunning(own), true);
    await until("own chat done", () => !jobs.isRunning(own));
    // Only Bridge's workers being heavy holds anything: an orchestrator alone, or outside load, doesn't.
    heavy = [{ runId: "orchestrator-x", cores: 3, top: "node" }];
    jobs.recheck(config);
    assert.equal(jobs.isRunning(w), true, "nothing heavy of Bridge's workers: it goes");
    await until("first turn done", () => !jobs.isRunning(w));
    heavy = [{ runId: "t-heavy", cores: 6, top: "pytest ×8" }];
    jobs.startFollowup(w, "stub:say=from-orchestrator", { config, by: "orchestrator-x" });
    assert.deepEqual([jobs.isRunning(w), jobs.pendingCount(w)], [false, 1]);
    // Yours goes, taking what waited with it.
    jobs.startFollowup(w, "stub:say=yours", { config, queue: true });
    assert.equal(jobs.isRunning(w), true);
    await until("yours ran", () => !jobs.isRunning(w) && jobs.pendingCount(w) === 0);
    assert.match(said(w), /yours/);
    // Held again, the strain clearing lets it go on the next recheck.
    jobs.startFollowup(w, "stub:say=after-strain", { config, by: "orchestrator-x" });
    jobs.recheck(config);
    assert.equal(jobs.isRunning(w), false);
    strained = false;
    jobs.recheck(config);
    assert.equal(jobs.isRunning(w), true);
    await until("after-strain ran", () => !jobs.isRunning(w));
    // Switched off in Health, nothing waits.
    strained = true;
    store.writeConfig({ ...config, harness: { ...config.harness, strainHold: false } });
    jobs.startFollowup(w, "stub:say=hold-off", { config: store.readConfig(), by: "orchestrator-x" });
    assert.equal(jobs.isRunning(w), true);
    await until("hold-off ran", () => !jobs.isRunning(w));
  } finally {
    Object.assign(load, { on, heavies });
    const c = store.readConfig();
    store.writeConfig({ ...c, harness: { ...c.harness, strainHold: true } });
  }
});

test("a restart stops the agent's turns and resumes each in its own session; other agents' chats carry on", async () => {
  const up = require("../server/upgrades");
  const row = (id) => up.view().agents.find((a) => a.id === id);
  const id = "1799000000.000200";
  const run = store.blankRun(id, { text: "hi" });
  run.opts = { workdir: WORK };
  store.saveRun(run);
  const config = store.readConfig();
  jobs.startFollowup(id, "stub:wait=30", { config });
  await until("the long turn under way", () => jobs.isRunning(id) && (store.loadRun(id).messages.at(-1).steps || []).length > 0);
  const session = store.loadRun(id).sessionId;
  assert.ok(session);

  // A change while it runs: Claude's row says it needs a restart; Codex, with nothing live, doesn't.
  up.changed("claude", "MCP servers");
  up.changed("claude", "plugins");
  up.changed("codex", "plugins");
  // Through Settings › Skills, as the app adds one.
  require("../server/customize").createSkill({ agent: "claude", scope: "user", name: "fresh one" });
  assert.deepEqual(row("claude").stale, { what: ["MCP servers", "plugins", "skills"], chats: 1 });
  assert.equal(row("codex").stale, null);

  // Restarting Codex touches no Claude chat.
  await up.restart("codex");
  assert.equal(jobs.isRunning(id), true);
  assert.deepEqual(row("codex").restarted.stopped, 0);

  const before = fs.readFileSync(process.env.STUB_LOG, "utf8").split("\n").filter(Boolean).length;
  const other = "1799000000.000300";
  const second = store.blankRun(other, { text: "hi" });
  second.opts = { workdir: WORK };
  store.saveRun(second);
  const restarting = up.restart("claude");
  assert.equal(row("claude").state, "restarting");
  const sent = jobs.startFollowup(other, "stub:say=later", { config });
  assert.deepEqual([sent.queued, jobs.isRunning(other)], [true, false], "a new Claude turn waits out the restart");
  await restarting;
  await until("the waiting turn ran", () => !jobs.isRunning(other) && store.loadRun(other).messages.some((m) => m.role === "assistant" && /later/.test(m.text || "")));
  assert.deepEqual([row("claude").restarted.stopped, row("claude").restarted.resumed, row("claude").stale], [1, 1, null]);
  await until("resumed and done", () => !jobs.isRunning(id) && store.loadRun(id).messages.some((m) => m.role === "harness" && /Pick up where you left off/.test(m.text)));
  const after = store.loadRun(id);
  const texts = after.messages.map((m) => `${m.role}:${m.state || ""}:${m.text || ""}`);
  assert.ok(texts.some((t) => /^event::Stopped to restart Claude: it picks up in the same session/.test(t)), texts.join("\n"));
  assert.ok(after.messages.some((m) => m.role === "assistant" && m.state === "stopped"), "the cut turn is marked stopped");
  assert.equal(after.sessionId, session, "the same session");
  const launches = fs.readFileSync(process.env.STUB_LOG, "utf8").split("\n").filter(Boolean).slice(before).map((l) => JSON.parse(l)).filter((l) => l.argv);
  assert.ok(launches.some((l) => l.argv.includes("--resume") && l.argv.includes(session)), "resumed with --resume <its session>");
  assert.equal(after.action === "running", false);
});
