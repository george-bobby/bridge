/**
 * Read-only feeds for the workspace views: your pull requests (through `gh`,
 * already signed in on this machine, as all of its accounts or one), Linear issues,
 * incident.io, Granola notes and Datadog (each on its own key from .env),
 * Vercel, Modal and AWS (each on its CLI's own login, logins.js), the dev
 * servers listening on this Mac, and Bridge's own changelog. Nothing here
 * writes anywhere but `stopServer`, which stops a listed dev server for the app.
 *
 * Each feed is cached (a minute by default) and fetched at most once at a
 * time, so a page that polls, plus a second window, still costs one request
 * per minute.
 */

const { execFile } = require("child_process");
const path = require("path");
const env = require("./env");
const accounts = require("./accounts");
const logins = require("./logins");
const aws = require("./aws");
const { previews } = require("./previews");

const ROOT = path.join(__dirname, "..");

const TTL = 60_000;
const cache = new Map();
/** Answers a newer read overtook: they still answer their callers, but status.js never takes them. */
const overtaken = new WeakSet();

function cached(key, load, { refresh = false, ttl = TTL } = {}) {
  const c = cache.get(key) || {};
  if (!refresh && c.data && Date.now() - c.at < ttl) return Promise.resolve(c.data);
  // A refresh never takes the answer to a read that started before it asked.
  if (c.inflight && (!refresh || c.fresh)) return c.inflight;
  // Only the newest read is kept: one that a refresh or `drop` overtook answers its callers and is forgotten.
  const current = () => (cache.get(key) || {}).inflight === inflight;
  const inflight = load()
    .then((data) => {
      if (current()) cache.set(key, { at: Date.now(), data });
      else if (data && typeof data === "object") overtaken.add(data);
      return data;
    })
    .catch((e) => {
      if (current()) cache.set(key, { at: c.at, data: c.data });
      // A stale answer beats an error page; say it's stale.
      if (c.data) return { ...c.data, stale: String(e.message || e) };
      throw e;
    });
  cache.set(key, { at: c.at, data: c.data, inflight, fresh: refresh });
  return inflight;
}

/** Forgets the feeds whose keys start with any of `prefixes`: the next read asks the source. */
function drop(...prefixes) {
  for (const k of cache.keys()) if (prefixes.some((p) => k.startsWith(p))) cache.delete(k);
}

/**
 * A feed on a CLI's login (logins.js). A login that ended answers
 * { signedIn: false } and, until the CLI's login files change, ⌘R or ten
 * minutes pass, answers that again without running the CLI: so does a login
 * whose known expiry (Modal's) has passed. A feed only partly signed out (an
 * AWS profile, a Vercel team that needs SSO: `partial`) keeps its cache's
 * time, but is read again as soon as the login files change.
 */
const signedOut = new Map();
function onLogin(cli, key, load, { refresh = false, ttl = TTL } = {}) {
  const stamp = logins.stamp(cli);
  const out = signedOut.get(cli);
  if (out && !out.partial && !refresh && out.stamp === stamp && Date.now() - out.at < 600_000) return Promise.resolve(out.data);
  const last = (cache.get(key) || {}).data;
  if (!out && !refresh && last && last.expiresAt && last.expiresAt < Date.now()) {
    const data = logins.answer(cli, { signedOut: true, message: "The login expired" });
    signedOut.set(cli, { stamp, at: Date.now(), data });
    return Promise.resolve(data);
  }
  const fresh = () => load().catch((e) => logins.answer(cli, e) || Promise.reject(e));
  const again = out && (!out.partial || out.stamp !== stamp);
  return cached(key, fresh, { refresh: refresh || !!again, ttl }).then((data) => {
    if (data.configured && (data.signedIn === false || data.partial)) signedOut.set(cli, { stamp, at: Date.now(), data, partial: data.signedIn !== false });
    else signedOut.delete(cli);
    return data;
  });
}

const harness = () => require("./store").readConfig().harness || {};

/* ----------------------------------------------------------------- GitHub */

const PR_FIELDS = `number title url isDraft state createdAt updatedAt mergedAt closedAt reviewDecision mergeable
  additions deletions headRefName headRefOid totalCommentsCount repository { nameWithOwner } author { login avatarUrl }
  reviews(last: 10) { nodes { author { login } submittedAt state } }
  comments(last: 5) { nodes { author { login } body } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 1) {
    checkRunCountsByState { state count } statusContextCountsByState { state count } } }
    status { contexts { context state targetUrl } }
    deployments(last: 6) { nodes { environment state latestStatus { state environmentUrl } } } } } }`;

// Check runs and commit statuses by outcome, for "✓ 6 · ⊙ 1" next to a PR.
const CHECK_BUCKET = {
  SUCCESS: "pass", NEUTRAL: "pass", COMPLETED: "pass",
  FAILURE: "fail", ERROR: "fail", TIMED_OUT: "fail", STARTUP_FAILURE: "fail", CANCELLED: "fail", ACTION_REQUIRED: "fail",
  PENDING: "pending", EXPECTED: "pending", QUEUED: "pending", IN_PROGRESS: "pending", WAITING: "pending",
  SKIPPED: "skipped", STALE: "skipped",
};
function checkCounts(rollup) {
  const out = { pass: 0, fail: 0, pending: 0, skipped: 0 };
  const ctx = rollup && rollup.contexts;
  if (!ctx) return out;
  for (const r of [].concat(ctx.checkRunCountsByState || [], ctx.statusContextCountsByState || [])) {
    const b = CHECK_BUCKET[r.state];
    if (b) out[b] += r.count || 0;
  }
  return out;
}

// Search's page is at most 100; `totals` says how many each search found.
const PR_QUERY = `query($mine: String!, $review: String!, $merged: String!) {
  viewer { login }
  mine: search(query: $mine, type: ISSUE, first: 50) { issueCount nodes { ... on PullRequest { ${PR_FIELDS} } } }
  review: search(query: $review, type: ISSUE, first: 30) { issueCount nodes { ... on PullRequest { ${PR_FIELDS} } } }
  merged: search(query: $merged, type: ISSUE, first: 100) { issueCount nodes { ... on PullRequest { ${PR_FIELDS} } } }
}`;

/** `gh` (BRIDGE_GH in tests) as one account (GH_TOKEN; never switching gh's active one), or the active one. */
function gh(args, input, token = "") {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.env.BRIDGE_GH || env.ghBin(),
      args,
      { maxBuffer: 20e6, timeout: 30_000, env: env.childEnv(token ? { GH_TOKEN: token, GH_HOST: "github.com" } : {}) },
      (err, stdout, stderr) => (err ? reject(new Error(String(stderr || err.message).trim().split("\n")[0])) : resolve(stdout)),
    );
    if (input) child.stdin.end(input);
  });
}

const ISSUE_KEY = /\b([A-Z][A-Z0-9]{1,9}-\d+)\b/;
/** A branch names its issue first in its last part (Linear's `<you>/<key>-<slug>`): `fix-header-2` names none. */
const branchKey = (ref) => (/^([A-Z][A-Z0-9]{1,9}-\d+)\b/.exec(String(ref || "").split("/").pop().toUpperCase()) || [])[1] || "";

function shapePr(n) {
  const head = n.commits && n.commits.nodes && n.commits.nodes[0];
  const rollup = head && head.commit.statusCheckRollup;
  const checks = (rollup && rollup.state) || "";
  const key = (String(n.title).match(ISSUE_KEY) || [])[1] || branchKey(n.headRefName);
  return {
    number: n.number,
    title: n.title,
    url: n.url,
    repo: n.repository ? n.repository.nameWithOwner : "",
    author: n.author ? n.author.login : "",
    avatar: n.author ? n.author.avatarUrl : "",
    draft: !!n.isDraft,
    state: n.state, // OPEN | MERGED | CLOSED
    review: n.reviewDecision || "", // APPROVED | CHANGES_REQUESTED | REVIEW_REQUIRED | ""
    checks, // SUCCESS | FAILURE | ERROR | PENDING | EXPECTED | ""
    checkCounts: checkCounts(rollup), // { pass, fail, pending, skipped }
    mergeable: n.mergeable || "",
    branch: n.headRefName || "",
    head: n.headRefOid || "",
    // The newest review by someone other than its author (a worker's replies to its threads are the author's own).
    lastReview: require("./wake").lastReview(n),
    additions: n.additions || 0,
    deletions: n.deletions || 0,
    comments: n.totalCommentsCount || 0,
    createdAt: n.createdAt,
    updatedAt: n.updatedAt,
    mergedAt: n.mergedAt || null,
    issueKey: key,
    previews: previews({
      deployments: (head && head.commit.deployments && head.commit.deployments.nodes) || [],
      statuses: (head && head.commit.status && head.commit.status.contexts) || [],
      comments: (n.comments && n.comments.nodes) || [],
    }),
  };
}

/**
 * One account's searches (`token`; "" is gh's active account): its open PRs,
 * reviews asked of it and PRs merged in the last 14 days, each in search
 * order (updated, newest first), and how many each search found.
 */
async function searchPulls(token) {
  const since = new Date(Date.now() - 14 * 86400_000).toISOString().slice(0, 10);
  const body = JSON.stringify({
    query: PR_QUERY,
    variables: {
      mine: "is:pr is:open author:@me archived:false sort:updated-desc",
      review: "is:pr is:open review-requested:@me archived:false sort:updated-desc",
      merged: `is:pr author:@me is:merged merged:>=${since} sort:updated-desc`,
    },
  });
  const out = JSON.parse(await gh(["api", "graphql", "--input", "-"], body, token));
  if (out.errors && !out.data) throw new Error(out.errors[0].message);
  const list = (k) => ((out.data[k] && out.data[k].nodes) || []).filter((n) => n && n.url).map(shapePr);
  const total = (k) => (out.data[k] && out.data[k].issueCount) || 0;
  return { login: out.data.viewer.login, mine: list("mine"), review: list("review"), merged: list("merged"), totals: { mine: total("mine"), review: total("review"), merged: total("merged") } };
}

/* A chat's PR, looked up by URL when the searches don't list it. */

const PR_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/i;
/** A PR URL as the app and auto-archive match it: no query, fragment, trailing slash or case. */
const normPr = (u) => String(u || "").split(/[?#]/)[0].replace(/\/+$/, "").toLowerCase();
const LINKED_BATCH = 40;
const RECHECK = 600_000;
// Settled PRs by URL: merged ones never change; closed ones are looked at again after RECHECK.
const settled = new Map();
// URLs no account could read, left alone for RECHECK.
const unseen = new Map();

/**
 * Bridge just changed these PRs on GitHub (opened one, pushed to it, merged
 * it): the pulls feeds and the PRs' activity are read again, and the app is
 * told to read the feed now rather than at its next poll.
 */
function prChanged(urls = []) {
  if (!urls.length) return;
  drop("pulls:", "search:");
  for (const u of urls) {
    settled.delete(normPr(u));
    unseen.delete(normPr(u));
  }
  require("./changes").forget(urls);
  require("./bus").broadcast("feed", { name: "pulls" });
}

/** The PR URLs of the chats in the sidebar (not archived). */
function chatPrUrls() {
  const out = new Map();
  for (const s of require("./store").listRunSummaries()) {
    if (s.archived || s.kind === "orchestrator") continue;
    for (const u of s.prUrls || []) {
      const m = PR_URL.exec(String(u));
      if (m) out.set(normPr(m[0]), m[0]);
    }
  }
  return out;
}

/** One query for up to LINKED_BATCH URLs: `resource(url:)` resolves each, null when the account can't see it. */
const linkedQuery = (n) =>
  `query(${Array.from({ length: n }, (_, i) => `$u${i}: URI!`).join(", ")}) {\n${Array.from({ length: n }, (_, i) => `p${i}: resource(url: $u${i}) { ... on PullRequest { ${PR_FIELDS} } }`).join("\n")}\n}`;

/** { got: PRs by normalized URL, failed: URLs whose request failed (not answered "can't see it") }. */
async function resolvePrs(urls, token) {
  const got = new Map();
  const failed = new Set();
  for (let i = 0; i < urls.length; i += LINKED_BATCH) {
    const chunk = urls.slice(i, i + LINKED_BATCH);
    const body = JSON.stringify({ query: linkedQuery(chunk.length), variables: Object.fromEntries(chunk.map((u, j) => [`u${j}`, u])) });
    let data;
    try {
      data = JSON.parse(await gh(["api", "graphql", "--input", "-"], body, token)).data || {};
    } catch {
      // Offline or rate-limited: the next refresh asks again.
      for (const u of chunk) failed.add(normPr(u));
      continue;
    }
    chunk.forEach((u, j) => {
      const n = data[`p${j}`];
      if (n && n.url) got.set(normPr(u), shapePr(n));
    });
  }
  return { got, failed };
}

/** gh's github.com logins, each once (gh can list one twice). */
async function githubLogins() {
  return [...new Set((await accounts.list()).filter((a) => a.host === "github.com").map((a) => a.login))];
}

/** Tokens of gh's github.com accounts other than `skip`, for PRs the feed's accounts can't see. */
async function otherTokens(skip) {
  const out = [];
  for (const login of await githubLogins()) {
    if (skip.includes(login)) continue;
    const t = await accounts.tokenFor(login);
    if (t) out.push(t);
  }
  return out;
}

/** The PRs Bridge's chats link to that `feed`'s searches miss, asked as `tokens` (the feed's accounts), then gh's other accounts.
 *  `refresh` (⇧⌘R) asks again about the closed and unreadable ones too; a merged PR never changes. */
async function addLinked(feed, tokens, refresh = false) {
  const listed = new Set([...feed.mine, ...feed.review, ...feed.merged].map((p) => normPr(p.url)));
  const now = Date.now();
  const recent = (at) => !refresh && now - at < RECHECK;
  const found = [];
  let ask = [];
  const chats = chatPrUrls();
  // Only what a chat still links to is kept.
  for (const m of [settled, unseen]) for (const k of m.keys()) if (!chats.has(k)) m.delete(k);
  for (const [k, url] of chats) {
    if (listed.has(k)) continue;
    const hit = settled.get(k);
    if (hit && (hit.pr.state === "MERGED" || recent(hit.at))) found.push(hit.pr);
    else if (!recent(unseen.get(k) || 0)) ask.push(url);
  }
  const failed = new Set();
  const askAs = async (list) => {
    for (const token of list) {
      if (!ask.length) return;
      const r = await resolvePrs(ask, token);
      for (const [k, pr] of r.got) {
        found.push(pr);
        if (pr.state !== "OPEN") settled.set(k, { at: now, pr });
      }
      for (const k of r.failed) failed.add(k);
      ask = ask.filter((u) => !r.got.has(normPr(u)));
    }
  };
  await askAs(tokens);
  if (ask.length) await askAs(await otherTokens(feed.accounts));
  // Left alone a while only when every account answered and none could see it.
  for (const u of ask) if (!failed.has(normPr(u))) unseen.set(normPr(u), now);
  for (const pr of found) (pr.state === "OPEN" ? feed.mine : pr.state === "MERGED" ? feed.merged : feed.closed).push(pr);
  if (found.length) {
    feed.mine.sort(newest("updatedAt"));
    feed.merged.sort(newest("mergedAt"));
  }
}

// `?account=*`: every account gh is logged in to, which is also the default.
const ALL = "*";

/**
 * The pulls feed, as every github.com account gh is logged in to (`account`
 * "*", and the default) or one of them (`account`, else Settings' pick,
 * harness `githubAccount`; an account gh isn't logged in to is a 400, a pick
 * gone from gh reads them all). Never switches gh's active account.
 */
async function pullsFor({ refresh = false, account = "" } = {}) {
  const github = await githubLogins();
  let login = String(account || "").trim();
  if (login && login !== ALL && !github.includes(login)) throw Object.assign(new Error(`gh isn't logged in to ${login} on github.com (gh auth login)`), { status: 400 });
  if (!login) {
    const pick = String((require("./store").readConfig().harness || {}).githubAccount || "");
    login = github.includes(pick) ? pick : ALL;
  }
  // gh lists no account (signed out, or too old for `auth status --json`): whatever its active one is.
  const reads = login !== ALL ? [login] : github.length ? github : [""];
  return cached(`pulls:${login}`, () => loadPulls(reads, { all: login === ALL, refresh }), { refresh });
}

/**
 * Accounts' searches as one feed: a PR is listed once however many accounts
 * list it (Mine before Review), each list sorted as a search sorts it,
 * `totals` summed less the duplicates seen.
 */
function mergeFeeds(feeds) {
  const out = { mine: [], review: [], merged: [], closed: [], totals: { mine: 0, review: 0, merged: 0 } };
  const seen = new Set();
  for (const k of ["mine", "review", "merged"]) {
    for (const f of feeds) {
      out.totals[k] += f.totals[k];
      for (const p of f[k]) {
        const u = normPr(p.url);
        if (seen.has(u)) {
          out.totals[k]--;
          continue;
        }
        seen.add(u);
        out[k].push(p);
      }
    }
    out[k].sort(newest(k === "merged" ? "mergedAt" : "updatedAt"));
  }
  return out;
}

const newest = (key) => (a, b) => (Date.parse(b[key] || b.updatedAt) || 0) - (Date.parse(a[key] || a.updatedAt) || 0);

/**
 * `reads`' searches in parallel, each cached per account, merged, then the
 * PRs Bridge's chats link to that the searches miss (another account's, or
 * past a search's page), each in the list its state puts it in: open in
 * `mine`, merged in `merged`, closed in `closed`. The sidebar's column and
 * auto-archive read a chat's PR from here.
 *
 * `login` is the account read ("" for all of them), `accounts` the logins
 * whose PRs are in it, `failed` [{login, error}] the accounts that couldn't
 * be read just now (their last answer stays in, when there is one); when
 * none could, the feed is `stale` with the first error, or fails.
 */
async function loadPulls(reads, { all, refresh }) {
  const got = await Promise.allSettled(
    reads.map((l) =>
      cached(`search:${l}`, async () => {
        const token = l ? await accounts.tokenFor(l) : "";
        if (l && !token) throw new Error(`gh has no token for ${l} (gh auth login)`);
        return searchPulls(token);
      }, { refresh }),
    ),
  );
  const feeds = [];
  const failed = [];
  got.forEach((r, i) => {
    if (r.status === "fulfilled") feeds.push(r.value);
    const error = r.status === "rejected" ? String(r.reason.message || r.reason) : r.value.stale;
    if (error) failed.push({ login: reads[i] || (r.value && r.value.login) || "", error });
  });
  if (!feeds.length) throw got[0].reason;
  const feed = { login: all ? "" : feeds[0].login, accounts: feeds.map((f) => f.login), ...mergeFeeds(feeds), failed, at: Date.now() };
  if (failed.length === reads.length) feed.stale = failed[0].error;
  const tokens = await Promise.all(reads.filter((l, i) => got[i].status === "fulfilled").map((l) => (l ? accounts.tokenFor(l) : "")));
  await addLinked(feed, tokens, refresh);
  return feed;
}

/* ----------------------------------------------------------------- Linear */

const LINEAR_QUERY = `{
  viewer {
    name
    organization { urlKey }
    assignedIssues(first: 100, orderBy: updatedAt, filter: { state: { type: { nin: ["canceled", "duplicate"] } }, updatedAt: { gt: "-P30D" } }) {
      nodes {
        identifier title url priority priorityLabel branchName updatedAt createdAt description
        state { name type color position }
        team { key name }
        project { name }
        cycle { number }
        labels { nodes { name color } }
        attachments(first: 20) { nodes { url sourceType } }
        assignee { name avatarUrl }
        parent { identifier title url state { name type color } }
        children(first: 50) {
          nodes {
            identifier title url priority priorityLabel
            state { name type color }
            assignee { name avatarUrl isMe }
          }
        }
      }
    }
  }
}`;

/** The Slack thread an issue came from: a Slack attachment, else a permalink in its description. */
function slackLink(n) {
  const re = /https:\/\/[\w.-]*slack\.com\/archives\/[A-Z0-9]+\/p\d+(?:\?[^\s)\]>"]*)?/;
  const att = ((n.attachments && n.attachments.nodes) || []).find((a) => /slack/i.test(a.sourceType || "") || re.test(a.url || ""));
  if (att && att.url) return att.url;
  const m = String(n.description || "").match(re);
  return m ? m[0] : "";
}

/** The GitHub PRs linked on an issue (Linear's GitHub integration attaches each one). */
function prAttachments(n) {
  const urls = ((n.attachments && n.attachments.nodes) || []).map((a) => (PR_URL.exec(a.url || "") || [])[0]).filter(Boolean);
  return [...new Set(urls)];
}

async function loadLinear() {
  if (!env.linearApiKey) return { configured: false, issues: [], at: Date.now() };
  const res = await fetch("https://api.linear.app/graphql", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: env.linearApiKey },
    body: JSON.stringify({ query: LINEAR_QUERY }),
    signal: AbortSignal.timeout(20_000),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok || !out.data) throw new Error((out.errors && out.errors[0] && out.errors[0].message) || `Linear answered ${res.status}`);
  const v = out.data.viewer;
  const issues = v.assignedIssues.nodes.map((n) => ({
    key: n.identifier,
    title: n.title,
    url: n.url,
    priority: n.priority,
    priorityLabel: n.priorityLabel,
    branch: n.branchName || "",
    state: n.state ? n.state.name : "",
    stateType: n.state ? n.state.type : "", // triage | backlog | unstarted | started | completed
    stateColor: n.state ? n.state.color : "",
    statePos: n.state ? n.state.position : 0,
    team: n.team ? n.team.key : "",
    project: n.project ? n.project.name : "",
    cycle: n.cycle ? n.cycle.number : null,
    labels: (n.labels ? n.labels.nodes : []).map((l) => ({ name: l.name, color: l.color })),
    description: String(n.description || "").slice(0, 4000),
    slackUrl: slackLink(n),
    prs: prAttachments(n),
    assignee: n.assignee ? n.assignee.name : "",
    assigneeAvatar: n.assignee ? n.assignee.avatarUrl || "" : "",
    parent: n.parent
      ? { key: n.parent.identifier, title: n.parent.title, url: n.parent.url, state: n.parent.state ? n.parent.state.name : "", stateType: n.parent.state ? n.parent.state.type : "", stateColor: n.parent.state ? n.parent.state.color : "" }
      : null,
    children: (n.children ? n.children.nodes : []).map((c) => ({
      key: c.identifier,
      title: c.title,
      url: c.url,
      priority: c.priority,
      priorityLabel: c.priorityLabel,
      state: c.state ? c.state.name : "",
      stateType: c.state ? c.state.type : "",
      stateColor: c.state ? c.state.color : "",
      assignee: c.assignee ? c.assignee.name : "",
      assigneeAvatar: c.assignee ? c.assignee.avatarUrl || "" : "",
      mine: !!(c.assignee && c.assignee.isMe),
    })),
    updatedAt: n.updatedAt,
    createdAt: n.createdAt,
  }));
  return { configured: true, viewer: v.name, org: v.organization ? v.organization.urlKey : "", issues, at: Date.now() };
}

/** One issue by its key ("ENG-123"), for a worker started from its link; null without a key. */
async function linearIssue(key) {
  if (!env.linearApiKey || !/^[A-Z][A-Z0-9]*-\d+$/.test(key)) return null;
  const res = await fetch("https://api.linear.app/graphql", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: env.linearApiKey },
    body: JSON.stringify({ query: "query($id: String!) { issue(id: $id) { identifier title url description branchName } }", variables: { id: key } }),
    signal: AbortSignal.timeout(10_000),
  });
  const out = await res.json().catch(() => ({}));
  const n = out.data && out.data.issue;
  if (!n) throw new Error((out.errors && out.errors[0] && out.errors[0].message) || `Linear answered ${res.status}`);
  return { key: n.identifier, title: n.title, url: n.url, description: String(n.description || "").slice(0, 4000), branch: n.branchName || "" };
}

/* ------------------------------------------------------------ dev servers */

function lsof(args) {
  return new Promise((resolve) => {
    execFile("lsof", args, { timeout: 10_000, maxBuffer: 8e6 }, (_err, stdout) => resolve(String(stdout || "")));
  });
}

// Runtimes a dev server runs under; claude, editors and chat apps listen too.
const DEV_SERVER = /^(node|bun|deno|python[\d.]*|Python|ruby|java|uvicorn|gunicorn|next-server.*|vite|php|rails|beam\.smp|dotnet|air|hugo)$/i;

/** Bridge's own processes run in its checkout; the worktrees folder inside it is anyone's. */
const bridgeOwn = (cwd) => (cwd === ROOT || cwd.startsWith(ROOT + path.sep)) && !cwd.startsWith(require("./projects").WORKTREES + path.sep);

/** Every TCP port your processes listen on, with the folder each process runs
 *  in, so the app can tie a dev server to the worktree it was started from. */
async function loadPorts() {
  const listen = await lsof(["-a", "-iTCP", "-sTCP:LISTEN", "-P", "-n", "-F", "pcn", "-u", String(process.getuid())]);
  const byPid = new Map();
  let pid = 0;
  let cmd = "";
  for (const line of listen.split("\n")) {
    if (line[0] === "p") pid = Number(line.slice(1));
    else if (line[0] === "c") cmd = line.slice(1);
    else if (line[0] === "n" && pid && pid !== process.pid) {
      const port = Number(line.slice(line.lastIndexOf(":") + 1));
      if (!port) continue;
      const e = byPid.get(pid) || { pid, command: cmd, ports: new Set() };
      e.ports.add(port);
      byPid.set(pid, e);
    }
  }
  if (!byPid.size) return { servers: [], at: Date.now() };
  const cwds = await lsof(["-a", "-d", "cwd", "-p", [...byPid.keys()].join(","), "-F", "pn"]);
  pid = 0;
  for (const line of cwds.split("\n")) {
    if (line[0] === "p") pid = Number(line.slice(1));
    else if (line[0] === "n" && byPid.has(pid)) byPid.get(pid).cwd = line.slice(1);
  }
  const servers = [...byPid.values()]
    .filter((e) => DEV_SERVER.test(e.command) && e.cwd && e.cwd.startsWith(require("os").homedir() + "/") && !bridgeOwn(e.cwd))
    .map((e) => ({ pid: e.pid, command: e.command, cwd: e.cwd, ports: [...e.ports].sort((a, b) => a - b) }));
  return { servers, at: Date.now() };
}

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
};

/** Stop one dev server from the app: only a pid in `listed` (the fresh
 *  listing), never Bridge itself. SIGTERM, then SIGKILL if it outlives `graceMs`. */
async function stopListed(pid, listed, graceMs = 4000) {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || pid === process.ppid) return { ok: false, status: 403, error: "That process isn't a dev server Bridge can stop." };
  if (!listed.some((s) => s.pid === pid)) return { ok: false, status: 404, error: "No dev server with that pid is listening in your folders." };
  try { process.kill(pid, "SIGTERM"); } catch (e) { if (e.code !== "ESRCH") return { ok: false, status: 500, error: String(e.message || e) }; }
  const end = Date.now() + graceMs;
  while (alive(pid) && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
  if (!alive(pid)) return { ok: true, signal: "SIGTERM" };
  try { process.kill(pid, "SIGKILL"); } catch {}
  return { ok: true, signal: "SIGKILL" };
}

async function stopServer(pid) {
  const out = await stopListed(pid, (await loadPorts()).servers);
  cache.delete("ports");
  return out;
}


/* ---------------------------------- Vercel, incident.io, Granola, Datadog */

// Each is read-only. incident.io, Granola and Datadog are on their own key
// from .env (never passed to sessions) and answer { configured: false }
// without one so the app can say what's missing; Vercel is on the vercel
// CLI's own login (logins.js).

async function getJson(url, headers, what, body) {
  const init = body === undefined ? {} : { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } };
  const res = await fetch(url, { ...init, headers: { Accept: "application/json", ...init.headers, ...headers }, signal: AbortSignal.timeout(20_000) });
  const out = await res.json().catch(() => ({}));
  const errs = Array.isArray(out.errors) ? out.errors.map((e) => (typeof e === "string" ? e : e.detail || e.title)).filter(Boolean).join("; ") : "";
  if (!res.ok) throw new Error((out.error && (out.error.message || (typeof out.error === "string" && out.error))) || out.message || errs || `${what} answered ${res.status}`);
  return out;
}

// READY | ERROR | BUILDING | INITIALIZING | QUEUED | CANCELED → a word the app styles.
const VERCEL_STATE = { READY: "ready", ERROR: "failed", BUILDING: "building", INITIALIZING: "building", QUEUED: "queued", CANCELED: "canceled" };

function shapeDeployment(d, team) {
  const m = d.meta || {};
  return {
    id: d.uid || d.id,
    project: d.name || "",
    url: d.url ? `https://${d.url}` : "",
    inspect: d.inspectorUrl || "",
    state: VERCEL_STATE[String(d.state || d.readyState || "").toUpperCase()] || "queued",
    target: d.target || "preview", // production | preview
    branch: m.githubCommitRef || m.gitlabCommitRef || m.branch || "",
    message: String(m.githubCommitMessage || m.gitlabCommitMessage || "").split("\n")[0],
    pr: m.githubPrId ? Number(m.githubPrId) : null,
    repo: m.githubCommitOrg && m.githubCommitRepo ? `${m.githubCommitOrg}/${m.githubCommitRepo}` : "",
    creator: (d.creator && (d.creator.username || d.creator.email)) || "",
    team: team ? team.slug : "",
    createdAt: d.created || d.createdAt || 0,
  };
}

const VERCEL_TEAMS = 8;
const ssoLogin = (team) => {
  const l = logins.login("vercel", ["project", "ls", "--scope", team.slug]);
  return { ssoLogin: l.login, ssoCommand: l.loginCommand };
};
const vercelHidden = () => (Array.isArray(harness().vercelHidden) ? harness().vercelHidden : []);

/**
 * Recent deployments of the teams you watch (Settings turns teams off,
 * harness `vercelHidden`; all by default, up to 8), through the vercel CLI's
 * own login (`vercel api`). A team that enforces SAML SSO the login hasn't
 * signed in to is `needsSso`, with the command that runs the CLI's own SSO
 * sign-in for it (it asks for the team, the CLI opens the SSO page); the
 * other teams keep reading. Any other team it can't read is in `blocked`
 * with the CLI's words, instead of looking empty.
 */
async function loadVercel(hidden) {
  // With no login file the CLI starts a device login of its own: in the background, that's a browser tab out of nowhere.
  if (!logins.hasLogin("vercel")) throw Object.assign(new Error("No existing credentials found"), { signedOut: true, never: true });
  const vc = (p, q = {}) => logins.json("vercel", ["api", p, "--raw", "--non-interactive", ...Object.entries(q).flatMap(([k, v]) => ["-q", `${k}=${v}`])], { timeout: 30_000 });
  const user = (await vc("/v2/user")).user || {};
  const teams = ((await vc("/v2/teams", { limit: 50 })).teams || []).map((t) => ({ id: t.id, slug: t.slug, name: t.name || t.slug }));
  // An account on Vercel's team model keeps its own projects in a team of its own; an older one has an account scope.
  const scopes = [...(user.version === "northstar" ? [] : [{ id: "personal", slug: user.username || "personal", name: user.username || "Personal", account: true }]), ...teams];
  const off = new Set(hidden);
  const watched = scopes.filter((s) => !off.has(s.id)).slice(0, VERCEL_TEAMS);
  const blocked = [];
  const lists = await Promise.all(
    watched.map((s) =>
      vc("/v6/deployments", { limit: 40, ...(s.account ? {} : { teamId: s.id }) })
        .then((o) => (o.deployments || []).map((d) => shapeDeployment(d, s)))
        .catch((e) => {
          const msg = String(e.message || e);
          // CI keeps the CLI from opening the browser itself: "SAML re-authentication is required for <team> scope, but … non-interactive".
          blocked.push({ team: s.slug, sso: !s.account && /saml|re-?authenticat/i.test(msg), reason: msg });
          return [];
        }),
    ),
  );
  const seen = new Set();
  const deployments = lists.flat().filter((d) => d.id && !seen.has(d.id) && seen.add(d.id)).sort((a, b) => b.createdAt - a.createdAt).slice(0, 80);
  const sso = (s) => blocked.some((b) => b.team === s.slug && b.sso);
  return logins.signedIn("vercel", {
    user: user.username || user.email || "",
    teams: scopes.map((s) => ({
      id: s.id,
      slug: s.slug,
      name: s.name,
      watched: watched.includes(s),
      blocked: blocked.some((b) => b.team === s.slug && !b.sso),
      needsSso: sso(s),
      // A read of the team in a terminal: the CLI sees it needs SAML and runs its own SSO sign-in for it.
      ...(sso(s) ? ssoLogin(s) : {}),
    })),
    blocked: blocked.filter((b) => !b.sso),
    partial: watched.some(sso),
    deployments,
    at: Date.now(),
  });
}

/** Recent incidents in your incident.io workspace, live ones first. */
async function loadIncidents() {
  if (!env.incidentApiKey) return { configured: false, incidents: [], at: Date.now() };
  const out = await getJson("https://api.incident.io/v2/incidents?page_size=40", { Authorization: `Bearer ${env.incidentApiKey}` }, "incident.io");
  const incidents = (out.incidents || []).map((i) => ({
    id: i.id,
    ref: i.reference || "",
    name: i.name || "",
    summary: String(i.summary || "").slice(0, 600),
    status: (i.incident_status && i.incident_status.name) || "",
    category: (i.incident_status && i.incident_status.category) || "", // triage | live | learning | closed | declined | merged | canceled | paused
    severity: (i.severity && i.severity.name) || "",
    severityRank: (i.severity && i.severity.rank) || 0,
    lead: ((i.incident_role_assignments || []).find((r) => r.role && r.role.role_type === "lead" && r.assignee) || { assignee: {} }).assignee.name || "",
    url: i.permalink || "",
    slack: i.slack_channel_id && i.slack_team_id ? `https://app.slack.com/client/${i.slack_team_id}/${i.slack_channel_id}` : "",
    createdAt: i.created_at || "",
    updatedAt: i.updated_at || "",
  }));
  return { configured: true, incidents, at: Date.now() };
}

const GRANOLA = "https://public-api.granola.ai/v1";
const granolaAuth = () => ({ Authorization: `Bearer ${env.granolaApiKey}` });

/**
 * Who you are to Granola: git's user.email, read once. The API has no "me"
 * endpoint and no visibility flag; a note's owner is the one signal that a
 * note is yours (Granola notes are private until shared), so `mine` is owner === you.
 */
let email = "";
function myEmail() {
  if (email) return email;
  try {
    email = require("child_process").execFileSync("git", ["config", "--global", "user.email"], { encoding: "utf8", timeout: 5000 }).trim().toLowerCase();
  } catch {}
  return email;
}

/** Your recent Granola notes (the list has no summary or link: see granolaNote). */
async function loadGranola() {
  if (!env.granolaApiKey) return { configured: false, notes: [], at: Date.now() };
  const me = myEmail();
  const notes = [];
  let cursor = "";
  for (let page = 0; page < 3; page++) {
    const out = await getJson(`${GRANOLA}/notes?page_size=30${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, granolaAuth(), "Granola");
    for (const n of out.notes || []) {
      if (n.deleted_at) continue;
      const email = String((n.owner && n.owner.email) || "").toLowerCase();
      notes.push({ id: n.id, title: n.title || "Untitled", owner: (n.owner && (n.owner.name || n.owner.email)) || "", mine: !!me && email === me, createdAt: n.created_at || "", updatedAt: n.updated_at || "" });
    }
    if (!out.hasMore || !out.cursor) break;
    cursor = out.cursor;
  }
  return { configured: true, me, notes, at: Date.now() };
}

/** One note's summary, attendees and link to open it in Granola. */
async function granolaNote(id, { refresh = false } = {}) {
  if (env.demo) return require("./demo").granolaNote(id);
  if (!env.granolaApiKey) throw new Error("GRANOLA_API_KEY isn't set");
  if (!/^[A-Za-z0-9_-]+$/.test(String(id))) throw new Error("bad note id");
  for (const [k, v] of cache) if (k.startsWith("granola:") && !v.inflight && !(v.data && Date.now() - v.at < TTL)) cache.delete(k);
  return cached(`granola:${id}`, async () => {
    const n = await getJson(`${GRANOLA}/notes/${id}`, granolaAuth(), "Granola");
    return {
      id: n.id,
      title: n.title || "Untitled",
      url: n.web_url || "",
      attendees: (n.attendees || []).map((a) => a.name || a.email).filter(Boolean),
      event: (n.calendar_event && n.calendar_event.event_title) || "",
      summary: String(n.summary_markdown || n.summary_text || "").slice(0, 20000),
      createdAt: n.created_at || "",
    };
  }, { refresh });
}

/** "us5.datadoghq.com" (or "app.datadoghq.eu", a URL…) → its API and web hosts. */
function datadogHosts(raw) {
  const site = String(raw || "datadoghq.com").trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^(app|api)\./, "") || "datadoghq.com";
  // The two-label sites serve the app on app.<site>; regional ones on the site itself.
  return { api: `https://api.${site}`, app: site.split(".").length === 2 ? `https://app.${site}` : `https://${site}` };
}

// Monitor search answers "Alert" | "Warn" | "No Data" | "OK" | …
const DD_STATUS = { alert: "alert", warn: "warn", "no data": "nodata", ok: "ok" };

/** Monitors that are alerting, warning or without data, and the last day's
 *  open Error Tracking issues. Read-only; each half reports its own error. */
async function loadDatadog() {
  if (!env.datadogApiKey || !env.datadogAppKey) return { configured: false, monitors: [], issues: [], at: Date.now() };
  const { api, app } = datadogHosts(env.datadogSite);
  const auth = { "DD-API-KEY": env.datadogApiKey, "DD-APPLICATION-KEY": env.datadogAppKey };
  const errors = {};
  const query = encodeURIComponent('status:(alert OR warn OR "no data")');
  const monitors = await getJson(`${api}/api/v1/monitor/search?query=${query}&per_page=100&sort=status,asc`, auth, "Datadog")
    .then((o) =>
      (o.monitors || []).map((m) => ({
        id: m.id,
        name: m.name || "",
        status: DD_STATUS[String(m.status || "").toLowerCase()] || "nodata",
        type: m.type || "",
        priority: m.priority || 0,
        muted: !!m.muted_until_ts || String(m.status || "").toLowerCase() === "muted",
        tags: (m.tags || []).slice(0, 6),
        triggeredAt: (m.last_triggered_ts || 0) * 1000,
        url: `${app}/monitors/${m.id}`,
      })),
    )
    .catch((e) => ((errors.monitors = String(e.message || e)), []));
  const to = Date.now();
  const issues = await getJson(`${api}/api/v2/error-tracking/issues/search?include=issue`, auth, "Datadog Error Tracking", {
    data: { type: "search_request", attributes: { query: "*", from: to - 86_400_000, to, persona: "ALL", order_by: "TOTAL_COUNT" } },
  })
    .then((o) => {
      const byId = new Map((o.included || []).filter((x) => x.type === "issue").map((x) => [x.id, x.attributes || {}]));
      return (o.data || [])
        .map((r) => {
          const id = (r.relationships && r.relationships.issue && r.relationships.issue.data && r.relationships.issue.data.id) || r.id;
          const a = byId.get(id) || {};
          return {
            id,
            type: a.error_type || "",
            message: String(a.error_message || "").split("\n")[0].slice(0, 300),
            service: a.service || "",
            where: [a.file_path, a.function_name].filter(Boolean).join(" · "),
            state: String(a.state || "").toLowerCase(),
            count: (r.attributes && r.attributes.total_count) || 0,
            firstSeen: a.first_seen || 0,
            lastSeen: a.last_seen || 0,
            url: `${app}/error-tracking?issueId=${encodeURIComponent(id)}`,
          };
        })
        .filter((i) => !["resolved", "ignored", "excluded"].includes(i.state))
        .slice(0, 40);
    })
    .catch((e) => ((errors.issues = String(e.message || e)), []));
  if (errors.monitors && errors.issues) throw new Error(errors.monitors);
  return { configured: true, site: app.replace(/^https:\/\//, ""), monitors, issues, errors, at: Date.now() };
}

/* ------------------------------------------------------------------ Modal */

// Modal has no public REST API (its clients speak gRPC), so the feed runs the
// official `modal` CLI with --json, on its own login (its active profile in
// ~/.modal.toml; logins.js).

const modalUrl = (id) => `https://modal.com/id/${id}`; // Modal's own redirect for any object id

async function modal(args, { json = true, timeout = 60_000 } = {}) {
  if (!json) return logins.run("modal", args, { timeout });
  return logins.json("modal", [...args, "--json"], { timeout });
}

const modalTime = (s) => (s ? Date.parse(String(s).replace(" ", "T")) || 0 : 0);
const money = (x) => {
  const n = Number(x);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
};
const BASE_RESOURCES = new Set(["CPU", "Memory", "Network Egress"]);

/**
 * Apps per environment (with running containers and today's cost), live
 * containers, this month's bill and today's GPU spend by type. Read-only;
 * billing needs a workspace manager, so it reports its own error.
 */
async function loadModal() {
  const errors = {};
  // Modal's tokens don't renew, so these two can run together. `token info`
  // says who and, when the workspace sets one, the expiry (in UTC: logins.js sets TZ).
  const [who, envs] = await Promise.all([modal(["token", "info"], { json: false }), modal(["environment", "list"])]);
  const field = (k) => ((who.match(new RegExp(`^${k}:\\s*(\\S+)`, "m")) || [])[1] || "");
  const expires = (who.match(/^Expires at:\s*(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)/m) || []).slice(1);
  const environments = (Array.isArray(envs) ? envs : []).map((e) => e.name).filter(Boolean).slice(0, 10);
  const billing = (args, what) => modal(["billing", ...args]).catch((e) => ((errors[what] = String(e.message || e)), null));
  const [perEnv, month, today] = await Promise.all([
    Promise.all(
      // No environments listed: the profile's default one.
      (environments.length ? environments : [""]).map((name) => {
        const e = name ? ["-e", name] : [];
        return Promise.all([
          modal(["app", "list", ...e]),
          modal(["container", "list", ...e]).catch((err) => ((errors.containers = String(err.message || err)), [])),
        ]).then(([apps, containers]) => ({ name: name || "default", apps, containers }));
      }),
    ),
    billing(["summary", "--for", "this month"], "billing"),
    billing(["report", "--for", "today", "--show-resources"], "today"),
  ]);

  // Today's cost per app, split by resource; GPU types are any resource that
  // isn't CPU, memory or egress.
  const costs = new Map();
  const gpus = new Map();
  for (const r of Array.isArray(today) ? today : []) {
    const c = costs.get(r.object_id) || { total: 0, resources: {} };
    const n = Number(r.cost) || 0;
    c.total += n;
    c.resources[r.resource] = (c.resources[r.resource] || 0) + n;
    costs.set(r.object_id, c);
    if (r.resource && !BASE_RESOURCES.has(r.resource)) gpus.set(r.resource, (gpus.get(r.resource) || 0) + n);
  }

  const apps = [];
  const containers = [];
  for (const e of perEnv) {
    for (const a of e.apps || []) {
      const c = costs.get(a.app_id);
      apps.push({
        id: a.app_id,
        name: a.description || a.app_id,
        env: e.name,
        state: a.state || "",
        tasks: Number(a.tasks) || 0,
        createdAt: modalTime(a.created_at),
        stoppedAt: modalTime(a.stopped_at),
        costToday: c ? money(c.total) : null,
        gpus: c ? Object.keys(c.resources).filter((k) => !BASE_RESOURCES.has(k)) : [],
        url: modalUrl(a.app_id),
      });
    }
    for (const c of e.containers || []) {
      containers.push({ id: c.container_id, appId: c.app_id, app: c.app_name || "", env: e.name, startedAt: modalTime(c.start_time), url: modalUrl(c.container_id) });
    }
  }
  apps.sort((a, b) => b.tasks - a.tasks || (b.costToday || 0) - (a.costToday || 0) || b.createdAt - a.createdAt);
  containers.sort((a, b) => b.startedAt - a.startedAt);
  const workspace = field("Workspace");
  const adj = (month && month.adjustments) || {};
  return logins.signedIn("modal", {
    workspace,
    user: field("User"),
    expiresAt: expires.length ? Date.parse(`${expires[0]}T${expires[1]}Z`) || 0 : 0,
    environments,
    apps,
    containers,
    spend: month
      ? {
          metered: money(month.metered_cost),
          billed: money(month.billed_cost),
          credits: money(-(Number(adj.credits) || 0)),
          plan: money(adj.plan_cost),
          breakdown: Object.fromEntries(Object.entries(month.metered_cost_breakdown || {}).map(([k, v]) => [k, money(v)])),
          today: today ? money([...costs.values()].reduce((s, c) => s + c.total, 0)) : null,
        }
      : null,
    gpus: [...gpus].map(([type, cost]) => ({ type, cost: money(cost) })).sort((a, b) => b.cost - a.cost),
    errors,
    dashboard: workspace ? `https://modal.com/apps/${workspace}` : "https://modal.com/apps",
    usage: workspace ? `https://modal.com/settings/${workspace}/usage` : "https://modal.com/settings",
    at: Date.now(),
  });
}

/** One app: who deployed it and when, its functions (web URL, schedule, GPU)
 *  with the last hour's calls and failures, and its recent deploys. */
async function modalApp(id, envName, { refresh = false } = {}) {
  if (env.demo) return require("./demo").modalApp(id);
  if (!/^ap-[A-Za-z0-9]+$/.test(String(id))) throw new Error("bad app id");
  const e = /^[A-Za-z0-9_.-]{1,64}$/.test(String(envName || "")) ? ["-e", envName] : [];
  for (const [k, v] of cache) if (k.startsWith("modal:") && !v.inflight && !(v.data && Date.now() - v.at < TTL)) cache.delete(k);
  return cached(`modal:${id}`, async () => {
    const [info, history] = await Promise.all([modal(["app", "info", id, ...e]), modal(["app", "history", id, ...e]).catch(() => [])]);
    const fns = Object.entries(info.functions || {}).slice(0, 16);
    const functions = await Promise.all(
      fns.map(async ([name, f]) => {
        const [fi, st] = await Promise.all([modal(["function", "info", f.id]).catch(() => null), modal(["function", "stats", f.id]).catch(() => null)]);
        const sum = f.summary || {};
        const sch = sum.schedule || (fi && fi.schedule) || null;
        const cron = sch && sch.cron ? sch.cron.cron_string : "";
        const period = sch && sch.period ? Object.entries(sch.period).map(([k, v]) => `every ${v} ${k}`).join(" ") : "";
        return {
          name,
          id: f.id,
          web: !!sum.web_function || !!(fi && fi.web_info),
          webUrl: (fi && fi.web_info && fi.web_info.web_url) || "",
          schedule: cron || period,
          gpus: ((fi && fi.gpus) || []).map((g) => (typeof g === "string" ? g : [g.count > 1 ? `${g.count}×` : "", g.type || g.gpu_type || ""].join(""))).filter(Boolean),
          stats: st
            ? {
                ok: st.input_success_count || 0,
                failed: st.input_failure_count || 0,
                timedOut: st.input_timeout_count || 0,
                running: st.input_running_at_end_count || 0,
                containerErrors: st.container_error_count || 0,
              }
            : null,
          url: modalUrl(f.id),
        };
      }),
    );
    const l = info.lifecycle || {};
    return {
      id,
      name: info.description || id,
      state: l.state || "",
      version: l.version || 0,
      createdBy: l.created_by || "",
      deployedAt: modalTime(l.deployed_at),
      deployedBy: l.deployed_by || "",
      stoppedAt: modalTime(l.stopped_at),
      stoppedBy: l.stopped_by || "",
      functions,
      history: (Array.isArray(history) ? history : []).slice(0, 8).map((h) => ({ version: h.version || "", at: modalTime(h.time_deployed), by: h.deployed_by || "", commit: h.commit || "" })),
      url: modalUrl(id),
    };
  }, { refresh });
}

/* -------------------------------------------------------------- changelog */

const CHANGELOG_TTL = 600_000;

/** owner/name of a GitHub remote (https or ssh), else "". */
function repoSlug(remote) {
  const m = String(remote || "").trim().match(/github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : "";
}

/** A PR description for reading: no leading Summary heading, no Test plan
 *  section (and nothing after it), no agent sign-offs or co-author trailers. */
function readableBody(text) {
  const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
  const plan = lines.findIndex((l) => /^\s{0,3}#{1,6}\s.*\btest plan\b/i.test(l));
  return lines
    .slice(0, plan < 0 ? lines.length : plan)
    .filter((l) => !/^\s*(?:🤖\s*)?Generated with \[/i.test(l) && !/^\s*Co-Authored-By:/i.test(l))
    .join("\n")
    .trim()
    .replace(/^#{1,6}\s*Summary\s*(?:\n+|$)/i, "")
    .replace(/(?:\n\s*(?:-{3,}|\*{3,}|_{3,})\s*)+$/, "")
    .trim();
}

/** `run(token)` as gh's active account, else as each of its other github.com accounts: the first that answers. */
async function asAnyAccount(run) {
  try {
    return await run("");
  } catch (e) {
    for (const a of await accounts.list()) {
      if (a.host !== "github.com" || a.active) continue;
      const token = await accounts.tokenFor(a.login);
      if (!token) continue;
      try {
        return await run(token);
      } catch {}
    }
    throw e;
  }
}

/**
 * Bridge's merged PRs, newest first (Settings › Docs › Changelog), from its
 * checkout's origin. The repo can be private to one of gh's accounts.
 */
async function loadChangelog(root) {
  const remote = await require("./tasks").git(["remote", "get-url", "origin"], root, 5000).catch(() => "");
  const repo = repoSlug(remote);
  if (!repo) throw new Error("Bridge's checkout has no GitHub origin");
  const args = ["pr", "list", "--repo", repo, "--state", "merged", "--limit", "200", "--json", "number,title,body,mergedAt,url"];
  const list = await asAnyAccount(async (token) => JSON.parse(await gh(args, "", token)));
  const prs = list
    .map((p) => ({ number: p.number, title: p.title, url: p.url, mergedAt: Math.floor(Date.parse(p.mergedAt) / 1000) || 0, body: readableBody(p.body) }))
    .sort((a, b) => b.mergedAt - a.mergedAt || b.number - a.number);
  return { repo, prs };
}

const changelog = ({ refresh = false, root = ROOT } = {}) => cached(`changelog:${root}`, () => loadChangelog(root), { refresh, ttl: CHANGELOG_TTL });

const demo = env.demo ? require("./demo") : null;
// Every pulls and Linear read is handed to status.js as it lands: a chat's status and PRs follow it.
const seen = (name, p) => require("./status").seen(name, p, (data) => !overtaken.has(data));

/** The demo's feed, as the real one reads it: both its accounts, or one, plus the other's PRs the demo's chats link to. */
async function demoPulls({ account = "" } = {}) {
  const listed = (await accounts.list()).map((a) => a.login);
  if (account && account !== ALL && !listed.includes(account)) throw Object.assign(new Error(`gh isn't logged in to ${account} on github.com (gh auth login)`), { status: 400 });
  const pick = account || String((require("./store").readConfig().harness || {}).githubAccount || "");
  const reads = listed.includes(pick) ? [pick] : listed;
  const feed = { login: listed.includes(pick) ? pick : "", accounts: reads, ...mergeFeeds(reads.map(demo.pulls)), failed: [], at: Date.now() };
  const chats = chatPrUrls();
  for (const l of listed.filter((x) => !reads.includes(x))) {
    for (const p of [...demo.pulls(l).mine, ...demo.pulls(l).merged]) if (chats.has(normPr(p.url))) (p.state === "OPEN" ? feed.mine : feed.merged).push(p);
  }
  return feed;
}

module.exports = demo
  ? { pulls: (o) => seen("pulls", demoPulls(o)), changelog: async () => demo.changelog(), linear: async () => seen("linear", Promise.resolve(demo.linear())), linearIssue: async (key) => demo.linear().issues.find((i) => i.key === key) || null, ports: async () => demo.ports(), vercel: async () => demo.vercel(), incidents: async () => demo.incidents(), granola: async () => demo.granola(), datadog: async () => demo.datadog(), modal: async () => demo.modal(), aws: async () => demo.aws(), granolaNote, modalApp, stopServer: async (pid) => demo.stopServer(pid), stopListed, prChanged }
  : {
  prChanged,
  // Two lsof runs a load: a few seconds' reuse covers a page and the Details panel asking together.
  ports: (o) => cached("ports", loadPorts, { ttl: 5000, ...o }),
  stopServer,
  stopListed,
  pulls: (o) => seen("pulls", pullsFor(o)),
  changelog,
  linear: (o) => seen("linear", cached("linear", loadLinear, o)),
  linearIssue,
  vercel: (o) => {
    const hidden = vercelHidden();
    return onLogin("vercel", `vercel:${hidden.join(",")}`, () => loadVercel(hidden), o);
  },
  incidents: (o) => cached("incidents", loadIncidents, o),
  granola: (o) => cached("granola", loadGranola, o),
  datadog: (o) => cached("datadog", loadDatadog, o),
  // Each load is ~8 CLI processes and a billing report: every 3 minutes is plenty.
  modal: (o) => onLogin("modal", "modal", loadModal, { ttl: 180_000, ...o }),
  // About ten aws processes per profile and region (Python starts): every 5 minutes.
  aws: (o) => {
    const list = (k) => (Array.isArray(harness()[k]) ? harness()[k] : []);
    const pick = { hidden: list("awsHidden"), regions: list("awsRegions") };
    return onLogin("aws", `aws:${pick.hidden.join(",")}:${pick.regions.join(",")}`, () => aws.load(pick), { ttl: 300_000, ...o });
  },
  granolaNote,
  modalApp,
    };
