/**
 * Checkpoints: the files of a chat's checkout as a turn found them, so a
 * retry can put them back and a fork can start from them.
 *
 * A checkpoint is a commit object of the whole working tree (tracked files,
 * and untracked ones git doesn't ignore, up to MAX_FILE each), built through
 * a scratch index so the checkout's own index, stash and branches are never
 * touched, and kept from gc by a ref under `refs/bridge/<chat>/`; the files
 * it left out for their size are listed in its message, so nothing treats
 * them as new. No checkpoint at all rather than a partial one: not in your
 * home or /, nor past MAX_UNTRACKED untracked files. jobs.launch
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
// Paths go to git as they are, never as patterns (`a[1].txt` isn't `a1.txt`).
const LITERAL = { GIT_LITERAL_PATHSPECS: "1" };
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
      const index = await git(top, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
      fs.copyFileSync(index, tmp);
      // Its own time too: git rereads a file changed in the same second as the index was written (racy git), which a newer copy hides.
      const { atime, mtime } = fs.statSync(index);
      fs.utimesSync(tmp, atime, mtime);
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

/** The working tree as a tree object: `{ top, tree, skipped }`, `skipped` the untracked files too big for it. Throws outside a git checkout. */
async function snapshot(dir) {
  const root = await top(dir);
  let skipped = [];
  const tree = await scratch(root, async (index) => {
    const env = { ...index, ...LITERAL };
    await git(root, ["add", "-u"], { env });
    const others = (await git(root, ["ls-files", "-z", "--others", "--exclude-standard"])).split("\0").filter(Boolean);
    if (others.length > MAX_UNTRACKED) throw new Error(`more than ${MAX_UNTRACKED} untracked files`);
    const keep = [];
    for (const f of others) {
      try {
        const s = fs.lstatSync(path.join(root, f));
        if (s.isSymbolicLink() || (s.isFile() && s.size <= MAX_FILE)) keep.push(f);
        else if (s.isFile()) skipped.push(f);
      } catch {}
    }
    if (keep.length) await git(root, ["add", "--pathspec-from-file=-", "--pathspec-file-nul"], { env, input: keep.join("\0") });
    return git(root, ["write-tree"], { env });
  });
  return { top: root, tree, skipped };
}

const head = (root) => git(root, ["rev-parse", "-q", "--verify", "HEAD^{commit}"]).catch(() => "");

/** Checkpoint `dir` under `refs/bridge/<runId>/<key>`: `{ sha, head }`, or null when it can't (not a checkout). */
async function take(dir, runId, key) {
  try {
    const { top: root, tree, skipped } = await snapshot(dir);
    const at = await head(root);
    const message = [`Bridge checkpoint ${runId}`, "", ...skipped.map((f) => `skipped ${JSON.stringify(f)}`)].join("\n");
    const sha = await git(root, ["commit-tree", tree, ...(at ? ["-p", at] : []), "-F", "-"], { env: IDENT, input: message });
    await git(root, ["update-ref", `refs/bridge/${runId}/${key}`, sha]);
    return { sha, head: at };
  } catch {
    return null;
  }
}

/**
 * What changed in `dir` since checkpoint `sha`: `files` ({status, path}:
 * A added since, M modified, D deleted) and `commits` made on top of the
 * commit it was taken on. A file the checkpoint left out for its size isn't
 * one: it can't be put back, so it's never listed or removed.
 */
async function changes(dir, sha) {
  const { top: root, tree } = await snapshot(dir);
  const [out, message] = await Promise.all([git(root, ["diff-tree", "-r", "-z", "--no-renames", "--name-status", `${sha}^{tree}`, tree]), git(root, ["show", "-s", "--format=%B", sha])]);
  const skipped = new Set([...message.matchAll(/^skipped (".*")$/gm)].map((m) => JSON.parse(m[1])));
  const parts = out.split("\0").filter(Boolean);
  const files = [];
  for (let i = 0; i + 1 < parts.length; i += 2) if (!skipped.has(parts[i + 1])) files.push({ status: parts[i], path: parts[i + 1] });
  const [was, now] = await Promise.all([git(root, ["rev-parse", "-q", "--verify", `${sha}^1`]).catch(() => ""), head(root)]);
  const commits = was && now && was !== now ? Number(await git(root, ["rev-list", "--count", `${was}..${now}`]).catch(() => 0)) || 0 : 0;
  return { top: root, files, commits };
}

const inside = (root, rel) => {
  const p = path.resolve(root, rel);
  return p.startsWith(root + path.sep) ? p : null;
};

/**
 * Put `dir`'s files back as checkpoint `sha` had them: ones added since
 * removed (their emptied folders too), changed and deleted ones rewritten,
 * and the index entries of every path it touched reset to HEAD so nothing is
 * left staged. Commits made since stay. Refuses, touching nothing, when a
 * file would go back where a folder now holds files the checkpoint never had
 * (ignored ones, say). Returns how many files it touched.
 */
async function restore(dir, sha) {
  const { top: root, files } = await changes(dir, sha);
  if (!files.length) return 0;
  const added = new Set(files.filter((f) => f.status === "A").map((f) => f.path));
  const back = files.filter((f) => f.status !== "A").map((f) => f.path);
  for (const rel of back) {
    const p = inside(root, rel);
    if (!p || !fs.existsSync(p) || !fs.lstatSync(p).isDirectory()) continue;
    const stray = fs.readdirSync(p, { recursive: true }).find((f) => !added.has(path.join(rel, String(f))) && !fs.lstatSync(path.join(p, String(f))).isDirectory());
    if (stray) throw new Error(`can't put ${rel} back: the folder there now holds ${path.join(rel, String(stray))}, which the checkpoint never had`);
  }
  for (const rel of added) {
    const p = inside(root, rel);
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
  if (back.length) {
    await scratch(root, async (env) => {
      await git(root, ["read-tree", `${sha}^{tree}`], { env });
      await git(root, ["checkout-index", "-f", "-z", "--stdin"], { env, input: back.join("\0") });
    });
  }
  await git(root, ["reset", "-q", "--pathspec-from-file=-", "--pathspec-file-nul"], { env: LITERAL, input: files.map((f) => f.path).join("\0") });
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
