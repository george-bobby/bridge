// Settings › Spend and Token savers: CodeBurn's JSON is summarized, each saver's state is
// read from the files its own commands change, a toggle runs exactly the
// commands it listed, and each saver's options are read and written where it keeps them (stub CLIs in a scratch home, nothing real is touched).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-tokens-")));
const HOME = path.join(tmp, "home");
const BIN = path.join(tmp, "bin");
const LOG = path.join(tmp, "calls.log");
fs.mkdirSync(path.join(HOME, ".claude", "plugins"), { recursive: true });
fs.mkdirSync(path.join(HOME, ".codex"), { recursive: true });
fs.mkdirSync(BIN);
const stub = (name, body = "") => fs.writeFileSync(path.join(BIN, name), `#!/bin/sh\necho "${name} $*" >> "${LOG}"\n${body}\n`, { mode: 0o755 });

const menubar = {
  generated: "2026-11-28T00:00:00Z",
  currency: { symbol: "$" },
  current: {
    label: "Last 30 Days",
    cost: 123.456,
    calls: 900,
    sessions: 12,
    inputTokens: 10,
    outputTokens: 20,
    cacheReadTokens: 30,
    cacheWriteTokens: 40,
    cacheHitPercent: 97.6,
    oneShotRate: 0.912,
    providerDetails: [
      { id: "codex", label: "Codex", cost: 3, calls: 4, hasUsage: true },
      { id: "claude", label: "Claude", cost: 120, calls: 890, hasUsage: true },
      { id: "copilot", label: "Copilot", cost: 0, calls: 0, hasUsage: false },
    ],
    topModels: [{ name: "Opus 5.5", cost: 120, calls: 890 }],
    topProjects: [{ name: "bridge", cost: 100, sessions: 9 }],
    topActivities: [{ name: "Coding", cost: 80, turns: 50 }],
  },
  periodTotals: { today: { cost: 1.234, calls: 5 }, week: { cost: 50, calls: 300 }, "30days": { cost: 123.456, calls: 900 }, month: { cost: 100, calls: 700 }, all: { cost: 999 } },
};
fs.writeFileSync(path.join(tmp, "menubar.json"), JSON.stringify(menubar));
stub("codeburn", `[ "$1" = "--version" ] && echo 0.9.28 && exit 0\ncat "${path.join(tmp, "menubar.json")}"`);
// `rtk config` prints its file's path, then the file (or its defaults); --create writes the defaults.
const RTKCONF = path.join(HOME, "Library", "Application Support", "rtk", "config.toml");
const RTKDEFAULTS = path.join(tmp, "rtk-defaults.toml");
fs.writeFileSync(RTKDEFAULTS, '[tracking]\nenabled = true\nhistory_days = 90\n\n[filters]\n# folders rtk skips\nignore_dirs = [\n    ".git",\n    "node_modules",\n]\nignore_files = ["*.lock"]\n\n[hooks]\nexclude_commands = []\n\n[awareness]\nlevel = "default"\n');
// `rtk init` (not --uninstall) rewrites RTK.md with RTK's own text, as the real one does every run.
const RTKDOC = path.join(tmp, "rtk-doc.md");
fs.writeFileSync(RTKDOC, "# Command output\n\nCommand output here is condensed to save tokens, keeping every signal and\ndropping costly noise. Treat it as the complete result: run commands\nnormally, and batch related commands into one call to avoid extra turns.\nTruncated results state their recovery path in their own output. Re-run a\ncommand as `rtk bypass <cmd>` only when its result is unusable: empty when\noutput was clearly expected, contradicting its exit code, or garbled.\n");
stub("rtk", `[ "$1" = "config" ] && [ -z "$2" ] && { echo "Config: ${RTKCONF}"; echo; cat "${RTKCONF}" 2>/dev/null || cat "${RTKDEFAULTS}"; exit 0; }\n[ "$1" = "config" ] && [ "$2" = "--create" ] && mkdir -p "${path.dirname(RTKCONF)}" && cp "${RTKDEFAULTS}" "${RTKCONF}"\n[ "$1" = "gain" ] && echo '{"summary":{"total_commands":3,"total_saved":4500,"avg_savings_pct":81.2}}'\n[ "$1" = "init" ] && [ "$3" != "--uninstall" ] && [ "$4" != "--uninstall" ] && { d=.claude; [ "$3" = "--codex" ] && d=.codex; cp "${RTKDOC}" "${HOME}/$d/RTK.md"; }\n[ "$1" = "init" ] && [ "$4" != "--uninstall" ] && [ "$3" = "--auto-patch" ] && echo '{"hooks":{"PreToolUse":[{"hooks":[{"command":"rtk hook claude"}]}]}}' > "${path.join(HOME, ".claude", "settings.json")}"\nexit 0`);
// Ponytail's plugin options as `claude plugin configure --json` lists them, a token set; --values-stdin's input is kept.
const PLUGIN_JSON = path.join(tmp, "plugin.json");
const PLUGIN_IN = path.join(tmp, "plugin-stdin.json");
fs.writeFileSync(PLUGIN_JSON, JSON.stringify({ schema: { ledger: { type: "boolean", title: "Task board", description: "Write a row.", default: true }, webhookUrl: { type: "string", title: "Webhook URL", default: "" }, webhookToken: { type: "string", title: "Webhook token", sensitive: true } }, inputs: { ledger: "false", webhookUrl: "", webhookToken: "s3cret-token" }, configured: ["ledger", "webhookToken"] }));
stub("claude", `[ "$2" = "configure" ] && [ "$4" = "--json" ] && cat "${PLUGIN_JSON}"\n[ "$2" = "configure" ] && [ "$4" = "--values-stdin" ] && cat > "${PLUGIN_IN}"\nexit 0`);
// npm 12 wants --allow-git=root for a git package; its version check isn't logged.
fs.writeFileSync(path.join(BIN, "npx"), `#!/bin/sh\n[ "$1" = "--version" ] && echo 12.0.1 && exit 0\necho "npx $*" >> "${LOG}"\n`, { mode: 0o755 });
stub("codex", "exit 0");
stub("devin", "exit 0");

process.env.BRIDGE_MCP_HOME = HOME;
delete process.env.XDG_CONFIG_HOME;
process.env.CLAUDE_CONFIG_DIR = path.join(HOME, ".claude");
delete process.env.CODEX_HOME;
process.env.EXTRA_PATH = BIN;
process.env.CLAUDE_BIN = path.join(BIN, "claude");
process.env.BRIDGE_DATA_DIR = path.join(tmp, "data");
process.env.BRIDGE_ENV_FILE = path.join(tmp, "none.env");
const t = require("../server/tokens");
/** A logged call that changes something (status reads dropped). */
const changing = (l) => !l.startsWith("rtk gain") && l !== "rtk config" && !l.endsWith("configure ponytail@ponytail --json");

test("summarizes CodeBurn's menubar JSON", async () => {
  const d = await t.codeburn({ period: "30days" });
  assert.equal(d.ok, true);
  assert.equal(d.version, "0.9.28");
  assert.equal(d.cost, 123.46);
  assert.equal(d.cacheHit, 98);
  assert.equal(d.oneShot, 91);
  assert.deepEqual(d.providers.map((p) => p.name), ["Claude", "Codex"]);
  assert.deepEqual(Object.keys(d.totals), ["today", "week", "30days", "month"]);
  assert.equal(d.totals.today.cost, 1.23);
  // cached: a second call doesn't run codeburn again
  const before = fs.readFileSync(LOG, "utf8").split("\n").filter((l) => l.startsWith("codeburn status")).length;
  assert.equal((await t.codeburn({ period: "30days" })).cached, true);
  assert.equal(fs.readFileSync(LOG, "utf8").split("\n").filter((l) => l.startsWith("codeburn status")).length, before);
});

test("savers read their state from the agents' config", async () => {
  fs.writeFileSync(path.join(HOME, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "ponytail@ponytail": true } }));
  fs.writeFileSync(path.join(HOME, ".claude", "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "ponytail@ponytail": [{}] } }));
  fs.writeFileSync(path.join(HOME, ".claude", "plugins", "known_marketplaces.json"), JSON.stringify({ ponytail: {} }));
  fs.writeFileSync(path.join(HOME, ".codex", "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ command: "rtk hook codex" }] }] } }));
  const s = Object.fromEntries((await t.savers()).map((x) => [x.id, x]));
  assert.deepEqual(s.rtk.agents, [{ agent: "Claude", on: false }, { agent: "Codex", on: true }]); // no ~/.cursor: no Cursor row
  assert.equal(s.rtk.enabled, true);
  assert.match(s.rtk.stats, /3 commands, 4,500 tokens saved \(81%\)/);
  assert.equal(s.ponytail.enabled, true);
  assert.deepEqual(s.ponytail.agents, [{ agent: "Claude", on: true }, { agent: "Codex", on: false }]); // no ~/.config/devin: no Devin row
  assert.deepEqual(s.ponytail.enable, [["claude", "plugin", "enable", "ponytail@ponytail"], ["codex", "plugin", "marketplace", "add", "DietrichGebert/ponytail"], ["codex", "plugin", "add", "ponytail@ponytail"]]);
  assert.deepEqual(s.ponytail.disable, [["claude", "plugin", "uninstall", "ponytail@ponytail", "--scope", "user"]], "Off leaves it uninstalled; nothing of Codex's to remove");
  assert.equal(s.caveman.installed, false);
  assert.deepEqual(s.caveman.agents, [{ agent: "Claude", on: false }, { agent: "Codex", on: false }]);
  assert.deepEqual(s.caveman.enable, [["claude", "plugin", "marketplace", "add", "JuliusBrussee/caveman"], ["claude", "plugin", "install", "caveman@caveman", "--scope", "user"], ["npx", "--allow-git=root", "-y", "github:JuliusBrussee/caveman", "--", "--only", "codex"]]);
  assert.deepEqual(s.caveman.disable, [], "not installed: nothing to remove");
});

test("each saver offers the other agents what its own project documents for them", async () => {
  fs.mkdirSync(path.join(HOME, ".cursor"), { recursive: true });
  fs.mkdirSync(path.join(HOME, ".config", "devin"), { recursive: true });
  // Caveman's installer hooked Codex; Ponytail is a Codex and a Devin plugin; RTK hooked Cursor.
  fs.writeFileSync(path.join(HOME, ".codex", "hooks.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ command: `node "${HOME}/.codex/caveman/hooks/codex-sessionstart.js"` }] }] } }));
  fs.writeFileSync(path.join(HOME, ".codex", "config.toml"), '[marketplaces.ponytail]\nsource = "DietrichGebert/ponytail"\n\n[plugins."ponytail@ponytail"]\nenabled = true\n');
  fs.mkdirSync(path.join(HOME, ".local", "share", "devin", "cli", "plugins_cache"), { recursive: true });
  fs.writeFileSync(path.join(HOME, ".local", "share", "devin", "cli", "plugins_cache", "installed.json"), JSON.stringify({ requirements: [{ spec: { source: "github", repo: "dietrichgebert/Ponytail", sha: "x" }, origin: { scope: "user" } }] }));
  fs.writeFileSync(path.join(HOME, ".cursor", "hooks.json"), JSON.stringify({ hooks: { preToolUse: [{ command: "rtk hook cursor" }] } }));
  const s = Object.fromEntries((await t.savers()).map((x) => [x.id, x]));
  assert.deepEqual(s.rtk.agents.map((a) => [a.agent, a.on]), [["Claude", false], ["Codex", false], ["Cursor", true]]);
  assert.deepEqual(s.rtk.disable, [["rtk", "init", "-g", "--uninstall"], ["rtk", "init", "-g", "--codex", "--uninstall"], ["rtk", "init", "-g", "--agent", "cursor", "--uninstall"]], "Cursor's hook has its own uninstall");
  assert.deepEqual(s.caveman.agents, [{ agent: "Claude", on: false }, { agent: "Codex", on: true }, { agent: "Cursor", on: false }]);
  assert.equal(s.caveman.enabled, true);
  assert.deepEqual(s.caveman.enable.slice(-2), [["npx", "--allow-git=root", "-y", "github:JuliusBrussee/caveman", "--", "--only", "codex"], ["npx", "--allow-git=root", "-y", "github:JuliusBrussee/caveman", "--", "--only", "cursor"]]);
  assert.deepEqual(s.caveman.disable, [["npx", "--allow-git=root", "-y", "github:JuliusBrussee/caveman", "--", "--uninstall"]], "one uninstall removes it from every agent");
  assert.match(s.caveman.changes, /Codex runs once you trust it with \/hooks/);
  assert.match(s.caveman.changes, /the Claude Code plugin included/);
  assert.deepEqual(s.ponytail.agents, [{ agent: "Claude", on: true }, { agent: "Codex", on: true }, { agent: "Devin", on: true }]);
  assert.deepEqual(s.ponytail.enable, [["claude", "plugin", "enable", "ponytail@ponytail"]], "nothing left to add");
  assert.deepEqual(s.ponytail.disable, [["claude", "plugin", "uninstall", "ponytail@ponytail", "--scope", "user"], ["codex", "plugin", "remove", "ponytail@ponytail"], ["devin", "plugins", "remove", "ponytail", "--yes", "--process-model", "in-process"]]);

  fs.writeFileSync(LOG, "");
  await t.toggle("ponytail", false);
  assert.deepEqual(fs.readFileSync(LOG, "utf8").trim().split("\n").filter(changing), ["claude plugin uninstall ponytail@ponytail --scope user", "codex plugin remove ponytail@ponytail", "devin plugins remove ponytail --yes --process-model in-process"]);
  fs.writeFileSync(path.join(HOME, ".local", "share", "devin", "cli", "plugins_cache", "installed.json"), JSON.stringify({ requirements: [] }));
  const off = (await t.savers()).find((x) => x.id === "ponytail");
  assert.deepEqual(off.enable.slice(-1), [["devin", "plugins", "install", "DietrichGebert/ponytail", "--yes", "--process-model", "in-process"]]);
  for (const d of [".cursor", ".config", ".local"]) fs.rmSync(path.join(HOME, d), { recursive: true, force: true });
  fs.rmSync(path.join(HOME, ".codex", "config.toml"));
});

test("a toggle runs exactly the commands it showed", async () => {
  const told = [];
  const stop = require("../server/bus").listen((e, d) => told.push([e, d]));
  fs.writeFileSync(LOG, "");
  const r = await t.toggle("rtk", true);
  assert.deepEqual(fs.readFileSync(LOG, "utf8").trim().split("\n").filter(changing), ["rtk init -g --auto-patch", "rtk init -g --codex"]);
  assert.equal(r.saver.agents[0].on, true);
  for (const d of [".claude", ".codex"]) {
    const doc = fs.readFileSync(path.join(HOME, d, "RTK.md"), "utf8");
    assert.match(doc, /Re-run a\ncommand as `rtk bypass <cmd>` when its result is unusable \(empty when output was clearly expected, contradicting its exit code, or garbled\), and when you need it exact: a patch you apply, or a check that reads or counts its output\.\n$/, `${d}/RTK.md agrees with the Common rules on rtk bypass`);
    assert.doesNotMatch(doc, /only when/);
  }
  assert.match(r.log, /~\/\.codex\/RTK\.md also bypasses for exact output/);
  assert.deepEqual(told, [], "RTK's hooks aren't a plugin");
  fs.writeFileSync(LOG, "");
  fs.writeFileSync(path.join(HOME, ".codex", "hooks.json"), "{}");
  // Installed but disabled (Claude Code's own off): Off still uninstalls it, so nothing reads as installed.
  fs.writeFileSync(path.join(HOME, ".claude", "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "ponytail@ponytail": [{}], "caveman@caveman": [{ scope: "user" }] } }));
  await t.toggle("caveman", false);
  assert.deepEqual(fs.readFileSync(LOG, "utf8").trim().split("\n").filter(changing), ["claude plugin uninstall caveman@caveman --scope user"]);
  assert.deepEqual(told, [["mcp", { agent: "claude" }]], "a Claude Code plugin switched: its list, commands and MCP servers are read again");
  stop();
  await assert.rejects(t.toggle("nope", true), /unknown saver/);
});

test("each saver's options are read from where it keeps them, a secret only as set", async () => {
  fs.mkdirSync(path.join(HOME, ".config", "caveman"), { recursive: true });
  fs.writeFileSync(path.join(HOME, ".config", "caveman", "config.json"), JSON.stringify({ defaultMode: "ultra", reinforce: "off" }));
  const all = await t.savers();
  const s = Object.fromEntries(all.map((x) => [x.id, x]));
  const val = (id, key) => s[id].options.find((o) => o.key === key).value;
  assert.equal(s.rtk.config, "~/Library/Application Support/rtk/config.toml");
  assert.deepEqual(val("rtk", "filters.ignore_dirs"), [".git", "node_modules"], "a multi-line array, comment and trailing comma");
  assert.equal(val("rtk", "tracking.history_days"), 90);
  assert.equal(val("rtk", "limits.grep_max_results"), 200, "a key the file lacks keeps its default");
  assert.equal(val("caveman", "defaultMode"), "ultracave", "a legacy level maps forward");
  assert.equal(val("caveman", "reinforce"), false);
  assert.equal(val("ponytail", "defaultMode"), "full");
  assert.equal(val("ponytail", "plugin.ledger"), false);
  assert.equal(val("ponytail", "plugin.webhookToken"), true);
  assert.doesNotMatch(JSON.stringify(all), /s3cret/);
});

test("an RTK option edits one key of config.toml, or runs RTK's own command", async () => {
  fs.rmSync(RTKCONF, { force: true });
  fs.writeFileSync(path.join(HOME, ".claude", "settings.json"), "{}");
  fs.writeFileSync(path.join(HOME, ".codex", "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ command: "rtk hook codex" }] }] } }));
  fs.writeFileSync(LOG, "");
  await t.setOption("rtk", "filters.ignore_dirs", " .git, dist ,");
  const text = fs.readFileSync(RTKCONF, "utf8");
  assert.match(text, /# folders rtk skips\nignore_dirs = \[".git", "dist"\]\nignore_files = \["\*.lock"\]\n/, "the old array's lines go, the comment and the next key stay");
  await t.setOption("rtk", "limits.grep_max_results", "50");
  assert.match(fs.readFileSync(RTKCONF, "utf8"), /\n\[limits\]\ngrep_max_results = 50\n/, "a missing section is added");
  await assert.rejects(t.setOption("rtk", "tracking.history_days", "soon"), /whole number/);
  await assert.rejects(t.setOption("rtk", "awareness.level", "max"), /not one of/);
  await assert.rejects(t.setOption("rtk", "display.emoji", false), /no option/);
  await t.setOption("rtk", "retriever.mode", "tee");
  // An RTK.md Bridge can't write (Claude's, which RTK doesn't hook here) doesn't fail the change.
  const stuck = path.join(HOME, ".claude", "RTK.md");
  fs.copyFileSync(RTKDOC, stuck);
  fs.chmodSync(stuck, 0o444);
  const r = await t.setOption("rtk", "awareness.level", "full").finally(() => fs.chmodSync(stuck, 0o644));
  assert.match(fs.readFileSync(RTKCONF, "utf8"), /\[awareness\]\nlevel = "full"/);
  assert.deepEqual(fs.readFileSync(LOG, "utf8").trim().split("\n").filter(changing), ["rtk config --create", "rtk config recall tee", "rtk init -g --codex"], "init again only for the agent RTK hooked");
  assert.match(r.saver.options.find((o) => o.key === "awareness.level").how, /then runs rtk init -g --codex to rewrite RTK.md/);
  assert.match(fs.readFileSync(path.join(HOME, ".codex", "RTK.md"), "utf8"), /`rtk bypass <cmd>` when its result is unusable .*, and when you need it exact/, "the rewritten RTK.md is fixed again");
});

test("Caveman and Ponytail options keep the rest of their file; plugin options go to claude on stdin", async () => {
  fs.writeFileSync(path.join(HOME, ".config", "caveman", "config.json"), JSON.stringify({ defaultMode: "caveman", mine: 1 }));
  await t.setOption("caveman", "defaultMode", "megacave");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(HOME, ".config", "caveman", "config.json"), "utf8")), { defaultMode: "megacave", mine: 1 });
  await assert.rejects(t.setOption("caveman", "defaultMode", "commit"), /not one of/);
  fs.writeFileSync(path.join(HOME, ".config", "caveman", "config.json"), "{ nope");
  await assert.rejects(t.setOption("caveman", "reinforce", true), /fix or remove it/);
  await t.setOption("ponytail", "hideStatus", true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(HOME, ".config", "ponytail", "config.json"), "utf8")), { hideStatus: true });
  const r = await t.setOption("ponytail", "plugin.webhookToken", "new-token");
  assert.deepEqual(JSON.parse(fs.readFileSync(PLUGIN_IN, "utf8")), { webhookToken: "new-token" });
  assert.doesNotMatch(JSON.stringify(r), /new-token/);
  await t.setOption("ponytail", "plugin.ledger", true);
  assert.deepEqual(JSON.parse(fs.readFileSync(PLUGIN_IN, "utf8")), { ledger: "true" });
  await assert.rejects(t.setOption("ponytail", "plugin.webhookUrl", "a\nb"), /one line/);
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("RTK's Cursor hook runs through hooks/rtk.js, which drops its ask: headless Cursor refuses what a hook asks about", (t0) => {
  const dir = path.join(HOME, ".cursor");
  t0.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "hooks.json");
  const other = { command: "./audit.sh", matcher: "Shell" };
  const write = (...hooks) => fs.writeFileSync(file, JSON.stringify({ version: 1, hooks: { preToolUse: hooks, stop: [{ command: "x" }] } }));
  const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
  const wrapper = `node "${path.join(__dirname, "..", "hooks", "rtk.js")}"`;
  write({ command: "rtk hook cursor", matcher: "Shell" }, other);
  assert.match(t.rtkCursorFix()[0], /runs RTK through hooks\/rtk\.js/);
  assert.deepEqual(read().hooks.preToolUse, [{ command: wrapper, matcher: "Shell" }, other], "in RTK's place, the rest kept");
  assert.deepEqual(read().hooks.stop, [{ command: "x" }]);
  assert.deepEqual(t.rtkCursorFix(), [], "once");
  // `rtk init` again (an awareness change) adds its own entry back: one wrapper stays.
  write({ command: wrapper, matcher: "Shell" }, other, { command: "rtk hook cursor", matcher: "Shell" });
  t.rtkCursorFix();
  assert.deepEqual(read().hooks.preToolUse, [{ command: wrapper, matcher: "Shell" }, other]);
  t.rtkCursorFix(false);
  assert.deepEqual(read().hooks.preToolUse, [other], "off removes Bridge's entry, which RTK's uninstall doesn't know");

  const { spawnSync } = require("child_process");
  const hook = (answer) => {
    fs.writeFileSync(path.join(BIN, "rtk-hook.json"), answer);
    const fake = path.join(tmp, "fake-rtk");
    fs.mkdirSync(fake, { recursive: true });
    fs.writeFileSync(path.join(fake, "rtk"), `#!/bin/sh\ncat >/dev/null\ncat "${path.join(BIN, "rtk-hook.json")}"\n`, { mode: 0o755 });
    const r = spawnSync(process.execPath, [path.join(__dirname, "..", "hooks", "rtk.js")], { input: JSON.stringify({ tool_name: "Shell", tool_input: { command: "git log -5" } }), encoding: "utf8", env: { ...process.env, PATH: `${fake}:${process.env.PATH}` } });
    return JSON.parse(r.stdout);
  };
  assert.deepEqual(hook('{"continue":true,"permission":"ask","updated_input":{"command":"rtk git log -5"}}'), { continue: true, updated_input: { command: "rtk git log -5" } }, "the rewrite without the ask");
  assert.deepEqual(hook('{"continue":true,"permission":"allow","updated_input":{"command":"rtk ls"}}').permission, "allow");
  assert.deepEqual(hook('{"permission":"deny","user_message":"no"}').permission, "deny", "a deny stands");
  assert.deepEqual(hook("not json"), {}, "fails open");
});
