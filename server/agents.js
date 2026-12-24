/**
 * The agents a session can run on: Claude Code (the default, driven directly
 * by server/jobs.js), Codex, Cursor and Devin.
 *
 * Each non-Claude agent runs headless in the session's folder and its output
 * is translated, line by line, into the same stream-json events Claude Code
 * emits (Devin's from the Agent Client Protocol it speaks on stdio). So one
 * transcript, one watcher and one report contract serve all four: the rest of
 * Bridge never needs to know which agent ran a turn.
 *
 * Switching agents mid-session is a handoff: the incoming agent has none of
 * the conversation, so its first turn opens with a briefing built from the
 * transcript (task, where it runs, what happened, current state), the way a
 * person would hand work over.
 */

const fs = require("fs");
const path = require("path");
const env = require("./env");
const { clip: clipText } = require("./text");

const AGENTS = {
  claude: { label: "Claude", bin: () => env.claudeBin },
  codex: { label: "Codex", bin: () => process.env.CODEX_BIN || "codex" },
  cursor: { label: "Cursor", bin: () => process.env.CURSOR_AGENT_BIN || "cursor-agent" },
  devin: { label: "Devin", bin: () => process.env.DEVIN_BIN || "devin" },
};
const NAMES = Object.keys(AGENTS);

/** Command line for one turn. Cursor takes the prompt on stdin (briefings
 *  run long, and a long argv is fragile); Codex and Devin (`rpc`) run a
 *  protocol server on stdio, and the session, its permissions, model and the
 *  prompt go over it (`appServer`, `acp`). */
function command(agent, { workdir, sessionId, permissionMode, model }) {
  const full = permissionMode === "bypassPermissions";
  const bin = AGENTS[agent].bin();
  // Codex's app server streams each message as it is written; `exec --json`
  // only hands one over whole.
  if (agent === "codex") return { bin, args: ["app-server"], rpc: true };
  if (agent === "cursor") {
    // --approve-mcps: headless, an unapproved server is silently skipped, so
    // the servers enabled in Settings › Servers would never load. Not when
    // the repo brings its own .cursor/mcp.json: those still need your OK in Cursor.
    const ownServers = fs.existsSync(path.join(workdir, ".cursor", "mcp.json"));
    const args = ["-p", "--output-format", "stream-json", "--stream-partial-output", "--trust", ...(ownServers ? [] : ["--approve-mcps"]), "--workspace", workdir];
    // Cursor has no edits-only mode: --force lets it edit and run commands.
    if (full || permissionMode === "acceptEdits") args.push("--force");
    else if (permissionMode === "plan") args.push("--mode", "plan");
    if (sessionId) args.push("--resume", sessionId);
    if (model) args.push("--model", model);
    return { bin, args };
  }
  // In-process, so stopping the process stops the turn.
  if (agent === "devin") return { bin, args: ["acp", "--process-model", "in-process", ...(model ? ["--model", model] : [])], rpc: true };
  throw new Error(`unknown agent: ${agent}`);
}

/* ------------------------------------------------------------ adapters */

const TOOL = {
  shellToolCall: "Bash",
  readToolCall: "Read",
  editToolCall: "Edit",
  writeToolCall: "Write",
  deleteToolCall: "Delete",
  grepToolCall: "Grep",
  globToolCall: "Glob",
  lsToolCall: "LS",
  todoToolCall: "TodoWrite",
  webSearchToolCall: "WebSearch",
  fetchToolCall: "WebFetch",
};

const toolUse = (id, name, input) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
const toolResult = (id, content, isError) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: String(content || "").slice(0, 20000), is_error: !!isError }] } });

/**
 * Claude's partial messages for an agent that streams: `delta` writes text or
 * thinking into the open block (opening the model call and the block as
 * needed), `close` ends the block, `usage` ends the model call with what it
 * cost and the window it ran in (`context_window`).
 */
function partial() {
  const ev = (event) => ({ type: "stream_event", event });
  let open = false;
  let block = null;
  let index = 0;
  const begin = () => (open ? [] : ((open = true), [ev({ type: "message_start", message: { usage: {} } })]));
  const close = () => {
    if (!block) return [];
    const i = block.index;
    block = null;
    return [ev({ type: "content_block_stop", index: i })];
  };
  return {
    close,
    delta(kind, t) {
      const out = [...begin(), ...(block && block.kind !== kind ? close() : [])];
      if (!block) {
        block = { kind, index: index++ };
        out.push(ev({ type: "content_block_start", index: block.index, content_block: kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" } }));
      }
      out.push(ev({ type: "content_block_delta", index: block.index, delta: kind === "text" ? { type: "text_delta", text: t } : { type: "thinking_delta", thinking: t } }));
      return out;
    },
    usage(u, window) {
      const out = [...begin(), ...close(), ev({ type: "message_delta", usage: u, context_window: window })];
      open = false;
      return out;
    },
  };
}

/** A JSON-RPC client over the child's stdin: `request` remembers what to do
 *  with the answer, `answered` does it (returning its events). */
function client(send) {
  let id = 0;
  const calls = new Map();
  return {
    request(method, params, then) {
      calls.set(++id, then);
      send({ jsonrpc: "2.0", id, method, params });
      return [];
    },
    answered(m) {
      const then = calls.get(m.id);
      calls.delete(m.id);
      return then ? then(m.result || {}, m.error) : [];
    },
  };
}

/** A translator for one turn: `line(json)` returns Claude-shaped events,
 *  `end()` returns whatever closes the turn. Codex's (`appServer`) and
 *  Devin's (`acp`) also answer back through `opts.send` and start with
 *  `prompt(text)`. */
function adapter(agent, opts = {}) {
  if (agent === "devin") return acp(opts);
  if (agent === "codex") return appServer(opts);
  return cursor();
}

/**
 * One Cursor turn: `cursor-agent -p --output-format stream-json
 * --stream-partial-output`. Text arrives as deltas (assistant events without
 * a model_call_id), then once whole (with one), which closes the block;
 * thinking as `thinking` deltas. Tool calls are started and completed.
 */
function cursor() {
  const started = Date.now();
  const p = partial();
  let resulted = false;
  let streamed = ""; // the text block in flight, to tell its whole copy from a delta
  let window = 0;
  let model = "";
  let tools = 0;
  const result = (extra = {}) => {
    resulted = true;
    return [...p.close(), { type: "result", subtype: "success", result: "", duration_ms: Date.now() - started, usage: {}, total_cost_usd: 0, ...(window ? { modelUsage: { [model || "cursor"]: { contextWindow: window } } } : {}), ...extra }];
  };
  const line = (ev) => {
    if (ev.type === "system" && ev.subtype === "init") {
      model = ev.model || "";
      window = cursorWindow(model);
      return [{ type: "system", subtype: "init", session_id: ev.session_id, bridgeAgent: "cursor", model: ev.model }];
    }
    if (ev.type === "thinking") {
      if (ev.subtype === "delta" && ev.text) return p.delta("thinking", ev.text);
      return ev.subtype === "completed" ? p.close() : [];
    }
    if (ev.type === "assistant") {
      const t = ((ev.message || {}).content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
      if (!t) return [];
      // The whole message after its deltas: the block is done.
      if (ev.model_call_id || (streamed && t === streamed)) {
        const out = streamed ? p.close() : [...p.delta("text", t), ...p.close()];
        streamed = "";
        return out;
      }
      streamed += t;
      return p.delta("text", t);
    }
    if (ev.type === "tool_call") {
      const [key, call] = Object.entries(ev.tool_call || {})[0] || ["tool", {}];
      const name = TOOL[key] || key.replace(/ToolCall$/, "");
      const args = call.args || {};
      const input = name === "Bash" ? { command: args.command } : args.path ? { file_path: args.path, ...args } : args;
      if (ev.subtype === "started") {
        tools++;
        streamed = "";
        return [...p.close(), toolUse(ev.call_id, name, input)];
      }
      if (ev.subtype === "completed") {
        const r = call.result || {};
        const ok = r.success || (!r.error && !r.failure);
        const body = (r.success && (r.success.stdout || r.success.content || r.success.output)) || (r.error && (r.error.message || r.error.stderr)) || JSON.stringify(r).slice(0, 4000);
        return [toolResult(ev.call_id, typeof body === "string" ? body : JSON.stringify(body), !ok)];
      }
      return [];
    }
    if (ev.type === "result") {
      const u = ev.usage || {};
      const usage = { input_tokens: u.inputTokens || 0, output_tokens: u.outputTokens || 0, cache_read_input_tokens: u.cacheReadTokens || 0, cache_creation_input_tokens: u.cacheWriteTokens || 0 };
      // Cursor reports the turn's sum only. A turn without tool calls is one
      // model call, so that sum is what the window held; otherwise no one knows.
      const context = tools ? 0 : usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens;
      return result({ subtype: ev.is_error ? "error" : "success", result: ev.result || "", duration_ms: ev.duration_ms || Date.now() - started, usage, ...(context ? { context } : {}) });
    }
    return [];
  };
  return {
    line(raw) {
      let ev;
      try {
        ev = JSON.parse(raw);
      } catch {
        return [];
      }
      return line(ev);
    },
    end() {
      return resulted ? [] : result({ subtype: "error", result: "Cursor ended without finishing the turn" });
    },
  };
}

/** Cursor's window for a model, by the label it runs under ("Claude Opus 5 1M
 *  Thinking"): the 1M variants say so; the rest run in Cursor's standard 200k. */
const cursorWindow = (label) => (!label ? 0 : /\b1M\b/.test(label) ? 1_000_000 : 200_000);

/* ---------------------------------------------- Codex over its app server */

/** Bridge's permission modes as Codex sandboxes. It never asks (approvals
 *  `never`, as `codex exec`): what the sandbox refuses fails. */
function codexSandbox(permissionMode, writable) {
  if (permissionMode === "bypassPermissions") return { type: "dangerFullAccess" };
  if (permissionMode === "plan") return { type: "readOnly", networkAccess: false };
  // The shared memory and the task folder sit outside the worktree: memory
  // proposals and the report must be writable.
  return { type: "workspaceWrite", writableRoots: writable, networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
}

/**
 * One Codex turn over its app server (`codex app-server`, JSON-RPC on stdio:
 * the protocol Codex's own apps use, where `codex exec --json` hands over a
 * message only once it is whole). `prompt(text)` starts or resumes the thread
 * and starts the turn with the chat's sandbox, model and effort. What streams
 * back, translated:
 *
 *   item/agentMessage/delta, item/reasoning/*Delta   text and thinking deltas
 *   item/started, item/completed                     tool_use, then its tool_result
 *   thread/tokenUsage/updated                        one model call: its prompt and
 *                                                    Codex's window for the model
 *   turn/completed                                   the result
 */
function appServer({ send, workdir = "", sessionId = "", permissionMode = "", model = "", effort = "", memoryDir = "", taskDir = "" }) {
  const started = Date.now();
  const full = permissionMode === "bypassPermissions";
  const rpc = client(send);
  const p = partial();
  let thread = sessionId;
  let text = "";
  let live = false;
  let resulted = false;
  let last = "";
  let window = 0;
  let counted = "";
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 };
  const deltas = new Set(); // items whose text streamed
  const opened = new Set(); // tool items already shown

  const result = (extra = {}) => {
    resulted = true;
    return [...p.close(), { type: "result", subtype: "success", result: last, duration_ms: Date.now() - started, usage, total_cost_usd: 0, ...(window ? { modelUsage: { [model || "codex"]: { contextWindow: window } } } : {}), ...extra }];
  };
  const fail = (method, e) => (resulted ? [] : result({ subtype: "error", result: `Codex ${method}: ${e.message || "failed"}` }));

  // The thread id goes to the chat with the prompt, as Devin's does.
  const go = () => {
    live = true;
    const sandboxPolicy = codexSandbox(permissionMode, [memoryDir, taskDir].filter(Boolean));
    const params = { threadId: thread, input: [{ type: "text", text, text_elements: [] }], cwd: workdir, approvalPolicy: "never", sandboxPolicy, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
    return [{ type: "system", subtype: "init", session_id: thread, bridgeAgent: "codex" }, ...rpc.request("turn/start", params, (_, e) => (e ? fail("turn/start", e) : []))];
  };

  /** A tool item as Claude's tool_use, or null for one that isn't a tool. */
  const tool = (it) => {
    if (it.type === "commandExecution") return { name: "Bash", input: { command: unwrapShell(it.command) } };
    if (it.type === "fileChange") return { name: "Edit", input: { file_path: (it.changes || []).map((c) => c.path).join(", ") } };
    if (it.type === "mcpToolCall") return { name: `mcp__${it.server}__${it.tool}`, input: it.arguments || {} };
    if (it.type === "webSearch") return { name: "WebSearch", input: { query: it.query || "" } };
    return null;
  };
  const output = (it) => {
    if (it.type === "commandExecution") return [it.aggregatedOutput, it.status === "failed" || it.status === "declined" || (it.exitCode != null && it.exitCode !== 0)];
    if (it.type === "fileChange") return [(it.changes || []).map((c) => `${(c.kind || {}).type || "update"} ${c.path}`).join("\n"), it.status === "failed" || it.status === "declined"];
    if (it.type === "mcpToolCall") return [JSON.stringify(it.result || it.error || ""), !!it.error];
    return ["", false];
  };

  const item = (it, done) => {
    if (it.type === "agentMessage") {
      if (!done) return [];
      if (it.text) last = it.text;
      // A message that didn't stream arrives whole.
      return deltas.has(it.id) || !it.text ? p.close() : [...p.delta("text", it.text), ...p.close()];
    }
    if (it.type === "reasoning") {
      if (!done) return [];
      const t = [...(it.summary || []), ...(it.content || [])].join("\n\n");
      return deltas.has(it.id) || !t ? p.close() : [...p.delta("thinking", t), ...p.close()];
    }
    const t = tool(it);
    if (!t) return [];
    const out = [];
    if (!opened.has(it.id)) {
      opened.add(it.id);
      out.push(...p.close(), toolUse(it.id, t.name, t.input));
    }
    if (done) {
      const [body, failed] = output(it);
      out.push(toolResult(it.id, body, failed));
    }
    return out;
  };

  const notified = (method, q) => {
    if (method === "item/agentMessage/delta" || method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") {
      if (!q.delta) return [];
      deltas.add(q.itemId);
      return p.delta(method === "item/agentMessage/delta" ? "text" : "thinking", q.delta);
    }
    if (method === "item/reasoning/summaryPartAdded") return deltas.has(q.itemId) ? p.delta("thinking", "\n\n") : [];
    if (method === "item/started" || method === "item/completed") return item(q.item || {}, method === "item/completed");
    if (method === "thread/tokenUsage/updated") {
      const t = q.tokenUsage || {};
      const l = t.last || {};
      const key = [l.totalTokens, l.inputTokens, l.outputTokens, (t.total || {}).totalTokens].join();
      if (key === counted) return [];
      counted = key;
      // Codex counts cached input inside inputTokens; Claude's leaves it out.
      const one = { input_tokens: Math.max(0, (l.inputTokens || 0) - (l.cachedInputTokens || 0)), cache_read_input_tokens: l.cachedInputTokens || 0, cache_creation_input_tokens: 0, output_tokens: (l.outputTokens || 0) + (l.reasoningOutputTokens || 0) };
      usage.input_tokens += one.input_tokens;
      usage.cache_read_input_tokens += one.cache_read_input_tokens;
      usage.output_tokens += one.output_tokens;
      window = Number(t.modelContextWindow) || window;
      return p.usage(one, window);
    }
    if (method === "turn/completed") {
      const turn = q.turn || {};
      // Bridge stopped it: the stop says how it ended.
      if (turn.status === "interrupted") return p.close();
      return turn.status === "failed" ? result({ subtype: "error", result: (turn.error && turn.error.message) || last || "Codex failed" }) : result();
    }
    return [];
  };

  return {
    line(raw) {
      let m;
      try {
        m = JSON.parse(raw);
      } catch {
        return [];
      }
      if (m.id != null && !m.method) return rpc.answered(m);
      // It asks only what its sandbox refuses, which approvals `never` rules out;
      // full access allows it, the rest refuses.
      if (m.id != null) {
        if (/requestApproval$/.test(m.method)) send({ jsonrpc: "2.0", id: m.id, result: { decision: full ? "accept" : "decline" } });
        else send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
        return [];
      }
      if (!live || resulted) return [];
      return notified(m.method, m.params || {});
    },
    prompt(t) {
      text = t;
      rpc.request("initialize", { clientInfo: { name: "bridge", title: "Bridge", version: "1" }, capabilities: { experimentalApi: false, requestAttestation: false } }, (r, e) => {
        if (e) return fail("initialize", e);
        send({ jsonrpc: "2.0", method: "initialized" });
        if (thread) return rpc.request("thread/resume", { threadId: thread, cwd: workdir, excludeTurns: true }, (_, e2) => (e2 ? fail("thread/resume", e2) : go()));
        return rpc.request("thread/start", { cwd: workdir, approvalPolicy: "never", ...(model ? { model } : {}) }, (r2, e2) => {
          if (e2) return fail("thread/start", e2);
          thread = (r2.thread || {}).id || "";
          return go();
        });
      });
    },
    end() {
      return resulted ? [] : result({ subtype: "error", result: last || "Codex ended without finishing the turn" });
    },
  };
}

/* ------------------------------------------------------- Devin over ACP */

// Bridge's permission modes as Devin's session modes. Plan is Devin's own: it
// writes a plan and asks to leave plan mode, which is refused, so the turn
// ends on the plan (relay approves it then: docs/dev/harness.md). Manual is
// Ask, read-only, since no one can be asked mid-turn.
const DEVIN_MODES = { plan: "plan", manual: "ask", acceptEdits: "accept-edits", bypassPermissions: "bypass" };

// Devin's tools under Claude Code's names, so the transcript, the task list and
// the subagent cards read them the same way.
const DEVIN_TOOLS = {
  read: "Read",
  write: "Write",
  edit: "Edit",
  exec: "Bash",
  grep: "Grep",
  find_file_by_name: "Glob",
  todo_write: "TodoWrite",
  webfetch: "WebFetch",
  web_search: "WebSearch",
  skill: "Skill",
  ask_user_question: "AskUserQuestion",
  exit_plan_mode: "ExitPlanMode",
  notebook_edit: "NotebookEdit",
  get_output: "BashOutput",
  kill_shell: "KillShell",
};

/** A Devin tool call as Claude's tool_use: `{ name, input }`. */
function devinTool(u) {
  const raw = u.rawInput || {};
  const name = (u._meta || {})["cognition.ai/inferenceToolName"] || "";
  const file = ((u.locations || [])[0] || {}).path || ((u.content || []).find((c) => c.type === "diff") || {}).path || "";
  if (name === "run_subagent") return { name: "Task", input: { description: raw.title || "", prompt: raw.task || "", subagent_type: raw.profile || "" } };
  if (name === "mcp_call_tool") return { name: `mcp__${raw.server_name}__${raw.tool_name}`, input: raw.arguments || {} };
  if (name === "write_plan") return { name: "Write", input: { ...raw, file_path: file } };
  return { name: DEVIN_TOOLS[name] || name || "tool", input: Object.keys(raw).length ? raw : file ? { file_path: file } : { title: u.title || "" } };
}

/** What a finished tool call returned: its text, or the files a diff touched. */
const devinOutput = (content) =>
  (content || [])
    .map((c) => (c.type === "diff" ? c.path : c.type === "content" && c.content && c.content.type === "text" ? c.content.text : ""))
    .filter(Boolean)
    .join("\n");

const SPEED_WORDS = { lightning: "ultrafast", priority: "fast" };

/**
 * The next session setting toward Devin model `uid`, or null once the session
 * runs it. ACP lists each model family once (as its default variant's id), its
 * thinking level and speed as settings of their own, so a variant such as
 * `claude-opus-5-5-max-fast` is its family's entry, then `max`, then `fast`.
 * `--model` sets a new session; a loaded one keeps its own until told.
 */
function devinSetting(uid, options) {
  const opt = (id) => options.find((o) => o.id === id) || {};
  const values = (id) => (opt(id).options || []).map((x) => x.value);
  const family = values("model")
    .map((v) => ({ v, base: v.replace(/-[^-]+$/, "") }))
    .filter(({ v, base }) => uid === v || uid === base || uid.startsWith(`${base}-`))
    .sort((a, b) => b.base.length - a.base.length)[0];
  if (!family) return null;
  if (opt("model").currentValue !== family.v) return { configId: "model", value: family.v };
  const words = uid.slice(family.base.length + 1).split("-").filter(Boolean);
  const levels = values("thought_level");
  const level = words.find((w) => levels.includes(w)) || family.v.slice(family.base.length + 1);
  if (levels.includes(level) && opt("thought_level").currentValue !== level) return { configId: "thought_level", value: level };
  const speeds = values("speed");
  const speed = speeds.find((s) => s !== "standard" && words.some((w) => w === s || SPEED_WORDS[w] === s)) || (speeds.includes("standard") ? "standard" : "");
  if (speed && opt("speed").currentValue !== speed) return { configId: "speed", value: speed };
  return null;
}

/**
 * One Devin turn over ACP (`devin acp`, JSON-RPC on stdio). `prompt(text)`
 * opens the session (`session/load` replays its history first: ignored), sets
 * its mode and model and sends the prompt. What streams back, translated:
 *
 *   agent_message_chunk, agent_thought_chunk   text and thinking deltas (stream_event)
 *   tool_call, tool_call_update                 tool_use, then its tool_result
 *   usage_update                                one model call: message_delta with its
 *                                               prompt, `context_window` its window
 *   a subagent's tool calls                     its task (task_started, parent_tool_use_id)
 *   _cognition.ai/turn_stats                    the turn's ACUs, its subagents' included
 *
 * A permission request is refused, or allowed once in full access: no one can
 * be asked mid-turn, as in Devin's own headless mode.
 */
function acp({ send, workdir = "", sessionId = "", permissionMode = "", model = "" }) {
  const started = Date.now();
  const rpc = client(send);
  const call = rpc.request;
  const p = partial();
  let sid = sessionId;
  let text = "";
  let live = false; // the prompt is out: what streams now is this turn
  let resulted = false;
  let acu = 0;
  let window = 0;
  let tries = 0;
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 };
  let counted = ""; // the model call last counted: Devin reports each one twice
  let said = ""; // text since the last tool call: the answer, when the turn ends
  let before = ""; // the last stretch of text before that, if the turn ends on a tool
  const tools = new Map(); // tool call id -> { u, name, input }
  const subagents = new Map(); // subagent id -> the run_subagent call that started it

  const result = (extra = {}) => {
    resulted = true;
    return [
      ...p.close(),
      { type: "result", subtype: "success", result: said.trim() ? said : before, duration_ms: Date.now() - started, usage, total_cost_usd: 0, acu, ...(window ? { modelUsage: { [model || "devin"]: { contextWindow: window } } } : {}), ...extra },
    ];
  };
  const fail = (method, e) => (resulted ? [] : result({ subtype: "error", result: `Devin ${method}: ${e.message || "failed"}${typeof e.data === "string" ? ` (${e.data})` : ""}` }));

  // The session, then its mode, its model and the prompt, one request at a time.
  const opened = (r, e) => {
    if (e) return fail(sid ? "session/load" : "session/new", e);
    sid = sid || r.sessionId;
    const mode = DEVIN_MODES[permissionMode] || "ask";
    const options = r.configOptions || [];
    if ((r.modes || {}).currentModeId === mode) return configure(options);
    return call("session/set_mode", { sessionId: sid, modeId: mode }, (_, e2) => (e2 ? fail("session/set_mode", e2) : configure(options)));
  };
  const configure = (options) => {
    const next = model && tries++ < 4 && devinSetting(model, options);
    // A setting Devin refuses leaves the session's own: worth more than a failed turn.
    if (next) return call("session/set_config_option", { sessionId: sid, ...next }, (r, e) => (e ? go() : configure(r.configOptions || [])));
    return go();
  };
  // The session id goes to the chat with the prompt, before a word comes back:
  // a turn stopped or interrupted from here on is resumed by the next. One
  // stopped earlier never told Devin anything, so the next starts afresh with
  // the instructions only a new session gets.
  const go = () => {
    live = true;
    const init = { type: "system", subtype: "init", session_id: sid, bridgeAgent: "devin", ...(model ? { model } : {}) };
    return [init, ...call("session/prompt", { sessionId: sid, prompt: [{ type: "text", text }] }, (r, e) => {
      if (e) return fail("session/prompt", e);
      const reason = r.stopReason || "end_turn";
      // Devin cancels the turn when Bridge stops it (SIGTERM): the stop says how it ended.
      if (reason === "cancelled") return p.close();
      return reason === "end_turn" ? result() : result({ subtype: reason, result: said.trim() || before || `Devin stopped: ${reason}` });
    })];
  };

  const update = (u) => {
    const meta = u._meta || {};
    const parent = (meta["cognition.ai/subagent_context"] || {}).parentAgentId;
    const mine = !parent || parent === "root";
    switch (u.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const t = (u.content || {}).type === "text" ? u.content.text : "";
        if (!t || !mine) return [];
        if (u.sessionUpdate === "agent_message_chunk") said += t;
        return p.delta(u.sessionUpdate === "agent_message_chunk" ? "text" : "thinking", t);
      }
      case "usage_update": {
        const input = Number(meta["cognition.ai/inputTokens"]) || 0;
        const cached = Number(meta["cognition.ai/cachedReadTokens"]) || 0;
        const output = Number(meta["cognition.ai/outputTokens"]) || 0;
        const key = [u.used, input, cached, output].join();
        if (!mine || key === counted) return [];
        counted = key;
        // Devin's input counts the cached part; Claude's leaves it out.
        const one = { input_tokens: Math.max(0, (input || Number(u.used) - output || 0) - cached), cache_read_input_tokens: cached, cache_creation_input_tokens: 0, output_tokens: output };
        usage.input_tokens += one.input_tokens;
        usage.cache_read_input_tokens += cached;
        usage.output_tokens += output;
        window = Number(u.size) || window;
        return p.usage(one, window);
      }
      case "tool_call": {
        const t = devinTool(u);
        if (!mine) {
          const use = subagents.get(parent);
          return use ? [{ type: "assistant", parent_tool_use_id: use, message: { content: [{ type: "tool_use", id: u.toolCallId, name: t.name, input: t.input }] } }] : [];
        }
        tools.set(u.toolCallId, { u, ...t });
        if (said.trim()) before = said;
        said = "";
        return [...p.close(), toolUse(u.toolCallId, t.name, t.input)];
      }
      case "tool_call_update": {
        const start = meta["cognition.ai/subagent_started"];
        if (start) {
          const tasks = [...tools.entries()].filter(([, t]) => t.name === "Task").reverse();
          const [use] = tasks.find(([, t]) => t.input.prompt === start.task) || tasks[0] || [];
          if (!use) return [];
          subagents.set(start.agentId, use);
          return [{ type: "system", subtype: "task_started", task_id: start.agentId, tool_use_id: use, description: start.title || "", subagent_type: start.profile || "", prompt: start.task || "" }];
        }
        const done = meta["cognition.ai/subagent_completed"];
        if (done) {
          const use = subagents.get(done.agentId);
          return use ? [{ type: "system", subtype: "task_notification", task_id: done.agentId, tool_use_id: use, status: done.success === false ? "failed" : "completed", summary: done.summary || "" }] : [];
        }
        const tool = tools.get(u.toolCallId);
        if (!tool) return [];
        const out = [];
        if (u.content && u.content.length) tool.u = { ...tool.u, content: u.content };
        if (u.rawInput && Object.keys(u.rawInput).length) {
          Object.assign(tool, devinTool({ ...tool.u, rawInput: u.rawInput }));
          out.push(toolUse(u.toolCallId, tool.name, tool.input));
        }
        if (u.status === "completed" || u.status === "failed") {
          tools.delete(u.toolCallId);
          // Leaving plan mode, refused on purpose: the plan is done, not failed.
          const held = tool.name === "ExitPlanMode" && meta["cognition.ai/rejected"];
          out.push(toolResult(u.toolCallId, held ? "Plan ready for review" : devinOutput(tool.u.content), u.status === "failed" && !held));
        }
        return out;
      }
      default:
        return [];
    }
  };

  return {
    line(raw) {
      let m;
      try {
        m = JSON.parse(raw);
      } catch {
        return [];
      }
      if (m.id != null && !m.method) return rpc.answered(m);
      if (m.method === "session/request_permission") {
        const pick = ((m.params || {}).options || []).find((o) => o.kind === (permissionMode === "bypassPermissions" ? "allow_once" : "reject_once"));
        send({ jsonrpc: "2.0", id: m.id, result: { outcome: pick ? { outcome: "selected", optionId: pick.optionId } : { outcome: "cancelled" } } });
        return [];
      }
      // Files and terminals: Bridge never offers them, so Devin never needs to ask.
      if (m.id != null) {
        send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
        return [];
      }
      if (!live || resulted) return [];
      if (m.method === "session/update") return update((m.params || {}).update || {});
      if (m.method === "_cognition.ai/turn_stats") {
        const d = ((m.params || {}).responseDimensions || []).find((x) => x.uid === "acu");
        if (d) acu = Number((d.kind || {}).value) || acu;
      }
      return [];
    },
    /** The turn's prompt, once its checkpoint is taken: the session opens now. */
    prompt(t) {
      text = t;
      call("initialize", { protocolVersion: 1, clientCapabilities: {} }, (r, e) => (e ? fail("initialize", e) : call(sid ? "session/load" : "session/new", { ...(sid ? { sessionId: sid } : {}), cwd: workdir, mcpServers: [] }, opened)));
    },
    /** The child closed its stdout before the turn's answer. */
    end() {
      return resulted ? [] : result({ subtype: "error", result: said.trim() || before || "Devin ended without finishing the turn" });
    },
  };
}

/** `/bin/zsh -lc 'cat a.txt'` reads better as `cat a.txt`. */
function unwrapShell(cmd) {
  const c = String(cmd || "");
  const single = /^\/bin\/(?:ba|z)?sh -lc '([\s\S]*)'$/.exec(c);
  if (single) return single[1].replace(/'\\''/g, "'");
  const double = /^\/bin\/(?:ba|z)?sh -lc "([\s\S]*)"$/.exec(c);
  return double ? double[1].replace(/\\(["\\$`])/g, "$1") : c;
}

/* ------------------------------------------------------------- handoff */

/**
 * The briefing an agent gets when it picks a session up from another agent:
 * everything since it last worked here (or all of it, if it never has).
 * Returns "" when no handoff is needed.
 */
function handoff(run, agent, { meta = {}, report = null } = {}) {
  const msgs = run.messages || [];
  const assistants = msgs.filter(worked);
  if (!assistants.length) return "";
  const prev = assistants[assistants.length - 1].agent;
  if (prev === agent) return "";
  let since = 0;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (worked(msgs[i]) && msgs[i].agent === agent) {
      since = i + 1;
      break;
    }
  }
  return briefing(run, {
    meta,
    report,
    since,
    title: `# Handoff: you are taking over this session from ${AGENTS[prev].label}`,
    intro: "You have none of the earlier conversation, so here is the briefing. Treat it as the state of the work, check it against the repo (`git status`, `git log -5`), and carry on.",
  });
}

// A turn that failed before doing anything isn't "having worked here".
const worked = (m) => m.role === "assistant" && (m.state === "done" || m.state === "stopped" || String(m.text || "").trim() || (m.steps || []).length);

/**
 * A briefing of a session: task, where it runs, latest report and the
 * conversation from message `since` on. Shared by the handoff, compaction
 * for agents without a native /compact, and `#` session references.
 */
function briefing(run, { meta = {}, report = null, since = 0, title = "", intro = "", transcript = "", now = true, lines: max = 30 } = {}) {
  const msgs = run.messages || [];
  const clip = (s, n) => clipText(String(s || "").trim(), n, "…");
  const lines = [];
  for (const m of msgs.slice(since)) {
    if (m.role === "assistant") {
      if (m.kind === "compact") continue;
      const tools = (m.steps || []).filter((s) => s.kind === "tool").map((s) => `${s.name}${s.detail ? ` ${clip(s.detail, 80)}` : ""}`);
      // Messages steered into the turn were the user's too.
      for (const s of (m.steps || []).filter((x) => x.kind === "steer")) lines.push(`- User (mid-turn): ${clip(s.text, 1500)}`);
      lines.push(`- ${(AGENTS[m.agent] || { label: m.agent }).label}${tools.length ? ` (used: ${tools.slice(-8).join("; ")})` : ""}: ${clip(m.text, 1200) || "(no reply)"}`);
    } else if (m.role === "user" || m.role === "slack") {
      lines.push(`- ${m.role === "user" ? "User" : m.who || "Slack"}: ${clip(m.text, 1500)}`);
    } else if (m.role === "event") {
      lines.push(`- Event: ${clip(m.text, 300)}`);
    }
  }
  const linear = run.links && typeof run.links.linear === "string" ? run.links.linear : run.linearUrl;
  const where = [
    meta.worktree && `- Worktree (work here): ${meta.worktree}`,
    meta.branch && `- Branch: ${meta.branch}`,
    meta.repo && `- Main checkout (do not edit): ${meta.repo}`,
    ...require("./store").prLinks(run, meta).map((u) => `- Pull request: ${u}`),
    linear && `- Linear issue: ${linear}`,
    run.permalink && `- Slack thread: ${run.permalink}`,
    transcript && `- Full transcript (JSON): ${transcript}`,
  ].filter(Boolean);
  return [
    title,
    "",
    intro,
    "",
    "## Task",
    clip(run.who && run.kind === "task" ? `${run.who}\n\n${run.text}` : run.text, 2000) || "(see the conversation below)",
    where.length ? "\n## Where" : "",
    ...where,
    report && report.parsed && report.parsed.tldr ? `\n## Latest report\n${clip(report.parsed.tldr, 1500)}` : "",
    "",
    `## Conversation so far${since ? ` (since you last worked here)` : ""}`,
    ...lines.slice(-max),
    "",
    now ? "## Now" : "",
  ]
    .filter((l) => l != null && l !== false)
    .join("\n");
}

/* ------------------------------------------------------------- catalog */

const { execFile } = require("child_process");

// A binary the OS can't run (ENOEXEC, EACCES) makes execFile throw instead of
// calling back: count it as missing rather than failing the whole catalog.
const sh = (bin, args, timeout = 30000) =>
  new Promise((resolve) => {
    try {
      execFile(bin, args, { timeout, maxBuffer: 64e6, env: env.childEnv() }, (err, out) => resolve(err ? null : String(out)));
    } catch {
      resolve(null);
    }
  });

const CLAUDE_MODELS = [
  { id: "opus", label: "Opus", hint: "Latest Opus · most capable", alias: true },
  { id: "sonnet", label: "Sonnet", hint: "Latest Sonnet · fast, still strong at code", alias: true },
  { id: "haiku", label: "Haiku", hint: "Latest Haiku · cheapest", alias: true },
  { id: "fable", label: "Fable", hint: "Latest Fable · the frontier model", alias: true },
];

/**
 * What Claude Code itself offers in a folder: its slash commands (built-ins,
 * skills, plugins, with descriptions) and its model menu (aliases, versions,
 * effort levels). Both come back in the answer to the stream-json
 * `initialize` handshake, which costs no tokens: nothing is sent to a model.
 * Cached per folder for ten minutes.
 */
const probes = new Map();
function claudeProbe(dir, { refresh = false } = {}) {
  const key = dir || "";
  const hit = probes.get(key);
  if (hit && !refresh && Date.now() - hit.at < 10 * 60_000) return hit.promise;
  const promise = new Promise((resolve) => {
    const { spawn } = require("child_process");
    const bin = env.claudeBin;
    const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence"];
    const [cmd, argv] = bin.endsWith(".js") ? [process.execPath, [bin, ...args]] : [bin, args];
    let child;
    try {
      child = spawn(cmd, argv, { cwd: dir && fs.existsSync(dir) ? dir : require("os").homedir(), stdio: ["pipe", "pipe", "ignore"], env: env.childEnv() });
    } catch {
      return resolve(null);
    }
    let buf = "";
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {}
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), 12000);
    child.on("error", () => finish(null));
    child.on("close", () => finish(null));
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          const ev = JSON.parse(line);
          if (ev.type === "control_response" && ev.response && ev.response.request_id === "probe") {
            const r = ev.response.response || {};
            finish({ commands: Array.isArray(r.commands) ? r.commands : [], models: Array.isArray(r.models) ? r.models : [] });
          }
        } catch {}
      }
    });
    child.stdin.write(JSON.stringify({ type: "control_request", request_id: "probe", request: { subtype: "initialize", hooks: {} } }) + "\n");
  });
  probes.set(key, { at: Date.now(), promise });
  promise.then((v) => {
    if (!v) probes.delete(key);
  });
  return promise;
}

/** Every model the Anthropic API lists for Claude Code's login (or an API
 *  key): the versions the CLI's own menu leaves out. */
async function anthropicModels() {
  const headers = { "anthropic-version": "2023-06-01" };
  if (process.env.ANTHROPIC_API_KEY) headers["x-api-key"] = process.env.ANTHROPIC_API_KEY;
  else {
    const c = await require("./usage").claudeCreds().catch(() => null);
    if (!c || !c.accessToken || (c.expiresAt && c.expiresAt <= Date.now())) return [];
    headers.Authorization = `Bearer ${c.accessToken}`;
    headers["anthropic-beta"] = "oauth-2025-04-20";
  }
  try {
    const res = await fetch("https://api.anthropic.com/v1/models?limit=1000", { headers, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return [];
    const j = await res.json();
    return Array.isArray(j.data) ? j.data : [];
  } catch {
    return [];
  }
}

const tokensLabel = (n) => (!n ? "" : n >= 1e6 ? `${Math.round(n / 1e5) / 10}M context` : `${Math.round(n / 1000)}k context`);

async function claudeModels() {
  const [probe, api] = await Promise.all([claudeProbe(require("./projects").rootDir()), anthropicModels()]);
  const out = [];
  const seen = new Set();
  const apiById = new Map(api.map((m) => [m.id, m]));
  for (const m of (probe && probe.models) || []) {
    if (!m.value || m.value === "default" || seen.has(m.value)) continue;
    seen.add(m.value);
    if (m.resolvedModel) seen.add(m.resolvedModel);
    const alias = !/^claude-/.test(m.value);
    const a = apiById.get(m.resolvedModel || m.value);
    const ctx = a ? tokensLabel(a.max_input_tokens) : "";
    out.push({
      id: m.value,
      label: m.displayName || m.value,
      hint: [m.description, alias && m.resolvedModel ? `→ ${m.resolvedModel}` : "", ctx].filter(Boolean).join(" · "),
      efforts: m.supportedEffortLevels || [],
      alias,
      resolves: m.resolvedModel || "",
      group: alias ? "Latest" : "Versions",
    });
  }
  for (const a of api) {
    if (seen.has(a.id)) continue;
    seen.add(a.id);
    const efforts = Object.keys((a.capabilities && a.capabilities.effort) || {}).filter((k) => k !== "supported" && a.capabilities.effort[k] && a.capabilities.effort[k].supported);
    out.push({ id: a.id, label: a.display_name || a.id, hint: [a.id, tokensLabel(a.max_input_tokens), a.lifecycle && a.lifecycle !== "active" ? a.lifecycle : ""].filter(Boolean).join(" · "), efforts, group: "Versions", deprecated: a.lifecycle === "deprecated" });
  }
  if (!out.some((m) => m.alias)) out.unshift(...CLAUDE_MODELS.map((m) => ({ ...m, group: "Latest" })));
  return out;
}

async function models(agent) {
  if (agent === "claude") return claudeModels();
  if (agent === "codex") {
    const out = await sh(AGENTS.codex.bin(), ["debug", "models"]);
    try {
      return JSON.parse(out)
        .models.filter((m) => m.visibility !== "hide")
        .map((m) => ({ id: m.slug, label: m.display_name || m.slug, hint: (m.description || "").slice(0, 120), efforts: (m.supported_reasoning_levels || []).map((r) => r.effort) }));
    } catch {
      return [];
    }
  }
  if (agent === "cursor") {
    const out = await sh(AGENTS.cursor.bin(), ["--list-models"]);
    return String(out || "")
      .split("\n")
      .map((l) => /^(\S+) - (.+?)(?:\s+\((.*)\))?$/.exec(l.trim()))
      .filter(Boolean)
      .map((m) => ({ id: m[1], label: m[2], hint: m[3] ? `${m[1]} · ${m[3]}` : m[1], isDefault: /default/.test(m[3] || "") }));
  }
  if (agent === "devin") {
    const out = await sh(AGENTS.devin.bin(), ["models", "list", "--format", "json"]);
    try {
      return JSON.parse(out).families.flatMap((f) =>
        (f.variants || []).map((v) => ({
          id: v.model_uid,
          label: v.label || v.model_uid,
          family: f.slug,
          group: f.family_label || f.slug,
          hint: [v.cost_tier, tokensLabel(v.max_context_tokens), v.is_new ? "new" : "", v.is_beta ? "beta" : ""].filter(Boolean).join(" · ") || v.model_uid,
        })),
      );
    } catch {
      return [];
    }
  }
  return [];
}

let catalogCache = null;
/** Which agents are installed, their versions and models. Cached 30 minutes. */
async function catalog({ refresh = false } = {}) {
  if (catalogCache && !refresh && Date.now() - catalogCache.at < 30 * 60_000) return catalogCache.data;
  if (refresh) probes.clear();
  const list = await Promise.all(
    NAMES.map(async (id) => {
      const version = await sh(AGENTS[id].bin(), ["--version"], 10000);
      return { id, label: AGENTS[id].label, installed: !!version, version: version ? version.trim().split("\n")[0].slice(0, 60) : "", models: version ? await models(id) : [] };
    }),
  );
  catalogCache = { at: Date.now(), data: { agents: list, fetchedAt: Date.now() } };
  return catalogCache.data;
}

module.exports = { AGENTS, command, adapter, handoff, briefing, catalog, claudeProbe };
