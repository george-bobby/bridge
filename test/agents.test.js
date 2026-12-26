// The Codex, Cursor and Devin adapters (server/agents.js) on recorded output:
// Devin's ACP session (streamed text, steps, subagents, a model call's
// context and window, the turn's ACUs, modes and models on resume), Codex's
// app server (deltas, sandboxes, its token counts) and Cursor's partial output.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-agents-"));
process.env.BRIDGE_DATA_DIR = tmp;
process.env.BRIDGE_ENV_FILE = path.join(tmp, "none.env");
const agents = require("../server/agents");
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** A Devin turn: the requests it sent, and `reply`/`feed` to answer them. */
function devin(opts = {}) {
  const sent = [];
  const ad = agents.adapter("devin", { send: (m) => sent.push(m), workdir: "/w", ...opts });
  const feed = (...msgs) => msgs.flatMap((m) => ad.line(JSON.stringify(m)));
  const last = () => sent.filter((m) => m.method).at(-1);
  const reply = (result) => feed({ jsonrpc: "2.0", id: last().id, result });
  const update = (u, meta) => ({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: meta ? { ...u, _meta: meta } : u } });
  return { ad, sent, feed, last, reply, update };
}

const modes = (current) => ({ currentModeId: current, availableModes: ["accept-edits", "smart", "ask", "plan", "bypass"].map((id) => ({ id, name: id })) });
const options = (model, level, speed, levels = ["low", "medium", "high", "xhigh", "max"], speeds = ["standard", "fast"]) => [
  { id: "mode", currentValue: "accept-edits", options: [] },
  { id: "model", currentValue: model, options: ["swe-2-1-medium", "swe-2-high", "swe-2-flash-medium", "claude-opus-5-5-medium", "claude-opus-5-medium"].map((value) => ({ value })) },
  { id: "thought_level", currentValue: level, options: levels.map((value) => ({ value })) },
  { id: "speed", currentValue: speed, options: speeds.map((value) => ({ value })) },
];
const usage = (used, input, output, cached, size, extra = {}) => ({ sessionUpdate: "usage_update", used, size, _meta: { "cognition.ai/inputTokens": input, "cognition.ai/outputTokens": output, "cognition.ai/cachedReadTokens": cached, ...extra } });
const streamed = (evs, type) => evs.filter((e) => e.type === "stream_event" && e.event.type === type).map((e) => e.event);

test("a new Devin session streams its reply and steps as they come, one model call at a time", () => {
  const d = devin({ permissionMode: "acceptEdits" });
  d.ad.prompt("Read a.txt and b.txt, then add the numbers.");
  assert.equal(d.last().method, "initialize");
  assert.deepEqual(d.reply({ protocolVersion: 1 }), []);
  assert.deepEqual(d.last().params, { cwd: "/w", mcpServers: [] }, "session/new in the chat's folder");
  const init = d.reply({ sessionId: "s1", modes: modes("accept-edits"), configOptions: options("swe-2-flash-medium", "medium", "standard") });
  assert.deepEqual(init[0], { type: "system", subtype: "init", session_id: "s1", bridgeAgent: "devin" });
  assert.equal(d.last().method, "session/prompt", "already in accept-edits, no model asked: straight to the prompt");
  assert.deepEqual(d.last().params.prompt, [{ type: "text", text: "Read a.txt and b.txt, then add the numbers." }]);

  // First call: thinking, its usage (twice, as Devin sends it), two reads.
  let evs = d.feed(d.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Read " } }), d.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "both." } }));
  assert.deepEqual(evs.map((e) => e.event.type), ["message_start", "content_block_start", "content_block_delta", "content_block_delta"]);
  assert.equal(streamed(evs, "content_block_start")[0].content_block.type, "thinking");
  evs = d.feed(d.update(usage(24058, 24004, 54, 2688, 262144)), d.update(usage(24058, 24004, 54, 2688, 262144, { "cognition.ai/totalAcuCost": 0.0011 })));
  const calls = streamed(evs, "message_delta");
  assert.equal(calls.length, 1, "each call counted once");
  assert.deepEqual(calls[0].usage, { input_tokens: 21316, cache_read_input_tokens: 2688, cache_creation_input_tokens: 0, output_tokens: 54 }, "the prompt, cached part apart as Claude's");
  assert.equal(calls[0].context_window, 262144);
  assert.equal(streamed(evs, "content_block_stop").length, 1, "the thinking block closes with its call");
  const read = (id, file) => d.update({ sessionUpdate: "tool_call", toolCallId: id, title: "Read file", kind: "read", locations: [{ path: file }], rawInput: { file_path: file } }, { "cognition.ai/inferenceToolName": "read" });
  evs = d.feed(read("c1", "/w/a.txt"), read("c2", "/w/b.txt"), d.update({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "in_progress" }), d.update({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", content: [{ type: "content", content: { type: "text", text: "1 line" } }] }));
  assert.deepEqual(evs[0].message.content[0], { type: "tool_use", id: "c1", name: "Read", input: { file_path: "/w/a.txt" } });
  assert.deepEqual(evs.at(-1).message.content[0], { type: "tool_result", tool_use_id: "c1", content: "1 line", is_error: false });

  // Second call: the answer, streamed.
  evs = d.feed(d.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "42 + 58" } }), d.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: " = **100**" } }));
  assert.deepEqual(streamed(evs, "content_block_delta").map((e) => e.delta), [{ type: "text_delta", text: "42 + 58" }, { type: "text_delta", text: " = **100**" }]);
  d.feed(d.update(usage(24764, 24733, 31, 23936, 262144)), { jsonrpc: "2.0", method: "_cognition.ai/turn_stats", params: { responseDimensions: [{ uid: "acu", kind: { type: "cumulativeMetric", value: 0.0282 } }] } });
  const end = d.reply({ stopReason: "end_turn" });
  const result = end.at(-1);
  assert.equal(result.type, "result");
  assert.equal(result.subtype, "success");
  assert.equal(result.result, "42 + 58 = **100**");
  assert.equal(result.acu, 0.0282, "the turn's ACUs, its subagents' included");
  assert.deepEqual(result.usage, { input_tokens: 21316 + 797, output_tokens: 85, cache_read_input_tokens: 2688 + 23936 });
  assert.deepEqual(Object.values(result.modelUsage), [{ contextWindow: 262144 }]);
  assert.deepEqual(d.ad.end(), [], "nothing more once the turn has its result");
});

test("a loaded Devin session moves to the model named when Devin lists it, before a longer one of its family", () => {
  const d = devin({ sessionId: "s1", permissionMode: "bypassPermissions", model: "glm-5-2" });
  d.ad.prompt("Go on.");
  d.reply({ protocolVersion: 1 });
  const glm = (current) => [{ id: "mode", currentValue: "bypass", options: [] }, { id: "model", currentValue: current, options: ["glm-5-2", "glm-5-2-1m"].map((value) => ({ value })) }];
  d.reply({ modes: modes("bypass"), configOptions: glm("glm-5-2-1m") });
  assert.deepEqual(d.last().params, { sessionId: "s1", configId: "model", value: "glm-5-2" }, "the standard window, not the 1M one it ran in");
  d.reply({ configOptions: glm("glm-5-2") });
  assert.equal(d.last().method, "session/prompt");
});

test("a resumed Devin session skips its replay, takes the chat's mode and model, and refuses what would ask", () => {
  const d = devin({ sessionId: "s1", permissionMode: "plan", model: "claude-opus-5-5-max-fast" });
  d.ad.prompt("Plan it.");
  d.reply({ protocolVersion: 1 });
  assert.deepEqual([d.last().method, d.last().params.sessionId], ["session/load", "s1"]);
  // Its history replays before the load answers: none of it is this turn.
  assert.deepEqual(d.feed(d.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old" } }), d.update(usage(9, 9, 0, 0, 1)), { jsonrpc: "2.0", method: "_cognition.ai/turn_stats", params: { responseDimensions: [{ uid: "acu", kind: { value: 3 } }] } }), []);
  d.reply({ modes: modes("bypass"), configOptions: options("swe-2-flash-medium", "medium", "standard", ["medium", "high", "max"], ["standard", "ultrafast"]) });
  assert.deepEqual(d.last().params, { sessionId: "s1", modeId: "plan" }, "the mode a session keeps from last time is reset");
  d.reply({});
  assert.deepEqual(d.last().params, { sessionId: "s1", configId: "model", value: "claude-opus-5-5-medium" }, "the variant's family first");
  d.reply({ configOptions: options("claude-opus-5-5-medium", "medium", "standard") });
  assert.deepEqual(d.last().params, { sessionId: "s1", configId: "thought_level", value: "max" });
  d.reply({ configOptions: options("claude-opus-5-5-medium", "max", "standard") });
  assert.deepEqual(d.last().params, { sessionId: "s1", configId: "speed", value: "fast" });
  d.reply({ configOptions: options("claude-opus-5-5-medium", "max", "fast") });
  assert.equal(d.last().method, "session/prompt");

  // Leaving plan mode asks: refused, so the turn ends on the plan.
  d.feed(d.update({ sessionUpdate: "tool_call", toolCallId: "x1", title: "Exit plan mode", kind: "switch_mode", rawInput: { plan: "Cache the search." } }, { "cognition.ai/inferenceToolName": "exit_plan_mode" }));
  d.feed({ jsonrpc: "2.0", id: 7, method: "session/request_permission", params: { sessionId: "s1", options: [{ optionId: "plan_bypass", kind: "allow_once" }, { optionId: "reject_once", kind: "reject_once" }] } });
  assert.deepEqual(d.sent.at(-1), { jsonrpc: "2.0", id: 7, result: { outcome: { outcome: "selected", optionId: "reject_once" } } });
  const evs = d.feed(d.update({ sessionUpdate: "tool_call_update", toolCallId: "x1", status: "failed", content: [{ type: "content", content: { type: "text", text: "Tool execution was rejected" } }] }, { "cognition.ai/rejected": true }));
  assert.deepEqual(evs[0].message.content[0], { type: "tool_result", tool_use_id: "x1", content: "Plan ready for review", is_error: false });
  d.feed({ jsonrpc: "2.0", id: 8, method: "fs/read_text_file", params: {} });
  assert.equal(d.sent.at(-1).error.code, -32601, "files and terminals were never offered");
  const result = d.reply({ stopReason: "end_turn" }).at(-1);
  assert.equal(result.acu, 0, "the replayed turn's ACUs aren't this one's");
});

test("full access allows once what asks; a session Devin can't open fails the turn with its reason", () => {
  const d = devin({ sessionId: "gone", permissionMode: "bypassPermissions" });
  d.ad.prompt("Go.");
  d.reply({});
  const evs = d.feed({ jsonrpc: "2.0", id: d.last().id, error: { code: -32016, message: "Session not found", data: { "cognition.ai/errorKind": "session_not_found", "cognition.ai/retryable": false } } });
  assert.equal(evs.at(-1).subtype, "error");
  assert.equal(evs.at(-1).result, "Session not found", "Devin's own words");
  assert.equal(evs.at(-1).retryable, false, "and its say on trying again");
  assert.equal(evs.at(-1).lost, true, "a session it no longer has");

  const f = devin({ permissionMode: "bypassPermissions" });
  f.ad.prompt("Go.");
  f.reply({});
  assert.deepEqual(f.reply({ sessionId: "s2", modes: modes("accept-edits"), configOptions: [] }), [], "no session id for the chat before Devin has the prompt");
  assert.deepEqual(f.last().params, { sessionId: "s2", modeId: "bypass" });
  assert.deepEqual(f.reply({}), [{ type: "system", subtype: "init", session_id: "s2", bridgeAgent: "devin" }], "it goes with the prompt, before any reply");
  assert.equal(f.last().method, "session/prompt");
  f.feed({ jsonrpc: "2.0", id: 9, method: "session/request_permission", params: { options: [{ optionId: "allow_always", kind: "allow_always" }, { optionId: "allow_once", kind: "allow_once" }, { optionId: "reject_once", kind: "reject_once" }] } });
  assert.equal(f.sent.at(-1).result.outcome.optionId, "allow_once", "never a rule that outlives the turn");
  f.feed(f.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Work" } }));
  const stopped = f.reply({ stopReason: "cancelled" });
  assert.deepEqual(stopped.map((e) => e.event && e.event.type), ["content_block_stop"], "a turn Bridge stopped ends as its stop says, not as an error");
  assert.equal(f.ad.end().at(-1).result, "Work", "a turn that dies says what it had said");
});

test("Devin's errors reach the turn in its own words: an IP allowlist at session/new, a refused prompt, its last words on stderr", () => {
  // Recorded from `devin acp` with this Mac's IP off the team's allowlist (the IP is made up).
  const allowlist = "Authentication failed: that API key was rejected by the Windsurf API server: Permission denied: Your IP address (203.0.113.7) is not on your team's IP allowlist. Ask your administrator to add it.";
  const d = devin({ permissionMode: "bypassPermissions" });
  d.ad.prompt("Go.");
  d.reply({ protocolVersion: 1 });
  const failed = d.feed({ jsonrpc: "2.0", id: d.last().id, error: { code: -32000, message: allowlist } });
  assert.deepEqual(failed.map((e) => e.type), ["result"], "no session id: nothing reached Devin");
  assert.deepEqual([failed[0].subtype, failed[0].result, failed[0].retryable], ["error", allowlist, undefined]);
  assert.equal(agents.transient({ text: failed[0].result }), true, "an IP allowlist passes once the proxy is back");

  // The prompt refused mid-session (`devin -p` logged it as -32022), before a word came back.
  const p = devin({ sessionId: "s1", permissionMode: "bypassPermissions" });
  p.ad.prompt("Go on.");
  p.reply({});
  p.reply({ modes: modes("bypass"), configOptions: [] });
  const refused = p.feed({ jsonrpc: "2.0", id: p.last().id, error: { code: -32022, message: "Permission denied: Your IP address (203.0.113.7) is not on your team's IP allowlist.", data: "agent error (PermissionDenied)" } });
  assert.equal(refused.at(-1).result, "Permission denied: Your IP address (203.0.113.7) is not on your team's IP allowlist.: agent error (PermissionDenied)");

  // Gone without an answer: its last WARN/ERROR lines, without their time, level and source.
  const g = devin({ permissionMode: "bypassPermissions" });
  g.ad.prompt("Go.");
  const end = g.ad.end("2026-12-24T18:06:16.180015Z  WARN chisel_core::translator: ACP: agent error (PermissionDenied): Permission denied\n").at(-1);
  assert.deepEqual([end.subtype, end.result, end.error], ["error", "ACP: agent error (PermissionDenied): Permission denied", undefined]);
  assert.equal(devin().ad.end("").at(-1).result, "Devin ended without finishing the turn");
});

test("which failures pass on their own: the network, a login, an allowlist, a rate limit, not a bad request", () => {
  for (const text of ["API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)", "Failed to authenticate: OAuth session expired and could not be refreshed", "API Error: 529 Overloaded", "Rate limit reached for requests", "[unavailable] connect ECONNREFUSED 127.0.0.1:9", "stream disconnected before completion: Connection refused (os error 61)"]) assert.equal(agents.transient({ text }), true, text);
  for (const text of ['API Error: 400 {"type":"invalid_request_error"}', "Session not found", "Devin ended without finishing the turn", "Devin stopped: max_tokens"]) assert.equal(agents.transient({ text }), false, text);
  assert.equal(agents.transient({ text: "Network is down", retryable: false }), false, "the agent's own say wins");
  assert.equal(agents.transient({ text: "Said it all.", error: "socket hang up" }), true, "judged by why it failed, not what it said");
});

test("a Devin subagent's steps go to its task, not the parent's transcript", () => {
  const d = devin({ permissionMode: "acceptEdits" });
  d.ad.prompt("Use a subagent.");
  d.reply({});
  d.reply({ sessionId: "s3", modes: modes("accept-edits"), configOptions: [] });
  const task = "Read a.txt and report its number.";
  let evs = d.feed(d.update({ sessionUpdate: "tool_call", toolCallId: "run1", title: "Ran explore subagent", rawInput: { profile: "subagent_explore", task, title: "Read a.txt" } }, { "cognition.ai/inferenceToolName": "run_subagent" }));
  assert.deepEqual(evs[0].message.content[0], { type: "tool_use", id: "run1", name: "Task", input: { description: "Read a.txt", prompt: task, subagent_type: "subagent_explore" } });
  evs = d.feed(d.update({ sessionUpdate: "tool_call_update", toolCallId: "ag1", status: "in_progress" }, { "cognition.ai/subagent_started": { agentId: "ag1", title: "Read a.txt", task, profile: "Explore" } }));
  assert.deepEqual(evs, [{ type: "system", subtype: "task_started", task_id: "ag1", tool_use_id: "run1", description: "Read a.txt", subagent_type: "Explore", prompt: task }]);
  evs = d.feed(d.update({ sessionUpdate: "tool_call", toolCallId: "t9", kind: "read", rawInput: { file_path: "/w/a.txt" } }, { "cognition.ai/inferenceToolName": "read", "cognition.ai/subagent_context": { parentAgentId: "ag1" } }));
  assert.equal(evs[0].parent_tool_use_id, "run1");
  assert.deepEqual(d.feed(d.update(usage(5000, 5000, 10, 0, 1000000, { "cognition.ai/subagent_context": { parentAgentId: "ag1" } }))), [], "its calls fill its own window, not the chat's");
  evs = d.feed(d.update({ sessionUpdate: "tool_call_update", toolCallId: "ag1", status: "completed" }, { "cognition.ai/subagent_completed": { agentId: "ag1", success: true, summary: "42" } }));
  assert.deepEqual(evs[0], { type: "system", subtype: "task_notification", task_id: "ag1", tool_use_id: "run1", status: "completed", summary: "42" });
  evs = d.feed(d.update({ sessionUpdate: "tool_call_update", toolCallId: "run1", status: "completed", content: [{ type: "content", content: { type: "text", text: "42" } }] }));
  assert.equal(evs[0].message.content[0].content, "42");
});

test("Codex over its app server: the reply streams as deltas, each call's prompt and window as Codex counts them", () => {
  const sent = [];
  const ad = agents.adapter("codex", { send: (m) => sent.push(m), workdir: "/w", permissionMode: "acceptEdits", model: "gpt-6-luna", effort: "low", memoryDir: "/mem", taskDir: "/task" });
  const feed = (...msgs) => msgs.flatMap((m) => ad.line(JSON.stringify(m)));
  const last = () => sent.filter((m) => m.method && m.id != null).at(-1);
  const reply = (result) => feed({ jsonrpc: "2.0", id: last().id, result });
  const note = (method, params) => ({ jsonrpc: "2.0", method, params: { threadId: "th1", turnId: "tu1", ...params } });
  ad.prompt("Read a.txt and b.txt, then add the numbers.");
  assert.equal(last().method, "initialize");
  reply({ userAgent: "codex" });
  assert.equal(sent.at(-2).method, "initialized");
  assert.deepEqual(last().params, { cwd: "/w", approvalPolicy: "never", model: "gpt-6-luna" }, "thread/start");
  const opened = reply({ thread: { id: "th1" } });
  assert.deepEqual(opened[0], { type: "system", subtype: "init", session_id: "th1", bridgeAgent: "codex" }, "the thread id goes to the chat with the prompt");
  assert.equal(last().method, "turn/start");
  assert.deepEqual(last().params.sandboxPolicy, { type: "workspaceWrite", writableRoots: ["/mem", "/task"], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }, "accept-edits: the folder, the memory and the report");
  assert.deepEqual([last().params.approvalPolicy, last().params.model, last().params.effort], ["never", "gpt-6-luna", "low"]);
  assert.deepEqual(reply({ turn: { id: "tu1", status: "inProgress" } }), []);

  const cmd = { type: "commandExecution", id: "exec-1", command: "/bin/zsh -lc 'cat a.txt b.txt'", status: "inProgress", aggregatedOutput: null, exitCode: null };
  let evs = feed(note("item/started", { item: { type: "userMessage", id: "u1" } }), note("item/started", { item: cmd }));
  assert.deepEqual(evs.map((e) => e.message.content[0]), [{ type: "tool_use", id: "exec-1", name: "Bash", input: { command: "cat a.txt b.txt" } }], "the command shows as it starts");
  evs = feed(note("item/completed", { item: { ...cmd, status: "completed", aggregatedOutput: "42\n58\n", exitCode: 0 } }));
  assert.deepEqual(evs[0].message.content[0], { type: "tool_result", tool_use_id: "exec-1", content: "42\n58\n", is_error: false });
  const tokens = (last, total) => note("thread/tokenUsage/updated", { tokenUsage: { total: { totalTokens: total }, last, modelContextWindow: 258400 } });
  const first = { totalTokens: 17761, inputTokens: 17724, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 37, reasoningOutputTokens: 0 };
  evs = feed(tokens(first, 17761), tokens(first, 17761));
  assert.equal(streamed(evs, "message_delta").length, 1, "each call counted once");
  assert.equal(streamed(evs, "message_delta")[0].context_window, 258400);

  evs = feed(note("item/started", { item: { type: "agentMessage", id: "m1", text: "" } }), ...["The sum", " is ", "100."].map((delta) => note("item/agentMessage/delta", { itemId: "m1", delta })));
  assert.deepEqual(streamed(evs, "content_block_delta").map((e) => e.delta.text), ["The sum", " is ", "100."], "word by word, before the message is whole");
  evs = feed(note("item/completed", { item: { type: "agentMessage", id: "m1", text: "The sum is 100." } }));
  assert.deepEqual(evs.map((e) => e.event.type), ["content_block_stop"], "its whole copy only closes the block");
  feed(tokens({ totalTokens: 17818, inputTokens: 17802, cachedInputTokens: 17664, cacheWriteInputTokens: 0, outputTokens: 16, reasoningOutputTokens: 0 }, 35579));
  const result = feed(note("turn/completed", { turn: { id: "tu1", status: "completed" } })).at(-1);
  assert.equal(result.type, "result");
  assert.equal(result.result, "The sum is 100.");
  assert.deepEqual(result.usage, { input_tokens: 17724 + 138, output_tokens: 53, cache_read_input_tokens: 17664 });
  assert.deepEqual(Object.values(result.modelUsage), [{ contextWindow: 258400 }]);
});

test("Codex resumes its thread in the chat's sandbox, a stop ends as stopped, and what would ask is declined", () => {
  const sent = [];
  const ad = agents.adapter("codex", { send: (m) => sent.push(m), workdir: "/w", sessionId: "th9", permissionMode: "plan" });
  const feed = (m) => ad.line(JSON.stringify(m));
  const last = () => sent.filter((m) => m.method && m.id != null).at(-1);
  ad.prompt("Plan it.");
  feed({ jsonrpc: "2.0", id: last().id, result: {} });
  assert.deepEqual([last().method, last().params], ["thread/resume", { threadId: "th9", cwd: "/w", excludeTurns: true }]);
  feed({ jsonrpc: "2.0", id: last().id, result: { thread: { id: "th9" } } });
  assert.deepEqual(last().params.sandboxPolicy, { type: "readOnly", networkAccess: false });
  feed({ jsonrpc: "2.0", id: 50, method: "item/commandExecution/requestApproval", params: {} });
  assert.deepEqual(sent.at(-1), { jsonrpc: "2.0", id: 50, result: { decision: "decline" } });
  feed({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { itemId: "m1", delta: "Half" } });
  assert.deepEqual(feed({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { status: "interrupted" } } }).map((e) => e.event.type), ["content_block_stop"], "no result: the stop says how it ended");

  const gone = agents.adapter("codex", { send: (m) => sent.push(m), workdir: "/w", sessionId: "lost", permissionMode: "bypassPermissions" });
  gone.prompt("Go.");
  gone.line(JSON.stringify({ jsonrpc: "2.0", id: last().id, result: {} }));
  assert.equal(gone.line(JSON.stringify({ jsonrpc: "2.0", id: last().id, error: { code: -32600, message: "thread not found" } })).at(-1).result, "thread not found", "Codex's own words");
});

test("Codex's failed turn says why in its words: the turn's error, else what it last retried on, else its stderr", () => {
  const turn = () => {
    const sent = [];
    const ad = agents.adapter("codex", { send: (m) => sent.push(m), workdir: "/w", sessionId: "th1", permissionMode: "bypassPermissions" });
    const last = () => sent.filter((m) => m.method && m.id != null).at(-1);
    const feed = (m) => ad.line(JSON.stringify(m));
    ad.prompt("Go.");
    feed({ jsonrpc: "2.0", id: last().id, result: {} });
    feed({ jsonrpc: "2.0", id: last().id, result: { thread: { id: "th1" } } });
    feed({ jsonrpc: "2.0", id: last().id, result: { turn: { id: "tu1", status: "inProgress" } } });
    return { ad, feed };
  };
  // Recorded with its proxy unreachable: it retries, saying so, before it gives up.
  const retrying = { jsonrpc: "2.0", method: "error", params: { error: { message: "Reconnecting... 5/5", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } }, additionalDetails: "stream disconnected before completion: Connection refused (os error 61)" }, willRetry: true, threadId: "th1", turnId: "tu1" } };
  const a = turn();
  assert.deepEqual(a.feed(retrying), []);
  const failed = a.feed({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: "tu1", status: "failed", error: { message: "stream disconnected before completion", additionalDetails: "Connection refused (os error 61)" } } } }).at(-1);
  assert.deepEqual([failed.subtype, failed.result], ["error", "stream disconnected before completion: Connection refused (os error 61)"]);
  const b = turn();
  b.feed(retrying);
  assert.equal(b.ad.end("").at(-1).result, "Reconnecting... 5/5: stream disconnected before completion: Connection refused (os error 61)");
  assert.equal(turn().ad.end("2026-12-25T00:00:00Z ERROR codex_core::client: unauthorized: sign in again\n").at(-1).result, "unauthorized: sign in again");
});

test("Cursor that exits with its error on stderr and nothing on stdout fails in those words", () => {
  // Recorded: `cursor-agent -p` offline prints only this, then exits 1.
  const end = agents.adapter("cursor").end("Error: [unavailable] connect ECONNREFUSED 127.0.0.1:9\n").at(-1);
  assert.deepEqual([end.type, end.subtype, end.result], ["result", "error", "Error: [unavailable] connect ECONNREFUSED 127.0.0.1:9"]);
  assert.equal(agents.adapter("cursor").end().at(-1).result, "Cursor ended without finishing the turn");
});

test("Cursor streams text and thinking as deltas; one model call's prompt is the window's fill; its 1M models say so in their name", () => {
  const run = (model, tools) => {
    const ad = agents.adapter("cursor");
    const feed = (...evs) => evs.flatMap((e) => ad.line(JSON.stringify(e)));
    const out = feed({ type: "system", subtype: "init", session_id: "c1", model });
    out.push(...feed({ type: "thinking", subtype: "delta", text: "Read " }, { type: "thinking", subtype: "delta", text: "it." }, { type: "thinking", subtype: "completed" }));
    out.push(...feed(...["Reading", " a.txt."].map((text) => ({ type: "assistant", message: { content: [{ type: "text", text }] }, timestamp_ms: 1 }))));
    out.push(...feed({ type: "assistant", message: { content: [{ type: "text", text: "Reading a.txt." }] }, model_call_id: "mc1" }));
    if (tools) out.push(...feed({ type: "tool_call", subtype: "started", call_id: "t1", tool_call: { readToolCall: { args: { path: "/w/a.txt" } } } }));
    out.push(...feed({ type: "result", subtype: "success", result: "Reading a.txt.", usage: { inputTokens: 10101, outputTokens: 365, cacheReadTokens: 20608, cacheWriteTokens: 0 } }));
    return out;
  };
  const one = run("Claude Opus 5 1M Thinking", false);
  assert.deepEqual(streamed(one, "content_block_delta").map((e) => e.delta.thinking || e.delta.text), ["Read ", "it.", "Reading", " a.txt."]);
  assert.equal(streamed(one, "content_block_stop").length, 2, "the whole message closes its block instead of printing twice");
  const result = one.at(-1);
  assert.equal(result.context, 30709);
  assert.deepEqual(result.modelUsage, { "Claude Opus 5 1M Thinking": { contextWindow: 1000000 } });
  assert.deepEqual(result.usage, { input_tokens: 10101, output_tokens: 365, cache_read_input_tokens: 20608, cache_creation_input_tokens: 0 });
  const many = run("Composer 2.5", true).at(-1);
  assert.equal(many.context, undefined, "with tools the sum spans several calls");
  assert.deepEqual(Object.values(many.modelUsage), [{ contextWindow: 200000 }]);
});

test("Cursor's to-dos (updateTodos, TODO_STATUS_*) reach the task list as TodoWrite's", () => {
  const ad = agents.adapter("cursor");
  // Recorded: what cursor-agent sends for its to-do tool now.
  const todos = [
    { id: "1", content: "Fix the exhaustive switch", status: "TODO_STATUS_IN_PROGRESS", createdAt: "1795836077477", dependencies: [] },
    { id: "2", content: "Rebase and push", status: "TODO_STATUS_PENDING" },
    { id: "3", content: "Old idea", status: "TODO_STATUS_CANCELLED" },
    { id: "4", content: "Read the CI log", status: "TODO_STATUS_COMPLETED" },
  ];
  const out = ad.line(JSON.stringify({ type: "tool_call", subtype: "started", call_id: "td1", tool_call: { updateTodosToolCall: { args: { todos, merge: true } } } }));
  const use = out.flatMap((e) => (e.message && e.message.content) || []).find((c) => c.type === "tool_use");
  assert.equal(use.name, "TodoWrite");
  assert.equal(use.input.merge, true, "Cursor updates its list by id");
  assert.deepEqual(use.input.todos.map((t) => [t.id, t.content, t.status]), [["1", "Fix the exhaustive switch", "in_progress"], ["2", "Rebase and push", "pending"], ["3", "Old idea", "cancelled"], ["4", "Read the CI log", "completed"]]);
});

test("Codex and Devin run protocol servers; Cursor streams partial output", () => {
  assert.deepEqual(agents.command("devin", { workdir: "/w", model: "swe-2-1-max" }), { bin: "devin", args: ["acp", "--process-model", "in-process", "--model", "swe-2-1-max"], rpc: true });
  assert.deepEqual(agents.command("devin", { workdir: "/w" }).args, ["acp", "--process-model", "in-process"]);
  assert.deepEqual(agents.command("codex", { workdir: "/w", sessionId: "th1", permissionMode: "plan" }), { bin: "codex", args: ["app-server"], rpc: true });
  assert.ok(agents.command("cursor", { workdir: "/w" }).args.includes("--stream-partial-output"));
});
