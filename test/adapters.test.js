/**
 * Codex, Devin and Cursor turns: streams, compact, modes, steers, effort.
 * End to end on test/rig.js: a real server, a scratch repo, the stub agent.
 */

const test = require("node:test");
const assert = require("node:assert");
const path = require("path");

const PORT = 20400 + Math.floor(Math.random() * 198);
const { DATA, api, waitFor, statusIs, idle, spawnTask, stubLines, argvOf, modeOf, replies } = require("./rig")(PORT);

test("a Codex chat streams over its app server, and its next turn resumes the thread in the same sandbox", async () => {
  const t = await spawnTask("codex sandbox", "stub:wait=2\nstub:report=ready-for-review", { opts: { agent: "codex", permissionMode: "acceptEdits" } });
  const last = async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "assistant").pop();
  await waitFor(async () => {
    const m = await last();
    return m && m.state === "running" && (m.steps || []).some((s) => s.kind === "text" && s.text === "Codex stub ");
  }, 10000, "its first words, mid-turn");
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "report");
  await waitFor(idle(t.taskId), 5000, "idle");
  const m = await last();
  assert.equal(m.text, "Codex stub turn done.");
  assert.equal(m.usage.context, 10, "the last call's prompt");
  assert.equal(m.contextWindow, 258400);
  assert.equal(m.session, (await api("GET", `/api/runs/${t.taskId}`)).run.agentSessions.codex, "the thread it ran in");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "one more" })).ok, true);
  await waitFor(() => argvOf(t.taskId).length === 2, 10000, "the next turn");
  await waitFor(idle(t.taskId), 10000, "idle");
  // Each process takes Bridge's guard as a hook of its own (hooks/guard.js codex).
  assert.deepEqual(argvOf(t.taskId).map((a) => a.slice(0, 2)), [["app-server", "-c"], ["app-server", "-c"]]);
  for (const a of argvOf(t.taskId)) assert.match(a[2], /^hooks\.PreToolUse=\[.*hooks\/guard\.js codex",timeout=10}\]}\]$/);
  const thread = `th-${stubLines(t.taskId)[0].pid}`;
  const calls = stubLines(t.taskId).filter((l) => l.rpc);
  assert.deepEqual(calls.map((l) => [l.rpc, l.params.threadId || ""]), [["hooks/list", ""], ["thread/start", ""], ["turn/start", thread], ["hooks/list", ""], ["thread/resume", thread], ["turn/start", thread]], "the guard's trust looked up before each thread opens");
  for (const c of calls.filter((l) => l.rpc === "turn/start")) {
    assert.equal(c.params.sandboxPolicy.type, "workspaceWrite");
    assert.ok(c.params.sandboxPolicy.writableRoots.includes(path.join(DATA, "tasks", t.taskId)), "its report's folder is writable in the sandbox");
  }
});

test("a Devin chat's / list is Devin's own: its built-ins and skills, less what Bridge's pickers own", async () => {
  const t = await spawnTask("devin commands", "stub:report=ready-for-review", { opts: { agent: "devin", permissionMode: "acceptEdits" } });
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "report");
  const { commands } = await api("GET", `/api/commands?runId=${t.taskId}`);
  const by = Object.fromEntries(commands.map((c) => [c.name, c]));
  assert.deepEqual(commands.map((c) => c.name), ["compact", "context", "goal", "playbooks:ship", "stub-devin-skill"]);
  assert.deepEqual([by.goal.source, by.goal.hint], ["built-in", "[<objective>|resume|clear]"]);
  assert.deepEqual([by["playbooks:ship"].source, by["playbooks:ship"].scope], ["skill", "playbooks"]);
  assert.ok(!by.review, "Claude's built-ins aren't Devin's");
  const claude = await spawnTask("claude commands", "stub:report=ready-for-review");
  assert.ok((await api("GET", `/api/commands?runId=${claude.taskId}`)).commands.some((c) => c.name === "stub-skill"), "a Claude chat keeps Claude's");
});

test("Compact is native where the agent has it headless: Codex's thread/compact/start, Devin's /compact; Cursor, and a focus they can't take, get a briefing", async () => {
  const compacted = async (agent, body = {}) => {
    const t = await spawnTask(`${agent} compacts`, "stub:report=ready-for-review", { opts: { agent, permissionMode: "acceptEdits" } });
    await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, `${agent}'s report`);
    await waitFor(idle(t.taskId), 5000, "idle");
    const session = (await api("GET", `/api/runs/${t.taskId}`)).run.agentSessions[agent];
    const out = await api("POST", `/api/runs/${t.taskId}/compact`, body);
    assert.equal(out.ok, true, out.error);
    return { t, out, session };
  };
  for (const agent of ["codex", "devin"]) {
    const { t, out, session } = await compacted(agent);
    assert.equal(out.native, true, agent);
    // Devin's takes a moment: what you send meanwhile waits for it rather than steering it.
    if (agent === "devin") assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "after the compaction", mode: "steer" })).steered, false, "queued, not steered");
    await waitFor(async () => (await replies(t.taskId)).some((m) => m.kind === "compact" && m.state !== "running") && idle(t.taskId)(), 15000, `${agent}'s compaction`);
    const m = (await replies(t.taskId)).find((x) => x.kind === "compact");
    assert.equal(m.state, "done", `${agent}: ${m.error || ""}`);
    assert.match(m.text, /^Compacted the conversation from \d+k tokens of context$/, agent);
    assert.ok(m.compact.pre > 0, `${agent}: what it held, from the turn before`);
    assert.equal(m.usage.context, 0, `${agent} doesn't say what's left: the meter waits for its next turn`);
    const run = (await api("GET", `/api/runs/${t.taskId}`)).run;
    assert.equal(run.agentSessions[agent], session, `${agent} keeps its session`);
    assert.equal(run.compactBrief, undefined);
    const lines = stubLines(t.taskId);
    assert.ok(agent === "codex" ? lines.some((l) => l.compact === session) : lines.some((l) => l.prompt === "/compact"), `${agent}'s own command`);
  }
  for (const [agent, body] of [["cursor", {}], ["codex", { instructions: "keep the CSV bits" }]]) {
    const { t, out } = await compacted(agent, body);
    assert.equal(out.native, false, agent);
    const run = (await api("GET", `/api/runs/${t.taskId}`)).run;
    assert.equal(run.agentSessions[agent], "", `${agent}'s next turn opens a fresh session`);
    assert.equal(run.compactBrief.agent, agent);
  }
});

test("a Devin turn streams over ACP as it runs, and its next turn loads the same session in the chat's mode: plan, which asks you to leave it", async () => {
  const t = await spawnTask("devin stream", "stub:wait=2\nstub:report=ready-for-review", { opts: { agent: "devin", permissionMode: "acceptEdits" } });
  const last = async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "assistant").pop();
  await waitFor(async () => {
    const m = await last();
    return m && m.state === "running" && (m.steps || []).some((s) => s.kind === "text" && s.text === "Devin stub ");
  }, 10000, "its first words, mid-turn");
  assert.deepEqual((await api("GET", "/api/state")).jobs.turns[t.taskId], { id: (await last()).id, agent: "devin" });
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "report");
  await waitFor(idle(t.taskId), 5000, "idle");
  const m = await last();
  assert.equal(m.text, "Devin stub turn done.");
  assert.deepEqual(m.steps.map((s) => `${s.kind}${s.name ? ` ${s.name}` : ""}`), ["thinking", "tool Bash", "text"]);
  assert.equal(m.usage.context, 1500, "the last model call's prompt, not the turn's sum");
  assert.equal(m.contextWindow, 262144, "Devin's own window for the model");
  assert.equal(m.session, (await api("GET", `/api/runs/${t.taskId}`)).run.agentSessions.devin, "the session it ran in");
  assert.equal(m.acu, 0.5);
  const [first] = argvOf(t.taskId);
  assert.deepEqual(first, ["acp", "--process-model", "in-process"]);

  assert.equal((await api("POST", `/api/runs/${t.taskId}/opts`, { opts: { permissionMode: "plan" } })).ok, true);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "one more" })).ok, true);
  await waitFor(() => stubLines(t.taskId).some((l) => l.prompt && l.prompt.includes("one more")), 10000, "the next turn");
  // Devin asks to leave plan mode: its plan waits for you, as Claude's does.
  const ask = await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.pendingAsk, 10000, "the plan waits for you");
  assert.equal(ask.tool, "ExitPlanMode");
  const step = (await last()).steps.find((s) => s.name === "ExitPlanMode");
  assert.equal(step.ask.plan, "1. Add the store.");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/answer`, { askId: ask.id, behavior: "allow" })).ok, true);
  await waitFor(idle(t.taskId), 10000, "idle");
  assert.equal(stubLines(t.taskId).find((l) => l.answered).answered.outcome.optionId, "plan_bypass", "built on in your default mode, Bypass");
  assert.equal(await modeOf(t.taskId), "bypassPermissions");
  const calls = stubLines(t.taskId).filter((l) => l.rpc).map((l) => [l.rpc, l.params.sessionId || "", l.params.modeId || ""]);
  const session = `dv-${stubLines(t.taskId).find((l) => l.argv).pid}`;
  assert.deepEqual(calls, [["session/new", "", ""], ["session/prompt", session, ""], ["session/load", session, ""], ["session/set_mode", session, "plan"], ["session/prompt", session, ""]]);
  assert.ok(!(await last()).steps.some((s) => /replayed/.test(s.text || "")), "the loaded session's replay isn't this turn");
});

test("Codex asks as its own modes do, and you answer: Read Only asks before a file change, Auto before going outside, its questions and plan come to you; full access never asks", async () => {
  const turnStarts = (id) => stubLines(id).filter((l) => l.rpc === "turn/start").map((l) => [l.params.sandboxPolicy.type, l.params.approvalPolicy, (l.params.collaborationMode || {}).mode || ""]);
  const pendingOf = async (id) => waitFor(async () => (await api("GET", `/api/runs/${id}`)).run.pendingAsk, 10000, `${id} asks you`);
  const answered = (id) => waitFor(() => (stubLines(id).find((l) => l.answered) || {}).answered, 10000, `${id} answered`);

  const edits = await spawnTask("codex auto", "stub:codexask=command\nstub:report=ready-for-review", { opts: { agent: "codex", permissionMode: "acceptEdits" } });
  const push = await pendingOf(edits.taskId);
  const card = (await api("GET", "/api/inbox")).permissions.find((p) => p.runId === edits.taskId);
  assert.deepEqual([card.tool, card.command, card.always], ["Bash", "git push origin feat", false], "its own prompt, on its card");
  assert.equal((await api("POST", `/api/runs/${edits.taskId}/answer`, { askId: push.id, behavior: "allow" })).ok, true);
  assert.deepEqual(await answered(edits.taskId), { decision: "accept" });
  await waitFor(statusIs(edits.taskId, "ready-for-review"), 15000, "report");
  assert.deepEqual(turnStarts(edits.taskId), [["workspaceWrite", "on-request", ""]]);

  const manual = await spawnTask("codex read only", "stub:codexask=edit\nstub:report=ready-for-review", { opts: { agent: "codex", permissionMode: "manual" } });
  const edit = await pendingOf(manual.taskId);
  assert.equal(edit.tool, "Edit");
  assert.equal((await api("POST", `/api/runs/${manual.taskId}/answer`, { askId: edit.id, behavior: "deny", message: "not yet" })).ok, true);
  assert.deepEqual(await answered(manual.taskId), { decision: "decline" });
  // Codex's decline carries no words: what you wrote reaches it as the next turn.
  await waitFor(() => turnStarts(manual.taskId).length === 2, 15000, "your words as the next turn");
  assert.deepEqual(turnStarts(manual.taskId), [["readOnly", "on-request", ""], ["readOnly", "on-request", ""]]);
  assert.match(stubLines(manual.taskId).filter((l) => l.prompt).pop().prompt, /(^|\n)not yet$/);
  await api("POST", `/api/runs/${manual.taskId}/stop`, {});
  await waitFor(idle(manual.taskId), 15000, "idle");

  // Plan mode, relay off: its question, then its plan, wait for you; approved, it builds in your default mode in the same reply.
  const plan = await spawnTask("codex plans", "stub:codexask=input\nstub:report=ready-for-review", { opts: { agent: "codex", permissionMode: "plan" } });
  const q = await pendingOf(plan.taskId);
  assert.equal(q.tool, "AskUserQuestion");
  assert.equal((await api("POST", `/api/runs/${plan.taskId}/answer`, { askId: q.id, behavior: "allow", answers: { "Which store?": "Postgres" } })).ok, true);
  assert.deepEqual(await answered(plan.taskId), { answers: { store: { answers: ["Postgres"] } } });
  const exit = await waitFor(async () => {
    const a = (await api("GET", `/api/runs/${plan.taskId}`)).run.pendingAsk;
    return a && a.tool === "ExitPlanMode" && a;
  }, 10000, "the plan waits for you");
  assert.equal(statusIs(plan.taskId, "ready-for-review")(), false, "nothing built before you approve");
  assert.equal((await api("POST", `/api/runs/${plan.taskId}/answer`, { askId: exit.id, behavior: "allow" })).ok, true);
  await waitFor(statusIs(plan.taskId, "ready-for-review"), 15000, "built after the plan");
  assert.deepEqual(turnStarts(plan.taskId), [["readOnly", "on-request", "plan"], ["dangerFullAccess", "never", "default"]], "your default, Bypass, out of plan mode");
  assert.equal(argvOf(plan.taskId).length, 1, "one process");
  assert.equal(await modeOf(plan.taskId), "bypassPermissions");
  assert.equal(stubLines(plan.taskId).filter((l) => l.prompt).pop().prompt, "Implement the plan.");

  const full = await spawnTask("codex full", "stub:report=ready-for-review", { opts: { agent: "codex", permissionMode: "bypassPermissions" } });
  await waitFor(statusIs(full.taskId, "ready-for-review"), 15000, "report");
  assert.deepEqual(turnStarts(full.taskId), [["dangerFullAccess", "never", ""]]);
});

test("Devin's permission requests come to you as its own prompts", async () => {
  const t = await spawnTask("devin asks", "stub:devinask\nstub:report=ready-for-review", { opts: { agent: "devin", permissionMode: "acceptEdits" } });
  const ask = await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.pendingAsk, 10000, "it asks you");
  const card = (await api("GET", "/api/inbox")).permissions.find((p) => p.runId === t.taskId);
  assert.deepEqual([card.tool, card.command], ["Bash", "git push origin feat"]);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/answer`, { askId: ask.id, behavior: "deny", message: "no" })).ok, true);
  await waitFor(() => stubLines(t.taskId).some((l) => l.answered), 15000, "answered");
  assert.equal(stubLines(t.taskId).find((l) => l.answered).answered.outcome.optionId, "reject_once");
  await waitFor(() => stubLines(t.taskId).filter((l) => l.prompt).length === 2, 15000, "your words as the next prompt");
  assert.match(stubLines(t.taskId).filter((l) => l.prompt).pop().prompt, /(^|\n)no$/);
  await api("POST", `/api/runs/${t.taskId}/stop`, {});
  await waitFor(idle(t.taskId), 15000, "idle");
  const steps = (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "assistant")[0].steps;
  assert.equal(steps.find((s) => s.name === "Bash" && s.ask).ask.state, "denied", "on the step it asked about");
});

test("a Devin process that dies mid-turn says why: its error line, not its INFO, and no protocol words", async () => {
  const t = await spawnTask("devin dies", "stub:exit", { opts: { agent: "devin", permissionMode: "acceptEdits" } });
  await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.some((m) => m.role === "assistant" && m.state === "error"), 15000, "the failed turn");
  // Its reason comes on stderr after stdout has closed: it's there once the turn has ended.
  await waitFor(idle(t.taskId), 10000, "idle");
  const m = (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((x) => x.role === "assistant").pop();
  assert.equal(m.text, "Devin stub");
  assert.equal(m.error, "Permission denied: not on your team's IP allowlist", "its words, without the log line's time, level and source");
  await api("POST", `/api/runs/${t.taskId}/archive`, {});
});

test("an interrupted first Devin turn keeps its session: the message sent with the interrupt resumes it", async () => {
  const t = await spawnTask("devin interrupt", "stub:wait=4", { opts: { agent: "devin", permissionMode: "bypassPermissions" } });
  const replies = async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "assistant");
  await waitFor(async () => ((await replies()).at(-1)?.steps || []).some((s) => s.text === "Devin stub "), 10000, "mid-turn");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "and now this", mode: "interrupt" })).interrupted, true);
  await waitFor(() => stubLines(t.taskId).some((l) => l.prompt && l.prompt.includes("and now this")), 10000, "sent as the next turn");
  await waitFor(idle(t.taskId), 10000, "idle");
  const [first, next] = await replies();
  assert.equal(first.state, "stopped");
  assert.equal(next.state, "done");
  const session = `dv-${stubLines(t.taskId).find((l) => l.argv).pid}`;
  assert.deepEqual(stubLines(t.taskId).filter((l) => l.rpc === "session/new" || l.rpc === "session/load").map((l) => [l.rpc, l.params.sessionId || ""]), [["session/new", ""], ["session/load", session]]);
});

test("a Devin turn takes a steer: a further prompt mid-turn, read with the turn's end, in the same reply", async () => {
  const t = await spawnTask("devin steer", "stub:wait=3\nstub:report=ready-for-review", { opts: { agent: "devin", permissionMode: "bypassPermissions" } });
  const replies = async () => (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "assistant");
  await waitFor(async () => ((await replies()).at(-1)?.steps || []).some((s) => s.text === "Devin stub "), 10000, "mid-turn");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "mind the empty case", mode: "steer" })).steered, true);
  await waitFor(idle(t.taskId), 15000, "idle");
  const all = await replies();
  assert.equal(all.length, 1, "no turn of its own");
  assert.equal(all[0].state, "done");
  assert.deepEqual(all[0].steps.find((s) => s.kind === "steer"), { kind: "steer", text: "mind the empty case", state: "read" });
  assert.match(all[0].text, /Steered: mind the empty case/);
  assert.deepEqual(stubLines(t.taskId).filter((l) => l.steer).map((l) => l.steer), ["mind the empty case"], "sent into the turn once");
  assert.equal(argvOf(t.taskId).length, 1, "one process");
});

test("a chat's thinking level and fast mode reach the agent: Claude's --effort and fastMode, Codex's turn/start", async () => {
  // Fetched or not (a model check fetches it), the stub's catalog changes nothing here: Claude
  // gets the nearest level its --effort takes, which its opus offers, Codex the one asked.
  const c = await spawnTask("tuned claude", "stub:report=ready-for-review", { opts: { effort: "ultra", fast: true } });
  await waitFor(statusIs(c.taskId, "ready-for-review"), 15000, "report");
  const [claude] = argvOf(c.taskId);
  assert.equal(claude[claude.indexOf("--effort") + 1], "max");
  assert.equal(JSON.parse(claude[claude.indexOf("--settings") + 1]).fastMode, true);
  const reply = (await api("GET", `/api/runs/${c.taskId}`)).run.messages.find((m) => m.role === "assistant");
  assert.deepEqual([reply.effort, reply.fast], ["max", true], "the turn says what it ran with");

  const x = await spawnTask("tuned codex", "stub:report=ready-for-review", { opts: { agent: "codex", effort: "ultra", fast: true } });
  await waitFor(statusIs(x.taskId, "ready-for-review"), 15000, "report");
  const start = stubLines(x.taskId).find((l) => l.rpc === "turn/start").params;
  assert.deepEqual([start.effort, start.serviceTier], ["ultra", "priority"]);

  const plain = await spawnTask("untuned", "stub:report=ready-for-review", { opts: { effort: "", fast: false } });
  await waitFor(statusIs(plain.taskId, "ready-for-review"), 15000, "report");
  const [p] = argvOf(plain.taskId);
  assert.ok(!p.includes("--effort"));
  assert.equal(JSON.parse(p[p.indexOf("--settings") + 1]).fastMode, undefined);
});

test("a usage limit and a dead worker each become an outcome", async () => {
  const l = await spawnTask("limited", "stub:limit");
  await waitFor(statusIs(l.taskId, "usage-limit"), 15000, "usage-limit");

  const g = await spawnTask("crashy", "stub:exit");
  await waitFor(statusIs(g.taskId, "worker-gone"), 15000, "worker-gone");
  assert.ok((await api("GET", "/api/inbox")).decisions.some((d) => d.taskId === g.taskId && d.kind === "resume"));
});
