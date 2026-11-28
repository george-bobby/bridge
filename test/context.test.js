/**
 * What Bridge adds to every API call of a session: each role's MCP servers
 * (the `--settings` JSON) and how long a resumed turn waits for them.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-context-")));
process.env.BRIDGE_DATA_DIR = path.join(tmp, "data");
process.env.BRIDGE_ENV_FILE = path.join(tmp, "none.env");
process.env.SLACK_USER_NAME = "Ada";

const jobs = require("../server/jobs");
const store = require("../server/store");

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const settings = (role) => JSON.parse(jobs.sessionSettings(role, store.readConfig()));

test("MCP servers per role: the orchestrator loads none, workers all of yours, a list is an allowlist", () => {
  assert.deepEqual(store.readConfig().harness.mcp, { orchestrator: "none", worker: "all" });
  const o = settings("orchestrator");
  assert.deepEqual([o.allowedMcpServers, o.disableClaudeAiConnectors], [[], true]);
  assert.ok(o.hooks.PreToolUse[0].hooks[0].command.endsWith("guard.js"), "the guard hook stays");
  for (const role of ["task", "slack"]) {
    const w = settings(role);
    assert.deepEqual(Object.keys(w), ["hooks"], `${role}: Claude's own config, untouched`);
  }

  store.writeConfig({ harness: { mcp: { worker: ["chrome-devtools", "mercor-mcp", "chrome-devtools", ""], orchestrator: "all" } } });
  assert.deepEqual(settings("task").allowedMcpServers, [{ serverName: "chrome-devtools" }, { serverName: "mercor-mcp" }]);
  assert.equal(settings("task").disableClaudeAiConnectors, true, "no connector listed: none fetched");
  assert.deepEqual(Object.keys(settings("orchestrator")), ["hooks"]);

  store.writeConfig({ harness: { mcp: { worker: ["claude.ai Linear"] } } });
  assert.deepEqual(settings("slack"), { allowedMcpServers: [{ serverName: "claude.ai Linear" }], hooks: settings("slack").hooks });

  // Anything else is ignored; the stored value stays.
  store.writeConfig({ harness: { mcp: { worker: "some", orchestrator: 3 } } });
  assert.deepEqual(store.readConfig().harness.mcp, { orchestrator: "all", worker: ["claude.ai Linear"] });
  store.writeConfig({ harness: { mcp: { orchestrator: "none", worker: "all" } } });
});

test("only a resumed turn that loads MCP servers waits for them", () => {
  const config = store.readConfig();
  assert.equal(config.harness.mcpWaitSec, 30);
  assert.equal(jobs.mcpWaitMs("task", config), 30000);
  assert.equal(jobs.mcpWaitMs("orchestrator", config), 0, "no servers, nothing to wait for");
  store.writeConfig({ harness: { mcpWaitSec: 0 } });
  assert.equal(jobs.mcpWaitMs("task", store.readConfig()), 0);
  store.writeConfig({ harness: { mcpWaitSec: 999 } });
  assert.equal(store.readConfig().harness.mcpWaitSec, 120);
  store.writeConfig({ harness: { mcpWaitSec: 30 } });
});
