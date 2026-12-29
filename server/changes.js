/**
 * A session's changes: what its working folder has that the branch doesn't
 * (uncommitted) and what the branch has that the remote doesn't (unpushed),
 * with per-file diffs, and the three actions you take on them from the app:
 * commit, push, open a PR. Each action runs only on your click.
 *
 * An orchestrator's tab is Source Control for its project's checkout: the same
 * status plus the commit graph, fetch, pull and sync. Pull only fast-forwards
 * and push never forces, so none of these can drop anyone's work. With the
 * project's GitHub account (`account`), commits, remotes and gh run as it
 * (accounts.gitEnv), never as another.
 */

const fs = require("fs");
const path = require("path");
const { execFile, spawn } = require("child_process");
const { StringDecoder } = require("string_decoder");
const env = require("./env");
const accounts = require("./accounts");
const { previews } = require("./previews");

function git(args, cwd, timeout = 60000, extra = {}) {
  return new Promise((resolve, reject) =>
    execFile("git", args, { cwd, timeout, maxBuffer: 32e6, env: { ...process.env, ...extra } }, (err, out, errOut) => (err ? reject(new Error(String(errOut || err.message).trim().split("\n").slice(-2).join(" "))) : resolve(String(out)))),
  );
}

const gh = (args, cwd, extra = {}) =>
  new Promise((resolve, reject) =>
    execFile(env.ghBin(), args, { cwd, timeout: 60000, env: env.childEnv(extra) }, (err, out, errOut) =>
      err ? reject(new Error(String(errOut || err.message).trim().split("\n").slice(-2).join(" "))) : resolve(String(out).trim()),
    ),
  );

async function status(dir) {
  if (!dir || !fs.existsSync(path.join(dir, ".git"))) return { repo: false, files: [] };
  const counted = (args) => git(["rev-list", "--count", ...args], dir).then((n) => Number(n.trim()) || 0);
  const upstreamOf = git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], dir).catch(() => "");
  // At once: in a big checkout `status` alone takes over a second, and the rest waited on it.
  // NUL-separated (-z): paths with spaces, quotes or non-ASCII come back
  // verbatim instead of C-quoted, so they match what `git diff -- <path>` takes.
  const [porcelain, branch, upstream, numstat, log, ahead] = await Promise.all([
    git(["status", "--porcelain=v1", "-z", "-uall"], dir),
    git(["rev-parse", "--abbrev-ref", "HEAD"], dir).catch(() => ""),
    upstreamOf,
    git(["diff", "HEAD", "--numstat", "-z"], dir).catch(() => ""),
    git(["log", "-5", "--format=%h\t%s\t%cr"], dir).catch(() => ""),
    upstreamOf.then((u) => Promise.all([counted(u.trim() ? ["@{u}..HEAD"] : ["HEAD", "--not", "--remotes"]), u.trim() ? counted(["HEAD..@{u}"]) : 0])).catch(() => [0, 0]),
  ]);
  const counts = new Map();
  const ns = numstat.split("\0");
  for (let i = 0; i < ns.length; i++) {
    if (!ns[i]) continue;
    // Only the first two tabs separate fields: with -z a path keeps its own tabs.
    const t1 = ns[i].indexOf("\t");
    const t2 = ns[i].indexOf("\t", t1 + 1);
    const [a, d, f] = [ns[i].slice(0, t1), ns[i].slice(t1 + 1, t2), ns[i].slice(t2 + 1)];
    // A rename is "a\td\t" then the old and the new path as their own fields.
    const file = f === "" ? ns[(i += 2)] : f;
    if (file) counts.set(file, { additions: Number(a) || 0, deletions: Number(d) || 0 });
  }
  const files = [];
  const st = porcelain.split("\0");
  for (let i = 0; i < st.length && files.length < 500; i++) {
    const l = st[i];
    if (l.length < 4) continue;
    const code = l.slice(0, 2);
    const file = l.slice(3);
    if (/[RC]/.test(code)) i++; // the next field is the old path (index or worktree rename)
    const kind = code.includes("?") ? "added" : code.includes("D") ? "deleted" : code.includes("A") ? "added" : code.includes("R") ? "renamed" : "modified";
    files.push({ path: file, kind, staged: code[0] !== " " && code[0] !== "?", ...(counts.get(file) || { additions: 0, deletions: 0 }) });
  }
  const [unpushed, behind] = ahead;
  return {
    repo: true,
    dir,
    branch: branch.trim(),
    upstream: upstream.trim(),
    unpushed,
    behind,
    files,
    commits: log.trim().split("\n").filter(Boolean).map((l) => {
      const [sha, subject, when] = l.split("\t");
      return { sha, subject, when };
    }),
  };
}

/** One file's diff against HEAD; an untracked file shows as all added. */
async function diff(dir, file) {
  const rel = path.normalize(String(file || ""));
  const abs = path.resolve(dir, rel);
  if (!abs.startsWith(path.resolve(dir) + path.sep)) throw new Error("outside the working folder");
  const out = await git(["diff", "HEAD", "--", rel], dir).catch(() => "");
  if (out.trim()) return out.slice(0, 400_000);
  try {
    // A linked folder on the way must not lead out of the checkout.
    const root = fs.realpathSync(dir);
    const parent = fs.realpathSync(path.dirname(abs));
    if (parent !== root && !parent.startsWith(root + path.sep)) return "";
    const st = fs.lstatSync(abs);
    if (!st.isFile() || st.size > 4e6) return "";
    const text = fs.readFileSync(abs, "utf8").split("\n").slice(0, 2000);
    return `--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${text.length} @@\n${text.map((l) => `+${l}`).join("\n")}`;
  } catch {
    return "";
  }
}

async function commit(dir, message, account = null) {
  const msg = String(message || "").trim();
  if (!msg) throw new Error("a commit needs a message");
  const as = await accounts.gitEnv(account, dir);
  await git(["add", "-A"], dir);
  await git(["commit", "-m", msg], dir, 60000, as);
  return status(dir);
}

async function push(dir, account = null) {
  const branch = (await git(["rev-parse", "--abbrev-ref", "HEAD"], dir)).trim();
  if (!branch || branch === "HEAD") throw new Error("not on a branch");
  await git(["push", "-u", "origin", branch], dir, 120000, await accounts.gitEnv(account, dir, ["origin"]));
  lookups.clear();
  return status(dir);
}

/** The remote a plain `git fetch` reads: the branch's upstream's, else origin. */
async function upstreamRemote(dir) {
  const branch = (await git(["symbolic-ref", "--quiet", "--short", "HEAD"], dir).catch(() => "")).trim();
  return (branch && (await git(["config", "--get", `branch.${branch}.remote`], dir).catch(() => "")).trim()) || "origin";
}

/** Update the remote-tracking branches; touches no local branch or file. */
async function fetchRemote(dir, account = null) {
  await git(["fetch", "--quiet"], dir, 120000, await accounts.gitEnv(account, dir, [await upstreamRemote(dir)]));
  return status(dir);
}

/** Fast-forward to the upstream, never a merge commit or a rebase; git
 * refuses (and says why) when local changes or a diverged branch are in the way. */
async function pull(dir, account = null) {
  const upstream = (await git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], dir).catch(() => "")).trim();
  if (!upstream) throw new Error("this branch has no upstream to pull from");
  await git(["fetch", "--quiet"], dir, 120000, await accounts.gitEnv(account, dir, [await upstreamRemote(dir)]));
  await git(["merge", "--ff-only", "@{u}"], dir).catch((e) => {
    throw new Error(/Not possible to fast-forward|diverg/i.test(e.message) ? `can't fast-forward: ${upstream} and this branch have diverged` : e.message);
  });
  return status(dir);
}

/** VS Code's Sync: pull (fast-forward only), then push what's left. */
async function sync(dir, account = null) {
  let st = await status(dir);
  if (st.upstream) st = await pull(dir, account);
  if (st.unpushed > 0 || !st.upstream) st = await push(dir, account);
  return st;
}

/**
 * The commit graph: HEAD and its upstream, newest first in topological order,
 * each commit with its parents (the app draws the lanes) and ref names.
 */
async function graph(dir, limit = 80) {
  if (!dir || !fs.existsSync(path.join(dir, ".git"))) return { repo: false, commits: [] };
  const upstream = (await git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], dir).catch(() => "")).trim();
  const n = Math.max(1, Math.min(400, Number(limit) || 80));
  const out = await git(["log", "--topo-order", "--decorate=full", `-n${n}`, "--format=%H%x1f%h%x1f%P%x1f%D%x1f%s%x1f%an%x1f%ct", "HEAD", ...(upstream ? ["@{u}"] : [])], dir).catch(() => "");
  return { repo: true, upstream, commits: out.split("\n").filter(Boolean).map(shapeCommit) };
}

function shapeCommit(line) {
  const [sha, short, parents, refs, subject, author, at] = line.split("\x1f");
  const named = String(refs || "").split(", ").filter(Boolean);
  const out = [];
  // Full names (--decorate=full) tell a remote branch from a local one with a
  // slash in it. Other local branches are left off: Bridge keeps one per
  // worktree, and they'd bury the row; remote HEAD aliases too.
  for (const r of named) {
    const head = r.startsWith("HEAD -> ");
    const full = r.replace(/^HEAD -> /, "").replace(/^tag: /, "");
    if (full.startsWith("refs/tags/")) out.push({ name: full.slice(10), kind: "tag", head: false });
    else if (full.startsWith("refs/remotes/") && !full.endsWith("/HEAD")) out.push({ name: full.slice(13), kind: "remote", head: false });
    else if (head && full.startsWith("refs/heads/")) out.push({ name: full.slice(11), kind: "branch", head: true });
  }
  return {
    sha,
    short,
    parents: String(parents || "").split(" ").filter(Boolean),
    refs: out,
    head: named.some((r) => r === "HEAD" || r.startsWith("HEAD -> ")),
    subject: subject || "",
    author: author || "",
    at: Number(at) || 0,
  };
}

/* ---------------------------------------------------------- a commit */

// A commit picked in Source Control, description first: its message, author
// and files from git, and the pull request GitHub ties it to, read as the
// project's account. No patch: a file's diff is read when its row opens
// (showFile), and a commit with more than SHOW_FILES files lists only those.
const SHOW_FILES = 1000;
const SHOW_WAIT = 6000;
const PATCH_MAX = 200_000;
const KIND = { A: "added", C: "added", D: "deleted", R: "renamed" };
const lookups = new Map(); // `${host}/${repo}@${sha} as ${login or active:<login>}` -> { at, ttl, promise }

function commitId(sha) {
  const s = String(sha || "");
  if (!/^[0-9a-f]{4,64}$/i.test(s)) throw new Error("not a commit id");
  return s;
}

/** The host and owner/name of a remote URL (https, ssh or scp-style), else null. */
function remoteRepo(url) {
  const m = String(url || "").trim().match(/^(?:[a-z+]+:\/\/)?(?:[^@/\s]+@)?([^/:\s]+)(?::\d+)?[:/]([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/);
  return m && !/^\.+$/.test(m[3]) ? { host: m[1].toLowerCase(), repo: `${m[2]}/${m[3]}` } : null;
}

/** A remote URL's host, for one that isn't owner/repo on a host (a nested group, an ssh alias); "" for a path. */
function hostOf(url) {
  const s = String(url || "").trim();
  const m = s.match(/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/\s]*@)?([^/:\s]+)/i) || s.match(/^[^@/\s]+@([^/:\s]+):/);
  return m ? m[1].toLowerCase() : "";
}

/** The remote HEAD's upstream is on (else origin): whether there is one, its host, and its repo when that host is GitHub's or the account's. */
async function remoteOf(dir, account) {
  const [upstream, urls] = await Promise.all([
    git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], dir).catch(() => ""),
    git(["config", "--get-regexp", "^remote\\..*\\.url$"], dir).catch(() => ""),
  ]);
  const remotes = new Map();
  for (const l of urls.split("\n")) {
    const m = l.match(/^remote\.(.+)\.url\s+(.+)$/);
    if (m) remotes.set(m[1], m[2]);
  }
  const u = upstream.trim();
  const name = [...remotes.keys()].filter((r) => u.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0] || "origin";
  const url = remotes.get(name);
  const r = remoteRepo(url);
  if (!r) return { named: !!url, host: hostOf(url), github: null };
  return { named: true, host: r.host, github: r.host === "github.com" || r.host === String((account && account.host) || "") ? r : null };
}

/** A description for reading: no HTML comments, <details> wrappers or agent sign-offs, task boxes as ☐/☑, and bounded. */
function prose(text) {
  const t = String(text || "")
    .replace(/\r\n?/g, "\n")
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/<summary[^>]*>([\s\S]*?)<\/summary>/gi, (_, s) => `**${s.trim()}**`)
    .replace(/<\/?details[^>]*>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/^(\s*[-*+]\s+)\[([ xX])\]\s/gm, (_, lead, x) => `${lead}${x === " " ? "☐" : "☑"} `)
    .split("\n")
    .filter((l) => !/^\s*(?:🤖\s*)?Generated with \[/i.test(l) && !/^\s*(?:Co-authored-by|Signed-off-by):/i.test(l))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return t.length > 20_000 ? `${t.slice(0, 19_999)}…` : t;
}

/** A commit message for reading: lines a 72-column wrap broke are joined back into their paragraph; lists, quotes, headings, tables and code keep theirs. */
function unwrap(text) {
  const plain = (l) => !!l.trim() && !/^(?:\s{4}|\t)/.test(l) && !/^\s*(?:[-*+>#|]|\d+[.)]\s|```|~~~)/.test(l);
  const out = [];
  let fence = false;
  for (const line of String(text || "").split("\n")) {
    if (/^\s*(?:```|~~~)/.test(line)) fence = !fence;
    if (!fence && out.length && plain(line) && plain(out[out.length - 1])) out[out.length - 1] = `${out[out.length - 1].trimEnd()} ${line.trim()}`;
    else out.push(line);
  }
  return out.join("\n");
}

/** A commit's message without its subject, for reading. */
const readMessage = (body) => unwrap(prose(body));

const coAuthorsOf = (body) => [...new Set([...String(body || "").matchAll(/^\s*Co-authored-by:\s*([^<\n]+?)\s*(?:<[^>\n]*>)?\s*$/gim)].map((m) => m[1]))];

function shapePull(p) {
  const url = p.html_url || "";
  return {
    number: p.number,
    title: p.title || "",
    body: prose(p.body),
    url,
    files: url ? `${url}/files` : "",
    state: p.merged_at ? "merged" : p.state === "open" ? "open" : "closed",
    draft: !!p.draft,
    author: (p.user && p.user.login) || "",
    branch: (p.head && p.head.ref) || "",
    base: (p.base && p.base.ref) || "",
  };
}

/** The PR that brought `sha` in (its merge or squash commit first), else an open one that carries it. */
function pickPull(list, sha) {
  const rank = (p) => (p.merge_commit_sha === sha ? 0 : p.merged_at ? 1 : p.state === "open" ? 2 : 3);
  return [...list].sort((a, b) => rank(a) - rank(b))[0] || null;
}

function lookupProblem(message, { host, repo }, as, login) {
  const m = String(message || "");
  if (/IP allow list/i.test(m)) return `${repo.split("/")[0]} allows only listed IP addresses, and this Mac's isn't one.`;
  if (/ENOENT/.test(m)) return "Bridge can't find gh. Install it or add its folder to your login shell's PATH, then restart the server.";
  if (/HTTP 401|gh auth login/i.test(m)) return `gh isn't logged in as ${as}: run gh auth login.`;
  if (/HTTP 404|Not Found/i.test(m)) return `${as} can't see ${repo} on ${host}. In Settings › Projects, ${login ? "pick" : "give this project"} a GitHub account that can.`;
  if (/error connecting|no such host|i\/o timeout|network is unreachable|connection refused|TLS handshake/i.test(m)) return "Couldn't reach GitHub. Check the connection and retry.";
  const line = m.split("\n")[0].trim();
  return line.length > 200 ? `${line.slice(0, 199)}…` : line || "gh failed without saying why";
}

/**
 * The pull request GitHub ties `sha` to, read as the project's account
 * only (no account: gh's active one): { state: "pr", pr } | "none" (GitHub
 * has the commit, no PR) | "local" (GitHub doesn't have it) | "error".
 * The account is checked on every look, cached answer or not; one read per
 * commit and account at a time, kept a minute (a merged PR ten).
 */
async function pullsOf(hub, sha, account, refresh) {
  const login = (account && account.login) || "";
  if (login && (account.host || "github.com") !== hub.host) return { state: "error", error: `This project's GitHub account, ${login}, is on ${account.host || "github.com"}, and this checkout's remote is on ${hub.host}.` };
  let pinned;
  try {
    pinned = await accounts.ghEnv(account);
  } catch (e) {
    return { state: "error", error: e.message };
  }
  // With no account, gh's active account as accounts.list last saw it, pinned for the read too: the key and the
  // call name the same account, and another one active later reads again. Its token unreadable: gh's own pick, unnamed.
  let active = "";
  if (!login) {
    const seen = ((await accounts.list()).find((a) => a.active && a.host === hub.host) || {}).login || "";
    const as = seen ? await accounts.ghEnv({ login: seen, host: hub.host }).catch(() => null) : null;
    if (as) [active, pinned] = [seen, as];
  }
  const key = `${hub.host}/${hub.repo}@${sha} as ${login || `active:${active}`}`;
  const hit = lookups.get(key);
  if (!refresh && hit && (!hit.at || Date.now() - hit.at < hit.ttl)) return hit.promise;
  const as = login || active || "gh's active account";
  const promise = (async () => {
    try {
      const list = JSON.parse((await gh(["api", `repos/${hub.repo}/commits/${sha}/pulls`, "--hostname", hub.host], undefined, pinned)) || "[]");
      const p = Array.isArray(list) ? pickPull(list, sha) : null;
      return p ? { state: "pr", pr: shapePull(p) } : { state: "none" };
    } catch (e) {
      if (/No commit found for SHA|HTTP 422/i.test(e.message)) return { state: "local" };
      return { state: "error", error: lookupProblem(e.message, hub, as, login) };
    }
  })();
  const entry = { at: 0, ttl: 0, promise };
  lookups.set(key, entry);
  promise.then((r) => {
    if (lookups.get(key) !== entry) return;
    if (r.state === "error") lookups.delete(key);
    else Object.assign(entry, { at: Date.now(), ttl: r.state === "pr" && r.pr.state === "merged" ? 600_000 : 60_000 });
  });
  for (const [k, v] of lookups) if ((v.at && Date.now() - v.at >= v.ttl) || lookups.size > 300) lookups.delete(k);
  return promise;
}

/** At most `wait` for GitHub: a slower answer lands in the cache for the next look. */
function inTime(promise, wait) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(resolve, wait, { state: "error", error: "GitHub hasn't answered yet.", late: true });
    timer.unref();
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** The files a commit changed against its first parent: the first SHOW_FILES, with line counts when they're all listed. */
async function filesOf(dir, sha, parent) {
  const range = parent ? [parent, sha] : ["--root", sha];
  const names = (await git(["diff-tree", "-r", "-z", "-M", "--no-commit-id", "--name-status", ...range], dir, 20000)).split("\0");
  const files = [];
  let total = 0;
  for (let i = 0; i < names.length; ) {
    const code = names[i++];
    if (!code) continue;
    const from = /^[RC]/.test(code) ? names[i++] : "";
    const file = names[i++];
    total++;
    if (files.length < SHOW_FILES) files.push({ path: file, ...(from ? { from } : {}), kind: KIND[code[0]] || "modified" });
  }
  let additions = 0;
  let deletions = 0;
  const ns = total <= SHOW_FILES ? await git(["diff-tree", "-r", "-z", "-M", "--no-commit-id", "--numstat", ...range], dir, 8000).catch(() => null) : null;
  if (ns != null) {
    const counts = new Map();
    const parts = ns.split("\0");
    for (let i = 0; i < parts.length; i++) {
      if (!parts[i]) continue;
      const t1 = parts[i].indexOf("\t");
      const t2 = parts[i].indexOf("\t", t1 + 1);
      const [a, d, f] = [parts[i].slice(0, t1), parts[i].slice(t1 + 1, t2), parts[i].slice(t2 + 1)];
      // A rename is "a\td\t" then the old and the new path as their own fields.
      const file = f === "" ? parts[(i += 2)] : f;
      counts.set(file, a === "-" ? { binary: true } : { additions: Number(a) || 0, deletions: Number(d) || 0 });
    }
    for (const f of files) {
      Object.assign(f, counts.get(f.path) || { additions: 0, deletions: 0 });
      additions += f.additions || 0;
      deletions += f.deletions || 0;
    }
  }
  return { files, filesTotal: total, counted: ns != null, additions, deletions };
}

/**
 * One commit for Source Control: subject, message (trailers out), author,
 * its files, and on a GitHub remote the pull request it belongs to (`github`:
 * null off GitHub). `account` is the project's GitHub account; no other is tried.
 */
async function show(dir, sha, account = null, { refresh = false, wait = SHOW_WAIT } = {}) {
  const id = commitId(sha);
  const [head, remote] = await Promise.all([
    git(["log", "-1", "--no-color", "--format=%H%x00%h%x00%P%x00%aN%x00%aE%x00%at%x00%cN%x00%ct%x00%s%x00%b", `${id}^{commit}`, "--"], dir).catch(() => {
      throw new Error(`This checkout has no commit ${id}`);
    }),
    remoteOf(dir, account),
  ]);
  const [full, short, parents, author, email, at, committer, committedAt, subject, raw] = head.split("\0");
  const parentList = parents.split(" ").filter(Boolean);
  const [changed, found] = await Promise.all([filesOf(dir, full, parentList[0]), remote.github ? inTime(pullsOf(remote.github, full, account, refresh), wait) : null]);
  const github = remote.github && { host: remote.github.host, repo: remote.github.repo, url: ["pr", "none"].includes(found.state) ? `https://${remote.github.host}/${remote.github.repo}/commit/${full}` : "", ...found };
  return {
    sha: full,
    short,
    parents: parentList,
    subject,
    body: readMessage(raw),
    author,
    email,
    at: Number(at) || 0,
    committer: committer !== author ? committer : "",
    committedAt: Number(committedAt) || 0,
    coAuthors: coAuthorsOf(raw),
    ...changed,
    remote: remote.host,
    hasRemote: remote.named,
    github,
  };
}

/** git's output up to `limit` bytes, cut on a whole character: a huge patch is never buffered whole. */
function gitHead(args, cwd, limit) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, timeout: 30000 });
    const chunks = [];
    let bytes = 0;
    let err = "";
    child.stdout.on("data", (d) => {
      chunks.push(d);
      bytes += d.length;
      if (bytes > limit) child.kill();
    });
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0 && bytes <= limit) return reject(new Error(err.trim().split("\n").slice(-2).join(" ") || `git exited ${code}`));
      resolve({ text: new StringDecoder("utf8").write(Buffer.concat(chunks).subarray(0, limit)), cut: bytes > limit });
    });
  });
}

/** One file's patch in a commit, against its first parent, cut at PATCH_MAX bytes. A renamed or copied file is its two blobs diffed by name: the old name as a pathspec would also take in whatever now sits under it as a folder. */
async function showFile(dir, sha, file, from = "") {
  const id = commitId(sha);
  if (!file) throw new Error("which file?");
  const parents = (await git(["log", "-1", "--format=%P", `${id}^{commit}`, "--"], dir)).trim().split(" ").filter(Boolean);
  const plain = ["--no-color", "--no-ext-diff"];
  // A submodule's two commits live in its own repository, not this one: its rename is read by path.
  const pair = from && parents.length && !/^160000 /.test(await git(["--literal-pathspecs", "ls-tree", id, "--", file], dir).catch(() => ""));
  const paths = from && !pair ? [from, file] : [file];
  const args = pair ? ["diff", ...plain, `${parents[0]}:${from}`, `${id}:${file}`] : parents.length ? ["diff", ...plain, "-M", parents[0], id, "--", ...paths] : ["show", ...plain, "--format=", id, "--", file];
  const { text, cut } = await gitHead(["--literal-pathspecs", ...args], dir, PATCH_MAX);
  return { diff: text || (from ? `rename from ${from}\nrename to ${file}\n` : ""), cut };
}

/** `gh pr create` for the folder's branch, as `account` when the project has one; returns the PR URL. */
async function openPr(dir, { title, body, draft }, account = null) {
  // Non-interactive gh needs a title and a body; --fill supplies whichever is missing.
  const args = ["pr", "create"];
  if (!title || !body) args.push("--fill");
  if (title) args.push("--title", String(title));
  if (body) args.push("--body", String(body));
  if (draft) args.push("--draft");
  const out = await gh(args, dir, { ...(await accounts.gitEnv(account, dir, ["origin"])), ...(await accounts.ghEnv(account)) });
  const url = (out.match(/https:\/\/github\.com\/\S+\/pull\/\d+/) || [])[0];
  if (!url) throw new Error(out || "gh didn't return a PR link");
  lookups.clear();
  return url;
}

/* ------------------------------------------------------ PR activity */

// What the details panel shows about a session's PR: review state, checks,
// the conversation and inline review comments. Read-only, through `gh`, and
// cached briefly so switching chats doesn't re-ask GitHub every time.
const ACTIVITY_TTL = 45_000;
const activityCache = new Map();

const PR_JSON = "number,title,url,state,isDraft,reviewDecision,mergeable,additions,deletions,headRefName,baseRefName,comments,reviews,statusCheckRollup,updatedAt";

function checkOf(c) {
  // CheckRun: status + conclusion; StatusContext: state.
  const raw = String(c.conclusion || c.state || c.status || "").toUpperCase();
  const pending = c.__typename === "CheckRun" ? c.status !== "COMPLETED" : ["PENDING", "EXPECTED"].includes(raw);
  const state = pending ? "pending" : ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(raw) ? "pass" : "fail";
  return { name: c.name || c.context || "check", workflow: c.workflowName || "", state, url: c.detailsUrl || c.targetUrl || "" };
}

// The head commit's deployments and statuses, for preview links.
const HEAD_QUERY = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) {
  commits(last: 1) { nodes { commit { status { contexts { context state targetUrl } }
    deployments(last: 6) { nodes { environment state latestStatus { state environmentUrl } } } } } } } } }`;

function shapeActivity(pr, inline, head = null) {
  const login = (a) => (a && (a.login || a.name)) || "";
  const checks = (pr.statusCheckRollup || []).map(checkOf);
  const reviews = (pr.reviews || [])
    .filter((r) => r.state !== "PENDING")
    .map((r) => ({ author: login(r.author), state: r.state, body: String(r.body || "").trim(), at: r.submittedAt || "" }));
  // Latest verdict per reviewer, for the header row; comments-only reviews
  // with a body still show up in the conversation.
  const verdicts = new Map();
  for (const r of reviews) if (r.state !== "COMMENTED" || !verdicts.has(r.author)) verdicts.set(r.author, r.state);
  const conversation = [
    ...(pr.comments || []).map((c) => ({ kind: "comment", author: login(c.author), body: String(c.body || "").trim(), at: c.createdAt || "", url: c.url || "" })),
    ...reviews.filter((r) => r.body).map((r) => ({ kind: "review", state: r.state, author: r.author, body: r.body, at: r.at, url: "" })),
    ...inline.map((c) => ({ kind: "inline", author: login(c.user), body: String(c.body || "").trim(), at: c.created_at || "", url: c.html_url || "", path: c.path || "", line: c.line || c.original_line || 0 })),
  ].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return {
    url: pr.url,
    number: pr.number,
    title: pr.title,
    state: pr.state,
    draft: !!pr.isDraft,
    review: pr.reviewDecision || "",
    mergeable: pr.mergeable || "",
    additions: pr.additions || 0,
    deletions: pr.deletions || 0,
    branch: pr.headRefName || "",
    base: pr.baseRefName || "",
    updatedAt: pr.updatedAt || "",
    checks,
    checkCounts: { pass: checks.filter((c) => c.state === "pass").length, fail: checks.filter((c) => c.state === "fail").length, pending: checks.filter((c) => c.state === "pending").length },
    reviewers: [...verdicts].map(([author, state]) => ({ author, state })),
    previews: previews({
      deployments: (head && head.deployments && head.deployments.nodes) || [],
      statuses: (head && head.status && head.status.contexts) || [],
      comments: pr.comments || [],
    }),
    conversation: conversation.slice(-40),
  };
}

const PR_KEY = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)/;

/** Bridge just changed these PRs (sources.prChanged): their activity, and what GitHub said about any commit, is read again. */
function forget(urls = []) {
  lookups.clear();
  for (const u of urls) {
    const m = String(u || "").match(PR_KEY);
    if (m) activityCache.delete(m[0]);
  }
}

const UNSEEN = /Could not resolve to a (Repository|PullRequest)|HTTP 404/i;

function ghProblem(message, [, owner, repo, number], as) {
  const m = String(message || "");
  if (/IP allow list/i.test(m)) return `${owner} allows only listed IP addresses, and this Mac's isn't one. Put a gh wrapper that goes through an allowed network first on your login shell's PATH, then restart the server.`;
  if (UNSEEN.test(m) && Array.isArray(as)) return `None of gh's accounts (${as.join(", ")}) can see #${number} in ${owner}/${repo}, or it doesn't exist. Log in to one that can with gh auth login.`;
  if (UNSEEN.test(m)) return `${as} can't see #${number} in ${owner}/${repo}, or it doesn't exist. In Settings › Projects, give this chat's project a GitHub account that can.`;
  if (/ENOENT/.test(m)) return "Bridge can't find gh. Install it or add its folder to your login shell's PATH, then restart the server.";
  if (/gh auth login|HTTP 401/i.test(m)) return `gh isn't logged in as ${as}: run gh auth login.`;
  const line = m.split("\n")[0].trim();
  return line.length > 200 ? `${line.slice(0, 199)}…` : line || "gh failed without saying why";
}

/**
 * A PR's review state, checks and comments, by URL, read as `account` (the
 * chat's project's) and no other, even when gh can't sign in as it; with
 * none, as gh's accounts in turn, its active one first, as the GitHub page
 * reads them all: the first that can see it.
 */
async function activity(prUrl, { refresh = false, account = null } = {}) {
  const m = String(prUrl || "").match(PR_KEY);
  if (!m || /^\.+$/.test(m[2])) throw new Error(prUrl ? "That isn't a GitHub pull request link" : "This chat links no pull request");
  const login = (account && account.login) || "";
  const host = (account && account.host) || "github.com";
  const others = async () => (await accounts.list()).filter((a) => a.host === host).sort((a, b) => b.active - a.active).map((a) => a.login);
  if (env.demo) {
    try {
      return { pr: require("./demo").prActivity(prUrl) };
    } catch (e) {
      throw new Error(ghProblem(e.message, m, login || (await others())[0] || "gh's active account"));
    }
  }
  const pinned = login ? await accounts.ghEnv(account) : null;
  const key = m[0];
  const hit = activityCache.get(key);
  if (!refresh && hit && hit.as === login && Date.now() - hit.at < ACTIVITY_TTL) return hit.data;
  const logins = login ? [login] : await others();
  const tries = logins.length ? logins : [""];
  let view = null;
  let extra = {};
  let failure = null; // [error, the account it came as]
  for (const l of tries) {
    const token = !pinned && l ? await accounts.tokenFor(l, host) : "";
    extra = pinned || (token ? { GH_TOKEN: token, GH_HOST: host } : {});
    try {
      view = await gh(["pr", "view", key, "--json", PR_JSON], undefined, extra);
      break;
    } catch (e) {
      // Only "can't see it" is worth asking the next account: an IP allow list or a missing gh refuses them all.
      if (!UNSEEN.test(e.message)) {
        failure = [e, l];
        break;
      }
      failure = failure || [e, l];
    }
  }
  if (view == null) {
    const [e, l] = failure;
    throw new Error(ghProblem(e.message, m, UNSEEN.test(e.message) && tries.length > 1 ? tries : l || "gh's active account"));
  }
  const [inline, head] = await Promise.all([
    gh(["api", `repos/${m[1]}/${m[2]}/pulls/${m[3]}/comments?per_page=100`], undefined, extra).then((o) => JSON.parse(o || "[]")).catch(() => []),
    gh(["api", "graphql", "-f", `query=${HEAD_QUERY}`, "-f", `owner=${m[1]}`, "-f", `name=${m[2]}`, "-F", `number=${m[3]}`], undefined, extra)
      .then((o) => {
        const n = JSON.parse(o).data.repository.pullRequest.commits.nodes[0];
        return n ? n.commit : null;
      })
      .catch(() => null),
  ]);
  const data = { pr: shapeActivity(JSON.parse(view), Array.isArray(inline) ? inline : [], head) };
  for (const [k, v] of activityCache) if (Date.now() - v.at >= ACTIVITY_TTL) activityCache.delete(k);
  activityCache.set(key, { at: Date.now(), as: login, data });
  return data;
}

module.exports = { status, diff, commit, push, fetchRemote, pull, sync, graph, shapeCommit, show, showFile, shapePull, readMessage, openPr, activity, forget, shapeActivity };
