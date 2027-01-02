/**
 * A turn's output, folded into its reply as it streams: `wire()` reads the
 * child's NDJSON (Claude's stream-json, or another agent's translated into it
 * by server/agents.js), keeps the assistant message in memory, pushes every
 * fragment to the app as a delta and writes the run file on a debounce. It
 * also raises the session's asks, steers and background work, and ends the
 * job. Started by server/jobs.js, whose queue it hands the chat back to.
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const plan = require("./plan");
const projects = require("./projects");
const env = require("./env");
const store = require("./store");
const modes = require("./modes");
const agents = require("./agents");
const bus = require("./bus");
const tasks = require("./tasks");
const relay = require("./relay");
const asks = require("./asks");
const suggest = require("./suggest");
const versions = require("./versions");
const adaptive = require("./adaptive");
const artifacts = require("./artifacts");
const { json, clip } = require("./text");
const { events, pending, running, runningIds, awaitingIds, announceStart, NOT_PERMISSION, inboxChanged, pendingCount, askSummary, briefingImport } = require("./live");
const { policyVerdict, covered, workingMode, tuneOf, modeLine, lead, routingLine, asksLine, fromOrchestrator } = require("./session");

let steerSeq = 0; // steers in the order they were sent, across chats and processes

/**
 * A message you edited for an agent whose approval can't carry an edited
 * input (agents.js `answer`: Codex, Devin), by chat: refused with your text
 * to send again, its resend within the hour, the same call with exactly your
 * text and nothing else changed, is already yours and goes without asking twice.
 */
const resends = new Map();
/** A value's JSON with object keys sorted: two calls compare whatever order their arguments came in. */
const canon = (v) => JSON.stringify(v, (_, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));
function resent(runId, tool, input) {
  const r = resends.get(runId);
  if (!r) return false;
  if (Date.now() - r.at > 3600_000) {
    resends.delete(runId);
    return false;
  }
  if (r.tool !== tool || r.input !== canon(input)) return false;
  resends.delete(runId);
  return true;
}
/** Line breaks as one `\n`: a form's CRLF is no edit. */
const lf = (s) => String(s).replace(/\r\n?/g, "\n");

/** One NDJSON frame to a child's stdin. Silent on a closed pipe: every caller
 *  is answering something, and a session that has already gone is not an error
 *  worth surfacing to whoever pressed the button. */
function writeLine(child, obj) {
  try {
    child.stdin.write(`${json(obj)}\n`);
    return true;
  } catch {
    return false;
  }
}

/**
 * How much of any one thing is kept.
 *
 * A session can think for pages and a tool can return a megabyte, and every one
 * of those bytes is re-serialised into the run file on the next flush. These
 * are generous enough to read back and small enough that a 40-minute worker
 * run stays a file you can open.
 */
const CAP = { thinking: 40000, text: 80000, toolResult: 900, steps: 800, taskSteps: 300, taskText: 6000 };

/** A tool_result's content as text: its text blocks, the rest named. */
const resultText = (content) => (Array.isArray(content) ? content.map((c) => (c && c.type === "text" ? c.text : `[${(c || {}).type || "block"}]`)).join("\n") : String(content == null ? "" : content));

/** A tool call opened in a job (`calls`, until its result); `toolAt` is when the first of those open began. */
const opened = (j, id) => {
  if (!j.calls.size) j.toolAt = Date.now();
  j.calls.add(id);
};

/**
 * Split one API call's output tokens across the blocks it produced.
 *
 * Anthropic bills per call, not per content block, so there is no exact
 * per-block number to report — but "this tool call cost you 4k output tokens"
 * is the single most useful thing a run can tell you, and refusing to
 * approximate it means showing nothing. Blocks get a share proportional to
 * their size, the rounding remainder goes to the biggest one, and everything
 * derived this way is flagged `approx` so the UI can write it as `~`.
 */
function apportion(sizes, total) {
  const sum = sizes.reduce((a, b) => a + b, 0);
  if (!sum || !total) return sizes.map(() => 0);
  const out = sizes.map((n) => Math.floor((n / sum) * total));
  const big = sizes.indexOf(Math.max(...sizes));
  out[big] += total - out.reduce((a, b) => a + b, 0);
  return out;
}

/** How big a block is, for apportioning. A tool call's weight is its arguments. */
function blockSize(step) {
  if (step.kind === "tool") return (step.raw || step.detail || step.name || "").length + 8;
  return (step.text || "").length;
}

/**
 * Deltas are numbered, one counter for the whole server, and GET
 * /api/runs/:id answers with the number it was taken at (after flushing the
 * live message, so the file is current). The app applies deltas to the chat
 * it holds instead of re-fetching the transcript per token, and replays the
 * ones numbered after a snapshot it fetched mid-stream: nothing is lost or
 * applied twice.
 */
let deltaSeq = 0;
const liveFlush = new Map(); // runId -> flush() of the turn streaming into it
const liveSteps = new Map(); // runId -> addStep() of the turn streaming into it

/** Add a step to the reply streaming in `runId` (a `bridge artifact` card); -1 when no turn is. */
function addLiveStep(runId, step) {
  const f = liveSteps.get(runId);
  return f ? f(step) : -1;
}

/** Write the streaming message to disk now and return the delta number it covers. */
function flushLive(runId) {
  const f = liveFlush.get(runId);
  if (f) f();
  return deltaSeq;
}

/**
 * Read the NDJSON stream and fold it into the assistant message.
 *
 * The parser is a small state machine rather than a switch over event types,
 * because with `--include-partial-messages` a turn arrives as interleaved
 * fragments: a block opens, deltas dribble in, token counters land out of band,
 * the block closes, and only then does the call report what it actually spent.
 * Every fragment is pushed to the app the instant it lands — that is what
 * makes it feel live — while the disk write is debounced, because a chatty
 * session emits dozens of events a second and each one would otherwise rewrite
 * the whole run file.
 */
/** Result subtypes (Claude's, and Devin's stop reasons) in words. */
const FAILURES = {
  error_max_turns: "Stopped at the turn limit",
  error_during_execution: "Failed partway through the turn",
  error_max_budget_usd: "Stopped at the spending limit",
  max_tokens: "Stopped at the output limit",
  max_turn_requests: "Stopped at the turn limit",
  refusal: "The model refused to go on",
};

/** The red line under a failed turn whose result has no `error` of its own
 *  (an adapter names one when its reply holds what the agent said before it
 *  died): what its subtype means; "" leaves the app's own words, as for an
 *  agent's error that is the reply itself. */
const failure = (subtype) => FAILURES[subtype] || "";

/** How long a reply's changes wait before the run file is written again:
 *  each write is the whole transcript on the one thread every chat shares
 *  (a long chat's, megabytes, takes hundreds of ms on a busy Mac), so ten
 *  times what the last took, from 600ms to 5s. */
const flushWait = (lastMs) => Math.min(5000, Math.max(600, 10 * (lastMs || 0)));

function wire(child, runId, msgId, kind, gate = null) {
  // Required late: server/jobs.js requires this module.
  const { checkpointTurn, lostSession, drain, queueChanged, flushSteers, answerAsk } = require("./jobs");
  let buf = "";
  let pendingWrite = null;
  let stderr = "";

  /**
   * The assistant message, held in memory for the life of the job, never
   * re-read from disk per event: writes are debounced, so a load mid-window
   * hands back the pre-write copy and the next flush would drop every step
   * appended since. Hold one object, flush that object.
   */
  let forking = false;
  let live = (() => {
    const run = store.loadRun(runId);
    const m = (run && run.messages.find((x) => x.id === msgId)) || null;
    forking = !!(run && run.resumeAt && m && m.agent === "claude");
    return m;
  })();

  // The run as this turn last wrote it, with the file's stamp after that
  // write: until something else writes the file, a flush updates it in memory
  // rather than parsing a transcript that can be megabytes at every flush.
  let held = null;
  let wrote = 0; // how long the last write took (ms): the debounce after it (flushWait)
  const current = () => (held && held.stamp === store.runStamp(runId) ? held.run : store.loadRun(runId));
  const save = (run) => {
    const t = Date.now();
    store.saveRun(run);
    wrote = Date.now() - t;
    held = { run, stamp: store.runStamp(runId) };
  };

  // Replies this process wrote before the one it writes now (it started a
  // turn of its own, or a message went into it): their background tasks run
  // on, patched here in memory and written with the next flush.
  const earlier = new Map(); // msgId -> message
  const applyEarlier = (run) => {
    for (const [id, em] of earlier) {
      const x = run.messages.find((y) => y.id === id);
      if (x && x !== em) Object.assign(x, em);
    }
  };

  const flush = () => {
    clearTimeout(pendingWrite);
    pendingWrite = null;
    if (!live) return;
    const run = current();
    const m = run && run.messages.find((x) => x.id === msgId);
    if (!m) return;
    Object.assign(m, live);
    applyEarlier(run);
    save(run);
  };

  /** Change the message. In memory, flushed on a timer. */
  const patch = (fn) => {
    if (!live) return;
    fn(live);
    if (!pendingWrite) pendingWrite = setTimeout(flush, flushWait(wrote));
  };

  /** Change the message *and* the run around it, on disk, now. For the two
   *  terminal paths, and for asks — all of which must survive a reload rather
   *  than sit in the debounce window (flushWait). */
  const commit = (fn) => {
    clearTimeout(pendingWrite);
    pendingWrite = null;
    const run = current();
    const m = run && run.messages.find((x) => x.id === msgId);
    if (!m) return;
    if (live) Object.assign(m, live);
    live = m;
    applyEarlier(run);
    fn(m, run);
    save(run);
  };

  // Only when something waits on the debounce: a read mid-stream must not
  // rewrite a run file that's already current.
  const flushPending = () => {
    if (pendingWrite) flush();
  };
  liveFlush.set(runId, flushPending);
  // The turn's checkpoint lands on its reply, where a retry or a fork finds it.
  if (gate) gate.then((cp) => cp && patch((m) => (m.checkpoint = cp)));
  const push = (patchObj) => bus.broadcast("delta", { runId, msgId, seq: ++deltaSeq, ...patchObj });

  /* -- state --------------------------------------------------------------
   * `openBlock` maps the API's content-block index (which restarts at 0 every
   * call) onto our flat, append-only step list — the index the app patches
   * by. `call` is the step list for the API call in flight, so `message_delta`
   * can spread its usage over exactly the blocks that earned it. */
  let sawPartial = false; // did --include-partial-messages actually take
  const openBlock = new Map(); // content-block index -> step index
  const toolStep = new Map(); // tool_use_id -> step index
  let call = []; // step indices belonging to the API call in flight
  // The other fields sum every API call in the turn (what it cost); `context`
  // is the latest call's prompt size (how full the window is), never summed.
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, thinking: 0, context: 0 };
  const PROMPT_KEYS = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"];
  let prompt = {}; // this call's prompt fields: message_start's, overlaid by message_delta's
  const notePrompt = (u) => {
    for (const k of PROMPT_KEYS) if (u[k] != null) prompt[k] = Number(u[k]) || 0;
    const size = PROMPT_KEYS.reduce((n, k) => n + (prompt[k] || 0), 0);
    if (size) usage.context = size;
  };

  const stepAt = (i) => (live && live.steps && i >= 0 ? live.steps[i] : null);

  /** Append a step and tell the app where it landed. -1 means "at the cap,
   *  dropped" — the callers all no-op on it rather than patching step -1. */
  const addStep = (step) => {
    let i = -1;
    patch((m) => {
      m.steps = m.steps || [];
      if (m.steps.length >= CAP.steps) {
        m.stepsTruncated = true;
        return;
      }
      i = m.steps.push(step) - 1;
    });
    if (i >= 0) push({ blockStart: { i, step } });
    return i;
  };
  liveSteps.set(runId, addStep);

  /** Files the turn left in its chat's artifacts folder without `bridge artifact`: a card each at the end of its reply (server/artifacts.js `found`). */
  const findArtifacts = () => {
    if (!live || kind === "compact") return;
    const run = current();
    for (const step of artifacts.found({ runId, messages: [...((run && run.messages) || []), live] })) addStep(step);
  };

  /* -- subagents and background tasks ---------------------------------------
   *
   * Claude reports every subagent (Agent/Task tool) and background command as
   * a task: `task_started`, `task_progress`, `task_updated` and
   * `task_notification` system events, and the subagent's own turns arrive as
   * assistant/user events carrying `parent_tool_use_id`. They're folded into
   * `m.tasks` (one record each, with the subagent's steps) rather than the
   * main step list, so the transcript reads as the parent's work and every
   * task can be opened on its own.
   */
  const taskOf = (m, { id, toolUseId }) => (m.tasks || []).find((x) => (id && x.id === id) || (toolUseId && x.toolUseId === toolUseId));
  const taskFor = (m, { id, toolUseId }) => {
    m.tasks = m.tasks || [];
    let t = taskOf(m, { id, toolUseId });
    if (!t) {
      t = { id: id || toolUseId, toolUseId: toolUseId || "", type: "agent", status: "running", startedAt: Date.now(), steps: [] };
      m.tasks.push(t);
    }
    if (id && t.id !== id) t.id = id;
    if (toolUseId && !t.toolUseId) t.toolUseId = toolUseId;
    return t;
  };
  // The whole record rides along (about a kilobyte): the app swaps its copy
  // by id instead of re-fetching a transcript that can be megabytes. Only a
  // start makes a record (`create`); the rest find it in this reply, in an
  // earlier one of this process, or (Claude, resumed, reports what the last
  // process left unfinished) in the chat's older replies, else nothing.
  const taskPatch = (key, fn, { create = false } = {}) => {
    let task = null;
    if (!(live && taskOf(live, key))) {
      const prev = [...earlier].reverse().find(([, em]) => taskOf(em, key));
      if (prev) {
        task = taskOf(prev[1], key);
        fn(task, prev[1]);
        if (!pendingWrite) pendingWrite = setTimeout(flush, flushWait(wrote));
        bus.broadcast("delta", { runId, msgId: prev[0], seq: ++deltaSeq, task: task.id, record: task });
        return;
      }
      if (!create) {
        flush();
        const run = current();
        const old = run && [...run.messages].reverse().find((x) => x.role === "assistant" && x.id !== msgId && taskOf(x, key));
        if (!old) return;
        fn(taskOf(old, key), old);
        save(run);
        bus.broadcast("run-updated", { runId });
        return;
      }
    }
    patch((m) => {
      task = taskFor(m, key);
      fn(task, m);
    });
    if (task && task.id) push({ task: task.id, record: task });
  };
  const TASK_STATUS = { completed: "completed", failed: "failed", killed: "stopped", stopped: "stopped", cancelled: "stopped" };

  function onTaskEvent(ev) {
    const key = { id: ev.task_id || "", toolUseId: ev.tool_use_id || "" };
    if (ev.subtype === "task_started") {
      taskPatch(key, (t) => {
        t.type = ev.subagent_type ? "agent" : String(ev.task_type || "local_agent").replace(/^local_/, "");
        t.description = clip(ev.description, 300);
        if (ev.subagent_type) t.subagentType = clip(ev.subagent_type, 80);
        if (ev.prompt) t.prompt = clip(ev.prompt, CAP.taskText);
        t.background = !!ev.is_backgrounded;
        t.depth = Number(ev.spawn_depth) || 1;
        t.status = "running";
        if (ev.output_file) t.outputFile = clip(ev.output_file, 1000);
        // One its agent can't stop on its own (the app offers no Stop).
        if (ev.stoppable === false) t.stoppable = false;
        // The tool call that started it says what a background command runs.
        const i = key.toolUseId ? toolStep.get(key.toolUseId) : undefined;
        const step = i === undefined ? null : stepAt(i);
        if (step && step.raw) {
          try {
            const input = JSON.parse(step.raw);
            if (input.command) t.command = clip(input.command, 2000);
            if (input.run_in_background) t.background = true;
          } catch {}
        }
      }, { create: true });
    } else if (ev.subtype === "task_progress") {
      taskPatch(key, (t) => {
        const u = ev.usage || {};
        if (ev.description) t.activity = clip(ev.description, 300);
        if (ev.last_tool_name) t.lastTool = clip(ev.last_tool_name, 80);
        if (u.total_tokens) t.tokens = Number(u.total_tokens) || 0;
        if (u.tool_uses != null) t.toolUses = Number(u.tool_uses) || 0;
        if (u.duration_ms) t.durationMs = Number(u.duration_ms) || 0;
      });
    } else if (ev.subtype === "task_updated") {
      const pt = ev.patch || {};
      taskPatch(key, (t) => {
        if (pt.status) t.status = TASK_STATUS[pt.status] || (pt.status === "running" ? "running" : String(pt.status));
        if (pt.end_time) t.endedAt = Number(pt.end_time) || Date.now();
      });
    } else if (ev.subtype === "task_notification") {
      taskPatch(key, (t) => {
        if (ev.status) t.status = TASK_STATUS[ev.status] || String(ev.status);
        if (ev.summary) t.summary = clip(ev.summary, CAP.taskText);
        if (ev.output_file) t.outputFile = clip(ev.output_file, 1000);
        const u = ev.usage || {};
        if (u.total_tokens) t.tokens = Number(u.total_tokens) || t.tokens || 0;
        if (u.tool_uses != null) t.toolUses = Number(u.tool_uses) || t.toolUses || 0;
        if (u.duration_ms) t.durationMs = Number(u.duration_ms) || t.durationMs || 0;
        if (!t.endedAt && t.status !== "running") t.endedAt = Date.now();
      });
    }
  }

  /** A background command's output an adapter hands over (Codex's terminals):
   *  appended to `<task folder>/output/<id>.output`, the file its task tails. */
  const outputs = new Map(); // task id -> bytes written
  function onTaskOutput(ev) {
    const id = String(ev.task_id || "");
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(id) || !ev.text) return;
    const file = path.join(tasks.paths(runId).dir, "output", `${id}.output`);
    const n = outputs.get(id);
    if (n === undefined) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      taskPatch({ id }, (t) => (t.outputFile = file));
    }
    if ((n || 0) > 8 * 1024 * 1024) return;
    fs.appendFileSync(file, ev.text);
    outputs.set(id, (n || 0) + Buffer.byteLength(ev.text));
  }

  /** A subagent's own turn: its text and tool calls, onto its task. */
  function onSubagentEvent(ev) {
    const key = { toolUseId: ev.parent_tool_use_id };
    const content = (ev.message && Array.isArray(ev.message.content) && ev.message.content) || [];
    if (ev.type === "assistant") {
      taskPatch(key, (t) => {
        for (const b of content) {
          if (t.steps.length >= CAP.taskSteps) {
            t.stepsTruncated = true;
            break;
          }
          if (b.type === "text" && b.text) t.steps.push({ kind: "text", text: clip(b.text, CAP.taskText) });
          else if (b.type === "tool_use") t.steps.push({ kind: "tool", name: b.name, detail: describeTool(b), id: b.id || "", raw: JSON.stringify(b.input || {}).slice(0, 2000) });
        }
      }, { create: true });
    } else if (ev.type === "user") {
      taskPatch(key, (t) => {
        for (const b of content) {
          if (b.type !== "tool_result") continue;
          const step = t.steps.find((x) => x.id === b.tool_use_id);
          if (!step) continue;
          const body = resultText(b.content);
          step.result = body.trim().slice(0, CAP.toolResult);
          step.ok = !b.is_error;
          step.resultLines = body.trim() ? body.trim().split("\n").length : 0;
        }
      }, { create: true });
    }
  }

  // Decoded as a stream: a multi-byte character split across two chunks would
  // otherwise land in the transcript as two replacement characters.
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    const j = running.get(runId);
    if (j) j.lastEventAt = Date.now();
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        handle(JSON.parse(line));
      } catch {
        // A stray non-JSON line is not worth killing the stream over.
      }
    }
  });

  child.stderr.on("data", (c) => {
    stderr = (stderr + c).slice(-4000);
  });

  /* -- the partial-message events: one content block, as it is written ----- */

  function handleStreamEvent(e) {
    sawPartial = true;

    if (e.type === "message_start") {
      openBlock.clear();
      call = [];
      prompt = {};
      notePrompt((e.message && e.message.usage) || {});
      return;
    }

    if (e.type === "content_block_start") {
      const cb = e.content_block || {};
      let step = null;
      if (cb.type === "thinking") step = { kind: "thinking", text: "", tokens: 0, streaming: true };
      else if (cb.type === "text") step = { kind: "text", text: "", streaming: true };
      else if (cb.type === "tool_use") {
        step = { kind: "tool", name: cb.name || "tool", detail: "", id: cb.id || "" };
        const j = running.get(runId);
        if (j) Object.assign(j, { openTool: cb.name || "tool", openInput: "" });
        if (j && j.calls && cb.id) opened(j, cb.id);
      }
      if (!step) return;
      const i = addStep(step);
      if (i >= 0) {
        openBlock.set(e.index, i);
        call.push(i);
        if (step.id) toolStep.set(step.id, i);
      }
      return;
    }

    if (e.type === "content_block_delta") {
      const i = openBlock.get(e.index);
      const step = stepAt(i === undefined ? -1 : i);
      if (!step) return;
      const d = e.delta || {};
      // A tool call's arguments stream as JSON fragments. They are not worth
      // showing half-built — the finished `assistant` event carries the parsed
      // input a line later — but their size is what weights the call's tokens.
      if (d.type === "input_json_delta") {
        patch(() => {
          step.raw = ((step.raw || "") + (d.partial_json || "")).slice(0, TODO_TOOLS.has(step.name) ? 40000 : 4000);
        });
        return;
      }
      const text = d.type === "thinking_delta" ? d.thinking : d.type === "text_delta" ? d.text : "";
      if (!text) return; // signature_delta and friends
      const cap = step.kind === "thinking" ? CAP.thinking : CAP.text;
      patch(() => {
        if ((step.text || "").length < cap) step.text = (step.text || "") + text;
      });
      push({ blockDelta: { i, text } });
      return;
    }

    if (e.type === "content_block_stop") {
      const i = openBlock.get(e.index);
      openBlock.delete(e.index);
      if (i === undefined) return;
      patch(() => {
        const step = stepAt(i);
        if (step) step.streaming = false;
      });
      push({ blockEnd: { i } });
      return;
    }

    if (e.type === "message_delta" && e.usage) {
      // The one authoritative statement of what this call cost. Fold it into
      // the running totals and spread it over the blocks it produced.
      const u = e.usage;
      const out = Number(u.output_tokens) || 0;
      const think = Number((u.output_tokens_details || {}).thinking_tokens) || 0;
      usage.input += Number(u.input_tokens) || 0;
      usage.cacheRead += Number(u.cache_read_input_tokens) || 0;
      usage.cacheWrite += Number(u.cache_creation_input_tokens) || 0;
      usage.output += out;
      usage.thinking += think;
      notePrompt(u);

      const mine = call.map(stepAt).map((s, n) => ({ s, i: call[n] })).filter((x) => x.s);
      const thinks = mine.filter((x) => x.s.kind === "thinking");
      const rest = mine.filter((x) => x.s.kind !== "thinking");
      const spread = (group, total) => {
        const shares = apportion(group.map((x) => blockSize(x.s)), total);
        group.forEach((x, n) => {
          patch(() => {
            x.s.tokens = shares[n];
            x.s.approx = true;
          });
          push({ blockTokens: { i: x.i, tokens: shares[n], approx: true } });
        });
      };
      spread(thinks, think);
      spread(rest, Math.max(0, out - think));
      call = [];
      // An adapter that knows the window says so with every call (Devin's
      // `size`), so the meter fills against it while the turn runs.
      const window = Number(e.context_window) || 0;
      patch((m) => {
        m.usage = { ...usage };
        if (window) m.contextWindow = window;
      });
      push({ usage: { ...usage }, ...(window ? { contextWindow: window } : {}) });
    }
  }

  /* -- the session asking you something ------------------------------------
   *
   * One `can_use_tool` control request, turned into something on screen with
   * buttons under it. The request carries the `tool_use_id`, so it is hung off
   * the step the tool call already opened rather than appended as a card of its
   * own — the question lands exactly where the thing it is about is, and the
   * answer is visible against it forever after.
   */
  function onAsk(ev) {
    const req = ev.request || {};
    const job = running.get(runId);
    if (!job) return; // the child is already gone; nothing to answer

    const input = req.input || {};
    const tool = String(req.tool_name || "tool");
    const detail = describeTool({ name: tool, input });
    // One per tool call, or per request when a call asks more than once (Codex's subcommand approvals).
    const first = `${msgId}-${req.tool_use_id || ev.request_id}`;
    const askId = job.asks.has(first) ? `${first}-${ev.request_id}` : first;

    // The step this belongs to, or a fresh one: the partial stream normally
    // opens the tool block a beat before the request arrives, but a session
    // that never streamed partials (or a tool that skipped the block) must not
    // lose the question.
    let i = req.tool_use_id ? toolStep.get(req.tool_use_id) : undefined;
    if (i === undefined) {
      i = addStep({ kind: "tool", name: tool, detail, id: req.tool_use_id || "" });
      if (i >= 0 && req.tool_use_id) toolStep.set(req.tool_use_id, i);
    }
    // Past the step cap (CAP.steps) it has no transcript row, but it still waits on an answer: the Inbox has it.

    // AskUserQuestion and ExitPlanMode are the two the UI renders as
    // something other than allow/deny, so their payloads are lifted out of
    // the whole input (server/asks.js) rather than left for the app to go
    // looking for in the clipped raw.
    const lifted = asks.lift(tool, input);
    // A message it would send: the card shows it whole and lets you edit it (settle).
    const message = NOT_PERMISSION.has(tool) ? null : asks.message(tool, input);
    const again = !!message && resent(runId, tool, input);
    const ask = {
      id: askId,
      requestId: ev.request_id,
      tool,
      display: String(req.display_name || tool),
      detail,
      description: String(req.description || ""),
      questions: lifted && lifted.questions ? lifted.questions : null,
      plan: lifted && lifted.plan ? lifted.plan : "",
      ...(lifted && lifted.title ? { title: lifted.title } : {}),
      ...(lifted && lifted.clipped ? { clipped: true } : {}),
      ...(message ? { message } : {}),
      ...(again ? { edited: message.text } : {}),
      raw: JSON.stringify(input).slice(0, 4000),
      suggestions: Array.isArray(req.permission_suggestions) ? req.permission_suggestions : [],
      blockedPath: String(req.blocked_path || ""),
      reason: String(req.decision_reason || ""),
      requiresUser: !!req.requires_user_interaction,
      state: "pending",
      askedAt: Math.floor(Date.now() / 1000),
    };

    job.asks.set(askId, { requestId: ev.request_id, input, stepIndex: i, tool, ask });

    if (i >= 0) {
      patch(() => {
        const step = stepAt(i);
        if (step) step.ask = ask;
      });
      push({ blockAsk: { i, ask } });
    }

    if (again) {
      job.asks.get(askId).auto = true;
      setImmediate(() => {
        try {
          answerAsk(runId, askId, { behavior: "allow" });
        } catch {}
      });
      return;
    }
    // Whom it goes to by name, once Slack says (the card shows the id until then).
    if (message && /slack/i.test(tool)) {
      (env.demo ? require("./demo").slack : require("./slack"))
        .recipient(message.to)
        .then((name) => {
          if (!name || !job.asks.has(askId)) return;
          message.name = name;
          if (i >= 0) {
            patch(() => {});
            push({ blockAsk: { i, ask } });
          }
          inboxChanged();
        })
        .catch(() => {});
    }

    // Bridge answers what it can itself (server/relay.js live()): a worker
    // relay covers leaves nothing waiting, and a turn on full access gets the
    // agent's own prompts answered. The policy sorts the call with the
    // session's context, so relay holds a Slack post for you and the Inbox's
    // Approve All never takes an outward write.
    const project = job.project ? projects.get(job.project) : null;
    const on = covered(runId, job.project);
    const bypass = modes.full(job.permissionMode);
    const verdict = NOT_PERMISSION.has(tool) ? null : policyVerdict(runId, job, tool, input, { project, on, bypass });
    job.asks.get(askId).routine = relay.routine({ tool, input, verdict, requiresUser: ask.requiresUser, reason: ask.reason });
    const auto = relay.live(on, { tool, input, verdict, bypass, requiresUser: ask.requiresUser, reason: ask.reason, detail }, { user: env.slackUserName });
    if (auto) {
      // Answered within the tick: nothing for a reload to find, nobody to tell
      // (an accept-edits worker under relay raises one per shell command).
      job.asks.get(askId).auto = true;
      setImmediate(() => {
        try {
          answerAsk(runId, askId, auto);
          // What relay decided for you goes in Activity (harness.log).
          if (on && auto.log) events.emit("auto", { runId, text: auto.log, tool });
        } catch {}
      });
      return;
    }

    // Written through to disk immediately, not on the debounce: this is the
    // one piece of run state a reload has to find, because the app cannot
    // rebuild a question it never saw and the session will wait forever.
    commit((m, run) => {
      run.pendingAsk = { id: askId, msgId, tool, summary: askSummary(ask), askedAt: ask.askedAt, ...(ask.questions ? { questions: ask.questions.length } : {}), ...(asks.isPlan(tool) ? { plan: true } : {}) };
    });

    // Everything the app needs to raise a notification without going back
    // to the server for it: who is waiting, where, and what for. The app turns
    // this into a desktop notification that deep-links to this exact chat.
    const run = store.loadRun(runId);
    bus.broadcast("ask", {
      runId,
      msgId,
      i,
      ask,
      who: (run && run.who) || "",
      channel: (run && run.channel) || "",
      summary: askSummary(ask),
    });
    bus.broadcast("jobs", { running: runningIds(), awaiting: awaitingIds() });
    bus.runsChanged();
    if (!NOT_PERMISSION.has(tool)) inboxChanged();
  }

  /** Resolve one ask. Called from answerAsk() in server/jobs.js, which owns the lookup. */
  function settle(askId, entry, decision) {
    const { behavior, answers, always, text } = decision;
    const sends = entry.ask && entry.ask.message;
    // Your edit of a message it would send goes out as the call's own input;
    // an agent whose approval can't carry one is refused with your text to send again (resends).
    const edited = behavior === "allow" && sends && typeof text === "string" && text.trim() && lf(text) !== lf(entry.input[sends.field]) ? text : "";
    const again = !!edited && !!(owner && owner.answer);
    if (again) resends.set(runId, { tool: entry.tool, input: canon({ ...entry.input, [sends.field]: edited }), at: Date.now() });
    const message = again ? `${env.slackUserName} edited this message before it went out. Send it again with exactly this text, to the same ${sends.thread ? "thread" : "recipient"}, changing nothing else:\n\n${edited}` : decision.message;
    const allow = behavior === "allow" && !again;
    const suggestions = (entry.ask && entry.ask.suggestions) || [];
    const response = allow
      ? { behavior: "allow", updatedInput: answers ? { ...entry.input, answers } : edited ? { ...entry.input, [sends.field]: edited } : entry.input }
      : { behavior: "deny", message: message || `Denied by ${env.slackUserName} from the dashboard.` };
    // "Always allow": the rules the agent itself proposed for this call, applied as it would in a terminal.
    if (allow && always && suggestions.length) response.updatedPermissions = suggestions;
    // A plan approved in a plan-mode chat (by you, or by Bridge with relay on)
    // builds in the chat's working mode, this turn and the next: Claude Code
    // would otherwise drop to its own "default" and ask for every edit.
    const mode = allow && entry.tool === "ExitPlanMode" && owner && owner.permissionMode === "plan" ? workingMode(runId, owner.project, owner.agent || "claude") : "";
    if (mode) response.updatedPermissions = [...(response.updatedPermissions || []), { type: "setMode", mode: mode === "manual" ? "default" : mode, destination: "session" }];

    // Codex and Devin take it in their own protocol (agents.js answer), with
    // the mode an approved plan builds in.
    if (owner && owner.answer) {
      // Their protocols take a refusal without its words: what you wrote goes to the agent as the next message, ahead of the
      // queue, queued first, since the answer can end the turn at once (a plan sent back) and its end looks at the queue.
      if (!allow && message) {
        pending.set(runId, [{ id: crypto.randomUUID().slice(0, 8), text: String(message), label: "follow-up", role: "user", at: Date.now() }, ...(pending.get(runId) || [])]);
        queueChanged(runId);
      }
      owner.answer(entry.requestId, response, mode);
    } else writeLine(child, { type: "control_response", response: { subtype: "success", request_id: entry.requestId, response } });

    const i = entry.stepIndex;
    const state = allow ? "allowed" : "denied";
    const answer = answers ? Object.values(answers).join("; ") : again ? "" : message || "";
    // Codex can ask twice about one call: the step's card is the latest request's, and only its answer settles it.
    const shown = !!(stepAt(i) && stepAt(i).ask && stepAt(i).ask.id === askId);
    patch(() => {
      const step = stepAt(i);
      if (shown && step && step.ask) {
        step.ask.state = state;
        step.ask.answer = answer;
        step.ask.decidedAt = Math.floor(Date.now() / 1000);
        if (edited) step.ask.edited = edited;
        // Only relay answers a question or plan for you (relay.live): its record says so.
        if (entry.auto && NOT_PERMISSION.has(entry.tool)) step.ask.by = "relay";
      }
    });
    if (!entry.auto || mode) {
      commit((m, run) => {
        if (run.pendingAsk && run.pendingAsk.id === askId) delete run.pendingAsk;
        // The next turn builds in its agent's working mode: the chat may have
        // been handed to another agent while this turn planned.
        if (mode) run.opts = { ...run.opts, permissionMode: workingMode(runId, owner.project, store.jobOpts(store.readConfig(), run).agent) };
      });
    }
    if (mode) {
      owner.permissionMode = mode;
      bus.broadcast("run-updated", { runId });
    }
    if (shown) push({ blockAskState: { i, state, answer } });
    bus.broadcast("jobs", { running: runningIds(), awaiting: awaitingIds() });
    if (entry.auto) return;
    bus.runsChanged();
    if (!NOT_PERMISSION.has(entry.tool)) inboxChanged();
  }

  // Hung off the job record so answerAsk() — which is called from an HTTP route
  // with only a runId — can reach this closure's `patch`/`push`/`child`.
  const owner = running.get(runId);
  if (owner) owner.settle = settle;
  // The tool calls this turn has open (a result closes one), and the last one
  // it made: whether its silence is a tool still running (server/stuck.js).
  if (owner) {
    owner.replyRunning = () => live?.state === "running";
    owner.calls = new Set();
    owner.lastTool = () => {
      const steps = (live && live.steps) || [];
      for (let i = steps.length - 1; i >= 0; i--) if (steps[i].kind === "tool") return { name: steps[i].name, detail: steps[i].detail || "", raw: steps[i].raw || "" };
      return null;
    };
  }

  /* -- steering -------------------------------------------------------------
   * A message written to the live stdin mid-turn is read at the session's
   * next step. It's a `steer` step in this reply, where it was sent, until
   * the session echoes it back (--replay-user-messages): then it's `read`.
   * One the session only reads after its `result` runs as a further turn in
   * the same process, so the turn is held open until every steer is read. */
  const steerAt = (s, state) => {
    const step = { kind: "steer", text: s.text, state, ...(s.by ? { by: s.by } : {}) };
    patch(() => {
      const st = stepAt(s.i);
      if (st) st.state = state;
    });
    push({ blockStart: { i: s.i, step } });
  };
  if (owner && owner.live) {
    // `items`: the records it carries (gathered steers, steerItem), given back as they were if it's never read.
    owner.steer = (text, items = null) => {
      // The orchestrator's when every record it carries is: mixed ones say who sent each in the text (jobs.together).
      const by = items && items.length && items.every((m) => m.by) ? items[0].by : "";
      const i = addStep({ kind: "steer", text, state: "sent", ...(by ? { by } : {}) });
      const said = fromOrchestrator(text, by);
      owner.steers.push({ text, said, i, read: false, seq: ++steerSeq, items, by });
      // Behind the turn's own prompt, which waits for its checkpoint.
      (owner.gate || Promise.resolve()).then(() => (owner.sendSteer ? owner.sendSteer(said) : writeLine(child, { type: "user", message: { role: "user", content: said } })));
    };
  }
  /* Back to the queue, ahead of what's there (among other returns in the order
   * sent): a steer the session refused, or queued records it never read. They
   * keep their ids and sender, so Edit and an orchestrator's correction still
   * find them. */
  const giveBack = (s) => {
    const back = s.items ? s.items.map((m) => ({ ...m, refused: s.seq })) : [{ id: crypto.randomUUID().slice(0, 8), text: s.text, label: "follow-up", role: "user", at: Date.now(), refused: s.seq }];
    const q = pending.get(runId) || [];
    const at = q.findIndex((x) => !x.refused || x.refused > s.seq);
    q.splice(at < 0 ? q.length : at, 0, ...back);
    pending.set(runId, q);
    queueChanged(runId);
  };
  const onEcho = (text) => {
    const s = owner && (owner.steers || []).find((x) => !x.read && x.said === text);
    if (!s) return;
    s.read = true;
    clearTimeout(owner.linger);
    if (s.i >= 0) steerAt(s, "read");
  };
  // Results of a turn held open for a steer, summed into the final one.
  const carry = { text: "", durationMs: 0, turns: 0 };

  /* -- one process, many turns ----------------------------------------------
   * Claude outlives its `result` while a background command, subagent or
   * Monitor runs (`background_tasks_changed` lists them on every change), and
   * starts a turn of its own when one ends: one that ends mid-turn is read in
   * that turn (its notice echoed back) or, too late for it, in a turn right
   * after the result. A /loop's scheduled prompts (CronCreate, ScheduleWakeup)
   * fire turns too, but die with the process, which leaves once stdin ends.
   * Those turns' prompts (a permission, AskUserQuestion, ExitPlanMode: all
   * can_use_tool) travel on stdin, as a stop_task does: once it has ended
   * Claude fails a prompt at once ("Tool permission request failed:
   * AbortError: Stream closed") and a stop never arrives. So stdin is
   * kept open while any of them is pending; a turn's result ends it once none
   * is, or 15s after the last one ended with no turn begun (a stopped task
   * starts none). Meanwhile the process is `idle()`: a message goes into it as
   * a turn of its own (`deliver`), and a turn Claude starts by itself gets a
   * reply of its own (`rebind`). Codex's background terminals do the same
   * through its adapter, which reports them as background commands. */
  let background = new Set();
  const unread = new Set();
  const crons = new Map(); // a /loop's scheduled prompts: id -> { recurring, at }
  let wakeAt = 0; // a dynamic /loop's next wakeup
  let keptOpen = false;
  let inTurn = false;
  let begun = false; // the turn Bridge sent has shown something
  const GRACE = 120000; // a scheduled prompt's time, past which it has fired or never will
  const scheduled = () => {
    const now = Date.now();
    for (const [id, c] of crons) if (!c.recurring && c.at < now - GRACE) crons.delete(id);
    if (wakeAt && wakeAt < now - GRACE) wakeAt = 0;
    return crons.size > 0 || wakeAt > 0;
  };
  const awaitTurn = (ms = 15000) => {
    if (!owner) return;
    clearTimeout(owner.linger);
    owner.linger = setTimeout(() => {
      unread.clear();
      endInput();
    }, ms);
    owner.linger.unref();
  };
  const endInput = () => {
    const timed = scheduled();
    keptOpen = background.size > 0 || unread.size > 0 || timed;
    if (owner) owner.live = keptOpen && !!owner.steer;
    if (keptOpen) {
      if (background.size || [...crons.values()].some((c) => c.recurring)) return;
      if (unread.size) return awaitTurn();
      const next = Math.min(...[...crons.values()].map((c) => c.at), wakeAt || Infinity);
      return awaitTurn(Math.max(1000, next + GRACE - Date.now()));
    }
    try {
      child.stdin.end();
    } catch {
      /* already gone; `close` is on its way */
    }
  };
  /** Retire an idle process whose next adaptive turn picked other tuning.
   * Its background work and loops belong to that process and end with it. */
  const retireInput = () => {
    background.clear();
    unread.clear();
    crons.clear();
    wakeAt = 0;
    keptOpen = false;
    if (owner) {
      clearTimeout(owner.linger);
      owner.live = false;
    }
    try {
      child.stdin.end();
    } catch {}
  };
  const noteSchedule = (tool, r = {}, input = {}) => {
    if (tool === "CronCreate" && r.id) crons.set(String(r.id), { recurring: !!r.recurring, at: Number(r.nextFireAt) || Date.now() });
    else if (tool === "CronDelete") crons.delete(String(r.id || input.id || ""));
    else if (tool === "ScheduleWakeup") wakeAt = input.stop || r.stopped ? 0 : Number(r.scheduledFor) || 0;
  };

  /** Point the stream at another reply of this chat: the turn that starts now is its own. */
  const rebind = (id, cp = null) => {
    flush();
    if (live) earlier.set(msgId, live);
    msgId = id;
    const run = current();
    live = (run && run.messages.find((x) => x.id === id)) || null;
    forking = false;
    begun = false;
    sawPartial = false;
    openBlock.clear();
    toolStep.clear();
    call = [];
    prompt = {};
    Object.assign(usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, thinking: 0, context: 0 });
    Object.assign(carry, { text: "", durationMs: 0, turns: 0 });
    compacted = null;
    if (owner) {
      owner.msgId = id;
      owner.reportHashBefore = live?.reportBefore || "";
      owner.openTool = "";
      owner.openInput = "";
      owner.calls.clear();
      owner.steers = [];
    }
    if (cp)
      cp.then((c) => {
        if (!c) return;
        if (msgId === id) patch((m) => (m.checkpoint = c));
        else if (earlier.has(id)) earlier.get(id).checkpoint = c;
      });
  };
  const newReply = (run, label) => {
    const { agent, model, session, workdir, permissionMode, effort, fast } = live || {};
    const reportBefore = versions.snapshot(tasks.readReport(run.runId));
    return store.appendMessage(run, { role: "assistant", kind: "followup", label, reportBefore, text: "", steps: [], state: "running", agent, model, ...(session ? { session } : {}), workdir, permissionMode, effort, ...(fast ? { fast } : {}), cost: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, thinking: 0 } });
  };
  /** A turn Claude starts by itself (a background task ended, a scheduled prompt fired): a reply of its own. */
  const ownTurn = (label) => {
    flush();
    const run = current();
    if (!run || !live) return;
    const reply = newReply(run, label);
    save(run);
    bus.broadcast("message", { runId, message: reply });
    rebind(reply.id);
  };
  let woke = ""; // why Claude's next turn of its own starts
  if (owner) {
    owner.idle = () => keptOpen && !inTurn && !owner.stopped && !child.stdin.writableEnded;
    const turnOpts = (run, config, text) => {
      const cfg = config || store.readConfig();
      let opts = store.jobOpts(cfg, run);
      const choice = owner.role === "orchestrator" ? adaptive.choose(run, text, { permissionMode: opts.permissionMode, fallback: opts }) : null;
      if (choice) opts = { ...opts, ...adaptive.opts(choice) };
      return { opts: { ...opts, permissionMode: store.modeAfter(cfg, run, opts) }, choice };
    };
    /** Idle, and the chat still runs as this process started: another agent, mode, model, effort, speed or window needs a new one. */
    owner.canTake = (config, text = "") => {
      if (!owner.idle() || !owner.sendTurn || !live) return false;
      const run = current();
      const opts = run ? turnOpts(run, config, text).opts : {};
      return !!run && (opts.agent || "claude") === (owner.agent || "claude") && opts.permissionMode === owner.permissionMode && JSON.stringify(tuneOf(owner.agent || "claude", opts)) === owner.tuning;
    };
    /** Close only an idle adaptive process whose next turn selected different
     * tuning. A false canTake during an active turn merely means queue it. */
    owner.retireFor = (config, text = "") => {
      if (!owner.idle() || owner.canTake(config, text)) return false;
      retireInput();
      return true;
    };
    /** A message into this idle process, as a turn of its own: null when it can't take it. */
    owner.deliver = ({ text, role = "user", label = "follow-up", schedule = "", config, parts = null, by = "", from = "" }) => {
      if (!owner.canTake(config, text)) {
        // An adaptive turn picked another process: close this idle one now so
        // the queued message launches there, rather than waiting on its linger.
        owner.retireFor(config, text);
        return null;
      }
      // Taken now, not at its init: the next message queues behind it, a
      // restart waits for it, and no linger ends stdin before it's sent.
      inTurn = true;
      clearTimeout(owner.linger);
      flush();
      const run = current();
      const { opts, choice } = turnOpts(run, config, text);
      const userMsg = store.appendMessage(run, store.promptMessage({ role, text, parts, schedule, by, from }));
      if (choice) store.appendMessage(run, { role: "event", phase: "agent", text: adaptive.event(choice) });
      const reply = newReply(run, label);
      const rule = modeLine(run, opts);
      save(run);
      bus.broadcast("message", { runId, message: userMsg });
      bus.broadcast("message", { runId, message: reply });
      const cp = owner.role === "orchestrator" ? null : checkpointTurn(runId, reply.id, owner.workdir);
      rebind(reply.id, cp);
      owner.delivered = true;
      owner.fresh = false;
      if (schedule) owner.schedule = schedule;
      if (owner.role !== "orchestrator") tasks.writeMeta(runId, { status: "working", lastStartAt: Math.floor(Date.now() / 1000) });
      const ask = fromOrchestrator(text, by);
      const said = lead(lead(lead(ask, asksLine(role, ask)), rule), routingLine(owner.role, role));
      (cp || Promise.resolve()).then(() => owner.sendTurn(said));
      announceStart();
      return reply;
    };
  }

  let compacted = null;
  let resultAt = 0;
  function handle(ev) {
    if (ev.type === "control_request" && (ev.request || {}).subtype === "can_use_tool") {
      onAsk(ev);
      return;
    }
    // Claude's guess at your next prompt, after its result: kept on the reply (server/suggest.js).
    if (ev.type === "prompt_suggestion") {
      const text = suggest.tidy(ev.suggestion);
      if (!text || !live || live.state !== "done" || suggest.stale(current(), text)) return;
      patch((m) => (m.suggestion = { text, by: { agent: "claude", model: m.model || "", ms: resultAt ? Date.now() - resultAt : 0 } }));
      bus.broadcast("suggestion", { runId, msgId, text });
      return;
    }
    if (ev.type === "assistant" || ev.type === "stream_event" || ev.type === "user") begun = true;

    // A subagent's turn belongs to its task, not the parent's transcript.
    if (ev.parent_tool_use_id && (ev.type === "assistant" || ev.type === "user" || ev.type === "stream_event")) {
      if (ev.type !== "stream_event") onSubagentEvent(ev);
      return;
    }

    if (ev.type === "stream_event" && ev.event) {
      handleStreamEvent(ev.event);
      return;
    }

    if (ev.type === "system" && /^task_(started|progress|updated|notification)$/.test(ev.subtype || "")) {
      onTaskEvent(ev);
      return;
    }
    if (ev.type === "system" && ev.subtype === "task_output") {
      try {
        onTaskOutput(ev);
      } catch {}
      return;
    }

    // A steer Codex refused, its turn over first: not read, so it goes in as the next turn.
    if (ev.type === "system" && ev.subtype === "steer_refused") {
      const s = owner && (owner.steers || []).find((x) => !x.read && x.said === ev.text);
      if (!s) return;
      s.read = true;
      if (s.i >= 0) steerAt(s, "unread");
      giveBack(s);
      return;
    }
    // The agent changed its own mode mid-turn (Cursor's switchMode, Devin's current_mode_update).
    if (ev.type === "system" && ev.subtype === "mode_changed") {
      addStep(modeStep((owner && owner.agent) || "claude", (owner && owner.permissionMode) || "", ev));
      return;
    }
    if (ev.type === "system" && ev.subtype === "background_tasks_changed") {
      const now = new Set((Array.isArray(ev.tasks) ? ev.tasks : []).map((t) => t.task_id));
      // One that ends is unread until a turn reads it: this one, or one Claude
      // starts after. Codex starts none: its terminals are polled by its turns.
      for (const id of background)
        if (!now.has(id)) {
          if (!(owner && owner.agent)) unread.add(id);
          if (!inTurn) woke = "background";
        }
      background = now;
      if (!background.size && keptOpen && !inTurn) endInput();
      return;
    }
    // A scheduled prompt fired: a one-shot or a wakeup is used up.
    if (ev.type === "command_lifecycle" && ev.state === "started" && ev.wakeup_source) {
      const soon = Date.now() + 5000;
      for (const [id, c] of crons) if (!c.recurring && c.at <= soon) crons.delete(id);
      if (wakeAt && wakeAt <= soon) wakeAt = 0;
      woke = "scheduled";
      return;
    }
    if (ev.type === "system" && ev.subtype === "init") {
      inTurn = true;
      unread.clear();
      if (owner) {
        if (keptOpen) clearTimeout(owner.linger);
        if (keptOpen && !owner.delivered) ownTurn(woke || "background");
        owner.delivered = false;
        woke = "";
      }
    }
    // Codex's turn that this reply ran: where a later retry or fork cuts its thread.
    if (ev.type === "system" && ev.subtype === "turn_point") {
      if (ev.turn_id) patch((m) => (m.turnId = String(ev.turn_id)));
      return;
    }
    if (ev.type === "system" && ev.subtype === "init" && ev.bridgeAgent && ev.session_id) {
      if (owner) owner.session = ev.session_id;
      commit((m, run) => {
        run.agentSessions = { ...(run.agentSessions || {}), [ev.bridgeAgent]: ev.session_id };
        // A forked thread exists once Codex made it: later turns resume it.
        if (run.resumeAt && run.resumeAt.agent === ev.bridgeAgent) delete run.resumeAt;
        // The session this reply ran in, as Claude's are stamped: the meter reads no reading across sessions.
        m.session = ev.session_id;
      });
      return;
    }
    if (ev.type === "system" && ev.subtype === "compact_boundary") {
      const cm = ev.compact_metadata || {};
      compacted = { pre: Number(cm.pre_tokens) || 0, post: Number(cm.post_tokens) || 0 };
      patch((m) => {
        m.compact = compacted;
      });
      return;
    }
    // The CLI's own live estimate of the thinking block in flight. It is the
    // only per-block token number anybody actually publishes, so it beats the
    // apportioned guess — and it ticks *while* the model thinks, which is what
    // makes the counter move instead of jumping at the end.
    if (ev.type === "system" && ev.subtype === "thinking_tokens") {
      const i = [...openBlock.values()].find((n) => (stepAt(n) || {}).kind === "thinking");
      if (i === undefined) return;
      const tokens = Number(ev.estimated_tokens) || 0;
      patch(() => {
        const step = stepAt(i);
        if (step) {
          step.tokens = tokens;
          step.approx = true;
        }
      });
      push({ blockTokens: { i, tokens, approx: true } });
      return;
    }

    if (ev.type === "assistant" && ev.message && Array.isArray(ev.message.content)) {
      // Claude Code's API error, as a message of its own: the turn's result
      // says it, and the turn did nothing (a retry sends its prompt again).
      if (ev.is_api_error_message) return;
      // Where a later retry or fork can cut the session (--resume-session-at).
      if (ev.uuid) patch((m) => (m.uuid = ev.uuid));
      // A forked session exists once it has answered: later turns resume it.
      if (forking) {
        forking = false;
        commit((m, run) => delete run.resumeAt);
      }
      for (const block of ev.message.content) {
        if (block.type === "tool_use") {
          // Arguments arrive parsed here even when they streamed as fragments,
          // so this is where a tool call gets its one-line description — for a
          // block already opened by the partial stream, or as the whole step
          // when the partial stream never happened.
          const known = block.id ? toolStep.get(block.id) : undefined;
          const detail = describeTool(block);
          const raw = rawInput(block.name, block.input);
          // The open call's input, kept apart from the transcript (a capped one keeps no new steps): server/stuck.js.
          const jo = running.get(runId);
          if (jo) jo.openInput = raw;
          // Its to-do list is the chat's task list, whichever agent wrote it (server/plan.js).
          if (TODO_TOOLS.has(block.name) && kind !== "compact") {
            try {
              plan.fold(runId, block.input);
            } catch {}
          }
          // Cursor's questions and plan, from the whole input: they wait for
          // you once the turn has ended (`defer`), never live.
          const lifted = asks.LATER.has(block.name) ? asks.lift(block.name, block.input) : null;
          const later = lifted && { id: `${msgId}-${block.id || "call"}`, tool: block.name, ...lifted, state: "asked", askedAt: Math.floor(Date.now() / 1000) };
          if (known !== undefined) {
            let ask = null;
            patch(() => {
              const step = stepAt(known);
              if (step) {
                step.detail = detail;
                step.raw = raw;
                if (later && (!step.ask || step.ask.state === "asked")) ask = step.ask = later;
              }
            });
            push({ blockDetail: { i: known, detail, raw, ...(ask ? { ask } : {}) } });
          } else {
            const i = addStep({ kind: "tool", name: block.name, detail, id: block.id || "", raw, ...(later ? { ask: later } : {}) });
            if (i >= 0 && block.id) toolStep.set(block.id, i);
            const j = running.get(runId);
            if (j) j.openTool = block.name || "tool";
            if (j && j.calls && block.id) opened(j, block.id);
          }
          continue;
        }
        // Text and thinking already streamed in as deltas; replaying the
        // finished block here would print everything twice.
        if (sawPartial) continue;
        if (block.type === "text" && block.text) {
          patch((m) => {
            m.text = (m.text || "") + block.text;
          });
          addStep({ kind: "text", text: String(block.text).slice(0, CAP.text) });
        } else if (block.type === "thinking" && block.thinking) {
          addStep({ kind: "thinking", text: String(block.thinking).slice(0, CAP.thinking) });
        }
      }
      return;
    }

    // A user message echoed back: the opening prompt, a steer now read, or a
    // background task's notice read mid-turn.
    if (ev.type === "user" && ev.message && typeof ev.message.content === "string") {
      const notice = /^<task-notification>\s*<task-id>([^<]+)<\/task-id>/.exec(ev.message.content);
      if (notice) unread.delete(notice[1]);
      onEcho(ev.message.content);
      return;
    }

    // What a tool actually returned. The call on its own tells you a run ran
    // `git push`; only the result tells you it was rejected.
    if (ev.type === "user" && ev.message && Array.isArray(ev.message.content)) {
      const j = running.get(runId);
      if (j) Object.assign(j, { openTool: "", openInput: "" });
      for (const block of ev.message.content) {
        if (block.type !== "tool_result") continue;
        if (j && j.calls) j.calls.delete(block.tool_use_id);
        const i = toolStep.get(block.tool_use_id);
        if (i === undefined) continue;
        const body = resultText(block.content);
        const result = body.trim().slice(0, CAP.toolResult);
        const ok = !block.is_error;
        if (ok && /^(CronCreate|CronDelete|ScheduleWakeup)$/.test((stepAt(i) || {}).name || "")) {
          let input = {};
          try {
            input = JSON.parse((stepAt(i) || {}).raw || "{}");
          } catch {}
          noteSchedule(stepAt(i).name, ev.tool_use_result || {}, input);
        }
        // A background command says where its output goes; its task can tail it
        // live. Only from Bash's own answer, and only Claude's `<id>.output` file.
        const bg = (stepAt(i) || {}).name === "Bash" && /^Command running in background with ID: ([A-Za-z0-9_-]+)\.\s[\s\S]*?written to: (\S+)/.exec(body.trim());
        if (bg && path.basename(bg[2].replace(/[.,]$/, "")) === `${bg[1]}.output`) taskPatch({ id: bg[1], toolUseId: block.tool_use_id }, (t) => {
          t.type = "bash";
          t.background = true;
          t.outputFile = t.outputFile || bg[2].replace(/[.,]$/, "");
        }, { create: true });
        patch(() => {
          const step = stepAt(i);
          if (step) {
            step.result = result;
            step.ok = ok;
            step.resultLines = body.trim() ? body.trim().split("\n").length : 0;
          }
        });
        push({ blockResult: { i, result, ok, resultLines: result ? body.trim().split("\n").length : 0 } });
      }
      return;
    }

    if (ev.type === "result") {
      resultAt = Date.now();
      inTurn = false;
      if (owner) owner.calls.clear();
      // Claude, resumed, settles what the last process left unfinished (a
      // stopped background task) in a result of its own before it reads this
      // turn's prompt: no turn ended, and ending stdin here would fail the
      // turn's prompts with "Stream closed".
      if (owner && !owner.agent && !begun && kind !== "compact" && Number(ev.num_turns) === 0 && !ev.is_error && (!ev.subtype || ev.subtype === "success")) return;
      // A steer the session hasn't read yet runs next, in this process: the
      // turn goes on. If it never comes back (a CLI that doesn't echo), the
      // turn ends as usual after a while.
      const jr0 = running.get(runId);
      if (jr0 && jr0 === owner && (owner.steers || []).some((x) => !x.read) && !(ev.subtype && ev.subtype !== "success")) {
        if (ev.result) carry.text = `${carry.text}${carry.text ? "\n\n" : ""}${String(ev.result)}`;
        carry.durationMs += Number(ev.duration_ms) || 0;
        carry.turns += Number(ev.num_turns) || 0;
        // Its turn is this reply's, not one Claude started by itself.
        owner.delivered = true;
        clearTimeout(owner.linger);
        owner.linger = setTimeout(() => {
          owner.live = false;
          endInput();
        }, 15000);
        owner.linger.unref();
        return;
      }
      // The turn is over, but the child is not: with a live stdin it waits for
      // another message forever. Closing stdin (not at spawn: it is how a
      // permission prompt is answered) lets it exit ~1s later, which fires
      // `close` and finish() below; kept open while its background work goes
      // on, and after an interrupt for the message that goes in next.
      const interrupted = !!(owner && owner.interrupting);
      if (owner) {
        owner.interrupting = false;
        clearTimeout(owner.interruptTimer);
        owner.live = false;
        clearTimeout(owner.linger);
      }
      if (interrupted && pendingCount(runId)) {
        keptOpen = true;
        owner.live = !!owner.steer;
      } else endInput();
      // Claude Code ends an API error (offline, signed out, refused) as a
      // "success" with `is_error`, its words in `result`.
      const failed = ((ev.subtype && ev.subtype !== "success") || ev.is_error === true) && !interrupted;
      const jr = running.get(runId);
      // `error`: why it failed, when `text` holds what the agent said before; `retryable`: the agent's own say.
      if (jr) jr.result = { failed: !!failed, text: String(ev.result || "").slice(-2000), error: String(ev.error || "").slice(0, 2000), subtype: ev.subtype || "", ...(typeof ev.retryable === "boolean" ? { retryable: ev.retryable } : {}) };
      // The result event's usage is the whole run's, counted by the CLI rather
      // than summed by us — so it wins over the running total wherever it
      // exists, and the running total covers the case where it doesn't.
      const u = ev.usage || {};
      const final = {
        input: Number(u.input_tokens) || usage.input,
        output: Number(u.output_tokens) || usage.output,
        cacheRead: Number(u.cache_read_input_tokens) || usage.cacheRead,
        cacheWrite: Number(u.cache_creation_input_tokens) || usage.cacheWrite,
        thinking: usage.thinking,
        // The last call's prompt, from the stream; an adapter without one per
        // call names it on the result (Codex's session log, a one-call Cursor turn).
        context: usage.context || Number(ev.context) || 0,
      };
      // Every model the run touched reports its own window; the largest is the
      // one worth measuring "how full is the context" against.
      const windows = Object.values(ev.modelUsage || {}).map((m) => Number(m.contextWindow) || 0);
      // A chat on Claude's standard window compacts before it: that's how far it can fill.
      const contextWindow = Math.min(windows.length ? Math.max(...windows) : 0, (jr && jr.compact) || Infinity) || (jr && jr.compact) || 0;

      findArtifacts();
      commit((m, run) => {
        // `result` is the final text. Prefer it over the accumulated stream:
        // it is the model's actual answer, not every intermediate thought.
        if (ev.result && String(ev.result).trim()) m.text = carry.text ? `${carry.text}\n\n${ev.result}` : String(ev.result);
        // A compaction's footprint is what's left, not the summarising call.
        if (kind === "compact") {
          if (compacted) {
            // Codex and Devin don't say what's left, and a resumed session not what it held: the turn before does.
            const before = run.messages.filter((x) => x.role === "assistant" && x.id !== m.id && x.usage && x.usage.context).pop();
            if (!compacted.pre && before) compacted.pre = before.usage.context;
            m.compact = compacted;
            const k = (n) => `${Math.round(n / 1000)}k`;
            m.text = compacted.post ? `Compacted the conversation: ${k(compacted.pre)} → ${k(compacted.post)} tokens of context` : `Compacted the conversation${compacted.pre ? ` from ${k(compacted.pre)} tokens of context` : ""}`;
          } else if (!failed && !String(m.text || "").trim()) m.text = "Nothing to compact yet.";
        }
        m.state = interrupted ? "stopped" : failed ? "error" : "done";
        m.cost = Number(ev.total_cost_usd) || 0;
        if (ev.acu) m.acu = Number(ev.acu) || 0;
        m.durationMs = (Number(ev.duration_ms) || 0) + carry.durationMs;
        m.turns = (Number(ev.num_turns) || 0) + carry.turns;
        m.usage = kind === "compact" && compacted ? { input: compacted.post, output: 0, cacheRead: 0, cacheWrite: 0, thinking: 0, context: compacted.post } : final;
        if (contextWindow) m.contextWindow = contextWindow;
        if (failed) m.error = ev.error ? clip(String(ev.error), 600) : failure(ev.subtype);
        // A session this turn opened that failed before a word came back holds
        // nothing (perhaps not even the prompt): the next turn opens a fresh
        // one, with the instructions only a new session gets.
        if (failed && jr && jr.fresh && jr.agent && !(m.steps || []).length) run.agentSessions = { ...(run.agentSessions || {}), [jr.agent]: "" };
        // A session its agent no longer has: the next turn opens a new one from a briefing.
        if (failed && ev.lost && jr && jr.agent) lostSession(run, jr.agent);
        if (kind === "task") run.action = failed ? "error" : "acted";
      });
      push({
        done: true,
        state: interrupted ? "stopped" : failed ? "error" : "done",
        cost: Number(ev.total_cost_usd) || 0,
        // The final answer replaces the streamed text, so hand it over rather
        // than leaving the app showing the last thing that happened to
        // stream past before the model summed up.
        text: live ? live.text || "" : "",
        usage: final,
        contextWindow,
        durationMs: (Number(ev.duration_ms) || 0) + carry.durationMs,
        turns: (Number(ev.num_turns) || 0) + carry.turns,
      });
      bus.broadcast("run-updated", { runId });
      // A queued message goes into this process now, not after its background work.
      if (keptOpen && pendingCount(runId)) setImmediate(() => drain(runId));
      // Kept open with nothing queued, its turns are over: what relay held for an orchestrator can't wait for the process to exit.
      else if (keptOpen && owner && owner.role === "orchestrator") {
        const was = owner;
        const turn = owner.msgId;
        // Still this process and this reply, nothing queued: a turn that started meanwhile (rebind) keeps what relay holds for it.
        setImmediate(() => running.get(runId) === was && was.msgId === turn && !pendingCount(runId) && events.emit("idle", { runId, role: was.role }));
      }
    }
  }

  const finish = (why) => {
    const job = running.get(runId);
    if (!job || job !== owner) return;
    running.delete(runId);
    clearTimeout(job.linger);
    // Steers gathered for this turn and not yet sent: first in its queue, for the next.
    flushSteers(runId, { queue: true, drainAfter: false });
    // A steer the session never got to: say so rather than leave it "sent";
    // queued records it carried go back to the queue for the next turn.
    for (const s of job.steers || []) {
      if (s.read) continue;
      if (s.i >= 0) steerAt(s, "unread");
      if (s.items) giveBack(s);
    }
    if ([...(job.asks || new Map()).values()].some((e) => !NOT_PERMISSION.has(e.tool))) inboxChanged();
    // Told after the run file is settled (below), via setImmediate, so the
    // watcher reads the final state.
    setImmediate(() =>
      events.emit("end", {
        runId,
        msgId: job.msgId,
        kind,
        role: job.role,
        why,
        result: job.result || null,
        stderr: stderr.slice(-2000),
        startedAt: job.startedAt,
        restarting: !!job.restarting,
        agent: job.agent || "claude",
        spoke: !!job.spoke,
        reportHashBefore: job.reportHashBefore,
        // The mode the turn ended in: plan, unless its plan was approved mid-turn.
        mode: job.permissionMode || "",
      })
    );
    // Another agent's finished turn, on screen: the small model's suggestion.
    setImmediate(() => suggest.ask(runId));

    // Any question still on screen is now being asked by nobody. Mark it so
    // rather than leaving buttons that post into a dead process — and say why
    // in the transcript, because an unanswered ask is usually the reason the
    // run ended where it did.
    for (const [, entry] of job.asks || []) {
      patch(() => {
        const step = stepAt(entry.stepIndex);
        if (step && step.ask && step.ask.state === "pending") {
          step.ask.state = "cancelled";
          step.ask.answer = why === "stopped" ? "the run was stopped" : "the session ended";
        }
      });
      push({ blockAskState: { i: entry.stepIndex, state: "cancelled", answer: "" } });
    }
    // A turn that died without its result finds its files here.
    findArtifacts();
    // A clean exit already wrote the terminal state from the `result` event;
    // this only catches the ways a session can die without one — killed,
    // crashed, `claude` not on PATH.
    commit((m, run) => {
      delete run.pendingAsk;
      if (briefingImport.delete(runId) && run.imported && (m.state === "done" || (m.state === "running" && why === "closed"))) run.imported = { ...run.imported, briefed: true };
      // Background work dies with the session process, whichever of its replies started it.
      for (const x of run.messages)
        if (x === m || earlier.has(x.id))
          for (const t of x.tasks || []) {
            if (t.status !== "running") continue;
            t.status = "stopped";
            t.cut = true;
            t.endedAt = Date.now();
          }
      if (m.state === "running") {
        m.state = why === "stopped" ? "stopped" : "error";
        m.usage = { ...usage };
        if (why !== "stopped") {
          m.error = stderr.trim().split("\n").slice(-3).join(" ") || why;
          if (!m.text) m.text = `The session ended without returning a result (${why}).`;
        }
        if (kind === "task" && run.action === "running") run.action = why === "stopped" ? "pending" : "error";
        push({ done: true, state: m.state, cost: m.cost || 0, text: m.text || "", usage: { ...usage } });
      }
    });
    if (liveFlush.get(runId) === flushPending) liveFlush.delete(runId);
    if (liveSteps.get(runId) === addStep) liveSteps.delete(runId);
    bus.broadcast("jobs", { running: runningIds(), awaiting: awaitingIds() });
    bus.broadcast("run-updated", { runId });
    bus.runsChanged();
  };

  // A stop you asked for is "stopped", not a crash with SIGTERM's exit code.
  const end = (code) => finish(owner && owner.stopped ? "stopped" : code === 0 ? "closed" : `exit ${code}`);
  child.on("close", end);
  // A tool's subprocess that inherited the session's stdout keeps the pipe,
  // and so `close`, open after the session itself has exited.
  child.on("exit", (code) => setTimeout(() => running.get(runId) === owner && end(code), 5000).unref());
  child.on("error", (err) => {
    stderr += String(err.message || err);
    finish("spawn failed");
  });
}

/** To-do tools whose whole input the app needs (the task list); every other call keeps 4000 chars. */
const TODO_TOOLS = new Set(["TodoWrite", "todo_write", "update_plan"]);
const rawInput = (name, input) => JSON.stringify(input || {}).slice(0, TODO_TOOLS.has(name) ? 40000 : 4000);

/** A one-line, human-readable version of a tool call for the timeline. */
function describeTool(block) {
  const i = block.input || {};
  switch (block.name) {
    case "Bash":
      return String(i.command || "").slice(0, 200);
    case "Read":
    case "Write":
    case "Edit":
      return String(i.file_path || "");
    case "Grep":
      return `${i.pattern || ""}${i.path ? ` in ${i.path}` : ""}`;
    case "Glob":
      return String(i.pattern || "");
    case "Task":
    case "Agent":
      return String(i.description || i.prompt || "").slice(0, 160);
    case "Skill":
      return String(i.skill || "");
    case "ExitPlanMode":
    case "createPlan":
      return asks.planTitle(i);
    default: {
      const first = Object.values(i)[0];
      return typeof first === "string" ? first.slice(0, 160) : "";
    }
  }
}

/** The step for an agent changing its own mode mid-turn: a warning when it leaves Plan, as an approved plan's exit is never reported. */
function modeStep(agent, chat, ev) {
  const name = (id) => ({ agent: "Agent", debug: "Debug" })[id] || modes.nameOf(agent, id);
  const unplanned = ev.from === "plan";
  const text = `${agents.AGENTS[agent].label} switched itself from ${name(ev.from)} to ${name(ev.to)}${unplanned ? " without an approved plan" : ""}; its next turn starts in ${modes.nameOf(agent, chat)} again`;
  return { kind: "mode", text, ...(unplanned ? { warn: true } : {}) };
}

module.exports = { wire, writeLine, addLiveStep, flushLive, flushWait, modeStep };
