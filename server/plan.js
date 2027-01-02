/**
 * A chat's task list: every separate ask it was given, kept by Bridge in
 * `tasks/<id>/plan.json` for workers and orchestrators alike, and shown over
 * its composer. The agent's own to-do tool feeds it (`fold`, from stream.js:
 * Claude's TodoWrite, and Codex's, Cursor's and Devin's, which the adapters
 * make TodoWrite), as does `bridge plan`. An orchestrator's item can point to
 * the worker that owns it (`link`, at spawn); that item reads as the worker
 * stands (`view`): completed once its chat is Done or archived. The harness
 * checks what's still `open` at turn end (harness.onJobEnd).
 */

const fs = require("fs");
const path = require("path");

const env = require("./env");
const { readJson, writeJson, oneLine } = require("./text");

const MAX = 50;
const fileOf = (id) => path.join(env.dataDir, "tasks", id, "plan.json");

/** The stored list: `items` [{ id, text, status, key?, worker? }], `next` id, `checked` (what the last check ran for), `listed` (the items a check named). */
function read(id) {
  const s = readJson(fileOf(id), null) || {};
  return { items: Array.isArray(s.items) ? s.items : [], next: Number(s.next) || 1, checked: String(s.checked || ""), listed: Array.isArray(s.listed) ? s.listed : [] };
}

function write(id, state) {
  const file = fileOf(id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  state.items = state.items.slice(0, MAX);
  writeJson(file, { ...state, at: Math.floor(Date.now() / 1000) });
  require("./bus").runsChanged();
  return state;
}

const STATUS = { completed: "completed", done: "completed", in_progress: "in_progress", inprogress: "in_progress", "in-progress": "in_progress", active: "in_progress", cancelled: "cancelled", canceled: "cancelled", skipped: "cancelled" };
const norm = (s) => STATUS[String(s || "").toLowerCase()] || "pending";
const clean = (t) => oneLine(t, 300);
const add = (state, text, extra = {}) => {
  const item = { id: String(state.next++), text: clean(text), status: "pending", ...extra };
  state.items.push(item);
  return item;
};

/** `bridge plan set|add|start|done|skip|clear`, items by their number (1-based); the list as `view` has it. */
function op(id, verb, args = []) {
  const state = read(id);
  const texts = args.map(clean).filter(Boolean);
  const at = (n) => {
    const i = Number(n) - 1;
    if (!Number.isInteger(i) || i < 0 || i >= state.items.length) throw new Error(`no item ${n}: the list has ${state.items.length}`);
    return i;
  };
  if (verb === "show") return view(id);
  if (verb === "set") {
    if (!texts.length) throw new Error('plan set "<item>" "<item>" …');
    // A worker's item stays: it's the orchestrator's pointer to that worker.
    state.items = state.items.filter((x) => x.worker);
    for (const t of texts.slice(0, MAX)) add(state, t);
  } else if (verb === "add") {
    if (!texts.length) throw new Error('plan add "<item>"');
    for (const t of texts) add(state, t);
  } else if (verb === "start" || verb === "done" || verb === "skip") {
    if (!args.length) throw new Error(`plan ${verb} <n>`);
    for (const n of args) {
      const i = at(n);
      if (verb === "start") state.items.forEach((x, j) => j !== i && x.status === "in_progress" && !x.worker && (x.status = "pending"));
      state.items[i].status = verb === "start" ? "in_progress" : verb === "done" ? "completed" : "cancelled";
    }
  } else if (verb === "clear") state.items = [];
  else throw new Error("plan show|set|add|start|done|skip|clear");
  write(id, state);
  return view(id);
}

/**
 * An agent's to-do call (TodoWrite's `todos`, Codex's `plan`): a whole list
 * replaces the items with no worker, keeping an item's id when its text or
 * the agent's own id matches; Cursor's `merge` updates by id or text and
 * appends the rest. A worker's item stays unless the call names it.
 */
function fold(id, input) {
  if (!input || typeof input !== "object") return;
  const list = Array.isArray(input.todos) && input.todos.length ? input.todos : Array.isArray(input.plan) ? input.plan : Array.isArray(input.todos) ? [] : null;
  if (!list) return;
  const next = list
    .filter((t) => t && typeof t === "object")
    .map((t) => ({ key: t.id == null ? "" : String(t.id), text: clean(t.content || t.step || t.title || t.activeForm || ""), status: norm(t.status) }))
    .filter((t) => t.text || t.key);
  const state = read(id);
  const match = (items, n) => items.find((x) => (n.key && x.key === n.key) || (n.text && x.text === n.text));
  if (input.merge) {
    for (const n of next) {
      const x = match(state.items, n);
      if (x) Object.assign(x, { status: n.status, ...(n.text ? { text: n.text } : {}), ...(n.key ? { key: n.key } : {}) });
      else add(state, n.text, { status: n.status, ...(n.key ? { key: n.key } : {}) });
    }
  } else {
    const old = state.items;
    const items = [];
    for (const n of next) {
      const x = match(old, n);
      items.push(x ? { ...x, text: n.text || x.text, status: n.status, ...(n.key ? { key: n.key } : {}) } : { id: String(state.next++), text: n.text, status: n.status, ...(n.key ? { key: n.key } : {}) });
    }
    state.items = [...items, ...old.filter((x) => x.worker && !items.some((y) => y.id === x.id))];
  }
  write(id, state);
}

/** A worker `worker` chat `id` started: item `n` points to it, else a new item with its title does. */
function link(id, worker, title, n) {
  const state = read(id);
  const i = Number(n) - 1;
  if (n !== undefined && n !== null && n !== "") {
    if (!Number.isInteger(i) || i < 0 || i >= state.items.length) throw new Error(`no item ${n}: the list has ${state.items.length}`);
    Object.assign(state.items[i], { worker, status: "in_progress" });
  } else add(state, title || worker, { worker, status: "in_progress" });
  write(id, state);
}

/** A worker item as its worker stands: completed once that chat is Done or archived; a skipped one stays skipped. */
function derive(item) {
  if (!item.worker || item.status === "cancelled") return item;
  const s = require("./store").runSummary(item.worker);
  if (!s) return item;
  // Done genuinely (status.finished: its PRs merged, Linear done, or ended with no PR), or you marked it Done.
  const done = s.archived || s.finished || (s.status === "done" && s.statusFrom === "manual");
  return { ...item, status: done ? "completed" : "in_progress" };
}

/** The list as everyone reads it: the app's pill, `bridge plan`, the check. */
const view = (id, items = read(id).items) => items.map(derive);

/** What's still to do and owned by no worker: what the turn-end check lists. */
const open = (items) => items.filter((x) => !x.worker && (x.status === "pending" || x.status === "in_progress"));

/** The list with its numbers, as `bridge plan` and the check print it. */
const MARK = { completed: "x", in_progress: ">", cancelled: "-" };
const lines = (items, all = items) => items.map((x) => `${all.indexOf(x) + 1}. [${MARK[x.status] || " "}] ${x.text}${x.worker ? ` (worker \`${x.worker}\`)` : ""}`);

const named = (x) => `${x.id}:${x.text}`;

/** Of `items` (open ones), those no check has named yet: each is named once, and its turn said then why it's left. */
const unlisted = (id, items) => {
  const seen = new Set(read(id).listed);
  return items.filter((x) => !seen.has(named(x)));
};

/** The check ran for `key` (a prompt's message id, a report's hash), naming `items`: once each. */
function checked(id, key, items = []) {
  const state = read(id);
  if (state.checked === key) return true;
  state.checked = key;
  state.listed = [...new Set([...state.listed, ...items.map(named)])].slice(-2 * MAX);
  write(id, state);
  return false;
}

module.exports = { read, op, fold, link, view, open, unlisted, lines, checked, fileOf };
