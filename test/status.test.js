/**
 * A chat's status, issue and PRs (server/status.js), in-process on scratch
 * data with fixture feeds: each rule in order, Linear's states in Bridge's
 * words, the issue key's sources, and every PR a chat links in one list.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-status-")));
Object.assign(process.env, { BRIDGE_DATA_DIR: path.join(tmp, "data"), BRIDGE_ENV_FILE: path.join(tmp, "none.env"), BRIDGE_DEMO: "" });

const store = require("../server/store");
const tasks = require("../server/tasks");
const status = require("../server/status");
const projects = require("../server/projects");
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const GH = "https://github.com/acme/web/pull";
const LINEAR = "https://linear.app/acme/issue";
const pr = (n, o = {}) => ({ url: `${GH}/${n}`, number: n, state: "OPEN", draft: false, issueKey: "", ...o });
const issue = (key, state, stateType, prs = []) => ({ key, state, stateType, prs });
/** A worker chat that has run: its run file, and its task meta's status and branch. */
function chat(id, { meta = {}, plan, ...run } = {}) {
  store.saveRun({ ...store.blankRun(id), kind: "task", action: "acted", messages: [{ id: "m1", role: "assistant", text: "done", state: "done" }], ...run });
  tasks.writeMeta(id, { kind: "task", title: run.title || id, status: "ready-for-review", branch: "", ...meta });
  // Its task list (server/plan.js).
  if (plan) require("../server/plan").fold(id, { todos: plan.map((x) => ({ content: x.text, status: x.status })) });
  return () => store.runSummary(id);
}
const feeds = ({ pulls = [], issues = [] } = {}) => {
  status.feed("pulls", { login: "", mine: pulls.filter((p) => p.state === "OPEN"), merged: pulls.filter((p) => p.state === "MERGED"), closed: pulls.filter((p) => p.state === "CLOSED"), review: [] });
  status.feed("linear", { issues });
};

test("Linear's states in Bridge's words", () => {
  const word = (state, type) => status.fromLinear(issue("WEB-1", state, type));
  assert.equal(word("In Review", "started"), "review");
  assert.equal(word("Code Review", "started"), "review");
  assert.equal(word("In Progress", "started"), "progress");
  assert.equal(word("QA", "started"), "progress");
  for (const [name, type] of [["Todo", "unstarted"], ["Backlog", "backlog"], ["Triage", "triage"]]) assert.equal(word(name, type), "progress", name);
  for (const [name, type] of [["Done", "completed"], ["Canceled", "canceled"], ["Duplicate", "duplicate"]]) assert.equal(word(name, type), "done", name);
  assert.deepEqual(status.STATUSES, ["needs", "progress", "review", "done"], "the board's order after Pinned");
});

test("the issue a chat is about: a hand-set link, its own link, its branch, its title, its first message", () => {
  const key = (s) => status.issueKey({ kind: "task", project: "default", links: {}, ...s });
  assert.equal(key({ linearUrl: `${LINEAR}/web-12/some-slug` }), "WEB-12");
  assert.equal(key({ task: { branch: "alex/web-31-rate-limit" } }), "WEB-31");
  assert.equal(key({ task: { branch: "fix-header-2" } }), "", "a branch that names none");
  assert.equal(key({ task: { title: "WEB-7 Checkout" } }), "WEB-7");
  assert.equal(key({ text: `/fetch ${LINEAR}/WEB-131/fix-checkout please` }), "WEB-131", "the first message's Linear link");
  assert.equal(key({ links: { linear: "" }, task: { title: "WEB-7 Checkout" } }), "", "removed by hand: nothing else counts");
  assert.equal(key({ links: { linear: `${LINEAR}/WEB-9` }, task: { title: "WEB-7 Checkout" } }), "WEB-9", "set by hand wins");
  projects.update(projects.DEFAULT, { linear: "none" });
  assert.equal(key({ task: { title: "WEB-7 Checkout" } }), "", "a project off Linear has no issues");
  projects.update(projects.DEFAULT, { linear: "" });
});

test("every PR a chat links, once: its own, yours that name its issue, the issue's attachments, less the removed", () => {
  const s = chat("prs", { text: `${LINEAR}/WEB-50/x`, prUrl: `${GH}/1` });
  feeds({ pulls: [pr(2, { issueKey: "WEB-50" }), pr(3, { issueKey: "WEB-50", state: "MERGED" }), pr(9, { issueKey: "WEB-51" })], issues: [issue("WEB-50", "In Progress", "started", [`${GH}/4`, `${GH}/2/`])] });
  assert.deepEqual(s().prUrls, [`${GH}/1`, `${GH}/2`, `${GH}/3`, `${GH}/4`]);
  assert.equal(s().prUrl, `${GH}/1`);
  store.setLinks("prs", { hidden: [`${GH}/1`, `${GH}/3#discussion`] });
  assert.deepEqual(s().prUrls, [`${GH}/2`, `${GH}/4`], "a removed one stays off, however it was linked");
  // An imported chat with no PR of its own still has its issue's: the sidebar row reads it too.
  const imported = chat("imported", { text: `/fetch ${LINEAR}/WEB-50/x`, meta: { status: "imported" } });
  assert.equal(imported().prUrl, `${GH}/2`);
  // One account's read adds to what's known; a read of all of them replaces it.
  status.feed("pulls", { login: "someone", mine: [pr(8, { issueKey: "WEB-50" })], review: [], merged: [] });
  assert.ok(imported().prUrls.includes(`${GH}/2`) && imported().prUrls.includes(`${GH}/8`));
  feeds();
  assert.deepEqual(imported().prUrls, [], "nothing left in the feeds, nothing linked");
});

test("the rules in order: archived, your pick, asking, running, landed, needs you, Linear, the PR, the rest", () => {
  feeds({ pulls: [pr(10), pr(11, { state: "MERGED" }), pr(12, { draft: true }), pr(13, { state: "CLOSED" })], issues: [issue("WEB-60", "In Review", "started"), issue("WEB-61", "Done", "completed"), issue("WEB-62", "Todo", "unstarted")] });
  const is = (s, want, from = "", why = "") => assert.deepEqual([s().status, s().statusFrom], [want, from], `${s().runId} ${why}`);

  is(chat("open-pr", { prUrl: `${GH}/10` }), "review");
  is(chat("draft-pr", { prUrl: `${GH}/12` }), "review");
  is(chat("working-pr", { prUrl: `${GH}/10`, action: "running" }), "progress");
  is(chat("merged-pr", { prUrl: `${GH}/11`, meta: { status: "needs-input" } }), "done", "", "landed beats a report that's out of date");
  is(chat("closed-pr", { prUrl: `${GH}/13` }), "done");
  is(chat("blocked", { prUrl: `${GH}/10`, meta: { status: "blocked" } }), "needs");
  is(chat("no-pr", {}), "done", "", "ready for review with no PR of its own: nothing left for it to do");
  is(chat("unread-pr", { prUrl: `${GH}/99` }), "progress", "", "an unread PR is not proof of completion");
  is(chat("plain", { action: "pending", sessionId: "s1", meta: { status: "" } }), "needs", "", "it ran, and nothing says it's done");
  is(chat("never-run", { action: "pending", messages: [], meta: { status: "" } }), "done");

  // An open worker PR takes precedence over Linear until it lands.
  is(chat("in-review", { linearUrl: `${LINEAR}/WEB-60`, prUrl: `${GH}/11` }), "review", "linear");
  is(chat("linear-done", { linearUrl: `${LINEAR}/WEB-61`, prUrl: `${GH}/10`, meta: { status: "needs-input" } }), "needs");
  is(chat("todo", { linearUrl: `${LINEAR}/WEB-62`, meta: { status: "idle" } }), "progress", "linear");
  is(chat("linked-blocked", { linearUrl: `${LINEAR}/WEB-60`, meta: { status: "needs-input" } }), "needs");
  is(chat("not-in-feed", { linearUrl: `${LINEAR}/WEB-70`, prUrl: `${GH}/10` }), "review", "", "an issue the feed doesn't have: its own work decides");

  // Asking and running beat Linear while they last.
  const asking = chat("asking", { linearUrl: `${LINEAR}/WEB-61`, pendingAsk: { id: "a1", summary: "Which store?" } });
  is(asking, "needs");
  const running = chat("running", { linearUrl: `${LINEAR}/WEB-60`, action: "running" });
  is(running, "progress");
  assert.equal(running().statusAuto, "progress");

  // Your pick holds over everything but archiving; Automatic is what it would be.
  store.setStatus("running", "done");
  assert.deepEqual([running().status, running().statusFrom, running().statusAuto], ["done", "manual", "progress"]);
  store.setStatus("running", "");
  is(running, "progress");
  store.setStatus("in-review", "needs");
  store.setArchived("in-review", true);
  is(() => store.runSummary("in-review"), "done");
  assert.throws(() => store.setStatus("open-pr", "doing"), /unknown status/);
  assert.equal(store.runSummary("in-review").linearState, "In Review", "Linear's own name rides along");
});

test("a chat whose every open ask is a question relay holds waits on relay, not on you", () => {
  feeds({ pulls: [pr(30)] });
  const is = (s, want, why) => assert.equal(s().status, want, why);
  projects.update(projects.DEFAULT, { relay: true });
  const asked = chat("relay-asked", { meta: { status: "needs-input" } });
  const q = tasks.addDecision({ taskId: "relay-asked", kind: "question", text: "Per key or per IP?\nA) Per key\nB) Per IP", fromReport: true }).decision;
  is(asked, "needs", "not held yet: the Inbox has it");
  tasks.holdDecisions([q.id], "orchestrator");
  is(asked, "progress", "the orchestrator settles it, and the work goes on once it does");
  const withPr = chat("relay-pr", { prUrl: `${GH}/30`, meta: { status: "needs-input" } });
  tasks.holdDecisions([tasks.addDecision({ taskId: "relay-pr", kind: "question", text: "Rename the flag?", fromReport: true }).decision.id], "orchestrator");
  is(withPr, "review", "its open PR decides, as for any chat not waiting on you");
  const other = tasks.addDecision({ taskId: "relay-asked", kind: "question", text: "Keep the old route?", fromReport: true }).decision;
  is(asked, "needs", "one ask relay doesn't hold is yours");
  tasks.updateDecision(other.id, { state: "dismissed" });
  is(asked, "progress");
  projects.update(projects.DEFAULT, { relay: false });
  is(asked, "needs", "relay off: what it held is yours");
  projects.update(projects.DEFAULT, { relay: true });
  tasks.releaseDecisions("orchestrator");
  is(asked, "needs", "released, it's in Needs you");
  is(chat("relay-blocked", { meta: { status: "blocked" } }), "needs", "nothing open at all is still a report that needs you");
  projects.update(projects.DEFAULT, { relay: false });
});

test("a worker stays in review until the last PR lands, even when Linear is done", () => {
  const first = pr(31, { state: "MERGED" });
  const worker = chat("two-prs", { meta: { prUrl: first.url, prUrls: [first.url, pr(32).url] }, linearUrl: `${LINEAR}/WEB-31` });
  const issues = [issue("WEB-31", "Done", "completed")];
  feeds({ pulls: [pr(31), pr(32)], issues });
  assert.equal(worker().status, "review");
  feeds({ pulls: [first, pr(32)], issues });
  assert.equal(worker().status, "review");
  assert.equal(worker().prUrl, pr(32).url);
  feeds({ pulls: [first], issues });
  assert.equal(worker().status, "progress");
  feeds({ pulls: [first, pr(32, { state: "MERGED" })], issues });
  assert.equal(worker().status, "done");
  const planned = chat("follow-up", { prUrl: first.url, plan: [{ text: "Verify", status: "pending" }] });
  assert.equal(planned().status, "progress");
  feeds({ pulls: [pr(31)], issues });
  assert.equal(planned().status, "review", "a reopened PR goes back into review");
});

test("an issue's other PR does not put a worker's unfinished plan in review", () => {
  feeds({ pulls: [pr(33)], issues: [issue("WEB-33", "Todo", "unstarted", [pr(33).url])] });
  const worker = chat("plan-only", { linearUrl: `${LINEAR}/WEB-33`, plan: [{ text: "Build", status: "pending" }] });
  assert.equal(worker().prUrl, pr(33).url);
  assert.equal(worker().status, "progress");
});

test("a feed that moves a chat's status tells the app; one that moves nothing stays quiet", () => {
  const bus = require("../server/bus");
  const heard = [];
  const off = bus.listen((name) => heard.push(name));
  chat("moves", { prUrl: `${GH}/20` });
  feeds({ pulls: [pr(20)] });
  heard.length = 0;
  feeds({ pulls: [pr(20)] });
  assert.ok(!heard.includes("runs"), "same feed, nothing sent");
  feeds({ pulls: [pr(20, { state: "MERGED" })] });
  assert.ok(heard.includes("runs"), "merged: the runs go out again");
  assert.equal(store.runSummary("moves").status, "done");
  off();
});

test("a worker whose worktree is being made is In Progress; one whose worktree couldn't be made needs you", () => {
  feeds();
  const setting = chat("t-setup-pending", { action: "pending", messages: [{ id: "m1", role: "user", text: "go" }], setup: "pending", meta: { status: "new" } });
  assert.equal(setting().status, "progress");
  const failed = chat("t-setup-failed", { action: "error", messages: [{ id: "m1", role: "user", text: "go" }], setup: "failed", meta: { status: "new" } });
  assert.equal(failed().status, "needs");
});
