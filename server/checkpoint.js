/**
 * Checkpoints: the files of a chat's checkout as a turn found them, so a
 * retry can put them back and a fork can start from them.
 *
 * A checkpoint is a commit object of the whole working tree (tracked files,
 * and untracked ones git doesn't ignore, up to MAX_FILE each), built through
 * a scratch index so the checkout's own index, stash and branches are never
 * touched, and kept from gc by a ref under `refs/bridge/<chat>/`. No
 * checkpoint at all rather than a partial one: not in your home or /, nor
 * past MAX_UNTRACKED untracked files. jobs.launch
 * takes one before a worker's prompt reaches its agent; `drop` removes a
 * chat's refs with its worktree. Any agent, any tool: it's git, not the
 * agent's own edit log.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");

const MAX_FILE = 5 * 1024 * 1024;
const MAX_UNTRACKED = 5000;
const IDENT = { GIT_AUTHOR_NAME: "Bridge", GIT_AUTHOR_EMAIL: "bridge@localhost", GIT_COMMITTER_NAME: "Bridge", GIT_COMMITTER_EMAIL: "bridge@localhost" };

function git(dir, args, { env = {}, input = null, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd: dir, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out.replace(/\n$/, ""));
      else reject(new Error(`git ${args[0]}: ${err.trim().split("\n").pop() || `exit ${code}`}`));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input == null ? "" : input);
  });
}

/** With a scratch copy of the checkout's index (its stat cache keeps `add` fast). */
async function scratch(top, fn) {
  const tmp = path.join(os.tmpdir(), `bridge-index-${crypto.randomUUID()}`);
  try {
    try {
      fs.copyFileSync(await git(top, ["rev-parse", "--path-format=absolute", "--git-path", "index"]), tmp);
    } catch {}
    return await fn({ GIT_INDEX_FILE: tmp });
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

async function top(dir) {
  const root = await git(dir, ["rev-parse", "--show-toplevel"]);
  if (root === "/" || root === os.homedir()) throw new Error("not checkpointing a whole home");
  return root;
}

/** The working tree as a tree object: `{ top, tree }`. Throws outside a git checkout. */
async function snapshot(dir) {
  const root = await top(dir);
  const tree = await scratch(root, async (env) => {
    await git(root, ["add", "-u"], { env });
    const others = (await git(root, ["ls-files", "-z", "--others", "--exclude-standard"])).split("\0").filter(Boolean);
    if (others.length > MAX_UNTRACKED) throw new Error(`more than ${MAX_UNTRACKED} untracked files`);
    const keep = others.filter((f) => {
      try {
        const s = fs.lstatSync(path.join(root, f));
        return s.isSymbolicLink() || (s.isFile() && s.size <= MAX_FILE);
      } catch {
        return false;
      }
    });
    if (keep.length) await git(root, ["add", "--pathspec-from-file=-", "--pathspec-file-nul"], { env, input: keep.join("\0") });
    return git(root, ["write-tree"], { env });
  });
  return { top: root, tree };
}

const head = (root) => git(root, ["rev-parse", "-q", "--verify", "HEAD^{commit}"]).catch(() => "");

/** Checkpoint `dir` under `refs/bridge/<runId>/<key>`: `{ sha, head }`, or null when it can't (not a checkout). */
async function take(dir, runId, key) {
  try {
    const { top: root, tree } = await snapshot(dir);
    // A file born before now existed then, captured or not (restore).
    const taken = Date.now() + 1;
    const at = await head(root);
    const sha = await git(root, ["commit-tree", tree, ...(at ? ["-p", at] : []), "-m", `Bridge checkpoint ${runId}\n\nat ${taken}`], { env: IDENT });
    await git(root, ["update-ref", `refs/bridge/${runId}/${key}`, sha]);
    return { sha, head: at };
  } catch {
    return null;
  }
}

/**
 * What changed in `dir` since checkpoint `sha`: `files` ({status, path}:
 * A added since, M modified, D deleted) and `commits` made on top of the
 * commit it was taken on.
 */
async function changes(dir, sha) {
  const { top: root, tree } = await snapshot(dir);
  const out = await git(root, ["diff-tree", "-r", "-z", "--no-renames", "--name-status", `${sha}^{tree}`, tree]);
  const parts = out.split("\0").filter(Boolean);
  const files = [];
  for (let i = 0; i + 1 < parts.length; i += 2) files.push({ status: parts[i], path: parts[i + 1] });
  const [was, now] = await Promise.all([git(root, ["rev-parse", "-q", "--verify", `${sha}^1`]).catch(() => ""), head(root)]);
  const commits = was && now && was !== now ? Number(await git(root, ["rev-list", "--count", `${was}..${now}`]).catch(() => 0)) || 0 : 0;
  return { top: root, files, commits };
}

const inside = (root, rel) => {
  const p = path.resolve(root, rel);
  return p.startsWith(root + path.sep) ? p : null;
};

/**
 * Put `dir`'s files back as checkpoint `sha` had them: changed and deleted
 * ones rewritten, ones added since removed (their emptied folders too), and
 * the index entries of every path it touched reset to HEAD so nothing is
 * left staged. Commits made since stay. A file the checkpoint left out (over
 * MAX_FILE then) is never taken for one added since: one created before it
 * stays. Returns how many files it touched.
 */
async function restore(dir, sha) {
  const { top: root, files: all } = await changes(dir, sha);
  const at = Number((/^at (\d+)$/m.exec(await git(root, ["show", "-s", "--format=%B", sha])) || [])[1]) || 0;
  const born = (rel) => {
    try {
      return fs.lstatSync(path.join(root, rel)).birthtimeMs;
    } catch {
      return Infinity;
    }
  };
  const files = all.filter((f) => f.status !== "A" || born(f.path) >= at);
  if (!files.length) return 0;
  const back = files.filter((f) => f.status !== "A").map((f) => f.path);
  if (back.length) {
    await scratch(root, async (env) => {
      await git(root, ["read-tree", `${sha}^{tree}`], { env });
      await git(root, ["checkout-index", "-f", "-z", "--stdin"], { env, input: back.join("\0") });
    });
  }
  for (const f of files.filter((x) => x.status === "A")) {
    const p = inside(root, f.path);
    if (!p) continue;
    fs.rmSync(p, { force: true });
    for (let d = path.dirname(p); d.startsWith(root + path.sep); d = path.dirname(d)) {
      try {
        fs.rmdirSync(d);
      } catch {
        break;
      }
    }
  }
  await git(root, ["reset", "-q", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: files.map((f) => f.path).join("\0") });
  return files.length;
}

/** A fresh checkout's files made `tree` (a snapshot or a checkpoint's), left unstaged. */
async function apply(dir, tree) {
  await git(dir, ["read-tree", "-m", "-u", "HEAD", tree]);
  await git(dir, ["reset", "-q"]);
}

/** A chat's checkpoint refs go, with its worktree. */
async function drop(dir, runId) {
  if (!dir) return 0;
  try {
    const refs = (await git(dir, ["for-each-ref", "--format=%(refname)", `refs/bridge/${runId}/`])).split("\n").filter(Boolean);
    if (refs.length) await git(dir, ["update-ref", "--stdin"], { input: refs.map((r) => `delete ${r}\n`).join("") });
    return refs.length;
  } catch {
    return 0;
  }
}

module.exports = { take, changes, restore, snapshot, apply, drop, head, git };
