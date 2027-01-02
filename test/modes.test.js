/**
 * Each agent's own permission modes (server/modes.js): the ladder every agent
 * has a mode on, a chat's mode settled to its agent's own (store.jobOpts),
 * Settings' default per agent, and what a chat keeps when it changes agent.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-modes-")));
Object.assign(process.env, { BRIDGE_DATA_DIR: path.join(tmp, "data"), BRIDGE_ENV_FILE: path.join(tmp, "none.env"), BRIDGE_DEMO: "" });

const modes = require("../server/modes");
const store = require("../server/store");
const session = require("../server/session");
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("every agent has a mode on every rung, under its own name, and an id two agents share is on one rung", () => {
  for (const [agent, rows] of Object.entries(modes.MODES)) {
    for (const rung of modes.RUNGS) assert.ok(rows.some((r) => r.rung === rung), `${agent} on ${rung}`);
    for (const r of rows) assert.ok(r.name && r.meaning && r.how, `${agent} ${r.id}`);
  }
  const seen = {};
  for (const rows of Object.values(modes.MODES)) for (const r of rows) assert.equal((seen[r.id] ||= r.rung), r.rung, r.id);
});

test("any agent's mode, or a rung's name, settles to the agent at hand's own", () => {
  assert.equal(modes.native("cursor", "bypassPermissions"), "run-everything");
  assert.equal(modes.native("codex", "acceptEdits"), "default");
  assert.equal(modes.native("devin", "auto-review"), "smart");
  assert.equal(modes.native("claude", "ask"), "manual", "the first of Claude's two on the rung");
  assert.equal(modes.native("claude", "dontAsk"), "dontAsk", "an agent's own mode stays itself");
  assert.equal(modes.native("cursor", "reads"), "ask");
  assert.equal(modes.native("devin", "full"), "bypass");
  assert.equal(modes.native("codex", "untrusted"), "", "an id no agent has");
});

test("a chat's mode is its agent's own: the one it named, else Settings' default for that agent, else the one that runs everything", () => {
  const run = (opts) => ({ runId: "r1", opts });
  assert.equal(store.jobOpts({}, run({ agent: "cursor" })).permissionMode, "run-everything");
  assert.equal(store.jobOpts({}, run({ agent: "codex", permissionMode: "acceptEdits" })).permissionMode, "default");
  const config = { followup: { modes: { devin: "smart", cursor: "allowlist" } } };
  assert.equal(store.jobOpts(config, run({ agent: "devin" })).permissionMode, "smart");
  assert.equal(store.jobOpts(config, run({ agent: "cursor" })).permissionMode, "allowlist");
  assert.equal(store.jobOpts(config, run({ agent: "claude" })).permissionMode, "bypassPermissions");
  assert.equal(store.jobOpts(config, run({ agent: "devin", permissionMode: "plan" })).permissionMode, "plan");
});

test("an approved plan builds in your default for the agent; on a Plan default, the narrowest mode that can still edit", () => {
  const plan = { followup: { modes: { claude: "plan", codex: "plan", cursor: "plan", devin: "plan" } } };
  const built = (agent, config) => session.workingMode("r3", "default", agent, config);
  assert.deepEqual(["claude", "codex", "cursor", "devin"].map((a) => built(a, plan)), ["manual", "read-only", "allowlist", "accept-edits"], "Cursor's and Devin's Ask can't edit");
  assert.equal(built("cursor", { followup: { modes: { cursor: "auto-review" } } }), "auto-review");
});

test("once an adaptive pick moves the agent, a chat's own mode keeps its rung and one that never picked takes your default for the new agent", () => {
  const config = { followup: { modes: { cursor: "allowlist" } } };
  assert.equal(store.modeAfter(config, { opts: {} }, { agent: "cursor", permissionMode: "bypassPermissions" }), "allowlist", "the default carried from the first agent isn't the chat's");
  assert.equal(store.modeAfter(config, { opts: {} }, { agent: "codex", permissionMode: "bypassPermissions" }), "full-access");
  assert.equal(store.modeAfter(config, { opts: { permissionMode: "acceptEdits" } }, { agent: "cursor", permissionMode: "acceptEdits" }), "allowlist");
});

test("Don't ask says only pre-approved tools run, not that nothing may change", () => {
  assert.match(session.permissionRule("dontAsk"), /DON'T ASK MODE: only what your mode pre-approves runs/);
  assert.doesNotMatch(session.permissionRule("dontAsk"), /without changing anything/);
});

test("Settings keeps a default per agent, only that agent's own ids", () => {
  store.writeConfig({ followup: { modes: { cursor: "auto-review", codex: "bypassPermissions", nobody: "plan" } } });
  assert.deepEqual(store.readConfig().followup.modes, { cursor: "auto-review" });
  store.writeConfig({ followup: { modes: { codex: "read-only" } } });
  assert.deepEqual(store.readConfig().followup.modes, { cursor: "auto-review", codex: "read-only" }, "one agent's pick keeps the others'");
});

test("a chat that changes agent keeps its rung, and says so; one on the default follows the new agent's default", () => {
  const moved = (opts, to) => session.agentMode({ runId: "r2", opts }, opts.agent, to);
  assert.equal(moved({ agent: "claude", permissionMode: "acceptEdits" }, "cursor"), "allowlist");
  assert.equal(moved({ agent: "cursor", permissionMode: "run-everything" }, "devin"), "bypass");
  assert.equal(moved({ agent: "claude", permissionMode: "plan" }, "codex"), null, "plan is plan everywhere");
  assert.equal(moved({ agent: "claude" }, "codex"), null);
  assert.match(session.modeMove({ runId: "r2", opts: { agent: "claude", permissionMode: "acceptEdits" } }, "claude", "cursor", "allowlist"), /Accept edits → Agent \(allowlist\)/);
});
