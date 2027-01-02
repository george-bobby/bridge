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

test("Devin's todo_write reaches the task list as TodoWrite", () => {
  const d = devin({ permissionMode: "acceptEdits" });
  d.ad.prompt("Do the work.");
  d.reply({ protocolVersion: 1 });
  d.reply({ sessionId: "s1", modes: modes("accept-edits"), configOptions: [] });
  // Recorded ACP shape: the inference tool name identifies todo_write and rawInput is its whole list.
  const todos = [{ content: "Inspect the adapter", status: "completed" }, { content: "Run the checks", status: "in_progress" }];
  const evs = d.feed(d.update({ sessionUpdate: "tool_call", toolCallId: "todo-1", title: "Updated task list", rawInput: { todos } }, { "cognition.ai/inferenceToolName": "todo_write" }));
  assert.deepEqual(evs[0].message.content[0], { type: "tool_use", id: "todo-1", name: "TodoWrite", input: { todos } });
});

test("a Devin steer is a further prompt mid-turn: the turn's result waits for its answer, which echoes it read, and keeps a stop reason it brings", () => {
  const open = () => {
    const d = devin({ permissionMode: "bypassPermissions" });
    d.ad.prompt("Fix it.");
    d.reply({ protocolVersion: 1 });
    d.reply({ sessionId: "s1", modes: modes("bypass"), configOptions: [] });
    return { d, main: d.last().id };
  };
  const answer = (d, id, result) => d.feed({ jsonrpc: "2.0", id, result });

  // Read in the turn: answered with its end, after the prompt's own.
  let { d, main } = open();
  d.feed(d.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Fixed." } }));
  assert.deepEqual(d.ad.steer("and the docs"), []);
  const steer = d.last();
  assert.deepEqual([steer.method, steer.params.prompt], ["session/prompt", [{ type: "text", text: "and the docs" }]]);
  assert.deepEqual(answer(d, main, { stopReason: "end_turn" }), [], "the result waits for the steer's answer");
  let evs = answer(d, steer.id, { stopReason: "end_turn" });
  assert.deepEqual(evs[0], { type: "user", message: { role: "user", content: "and the docs" } }, "echoed as read");
  assert.equal(evs.at(-1).subtype, "success");
  assert.deepEqual(d.ad.steer("too late"), [{ type: "system", subtype: "steer_refused", text: "too late" }]);

  // Too late for the turn, it ran one of its own and hit the output limit: the reply says so.
  ({ d, main } = open());
  d.ad.steer("one more");
  const late = d.last();
  assert.deepEqual(answer(d, main, { stopReason: "end_turn" }), []);
  evs = answer(d, late.id, { stopReason: "max_tokens" });
  assert.equal(evs.at(-1).type, "result");
  assert.equal(evs.at(-1).subtype, "max_tokens", "not a success");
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

test("a resumed Devin session skips its replay, takes the chat's mode and model, and asks you to leave plan mode", () => {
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

  // Leaving plan mode asks you (Devin's request, recorded): ExitPlanMode with its plan; sent back, the turn ends on the plan.
  const planOptions = [{ optionId: "plan_accept_edits", name: "Yes, implement plan and accept edits", kind: "allow_once" }, { optionId: "plan_bypass", name: "Yes, implement plan and bypass permissions", kind: "allow_once" }, { optionId: "reject_once", name: "No, plan needs changes", kind: "reject_once" }];
  d.feed(d.update({ sessionUpdate: "tool_call", toolCallId: "x1", title: "Exit plan mode", kind: "switch_mode", rawInput: { plan: "Cache the search." } }, { "cognition.ai/inferenceToolName": "exit_plan_mode", "cognition.ai/isExitPlan": true }));
  const ask = d.feed({ jsonrpc: "2.0", id: "d105f723", method: "session/request_permission", params: { sessionId: "s1", toolCall: { toolCallId: "x1" }, options: planOptions } }).at(-1);
  assert.deepEqual(ask.request, { subtype: "can_use_tool", tool_name: "ExitPlanMode", input: { plan: "Cache the search." }, tool_use_id: "x1", requires_user_interaction: true });
  assert.equal(d.sent.filter((m) => m.id === "d105f723").length, 0, "nothing answered until you do");
  assert.deepEqual(d.ad.answer(ask.request_id, { behavior: "deny", message: "Cache the results too." }), []);
  assert.deepEqual(d.sent.at(-1), { jsonrpc: "2.0", id: "d105f723", result: { outcome: { outcome: "selected", optionId: "reject_once" } } });
  assert.deepEqual(d.ad.answer(ask.request_id, { behavior: "allow" }), [], "answered once");
  const evs = d.feed(d.update({ sessionUpdate: "tool_call_update", toolCallId: "x1", status: "failed", content: [{ type: "content", content: { type: "text", text: "Tool execution was rejected" } }] }, { "cognition.ai/rejected": true }));
  assert.deepEqual(evs[0].message.content[0], { type: "tool_result", tool_use_id: "x1", content: "Cache the results too.", is_error: false }, "sent back with your words, not failed");
  // Approved, it leaves plan mode into the mode it builds in: bypass, else accept-edits, Ask's too.
  for (const [to, option] of [["bypass", "plan_bypass"], ["accept-edits", "plan_accept_edits"], ["ask", "plan_accept_edits"]]) {
    d.feed(d.update({ sessionUpdate: "tool_call", toolCallId: `x-${to}`, title: "Exit plan mode", kind: "switch_mode", rawInput: { plan: "Cache the search." } }, { "cognition.ai/inferenceToolName": "exit_plan_mode" }));
    const again = d.feed({ jsonrpc: "2.0", id: `p-${to}`, method: "session/request_permission", params: { sessionId: "s1", toolCall: { toolCallId: `x-${to}` }, options: planOptions } }).at(-1);
    d.ad.answer(again.request_id, { behavior: "allow" }, to);
    assert.equal(d.sent.at(-1).result.outcome.optionId, option, to);
  }
  d.feed({ jsonrpc: "2.0", id: 8, method: "fs/read_text_file", params: {} });
  assert.equal(d.sent.at(-1).error.code, -32601, "files and terminals were never offered");
  // Approved into Auto: accept-edits, then Smart for the rest of the turn.
  d.feed(d.update({ sessionUpdate: "tool_call", toolCallId: "x-auto", title: "Exit plan mode", kind: "switch_mode", rawInput: { plan: "Cache the search." } }, { "cognition.ai/inferenceToolName": "exit_plan_mode" }));
  const auto = d.feed({ jsonrpc: "2.0", id: "p-auto", method: "session/request_permission", params: { sessionId: "s1", toolCall: { toolCallId: "x-auto" }, options: planOptions } }).at(-1);
  d.ad.answer(auto.request_id, { behavior: "allow" }, "auto");
  assert.equal(d.sent.at(-2).result.outcome.optionId, "plan_accept_edits");
  assert.deepEqual([d.last().method, d.last().params], ["session/set_mode", { sessionId: "s1", modeId: "smart" }]);
  d.feed({ jsonrpc: "2.0", id: d.last().id, result: {} });
  const result = d.feed({ jsonrpc: "2.0", id: d.sent.filter((m) => m.method === "session/prompt").at(-1).id, result: { stopReason: "end_turn" } }).at(-1);
  assert.equal(result.acu, 0, "the replayed turn's ACUs aren't this one's");
});

test("Auto runs as each agent's own reviewed mode: Codex's auto review, Cursor's auto-review, Devin's Smart", () => {
  const sent = [];
  const ad = agents.adapter("codex", { send: (m) => sent.push(m), workdir: "/w", permissionMode: "auto", memoryDir: "/mem", taskDir: "/task" });
  const last = () => sent.filter((m) => m.method && m.id != null).at(-1);
  const reply = (result) => ad.line(JSON.stringify({ jsonrpc: "2.0", id: last().id, result }));
  ad.prompt("Go.");
  reply({});
  assert.deepEqual(last().params, { cwd: "/w", approvalPolicy: "on-request", approvalsReviewer: "auto_review" }, "thread/start");
  reply({ thread: { id: "th1" } });
  const turn = last().params;
  assert.deepEqual([turn.sandboxPolicy.type, turn.approvalPolicy, turn.approvalsReviewer], ["workspaceWrite", "on-request", "auto_review"], "the folder, its reviewer deciding escalations");

  const cursor = agents.command("cursor", { workdir: tmp, permissionMode: "auto" }).args;
  assert.ok(cursor.includes("--auto-review") && !cursor.includes("--force"), "Cursor's classifier, never --force");
  assert.ok(!agents.command("cursor", { workdir: tmp, permissionMode: "acceptEdits" }).args.includes("--auto-review"));

  const d = devin({ permissionMode: "auto" });
  d.ad.prompt("Go.");
  d.reply({});
  d.reply({ sessionId: "s1", modes: modes("accept-edits"), configOptions: [] });
  assert.deepEqual(d.last().params, { sessionId: "s1", modeId: "smart" });
});

test("what Devin asks goes to Bridge and is allowed once; a session Devin can't open fails the turn with its reason", () => {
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
  // Recorded from Devin's Code mode: a command it would run, then its permission request.
  f.feed(f.update({ sessionUpdate: "tool_call", toolCallId: "tb1", title: "Ran echo", kind: "execute", rawInput: { command: "echo hi > out.txt" } }, { "cognition.ai/inferenceToolName": "exec" }));
  const perm = f.feed({ jsonrpc: "2.0", id: 9, method: "session/request_permission", params: { sessionId: "s2", toolCall: { toolCallId: "tb1", _meta: { "cognition.ai/editableCommand": "echo hi > out.txt", "cognition.ai/permissionRule": "Write(/w)" } }, options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }, { optionId: "allow_session", kind: "allow_always" }, { optionId: "allow_always", kind: "allow_always" }, { optionId: "switch_bypass", kind: "allow_always" }, { optionId: "reject_once", kind: "reject_once" }] } }).at(-1);
  assert.deepEqual(perm.request, { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo hi > out.txt" }, tool_use_id: "tb1" }, "the call it's about, as Claude's prompt");
  f.ad.answer(perm.request_id, { behavior: "allow" });
  assert.equal(f.sent.at(-1).result.outcome.optionId, "allow_once", "never a rule that outlives the turn");
  // A subagent's call isn't in the turn's steps: its command still says what it is.
  const sub = f.feed({ jsonrpc: "2.0", id: 10, method: "session/request_permission", params: { toolCall: { toolCallId: "sub1", _meta: { "cognition.ai/editableCommand": "npm test" } }, options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "reject_once", kind: "reject_once" }] } }).at(-1);
  assert.deepEqual([sub.request.tool_name, sub.request.input, sub.request.tool_use_id], ["Bash", { command: "npm test" }, undefined]);
  f.ad.answer(sub.request_id, { behavior: "deny", message: "No." });
  assert.equal(f.sent.at(-1).result.outcome.optionId, "reject_once");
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
  assert.deepEqual(evs, [{ type: "system", subtype: "task_started", task_id: "ag1", tool_use_id: "run1", description: "Read a.txt", subagent_type: "Explore", prompt: task, stoppable: false }]);
  evs = d.feed(d.update({ sessionUpdate: "tool_call", toolCallId: "t9", kind: "read", rawInput: { file_path: "/w/a.txt" } }, { "cognition.ai/inferenceToolName": "read", "cognition.ai/subagent_context": { parentAgentId: "ag1" } }));
  assert.equal(evs[0].parent_tool_use_id, "run1");
  assert.deepEqual(d.feed(d.update(usage(5000, 5000, 10, 0, 1000000, { "cognition.ai/subagent_context": { parentAgentId: "ag1" } }))), [], "its calls fill its own window, not the chat's");
  evs = d.feed(d.update({ sessionUpdate: "tool_call_update", toolCallId: "ag1", status: "completed" }, { "cognition.ai/subagent_completed": { agentId: "ag1", success: true, summary: "42" } }));
  assert.deepEqual(evs[0], { type: "system", subtype: "task_notification", task_id: "ag1", tool_use_id: "run1", status: "completed", summary: "42" });
  evs = d.feed(d.update({ sessionUpdate: "tool_call_update", toolCallId: "run1", status: "completed", content: [{ type: "content", content: { type: "text", text: "42" } }] }));
  assert.equal(evs[0].message.content[0].content, "42");
});

test("Devin's /compact ends its turn once both its answer and its compaction's end are in, in either order", () => {
  const note = (status) => ({ jsonrpc: "2.0", method: "_cognition.ai/compaction", params: { status, sessionId: "s1" } });
  for (const first of ["answer", "notice"]) {
    const d = devin({ sessionId: "s1", permissionMode: "acceptEdits", compact: true });
    d.ad.prompt("/compact");
    d.reply({});
    d.reply({ modes: modes("accept-edits"), configOptions: [] });
    assert.equal(d.last().method, "session/prompt");
    const id = d.last().id;
    const answer = () => d.feed({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    let evs = first === "answer" ? answer() : [];
    assert.ok(!evs.some((e) => e.type === "result"), `${first}: no result before the compaction ends`);
    evs = [...evs, ...d.feed(note("started"), note("completed")), ...(first === "notice" ? answer() : [])];
    assert.deepEqual(evs.filter((e) => e.type === "system").map((e) => e.compact_metadata), [{ trigger: "manual", pre_tokens: 0, post_tokens: 0 }], first);
    assert.equal(evs.filter((e) => e.type === "result").length, 1, first);
  }
  const d = devin({ sessionId: "s1", permissionMode: "acceptEdits", compact: true });
  d.ad.prompt("/compact");
  d.reply({});
  d.reply({ modes: modes("accept-edits"), configOptions: [] });
  d.reply({ stopReason: "end_turn" });
  const [failed] = d.feed(note("failed")).filter((e) => e.type === "result");
  assert.equal(failed.subtype, "error");
  assert.match(failed.result, /couldn't compact/);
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
  assert.deepEqual(last().params, { cwd: "/w", approvalPolicy: "on-request", approvalsReviewer: "user", model: "gpt-6-luna" }, "thread/start");
  assert.equal(sent[0].params.capabilities.experimentalApi, true, "plan mode and its questions are experimental");
  const opened = reply({ thread: { id: "th1" }, model: "gpt-6-luna" });
  assert.deepEqual(opened[0], { type: "system", subtype: "init", session_id: "th1", bridgeAgent: "codex" }, "the thread id goes to the chat with the prompt");
  assert.equal(last().method, "turn/start");
  assert.deepEqual(last().params.sandboxPolicy, { type: "workspaceWrite", writableRoots: ["/mem", "/task"], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }, "accept-edits: the folder, the memory and the report");
  assert.deepEqual([last().params.approvalPolicy, last().params.model, last().params.effort], ["on-request", "gpt-6-luna", "low"], "Codex's own Auto: it asks to go further");
  assert.equal(last().params.collaborationMode, undefined, "never in plan mode: no mode instructions");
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
  evs = feed(note("turn/plan/updated", { explanation: null, plan: [{ step: "Read the files", status: "completed" }, { step: "Add them", status: "inProgress" }] }));
  assert.deepEqual(evs.map((e) => e.message.content[0].name || e.message.content[0].type), ["TodoWrite", "tool_result"], "its task list as Claude's");
  assert.deepEqual(evs[0].message.content[0].input.todos, [{ content: "Read the files", status: "completed" }, { content: "Add them", status: "in_progress" }]);
  const result = feed(note("turn/completed", { turn: { id: "tu1", status: "completed" } })).at(-1);
  assert.equal(result.type, "result");
  assert.equal(result.result, "The sum is 100.");
  assert.deepEqual(result.usage, { input_tokens: 17724 + 138, output_tokens: 53, cache_read_input_tokens: 17664 });
  assert.deepEqual(Object.values(result.modelUsage), [{ contextWindow: 258400 }]);
});

test("Codex resumes its thread in its own plan mode, what it asks goes to Bridge, and its plan approved builds in the same reply", () => {
  const codex = (opts) => {
    const sent = [];
    const ad = agents.adapter("codex", { send: (m) => sent.push(m), workdir: "/w", ...opts });
    const feed = (...msgs) => msgs.flatMap((m) => ad.line(JSON.stringify(m)));
    const last = () => sent.filter((m) => m.method && m.id != null).at(-1);
    const reply = (result) => feed({ jsonrpc: "2.0", id: last().id, result });
    const note = (method, params) => ({ jsonrpc: "2.0", method, params: { threadId: opts.sessionId, turnId: "tu1", ...params } });
    return { ad, sent, feed, last, reply, note };
  };
  const c = codex({ sessionId: "th9", permissionMode: "plan" });
  c.ad.prompt("Plan it.");
  c.reply({});
  assert.deepEqual([c.last().method, c.last().params], ["thread/resume", { threadId: "th9", cwd: "/w", excludeTurns: true }]);
  assert.deepEqual(c.reply({ thread: { id: "th9" }, model: "gpt-6-luna", reasoningEffort: "medium", collaborationMode: { mode: "default" } }).map((e) => e.subtype), ["init"]);
  const start = c.last().params;
  assert.deepEqual([start.sandboxPolicy, start.approvalPolicy], [{ type: "readOnly", networkAccess: false }, "on-request"], "Codex's Read Only preset");
  assert.deepEqual(start.collaborationMode, { mode: "plan", settings: { model: "gpt-6-luna", reasoning_effort: "medium", developer_instructions: null } }, "Codex's own plan mode, on the thread's model");
  c.reply({ turn: { id: "tu1", status: "inProgress" } });

  // A command it wants to run outside its sandbox (recorded; Codex numbers its requests from 0).
  c.feed(c.note("item/started", { item: { type: "commandExecution", id: "ex1", command: "/bin/zsh -lc 'gh pr view 7'", status: "inProgress" } }));
  const cmd = c.feed({ method: "item/commandExecution/requestApproval", id: 0, params: { kind: "command", threadId: "th9", turnId: "tu1", itemId: "ex1", reason: "May I read the PR over the network?", command: "/bin/zsh -lc 'gh pr view 7'", availableDecisions: ["accept", "cancel"] } }).at(-1);
  assert.deepEqual(cmd.request, { subtype: "can_use_tool", tool_name: "Bash", input: { command: "gh pr view 7" }, tool_use_id: "ex1", decision_reason: "May I read the PR over the network?" });
  assert.ok(!c.sent.some((m) => m.id === 0 && m.result), "it waits for the answer");
  c.ad.answer(cmd.request_id, { behavior: "allow", updatedInput: cmd.request.input });
  assert.deepEqual(c.sent.at(-1), { jsonrpc: "2.0", id: 0, result: { decision: "accept" } });
  // Its question (request_user_input) as AskUserQuestion; the answer goes back by question id.
  const q = c.feed({ method: "item/tool/requestUserInput", id: 1, params: { threadId: "th9", turnId: "tu1", itemId: "ui1", isBlocking: true, questions: [{ id: "store", header: "Store", question: "Which store?", options: [{ label: "SQLite (Recommended)", description: "One file." }, { label: "Postgres", description: "A server." }] }] } }).at(-1);
  assert.deepEqual(q.request.input, { questions: [{ question: "Which store?", header: "Store", options: [{ label: "SQLite (Recommended)", description: "One file." }, { label: "Postgres", description: "A server." }], multiSelect: false }] });
  assert.equal(q.request.requires_user_interaction, true);
  c.ad.answer(q.request_id, { behavior: "allow", updatedInput: { ...q.request.input, answers: { "Which store?": "SQLite (Recommended)" } } });
  assert.deepEqual(c.sent.at(-1), { jsonrpc: "2.0", id: 1, result: { answers: { store: { answers: ["SQLite (Recommended)"] } } } });

  // Its plan, proposed as the turn ends: Bridge asks to build it, and the reply waits.
  assert.deepEqual(c.feed(c.note("item/started", { item: { type: "plan", id: "pl1", text: "" } }), c.note("item/plan/delta", { itemId: "pl1", delta: "# Add" }), c.note("item/completed", { item: { type: "plan", id: "pl1", text: "# Add the store\n\n1. Add it." } })), []);
  const asked = c.feed(c.note("turn/completed", { turn: { id: "tu1", status: "completed" } }));
  assert.ok(!asked.some((e) => e.type === "result"), "no result while the plan waits");
  assert.deepEqual(asked.find((e) => e.type === "assistant").message.content[0], { type: "tool_use", id: "pl1", name: "ExitPlanMode", input: { plan: "# Add the store\n\n1. Add it." } });
  const plan = asked.at(-1);
  assert.deepEqual(plan.request, { subtype: "can_use_tool", tool_name: "ExitPlanMode", input: { plan: "# Add the store\n\n1. Add it." }, tool_use_id: "pl1", requires_user_interaction: true });
  assert.equal(c.ad.interrupt(), false, "nothing runs to interrupt: a stop ends it");
  // Approved into accept-edits: the build is a further turn, out of plan mode, in the same reply.
  const build = c.ad.answer(plan.request_id, { behavior: "allow" }, "acceptEdits");
  assert.deepEqual(build.map((e) => e.type), ["user"], "the plan's result, and no new session");
  assert.deepEqual(build[0].message.content[0], { type: "tool_result", tool_use_id: "pl1", content: "Plan approved: building it", is_error: false });
  const next = c.last().params;
  assert.equal(c.last().method, "turn/start");
  assert.deepEqual(next.input, [{ type: "text", text: "Implement the plan.", text_elements: [] }], "Codex's own words for it");
  assert.deepEqual([next.sandboxPolicy.type, next.approvalPolicy, next.collaborationMode.mode], ["workspaceWrite", "on-request", "default"]);
  c.reply({ turn: { id: "tu2", status: "inProgress" } });
  c.feed(c.note("item/completed", { item: { type: "agentMessage", id: "m2", text: "Built it." } }));
  const done = c.feed(c.note("turn/completed", { turn: { id: "tu2", status: "completed" } })).at(-1);
  assert.deepEqual([done.type, done.result], ["result", "Built it."]);

  // Sent back: the reply ends on the plan, your words its result.
  const back = codex({ sessionId: "th8", permissionMode: "plan", model: "gpt-5" });
  back.ad.prompt("Plan it.");
  back.reply({});
  back.reply({ thread: { id: "th8" } });
  back.reply({ turn: { id: "tu1", status: "inProgress" } });
  back.feed(back.note("item/completed", { item: { type: "plan", id: "pl1", text: "1. Add it." } }));
  const p2 = back.feed(back.note("turn/completed", { turn: { id: "tu1", status: "completed" } })).at(-1);
  const sentBack = back.ad.answer(p2.request_id, { behavior: "deny", message: "Cache it too." });
  assert.deepEqual(sentBack[0].message.content[0], { type: "tool_result", tool_use_id: "pl1", content: "Cache it too.", is_error: true });
  assert.deepEqual([sentBack.at(-1).type, sentBack.at(-1).result], ["result", "1. Add it."]);
  // A plan-mode turn without a plan (a question answered) just ends.
  const qa = codex({ sessionId: "th7", permissionMode: "plan" });
  qa.ad.prompt("What does it do?");
  qa.reply({});
  qa.reply({ thread: { id: "th7" }, model: "gpt-5" });
  qa.reply({ turn: { id: "tu1", status: "inProgress" } });
  qa.feed(qa.note("item/completed", { item: { type: "agentMessage", id: "m1", text: "It caches." } }));
  assert.equal(qa.feed(qa.note("turn/completed", { turn: { id: "tu1", status: "completed" } })).at(-1).type, "result");

  // Ask before acting is Read Only too, out of plan mode: a file change asks, with its paths.
  const m = codex({ sessionId: "th6", permissionMode: "manual" });
  m.ad.prompt("Write it.");
  m.reply({});
  m.reply({ thread: { id: "th6" }, model: "gpt-5", collaborationMode: { mode: "plan" } });
  assert.deepEqual([m.last().params.sandboxPolicy.type, m.last().params.approvalPolicy, m.last().params.collaborationMode.mode], ["readOnly", "on-request", "default"], "a thread left in plan mode is taken out of it");
  m.reply({ turn: { id: "tu1", status: "inProgress" } });
  m.feed(m.note("item/started", { item: { type: "fileChange", id: "fc1", changes: [{ path: "/w/notes.md", kind: { type: "add" } }], status: "inProgress" } }));
  const edit = m.feed({ method: "item/fileChange/requestApproval", id: 0, params: { threadId: "th6", turnId: "tu1", itemId: "fc1", reason: null, grantRoot: null } }).at(-1);
  assert.deepEqual([edit.request.tool_name, edit.request.input, edit.request.tool_use_id], ["Edit", { file_path: "/w/notes.md" }, "fc1"]);
  m.ad.answer(edit.request_id, { behavior: "deny", message: "Not yet." });
  assert.deepEqual(m.sent.at(-1), { jsonrpc: "2.0", id: 0, result: { decision: "decline" } });
  m.feed({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { itemId: "m1", delta: "Half" } });
  assert.deepEqual(m.feed({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { status: "interrupted" } } }).map((e) => e.event.type), ["content_block_stop"], "no result: the stop says how it ended");
  m.feed({ jsonrpc: "2.0", id: 9, method: "mcpServer/elicitation/request", params: {} });
  assert.equal(m.sent.at(-1).error.code, -32601, "what it doesn't ask about is refused as before");

  const gone = codex({ sessionId: "lost", permissionMode: "bypassPermissions" });
  gone.ad.prompt("Go.");
  gone.reply({});
  assert.equal(gone.feed({ jsonrpc: "2.0", id: gone.last().id, error: { code: -32600, message: "thread not found" } }).at(-1).result, "thread not found", "Codex's own words");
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
  assert.equal(Object.keys(run("Auto", false).at(-1).modelUsage || {}).length, 0, "Auto picks a model per request: no window to claim");
});

test("Cursor's own usage per model call is the meter's: each call's prompt mid-turn, never the turn's sum", () => {
  assert.deepEqual(agents.command("cursor", { workdir: "/w" }).env, { CURSOR_EMIT_MODEL_CALL_USAGE: "1" }, "asked for, as cursor-agent only says it then");
  const ad = agents.adapter("cursor", { model: "claude-opus-5-5-medium" });
  const feed = (...evs) => evs.flatMap((e) => ad.line(JSON.stringify(e)));
  const call = (id, prompt, cached) => ({ type: "usage", subtype: "model_call", model_call_id: id, usage: { inputTokens: prompt - cached, outputTokens: 40, cacheReadTokens: cached, cacheWriteTokens: 0 }, session_id: "c1" });
  feed({ type: "system", subtype: "init", session_id: "c1", model: "Claude Opus 5 1M" });
  const deltas = [];
  for (const [i, prompt] of [41000, 52000, 63000].entries()) {
    feed({ type: "tool_call", subtype: "started", call_id: `t${i}`, tool_call: { shellToolCall: { args: { command: "ls" } } }, model_call_id: `mc${i}` });
    deltas.push(...streamed(feed(call(`mc${i}`, prompt, prompt - 1000)), "message_delta"));
  }
  assert.deepEqual(streamed(feed(call("mc1", 52000, 51000)), "message_delta"), [], "a call said twice counts once");
  assert.deepEqual(deltas.map((e) => e.usage.input_tokens + e.usage.cache_read_input_tokens + e.usage.cache_creation_input_tokens), [41000, 52000, 63000]);
  assert.deepEqual(deltas.map((e) => e.context_window), [1000000, 1000000, 1000000], "its window rides with each call, as Devin's does");
  const result = feed({ type: "result", subtype: "success", result: "done", usage: { inputTokens: 3000, outputTokens: 120, cacheReadTokens: 153000, cacheWriteTokens: 0 } }).at(-1);
  assert.equal(result.context, undefined, "the stream already said the last call's prompt");
  assert.deepEqual(result.usage, { input_tokens: 3000, output_tokens: 120, cache_read_input_tokens: 153000, cache_creation_input_tokens: 0 }, "the turn's sum is still what it cost");
  assert.deepEqual(feed(call("mc9", 70000, 69000)), [], "a call reported after the result changes nothing");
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

test("Cursor's edits reach the transcript as their file and diff, never the whole file: long ones cut to whole lines, failures in Cursor's words", () => {
  const ad = agents.adapter("cursor");
  const file = "/w/tests/test_invoice_export.py";
  const blocks = (...evs) => evs.flatMap((e) => ad.line(JSON.stringify(e))).flatMap((e) => (e.message && Array.isArray(e.message.content) ? e.message.content : []));
  const started = (id, streamContent) => ({ type: "tool_call", subtype: "started", call_id: id, tool_call: { editToolCall: { args: { path: file, streamContent } } } });
  const completed = (id, streamContent, result) => ({ type: "tool_call", subtype: "completed", call_id: id, tool_call: { editToolCall: { args: { path: file, streamContent }, result } } });
  // As Cursor's success carries it: the whole file before and after, beside the diff.
  const whole = Array.from({ length: 300 }, (_, i) => `def test_case_${i}(): pass`).join("\n");
  const success = (diffString, linesAdded, linesRemoved) => ({ success: { path: file, linesAdded, linesRemoved, diffString, beforeFullFileContent: whole, afterFullFileContent: whole, message: "Wrote the file" } });
  const header = `--- a/tests/test_invoice_export.py\n+++ b/tests/test_invoice_export.py\n`;

  // Six in a row on one file, each its own: the second is the seven-line one whose row opened empty.
  const sent = ["@dataclass", "class FakeBucket:", "    objects: dict = field(default_factory=dict)", "    uploads: int = 0", "", "    def put(self, data):", "        self.uploads += 1"].join("\n");
  const diff = `${header}@@ -8,2 +8,9 @@\n def test_export_writes_bundle(tmp_path):\n${sent.split("\n").map((l) => `+${l}`).join("\n")}\n-    pass\n     assert bundle.exists()`;
  const [use, done, result] = blocks(started("e2", sent), completed("e2", sent, success(diff, 7, 1)));
  assert.deepEqual([use.type, use.name, use.id, use.input], ["tool_use", "Edit", "e2", { file_path: file, streamContent: sent }], "while it runs, the text it sends");
  assert.deepEqual([done.type, done.id, done.input], ["tool_use", "e2", { file_path: file, added: 7, removed: 1, diff }], "done: its diff, the step's input again");
  assert.deepEqual([result.type, result.tool_use_id, result.is_error, result.content], ["tool_result", "e2", false, `Edited ${file}: +7 -1`]);
  const other = blocks(started("e3", "    pass"), completed("e3", "    pass", success(`${header}@@ -20 +20 @@\n-    return 1\n+    pass`, 1, 1)));
  assert.equal(other[1].input.diff.split("\n").at(-1), "+    pass", "the next edit to the same file has its own diff");
  assert.ok(![use, done, result, ...other].some((b) => JSON.stringify(b).includes("def test_case_")), "the whole file is never kept");

  // A long new edit: its text and its diff cut to the whole lines that fit stream.js's 4000.
  const rows = Array.from({ length: 160 }, (_, i) => `    ("invoice_${i}.csv", ${i * 7}, "EUR"),`);
  const long = ["CASES = [", ...rows, "]"].join("\n");
  const longDiff = `${header}@@ -40,0 +40,162 @@\n${long.split("\n").map((l) => `+${l}`).join("\n")}`;
  const [first, last] = blocks(started("e5", long), completed("e5", long, success(longDiff, 162, 0)));
  for (const [b, key, text] of [[first, "streamContent", long], [last, "diff", longDiff]]) {
    const raw = JSON.stringify(b.input);
    assert.ok(raw.length <= 4000, `${key}: ${raw.length} characters`);
    assert.ok(raw.length > 3800, "as much as fits");
    const kept = b.input[key].split("\n");
    assert.ok(text.startsWith(`${b.input[key]}\n`), "whole lines from the start");
    assert.equal(kept.length + b.input.cut, text.split("\n").length, "cut counts the lines left out");
  }
  assert.deepEqual([last.input.added, last.input.removed], [162, 0]);

  // Counts Cursor leaves out come from the diff's hunks, not its file header.
  assert.deepEqual(blocks(completed("e6", "x", { success: { path: file, diffString: `${header}@@ -1 +1,2 @@\n-a\n+b\n+c` } }))[0].input, { file_path: file, added: 2, removed: 1, diff: `${header}@@ -1 +1,2 @@\n-a\n+b\n+c` });
  // Nothing changed: an empty diff. Lines changed but no diff sent: the text it sent.
  const [same, said] = blocks(completed("e7", "import pytest", { success: { path: file, linesAdded: 0, linesRemoved: 0, afterFullFileContent: whole } }));
  assert.deepEqual([same.input, said.content, said.is_error], [{ file_path: file, added: 0, removed: 0, diff: "" }, `No changes to ${file}`, false]);
  assert.deepEqual(blocks(completed("e8", "import pytest", { success: { path: file, linesAdded: 1, linesRemoved: 0 } }))[0].input, { file_path: file, added: 1, removed: 0, streamContent: "import pytest" });

  // What didn't go through fails in Cursor's words, leaving the text it sent as the input.
  const failed = (id, result) => blocks(completed(id, "x", result));
  assert.deepEqual(failed("f1", { rejected: { path: file, reason: "The user rejected this edit" } }).map((b) => [b.type, b.is_error, b.content]), [["tool_result", true, "Rejected: The user rejected this edit"]]);
  assert.equal(failed("f2", { error: { path: file, error: "The string to replace was not found in the file" } })[0].content, "The string to replace was not found in the file");
  assert.equal(failed("f3", { fileNotFound: { path: file } })[0].content, `File not found: ${file}`);
  assert.equal(failed("f4", { writePermissionDenied: { path: file, error: "", isReadonly: true } })[0].content, `Permission denied writing ${file}`);

  // A deleted file's result is what happened, not what it held.
  const del = blocks({ type: "tool_call", subtype: "completed", call_id: "d1", tool_call: { deleteToolCall: { args: { path: file }, result: { success: { path: file, deletedFile: file, fileSize: "9000", prevContent: whole } } } } });
  assert.deepEqual(del.map((b) => [b.is_error, b.content]), [[false, `Deleted ${file}`]]);
});

test("Codex and Devin run protocol servers; Cursor streams partial output", () => {
  assert.deepEqual(agents.command("devin", { workdir: "/w", model: "swe-2-1-max" }), { bin: "devin", args: ["acp", "--process-model", "in-process", "--model", "swe-2-1-max"], rpc: true });
  assert.deepEqual(agents.command("devin", { workdir: "/w" }).args, ["acp", "--process-model", "in-process"]);
  assert.deepEqual(agents.command("codex", { workdir: "/w", sessionId: "th1", permissionMode: "plan" }), { bin: "codex", args: ["app-server"], rpc: true });
  assert.ok(agents.command("cursor", { workdir: "/w" }).args.includes("--stream-partial-output"));
});

const sys = (evs, subtype) => evs.filter((e) => e.type === "system" && e.subtype === subtype);

test("Cursor's subagents are tasks: started with the call, its conversation and summary when it comes back whole; not stoppable", () => {
  const ad = agents.adapter("cursor");
  const feed = (ev) => ad.line(JSON.stringify(ev));
  // Recorded shapes (cursor-agent 2026.12.29): taskToolCall started, then completed with its conversation.
  const args = { description: "Read number from a.txt", prompt: "Read a.txt and report the number.", subagentType: { unspecified: {} }, model: "claude-opus-5-5-xhigh", agentId: "7d9b" };
  let evs = feed({ type: "tool_call", subtype: "started", call_id: "c1", tool_call: { taskToolCall: { args } } });
  assert.deepEqual(sys(evs, "task_started"), [{ type: "system", subtype: "task_started", task_id: "c1", tool_use_id: "c1", description: "Read number from a.txt", subagent_type: "", prompt: "Read a.txt and report the number.", stoppable: false }]);
  const steps = [{ toolCall: { readToolCall: { args: { path: "/w/a.txt" }, result: { success: { content: "The number is 42." } } } } }, { assistantMessage: { text: "42" } }];
  evs = feed({ type: "tool_call", subtype: "completed", call_id: "c1", tool_call: { taskToolCall: { args, result: { success: { conversationSteps: steps, agentId: "cb0b", isBackground: false, durationMs: "5249" } } } } });
  const sub = evs.filter((e) => e.parent_tool_use_id === "c1");
  assert.deepEqual(sub.map((e) => e.message.content[0].type), ["tool_use", "tool_result", "text"], "its steps go to its task");
  assert.equal(sub[0].message.content[0].name, "Read");
  assert.deepEqual(sys(evs, "task_notification")[0], { type: "system", subtype: "task_notification", task_id: "c1", tool_use_id: "c1", status: "completed", summary: "42", usage: { duration_ms: 5249 } });
  assert.equal(evs.at(-1).message.content[0].content, "42", "the call's own result is what it reported");
  assert.equal(ad.stopTask("c1"), false);
});

test("Cursor's background shells are background commands: its terminals file, ended by an await or Cursor's own notice, stopped by their pid", () => {
  const ad = agents.adapter("cursor");
  const feed = (ev) => ad.line(JSON.stringify(ev));
  const args = { command: "sleep 25; echo bg-done > bg.txt", isBackground: true, description: "Background sleep" };
  feed({ type: "tool_call", subtype: "started", call_id: "s1", tool_call: { shellToolCall: { args } } });
  let evs = feed({ type: "tool_call", subtype: "completed", call_id: "s1", tool_call: { shellToolCall: { args, result: { success: { command: args.command, exitCode: 0, stdout: "", shellId: 161842, pid: 999999999, backgroundReason: "SHELL_BACKGROUND_REASON_USER_REQUEST" }, isBackground: true, terminalsFolder: "/h/.cursor/projects/w/terminals" } } } });
  assert.equal(evs[0].message.content[0].content, "Command running in background with ID: 161842");
  assert.deepEqual(sys(evs, "task_started")[0], { type: "system", subtype: "task_started", task_id: "161842", tool_use_id: "s1", description: "Background sleep", is_backgrounded: true, task_type: "local_bash", output_file: "/h/.cursor/projects/w/terminals/161842.txt" });
  evs = feed({ type: "tool_call", subtype: "completed", call_id: "a1", tool_call: { awaitToolCall: { args: { taskId: "161842" }, result: { success: { complete: { taskId: "161842", outputFilePath: "/h/.cursor/projects/w/terminals/161842.txt", exitCode: 0 } } } } } });
  assert.deepEqual(sys(evs, "task_notification")[0], { type: "system", subtype: "task_notification", task_id: "161842", tool_use_id: "s1", status: "completed", summary: "Background command finished (exit code 0)" });
  // Not awaited: Cursor's process waits for it and says so itself.
  evs = feed({ type: "system", subtype: "task_notification", task_id: "161842", status: "success", title: "Background sleep" });
  assert.deepEqual(evs, [{ type: "system", subtype: "task_notification", task_id: "161842", tool_use_id: "s1", status: "completed", summary: "Background command finished" }]);
  assert.deepEqual(feed({ type: "system", subtype: "task_notification", task_id: "nope", status: "success" }), [], "one it never started is nobody's");
  assert.equal(ad.stopTask("161842"), false, "a pid that's gone can't be stopped");
  assert.equal(ad.stopTask("other"), false);
});

test("Devin's background shells are background commands until their shell exits, or kill_shell ends them; ACP can't stop one", () => {
  const d = devin({ permissionMode: "bypassPermissions" });
  d.ad.prompt("Run it in the background.");
  d.reply({});
  d.reply({ sessionId: "s1", modes: modes("bypass"), configOptions: [] });
  // Recorded shapes (devin 3000.18.13): the exec stays in progress, its background meta names the shell.
  d.feed(d.update({ sessionUpdate: "tool_call", toolCallId: "x1", title: "Ran sleep", kind: "execute", rawInput: { command: "sleep 25", timeout: 0 } }, { "cognition.ai/inferenceToolName": "exec" }));
  let evs = d.feed(d.update({ sessionUpdate: "tool_call_update", toolCallId: "x1", status: "in_progress" }, { "cognition.ai/inferenceToolName": "exec", "cognition.ai/background": true, "cognition.ai/backgroundRequested": true, "cognition.ai/backgroundShellId": "63e3b8", "cognition.ai/backgroundCommand": "sleep 25" }));
  assert.equal(evs[0].message.content[0].content, "Command running in background with ID: 63e3b8", "the call is answered when it goes to the background");
  assert.deepEqual(sys(evs, "task_started")[0], { type: "system", subtype: "task_started", task_id: "63e3b8", tool_use_id: "x1", description: "sleep 25", is_backgrounded: true, task_type: "local_bash", stoppable: false });
  assert.deepEqual(d.feed(d.update({ sessionUpdate: "tool_call_update", toolCallId: "x1", status: "in_progress" }, { "cognition.ai/inferenceToolName": "exec", "cognition.ai/background": true, "cognition.ai/backgroundShellId": "63e3b8" })), [], "said again, nothing new");
  evs = d.feed(d.update({ sessionUpdate: "tool_call_update", toolCallId: "x1", status: "completed" }, { "cognition.ai/inferenceToolName": "exec", terminal_exit: { terminal_id: "63e3b8", exit_code: 0, signal: null } }));
  assert.deepEqual(evs, [{ type: "system", subtype: "task_notification", task_id: "63e3b8", tool_use_id: "x1", status: "completed", summary: "Background command finished (exit code 0)" }]);
  assert.deepEqual(d.feed(d.update({ sessionUpdate: "tool_call_update", toolCallId: "x1" }, { "cognition.ai/inferenceToolName": "exec" })), []);
  // Another, ended by Devin's kill_shell.
  d.feed(d.update({ sessionUpdate: "tool_call", toolCallId: "x2", kind: "execute", rawInput: { command: "npm run dev" } }, { "cognition.ai/inferenceToolName": "exec" }));
  d.feed(d.update({ sessionUpdate: "tool_call_update", toolCallId: "x2", status: "in_progress" }, { "cognition.ai/inferenceToolName": "exec", "cognition.ai/background": true, "cognition.ai/backgroundShellId": "aa11" }));
  d.feed(d.update({ sessionUpdate: "tool_call", toolCallId: "k1", rawInput: { shell_id: "aa11" } }, { "cognition.ai/inferenceToolName": "kill_shell" }));
  evs = d.feed(d.update({ sessionUpdate: "tool_call_update", toolCallId: "k1", status: "completed", content: [{ type: "content", content: { type: "text", text: "Killed shell aa11" } }] }));
  assert.deepEqual(sys(evs, "task_notification")[0], { type: "system", subtype: "task_notification", task_id: "aa11", tool_use_id: "x2", status: "stopped", summary: "Background command stopped" });
  assert.equal(d.ad.stopTask, undefined, "ACP has no way to stop one shell");
});

test("Codex's subagents are tasks: their thread's items are its steps, and their turn's end never ends the parent's", () => {
  const sent = [];
  const ad = agents.adapter("codex", { send: (m) => sent.push(m), workdir: "/w", permissionMode: "bypassPermissions" });
  const feed = (...msgs) => msgs.flatMap((m) => ad.line(JSON.stringify(m)));
  const last = () => sent.filter((m) => m.method && m.id != null).at(-1);
  const reply = (result) => feed({ jsonrpc: "2.0", id: last().id, result });
  const main = "th-main", kid = "th-kid";
  const note = (method, params, threadId = main) => ({ jsonrpc: "2.0", method, params: { threadId, ...params } });
  ad.prompt("Use a subagent.");
  reply({});
  reply({ thread: { id: main } });
  reply({ turn: { id: "tu1" } });
  // Recorded shapes (codex 0.180.0, multi_agent): the parent's subAgentActivity, then the child thread's own notices.
  const act = (kind, id) => ({ type: "subAgentActivity", id, kind, agentThreadId: kid, agentPath: "/root/read", model: "gpt-6.3-astra" });
  let evs = feed(note("item/started", { item: act("started", "call_1") }), note("item/completed", { item: act("started", "call_1") }));
  assert.equal(evs.filter((e) => e.type === "assistant")[0].message.content[0].name, "Task");
  assert.deepEqual(sys(evs, "task_started"), [{ type: "system", subtype: "task_started", task_id: kid, tool_use_id: "call_1", description: "read" }], "once");
  evs = feed(
    note("turn/started", { turn: { id: "tu-kid" } }, kid),
    note("item/agentMessage/delta", { itemId: "m1", delta: "Reading" }, kid),
    note("item/started", { item: { type: "commandExecution", id: "e1", command: "/bin/zsh -lc 'cat a.txt'", processId: "6483", status: "inProgress" } }, kid),
    note("item/completed", { item: { type: "commandExecution", id: "e1", command: "/bin/zsh -lc 'cat a.txt'", status: "completed", aggregatedOutput: "The number is 42.\n", exitCode: 0 } }, kid),
    note("item/completed", { item: { type: "agentMessage", id: "m2", text: "42" } }, kid),
    note("thread/tokenUsage/updated", { tokenUsage: { last: { inputTokens: 9000, outputTokens: 5 }, modelContextWindow: 258400 } }, kid),
  );
  assert.ok(evs.every((e) => e.parent_tool_use_id === "call_1"), "nothing of the child's reaches the parent's transcript or meter");
  assert.deepEqual(evs.map((e) => e.message.content[0].type), ["tool_use", "tool_result", "text"]);
  assert.equal(ad.stopTask(kid), true, "a running subagent stops by its own turn");
  assert.deepEqual(sent.at(-1).params, { threadId: kid, turnId: "tu-kid" });
  assert.equal(sent.at(-1).method, "turn/interrupt");
  assert.deepEqual(feed(note("turn/completed", { turn: { id: "tu-kid", status: "completed" } }, kid)), [], "its turn's end isn't this turn's");
  evs = feed(note("item/started", { item: act("completed", "done-1") }));
  assert.deepEqual(sys(evs, "task_notification")[0], { type: "system", subtype: "task_notification", task_id: kid, tool_use_id: "call_1", status: "completed", summary: "42" });
  assert.equal(evs.at(-1).message.content[0].content, "42");
  assert.deepEqual(feed(note("item/completed", { item: act("completed", "done-1") })), [], "once");
  evs = feed(note("turn/completed", { turn: { id: "tu1", status: "completed" } }));
  assert.equal(evs.at(-1).type, "result", "the parent's own end ends the turn");
});

test("Codex's background terminal streams its output to its task and stops through Codex", () => {
  const sent = [];
  const ad = agents.adapter("codex", { send: (m) => sent.push(m), workdir: "/w", permissionMode: "bypassPermissions" });
  const feed = (...msgs) => msgs.flatMap((m) => ad.line(JSON.stringify(m)));
  const last = () => sent.filter((m) => m.method && m.id != null).at(-1);
  const reply = (result) => feed({ jsonrpc: "2.0", id: last().id, result });
  const note = (method, params) => ({ jsonrpc: "2.0", method, params: { threadId: "th1", ...params } });
  ad.prompt("Start the dev server.");
  reply({});
  reply({ thread: { id: "th1" } });
  reply({ turn: { id: "tu1" } });
  const cmd = { type: "commandExecution", id: "exec-1", command: "/bin/zsh -lc 'npm run dev'", processId: "18645", status: "inProgress" };
  feed(note("item/started", { item: cmd }), note("item/commandExecution/outputDelta", { itemId: "exec-1", delta: "ready on :3000\n" }));
  let evs = feed(note("turn/completed", { turn: { id: "tu1", status: "completed" } }));
  assert.deepEqual(sys(evs, "task_output"), [{ type: "system", subtype: "task_output", task_id: "exec-1", text: "ready on :3000\n" }], "what it said before it was a terminal");
  assert.equal(evs.at(-1).type, "result");
  assert.deepEqual(feed(note("item/commandExecution/outputDelta", { itemId: "exec-1", delta: "GET /\n" })), [{ type: "system", subtype: "task_output", task_id: "exec-1", text: "GET /\n" }], "and after its turn");
  assert.equal(ad.stopTask("exec-1"), true);
  assert.deepEqual([sent.at(-1).method, sent.at(-1).params], ["thread/backgroundTerminals/terminate", { threadId: "th1", processId: "18645" }]);
  assert.equal(ad.stopTask("exec-2"), false);
});

test("Codex runs Bridge's guard as a session-flag hook, trusted as its own /hooks would before the thread opens", () => {
  const guard = "/n/node /b/hooks/guard.js codex";
  assert.deepEqual(agents.command("codex", { workdir: "/w", guard }).args, ["app-server", "-c", 'hooks.PreToolUse=[{matcher="*",hooks=[{type="command",command="/n/node /b/hooks/guard.js codex",timeout=10}]}]']);
  const sent = [];
  const ad = agents.adapter("codex", { send: (m) => sent.push(m), workdir: "/w", permissionMode: "acceptEdits", guard });
  const feed = (...msgs) => msgs.flatMap((m) => ad.line(JSON.stringify(m)));
  const last = () => sent.filter((m) => m.method && m.id != null).at(-1);
  const reply = (result) => feed({ jsonrpc: "2.0", id: last().id, result });
  ad.prompt("Hi.");
  reply({});
  assert.deepEqual([last().method, last().params], ["hooks/list", { cwds: ["/w"] }]);
  // Recorded shape (codex 0.180.0): the session flag's hook, untrusted.
  const key = "/<session-flags>/config.toml:pre_tool_use:0:0";
  reply({ data: [{ cwd: "/w", hooks: [{ key: "/u/.codex/hooks.json:pre_tool_use:0:0", eventName: "preToolUse", command: "rtk hook codex", source: "user", trustStatus: "trusted" }, { key, eventName: "preToolUse", command: guard, source: "sessionFlags", currentHash: "sha256:abc", trustStatus: "untrusted" }] }] });
  assert.deepEqual([last().method, last().params], ["config/batchWrite", { edits: [{ keyPath: `hooks.state."${key}"`, value: { trusted_hash: "sha256:abc", enabled: true }, mergeStrategy: "upsert" }], reloadUserConfig: true }]);
  reply({ status: "ok" });
  assert.equal(last().method, "thread/start");
  // Trusted already: straight on.
  const sent2 = [];
  const ad2 = agents.adapter("codex", { send: (m) => sent2.push(m), workdir: "/w", sessionId: "th1", guard });
  ad2.prompt("Hi.");
  ad2.line(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
  ad2.line(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { data: [{ hooks: [{ key, eventName: "preToolUse", command: guard, source: "sessionFlags", currentHash: "sha256:abc", trustStatus: "trusted" }] }] } }));
  assert.equal(sent2.filter((m) => m.method && m.id != null).at(-1).method, "thread/resume");
});

test("the guard goes into Cursor's and Devin's hook files once, beside what's there, replacing an older checkout's", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-guardhome-"));
  process.env.BRIDGE_MCP_HOME = home;
  try {
    const { guardHooks } = require("../server/home");
    fs.mkdirSync(path.join(home, ".cursor"));
    fs.mkdirSync(path.join(home, ".config", "devin"), { recursive: true });
    fs.writeFileSync(path.join(home, ".cursor", "hooks.json"), JSON.stringify({ version: 1, hooks: { preToolUse: [{ command: "node rtk.js", matcher: "Shell" }, { command: '"/old/node" "/old/hooks/guard.js" cursor' }] } }));
    fs.writeFileSync(path.join(home, ".config", "devin", "config.json"), JSON.stringify({ permissions: { allow: [] } }));
    assert.equal(guardHooks().length, 2);
    assert.deepEqual(guardHooks(), [], "nothing the second time");
    const c = JSON.parse(fs.readFileSync(path.join(home, ".cursor", "hooks.json"), "utf8"));
    assert.equal(c.hooks.preToolUse.length, 2);
    assert.equal(c.hooks.preToolUse[0].command, "node rtk.js");
    assert.match(c.hooks.preToolUse[1].command, /hooks\/guard\.js" cursor$/);
    assert.ok(!c.hooks.preToolUse[1].command.includes("/old/"));
    const d = JSON.parse(fs.readFileSync(path.join(home, ".config", "devin", "config.json"), "utf8"));
    assert.deepEqual(d.permissions, { allow: [] });
    assert.match(d.hooks.PreToolUse[0].hooks[0].command, /hooks\/guard\.js" devin$/);
    fs.writeFileSync(path.join(home, ".cursor", "hooks.json"), "{ not json");
    assert.deepEqual(guardHooks(), [], "a file it can't read is left alone");
  } finally {
    delete process.env.BRIDGE_MCP_HOME;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a role's MCP pick reaches Codex: each server Codex's files name and the pick leaves out, off for the process", () => {
  assert.deepEqual(agents.command("codex", { workdir: "/w", mcpOff: ["chrome-devtools", "skl"] }).args, ["app-server", "-c", "mcp_servers.chrome-devtools.enabled=false", "-c", "mcp_servers.skl.enabled=false"]);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-codexmcp-"));
  const was = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    fs.writeFileSync(path.join(home, "config.toml"), 'model = "x"\n[mcp_servers.linear]\nurl = "https://l"\n[mcp_servers.chrome-devtools]\ncommand = "npx"\n[mcp_servers."odd.name"]\ncommand = "x"\n');
    const repo = path.join(home, "repo");
    fs.mkdirSync(path.join(repo, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".codex", "config.toml"), '[mcp_servers.repo-db]\ncommand = "db"\n');
    const { codexMcpOff } = require("../server/session");
    assert.deepEqual(codexMcpOff("all", repo), []);
    assert.deepEqual(codexMcpOff("none", repo), ["linear", "chrome-devtools", "repo-db"], "a name -c can't say stays on");
    assert.deepEqual(codexMcpOff(["linear", "claude.ai Gmail"], repo), ["chrome-devtools", "repo-db"]);
  } finally {
    if (was === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = was;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("an agent changing its own mode mid-turn is a step, a warning whenever it leaves Plan: Devin's mode updates, Cursor's switchMode", () => {
  const { modeStep } = require("../server/stream");
  const d = devin({ permissionMode: "smart" });
  d.ad.prompt("Tidy the exporter.");
  d.reply({ protocolVersion: 1 });
  d.reply({ sessionId: "s1", modes: modes("smart"), configOptions: [] });
  const moved = (id) => d.feed(d.update({ sessionUpdate: "current_mode_update", currentModeId: id })).filter((e) => e.subtype === "mode_changed").map((e) => [e.from, e.to]);
  assert.deepEqual(moved("smart"), [], "the mode Bridge set says nothing");
  assert.deepEqual(moved("plan"), [["smart", "plan"]]);
  assert.deepEqual(moved("bypass"), [["plan", "bypass"]]);
  assert.deepEqual(modeStep("devin", "smart", { from: "smart", to: "plan" }), { kind: "mode", text: "Devin switched itself from Smart to Plan; its next turn starts in Smart again" });
  assert.deepEqual(modeStep("devin", "smart", { from: "plan", to: "bypass" }), { kind: "mode", text: "Devin switched itself from Plan to Bypass Permissions without an approved plan; its next turn starts in Smart again", warn: true }, "a turn that didn't start in Plan warns too");

  const c = agents.adapter("cursor");
  const evs = c.line(JSON.stringify({ type: "tool_call", subtype: "completed", call_id: "sm1", tool_call: { switchModeToolCall: { args: { targetModeId: "agent" }, result: { success: { fromModeId: "plan", toModeId: "agent" } } } } }));
  const ev = evs.find((e) => e.subtype === "mode_changed");
  assert.deepEqual([ev.from, ev.to], ["plan", "agent"]);
  assert.equal(modeStep("cursor", "plan", ev).text, "Cursor switched itself from Plan to Agent without an approved plan; its next turn starts in Plan again");
});
