/**
 * The agents' own homes, where Bridge keeps what every agent reads wherever
 * it is started: the shared-memory pointer (memory.js) and the common rules
 * (rules.js), as marked blocks in ~/.codex/AGENTS.md, as Cursor user rules,
 * and as files ~/.claude/CLAUDE.md imports. `sh` runs a CLI there.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const env = require("./env");
const { execFile } = require("child_process");
const { writeAtomic } = require("./text");

const REPO = path.join(__dirname, "..");

// BRIDGE_MCP_HOME is the scratch home tests use, and wins over the agents'
// own overrides so a test can never reach the real ones.
const scratch = () => process.env.BRIDGE_MCP_HOME;
const home = () => scratch() || os.homedir();
const claudeDir = () => (!scratch() && process.env.CLAUDE_CONFIG_DIR) || path.join(home(), ".claude");
const codexDir = () => (!scratch() && process.env.CODEX_HOME) || path.join(home(), ".codex");

/** Runs a command in `cwd` (else your home) with stdin closed after `input`, if any,
 *  so a CLI that would prompt gets EOF instead of hanging; never throws. */
function sh(cmd, args, { cwd, timeout = 30000, input } = {}) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { cwd: cwd && fs.existsSync(cwd) ? cwd : home(), timeout, maxBuffer: 64e6, env: env.childEnv() }, (err, out, errOut) =>
      resolve({ ok: !err, out: String(out || ""), err: String(errOut || (err && err.message) || "").trim() }),
    );
    child.stdin && child.stdin.end(input);
  });
}

// Your home is written only by a server launched to own it: launchd and
// `npm run dev` set BRIDGE_WRITE_HOME=1; tests, the demo and a bare
// `node server` never do. Even then only from the main checkout's own data/,
// so a worktree's or a /tmp server can't give every agent its memory or rules.
// A scratch home (BRIDGE_MCP_HOME) is always fair game.
function ownsHome() {
  if (scratch()) return true;
  if (process.env.BRIDGE_WRITE_HOME !== "1" || env.demo) return false;
  if (env.dataDir !== path.join(REPO, "data")) return false;
  try {
    return fs.statSync(path.join(REPO, ".git")).isDirectory(); // a worktree's .git is a file
  } catch {
    return false;
  }
}

// null only for a file that isn't there: one that can't be read is never
// taken for empty and written over.
const read = (file) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
};

/** Write a whole file when it would change; "" removes it. */
function putFile(file, text) {
  const old = read(file);
  if (!text) {
    if (old != null) fs.rmSync(file, { force: true });
  } else if (old !== text) writeAtomic(file, text);
}

/** Replace the block between `begin` and `end` in a Markdown file, keeping
 *  the rest; an empty body removes it and the blank lines it leaves. */
function upsertBlock(file, begin, end, body) {
  const text = read(file) || "";
  const at = text.indexOf(begin);
  const stop = text.indexOf(end);
  const has = at >= 0 && stop > at;
  let next;
  if (body) {
    const block = `${begin}\n${body}\n${end}`;
    next = has ? text.slice(0, at) + block + text.slice(stop + end.length) : `${text.replace(/\s*$/, "")}${text.trim() ? "\n\n" : ""}${block}\n`;
  } else {
    if (!has) return;
    const before = text.slice(0, at).replace(/\s*$/, "");
    const after = text.slice(stop + end.length).replace(/^\s*/, "");
    next = before && after ? `${before}\n\n${after}` : before || after;
  }
  if (next !== text) writeAtomic(file, !next || next.endsWith("\n") ? next : `${next}\n`);
}

/**
 * Claude Code's copy: `body` in its own file beside ~/.claude/CLAUDE.md,
 * which a marked block imports (`@<name>`). Devin reads CLAUDE.md too but
 * never follows its imports, so it gets the text once, from the Cursor rule
 * it also reads, not twice. An empty body removes both.
 */
function claudeImport(name, begin, end, body) {
  putFile(path.join(claudeDir(), name), body && `${body}\n`);
  upsertBlock(path.join(claudeDir(), "CLAUDE.md"), begin, end, body && `@${name}`);
}

module.exports = { home, claudeDir, codexDir, sh, ownsHome, putFile, upsertBlock, claudeImport };
