import assert from "node:assert/strict";
import { test } from "node:test";
import type { Run } from "./bridge.ts";
import { project } from "./timeline.ts";

const run = (messages: Run["messages"]): Run => ({ runId: "t-1", messages });

test("a chat becomes rows, one turn per agent reply", () => {
  const view = project(run([
    { id: "u1", ts: 100, role: "user", text: "Fix the bug" },
    { id: "e1", ts: 100, role: "event", text: "Started with the pipeline" },
    {
      id: "a1", ts: 101, role: "assistant", text: "Fixed it.", state: "done", agent: "codex", model: "gpt-5", cost: 1.5, durationMs: 65000,
      steps: [
        { kind: "thinking", text: "" },
        { kind: "text", text: "Looking." },
        { kind: "tool", name: "Bash", id: "tu1", raw: JSON.stringify({ command: "npm test" }), result: "ok", ok: true },
        { kind: "text", text: "Fixed it." },
      ],
    },
  ]));
  assert.deepEqual(view.entries.map((e) => [e.item.type, e.item.id, e.message]), [
    ["user_message", "u1", 0],
    ["notification", "e1", 1],
    ["assistant_message", "a1:1", 2],
    ["tool_call", "a1:2", 2],
    ["assistant_message", "a1:3", 2],
  ]);
  const tool = view.entries[3].item;
  assert.equal(tool.type === "tool_call" && tool.detail.type, "shell");
  assert.equal(view.entries[4].at, new Date(101000 + 65000).toISOString(), "the last row is dated at the turn's end");
  assert.deepEqual(view.turns, [{ id: "a1", message: 2, state: "completed", metrics: [
    { label: "Agent", value: "Codex · gpt-5" },
    { label: "Cost", value: "$1.50" },
    { label: "Time", value: "1m 5s" },
  ] }]);
  assert.equal(view.settled, 2);
});

test("a running turn holds back what settles, and its open ask becomes a permission", () => {
  const view = project(run([
    { id: "u1", ts: 1, role: "user", text: "Go" },
    {
      id: "a1", ts: 2, role: "assistant", text: "", state: "running",
      steps: [{
        kind: "tool", name: "Bash", id: "tu1", raw: JSON.stringify({ command: "gh pr merge" }),
        ask: { id: "ask-1", tool: "Bash", display: "Bash", state: "pending" },
      }],
    },
  ]));
  assert.equal(view.settled, 0);
  assert.equal(view.turns[0].state, "running");
  const tool = view.entries[1].item;
  assert.equal(tool.type === "tool_call" && tool.status, "running");
  assert.deepEqual(view.asks.map((a) => [a.id, a.kind, a.title]), [["ask-1", "tool", "Bash"]]);
});

test("questions, plans, to-do lists, stops and errors", () => {
  const view = project(run([
    {
      id: "a1", ts: 1, role: "assistant", text: "", state: "stopped",
      steps: [
        { kind: "tool", name: "TodoWrite", raw: JSON.stringify({ todos: [{ content: "Plan", status: "completed" }, { content: "Build", status: "in_progress" }] }), ok: true },
        { kind: "tool", name: "AskUserQuestion", id: "q", raw: "{}", ask: { id: "ask-q", tool: "AskUserQuestion", questions: [{ question: "Which?" }], state: "pending" } },
        { kind: "tool", name: "ExitPlanMode", id: "p", raw: "{}", ask: { id: "ask-p", tool: "ExitPlanMode", plan: "1. Do it", state: "pending" } },
        { kind: "tool", name: "Read", id: "r", raw: "{}" },
      ],
    },
    { id: "a2", ts: 2, role: "assistant", text: "Usage limit reached", state: "error", steps: [] },
  ]));
  const [todo, , , read, error] = view.entries.map((e) => e.item);
  assert.deepEqual(todo.type === "todo" && todo.items, [
    { text: "Plan", completed: true, status: "completed" },
    { text: "Build", completed: false, status: "in_progress" },
  ]);
  assert.equal(read.type === "tool_call" && read.status, "canceled", "a stopped turn's unfinished call was canceled");
  assert.deepEqual(error, { type: "error", id: "a2:error", message: "Usage limit reached" });
  assert.deepEqual(view.asks.map((a) => a.kind), ["question", "plan"]);
  assert.deepEqual(view.turns.map((t) => [t.state, t.error]), [["canceled", undefined], ["failed", "Usage limit reached"]]);
});
