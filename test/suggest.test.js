// Prompt suggestions (server/suggest.js): Claude's own, paused unless its chat
// is on screen with an empty composer; other agents' from one small-model call
// per finished turn, only for such a chat, with secrets taken out. In-process,
// on the stub agent.
const test = require("node:test");
const assert = require("node:assert/strict");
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
  STUB_LOG: path.join(tmp, "stub.log"),
  STUB_SUGGEST: "push it and open the PR",
  ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
});
const store = require("../server/store");
const jobs = require("../server/jobs");
const suggest = require("../server/suggest");
const bus = require("../server/bus");
test.after(() => process.env.KEEP || fs.rmSync(tmp, { recursive: true, force: true }));

const sent = [];
bus.listen((event, data) => event === "suggestion" && sent.push(data));

async function until(what, ok) {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(ok(), what);
}
const log = () => fs.readFileSync(process.env.STUB_LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l));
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
  await turn(id, "stub:say=Pushed with token ghp_abcdefghijklmnopqrstuvwxyz0123456789. Want a PR? export API_KEY=hunter22secret");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(oneShots().length, 0, "nothing asked for a chat off screen");

  suggest.setFocus([id]);
  await until("suggested", () => lastReply(id).suggestion);
  assert.equal(lastReply(id).suggestion.text, "push it and open the PR");
  assert.equal(lastReply(id).suggestion.by.agent, "claude");
  assert.equal(lastReply(id).suggestion.by.model, "haiku");
  const asked = oneShots();
  assert.equal(asked.length, 1);
  assert.ok(asked[0].argv.includes("haiku") && asked[0].argv.includes("--tools"), "a small model with no tools");
  assert.match(asked[0].oneshot, /Want a PR\?/, "from the reply's end");
  assert.match(asked[0].oneshot, /stub:say=Pushed/, "and your own prompts");
  assert.doesNotMatch(asked[0].oneshot, /ghp_|hunter22/);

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

test("a model's NONE and quotes", () => {
  assert.equal(suggest.tidy("NONE"), "");
  assert.equal(suggest.tidy(' "rebase and push" '), "rebase and push");
});
