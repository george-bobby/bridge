/**
 * What Bridge adds to every API call of a session: each role's MCP servers
 * (the `--settings` JSON), the orchestrator's roster (compact once, then only
 * what changed) and the size of the prompts themselves.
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
const roster = require("../server/roster");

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
  assert.equal(settings("orchestrator").allowedMcpServers, undefined);

  store.writeConfig({ harness: { mcp: { worker: ["claude.ai Linear"] } } });
  assert.deepEqual(settings("slack"), { allowedMcpServers: [{ serverName: "claude.ai Linear" }], hooks: settings("slack").hooks });

  // Anything else is ignored; the stored value stays.
  store.writeConfig({ harness: { mcp: { worker: "some", orchestrator: 3 } } });
  assert.deepEqual(store.readConfig().harness.mcp, { orchestrator: "all", worker: ["claude.ai Linear"] });
  store.writeConfig({ harness: { mcp: { orchestrator: "none", worker: "all" } } });
});

test("a server's cost per call is its tool names, ~1.9 characters a token", () => {
  const { toolTokens } = require("../server/mcp");
  assert.equal(toolTokens("mercor-mcp", [{ name: "linear_get_issue" }]), Math.round("mcp__mercor-mcp__linear_get_issue\n".length / 1.9));
  assert.equal(toolTokens("claude.ai Claude Docs", [{ name: "guide" }]), Math.round("mcp__claude_ai_Claude_Docs__guide\n".length / 1.9));
  // 2,147 names like the measured gateway's (~45 characters each) are ~52k tokens.
  assert.ok(Math.abs(toolTokens("mercor-mcp", Array.from({ length: 2147 }, (_, i) => ({ name: `linear_prepare_save_issue_${i}`.slice(0, 27) }))) - 52000) < 3000);
});

test("the orchestrator compacts at a 200k window; workers keep Claude's own", () => {
  assert.equal(settings("orchestrator").autoCompactWindow, 200000);
  assert.equal(settings("task").autoCompactWindow, undefined);
  store.writeConfig({ harness: { orchestratorCompactK: 50 } });
  assert.equal(settings("orchestrator").autoCompactWindow, 100000, "Claude's minimum");
  store.writeConfig({ harness: { orchestratorCompactK: 0 } });
  assert.equal(settings("orchestrator").autoCompactWindow, undefined);
  store.writeConfig({ harness: { orchestratorCompactK: 200 } });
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

const session = (id, over = {}) => ({ id, title: `Task ${id}`, kind: "task", project: "web", status: "working", live: false, awaiting: false, agent: "claude", branch: `me/${id}`, pr: "", linearKey: "", linearUrl: "", slack: "", report: "", reportStatus: "", tldr: "Did a thing.", updatedAt: 1700000000, ...over });

test("the prompt's roster is compact: no times or TL;DRs, defaults left out", () => {
  const list = [session("a", { pr: "https://github.com/o/r/pull/7", status: "ready-for-review", reportStatus: "ready-for-review", linearKey: "WEB-1", linearUrl: "https://linear.app/o/issue/WEB-1/x" }), session("b", { live: true, agent: "codex" })];
  const md = roster.markdown(list, { scope: "all projects", bridge: "bridge", compact: true });
  assert.match(md, /- `a` \*\*Task a\*\* \(ready-for-review, project web\) PR https:\/\/github\.com\/o\/r\/pull\/7 · WEB-1$/m);
  assert.match(md, /- `b` \*\*Task b\*\* \(working, LIVE, codex, project web\) branch `me\/b`$/m);
  assert.doesNotMatch(md, /TL;DR:|updated|linear\.app|idle/);
  const full = roster.markdown(list, { scope: "all projects", bridge: "bridge" });
  assert.match(full, /TL;DR: Did a thing\./);
  assert.match(full, /linear\.app/);
  // At most PROMPT_MAX rows in the prompt; `bridge sessions` has the rest.
  const many = Array.from({ length: roster.PROMPT_MAX + 5 }, (_, i) => session(`s${i}`));
  const capped = roster.markdown(many, { compact: true });
  assert.equal(capped.split("\n").filter((l) => l.startsWith("- `")).length, roster.PROMPT_MAX);
  assert.match(capped, /5 older sessions not listed: `bridge sessions` has them all/);
});

test("a later turn carries only the chats that changed", () => {
  const before = roster.rows([session("a"), session("b"), session("c")]);
  assert.equal(roster.diff(before, before), "", "nothing changed, nothing said");
  // A touch (time) or a new TL;DR alone isn't news; status, LIVE and PR are.
  assert.equal(roster.diff(before, roster.rows([session("a", { updatedAt: 1800000000, tldr: "Other." }), session("b"), session("c")])), "");
  const after = roster.rows([session("a", { status: "ready-for-review", pr: "https://github.com/o/r/pull/9" }), session("c", { live: true }), session("d")]);
  const note = roster.diff(before, after, { bridge: "bridge" });
  assert.match(note, /^\(Bridge: chats that changed since your last turn; `bridge sessions` lists them all\./);
  assert.match(note, /- `a` \*\*Task a\*\* \(ready-for-review\) PR https:\/\/github\.com\/o\/r\/pull\/9/);
  assert.match(note, /- `c` \*\*Task c\*\* \(working, LIVE\)/);
  assert.match(note, /- `d` \*\*Task d\*\* \(working\) branch `me\/d` · new/);
  assert.match(note, /- archived or gone: `b`\)$/);
  const lots = roster.rows(Array.from({ length: 20 }, (_, i) => session(`n${i}`)));
  assert.match(roster.diff({}, lots, { cap: 15 }), /- and 5 more\)$/);
});

test("what Bridge adds to every call stays small", () => {
  const config = store.readConfig();
  const worker = jobs.systemPrompt({ runId: "t-size-worker", kind: "task" }, config);
  const orch = jobs.systemPrompt({ runId: "orchestrator", kind: "orchestrator" }, config);
  const pipeline = require("../server/pipeline").prompt({ task: "Fix the export.", values: { URL: "https://linear.app/acme/issue/WEB-1/x", BRIEF: "/x/brief.md", USER: "Ada", BRIDGE: "/x/bin/bridge" }, rules: "" });
  // Paths here are a scratch data dir's; a real home's are about as long.
  assert.ok(worker.length < 6400, `worker system prompt: ${worker.length} chars`);
  assert.ok(orch.length < 9400, `orchestrator system prompt (no sessions yet): ${orch.length} chars`);
  assert.ok(pipeline.length < 8200, `worker's first message: ${pipeline.length} chars`);
  // The memory index is delivered once: Bridge's prompt says it's already here.
  assert.match(worker, /## This project's memory\nIts MEMORY\.md, shared by every agent, is below: no need to read it\./);
});
