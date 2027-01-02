/**
 * Waking a worker on its PR (harness.checkPrs, on the tick): a worker whose
 * project automates review, resolve or merge ends its turn after pushing,
 * and Bridge starts its next one when there is something to act on, instead
 * of the worker sleeping or polling inside a turn (every poll is a model call
 * over its whole context, and a steer waits for the sleep to end).
 *
 *   checks   the PR's checks reach a final state (passed or failed), once per
 *            head commit: a new push that finishes again wakes again. A draft
 *            passing wakes nothing: it waits on a review, not on its worker
 *   review   a review by someone other than the PR's author, once per review:
 *            the worker's own replies to its threads are the author's, so
 *            they never wake it (no loop)
 *
 * Failed checks that are all CI jobs no runner picked up are re-run instead
 * (server/rerun.js), and the re-run's result wakes it. Failed checks none
 * of which is required wait on the required ones (harness.notRequired).
 *
 * Pending never wakes. The first look at a PR only records it, so a restart
 * or a newly linked PR wakes nothing that happened before Bridge watched.
 * What it has seen is kept in the task's meta (`prSeen`, per PR: a worker
 * can link several, each watched while it's open), so a restart doesn't
 * wake anything twice either. Pure: the harness reads the feed and
 * sends the message.
 */

const FINAL = { SUCCESS: "passed", FAILURE: "failed", ERROR: "failed" };

/** The newest review by someone other than the PR's author, from a GraphQL node: { by, at, state } or null. */
function lastReview(n) {
  const author = n && n.author ? n.author.login : "";
  const all = ((n && n.reviews && n.reviews.nodes) || []).filter((x) => x && x.submittedAt && x.author && x.author.login && x.author.login !== author);
  const r = all.sort((a, b) => String(b.submittedAt).localeCompare(String(a.submittedAt)))[0];
  return r ? { by: r.author.login, at: r.submittedAt, state: r.state || "" } : null;
}

/**
 * One look at a worker's PR (`pr`: the feed's shape) against what was seen
 * (`was`, from meta; undefined the first time). Answers what to keep (`seen`)
 * and the news worth a turn (lines; empty for none).
 */
function look(pr, was) {
  const final = FINAL[pr.checks] && pr.head ? `${pr.head}:${pr.checks}` : "";
  const reviewAt = (pr.lastReview && pr.lastReview.at) || "";
  const seen = { final: final || (was && was.final) || "", reviewAt: [reviewAt, (was && was.reviewAt) || ""].sort().pop() };
  // Re-runs of jobs that never got a runner (server/rerun.js), counted per head.
  if (was && was.reran && was.reran.head === pr.head) seen.reran = was.reran;
  // Its required checks' last look while only others failed (harness.notRequired), per head.
  if (was && was.optional && String(was.optional.at).startsWith(`${pr.head}:`)) seen.optional = was.optional;
  if (!was) return { seen, news: [] };
  const news = [];
  if (final && final !== was.final && !(pr.draft && FINAL[pr.checks] === "passed")) {
    const c = pr.checkCounts || {};
    const total = (c.pass || 0) + (c.fail || 0) + (c.pending || 0) + (c.skipped || 0);
    news.push(FINAL[pr.checks] === "passed" ? `checks passed${total ? ` (${c.pass || 0})` : ""}` : `checks failed${total ? ` (${c.fail || 0} of ${total})` : ""}`);
  }
  if (reviewAt && reviewAt > (was.reviewAt || "")) news.push(`${pr.lastReview.by} reviewed it${pr.lastReview.state ? ` (${pr.lastReview.state.toLowerCase().replace(/_/g, " ")})` : ""}`);
  return { seen, news };
}

const said = (woke) => woke.map((w) => `PR #${w.pr.number}: ${w.news.join("; ")}`).join("; ");

/** The message a wake sends (`woke`: [{ pr, news }], one per PR with news): what happened, and what to do; `merge` when the worker merges its own PR. */
function text(woke, { merge = false } = {}) {
  return `[harness] ${said(woke)}. Carry on toward your definition of done in this turn (fix, answer,${merge ? " merge," : ""} the next step you named); end it only when nothing is left or you wait on someone.`;
}

/**
 * Relay on, a PR passing its checks while its worker's report says it's
 * ready: the merge is the orchestrator's, so the news goes there and the
 * worker, with nothing left to do, gets no turn. Only checks no rule
 * requires failing: `merge` still refuses red CI, so that merge is the user's.
 */
function ready(taskId, title, woke, { user = "the user" } = {}) {
  const red = woke.some((w) => w.news.some((n) => n.includes("not required failed")));
  return `[harness] CHECKS · task ${taskId} · "${title}"\n${said(woke)}, and its report is ready: ${red ? `\`merge\` never merges red CI, so the merge is ${user}'s: say so` : `merge it (\`merge ${taskId}\`) unless the report leaves something open`}.`;
}

module.exports = { look, text, ready, lastReview };
