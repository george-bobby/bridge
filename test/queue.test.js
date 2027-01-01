/**
 * Queued follow-ups: listed, edited, drained as one turn, by sender.
 * End to end on test/rig.js: a real server, a scratch repo, the stub agent.
 */

const test = require("node:test");
const assert = require("node:assert");
const path = require("path");
const { spawnSync } = require("child_process");

const PORT = 25600 + Math.floor(Math.random() * 198);
const { ROOT, REPO, ENV, api, cliAs, waitFor, idle, spawnTask, stubLines, up, eventsOf, worker, running, replies, release } = require("./rig")(PORT);

test("queued messages: listed, edited, removed, then all go as one turn", async () => {
  const t = await spawnTask("queuey", "stub:wait=30\nstub:report=ready-for-review");
  await waitFor(running(t.taskId), 5000, "running");
  const a = await api("POST", `/api/runs/${t.taskId}/followup`, { text: "first queued", mode: "queue" });
  const b = await api("POST", `/api/runs/${t.taskId}/followup`, { text: "second queued", mode: "queue" });
  const c = await api("POST", `/api/runs/${t.taskId}/followup`, { text: "third queued", mode: "queue" });
  assert.equal(a.queued && b.queued && c.queued, true, JSON.stringify([a, b, c]));
  assert.deepEqual((await api("GET", `/api/runs/${t.taskId}`)).queue.map((q) => q.text), ["first queued", "second queued", "third queued"]);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/queue/${b.id}`, { text: "second, edited" })).ok, true);
  assert.equal((await api("DELETE", `/api/runs/${t.taskId}/queue/${a.id}`)).ok, true);
  assert.equal((await api("DELETE", `/api/runs/${t.taskId}/queue/${a.id}`)).ok, false, "already gone");
  assert.deepEqual((await api("GET", `/api/runs/${t.taskId}`)).queue.map((q) => q.text), ["second, edited", "third queued"]);
  release(t.taskId);
  await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "user").length > 1, 30000, "delivered");
  await waitFor(idle(t.taskId), 15000, "idle");
  const users = (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "user").slice(1);
  assert.deepEqual(users.map((m) => m.parts.map((p) => p.text)), [["second, edited", "third queued"]], "one turn, in order, the removed one never sent");
  assert.equal(stubLines(t.taskId).filter((l) => typeof l.prompt === "string").pop().prompt, "[from Alex]\nsecond, edited\n\n---\n\n[from Alex]\nthird queued");
});

test("queued messages reorder from the app, and the next turn takes them in the new order", async () => {
  const t = await spawnTask("reorder", "stub:wait=30\nstub:report=ready-for-review");
  await waitFor(running(t.taskId), 5000, "running");
  const ids = [];
  for (const text of ["one", "two", "three"]) ids.push((await api("POST", `/api/runs/${t.taskId}/followup`, { text, mode: "queue" })).id);
  const texts = async () => (await api("GET", `/api/runs/${t.taskId}`)).queue.map((q) => q.text);
  let r = await api("POST", `/api/runs/${t.taskId}/queue`, { order: [ids[2], ids[0], ids[1]] });
  assert.equal(r.moved, true);
  assert.deepEqual(r.queue.map((q) => q.text), ["three", "one", "two"]);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/queue`, { order: [ids[2], ids[0], ids[1]] })).moved, false, "already in that order");
  // One the app hadn't seen yet (queued since) keeps its place behind the ones it moved.
  await api("POST", `/api/runs/${t.taskId}/followup`, { text: "four", mode: "queue" });
  assert.equal((await api("POST", `/api/runs/${t.taskId}/queue`, { order: [ids[1], ids[2], ids[0], "gone"] })).moved, true);
  assert.deepEqual(await texts(), ["two", "three", "one", "four"]);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/queue`, { order: "nope" })).status, 400);
  release(t.taskId);
  await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "user").length > 1, 30000, "delivered");
  await waitFor(idle(t.taskId), 15000, "idle");
  const prompt = stubLines(t.taskId).filter((l) => l.prompt != null).pop().prompt;
  assert.equal(prompt, ["two", "three", "one", "four"].map((x) => `[from Alex]\n${x}`).join("\n\n---\n\n"));
});

test("three queued follow-ups start one turn, once the turn before has ended; yours and the orchestrator's each say who sent them", async () => {
  const t = await spawnTask("queue order", "stub:wait=30\nstub:report=ready-for-review");
  const orch = (await api("POST", `/api/projects/${(await api("GET", "/api/projects")).projects.find((p) => p.path === REPO).id}/orchestrator`, {})).runId;
  await waitFor(running(t.taskId), 5000, "running");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "first queued", mode: "queue" })).queued, true);
  const o = cliAs({ BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: orch }, "followup", t.taskId, "--queue", "from the lead");
  assert.equal(o.code, 0, o.err);
  assert.match(o.out, /^queued \(id \w+, 2 in line\): goes with the worker's next turn/);
  assert.deepEqual((await api("GET", `/api/runs/${t.taskId}`)).queue.map((q) => [q.text, q.from || "you"]), [["first queued", "you"], ["from the lead", "orchestrator"]]);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "third queued", mode: "queue" })).queued, true);
  release(t.taskId);
  await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "user").length > 1, 30000, "delivered");
  await waitFor(idle(t.taskId), 15000, "idle");
  const lines = stubLines(t.taskId);
  const starts = lines.filter((l) => l.argv);
  const exitOf = (s) => lines.find((l) => l.exit && l.pid === s.pid);
  assert.equal(starts.length, 2, "the turn, then one for all three");
  assert.ok(starts[1].at >= exitOf(starts[0]).at, "after the turn before had exited");
  const prompts = lines.filter((l) => l.prompt != null).slice(1).map((l) => l.prompt);
  const joined = "[from Alex]\nfirst queued\n\n---\n\n[from the orchestrator]\nfrom the lead\n\n---\n\n[from Alex]\nthird queued";
  assert.deepEqual(prompts, [joined]);
  // Stored apart, in order: what you said is the message's text, the lead's note a part of its own.
  const turn = (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "user").pop();
  assert.equal(turn.text, "first queued\n\nthird queued");
  assert.deepEqual(turn.parts.map((p) => [p.role, p.text, p.by ? "orchestrator" : "you"]), [["user", "first queued", "you"], ["user", "from the lead", "orchestrator"], ["user", "third queued", "you"]]);
  // A retry sends the agent all of it again, and keeps the parts.
  assert.equal((await api("POST", `/api/runs/${t.taskId}/retry`, { message: turn.id })).started, true);
  await waitFor(async () => stubLines(t.taskId).filter((l) => l.prompt != null).length > 2, 15000, "retried");
  await waitFor(idle(t.taskId), 15000, "idle again");
  assert.equal(stubLines(t.taskId).filter((l) => l.prompt != null).pop().prompt, joined);
  assert.deepEqual((await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "user").pop().parts.map((p) => p.text), ["first queued", "from the lead", "third queued"]);
});

test("a harness note queued with your message is stored as its own part; the agent gets both", () => {
  const store = require("../server/store");
  const parts = [{ role: "relay", text: "[harness] OUTCOME report · task t-1" }, { role: "user", text: "mine" }];
  assert.deepEqual(store.promptMessage({ role: "user", text: "joined", parts }), { role: "user", text: "mine", parts });
  assert.deepEqual(store.promptMessage({ role: "relay", text: "a", parts: [parts[0], { role: "harness", text: "b" }] }).text, "[harness] OUTCOME report · task t-1");
  assert.deepEqual(store.promptMessage({ role: "user", text: "alone", schedule: "s1" }), { role: "user", text: "alone", schedule: "s1" });
});

test("an orchestrator replaces or withdraws only its own queued follow-up, logged; a long one sent on stdin arrives intact", async () => {
  const t = await spawnTask("corrections", "stub:wait=30\nstub:report=ready-for-review");
  const orch = (await api("POST", `/api/projects/${(await api("GET", "/api/projects")).projects.find((p) => p.path === REPO).id}/orchestrator`, {})).runId;
  const as = (args, input) => {
    const r = spawnSync(process.execPath, [path.join(ROOT, "bin", "bridge"), ...args], { env: { ...ENV, BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: orch }, input, encoding: "utf8" });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  await waitFor(running(t.taskId), 5000, "running");
  const mine = await api("POST", `/api/runs/${t.taskId}/followup`, { text: "yours alone", mode: "queue" });
  const idOf = (r) => /id (\w+)/.exec(r.out)[1];
  const typo = idOf(as(["followup", t.taskId, "--queue", "use the old store"]));
  const test = idOf(as(["followup", t.taskId, "--queue", "just a test"]));
  const long = `Read all of this. ${"0123456789".repeat(500)} The end.`;
  const sent = as(["followup", t.taskId, "--queue", "-"], long);
  assert.equal(sent.code, 0, sent.err);
  let r = as(["followup", t.taskId, "--replace", typo, "-"], "use the new store");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^replaced: /);
  // Arguments that would turn a correction into a plain send, or an empty answer into an approval, stop before anything goes.
  for (const [args, input, why] of [
    [["followup", t.taskId, "fallback", "--file"], undefined, /--file needs a path/],
    [["followup", t.taskId, "--replace", "", "corrected"], undefined, /usage|followup <id>/],
    [["followup", t.taskId, "--withdraw", ""], undefined, /usage|followup <id>/],
    [["decide", "d-none", "-"], "", /no answer given/],
  ]) {
    const bad = as(args, input);
    assert.equal(bad.code, 1, args.join(" "));
    assert.match(bad.err, why, args.join(" "));
  }
  r = as(["followup", t.taskId, "--withdraw", test]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^withdrawn: /);
  r = as(["followup", t.taskId, "--withdraw", mine.id]);
  assert.equal(r.code, 3, "refused: not its own");
  assert.match(r.err, /^bridge: nothing was withdrawn: no follow-up \w+ of yours is queued/);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { withdraw: typo })).status, 409, "the app edits the queue, not this");
  assert.deepEqual((await api("GET", `/api/runs/${t.taskId}`)).queue.map((q) => q.text), ["yours alone", "use the new store", long]);
  release(t.taskId);
  await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "user").length > 1, 30000, "delivered");
  await waitFor(idle(t.taskId), 15000, "idle");
  const prompt = stubLines(t.taskId).filter((l) => l.prompt != null).pop().prompt;
  assert.equal(prompt, `[from Alex]\nyours alone\n\n---\n\n[from the orchestrator]\nuse the new store\n\n---\n\n[from the orchestrator]\n${long}`);
  const said = eventsOf(t.taskId).filter((e) => /^followup-/.test(e.name)).map((e) => e.name);
  assert.deepEqual(said, ["followup-replaced", "followup-withdrawn"]);
});

test("steers sent close together reach the turn as one, in order, each saying who sent it; ⌘↩ stays queued however long the turn runs", async () => {
  const t = await spawnTask("many steers", "stub:wait=30\nstub:report=ready-for-review");
  const orch = (await api("POST", `/api/projects/${(await api("GET", "/api/projects")).projects.find((p) => p.path === REPO).id}/orchestrator`, {})).runId;
  await waitFor(running(t.taskId), 5000, "running");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "for later, mine", mode: "queue" })).queued, true);
  // bin/bridge first: its start-up, slow on a busy machine, comes before the gathering's half second.
  assert.match(cliAs({ BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: orch }, "followup", t.taskId, "rebase onto origin/main before you push").out, /^steered/);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "use the new API", mode: "steer" })).steered, true);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "and keep the old one working", mode: "steer" })).steered, true);
  const steer = await waitFor(async () => ((await replies(t.taskId))[0].steps || []).find((s) => s.kind === "steer"), 5000, "one steer");
  const both = "[from the orchestrator]\nrebase onto origin/main before you push\n\n---\n\n[from Alex]\nuse the new API\n\n---\n\n[from Alex]\nand keep the old one working";
  assert.equal(steer.text, both);
  assert.deepEqual((await api("GET", `/api/runs/${t.taskId}`)).queue.map((q) => q.text), ["for later, mine"], "⌘↩ still waits");
  release(t.taskId);
  await waitFor(async () => (await replies(t.taskId)).length === 2 && (await idle(t.taskId)()), 30000, "the queued one as the next turn");
  const [first, next] = await replies(t.taskId);
  assert.equal(first.steps.filter((s) => s.kind === "steer").length, 1, "one steer for all three");
  assert.equal(first.steps.find((s) => s.kind === "steer").state, "read");
  assert.deepEqual(stubLines(t.taskId).filter((l) => l.prompt === both).length, 1, "written to the session once");
  assert.equal(next.state, "done");
  assert.equal((await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "user").pop().text, "for later, mine");
});
