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
const modes = require("./modes");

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
 *  prompt go over it (`appServer`, `acp`). `model` and `window` come from `tune`. */
function command(agent, { workdir, sessionId, permissionMode, model, window = 0, guard = "", mcpOff = [] }) {
  const bin = AGENTS[agent].bin();
  // Codex's app server streams each message as it is written; `exec --json`
  // only hands one over whole. Its window is a config value of the process.
  // Its guard hook is a session flag of the process (trusted over the protocol, `appServer`), and a role's MCP pick turns off each server it leaves out.
  if (agent === "codex") return { bin, args: ["app-server", ...(window ? ["-c", `model_context_window=${window}`] : []), ...(guard ? ["-c", codexGuard(guard)] : []), ...mcpOff.flatMap((n) => ["-c", `mcp_servers.${n}.enabled=false`])], rpc: true };
  if (agent === "cursor") {
    // --approve-mcps: headless, an unapproved server is silently skipped, so
    // the servers enabled in Settings › Servers would never load. Not when
    // the repo brings its own .cursor/mcp.json: those still need your OK in Cursor.
    const ownServers = fs.existsSync(path.join(workdir, ".cursor", "mcp.json"));
    const args = ["-p", "--output-format", "stream-json", "--stream-partial-output", "--trust", ...(ownServers ? [] : ["--approve-mcps"]), "--workspace", workdir];
    // Its modes (server/modes.js) as flags; a resumed chat's stored mode is set first (history.cursorMode).
    // Auto-review and Allowlist refuse what would prompt: headless, nobody is asked.
    args.push(...(CURSOR_FLAGS[modes.native("cursor", permissionMode)] || []));
    if (sessionId) args.push("--resume", sessionId);
    if (model) args.push("--model", model);
    // Its stream-json says each model call's usage only when asked: how full the window is mid-turn.
    return { bin, args, env: { CURSOR_EMIT_MODEL_CALL_USAGE: "1" } };
  }
  // In-process, so stopping the process stops the turn.
  if (agent === "devin") return { bin, args: ["acp", "--process-model", "in-process", ...(model ? ["--model", model] : [])], rpc: true };
  throw new Error(`unknown agent: ${agent}`);
}

const CURSOR_FLAGS = { plan: ["--mode", "plan"], ask: ["--mode", "ask"], "auto-review": ["--auto-review"], "run-everything": ["--force"] };

/** Bridge's guard as a Codex PreToolUse hook, a `-c` override (TOML: a JSON string is a basic string). */
const codexGuard = (cmd) => `hooks.PreToolUse=[{matcher="*",hooks=[{type="command",command=${JSON.stringify(cmd)},timeout=10}]}]`;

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
  updateTodosToolCall: "TodoWrite",
  webSearchToolCall: "WebSearch",
  fetchToolCall: "WebFetch",
};

/** A Cursor subagent's kind: `{ explore: {} }`, `{ custom: { name } }`; unspecified is a plain one. */
const cursorAgentType = (t) => {
  const [kind, v] = Object.entries(t || {})[0] || [];
  return !kind || kind === "unspecified" ? "" : (v && v.name) || kind;
};
const CURSOR_DONE = { success: "completed", completed: "completed", error: "failed", failure: "failed", failed: "failed", killed: "stopped", aborted: "stopped", cancelled: "stopped", stopped: "stopped" };

/** Cursor's to-dos as TodoWrite's: its `TODO_STATUS_IN_PROGRESS` is `in_progress`. */
const cursorTodos = (args) => ({ ...args, todos: (Array.isArray(args.todos) ? args.todos : []).map((t) => ({ ...t, status: String((t && t.status) || "").replace(/^TODO_STATUS_/, "").toLowerCase() })) });

/**
 * stream.js keeps a call's input as at most 4000 characters of JSON (rawInput),
 * cut wherever that falls. An edit's text or diff is cut here instead, to the
 * whole lines that fit, so its input stays JSON the app can draw; `cut`
 * counts the lines left out.
 */
const RAW_MAX = 4000;
function fitLines(input, key, text) {
  const lines = String(text).split("\n");
  let room = RAW_MAX - JSON.stringify({ ...input, [key]: "", cut: lines.length }).length;
  let n = 0;
  // A line costs its JSON escape without the quotes, plus the `\n` before it.
  for (; n < lines.length; n++) {
    const cost = JSON.stringify(lines[n]).length - (n ? 0 : 2);
    if (cost > room) break;
    room -= cost;
  }
  return { ...input, [key]: lines.slice(0, n).join("\n"), ...(n < lines.length ? { cut: lines.length - n } : {}) };
}

/** A Cursor edit as it starts: its file and the text it sends (`streamContent`). */
const cursorEdit = (args) => (args.streamContent ? fitLines({ file_path: args.path || "" }, "streamContent", args.streamContent) : { file_path: args.path || "" });

/** What a Cursor file call that didn't go through says, in its own words. */
function cursorRefusal(r, file) {
  const [kind, v] = Object.entries(r)[0] || [];
  const o = v || {};
  const why = { fileNotFound: `File not found: ${file}`, notFile: `Not a file: ${file}`, readPermissionDenied: `Permission denied reading ${file}`, writePermissionDenied: o.error || `Permission denied writing ${file}`, permissionDenied: o.clientVisibleError || `Permission denied: ${file}`, fileBusy: `File busy: ${file}`, rejected: `Rejected${o.reason ? `: ${o.reason}` : ""}`, error: o.modelVisibleError || o.error }[kind];
  return why || o.message || o.error || "Failed";
}

/**
 * A finished Cursor edit, as the call's input again (`input`) and its result.
 * Done, the input is its diff (`success.diffString`, cut to fit) and lines
 * added and removed; the whole file before and after, which the result also
 * carries, is never kept. A diff Cursor didn't send leaves the text it sent.
 */
function cursorEdited(args, r) {
  const s = r.success;
  const file = (s && s.path) || args.path || "";
  if (!s) return { result: cursorRefusal(r, file), failed: true };
  const diff = s.diffString || "";
  const body = diff.split("\n");
  const hunks = body.slice(Math.max(0, body.findIndex((l) => l.startsWith("@@"))));
  const count = (c) => hunks.filter((l) => l.startsWith(c)).length;
  const added = s.linesAdded ?? count("+");
  const removed = s.linesRemoved ?? count("-");
  const base = { file_path: file, added, removed };
  const input = !diff && (added || removed) && args.streamContent ? fitLines(base, "streamContent", args.streamContent) : fitLines(base, "diff", diff);
  return { input, result: added || removed ? `Edited ${file}: +${added} -${removed}` : `No changes to ${file}` };
}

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

/** What a JSON-RPC error says, never the protocol method it answered: its
 *  message, and a detail its data carries as words (not just a kind's name). */
function rpcWords(e) {
  const d = (e && e.data) || "";
  const more = [typeof d === "string" ? d : "", d.message, d.details, d.detail].find((x) => typeof x === "string" && /\s/.test(x)) || "";
  const msg = String((e && e.message) || "").trim();
  return [msg, more && !msg.includes(more) ? more : ""].filter(Boolean).join(": ") || "failed";
}

/** The last lines an agent wrote to stderr, without a log line's time, level and source. */
function lastWords(stderr) {
  const lines = String(stderr || "")
    .split("\n")
    .map((l) => l.replace(/^\S*\d{4}-\d\d-\d\dT\S+\s+(?:WARN|ERROR)\s+(?:[\w:{}=.-]+:\s+)?/, "").trim())
    .filter(Boolean);
  return clipText(lines.slice(-3).join(" "), 600, "…");
}

/** A translator for one turn: `line(json)` returns Claude-shaped events,
 *  `end(stderr)` returns whatever closes the turn (a turn that ends without
 *  its answer fails in the agent's last words on stderr). Codex's (`appServer`) and
 *  Devin's (`acp`) also answer back through `opts.send` and start with
 *  `prompt(text)`. */
function adapter(agent, opts = {}) {
  if (agent === "devin") return acp(opts);
  if (agent === "codex") return appServer(opts);
  return cursor(opts);
}

/**
 * One Cursor turn: `cursor-agent -p --output-format stream-json
 * --stream-partial-output`. Text arrives as deltas (assistant events without
 * a model_call_id), then once whole (with one), which closes the block;
 * thinking as `thinking` deltas. Tool calls are started and completed. With
 * CURSOR_EMIT_MODEL_CALL_USAGE (`command`) each model call ends with its
 * usage (`usage`/`model_call`, input without the cached part): one
 * message_delta, so the meter reads the last call's prompt, mid-turn too.
 */
function cursor({ model: asked = "" } = {}) {
  const started = Date.now();
  const p = partial();
  let resulted = false;
  let streamed = ""; // the text block in flight, to tell its whole copy from a delta
  let window = 0;
  let model = "";
  let tools = 0;
  const calls = new Set(); // model calls whose usage came: then the result names no `context`
  // Background work Cursor keeps going past its call: its shells (id -> { use, pid }) and subagents (agent id -> tool call id).
  const shells = new Map();
  const agentsOf = new Map();
  const halted = new Set(); // shells Bridge stopped: their end says so, not that they failed
  /** A subagent's conversation, which Cursor hands over whole as it ends, as its own turns (stream.js puts them on its task). */
  const subSteps = (use, steps) =>
    (steps || []).flatMap((st, k) => {
      const say = (content) => ({ type: "assistant", parent_tool_use_id: use, message: { content } });
      if (st.assistantMessage && st.assistantMessage.text) return [say([{ type: "text", text: st.assistantMessage.text }])];
      const [key, call] = Object.entries(st.toolCall || {})[0] || [];
      if (!key) return [];
      const id = `${use}-${k}`;
      const r = (call && call.result) || {};
      const body = (r.success && (r.success.stdout || r.success.content || r.success.output)) || (r.error && (r.error.message || r.error.stderr)) || "";
      return [say([{ type: "tool_use", id, name: TOOL[key] || key.replace(/ToolCall$/, ""), input: (call && call.args) || {} }]), { type: "user", parent_tool_use_id: use, message: { content: [{ type: "tool_result", tool_use_id: id, content: String(typeof body === "string" ? body : JSON.stringify(body)).slice(0, 4000), is_error: !!r.error }] } }];
    });
  const result = (extra = {}) => {
    resulted = true;
    return [...p.close(), { type: "result", subtype: "success", result: "", duration_ms: Date.now() - started, usage: {}, total_cost_usd: 0, ...(window ? { modelUsage: { [model || "cursor"]: { contextWindow: window } } } : {}), ...extra }];
  };
  const line = (ev) => {
    if (ev.type === "system" && ev.subtype === "init") {
      model = ev.model || "";
      // Its model list names the id that ran ("Claude Opus 5.5 1M"); the init's name can leave the 1M out.
      window = cursorWindow(cursorName(asked) || model);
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
      const input = name === "Bash" ? { command: args.command } : name === "TodoWrite" ? cursorTodos(args) : key === "editToolCall" ? cursorEdit(args) : args.path ? { file_path: args.path, ...args } : args;
      if (ev.subtype === "started") {
        tools++;
        streamed = "";
        // A subagent: its task, until its conversation comes back whole.
        const task = key === "taskToolCall" ? [{ type: "system", subtype: "task_started", task_id: ev.call_id, tool_use_id: ev.call_id, description: args.description || "", subagent_type: cursorAgentType(args.subagentType), prompt: args.prompt || "", stoppable: false }] : [];
        return [...p.close(), toolUse(ev.call_id, name, input), ...task];
      }
      if (ev.subtype === "completed") {
        const r = call.result || {};
        if (key === "taskToolCall") {
          const s = r.success;
          const steps = subSteps(ev.call_id, s && s.conversationSteps);
          const said = [...(s ? s.conversationSteps || [] : [])].reverse().find((x) => x.assistantMessage && x.assistantMessage.text);
          const summary = s ? (said ? said.assistantMessage.text : "") : cursorRefusal(r, "");
          // A background one carries on: Cursor's own task_notification ends it.
          if (s && s.isBackground) {
            agentsOf.set(String(s.agentId || ""), ev.call_id);
            return [...steps, toolResult(ev.call_id, "Subagent running in the background", false)];
          }
          const done = { type: "system", subtype: "task_notification", task_id: ev.call_id, tool_use_id: ev.call_id, status: s ? "completed" : "failed", summary, ...(s && s.durationMs ? { usage: { duration_ms: Number(s.durationMs) } } : {}) };
          return [...steps, done, toolResult(ev.call_id, summary, !s)];
        }
        // A shell sent to the background (asked for, or past its timeout): a background command, its output in Cursor's terminals folder.
        if (key === "shellToolCall" && r.isBackground && r.success && r.success.shellId != null) {
          const id = String(r.success.shellId);
          shells.set(id, { use: ev.call_id, pid: Number(r.success.pid) || 0 });
          const file = r.terminalsFolder ? path.join(r.terminalsFolder, `${id}.txt`) : "";
          return [toolResult(ev.call_id, `Command running in background with ID: ${id}`, false), { type: "system", subtype: "task_started", task_id: id, tool_use_id: ev.call_id, description: args.description || args.command || "", is_backgrounded: true, task_type: "local_bash", ...(file ? { output_file: file } : {}) }];
        }
        // An await on a shell that ended: how it ended.
        const over = key === "awaitToolCall" && ((r.success || {}).complete || null);
        if (over && shells.has(String(over.taskId)) && over.exitCode != null) {
          const id = String(over.taskId);
          const said = halted.has(id) ? "Background command stopped" : `Background command finished (exit code ${over.exitCode})`;
          return [toolResult(ev.call_id, said, false), { type: "system", subtype: "task_notification", task_id: id, tool_use_id: shells.get(id).use, status: halted.has(id) ? "stopped" : over.exitCode === 0 ? "completed" : "failed", summary: said }];
        }
        if (key === "editToolCall") {
          const done = cursorEdited(args, r);
          return [...(done.input ? [toolUse(ev.call_id, name, done.input)] : []), toolResult(ev.call_id, done.result, done.failed)];
        }
        // A deleted file's result carries all it held: only what happened.
        if (key === "deleteToolCall") return [toolResult(ev.call_id, r.success ? `Deleted ${r.success.path || args.path || ""}` : cursorRefusal(r, args.path || ""), !r.success)];
        const ok = r.success || (!r.error && !r.failure);
        const body = (r.success && (r.success.stdout || r.success.content || r.success.output)) || (r.error && (r.error.message || r.error.stderr)) || JSON.stringify(r).slice(0, 4000);
        // A question or plan says itself again whole as it completes: what the
        // step lifts its questions and plan from (stream.js, server/asks.js).
        const again = (name === "askQuestion" || name === "createPlan") && Object.keys(args).length ? [toolUse(ev.call_id, name, input)] : [];
        // Its model changing its own mode (plan ↔ agent): said in the chat; the next turn sets the chat's again (history.cursorMode).
        const moved = key === "switchModeToolCall" && r.success && r.success.toModeId ? [{ type: "system", subtype: "mode_changed", from: String(r.success.fromModeId || ""), to: String(r.success.toModeId) }] : [];
        return [...again, toolResult(ev.call_id, typeof body === "string" ? body : JSON.stringify(body), !ok), ...moved];
      }
      return [];
    }
    // Cursor's own notice that a background shell or subagent ended (its process waits for them).
    if (ev.type === "system" && ev.subtype === "task_notification") {
      const id = String(ev.task_id || "");
      const use = shells.has(id) ? shells.get(id).use : agentsOf.get(id);
      if (!use) return [];
      if (halted.has(id)) return [{ type: "system", subtype: "task_notification", task_id: id, tool_use_id: use, status: "stopped", summary: "Background command stopped" }];
      return [{ type: "system", subtype: "task_notification", task_id: shells.has(id) ? id : use, tool_use_id: use, status: CURSOR_DONE[ev.status] || String(ev.status || "completed"), summary: `${shells.has(id) ? "Background command" : "Subagent"} finished${ev.status && ev.status !== "success" ? ` (${ev.status})` : ""}` }];
    }
    if (ev.type === "usage" && ev.subtype === "model_call") {
      const id = ev.model_call_id || `call-${calls.size}`;
      // After its result the reply holds the turn's own sums: a late call can't overwrite them.
      if (resulted || calls.has(id)) return [];
      calls.add(id);
      const u = ev.usage || {};
      return p.usage({ input_tokens: u.inputTokens || 0, output_tokens: u.outputTokens || 0, cache_read_input_tokens: u.cacheReadTokens || 0, cache_creation_input_tokens: u.cacheWriteTokens || 0 }, window);
    }
    if (ev.type === "result") {
      const u = ev.usage || {};
      const usage = { input_tokens: u.inputTokens || 0, output_tokens: u.outputTokens || 0, cache_read_input_tokens: u.cacheReadTokens || 0, cache_creation_input_tokens: u.cacheWriteTokens || 0 };
      // Without its calls' usage (an older CLI) Cursor reports the turn's sum
      // only. A turn without tool calls is one model call, so that sum is what
      // the window held; otherwise no one knows.
      const context = calls.size || tools ? 0 : usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens;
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
    /** Cursor exits with its error on stderr and nothing on stdout (offline, signed out). */
    end(stderr = "") {
      return resulted ? [] : result({ subtype: "error", result: lastWords(stderr) || "Cursor ended without finishing the turn" });
    },
    /** Stop one background shell: the exact pid Cursor said it runs as (its process waits on it, so it is still Cursor's). */
    stopTask(id) {
      const s = shells.get(String(id));
      if (!s || !s.pid) return false;
      try {
        process.kill(s.pid, "SIGTERM");
        halted.add(String(id));
        return true;
      } catch {
        return false;
      }
    },
  };
}

/** Cursor's window for a model, by the label it runs under ("Claude Opus 5 1M
 *  Thinking"): the 1M variants say so; the rest run in Cursor's standard 200k.
 *  Auto picks a model per request, so its window is anyone's guess: none. */
const cursorWindow = (label) => (!label || /^auto$/i.test(label.trim()) ? 0 : /\b1M\b/.test(label) ? 1_000_000 : 200_000);
/** What `cursor-agent --list-models` last called each model id. */
let cursorNames = new Map();
/** What Cursor's list calls a model id: its own line, else its row's name (the demo's catalog in the demo). */
function cursorName(id) {
  if (!id || cursorNames.has(id)) return cursorNames.get(id) || "";
  const data = env.demo ? { agents: require("./demo").agents() } : catalogCache && catalogCache.data;
  const rows = ((data && data.agents.find((a) => a.id === "cursor")) || {}).models || [];
  const row = rows.find((m) => m.id === id || (m.variants || []).some((v) => v.id === id));
  return row ? row.label : "";
}

/* ---------------------------------------------- Codex over its app server */

/**
 * Codex's own presets (its /permissions, server/modes.js): Read Only (it asks
 * before editing or running anything with effects), Default (edits and
 * commands in the workspace, it asks to go further: the network, a push,
 * outside its roots), Approve for me (Default with Codex's auto review: its
 * reviewer model, not you, decides each escalation, and a rejection goes back
 * to the model) and Full Access (no sandbox, it never asks). Plan is Codex's
 * own plan mode (the turn's `collaborationMode`) in Read Only. What it asks
 * reaches Bridge as a can_use_tool control request (appServer).
 */
function codexAccess(permissionMode, writable) {
  const mode = modes.native("codex", permissionMode);
  if (mode === "full-access") return { sandboxPolicy: { type: "dangerFullAccess" }, approvalPolicy: "never" };
  const approvalsReviewer = mode === "approve-for-me" ? "auto_review" : "user";
  if (mode !== "default" && mode !== "approve-for-me") return { sandboxPolicy: { type: "readOnly", networkAccess: false }, approvalPolicy: "on-request", approvalsReviewer };
  // The shared memory and the task folder sit outside the worktree: memory
  // proposals and the report must be writable.
  return { sandboxPolicy: { type: "workspaceWrite", writableRoots: writable, networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }, approvalPolicy: "on-request", approvalsReviewer };
}

/** A can_use_tool control request, as Claude Code sends one: what jobs.onAsk turns into a card. */
const canUse = (id, tool, input, { toolUseId = "", reason = "", user = false } = {}) => ({
  type: "control_request",
  request_id: id,
  request: { subtype: "can_use_tool", tool_name: tool, input, ...(toolUseId ? { tool_use_id: toolUseId } : {}), ...(reason ? { decision_reason: reason } : {}), ...(user ? { requires_user_interaction: true } : {}) },
});

/**
 * One Codex turn over its app server (`codex app-server`, JSON-RPC on stdio:
 * the protocol Codex's own apps use, where `codex exec --json` hands over a
 * message only once it is whole). `prompt(text)` starts or resumes the thread
 * and starts the turn with the chat's sandbox, model, effort and fast tier
 * (`serviceTier`). What streams back, translated:
 *
 *   item/agentMessage/delta, item/reasoning/*Delta   text and thinking deltas
 *   item/started, item/completed                     tool_use, then its tool_result
 *   thread/tokenUsage/updated                        one model call: its prompt and
 *                                                    Codex's window for the model
 *   turn/completed                                   the result
 *
 * A command still running when its turn completes is a background terminal:
 * Codex keeps it in the thread for later turns to poll, and reports its end
 * as a late item/completed. It goes to stream.js as Claude's background command
 * (task_started, background_tasks_changed, task_notification), so the process
 * is kept for it and a message goes into it as the next turn (`prompt` again).
 * `steer` is turn/steer into the running turn, echoed back once taken;
 * `interrupt` is turn/interrupt, which ends the turn as an aborted result.
 *
 * What Codex asks goes to Bridge as Claude Code's can_use_tool (`answer`
 * takes the reply): a command it wants to run outside its sandbox (Bash), a
 * file change (Edit), its request_user_input questions (AskUserQuestion),
 * and the plan its plan mode proposes (ExitPlanMode, asked when the plan
 * turn ends, as Codex's own "Implement this plan?"). An approved plan builds
 * in the same process and reply: a further turn in the mode it was approved
 * into, out of plan mode, with Codex's own "Implement the plan.".
 */
function appServer({ send, workdir = "", sessionId = "", permissionMode = "", model = "", effort = "", tier = "", memoryDir = "", taskDir = "", compact = false, guard = "", fork = null }) {
  let started = Date.now();
  let mode = permissionMode;
  const rpc = client(send);
  const p = partial();
  let thread = sessionId;
  let text = "";
  let live = false;
  let resulted = false;
  let last = "";
  let window = 0;
  let context = 0; // the last call's prompt: what a compaction starts from
  let counted = "";
  let trouble = ""; // what Codex last said went wrong (its `error` notices while it retries)
  let turnId = "";
  let stopping = false; // Bridge's turn/interrupt: the turn ends as an aborted result
  let early = []; // steers sent before turn/start answered with the turn's id
  let asked = 0; // steers Codex hasn't answered yet
  let held = null; // the turn's end, held until they're answered
  let planMode = false; // the thread is in Codex's plan mode (its last turn's collaboration mode)
  let plan = null; // the plan this turn proposed: { id, text }
  let approving = ""; // the plan's ask, waiting for an answer: the turn's end waits with it
  let threadModel = ""; // the model and effort Codex runs the thread on, for a collaboration mode's settings
  let threadEffort = null;
  let asks = 0;
  let plans = 0;
  const waiting = new Map(); // our ask id -> { rpc, kind, ids }
  const files = new Map(); // file change items: id -> paths
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 };
  const deltas = new Set(); // items whose text streamed
  const opened = new Set(); // tool items already shown
  const running = new Map(); // command items in flight: id -> command
  const terminals = new Map(); // background terminals: id -> command
  const procs = new Map(); // command items -> Codex's process id, what stops a terminal
  const outputs = new Map(); // command items in flight -> their output so far, for a terminal's task
  const halted = new Set(); // terminals Bridge stopped: their end says so, not that they failed
  const subs = new Map(); // subagent threads -> { use: the activity that started it, last: its last words, turn }
  const bgList = () => ({ type: "system", subtype: "background_tasks_changed", tasks: [...terminals].map(([id, c]) => ({ task_id: id, task_type: "local_bash", description: c })) });

  const result = (extra = {}) => {
    resulted = true;
    return [...p.close(), { type: "result", subtype: "success", result: last, duration_ms: Date.now() - started, usage, total_cost_usd: 0, ...(window ? { modelUsage: { [model || "codex"]: { contextWindow: window } } } : {}), ...extra }];
  };
  const fail = (e) => (resulted ? [] : result({ subtype: "error", result: rpcWords(e) }));
  const words = (er) => [er.message, er.additionalDetails].filter(Boolean).join(": ");

  // Plan mode is a collaboration mode of the thread: said for a plan turn, and
  // once to leave it (it lasts); otherwise none, so a thread never in plan
  // mode gets no mode instructions at all.
  const collaboration = () => {
    const planning = mode === "plan";
    if (!planning && !planMode) return {};
    planMode = planning;
    return { collaborationMode: { mode: planning ? "plan" : "default", settings: { model: model || threadModel, reasoning_effort: effort || threadEffort, developer_instructions: null } } };
  };
  // The thread id goes to the chat with the prompt, as Devin's does; a plan's
  // build, in the same reply, says nothing new.
  const go = (again = false) => {
    live = true;
    // A compaction is a turn of its own (turn/started, a contextCompaction item, turn/completed).
    if (compact) return [{ type: "system", subtype: "init", session_id: thread, bridgeAgent: "codex" }, ...rpc.request("thread/compact/start", { threadId: thread }, (_, e) => (e ? fail(e) : []))];
    const params = { threadId: thread, input: [{ type: "text", text, text_elements: [] }], cwd: workdir, ...codexAccess(mode, [memoryDir, taskDir].filter(Boolean)), ...collaboration(), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(tier ? { serviceTier: tier } : {}) };
    return [
      ...(again ? [] : [{ type: "system", subtype: "init", session_id: thread, bridgeAgent: "codex" }]),
      ...rpc.request("turn/start", params, (r, e) => {
        if (e) return fail(e);
        turnId = (r.turn || {}).id || turnId;
        const waiting = early;
        early = [];
        return waiting.flatMap(steer);
      }),
    ];
  };
  // A steer Codex refuses (its turn ended first) is said before the turn's
  // end, so jobs sends it as the next turn instead of waiting for its echo.
  const steer = (t) => {
    asked++;
    return rpc.request("turn/steer", { threadId: thread, expectedTurnId: turnId, input: [{ type: "text", text: t, text_elements: [] }] }, (_, e) => {
      asked--;
      const out = e ? [{ type: "system", subtype: "steer_refused", text: t }] : [{ type: "user", message: { role: "user", content: t } }];
      const end = !asked && held ? held : [];
      if (end.length) held = null;
      return [...out, ...end];
    });
  };
  /** A further turn in this process, the same thread: its own counters, or a plan's build that adds to the reply's. */
  const next = (build = false) => {
    turnId = "";
    resulted = false;
    trouble = "";
    stopping = false;
    plan = null;
    if (build) return;
    started = Date.now();
    last = "";
    counted = "";
    Object.assign(usage, { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 });
    deltas.clear();
  };

  /** One of Codex's server requests as a control request for Bridge, or null for one it doesn't ask about. */
  const ask = (m) => {
    const q = m.params || {};
    const id = `codex-${++asks}`;
    if (m.method === "item/commandExecution/requestApproval") {
      waiting.set(id, { rpc: m.id, kind: "approval" });
      return canUse(id, "Bash", { command: unwrapShell(q.command) }, { toolUseId: q.itemId, reason: q.reason });
    }
    if (m.method === "item/fileChange/requestApproval") {
      waiting.set(id, { rpc: m.id, kind: "approval" });
      return canUse(id, "Edit", { file_path: (files.get(q.itemId) || []).join(", ") }, { toolUseId: q.itemId, reason: q.reason });
    }
    if (m.method === "item/tool/requestUserInput") {
      const qs = q.questions || [];
      waiting.set(id, { rpc: m.id, kind: "input", ids: qs.map((x) => [x.question, x.id]) });
      const questions = qs.map((x) => ({ question: x.question, header: x.header || "", options: (x.options || []).map((o) => ({ label: o.label, description: o.description || "" })), multiSelect: false }));
      return canUse(id, "AskUserQuestion", { questions }, { toolUseId: q.itemId, user: true });
    }
    return null;
  };
  /** The turn's end in plan mode, with a plan: ask to build it, and wait. */
  const proposed = () => {
    approving = `codex-${++asks}`;
    waiting.set(approving, { kind: "plan", item: plan.id });
    return [...p.close(), toolUse(plan.id, "ExitPlanMode", { plan: plan.text }), canUse(approving, "ExitPlanMode", { plan: plan.text }, { toolUseId: plan.id, user: true })];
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
    if (it.type === "commandExecution") done ? running.delete(it.id) : running.set(it.id, unwrapShell(it.command));
    if (it.type === "commandExecution" && it.processId) procs.set(it.id, String(it.processId));
    if (done) outputs.delete(it.id);
    // A subagent (multi-agent): a task of its own, its thread's items its steps (`child`).
    if (it.type === "subAgentActivity") {
      const sub = subs.get(it.agentThreadId);
      if (it.kind === "started" && !sub) {
        const name = String(it.agentPath || "").split("/").filter(Boolean).pop() || "";
        subs.set(it.agentThreadId, { use: it.id, last: "", turn: "" });
        return [...p.close(), toolUse(it.id, "Task", { description: name }), { type: "system", subtype: "task_started", task_id: it.agentThreadId, tool_use_id: it.id, description: name }];
      }
      if ((it.kind === "completed" || it.kind === "interrupted") && sub && !sub.done) {
        sub.done = true;
        const status = it.kind === "completed" ? "completed" : "stopped";
        return [{ type: "system", subtype: "task_notification", task_id: it.agentThreadId, tool_use_id: sub.use, status, summary: sub.last }, toolResult(sub.use, sub.last || `Subagent ${status}`, false)];
      }
      return [];
    }
    // A background terminal's end, after its turn: Claude's task notification.
    if (done && terminals.has(it.id)) {
      terminals.delete(it.id);
      const [body, failed] = output(it);
      const stopped = halted.delete(it.id);
      return [toolResult(it.id, body, failed && !stopped), { type: "system", subtype: "task_notification", task_id: it.id, tool_use_id: it.id, status: stopped ? "stopped" : failed ? "failed" : "completed", summary: stopped ? "Background command stopped" : `Background command finished${it.exitCode != null ? ` (exit code ${it.exitCode})` : ""}` }, bgList()];
    }
    if (it.type === "fileChange") files.set(it.id, (it.changes || []).map((c) => c.path));
    // Asked for (thread/compact/start) or Codex's own near its window's end: Claude's boundary, with how much it held.
    if (it.type === "contextCompaction") return done ? [...p.close(), { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: compact ? "manual" : "auto", pre_tokens: context, post_tokens: 0 } }] : [];
    // Plan mode's proposed plan: Bridge asks to build it when the turn ends.
    if (it.type === "plan") {
      if (done && it.text) {
        plan = { id: it.id, text: it.text };
        last = it.text;
      }
      return [];
    }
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

  /** A subagent thread's notice: its words and tool calls go on its task; its turn never ends this one. */
  const child = (method, q) => {
    const sub = subs.get(q.threadId);
    if (!sub) return [];
    const say = (type, content) => ({ type, parent_tool_use_id: sub.use, message: { content } });
    if (method === "turn/started") sub.turn = (q.turn || {}).id || sub.turn;
    if (method !== "item/started" && method !== "item/completed") return [];
    const it = q.item || {};
    const done = method === "item/completed";
    if (it.type === "agentMessage") {
      if (!done || !it.text) return [];
      sub.last = it.text;
      return [say("assistant", [{ type: "text", text: it.text }])];
    }
    const t = tool(it);
    if (!t) return [];
    if (!done) return [say("assistant", [{ type: "tool_use", id: it.id, name: t.name, input: t.input }])];
    const [body, failed] = output(it);
    return [say("user", [{ type: "tool_result", tool_use_id: it.id, content: String(body || "").slice(0, 4000), is_error: !!failed }])];
  };

  const notified = (method, q) => {
    if (q.threadId && thread && q.threadId !== thread) return child(method, q);
    // A command's output: kept for when it turns out to be a background terminal, then its task's live output.
    if (method === "item/commandExecution/outputDelta") {
      if (!q.delta) return [];
      if (terminals.has(q.itemId)) return [{ type: "system", subtype: "task_output", task_id: q.itemId, text: q.delta }];
      if (running.has(q.itemId)) outputs.set(q.itemId, ((outputs.get(q.itemId) || "") + q.delta).slice(-65536));
      return [];
    }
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
      context = l.inputTokens || context;
      window = Number(t.modelContextWindow) || window;
      return p.usage(one, window);
    }
    if (method === "error") {
      trouble = words(q.error || {}) || trouble;
      return [];
    }
    if (method === "turn/started") {
      turnId = (q.turn || {}).id || turnId;
      return [];
    }
    // Its task list (update_plan), whole each time: Claude's TodoWrite, so the task list reads it.
    if (method === "turn/plan/updated") {
      const id = `plan-${++plans}`;
      const todos = (q.plan || []).map((x) => ({ content: x.step, status: x.status === "inProgress" ? "in_progress" : x.status }));
      return [...p.close(), toolUse(id, "TodoWrite", { todos }), toolResult(id, "", false)];
    }
    if (method === "turn/completed") {
      const turn = q.turn || {};
      // Where a later retry or fork can cut the thread (thread/fork through this turn).
      const point = turn.id ? [{ type: "system", subtype: "turn_point", turn_id: turn.id }] : [];
      // What still runs is a background terminal, listed before the result so the process is kept for it.
      const kept = [...running].filter(([id]) => !terminals.has(id));
      for (const [id, c] of kept) terminals.set(id, c);
      const bg = kept.length ? [...kept.flatMap(([id, c]) => [{ type: "system", subtype: "task_started", task_id: id, tool_use_id: id, description: c, is_backgrounded: true, task_type: "local_bash" }, ...(outputs.get(id) ? [{ type: "system", subtype: "task_output", task_id: id, text: outputs.get(id) }] : [])]), bgList()] : [];
      // Bridge stopped it: the stop says how it ended. Its interrupt: an aborted turn.
      if (turn.status === "interrupted") return stopping ? [...point, ...bg, ...result({ subtype: "error_during_execution", result: last })] : [...point, ...p.close()];
      // A plan proposed: its build waits for the answer (answer), and so does the reply's end.
      if (turn.status !== "failed" && plan && mode === "plan" && !asked) return [...point, ...bg, ...proposed()];
      const end = turn.status === "failed" ? result({ subtype: "error", result: words(turn.error || {}) || trouble || last || "Codex failed" }) : result();
      if (!asked) return [...point, ...bg, ...end];
      // Only the result waits for the steers' answers: the terminals' events go now, in order.
      held = end;
      return [...point, ...bg];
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
      // What it asks goes to Bridge, as Claude Code's prompts do.
      if (m.id != null) {
        const c = ask(m);
        if (c) return [...p.close(), c];
        send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
        return [];
      }
      if (!live) return [];
      // After its result, only a background terminal's end still counts.
      if (resulted) {
        const q = m.params || {};
        if (m.method === "item/commandExecution/outputDelta" && terminals.has(q.itemId)) return notified(m.method, q);
        return m.method === "item/completed" && terminals.has((q.item || {}).id) ? item(q.item, true) : [];
      }
      return notified(m.method, m.params || {});
    },
    prompt(t) {
      text = t;
      if (live) {
        next();
        return go();
      }
      // The experimental API carries plan mode and request_user_input.
      rpc.request("initialize", { clientInfo: { name: "bridge", title: "Bridge", version: "1" }, capabilities: { experimentalApi: true, requestAttestation: false } }, (r, e) => {
        if (e) return fail(e);
        send({ jsonrpc: "2.0", method: "initialized" });
        // Codex runs a hook only once it's trusted, by its hash: the guard is trusted as
        // Codex's own /hooks would (hooks.state in config.toml), then the thread opens.
        // A guard Codex doesn't list or won't trust leaves the session as it would be without one.
        const trusted = (then) => {
          if (!guard) return then();
          return rpc.request("hooks/list", { cwds: [workdir] }, (l) => {
            const h = ((l.data || [])[0] || { hooks: [] }).hooks.find((x) => x.source === "sessionFlags" && x.eventName === "preToolUse" && x.command === guard);
            if (!h || h.trustStatus === "trusted" || !h.currentHash) return then();
            return rpc.request("config/batchWrite", { edits: [{ keyPath: `hooks.state.${JSON.stringify(h.key)}`, value: { trusted_hash: h.currentHash, enabled: true }, mergeStrategy: "upsert" }], reloadUserConfig: true }, () => then());
          });
        };
        const opened = (r2) => {
          threadModel = r2.model || threadModel;
          threadEffort = r2.reasoningEffort || threadEffort;
          planMode = ((r2.collaborationMode || {}).mode || "") === "plan";
        };
        return trusted(() => {
          const { approvalPolicy, approvalsReviewer } = codexAccess(mode);
          const reviewer = approvalsReviewer ? { approvalsReviewer } : {};
          const started = (r2, e2) => {
            if (e2) return fail(e2);
            thread = (r2.thread || {}).id || "";
            opened(r2);
            return go();
          };
          // A retry or a fork: a copy of the thread that wrote the last reply kept, through its turn (rewind.js).
          if (fork) return rpc.request("thread/fork", { threadId: fork.from, lastTurnId: fork.at, cwd: workdir, approvalPolicy, ...reviewer, excludeTurns: true, ...(model ? { model } : {}) }, started);
          if (thread) return rpc.request("thread/resume", { threadId: thread, cwd: workdir, excludeTurns: true }, (r2, e2) => (e2 ? fail(e2) : (opened(r2), go())));
          return rpc.request("thread/start", { cwd: workdir, approvalPolicy, ...reviewer, ...(model ? { model } : {}) }, started);
        });
      });
    },
    steer(t) {
      // Its turn is over (its end may wait on an earlier steer): too late, so the next turn takes it.
      if (resulted) return [{ type: "system", subtype: "steer_refused", text: t }];
      if (!turnId) {
        early.push(t);
        return [];
      }
      return steer(t);
    },
    /** Stop one background terminal (by Codex's process id) or one subagent (its thread's turn). */
    stopTask(id) {
      const sub = subs.get(id);
      if (sub && sub.turn && !sub.done) {
        rpc.request("turn/interrupt", { threadId: id, turnId: sub.turn }, () => []);
        return true;
      }
      if (!terminals.has(id) || !procs.get(id)) return false;
      halted.add(id);
      rpc.request("thread/backgroundTerminals/terminate", { threadId: thread, processId: procs.get(id) }, () => []);
      return true;
    },
    interrupt() {
      // A plan waiting for its answer has no turn running: the stop ends it.
      if (!turnId || resulted || approving) return false;
      stopping = true;
      rpc.request("turn/interrupt", { threadId: thread, turnId }, () => []);
      return true;
    },
    /**
     * Bridge's answer to one of the control requests above, Claude's shape
     * ({ behavior, message, updatedInput }); `to` is the mode an approved plan
     * builds in. A declined question gets no answers: Codex carries on with
     * its own pick.
     */
    answer(id, response = {}, to = "") {
      const w = waiting.get(id);
      if (!w) return [];
      waiting.delete(id);
      const allow = response.behavior === "allow";
      if (w.kind === "approval") send({ jsonrpc: "2.0", id: w.rpc, result: { decision: allow ? "accept" : "decline" } });
      if (w.kind === "input") {
        const given = (allow && (response.updatedInput || {}).answers) || {};
        const answers = Object.fromEntries(w.ids.filter(([q]) => given[q]).map(([q, qid]) => [qid, { answers: [String(given[q])] }]));
        send({ jsonrpc: "2.0", id: w.rpc, result: { answers } });
      }
      if (w.kind !== "plan") return [];
      approving = "";
      if (!allow) return [toolResult(w.item, response.message || "Plan not approved", true), ...result()];
      mode = to && to !== "plan" ? to : "default";
      next(true);
      text = "Implement the plan.";
      return [toolResult(w.item, "Plan approved: building it", false), ...go(true)];
    },
    end(stderr = "") {
      if (held) return held.splice(0);
      if (resulted) return [];
      // Gone while its plan waited for you: a stop you asked for never gets here, so this is a failure, with its reason.
      // A plan finished despite any error it recovered from earlier: its exit is its own, not that old error.
      const why = approving ? lastWords(stderr) || "Codex exited while its plan waited for your answer" : trouble || lastWords(stderr) || "Codex ended without finishing the turn";
      return result({ subtype: "error", result: last || why, ...(last ? { error: why } : {}) });
    },
  };
}

/* ------------------------------------------------------- Devin over ACP */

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
  const listed = values("model").map((v) => ({ v, base: v.replace(/-[^-]+$/, "") }));
  // The value itself when Devin lists it: `glm-5-2` isn't `glm-5-2-1m`'s family.
  const family =
    listed.find(({ v }) => v === uid) ||
    listed.filter(({ base }) => uid === base || uid.startsWith(`${base}-`)).sort((a, b) => b.base.length - a.base.length)[0];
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
 * A permission request goes to Bridge as Claude Code's can_use_tool (`answer`
 * takes the reply): the tool call it is about, leaving plan mode as
 * ExitPlanMode with its plan. Allowed once at a time, never a rule that
 * outlives the turn.
 */
/** ACP's stop reasons other than `end_turn`, in words, for a turn that stopped with nothing said. */
const DEVIN_STOPS = { max_tokens: "Devin stopped at its output limit", max_turn_requests: "Devin stopped at its turn limit", refusal: "Devin refused to go on" };

function acp({ send, workdir = "", sessionId = "", permissionMode = "", model = "", compact = false }) {
  const started = Date.now();
  const rpc = client(send);
  const call = rpc.request;
  const p = partial();
  let sid = sessionId;
  let text = "";
  let live = false; // the prompt is out: what streams now is this turn
  let modeNow = ""; // the session's mode as Bridge last set it, or as Devin last said it changed
  const expected = new Set(); // modes a plan's approval moves it through, on Bridge's say
  let resulted = false;
  let acu = 0;
  let window = 0;
  let used = 0; // the last call's prompt: what a compaction starts from
  let tries = 0;
  // `/compact` answers its prompt at once and compacts after, saying how it went in
  // _cognition.ai/compaction: the turn ends on whichever of the two comes last.
  let answered = false;
  let compacted = null;
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 };
  let counted = ""; // the model call last counted: Devin reports each one twice
  let said = ""; // text since the last tool call: the answer, when the turn ends
  let before = ""; // the last stretch of text before that, if the turn ends on a tool
  const tools = new Map(); // tool call id -> { u, name, input }
  const subagents = new Map(); // subagent id -> the run_subagent call that started it
  const shells = new Map(); // exec calls sent to the background -> their shell id
  let asks = 0;
  const waiting = new Map(); // our ask id -> { rpc, options, plan }
  const refused = new Map(); // a plan sent back: its tool call id -> why

  const result = (extra = {}) => {
    resulted = true;
    return [
      ...p.close(),
      { type: "result", subtype: "success", result: said.trim() ? said : before, duration_ms: Date.now() - started, usage, total_cost_usd: 0, acu, ...(window ? { modelUsage: { [model || "devin"]: { contextWindow: window } } } : {}), ...extra },
    ];
  };
  // Devin's own words (an IP allowlist, a login, the network), and whether it says trying again can help.
  // `lost`: the session is gone from Devin's store, so resuming it can never work.
  const fail = (e) => {
    if (resulted) return [];
    const data = e.data && typeof e.data === "object" ? e.data : {};
    const again = data["cognition.ai/retryable"];
    return result({ subtype: "error", result: rpcWords(e), ...(typeof again === "boolean" ? { retryable: again } : {}), ...(data["cognition.ai/errorKind"] === "session_not_found" ? { lost: true } : {}) });
  };

  // The session, then its mode, its model and the prompt, one request at a time.
  const opened = (r, e) => {
    if (e) return fail(e);
    sid = sid || r.sessionId;
    const mode = modes.native("devin", permissionMode) || "ask";
    modeNow = mode;
    const options = r.configOptions || [];
    if ((r.modes || {}).currentModeId === mode) return configure(options);
    return call("session/set_mode", { sessionId: sid, modeId: mode }, (_, e2) => (e2 ? fail(e2) : configure(options)));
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
    return [
      init,
      ...call("session/prompt", { sessionId: sid, prompt: [{ type: "text", text }] }, (r, e) => {
        if (e) return fail(e);
        const reason = r.stopReason || "end_turn";
        if (compact && reason === "end_turn") {
          answered = true;
          return compacted ? compacted.splice(0) : p.close();
        }
        // Devin cancels the turn when Bridge stops it (SIGTERM): the stop says how it ended.
        if (reason === "cancelled") return p.close();
        if (reason !== "end_turn") stop = reason;
        if (!steering) return end();
        held = true;
        return [];
      }),
      ...early.splice(0).flatMap(steerNow),
    ];
  };

  // A prompt sent mid-turn is read at Devin's next step, and Devin answers it
  // with the turn's own end; one that comes too late starts a turn of its own
  // in the same session. Either way the turn's result waits for every answer,
  // so nothing steered is cut off, and each is echoed back as read with it.
  const early = []; // steers sent before the prompt was out
  let steering = 0;
  let held = false; // the turn has ended, waiting for the steers' answers
  let stop = ""; // a stop reason other than end_turn, the prompt's or a steer's (one that ran a turn of its own)
  const end = () => (stop ? result({ subtype: stop, result: said.trim() || before || DEVIN_STOPS[stop] || "Devin stopped before the end of the turn" }) : result());
  const steerNow = (t) => {
    steering++;
    return call("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: t }] }, (r, e) => {
      steering--;
      const reason = (r && r.stopReason) || "end_turn";
      if (!e && reason !== "end_turn" && reason !== "cancelled") stop = reason;
      const out = e ? [{ type: "system", subtype: "steer_refused", text: t }] : reason === "cancelled" ? [] : [{ type: "user", message: { role: "user", content: t } }];
      if (steering || !held) return out;
      held = false;
      return [...out, ...end()];
    });
  };

  const update = (u) => {
    const meta = u._meta || {};
    const parent = (meta["cognition.ai/subagent_context"] || {}).parentAgentId;
    const mine = !parent || parent === "root";
    switch (u.sessionUpdate) {
      // A mode Devin took itself (Bridge's own set_mode, and a plan approved into plan_bypass, say what it expects).
      case "current_mode_update": {
        const to = String(u.currentModeId || "").replace(/^plan_/, "").replace(/_/g, "-");
        if (expected.delete(to) || !to || to === modeNow) return [];
        const from = modeNow;
        modeNow = to;
        return from ? [{ type: "system", subtype: "mode_changed", from, to }] : [];
      }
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
        used = Number(u.used) || used;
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
          // ACP offers no way to stop one subagent (kill_shell and its like are Devin's own tools).
          return [{ type: "system", subtype: "task_started", task_id: start.agentId, tool_use_id: use, description: start.title || "", subagent_type: start.profile || "", prompt: start.task || "", ...(start.isBackground ? { is_backgrounded: true } : {}), stoppable: false }];
        }
        const done = meta["cognition.ai/subagent_completed"];
        if (done) {
          const use = subagents.get(done.agentId);
          return use ? [{ type: "system", subtype: "task_notification", task_id: done.agentId, tool_use_id: use, status: done.success === false ? "failed" : "completed", summary: done.summary || "" }] : [];
        }
        const tool = tools.get(u.toolCallId);
        // A backgrounded exec's shell exits: its task ends (its call already answered).
        const bg = shells.get(u.toolCallId);
        if (bg && (u.status === "completed" || u.status === "failed")) {
          shells.delete(u.toolCallId);
          tools.delete(u.toolCallId);
          const x = meta.terminal_exit || {};
          const code = x.exit_code;
          const failed = u.status === "failed" || (code != null && code !== 0);
          return [{ type: "system", subtype: "task_notification", task_id: bg, tool_use_id: u.toolCallId, status: failed ? "failed" : "completed", summary: `Background command finished${code != null ? ` (exit code ${code})` : x.signal ? ` (${x.signal})` : ""}` }];
        }
        if (!tool) return [];
        const out = [];
        // Sent to the background: answered now, and a background command until its shell exits.
        // Its shell lives in Devin's process, so it ends with the turn; ACP can't stop it alone.
        const shell = meta["cognition.ai/background"] && meta["cognition.ai/backgroundShellId"];
        if (shell && !bg) {
          shells.set(u.toolCallId, String(shell));
          return [toolResult(u.toolCallId, `Command running in background with ID: ${shell}`, false), { type: "system", subtype: "task_started", task_id: String(shell), tool_use_id: u.toolCallId, description: meta["cognition.ai/backgroundCommand"] || tool.input.command || "", is_backgrounded: true, task_type: "local_bash", stoppable: false }];
        }
        if (u.content && u.content.length) tool.u = { ...tool.u, content: u.content };
        if (u.rawInput && Object.keys(u.rawInput).length) {
          Object.assign(tool, devinTool({ ...tool.u, rawInput: u.rawInput }));
          out.push(toolUse(u.toolCallId, tool.name, tool.input));
        }
        if (u.status === "completed" || u.status === "failed") {
          tools.delete(u.toolCallId);
          // A plan sent back is done, not failed: the reason it went back says what next.
          const back = tool.name === "ExitPlanMode" && meta["cognition.ai/rejected"];
          out.push(toolResult(u.toolCallId, back ? refused.get(u.toolCallId) || "Plan not approved" : devinOutput(tool.u.content), u.status === "failed" && !back));
          refused.delete(u.toolCallId);
          // Devin's kill_shell ended one.
          const killed = tool.name === "KillShell" && u.status === "completed" && [...shells].find(([, sh]) => sh === String(tool.input.shell_id || ""));
          if (killed) {
            shells.delete(killed[0]);
            out.push({ type: "system", subtype: "task_notification", task_id: killed[1], tool_use_id: killed[0], status: "stopped", summary: "Background command stopped" });
          }
        }
        return out;
      }
      default:
        return [];
    }
  };

  /** A compaction's end, asked for or Devin's own: Claude's boundary, and a `/compact` turn's result. */
  const compaction = (q) => {
    if (q.status === "started") return [];
    const ok = q.status === "completed";
    const out = ok ? [...p.close(), { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: compact ? "manual" : "auto", pre_tokens: used, post_tokens: 0 } }] : [];
    if (!compact) return out;
    const last = [...out, ...(ok ? result({ result: "" }) : result({ subtype: "error", result: `Devin couldn't compact the conversation (${q.status || "no reason given"})` }))];
    if (answered) return last;
    compacted = last;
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
      if (m.method === "session/request_permission") {
        const q = m.params || {};
        const call = q.toolCall || {};
        const t = tools.get(call.toolCallId);
        const command = (call._meta || {})["cognition.ai/editableCommand"];
        const name = t ? t.name : command ? "Bash" : "tool";
        const input = t ? t.input : command ? { command } : { title: call.title || "" };
        const id = `devin-${++asks}`;
        waiting.set(id, { rpc: m.id, options: q.options || [], plan: name === "ExitPlanMode", call: call.toolCallId });
        return [...p.close(), canUse(id, name, input, { toolUseId: t ? call.toolCallId : "", user: name === "ExitPlanMode" })];
      }
      // Files and terminals: Bridge never offers them, so Devin never needs to ask.
      if (m.id != null) {
        send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
        return [];
      }
      if (!live || resulted) return [];
      if (m.method === "session/update") return update((m.params || {}).update || {});
      if (m.method === "_cognition.ai/compaction") return compaction(m.params || {});
      if (m.method === "_cognition.ai/turn_stats") {
        const d = ((m.params || {}).responseDimensions || []).find((x) => x.uid === "acu");
        if (d) acu = Number((d.kind || {}).value) || acu;
      }
      return [];
    },
    steer(t) {
      if (resulted) return [{ type: "system", subtype: "steer_refused", text: t }];
      if (!live) {
        early.push(t);
        return [];
      }
      return steerNow(t);
    },
    /** The turn's prompt, once its checkpoint is taken: the session opens now. */
    prompt(t) {
      text = t;
      call("initialize", { protocolVersion: 1, clientCapabilities: {} }, (r, e) => (e ? fail(e) : call(sid ? "session/load" : "session/new", { ...(sid ? { sessionId: sid } : {}), cwd: workdir, mcpServers: [] }, opened)));
    },
    /**
     * Bridge's answer to a permission request (Claude's shape, { behavior,
     * message }): allowed once or rejected once. A plan approved leaves plan
     * mode into `to`, the mode it builds in: bypass, else accept-edits (Devin
     * offers no other), which session/set_mode then moves to Smart; a chat on
     * Ask builds in accept-edits, and its next turn asks again.
     */
    answer(id, response = {}, to = "") {
      const w = waiting.get(id);
      if (!w) return [];
      waiting.delete(id);
      const allow = response.behavior === "allow";
      const want = w.plan && allow ? (modes.native("devin", to) === "bypass" ? "plan_bypass" : "plan_accept_edits") : "";
      const pick = w.options.find((o) => o.optionId === want) || w.options.find((o) => o.kind === (allow ? "allow_once" : "reject_once"));
      if (w.plan && !allow) refused.set(w.call, response.message || "Plan not approved");
      send({ jsonrpc: "2.0", id: w.rpc, result: { outcome: pick ? { outcome: "selected", optionId: pick.optionId } : { outcome: "cancelled" } } });
      if (want) {
        const via = want.replace(/^plan_/, "").replace(/_/g, "-");
        const then = modes.native("devin", to) === "smart" ? "smart" : via;
        expected.add(via).add(then);
        modeNow = then;
        if (then !== via) call("session/set_mode", { sessionId: sid, modeId: then }, () => []);
      }
      return [];
    },
    /** The child closed its stdout before the turn's answer. */
    end(stderr = "") {
      if (resulted) return [];
      const why = lastWords(stderr) || "Devin ended without finishing the turn";
      const words = said.trim() || before;
      return result({ subtype: "error", result: words || why, ...(words ? { error: why } : {}) });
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
function handoff(run, agent, { meta = {}, report = null, ask = "" } = {}) {
  // The message this turn sends goes under "Now", not in the conversation too.
  const last = (run.messages || []).at(-1);
  if (ask && last && last.role === "user" && (last.parts ? last.parts.every((p) => ask.includes(p.text)) : last.text === ask)) run = { ...run, messages: run.messages.slice(0, -1) };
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
      // Messages steered into the turn were the user's too; one it never read goes again as a message of its own.
      for (const s of (m.steps || []).filter((x) => x.kind === "steer" && x.state !== "unread")) lines.push(`- ${s.by ? "Orchestrator" : "User"} (mid-turn): ${clip(s.text, 1500)}`);
      lines.push(`- ${(AGENTS[m.agent] || { label: m.agent }).label}${tools.length ? ` (used: ${tools.slice(-8).join("; ")})` : ""}: ${clip(m.text, 1200) || "(no reply)"}`);
    } else if (m.role === "user" || m.role === "slack") {
      lines.push(`- ${m.role === "slack" ? m.who || "Slack" : m.by ? "Orchestrator" : "User"}: ${clip(m.text, 1500)}`);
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
 * Cached per folder for ten minutes; a skill or plugin changed through
 * Bridge drops them all (`forgetProbes`).
 */
const PROBE_TTL = 10 * 60_000;
const probes = new Map();
const forgetProbes = () => probes.clear();
function claudeProbe(dir, { refresh = false } = {}) {
  const key = dir || "";
  const hit = probes.get(key);
  if (hit && !refresh && Date.now() - hit.at < PROBE_TTL) return hit.promise;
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
  // One entry per folder asked about (each worktree is one): the expired ones go.
  for (const [k, v] of probes) if (Date.now() - v.at >= PROBE_TTL) probes.delete(k);
  const entry = { at: Date.now(), promise };
  probes.set(key, entry);
  promise.then((v) => {
    if (!v && probes.get(key) === entry) probes.delete(key);
  });
  return promise;
}

/**
 * Devin's slash commands in a folder: what `devin acp` advertises
 * (`available_commands_update`) once a session opens, its built-ins and the
 * skills it loads. The session is never prompted, so nothing reaches a model
 * and Devin keeps no record of it. Cached per folder with Claude's, and
 * dropped with them (`forgetProbes`). Each is `{ name, description, hint, category }`.
 */
function devinCommands(dir, { refresh = false } = {}) {
  const key = `devin:${dir || ""}`;
  const hit = probes.get(key);
  if (hit && !refresh && Date.now() - hit.at < PROBE_TTL) return hit.promise;
  const promise = new Promise((resolve) => {
    const { spawn } = require("child_process");
    const cwd = dir && fs.existsSync(dir) ? dir : require("os").homedir();
    let child;
    try {
      child = spawn(AGENTS.devin.bin(), ["acp", "--process-model", "in-process"], { cwd, stdio: ["pipe", "pipe", "ignore"], env: env.childEnv() });
    } catch {
      return resolve(null);
    }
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
    const timer = setTimeout(() => finish(null), 20000);
    child.on("error", () => finish(null));
    child.on("close", () => finish(null));
    child.stdin.on("error", () => {});
    const rpc = client((m) => child.stdin.write(`${JSON.stringify(m)}\n`));
    let buf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m.id != null && !m.method) rpc.answered(m);
        const u = (m.method === "session/update" && (m.params || {}).update) || {};
        if (u.sessionUpdate !== "available_commands_update") continue;
        finish((u.availableCommands || []).map((c) => ({ name: c.name, description: c.description || "", hint: (c.input || {}).hint || "", category: (c._meta || {})["cognition.ai/category"] || "" })));
      }
    });
    rpc.request("initialize", { protocolVersion: 1, clientCapabilities: {} }, (_, e) => (e ? finish(null) : rpc.request("session/new", { cwd, mcpServers: [] }, (_r, e2) => (e2 ? finish(null) : []))));
  });
  const entry = { at: Date.now(), promise };
  probes.set(key, entry);
  promise.then((v) => {
    if (!v && probes.get(key) === entry) probes.delete(key);
  });
  return promise;
}

/** Every model the Anthropic API lists for Claude Code's login (or an API
 *  key), at Claude Code's base URL: the versions the CLI's own menu leaves
 *  out, and each one's window (`max_input_tokens`). */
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
    const base = String(process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(/\/+$/, "");
    const res = await fetch(`${base}/v1/models?limit=1000`, { headers, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return [];
    const j = await res.json();
    return Array.isArray(j.data) ? j.data : [];
  } catch {
    return [];
  }
}

const tokensLabel = (n) => (!n ? "" : n >= 1e6 ? `${Math.round(n / 1e5) / 10}M context` : `${Math.round(n / 1000)}k context`);

/* ---------------------------------------------------- effort and fast */

/** Thinking levels, lightest first: what a chat's `opts.effort` may hold
 *  ("" is the model's own default). Each model offers some of them. */
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
const byLevel = (a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b);
// What `claude --effort` takes, for a model the catalog doesn't list.
const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/** The level in `offered` nearest to `effort`: itself, else the closest
 *  lighter one, else the lightest. "" when nothing is offered. */
function clampEffort(effort, offered) {
  if (!effort || !offered || !offered.length) return "";
  if (offered.includes(effort)) return effort;
  const sorted = [...offered].sort(byLevel);
  const lighter = sorted.filter((e) => byLevel(e, effort) < 0);
  return lighter.length ? lighter[lighter.length - 1] : sorted[0];
}

// Cursor and Devin list each effort and speed of a model as a model id of its
// own (`claude-opus-5-5-max-fast`, `gpt-6-sol-low-priority`,
// `swe-2-1-medium-lightning`). `collapse` folds them into one row per model.
const SPEEDS = new Set(["fast", "priority", "lightning"]);
const LABEL_EFFORTS = [
  [/\bNo Thinking\b/, "none"],
  [/\b(?:Extra High|XHigh|X-High)\b/, "xhigh"],
  [/\bNone\b/, "none"],
  [/\bMinimal\b/, "minimal"],
  [/\bLow\b/, "low"],
  [/\bMedium\b/, "medium"],
  [/\bHigh\b/, "high"],
  [/\bMax\b/, "max"],
  [/\bUltra\b/, "ultra"],
];

/** A variant id's effort and speed, and `base`, the rest of it: the model.
 *  A fusion keeps its sidekick in `base`, whose speed follows the lead's.
 *  A `1m` (Devin's `glm-5-2-1m`) is the model's long window, not another model. */
function splitVariant(id, prefix = "") {
  let own = id;
  if (prefix && id === prefix) own = "";
  else if (prefix && id.startsWith(`${prefix}-`)) own = id.slice(prefix.length + 1);
  else prefix = "";
  const [head, ...side] = own.split("-sidekick-");
  const t = head ? head.split("-") : [];
  if (t[t.length - 1] === "1m") t.pop();
  const fast = SPEEDS.has(t[t.length - 1]);
  if (fast) t.pop();
  let effort = "";
  for (let i = t.length - 1; i >= 0 && !effort; i--) {
    if (t[i] === "high" && t[i - 1] === "extra") {
      t.splice(i - 1, 2);
      effort = "xhigh";
    } else if (EFFORTS.includes(t[i])) [effort] = t.splice(i, 1);
  }
  const sidekick = side.map((s) => `sidekick-${s.split("-").filter((w, i, all) => i < all.length - 1 || !SPEEDS.has(w)).join("-")}`);
  return { base: [prefix, t.join("-"), ...sidekick].filter(Boolean).join("-"), effort, fast };
}

/** A variant's label without its effort and speed words, and the effort they named
 *  (a fusion's sidekick keeps its effort). */
function labelParts(label) {
  const [head, ...side] = String(label).split(" + ");
  let effort = "";
  let h = head;
  for (const [re, e] of LABEL_EFFORTS) {
    if (!effort && re.test(h)) {
      effort = e;
      h = h.replace(re, " ");
    }
  }
  const slow = (x) => x.replace(/\b(?:Ultrafast|Fast)\b/, " ").replace(/\s+/g, " ").replace(/\(\s/, "(").replace(/\s\)/, ")").trim();
  return { label: [h, ...side].map(slow).join(" + "), effort };
}

/**
 * Variants (`{ id, label, prefix, window }`) grouped into one entry per model:
 * `def`, the variant it runs as by default (Devin's is the first it lists;
 * Cursor's the one whose label names no effort), the levels it offers,
 * whether any variant is fast, its `windows` when its variants run in more
 * than one (smallest first), and every variant's effort, speed and window for `tune`.
 */
function collapse(list, { firstIsDefault = false } = {}) {
  const groups = new Map();
  for (const v of list) {
    const { base, effort, fast } = splitVariant(v.id, v.prefix);
    const words = labelParts(v.label);
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push({ ...v, base, effort: effort || words.effort, fast, plain: words.label, stock: !words.effort });
  }
  return [...groups.values()].map((vs) => {
    // Cursor leaves the default level out of the id (`gpt-5.3-codex` beside
    // `-low` and `-high`): medium, unless a variant already says medium.
    if (vs.some((v) => v.effort) && !vs.some((v) => v.effort === "medium")) for (const v of vs) v.effort = v.effort || "medium";
    const slow = vs.filter((v) => !v.fast);
    const def = (!firstIsDefault && (slow.find((v) => v.stock) || slow.find((v) => v.effort === "medium"))) || slow[0] || vs[0];
    // A long window is one well past the standard (Devin lists 262,000 and 262,144 for one model).
    const sizes = vs.map((v) => v.window || 0).filter(Boolean);
    const windows = sizes.length && Math.max(...sizes) >= 1.5 * Math.min(...sizes) ? [Math.min(...sizes), Math.max(...sizes)] : null;
    return {
      def,
      efforts: [...new Set(vs.map((v) => v.effort).filter(Boolean))].sort(byLevel),
      fast: vs.some((v) => v.fast),
      ...(windows ? { windows } : {}),
      variants: vs.map((v) => ({ id: v.id, effort: v.effort, fast: v.fast, ...(windows ? { window: v.window || 0 } : {}) })),
    };
  });
}

/** A row's window for a chat's choice: its largest unless "standard", 0 when it has one. */
const windowOf = (row, window) => {
  const sizes = (row && row.windows) || [];
  return sizes.length > 1 ? (window === "standard" ? sizes[0] : sizes[sizes.length - 1]) : 0;
};

/** The variant of a collapsed row for an effort, speed and window: the asked
 *  level (or the nearest it has) at the asked speed, else at standard speed. */
function pickVariant(row, effort, fast, window = "") {
  const e = clampEffort(effort, row.efforts);
  const want = e || row.effort || "";
  const size = windowOf(row, window);
  const fits = (v) => !size || v.window === size;
  const at = (f) => row.variants.find((v) => v.fast === f && v.effort === want && fits(v)) || (!e && row.variants.find((v) => v.fast === f && !v.effort && fits(v)));
  const quick = fast && row.fast && at(true);
  if (quick) return quick;
  return ((e || size) && at(false)) || { id: row.id, effort: row.effort || "", fast: false };
}

/**
 * What a chat's model, effort, fast mode and context window come to on its
 * agent's command line, from the catalog as last fetched (the app fetches it
 * as it connects; a turn never waits for one). The effort is the level the
 * model offers nearest to the one asked; fast holds only where the model has
 * it; the window is the largest the model offers unless the chat picks its
 * standard one (`window: "standard"`); on Cursor and Devin all three pick the
 * model id of that variant, and a variant named by its own id runs as it is.
 * A model the catalog doesn't list keeps what was asked (Claude and Codex
 * skip a fast mode their model lacks) and runs in its agent's own window.
 * Returns `{ model, effort, fast, tier, window }`, `tier` being Codex's
 * service tier, `window` the tokens chosen (0: the agent's own), and for
 * Claude's standard window `compact`, where it compacts (`autoCompactWindow`).
 */
function tune(agent, { model = "", effort = "", fast = false, window = "" } = {}) {
  const rows = ((catalogCache && catalogCache.data.agents.find((a) => a.id === agent)) || {}).models || [];
  const bare = String(model || "").replace(/\[[^\]]*\]$/, "");
  const row = bare ? rows.find((m) => m.id === bare) || rows.find((m) => (m.variants || []).some((v) => v.id === bare)) : null;
  if (agent === "cursor" || agent === "devin") {
    if (!row || !row.variants) return { model, effort: "", fast: false, tier: "", window: 0 };
    const v = row.id === bare ? pickVariant(row, effort, fast, window) : row.variants.find((x) => x.id === bare);
    return { model: v.id, effort: v.effort, fast: v.fast, tier: "", window: v.window || 0 };
  }
  if (!row) {
    // Codex's own default model could be any it lists: what they all offer.
    if (agent === "codex" && !bare && rows.length) {
      const quick = !!fast && rows.every((m) => m.fast);
      const big = window === "standard" || !rows.every((m) => m.windows) ? 0 : Math.min(...rows.map((m) => m.windows[m.windows.length - 1]));
      return { model, effort: clampEffort(effort, EFFORTS.filter((e) => rows.every((m) => (m.efforts || []).includes(e)))), fast: quick, tier: quick ? rows[0].tier : "", window: big };
    }
    return { model, effort: agent === "claude" ? clampEffort(effort, CLAUDE_EFFORTS) : effort, fast: !!fast, tier: fast && agent === "codex" ? "priority" : "", window: 0 };
  }
  const quick = !!fast && !!row.fast;
  // A Claude alias listed without levels (the probe failed): what `--effort` takes.
  const offered = row.efforts || (agent === "claude" ? CLAUDE_EFFORTS : null);
  const size = windowOf(row, window);
  const out = { model, effort: offered ? clampEffort(effort, offered) : effort, fast: quick, tier: quick ? row.tier || "" : "", window: size };
  // Claude's 1M window is a suffix on the model id (a no-op where it's already
  // Claude Code's own); its standard window compacts the session before 200k.
  if (agent === "claude" && size) return { ...out, model: window === "standard" || model !== bare ? model : `${bare}[1m]`, ...(window === "standard" ? { compact: size } : {}) };
  return out;
}

/** A Claude model's windows from the models API: its 1M one (Claude Code's
 *  `[1m]`) beside the standard 200k, when it has one; else none to choose. */
const claudeWindows = (a) => (a && a.max_input_tokens >= 1_000_000 ? [200_000, a.max_input_tokens] : null);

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
    const windows = claudeWindows(a);
    out.push({
      id: m.value,
      label: m.displayName || m.value,
      hint: [m.description, alias && m.resolvedModel ? `→ ${m.resolvedModel}` : "", ctx].filter(Boolean).join(" · "),
      efforts: m.supportedEffortLevels || [],
      fast: !!m.supportsFastMode,
      alias,
      resolves: m.resolvedModel || "",
      group: alias ? "Latest" : "Versions",
      ...(windows ? { windows } : {}),
    });
  }
  for (const a of api) {
    if (seen.has(a.id)) continue;
    seen.add(a.id);
    const efforts = Object.keys((a.capabilities && a.capabilities.effort) || {}).filter((k) => k !== "supported" && a.capabilities.effort[k] && a.capabilities.effort[k].supported);
    const windows = claudeWindows(a);
    out.push({ id: a.id, label: a.display_name || a.id, hint: [a.id, tokensLabel(a.max_input_tokens), a.lifecycle && a.lifecycle !== "active" ? a.lifecycle : ""].filter(Boolean).join(" · "), efforts, fast: false, group: "Versions", deprecated: a.lifecycle === "deprecated", ...(windows ? { windows } : {}) });
  }
  if (!out.some((m) => m.alias)) out.unshift(...CLAUDE_MODELS.map((m) => ({ ...m, fast: false, group: "Latest" })));
  return out;
}

async function models(agent) {
  if (agent === "claude") return claudeModels();
  if (agent === "codex") {
    const out = await sh(AGENTS.codex.bin(), ["debug", "models"]);
    try {
      return JSON.parse(out)
        .models.filter((m) => m.visibility !== "hide")
        .map((m) => {
          const tiers = m.service_tiers || [];
          const tier = tiers.find((t) => /fast/i.test(`${t.name} ${t.id}`)) || tiers[0];
          // Its standard window, and the long one `model_context_window` raises it to.
          const long = Number(m.max_context_window) > Number(m.context_window) && Number(m.context_window) > 0;
          return {
            id: m.slug,
            label: m.display_name || m.slug,
            hint: (m.description || "").slice(0, 120),
            efforts: (m.supported_reasoning_levels || []).map((r) => r.effort).filter((e) => EFFORTS.includes(e)),
            effort: m.default_reasoning_level || "",
            fast: !!tier,
            tier: tier ? tier.id : "",
            ...(long ? { windows: [Number(m.context_window), Number(m.max_context_window)] } : {}),
          };
        });
    } catch {
      return [];
    }
  }
  if (agent === "cursor") {
    const out = await sh(AGENTS.cursor.bin(), ["--list-models"]);
    const list = String(out || "")
      .replace(/[\u200b-\u200f\u2060\ufeff]/g, "")
      .split("\n")
      .map((l) => /^(\S+) - (.+?)(?:\s+\((.*)\))?$/.exec(l.trim()))
      .filter(Boolean)
      .map((m) => ({ id: m[1], label: m[2], notes: m[3] || "" }));
    if (list.length) cursorNames = new Map(list.map((m) => [m.id, m.label]));
    return collapse(list).map(({ def, ...row }) => ({ id: def.id, label: def.plain, hint: [def.base, def.notes].filter(Boolean).join(" · "), isDefault: /default/.test(def.notes), effort: def.effort, ...row }));
  }
  if (agent === "devin") {
    const out = await sh(AGENTS.devin.bin(), ["models", "list", "--format", "json"]);
    try {
      const rows = JSON.parse(out).families.flatMap((f) => {
        const prefix = String(f.family_uid || f.slug).replace(/\./g, "-");
        const own = collapse((f.variants || []).map((v) => ({ id: v.model_uid, label: v.label || v.model_uid, prefix, v, window: Number(v.max_context_tokens) || 0 })), { firstIsDefault: true });
        return own.map(({ def, ...row }) => {
          // The family's own name runs its default variant (`--model swe-2.1`).
          const main = def.base === prefix;
          return {
            id: main ? f.slug : def.id,
            label: main ? f.family_label || f.slug : def.plain,
            hint: [def.v.cost_tier, tokensLabel((row.windows || []).slice(-1)[0] || def.v.max_context_tokens), def.v.is_new ? "new" : "", def.v.is_beta ? "beta" : ""].filter(Boolean).join(" · ") || def.id,
            // A family that is many models (Fusion's pairs) gets a heading, at the end.
            group: own.length > 8 ? f.family_label || f.slug : "",
            effort: def.effort,
            ...row,
          };
        });
      });
      return [...rows.filter((m) => !m.group), ...rows.filter((m) => m.group)];
    } catch {
      return [];
    }
  }
  return [];
}

/* -------------------------------------------------------- agent errors */

// Failures that pass on their own: the network or a proxy, an IP allowlist, a
// login, the API's rate limits and overloads, a server error. Anything else (a
// bad request, a session or model that isn't there) would fail the same way again.
const TRANSIENT = /network|connect|ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|socket|timed? ?out|unavailable|overloaded|rate[ -]?limit|too many requests|\b(?:429|5\d\d)\b|allow ?list|permission denied|authenticat|unauthori[sz]ed|\blog ?in\b|expired|disconnected|temporar|try again|server error|stopped arriving|went to sleep|no response/i;

/** Whether a failed turn (`jobs` `result`: `error`, else `text`) is worth running
 *  again once its agent answers: what the agent says (Devin's `retryable`), else its words. */
const transient = ({ text = "", error = "", retryable } = {}) => (typeof retryable === "boolean" ? retryable : TRANSIENT.test(error || text));

/**
 * Whether an agent's service answers now, checked before a failed turn runs
 * again: the model list Devin and Cursor fetch (it fails as their turns do,
 * the IP allowlist included), Anthropic's API (Claude Code's base URL) for
 * Claude. Codex waits out the network itself, so it has no check.
 */
async function answers(agent) {
  if (agent === "devin") return (await sh(AGENTS.devin.bin(), ["models", "list", "--format", "json"])) !== null;
  if (agent === "cursor") return (await sh(AGENTS.cursor.bin(), ["--list-models"])) !== null;
  if (agent === "claude") {
    const base = String(process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(/\/+$/, "");
    return fetch(`${base}/v1/models`, { method: "HEAD", signal: AbortSignal.timeout(10_000) }).then(
      () => true,
      () => false,
    );
  }
  return true;
}

/**
 * `id` when `agent` lists it (a model's id or one of its variants'), else an
 * error naming the ones it does: a model it doesn't know would run as its
 * default instead (Devin's `--model` falls back without a word). An id the
 * cached catalog lacks is looked for in the agent's own list, asked now.
 */
async function checkModel(agent, id) {
  const label = AGENTS[agent].label;
  const bare = String(id).replace(/\[[^\]]*\]$/, "");
  const known = (list) => list.some((m) => m.id === bare || (m.variants || []).some((v) => v.id === bare));
  const data = env.demo ? { agents: require("./demo").agents() } : catalogCache && Date.now() - catalogCache.at < 30 * 60_000 ? catalogCache.data : null;
  let list = data ? (data.agents.find((a) => a.id === agent) || {}).models || [] : [];
  if (!known(list) && !env.demo) list = (await sh(AGENTS[agent].bin(), ["--version"], 10000)) ? await models(agent) : [];
  if (known(list)) return id;
  if (!list.length) throw new Error(`${label} lists no models here, so "${id}" can't be checked: is it installed and signed in?`);
  // A family of many models (Devin's Fusion pairs) is named once, by one of its ids.
  const families = [...new Set(list.filter((m) => m.group).map((m) => m.group))].map((g) => `${list.filter((m) => m.group === g).length} ${g} models such as ${list.find((m) => m.group === g).id}`);
  throw new Error(`${label} has no model "${id}". Its models: ${[list.filter((m) => !m.group).map((m) => m.id).join(", "), ...families].filter(Boolean).join("; and ")}`);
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

const cachedCatalog = () => (catalogCache ? catalogCache.data : null);

module.exports = { AGENTS, EFFORTS, CLAUDE_EFFORTS, models, command, tune, adapter, handoff, briefing, catalog, cachedCatalog, claudeProbe, devinCommands, forgetProbes, transient, answers, checkModel };
