/**
 * Settings › Spend: what the agents on this Mac actually spent. Settings ›
 * Token savers: the token savers that can be switched on for them, and each one's
 * own options.
 *
 * Spend comes from CodeBurn (github.com/getagentseal/codeburn), which reads
 * each agent's local session logs and prices them. Bridge shells out to
 * `codeburn status --format menubar-json` and keeps a compact summary; its
 * first run on a big history takes a minute or more, so results are cached.
 *
 * Savers, each switched with the commands its own project documents, for the
 * agents it supports (a row per agent whose folder exists):
 *   RTK      github.com/rtk-ai/rtk             `rtk init -g` hooks: Claude, Codex, Cursor (no Devin CLI)
 *   Caveman  github.com/JuliusBrussee/caveman   Claude Code plugin; its installer's session hooks for
 *                                               Codex and Cursor (`--only codex|cursor`; one `--uninstall`
 *                                               removes it from every agent). Devin gets skills only, which
 *                                               never start on their own: not offered
 *   Ponytail github.com/DietrichGebert/ponytail Claude Code, Codex and Devin plugins (Cursor needs a clone
 *                                               kept in place: not offered)
 * Status is read from the files those commands change, so it is cheap.
 *
 * BRIDGE_MCP_HOME points this at a scratch home in tests; the demo has fixtures.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const env = require("./env");

const home = () => process.env.BRIDGE_MCP_HOME || os.homedir();
const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(home(), ".claude");
const codexDir = () => process.env.CODEX_HOME || path.join(home(), ".codex");
const cursorDir = () => path.join(home(), ".cursor");
const devinDir = () => path.join(home(), ".config", "devin");
const devinInstalled = () => path.join(home(), ".local", "share", "devin", "cli", "plugins_cache", "installed.json");


/** Runs a command with stdin closed (after `input`, if any), so a CLI that would prompt gets EOF instead of hanging. */
const sh = (cmd, args, timeout = 120000, input) =>
  new Promise((resolve) => {
    const child = execFile(cmd, args, { cwd: home(), timeout, maxBuffer: 64e6, env: env.childEnv() }, (err, out, errOut) =>
      resolve({ ok: !err, out: String(out || ""), err: String(errOut || (err && err.message) || "").trim() }),
    );
    child.stdin && child.stdin.end(input);
  });

function which(bin) {
  for (const dir of env.childPath().split(":")) {
    const p = path.join(dir, bin);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {}
  }
  return "";
}

const readText = (p) => {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return "";
  }
};
const readJson = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};

/* ------------------------------------------------------------- CodeBurn */

const PERIODS = { today: "Today", week: "7 days", "30days": "30 days", month: "This month" };
const CB_TTL = 5 * 60_000;
const cbCache = new Map(); // period -> { at, data }
const cbRunning = new Map(); // period -> Promise

const top = (rows, n, map) => (Array.isArray(rows) ? rows.slice(0, n).map(map) : []);
const num = (v) => Math.round((Number(v) || 0) * 100) / 100;

/** The menubar JSON is large (every PR, branch, day); keep what the pane shows. */
function summarize(j, period) {
  const c = j.current || {};
  const totals = {};
  for (const [k, v] of Object.entries(j.periodTotals || {})) if (PERIODS[k]) totals[k] = { cost: num(v.cost), calls: v.calls || 0 };
  return {
    period,
    label: c.label || PERIODS[period],
    generated: j.generated || "",
    currency: (j.currency && j.currency.symbol) || "$",
    cost: num(c.cost),
    calls: c.calls || 0,
    sessions: c.sessions || 0,
    tokens: { input: c.inputTokens || 0, output: c.outputTokens || 0, cacheRead: c.cacheReadTokens || 0, cacheWrite: c.cacheWriteTokens || 0 },
    cacheHit: Math.round(Number(c.cacheHitPercent) || 0),
    oneShot: Math.round((Number(c.oneShotRate) || 0) * 100),
    totals,
    providers: top(
      (c.providerDetails || []).filter((p) => p.hasUsage !== false && (p.cost || p.calls)).sort((a, b) => (b.cost || 0) - (a.cost || 0)),
      8,
      (p) => ({ name: p.label || p.id, cost: num(p.cost), calls: p.calls || 0 }),
    ),
    models: top(c.topModels, 6, (m) => ({ name: m.name, cost: num(m.cost), calls: m.calls || 0 })),
    projects: top(c.topProjects, 6, (p) => ({ name: p.name, cost: num(p.cost), sessions: p.sessions || 0 })),
    activities: top(c.topActivities, 6, (a) => ({ name: a.name, cost: num(a.cost), turns: a.turns || 0 })),
  };
}

async function codeburnRun(period) {
  const bin = which("codeburn");
  if (!bin) return { ok: true, installed: false, install: "brew install codeburn" };
  const [v, r] = await Promise.all([
    sh(bin, ["--version"], 20000),
    sh(bin, ["status", "--format", "menubar-json", "--period", period, "--no-optimize", "--no-timeline"], 300000),
  ]);
  if (!r.ok) return { ok: false, installed: true, version: v.out.trim(), error: r.err.split("\n").filter(Boolean).slice(-1)[0] || "codeburn failed" };
  let j;
  try {
    j = JSON.parse(r.out);
  } catch {
    return { ok: false, installed: true, version: v.out.trim(), error: "couldn't read codeburn's JSON" };
  }
  return { ok: true, installed: true, version: v.out.trim(), ...summarize(j, period) };
}

async function codeburn({ period = "30days", refresh = false } = {}) {
  if (!PERIODS[period]) period = "30days";
  if (env.demo) return require("./demo").tokens().codeburn(period);
  const hit = cbCache.get(period);
  if (!refresh && hit && Date.now() - hit.at < CB_TTL) return { ...hit.data, cached: true };
  if (!cbRunning.has(period)) {
    cbRunning.set(
      period,
      codeburnRun(period)
        .then((data) => {
          if (data.ok) cbCache.set(period, { at: Date.now(), data });
          return data;
        })
        .finally(() => cbRunning.delete(period)),
    );
  }
  return cbRunning.get(period);
}

/* --------------------------------------------------------------- savers */

const PLUGINS = {
  caveman: { id: "caveman@caveman", repo: "JuliusBrussee/caveman" },
  ponytail: { id: "ponytail@ponytail", repo: "DietrichGebert/ponytail" },
};

function pluginState(key) {
  const { id } = PLUGINS[key];
  const dir = claudeDir();
  const installed = !!((readJson(path.join(dir, "plugins", "installed_plugins.json")) || {}).plugins || {})[id];
  const marketplace = !!(readJson(path.join(dir, "plugins", "known_marketplaces.json")) || {})[id.split("@")[1]];
  const enabled = installed && ((readJson(path.join(dir, "settings.json")) || {}).enabledPlugins || {})[id] === true;
  return { installed, marketplace, enabled };
}

/** A plugin saver's Claude Code half: its state, install-or-enable, and uninstall (Off leaves nothing installed). */
function claudePlugin(key) {
  const { id, repo } = PLUGINS[key];
  const s = pluginState(key);
  const claude = path.basename(env.claudeBin);
  const enable = [];
  if (!s.marketplace) enable.push([claude, "plugin", "marketplace", "add", repo]);
  enable.push(s.installed ? [claude, "plugin", "enable", id] : [claude, "plugin", "install", id, "--scope", "user"]);
  return { s, enable, disable: s.installed ? [[claude, "plugin", "uninstall", id, "--scope", "user"]] : [] };
}

/** `npx -y <pkg>`, with npm 12's opt-in for a git package (EALLOWGIT) where npm needs it. */
let npxMajor = null;
async function npx(pkg) {
  if (npxMajor === null) npxMajor = Number(((await sh(which("npx") || "npx", ["--version"], 20000)).out.trim().split(".")[0])) || 0;
  return ["npx", ...(npxMajor >= 12 ? ["--allow-git=root"] : []), "-y", pkg];
}

async function caveman() {
  const { s, enable, disable } = claudePlugin("caveman");
  const codex = fs.existsSync(codexDir());
  const cursor = fs.existsSync(cursorDir());
  const agents = [{ agent: "Claude", on: s.enabled }];
  // The installer's hooks: Codex's SessionStart script, Cursor's sessionStart entry.
  if (codex) agents.push({ agent: "Codex", on: readText(path.join(codexDir(), "hooks.json")).includes("codex-sessionstart.js") });
  if (cursor) agents.push({ agent: "Cursor", on: readText(path.join(cursorDir(), "hooks.json")).includes("caveman") });
  const hooked = agents.slice(1).some((a) => a.on);
  const installer = codex || cursor ? await npx("github:JuliusBrussee/caveman") : null;
  if (codex) enable.push([...installer, "--", "--only", "codex"]);
  if (cursor) enable.push([...installer, "--", "--only", "cursor"]);
  const others = [codex && "Codex (skills and a SessionStart hook in ~/.codex/hooks.json, which Codex runs once you trust it with /hooks)", cursor && "Cursor (skills, agents and a sessionStart hook in ~/.cursor/hooks.json)"].filter(Boolean);
  return {
    id: "caveman",
    name: "Caveman",
    blurb: "Makes the agent's replies terse: drops filler, keeps code, commands and exact errors. Starts with every session.",
    url: "https://github.com/JuliusBrussee/caveman",
    installed: s.installed || hooked,
    enabled: agents.some((a) => a.on),
    agents,
    changes: `On installs the plugin for Claude Code (user scope) and sets it in enabledPlugins in ~/.claude/settings.json${others.length ? `, and runs Caveman's installer for ${others.join(" and ")}` : ""}. ${hooked ? "Off runs Caveman's uninstall, which removes it from every agent, the Claude Code plugin included; skills it added through npx skills stay (npx skills remove JuliusBrussee/caveman -g)." : "Off uninstalls the Claude Code plugin."} New sessions pick it up.`,
    enable,
    disable: hooked ? [[...installer, "--", "--uninstall"]] : disable,
  };
}

async function ponytail() {
  const { s, enable, disable } = claudePlugin("ponytail");
  const agents = [{ agent: "Claude", on: s.enabled }];
  const changes = [];
  if (fs.existsSync(codexDir())) {
    const toml = readText(path.join(codexDir(), "config.toml"));
    const added = require("./customize").codexPlugins().plugins.find((p) => p.id === "ponytail@ponytail");
    agents.push({ agent: "Codex", on: !!(added && added.enabled) });
    if (!/^\s*\[marketplaces\.ponytail\]/m.test(toml)) enable.push(["codex", "plugin", "marketplace", "add", "DietrichGebert/ponytail"]);
    if (!added) enable.push(["codex", "plugin", "add", "ponytail@ponytail"]);
    else disable.push(["codex", "plugin", "remove", "ponytail@ponytail"]);
    changes.push(["adds the Codex plugin (Codex runs its two hooks once you trust them with /hooks)", added && "removes the Codex plugin"]);
  }
  if (fs.existsSync(devinDir())) {
    const reqs = (readJson(devinInstalled()) || {}).requirements;
    const on = Array.isArray(reqs) && reqs.some((r) => String(((r && r.spec) || {}).repo || "").toLowerCase() === "dietrichgebert/ponytail");
    agents.push({ agent: "Devin", on });
    if (!on) enable.push(["devin", "plugins", "install", "DietrichGebert/ponytail", "--yes", "--process-model", "in-process"]);
    else disable.push(["devin", "plugins", "remove", "ponytail", "--yes", "--process-model", "in-process"]);
    changes.push(["installs the Devin plugin into your personal plugins (its AGENTS.md is an always-on rule)", on && "removes the Devin plugin"]);
  }
  const offs = changes.map((c) => c[1]).filter(Boolean);
  return {
    id: "ponytail",
    name: "Ponytail",
    blurb: "Pushes the agent to the smallest change that works: reuse what exists, standard library first, no unrequested abstractions.",
    url: "https://github.com/DietrichGebert/ponytail",
    installed: s.installed || agents.slice(1).some((a) => a.on),
    enabled: agents.some((a) => a.on),
    agents,
    changes: `On installs the plugin for Claude Code (user scope) and sets it in enabledPlugins in ~/.claude/settings.json${changes.length ? `, and ${changes.map((c) => c[0]).join(" and ")}` : ""}. Off uninstalls the Claude Code plugin${offs.length ? `, and ${offs.join(" and ")}` : ""}. New sessions pick it up.`,
    enable,
    disable,
  };
}

function rtkSaver() {
  const bin = which("rtk");
  const hooked = (file, needle) => readText(file).includes(needle);
  const agents = [{ agent: "Claude", on: hooked(path.join(claudeDir(), "settings.json"), "rtk hook claude") || hooked(path.join(claudeDir(), "settings.json"), "rtk-rewrite") }];
  const codex = fs.existsSync(codexDir());
  const cursor = fs.existsSync(cursorDir());
  if (codex) agents.push({ agent: "Codex", on: hooked(path.join(codexDir(), "hooks.json"), "rtk hook codex") });
  if (cursor) agents.push({ agent: "Cursor", on: hooked(path.join(cursorDir(), "hooks.json"), "rtk hook cursor") || hooked(path.join(cursorDir(), "hooks.json"), RTK_CURSOR_HOOK) });
  const enable = [];
  if (!bin) enable.push(["brew", "install", "rtk"]);
  enable.push(["rtk", "init", "-g", "--auto-patch"]);
  if (codex) enable.push(["rtk", "init", "-g", "--codex"]);
  if (cursor) enable.push(["rtk", "init", "-g", "--agent", "cursor", "--auto-patch"]);
  // Each agent's hook has its own uninstall: the plain one leaves Codex's and Cursor's.
  const disable = [["rtk", "init", "-g", "--uninstall"]];
  if (codex) disable.push(["rtk", "init", "-g", "--codex", "--uninstall"]);
  if (cursor) disable.push(["rtk", "init", "-g", "--agent", "cursor", "--uninstall"]);
  return {
    id: "rtk",
    name: "RTK",
    blurb: "Compresses shell output (tests, git, builds, logs) before the agent reads it, with a hook that runs commands through rtk.",
    url: "https://github.com/rtk-ai/rtk",
    installed: !!bin,
    enabled: agents.some((a) => a.on),
    agents,
    changes: "On adds RTK's PreToolUse hook to ~/.claude/settings.json" + (codex ? ", ~/.codex/hooks.json" : "") + (cursor ? ", ~/.cursor/hooks.json" : "") + " and an RTK.md referenced from CLAUDE.md" + (codex ? "/AGENTS.md" : "") + " (backups as .bak), whose rtk bypass line Bridge widens to exact output (a patch, a check that counts)" + (cursor ? "; Cursor's runs through Bridge's hooks/rtk.js, which drops RTK's approval prompt (headless Cursor refuses any command a hook asks about)" : "") + ". Off runs RTK's uninstall for each, which removes only its own entries. New sessions pick it up.",
    enable,
    disable,
  };
}

async function rtkGain(s) {
  if (!s.installed) return s;
  const r = await sh(which("rtk"), ["gain", "--format", "json"], 15000);
  try {
    const g = JSON.parse(r.out).summary || {};
    if (g.total_commands) s.stats = `${g.total_commands} commands, ${Number(g.total_saved || 0).toLocaleString("en-US")} tokens saved (${Math.round(g.avg_savings_pct || 0)}%)`;
  } catch {}
  return s;
}

/* -------------------------------------------------------- saver options */

// Each saver's own settings, only the ones its code reads, from where it keeps them:
//   RTK      config.toml, read through `rtk config` (defaults included); written a key at a
//            time, `retriever.mode` through `rtk config recall`, `awareness.level` followed by
//            `rtk init -g` for each hooked agent (it rewrites RTK.md from the level)
//   Caveman  ~/.config/caveman/config.json (src/hooks/caveman-config.js)
//   Ponytail ~/.config/ponytail/config.json (hooks/ponytail-config.js), and its Claude Code
//            plugin options through `claude plugin configure` (the token lives in the keychain)

const opt = (key, title, detail, type, dflt, extra = {}) => ({ key, title, detail, type, default: dflt, value: dflt, ...extra });
const choices = (...pairs) => ({ choices: pairs.map(([value, label]) => ({ value, label })) });

const CATALOG = {
  rtk: [
    opt("awareness.level", "Agent instructions", "How much of RTK the RTK.md it adds for the agent describes. Default: how to read condensed output. High: also rtk gain, rtk bypass and rtk discover. Full: also tells the agent to put rtk before commands.", "choice", "default", choices(["default", "Default"], ["high", "High"], ["full", "Full"])),
    opt("hooks.exclude_commands", "Never rewrite", "Commands the hook leaves alone, comma separated. Start one with ^ for a regex.", "list", []),
    opt("retriever.mode", "Recall", "Where RTK keeps the output it cut, so the agent can fetch it back with rtk recall.", "choice", "sqlite", choices(["sqlite", "Database"], ["tee", "Files"], ["disabled", "Off"])),
    opt("tracking.enabled", "Track savings", "Records what each command saved: the numbers above come from it.", "bool", true),
    opt("tracking.history_days", "Savings history", "Days of savings history kept.", "number", 90),
    opt("telemetry.enabled", "Telemetry", "An anonymous ping to RTK, at most once a day.", "bool", false),
    opt("filters.ignore_dirs", "Skip folders", "Folders ls, find, grep and rtk read leave out, comma separated.", "list", [".git", "node_modules", "target", "__pycache__", ".venv", "vendor"]),
    opt("filters.ignore_files", "Skip files", "File patterns the same commands leave out, comma separated.", "list", ["*.lock", "*.min.js", "*.min.css"]),
    opt("limits.grep_max_results", "Grep matches", "The most matches a grep shows.", "number", 200),
    opt("limits.grep_max_per_file", "Grep matches per file", "The most matches a grep shows from one file.", "number", 25),
    opt("limits.status_max_files", "git status files", "The most changed files git status lists.", "number", 15),
    opt("limits.status_max_untracked", "git status untracked", "The most untracked files git status lists.", "number", 10),
  ],
  caveman: [
    opt("defaultMode", "Starts in", "The mode each session starts in, for every agent it's on. Manual waits for /caveman. CAVEMAN_DEFAULT_MODE or a repo's .caveman/config.json override it.", "choice", "caveman", choices(["caveman", "Caveman"], ["ultracave", "Ultracave"], ["megacave", "Megacave (文言文)"], ["manual", "Manual"], ["off", "Off"])),
    opt("reinforce", "Remind every turn", "A one-line reminder with each prompt. Off still loads the rules at the start of a session.", "bool", true),
  ],
  ponytail: [
    opt("defaultMode", "Starts in", "How hard it pushes, from the start of each session, for every agent it's on. PONYTAIL_DEFAULT_MODE overrides it.", "choice", "full", choices(["lite", "Lite"], ["full", "Full"], ["ultra", "Ultra"], ["off", "Off"])),
    opt("hideStatus", "Hide status badge", "Hides Ponytail's mark in Claude Code's status line; it stays on.", "bool", false),
  ],
};

const tilde = (p) => (p.startsWith(home() + path.sep) ? `~${p.slice(home().length)}` : p);
const xdgConfig = (name) => path.join(process.env.XDG_CONFIG_HOME || path.join(home(), ".config"), name, "config.json");
const fill = (id, values) => CATALOG[id].map((o) => (values[o.key] === undefined ? { ...o } : { ...o, value: values[o.key] }));

/** The values in TOML `rtk config` prints: sections, `key = value`, arrays over several lines. */
function tomlRead(text) {
  const out = {};
  let sec = null;
  const lines = text.split("\n");
  const clean = (s) => s.replace(/'([^']*)'/g, (_, v) => JSON.stringify(v)).replace(/("(?:[^"\\]|\\.)*")|\s*#.*$/g, (m, str) => str || "");
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    const h = /^\[([\w.-]+)\]$/.exec(l);
    if (h) {
      sec = out[h[1]] = out[h[1]] || {};
      continue;
    }
    const m = /^([\w-]+)\s*=\s*(.*)$/.exec(l);
    if (!m || !sec) continue;
    let v = clean(m[2]);
    if (v.startsWith("[")) while (!v.trim().endsWith("]") && i + 1 < lines.length) v += " " + clean(lines[++i].trim());
    try {
      sec[m[1]] = JSON.parse(v.replace(/,\s*\]$/, "]"));
    } catch {}
  }
  return out;
}

/** `text` with `[section] key` set to the TOML `value`, everything else kept as it was. */
function tomlSet(text, section, key, value) {
  const lines = text.split("\n");
  const line = `${key} = ${value}`;
  const start = lines.findIndex((l) => l.trim() === `[${section}]`);
  if (start < 0) {
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    return [...lines, ...(lines.length ? [""] : []), `[${section}]`, line, ""].join("\n");
  }
  let end = start + 1;
  while (end < lines.length && !/^\s*\[[\w.-]+\]\s*(#.*)?$/.test(lines[end])) end++;
  for (let i = start + 1; i < end; i++) {
    const m = new RegExp(`^\\s*${key}\\s*=\\s*(.*)$`).exec(lines[i]);
    if (!m) continue;
    let j = i;
    if (m[1].startsWith("[")) while (j < end - 1 && !lines[j].replace(/\s*#.*$/, "").trim().endsWith("]")) j++;
    lines.splice(i, j - i + 1, line);
    return lines.join("\n");
  }
  let at = end;
  while (at > start + 1 && !lines[at - 1].trim()) at--;
  lines.splice(at, 0, line);
  return lines.join("\n");
}

const tomlValue = (v) => (Array.isArray(v) ? `[${v.map((s) => JSON.stringify(s)).join(", ")}]` : typeof v === "string" ? JSON.stringify(v) : String(v));

async function rtkConfig() {
  const r = await sh(which("rtk"), ["config"], 15000);
  const file = ((/^Config:\s*(.+)$/m.exec(r.out) || [])[1] || "").trim();
  return { file, values: tomlRead(r.out) };
}

/**
 * RTK.md says to bypass "only when its result is unusable", but a patch you
 * apply or a check that counts output needs it exact too (the Common rules'
 * verifying rules). `rtk init` rewrites RTK.md every run, so this follows each
 * one Bridge runs. Returns a log line per file changed.
 */
function rtkDocFix() {
  const log = [];
  for (const file of [path.join(claudeDir(), "RTK.md"), path.join(codexDir(), "RTK.md")]) {
    const text = readText(file);
    const fixed = text.replace(/(`rtk (?:bypass|proxy) <cmd>`) only when its result is unusable:\s*([^.]*?)\./, (_, cmd, why) => `${cmd} when its result is unusable (${why.replace(/\s+/g, " ")}), and when you need it exact: a patch you apply, or a check that reads or counts its output.`);
    if (fixed === text) continue;
    // One file Bridge can't write (an agent RTK no longer hooks) doesn't stop the other's.
    try {
      fs.writeFileSync(file, fixed);
      log.push(`Bridge: ${tilde(file)} also bypasses for exact output`);
    } catch (e) {
      log.push(`Bridge: couldn't update ${tilde(file)} (${e.code || e.message})`);
    }
  }
  return log;
}

/**
 * RTK's Cursor hook answers "ask" for any command Cursor's allowlist doesn't
 * name, and a headless Cursor (every session Bridge runs) refuses what a hook
 * asks about: its entry in ~/.cursor/hooks.json becomes Bridge's hooks/rtk.js,
 * which drops the ask and leaves Cursor's own rules to decide. `on: false`
 * removes Bridge's entry (RTK's uninstall knows only its own). Returns a log line.
 */
const RTK_CURSOR_HOOK = path.join("hooks", "rtk.js");
function rtkCursorFix(on = true) {
  const file = path.join(cursorDir(), "hooks.json");
  const j = readJson(file);
  const list = j && j.hooks && Array.isArray(j.hooks.preToolUse) ? j.hooks.preToolUse : null;
  if (!list) return [];
  const rtk = (h) => h && /^rtk hook cursor\s*$/.test(String(h.command || "").trim());
  const ours = (h) => h && String(h.command || "").includes(RTK_CURSOR_HOOK);
  const at = list.findIndex((h) => rtk(h) || ours(h));
  if (at < 0) return [];
  const command = `node "${path.join(__dirname, "..", RTK_CURSOR_HOOK)}"`;
  const next = list.flatMap((h, i) => (i === at && on ? [{ ...h, command }] : rtk(h) || ours(h) ? [] : [h]));
  if (JSON.stringify(next) === JSON.stringify(list)) return [];
  j.hooks.preToolUse = next;
  try {
    fs.writeFileSync(file, JSON.stringify(j, null, 2) + "\n");
    return [on ? `Bridge: ${tilde(file)} runs RTK through hooks/rtk.js, without its approval prompt` : `Bridge: removed hooks/rtk.js from ${tilde(file)}`];
  } catch (e) {
    return [`Bridge: couldn't update ${tilde(file)} (${e.code || e.message})`];
  }
}

/** `rtk init -g` again for each agent RTK already hooked, so RTK.md follows awareness.level. */
const rtkReinit = (s) =>
  s.agents.filter((a) => a.on).map((a) => ({ Claude: ["rtk", "init", "-g", "--auto-patch"], Codex: ["rtk", "init", "-g", "--codex"], Cursor: ["rtk", "init", "-g", "--agent", "cursor", "--auto-patch"] })[a.agent]);

async function rtkOptions(s) {
  if (!s.installed) return s;
  const { file, values } = await rtkConfig();
  if (!file) return s;
  const flat = {};
  for (const [sec, kv] of Object.entries(values)) for (const [k, v] of Object.entries(kv)) flat[`${sec}.${k}`] = v;
  s.config = tilde(file);
  const reinit = rtkReinit(s).map((c) => c.join(" "));
  s.options = fill("rtk", flat).map((o) => ({
    ...o,
    how:
      o.key === "retriever.mode"
        ? "runs rtk config recall with it"
        : `writes ${o.key} in ${tilde(file)}${o.key === "awareness.level" && reinit.length ? `, then runs ${reinit.join(", ")} to rewrite RTK.md, whose rtk bypass line Bridge then widens` : ""}`,
  }));
  return s;
}

const LEGACY_CAVEMAN = { lite: "caveman", full: "caveman", ultra: "ultracave", wenyan: "megacave", "wenyan-lite": "megacave", "wenyan-full": "megacave", "wenyan-ultra": "megacave" };
const offWord = (v) => v === false || ["0", "false", "off", "no"].includes(String(v).trim().toLowerCase());

function jsonOptions(s, id) {
  const file = xdgConfig(id);
  const j = readJson(file) || {};
  const values = {};
  if (typeof j.defaultMode === "string") {
    const m = j.defaultMode.trim().toLowerCase();
    values.defaultMode = id === "caveman" ? LEGACY_CAVEMAN[m] || m : m;
  }
  if (id === "caveman" && j.reinforce !== undefined) values.reinforce = !offWord(j.reinforce);
  if (id === "ponytail" && j.hideStatus !== undefined) values.hideStatus = j.hideStatus === true;
  s.config = tilde(file);
  s.options = fill(id, values).map((o) => ({ ...o, how: `writes ${o.key} in ${tilde(file)}` }));
  return s;
}

/** Ponytail's Claude Code plugin options, as Claude itself lists them; a secret only says whether it's set. */
async function ponytailPlugin(s) {
  if (!pluginState("ponytail").installed) return s;
  const r = await sh(env.claudeBin, ["plugin", "configure", PLUGINS.ponytail.id, "--json"], 30000);
  let j;
  try {
    j = JSON.parse(r.out);
  } catch {
    return s;
  }
  const inputs = j.inputs || {};
  const configured = j.configured || [];
  for (const [k, f] of Object.entries(j.schema || {})) {
    const key = `plugin.${k}`;
    const how = `saves it with claude plugin configure ${PLUGINS.ponytail.id}${f.sensitive ? " (kept in the keychain)" : ""}`;
    const base = { key, title: f.title || k, detail: `Claude Code plugin: ${f.description || ""}`.trim(), how };
    if (f.sensitive) s.options.push({ ...base, type: "secret", value: configured.includes(k) || !!inputs[k], default: false });
    else if (f.type === "boolean") s.options.push({ ...base, type: "bool", value: String(inputs[k] ?? f.default) === "true", default: f.default !== false });
    else s.options.push({ ...base, type: "text", value: String(inputs[k] ?? f.default ?? ""), default: String(f.default ?? "") });
  }
  return s;
}

/** `raw` as the option's type wants it, or an error naming what's wrong. */
function coerce(o, raw) {
  const bad = (why) => {
    throw new Error(`${o.title}: ${why}`);
  };
  switch (o.type) {
    case "bool":
      if (typeof raw !== "boolean") bad("expected on or off");
      return raw;
    case "choice":
      if (!o.choices.some((c) => c.value === raw)) bad(`not one of ${o.choices.map((c) => c.value).join(", ")}`);
      return raw;
    case "number": {
      const n = Number(String(raw).trim());
      if (String(raw).trim() === "" || !Number.isInteger(n) || n < 0) bad("expected a whole number");
      return n;
    }
    case "list":
      return (Array.isArray(raw) ? raw : String(raw).split(",")).map((x) => String(x).trim()).filter(Boolean);
    default:
      if (typeof raw !== "string" || /[\r\n]/.test(raw)) bad("expected one line of text");
      return raw.trim();
  }
}

/** Runs one command, throwing with its last line of stderr if it fails. */
async function run([cmd, ...args], input) {
  const bin = cmd === "claude" || cmd === path.basename(env.claudeBin) ? env.claudeBin : which(cmd) || cmd;
  const r = await sh(bin, args, 300000, input);
  if (!r.ok) throw new Error(`${[cmd, ...args].join(" ")} failed: ${r.err.split("\n").filter(Boolean).slice(-1)[0] || "error"}`);
  return `$ ${[cmd, ...args].join(" ")}\n${(r.out + (r.err ? `\n${r.err}` : "")).trim()}`.trim();
}

/** Writes JSON `key: value` into a saver's config.json, keeping its other keys. */
function writeJsonKey(file, key, value) {
  let j = {};
  if (fs.existsSync(file)) {
    j = readJson(file);
    if (!j || typeof j !== "object" || Array.isArray(j)) throw new Error(`couldn't read ${tilde(file)}: fix or remove it first`);
  }
  j[key] = value;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(j, null, 2) + "\n");
}

/** Sets one of a saver's options where the saver reads it. */
async function setOption(id, key, raw) {
  if (env.demo) return require("./demo").tokens().setOption(id, key, raw);
  const s = (await savers()).find((x) => x.id === id);
  if (!s) throw new Error(`unknown saver: ${id}`);
  const o = (s.options || []).find((x) => x.key === key);
  if (!o) throw new Error(`${s.name} has no option ${key}`);
  const value = coerce(o, raw);
  const log = [];
  if (id === "rtk") {
    const [section, k] = key.split(".");
    if (key === "retriever.mode") log.push(await run(["rtk", "config", "recall", value]));
    else {
      const { file } = await rtkConfig();
      if (!file) throw new Error("rtk config didn't say where its config file is");
      if (!fs.existsSync(file)) log.push(await run(["rtk", "config", "--create"]));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, tomlSet(readText(file), section, k, tomlValue(value)));
      if (key === "awareness.level") {
        for (const c of rtkReinit(s)) log.push(await run(c));
        log.push(...rtkDocFix(), ...rtkCursorFix());
      }
    }
  } else if (key.startsWith("plugin.")) {
    // The value goes on stdin and is never logged: the token is a secret.
    await run(["claude", "plugin", "configure", PLUGINS.ponytail.id, "--values-stdin"], JSON.stringify({ [key.slice(7)]: o.type === "bool" ? String(value) : value }));
    log.push(`$ claude plugin configure ${PLUGINS.ponytail.id} --values-stdin`);
  } else writeJsonKey(xdgConfig(id), key, value);
  return { saver: (await savers()).find((x) => x.id === id), log: log.join("\n\n").slice(-4000) };
}

async function savers() {
  if (env.demo) return require("./demo").tokens().savers();
  const rtk = rtkSaver();
  rtk.options = [];
  const [r, c, p] = await Promise.all([rtkGain(rtk).then(rtkOptions), caveman().then((s) => jsonOptions(s, "caveman")), ponytail().then((s) => ponytailPlugin(jsonOptions(s, "ponytail")))]);
  return [r, c, p];
}

/** Switches one saver on or off by running the commands its status lists. */
async function toggle(id, on) {
  if (env.demo) return require("./demo").tokens().toggle(id, on);
  const s = (await savers()).find((x) => x.id === id);
  if (!s) throw new Error(`unknown saver: ${id}`);
  const log = [];
  try {
    for (const c of on ? s.enable : s.disable) log.push(await run(c));
    if (id === "rtk") log.push(...(on ? rtkDocFix() : []), ...rtkCursorFix(on));
  } finally {
    // Told even when a later command failed: what the earlier ones changed is loaded only at an agent's next start.
    if (log.length) {
      // Caveman and Ponytail are Claude Code plugins: Settings › Plugins and the slash commands read them again.
      if (id !== "rtk") require("./customize").claudeChanged("token savers");
      // Hooks and plugins load at an agent's start: its processes from before run without the change.
      for (const a of s.agents || []) require("./upgrades").changed(String(a.agent).toLowerCase(), "token savers");
    }
  }
  return { saver: (await savers()).find((x) => x.id === id), log: log.join("\n\n").slice(-4000) };
}

module.exports = { codeburn, savers, toggle, setOption, coerce, rtkCursorFix, CATALOG, tomlRead, tomlSet };
