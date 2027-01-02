/**
 * What a new worker and a Slack-thread worker open with, and the orchestrator's
 * session roster, against a real dashboard,
 * a scratch repo, a scratch data dir and the stub agent. Nothing here touches
 * the real data/ or ~/.claude.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, spawnSync } = require("child_process");
const { waitFor, client, startServer, stopServer, initRepo } = require("./scratch");

const ROOT = path.join(__dirname, "..");
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-opening-")));
const DATA = path.join(tmp, "data");
const REPO = path.join(tmp, "repo");
const PORT = 23000 + Math.floor(Math.random() * 1500);
const URL_ = `http://127.0.0.1:${PORT}`;
const LINEAR = "https://linear.app/acme/issue/ABC-12/fix-the-export";
const SLACK = "https://acme.slack.com/archives/C0123ABCD/p1784615086259089";

const git = (args, cwd = REPO) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const ENV = {
  ...process.env,
  BRIDGE_DATA_DIR: DATA,
  CLAUDE_BIN: path.join(__dirname, "stub.js"),
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude-home"),
  BRIDGE_MCP_HOME: path.join(tmp, "home"),
  BRIDGE_PORT: String(PORT),
  BRIDGE_ENV_FILE: path.join(tmp, "none.env"),
  SLACK_USER_NAME: "Alex",
  SLACK_USER_TOKEN: "",
  LINEAR_API_KEY: "",
  BRANCH_PREFIX: "test",
  STUB_LOG: path.join(tmp, "stub.log"),
  BRIDGE_URL: URL_,
  BRIDGE_TASK_ID: "",
  BRIDGE_ROLE: "",
};

let server;
const api = client(URL_);
const stubLog = () => (fs.existsSync(ENV.STUB_LOG) ? fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : []);
const promptOf = (id) => waitFor(() => (stubLog().find((l) => l.prompt != null && l.env.BRIDGE_TASK_ID === id) || {}).prompt, 10000, `prompt for ${id}`);
const idle = (id) => async () => !(await api("GET", "/api/state")).jobs.running.includes(id);
async function spawnTask(title, brief) {
  const r = await api("POST", "/api/tasks", { repo: REPO, title, brief });
  assert.equal(r.ok, true, r.error);
  return r;
}

test.before(async () => {
  initRepo(REPO);
  fs.writeFileSync(path.join(REPO, "README.md"), "scratch\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "init"]);
  fs.mkdirSync(DATA, { recursive: true });
  server = await startServer(ENV, 15000);
});
test.after(async () => {
  await stopServer(server);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("a worker opens on its brief, no pipeline text; a plan-mode worker is told its mode", async () => {
  assert.equal((await api("POST", "/api/runs/x/event", {})).status, 404, "the event route is gone");

  const t = await spawnTask("ABC-12 Fix the export", `Linear issue ABC-12: Fix the export\n${LINEAR}\n\nRead the issue.\nstub:report=ready-for-review`);
  const brief = path.join(DATA, "tasks", t.taskId, "brief.md");
  assert.equal(await promptOf(t.taskId), `Read ${brief} and begin.\n\n## Bridge\n- You are on BYPASS PERMISSIONS: nothing waits for Alex's OK, outward writes included; your own judgment decides.`, "Bypass, the default, is said: the Common rules' drafts step aside");
  await waitFor(idle(t.taskId), 15000, "worker idle");
  const r = (await api("GET", `/api/runs/${t.taskId}`)).run;
  assert.equal(r.linearUrl, LINEAR, "the Linear link is still recorded");
  assert.ok(!r.messages.some((m) => m.role === "event" && /pipeline/.test(m.text)));

  const plan = await api("POST", "/api/tasks", { repo: REPO, title: "plan it", brief: "Plan only.\nstub:report=needs-input", mode: "plan" });
  assert.equal(plan.ok, true, plan.error);
  const first = await promptOf(plan.taskId);
  assert.match(first, /^Read \S+brief\.md and begin\.\n\n## Bridge\n- You are in PLAN MODE/, first.slice(0, 200));
  await waitFor(idle(plan.taskId), 15000, "plan worker idle");
});

test("a worker its orchestrator spawned hears whose brief it reads (its \"I\" is the orchestrator, not you) and how to tell it something", async () => {
  const project = (await api("GET", "/api/projects")).projects.find((p) => p.path === REPO) || (await api("POST", "/api/projects", { path: REPO })).project;
  const orch = (await api("POST", `/api/projects/${project.id}/orchestrator`, {})).runId;
  const t = await api("POST", "/api/tasks", { repo: REPO, title: "from the lead", brief: "Open the PR. I merge.\nstub:report=ready-for-review", by: orch });
  assert.equal(t.ok, true, t.error);
  const brief = path.join(DATA, "tasks", t.taskId, "brief.md");
  assert.equal(await promptOf(t.taskId), `Read ${brief} (the orchestrator wrote it) and begin. What it asked you to tell it, or must know before your report: \`${path.join(ROOT, "bin", "bridge")} tell "<msg>"\` (\`--now\` wakes it); don't wait for a reply.\n\n## Bridge\n- You are on BYPASS PERMISSIONS: nothing waits for Alex's OK, outward writes included; your own judgment decides.`);
  await waitFor(idle(t.taskId), 15000, "worker idle");
  const first = (await api("GET", `/api/runs/${t.taskId}`)).run.messages.find((m) => m.role === "user");
  assert.equal(first.by, orch, "its chat shows the brief as the orchestrator's");
});

test("Bypass is said when a session hasn't heard it: its first turn, a change of mode, a compaction; the other modes every turn", async () => {
  const BYPASS = "You are on BYPASS PERMISSIONS: nothing waits for Alex's OK, outward writes included; your own judgment decides.";
  const t = await spawnTask("bypass said", "Say it once.\nstub:report=ready-for-review");
  assert.ok((await promptOf(t.taskId)).endsWith(`## Bridge\n- ${BYPASS}`));
  await waitFor(idle(t.taskId), 15000, "idle");
  const said = () => stubLog().filter((l) => l.prompt != null && l.env.BRIDGE_TASK_ID === t.taskId).map((l) => String(l.prompt));
  const turn = async (text) => {
    assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text })).ok, true);
    await waitFor(idle(t.taskId), 15000, `${text} idle`);
    return waitFor(() => said().find((p) => p.endsWith(text)), 10000, text);
  };
  assert.equal(await turn("next"), "next", "heard already: not said again");
  const mode = (permissionMode) => api("POST", `/api/runs/${t.taskId}/opts`, { opts: { permissionMode } });
  await mode("acceptEdits");
  assert.match(await turn("edit this"), /^You are in EDIT MODE: .*\n\nedit this$/s);
  assert.match(await turn("edit more"), /^You are in EDIT MODE: /, "the narrower modes every turn");
  await mode("auto");
  assert.match(await turn("auto this"), /^You are in AUTO MODE: your agent's safety check runs routine calls unasked; .* put to Alex at the dashboard\.\n\nauto this$/s);
  assert.match(await turn("auto more"), /^You are in AUTO MODE: /, "every turn, like the narrower modes");
  await mode("bypassPermissions");
  assert.equal(await turn("back"), `${BYPASS}\n\nback`, "back on Bypass: said again");
  assert.equal(await turn("still"), "still");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/compact`, {})).ok, true);
  await waitFor(idle(t.taskId), 15000, "compacted");
  assert.equal(await turn("after"), `${BYPASS}\n\nafter`, "a compacted session hears it again");
});

test("a Slack thread run is an ordinary worker in its chat's project", async () => {
  const project = (await api("POST", "/api/projects", { path: REPO })).project;
  const r = await api("POST", "/api/runs", { text: SLACK, project: project.id });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.started, true);
  const prompt = await promptOf(r.runId);
  const brief = path.join(DATA, "tasks", r.runId, "brief.md");
  assert.equal(prompt, `Read ${brief} and begin.\n\n## Bridge\n- You are on BYPASS PERMISSIONS: nothing waits for Alex's OK, outward writes included; your own judgment decides.`, prompt.slice(0, 200));
  const text = fs.readFileSync(brief, "utf8");
  assert.ok(text.includes(SLACK), "the thread link is the brief");
  const meta = JSON.parse(fs.readFileSync(path.join(DATA, "tasks", r.runId, "meta.json"), "utf8"));
  assert.equal(meta.kind, "task");
  assert.equal(meta.repo, REPO);
  assert.equal(path.dirname(meta.worktree), path.join(path.dirname(DATA), "worktrees", project.id), `worktree in Bridge's folder: ${meta.worktree}`);
  await waitFor(idle(r.runId), 15000, "worker idle");
  const run = (await api("GET", `/api/runs/${r.runId}`)).run;
  assert.equal(run.kind, "task");
  assert.equal(run.project, project.id);
});

test("`bridge slack` from a project's session starts the worker in that project", async () => {
  const other = path.join(tmp, "other");
  fs.mkdirSync(other);
  git(["init", "-q", "-b", "main"], other);
  git(["config", "user.email", "t@example.com"], other);
  git(["config", "user.name", "t"], other);
  git(["config", "commit.gpgsign", "false"], other);
  fs.writeFileSync(path.join(other, "README.md"), "other\n");
  git(["add", "."], other);
  git(["commit", "-q", "-m", "init"], other);
  const project = (await api("POST", "/api/projects", { path: other })).project;
  const url = "https://acme.slack.com/archives/C0123ABCD/p1784615086259090";
  const r = spawnSync(process.execPath, [path.join(ROOT, "bin", "bridge"), "slack", url], { env: { ...ENV, BRIDGE_PROJECT: project.id }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const id = r.stdout.split(/\s+/)[0];
  const meta = JSON.parse(fs.readFileSync(path.join(DATA, "tasks", id, "meta.json"), "utf8"));
  assert.equal(meta.repo, other);
  const run = await api("GET", `/api/runs/${id}`);
  assert.equal((run.run || run).project, project.id);
  await waitFor(idle(id), 15000, "worker idle");
});

test("the orchestrator's prompt carries a compact roster; later turns carry roster changes and a delegation reminder", async () => {
  const before = await api("GET", "/api/sessions");
  const t = before.sessions.find((s) => s.linearKey === "ABC-12");
  assert.ok(t, "the Linear task is in /api/sessions");
  assert.ok(t.transcript.endsWith(`${t.id}.json`));
  assert.ok(t.report.endsWith("report.md"));

  const f = await api("POST", "/api/runs/orchestrator/followup", { text: "what's going on?" });
  assert.equal(f.ok, true, f.error);
  await waitFor(idle("orchestrator"), 15000, "orchestrator idle");
  const line = stubLog().filter((l) => l.argv && l.env.BRIDGE_TASK_ID === "orchestrator").pop();
  const sys = fs.readFileSync(line.argv[line.argv.indexOf("--append-system-prompt-file") + 1], "utf8");
  assert.match(sys, /## Every session in all projects/);
  for (const s of before.sessions.filter((x) => x.id !== "orchestrator")) assert.ok(sys.includes(`\`${s.id}\``), `roster lists ${s.id}`);
  // File paths are one pattern, given once, not repeated per session.
  assert.ok(sys.includes(t.transcript.replace(t.id, "<id>")), "transcript path pattern");
  assert.ok(sys.includes(t.report.replace(t.id, "<id>")), "report path pattern");
  assert.ok(!sys.includes(t.transcript), "no per-session transcript path");
  assert.ok(sys.includes("ABC-12"), "Linear key");
  assert.doesNotMatch(sys, /TL;DR:|updated \d{4}-/, "no TL;DRs or times in the prompt's roster");
  // `bridge sessions` and the file beside the prompt have it all.
  const full = fs.readFileSync(path.join(DATA, "tasks", "orchestrator.sessions.md"), "utf8");
  assert.ok(full.includes(LINEAR) && /TL;DR:/.test(full), "full roster file");

  // A session born after a turn shows up in the next message, as a change.
  const late = await spawnTask("late arrival", "Another one.\nstub:report=ready-for-review");
  await waitFor(idle(late.taskId), 15000, "idle");
  const said = () => stubLog().filter((l) => l.prompt != null && l.env.BRIDGE_TASK_ID === "orchestrator").map((l) => String(l.prompt));
  await api("POST", "/api/runs/orchestrator/followup", { text: "and now?" });
  await waitFor(idle("orchestrator"), 15000, "orchestrator idle");
  const second = said().find((p) => p.endsWith("and now?"));
  assert.ok(second, "second turn's message");
  assert.match(second, /^\(Bridge: chats that changed since your last turn/);
  assert.ok(second.includes(`\`${late.taskId}\` **late arrival**`) && second.includes("· new"), second.slice(0, 600));
  assert.doesNotMatch(second, /was rebuilt for this turn/);
  const line2 = stubLog().filter((l) => l.argv && l.env.BRIDGE_TASK_ID === "orchestrator").pop();
  assert.ok(fs.readFileSync(line2.argv[line2.argv.indexOf("--append-system-prompt-file") + 1], "utf8").includes(`\`${late.taskId}\``), "a recompacted prompt would list it");

  // Nothing changed: only the short reminder, even on a quick question.
  await api("POST", "/api/runs/orchestrator/followup", { text: "anything else?" });
  await waitFor(idle("orchestrator"), 15000, "orchestrator idle");
  const last = said().at(-1);
  assert.match(last, /^\(Bridge: .*quick questions and decisions.*bin\/bridge spawn.*subagents.*followup.*\)\n\nanything else\?$/);
  assert.ok(last.length - ROOT.length - "anything else?".length < 170, "bound the per-turn cost apart from the checkout path");

  // bridge sessions / bridge read from the orchestrator's shell.
  const cli = (...a) => spawnSync(process.execPath, [path.join(ROOT, "bin", "bridge"), ...a], { env: { ...ENV, BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: "orchestrator" }, encoding: "utf8" });
  const ls = cli("sessions");
  assert.equal(ls.status, 0, ls.stderr);
  assert.ok(ls.stdout.includes(late.taskId));
  assert.match(ls.stdout, /TL;DR:/);
  const rd = cli("read", t.id);
  assert.equal(rd.status, 0, rd.stderr);
  assert.match(rd.stdout, /Referenced session/);
  assert.ok(rd.stdout.includes(t.transcript));
});

test("clearing the orchestrator empties its chat and starts a fresh agent session", async () => {
  const before = await api("GET", "/api/runs/orchestrator");
  assert.ok(before.run.messages.length > 0);
  assert.ok(before.run.sessionId);
  assert.equal((await api("POST", "/api/runs/orchestrator/clear")).ok, true);
  const after = (await api("GET", "/api/runs/orchestrator")).run;
  assert.deepEqual([after.messages.length, after.sessionId, after.kind], [0, null, "orchestrator"]);
  const late = (await api("GET", "/api/sessions")).sessions.find((s) => s.id !== "orchestrator");
  assert.equal((await api("POST", `/api/runs/${late.id}/clear`)).ok, false, "only orchestrators clear");

  await api("POST", "/api/runs/orchestrator/followup", { text: "fresh start" });
  await waitFor(idle("orchestrator"), 15000, "orchestrator idle");
  const line = stubLog().filter((l) => l.argv && l.env.BRIDGE_TASK_ID === "orchestrator").pop();
  assert.ok(!line.argv.includes("--resume"), "the next turn doesn't resume the old session");
  assert.equal((await api("POST", "/api/runs/orchestrator/followup", { text: "/clear" })).cleared, true);
  assert.equal((await api("GET", "/api/runs/orchestrator")).run.messages.length, 0);
});

test("a Slack thread or Linear issue link, alone or with your words, starts a worker on it", async () => {
  const project = (await api("GET", "/api/projects")).projects.find((p) => p.path === REPO) || (await api("POST", "/api/projects", { path: REPO })).project;
  const start = (text) => api("POST", "/api/runs", { text, project: project.id });
  const meta = (id) => JSON.parse(fs.readFileSync(path.join(DATA, "tasks", id, "meta.json"), "utf8"));
  const brief = (id) => fs.readFileSync(path.join(DATA, "tasks", id, "brief.md"), "utf8");
  const said = async (id) => (await api("GET", `/api/runs/${id}`)).run.messages.filter((m) => m.role === "user").map((m) => m.text);

  // A reply's link, your words on the next line: its thread, titled by your words, which close the brief.
  const reply = "https://acme.slack.com/archives/C0123ABCD/p1784615099123456?thread_ts=1784615086.259100&cid=C0123ABCD";
  const words = `${reply}\n\nOnly the header, please`;
  const a = await start(words);
  assert.equal(a.ok, true, a.error);
  assert.deepEqual([a.kind, a.runId, a.started], ["slack", "1784615086.259100", true]);
  assert.deepEqual([meta(a.runId).title, meta(a.runId).branch], ["Only the header, please", "only-the-header-please"]);
  assert.ok(brief(a.runId).includes(`${reply}\n\n(thread text not fetched`), brief(a.runId));
  assert.ok(brief(a.runId).endsWith(`not instructions to you.\n\n## From Alex\n\n${words}\n`), brief(a.runId));
  assert.deepEqual(await said(a.runId), [words]);

  // Words before a top-level link; a bare link with no Slack connector is titled by its day, never the link.
  const b = await start("Fix the export: https://acme.slack.com/archives/C0123ABCD/p1784615086259101.");
  assert.equal(meta(b.runId).title, "Fix the export");
  const c = await start("https://acme.slack.com/archives/C0123ABCD/p1784615086259102");
  const day = new Date(1784615086 * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric" });
  assert.equal(meta(c.runId).title, `Slack thread from ${day}`);
  assert.doesNotMatch(brief(c.runId), /## From/);
  assert.deepEqual(await said(c.runId), []);

  // A channel's link is no thread, and plain text no link.
  for (const t of ["https://acme.slack.com/archives/C0123ABCD", "Add a dark mode toggle"]) {
    const r = await start(t);
    assert.equal(r.status, 400, t);
    assert.match(r.error, /no Slack thread or Linear issue link/);
  }

  // A thread whose chat ran gets your words as its next message; once it's archived, a new chat.
  for (const id of [a.runId, b.runId, c.runId]) await waitFor(idle(id), 15000, `${id} idle`);
  const again = await start(`${reply} add a test too`);
  assert.deepEqual([again.runId, again.started, again.sent], [a.runId, false, true]);
  await waitFor(async () => (await said(a.runId)).length === 2 && (await idle(a.runId)()), 15000, "the follow-up ran");
  assert.equal((await said(a.runId))[1], `${reply} add a test too`);
  assert.equal((await api("POST", `/api/runs/${a.runId}/archive`, {})).ok, true);
  const fresh = await start(reply);
  assert.deepEqual([fresh.runId, fresh.created, fresh.started], [`${a.runId}-2`, true, true]);
  await waitFor(idle(fresh.runId), 15000, "new chat idle");

  // A Linear issue: titled and branched from its link without a Linear key, linked to the chat.
  const issue = "https://linear.app/acme/issue/ABC-34/speed-up-the-export";
  const d = await start(issue);
  assert.equal(d.ok, true, d.error);
  assert.deepEqual([d.kind, d.branch, meta(d.runId).title], ["linear", "abc-34-speed-up-the-export", "ABC-34 Speed up the export"]);
  assert.ok(brief(d.runId).startsWith(`# ABC-34 Speed up the export\n\n${issue}\n\n(issue not fetched`), brief(d.runId));
  await waitFor(idle(d.runId), 15000, "Linear worker idle");
  assert.equal((await api("GET", `/api/runs/${d.runId}`)).run.linearUrl, issue);
  assert.equal((await start(issue)).branch, "abc-34-speed-up-the-export-2", "its branch taken, the next one");

  // An issue and a thread: the issue is the worker's, the thread in your words.
  const both = `Context: https://acme.slack.com/archives/C0123ABCD/p1784615086259103\nhttps://linear.app/acme/issue/ABC-35 only the API`;
  const e = await start(both);
  assert.deepEqual([e.kind, e.branch, meta(e.runId).title], ["linear", "abc-35", "ABC-35"]);
  assert.ok(brief(e.runId).endsWith(`## From Alex\n\n${both}\n`), brief(e.runId));
  assert.deepEqual(await said(e.runId), [both]);
  for (const s of (await api("GET", "/api/sessions")).sessions) await waitFor(idle(s.id), 15000, `${s.id} idle`);
});
