/**
 * Setup snags: the same tooling failure in several chats of a project (a
 * package manager corepack can't fetch, a tool not on PATH, an unsupported
 * engine), which each worker otherwise works out again on its own. Read at
 * a turn's end from its failed shell calls (`hits`), matched against a short
 * list of setup failures, never a test or a build that ran and failed.
 *
 * One fingerprint (the tool, the kind of failure, what it names) in two chats
 * of a project within three days is raised once per three days: the harness
 * tells the orchestrator (relay on) or files a to-do. Kept in
 * data/snags.json. `fold` is pure.
 */

const fs = require("fs");
const path = require("path");
const env = require("./env");
const { writeAtomic } = require("./text");

const WINDOW = 3 * 86400_000;
const CHATS = 2;

// [kind, pattern]: the first group, when there is one, names what's missing.
const SETUP = [
  ["not found", /command not found:\s*(\S+)/],
  ["not found", /(?:^|\s)(\S+): command not found|env: (\S+): No such file or directory/m],
  ["corepack", /corepack/i],
  ["pnpm", /\b(ERR_PNPM_[A-Z_]+)/],
  ["engine", /(Unsupported engine|EBADENGINE|engine "?\w+"? is incompatible)/i],
  ["xcode", /(xcrun: error|xcode-select: (?:error|note: no developer tools))/],
  ["missing module", /No module named '?(pip|pytest|uv|poetry|setuptools)\b/],
];

/** The command's tool: its first word after `cd …&&` and VAR=value. */
function toolOf(command) {
  const last = String(command || "").split(/&&|;|\|\|/).map((s) => s.trim()).filter((s) => s && !/^cd\s/.test(s))[0] || "";
  const word = last.split(/\s+/).find((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) || "";
  return path.basename(word.replace(/^["']|["']$/g, ""));
}

/** A reply's failed shell calls that are setup failures: [{ fp, tool, line }]. */
function hits(steps) {
  const out = [];
  for (const s of steps || []) {
    if (s.kind !== "tool" || s.name !== "Bash" || s.ok !== false) continue;
    const result = String(s.result || "");
    for (const [kind, re] of SETUP) {
      const m = re.exec(result);
      if (!m) continue;
      const named = m.slice(1).find(Boolean) || "";
      const tool = toolOf(s.detail) || named || "a command";
      const line = (result.split("\n").find((l) => re.test(l)) || m[0]).trim().slice(0, 200);
      const what = kind === "not found" || kind === "missing module" ? `${kind}: ${named}` : kind;
      out.push({ fp: `${tool} · ${what}`, tool, line });
      break;
    }
  }
  return out;
}

/**
 * One turn's hits into the record (`state`: project -> fp -> { tool, line,
 * chats: { runId: ms }, raisedAt }). Answers the next state and the
 * fingerprints now raised: [{ fp, tool, line, chats }].
 */
function fold(state, { project, runId, at, hits: found }) {
  const next = JSON.parse(JSON.stringify(state || {}));
  const raised = [];
  for (const [p, fps] of Object.entries(next)) {
    for (const [fp, r] of Object.entries(fps)) {
      for (const [id, t] of Object.entries(r.chats)) if (at - t > WINDOW) delete r.chats[id];
      if (!Object.keys(r.chats).length && !(r.raisedAt && at - r.raisedAt <= WINDOW)) delete fps[fp];
    }
    if (!Object.keys(fps).length) delete next[p];
  }
  for (const h of found) {
    const fps = (next[project] = next[project] || {});
    const r = (fps[h.fp] = fps[h.fp] || { tool: h.tool, line: h.line, chats: {} });
    r.chats[runId] = at;
    r.line = h.line;
    const chats = Object.keys(r.chats);
    if (chats.length >= CHATS && !(r.raisedAt && at - r.raisedAt <= WINDOW)) {
      r.raisedAt = at;
      raised.push({ fp: h.fp, tool: r.tool, line: r.line, chats });
    }
  }
  return { state: next, raised };
}

const FILE = () => path.join(env.dataDir, "snags.json");

function read() {
  try {
    return JSON.parse(fs.readFileSync(FILE(), "utf8"));
  } catch {
    return {};
  }
}

/** Record a turn's hits; answers what's raised. */
function record(turn) {
  if (!turn.hits.length) return [];
  const { state, raised } = fold(read(), turn);
  writeAtomic(FILE(), JSON.stringify(state));
  return raised;
}

/** What the orchestrator or your to-do says. */
function text(r, { orchestrator }) {
  const lead = `${r.fp} failed the same way in ${r.chats.length} chats of this project ("${r.line}").`;
  return orchestrator
    ? `[harness] ${lead} Have one worker find the fix and propose a memory (or fix the project's setup), so the others stop working it out again.`
    : `Setup keeps failing: ${lead} Fix it once, or ask a worker to find the fix and propose a memory.`;
}

module.exports = { WINDOW, toolOf, hits, fold, record, text };
