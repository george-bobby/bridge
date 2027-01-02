/**
 * Relay to the orchestrator: Activity, what it decides, what wakes it.
 * End to end on test/rig.js: a real server, a scratch repo, the stub agent.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

const PORT = 20800 + Math.floor(Math.random() * 198);
const { tmp, DATA, ENV, git, api, cli, cliAs, waitFor, meta, statusIs, idle, relay, spawnTask, stubLines, relayLines, listen, eventsOf, worker, release, ticks } = require("./rig")(PORT);

test("handled asks and to-dos are in Activity, tagged with who settled them as it happened; relay on, a PR's follow-through is the orchestrator's note, not your to-do", async (t0) => {
  const project = await relay(true);
  t0.after(() => relay(false));
  const orch = `orchestrator-${project.id}`;
  const events = async (id) => (await api("GET", "/api/catchup?since=1h")).events.filter((e) => e.taskId === id);
  const bullets = "stub:you=Re-run the e2e check on the PR, then merge it once it's green\nstub:you=Add CACHE_TOKEN to .env";
  const r = await spawnTask("handled relay", `stub:report=needs-input\nstub:keep\nstub:question=Cache per user or per key?\\nA) Per user\\nB) Per key (recommended)\n${bullets}`);
  // Relay takes the recommended option, tagged as relay's; the follow-through goes to the orchestrator as a note; only the token is yours.
  await waitFor(() => relayLines().some((e) => e.taskId === r.taskId && e.handled === "relay"), 15000, "relay's answer, tagged");
  const line = relayLines().find((e) => e.taskId === r.taskId && e.handled === "relay");
  assert.deepEqual([line.text, line.what, line.ask, line.answer], ['answered "Cache per user or per key?" with B) Per key', "question", "Cache per user or per key?", "B) Per key"]);
  assert.deepEqual((await api("GET", "/api/inbox")).todos.filter((x) => x.taskId === r.taskId).map((x) => x.text), ["Add CACHE_TOKEN to .env"], "the follow-through is no to-do of yours");
  await waitFor(async () => (await api("GET", `/api/runs/${orch}`)).run.messages.some((m) => m.role === "relay" && m.text.includes(r.taskId) && m.text.includes("notes:\n- Re-run the e2e check on the PR, then merge it once it's green")), 15000, "the orchestrator has it as a note");
  await waitFor(idle(r.taskId), 10000, "the answer's turn done");

  // You tick yours off: it stays yours, said in Activity. Undo takes it back and says so; the tick-off stays in history.
  const key = (await api("GET", "/api/inbox")).todos.find((x) => x.taskId === r.taskId).key;
  assert.equal((await api("POST", "/api/todos/done", { key })).todo.doneBy, "you");
  assert.deepEqual((await events(r.taskId)).filter((e) => e.name === "ticked-off").map((e) => [e.handled, e.text, e.what]), [["you", 'ticked off "Add CACHE_TOKEN to .env"', "todo"]]);
  assert.equal((await api("POST", "/api/todos/undo", { key })).todo.doneBy, undefined);
  assert.ok((await events(r.taskId)).some((e) => e.name === "reopened" && e.text === 'took back "Add CACHE_TOKEN to .env"' && !e.handled), "Undo is said, and handled by no one");
  assert.ok((await api("GET", "/api/inbox")).todos.some((x) => x.key === key), "open again");
  // The orchestrator ticks it off: Bridge's.
  assert.equal((await api("POST", "/api/todos/done", { key, by: orch })).todo.doneBy, "orchestrator");
  assert.deepEqual((await events(r.taskId)).filter((e) => e.name === "ticked-off").map((e) => [e.handled, e.text]), [["you", 'ticked off "Add CACHE_TOKEN to .env"'], ["bridge", 'the orchestrator ticked off "Add CACHE_TOKEN to .env"']]);
  await relay(false);

  // Relay off: both bullets are yours, the follow-through too. Your answer is yours in Activity, with what was asked.
  const off = await spawnTask("handled off", `stub:report=needs-input\nstub:keep\nstub:question=Which store?\n${bullets}`);
  await waitFor(async () => (await api("GET", "/api/inbox")).todos.filter((x) => x.taskId === off.taskId).length === 2, 15000, "relay off: both yours");
  const q = await waitFor(async () => (await api("GET", "/api/inbox")).decisions.find((d) => d.taskId === off.taskId), 5000, "its question");
  assert.equal((await api("POST", `/api/decisions/${q.id}`, { answer: "Redis" })).ok, true);
  assert.deepEqual((await events(off.taskId)).filter((e) => e.handled).map((e) => [e.name, e.handled, e.text, e.ask, e.answer]), [["decided", "you", 'answered "Which store?" with Redis', "Which store?", "Redis"]]);
  await waitFor(idle(off.taskId), 10000, "the answer's turn done");
  // Archived: what it left closes, settled by no one: no handled line, its to-dos dismissed and not done by anyone.
  const before = (await events(off.taskId)).filter((e) => e.handled).length;
  const left = await spawnTask("handled archived", "stub:report=needs-input\nstub:question=Keep the old route?");
  const ask = await waitFor(async () => (await api("GET", "/api/inbox")).decisions.find((d) => d.taskId === left.taskId), 15000, "its question");
  await waitFor(idle(left.taskId), 10000, "idle");
  assert.equal((await api("POST", `/api/runs/${off.taskId}/archive`, {})).ok, true);
  assert.equal((await api("POST", `/api/runs/${left.taskId}/archive`, {})).ok, true);
  assert.equal((await events(off.taskId)).filter((e) => e.handled).length, before, "nothing tagged as handled");
  assert.ok(!(await events(left.taskId)).some((e) => e.handled));
  const closed = JSON.parse(fs.readFileSync(path.join(DATA, "tasks", "decisions.json"), "utf8")).find((d) => d.id === ask.id);
  assert.deepEqual([closed.state, closed.by], ["dismissed", "archive"], "closed with its chat, by no one");
  const gone = JSON.parse(fs.readFileSync(path.join(DATA, "tasks", "todos.json"), "utf8")).filter((x) => x.taskId === off.taskId);
  assert.deepEqual(gone.map((x) => [x.dismissed, x.doneBy]), [[true, undefined], [true, undefined]]);
});

test("relay on, only a For-you line only you can do is your to-do: the orchestrator gets the rest, and an FYI is a note either way; its tick-off refreshes the Inbox", async (t0) => {
  const project = await relay(true);
  t0.after(() => relay(false));
  const orch = `orchestrator-${project.id}`;
  const todosOf = async (id) => (await api("GET", "/api/inbox")).todos.filter((x) => x.taskId === id).map((x) => x.text);
  const bullets = "stub:you=Sign in to the docs server again.\nstub:you=Drag the sidebar's edge once in this build, then double-click it.\nstub:you=The load average is about 60 again.";
  const r = await spawnTask("for you relayed", `stub:report=ready-for-review\n${bullets}`);
  await waitFor(async () => (await todosOf(r.taskId)).length > 0, 15000, "its to-do");
  assert.deepEqual(await todosOf(r.taskId), ["Sign in to the docs server again."]);
  const said = await waitFor(async () => (await api("GET", `/api/runs/${orch}`)).run.messages.find((m) => m.role === "relay" && m.text.includes(r.taskId)), 15000, "the orchestrator has the rest");
  assert.match(said.text, /for Alex, per the worker \(yours to handle; `todo` only what only they can do\):\n- Drag the sidebar's edge once in this build, then double-click it\./);
  assert.match(said.text, /notes:\n- The load average is about 60 again\./);
  assert.match(said.text, /for Alex to do: 1 \(to-dos in the Inbox\)/);
  await waitFor(idle(orch), 15000, "orchestrator idle");

  // The orchestrator ticks it off: the Inbox hears at once, without it.
  const key = (await api("GET", "/api/inbox")).todos.find((x) => x.taskId === r.taskId).key;
  const sse = await listen();
  t0.after(() => sse.stop());
  assert.equal((await api("POST", "/api/todos/done", { key, by: orch })).todo.doneBy, "orchestrator");
  await waitFor(() => sse.seen.some((e) => e.name === "inbox" && !e.data.todos.some((x) => x.key === key)), 5000, "an inbox event without it");
  await relay(false);

  // Relay off: the manual check is yours too; the FYI still isn't.
  const off = await spawnTask("for you off", `stub:report=ready-for-review\n${bullets}`);
  await waitFor(async () => (await todosOf(off.taskId)).length > 0, 15000, "its to-dos");
  assert.deepEqual(await todosOf(off.taskId), ["Sign in to the docs server again.", "Drag the sidebar's edge once in this build, then double-click it."]);
  await waitFor(idle(off.taskId), 10000, "idle");
});

test("relay: one switch per project; Bridge takes the recommended option, the orchestrator runs the rest, both logged in Activity, never asked", async () => {
  // Outcomes go to the orchestrator of the task's project (the scratch repo's).
  // Earlier tests give the same orchestrator turns: count only this test's.
  const logFrom = fs.existsSync(ENV.STUB_LOG) ? fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").length : 0;
  const project = await relay(true);
  const orch = `orchestrator-${project.id}`;
  const relays = async () => ((await api("GET", `/api/runs/${orch}`)).run || { messages: [] }).messages.filter((m) => m.role === "relay").length;
  const first = await spawnTask("relay warm-up", "stub:report=ready-for-review");
  await waitFor(statusIs(first.taskId, "ready-for-review"), 15000);
  await waitFor(async () => (await relays()) > 0, 10000, "relay on relays (a check that can fail)");
  await waitFor(idle(orch), 10000, "orchestrator idle");
  const sys = fs.readFileSync(path.join(DATA, "tasks", `${orch}.system.md`), "utf8");
  assert.match(sys, /\n\nRelay is on: every worker in this project reports to you, not Alex, the ones Alex starts too\./);
  assert.doesNotMatch(sys, /Relay is off|## Mode/);

  // A question with a recommended option: Bridge answers it, logs it, and the relay says so.
  const r = await spawnTask("relay pick", "stub:report=needs-input\nstub:keep\nstub:question=Rate limit per user or per IP?\\nA) Per user\\nB) Per IP (recommended, fewer keys)");
  const answered = await waitFor(async () => {
    let all = [];
    try {
      all = JSON.parse(fs.readFileSync(path.join(DATA, "tasks", "decisions.json"), "utf8"));
    } catch {}
    return all.find((d) => d.taskId === r.taskId && d.kind === "question" && d.state === "answered");
  }, 15000, "auto answer");
  assert.equal(answered.answer, "B) Per IP (fewer keys)");
  assert.equal(answered.by, "auto");
  assert.equal((await api("GET", "/api/inbox")).decisions.filter((d) => d.taskId === r.taskId).length, 0, "nothing of it waits on you");
  await waitFor(() => relayLines().some((e) => e.taskId === r.taskId && e.text === 'answered "Rate limit per user or per IP?" with B) Per IP (fewer keys)'), 5000, "Bridge's answer logged");
  await waitFor(async () => (await api("GET", `/api/runs/${orch}`)).run.messages.some((m) => m.role === "relay" && m.text.includes(r.taskId) && /Bridge answered B\) Per IP/.test(m.text)), 10000, "the relay says Bridge answered it");
  // Its report still lists the question: its card says relay answered it, and with what.
  await waitFor(idle(r.taskId), 10000, "the answer's turn done");
  assert.deepEqual((await api("GET", `/api/tasks/${r.taskId}`)).asks.questions.map((a) => [a.state, a.relay, a.answer]), [["answered", true, "B) Per IP (fewer keys)"]]);

  // Questions without one are the orchestrator's: held out of Needs you until its turn ends (queued here behind a busy one).
  await waitFor(idle(orch), 10000, "orchestrator idle");
  const bus = await listen();
  assert.equal((await api("POST", `/api/runs/${orch}/followup`, { text: "stub:wait=30" })).ok, true);
  const o = await spawnTask("relay ask", "stub:report=needs-input\nstub:question=Keep the old route?");
  const l = await spawnTask("relay leaves", "stub:report=needs-input\nstub:question=Rename the flag?\\nA) Yes\\nB) No\nstub:you=The combining worker should know this touches harness.js");
  const held = await waitFor(async () => {
    const i = await api("GET", "/api/inbox");
    return i.relaying.filter((d) => [o.taskId, l.taskId].includes(d.taskId)).length === 2 && i;
  }, 15000, "both held for relay");
  assert.deepEqual(held.decisions.filter((d) => [o.taskId, l.taskId].includes(d.taskId)), [], "nothing of it waits on you meanwhile");
  assert.deepEqual(held.counts.decisions, held.decisions.length);
  assert.match(cliAs({ BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: orch }, "status").out, /Relay's to settle[\s\S]*Keep the old route\?[\s\S]*Rename the flag\?/, "the orchestrator sees what it's to settle");
  assert.deepEqual((await api("GET", `/api/tasks/${l.taskId}`)).asks.questions.map((a) => [a.state, a.relay, a.held]), [["open", true, true]], "the chat's card says relay has it");
  const statusOf = async (id) => (await api("GET", "/api/runs")).runs.find((r) => r.runId === id).status;
  assert.deepEqual([await statusOf(o.taskId), await statusOf(l.taskId)], ["progress", "progress"], "the board, the sidebar and Home's rows wait on relay too, not on you");
  // A note for the combining worker under For you is no to-do of yours: the relay turn carries it.
  assert.ok(!held.todos.some((t) => t.taskId === l.taskId), "a note is never your to-do");
  const q = held.relaying.find((d) => d.taskId === o.taskId);
  assert.equal(cliAs({ BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: orch }, "decide", q.id, "Yes, one more release").code, 0);
  await waitFor(() => relayLines().some((e) => e.taskId === o.taskId && e.text === 'the orchestrator answered "Keep the old route?" with Yes, one more release'), 5000, "the orchestrator's answer logged");
  await waitFor(async () => (await api("GET", `/api/runs/${o.taskId}`)).run.messages.some((m) => m.role === "harness" && m.text.startsWith("[harness] Relay is on, so the orchestrator answered your open question")), 10000, "the worker hears who answered");
  await waitFor(statusIs(o.taskId, "ready-for-review"), 15000, "answered → ready");
  // Its turn over, what it left is yours: in Needs you as new, announced and logged.
  release(orch);
  const left = await waitFor(async () => (await api("GET", "/api/inbox")).decisions.find((d) => d.taskId === l.taskId), 30000, "released to you");
  bus.stop();
  assert.ok(left.askedAt >= left.createdAt && !left.heldBy);
  assert.equal(await statusOf(l.taskId), "needs", "released: the chat needs you");
  assert.ok(bus.seen.some((e) => e.name === "runs" && e.data.runs.some((r) => r.runId === l.taskId && r.status === "needs")), "and the app hears it");
  assert.ok(bus.seen.some((e) => e.name === "item" && e.data.taskId === l.taskId && e.data.kind === "question" && e.data.texts[0] === "Rename the flag?"), "announced, as new");
  assert.ok(!bus.seen.some((e) => e.name === "item" && e.data.taskId === o.taskId), "what relay settled is never announced");
  assert.ok(relayLines().some((e) => e.taskId === l.taskId && e.text === 'left "Rename the flag?" for you'), "logged in Activity");
  assert.ok((await api("GET", `/api/runs/${orch}`)).run.messages.some((m) => m.role === "relay" && (m.parts || [m]).some((p) => p.text.includes(l.taskId) && p.text.includes("notes:\n- The combining worker should know this touches harness.js"))), "the orchestrator hears the note");
  assert.deepEqual((await api("GET", `/api/tasks/${l.taskId}`)).asks.questions.map((a) => [a.state, a.relay, a.held]), [["open", false, false]]);
  assert.equal((await api("POST", `/api/decisions/${left.id}`, { action: "dismiss" })).ok, true);
  assert.deepEqual((await api("GET", `/api/tasks/${l.taskId}`)).asks.questions.map((a) => [a.state, a.relay, a.toTodos]), [["dismissed", false, false]], "dismissed from the chat's card or the Inbox");
  assert.deepEqual((await api("GET", "/api/inbox")).decisions.filter((d) => [r.taskId, o.taskId, l.taskId, "orchestrator"].includes(d.taskId)), [], "nothing left waiting");
  assert.deepEqual((await api("GET", "/api/catchup?since=1h")).events.filter((e) => [r.taskId, o.taskId].includes(e.taskId) && e.name === "decided"), [], "logged once: no decided line besides");

  // merge: a worker you started is relay's too (so only its missing PR stops it); green CI only.
  assert.match(cli("merge", r.taskId).err, /refusing to merge: the task has no PR/);
  assert.equal((await api("GET", "/api/projects")).projects.find((p) => p.root).relay, false, "Default's switch is its own");

  // Off: nothing reaches the orchestrator; its next turn says so once. What relay still held is yours at once.
  await waitFor(idle(orch), 15000, "orchestrator idle");
  release(orch, false);
  assert.equal((await api("POST", `/api/runs/${orch}/followup`, { text: "stub:wait=30" })).ok, true);
  const h = await spawnTask("relay holds", "stub:report=needs-input\nstub:question=Ship it on Friday?");
  await waitFor(async () => (await api("GET", "/api/inbox")).relaying.some((d) => d.taskId === h.taskId), 15000, "held for relay");
  assert.equal((await api("POST", `/api/projects/${project.id}`, { relay: "yes" })).status, 400, "relay is true or false");
  assert.equal((await api("POST", `/api/projects/${project.id}`, { relay: false })).project.relay, false);
  assert.ok((await api("GET", "/api/inbox")).decisions.some((d) => d.taskId === h.taskId && !d.heldBy && d.askedAt), "relay off: what it held is in Needs you");
  release(orch);
  await waitFor(idle(orch), 15000, "orchestrator idle");
  assert.equal(JSON.parse(fs.readFileSync(path.join(DATA, "projects.json"), "utf8")).find((p) => p.id === project.id).relay, undefined, "stored only when on");
  try {
    const before = await relays();
    const w = await spawnTask("relay off", "stub:report=needs-input\nstub:question=Per user or per IP?\\nA) Per user (recommended)\\nB) Per IP");
    await waitFor(statusIs(w.taskId, "needs-input"), 15000);
    await new Promise((res) => setTimeout(res, 800));
    assert.equal(await relays(), before, "relay off: not relayed");
    assert.ok((await api("GET", "/api/inbox")).decisions.some((d) => d.taskId === w.taskId && d.kind === "question" && d.state === "open"), "relay off: the question waits for you");
    assert.match(cli("merge", w.taskId).err, /refusing to merge: relay is off in this task's project/);
    await api("POST", "/api/brief", { since: "1h", orchestrator: orch });
    await waitFor(async () => (await api("GET", `/api/runs/${orch}`)).run.messages.some((m) => m.role === "relay" && m.text.startsWith("[harness] BRIEF")), 10000, "brief turn");
    await waitFor(idle(orch), 10000, "orchestrator idle");
    // Its next turn (here the relay turn queued before the switch) says so, once.
    const turns = fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").slice(logFrom).map(JSON.parse).filter((l) => l.prompt && l.env && l.env.BRIDGE_TASK_ID === orch);
    assert.equal(turns.filter((l) => /\(Bridge: relay changed\. Relay is off: workers' outcomes go to Alex's Inbox, not to you\.\)/.test(l.prompt)).length, 1);
  } finally {
    await relay(false);
  }
});

test("relay leaves you questions about your data, outward requests and your own decisions: in Needs you at once, and the orchestrator can't answer them", async (t0) => {
  const project = await relay(true);
  t0.after(() => relay(false));
  const orch = `orchestrator-${project.id}`;
  await waitFor(idle(orch), 15000, "orchestrator idle");
  const bus = await listen();
  const w = await spawnTask("relay data", "stub:report=needs-input\nstub:question=Which copies on disk should be deleted?\\nWhy: the brief leaves deleting them to Alex.\\nA) Delete the 59 export files (51 MB) (recommended)\\nB) Keep everything\nstub:question=Rename the flag?\\nWhy: Alex's call.\\nA) Yes (recommended)\\nB) No\nstub:question=Change the plugin?\\nA) Ask the maintainers to update it (recommended)\\nB) Leave it");
  const mine = await waitFor(async () => {
    const d = (await api("GET", "/api/inbox")).decisions.filter((x) => x.taskId === w.taskId);
    return d.length === 3 && d;
  }, 15000, "all three in Needs you");
  assert.ok(mine.every((d) => d.state === "open" && !d.pick && !d.heldBy), "not answered, not held, not Answer All's");
  await waitFor(() => bus.seen.some((e) => e.name === "item" && e.data.taskId === w.taskId && e.data.kind === "question" && e.data.texts.length === 3), 5000, "announced as new, relay on");
  bus.stop();
  const relayed = await waitFor(async () => ((await api("GET", `/api/runs/${orch}`)).run || { messages: [] }).messages.find((m) => m.role === "relay" && m.text.includes(w.taskId)), 10000, "relayed");
  assert.equal((relayed.text.match(/Alex's own call: leave it to them/g) || []).length, 3, relayed.text);
  await waitFor(idle(orch), 15000, "orchestrator idle");
  assert.deepEqual((await api("GET", "/api/inbox")).decisions.filter((x) => x.taskId === w.taskId).map((x) => x.id).sort(), mine.map((x) => x.id).sort(), "its turn over, they're still yours");
  const del = mine.find((d) => d.text.startsWith("Which copies"));
  const r = cliAs({ BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: orch }, "decide", del.id, "A) Delete the 59 export files (51 MB)");
  assert.equal(r.code, 1);
  assert.match(r.err, /Alex's own call/);
  // Filed as yours, it stays yours when the name it gave changes (a Slack profile's replacing a saved one).
  const file = path.join(DATA, "tasks", "decisions.json");
  const all = JSON.parse(fs.readFileSync(file, "utf8"));
  const flag = all.find((d) => d.id === mine.find((x) => x.text.startsWith("Rename the flag")).id);
  assert.equal(flag.yours, true);
  flag.text = flag.text.replace("Alex's call", "Lex's call");
  fs.writeFileSync(file, JSON.stringify(all));
  assert.equal((await api("GET", "/api/inbox")).decisions.find((d) => d.id === flag.id).pick, "", "not Answer All's");
  const renamed = cliAs({ BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: orch }, "decide", flag.id, "A) Yes");
  assert.equal(renamed.code, 1);
  assert.match(renamed.err, /Alex's own call/);
  assert.ok(!relayLines().some((e) => e.taskId === w.taskId), "relay decided nothing of it");
  assert.equal((await api("POST", `/api/decisions/${del.id}`, { answer: "B) Keep everything" })).ok, true, "you answer it");
  await waitFor(idle(w.taskId), 15000, "worker idle");
  await waitFor(idle(orch), 15000, "orchestrator idle");
});

test("an orchestrator kept open for later work leaves you what relay held once its turns are done, not when the process exits", async (t0) => {
  const project = await relay(true);
  t0.after(() => relay(false));
  const orch = (await api("POST", `/api/projects/${project.id}/orchestrator`, {})).runId;
  await waitFor(idle(orch), 15000, "orchestrator idle");
  // A /loop's prompt due in a minute keeps its process open between turns.
  assert.equal((await api("POST", `/api/runs/${orch}/followup`, { text: "stub:loop=60" })).ok, true);
  const w = await spawnTask("held, orchestrator in the background", "stub:report=needs-input\nstub:question=Keep the beta flag?");
  const left = await waitFor(async () => (await api("GET", "/api/inbox")).decisions.find((d) => d.taskId === w.taskId), 20000, "released at the relay turn's end");
  assert.ok(!left.heldBy && left.askedAt);
  assert.ok(relayLines().some((e) => e.taskId === w.taskId && e.text === 'left "Keep the beta flag?" for you'), "held, then left for you");
  assert.equal((await api("GET", "/api/state")).jobs.running.includes(orch), true, "its process is still open for its loop");
  await api("POST", `/api/runs/${orch}/followup`, { text: "Check the flag." });
  const sent = await waitFor(() => stubLines(orch).find((l) => l.prompt?.endsWith("Check the flag.")), 15000, "turn in the open process");
  assert.match(sent.prompt, /bin\/bridge spawn/);
  await api("POST", `/api/runs/${orch}/stop`, {});
  await waitFor(idle(orch), 15000, "orchestrator stopped");
  await api("POST", `/api/decisions/${left.id}`, { action: "dismiss" });
  await waitFor(idle(w.taskId), 15000, "worker idle");
});

test("a report rewritten with nothing new isn't relayed again; a new status is", async (t0) => {
  await relay(true);
  t0.after(() => relay(false));
  const t = await spawnTask("dedupe", "stub:report=ready-for-review");
  const orch = `orchestrator-${(await api("GET", "/api/projects")).projects.find((p) => !p.root).id}`;
  const relays = async () => (((await api("GET", `/api/runs/${orch}`)).run || {}).messages || []).filter((m) => m.role === "relay" && m.text.includes(t.taskId)).length;
  await waitFor(async () => (await relays()) === 1, 15000, "first relay");
  await waitFor(idle(orch), 15000, "orchestrator idle");

  // Same status, TL;DR and asks, different body: an OUTCOME, but no relay turn.
  const hash = meta(t.taskId).reportHash;
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "stub:note=Again." })).ok, true);
  await waitFor(() => meta(t.taskId).reportHash !== hash, 15000, "rewritten report seen");
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(await relays(), 1, "rewritten report not relayed");

  // A new TL;DR, same status, nothing to act on: no orchestrator turn; it rides with the next one.
  const turns = async () => (((await api("GET", `/api/runs/${orch}`)).run || {}).messages || []).filter((m) => m.role === "assistant").length;
  const before = await turns();
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "stub:tldr=Pushed the fix; CI runs." })).ok, true);
  await waitFor(() => eventsOf(t.taskId).some((e) => e.name === "relay-quiet"), 15000, "a quiet relay");
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(await relays(), 1, "no relay turn");
  assert.equal(await turns(), before, "the orchestrator not woken");
  // A new question wakes it, the quiet one riding along.
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "stub:tldr=CI is green.\nstub:question=Merge it now?" })).ok, true);
  const woke = await waitFor(async () => (((await api("GET", `/api/runs/${orch}`)).run || {}).messages || []).filter((m) => m.role === "relay" && m.text.includes(t.taskId)).at(1), 15000, "the question relayed");
  assert.deepEqual(woke.parts.map((p) => [/Pushed the fix; CI runs\./.test(p.text), /CI is green\.[\s\S]*open questions: 1/.test(p.text)]), [[true, false], [false, true]], "the quiet one first, as its own part");
  await waitFor(idle(orch), 15000, "orchestrator idle");

  assert.doesNotMatch(stubLines(orch).filter((l) => l.prompt).at(-1).prompt, /bin\/bridge spawn/, "no delegation reminder on a relay");

  // A note that rides along never opens a turn: a message that must go alone (a slash command) goes first, and the note waits.
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "stub:tldr=Rebased." })).ok, true);
  await waitFor(() => eventsOf(t.taskId).filter((e) => e.name === "relay-quiet").length === 2, 15000, "a second quiet relay");
  await waitFor(idle(t.taskId), 15000, "worker idle");
  const before2 = stubLines(orch).filter((l) => typeof l.prompt === "string").length;
  assert.equal((await api("POST", `/api/runs/${orch}/followup`, { text: "/review" })).ok, true);
  await waitFor(idle(orch), 15000, "orchestrator idle");
  await new Promise((r) => setTimeout(r, 800));
  const sent = stubLines(orch).filter((l) => typeof l.prompt === "string").slice(before2).map((l) => l.prompt);
  assert.equal(sent.length, 1, sent.join(" | "));
  assert.match(sent[0], /^\/review/, "the slash command alone, the quiet note not a turn of its own");
  assert.equal((await api("POST", `/api/runs/${orch}/followup`, { text: "where are we?" })).ok, true);
  await waitFor(async () => stubLines(orch).filter((l) => typeof l.prompt === "string").length > before2 + 1, 15000, "the next turn");
  assert.match(stubLines(orch).filter((l) => typeof l.prompt === "string").pop().prompt, /Rebased\.[\s\S]*where are we\?/, "the note rides with it");
  await waitFor(idle(orch), 15000, "orchestrator idle");

  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "stub:report=blocked" })).ok, true);
  await waitFor(async () => (await relays()) === 3, 15000, "new status relayed");
});

test("an OUTCOME still queued behind a busy orchestrator: a newer one replaces it, and a routine one rides along once its worker starts again", async (t0) => {
  await relay(true);
  const orch = `orchestrator-${(await api("GET", "/api/projects")).projects.find((p) => !p.root).id}`;
  t0.after(async () => {
    release(orch);
    await waitFor(idle(orch), 15000, "orchestrator idle");
    release(orch, false);
    await relay(false);
  });
  await waitFor(idle(orch), 15000, "orchestrator idle");
  const relays = async (id) => (((await api("GET", `/api/runs/${orch}`)).run || {}).messages || []).filter((m) => m.role === "relay" && m.text.includes(id));
  const busy = async () => {
    release(orch, false);
    assert.equal((await api("POST", `/api/runs/${orch}/followup`, { text: "stub:wait=60" })).ok, true);
    await waitFor(async () => !(await idle(orch)()), 10000, "orchestrator busy");
  };

  // Routine: ready for review, then its worker goes on (the orchestrator's review, a PR wake): no orchestrator turn for the old report.
  await busy();
  const a = await spawnTask("queued routine", "stub:report=ready-for-review");
  await waitFor(idle(a.taskId), 15000, "worker idle");
  assert.equal((await api("POST", `/api/runs/${a.taskId}/followup`, { text: "stub:tldr=Fixed what the review found." })).ok, true);
  await waitFor(() => eventsOf(a.taskId).some((e) => e.name === "relay-quiet" && /still queued/.test(e.text)), 15000, "the old report rides along");
  await waitFor(idle(a.taskId), 15000, "worker idle");
  const turns = async () => (((await api("GET", `/api/runs/${orch}`)).run || {}).messages || []).filter((m) => m.role === "assistant").length;
  const before = await turns();
  release(orch);
  await waitFor(idle(orch), 15000, "orchestrator idle");
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(await turns(), before, "no turn for reports that only ride along");
  assert.equal((await relays(a.taskId)).length, 0);

  // One that asks keeps its turn, and a newer OUTCOME for the same worker takes its place in the queue.
  await busy();
  const b = await spawnTask("queued ask", "stub:report=needs-input\nstub:question=Keep the old route?");
  await waitFor(idle(b.taskId), 15000, "worker idle");
  assert.ok(!eventsOf(b.taskId).some((e) => e.name === "relay-quiet"));
  assert.equal((await api("POST", `/api/runs/${b.taskId}/followup`, { text: "stub:tldr=Asked again, naming the route.\nstub:question=Drop the flag too?" })).ok, true);
  await waitFor(idle(b.taskId), 15000, "worker idle");
  assert.ok(!eventsOf(b.taskId).some((e) => e.name === "relay-quiet"), "an ask never rides along");
  release(orch);
  const got = await waitFor(async () => (await relays(b.taskId))[0], 15000, "relayed");
  await waitFor(idle(orch), 15000, "orchestrator idle");
  assert.equal((await relays(b.taskId)).length, 1);
  assert.match(got.text, /Asked again, naming the route\./);
  assert.doesNotMatch(got.text, /Stub worker finished/, "the replaced OUTCOME is gone");
});

test("an OUTCOME the orchestrator acted on since the report is one line riding along, not a turn; one it still has to settle keeps its turn; an idle orchestrator has one at once", async (t0) => {
  await relay(true);
  const orch = `orchestrator-${(await api("GET", "/api/projects")).projects.find((p) => !p.root).id}`;
  const as = { BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: orch };
  t0.after(async () => {
    release(orch);
    await waitFor(idle(orch), 15000, "orchestrator idle");
    release(orch, false);
    await relay(false);
  });
  await waitFor(idle(orch), 15000, "orchestrator idle");
  // A turn's own OUTCOME, or one in its parts (what rode along goes first).
  const relays = async (id) => (((await api("GET", `/api/runs/${orch}`)).run || {}).messages || []).filter((m) => m.role === "relay" && [m, ...(m.parts || [])].some((p) => p.text.includes(id) && !p.text.includes("already handled")));
  const prompts = () => stubLines(orch).filter((l) => typeof l.prompt === "string").map((l) => l.prompt);
  const folded = (id) => eventsOf(id).filter((e) => e.name === "relay-folded");
  const busy = async () => {
    release(orch, false);
    assert.equal((await api("POST", `/api/runs/${orch}/followup`, { text: "stub:wait=60" })).ok, true);
    await waitFor(async () => !(await idle(orch)()), 10000, "orchestrator busy");
  };

  // Queued behind a busy orchestrator, which reads the report mid-turn and follows up: folded as it acts.
  await busy();
  const a = await spawnTask("acted while queued", "stub:report=blocked");
  await waitFor(() => meta(a.taskId).lastRelay, 15000, "its OUTCOME queued");
  await waitFor(idle(a.taskId), 15000, "worker idle");
  assert.equal(cliAs(as, "followup", a.taskId, "Rebase onto main and retry.").code, 0);
  await waitFor(() => folded(a.taskId).length === 1, 10000, "folded as it acted");
  await waitFor(idle(a.taskId), 15000, "worker idle");
  const before = prompts().length;
  release(orch);
  await waitFor(idle(orch), 15000, "orchestrator idle");
  await ticks(4);
  assert.equal((await relays(a.taskId)).length, 0, "no turn of its own");
  assert.equal(prompts().length, before);
  assert.equal((await api("POST", `/api/runs/${orch}/followup`, { text: "where are we?" })).ok, true);
  await waitFor(() => prompts().length > before, 15000, "the next turn");
  const rode = prompts().pop();
  assert.ok(rode.includes(`OUTCOME report · task ${a.taskId} · "acted while queued" · blocked: Stub worker finished with blocked. · already handled: you acted on this worker since`), rode);
  assert.match(rode, /already handled[^\n]*\n[\s\S]*where are we\?/, "one line, riding with the next turn");
  await waitFor(idle(orch), 15000, "orchestrator idle");

  // A question relay holds for the orchestrator: acting on the worker isn't settling it, so its OUTCOME keeps its turn.
  await busy();
  const b = await spawnTask("acted with a question", "stub:report=needs-input\nstub:question=Keep the old route?");
  await waitFor(() => meta(b.taskId).lastRelay, 15000, "its OUTCOME queued");
  await waitFor(idle(b.taskId), 15000, "worker idle");
  assert.equal(cliAs(as, "followup", b.taskId, "Looking at it.").code, 0);
  await waitFor(idle(b.taskId), 15000, "worker idle");
  release(orch);
  await waitFor(async () => (await relays(b.taskId)).length === 1, 15000, "relayed as a turn");
  assert.equal(folded(b.taskId).length, 0);
  await waitFor(idle(orch), 15000, "orchestrator idle");

  // The report written, then the orchestrator steers a follow-up in before the worker's turn ends: folded as it's relayed.
  const c = await spawnTask("acted before its turn ended", "stub:wait=60");
  await waitFor(async () => !(await idle(c.taskId)()), 10000, "worker busy");
  // A relaunch it refuses (the worker is running, not stuck) isn't acting on it.
  assert.notEqual(cliAs(as, "relaunch", c.taskId).code, 0);
  assert.equal(meta(c.taskId).actedAt, undefined);
  const report = path.join(DATA, "tasks", c.taskId, "report.md");
  fs.writeFileSync(report, "---\nstatus: blocked\nbranch: stub-branch\n---\n## TL;DR\nBlocked on the migration.\n\n## Open questions\nNone\n\n## Action requests\nNone\n\n## For you\nNone\n");
  const written = Math.floor(fs.statSync(report).mtimeMs / 1000);
  await waitFor(() => Math.floor(Date.now() / 1000) > written, 3000, "a second on");
  assert.match(cliAs(as, "followup", c.taskId, "Saw it: retry once the migration lands.").out, /steered/);
  release(c.taskId);
  await waitFor(() => folded(c.taskId).length === 1, 15000, "folded as it's relayed");
  await waitFor(idle(c.taskId), 15000, "worker idle");
  await ticks(4);
  assert.equal((await relays(c.taskId)).length, 0, "no turn of its own");
  assert.equal(meta(c.taskId).status, "blocked");

  // What the turn's end found after the act (a task it started that failed) is news: its OUTCOME keeps its turn.
  const f = await spawnTask("failed after the act", "stub:wait=60\nstub:failtask");
  await waitFor(async () => !(await idle(f.taskId)()), 10000, "worker busy");
  const fr = path.join(DATA, "tasks", f.taskId, "report.md");
  fs.writeFileSync(fr, "---\nstatus: ready-for-review\nbranch: stub-branch\n---\n## TL;DR\nDone.\n\n## Open questions\nNone\n\n## Action requests\nNone\n\n## For you\nNone\n");
  const fw = Math.floor(fs.statSync(fr).mtimeMs / 1000);
  await waitFor(() => Math.floor(Date.now() / 1000) > fw, 3000, "a second on");
  assert.match(cliAs(as, "followup", f.taskId, "Looks good.").out, /steered/);
  release(f.taskId);
  const late = await waitFor(async () => (await relays(f.taskId))[0], 20000, "relayed as a turn");
  assert.match([late, ...(late.parts || [])].map((p) => p.text).join("\n"), /tasks it started that failed or were cut off: 1/);
  assert.equal(folded(f.taskId).length, 0);
  await waitFor(idle(f.taskId), 15000, "worker idle");
  await waitFor(idle(orch), 15000, "orchestrator idle");

  // A routine OUTCOME already riding (its worker went on) and a newer blocked one that opens a turn: acting folds both.
  await busy();
  // Its brief writes no report (every turn of the stub reads it): each report is a follow-up's, and the orchestrator's writes none.
  const g = await spawnTask("two queued", "stub:say=Looked around.");
  await waitFor(idle(g.taskId), 15000, "worker idle");
  assert.equal((await api("POST", `/api/runs/${g.taskId}/followup`, { text: "stub:report=ready-for-review" })).ok, true);
  await waitFor(() => meta(g.taskId).lastRelay, 15000, "its OUTCOME queued");
  await waitFor(idle(g.taskId), 15000, "worker idle");
  assert.equal((await api("POST", `/api/runs/${g.taskId}/followup`, { text: "stub:report=blocked" })).ok, true);
  await waitFor(() => eventsOf(g.taskId).some((e) => e.name === "relay-quiet" && /still queued/.test(e.text)), 15000, "the first rides along");
  await waitFor(idle(g.taskId), 15000, "worker idle");
  assert.equal(cliAs(as, "followup", g.taskId, "Thanks, rebase after #12.").code, 0);
  await waitFor(() => folded(g.taskId).length === 1, 10000, "folded as it acted");
  await waitFor(idle(g.taskId), 15000, "worker idle");
  release(orch);
  await waitFor(idle(orch), 15000, "orchestrator idle");
  await ticks(4);
  assert.equal((await relays(g.taskId)).length, 0, "neither opens a turn");

  // Nothing acted on, an idle orchestrator: the OUTCOME's turn starts as the report lands, no tick in between.
  const d = await spawnTask("relayed at once", "stub:report=blocked");
  const got = await waitFor(async () => (await relays(d.taskId))[0], 15000, "relayed");
  assert.ok(got.ts - Math.floor(fs.statSync(path.join(DATA, "tasks", d.taskId, "report.md")).mtimeMs / 1000) <= 1, "within a second of the report");
  await waitFor(idle(orch), 15000, "orchestrator idle");
});

test("a report that only drops a note rides along; a new or reworded note wakes the orchestrator", async (t0) => {
  await relay(true);
  t0.after(() => relay(false));
  const t = await spawnTask("notes", "stub:report=ready-for-review");
  const orch = `orchestrator-${(await api("GET", "/api/projects")).projects.find((p) => !p.root).id}`;
  const relays = async () => (((await api("GET", `/api/runs/${orch}`)).run || {}).messages || []).filter((m) => m.role === "relay" && m.text.includes(t.taskId));
  const quiets = () => eventsOf(t.taskId).filter((e) => e.name === "relay-quiet").length;
  const step = async (text, n, label) => {
    assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text })).ok, true);
    await waitFor(async () => (await relays()).length === n, 15000, label);
    await waitFor(idle(t.taskId), 15000, "worker idle");
    await waitFor(idle(orch), 15000, "orchestrator idle");
  };
  await waitFor(async () => (await relays()).length === 1, 15000, "first relay");
  await waitFor(idle(orch), 15000, "orchestrator idle");

  await step("stub:tldr=Pushed.\nstub:notes=Rebase the docs branch after this merges.\nstub:notes=Touches the queue too.", 2, "new notes relayed");
  assert.match((await relays())[1].text, /notes:\n- Rebase the docs branch[\s\S]*- Touches the queue too\./);

  const before = quiets();
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "stub:tldr=Rebased.\nstub:notes=Touches the queue too." })).ok, true);
  await waitFor(() => quiets() === before + 1, 15000, "a dropped note rides along");
  await new Promise((r) => setTimeout(r, 800));
  assert.equal((await relays()).length, 2, "no orchestrator turn for a dropped note");

  await step("stub:tldr=Rebased again.\nstub:notes=Touches the queue and the stub too.", 3, "a reworded note relayed");
  assert.deepEqual((await relays())[2].parts.map((p) => /Rebased\.\n/.test(p.text) || /Touches the queue and the stub too\./.test(p.text)), [true, true], "the quiet one rode along with it");
  assert.equal(quiets(), before + 1);
});

test("completion reports off: a routine report wakes no orchestrator and rides with none, an ask still does; another project's still go", async (t0) => {
  const quiet = await relay(true);
  // A second project with relay on and reports left on.
  const REPO2 = path.join(tmp, "repo-two");
  fs.mkdirSync(REPO2);
  for (const args of [["init", "-q", "-b", "main"], ["config", "user.email", "t@example.com"], ["config", "user.name", "t"], ["commit", "-q", "--allow-empty", "-m", "init"]]) git(args, REPO2);
  const loud = (await api("POST", "/api/projects", { path: REPO2 })).project;
  assert.equal(loud.reports, true, "on by default");
  t0.after(async () => {
    await api("POST", `/api/projects/${quiet.id}`, { relay: false, reports: true });
    await api("DELETE", `/api/projects/${loud.id}`);
  });
  await api("POST", `/api/projects/${loud.id}`, { relay: true });
  const off = await api("POST", `/api/projects/${quiet.id}`, { reports: false });
  assert.equal(off.project.reports, false, off.error);
  assert.equal(off.project.relay, true, "relay stays on");
  const stored = JSON.parse(fs.readFileSync(path.join(DATA, "projects.json"), "utf8"));
  assert.equal(stored.find((p) => p.id === quiet.id).reports, false, "persisted");
  assert.equal("reports" in stored.find((p) => p.id === loud.id), false, "stored only when off");
  assert.equal((await api("POST", `/api/projects/${quiet.id}`, { reports: "no" })).ok, false);
  assert.equal((await api("POST", "/api/projects/default", { reports: false })).project.reports, false, "Default too");
  assert.equal(JSON.parse(fs.readFileSync(path.join(DATA, "default.json"), "utf8")).reports, false);
  assert.equal((await api("POST", "/api/projects/default", { reports: true })).project.reports, true);
  assert.equal("reports" in JSON.parse(fs.readFileSync(path.join(DATA, "default.json"), "utf8")), false);

  const orchQ = (await api("POST", `/api/projects/${quiet.id}/orchestrator`, {})).runId;
  const orchL = (await api("POST", `/api/projects/${loud.id}/orchestrator`, {})).runId;
  await waitFor(idle(orchQ), 15000, "orchestrator idle");
  await waitFor(idle(orchL), 15000, "orchestrator idle");
  const relays = async (orch, id) => (((await api("GET", `/api/runs/${orch}`)).run || {}).messages || []).filter((m) => m.role === "relay" && m.text.includes(id));
  const prompts = (orch) => (fs.existsSync(ENV.STUB_LOG) ? stubLines(orch) : []).filter((l) => typeof l.prompt === "string");
  const before = prompts(orchQ).length;
  const bus = await listen();
  t0.after(() => bus.stop());

  const a = await spawnTask("quiet routine", "stub:report=ready-for-review\nstub:pr=https://github.com/o/r/pull/1");
  const b = await spawnTask("loud routine", "stub:report=ready-for-review", { repo: REPO2 });
  await waitFor(async () => (await relays(orchL, b.taskId)).length === 1, 15000, "the other project's report relayed");
  await waitFor(() => eventsOf(a.taskId).some((e) => e.name === "relay-skipped"), 15000, "skipped");
  await waitFor(idle(a.taskId), 15000, "worker idle");
  assert.equal(meta(a.taskId).status, "ready-for-review", "its state still moves");
  assert.equal(meta(a.taskId).prUrl, "https://github.com/o/r/pull/1", "its PR still recorded");
  assert.ok(!eventsOf(a.taskId).some((e) => e.name === "relay-quiet"), "not queued as a quiet ride-along");
  assert.equal(meta(a.taskId).lastRelay, undefined);
  const told = bus.seen.find((e) => e.name === "outcome" && e.data.taskId === a.taskId);
  assert.equal(told.data.notify, true, "you're told, as with relay off");
  assert.equal(bus.seen.find((e) => e.name === "outcome" && e.data.taskId === b.taskId).data.notify, false, "relay's still tells the orchestrator only");
  await new Promise((r) => setTimeout(r, 800));
  assert.equal((await relays(orchQ, a.taskId)).length, 0, "no relay turn");
  assert.equal(prompts(orchQ).length, before, "the orchestrator not called");
  // Its next turn carries no report either, only the roster's one line for a chat that changed.
  assert.equal((await api("POST", `/api/runs/${orchQ}/followup`, { text: "where are we?" })).ok, true);
  await waitFor(() => prompts(orchQ).length > before, 15000, "the next turn");
  assert.doesNotMatch(prompts(orchQ).at(-1).prompt, /OUTCOME|Stub worker finished/, "no ride-along");
  await waitFor(idle(orchQ), 15000, "orchestrator idle");

  // A question escalates as before.
  const c = await spawnTask("quiet ask", "stub:report=needs-input\nstub:question=Ship it behind a flag?");
  const woke = await waitFor(async () => (await relays(orchQ, c.taskId)).at(0), 15000, "the ask relayed");
  assert.match(woke.text, /OUTCOME report[\s\S]*status: needs-input[\s\S]*open questions: 1/);
  await waitFor(idle(orchQ), 15000, "orchestrator idle");
  await waitFor(idle(c.taskId), 15000, "worker idle");
  await waitFor(idle(b.taskId), 15000, "worker idle");
  await waitFor(idle(orchL), 15000, "orchestrator idle");
  for (const d of (await api("GET", "/api/inbox")).decisions.filter((x) => x.taskId === c.taskId)) await api("POST", `/api/decisions/${d.id}`, { action: "dismiss" });
});
