/**
 * A turn the agent fails: its words, and the retry once the agent answers.
 * End to end on test/rig.js: a real server, a scratch repo, the stub agent.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

const PORT = 20600 + Math.floor(Math.random() * 198);
const { DATA, api, waitFor, statusIs, idle, spawnTask, stubLines, argvOf, down, up, eventsOf, worker, replies, ticks } = require("./rig")(PORT, { tick: 100 });

test("a turn Devin fails shows its words, gets no nudge, and runs again on its own once Devin answers", async (t0) => {
  t0.after(up);
  down();
  const t = await worker("devin down", "stub:report=ready-for-review", { agent: "devin", permissionMode: "bypassPermissions" });
  await waitFor(statusIs(t.taskId, "retrying"), 15000, "retrying");
  const [failed] = await replies(t.taskId);
  assert.equal(failed.state, "error");
  assert.match(failed.text, /^Authentication failed: that API key was rejected by the Windsurf API server: Permission denied: Your IP address \(203\.0\.113\.7\) is not on your team's IP allowlist/, "Devin's own words, not \"returned nothing\"");
  const run = (await api("GET", `/api/runs/${t.taskId}`)).run;
  assert.ok(run.messages.some((m) => m.phase === "outcome" && /^\*\*agent-error\*\* · Devin failed: Authentication failed.*Bridge runs the turn again once Devin answers$/.test(m.text)));
  assert.ok(!eventsOf(t.taskId).some((e) => e.name === "nudged"), "no nudge for a report");
  assert.ok(!stubLines(t.taskId).some((l) => l.prompt && l.prompt.includes("haven't written")));
  assert.ok(!(await api("GET", "/api/inbox")).decisions.some((d) => d.taskId === t.taskId), "nothing for you while Bridge is on it");
  assert.ok(!run.agentSessions.devin, "no session to resume: Devin never opened one");
  // The app's background strip shows the wait: which agent, why, and when it checks next.
  const retry = async () => (await api("GET", "/api/state")).watches.retry.filter((w) => w.runId === t.taskId);
  const [w] = await retry();
  assert.equal(w.agent, "Devin");
  assert.match(w.why, /^Authentication failed/);
  assert.ok(w.next > 0 && w.max > w.checks, "its next check, of how many");

  up();
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "the turn again, once Devin answers");
  assert.deepEqual(await retry(), [], "no watch once it ran again");
  const after = (await api("GET", `/api/runs/${t.taskId}`)).run;
  assert.deepEqual(after.messages.filter((m) => m.role === "assistant").map((m) => m.state), ["done"], "the failed try is gone with its prompt");
  assert.ok(after.messages.some((m) => /^Retried automatically: Devin answers again \(it had failed: Authentication failed/.test(m.text || "")));
  assert.ok(stubLines(t.taskId).some((l) => l.prompt && l.prompt.includes("<instructions>")), "a fresh session gets the instructions");
});

test("a relaunch that fails too, having no prompt of its own, goes again as a relaunch once the agent answers", async (t0) => {
  t0.after(up);
  down();
  const t = await worker("devin down twice", "stub:report=ready-for-review", { agent: "devin", permissionMode: "bypassPermissions" });
  await waitFor(statusIs(t.taskId, "retrying"), 15000, "retrying");
  // Resume from the Inbox while it waits: yours goes at once, and fails the same way.
  assert.equal((await api("POST", `/api/tasks/${t.taskId}/relaunch`, {})).ok, true);
  await waitFor(async () => (await replies(t.taskId)).filter((m) => m.state === "error").length === 2 && !(await api("GET", "/api/state")).jobs.running.includes(t.taskId), 15000, "the second failure");
  up();
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "relaunched once Devin answers");
  assert.ok(!eventsOf(t.taskId).some((e) => e.name === "retry-failed"));
});

test("a Devin prompt refused mid-session runs again in the same session, sent once", async (t0) => {
  t0.after(up);
  const t = await spawnTask("devin resumes", "stub:report=ready-for-review", { opts: { agent: "devin", permissionMode: "bypassPermissions" } });
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "report");
  await waitFor(idle(t.taskId), 5000, "idle");
  const session = `dv-${stubLines(t.taskId).find((l) => l.argv).pid}`;
  down("prompt");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "one more thing" })).ok, true);
  await waitFor(statusIs(t.taskId, "retrying"), 15000, "retrying");
  assert.equal((await replies(t.taskId)).at(-1).text, "Permission denied: Your IP address (203.0.113.7) is not on your team's IP allowlist. Ask your administrator to add it.");
  up();
  await waitFor(async () => (await replies(t.taskId)).at(-1).state === "done" && (await replies(t.taskId)).length === 2, 15000, "the turn again");
  const calls = stubLines(t.taskId).filter((l) => l.rpc === "session/new" || l.rpc === "session/load").map((l) => [l.rpc, l.params.sessionId || ""]);
  assert.deepEqual(calls, [["session/new", ""], ["session/load", session], ["session/load", session]], "the same session, not a fresh one from a briefing");
  const run = (await api("GET", `/api/runs/${t.taskId}`)).run;
  assert.equal(run.messages.filter((m) => m.role === "user" && m.text === "one more thing").length, 1, "the prompt shows once");
  assert.equal(run.agentSessions.devin, session);
});

test("a Devin session Devin no longer has is yours, and the next turn starts a fresh one from a briefing", async (t0) => {
  t0.after(up);
  const t = await spawnTask("devin lost", "stub:report=ready-for-review", { opts: { agent: "devin", permissionMode: "bypassPermissions" } });
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "report");
  await waitFor(idle(t.taskId), 5000, "idle");
  down("gone");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "carry on" })).ok, true);
  await waitFor(statusIs(t.taskId, "agent-error"), 15000, "agent-error: waiting won't bring it back");
  const run = (await api("GET", `/api/runs/${t.taskId}`)).run;
  assert.equal((await replies(t.taskId)).at(-1).text, "Session not found");
  assert.equal(run.agentSessions.devin, "", "forgotten");
  assert.ok((await api("GET", "/api/inbox")).decisions.some((d) => d.taskId === t.taskId && d.kind === "resume"));
  up();
  assert.equal((await api("POST", `/api/tasks/${t.taskId}/relaunch`, {})).ok, true);
  await waitFor(async () => (await replies(t.taskId)).at(-1).state === "done", 15000, "resumed");
  const last = stubLines(t.taskId).filter((l) => l.rpc === "session/new" || l.rpc === "session/load").at(-1);
  assert.equal(last.rpc, "session/new", "a new session, not the lost one");
  const prompt = stubLines(t.taskId).filter((l) => l.prompt).at(-1).prompt;
  assert.ok(prompt.includes("<instructions>") && prompt.includes("# Your earlier session is gone: carry on from this summary"), "with the instructions and a briefing");
});

test("Claude's API errors fail the turn in its words: one that passes is retried, a bad request is yours, and neither is nudged", async (t0) => {
  t0.after(up);
  down();
  const t = await worker("claude offline", "stub:report=ready-for-review");
  await waitFor(statusIs(t.taskId, "retrying"), 15000, "retrying");
  const [failed] = await replies(t.taskId);
  assert.deepEqual([failed.state, failed.text], ["error", "API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)"]);
  up();
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "retried once its API answers");

  down("bad");
  const b = await worker("claude bad request", "stub:report=ready-for-review");
  await waitFor(statusIs(b.taskId, "agent-error"), 15000, "agent-error");
  assert.match((await replies(b.taskId))[0].text, /^API Error: 400/);
  assert.ok(!eventsOf(b.taskId).some((e) => e.name === "nudged"), "no nudge");
  const d = (await api("GET", "/api/inbox")).decisions.find((x) => x.taskId === b.taskId);
  assert.equal(d.kind, "resume");
  assert.match(d.text, /^agent-error: Claude failed: API Error: 400/);
  assert.match(d.question, /^Claude failed: API Error: 400/, "shown without its status");
});

test("an orchestrator's turn its agent fails goes again once the agent answers, ahead of what's queued", async (t0) => {
  t0.after(up);
  await waitFor(idle("orchestrator"), 15000, "orchestrator idle");
  // What earlier tests left in the Default orchestrator's chat isn't this test's.
  const from = (await api("GET", "/api/runs/orchestrator")).run.messages.length;
  const orch = async () => (await api("GET", "/api/runs/orchestrator")).run.messages.slice(from);
  down();
  assert.equal((await api("POST", "/api/runs/orchestrator/followup", { text: "where are we" })).ok, true);
  await waitFor(async () => (await orch()).some((m) => m.phase === "outcome" && m.text === "**agent-error** · Claude failed: API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED). Bridge runs the turn again once Claude answers"), 15000, "the failure said");
  assert.deepEqual((await replies("orchestrator")).at(-1).steps, [], "Claude's API error message isn't a step: the turn did nothing");
  assert.equal((await api("POST", "/api/runs/orchestrator/followup", { text: "and then this" })).queued, true, "a message sent meanwhile waits for the retry");
  up();
  await waitFor(async () => (await orch()).filter((m) => m.role === "assistant" && m.state === "done").length >= 2 && (await idle("orchestrator")()), 15000, "the turn again, then the queued one");
  const ms = await orch();
  const at = (re) => ms.findIndex((m) => re.test(m.text || ""));
  assert.ok(at(/^Retried automatically: Claude answers again/) >= 0);
  assert.ok(at(/^where are we$/) < at(/^and then this$/), "the retried prompt first");
  assert.equal(ms.filter((m) => m.text === "where are we").length, 1);
  assert.ok(!ms.some((m) => m.role === "assistant" && m.state === "error"), "the failed try is gone with its prompt");
});

test("clearing an orchestrator chat that waits on a retry drops the retry: a message sent after goes at once", async (t0) => {
  t0.after(up);
  await waitFor(idle("orchestrator"), 15000, "orchestrator idle");
  down();
  assert.equal((await api("POST", "/api/runs/orchestrator/followup", { text: "where are we now" })).ok, true);
  await waitFor(async () => (await api("GET", "/api/runs/orchestrator")).run.messages.some((m) => m.phase === "outcome" && /^\*\*agent-error\*\*/.test(m.text) && /Bridge runs the turn again/.test(m.text)), 15000, "the failure said");
  await waitFor(idle("orchestrator"), 5000, "idle");
  assert.equal((await api("POST", "/api/runs/orchestrator/clear")).ok, true);
  // Claude still down: nothing is left checking whether it's back, to file its failure into the cleared chat.
  // Judged by the chat's own retry, not by every check the server makes: another chat's can fall in this window.
  const waiting = async () => (await api("GET", "/api/state")).watches.retry.filter((w) => w.runId === "orchestrator");
  assert.deepEqual(await waiting(), [], "no retry left waiting");
  await ticks(7); // a retry left would have checked at 1, 3 and 7 ticks
  assert.deepEqual(await waiting(), []);
  assert.ok(!(await api("GET", "/api/runs/orchestrator")).run.messages.some((m) => m.phase === "outcome" && /still fails/.test(m.text || "")), "nothing filed into the cleared chat");
  up();
  assert.notEqual((await api("POST", "/api/runs/orchestrator/followup", { text: "fresh start" })).queued, true, "nothing to wait for");
  await waitFor(async () => (await replies("orchestrator")).at(-1).state === "done" && (await idle("orchestrator")()), 15000, "answered");
  const ms = (await api("GET", "/api/runs/orchestrator")).run.messages;
  assert.ok(!ms.some((m) => /^Retried automatically/.test(m.text || "")), "the cleared turn isn't run again");
});

test("a failed turn that leaves a new report ends the retry: the report stands", async (t0) => {
  t0.after(up);
  down();
  const t = await worker("report while down", "stub:report=ready-for-review");
  await waitFor(statusIs(t.taskId, "retrying"), 15000, "retrying");
  fs.writeFileSync(path.join(DATA, "tasks", t.taskId, "report.md"), "---\nstatus: ready-for-review\n---\n## TL;DR\nDone by hand.\n");
  assert.equal((await api("POST", `/api/tasks/${t.taskId}/relaunch`, {})).ok, true);
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "the report stands");
  await waitFor(idle(t.taskId), 5000, "idle");
  const turns = argvOf(t.taskId).length;
  up();
  await ticks(5); // past its first two retry checks
  assert.equal(argvOf(t.taskId).length, turns, "no retry after the report");
});

test("Cursor that dies offline fails in its stderr's words, and is retried once it lists its models again", async (t0) => {
  t0.after(up);
  down();
  const t = await spawnTask("cursor offline", "stub:report=ready-for-review", { opts: { agent: "cursor", permissionMode: "bypassPermissions" } });
  await waitFor(statusIs(t.taskId, "retrying"), 15000, "retrying");
  assert.equal((await replies(t.taskId))[0].text, "Error: [unavailable] connect ECONNREFUSED 127.0.0.1:9");
  up();
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "the turn again");
});
