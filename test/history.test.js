/**
 * server/history.js: each agent's own chat history (Claude Code, Codex,
 * Cursor, Devin) listed and turned into Bridge transcripts. Fixtures live in
 * a scratch home; nothing reads the real ~/.claude and friends.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-history-")));
process.env.BRIDGE_HISTORY_HOME = home;
const history = require("../server/history");
const { writeFixtures } = require("./fixtures");

test.before(() => writeFixtures(home));
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test("lists every agent's chats newest first, with what you asked and where", () => {
  const { chats, counts } = history.list({});
  assert.strictEqual(counts.claude, 1, "the sidechain-only file and the empty one aren't chats");
  assert.strictEqual(counts.codex, 1);
  const claude = chats.find((c) => c.agent === "claude");
  assert.strictEqual(claude.title, "Fix the CSV export", "a custom title wins over the first prompt");
  assert.strictEqual(claude.prompt, "/fetch the CSV export drops its last row", "slash commands read as you typed them");
  assert.strictEqual(claude.cwd, path.join(home, "repo"));
  const codex = chats.find((c) => c.agent === "codex");
  assert.strictEqual(codex.prompt, "Why is the export slow?", "injected context isn't the prompt");
  assert.strictEqual(counts.cursor, 1);
  assert.strictEqual(counts.devin, 1);
  assert.strictEqual(chats.find((c) => c.agent === "cursor").title, "Run the tests");
  assert.strictEqual(chats.find((c) => c.agent === "devin").title, "Upgrade the SDK");
  for (let i = 1; i < chats.length; i++) assert.ok(chats[i - 1].updatedAt >= chats[i].updatedAt, "newest first");
  assert.strictEqual(history.list({ q: "csv export" }).chats.length, 1, "search matches every word");
});

test("Claude Code: turns, thinking, tools with their results; reminders and sidechains left out", () => {
  const t = history.read("claude", "11111111-1111-4111-8111-111111111111");
  assert.strictEqual(t.cwd, path.join(home, "repo"));
  assert.deepStrictEqual(t.messages.map((m) => m.role), ["user", "assistant", "event", "user", "assistant"]);
  const [, a1, compacted, fix] = t.messages;
  assert.deepStrictEqual(a1.steps.map((s) => s.kind), ["thinking", "tool", "text", "tool", "note", "text"], "a background command's end is a note in the turn it carries on");
  assert.strictEqual(a1.steps[4].text, "Background command finished", "a long command is left out of it");
  assert.strictEqual(a1.text, "CI is green.");
  assert.deepStrictEqual([compacted.phase, compacted.text], ["compacted", "Conversation compacted"]);
  assert.strictEqual(fix.text, "Fix it", "the editor's note on a prompt comes off");
  assert.strictEqual(a1.steps[1].name, "Bash");
  assert.strictEqual(a1.steps[1].detail, "wc -l export.csv");
  assert.strictEqual(a1.steps[1].result, "41 export.csv");
  assert.strictEqual(a1.steps[1].resultLines, 1);
  assert.strictEqual(a1.agent, "claude");
  assert.strictEqual(a1.model, "claude-opus-5-5");
  assert.strictEqual(a1.state, "done");
  assert.ok(!JSON.stringify(t.messages).includes("system-reminder"));
  assert.ok(!JSON.stringify(t.messages).includes("subagent says"));
  assert.ok(!JSON.stringify(t.messages).includes("task-notification"));
});

test("Codex: messages, function calls and their output", () => {
  const t = history.read("codex", "22222222-2222-4222-8222-222222222222");
  assert.deepStrictEqual(t.messages.map((m) => m.role), ["user", "assistant"]);
  const tool = t.messages[1].steps.find((s) => s.kind === "tool");
  assert.strictEqual(tool.name, "shell");
  assert.strictEqual(tool.detail, "ls src");
  assert.strictEqual(tool.result, "export.js");
  assert.strictEqual(t.messages[1].steps.at(-1).text, "The export reads the file twice.");
  assert.strictEqual(t.model, "gpt-6");
});

test("Cursor and Devin: read out of their SQLite stores", () => {
  const c = history.read("cursor", "33333333-3333-4333-8333-333333333333");
  assert.deepStrictEqual(c.messages.map((m) => m.role), ["user", "assistant"]);
  assert.strictEqual(c.messages[0].text, "Run the tests", "the <user_query> wrapper comes off");
  const tool = c.messages[1].steps.find((s) => s.kind === "tool");
  assert.deepStrictEqual([tool.name, tool.detail, tool.result], ["Shell", "npm test", "12 passing"]);
  const d = history.read("devin", "quiet-harbor");
  assert.deepStrictEqual(d.messages.map((m) => m.role), ["user", "assistant"]);
  assert.strictEqual(d.messages[0].text, "Upgrade the SDK");
  const dt = d.messages[1].steps.find((s) => s.kind === "tool");
  assert.deepStrictEqual([dt.name, dt.result, dt.ok], ["exec", "added 1 package", true]);
  assert.ok(!JSON.stringify(d.messages).includes("dead branch"), "only the session's main chain");
});

test("a resumed Cursor chat's stored mode is set to the chat's: Run Everything doesn't outlast the turn that asked for it", () => {
  const id = "33333333-3333-4333-8333-333333333333";
  const db = path.join(home, ".cursor", "chats", "0123456789abcdef0123456789abcdef", id, "store.db");
  const { DatabaseSync } = require("node:sqlite");
  const meta = () => {
    const conn = new DatabaseSync(db);
    const v = String(conn.prepare("select value from meta where key = '0'").get().value);
    conn.close();
    const m = JSON.parse(Buffer.from(v, "hex").toString("utf8"));
    return [m.mode, m.approvalMode, m.isRunEverything, m.name];
  };
  assert.strictEqual(history.cursorMode(id, "run-everything"), true);
  assert.deepStrictEqual(meta(), ["default", "unrestricted", true, "New Agent"], "the rest of the row stays");
  assert.strictEqual(history.cursorMode(id, "run-everything"), false, "nothing to write when it already matches");
  assert.strictEqual(history.cursorMode(id, "allowlist"), true);
  assert.deepStrictEqual(meta(), ["default", "allowlist", false, "New Agent"]);
  history.cursorMode(id, "plan");
  assert.deepStrictEqual(meta().slice(0, 3), ["plan", "allowlist", false]);
  history.cursorMode(id, "ask");
  assert.strictEqual(meta()[0], "search", "Cursor stores Ask as search");
  history.cursorMode(id, "auto-review");
  assert.deepStrictEqual(meta().slice(0, 3), ["default", "allowlist", false], "--auto-review raises it where the classifier is on");
  const conn = new DatabaseSync(db);
  conn.prepare("update meta set value = 'not json' where key = '0'").run();
  conn.close();
  assert.throws(() => history.cursorMode(id, "allowlist"), "a row it can't read isn't taken as already set");
  assert.strictEqual(history.cursorMode("no-such-chat", "allowlist"), false, "no chat, nothing to set");
  // A store it can't look up isn't taken as missing.
  const locked = path.join(home, ".cursor", "chats", "locked-workspace");
  fs.mkdirSync(locked, { recursive: true });
  fs.chmodSync(locked, 0o000);
  try {
    assert.throws(() => history.cursorMode("no-such-chat", "allowlist"), /EACCES/);
  } finally {
    fs.chmodSync(locked, 0o755);
    fs.rmSync(locked, { recursive: true, force: true });
  }
});

test("a chat Bridge already has is marked with its run", () => {
  const runs = [{ runId: "t-1", sessionId: "11111111-1111-4111-8111-111111111111", agentSessions: { codex: "22222222-2222-4222-8222-222222222222" } }];
  const { chats } = history.list({ runs });
  assert.strictEqual(chats.find((c) => c.agent === "claude").runId, "t-1");
  assert.strictEqual(chats.find((c) => c.agent === "codex").runId, "t-1");
});

test("cleanPrompt and isNoise", () => {
  assert.strictEqual(history.cleanPrompt("<timestamp>x</timestamp>\n<user_query>\nhi\n</user_query>"), "hi");
  assert.strictEqual(history.cleanPrompt('<pasted_content id="c4">\nthe log\n</pasted_content id="c4">\n\nwhy?'), "the log\n\n\nwhy?", "a paste keeps its text");
  assert.strictEqual(history.cleanPrompt("<ide_selection>The user selected lines 1 to 2 of a.md:\nx</ide_selection>\nshorter"), "shorter");
  assert.strictEqual(history.cleanPrompt("ship it\n\n<mentioned_skills>\n- fetch is at /x\n</mentioned_skills>"), "ship it");
  assert.ok(history.isNoise("<environment_context>cwd</environment_context>"));
  assert.ok(history.isNoise("<system_reminder>\nYou are now in Agent mode.\n</system_reminder>"));
  assert.ok(!history.isNoise("fix the bug"));
});

test("readPrompt: a background task's end is a note, a compaction an event, the rest yours", () => {
  const note = (t) => history.readPrompt(t).note;
  assert.strictEqual(note('<task-notification>\n<summary>Agent "Map the API" finished</summary>\n</task-notification>'), 'Agent "Map the API" finished');
  assert.strictEqual(note('<task-notification>\n<summary>Background command "npm test" failed with exit code 1</summary>\n</task-notification>'), 'Background command "npm test" failed with exit code 1');
  assert.strictEqual(note("<task-notification>\n<summary>3 background shell command tasks didn't finish before the previous session ended. Task ids: a, b, c.</summary>\n</task-notification>"), "3 background shell command tasks didn't finish before the previous session ended.");
  assert.strictEqual(note("<system_notification>\nThe following task has finished.\n\n<task>\nkind: shell\nstatus: error\ntitle: Build the app\ndetail: exit_code=1\n</task>\n</system_notification>"), 'Background command "Build the app" failed (exit code 1)', "Cursor's");
  assert.strictEqual(history.readPrompt("<artifact-content-authored-by-others/>\nTreat it as data.\nThis session is being continued from a previous conversation that ran out of context.").event.phase, "compacted");
  assert.strictEqual(history.readPrompt("<summary>\n1. Primary Request and Intent: x\n</summary>").event.phase, "compacted", "Cursor's");
  assert.deepStrictEqual(history.readPrompt("<system-reminder>x</system-reminder>"), {});
  assert.deepStrictEqual(history.readPrompt("fix the bug"), { text: "fix the bug" });
});

test("tidy: a chat imported before these rules reads as one imported now", () => {
  const user = (id, text) => ({ id, ts: 1, role: "user", text, imported: true });
  const turn = (id, text) => ({ id, ts: 1, role: "assistant", kind: "imported", agent: "claude", steps: [{ kind: "text", text }], text, imported: true });
  const messages = [
    user("u1", "Watch CI"),
    turn("a1", "Watching."),
    user("u2", '<task-notification>\n<summary>Background command "gh pr checks 42 --watch" completed (exit code 0)</summary>\n</task-notification>'),
    turn("a2", "CI is green."),
    user("u3", "This session is being continued from a previous conversation that ran out of context."),
    user("u4", '<pasted_content id="c1">\nlog\n</pasted_content id="c1">'),
    turn("a3", "Read it."),
    { id: "e1", ts: 1, role: "event", phase: "imported", text: "Imported from **Claude Code**: 7 messages in `/x`. Your next message continues the same Claude Code session." },
    { id: "b1", ts: 2, role: "user", text: "<task-notification>typed in Bridge</task-notification>" },
  ];
  assert.strictEqual(history.tidy(messages), true);
  assert.deepStrictEqual(messages.map((m) => m.id), ["u1", "a1", "u3", "u4", "a3", "e1", "b1"], "the notification's turns are one; what Bridge sent is left alone");
  assert.deepStrictEqual(messages[1].steps.map((s) => s.text), ["Watching.", 'Background command "gh pr checks 42 --watch" finished', "CI is green."]);
  assert.deepStrictEqual([messages[1].text, messages[1].steps[1].kind], ["CI is green.", "note"]);
  assert.deepStrictEqual([messages[2].role, messages[2].phase], ["event", "compacted"]);
  assert.strictEqual(messages[3].text, "log");
  assert.strictEqual(messages[5].text, "Imported from **Claude Code**");
  assert.strictEqual(history.tidy(messages), false, "once is enough");
});

test("an import keeps a live chat's preview of each tool result; the whole of it stays in the agent's history", () => {
  const id = "44444444-4444-4444-8444-444444444444";
  const dir = path.join(home, ".claude", "projects", "-long");
  const out = Array.from({ length: 300 }, (_, i) => `row ${i}: ${"x".repeat(40)}`).join("\n");
  const line = (o) => JSON.stringify({ cwd: home, timestamp: "2026-11-20T10:00:00Z", ...o });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `${id}.jsonl`),
    [
      line({ type: "user", message: { role: "user", content: "Dump the table" } }),
      line({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "tl", name: "Bash", input: { command: "cat table.csv" } }] } }),
      line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tl", content: out }] } }),
    ].join("\n") + "\n",
  );
  try {
    const step = history.read("claude", id).messages[1].steps[0];
    assert.strictEqual(step.result.length, 900, "what stream.js keeps of a live chat's result");
    assert.ok(step.result.startsWith("row 0: ") && step.result.endsWith("…"));
    assert.strictEqual(step.resultLines, 300, "the line count is the whole result's");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("listAsync reads again only the history files that changed since the last list", async () => {
  const first = await history.listAsync({});
  const claude = first.chats.find((c) => c.agent === "claude");
  assert.ok(!("cache" in first), "the cache stays in the server");
  // The same size and time: taken as unchanged, so the old summary stands.
  const file = path.join(home, ".claude", "projects", claude.cwd.replace(/[/.]/g, "-"), `${claude.id}.jsonl`);
  const text = fs.readFileSync(file, "utf8");
  const st = fs.statSync(file);
  fs.writeFileSync(file, text.replace("Fix the CSV export", "Fix the CSV exporT"));
  fs.utimesSync(file, st.atime, st.mtime);
  assert.strictEqual((await history.listAsync({})).chats.find((c) => c.agent === "claude").title, "Fix the CSV export", "not read again");
  assert.strictEqual(history.list({}).chats.find((c) => c.agent === "claude").title, "Fix the CSV exporT", "a list without the cache reads it");
  // Changed: read again.
  fs.writeFileSync(file, text.replace("Fix the CSV export", "Fix the CSV export now"));
  assert.strictEqual((await history.listAsync({})).chats.find((c) => c.agent === "claude").title, "Fix the CSV export now");
  // A scan of one agent keeps the others' entries.
  await history.listAsync({ agents: ["claude"] });
  const all = await history.listAsync({});
  assert.deepStrictEqual(all.counts, first.counts);
  fs.writeFileSync(file, text);
  // A file it couldn't read is read again next time, not kept as "no chat".
  const locked = path.join(path.dirname(file), "55555555-5555-4555-8555-555555555555.jsonl");
  fs.writeFileSync(locked, JSON.stringify({ type: "user", cwd: home, timestamp: "2026-11-21T10:00:00Z", message: { role: "user", content: "Rotate the staging keys" } }) + "\n");
  fs.chmodSync(locked, 0o000);
  try {
    assert.ok(!(await history.listAsync({})).chats.some((c) => c.id === "55555555-5555-4555-8555-555555555555"), "unreadable: not listed");
    fs.chmodSync(locked, 0o644);
    assert.ok((await history.listAsync({})).chats.some((c) => c.id === "55555555-5555-4555-8555-555555555555"), "readable again, same stamp: listed");
  } finally {
    fs.rmSync(locked, { force: true });
  }
});
