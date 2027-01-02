/**
 * Relay as pure decisions (server/relay.js), and the guard asking them
 * (server/policy.js): what relay covers, the mode its workers build in, what
 * it decides itself, the hard limits it refuses, and what "Bypass
 * permissions" relaxes either way.
 */

const test = require("node:test");
const assert = require("node:assert");

const relay = require("../server/relay");
const { check, DEFAULT_POLICY } = require("../server/policy");

const opts = (on, branch = "feature/x", bypass = false) => ({ policy: { ...DEFAULT_POLICY }, auto: {}, relay: on, branchAt: () => branch, bypass });
const guard = (on, command, branch, bypass) => (check("Bash", { command }, opts(on, branch, bypass)) || { decision: "pass" }).decision;
const mcp = (on, tool, input = {}, bypass = false) => (check(tool, input, opts(on, undefined, bypass)) || { decision: "pass" }).decision;

test("relay covers every worker in a project with relay on, never its orchestrator", () => {
  const on = { id: "web", relay: true };
  assert.equal(relay.covers({ kind: "task", by: "orchestrator" }, on), true);
  assert.equal(relay.covers({ kind: "task" }, on), true, "a worker you started is covered too");
  assert.equal(relay.covers({ kind: "slack" }, on), true, "and a Slack thread's");
  assert.equal(relay.covers({ kind: "task" }, { id: "web", relay: false }), false);
  assert.equal(relay.covers({ kind: "task" }, { id: "web" }), false, "off unless stored on");
  assert.equal(relay.covers(null, on), false, "an orchestrator has no task meta");
  assert.equal(relay.covers({ kind: "task" }, null), false);
  assert.equal(relay.working("claude"), "acceptEdits", "Claude builds in accept-edits: every other prompt comes to Bridge");
  assert.equal(relay.working(), "acceptEdits");
  assert.deepEqual(["codex", "cursor", "devin"].map((agent) => relay.working(agent)), ["full-access", "run-everything", "bypass"], "the others never ask Bridge: each one's full access");
});

test("relay off asks exactly as before, whatever the call", () => {
  for (const c of ["git push --force origin main", "git reset --hard", "gh pr merge 5 --merge", "gh issue create -t x"]) assert.equal(guard(false, c), "ask", c);
  assert.equal(mcp(false, "mcp__slack__slack_send_message"), "ask");
  // A rebase's lease push to your own branch passes either way; everything risky still asks.
  assert.equal(guard(false, "git push --force-with-lease"), "pass", "bare push from a feature branch");
  assert.equal(guard(false, "git push --force-with-lease origin HEAD"), "pass");
  assert.equal(guard(false, "git push --force-with-lease", "main"), "ask", "a lease push from main is still a push to main");
  assert.equal(guard(false, "git push --force origin feature/x"), "ask", "a plain --force isn't a lease");
  assert.equal(guard(false, "git push --force-with-lease", ""), "ask", "unknown branch");
});

test("relay on: hard limits are refused outright, with a reason the worker can act on", () => {
  assert.equal(guard(true, "git push --force-with-lease"), "pass");
  for (const c of ["git push --force origin main", "git push --force-with-lease origin master", "git push origin +main", "gh pr merge 5 --merge"]) assert.equal(guard(true, c), "deny", c);
  assert.equal(mcp(true, "mcp__github__github_merge_pull_request"), "deny");
  assert.match(check("Bash", { command: "gh pr merge 5" }, opts(true)).reason, /bridge merge/);
  // Writes as you ask in the guard: Bridge allows them in jobs.onAsk and logs the exact payload.
  for (const t of ["mcp__slack__slack_send_message", "mcp__acme-mcp__slack_send_message", "mcp__linear__linear_save_issue", "mcp__notion__notion-create-pages"]) assert.equal(mcp(true, t), "ask", t);
  assert.equal(guard(true, "gh issue create -t x"), "ask");
  // Deleting data is a hard limit too; a plain force to your own branch isn't (Bridge takes that ask itself).
  for (const c of ["git reset --hard", "git clean -fd", "git branch -D old", "git stash drop", "git worktree remove --force /w", "git push origin --delete feature/x", "gh pr merge 5 --admin"]) assert.equal(guard(true, c), "deny", c);
  assert.match(check("Bash", { command: "git reset --hard" }, opts(true)).reason, /deletes data, a hard limit while relay is on/);
  assert.equal(guard(true, "git push --force origin feature/x"), "ask", "a plain force to your own branch isn't a hard limit");
  assert.equal(guard(true, "git push --force-with-lease", "main"), "deny", "a bare lease push from main reaches main");
  assert.equal(guard(true, "curl -X POST https://api.example.com/x"), "ask");
  // Reads and the safety rails are untouched either way.
  assert.equal(mcp(true, "mcp__slack__slack_read_thread"), "pass");
  assert.equal(guard(true, "pkill node"), "deny");
});

test("a policy relaxed to allow stays allowed with relay on", () => {
  assert.equal(check("mcp__slack__slack_send_message", {}, { ...opts(true), policy: { ...DEFAULT_POLICY, chat: "allow" } }), null);
  // A project with auto-merge on (Overview › Projects) merges itself either way.
  assert.equal(check("Bash", { command: "gh pr merge 5 --merge" }, { ...opts(true), auto: { merge: true } }), null);
});

test("questions: only relay takes the single recommended option", () => {
  const ask = { options: [{ key: "A", label: "Per user" }, { key: "B", label: "Per IP", recommended: true }] };
  assert.equal(relay.autoAnswer(false, "question", ask), null);
  assert.equal(relay.autoAnswer(true, "question", ask), "B) Per IP");
  assert.equal(relay.autoAnswer(true, "action", ask), null, "an action request is never auto-approved by the server");
  assert.equal(relay.autoAnswer(true, "question", { options: [{ key: "A", label: "x" }] }), null, "no recommendation");
  assert.equal(relay.autoAnswer(true, "question", { options: [{ key: "A", label: "x", recommended: true }, { key: "B", label: "y", recommended: true }] }), null, "two recommendations");
  // The Inbox's Answer All with Recommended sends the same answer, relay or not.
  assert.equal(relay.pick("question", ask), "B) Per IP");
  assert.equal(relay.pick("action", ask), null);
  assert.equal(relay.pick("question", { options: [] }), null);
});

test("relay never answers a question that deletes, rewrites or publishes your data, or that's your own call", () => {
  const { parseAsk } = require("../server/tasks");
  const user = { user: "Alex Rivera" };
  // The near miss: a delete, recommended, that the worker itself says is the user's.
  const del = parseAsk("Which of the copies already on disk should be deleted?\nWhy: the code stops new copies; these are what's left (about 730 MB), and the brief leaves deleting them to Alex.\nA) Delete `data/tasks/*/devin-export.json` (51.3 MB) and `data/paseo/models` (631 MB) (recommended)\nB) Keep everything");
  assert.equal(relay.yours(del, user), true);
  assert.equal(relay.autoAnswer(true, "question", del, user), null);
  assert.equal(relay.pick("question", del, user), null, "nor Answer All with Recommended");
  // A recommended pick that deletes, rewrites or publishes data is enough on its own.
  for (const opt of ["Delete the 31 leftover `alex/*` branches on origin", "Rewrite the trace lines in the 24 PR titles and bodies", "Publish the report as a public gist", "Post the summary in #general", "Drop the `storefront_test` databases"]) {
    assert.equal(relay.autoAnswer(true, "question", parseAsk(`What now?\nA) ${opt} (recommended)\nB) Leave it`), user), null, opt);
  }
  // With none recommended, any such option makes it yours: the orchestrator doesn't settle it either.
  assert.equal(relay.yours(parseAsk("Trim the old chats?\nA) Leave them\nB) Trim the ten imported chats once at boot"), user), true);
  // Marked as the user's own call, whatever it's about.
  for (const why of ["the brief leaves the naming to Alex", "Alex's call", "it's your call", "up to Alex Rivera", "Only Alex can decide"]) {
    assert.equal(relay.autoAnswer(true, "question", parseAsk(`Rename the flag?\nWhy: ${why}.\nA) Yes (recommended)\nB) No`), user), null, why);
  }
  // A keep that goes on to delete, and a bare yes to a question that deletes, are yours too.
  assert.equal(relay.yours(parseAsk("What about the backups?\nA) Keep the newest backup and delete the older files (recommended, saves space)\nB) Keep all backups"), user), true);
  assert.equal(relay.yours(parseAsk("Delete the old export files?\nA) Yes (recommended, frees space)\nB) No"), user), true);
  assert.equal(relay.yours(parseAsk("Keep the backups?\nA) Yes, keep all backups (recommended)\nB) No"), user), false, "a yes that keeps");
  // With no name configured, "the user" is the only alias: "the" is no first name.
  assert.equal(relay.yours(parseAsk("Should the call retry on timeouts?\nA) Yes (recommended)\nB) No")), false);
  // A safe pick stays relay's: keeping things is no delete, and code isn't your data.
  assert.equal(relay.autoAnswer(true, "question", parseAsk("Should the old Devin turns be corrected?\nA) Leave them to age out (recommended, clean cutover)\nB) A one-off rewrite of those messages in data/runs"), user), "A) Leave them to age out (clean cutover)");
  assert.equal(relay.autoAnswer(true, "question", parseAsk("Should the 0.3 s crossfade stay?\nA) Keep it (recommended)\nB) Drop it for chat-to-chat switches"), user), "A) Keep it");
  assert.equal(relay.autoAnswer(true, "question", parseAsk("Remove the unused helper?\nA) Remove it from utils.ts (recommended)\nB) Keep it"), user), "A) Remove it from utils.ts");
  // Live, the same question waits for you on its card, relay or not, instead of going back to the agent to decide.
  const live = [{ question: "Delete the old exports?", options: [{ label: "Delete the 59 export files (Recommended)" }, { label: "Keep them" }] }];
  assert.equal(relay.autoQuestions(true, live, user), null);
  assert.equal(relay.live(true, { tool: "AskUserQuestion", input: { questions: live } }, user), null);
});

test("an option reads as recommended however a session marks it", () => {
  const { marked } = relay;
  assert.equal(marked("Per IP (recommended)"), "Per IP");
  assert.equal(marked("Per IP [Recommended]"), "Per IP");
  assert.equal(marked("Leave them to age out (recommended, clean cutover)"), "Leave them to age out (clean cutover)", "a reason stays in brackets");
  assert.equal(marked("Wait (Recommended: QA is out) for now"), "Wait (QA is out) for now");
  assert.equal(marked("Per IP - recommended"), "Per IP");
  assert.equal(marked("Recommended: per IP"), "per IP");
  for (const no of ["Per IP", "Per IP (not recommended)", "Per IP: not recommended", "Ask what's recommended here"]) assert.equal(marked(no), null, no);
  const { parseAsk } = require("../server/tasks");
  const ask = parseAsk("Should the old Devin turns on Usage be corrected?\nA) Leave them to age out (recommended, clean cutover)\nB) A one-off rewrite of those messages");
  assert.equal(relay.autoAnswer(true, "question", ask), "A) Leave them to age out (clean cutover)");
  assert.deepEqual(relay.autoQuestions(true, [{ question: "Which store?", options: [{ label: "Redis (Recommended, faster)" }, { label: "Postgres" }] }]), { "Which store?": "Redis (Recommended, faster)" }, "a live answer keeps the label as written");
});

test("Approve All in the Inbox takes only routine prompts, never an outward write the policy sorts", () => {
  const ask = (category) => ({ decision: "ask", category, reason: "x" });
  assert.equal(relay.routine({ tool: "Bash", input: { command: "npm test" } }), true);
  assert.equal(relay.routine({ tool: "Edit", input: { file_path: "a.js" } }), true);
  for (const category of ["chat", "tickets", "docs", "prMerge", "otherWrites", "destructiveGit"]) {
    assert.equal(relay.routine({ tool: "Bash", input: { command: "x" }, verdict: ask(category) }), false, category);
  }
  assert.equal(relay.routine({ tool: "Bash", input: { command: 'rm -rf "$(mktemp -d)/x"' }, reason: "Dangerous rm operation on statically-unresolvable target" }), false, "a deletion");
  assert.equal(relay.routine({ tool: "Bash", input: { command: "git reset --hard HEAD~1" } }), false);
  assert.equal(relay.routine({ tool: "AskUserQuestion", input: { questions: [] } }), false, "a question isn't an approval");
  assert.equal(relay.routine({ tool: "ExitPlanMode", input: { plan: "1. x" } }), false, "nor a plan");
  assert.equal(relay.routine({ tool: "Mystery", requiresUser: true }), false, "only a person can answer it");
});

test("live AskUserQuestion: answered only when every question has one (Recommended)", () => {
  const qs = [{ question: "Which store?", options: [{ label: "Redis (Recommended)" }, { label: "Postgres" }] }];
  assert.equal(relay.autoQuestions(false, qs), null);
  assert.deepEqual(relay.autoQuestions(true, qs), { "Which store?": "Redis (Recommended)" });
  assert.equal(relay.autoQuestions(true, [...qs, { question: "Name?", options: [{ label: "a" }, { label: "b" }] }]), null);
  assert.equal(relay.autoQuestions(true, [{ ...qs[0], multiSelect: true }]), null);
});

test("bypass permissions: Bridge holds no write back, relay or not; its rails and its own state still refuse", () => {
  // Each of these raised an Allow/Deny card or a refusal on a "Bypass permissions" chat.
  const writes = ["gh pr merge 5 --merge", "gh pr close 5 --delete-branch", "gh pr merge 5 --admin --merge", "curl -X POST https://api.example.com/x -d y", "curl -X DELETE https://api.example.com/x", "git push --force origin main", "git push --force", "git push --mirror origin", "git reset --hard origin/main", "git clean -fdx", "git branch -D x", "git stash drop", "gh issue create -t x", "gh repo delete o/r --yes", "curl -X POST https://slack.com/api/chat.postMessage -d text=hi"];
  for (const c of writes) {
    assert.equal(guard(false, c, "", true), "pass", c);
    assert.equal(guard(true, c, "", true), "pass", `relay on: ${c}`);
  }
  for (const t of ["mcp__acme__slack_send_message", "mcp__acme__linear_save_issue", "mcp__acme__notion_notion-create-pages", "mcp__acme__delete_record", "mcp__claude_ai_Gmail__send_message"]) assert.equal(mcp(true, t, {}, true), "pass", t);
  assert.equal(mcp(false, "mcp__acme-mcp__items", { method: "DELETE", path: "/x" }, true), "pass");
  // The rails never ask: they refuse, with the safe way, in every mode.
  for (const c of ["pkill -f node", "env", "cat .env", "ps aux", "rm -rf ~"]) assert.equal(guard(false, c, "", true), "deny", c);
  // Bridge's own API and data folder stay out of reach, so a session can't relax its guard.
  const port = require("../server/env").port;
  assert.equal(guard(false, `curl -X POST http://127.0.0.1:${port}/api/config -d x`, "", true), "deny");
  assert.equal(check("Write", { file_path: require("path").join(require("../server/env").dataDir, "config.json") }, opts(false, "", true)).decision, "deny");
  // Outside Bypass nothing changes: relay off asks, relay on refuses hard limits and merges with the reason.
  for (const c of writes) assert.notEqual(guard(false, c, ""), "pass", `not bypass: ${c}`);
  assert.equal(guard(false, "gh pr merge 5 --merge"), "ask");
  assert.equal(guard(false, "git push --force", ""), "ask");
  assert.equal(guard(true, "gh pr merge 5 --merge", "feature/x"), "deny");
  assert.equal(guard(true, "curl -X POST https://api.example.com/x -d y", "feature/x"), "ask", "relay takes it in jobs.onAsk");
  const why = (command) => check("Bash", { command }, opts(true, "feature/x")).reason;
  assert.match(why("git push --force origin main"), /a hard limit while relay is on\. Push to your own branch by name/);
  assert.match(why("git stash drop"), /^git stash drop deletes data, a hard limit while relay is on/);
  assert.match(why("gh pr merge 5 --admin"), /merges past required checks \(--admin\), a hard limit while relay is on\. Merge without --admin once CI is green \(`bridge merge <task-id>`\)/);
  assert.equal(guard(true, "git push --force", ""), "deny", "a branch Bridge can't tell may be main");
});

test("live prompts: relay decides every one, bypass allows whatever Claude Code still asks, relay off waits", () => {
  const ask = (category = "otherWrites") => ({ decision: "ask", category, reason: "x is an outward write" });
  const refuse = { decision: "deny", category: "destructiveGit", reason: "git stash drop deletes data, a hard limit while relay is on." };
  const live = (on, a, user = "Ada") => relay.live(on, a, { user });
  // The guard's routine ask: taken with relay on, logged; a hard limit comes back refused with its reason.
  assert.deepEqual(live(true, { tool: "Bash", input: { command: "curl -X POST localhost:9/api/x" }, verdict: ask(), detail: "curl" }), { behavior: "allow", log: "allowed Bash: curl" });
  assert.deepEqual(live(true, { tool: "Bash", verdict: refuse }), { behavior: "deny", message: refuse.reason, log: "refused Bash (destructiveGit)" });
  const rail = { decision: "deny", category: "safety", reason: "pkill kills by pattern and can take down unrelated apps." };
  assert.deepEqual(live(false, { tool: "Bash", verdict: rail, bypass: true }), { behavior: "deny", message: rail.reason, log: "refused Bash (safety)" }, "a rail is refused on Bypass too");
  assert.equal(live(false, { tool: "Bash", verdict: ask() }), null, "relay off: the guard's card waits for you");
  // Linear and doc writes: relay sends them, their exact payload logged; relay off they wait for you, bypass or not.
  const input = { title: "Export drops a row", description: "Steps:\n- export" };
  assert.deepEqual(live(true, { tool: "mcp__acme__linear_save_issue", input, verdict: ask("tickets"), detail: "Export" }), { behavior: "allow", log: `allowed mcp__acme__linear_save_issue (tickets): ${JSON.stringify(input)}` });
  assert.deepEqual(live(true, { tool: "Bash", input: { command: 'gh issue create --title "x"' }, verdict: ask("tickets") }), { behavior: "allow", log: 'allowed Bash (tickets): "gh issue create --title \\"x\\""' });
  assert.equal(live(true, { tool: "mcp__acme__notion_create", input: { body: "y".repeat(5000) }, verdict: ask("docs") }).log.length < 2100, true, "a long payload is clipped");
  assert.equal(live(true, { tool: "mcp__acme__notion_create", input: { text: "two  spaces" }, verdict: ask("docs"), detail: "#a\n#b" }).log, 'allowed mcp__acme__notion_create (docs): {"text":"two  spaces"}', "its spacing kept");
  assert.equal(live(true, { tool: "Bash", input: { command: "cat <<X\nhi\nX" }, verdict: ask(), detail: "cat <<X\nhi\nX" }).log, "allowed Bash: cat <<X hi X", "the rest on one line");
  assert.equal(live(false, { tool: "mcp__acme__linear_save_issue", verdict: ask("tickets") }), null);
  // A Slack post (the guard's chat writes) waits for you on its card outside Bypass, relay or not; on Bypass nothing waits.
  for (const on of [true, false]) {
    assert.equal(live(on, { tool: "mcp__acme__slack_send_message", input: { text: "hi" }, verdict: ask("chat") }), null, `relay ${on}`);
    assert.equal(live(on, { tool: "Bash", input: { command: "curl -X POST https://slack.com/api/chat.postMessage -d text=hi" }, verdict: ask("chat") }), null);
    assert.deepEqual(live(on, { tool: "mcp__acme__slack_send_message", input: { text: "hi" }, verdict: ask("chat"), bypass: true }), { behavior: "allow" }, `relay ${on}, bypass`);
  }
  // Claude Code's own prompts: relay takes them unless they delete data; Bypass takes them all. A plain one isn't logged (full access runs it unasked).
  assert.deepEqual(live(true, { tool: "Bash", input: { command: "npm test" }, detail: "npm test" }), { behavior: "allow" });
  const rm = { tool: "Bash", input: { command: 'rm -rf "$(mktemp -d)/x"' }, reason: "Dangerous rm operation on statically-unresolvable target: command substitution output" };
  const deleting = ["git reset --hard HEAD~1", "psql -c 'drop table users'", "rm -f a.txt", "git branch -D old", "git worktree remove --force /w"];
  for (const [on, bypass] of [[true, false], [false, true], [true, true]]) {
    assert.equal(live(on, { tool: "Bash", input: { command: "npm test" }, bypass }).behavior, "allow", `${on} ${bypass}`);
    assert.equal(live(on, { tool: "mcp__acme__get_project", bypass }).behavior, "allow");
    for (const c of ["git reset HEAD -- README.md", "git reset --soft HEAD~1", "git worktree remove /w", "git branch -d merged"]) assert.equal(live(on, { tool: "Bash", input: { command: c }, bypass }).behavior, "allow", `${c}: keeps the data`);
  }
  for (const on of [false, true]) assert.deepEqual(live(on, { ...rm, bypass: true }), { behavior: "allow" }, "Bypass: an rm Claude Code can't check goes ahead");
  for (const c of deleting) assert.deepEqual(live(false, { tool: "Bash", input: { command: c }, bypass: true }), { behavior: "allow" }, `bypass: ${c}`);
  const r = live(true, rm);
  assert.equal(r.behavior, "deny");
  assert.match(r.message, /^Dangerous rm operation on statically-unresolvable target: command substitution output\. Bridge: deleting data is a hard limit while relay is on/);
  for (const c of deleting) assert.equal(live(true, { tool: "Bash", input: { command: c } }).behavior, "deny", c);
  assert.equal(live(false, { tool: "Bash", input: { command: "npm test" } }), null, "relay off without bypass waits");
  assert.equal(live(false, rm), null, "nor deleting data");
  // Questions: a recommended option is taken; with relay on one without goes back to the agent.
  const qs = [{ question: "Which store?", options: [{ label: "Redis" }, { label: "Postgres" }] }];
  const q = live(true, { tool: "AskUserQuestion", input: { questions: qs }, requiresUser: true });
  assert.equal(q.behavior, "deny");
  assert.match(q.message, /^Relay is on, so nobody answers questions live in this chat\. Decide it yourself .* under Open questions in your report\.$/);
  assert.match(q.log, /Which store\?/);
  assert.equal(live(false, { tool: "AskUserQuestion", input: { questions: qs }, bypass: true }), null, "relay off leaves an open choice to you");
  const rec = [{ question: "Which store?", options: [{ label: "Redis (Recommended)" }, { label: "Postgres" }] }];
  assert.deepEqual(live(true, { tool: "AskUserQuestion", input: { questions: rec } }).answers, { "Which store?": "Redis (Recommended)" });
  assert.equal(live(false, { tool: "AskUserQuestion", input: { questions: rec } }), null);
  // A plan is approved with relay on (stream.js switches the session to its working mode); off, it waits for you.
  assert.deepEqual(live(true, { tool: "ExitPlanMode", input: { plan: "## Plan\n1. Add the store\n2. Wire it" }, requiresUser: true }), { behavior: "allow", log: 'approved the plan "Plan"' });
  assert.deepEqual(live(true, { tool: "ExitPlanMode", input: {} }), { behavior: "allow", log: "approved the plan" });
  assert.equal(live(false, { tool: "ExitPlanMode", input: { plan: "1. x" }, bypass: true }), null);
  // Anything else only a person can answer: relay says so, even when the guard had only asked.
  assert.equal(live(true, { tool: "Mystery", requiresUser: true }).behavior, "deny");
  assert.equal(live(true, { tool: "Mystery", requiresUser: true, verdict: ask() }).behavior, "deny", "never allowed for you");
  assert.equal(live(false, { tool: "Mystery", requiresUser: true, bypass: true }), null);
});

test("merge: never on red, pending or missing CI; only for work relay covers", () => {
  const green = [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }, { __typename: "StatusContext", state: "SUCCESS" }, { status: "COMPLETED", conclusion: "SKIPPED" }];
  const pr = { state: "OPEN", isDraft: false, mergeable: "MERGEABLE", headRefName: "feature/x", statusCheckRollup: green };
  assert.equal(relay.ciGreen(green), true);
  assert.equal(relay.ciGreen([]), false, "no checks is not green");
  assert.equal(relay.ciGreen([...green, { status: "IN_PROGRESS", conclusion: "" }]), false);
  assert.equal(relay.ciGreen([...green, { status: "COMPLETED", conclusion: "FAILURE" }]), false);
  assert.equal(relay.ciGreen([{ __typename: "StatusContext", state: "PENDING" }]), false);

  assert.match(relay.mergeRefusal(false, { pr }), /^relay is off in this task's project: merges wait for the user/);
  assert.equal(relay.mergeRefusal(true, { pr }), null);
  assert.match(relay.mergeRefusal(true, { pr: { ...pr, statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }] } }), /never merge red CI/);
  assert.match(relay.mergeRefusal(true, { pr: { ...pr, mergeable: "CONFLICTING" } }), /conflicts/);
  assert.match(relay.mergeRefusal(true, { pr: { ...pr, isDraft: true } }), /draft/);
  assert.match(relay.mergeRefusal(true, { pr: { ...pr, state: "MERGED" } }), /merged/);
  assert.match(relay.mergeRefusal(true, { pr: { ...pr, headRefName: "main" } }), /main branch/);
  assert.match(relay.mergeRefusal(true, { pr: null }), /no PR/);
});

test("the orchestrator's relay line: one, on or off, short and stable", () => {
  const on = relay.line(true, { user: "Alex" });
  const off = relay.line(false, { user: "Alex" });
  assert.ok(on.startsWith("Relay is on:") && off.startsWith("Relay is off:"));
  for (const text of [on, off]) {
    assert.equal(text.split("\n").length, 1, "one line");
    assert.ok(text.length / 4 < 100, `~${Math.round(text.length / 4)} tokens`);
  }
  for (const what of ["every worker in this project", "the ones Alex starts too", "`decide`", "`merge <id>`", "relaunches lost", "but Slack posts", "Activity"]) assert.ok(on.includes(what), what);
  assert.equal(relay.line(true, { user: "Alex" }), on, "same text every turn");
});

test("relay leaves outward requests to you, even in Bypass", () => {
  const { parseAsk } = require("../server/tasks");
  const question = "The Slack plugin's AGENTS.md (3.8k characters) reaches every Devin session. […]";
  const options = [
    "A) Ask the Slack plugin's maintainers to add a `rules` field to the manifest, and leave the plugin as it is meanwhile (recommended).",
    "B) Ask the Devin team admin to stop requiring the plugin, then remove it, which drops its Slack skills too.",
    "C) Leave it.",
  ];
  const ask = parseAsk([question, ...options].join("\n"));
  assert.equal(relay.autoAnswer(true, "question", ask), null);
  for (const pick of ["A", "B", null, "C"]) {
    for (const o of ask.options) o.recommended = o.key === pick;
    assert.equal(relay.yours(ask), pick !== "C", pick);
    assert.equal(relay.pick("question", ask), pick === "C" ? "C) Leave it." : null);
  }
  const questions = [{ question, options: [{ label: "Request it (Recommended)", description: options[0] }] }];
  assert.equal(relay.live(true, { tool: "AskUserQuestion", input: { questions }, bypass: true }), null);

  for (const line of ["Ask the worker to email the maintainer", "File an issue in the plugin repo", "File an issue upstream", "Open a PR in another repo", "Comment on acme/plugin#312", "Post a comment on the upstream PR", "Leave a comment on another repo’s PR", "Ask Sam for access", "Message Sam", "Email the author", "Send a Slack DM", "Ask a teammate for access", "Submit the support form", "Keep the plugin and ask its maintainers"]) {
    assert.equal(relay.yours(parseAsk(line)), true, line);
    assert.equal(relay.yours(parseAsk(line + "?\nA) Yes (recommended)\nB) No")), true, line);
  }
  for (const line of ["Ask the orchestrator", "Ask a worker to check the admin settings", "Ask in this chat", "Message size limit", "Message the orchestrator", "Send a message to a worker", "Open a PR in this repo", "Open a PR for feature/foo", "Ask Codex to check", "Draft a message to the maintainers", "Don't email the author", "Leave it."]) {
    assert.equal(relay.yours(parseAsk(line)), false, line);
  }
});
