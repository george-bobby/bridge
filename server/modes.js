/**
 * What each relay mode lets Bridge do without asking you. Pure: the guard,
 * the harness and the tests all ask the same functions.
 *
 *   normal  every approval, question and merge waits for you (policy gates as set)
 *   quiet   routine things are taken with the recommended option (questions
 *           with one, safe local prompts, green merges where the project
 *           allows); risky or outward things
 *           still reach you, batched in one Inbox digest, no routine notifications
 *   away    the orchestrator runs things: every outcome goes to it, it answers,
 *           merges green PRs, relaunches stalled workers, fails over on limits,
 *           and logs what it decided to the digest. No notifications.
 *
 * Hard limits hold in every mode: nothing here ever auto-approves a Slack or
 * Linear write, a new thread, a force-push to main, deleting data, an --admin
 * merge or a merge on red CI. In away they are refused outright (nobody is
 * there to approve), so the worker lists them for you instead.
 *
 * A session on "Bypass permissions" (the hook's `permission_mode`) has full
 * access: its routine writes pass, the destructive hard limits are refused
 * with a reason, and only Slack, Linear and doc writes still ask (normal and
 * quiet) with the exact payload.
 */

const MODES = ["normal", "quiet", "away"];
const mode = (m) => (MODES.includes(m) ? m : "normal");

/** Policy categories that are never auto-taken: Slack, Linear/issues, docs (writes as you). */
const HARD = new Set(["chat", "tickets", "docs"]);
const MAIN = /^(main|master|trunk|develop|production|release)$/;

/**
 * The guard's `ask`, adjusted for the relay mode and the session's permission
 * mode: "ask" | "deny" | "allow". `hard` names a destructive hard limit:
 * "main" (a force-push that can reach main or master, or a branch the guard
 * can't tell), "deletes" (deleting data) or "admin" (a merge past required
 * checks).
 *
 *                hard limit  Slack/Linear/docs  gh pr merge  the rest
 *   normal/quiet ask         ask                ask          ask
 *   + bypass     deny        ask                pass         pass
 *   away         deny        deny               deny         pass on bypass, else ask
 *
 * Away's remaining asks are taken by Bridge itself (live(), from jobs.onAsk).
 */
function gate(m, { category, hard = "", bypass = false } = {}) {
  const away = mode(m) === "away";
  if (hard) return away || bypass ? "deny" : "ask";
  if (HARD.has(category)) return away ? "deny" : "ask";
  if (away && category === "prMerge") return "deny";
  return bypass ? "allow" : "ask";
}

/** Why the guard refused, for the model to act on. `what` is the call, `away` the relay mode. */
function denyReason(category, user = "the user", { hard = "", what = "this call", away = false } = {}) {
  const limit = away ? `a hard limit while ${user} is away` : "a hard limit even with full access";
  const later = `or list it under Action requests for ${user}`;
  if (hard === "main") return `${what} can force-push to main or master (or a branch Bridge can't tell), ${limit}. Push to your own branch by name (\`git push --force-with-lease origin <branch>\`), ${later}.`;
  if (hard === "deletes") return `${what} deletes data, ${limit}. Keep it (commit or stash first, use a new branch or a fresh worktree), ${later}.`;
  if (hard === "admin") return `${what} merges past required checks (--admin), ${limit}. Merge without --admin once CI is green${away ? " (\`bridge merge <task-id>\`)" : ""}.`;
  if (category === "prMerge") return `away mode: merge with \`bridge merge <task-id>\` instead; it merges only when CI is green.`;
  return `away mode: ${user} is away and Slack, Linear and doc writes are a hard limit. Draft it and list it under Action requests in your report; ${user} sees it when back.`;
}

/** The recommended option of a parsed ask ({options}), or null. */
function recommended(ask) {
  const opts = (ask && ask.options) || [];
  const rec = opts.filter((o) => o.recommended);
  return rec.length === 1 ? rec[0] : null;
}

/** Whether Bridge answers a report's question itself, and with what ("B) label"). */
function autoAnswer(m, kind, ask) {
  if (mode(m) === "normal" || kind !== "question") return null;
  const r = recommended(ask);
  return r ? `${r.key}) ${r.label}` : null;
}

/**
 * A live AskUserQuestion: answers for every question when each has exactly one
 * option labelled "(Recommended)", else null. Shape: { [question]: label }.
 */
function autoQuestions(m, questions) {
  if (mode(m) === "normal" || !Array.isArray(questions) || !questions.length) return null;
  const out = {};
  for (const q of questions) {
    if (q.multiSelect) return null;
    const rec = (q.options || []).filter((o) => /\(recommended\)/i.test(String(o.label || "")));
    if (rec.length !== 1) return null;
    out[String(q.question || "")] = String(rec[0].label);
  }
  return out;
}

const SAFE_TOOLS = new Set(["Bash", "Read", "Grep", "Glob", "LS", "Edit", "Write", "MultiEdit", "NotebookEdit", "WebFetch", "WebSearch", "TodoWrite"]);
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
 * What Bridge answers a live prompt with on its own, or null to leave it to
 * you: { behavior: "allow", answers?, log } or { behavior: "deny", message, log }.
 *
 *   verdict       the guard's verdict on the call, checked again by the server
 *                 with the session's context (null: the guard lets it through,
 *                 so the prompt is Claude Code's own)
 *   bypass        the turn runs on "Bypass permissions"
 *   requiresUser  Claude Code says only a person can answer it
 *   reason        Claude Code's reason for asking (its own prompts)
 *   detail        the call in one line, for the digest
 *
 * Normal waits for you unless the turn has full access; quiet takes questions
 * with a recommended option and safe local prompts; away leaves nothing
 * waiting: routine calls are allowed, hard limits refused with the reason, and
 * a question or a plan nobody can answer goes back to the agent to settle and
 * report. Full access answers Claude Code's own prompts the same way (they
 * still come for an rm it can't check). A plan is never approved for you.
 */
function live(m, { tool, input = {}, verdict = null, bypass = false, requiresUser = false, reason = "", detail = "" } = {}, { user = "the user" } = {}) {
  m = mode(m);
  const away = m === "away";
  const call = `${tool}${detail ? `: ${detail}` : ""}`;
  if (tool === "AskUserQuestion") {
    const answers = autoQuestions(m, input.questions);
    if (answers) return { behavior: "allow", answers, log: `answered "${Object.values(answers).join("; ")}"` };
    if (!away) return null;
    const q = String(((input.questions || [])[0] || {}).question || "a question");
    return { behavior: "deny", message: `away mode: ${user} is away and nobody can answer this now. Decide it yourself (take the option you'd recommend), carry on, and list the question with your pick under Open questions in your report.`, log: `left "${q}" to the agent to decide and report` };
  }
  if (tool === "ExitPlanMode") {
    if (!away) return null;
    return { behavior: "deny", message: `away mode: ${user} is away, so nobody approves plans now. Don't wait: settle the open points yourself (the options you'd recommend), then end the turn with the final plan and those picks as your reply; ${user} approves it when back.`, log: "kept a plan for you to approve" };
  }
  if (verdict && verdict.decision === "deny") return away || bypass ? { behavior: "deny", message: verdict.reason, log: `refused ${call} (${verdict.category || "hard limit"})` } : null;
  // Only a person can answer it: never allowed for you.
  if (requiresUser) {
    if (!away) return null;
    return { behavior: "deny", message: `away mode: ${user} is away and nobody can answer this now. Carry on without it and list what you needed under Open questions in your report.`, log: `answered a ${tool} prompt: nobody is there` };
  }
  if (verdict) return away ? { behavior: "allow", log: `allowed ${call}` } : null;
  if (deletesData({ tool, input, reason })) {
    if (!away && !bypass) return null;
    const limit = away ? `deleting data is a hard limit while ${user} is away` : "deleting data is a hard limit even with full access";
    return { behavior: "deny", message: `${reason ? `${String(reason).replace(/\.?$/, ".")} ` : ""}Bridge: ${limit}. Keep the data, remove only literal paths you created, or list it under Action requests for ${user}.`, log: `refused ${call} (deletes data)` };
  }
  if (away || bypass || (m === "quiet" && SAFE_TOOLS.has(tool))) return { behavior: "allow", log: `allowed ${call}` };
  return null;
}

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
 * The mode half of mergeRefusal: null when this mode may merge in this
 * project. Quiet needs the project's auto-merge toggle (`project.auto.merge`,
 * Settings › Projects); away is the switch itself and merges anywhere.
 */
function modeMergeRefusal(m, project) {
  m = mode(m);
  if (m === "normal") return "normal mode: merges wait for the user; ask in your report";
  if (m === "quiet" && !(project && project.auto && project.auto.merge === true)) return "quiet mode merges only where the project allows auto-merge; ask in your report";
  return null;
}

/**
 * Whether `bridge merge` may merge: away always, quiet only where the
 * project allows auto-merge, normal never; and in every mode only on green CI.
 * Returns null when allowed, else the reason.
 */
function mergeRefusal(m, { pr, project } = {}) {
  const why = modeMergeRefusal(m, project);
  if (why) return why;
  if (!pr) return "no PR";
  if (pr.state && pr.state !== "OPEN") return `the PR is ${String(pr.state).toLowerCase()}`;
  if (pr.isDraft) return "the PR is a draft";
  if (MAIN.test(String(pr.headRefName || ""))) return "the PR's head is a main branch";
  if (pr.mergeable === "CONFLICTING") return "the PR has conflicts: rebase it first";
  if (!ciGreen(pr.statusCheckRollup)) return "CI isn't green (failing, pending or no checks): never merge red CI";
  return null;
}

/**
 * Whether an outcome or ask raises a desktop notification. Normal leaves it
 * to the app's own filter (true); quiet only what needs you; away nothing.
 */
function notify(m, { kind, needsYou = false } = {}) {
  m = mode(m);
  if (m === "normal") return true;
  if (m === "away") return false;
  return kind === "ask" || !!needsYou;
}

/** Whether an outcome goes to the orchestrator as a relay turn. */
function relays(m, needsYou) {
  m = mode(m);
  return m !== "quiet" || !!needsYou;
}

/** Whether the harness acts on its own: relaunch a stalled/lost worker, fail over on a limit. */
const runsThings = (m) => mode(m) === "away";

/**
 * The orchestrator's mode lines: only the active mode's, a few lines, the
 * same text until the mode changes (cache-friendly).
 */
function orchestratorLines(m, { user = "the user", bridge = "bridge" } = {}) {
  m = mode(m);
  if (m === "normal") return `Mode: normal. ${user} decides every question, approval and merge; relay and recommend.`;
  if (m === "quiet") {
    return [
      `Mode: quiet. ${user} wants few interruptions. Bridge already takes questions with a recommended option and safe local prompts.`,
      `Relay only what needs ${user}, one line each; log anything you decide with \`${bridge} log "<line>"\`.`,
    ].join("\n");
  }
  return [
    `Mode: away. ${user} is away: you run things and don't message them. With ${bridge}: answer workers' questions with the recommended option (\`decide\`), merge green PRs in dependency order (\`merge <id>\`, which archives it), relaunch stalled workers.`,
    `Log each decision as one line (\`log "<line>"\`): it is ${user}'s digest when back.`,
    `Never: Slack or Linear writes, new threads, force-push to main, merging red CI, cleanup --force on unpushed work; leave those in the Inbox.`,
  ].join("\n");
}

module.exports = { MODES, mode, gate, denyReason, autoAnswer, autoQuestions, live, deletesData, ciGreen, mergeRefusal, modeMergeRefusal, notify, relays, runsThings, orchestratorLines };
