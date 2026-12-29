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
const { execFile } = require("child_process");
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
    execFile(process.env.BRIDGE_GH || env.ghBin(), args, { cwd, timeout: 60000, env: env.childEnv(extra) }, (err, out, errOut) =>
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

/** One commit's patch (stat + diff), for clicking a row in the graph. */
async function show(dir, sha) {
  if (!/^[0-9a-f]{4,40}$/i.test(String(sha || ""))) throw new Error("not a commit id");
  return (await git(["show", "--stat", "--patch", "--format=commit %H%nAuthor: %an <%ae>%nDate:   %ad%n%n%w(0,4,4)%B", sha], dir)).slice(0, 400_000);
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

/** Bridge just changed these PRs (sources.prChanged): their activity is read again. */
function forget(urls = []) {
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

module.exports = { status, diff, commit, push, fetchRemote, pull, sync, graph, shapeCommit, show, openPr, activity, forget, shapeActivity };
