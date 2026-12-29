/**
 * Streaming: a snapshot plus its deltas equals the saved transcript.
 * End to end on test/rig.js: a real server, a scratch repo, the stub agent.
 */

const test = require("node:test");
const assert = require("node:assert");

const PORT = 28400 + Math.floor(Math.random() * 198);
const { api, waitFor, idle, spawnTask, applyDelta, collectDeltas } = require("./rig")(PORT);

test("a chat fetched mid-stream plus the deltas after its seq equals the saved transcript", async () => {
  const { deltas, stop } = await collectDeltas();
  try {
    const t = await spawnTask("streamy", "stub:stream=60\nstub:report=ready-for-review");
    const mine = () => deltas.filter((d) => d.runId === t.taskId);
    await waitFor(() => mine().some((d) => d.blockDelta), 10000, "the reply to start streaming");
    // What the app does on open: a snapshot, then every delta numbered after it.
    const snap = await api("GET", `/api/runs/${t.taskId}`);
    assert.equal(typeof snap.seq, "number");
    const local = snap.run;
    await waitFor(idle(t.taskId), 15000, "the turn to end");
    await new Promise((r) => setTimeout(r, 200));
    const after = mine().filter((d) => d.seq > snap.seq);
    assert.ok(after.length > 5, "the snapshot was taken mid-stream");
    assert.ok(mine().every((d, i, all) => i === 0 || d.seq > all[i - 1].seq), "deltas are numbered in order");
    for (const d of after) if (!d.done && !d.blockAsk && !d.blockAskState) assert.ok(applyDelta(d, local), `applies ${Object.keys(d).join(",")}`);
    const saved = (await api("GET", `/api/runs/${t.taskId}`)).run;
    const reply = (run) => run.messages.find((x) => x.role === "assistant" && (x.steps || []).some((s) => s.id === "tu-stream"));
    const want = reply(saved), got = reply(local);
    assert.ok(want && got, "the streamed reply is in both");
    assert.deepEqual(got.steps, want.steps);
    assert.ok(want.steps[0].text.startsWith("tok0 tok1 ") && want.steps[0].text.includes("tok59 "));
    assert.equal(want.steps.find((s) => s.id === "tu-stream").result, "a.txt\nb.txt");
    // Context is the last call's prompt; the other fields sum both calls.
    assert.equal(want.usage.context, 9705);
    assert.equal(want.usage.cacheRead, 18500);
  } finally {
    await stop();
  }
});

test("task deltas carry the whole task, so replaying them rebuilds a chat's tasks", async () => {
  const { deltas, stop } = await collectDeltas();
  try {
    const t = await spawnTask("tasks-replayed", "stub:tasks\nstub:report=ready-for-review");
    await waitFor(idle(t.taskId), 15000, "the turn to end");
    await new Promise((r) => setTimeout(r, 200));
    const saved = (await api("GET", `/api/runs/${t.taskId}`)).run;
    const m = saved.messages.find((x) => x.role === "assistant" && x.tasks);
    const mine = deltas.filter((d) => d.runId === t.taskId && d.msgId === m.id && d.task);
    assert.ok(mine.length >= 4, "every task event is a delta");
    assert.ok(mine.every((d) => d.record && d.record.id === d.task), "each names its task and carries it");
    const local = structuredClone(saved);
    delete local.messages.find((x) => x.id === m.id).tasks;
    for (const d of mine) assert.ok(applyDelta(d, local));
    assert.deepEqual(local.messages.find((x) => x.id === m.id).tasks, m.tasks);
  } finally {
    await stop();
  }
});

test("a write to a chat mid-stream survives the stream's next flush", async () => {
  const t = await spawnTask("pinned-mid-stream", "stub:stream=150\nstub:report=ready-for-review");
  const reply = (run) => run.messages.find((x) => x.role === "assistant" && (x.steps || []).some((s) => s.kind === "text"));
  await waitFor(async () => reply((await api("GET", `/api/runs/${t.taskId}`)).run), 10000, "the reply to start streaming");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/pin`, { pinned: true })).pinned, true);
  await waitFor(idle(t.taskId), 15000, "the turn to end");
  const run = (await api("GET", `/api/runs/${t.taskId}`)).run;
  assert.equal(run.pinned, true, "the pin outlived the flushes after it");
  assert.ok(reply(run).steps.some((s) => (s.text || "").includes("tok149 ")), "and so did everything that streamed");
});
