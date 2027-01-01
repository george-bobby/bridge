/**
 * Subagents and background work: tasks, messages while it runs, Codex terminals, /loop.
 * End to end on test/rig.js: a real server, a scratch repo, the stub agent.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");

const PORT = 28200 + Math.floor(Math.random() * 198);
const { ENV, api, waitFor, statusIs, idle, spawnTask, stubLines, argvOf, messagesOf, resultOut, replies, release } = require("./rig")(PORT);

test("the GitHub feed as every gh account or one: ?account, Settings' default, unknown logins refused", async () => {
  const logins = (await api("GET", "/api/github/accounts")).accounts.map((a) => a.login);
  assert.deepEqual(logins, ["alex", "alex-work"]);
  const all = await api("GET", "/api/sources/pulls?refresh=1");
  assert.deepEqual([all.login, all.accounts], ["", ["alex", "alex-work"]], "every account by default");
  assert.equal((await api("GET", "/api/sources/pulls?account=alex-work")).login, "alex-work");
  const bad = await api("GET", "/api/sources/pulls?account=mallory");
  assert.equal(bad.status, 400);
  assert.match(bad.error, /isn't logged in to mallory/);
  assert.equal((await api("POST", "/api/config", { harness: { githubAccount: "mallory" } })).status, 400, "only an account gh holds");
  assert.equal((await api("POST", "/api/config", { harness: { githubAccount: "alex-work" } })).config.harness.githubAccount, "alex-work");
  assert.equal((await api("GET", "/api/sources/pulls")).login, "alex-work", "Settings' pick is the default");
  assert.equal((await api("GET", `/api/sources/pulls?account=${encodeURIComponent("*")}`)).login, "", "the page can still read them all");
  assert.equal((await api("POST", "/api/config", { harness: { githubAccount: "" } })).config.harness.githubAccount, "");
  assert.equal((await api("GET", "/api/sources/pulls")).login, "");
});

test("subagents and background commands become tasks, apart from the parent's steps", async () => {
  const t = await spawnTask("tasky", "stub:tasks\nstub:report=ready-for-review");
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "report");
  await waitFor(idle(t.taskId), 10000, "idle");
  const run = (await api("GET", `/api/runs/${t.taskId}`)).run;
  const m = run.messages.find((x) => x.role === "assistant" && x.tasks);
  assert.ok(m, "a message carries the tasks");
  const agent = m.tasks.find((x) => x.id === "a1");
  assert.equal(agent.type, "agent");
  assert.equal(agent.subagentType, "Explore");
  assert.equal(agent.status, "completed");
  assert.equal(agent.tokens, 1500);
  assert.equal(agent.summary, "Two files: a.txt, b.txt");
  assert.deepEqual(agent.steps.map((x) => x.kind), ["tool", "text"]);
  assert.equal(agent.steps[0].result, "a.txt\nb.txt");
  // The subagent's own `ls` is its step, not the parent's.
  assert.ok(!m.steps.some((x) => x.id === "tu-sub"));
  assert.ok(m.steps.some((x) => x.id === "tu-agent"));
  const bg = m.tasks.find((x) => x.id === "bg1");
  assert.equal(bg.type, "bash");
  assert.equal(bg.background, true);
  assert.equal(bg.command, "npm run build");
  assert.equal(bg.status, "completed");
  const out = await api("GET", `/api/runs/${t.taskId}/tasks/bg1/output`);
  assert.equal(out.text, "building...\ndone\n");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/tasks/bg1/stop`)).status, 409, "a finished task can't be stopped");
  assert.equal((await api("GET", `/api/runs/${t.taskId}/tasks/nope/output`)).status, 404);
});

test("a background command that outlives the turn keeps the session's stdin: it can be stopped, and the turn it starts can still ask", async () => {
  // Outside Bypass, so the ticket write its later turn makes asks you (on Bypass nothing would).
  const t = await spawnTask("outlived", "stub:background=3\nstub:report=ready-for-review", { mode: "acceptEdits" });
  const reply = async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((x) => x.role === "assistant").pop();
  await waitFor(async () => {
    const m = await reply();
    return m.state === "done" && (m.tasks || []).some((x) => x.id === "bg2" && x.status === "running");
  }, 10000, "the turn's result, its command still running");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/tasks/bg2/stop`)).ok, true);
  await waitFor(() => stubLines(t.taskId).some((l) => l.control && l.control.subtype === "stop_task" && l.control.task_id === "bg2"), 5000, "stop_task reaching the session");
  const ask = await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.pendingAsk, 10000, "the later turn's ask");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/answer`, { askId: ask.id, behavior: "allow" })).ok, true);
  await waitFor(idle(t.taskId), 10000, "the session ending after that turn");
  const steps = JSON.stringify((await reply()).steps);
  assert.ok(steps.includes("answer: allow"), steps);
  assert.ok(!steps.includes("Stream closed"), steps);
});

test("a message sent while the session only waits on its background command is a turn of its own at once; the command ending in it is read by Claude's next turn, which can still ask", async () => {
  const t = await spawnTask("steer-wait", "stub:background=60\nstub:report=ready-for-review", { mode: "acceptEdits" });
  await waitFor(resultOut(t.taskId), 10000, "the turn's result, its command still running");
  const r = await api("POST", `/api/runs/${t.taskId}/followup`, { text: "is it merged yet?", mode: "steer" });
  assert.equal(r.started, true, "the waiting session takes the message now, not the queue");
  const ask = await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.pendingAsk, 10000, "the ask of the turn that reads the command");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/answer`, { askId: ask.id, behavior: "allow" })).ok, true);
  await waitFor(idle(t.taskId), 10000, "the session ending after that turn");
  const msgs = await messagesOf(t.taskId);
  const u = msgs.findIndex((m) => m.role === "user" && m.text === "is it merged yet?");
  assert.ok(u > 0, "the message is its own, in the transcript");
  const [mine, own] = [msgs[u + 1], msgs[u + 2]];
  assert.equal(mine.role, "assistant");
  assert.equal(mine.state, "done");
  assert.ok(mine.steps.some((s) => s.kind === "text" && /^Steered: [\s\S]*is it merged yet\?$/.test(s.text)), JSON.stringify(mine.steps));
  assert.equal(own.role, "assistant");
  assert.equal(own.label, "background", "the turn Claude started by itself has a reply of its own");
  assert.equal(own.state, "done");
  assert.ok(JSON.stringify(own.steps).includes("answer: allow"));
  assert.ok(!JSON.stringify(msgs).includes("Stream closed"));
  const holders = msgs.filter((m) => (m.tasks || []).some((x) => x.id === "bg2"));
  assert.equal(holders.length, 1, "one record, on the reply that started the command");
  assert.equal(holders[0].tasks.find((x) => x.id === "bg2").status, "completed");
  assert.equal(argvOf(t.taskId).length, 1, "every turn ran in the one process");
});

test("a waiting session takes one message at a time: the next one sent before its turn starts queues behind it", async () => {
  const t = await spawnTask("two at once", "stub:background=60\nstub:report=ready-for-review", { mode: "acceptEdits" });
  await waitFor(resultOut(t.taskId), 10000, "the turn's result, its command still running");
  const [a, b] = await Promise.all([api("POST", `/api/runs/${t.taskId}/followup`, { text: "first" }), api("POST", `/api/runs/${t.taskId}/followup`, { text: "second" })]);
  assert.ok(a.message && !a.queued, "the first goes in");
  assert.equal(b.queued, true, "the second waits for the first's turn");
  await waitFor(async () => (await messagesOf(t.taskId)).filter((m) => m.role === "assistant").length >= 3, 15000, "both answered");
  await api("POST", `/api/runs/${t.taskId}/stop`);
  await waitFor(idle(t.taskId), 10000, "stopped");
  const replies = (await messagesOf(t.taskId)).filter((m) => m.role === "assistant");
  assert.ok(!replies.some((m) => m.state === "running"), JSON.stringify(replies.map((m) => m.state)));
});

test("queue and interrupt-and-send while background work runs: the message goes in at the turn's end, or now, in the same process, and the work runs on", async () => {
  const q = await spawnTask("queue-wait", "stub:background=60\nstub:wait=3\nstub:report=ready-for-review", { mode: "acceptEdits" });
  await waitFor(async () => (await messagesOf(q.taskId)).some((m) => (m.tasks || []).some((x) => x.id === "bg2")), 10000, "the command started");
  const r = await api("POST", `/api/runs/${q.taskId}/followup`, { text: "after this turn", mode: "queue" });
  assert.equal(r.queued, true, "mid-turn, a queued message waits for the turn");
  const ask = await waitFor(async () => (await api("GET", `/api/runs/${q.taskId}`)).run.pendingAsk, 15000, "the ask after the queued message's turn");
  const current = (await messagesOf(q.taskId)).findLast((m) => m.role === "assistant");
  assert.deepEqual((await api("GET", "/api/state")).jobs.turns[q.taskId], { id: current.id, agent: "claude" }, "reconnect sees the new reply in the same process");
  await api("POST", `/api/runs/${q.taskId}/answer`, { askId: ask.id, behavior: "allow" });
  await waitFor(idle(q.taskId), 10000, "the session ending");
  let msgs = await messagesOf(q.taskId);
  assert.equal(msgs.filter((m) => m.role === "assistant")[0].state, "done", "the turn it waited for ended first");
  const u = msgs.findIndex((m) => m.role === "user" && m.text === "after this turn");
  assert.ok(u > 0 && msgs[u + 1].role === "assistant" && JSON.stringify(msgs[u + 1].steps).includes("Steered:"), "its own turn, before the command's");
  assert.equal(argvOf(q.taskId).length, 1, "taken by the same process, not after it");

  const i = await spawnTask("interrupt-wait", "stub:background=60\nstub:wait=30\nstub:report=ready-for-review", { mode: "acceptEdits" });
  await waitFor(async () => (await messagesOf(i.taskId)).some((m) => (m.tasks || []).some((x) => x.id === "bg2")), 10000, "the command started");
  assert.equal((await api("POST", `/api/runs/${i.taskId}/followup`, { text: "do this instead", mode: "interrupt" })).interrupted, true);
  const ask2 = await waitFor(async () => (await api("GET", `/api/runs/${i.taskId}`)).run.pendingAsk, 15000, "the ask after the interrupt's message");
  assert.ok(stubLines(i.taskId).some((l) => l.control && l.control.subtype === "interrupt" && l.control.spare_background_tasks === true), "an interrupt, not a kill");
  await api("POST", `/api/runs/${i.taskId}/answer`, { askId: ask2.id, behavior: "allow" });
  await waitFor(idle(i.taskId), 10000, "the session ending");
  msgs = await messagesOf(i.taskId);
  const first = msgs.filter((m) => m.role === "assistant")[0];
  assert.equal(first.state, "stopped", "the interrupted turn ends as stopped");
  assert.equal(first.error, undefined);
  assert.equal(first.tasks.find((x) => x.id === "bg2").status, "completed", "its background command ran on");
  assert.ok(msgs.some((m) => m.role === "user" && m.text === "do this instead"));
  assert.equal(argvOf(i.taskId).length, 1);
});

test("a Codex background terminal keeps its app server: a message goes into it as the next turn, and the terminal's end is reported", async () => {
  const t = await spawnTask("codex terminal", "stub:bgterm=4", { opts: { agent: "codex" } });
  await waitFor(async () => {
    const m = (await messagesOf(t.taskId)).find((x) => x.role === "assistant");
    return m && m.state === "done" && (m.tasks || []).some((x) => x.id === "ex1" && x.status === "running" && x.type === "bash" && x.background);
  }, 10000, "the turn done, its terminal running");
  const jobs = (await api("GET", "/api/state")).jobs;
  assert.ok(jobs.running.includes(t.taskId), "the app server stays for its terminal");
  assert.equal(jobs.turns[t.taskId], undefined, "reopening the chat shows Send while only the terminal runs");
  const r = await api("POST", `/api/runs/${t.taskId}/followup`, { text: "and then?" });
  assert.ok(r.message && !r.queued, "a message goes into it, not the queue");
  await waitFor(idle(t.taskId), 15000, "the app server gone once the terminal ended");
  const msgs = await messagesOf(t.taskId);
  const u = msgs.findIndex((m) => m.role === "user" && m.text === "and then?");
  assert.ok(u > 0 && msgs[u + 1].role === "assistant" && msgs[u + 1].state === "done");
  const holders = msgs.filter((m) => (m.tasks || []).some((x) => x.id === "ex1"));
  assert.equal(holders.length, 1);
  assert.equal(holders[0].tasks.find((x) => x.id === "ex1").status, "completed");
  assert.equal(argvOf(t.taskId).length, 1, "both turns in one app server");
  assert.equal(stubLines(t.taskId).filter((l) => l.rpc === "turn/start").length, 2);
  const prompts = stubLines(t.taskId).filter((l) => typeof l.prompt === "string").map((l) => l.prompt);
  assert.match(prompts[0], /BYPASS/);
  assert.doesNotMatch(prompts[1], /BYPASS/, "the session already heard it's on Bypass");
});

test("a Codex background terminal's output is its task's to tail, and Stop ends just that terminal through Codex", async () => {
  const t = await spawnTask("codex terminal stop", "stub:bgterm=30", { opts: { agent: "codex" } });
  const task = async () => ((await messagesOf(t.taskId)).find((x) => x.role === "assistant").tasks || []).find((x) => x.id === "ex1");
  await waitFor(async () => {
    const o = await api("GET", `/api/runs/${t.taskId}/tasks/ex1/output`);
    return o.text === "bg-started\nbg-later\n";
  }, 10000, "what it said before and after its turn ended");
  assert.equal((await task()).status, "running");
  assert.ok((await api("POST", `/api/runs/${t.taskId}/tasks/ex1/stop`)).ok);
  await waitFor(async () => (await task()).status === "stopped", 10000, "ended by Codex's terminate, as stopped");
  assert.equal(stubLines(t.taskId).filter((l) => l.rpc === "thread/backgroundTerminals/terminate").length, 1);
  await waitFor(idle(t.taskId), 15000, "the app server gone once its terminal was");
});

test("a chat tuned otherwise while its process waits on a terminal queues for a new process", async () => {
  await api("GET", "/api/agents"); // the catalog its windows come from, as the app's picker loads it
  const t = await spawnTask("codex retuned", "stub:bgterm=3", { opts: { agent: "codex", agentModel: "gpt-6-luna" } });
  await waitFor(async () => {
    const m = (await messagesOf(t.taskId)).find((x) => x.role === "assistant");
    return m && m.state === "done" && (m.tasks || []).some((x) => x.id === "ex1" && x.status === "running");
  }, 10000, "the turn done, its terminal running");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/opts`, { opts: { window: "standard" } })).ok, true);
  const r = await api("POST", `/api/runs/${t.taskId}/followup`, { text: "in the standard window" });
  assert.equal(r.queued, true, "not into the process launched on the largest window");
  await waitFor(() => argvOf(t.taskId).length === 2, 15000, "a new app server for it");
  await waitFor(idle(t.taskId), 15000, "idle");
  const [first, second] = argvOf(t.taskId).map((a) => a.find((x) => /^model_context_window=/.test(x)));
  assert.notEqual(first, second);
});

test("steers Codex refuses, its turn over first, go in together as the next turn, in the order sent", async () => {
  const t = await spawnTask("codex late steer", "stub:wait=30\nstub:steerlate", { opts: { agent: "codex" } });
  await waitFor(() => fs.existsSync(ENV.STUB_LOG) && stubLines(t.taskId).some((l) => l.rpc === "turn/start"), 10000, "the turn running");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "one more thing", mode: "steer" })).steered, true);
  await api("POST", `/api/runs/${t.taskId}/followup`, { text: "and another", mode: "steer" });
  await waitFor(() => stubLines(t.taskId).some((l) => typeof l.prompt === "string" && l.prompt.includes("and another")), 20000, "the refused steers sent as turns");
  release(t.taskId);
  await waitFor(idle(t.taskId), 15000, "idle");
  const prompts = stubLines(t.taskId).filter((l) => typeof l.prompt === "string").map((l) => l.prompt);
  const both = prompts.find((p) => p.includes("and another"));
  assert.ok(both.indexOf("one more thing") >= 0 && both.indexOf("one more thing") < both.indexOf("and another"), prompts.join(" | "));
  const msgs = await messagesOf(t.taskId);
  const replies = msgs.filter((m) => m.role === "assistant");
  assert.ok(replies.length >= 2 && replies.every((m) => m.state === "done"), JSON.stringify(replies.map((m) => m.state)));
  assert.equal(replies[0].steps.find((x) => x.kind === "steer").state, "unread");
  assert.ok(msgs.some((m) => m.role === "user" && (m.parts || []).map((p) => p.text).join("|") === "one more thing|and another"), "one turn for both");
});

test("resumed, Claude settles what the last process left before reading the prompt: no stray task, and the turn can still ask", async () => {
  const t = await spawnTask("resume-left", "stub:background=60", { mode: "acceptEdits" });
  await waitFor(resultOut(t.taskId), 10000, "the command running");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/stop`)).ok, true);
  await waitFor(idle(t.taskId), 10000, "stopped");
  assert.equal((await messagesOf(t.taskId)).find((m) => (m.tasks || []).length).tasks.find((x) => x.id === "bg2").status, "stopped");
  await api("POST", `/api/runs/${t.taskId}/followup`, { text: "stub:resume-notice=bg2\nstub:ask" });
  const ask = await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.pendingAsk, 10000, "the turn's ask, stdin still open");
  await api("POST", `/api/runs/${t.taskId}/answer`, { askId: ask.id, behavior: "allow" });
  await waitFor(idle(t.taskId), 10000, "done");
  const msgs = await messagesOf(t.taskId);
  const holders = msgs.filter((m) => (m.tasks || []).some((x) => x.id === "bg2"));
  assert.equal(holders.length, 1, "no second record (an unnamed Subagent) on the new reply");
  assert.match(holders[0].tasks.find((x) => x.id === "bg2").summary || "", /previous session ended/);
  const last = msgs.filter((m) => m.role === "assistant").pop();
  assert.equal(last.state, "done");
  assert.ok(JSON.stringify(last.steps).includes("answer: allow"));
});

test("AskUserQuestion and ExitPlanMode reach you while a background command runs, before the turn's result and after it, in a resumed session too", async () => {
  const t = await spawnTask("asks-bg", "stub:background=60");
  await waitFor(resultOut(t.taskId), 10000, "the command running");
  await api("POST", `/api/runs/${t.taskId}/stop`);
  await waitFor(idle(t.taskId), 10000, "stopped");
  // Resumed (Claude settles the last process's task first), the turn starts a command, then asks: before its result.
  await api("POST", `/api/runs/${t.taskId}/followup`, { text: "stub:resume-notice=bg2\nstub:background=2,bg3\nstub:ask=question\nstub:after=plan" });
  const pending = (tool) => waitFor(async () => {
    const a = (await api("GET", `/api/runs/${t.taskId}`)).run.pendingAsk;
    return a && a.tool === tool && a;
  }, 10000, `${tool} waiting for you`);
  const q = await pending("AskUserQuestion");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/answer`, { askId: q.id, behavior: "allow", answers: { "Which store?": "Postgres" } })).ok, true);
  // After the result the command ends, and the turn Claude starts by itself asks for a plan's approval.
  const p = await pending("ExitPlanMode");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/answer`, { askId: p.id, behavior: "allow" })).ok, true);
  await waitFor(idle(t.taskId), 10000, "done");
  const said = JSON.stringify(await messagesOf(t.taskId));
  assert.match(said, /answer: allow answers: \{\\"Which store\?\\":\\"Postgres\\"\}/);
  assert.equal((said.match(/answer: allow/g) || []).length, 2);
  assert.ok(!said.includes("Stream closed"), said);
});

test("a /loop's scheduled prompt fires in the same process: stdin stays open for it, and it gets a reply of its own", async () => {
  const t = await spawnTask("looped", "stub:loop=3\nstub:report=ready-for-review");
  await waitFor(async () => (await messagesOf(t.taskId)).filter((m) => m.role === "assistant").length >= 2, 15000, "the scheduled turn");
  await waitFor(idle(t.taskId), 10000, "the session ending once nothing is scheduled");
  const replies = (await messagesOf(t.taskId)).filter((m) => m.role === "assistant");
  assert.equal(replies[1].label, "scheduled");
  assert.ok(replies[1].steps.some((s) => s.text === "Scheduled check ran."));
  assert.equal(argvOf(t.taskId).length, 1);
});
