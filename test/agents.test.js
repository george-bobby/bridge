// The Codex, Cursor and Devin adapters (server/agents.js) on recorded output:
// Devin's ACP session (streamed text, steps, subagents, a model call's
// context and window, the turn's ACUs, modes and models on resume), and what
// the window held on Codex's and Cursor's last call.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-agents-"));
process.env.BRIDGE_DATA_DIR = tmp;
process.env.BRIDGE_ENV_FILE = path.join(tmp, "none.env");
process.env.CODEX_HOME = path.join(tmp, "codex");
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
  const evs = d.feed({ jsonrpc: "2.0", id: d.last().id, error: { code: -32016, message: "Session not found" } });
  assert.equal(evs.at(-1).subtype, "error");
  assert.equal(evs.at(-1).result, "Devin session/load: Session not found");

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

test("Codex: the last call's prompt and window come from its session log, cached input apart", () => {
  const thread = "01a2a7c8-dc3d-7f20-b2fe-79f3b569ea05";
  const day = path.join(process.env.CODEX_HOME, "sessions", "2026", "12", "24");
  fs.mkdirSync(day, { recursive: true });
  const count = (input, cached) => JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 35520 }, last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: 11 }, model_context_window: 258400 } } });
  fs.writeFileSync(path.join(day, `rollout-2026-12-24T16-51-28-${thread}.jsonl`), [count(17721, 0), JSON.stringify({ type: "event_msg", payload: { type: "agent_message" } }), count(17799, 17664), ""].join("\n"));
  const ad = agents.adapter("codex");
  ad.line(JSON.stringify({ type: "thread.started", thread_id: thread }));
  const result = ad.line(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 35520, cached_input_tokens: 17664, output_tokens: 48 } })).at(-1);
  assert.deepEqual(result.usage, { input_tokens: 17856, output_tokens: 48, cache_read_input_tokens: 17664 });
  assert.equal(result.context, 17799);
  assert.deepEqual(Object.values(result.modelUsage), [{ contextWindow: 258400 }]);

  const gone = agents.adapter("codex");
  gone.line(JSON.stringify({ type: "thread.started", thread_id: "no-log" }));
  const r = gone.line(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10 } })).at(-1);
  assert.equal(r.subtype, "success");
  assert.equal(r.context, undefined, "no log, no guess");
});

test("Cursor: one model call's prompt is the window's fill; its 1M models say so in their name", () => {
  const run = (model, tools) => {
    const ad = agents.adapter("cursor");
    ad.line(JSON.stringify({ type: "system", subtype: "init", session_id: "c1", model }));
    if (tools) ad.line(JSON.stringify({ type: "tool_call", subtype: "started", call_id: "t1", tool_call: { readToolCall: { args: { path: "/w/a.txt" } } } }));
    return ad.line(JSON.stringify({ type: "result", subtype: "success", result: "100", usage: { inputTokens: 10101, outputTokens: 365, cacheReadTokens: 20608, cacheWriteTokens: 0 } })).at(-1);
  };
  const one = run("Claude Opus 5 1M Thinking", false);
  assert.equal(one.context, 30709);
  assert.deepEqual(one.modelUsage, { "Claude Opus 5 1M Thinking": { contextWindow: 1000000 } });
  assert.deepEqual(one.usage, { input_tokens: 10101, output_tokens: 365, cache_read_input_tokens: 20608, cache_creation_input_tokens: 0 });
  const many = run("Composer 2.5", true);
  assert.equal(many.context, undefined, "with tools the sum spans several calls");
  assert.deepEqual(Object.values(many.modelUsage), [{ contextWindow: 200000 }]);
});

test("Devin runs as an ACP server, in-process, the chat's model on its command line", () => {
  assert.deepEqual(agents.command("devin", { workdir: "/w", model: "swe-2-1-max" }), { bin: "devin", args: ["acp", "--process-model", "in-process", "--model", "swe-2-1-max"], acp: true });
  assert.deepEqual(agents.command("devin", { workdir: "/w" }).args, ["acp", "--process-model", "in-process"]);
});
