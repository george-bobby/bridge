/**
 * Where a chat stands, decided in this one place: In Progress, Needs you, In
 * Review or Done (Linear's words, but Needs you, which is Bridge's own), the
 * Linear issue it's about and every PR it links. Every run summary the server
 * sends carries them (store.js `cachedSummary`), and everything that shows or
 * acts on a chat's status reads them there: the app, `bridge sessions`, the
 * browser Inbox, auto-archive. Pinned isn't a status: it's `run.pinned`.
 *
 * Its inputs are the summary, the live jobs (live.js registers them) and the
 * last pulls and Linear feeds the server read (sources.js hands each one
 * here). It never fetches anything itself.
 */

const STATUSES = ["needs", "progress", "review", "done"];
const LABELS = { needs: "Needs you", progress: "In Progress", review: "In Review", done: "Done" };
/** A report or outcome that waits on you. */
const NEEDS = new Set(["needs-input", "blocked", "worker-gone", "usage-limit", "idle-without-report", "agent-error"]);
/** Nothing left for it to do: reported, answered, stopped, cleaned up, or brought in from elsewhere. */
const SETTLED = new Set(["ready-for-review", "pushed-follow-up", "idle", "stopped", "cleaned", "imported", "forked"]);
/** Settled because its work ended, not because it was brought in (imported, forked) and never worked on. */
const ENDED = new Set(["ready-for-review", "pushed-follow-up", "idle", "stopped", "cleaned"]);

const norm = (u) => String(u || "").split(/[?#]/)[0].replace(/\/+$/, "").toLowerCase();

let jobs = { isRunning: () => false, isAwaiting: () => false };
/** live.js hands over who's running and who's asking. */
const use = (j) => (jobs = j);

// The pulls feed's PRs by URL, latest state first seen; yours (Mine and
// Merged) by the issue key they name; Linear's issues by key.
let prs = new Map();
let yours = new Map();
let issues = new Map();

/**
 * The Linear issue a chat is about: a link you set (or removed) by hand is the
 * only one that counts; else its own link, its branch's last part (Linear's
 * `<you>/<key>-<slug>`), its title or its first message. "" in a project off
 * Linear.
 */
function issueKey(s) {
  if (offLinear(s)) return "";
  const links = s.links || {};
  const t = s.task || {};
  const last = String(t.branch || "").split("/").pop().toUpperCase();
  const named = (/^[A-Z][A-Z0-9]{1,9}-\d+\b/.exec(last) || [""])[0];
  const title = (s.kind === "task" && t.title) || s.title || s.who || "";
  const hay = typeof links.linear === "string" ? links.linear : [s.linearUrl || "", named, title, s.text || ""].join(" ");
  const url = /\/issue\/([A-Za-z][A-Za-z0-9]{1,9}-\d+)/.exec(hay);
  if (url) return url[1].toUpperCase();
  return (/\b[A-Z][A-Z0-9]{1,9}-\d+\b/.exec(hay) || [""])[0];
}

function offLinear(s) {
  const p = require("./projects").get(s.project);
  return !!(p && p.linear === "none");
}

/** Linear's workflow state as a status: "review" in a started state's name is In Review. */
function fromLinear(issue) {
  if (["completed", "canceled", "duplicate"].includes(issue.stateType)) return "done";
  if (issue.stateType === "started" && /review/i.test(issue.state || "")) return "review";
  return "progress";
}

/** Its own PRs, then yours that name its issue, then the issue's other attachments, less the ones you removed. */
function prList(own, key, issue, links) {
  const hidden = new Set(((links && links.hidden) || []).map(norm));
  const out = [];
  const seen = new Set();
  for (const u of [...own, ...(key ? yours.get(key) || [] : []), ...((issue && issue.prs) || [])]) {
    const k = norm(u);
    if (!k || hidden.has(k) || seen.has(k)) continue;
    seen.add(k);
    out.push(u);
  }
  return out;
}

/**
 * Every ask it has open is a report question relay holds for its orchestrator
 * (harness `held`, the Inbox's `relaying`): it waits on relay, not on you.
 */
function withRelay(s) {
  if (!require("./relay").covers(s.task, require("./projects").get(s.project))) return false;
  const open = require("./tasks").openDecisions().filter((d) => d.taskId === s.runId);
  return open.length > 0 && open.every((d) => d.heldBy);
}

/** What Automatic gives: the first rule that holds. `from` names Linear when it decided. */
function automatic(s, issue, pendingOwnPr = false) {
  const st = (s.task && s.task.status) || "";
  const pr = s.prUrl ? prs.get(norm(s.prUrl)) : null;
  const unfinished = pendingOwnPr || (s.kind === "task" && unfinishedPlan(s.plan));
  if (s.awaiting || jobs.isAwaiting(s.runId) || s.setup === "failed") return { status: "needs", from: "" };
  // Retrying: Bridge runs its failed turn again once the agent answers.
  if (s.live || jobs.isRunning(s.runId) || st === "working" || st === "retrying" || s.setup === "pending") return { status: "progress", from: "" };
  // Landed: a report that asked you something is out of date once the work is in.
  if (!unfinished && (issue ? fromLinear(issue) === "done" : pr && pr.state !== "OPEN")) return { status: "done", from: issue ? "linear" : "" };
  const relaying = NEEDS.has(st) && withRelay(s);
  if (NEEDS.has(st) && !relaying) return { status: "needs", from: "" };
  // The displayed PR can belong to another worker on the same Linear issue.
  if (unfinished) return { status: pendingOwnPr && pr?.state === "OPEN" ? "review" : "progress", from: "" };
  if (issue) return { status: fromLinear(issue), from: "linear" };
  // A draft is still being worked on, as Linear's GitHub automation reads one.
  if (pr) return { status: pr.draft ? "progress" : "review", from: "" };
  // Its questions are relay's: the work goes on once the orchestrator answers.
  if (relaying) return { status: "progress", from: "" };
  // A PR no account can read, or nothing left for it to do.
  if (s.prUrl || SETTLED.has(st) || s.action === "acted" || s.action === "error" || !s.worked || !s.messages) return { status: "done", from: "" };
  return { status: "needs", from: "" };
}

/**
 * The summary as everything reads it: `issueKey`, every PR (`prUrls`, the
 * first as `prUrl`), `status` with where it came from (`statusFrom`: manual,
 * linear or ""), what Automatic would give (`statusAuto`) and Linear's own
 * name for the issue's state (`linearState`). `own` is the chat's own PRs
 * (store.js `prLinks`). An archived chat is Done; a status you picked holds
 * until you hand it back.
 */
function apply(s, own) {
  const key = s.issueKey;
  const issue = key ? issues.get(key) || null : null;
  s.prUrls = prList(own, key, issue, s.links);
  // Only a worker's own links gate completion, not unrelated Linear attachments.
  // A cold or partial GitHub feed isn't evidence that a PR landed.
  const worker = s.kind === "task";
  const pending = worker ? own.filter((url) => s.prUrls.includes(url) && !["MERGED", "CLOSED"].includes(prs.get(norm(url))?.state)) : [];
  const active = pending.find((url) => prs.get(norm(url))?.state === "OPEN") || pending[0];
  if (active && active !== s.prUrls[0]) s.prUrls = [active, ...s.prUrls.filter((url) => url !== active)];
  s.prUrl = s.prUrls[0] || "";
  const auto = automatic(s, issue, !!active);
  const pick = !s.archived && STATUSES.includes(s.pick) ? s.pick : "";
  s.status = s.archived ? "done" : pick || auto.status;
  s.statusFrom = s.archived ? "" : pick ? "manual" : auto.from;
  s.statusAuto = auto.status;
  s.linearState = issue ? issue.state || "" : "";
  Object.assign(s, finished(s, own, issue, pending));
  return s;
}

/**
 * Whether a Done chat genuinely finished, and when (`doneAt`, ms): you marked
 * it Done, its Linear issue is done, every PR of its own merged (one closed
 * unmerged waits for you to mark it Done), or one with no PR: a worker
 * whose task ended (a report, a stop, a cleanup), any other chat that answered.
 * Never one running, asking, with plan steps left, or with an own PR that's
 * open or that no feed has read; never an orchestrator, nor one only imported,
 * forked or never started. `doneAt` is the latest of its last activity, your
 * pick and its PRs' merges. Settings' Hide Done chats and auto-archive
 * read these (harness.autoArchive).
 */
function finished(s, own, issue, pending) {
  const no = { finished: false, doneAt: 0 };
  if (s.status !== "done" || s.kind === "orchestrator" || s.live || s.awaiting || jobs.isRunning(s.runId) || jobs.isAwaiting(s.runId)) return no;
  if (pending.length || (s.kind === "task" && unfinishedPlan(s.plan))) return no;
  const st = (s.task && s.task.status) || "";
  const landed = own.map((u) => prs.get(norm(u))).filter(Boolean);
  const merged = landed.length > 0 && landed.every((p) => p.state === "MERGED");
  const how = s.statusFrom === "manual" ? "manual"
    : s.statusFrom === "linear" && issue && fromLinear(issue) === "done" ? "linear"
    : merged ? "pr"
    : landed.length ? ""
    : s.task ? (ENDED.has(st) ? "ended" : "")
    : s.worked && s.messages && s.action === "acted" ? "ended" : "";
  if (!how) return no;
  const at = [(s.updatedAt || 0) * 1000, how === "manual" ? s.pickedAt || 0 : 0, ...landed.map((p) => Date.parse(p.mergedAt || "") || 0)];
  return { finished: true, doneAt: Math.max(...at) };
}

/** A task list (server/plan.js) with an item still to do. */
function unfinishedPlan(items) {
  return Array.isArray(items) && items.some((item) => item.status === "pending" || item.status === "in_progress");
}

/** A PR's state as the last pulls feed read it: OPEN, MERGED, CLOSED, or "" when no feed has it. */
const prState = (u) => (prs.get(norm(u)) || {}).state || "";

/** Every chat's status and PRs, to tell whether a feed moved any. */
const stamp = () => JSON.stringify(require("./store").listRunSummaries().map((s) => [s.runId, s.status, s.statusFrom, s.statusAuto, s.linearState, s.prUrls]));

/**
 * A pulls or Linear feed the server just read. A read of every account
 * replaces what's known of PRs; one account's adds to it. When that moves
 * any chat's status or PRs, the app hears the runs again.
 */
function feed(name, data) {
  if (!data) return;
  const before = stamp();
  if (name === "pulls") {
    // Within one read the first list a PR is in wins (Mine, Review, Merged, Closed), as the app reads it.
    const fresh = new Map();
    const named = new Map();
    for (const list of ["mine", "review", "merged", "closed"]) {
      for (const p of data[list] || []) {
        if (!p || !p.url || fresh.has(norm(p.url))) continue;
        fresh.set(norm(p.url), p);
        if ((list === "mine" || list === "merged") && p.issueKey) named.set(p.issueKey, [...(named.get(p.issueKey) || []), p.url]);
      }
    }
    const all = !data.login;
    prs = all ? fresh : new Map([...prs, ...fresh]);
    if (all) yours = named;
    else for (const [k, urls] of named) yours.set(k, [...new Set([...(yours.get(k) || []), ...urls])]);
  } else if (name === "linear") {
    issues = new Map((data.issues || []).map((i) => [i.key, i]));
  }
  if (stamp() !== before) require("./bus").runsChanged();
}

/** A pulls or Linear read, handed here as it lands (`fresh`: not one a newer read overtook); what it resolves to is unchanged. */
const seen = (name, p, fresh = () => true) => p.then((data) => {
  try {
    if (fresh(data)) feed(name, data);
  } catch (err) {
    console.error(`status: the ${name} feed:`, err.message);
  }
  return data;
});

module.exports = { STATUSES, finished, prState, LABELS, issueKey, apply, automatic, unfinishedPlan, fromLinear, feed, seen, use };
