/**
 * The files a chat wrote outside its git checkout, for its Changes tab: a
 * session working in a plain folder, or saving its deliverables elsewhere
 * (`cp deck.key ~/Documents/`), leaves nothing for `git status` to see.
 *
 * Read from its own tool calls: the paths its Edit/Write calls named and the
 * path-like words in its shell commands, kept only when the file is there now
 * and changed since the chat began, so a file it only read drops out. Paths
 * only: the app previews the file from disk, the server serves none of it.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const env = require("./env");
const { segments, tokens } = require("./policy");

const EDITS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "Delete"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
/** Documents macOS saves as a folder (a Keynote package): listed like a file. */
const PACKAGES = new Set([".key", ".numbers", ".pages", ".rtfd"]);
/** Commands that only read what they're given (`sed` unless `-i`). */
const READERS = new Set(["cat", "less", "more", "head", "tail", "wc", "ls", "stat", "file", "grep", "rg", "find", "fd", "diff", "jq", "sed", "awk", "bat", "nl", "sort", "uniq", "cut", "xxd", "od", "strings", "shasum", "md5", "test", "[", "du", "mdls", "open", "realpath", "readlink", "basename", "dirname", "which", "source", "."]);
const RUNNERS = new Set(["node", "python", "python3", "ruby", "perl", "osascript", "swift", "bash", "sh", "zsh", "deno", "bun", "tsx", "ts-node"]);
/** Folders a tool fills on its own (caches, environments): what a session ran left them, not what it wrote. */
const CACHES = new Set([".cache", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox", ".venv", ".git", "node_modules"]);
const MAX = 300;
const CANDIDATES = 3000;

const home = (p) => String(p).replace(/^(~|\$\{?HOME\}?)(?=\/|$)/, os.homedir());
const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};
const inside = (p, dir) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

/** A word that may name a file: no flag, URL, glob or variable left unexpanded. */
function pathy(w) {
  if (!w || w.length > 1024 || w.startsWith("-") || /:\/\//.test(w) || /[*?$`{}\n<>|]/.test(w.replace(/^(~|\$\{?HOME\}?)(?=\/)/, ""))) return false;
  return w.includes("/") || /\.[A-Za-z0-9]{1,8}$/.test(w);
}

/** The words of one shell command that may name a file, resolved against where it ran. */
function shellPaths(cmd, cwd, out, depth = 0) {
  let dir = cwd;
  for (const seg of segments(String(cmd))) {
    const t = tokens(seg);
    if (!t.length) continue;
    const base = path.basename(t[0]);
    if (SHELLS.has(base) && depth < 3) {
      const k = t.findIndex((a, i) => i > 0 && /^-[a-z]*c[a-z]*$/.test(a));
      if (k > 0 && t[k + 1]) shellPaths(t[k + 1], dir, out, depth + 1);
    }
    const words = [];
    const reads = READERS.has(base) && !(base === "sed" && t.some((a) => /^-[a-zA-Z]*i/.test(a)));
    // The script an interpreter runs is read, not written: what it's given after that may be its output.
    const script = RUNNERS.has(base) ? t.findIndex((a, i) => i > 0 && !a.startsWith("-") && !/\s/.test(a) && !/^-[a-z]*[ecm]$/.test(t[i - 1])) : -1;
    for (let i = 1; i < t.length; i++) {
      let w = t[i];
      const redirect = /^\d*>>?/.test(w) || /^\d*>>?$/.test(t[i - 1]);
      if (i === script || (reads && !redirect)) continue;
      w = w.replace(/^\d*>>?/, "");
      const eq = w.indexOf("=");
      if (eq > 0 && w.startsWith("-")) w = w.slice(eq + 1);
      // An argument with spaces (`osascript -e '... POSIX file "/x/y.key"'`): the absolute paths in it.
      if (/\s/.test(w)) words.push(...(w.match(/(?:~|\/)[^\s"'`;|&<>()]+/g) || []).filter((p) => p.length > 1));
      if (pathy(w) && (!/\s/.test(w) || /^(~|\/)/.test(w))) words.push(w);
    }
    const at = words.map((w) => path.resolve(dir, home(w)));
    out.push(...at);
    // `cp a/x.key b/y.ipynb ~/Documents/`: each file's name in each folder named beside it.
    const names = at.map((p) => path.basename(p));
    for (const p of at) if (isDir(p)) for (const n of names) out.push(path.join(p, n));
    if (base === "cd" && t[1]) dir = path.resolve(dir, home(t[1]));
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory() && !PACKAGES.has(path.extname(p).toLowerCase());
  } catch {
    return false;
  }
}

/** Every path its tool calls named, newest call first. */
function candidates(run, cwd) {
  const out = [];
  const messages = run.messages || [];
  for (let m = messages.length - 1; m >= 0 && out.length < CANDIDATES; m--) {
    const msg = messages[m];
    const where = msg.workdir || cwd;
    const steps = msg.steps || [];
    for (let s = steps.length - 1; s >= 0 && out.length < CANDIDATES; s--) {
      const step = steps[s];
      if (step.kind !== "tool") continue;
      // `raw` is the call's input as JSON, cut at 4,000 characters: a long command's is closed here to read what's left.
      let input = {};
      for (const raw of [step.raw || "{}", `${step.raw}"}`]) {
        try {
          input = JSON.parse(raw) || {};
          break;
        } catch {}
      }
      if (EDITS.has(step.name)) {
        const named = String(input.file_path || input.notebook_path || step.detail || "");
        // Codex's file changes name every file in one call, joined.
        const files = fs.existsSync(path.resolve(where, home(named))) ? [named] : named.split(", ");
        out.push(...files.filter(Boolean).map((f) => ({ path: path.resolve(where, home(f)), edited: true })));
      } else if (step.name === "Bash") {
        const words = [];
        shellPaths(input.command || step.detail || "", where, words);
        // A dotfile or a tool's own folder (~/.zshrc, ~/.cursor) a command only mentioned changes under it for other reasons.
        out.push(...words.filter((p) => !p.split(path.sep).some((part) => part.startsWith("."))).map((p) => ({ path: p, edited: false })));
      }
    }
  }
  return out;
}

/** Whether `file` sits in a git checkout below `top`, the folders' answers kept in `memo`. */
function tracked(file, top, memo) {
  const walked = [];
  let d = path.dirname(file);
  let hit = false;
  while (inside(d, top) && d !== top) {
    if (memo.has(d)) {
      hit = memo.get(d);
      break;
    }
    walked.push(d);
    if (fs.existsSync(path.join(d, ".git"))) {
      hit = true;
      break;
    }
    d = path.dirname(d);
  }
  for (const w of walked) memo.set(w, hit);
  return hit;
}

/**
 * `[{path, kind: "added"|"modified", size, mtime, worktree?}]`, newest first:
 * the files the chat's tool calls named that exist now under the home folder,
 * changed since it began. Left out: `dir` when it is a git checkout (Changes
 * lists those from git), scratch and cache folders, app bundles, Bridge's
 * data (bar the chat's own artifacts), and a file only a shell command named
 * inside another checkout (a pull rewrites those). A file in another of
 * `worktrees` (`git worktree list` of `dir`'s repo: `[{path, branch, main}]`)
 * carries that one as `worktree`: another branch's checkout, shown apart.
 */
function list(run, { dir = "", id = "", worktrees = [] } = {}) {
  if (!run || run.kind === "orchestrator") return [];
  const since = (Number(run.createdAt) || 0) * 1000;
  const top = real(os.homedir());
  const cwd = dir || (run.opts && run.opts.workdir) || top;
  const checkout = dir && fs.existsSync(path.join(dir, ".git")) ? real(dir) : "";
  const data = real(env.dataDir);
  const own = id ? path.join(data, "tasks", id, "artifacts") : "";
  const scratch = real(os.tmpdir());
  const caches = path.join(top, "Library", "Caches");
  // Deepest first: a worktree nested in another's folder claims its own files.
  const trees = worktrees
    .map((w) => ({ ...w, real: real(w.path) }))
    .filter((w) => w.real !== checkout)
    .sort((a, b) => b.real.length - a.real.length);
  const memo = new Map();
  const seen = new Set();
  const files = [];
  for (const { path: p, edited } of candidates(run, cwd)) {
    if (seen.has(p)) continue;
    seen.add(p);
    let st;
    try {
      st = fs.statSync(p);
    } catch {
      continue;
    }
    if (!st.isFile() && !(st.isDirectory() && PACKAGES.has(path.extname(p).toLowerCase()))) continue;
    if (st.mtimeMs < since || (st.size === 0 && path.basename(p).startsWith("."))) continue;
    const at = real(p);
    // Under the home folder only: a scratch folder (/tmp, /var/folders) holds steps on the way, a system one what an update rewrote.
    if (!inside(at, top) || (checkout && inside(at, checkout))) continue;
    // A TMPDIR inside the home folder (the home itself may sit in one, a test's scratch home).
    if ((inside(at, scratch) && !inside(top, scratch)) || inside(at, caches)) continue;
    if (inside(at, data) && !(own && inside(at, own))) continue;
    if (at.split(path.sep).some((part) => CACHES.has(part) || part.endsWith(".app"))) continue;
    if (!edited && !(own && inside(at, own)) && tracked(at, top, memo)) continue;
    if (files.some((f) => f.real === at)) continue;
    const tree = trees.find((w) => inside(at, w.real));
    // In a worktree, both real: the app shows the file from the worktree's root, whatever link it was named through.
    files.push({
      path: tree ? at : p,
      real: at,
      kind: st.birthtimeMs >= since ? "added" : "modified",
      size: st.size,
      mtime: Math.floor(st.mtimeMs / 1000),
      ...(tree ? { worktree: { path: tree.real, branch: tree.branch || "", main: !!tree.main } } : {}),
    });
  }
  return files
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, MAX)
    .map(({ real: _, ...f }) => f);
}

module.exports = { list };
