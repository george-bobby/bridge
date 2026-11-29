/**
 * The relay modes as pure decisions (server/modes.js), and the guard asking
 * them (server/policy.js): what each mode asks you, what it takes itself,
 * the hard limits that hold in away, and what "Bypass permissions" relaxes.
 */

const test = require("node:test");
const assert = require("node:assert");

const modes = require("../server/modes");
const { check, DEFAULT_POLICY } = require("../server/policy");

const opts = (mode, branch = "feature/x", bypass = false) => ({ policy: { ...DEFAULT_POLICY }, auto: {}, mode, branchAt: () => branch, bypass });
const guard = (mode, command, branch, bypass) => (check("Bash", { command }, opts(mode, branch, bypass)) || { decision: "pass" }).decision;
const mcp = (mode, tool, input = {}, bypass = false) => (check(tool, input, opts(mode, undefined, bypass)) || { decision: "pass" }).decision;

test("normal asks exactly as before, whatever the call", () => {
  for (const c of ["git push --force origin main", "git reset --hard", "gh pr merge 5 --merge", "gh issue create -t x"]) {
    assert.equal(guard("normal", c), "ask", c);
  }
  assert.equal(mcp("normal", "mcp__slack__slack_send_message"), "ask");
});

test("quiet: a rebase's lease push to your own branch passes (as in every mode); everything risky still asks", () => {
  assert.equal(guard("quiet", "git push --force-with-lease"), "pass", "bare push from a feature branch");
  assert.equal(guard("quiet", "git push --force-with-lease origin feature/x"), "pass");
  assert.equal(guard("quiet", "git push --force-with-lease origin HEAD"), "pass");
  assert.equal(guard("quiet", "git push --force-with-lease", "main"), "ask", "a lease push from main is still a push to main");
  assert.equal(guard("quiet", "git push --force-with-lease origin main"), "ask");
  assert.equal(guard("quiet", "git push --force origin feature/x"), "ask", "a plain --force isn't a lease");
  assert.equal(guard("quiet", "git push --force-with-lease", ""), "ask", "unknown branch");
  for (const c of ["git reset --hard", "git branch -D old", "git clean -fd", "gh pr merge 5 --merge", "gh issue comment 3 -b hi"]) assert.equal(guard("quiet", c), "ask", c);
  assert.equal(mcp("quiet", "mcp__slack__slack_send_message"), "ask");
  assert.equal(mcp("quiet", "mcp__linear__linear_save_issue"), "ask");
});

test("away: hard limits are refused outright, with a reason the worker can act on", () => {
  assert.equal(guard("away", "git push --force-with-lease"), "pass");
  for (const c of ["git push --force origin main", "git push --force-with-lease origin master", "git push origin +main", "gh pr merge 5 --merge", "gh issue create -t x"]) {
    assert.equal(guard("away", c), "deny", c);
  }
  for (const t of ["mcp__slack__slack_send_message", "mcp__acme-mcp__slack_send_message", "mcp__linear__linear_save_comment", "mcp__linear__linear_save_issue", "mcp__github__github_merge_pull_request", "mcp__notion__notion-create-pages"]) {
    assert.equal(mcp("away", t), "deny", t);
  }
  const merge = check("Bash", { command: "gh pr merge 5" }, opts("away"));
  assert.match(merge.reason, /bridge merge/);
  const slack = check("mcp__slack__slack_send_message", {}, opts("away"));
  assert.match(slack.reason, /Action requests/);
  // Deleting data is a hard limit too; a plain force to your own branch isn't (Bridge takes that ask itself).
  for (const c of ["git reset --hard", "git clean -fd", "git branch -D old", "git stash drop", "git worktree remove --force /w", "git push origin --delete feature/x", "gh pr merge 5 --admin"]) {
    assert.equal(guard("away", c), "deny", c);
  }
  assert.match(check("Bash", { command: "git reset --hard" }, opts("away")).reason, /deletes data, a hard limit while the user is away/);
  assert.equal(guard("away", "git push --force origin feature/x"), "ask", "a plain force to your own branch isn't a hard limit");
  assert.equal(guard("away", "git push --force-with-lease", "main"), "deny", "a bare lease push from main reaches main");
  assert.equal(guard("away", "curl -X POST https://api.example.com/x"), "ask");
  // Reads and drafts are untouched in every mode; the safety rails too.
  assert.equal(mcp("away", "mcp__slack__slack_read_thread"), "pass");
  assert.equal(guard("away", "pkill node"), "deny");
});

test("a policy relaxed to allow stays allowed in every mode", () => {
  const relaxed = { ...DEFAULT_POLICY, chat: "allow" };
  assert.equal(check("mcp__slack__slack_send_message", {}, { ...opts("away"), policy: relaxed }), null);
  // A project with auto-merge on (Settings › Projects) merges itself in every mode.
  assert.equal(check("Bash", { command: "gh pr merge 5 --merge" }, { ...opts("away"), auto: { merge: true } }), null);
});

test("questions: only quiet and away take the single recommended option", () => {
  const ask = { options: [{ key: "A", label: "Per user" }, { key: "B", label: "Per IP", recommended: true }] };
  assert.equal(modes.autoAnswer("normal", "question", ask), null);
  assert.equal(modes.autoAnswer("quiet", "question", ask), "B) Per IP");
  assert.equal(modes.autoAnswer("away", "question", ask), "B) Per IP");
  assert.equal(modes.autoAnswer("away", "action", ask), null, "an action request is never auto-approved by the server");
  assert.equal(modes.autoAnswer("away", "question", { options: [{ key: "A", label: "x" }] }), null, "no recommendation");
  assert.equal(modes.autoAnswer("away", "question", { options: [{ key: "A", label: "x", recommended: true }, { key: "B", label: "y", recommended: true }] }), null, "two recommendations");
});

test("live AskUserQuestion: answered only when every question has one (Recommended)", () => {
  const qs = [{ question: "Which store?", options: [{ label: "Redis (Recommended)" }, { label: "Postgres" }] }];
  assert.equal(modes.autoQuestions("normal", qs), null);
  assert.deepEqual(modes.autoQuestions("quiet", qs), { "Which store?": "Redis (Recommended)" });
  assert.equal(modes.autoQuestions("away", [...qs, { question: "Name?", options: [{ label: "a" }, { label: "b" }] }]), null);
  assert.equal(modes.autoQuestions("away", [{ ...qs[0], multiSelect: true }]), null);
});

test("bypass permissions: routine writes pass, hard limits are refused, Slack, Linear and docs still ask", () => {
  for (const m of ["normal", "quiet"]) {
    // Each of these raised an Allow/Deny card on a "Bypass permissions" chat.
    for (const c of ["gh pr merge 5 --merge", "gh pr close 5", "curl -X POST https://api.example.com/x -d y", "git push --force origin feature/x", "git push --force", "gh api -X PATCH repos/o/r/releases/1 -f name=x"]) {
      assert.equal(guard(m, c, "feature/x", true), "pass", `${m}: ${c}`);
    }
    assert.equal(mcp(m, "mcp__acme-mcp__studio", { method: "PATCH", path: "/x" }, true), "pass");
    for (const c of ["git push --force origin main", "git push --force-with-lease origin master", "git push --mirror origin", "git reset --hard origin/main", "git clean -fdx", "git branch -D x", "git stash drop", "git worktree remove --force /w", "git push origin :old", "gh pr merge 5 --admin --merge", "gh pr close 5 --delete-branch", "gh repo delete o/r --yes", "gh api -X DELETE repos/o/r/git/refs/heads/x", "curl -X DELETE https://api.example.com/x"]) {
      assert.equal(guard(m, c, "feature/x", true), "deny", `${m}: ${c}`);
    }
    assert.equal(guard(m, "git push --force", "", true), "deny", "a branch Bridge can't tell may be main");
    assert.equal(guard(m, "git push --force-with-lease", "main", true), "deny");
    assert.equal(mcp(m, "mcp__acme__delete_record", {}, true), "deny");
    assert.equal(mcp(m, "mcp__acme-mcp__studio", { method: "DELETE", path: "/x" }, true), "deny");
    // Writes as you keep their exact-payload card.
    for (const t of ["mcp__acme__slack_send_message", "mcp__acme__linear_save_issue", "mcp__acme__notion_notion-create-pages"]) assert.equal(mcp(m, t, {}, true), "ask", `${m}: ${t}`);
    assert.equal(guard(m, "gh issue create -t x", "feature/x", true), "ask");
  }
  const why = (command) => check("Bash", { command }, opts("normal", "feature/x", true)).reason;
  assert.match(why("git push --force origin main"), /a hard limit even with full access\. Push to your own branch by name/);
  assert.match(why("git stash drop"), /^git stash drop deletes data, a hard limit even with full access/);
  assert.match(why("gh pr merge 5 --admin"), /merges past required checks \(--admin\)/);
  // Away keeps its own rails on bypass: merges go through `bridge merge`, Slack is refused, routine writes pass.
  assert.equal(guard("away", "gh pr merge 5 --merge", "feature/x", true), "deny");
  assert.equal(mcp("away", "mcp__acme__slack_send_message", {}, true), "deny");
  assert.equal(guard("away", "curl -X POST https://api.example.com/x -d y", "feature/x", true), "pass");
  // Without bypass nothing changes in normal.
  assert.equal(guard("normal", "gh pr merge 5 --merge"), "ask");
  assert.equal(guard("normal", "git push --force", ""), "ask");
});

test("live prompts: away leaves nothing waiting, bypass answers Claude Code's own, normal waits", () => {
  const ask = (verdict) => ({ decision: "ask", category: "otherWrites", reason: "x is an outward write" });
  const refuse = { decision: "deny", category: "destructiveGit", reason: "git stash drop deletes data, a hard limit while Ada is away." };
  const live = (m, a, user = "Ada") => modes.live(m, a, { user });
  // The guard's routine ask: taken in away, logged; a hard limit comes back refused with its reason.
  assert.deepEqual(live("away", { tool: "Bash", input: { command: "curl -X POST localhost:9/api/x" }, verdict: ask(), detail: "curl" }), { behavior: "allow", log: "allowed Bash: curl" });
  assert.deepEqual(live("away", { tool: "Bash", verdict: refuse }), { behavior: "deny", message: refuse.reason, log: "refused Bash (destructiveGit)" });
  for (const m of ["normal", "quiet"]) assert.equal(live(m, { tool: "Bash", verdict: ask() }), null, `${m}: the guard's card waits for you`);
  assert.equal(live("normal", { tool: "mcp__acme__slack_send_message", verdict: { decision: "ask", category: "chat" }, bypass: true }), null, "a Slack post keeps its card on bypass");
  // Claude Code's own prompts: away and bypass take them unless they delete data.
  const rm = { tool: "Bash", input: { command: 'rm -rf "$(mktemp -d)/x"' }, reason: "Dangerous rm operation on statically-unresolvable target: command substitution output" };
  for (const [m, bypass] of [["away", false], ["normal", true], ["quiet", true]]) {
    assert.equal(live(m, { tool: "Bash", input: { command: "npm test" }, bypass }).behavior, "allow", `${m} ${bypass}`);
    assert.equal(live(m, { tool: "mcp__acme__get_project", bypass }).behavior, "allow");
    const r = live(m, { ...rm, bypass });
    assert.equal(r.behavior, "deny");
    assert.match(r.message, /^Dangerous rm operation on statically-unresolvable target: command substitution output\. Bridge: deleting data is a hard limit/);
    for (const c of ["git reset --hard HEAD~1", "psql -c 'drop table users'", "rm -f a.txt", "git branch -D old", "git worktree remove --force /w"]) assert.equal(live(m, { tool: "Bash", input: { command: c }, bypass }).behavior, "deny", c);
    for (const c of ["git reset HEAD -- README.md", "git reset --soft HEAD~1", "git worktree remove /w", "git branch -d merged"]) assert.equal(live(m, { tool: "Bash", input: { command: c }, bypass }).behavior, "allow", `${c}: keeps the data`);
  }
  assert.equal(live("normal", { tool: "Bash", input: { command: "npm test" } }), null, "normal without bypass waits");
  assert.equal(live("quiet", { tool: "Bash", input: { command: "npm test" } }).behavior, "allow", "quiet takes safe local prompts");
  assert.equal(live("quiet", { tool: "mcp__acme__get_project" }), null, "but not other tools");
  assert.equal(live("quiet", rm), null, "nor deleting data");
  // Questions: a recommended option is taken; in away one without goes back to the agent.
  const qs = [{ question: "Which store?", options: [{ label: "Redis" }, { label: "Postgres" }] }];
  const q = live("away", { tool: "AskUserQuestion", input: { questions: qs }, requiresUser: true });
  assert.equal(q.behavior, "deny");
  assert.match(q.message, /^away mode: Ada is away and nobody can answer this now\. Decide it yourself .* under Open questions in your report\.$/);
  assert.match(q.log, /Which store\?/);
  assert.equal(live("normal", { tool: "AskUserQuestion", input: { questions: qs } }), null);
  assert.equal(live("quiet", { tool: "AskUserQuestion", input: { questions: qs } }), null, "quiet leaves an open choice to you");
  const rec = [{ question: "Which store?", options: [{ label: "Redis (Recommended)" }, { label: "Postgres" }] }];
  assert.deepEqual(live("away", { tool: "AskUserQuestion", input: { questions: rec } }).answers, { "Which store?": "Redis (Recommended)" });
  // A plan is never approved for you: in away it goes back to be settled and reported.
  const plan = live("away", { tool: "ExitPlanMode", input: { plan: "1. x" }, requiresUser: true });
  assert.equal(plan.behavior, "deny");
  assert.match(plan.message, /nobody approves plans now\. .*end the turn with the final plan/);
  for (const m of ["normal", "quiet"]) assert.equal(live(m, { tool: "ExitPlanMode", bypass: true }), null);
  // Anything else only a person can answer: away says so, even when the guard had only asked.
  assert.equal(live("away", { tool: "Mystery", requiresUser: true }).behavior, "deny");
  assert.equal(live("away", { tool: "Mystery", requiresUser: true, verdict: ask() }).behavior, "deny", "never allowed for you");
  assert.equal(live("normal", { tool: "Mystery", requiresUser: true, bypass: true }), null);
});

test("merge: never on red, pending or missing CI; only where the mode allows", () => {
  const green = [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }, { __typename: "StatusContext", state: "SUCCESS" }, { status: "COMPLETED", conclusion: "SKIPPED" }];
  const pr = { state: "OPEN", isDraft: false, mergeable: "MERGEABLE", headRefName: "feature/x", statusCheckRollup: green };
  assert.equal(modes.ciGreen(green), true);
  assert.equal(modes.ciGreen([]), false, "no checks is not green");
  assert.equal(modes.ciGreen([...green, { status: "IN_PROGRESS", conclusion: "" }]), false);
  assert.equal(modes.ciGreen([...green, { status: "COMPLETED", conclusion: "FAILURE" }]), false);
  assert.equal(modes.ciGreen([{ __typename: "StatusContext", state: "PENDING" }]), false);

  assert.match(modes.mergeRefusal("normal", { pr }), /normal mode/);
  assert.match(modes.mergeRefusal("quiet", { pr, project: { auto: { merge: false } } }), /quiet mode/);
  assert.equal(modes.mergeRefusal("quiet", { pr, project: { auto: { merge: true } } }), null);
  assert.equal(modes.mergeRefusal("away", { pr }), null);
  assert.equal(modes.mergeRefusal("away", { pr, project: { auto: { merge: false } } }), null, "away is the switch itself");
  assert.match(modes.mergeRefusal("away", { pr: { ...pr, statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }] } }), /never merge red CI/);
  assert.match(modes.mergeRefusal("away", { pr: { ...pr, mergeable: "CONFLICTING" } }), /conflicts/);
  assert.match(modes.mergeRefusal("away", { pr: { ...pr, isDraft: true } }), /draft/);
  assert.match(modes.mergeRefusal("away", { pr: { ...pr, state: "MERGED" } }), /merged/);
  assert.match(modes.mergeRefusal("away", { pr: null }), /no PR/);
});

test("notifications and relays per mode", () => {
  assert.equal(modes.notify("normal", { kind: "outcome" }), true);
  assert.equal(modes.notify("quiet", { kind: "outcome", needsYou: false }), false, "no routine notifications in quiet");
  assert.equal(modes.notify("quiet", { kind: "outcome", needsYou: true }), true);
  assert.equal(modes.notify("quiet", { kind: "ask" }), true);
  assert.equal(modes.notify("away", { kind: "ask" }), false);
  assert.equal(modes.notify("away", { kind: "outcome", needsYou: true }), false);
  assert.equal(modes.relays("normal", false), true);
  assert.equal(modes.relays("quiet", false), false);
  assert.equal(modes.relays("quiet", true), true);
  assert.equal(modes.relays("away", false), true, "away: the orchestrator hears everything");
  assert.equal(modes.runsThings("away"), true);
  assert.equal(modes.runsThings("quiet"), false);
});

test("orchestrator lines: only the active mode's, short and stable", () => {
  const all = Object.fromEntries(modes.MODES.map((m) => [m, modes.orchestratorLines(m, { user: "Alex", bridge: "/b/bridge" })]));
  for (const [m, text] of Object.entries(all)) {
    assert.ok(text.startsWith(`Mode: ${m}.`), m);
    for (const other of modes.MODES.filter((o) => o !== m)) assert.ok(!text.includes(`Mode: ${other}`), `${m} has no ${other} lines`);
    assert.ok(text.split("\n").length <= 4, `${m}: at most 4 lines`);
    assert.ok(text.length / 4 < 160, `${m}: ~${Math.round(text.length / 4)} tokens`);
    assert.equal(modes.orchestratorLines(m, { user: "Alex", bridge: "/b/bridge" }), text, "same text every turn");
  }
  for (const limit of ["Slack or Linear", "force-push to main", "red CI", "unpushed"]) assert.ok(all.away.includes(limit), limit);
  assert.equal(modes.orchestratorLines("bogus"), modes.orchestratorLines("normal"));
});
