/**
 * A chat's transcript a page at a time, for the app: the end of the chat
 * first, older messages as you read up or jump there.
 *
 * A run file holds the whole conversation, megabytes for a long chat, and
 * sending all of it on every open made the app's download, decode and memory
 * grow with the chat. Each run file gets an index instead, built once per
 * version of the file (its stamp): where each message's bytes are, how many
 * rows it lays out (`rowsOf`), and the few things the app needs
 * from the whole chat: the prompts (for the stepper and the Prompts list),
 * the to-do calls the task list replays and the subagent and background task
 * records. A page is then the run's own fields plus a slice of the file's
 * bytes, never parsed and re-serialised. Pages are anchored on a message id,
 * so a chat that grew in between still pages correctly; one that lost the
 * message (a rewind, a clear) says `gone`.
 *
 * GET /api/runs/:id with no `rows` stays the whole run (Paseo reads it).
 */

const fs = require("fs");

const store = require("./store");
const { json, wellFormed, clip } = require("./text");

/** About how many rows the app lays out at the end of a chat, and per page. */
const ROWS = 60;
const PLAN_TOOLS = new Set(["TodoWrite", "todo_write", "update_plan"]);
const PROMPT_TEXT = 200;
// The calls the app never folds: edits, subagents, questions and plans.
const SHOWN_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit", "Delete", "Task", "Agent", "task", "AskUserQuestion", "ExitPlanMode", "EnterPlanMode", "askQuestion", "createPlan"]);

const cache = new Map(); // runId -> index, latest used last
const CACHE_MAX = 40;

/**
 * Where the top-level `messages` array is in a run file's bytes, and each of
 * its objects: `[open, close, a0, b0, a1, b1, …]` (the brackets' offsets,
 * then each message's start and end). A byte scan, strings and escapes
 * respected, so compact and indented files both read; null without one.
 */
function spans(buf) {
  let depth = 0;
  let inStr = false;
  let esc = false;
  let strStart = -1;
  let key = false; // the last depth-1 string was "messages", its value not seen yet
  let open = -1;
  let start = -1;
  const out = [];
  for (let i = 0; i < buf.length; i++) {
    const c = buf[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === 0x5c) esc = true;
      else if (c === 0x22) {
        inStr = false;
        if (depth === 1 && open < 0 && i - strStart === 9 && buf.toString("latin1", strStart + 1, i) === "messages") key = true;
      }
      continue;
    }
    if (c === 0x22) {
      inStr = true;
      strStart = i;
    } else if (c === 0x7b || c === 0x5b) {
      if (key && c === 0x5b && depth === 1) open = i;
      else if (open >= 0 && depth === 2 && c === 0x7b) start = i;
      key = false;
      depth++;
    } else if (c === 0x7d || c === 0x5d) {
      depth--;
      if (open >= 0) {
        if (depth === 2 && c === 0x7d && start >= 0) {
          out.push(start, i + 1);
          start = -1;
        } else if (depth === 1 && c === 0x5d) return [open, i, ...out];
      }
    } else if (key && c > 0x20 && c !== 0x3a) {
      key = false;
    }
  }
  return null;
}

/**
 * The rows a message lays out with its tool calls folded, as the app's
 * `StepGroup.of` (Fold.swift) draws them: itself, each step that stays in
 * view, and each run of the rest that folds (two rows or more, a tool call
 * among them). What a running turn adds (its live call) is left out.
 */
function rowsOf(m) {
  const steps = Array.isArray(m.steps) ? m.steps.filter(Boolean) : [];
  const held = new Set((Array.isArray(m.tasks) ? m.tasks : []).filter((t) => t && (t.type !== "bash" || t.status === "running")).map((t) => t.toolUseId).filter(Boolean));
  // A failed call stays in view unless another call came after it before the agent's next words.
  const movedPast = new Array(steps.length).fill(false);
  for (let i = steps.length - 1, after = false; i >= 0; i--) {
    if (steps[i].kind === "tool") [movedPast[i], after] = [after, true];
    else if (steps[i].kind === "text" && steps[i].text) after = false;
  }
  let rows = 1;
  let run = 0;
  let tools = 0;
  const close = () => {
    rows += run >= 2 && tools ? 1 : run;
    run = tools = 0;
  };
  steps.forEach((s, i) => {
    const tool = s.kind === "tool";
    const fold = s.kind === "note" || (s.kind === "thinking" && s.text) || (tool && !SHOWN_TOOLS.has(s.name) && !(s.ask && s.ask.state === "pending") && !held.has(s.id) && (s.ok !== false || movedPast[i]));
    if (fold) {
      run++;
      if (tool) tools++;
    } else if (tool || ["steer", "artifact"].includes(s.kind) || (s.kind === "text" && s.text)) {
      close();
      rows++;
    }
  });
  close();
  return rows;
}

/** The to-do calls a replay of the task list needs: from the last that
 *  replaces the list (the app's Plan.of) to the end. */
function planTail(calls) {
  for (let k = calls.length - 1; k >= 0; k--) {
    let raw = null;
    try {
      raw = JSON.parse(calls[k].raw);
    } catch {}
    if (!raw || typeof raw !== "object") continue;
    const list = Array.isArray(raw.todos) && raw.todos.length ? raw.todos : Array.isArray(raw.plan) ? raw.plan : [];
    const items = list.filter((t) => t && (String(t.content || t.step || t.title || t.activeForm || "").trim() || t.id));
    if (!raw.merge && (items.length || raw.todos != null)) return calls.slice(k);
  }
  return calls;
}

const stampOf = (st) => `${st.ino}:${st.size}:${st.mtimeMs}`;

/** The run's index for the file open on `fd`, built if its stamp moved. */
function indexOf(id, fd) {
  const st = fs.fstatSync(fd);
  const stamp = stampOf(st);
  const hit = cache.get(id);
  if (hit && hit.stamp === stamp) {
    cache.delete(id);
    cache.set(id, hit);
    return hit;
  }
  const buf = Buffer.allocUnsafe(st.size);
  fs.readSync(fd, buf, 0, st.size, 0);
  const s = spans(buf);
  if (!s) return null;
  const [open, close] = s;
  let head;
  try {
    head = JSON.parse(buf.toString("utf8", 0, open) + "[]" + buf.toString("utf8", close + 1));
  } catch {
    return null;
  }
  delete head.messages;
  const n = (s.length - 2) / 2;
  const at = new Array(n);
  const ids = new Array(n);
  const rows = new Array(n);
  const prompts = [];
  const calls = [];
  const tasks = [];
  for (let i = 0; i < n; i++) {
    const a = s[2 + 2 * i];
    const b = s[3 + 2 * i];
    at[i] = [a, b];
    let m = {};
    try {
      m = JSON.parse(buf.toString("utf8", a, b));
    } catch {}
    const steps = Array.isArray(m.steps) ? m.steps : [];
    ids[i] = String(m.id || "");
    rows[i] = rowsOf(m);
    if (!["assistant", "event", "relay", "harness"].includes(m.role)) prompts.push({ i, id: ids[i], ts: m.ts || 0, text: clip(String(m.text || ""), PROMPT_TEXT) });
    for (const step of steps) if (step && step.kind === "tool" && PLAN_TOOLS.has(step.name) && step.raw) calls.push({ i, raw: String(step.raw) });
    for (const t of Array.isArray(m.tasks) ? m.tasks : []) tasks.push({ i, task: t });
  }
  const index = { stamp, head, at, ids, rows, prompts, plan: planTail(calls), tasks };
  cache.set(id, index);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  return index;
}

/** Messages [from, to) as JSON array text, read from the open file. */
function slice(fd, index, from, to) {
  if (from >= to) return "[]";
  const a = index.at[from][0];
  const b = index.at[to - 1][1];
  const buf = Buffer.allocUnsafe(b - a);
  fs.readSync(fd, buf, 0, b - a, a);
  // Each message at its offset in the slice, joined: what lay between them
  // in the file was only commas and whitespace.
  const parts = [];
  for (let i = from; i < to; i++) parts.push(buf.toString("utf8", index.at[i][0] - a, index.at[i][1] - a));
  return wellFormed(`[${parts.join(",")}]`);
}

/** Where a stretch of about `rows` rows ending before `end` starts. */
function startBefore(index, end, rows = ROWS) {
  let i = end;
  let n = 0;
  while (i > 0 && n < rows) n += index.rows[--i];
  return i;
}

function withRun(id, fn) {
  const file = store.runFile(id);
  if (!file) return null;
  let fd;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return null;
  }
  try {
    const index = indexOf(id, fd);
    return index ? fn(fd, index) : null;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The end of the chat: the run's own fields with its last messages (about
 * `rows` rows), where they start (`from`), how many there are (`total`) and
 * the whole chat's prompts, task-list calls and tasks, each with its
 * message's index. `have` the stamp the app holds: `{same}` while unchanged.
 * The JSON text of everything but `seq` and `queue`, or null.
 */
function tail(id, { rows = ROWS, have = "" } = {}) {
  return withRun(id, (fd, index) => {
    if (have && have === index.stamp) return `{"same":true,"stamp":${json(index.stamp)}`;
    const total = index.at.length;
    const from = startBefore(index, total, rows);
    const head = json(index.head);
    const run = `${head.slice(0, -1)}${head.length > 2 ? "," : ""}"messages":${slice(fd, index, from, total)}}`;
    return `{"run":${run},"from":${from},"total":${total},"prompts":${json(index.prompts)},"plan":${json(index.plan)},"tasks":${json(index.tasks)},"stamp":${json(index.stamp)}`;
  });
}

/**
 * The messages just before the one with id `before`: about `rows` rows of
 * them, or `count` messages. `{gone}` when that message isn't there any more.
 */
function before(id, msgId, { rows = ROWS, count = 0 } = {}) {
  return withRun(id, (fd, index) => {
    const end = index.ids.lastIndexOf(String(msgId));
    if (end < 0) return `{"gone":true,"stamp":${json(index.stamp)}`;
    const from = count > 0 ? Math.max(0, end - count) : startBefore(index, end, rows);
    return `{"messages":${slice(fd, index, from, end)},"from":${from},"total":${index.at.length},"stamp":${json(index.stamp)}`;
  });
}

module.exports = { ROWS, spans, rowsOf, tail, before };
