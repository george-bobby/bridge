/**
 * What relay lets Bridge do without you. Pure: the guard, the harness and
 * the tests all ask the same functions.
 *
 * Relay is one switch per project (`relay: true` on the project; Default's in
 * data/default.json). On, every worker in that project runs without you, the
 * ones you start yourself too: they start in their working mode (working())
 * unless asked for another, their outcomes go to the project's orchestrator,
 * which answers and merges, and Bridge decides every prompt they raise (live)
 * but a Slack write, and logs each decision in Inbox › Activity: plans are
 * approved and built, Linear and doc writes go out with their exact payload
 * logged, hard limits are refused with a reason the worker acts on. The
 * prompts are the agent's own (its mode's): Bridge's guard never asks, so
 * relay answers only what the agent itself would have asked you.
 * Off, nothing goes to the orchestrator and every prompt waits for you. The
 * orchestrator chat itself is yours either way.
 *
 * Relay's hard limits hold either way: it never allows a Slack write, a
 * force-push to main, deleting data, an --admin merge or a merge on red CI.
 *
 * A session on "Bypass permissions" is held back by nothing here, relay or
 * not: every write passes, Slack, Linear, docs, merges and deletes included,
 * and the agent's own judgment decides. Only the guard's rails (secrets,
 * kills) and Bridge's own API and state still refuse it, outside this file.
 */

const { clip } = require("./text");

/** Whether relay covers a chat: a worker (it has task meta; an orchestrator has none) in a project with relay on. */
const covers = (meta, project) => !!(meta && project && project.relay === true);

/**
 * The mode relay's workers build in. Claude's is accept-edits: edits pass and
 * every other prompt comes to Bridge (live), which decides it. Codex, Cursor
 * and Devin build in full access: Cursor asks nobody headless (its
 * accept-edits already runs --force, as full access does), and Codex's and
 * Devin's accept-edits ask for every push and most commands, which relay
 * would only wave through.
 */
const working = (agent = "claude") => (agent === "claude" ? "acceptEdits" : "bypassPermissions");

/** Policy categories that write as you: Slack and the other chat writes (chat), Linear and issues (tickets), docs. Outside Bypass they always ask: relay allows tickets and docs with the exact payload logged; a chat write always waits for you, on its card. */
const HARD = new Set(["chat", "tickets", "docs"]);
const MAIN = /^(main|master|trunk|develop|production|release)$/;

/**
 * A policy category's `ask` (server/policy.js gate), adjusted for relay and
 * the session's permission mode: "ask" | "deny" | "allow". It decides a
 * prompt the agent raised (live), never raises one. `hard` names a
 * destructive hard limit: "main" (a force-push that can reach main or
 * master, or a branch Bridge can't tell), "deletes" (deleting data) or
 * "admin" (a merge past required checks).
 *
 *                hard limit  Slack/Linear/docs  gh pr merge  the rest
 *   relay off    ask         ask                ask          ask
 *   relay on     deny        ask                deny         ask
 *   bypass       pass        pass               pass         pass
 *
 * With relay on, the remaining asks are Bridge's (live(), from jobs.onAsk),
 * which allows them (Linear and doc writes with their exact payload logged),
 * except Slack and the other chat writes, which wait for you.
 */
function gate(on, { category, hard = "", bypass = false } = {}) {
  if (bypass) return "allow";
  if (hard) return on ? "deny" : "ask";
  if (HARD.has(category)) return "ask";
  return on && category === "prMerge" ? "deny" : "ask";
}

/** Why gate() refused a call (only relay refuses), for the model to act on: a hard limit, else a merge. `what` is the call. */
function denyReason(user = "the user", { hard = "", what = "this call" } = {}) {
  const limit = "a hard limit while relay is on";
  const later = `or list it under Action requests for ${user}`;
  if (hard === "main") return `${what} can force-push to main or master (or a branch Bridge can't tell), ${limit}. Push to your own branch by name (\`git push --force-with-lease origin <branch>\`), ${later}.`;
  if (hard === "deletes") return `${what} deletes data, ${limit}. Keep it (commit or stash first, use a new branch or a fresh worktree), ${later}.`;
  if (hard === "admin") return `${what} merges past required checks (--admin), ${limit}. Merge without --admin once CI is green (\`bridge merge <task-id>\`).`;
  return "Relay is on: merge with `bridge merge <task-id>` instead; it merges only when CI is green.";
}

/** The recommended option of a parsed ask ({options}), or null. */
function recommended(ask) {
  const opts = (ask && ask.options) || [];
  const rec = opts.filter((o) => o.recommended);
  return rec.length === 1 ? rec[0] : null;
}

/** A report question's recommended option as its answer ("B) label"), or null: what relay and the Inbox's Answer All with Recommended send. */
function pick(kind, ask) {
  const r = kind === "question" && recommended(ask);
  return r ? `${r.key}) ${r.label}` : null;
}

/** Whether Bridge answers a report's question itself, and with what ("B) label"). */
const autoAnswer = (on, kind, ask) => (on ? pick(kind, ask) : null);

/**
 * A live AskUserQuestion: answers for every question when each has exactly one
 * option labelled "(Recommended)", else null. Shape: { [question]: label }.
 */
function autoQuestions(on, questions) {
  if (!on || !Array.isArray(questions) || !questions.length) return null;
  const out = {};
  for (const q of questions) {
    if (q.multiSelect) return null;
    const rec = (q.options || []).filter((o) => /\(recommended\)/i.test(String(o.label || "")));
    if (rec.length !== 1) return null;
    out[String(q.question || "")] = String(rec[0].label);
  }
  return out;
}

// Deleting data: rm -r/-f, git's discards as the guard judges them (`reset --hard`, not an
// unstaging `reset HEAD -- <file>`; `branch -D`, not `-d`), SQL drops, dropping a database.
const RISKY = /(^|[;&|\s(])rm\s+-[a-zA-Z]*[rRf]|\bgit\s+(reset\b[^;&|\n]*\s--hard\b|clean\b[^;&|\n]*\s-[a-zA-Z]*f|branch\b[^;&|\n]*\s-[a-zA-Z]*D|stash\s+(drop|clear)\b|worktree\s+remove\b[^;&|\n]*\s(--force|-f)\b)/;
const RISKY_SQL = /\b(drop|truncate)\s+(table|database|schema)\b|\bdropdb\b|\bdelete\s+from\b/i;

/** Whether a live prompt's call deletes data: its command, or Claude Code's own reason for asking (its rm checks). */
function deletesData({ tool, input = {}, reason = "" } = {}) {
  if (/\brm\b|\bremov|\bdelet/i.test(String(reason))) return true;
  const c = String(input.command || "");
  return tool === "Bash" && (RISKY.test(c) || RISKY_SQL.test(c));
}

/**
 * Whether the Inbox's Approve All may allow a live prompt left to you: only
 * a routine call (no policy verdict). Never one the policy sorts as an
 * outward or destructive write (Slack, Linear and doc writes, merges,
 * destructive git, other outward writes), a deletion, a question or plan, or
 * a prompt only a person can answer.
 */
function routine({ tool, input = {}, verdict = null, requiresUser = false, reason = "" } = {}) {
  if (tool === "AskUserQuestion" || tool === "ExitPlanMode" || verdict || requiresUser) return false;
  return !deletesData({ tool, input, reason });
}

/**
 * What Bridge answers a live prompt with on its own, or null to leave it to
 * you: { behavior: "allow", answers?, log? } or { behavior: "deny", message, log }.
 * `log` is one line for Activity, kept as it is: a write's exact payload. A
 * routine call that relay allows has none: full access runs the same call
 * without asking, and the chat shows it. Every prompt is the agent's own
 * (Claude Code's, Codex's or Devin's, by its mode): the guard never asks.
 *
 *   on            relay covers the chat
 *   verdict       the policy's verdict on the call, with the session's
 *                 context (null: a routine call)
 *   bypass        the turn runs on "Bypass permissions"
 *   requiresUser  the agent says only a person can answer it
 *   reason        the agent's reason for asking
 *   detail        the call in one line, for the log
 *
 * A turn on Bypass permissions is held back by nothing: whatever the agent
 * itself still asks (an rm Claude Code can't check) goes ahead, but for a
 * question or plan only a person can answer.
 * Otherwise relay off waits for you. Relay on decides everything but a
 * Slack write, which waits for you on its card: routine calls and Linear and
 * doc writes are allowed (the writes logged with their exact payload), a plan
 * is approved (jobs.js then switches the session to its working mode), hard
 * limits are refused with the reason, and a question with no recommended
 * option goes back to the agent to settle and report.
 */
function live(on, { tool, input = {}, verdict = null, bypass = false, requiresUser = false, reason = "", detail = "" } = {}, { user = "the user" } = {}) {
  const call = flat(`${tool}${detail ? `: ${detail}` : ""}`);
  if (tool === "AskUserQuestion") {
    const answers = autoQuestions(on, input.questions);
    if (answers) return { behavior: "allow", answers, log: flat(`answered "${Object.values(answers).join("; ")}"`) };
    if (!on) return null;
    const q = flat(((input.questions || [])[0] || {}).question || "a question");
    return { behavior: "deny", message: "Relay is on, so nobody answers questions live in this chat. Decide it yourself (take the option you'd recommend), carry on, and list the question with your pick under Open questions in your report.", log: `left "${q}" to the agent to decide and report` };
  }
  if (tool === "ExitPlanMode") return on ? { behavior: "allow", log: `approved the plan${planTitle(input.plan)}` } : null;
  if (verdict && verdict.decision === "deny") return on || bypass ? { behavior: "deny", message: verdict.reason, log: `refused ${call} (${verdict.category || "hard limit"})` } : null;
  if (bypass && !requiresUser) return { behavior: "allow" };
  // Writes as you: a Slack (chat) write always waits for you on its card;
  // relay sends Linear and doc writes, their exact payload logged.
  if (verdict && HARD.has(verdict.category)) return on && verdict.category !== "chat" ? { behavior: "allow", log: `allowed ${tool} (${verdict.category}): ${payload(tool, input)}` } : null;
  // Only a person can answer it: never allowed for you.
  if (requiresUser) {
    if (!on) return null;
    return { behavior: "deny", message: "Relay is on, so nobody can answer this now. Carry on without it and list what you needed under Open questions in your report.", log: `answered a ${tool} prompt: nobody is there` };
  }
  if (verdict) return on ? { behavior: "allow", log: `allowed ${call}` } : null;
  if (deletesData({ tool, input, reason })) {
    if (!on) return null;
    return { behavior: "deny", message: `${reason ? `${String(reason).replace(/\.?$/, ".")} ` : ""}Bridge: deleting data is a hard limit while relay is on. Keep the data, remove only literal paths you created, or list it under Action requests for ${user}.`, log: `refused ${call} (deletes data)` };
  }
  return on ? { behavior: "allow" } : null;
}

/** Text as one line, for the log. */
const flat = (s) => String(s).replace(/\s+/g, " ").trim();

/** A plan's first line, for the log: ` "Add the store"`, or "". */
function planTitle(plan) {
  const first = String(plan || "").split("\n").map((l) => l.replace(/^[\s#>*\d.)-]+/, "").trim()).find(Boolean);
  return first ? ` "${clip(flat(first), 100)}"` : "";
}

/** A call's exact payload, as JSON (a Bash call's command line as a string): one line, its spacing kept. */
const payload = (tool, input = {}) => clip(JSON.stringify(tool === "Bash" ? String(input.command || "") : input), 2000, "…");

/** Green CI from `gh pr view --json statusCheckRollup`: at least one check, none failing or pending. */
function ciGreen(rollup) {
  const checks = Array.isArray(rollup) ? rollup : [];
  if (!checks.length) return false;
  return checks.every((c) => {
    if (c.__typename === "StatusContext" || (c.state && !c.conclusion)) return String(c.state).toUpperCase() === "SUCCESS";
    return String(c.status).toUpperCase() === "COMPLETED" && ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(String(c.conclusion).toUpperCase());
  });
}

/**
 * Whether `bridge merge` may merge: only a task relay covers, and only on
 * green CI. Returns null when allowed, else the reason.
 */
function mergeRefusal(on, { pr } = {}) {
  if (!on) return "relay is off in this task's project: merges wait for the user; ask in your report";
  if (!pr) return "no PR";
  if (pr.state && pr.state !== "OPEN") return `the PR is ${String(pr.state).toLowerCase()}`;
  if (pr.isDraft) return "the PR is a draft";
  if (MAIN.test(String(pr.headRefName || ""))) return "the PR's head is a main branch";
  if (pr.mergeable === "CONFLICTING") return "the PR has conflicts: rebase it first";
  if (!ciGreen(pr.statusCheckRollup)) return "CI isn't green (failing, pending or no checks): never merge red CI";
  return null;
}

/** The orchestrator's relay line: one, the same until relay flips (cache-friendly). */
function line(on, { user = "the user" } = {}) {
  return on
    ? `Relay is on: every worker in this project reports to you, not ${user}, the ones ${user} starts too. Run them: settle their questions (\`decide\`, the option you'd recommend), merge green PRs (\`merge <id>\`, which archives the chat); Bridge relaunches lost ones, decides their prompts but Slack posts (${user} approves those) and logs it in ${user}'s Activity. Tell ${user} only what needs them.`
    : `Relay is off: workers' outcomes go to ${user}'s Inbox, not to you.`;
}

module.exports = { covers, working, gate, denyReason, pick, autoAnswer, autoQuestions, live, routine, deletesData, ciGreen, mergeRefusal, line };
