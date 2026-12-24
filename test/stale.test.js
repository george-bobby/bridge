/**
 * Nothing a cache holds outlives the change that made it wrong: a refresh
 * never answers with a read that started before it, Bridge's own writes
 * (a PR it opened, pushed to or merged; a skill or a Claude Code plugin it
 * changed) read what they touched again, and Slack's names last a day.
 * In-process, on scratch data, with a fake gh and a fake claude.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-stale-")));
const HOME = path.join(tmp, "home");
const BIN = path.join(tmp, "bin");
fs.mkdirSync(HOME);
fs.mkdirSync(BIN);
const FEED_LOG = path.join(tmp, "feed.log");
const GH_LOG = path.join(tmp, "gh.log");
const COMMANDS = path.join(tmp, "commands.json");
const PLUGINS = path.join(tmp, "plugins.json");

// The pulls feed's gh (BRIDGE_GH): test/gh.js, every search logged.
fs.writeFileSync(path.join(tmp, "gh-feed"), `#!/bin/sh\nexec "${process.execPath}" "${path.join(__dirname, "gh.js")}" "$@"\n`, { mode: 0o755 });
// The gh a PR's activity runs (on EXTRA_PATH): one open PR, each call logged.
fs.writeFileSync(
  path.join(BIN, "gh"),
  `#!/bin/sh\necho "$1 $2" >> "${GH_LOG}"\ncase "$1 $2" in\n  "pr view") echo '{"number":5,"title":"Fix","url":"https://github.com/acme/web/pull/5","state":"OPEN","comments":[],"reviews":[],"statusCheckRollup":[]}' ;;\n  "api graphql") echo '{"data":{"repository":{"pullRequest":{"commits":{"nodes":[]}}}}}' ;;\n  *) echo '[]' ;;\nesac\n`,
  { mode: 0o755 },
);
// Claude Code: its plugin list from PLUGINS, and an initialize handshake answering COMMANDS.
const CLAUDE = path.join(BIN, "claude.js");
fs.writeFileSync(
  CLAUDE,
  `#!/usr/bin/env node
const fs = require("fs");
const a = process.argv.slice(2);
if (a[0] === "plugin") {
  if (a[1] === "list") process.stdout.write(fs.readFileSync(${JSON.stringify(PLUGINS)}, "utf8"));
  process.exit(0);
}
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const ev = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    const commands = JSON.parse(fs.readFileSync(${JSON.stringify(COMMANDS)}, "utf8")).map((name) => ({ name, description: "(user)" }));
    process.stdout.write(JSON.stringify({ type: "control_response", response: { request_id: ev.request_id, response: { commands, models: [] } } }) + "\\n");
  }
});
`,
  { mode: 0o755 },
);

Object.assign(process.env, {
  BRIDGE_DATA_DIR: path.join(tmp, "data"),
  BRIDGE_ENV_FILE: path.join(tmp, "none.env"),
  BRIDGE_DEMO: "",
  BRIDGE_GH: path.join(tmp, "gh-feed"),
  FAKE_GH_LOG: FEED_LOG,
  EXTRA_PATH: BIN,
  CLAUDE_BIN: CLAUDE,
  BRIDGE_MCP_HOME: HOME,
  INCIDENT_API_KEY: "inc-test",
  SLACK_USER_TOKEN: "xoxp-test",
});
for (const k of ["GH_TOKEN", "CLAUDE_CONFIG_DIR"]) delete process.env[k];

const bus = require("../server/bus");
const sources = require("../server/sources");
const changes = require("../server/changes");
const agents = require("../server/agents");
const customize = require("../server/customize");
const slack = require("../server/slack");
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const lines = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").filter(Boolean) : []);
const tick = () => new Promise((r) => setImmediate(r));
const told = [];
bus.listen((event, data) => told.push([event, data]));

test("a refresh never answers with a read that started before it, and the read it overtook isn't kept", async () => {
  const gates = [];
  globalThis.fetch = async () => {
    const n = gates.length;
    await new Promise((open) => gates.push(open));
    return { ok: true, status: 200, json: async () => ({ incidents: [{ id: `read-${n}` }] }) };
  };
  const ids = (feed) => feed.incidents.map((i) => i.id);
  const first = sources.incidents();
  await tick();
  const second = sources.incidents({ refresh: true });
  const third = sources.incidents({ refresh: true });
  await tick();
  assert.equal(gates.length, 2, "the refresh read again; a second refresh joined it");
  gates[1]();
  assert.deepStrictEqual(ids(await second), ["read-1"]);
  assert.deepStrictEqual(ids(await third), ["read-1"]);
  gates[0]();
  assert.deepStrictEqual(ids(await first), ["read-0"], "the older read still answers whoever asked for it");
  assert.deepStrictEqual(ids(await sources.incidents()), ["read-1"], "but isn't kept over the newer one");
  assert.equal(gates.length, 2, "and the newer one is what's cached");
});

test("Bridge's own PR writes: the pulls feeds and that PR's activity read GitHub again, and the app is told to", async () => {
  const PR = "https://github.com/acme/web/pull/5";
  await sources.pulls();
  await changes.activity(PR);
  fs.rmSync(FEED_LOG, { force: true });
  fs.rmSync(GH_LOG, { force: true });
  await sources.pulls();
  await changes.activity(PR);
  assert.equal(lines(FEED_LOG).length, 0, "the feed is cached");
  assert.equal(lines(GH_LOG).length, 0, "so is the PR's activity");

  told.length = 0;
  sources.prChanged([PR]);
  assert.deepStrictEqual(told, [["feed", { name: "pulls" }]], "the app reads the feed now, not at its next poll");
  await sources.pulls();
  assert.ok(lines(FEED_LOG).length > 0, "the feed asked GitHub again");
  await changes.activity(PR);
  assert.deepStrictEqual(lines(GH_LOG).filter((l) => l === "pr view"), ["pr view"], "and so did the PR's activity");

  told.length = 0;
  sources.prChanged([]);
  assert.deepStrictEqual(told, [], "a push with no PR changes no feed");
});

test("a skill or a Claude Code plugin changed through Bridge: the slash commands, the plugin list and Claude's MCP servers are read again", async () => {
  const names = async () => ((await agents.claudeProbe(tmp)) || { commands: [] }).commands.map((c) => c.name);
  fs.writeFileSync(COMMANDS, JSON.stringify(["alpha"]));
  assert.deepStrictEqual(await names(), ["alpha"]);
  fs.writeFileSync(COMMANDS, JSON.stringify(["beta"]));
  assert.deepStrictEqual(await names(), ["alpha"], "kept ten minutes");
  customize.createSkill({ agent: "claude", scope: "user", name: "beta" });
  assert.deepStrictEqual(await names(), ["beta"], "a new skill reads them again");
  fs.writeFileSync(COMMANDS, JSON.stringify(["beta", "gamma"]));
  const skill = customize.listSkills().skills.find((s) => s.name === "beta");
  customize.writeSkill(path.join(skill.dir, "SKILL.md"), "---\nname: beta\ndescription: Edited.\n---\n");
  assert.deepStrictEqual(await names(), ["beta", "gamma"], "so does an edit");
  fs.writeFileSync(COMMANDS, JSON.stringify(["gamma"]));
  customize.deleteSkill(skill.dir);
  assert.deepStrictEqual(await names(), ["gamma"], "and a delete");

  const installed = async () => (await customize.claudePlugins()).installed.map((p) => p.id);
  fs.writeFileSync(PLUGINS, JSON.stringify({ installed: [{ id: "one@market" }], available: [] }));
  assert.deepStrictEqual(await installed(), ["one@market"]);
  fs.writeFileSync(PLUGINS, JSON.stringify({ installed: [{ id: "one@market" }, { id: "two@market" }], available: [] }));
  fs.writeFileSync(COMMANDS, JSON.stringify(["gamma", "two:run"]));
  assert.deepStrictEqual(await installed(), ["one@market"], "the catalog is kept ten minutes");
  told.length = 0;
  await customize.claudePlugin("install", "two@market");
  assert.deepStrictEqual(await installed(), ["one@market", "two@market"], "an install reads it again");
  assert.deepStrictEqual(await names(), ["gamma", "two:run"], "with the plugin's commands");
  assert.deepStrictEqual(told, [["mcp", { agent: "claude" }]], "and Claude's MCP servers, plugin ones included");
});

test("Slack's names are kept a day, and a refresh reads them again", async () => {
  let name = "Jordan";
  globalThis.fetch = async (url) => {
    const method = String(url).split("/").pop();
    const out = {
      "auth.test": { ok: true, team: "Acme", team_id: "T1", user: "alex", user_id: "U1", url: "https://acme.slack.com/" },
      "users.info": { ok: true, user: { name: "jordan", profile: { display_name: name, image_72: "" } } },
      "conversations.info": { ok: true, channel: { name: "general" } },
      "conversations.replies": { ok: true, messages: [{ ts: "1.0", user: "U2", text: "hi" }] },
    }[method];
    return { ok: true, status: 200, json: async () => out || { ok: false, error: "unknown_method" } };
  };
  const who = async () => (await slack.thread({ channelId: "C1", threadTs: "1.0" })).messages[0].who;
  assert.equal(await who(), "Jordan");
  name = "Jordan Lee";
  assert.equal(await who(), "Jordan", "kept");
  await slack.status({ refresh: true });
  assert.equal(await who(), "Jordan Lee", "a refresh reads names again");
  name = "J. Lee";
  const now = Date.now;
  Date.now = () => now() + 24 * 3600_000 + 1000;
  try {
    assert.equal(await who(), "J. Lee", "a day on, so does the next read");
  } finally {
    Date.now = now;
  }
});
