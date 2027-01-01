/**
 * Common rules: house rules every agent reads, wherever it runs. `connect()`
 * writes them into each agent's own global instructions (as memory.js does
 * its pointer) when the server owns your home; otherwise, or when that write
 * fails, every Bridge session's system prompt gets them instead, worker and
 * orchestrator alike. The default ships in prompts/rules.md; Settings › Rules
 * saves an edited copy to data/rules.md, which wins (empty turns them off)
 * until it is reset.
 */

const fs = require("fs");
const path = require("path");

const env = require("./env");
const { home, claudeDir, codexDir, ownsHome, putFile, upsertBlock, claudeImport } = require("./home");
const { writeAtomic } = require("./text");

const DEFAULT = path.join(__dirname, "..", "prompts", "rules.md");
const FILE = path.join(env.dataDir, "rules.md");
const MAX = 20000;
const BEGIN = "<!-- bridge:rules -->";
const END = "<!-- /bridge:rules -->";

const read = (file) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

const defaults = () => (read(DEFAULT) || "").trim();

/** The rules in force: your copy, else the default. */
const current = () => {
  const own = read(FILE);
  return own == null ? defaults() : own.trim();
};

/** { text, default, custom, home, failed } for the Settings editor. */
function get() {
  return { text: current(), default: defaults(), custom: read(FILE) != null, home: where(), failed };
}

function save(text) {
  const t = String(text == null ? "" : text).replace(/\r\n/g, "\n").trim();
  if (t.length > MAX) throw new Error(`rules are limited to ${MAX} characters`);
  if (t === defaults()) return reset();
  writeAtomic(FILE, t + "\n");
  connect();
  return get();
}

function reset() {
  fs.rmSync(FILE, { force: true });
  connect();
  return get();
}

/** The prompt section, or "" when the rules are blank. */
function block() {
  const text = current();
  return text ? `## Common rules\n\n${text}\n\n` : "";
}

/* -------------------------------------------- agents started elsewhere */

const homes = () => [
  { path: path.join(claudeDir(), "bridge-rules.md"), agents: "Claude Code" },
  { path: path.join(codexDir(), "AGENTS.md"), agents: "Codex" },
  { path: path.join(home(), ".cursor", "rules", "bridge-rules.mdc"), agents: "Cursor, Devin" },
];

// The rules the last connect put in your home; null when it didn't, and the
// files it couldn't update.
let written = null;
let failed = [];

/** Whether your home carries the rules in force, so sessions needn't. */
const inHome = () => written !== null && written === current();

const tilde = (file) => (file.startsWith(home() + path.sep) ? `~${file.slice(home().length)}` : file);

/** Where the rules live when your home carries them, home shown as `~`. */
function where() {
  if (!inHome() || !written) return [];
  return homes().map((f) => ({ ...f, path: tilde(f.path) }));
}

/**
 * Write the rules in force, {{USER}}, {{BRIDGE}} and {{WORKTREES}} filled as in a session's
 * prompt, into every agent's own instructions: a file ~/.claude/CLAUDE.md
 * imports (Claude Code), a block in ~/.codex/AGENTS.md, a Cursor user rule
 * (Cursor, Devin: it reads CLAUDE.md but not its imports, so once). Blank
 * rules remove them. Run at startup and after every save and reset; only the
 * real server touches your home (`ownsHome`). Each file on its own; never
 * throws: one it can't update is named in `failed` (Settings › Rules says
 * so) and leaves the rules in the sessions' prompts.
 */
function connect() {
  written = null;
  failed = [];
  if (!ownsHome()) return;
  const text = current();
  const { fill, USER, BRIDGE, WORKTREES } = require("./jobs"); // here: jobs requires this module
  const body = text && `## Common rules\n\n${fill(text, { USER, BRIDGE, WORKTREES })}`;
  const [claude, codex, cursor] = homes().map((f) => f.path);
  const writes = [
    [claude, () => claudeImport(path.basename(claude), BEGIN, END, body)],
    [codex, () => upsertBlock(codex, BEGIN, END, body)],
    [cursor, () => putFile(cursor, body && `---\ndescription: Common rules from Bridge\nalwaysApply: true\n---\n\n${body}\n`)],
  ];
  for (const [file, write] of writes) {
    try {
      write();
    } catch (e) {
      failed.push(`${tilde(e.path || file)}: ${e.code || e.message}`);
      console.error("rules in your home:", file, e.message);
    }
  }
  if (!failed.length) written = text;
}

module.exports = { get, save, reset, block, connect, inHome, defaults, FILE, DEFAULT };
