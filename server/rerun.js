/**
 * CI jobs that never ran (harness.checkPrs, on a PR wake's "checks failed"):
 * a GitHub Actions job no hosted runner picked up is cancelled after its
 * wait with no step at all ("The job was not acquired by a hosted runner"),
 * which the worker would otherwise be woken to debug. When every failed
 * check of the PR is such a job, Bridge re-runs those jobs instead (at most
 * twice per head commit) and wakes nobody; the re-run's own result wakes the
 * worker as usual. A failed check with any step, one that failed rather than
 * being cancelled (GitHub refused it at once: an environment's protection
 * rules, a runner label it can't serve, which a re-run meets again), or one
 * that isn't an Actions job, is a real failure: nothing is re-run.
 *
 * `required` reads which of them branch protection requires, for the
 * wake's failed checks that aren't the worker's to fix (harness.notRequired).
 */

const { execFile } = require("child_process");
const env = require("./env");

const MAX = 2;
// A re-run's first minutes: the pulls feed (cached a minute) can still say it failed.
const SETTLE = 3 * 60_000;
const JOB = /github\.com\/([^/]+\/[^/]+)\/actions\/runs\/\d+\/job\/(\d+)/;

/** gh (BRIDGE_GH in tests) with `extra` env (a project's account: accounts.ghEnv); `gh pr checks` exits 8 while checks are pending, with its answer. */
const gh = (args, extra = {}) =>
  new Promise((resolve, reject) =>
    execFile(process.env.BRIDGE_GH || env.ghBin(), args, { maxBuffer: 8e6, timeout: 30_000, env: env.childEnv(extra) }, (err, out, errOut) => (err && err.code !== 8 ? reject(new Error(String(errOut || err.message).trim().split("\n")[0])) : resolve(String(out || "")))),
  );

const BUCKET = { pass: "pass", skipping: "pass", fail: "fail", cancel: "fail", pending: "pending" };
/** The PR's required checks (its branch protection's) by outcome, { pass, fail, pending }; null when it has none; { error } when gh fails. */
async function required(url, extra = {}) {
  try {
    const out = { pass: 0, fail: 0, pending: 0 };
    for (const c of JSON.parse(await gh(["pr", "checks", url, "--required", "--json", "name,bucket"], extra))) out[BUCKET[c.bucket] || "pending"]++;
    return out.pass + out.fail + out.pending ? out : null;
  } catch (e) {
    return /no required checks/i.test(e.message) ? null : { error: e.message };
  }
}

/** The PR's failed checks when every one is an Actions job that never got a runner: [{ repo, job, name }] ([] when none has failed now); null otherwise. */
async function starved(url, extra = {}) {
  const checks = JSON.parse(await gh(["pr", "checks", url, "--json", "name,bucket,link"], extra).catch((e) => (/no checks/i.test(e.message) ? "[]" : Promise.reject(e))));
  const failed = checks.filter((c) => c.bucket === "fail" || c.bucket === "cancel");
  if (!failed.length) return [];
  const out = [];
  for (const c of failed) {
    const m = JOB.exec(String(c.link || ""));
    if (!m) return null;
    const job = JSON.parse(await gh(["api", `repos/${m[1]}/actions/jobs/${m[2]}`], extra));
    if ((job.steps || []).length || job.conclusion !== "cancelled") return null;
    out.push({ repo: m[1], job: m[2], name: c.name || job.name || "" });
  }
  return out;
}

/**
 * Re-run a PR's runner-starved jobs (`pr`: the feed's; `seen`: its prSeen
 * record). Answers { jobs, n, at } once re-run; { pending: true } while a
 * re-run is starting (the feed, cached for a minute, still says failed) or
 * nothing has failed now; null for a real failure, the re-runs for this head
 * used up, or gh failing: then the worker is woken as usual.
 */
async function retry(pr, seen, extra = {}, now = Date.now()) {
  const mine = seen && seen.reran && seen.reran.head === pr.head ? seen.reran : null;
  if (!pr.head) return null;
  if (mine && now - mine.at < SETTLE) return { pending: true };
  if (mine && mine.n >= MAX) return null;
  try {
    const jobs = await starved(pr.url, extra);
    if (!jobs) return null;
    if (!jobs.length) return { pending: true };
    for (const j of jobs) await gh(["api", "-X", "POST", `repos/${j.repo}/actions/jobs/${j.job}/rerun`], extra);
    return { jobs, n: (mine ? mine.n : 0) + 1, at: now };
  } catch {
    return null;
  }
}

module.exports = { MAX, starved, retry, required };
