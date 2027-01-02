/**
 * server/asks.js: questions and plans in one shape whichever agent asks, and
 * what an answer to Cursor's (after its turn) sends back.
 *
 *   node --test test/asks.test.js
 */

const test = require("node:test");
const assert = require("node:assert");
const asks = require("../server/asks");

const cursorArgs = {
  title: "Export cache choices",
  questions: [
    { id: "storage", prompt: "Where should checksums live?", promptMarkdown: "Where should **checksums** live?", options: [{ id: "table", label: "A new table (Recommended)" }, { id: "bucket", label: "The bucket's own checksum" }], allowMultiple: false },
    { id: "backfill", prompt: "And existing files?", options: [{ id: "job", label: "A backfill job" }, { id: "lazy", label: "On next export" }], allowMultiple: true },
  ],
  runAsync: false,
};

test("Cursor's and Claude's questions read the same; only an option the agent marked is recommended", () => {
  const [a, b] = asks.questions(cursorArgs);
  assert.deepEqual(a, { id: "storage", question: "Where should **checksums** live?", header: "", multiSelect: false, options: [{ id: "table", label: "A new table (Recommended)", plain: "A new table", recommended: true }, { id: "bucket", label: "The bucket's own checksum" }] });
  assert.equal(b.multiSelect, true);
  assert.ok(b.options.every((o) => !o.recommended), "none marked, none recommended");
  const [c] = asks.questions({ questions: [{ question: "Scope?", header: "Scope", multiSelect: false, options: [{ label: "CSV only", description: "Smallest" }, { label: "Every export", recommended: true }] }] });
  assert.deepEqual(c, { id: "1", question: "Scope?", header: "Scope", multiSelect: false, options: [{ id: "1", label: "CSV only", description: "Smallest" }, { id: "2", label: "Every export", recommended: true }] });
  assert.deepEqual(asks.questions({ questions: "nope" }), []);
  assert.deepEqual(asks.questions(null), []);
});

test("a plan is lifted whole from the call's input, its title its name or first line", () => {
  const plan = `# Cache the exports\n\n${"x".repeat(9000)}\nEND`;
  const lifted = asks.lift("createPlan", { plan, todos: [] });
  assert.equal(lifted.plan, plan);
  assert.equal(lifted.title, "Cache the exports");
  assert.equal(asks.lift("createPlan", { name: "Named", plan }).title, "Named");
  const huge = asks.lift("ExitPlanMode", { plan: "y".repeat(asks.MAX.plan + 10) });
  assert.equal(huge.plan.length, asks.MAX.plan);
  assert.equal(huge.clipped, true);
  assert.equal(asks.lift("Bash", { command: "ls" }), null);
  assert.equal(asks.lift("askQuestion", cursorArgs).title, "Export cache choices");
});

test("a message a call would send is lifted whole with its recipient and the field it goes back in; other calls aren't", () => {
  const text = `Hi Jordan\n${"x".repeat(9000)}`;
  assert.deepEqual(asks.message("mcp__claude_ai_Slack__slack_send_message", { channel_id: "D0JORDAN", message: text, thread_ts: "1.2" }), { to: "D0JORDAN", thread: "1.2", text, field: "message" });
  assert.deepEqual(asks.message("mcp__slack__conversations_add_message", { channel_id: "C1", text: "hi", reply_broadcast: false }), { to: "C1", thread: "", text: "hi", field: "text" });
  assert.equal(asks.message("mcp__slack__slack_schedule_message", { channel_id: "C1", message: "hi", post_at: 1767225600 }), null, "a send time the card doesn't show");
  assert.equal(asks.message("mcp__slack__slack_send_message", { channel_id: "C1", message: "hi", reply_broadcast: true }), null, "nor a broadcast");
  assert.deepEqual(asks.message("mcp__gmail__send_email", { to: ["a@x.dev", "b@x.dev"], body: "hello" }), { to: "a@x.dev, b@x.dev", thread: "", text: "hello", field: "body" });
  assert.equal(asks.message("mcp__slack__slack_read_channel", { channel_id: "C1", message: "x" }), null, "a read");
  assert.equal(asks.message("mcp__slack__slack_send_message", { channel_id: "C1", message: " " }), null, "no text");
  assert.equal(asks.message("mcp__slack__slack_send_message", { message: "hi" }), null, "no recipient");
  assert.equal(asks.message("mcp__slack__slack_send_message", { channel_id: "C1", message: "y".repeat(40001) }), null, "past Slack's cap");
  assert.equal(asks.message("Bash", { command: "curl -d text=hi https://slack.com/api/chat.postMessage" }), null);
});

test("a skipped question is unanswered; one Cursor got answers for isn't", () => {
  assert.equal(asks.unanswered({ ok: true, result: '{"rejected":{"reason":"Questions skipped by the user"}}' }), true);
  assert.equal(asks.unanswered({ ok: true, result: '{"success":{"answers":[]}}' }), false);
  assert.equal(asks.unanswered({ ok: false, result: "boom" }), true);
  assert.equal(asks.unanswered({ ok: true, result: "" }), true);
});

/** A finished Cursor reply: two questions skipped, a draft plan, a second plan. */
function reply() {
  const ask = (name, input) => ({ id: `m1-${name}`, tool: name, ...asks.lift(name, input), state: "asked" });
  return {
    id: "m1",
    role: "assistant",
    state: "done",
    steps: [
      { kind: "tool", name: "askQuestion", result: '{"rejected":{}}', ok: true, ask: ask("askQuestion", cursorArgs) },
      { kind: "tool", name: "createPlan", result: '{"success":{}}', ok: true, ask: ask("createPlan", { plan: "# First draft" }) },
      { kind: "tool", name: "createPlan", result: '{"success":{}}', ok: true, ask: ask("createPlan", { plan: "# Second draft\n\nDo it." }) },
    ],
  };
}

test("defer: one group of the skipped questions and the turn's last plan; an earlier plan is drafted over", () => {
  const m = reply();
  const p = asks.defer(m, { planning: true, at: 100 });
  assert.deepEqual(p, { id: "m1-later", msgId: "m1", tool: "askQuestion", later: true, questions: 2, plan: true, summary: "Where should checksums live?", askedAt: 100 });
  assert.deepEqual(m.steps.map((s) => [s.ask.id, s.ask.state]), [["m1-later", "pending"], ["m1-createPlan", "cancelled"], ["m1-later", "pending"]]);
  // Not planning, a turn that ends on its plan (words or a to-do list after it are no work) still waits on it, whatever the mode.
  const ends = reply();
  ends.steps.push({ kind: "text", text: "Here's the plan." }, { kind: "tool", name: "TodoWrite", ok: true });
  assert.equal(asks.endsOnPlan(ends), ends.steps[2]);
  assert.deepEqual(asks.defer(ends, { planning: false }).plan, true);
  assert.deepEqual(ends.steps.filter((s) => s.ask).map((s) => s.ask.state), ["pending", "cancelled", "pending"]);
  // One it went on to build after: the questions alone, its plans left as they were.
  const n = reply();
  n.steps.push({ kind: "tool", name: "Bash", ok: true, result: "12 passing" });
  assert.equal(asks.endsOnPlan(n), null);
  assert.equal(asks.defer(n, { planning: false }).plan, false);
  assert.deepEqual(n.steps.filter((s) => s.ask).map((s) => s.ask.state), ["pending", "asked", "asked"]);
  // Nothing skipped, the plan built on: nothing waits.
  const done = reply();
  done.steps[0].result = '{"success":{}}';
  done.steps.push({ kind: "tool", name: "Edit", ok: true });
  assert.equal(asks.defer(done, { planning: false }), null);
  // Only a plan as Cursor left it: one already settled is no turn's end to wait on.
  const settled = reply();
  settled.steps[2].ask.state = "allowed";
  assert.equal(asks.endsOnPlan(settled), null);
});

test("reply: every question answered or nothing goes; answering a draft isn't approving it; a plan sent back needs words", () => {
  const run = { messages: [reply()], pendingAsk: null };
  run.pendingAsk = asks.defer(run.messages[0], { planning: true });
  const g = asks.group(run);
  assert.equal(g.steps.length, 2);
  assert.throws(() => asks.reply(g, { behavior: "allow", answers: { storage: "A new table" } }, { planning: true }), /answer question 2 too: "And existing files\?"/);
  assert.throws(() => asks.reply(g, { behavior: "deny" }), /answer the questions/);
  const r = asks.reply(g, { behavior: "allow", answers: { "Where should **checksums** live?": "A new table", backfill: ["A backfill job", "On next export"] }, message: "Keep it small" }, { planning: true });
  assert.equal(r.approve, false);
  assert.equal(r.label, "answer");
  assert.equal(
    r.text,
    "Answers to your questions (Export cache choices):\n\n1. Where should checksums live? [storage]\n   Answer: A new table\n2. And existing files? [backfill]\n   Answer: A backfill job; On next export\n\nAlso: Keep it small\n\nUpdate your plan with these answers and present it again. Don't build anything until I approve the plan.",
  );
  assert.deepEqual(r.steps.map(([s, state]) => [s.name, state]), [["askQuestion", "allowed"], ["createPlan", "cancelled"]]);

  // The plan alone.
  const only = { messages: [reply()] };
  only.messages[0].steps[0].result = '{"success":{}}';
  only.pendingAsk = asks.defer(only.messages[0], { planning: true });
  const gp = asks.group(only);
  assert.match(asks.reply(gp, { behavior: "allow" }).text, /^I approved your plan "Second draft"\. Build it now\.$/);
  assert.equal(asks.reply(gp, { behavior: "allow" }).approve, true);
  assert.throws(() => asks.reply(gp, { behavior: "deny", message: "  " }), /say what to change/);
  assert.equal(asks.reply(gp, { behavior: "deny", message: "Smaller" }).text, "Change the plan before I approve it:\n\nSmaller\n\nPresent the revised plan when it's ready.");

  // Closing settles only what's still pending.
  asks.close(gp, "cancelled", "moved on");
  assert.deepEqual(only.messages[0].steps.map((s) => s.ask.state), ["asked", "cancelled", "cancelled"]);
  assert.equal(asks.group({ messages: only.messages, pendingAsk: { id: "x", later: true, msgId: "m1" } }), null, "an id with no steps is no group");
});
