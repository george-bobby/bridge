/**
 * The Inbox: reports' asks and to-dos, the orchestrator's, Summary and Explain, nudges, relay off.
 * End to end on test/rig.js: a real server, a scratch repo, the stub agent.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

const PORT = 25200 + Math.floor(Math.random() * 198);
const { tmp, DATA, REPO, ENV, git, api, cli, cliAs, waitFor, meta, statusIs, idle, relay, spawnTask, listen, worker } = require("./rig")(PORT);

test("needs-input → decision → answer goes back to the worker → ready", async () => {
  const t = await spawnTask("pick a format", "stub:report=needs-input\nstub:question=CSV or JSON? (recommend CSV)");
  await waitFor(statusIs(t.taskId, "needs-input"), 15000, "needs-input");
  const d = (await api("GET", "/api/inbox")).decisions.find((x) => x.taskId === t.taskId);
  assert.equal(d.kind, "question");
  assert.match(d.text, /CSV or JSON/);
  await waitFor(idle(t.taskId), 5000, "idle");
  const r = cli("decide", d.id, "CSV, as you recommended");
  assert.equal(r.code, 0, r.err);
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "answered → ready");
  const run = (await api("GET", `/api/runs/${t.taskId}`)).run;
  assert.ok(run.messages.some((m) => m.role === "harness" && m.text.includes("CSV, as you recommended")));
  assert.ok(!(await api("GET", "/api/inbox")).decisions.some((x) => x.id === d.id), "decision closed");
});

test("a report's options reach the Inbox; its For-you bullet is a to-do", async () => {
  const t = await spawnTask("needs a token", "stub:report=needs-input\nstub:you=Add FOO_TOKEN to .env\nstub:question=Which region?\\nA) EU (recommended)\\nB) US");
  await waitFor(statusIs(t.taskId, "needs-input"), 15000, "needs-input");
  const inbox = await api("GET", "/api/inbox");
  const mine = inbox.decisions.filter((x) => x.taskId === t.taskId);
  assert.deepEqual(mine.map((x) => x.kind), ["question"], "no fallback question on top of the real one");
  assert.equal(mine[0].question, "Which region?");
  assert.deepEqual(mine[0].options.map((o) => [o.key, o.recommended]), [["A", true], ["B", false]]);
  assert.deepEqual(inbox.todos.filter((x) => x.taskId === t.taskId).map((x) => [x.kind, x.text, x.title]), [["todo", "Add FOO_TOKEN to .env", "needs a token"]]);
  // A report that needs you and leaves you only a to-do files that to-do: no question on top of it.
  const only = await spawnTask("only you", "stub:report=blocked\nstub:you=Add BAR_TOKEN to .env");
  await waitFor(statusIs(only.taskId, "blocked"), 15000, "blocked");
  const after = await api("GET", "/api/inbox");
  assert.deepEqual(after.decisions.filter((x) => x.taskId === only.taskId), [], "the to-do is what you do");
  assert.deepEqual(after.todos.filter((x) => x.taskId === only.taskId).map((x) => x.text), ["Add BAR_TOKEN to .env"]);
  // One that asks nothing at all (a worker waiting on other branches says blocked) files nothing: its TL;DR is no question.
  const bare = await spawnTask("nothing left", "stub:report=blocked");
  await waitFor(statusIs(bare.taskId, "blocked"), 15000, "blocked");
  await waitFor(idle(bare.taskId), 5000, "idle");
  const after2 = await api("GET", "/api/inbox");
  assert.deepEqual([after2.decisions.filter((x) => x.taskId === bare.taskId), after2.todos.filter((x) => x.taskId === bare.taskId)], [[], []]);
});

test("an ask you move to To-dos becomes a to-do, one you dismiss or decline is gone; a rewritten report files nothing twice; what you closed stays closed", async () => {
  const t = await spawnTask("refile", "stub:report=needs-input\nstub:question=Q-refile?\\nA) Now\\nB) Later\nstub:question=Q-keep?\nstub:action=Post the release note");
  await waitFor(statusIs(t.taskId, "needs-input"), 15000, "needs-input");
  await waitFor(idle(t.taskId), 5000, "idle");
  const first = await api("GET", "/api/inbox");
  const q = first.decisions.find((x) => x.taskId === t.taskId && x.question === "Q-refile?");
  const keep = first.decisions.find((x) => x.taskId === t.taskId && x.text === "Q-keep?");
  const action = first.decisions.find((x) => x.taskId === t.taskId && x.kind === "action");
  assert.equal((await api("POST", `/api/decisions/${q.id}`, { action: "todo" })).ok, true);
  assert.equal((await api("POST", `/api/decisions/${action.id}`, { action: "dismiss" })).ok, true, "Decline");
  const todos = (await api("GET", "/api/inbox")).todos.filter((x) => x.taskId === t.taskId);
  assert.deepEqual(todos.map((x) => [x.key, x.kind, x.text, x.question]), [[`dismissed:${q.id}`, "question", "Q-refile?\nA) Now\nB) Later", "Q-refile?"]], "its text, task and kind, to open its chat from; a declined one is no to-do");
  assert.equal(todos[0].title, "refile");
  assert.equal((await api("POST", `/api/decisions/${q.id}`, { action: "todo" })).status, 409, "settled stays settled");
  assert.equal((await api("POST", `/api/decisions/${action.id}`, { action: "answer" })).status, 409, "a declined write is never approved after all");
  assert.equal((await api("GET", "/api/inbox")).todos.filter((x) => x.decisionId === q.id).length, 1, "one to-do");
  assert.equal((await api("POST", `/api/decisions/${keep.id}`, { action: "todo", by: "worker" })).status, 403, "only you move an ask to your to-dos");
  for (const x of todos) assert.equal((await api("POST", "/api/todos/done", { key: x.key })).ok, true);
  assert.equal((await api("POST", "/api/todos/done", { key: todos[0].key })).status, 400, "ticked off once");
  assert.equal((await api("POST", "/api/todos/undo", { key: todos[0].key })).ok, true);
  assert.deepEqual((await api("GET", "/api/inbox")).todos.filter((x) => x.taskId === t.taskId).map((x) => x.key), [todos[0].key], "Undo puts back the one you ticked");
  assert.equal((await api("POST", "/api/todos/undo", { key: todos[0].key })).status, 400, "an open one has nothing to undo");
  assert.equal((await api("POST", "/api/todos/done", { key: todos[0].key })).ok, true);
  const hash = meta(t.taskId).reportHash;
  // Same asks, new report bytes (the status line changes).
  assert.equal(cli("followup", t.taskId, "stub:report=blocked").code, 0);
  await waitFor(() => meta(t.taskId).reportHash !== hash, 15000, "report rewritten");
  await waitFor(idle(t.taskId), 5000, "idle");
  const after = await api("GET", "/api/inbox");
  assert.deepEqual(after.decisions.filter((x) => x.taskId === t.taskId).map((x) => x.id), [keep.id], "the open ask kept its id; the dismissed ones stayed dismissed");
  assert.ok(!after.todos.some((x) => x.taskId === t.taskId), "a ticked-off to-do stays ticked off");
  const all = JSON.parse(fs.readFileSync(path.join(DATA, "tasks", "decisions.json"), "utf8"));
  assert.equal(all.filter((x) => x.taskId === t.taskId && x.text.startsWith("Q-refile?")).length, 1);
});

test("defer hides a decision until its day; a session's dismissal is no to-do", async () => {
  const t = await spawnTask("two questions", "stub:report=needs-input\nstub:question=First?\nstub:question=Second?");
  await waitFor(statusIs(t.taskId, "needs-input"), 15000);
  const ds = (await api("GET", "/api/inbox")).decisions.filter((x) => x.taskId === t.taskId);
  assert.equal(ds.length, 2);
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  assert.equal(cli("defer", ds[1].id, tomorrow).code, 0);
  const open = (await api("GET", "/api/inbox")).decisions.filter((x) => x.taskId === t.taskId);
  assert.deepEqual(open.map((x) => x.id), [ds[0].id]);

  const u = await spawnTask("session dismiss", "stub:report=needs-input\nstub:question=Drop it?");
  await waitFor(statusIs(u.taskId, "needs-input"), 15000);
  const d = (await api("GET", "/api/inbox")).decisions.find((x) => x.taskId === u.taskId);
  assert.equal(cliAs({ BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: "orchestrator" }, "dismiss", d.id).code, 0);
  assert.ok(!(await api("GET", "/api/inbox")).todos.some((x) => x.taskId === u.taskId), "only what you dismiss becomes a to-do");
  const worker = cliAs({ BRIDGE_TASK_ID: u.taskId }, "todo", "Merge PR 42");
  assert.deepEqual([worker.code, /orchestrator's: put it in your report/.test(worker.err)], [1, true], "a worker's to-dos go in its report");

  const c = cli("status", "--since", "1h");
  assert.equal(c.code, 0, c.err);
  assert.match(c.out, /Waiting on you/);
  assert.match(c.out, /First\?/);
  assert.doesNotMatch(c.out, /Second\?/);
});

test("a report whose sections only say there's nothing files no ask and no to-do", async () => {
  const t = await spawnTask("nothing left", "stub:report=ready-for-review\nstub:question=None left.\nstub:action=N/A\nstub:you=Nothing yet.");
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "reported");
  await waitFor(idle(t.taskId), 5000, "idle");
  assert.match(fs.readFileSync(path.join(DATA, "tasks", t.taskId, "report.md"), "utf8"), /## Open questions\n- None left\.\n[\s\S]*## For you\n- Nothing yet\./, "the report says so");
  const inbox = await api("GET", "/api/inbox");
  assert.deepEqual([...inbox.decisions, ...inbox.todos].filter((x) => x.taskId === t.taskId), []);
});

test("a report's For-you bullets are to-dos in step with its rewrites, each announced once", async () => {
  const bus = await listen();
  try {
    const t = await spawnTask("for you", "stub:noreport");
    await waitFor(idle(t.taskId), 15000, "idle");
    const report = async (...yours) => {
      const hash = meta(t.taskId).reportHash;
      assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: ["stub:report=ready-for-review", ...yours.map((y) => `stub:you=${y}`)].join("\n") })).ok, true);
      await waitFor(() => meta(t.taskId).reportHash !== hash, 15000, "report rewritten");
      await waitFor(idle(t.taskId), 5000, "idle");
      return (await api("GET", "/api/inbox")).todos.filter((x) => x.taskId === t.taskId);
    };
    const first = await report("Rotate the token", "Close the sign-in tabs", "Restart the app");
    assert.deepEqual(first.map((x) => [x.kind, x.text]), [["todo", "Rotate the token"], ["todo", "Close the sign-in tabs"], ["todo", "Restart the app"]]);
    assert.equal((await api("POST", "/api/todos/done", { key: first[2].key })).ok, true);
    const second = await report("rotate  the TOKEN", "Restart the app", "Add the key");
    assert.deepEqual(second.map((x) => [x.key, x.text]), [[first[0].key, "Rotate the token"], [second[1].key, "Add the key"]], "kept as it was, however spaced; dropped and ticked ones gone; one new");
    const third = await report("Close the sign-in tabs");
    assert.deepEqual(third.map((x) => x.text), ["Close the sign-in tabs"], "a bullet the report had dropped comes back");
    const file = JSON.parse(fs.readFileSync(path.join(DATA, "tasks", "todos.json"), "utf8")).filter((x) => x.taskId === t.taskId);
    assert.deepEqual(file.filter((x) => x.dropped).map((x) => x.text), ["Rotate the token", "Close the sign-in tabs", "Add the key"]);
    assert.equal(file.find((x) => x.text === "Restart the app").dropped, undefined, "ticked off, not dropped");
    const told = bus.seen.filter((e) => e.name === "outcome" && e.data.taskId === t.taskId).map((e) => e.data.todos);
    assert.deepEqual(told, [["Rotate the token", "Close the sign-in tabs", "Restart the app"], ["Add the key"], ["Close the sign-in tabs"]], "each new to-do in one outcome's notification, once");
    // A bullet longer than a to-do keeps is still the same one when the rest of the report changes.
    const long = `Rotate ${"every key ".repeat(420)}`.trim();
    const [kept] = (await report(long)).filter((x) => x.text.startsWith("Rotate every key"));
    assert.ok(kept.text.length < long.length, "stored cut");
    assert.deepEqual((await report(long, "Restart the app")).filter((x) => x.text.startsWith("Rotate every key")).map((x) => x.key), [kept.key]);
    const longs = JSON.parse(fs.readFileSync(path.join(DATA, "tasks", "todos.json"), "utf8")).filter((x) => x.taskId === t.taskId && x.text.startsWith("Rotate every key"));
    assert.equal(longs.length, 1, "not dropped and filed again");
  } finally {
    bus.stop();
  }
});

test("the orchestrator's asks and to-dos reach the Inbox; only you answer them, back into its chat", async () => {
  const bus = await listen();
  const orch = { BRIDGE_ROLE: "orchestrator", BRIDGE_TASK_ID: "orchestrator" };
  try {
    const a = cliAs(orch, "ask", "Ship the export fix on Friday?", "Friday (recommended)", "Monday, after QA", "--why", "QA is out on Thursday");
    assert.equal(a.code, 0, a.err);
    const id = /^(d-\S+) asked/.exec(a.out)[1];
    let d = (await api("GET", "/api/inbox")).decisions.find((x) => x.id === id);
    assert.deepEqual([d.taskId, d.from, d.title, d.question, d.detail], ["orchestrator", "orchestrator", "Orchestrator", "Ship the export fix on Friday?", "QA is out on Thursday"]);
    assert.deepEqual(d.options.map((o) => [o.key, o.label, o.recommended]), [["A", "Friday", true], ["B", "Monday, after QA", false]]);
    assert.match(cliAs(orch, "ask", "Ship the export fix on Friday?", "A) Friday (recommended)", "B) Monday, after QA", "--why", "QA is out on Thursday").out, /already asked/, "options it lettered itself aren't lettered twice");
    const todo = cliAs(orch, "todo", "Renew the staging certificate");
    assert.equal(todo.code, 0, todo.err);
    assert.match(cliAs(orch, "todo", "Renew  the staging certificate").out, /already a to-do/);
    const td = (await api("GET", "/api/inbox")).todos.find((x) => x.taskId === "orchestrator");
    assert.deepEqual([td.kind, td.text, td.title], ["todo", "Renew the staging certificate", "Orchestrator"]);
    const items = () => bus.seen.filter((e) => e.name === "item" && e.data.taskId === "orchestrator").map((e) => [e.data.kind, e.data.texts]);
    await waitFor(() => items().length >= 2, 3000, "announced");
    assert.deepEqual(items(), [["question", ["Ship the export fix on Friday?"]], ["todo", ["Renew the staging certificate"]]], "each announced once");

    // A worker files neither: bin/bridge, the server and (policy.test.js) the guard refuse it.
    const w = await spawnTask("not an orchestrator", "stub:noreport");
    assert.equal(cliAs({ BRIDGE_TASK_ID: w.taskId }, "ask", "Ship it?").code, 1);
    for (const [route, body] of [["/api/inbox/ask", { question: "Ship it?" }], ["/api/inbox/todo", { text: "Do it" }]]) {
      assert.equal((await api("POST", route, { ...body, by: w.taskId })).status, 403, `${route} as a worker`);
      assert.equal((await api("POST", route, body)).status, 403, `${route} as nobody`);
    }
    // No session answers it, relay on or not; the orchestrator may only withdraw its own.
    await relay(true);
    try {
      for (const [session, args] of [[orch, ["decide", id, "A) Friday"]], [orch, ["defer", id, "2099-01-01"]], [{ BRIDGE_TASK_ID: w.taskId }, ["decide", id, "A) Friday"]], [{ BRIDGE_TASK_ID: w.taskId }, ["dismiss", id]]]) {
        const r = cliAs(session, ...args);
        assert.deepEqual([r.code, /Alex's to answer, in the Inbox/.test(r.err)], [1, true], args.join(" "));
      }
      await new Promise((res) => setTimeout(res, 500));
      d = (await api("GET", "/api/inbox")).decisions.find((x) => x.id === id);
      assert.equal(d.state, "open", "relay leaves it for you");
    } finally {
      await relay(false);
    }
    // Your pick goes back to the orchestrator's chat.
    assert.equal((await api("POST", `/api/decisions/${id}`, { action: "answer", answer: "A) Friday" })).ok, true);
    const said = await waitFor(async () => ((await api("GET", "/api/runs/orchestrator")).run.messages || []).find((m) => m.role === "harness" && m.text.includes("A) Friday")), 10000, "the answer in its chat");
    assert.match(said.text, /^\[harness\] Alex answered in the Inbox:\n"""\nShip the export fix on Friday\?/);
    assert.doesNotMatch(said.text, /update your report/);
    await waitFor(idle("orchestrator"), 10000, "its turn ends");
    const withdraw = cliAs(orch, "ask", "Keep the old route?");
    const wid = /^(d-\S+) asked/.exec(withdraw.out)[1];
    assert.equal(cliAs(orch, "dismiss", wid).code, 0, "withdrawn: you answered in its chat");
    assert.ok(!(await api("GET", "/api/inbox")).todos.some((x) => x.decisionId === wid), "a session's dismissal is no to-do");
    assert.equal((await api("POST", "/api/todos/done", { key: td.key })).ok, true);
  } finally {
    bus.stop();
  }
});

test("an ask you deferred is still the one ask: the orchestrator asking again files nothing new", async () => {
  const ask = () => api("POST", "/api/inbox/ask", { by: "orchestrator", question: "Rename the export button?" });
  const first = await ask();
  assert.equal(first.duplicate, false);
  assert.equal((await api("POST", `/api/decisions/${first.decision.id}`, { action: "defer", answer: "2099-01-01" })).ok, true);
  const again = await ask();
  assert.deepEqual([again.duplicate, again.decision.id], [true, first.decision.id]);
  assert.equal((await api("POST", `/api/decisions/${first.decision.id}`, { action: "todo" })).ok, true);
  assert.equal((await api("POST", "/api/todos/done", { key: `dismissed:${first.decision.id}` })).ok, true);
});

test("a chat without a report that ends its turn asking you shows as needing you, until it moves on", async () => {
  const bus = await listen();
  try {
    // A worker has a report for that: its question in chat files nothing.
    const w = await spawnTask("worker asks", "stub:noreport\nstub:say=Should I keep going?");
    await waitFor(statusIs(w.taskId, "idle"), 15000, "idle");
    await waitFor(idle(w.taskId), 5000);
    assert.ok(!(await api("GET", "/api/inbox")).decisions.some((x) => x.taskId === w.taskId));

    // An imported chat does.
    const t = await spawnTask("imported", "stub:noreport");
    await waitFor(idle(t.taskId), 15000, "idle");
    const file = path.join(DATA, "tasks", t.taskId, "meta.json");
    fs.writeFileSync(file, JSON.stringify({ ...meta(t.taskId), imported: { agent: "claude", id: "x" } }));
    const turn = async (text, status) => {
      assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text })).ok, true);
      await waitFor(statusIs(t.taskId, status), 15000, status);
      await waitFor(idle(t.taskId), 5000);
      return (await api("GET", "/api/inbox")).decisions.filter((x) => x.taskId === t.taskId);
    };
    const asks = await turn("stub:say=Done: the export keeps its last page.\\n\\nDecisions for you:\\n1. Merge it now?\\n2. Backport it to v2?\\n\\nThe branch is pushed.", "needs-input");
    assert.deepEqual(asks.map((x) => [x.from, x.question, x.detail]), [["chat", "Decisions for you", "1. Merge it now?\n2. Backport it to v2?"]]);
    assert.ok((await api("GET", "/api/runs")).runs.find((r) => r.runId === t.taskId).task.status === "needs-input", "on the board as needing you");
    const r = cliAs({ BRIDGE_TASK_ID: t.taskId }, "decide", asks[0].id, "yes");
    assert.equal(r.code, 1, "a session doesn't answer it");
    const items = bus.seen.filter((e) => e.name === "item" && e.data.taskId === t.taskId);
    assert.deepEqual(items.map((e) => [e.data.kind, e.data.title, e.data.texts]), [["question", "imported", ["Decisions for you"]]], "announced once");

    // Your answer goes back as its next message; that turn supersedes nothing else.
    assert.equal((await api("POST", `/api/decisions/${asks[0].id}`, { action: "answer", answer: "Merge it, no backport" })).ok, true);
    await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.some((m) => m.role === "harness" && /answered in the Inbox:[\s\S]*Merge it, no backport$/.test(m.text)), 10000, "the answer in the chat");
    await waitFor(idle(t.taskId), 10000);
    // A last paragraph that asks; then a turn you start some other way moves it on.
    const next = await turn("stub:say=Merged.\\n\\nWant me to tag a release?", "needs-input");
    assert.deepEqual(next.map((x) => x.question), ["Want me to tag a release?"]);
    const done = await turn("stub:say=Here is the changelog.", "ready-for-review");
    assert.deepEqual(done, [], "its next turn superseded the ask; this one asks nothing");
  } finally {
    bus.stop();
  }
});

test("Summary hands the orchestrator the catch-up in one turn", async () => {
  assert.equal((await api("POST", "/api/brief", { since: "soon", orchestrator: "orchestrator" })).status, 400);
  await waitFor(idle("orchestrator"), 15000, "orchestrator idle");
  const out = await api("POST", "/api/brief", { since: "1h", orchestrator: "orchestrator" });
  assert.equal(out.runId, "orchestrator");
  const msg = await waitFor(async () => (await api("GET", "/api/runs/orchestrator")).run.messages.find((m) => m.role === "relay" && m.text.startsWith("[harness] BRIEF")), 10000, "brief turn");
  for (const h of ["## Waiting on you", "## To-dos", "## Workers", "## What happened (last 1h)"]) assert.ok(msg.text.includes(h), h);
  assert.doesNotMatch(msg.text, /Slack, not started/, "nothing watches Slack");
  assert.match(msg.text, /First\?/, "the open question is in it");
});

test("Summary marks what each live worker is doing", async () => {
  const t = await spawnTask("busy worker", "stub:wait=5\nstub:report=ready-for-review");
  await waitFor(async () => (await api("GET", "/api/tasks")).tasks.some((x) => x.id === t.taskId && x.tool === "Bash"), 10000, "worker in a Bash call");
  await api("POST", "/api/brief", { since: "1h", orchestrator: "orchestrator" });
  const msg = await waitFor(async () => (await api("GET", "/api/runs/orchestrator")).run.messages.findLast((m) => m.role === "relay" && m.text.includes(t.taskId)), 15000, "brief turn");
  assert.ok(msg.text.includes(`- ${t.taskId} [working, live: Bash] busy worker`), msg.text);
  assert.match(msg.text, /where each live worker stands/);
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000);
  await waitFor(idle(t.taskId), 5000);
  await api("POST", `/api/runs/${t.taskId}/archive`, {});
});

test("an orchestrator's Summary and Explain cover only its scope: its project, or every project for Default's", async () => {
  const repoAt = (name) => {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir, { recursive: true });
    for (const args of [["init", "-q", "-b", "main"], ["config", "user.email", "t@example.com"], ["config", "user.name", "t"], ["config", "commit.gpgsign", "false"]]) git(args, dir);
    fs.writeFileSync(path.join(dir, "README.md"), `${name}\n`);
    git(["add", "."], dir);
    git(["commit", "-q", "-m", "init"], dir);
    return dir;
  };
  const projA = (await api("GET", "/api/projects")).projects.find((p) => p.path === REPO);
  const projB = (await api("POST", "/api/projects", { path: repoAt("scope-b") })).project;
  const loose = repoAt("scope-loose");
  const orchA = (await api("POST", `/api/projects/${projA.id}/orchestrator`, {})).runId;
  const orchB = (await api("POST", `/api/projects/${projB.id}/orchestrator`, {})).runId;
  const task = async (repo, title) => {
    const r = await api("POST", "/api/tasks", { repo, title, brief: "x", start: false });
    assert.equal(r.ok, true, r.error);
    return r.taskId;
  };
  const a1 = await task(REPO, "SCOPE-A1 first in A");
  const a2 = await task(REPO, "SCOPE-A2 sibling in A");
  const b1 = await task(projB.path, "SCOPE-B1 in B");
  const d1 = await task(loose, "SCOPE-D1 in Default");
  for (const [by, text] of [[orchA, "SCOPE-TODO-A"], [orchB, "SCOPE-TODO-B"], ["orchestrator", "SCOPE-TODO-D"]]) assert.equal((await api("POST", "/api/inbox/todo", { by, text })).ok, true);
  const projectOf = async (id) => (await api("GET", "/api/runs")).runs.find((r) => r.runId === id).project;
  assert.deepEqual([await projectOf(a1), await projectOf(b1), await projectOf(d1)], [projA.id, projB.id, "default"]);

  // Refused, never widened to every project: unknown or malformed orchestrators, both or neither target.
  for (const body of [{ orchestrator: "orchestrator-nope" }, { orchestrator: "orchestrator-default" }, { orchestrator: "nope" }, { orchestrator: a1 }, { orchestrator: orchA, runId: a1 }, {}, { runId: orchA }, { runId: "nope" }]) {
    for (const route of ["/api/brief", "/api/explain"]) assert.equal((await api("POST", route, { since: "1h", ...body })).status, 400, `${route} ${JSON.stringify(body)}`);
  }

  const marks = ["SCOPE-A1", "SCOPE-A2", "SCOPE-B1", "SCOPE-D1", "SCOPE-TODO-A", "SCOPE-TODO-B", "SCOPE-TODO-D"];
  const sees = (text) => marks.filter((m) => text.includes(m));
  const asked = async (orch, route, head, since) => {
    await waitFor(idle(orch), 20000, `${orch} idle`);
    const before = (await api("GET", `/api/runs/${orch}`)).run.messages.length;
    const out = await api("POST", route, { orchestrator: orch, since });
    assert.equal(out.runId, orch, out.error);
    const msg = await waitFor(async () => (await api("GET", `/api/runs/${orch}`)).run.messages.slice(before).find((m) => m.role === "relay" && m.text.startsWith(head)), 10000, `${route} turn in ${orch}`);
    return msg.text;
  };
  const briefA = await asked(orchA, "/api/brief", "[harness] BRIEF", "61m");
  assert.deepEqual(sees(briefA), ["SCOPE-A1", "SCOPE-A2", "SCOPE-TODO-A"], briefA);
  assert.match(briefA, new RegExp(`Summary of the ${projA.name} project over the last 61m`));
  assert.ok(!briefA.includes(b1) && !briefA.includes(d1), "no other project's chat ids");
  const briefB = await asked(orchB, "/api/brief", "[harness] BRIEF", "62m");
  assert.deepEqual(sees(briefB), ["SCOPE-B1", "SCOPE-TODO-B"], briefB);
  const briefD = await asked("orchestrator", "/api/brief", "[harness] BRIEF", "63m");
  assert.deepEqual(sees(briefD), marks, "Default's covers every project");
  assert.match(briefD, /Summary of every project over the last 63m/);

  const explainA = await asked(orchA, "/api/explain", "[harness] EXPLAIN");
  assert.deepEqual(sees(explainA), ["SCOPE-A1", "SCOPE-A2"], explainA);
  assert.match(explainA, new RegExp(`explain the work in the ${projA.name} project in plain language`));
  const explainB = await asked(orchB, "/api/explain", "[harness] EXPLAIN");
  assert.deepEqual(sees(explainB), ["SCOPE-B1"], explainB);
  const explainD = await asked("orchestrator", "/api/explain", "[harness] EXPLAIN");
  assert.deepEqual(sees(explainD), ["SCOPE-A1", "SCOPE-A2", "SCOPE-B1", "SCOPE-D1"]);

  // A Default-project worker's own pair asks only itself; no orchestrator hears of it.
  const before = (await api("GET", "/api/runs/orchestrator")).run.messages.length;
  assert.equal((await api("POST", "/api/brief", { runId: d1 })).runId, d1);
  assert.equal((await api("POST", "/api/explain", { runId: d1 })).runId, d1);
  await waitFor(async () => {
    const m = (await api("GET", `/api/runs/${d1}`)).run.messages.filter((x) => x.role === "user").map((x) => x.text);
    return m.some((t) => /^Where does your work stand\?/.test(t)) && m.some((t) => /^Explain this chat to me in plain language/.test(t));
  }, 10000, "the worker's own Summary and Explain");
  assert.equal((await api("GET", "/api/runs/orchestrator")).run.messages.length, before, "Default's orchestrator isn't asked");

  // `bridge catchup` (`GET /api/catchup`) is unchanged: every project's.
  const todos = JSON.stringify((await api("GET", "/api/catchup?since=1h")).todos);
  assert.ok(["SCOPE-TODO-A", "SCOPE-TODO-B", "SCOPE-TODO-D"].every((m) => todos.includes(m)), todos);
  for (const id of [a1, a2, b1, d1]) await api("POST", `/api/runs/${id}/archive`, {});
  for (const orch of [orchA, orchB, "orchestrator"]) await waitFor(idle(orch), 20000, `${orch} idle`);
});

test("in a chat, Explain and Summary ask that chat itself, as your message", async () => {
  const t = await spawnTask("explain yourself", "x", { start: false });
  assert.equal((await api("POST", "/api/brief", { runId: "orchestrator" })).status, 400, "an orchestrator's Summary is its catch-up");
  assert.equal((await api("POST", "/api/brief", { runId: "nope" })).status, 400, "no such chat");
  assert.equal((await api("POST", "/api/explain", { runId: "orchestrator" })).status, 400, "an orchestrator isn't explained");
  const said = (re) => waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.find((m) => m.role === "user" && re.test(m.text)), 10000, "the chat's own message");
  assert.equal((await api("POST", "/api/explain", { runId: t.taskId })).runId, t.taskId);
  const plain = await said(/^Explain this chat to me in plain language\. In this order: 1\. What it is/);
  assert.ok(plain.text.includes("5. Open questions"), plain.text);
  assert.equal((await api("POST", "/api/brief", { runId: t.taskId, since: "soon" })).runId, t.taskId, "one chat has no window");
  await said(/^Where does your work stand\? In a few lines: what's done, what's in flight, what's waiting on me, and the links/);
  const skill = path.join(ENV.BRIDGE_MCP_HOME, ".claude", "skills", "explain");
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, "SKILL.md"), "---\nname: explain\n---\nExplain $ARGUMENTS.\n");
  try {
    await api("POST", "/api/explain", { runId: t.taskId });
    await said(/^\/explain$/);
  } finally {
    fs.rmSync(skill, { recursive: true, force: true });
  }
  const orch = (await api("GET", "/api/runs/orchestrator")).run.messages;
  assert.ok(!orch.some((m) => /explain yourself|Where does your work stand/.test(m.text || "")), "the orchestrator isn't asked");
  await waitFor(idle(t.taskId), 20000, "chat idle");
  await api("POST", `/api/runs/${t.taskId}/archive`, {});
});

test("no report: an answer ends quietly; changed code gets one nudge, then idle-without-report", async () => {
  const q = await spawnTask("a question", "stub:noreport");
  await waitFor(statusIs(q.taskId, "idle"), 15000, "idle after an answer");
  await waitFor(idle(q.taskId), 5000);
  const qrun = (await api("GET", `/api/runs/${q.taskId}`)).run;
  assert.ok(!qrun.messages.some((m) => m.role === "harness"), "no nudge for a turn that changed nothing");
  assert.ok(!qrun.messages.some((m) => m.role === "user" && /\*\*Brief\*\*/.test(m.text)), "the brief shows as the plain request");

  const a = await spawnTask("silent", "stub:noreport\nstub:edit");
  await waitFor(statusIs(a.taskId, "idle-without-report"), 15000, "idle-without-report");
  const run = (await api("GET", `/api/runs/${a.taskId}`)).run;
  assert.equal(run.messages.filter((m) => m.role === "harness" && /haven't written/.test(m.text)).length, 1, "nudged exactly once");

  const b = await spawnTask("forgetful", "stub:noreport\nstub:edit\nstub:report-on-nudge");
  await waitFor(statusIs(b.taskId, "ready-for-review"), 15000, "report after nudge");
});

test("a follow-up on a chat with a report isn't nudged to rewrite it", async () => {
  const t = await spawnTask("explain", "stub:report=ready-for-review");
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000);
  await waitFor(idle(t.taskId), 5000);
  const r = await api("POST", `/api/runs/${t.taskId}/followup`, { text: "what does it mean? stub:noreport" });
  assert.equal(r.ok, true, r.error);
  await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "assistant" && m.state === "done").length >= 2, 15000, "follow-up done");
  await waitFor(idle(t.taskId), 5000);
  await new Promise((res) => setTimeout(res, 500));
  const run = (await api("GET", `/api/runs/${t.taskId}`)).run;
  assert.ok(!run.messages.some((m) => m.role === "harness"), "no nudge");
  assert.equal(meta(t.taskId).status, "ready-for-review");
  // Only the resumed turn waits for MCP servers, so their tools aren't dropped and re-added.
  const waits = fs.readFileSync(ENV.STUB_LOG, "utf8").trim().split("\n").map(JSON.parse).filter((l) => l.argv && l.env.BRIDGE_TASK_ID === t.taskId).map((l) => l.env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS);
  assert.deepEqual(waits, [undefined, "30000"]);
});

test("relay off: a worker's outcome stays with you; on: it goes to its project's orchestrator, not Default's", async () => {
  const project = (await api("GET", "/api/projects")).projects.find((p) => p.path === REPO);
  const relayed = async (orch, id) => (((await api("GET", `/api/runs/${orch}`)).run || {}).messages || []).some((m) => m.role === "relay" && m.text.includes(id));
  const off = await spawnTask("mine", "stub:report=needs-input\nstub:question=Which?");
  await waitFor(statusIs(off.taskId, "needs-input"), 15000);
  await new Promise((res) => setTimeout(res, 800));
  assert.ok(!(await relayed(`orchestrator-${project.id}`, off.taskId)), "relay off: not relayed");
  await relay(true);
  try {
    const on = await spawnTask("mine too", "stub:report=needs-input\nstub:question=Which one?");
    await waitFor(() => relayed(`orchestrator-${project.id}`, on.taskId), 15000, "a worker you started is relayed");
    assert.ok(!(await relayed("orchestrator", on.taskId)), "not to Default's orchestrator");
  } finally {
    await relay(false);
  }
});
