// Prompt suggestions (server/suggest.js): Claude's own, paused unless its chat
// is on screen with an empty composer; other agents' from one small-model call
// per finished turn, only for such a chat, with secrets taken out. In-process,
// on the stub agent.
const test = require("node:test");
const assert = require("node:assert/strict");
const { until } = require("./scratch");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-suggest-")));
const WORK = path.join(tmp, "work");
fs.mkdirSync(WORK);
const STUB = path.join(__dirname, "stub.js");
Object.assign(process.env, {
  BRIDGE_DATA_DIR: path.join(tmp, "data"),
  BRIDGE_ENV_FILE: path.join(tmp, "none.env"),
  BRIDGE_MCP_HOME: path.join(tmp, "home"),
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude-home"),
  CLAUDE_BIN: STUB,
  CODEX_BIN: STUB,
  CURSOR_AGENT_BIN: STUB,
  DEVIN_BIN: STUB,
  STUB_LOG: path.join(tmp, "stub.log"),
  STUB_SUGGEST: "push it and open the PR",
  ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
});
const store = require("../server/store");
const jobs = require("../server/jobs");
const suggest = require("../server/suggest");
const agents = require("../server/agents");
const bus = require("../server/bus");
test.after(() => process.env.KEEP || fs.rmSync(tmp, { recursive: true, force: true }));

const sent = [];
bus.listen((event, data) => event === "suggestion" && sent.push(data));

const log = () => (fs.existsSync(process.env.STUB_LOG) ? fs.readFileSync(process.env.STUB_LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const logFor = (id) => log().filter((l) => (l.env || {}).BRIDGE_TASK_ID === id);
const pauses = (id) => logFor(id).filter((l) => l.control && l.control.subtype === "set_prompt_suggestions_paused").map((l) => l.control.paused);
const lastReply = (id) => store.loadRun(id).messages.filter((m) => m.role === "assistant").pop();
const oneShots = () => log().filter((l) => l.oneshot);
let n = 0;
function chat(opts = {}) {
  const id = `1799100000.${String(++n).padStart(6, "0")}`;
  const run = store.blankRun(id, { text: "hi" });
  run.opts = { workdir: WORK, ...opts };
  store.saveRun(run);
  return id;
}
async function turn(id, text, config = store.readConfig()) {
  jobs.startFollowup(id, text, { config });
  await until("turn over", () => !jobs.isRunning(id));
}

test("Claude's own suggestion lands on the reply of the chat on screen", async () => {
  const id = chat();
  suggest.setFocus([id]);
  await turn(id, "stub:say=Added the retry.\nstub:suggest=now run the tests");
  await until("kept on the reply", () => lastReply(id).suggestion);
  assert.equal(lastReply(id).suggestion.text, "now run the tests");
  assert.equal(lastReply(id).suggestion.by.agent, "claude");
  assert.deepEqual(sent.filter((s) => s.runId === id).map((s) => s.text), ["now run the tests"]);
  assert.deepEqual(pauses(id), [false], "told once, unpaused, since it's on screen");
  const argv = logFor(id).find((l) => l.argv);
  assert.equal(argv.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION, "true");
  assert.equal(oneShots().length, 0, "no separate model for Claude");
  // Shown, not sent: it never becomes a message of yours.
  assert.ok(!store.loadRun(id).messages.some((m) => m.role === "user" && m.text === "now run the tests"));
});

test("off screen, Claude's suggestions are paused, and resume when the chat comes on screen mid-turn", async () => {
  const id = chat();
  suggest.setFocus([]);
  await turn(id, "stub:suggest=never shown");
  assert.deepEqual(pauses(id), [true]);
  assert.equal(lastReply(id).suggestion, undefined);

  jobs.startFollowup(id, "stub:wait=1\nstub:suggest=shown now", { config: store.readConfig() });
  await until("started", () => pauses(id).length === 2);
  suggest.setFocus([id]);
  await until("turn over", () => !jobs.isRunning(id));
  assert.deepEqual(pauses(id), [true, true, false]);
  assert.equal(lastReply(id).suggestion.text, "shown now");
  suggest.setFocus([]);
});

test("another agent's turn gets one small-model suggestion, only on screen, without secrets", async () => {
  const id = chat({ agent: "codex" });
  suggest.setFocus([]);
  await turn(id, "stub:say=Pushed with token ghp_abcdefghijklmnopqrstuvwxyz0123456789. export API_KEY=hunter22secret\nstub:codexsay=Pushed the branch. Want a PR? Its password=demo-credential-123 is in the env.");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(oneShots().length, 0, "nothing asked for a chat off screen");

  suggest.setFocus([id]);
  await until("suggested", () => lastReply(id).suggestion);
  assert.equal(lastReply(id).suggestion.text, "push it and open the PR");
  assert.equal(lastReply(id).suggestion.by.agent, "codex");
  assert.equal(lastReply(id).suggestion.by.model, "gpt-6-luna");
  const asked = oneShots();
  assert.equal(asked.length, 1);
  const { argv } = asked[0];
  assert.equal(argv[argv.indexOf("-m") + 1], "gpt-6-luna");
  for (const flag of ["--ephemeral", "--ignore-user-config", "shell_tool", "apps", "plugins", "read-only", "--no-subagents"]) assert.ok(argv.includes(flag));
  const [ownPrompts, reply] = asked[0].oneshot.split("The agent's latest reply");
  assert.match(reply, /Pushed the branch\. Want a PR\?/, "from the reply's end");
  assert.doesNotMatch(ownPrompts, /Added the retry/, "other chats stay out");
  assert.match(ownPrompts, /stub:say=Pushed with token/, "and your own prompts");
  assert.doesNotMatch(ownPrompts, /ghp_|hunter22/, "your prompts' secrets stay out");
  assert.doesNotMatch(reply, /demo-credential/, "and the reply's");

  // Once per reply: coming back on screen asks nothing more.
  suggest.setFocus([]);
  suggest.setFocus([id]);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(oneShots().length, 1);

  // The next turn, on screen: asked as it ends.
  await turn(id, "stub:say=Opened the PR.");
  await until("suggested again", () => oneShots().length === 2 && lastReply(id).suggestion);
  suggest.setFocus([]);
});

test("off in Settings: Claude isn't asked and no small model runs", async () => {
  store.writeConfig({ harness: { suggest: false } });
  const config = store.readConfig();
  const a = chat();
  const b = chat({ agent: "codex" });
  suggest.setFocus([a, b]);
  await turn(a, "stub:suggest=not wanted", config);
  await turn(b, "stub:say=done", config);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(lastReply(a).suggestion, undefined);
  assert.equal(lastReply(b).suggestion, undefined);
  assert.deepEqual(pauses(a), []);
  assert.equal(logFor(a).find((l) => l.argv).env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION, undefined);
  assert.equal(oneShots().length, 2);
  store.writeConfig({ harness: { suggest: true } });
  suggest.setFocus([]);
});

for (const [agent, model] of [["cursor", "gpt-5.4-nano-none"], ["devin", "swe-2-flash-medium"]]) {
  test(`${agent} uses its own listed variant once, with a tool veto and a disposable workspace`, async () => {
    const id = chat({ agent });
    const before = oneShots().length;
    await turn(id, "stub:say=Ready");
    suggest.setFocus([id]);
    await until("suggestion saved", () => lastReply(id).suggestion);
    const { text, by } = lastReply(id).suggestion;
    assert.deepEqual([text, by.agent, by.model], [process.env.STUB_SUGGEST, agent, model]);
    assert.equal(oneShots().length, before + 1);
    const { argv, cwd, rules, oneshot } = oneShots().at(-1);
    assert.equal(argv[argv.indexOf("--model") + 1], model);
    assert.match(oneshot, /Use no tools/);
    assert.equal(fs.existsSync(cwd), false);
    if (agent === "cursor") {
      assert.equal(argv[argv.indexOf("--mode") + 1], "ask");
      const hook = rules.hooks.preToolUse[0];
      assert.equal(hook.failClosed, true);
      assert.equal(JSON.parse(require("child_process").execSync(hook.command)).permission, "deny");
    } else {
      assert.equal(rules.hooks.PreToolUse[0].hooks[0].command, "exit 2");
      assert.ok(argv.includes("in-process"));
      assert.equal(argv[argv.indexOf("--respect-workspace-trust") + 1], "false", "Devin runs in a disposable cwd");
      assert.ok(rules.disabled_tools.includes("mcp_call_tool"));
      assert.equal(rules.subagents_enabled, false);
    }
    suggest.setFocus([]);
  });
}

test("old settings are dropped and an expensive-only catalog makes no request", async (t) => {
  store.writeConfig({ harness: { suggestAgent: "claude", suggestModel: "opus" } });
  assert.deepEqual(Object.keys(store.readConfig().harness).filter((k) => k.startsWith("suggest")), ["suggest"]);
  const id = chat({ agent: "codex" });
  await turn(id, "stub:say=Ready");
  const before = oneShots().length;
  const launch = t.mock.method(agents.AGENTS.codex, "bin");
  const models = t.mock.method(agents, "models", async () => [{ id: "auto" }, { id: "gpt-6-astra" }]);
  suggest.setFocus([id]);
  await new Promise(setImmediate);
  assert.equal(models.mock.callCount(), 1);
  assert.equal(launch.mock.callCount(), 0);
  assert.equal(oneShots().length, before);
  assert.equal(lastReply(id).suggestion, undefined);
  suggest.setFocus([]);
});

test("losing focus or disabling during model lookup stops the request", async (t) => {
  const models = t.mock.method(agents, "models", async () => [{ id: "gpt-6-luna" }]);
  const before = oneShots().length;
  for (const disable of [false, true]) {
    const id = chat({ agent: "codex" });
    await turn(id, "stub:say=Ready");
    const launch = t.mock.method(agents.AGENTS.codex, "bin");
    suggest.setFocus([id]);
    if (disable) store.writeConfig({ harness: { suggest: false } });
    else suggest.setFocus([]);
    await new Promise(setImmediate);
    assert.equal(launch.mock.callCount(), 0);
    launch.mock.restore();
    suggest.setFocus([]);
    store.writeConfig({ harness: { suggest: true } });
  }
  assert.equal(models.mock.callCount(), 2);
  assert.equal(oneShots().length, before);
});

test("a turn that ends while its chat's last ask is out gets its own ask after it", async () => {
  const id = chat({ agent: "codex" });
  suggest.setFocus([id]);
  process.env.STUB_ONESHOT_MS = "1500";
  const before = oneShots().length;
  await turn(id, "stub:codexsay=First.");
  await until("the first ask is out", () => oneShots().length === before + 1);
  await turn(id, "stub:codexsay=Second, while it was out.");
  await until("asked again for the second", () => oneShots().length === before + 2);
  delete process.env.STUB_ONESHOT_MS;
  await until("kept on the second reply", () => lastReply(id).suggestion);
  assert.match(lastReply(id).text, /Second/);
  suggest.setFocus([]);
});

test("Claude turns stop suggesting when the setting goes off mid-turn, or when the last app stream closes", async () => {
  const id = chat();
  suggest.setFocus([id]);
  jobs.startFollowup(id, "stub:wait=1", { config: store.readConfig() });
  await until("unpaused", () => pauses(id).length === 1);
  assert.deepEqual(pauses(id), [false]);
  store.writeConfig({ harness: { suggest: false } });
  jobs.pauseSuggestions(id);
  await until("paused: the setting as it is now", () => pauses(id).length === 2);
  assert.deepEqual(pauses(id), [false, true]);
  store.writeConfig({ harness: { suggest: true } });
  jobs.pauseSuggestions(id);
  await until("unpaused again", () => pauses(id).length === 3);
  assert.deepEqual(pauses(id), [false, true, false]);

  // The app's stream: when the last one closes, nothing is on screen.
  const { EventEmitter } = require("events");
  const req = new EventEmitter();
  const res = Object.assign(new EventEmitter(), { writeHead() {}, write() {}, writableLength: 0 });
  bus.subscribe(req, res);
  req.emit("close");
  assert.equal(suggest.shown(id), false);
  await until("paused once no app is connected", () => pauses(id).length === 4);
  assert.deepEqual(pauses(id), [false, true, false, true]);
  await until("turn over", () => !jobs.isRunning(id));
});

test("secrets go before anything reaches a model, lowercase too, and across the reply's cut", () => {
  assert.doesNotMatch(suggest.scrub("password=demo-credential-123 api_key: demo-credential-123 Token=demo-credential-123"), /demo-credential/);
  const tail = "demo-credential-123 " + "z ".repeat(990);
  assert.equal(tail.length, 2000);
  const p = suggest.promptFor({ runId: "x", messages: [] }, { text: `API_KEY=${tail}` });
  assert.doesNotMatch(p, /demo-credential/);
});

test("a model's NONE and quotes", () => {
  assert.equal(suggest.tidy("NONE"), "");
  assert.equal(suggest.tidy(' "rebase and push" '), "rebase and push");
});

const ASKED = "Start on the export ticket, spin up a worker and reassign it to me.";

test("Claude's suggestion of a prompt already sent in the chat is dropped", async () => {
  const id = chat();
  suggest.setFocus([id]);
  await turn(id, `${ASKED}\nstub:say=Started.`);
  await turn(id, `stub:say=Worker is on it.\nstub:suggest=Ok, start on the export ticket then: spin up a worker and reassign it to me`);
  const repeat = lastReply(id).id;
  // The same process answers in order: once the next turn's lands, the first was heard.
  await turn(id, "stub:say=Tests pass.\nstub:suggest=open the PR");
  await until("the next one kept", () => lastReply(id).suggestion);
  assert.equal(store.loadRun(id).messages.find((m) => m.id === repeat).suggestion, undefined);
  assert.equal(lastReply(id).suggestion.text, "open the PR");
  suggest.setFocus([]);
});

test("another agent's repeat is dropped, and its list of next steps feeds the next ask", async (t) => {
  t.after(() => (process.env.STUB_SUGGEST = "push it and open the PR"));
  const id = chat({ agent: "codex" });
  suggest.setFocus([id]);
  process.env.STUB_SUGGEST = `ok, start on the export ticket, spin up a worker and reassign it to me`;
  let before = oneShots().length;
  await turn(id, `${ASKED}\nstub:codexsay=Started.`);
  await until("asked", () => oneShots().length === before + 1);
  const first = lastReply(id).id;

  // A JSON answer: its list is kept on the reply; a message already sent gives way to the first open step.
  process.env.STUB_SUGGEST = '```json\n{"next": ["Reassign the export ticket to me and spin up a worker", "add a changelog line"], "message": "start on the export ticket, spin up a worker and reassign it to me"}\n```';
  before = oneShots().length;
  await turn(id, "stub:codexsay=The worker is on it.");
  await until("kept", () => lastReply(id).suggestion);
  assert.equal(store.loadRun(id).messages.find((m) => m.id === first).suggestion, undefined, "the plain repeat kept nothing");
  assert.equal(lastReply(id).suggestion.text, "add a changelog line");
  assert.deepEqual(lastReply(id).next, ["Reassign the export ticket to me and spin up a worker", "add a changelog line"]);

  process.env.STUB_SUGGEST = '{"next": [], "message": "merge it"}';
  await turn(id, "stub:codexsay=Added the line.");
  await until("asked with the list", () => lastReply(id).suggestion);
  const asked = oneShots().at(-1).oneshot;
  assert.match(asked, /Open steps before this reply:\n- Reassign the export ticket to me and spin up a worker\n- add a changelog line/);
  assert.match(asked, /never suggest these again/);
  assert.equal(lastReply(id).suggestion.text, "merge it");
  assert.deepEqual(lastReply(id).next, []);
  suggest.setFocus([]);
});

test("a repeat is a long prompt said again; short follow-ups and other asks are not", () => {
  const run = { messages: [{ role: "user", text: "Ok, start on 412 then. Spin up a worker and reassign the ticket to me." }, { role: "user", text: "Could you check why the nightly report wasn't posted today in the channel?" }, { role: "user", text: "run the tests" }] };
  assert.equal(suggest.repeated(run, "Ok, keep it in Todo for now. Let's start on 412 then. Spin up a worker and reassign the ticket to me."), true);
  assert.equal(suggest.repeated(run, "run the tests"), false, "too short to judge");
  assert.equal(suggest.repeated(run, "posted it in the channel, check now"), false);
  assert.equal(suggest.repeated(run, "open the PR for the retry fix and ask for review"), false);
});

test("a model's answer: JSON with its list, or plain text alone", () => {
  assert.deepEqual(suggest.parse('{"next": ["a", 3, " b  c "], "message": "`go`"}'), { next: ["a", "b c"], text: "go" });
  assert.deepEqual(suggest.parse("rebase and push"), { next: null, text: "rebase and push" });
  assert.deepEqual(suggest.parse('{"next": [], "message": "NONE"}'), { next: [], text: "" });
});

test("the small model sees the chat's task list and running background tasks; a done item is never offered", () => {
  const plan = require("../server/plan");
  const id = "t-suggest-work";
  plan.op(id, "set", ["Fix the header", "Open the PR", "Write the changelog"]);
  plan.op(id, "done", ["1"]);
  plan.op(id, "start", ["2"]);
  const run = { runId: id, messages: [{ role: "assistant", id: "m1", text: "Fixed it.", tasks: [{ id: "bg1", type: "bash", command: "npm test", status: "running", startedAt: Date.now() - 3 * 60000 }, { id: "bg0", type: "bash", command: "npm run build", status: "completed" }] }] };
  const p = suggest.promptFor(run, run.messages[0]);
  assert.match(p, /The chat's task list \(1\/3 done\)\. Still open:\n- \[in progress\] Open the PR\n- Write the changelog\nDone \(never suggest these\):\n- Fix the header/);
  assert.match(p, /Background tasks still running:\n- bash npm test \(running 3m\)$/m);
  assert.doesNotMatch(p, /npm run build/, "only what still runs");
  assert.equal(suggest.stale(run, "fix the header please"), true);
  assert.equal(suggest.stale(run, "open the PR"), false);
  assert.equal(suggest.stale(run, "check the header"), false, "one word of it isn't the item");
  assert.doesNotMatch(suggest.promptFor({ runId: "t-no-list", messages: [] }, { text: "x" }), /The chat.s task list|Background tasks still running/, "nothing to say, nothing said");
});

test("Claude's suggestion of an item its task list has done is dropped", async () => {
  const id = chat();
  require("../server/plan").fold(id, { todos: [{ content: "Rename the export button", status: "completed" }] });
  suggest.setFocus([id]);
  await turn(id, "stub:say=Renamed.\nstub:suggest=rename the export button");
  const done = lastReply(id).id;
  await turn(id, "stub:say=Tests pass.\nstub:suggest=open the PR");
  await until("the next one kept", () => lastReply(id).suggestion);
  assert.equal(store.loadRun(id).messages.find((m) => m.id === done).suggestion, undefined);
  suggest.setFocus([]);
});
