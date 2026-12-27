// The data layer's file surfaces: the git arguments a new worktree is made with.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-store-")));
process.env.HOME = path.join(tmp, "home");
process.env.BRIDGE_DATA_DIR = path.join(tmp, "data");
process.env.BRIDGE_ENV_FILE = path.join(tmp, "none.env");
const tasks = require("../server/tasks");
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("a base branch can't smuggle a flag into git fetch", async () => {
  const repo = path.join(tmp, "git");
  fs.mkdirSync(repo);
  const git = (...a) => execFileSync("git", a, { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x");
  git("remote", "add", "origin", repo);
  await assert.rejects(tasks.createWorktree({ repo, branch: "b1", from: "origin/--upload-pack=touch" }), /bad base branch/);
});

test("at boot, a turn the last server process was streaming ends stopped with what it had", () => {
  const store = require("../server/store");
  const run = store.blankRun("cut-off", { action: "running" });
  run.pendingAsk = { id: "a1", msgId: "m2", tool: "Bash" };
  run.messages = [
    { id: "m1", role: "assistant", state: "done", text: "earlier", steps: [{ kind: "text", text: "earlier" }] },
    { id: "m0", role: "assistant", state: "done", text: "spawned a build", tasks: [{ id: "bg0", type: "bash", status: "running" }] },
    {
      id: "m2",
      role: "assistant",
      state: "running",
      text: "half a repl",
      steps: [
        { kind: "text", text: "half a repl", streaming: true },
        { kind: "steer", text: "also this", state: "sent" },
        { kind: "tool", name: "Bash", ask: { id: "a1", state: "pending" } },
      ],
      tasks: [{ id: "t1", status: "running" }, { id: "t2", status: "completed" }],
    },
  ];
  store.saveRun(run);
  const before = store.loadRun("cut-off").updatedAt;
  store.settleInterrupted();
  const after = store.loadRun("cut-off");
  const m = after.messages[2];
  assert.equal(after.messages[1].tasks[0].status, "stopped", "a background command under a finished turn died too");
  assert.equal(after.messages[1].state, "done");
  assert.equal(m.state, "stopped");
  assert.equal(m.text, "half a repl");
  assert.equal(m.steps[0].text, "half a repl");
  assert.equal(m.steps[0].streaming, undefined);
  assert.equal(m.steps[1].state, "unread");
  assert.equal(m.steps[2].ask.state, "cancelled");
  assert.deepEqual(m.tasks.map((t) => t.status), ["stopped", "completed"]);
  assert.equal(after.messages[0].state, "done");
  assert.equal(after.pendingAsk, undefined);
  assert.equal(after.action, "error");
  assert.equal(after.updatedAt, before, "a restart marks nothing unread");
  const s = store.listRunSummaries().find((x) => x.runId === "cut-off");
  assert.equal(s.live, false);
  assert.equal(s.awaiting, false);
});

test("the unread dot lights only once a turn has ended with something new", () => {
  const store = require("../server/store");
  const unread = () => store.listRunSummaries().find((x) => x.runId === "dot").unread;
  const run = store.blankRun("dot", { action: "running" });
  run.messages = [{ id: "m1", role: "assistant", state: "running", text: "working", steps: [{ kind: "tool", name: "Bash" }] }];
  store.saveRun(run);
  assert.equal(unread(), false, "a tool call mid-turn lights nothing");
  run.action = "done";
  run.messages[0].state = "done";
  store.saveRun(run);
  assert.equal(unread(), true, "the ended turn is there to read");
  const at = store.loadRun("dot").updatedAt;
  const stamp = store.runStamp("dot");
  assert.equal(store.markSeen("dot"), true, "its dot went out");
  assert.equal(unread(), false, "opening it clears the dot");
  assert.equal(store.loadRun("dot").updatedAt, at, "seeing a chat isn't activity: the sidebar keeps its order");
  assert.equal(store.runStamp("dot"), stamp, "nor a rewrite of its run file");
  assert.equal(store.markSeen("dot"), false, "nothing new: nothing to clear");
});

test("the Inbox files are capped by dropping closed items, never an open one", () => {
  const open = tasks.addDecision({ taskId: "t-old", kind: "question", text: "Still waiting: CSV or JSON?" }).decision;
  const todo = tasks.addTodo({ key: "dismissed:d-old", text: "Rotate the key?", taskId: "t-old", kind: "question", decisionId: "d-old" }).todo;
  for (let i = 0; i < 510; i++) {
    const d = tasks.addDecision({ taskId: `t-${i}`, kind: "question", text: `q ${i}` }).decision;
    tasks.updateDecision(d.id, { state: "answered" });
    tasks.addTodo({ key: `k-${i}`, text: `t ${i}` });
    tasks.doneTodo(`k-${i}`);
  }
  assert.ok(tasks.openDecisions().some((d) => d.id === open.id), "the old open question is still in the Inbox");
  assert.ok(tasks.todos().some((t) => t.key === todo.key && !t.done), "the old open to-do too");
  assert.ok(tasks.decisions().length <= 500 && tasks.todos().length <= 500);
});

test("Undo reopens the to-do you ticked off, never one a report dropped or an archive closed", () => {
  tasks.addTodo({ key: "todo:t-undo:a", text: "Rotate the token", taskId: "t-undo", kind: "todo" });
  tasks.doneTodo("todo:t-undo:a");
  assert.equal(tasks.reopenTodo("todo:t-undo:a").done, false);
  assert.ok(tasks.todos().some((t) => t.key === "todo:t-undo:a" && !t.done), "open again");
  assert.throws(() => tasks.reopenTodo("todo:t-undo:a"), /already open/);
  tasks.reportTodos("t-undo", []);
  assert.throws(() => tasks.reopenTodo("todo:t-undo:a"), /no ticked-off to-do/, "dropped by its report");
  tasks.addTodo({ key: "todo:t-undo:b", text: "Sign in again", taskId: "t-undo", kind: "todo" });
  tasks.closeTaskTodos("t-undo");
  assert.throws(() => tasks.reopenTodo("todo:t-undo:b"), /no ticked-off to-do/, "closed with its chat");
  // Ticked off first, then its report dropped it or its chat was archived: Undo still can't bring it back.
  tasks.reportTodos("t-undo2", ["Rotate the token"]);
  const key = tasks.todoKey("t-undo2", "Rotate the token");
  tasks.doneTodo(key);
  tasks.reportTodos("t-undo2", []);
  assert.throws(() => tasks.reopenTodo(key), /no ticked-off to-do/, "ticked off, then dropped");
  tasks.reportTodos("t-undo3", ["Sign in again"]);
  const key3 = tasks.todoKey("t-undo3", "Sign in again");
  tasks.doneTodo(key3);
  tasks.closeTaskTodos("t-undo3");
  assert.throws(() => tasks.reopenTodo(key3), /no ticked-off to-do/, "ticked off, then archived");
});

test("moving a chat that ran on another agent keeps its folder, like a Claude one", () => {
  const store = require("../server/store");
  const projects = require("../server/projects");
  const repo = path.join(tmp, "other-repo");
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const p = projects.add({ path: repo, name: "Other" });
  const run = store.blankRun("codex-chat");
  run.opts = { agent: "codex", workdir: tmp };
  run.agentSessions = { codex: "th-1" };
  store.saveRun(run);
  store.setProject("codex-chat", p.id);
  assert.equal(store.loadRun("codex-chat").opts.workdir, tmp, "its session lives there");
  const fresh = store.blankRun("never-ran");
  store.saveRun(fresh);
  store.setProject("never-ran", p.id);
  assert.equal(store.loadRun("never-ran").opts.workdir, repo);
});

test("config.json keeps only the harness settings that differ from the defaults", () => {
  const store = require("../server/store");
  const file = store.PATHS.config;
  const stored = () => JSON.parse(fs.readFileSync(file, "utf8")).harness;
  store.writeConfig({ harness: { mcpWaitSec: 60, mcp: { orchestrator: "all" } } });
  assert.deepEqual(stored(), { mcpWaitSec: 60, mcp: { orchestrator: "all" } });
  assert.equal(store.readConfig().harness.mcp.worker, "all", "a role left alone follows the default");
  store.writeConfig({ harness: { mcpWaitSec: 30, mcp: { orchestrator: "none", worker: "all" }, policy: {} } });
  assert.equal(stored(), undefined, "back on the defaults: nothing stored");
  assert.deepEqual(store.readConfig().harness.mcp, { orchestrator: "none", worker: "all" });
  // A file that holds every default (as older versions wrote it) sheds them on
  // the next save, and a stray top-level key or a retired setting goes with them.
  const defaults = store.readConfig().harness;
  fs.writeFileSync(file, JSON.stringify({ reply: false, harness: { ...defaults, mcpWaitSec: 60, slackWatch: "triage", policy: { chat: "allow" } } }));
  store.writeConfig({ followup: { model: "opus" } });
  assert.deepEqual(stored(), { mcpWaitSec: 60, policy: { chat: "allow" } });
  assert.equal(store.readConfig().reply, undefined, "a key writeConfig doesn't know is dropped");
  fs.rmSync(file);
});

test("links set by hand add PRs, hide automatic ones and override the Linear issue", () => {
  const store = require("../server/store");
  const gh = "https://github.com/acme/web/pull";
  const run = store.blankRun("linked", { prUrl: `${gh}/1/files`, linearUrl: "https://linear.app/acme/issue/WEB-1" });
  store.saveRun(run);
  const summary = () => store.runSummary("linked");
  assert.deepEqual(summary().prUrls, [`${gh}/1`]);
  store.setLinks("linked", { prs: [`${gh}/2`, `${gh}/2#discussion`], hidden: [`${gh}/1`], linear: "https://linear.app/acme/issue/WEB-9" });
  assert.deepEqual(summary().prUrls, [`${gh}/2`], "added once, the automatic one hidden");
  assert.equal(summary().prUrl, `${gh}/2`);
  assert.equal(summary().linearUrl, "https://linear.app/acme/issue/WEB-9");
  store.setLinks("linked", { linear: "" });
  assert.equal(summary().linearUrl, "", "removed by hand");
  assert.deepEqual(summary().prUrls, [`${gh}/1`], "back to the work's own PR");
  store.setLinks("linked", {});
  assert.equal(summary().linearUrl, "https://linear.app/acme/issue/WEB-1", "reset follows the work again");
  assert.equal(store.loadRun("linked").links, undefined);
  assert.throws(() => store.setLinks("linked", { linear: "WEB-1" }), /must be a URL/);
});

test("an orchestrator runs on its project's orchestrator pick, other chats on their own over its workers'", () => {
  const store = require("../server/store");
  const config = { followup: { agent: "claude", model: "opus", agentModel: "swe-2-max" } };
  const orch = { runId: "orchestrator", kind: "orchestrator", project: "default", opts: { agent: "devin", agentModel: "swe-2.1", model: "haiku" } };
  const chat = { runId: "c1", project: "default", opts: { agent: "cursor" } };
  const pick = (run) => { const o = store.jobOpts(config, run); return [o.agent, o.model, o.agentModel]; };
  assert.deepEqual(pick(orch), ["claude", "opus", "swe-2-max"], "a stale pin on the orchestrator is ignored");
  assert.deepEqual(pick(chat), ["cursor", "opus", ""], "another agent never takes Settings' model");
  fs.mkdirSync(process.env.BRIDGE_DATA_DIR, { recursive: true });
  const file = path.join(process.env.BRIDGE_DATA_DIR, "default.json");
  fs.writeFileSync(file, JSON.stringify({ agents: { orchestrator: { agent: "codex", model: "gpt-5" }, worker: { agent: "devin" } } }));
  assert.deepEqual(pick(orch), ["codex", "opus", "gpt-5"], "the orchestrator's agent and model");
  assert.deepEqual(pick({ runId: "c2", project: "default" }), ["devin", "opus", ""], "an unpinned chat runs on the workers' agent, on its own default model");
  assert.deepEqual(pick({ runId: "c3", project: "default", opts: { agent: "devin", agentModel: "swe-2.1" } }), ["devin", "opus", "swe-2.1"]);
  fs.writeFileSync(file, JSON.stringify({ agents: { worker: { agent: "claude", model: "sonnet" } } }));
  assert.deepEqual(pick({ runId: "c4", project: "default" }), ["claude", "sonnet", "swe-2-max"]);
  assert.deepEqual(pick(orch), ["claude", "opus", "swe-2-max"], "the orchestrator follows Settings until it has its own");
  assert.deepEqual(pick(null), ["claude", "opus", "swe-2-max"], "Settings' default is unchanged");
  // An agent picked with no model is that agent's own default (its Default row), even Settings' agent.
  const onCodex = { followup: { agent: "codex", model: "opus", agentModel: "gpt-5" } };
  fs.writeFileSync(file, JSON.stringify({ agents: { worker: { agent: "codex" } } }));
  assert.equal(store.jobOpts(onCodex, { runId: "c5", project: "default" }).agentModel, "", "Codex's own default, not Settings' gpt-5");
  fs.writeFileSync(file, JSON.stringify({}));
  assert.equal(store.jobOpts(onCodex, { runId: "c5", project: "default" }).agentModel, "gpt-5", "no pick: Settings'");
  // A chat that names its agent but no model for it (a worker from before) keeps what it ran.
  fs.writeFileSync(file, JSON.stringify({ agents: { worker: { agent: "codex", model: "gpt-6-luna" } } }));
  const old = { runId: "c6", kind: "task", project: "default", opts: { agent: "codex" } };
  assert.equal(store.jobOpts(config, old).agentModel, "", "never the workers' model");
  assert.equal(store.jobOpts(onCodex, old).agentModel, "gpt-5", "Settings' for the same agent, as before");
  assert.equal(store.jobOpts(config, old, { fresh: true }).agentModel, "gpt-6-luna", "one being made now takes it");
  fs.rmSync(file);
});

test("a project's one agent from before each role had its own becomes both roles', with its orchestrator's model", () => {
  const store = require("../server/store");
  const projects = require("../server/projects");
  const data = process.env.BRIDGE_DATA_DIR;
  fs.mkdirSync(data, { recursive: true });
  const repo = path.join(tmp, "migrated");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  const file = path.join(data, "projects.json");
  const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  fs.writeFileSync(file, JSON.stringify([{ id: "mig", name: "mig", path: repo, agent: "devin", relay: true }, { id: "plain", name: "plain", path: path.join(tmp, "git") }]));
  fs.writeFileSync(path.join(data, "default.json"), JSON.stringify({ name: "Home", agent: "cursor" }));
  const run = store.blankRun("orchestrator-mig", {});
  run.kind = "orchestrator";
  run.opts = { workdir: repo, model: "opus", agentModel: "claude-opus-5.5" };
  store.saveRun(run);
  projects.migrateAgents();
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(raw[0], { id: "mig", name: "mig", path: repo, relay: true, agents: { orchestrator: { agent: "devin", model: "claude-opus-5.5" }, worker: { agent: "devin" } } });
  assert.deepEqual(raw[1], { id: "plain", name: "plain", path: path.join(tmp, "git") }, "one without an agent is left alone");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data, "default.json"), "utf8")), { name: "Home", agents: { orchestrator: { agent: "cursor" }, worker: { agent: "cursor" } } });
  assert.deepEqual([store.jobOpts({}, store.loadRun("orchestrator-mig")).agent, store.jobOpts({}, store.loadRun("orchestrator-mig")).agentModel], ["devin", "claude-opus-5.5"]);
  const stamp = fs.statSync(file).mtimeMs;
  projects.migrateAgents();
  assert.equal(fs.statSync(file).mtimeMs, stamp, "once");
  // On Settings' agent, its model went along before, and still does now that a role's lone agent runs its own default.
  const saved = fs.existsSync(store.PATHS.config) ? fs.readFileSync(store.PATHS.config, "utf8") : null;
  store.writeConfig({ followup: { agent: "devin", agentModel: "swe-2.1" } });
  fs.writeFileSync(path.join(data, "default.json"), JSON.stringify({ name: "Home", agent: "devin" }));
  projects.migrateAgents();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data, "default.json"), "utf8")).agents, { orchestrator: { agent: "devin", model: "swe-2.1" }, worker: { agent: "devin", model: "swe-2.1" } });
  if (saved === null) fs.rmSync(store.PATHS.config);
  else fs.writeFileSync(store.PATHS.config, saved);
  fs.rmSync(path.join(data, "default.json"));
  fs.rmSync(path.join(data, "runs", "orchestrator-mig.json"));
  if (before === null) fs.rmSync(file);
  else fs.writeFileSync(file, before);
});

test("New task's text: the issue or thread link it starts a worker on, and your words beside it", () => {
  const { linkIn } = require("../server/store");
  const slack = "https://acme.slack.com/archives/C0123ABCD/p1784615099123456?thread_ts=1784615086.259100&cid=C0123ABCD";
  const issue = "https://linear.app/acme/issue/web-131/rate-limit-search#comment-1";
  assert.deepEqual(linkIn(slack), { kind: "slack", url: slack, words: "", title: "" });
  assert.deepEqual(linkIn(`Only the header: ${slack}.`), { kind: "slack", url: slack, words: `Only the header: ${slack}.`, title: "Only the header" });
  assert.deepEqual(linkIn(`${issue}\n\nsee ${slack}`), { kind: "linear", url: issue, key: "WEB-131", slug: "rate-limit-search", words: `${issue}\n\nsee ${slack}`, title: "see" });
  assert.equal(linkIn(`${slack}\n\n[Attached image, read it with your file tool: /tmp/a.png]`).title, "", "a file is no title");
  for (const none of ["https://acme.slack.com/archives/C0123ABCD", "https://linear.app/acme/project/checkout", "fix the header", ""]) assert.equal(linkIn(none), null, none);
});
