// Settings › Agents' updates (server/upgrades.js): how each agent's install is
// told apart, the week npm releases wait, and an update that waits for the
// agent's turns and holds its new ones while it installs. Fake CLIs in a
// scratch folder stand in for all four agents and for npm; nothing real is
// read, fetched or installed.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-upgrades-")));
const HOME = path.join(tmp, "home");
const V = path.join(tmp, "versions");
fs.mkdirSync(V, { recursive: true });
process.env.BRIDGE_MCP_HOME = HOME;
process.env.BRIDGE_DATA_DIR = path.join(tmp, "data");
process.env.BRIDGE_ENV_FILE = path.join(tmp, "none.env");
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const DAY = 24 * 3600_000;
const iso = (daysAgo) => new Date(Date.now() - daysAgo * DAY).toISOString();
const script = (file, body) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
};
const put = (name, v) => fs.writeFileSync(path.join(V, name), v);
const read = (name) => (fs.existsSync(path.join(V, name)) ? fs.readFileSync(path.join(V, name), "utf8") : "");

// Claude from npm, under a Node of its own; npm writes what it was asked into npm.log.
const PREFIX = path.join(tmp, "node");
const CLAUDE = script(path.join(PREFIX, "lib", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"), `echo "$(cat ${V}/claude) (Claude Code)"`);
fs.mkdirSync(path.join(PREFIX, "bin"), { recursive: true });
fs.symlinkSync(CLAUDE, path.join(PREFIX, "bin", "claude"));
put("view.json", JSON.stringify({ "dist-tags": { latest: "2.3.6", next: "2.4.0" }, time: { created: iso(400), modified: iso(1), "2.3.1": iso(40), "2.3.4": iso(8), "2.3.5-beta.1": iso(6), "2.3.6": iso(3), "2.4.0": iso(1) } }));
script(
  path.join(PREFIX, "bin", "npm"),
  `echo "$* PATH0=\${PATH%%:*}" >> ${V}/npm.log
case "$1" in
  view) cat ${V}/view.json ;;
  install) if [ -f ${V}/fail ]; then echo "npm error code E403" >&2; echo "npm error 403 Forbidden - GET https://registry.example/@anthropic-ai%2fclaude-code" >&2; exit 1; fi; echo "\${3##*@}" > ${V}/claude ;;
esac`,
);
// Codex's standalone install, cursor-agent's and Devin's curl-bash one: each updates itself.
const CODEX = script(path.join(HOME, ".codex", "packages", "standalone", "releases", "0.172.0", "bin", "codex"), `case "$1" in --version) echo "codex-cli $(cat ${V}/codex)" ;; update) echo "update" >> ${V}/codex.log; echo 0.180.0 > ${V}/codex ;; esac`);
const CURSOR = script(
  path.join(HOME, ".local", "share", "cursor-agent", "versions", "2026.11.22-abc1234", "cursor-agent"),
  `case "$1" in --version) cat ${V}/cursor ;; about) echo '{"cliVersion":"'$(cat ${V}/cursor)'","latestStatus":"update_available","latestVersion":"2026.11.29-def5678"}' ;; update) echo 2026.11.29-def5678 > ${V}/cursor ;; esac`,
);
const DEVIN = script(
  path.join(HOME, ".local", "share", "devin", "cli", "_versions", "3000.14", "bin", "devin"),
  `case "$1" in --version) echo "devin $(cat ${V}/devin) (ff41)" ;; daemon) if [ "$2" = status ]; then cat ${V}/daemon; else echo "$*" >> ${V}/devin.log; fi ;; update) echo "$*" >> ${V}/devin.log; echo 3000.15 > ${V}/devin ;; esac`,
);
fs.writeFileSync(path.join(HOME, ".local", "share", "devin", "cli", "_versions", "3000.14", "distribution"), "curl-bash");
put("claude", "2.3.1");
put("codex", "0.172.0");
put("cursor", "2026.11.22-abc1234");
put("devin", "3000.14");
put("daemon", "no devin daemon is running");
let devinLatest = "3000.14";

// The agents and jobs as upgrades.js sees them: these bins, and turns the test says run.
const BINS = { claude: CLAUDE, codex: CODEX, cursor: CURSOR, devin: DEVIN };
const fake = (name, exports) => {
  const f = require.resolve(`../server/${name}`);
  require.cache[f] = { id: f, filename: f, loaded: true, exports };
};
const jobs = { live: [], paused: [], liveAgents: () => jobs.live, pause: (a, on) => jobs.paused.push(`${a}:${on}`) };
fake("jobs", jobs);
const agents = require("../server/agents");
for (const id of Object.keys(BINS)) agents.AGENTS[id].bin = () => BINS[id];
agents.catalog = async () => ({});
const fetched = [];
globalThis.fetch = async (url) => {
  fetched.push(url);
  const body = url.includes("api.github.com/repos/openai/codex") ? { tag_name: "rust-v0.180.0" } : url.includes("static.devin.ai") ? { version: devinLatest } : null;
  return body ? { ok: true, status: 200, text: async () => JSON.stringify(body) } : { ok: false, status: 404, text: async () => "" };
};
const up = require("../server/upgrades");

const row = (id) => up.view().agents.find((a) => a.id === id);
async function until(what, ok, ms = 5000) {
  for (let i = 0; i < ms / 25 && !ok(); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(ok(), what);
}

test("versions: order by their numbers, read from a --version line", () => {
  assert.equal(up.cmp("2.1.353", "2.1.332"), 1);
  assert.equal(up.cmp("0.180.0", "0.180.0"), 0);
  assert.equal(up.cmp("3000.14", "3000.18.13"), -1);
  assert.equal(up.cmp("2026.12.23-045d656", "2026.12.24-aaa"), -1);
  assert.equal(up.versionIn("2.1.332 (Claude Code)"), "2.1.332");
  assert.equal(up.versionIn("codex-cli 0.172.0"), "0.172.0");
  assert.equal(up.versionIn("devin 3000.18.13 (ff4183aacc5a)"), "3000.18.13");
  assert.equal(up.versionIn("2026.12.23-045d656"), "2026.12.23-045d656");
});

test("npm: the newest release a week old, never a prerelease or one past latest", () => {
  const info = JSON.parse(read("view.json"));
  const out = up.pickNpm(info);
  assert.equal(out.target, "2.3.4", "2.3.6 is 3 days old, 2.3.5-beta.1 a prerelease, 2.4.0 past latest");
  assert.equal(out.latest, "2.3.6");
  assert.equal(out.waits.version, "2.3.6");
  assert.ok(Math.abs(out.waits.at - (Date.now() + 4 * DAY)) < 60_000, "it may go in once it's a week old");
  assert.equal(up.pickNpm(info, Date.now() + 5 * DAY).target, "2.3.6");
  assert.equal(up.pickNpm({ "dist-tags": { latest: "1.0.0" }, time: { "1.0.0": iso(1) } }).target, "", "nothing old enough");
});

test("an install is told apart by where its binary really is", () => {
  assert.deepEqual([up.install("claude").kind, up.install("claude").via, up.install("claude").prefix], ["npm", "npm", PREFIX]);
  assert.equal(up.install("codex").kind, "vendor");
  assert.equal(up.install("cursor").kind, "vendor");
  assert.equal(up.install("devin").kind, "vendor");
  const was = BINS.claude;
  try {
    BINS.claude = script(path.join(tmp, "editor", ".vscode", "extensions", "anthropic.claude-code-2.1.355", "bin", "claude"), "echo 2.1.355");
    assert.match(up.install("claude").note, /editor extension/);
    BINS.claude = script(path.join(tmp, "elsewhere", "claude"), "echo 1.0.0");
    assert.deepEqual([up.install("claude").kind, up.install("claude").note.startsWith("Installed in a way")], ["other", true]);
    BINS.claude = path.join(tmp, "missing", "claude");
    assert.equal(up.install("claude").kind, "none");
  } finally {
    BINS.claude = was;
  }
  // A Devin bundled with another product updates through it.
  const dist = path.join(HOME, ".local", "share", "devin", "cli", "_versions", "3000.14", "distribution");
  fs.writeFileSync(dist, "windsurf");
  assert.equal(up.install("devin").kind, "other");
  fs.writeFileSync(dist, "curl-bash");
  // The commands: npm installs one exact version with its own Node first on PATH; Devin never starts its daemon.
  const npm = up.command("claude", up.install("claude"), "2.3.4");
  assert.deepEqual([npm[0], npm[1], npm[2].PATH.split(":")[0]], [path.join(PREFIX, "bin", "npm"), ["install", "-g", "@anthropic-ai/claude-code@2.3.4"], path.join(PREFIX, "bin")]);
  assert.throws(() => up.command("claude", up.install("claude"), "2.3.4; rm -rf ~"), /isn't a version/);
  assert.deepEqual(up.command("devin", up.install("devin"), "3000.15")[1], ["update", "--process-model", "in-process"]);
  assert.deepEqual(up.command("codex", up.install("codex"), "0.180.0")[1], ["update"]);
});

test("a check reads every agent's version and its newest, installing nothing", async () => {
  await up.check();
  const c = row("claude");
  assert.deepEqual([c.version, c.via, c.target, c.newer, c.waits.version], ["2.3.1", "npm", "2.3.4", true, "2.3.6"]);
  assert.deepEqual([row("codex").version, row("codex").target, row("codex").newer], ["0.172.0", "0.180.0", true]);
  assert.deepEqual([row("cursor").target, row("cursor").newer], ["2026.11.29-def5678", true]);
  assert.deepEqual([row("devin").version, row("devin").newer], ["3000.14", false]);
  assert.ok(up.view().checkedAt > 0);
  assert.ok(fetched.some((u) => u.includes("api.github.com/repos/openai/codex/releases/latest")));
  assert.ok(fetched.some((u) => u.includes("static.devin.ai/cli/current/manifest.json")));
  assert.doesNotMatch(read("npm.log"), /install/);
  assert.equal(read("codex.log"), "");
  const saved = JSON.parse(fs.readFileSync(path.join(tmp, "data", "upgrades.json"), "utf8"));
  assert.equal(saved.agents.claude.target, "2.3.4");
});

test("an update waits for the agent's turns, then holds its new ones while it installs", async () => {
  jobs.live = ["claude"];
  up.request("claude");
  assert.equal(row("claude").state, "waiting");
  assert.equal(row("claude").live, 1);
  up.tick();
  assert.doesNotMatch(read("npm.log"), /install/, "nothing goes in while a Claude turn runs");
  assert.deepEqual(jobs.paused, []);
  jobs.live = ["codex"];
  await until("Claude updated once its turn ended, without being asked again", () => row("claude").state === "" && row("claude").version === "2.3.4", 9000);
  assert.match(read("npm.log"), new RegExp(`install -g @anthropic-ai/claude-code@2\\.3\\.4 PATH0=${PREFIX}/bin`));
  assert.deepEqual(jobs.paused, ["claude:true", "claude:false"], "only Claude's new turns waited, and only while it installed");
  assert.deepEqual([row("claude").updated.from, row("claude").updated.to, row("claude").updated.auto], ["2.3.1", "2.3.4", false]);
  assert.equal(row("claude").newer, false);
  assert.equal(row("claude").waits.version, "2.3.6", "the younger release still follows");
  jobs.live = [];
});

test("a refused install says so in plain words and keeps the version", async () => {
  put("claude", "2.3.1");
  put("fail", "1");
  await up.check("claude");
  up.request("claude");
  await until("the failure", () => row("claude").failed === "update");
  assert.equal(row("claude").error, "npm's registry refused it (403)");
  assert.equal(row("claude").version, "2.3.1");
  fs.rmSync(path.join(V, "fail"));
  await up.check("claude");
  assert.equal(row("claude").failed, "update", "a check keeps an update's failure, for Retry");
});

test("automatic updates skip an agent whose own settings turn them off", async () => {
  fs.mkdirSync(path.join(HOME, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(HOME, ".codex", "config.toml"), "check_for_update_on_startup = false\n");
  await up.check();
  assert.match(row("codex").manual, /check_for_update_on_startup/);
  jobs.paused = [];
  up.request("", { auto: true });
  assert.notEqual(row("codex").state, "waiting");
  await until("Cursor updated on its own", () => row("cursor").version === "2026.11.29-def5678" && row("cursor").state === "");
  assert.equal(row("cursor").updated.auto, true);
  assert.equal(read("codex.log"), "", "Codex only offered");
  // Asked for by hand, it goes in.
  up.request("codex");
  await until("Codex updated", () => row("codex").version === "0.180.0" && row("codex").state === "");
  assert.equal(read("codex.log"), "update\n");
});

test("an automatic update waiting on a turn is called off when the agent's own settings turn updates off meanwhile", async () => {
  put("codex", "0.172.0");
  fs.rmSync(path.join(HOME, ".codex", "config.toml"), { force: true });
  fs.rmSync(path.join(V, "codex.log"), { force: true });
  await up.check("codex");
  jobs.live = ["codex"];
  up.request("codex", { auto: true });
  assert.equal(row("codex").state, "waiting");
  fs.writeFileSync(path.join(HOME, ".codex", "config.toml"), "check_for_update_on_startup = false\n");
  jobs.live = [];
  up.tick();
  assert.equal(row("codex").state, "");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(read("codex.log"), "", "not installed");
  fs.rmSync(path.join(HOME, ".codex", "config.toml"), { force: true });
});

test("Devin's own daemon is restarted after its update only when it holds no sessions", async () => {
  devinLatest = "3000.15";
  put("daemon", "devin daemon 3000.14+ff41 running (pid 52662), 2 sessions loaded");
  await up.check("devin");
  up.request("devin");
  await until("Devin updated", () => row("devin").version === "3000.15" && row("devin").state === "");
  assert.equal(row("devin").daemon, "keeps", "two sessions in it: left for its next start");
  assert.equal(read("devin.log"), "update --process-model in-process\n");
  put("devin", "3000.14");
  put("daemon", "devin daemon 3000.14+ff41 running (pid 52662), 0 sessions loaded");
  await up.check("devin");
  up.request("devin");
  await until("Devin updated again", () => row("devin").version === "3000.15" && row("devin").state === "");
  assert.equal(row("devin").daemon, "restarted");
  assert.match(read("devin.log"), /daemon restart\n$/);
});
