/**
 * Permission prompts, plans and questions, with relay on and off.
 * End to end on test/rig.js: a real server, a scratch repo, the stub agent.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const PORT = 27700 + Math.floor(Math.random() * 198);
const HISTORY = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-history-"));
const { REPO, startServer, stopServer, api, cliAs, waitFor, meta, statusIs, idle, relay, spawnTask, stubLines, argvOf, modeFlag, modeOf, relayLines, messagesOf } = require("./rig")(PORT, { env: { BRIDGE_HISTORY_HOME: HISTORY } });
test.after(() => fs.rmSync(HISTORY, { recursive: true, force: true }));

// Cursor's chat store (~/.cursor/chats/<workspace>/<chat>/store.db), its meta as Cursor writes it: hex JSON.
function cursorStore(id, mode) {
  const dir = path.join(HISTORY, ".cursor", "chats", "0123456789abcdef0123456789abcdef", id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "store.db");
  const db = new DatabaseSync(file);
  db.exec("create table meta (key text primary key, value text)");
  db.prepare("insert into meta values ('0', ?)").run(Buffer.from(JSON.stringify({ agentId: "x", name: "New Agent", mode })).toString("hex"));
  db.close();
  return () => {
    const r = new DatabaseSync(file, { readOnly: true });
    try { return JSON.parse(Buffer.from(String(r.prepare("select value from meta where key = '0'").get().value), "hex").toString("utf8")); } finally { r.close(); }
  };
}
const CURSOR_ASKS = `askQuestion returns "skipped" at once here, but Alex answers it after your turn ends, as your next message: don't decide or act on what you asked; do only what doesn't depend on it, then end the turn.`;

test("a permission ask reaches the dashboard and the answer reaches the worker", async () => {
  const t = await spawnTask("asky", "stub:ask\nstub:report=ready-for-review", { mode: "acceptEdits" });
  const ask = await waitFor(async () => {
    const r = (await api("GET", `/api/runs/${t.taskId}`)).run;
    return r && r.pendingAsk;
  }, 10000, "ask");
  const ans = await api("POST", `/api/runs/${t.taskId}/answer`, { askId: ask.id, behavior: "deny", message: "not this ticket" });
  assert.equal(ans.ok, true);
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000);
});

test("a permission prompt is an Inbox item until answered; always allow sends the agent's rules", async () => {
  const t = await spawnTask("permy", "stub:ask=suggest\nstub:report=ready-for-review", { mode: "acceptEdits" });
  const item = await waitFor(async () => (await api("GET", "/api/inbox")).permissions.find((p) => p.runId === t.taskId), 10000, "inbox item");
  assert.equal(item.tool, "Bash");
  assert.equal(item.command, "gh issue create --title stub", "a ticket write waits for you outside Bypass");
  assert.equal(item.always, true);
  assert.ok(item.title, "it names the chat");
  assert.ok((await api("GET", "/api/inbox")).counts.permissions >= 1);
  const ans = await api("POST", `/api/runs/${t.taskId}/answer`, { askId: item.askId, behavior: "allow", always: true });
  assert.equal(ans.ok, true);
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000);
  const run = (await api("GET", `/api/runs/${t.taskId}`)).run;
  assert.ok(JSON.stringify(run.messages).includes("answer: allow always: 1"), "the rules reached the agent");
  assert.ok(!(await api("GET", "/api/inbox")).permissions.some((p) => p.runId === t.taskId), "answered prompts leave the Inbox");
});

test("relay decides every prompt its workers raise, the ones you start too; off, full access answers Claude Code's own and the rest waits", async (t0) => {
  const transcript = async (id) => JSON.stringify((await api("GET", `/api/runs/${id}`)).run.messages);
  const answered = (id, re) => waitFor(async () => re.test(await transcript(id)), 15000, `${id} answered ${re}`);
  const logged = relayLines;
  // Relay on in the scratch repo's project: every worker there is relay's, whoever started it.
  await relay(true);
  t0.after(() => relay(false));
  const asks = (await api("GET", "/api/inbox")).counts.decisions;
  const cases = [
    ["routine", /answer: allow"/],
    ["own", /answer: allow"/],
    ["", /answer: allow"/],
    ["question", /answer: deny \(Relay is on, so nobody answers questions live in this chat\. Decide it yourself/],
    ["plan", /answer: allow"/],
    ["rm", /answer: deny \(Dangerous rm operation on statically-unresolvable target: command substitution output\. Bridge: deleting data is a hard limit while relay is on/],
  ];
  const before = logged().length;
  for (const [kind, re] of cases) {
    const t = await spawnTask(`relay ${kind || "ticket"}`, `stub:ask${kind ? `=${kind}` : ""}\nstub:report=ready-for-review`);
    await answered(t.taskId, re);
    await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, `${kind} report`);
    assert.ok(!(await api("GET", "/api/inbox")).permissions.some((p) => p.runId === t.taskId), `${kind}: nothing in the Inbox`);
    assert.equal(modeFlag(argvOf(t.taskId)[0]), "acceptEdits", "relay's workers build in accept-edits");
  }
  const entries = logged().slice(before);
  assert.equal(entries.length, cases.length - 1, "each decision is logged, but Claude Code's own plain command");
  assert.match(entries[0].text, /^allowed Bash: curl -X POST https:\/\/api\.example\.com\/hook/);
  assert.equal(entries[1].text, 'allowed Bash (tickets): "gh issue create --title stub"', "a write as you goes out, its exact payload logged");
  assert.match(entries[2].text, /^left "Which store\?" to the agent/);
  assert.equal(entries[3].text, 'approved the plan "Add the store."');
  assert.match(entries[4].text, /^refused Bash: rm -rf .* \(deletes data\)$/);
  // Its questions and plans are tagged Auto-handled by Relay, and their records say relay settled them; its permissions aren't.
  assert.deepEqual(entries.map((e) => [e.handled || "", e.what || ""]), [["", ""], ["", ""], ["relay", "question"], ["relay", "plan"], ["", ""]]);
  const activity = (await api("GET", "/api/catchup?since=1h")).events.filter((e) => e.name === "relay");
  assert.ok(activity.some((e) => e.text === 'allowed Bash (tickets): "gh issue create --title stub"'), "Activity shows the payload");
  assert.equal((await api("GET", "/api/inbox")).counts.decisions, asks, "what relay handled asks nothing of you");
  // A Slack post waits for you, relay or not, its exact payload on the card; relay logs nothing of it.
  const slack = await spawnTask("relay slack", "stub:ask=slack\nstub:report=ready-for-review");
  const post = await waitFor(async () => (await api("GET", "/api/inbox")).permissions.find((p) => p.runId === slack.taskId), 10000, "the Slack post waits for you");
  assert.equal(post.tool, "mcp__slack__slack_send_message");
  assert.match(post.command, /Shipped the export fix/);
  assert.equal((await api("POST", `/api/runs/${slack.taskId}/answer`, { askId: post.askId, behavior: "allow" })).ok, true);
  await answered(slack.taskId, /answer: allow"/);
  await waitFor(statusIs(slack.taskId, "ready-for-review"), 15000, "slack report");
  assert.equal(logged().length, before + entries.length, "your OK on a Slack post isn't relay's to log");

  // Relay off, outside Bypass: a write you approve in the Inbox still shows you its exact payload. On Bypass (the default) every prompt but a question is answered, quietly.
  await relay(false);
  const quiet = logged().length;
  const w = await spawnTask("approve", "stub:report=needs-input\nstub:action=File the ticket stub:approve", { mode: "acceptEdits" });
  const action = await waitFor(async () => (await api("GET", "/api/inbox")).decisions.find((d) => d.taskId === w.taskId && d.kind === "action"), 15000, "action request");
  await waitFor(idle(w.taskId), 5000, "idle");
  assert.equal((await api("POST", `/api/decisions/${action.id}`, { action: "answer" })).ok, true);
  const card = await waitFor(async () => (await api("GET", "/api/inbox")).permissions.find((p) => p.runId === w.taskId), 10000, "the approved write waits for you");
  assert.equal(card.command, "gh issue create --title stub");
  assert.equal((await api("POST", `/api/runs/${w.taskId}/answer`, { askId: card.askId, behavior: "allow" })).ok, true);
  await answered(w.taskId, /answer: allow"/);
  const ok = await spawnTask("bypass routine", "stub:ask=routine\nstub:report=ready-for-review");
  await answered(ok.taskId, /answer: allow"/);
  for (const kind of ["rm", "", "slack"]) {
    const t = await spawnTask(`bypass ${kind || "ticket"}`, `stub:ask${kind ? `=${kind}` : ""}\nstub:report=ready-for-review`);
    await answered(t.taskId, /answer: allow"/);
    await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, `bypass ${kind || "ticket"} report`);
    assert.ok(!(await api("GET", "/api/inbox")).permissions.some((p) => p.runId === t.taskId), `bypass ${kind || "ticket"}: nothing waits for you`);
  }
  const question = await spawnTask("your question", "stub:ask=question\nstub:report=ready-for-review");
  await waitFor(async () => (await api("GET", `/api/runs/${question.taskId}`)).run.pendingAsk, 10000, "a question waits for you");
  await api("POST", `/api/runs/${question.taskId}/stop`);
  await waitFor(idle(question.taskId), 10000, "stopped");
  assert.equal(logged().length, quiet, "relay off logs nothing");
});

test("a message it would send: its card has the text and recipient; Send with an edit sends the edit, as Claude's input or Devin's resend, and the record keeps it", async () => {
  const card = (t) => waitFor(async () => (await api("GET", "/api/inbox")).permissions.find((p) => p.runId === t.taskId), 15000, `${t.taskId}'s card`);
  const steps = async (id) => (await messagesOf(id)).filter((m) => m.role === "assistant").flatMap((m) => m.steps || []);
  const edit = "Shipped the *export* fix.\nThanks all";

  const claude = await spawnTask("slack edit", "stub:ask=slack\nstub:report=ready-for-review", { mode: "acceptEdits" });
  const c = await card(claude);
  assert.deepEqual(c.message, { to: "C123", thread: "1732530001.000100", text: "Shipped the export fix", field: "message" });
  assert.equal((await api("POST", `/api/runs/${claude.taskId}/answer`, { askId: c.askId, behavior: "allow", text: edit })).ok, true);
  await waitFor(statusIs(claude.taskId, "ready-for-review"), 15000, "claude report");
  const said = await steps(claude.taskId);
  assert.ok(said.some((s) => s.kind === "text" && s.text.includes(`answer: allow sent: ${JSON.stringify(edit)}`)), "the call went out with your text");
  assert.deepEqual(["state", "edited"].map((k) => said.find((s) => s.ask).ask[k]), ["allowed", edit]);

  // Sent unchanged: no edit on the record, the call as the agent made it.
  const plain = await spawnTask("slack as is", "stub:ask=slack\nstub:report=ready-for-review", { mode: "acceptEdits" });
  const p = await card(plain);
  assert.equal((await api("POST", `/api/runs/${plain.taskId}/answer`, { askId: p.askId, behavior: "allow", text: "Shipped the export fix" })).ok, true);
  await waitFor(statusIs(plain.taskId, "ready-for-review"), 15000, "plain report");
  assert.equal((await steps(plain.taskId)).find((s) => s.ask).ask.edited, undefined);
  assert.ok((await steps(plain.taskId)).some((s) => s.kind === "text" && /answer: allow"?$/.test(s.text)));

  // Devin's approval can't carry an edit: refused with your text, its word-for-word resend goes without asking again.
  const devin = await spawnTask("devin slack", "stub:devinask=slack\nstub:report=ready-for-review", { opts: { agent: "devin", permissionMode: "acceptEdits" } });
  const d = await card(devin);
  assert.deepEqual([d.tool, d.message.text], ["mcp__slack__slack_send_message", "Shipped the export fix"]);
  assert.equal((await api("POST", `/api/runs/${devin.taskId}/answer`, { askId: d.askId, behavior: "allow", text: edit })).ok, true);
  await waitFor(() => stubLines(devin.taskId).some((l) => l.sent), 20000, "sent as edited");
  const answered = stubLines(devin.taskId).filter((l) => l.answered);
  assert.deepEqual(answered.map((l) => l.answered.outcome.optionId), ["reject_once", "allow_once"]);
  assert.equal(stubLines(devin.taskId).find((l) => l.sent).sent, edit);
  assert.ok(!(await api("GET", "/api/inbox")).permissions.some((x) => x.runId === devin.taskId), "nothing waits for you");
  await waitFor(idle(devin.taskId), 15000, "idle");
  const asked = (await steps(devin.taskId)).filter((s) => s.ask).map((s) => [s.ask.state, s.ask.edited]);
  assert.deepEqual(asked, [["denied", edit], ["allowed", edit]]);
});

test("Auto is Claude Code's auto mode and never Bypass: what it still asks waits for you with relay off, relay decides it with relay on but a Slack post", async (t0) => {
  const auto = { opts: { permissionMode: "auto" } };
  const transcript = async (id) => JSON.stringify((await api("GET", `/api/runs/${id}`)).run.messages);
  const card = (t) => waitFor(async () => (await api("GET", "/api/inbox")).permissions.find((p) => p.runId === t.taskId), 15000, `${t.taskId}'s card`);
  const off = await spawnTask("auto off", "stub:ask=rm\nstub:report=ready-for-review", auto);
  const held = await card(off);
  assert.equal(modeFlag(argvOf(off.taskId)[0]), "auto");
  assert.equal((await api("POST", `/api/runs/${off.taskId}/answer`, { askId: held.askId, behavior: "deny", message: "keep it" })).ok, true);
  await waitFor(statusIs(off.taskId, "ready-for-review"), 15000, "auto off report");

  await relay(true);
  t0.after(() => relay(false));
  const on = await spawnTask("auto on", "stub:ask=own\nstub:report=ready-for-review", auto);
  await waitFor(async () => /answer: allow"/.test(await transcript(on.taskId)), 15000, "relay allows it");
  assert.equal(await modeOf(on.taskId), "auto", "asked for, so kept under relay");
  const rm = await spawnTask("auto rm", "stub:ask=rm\nstub:report=ready-for-review", auto);
  await waitFor(async () => /answer: deny \(.*deleting data is a hard limit/.test(await transcript(rm.taskId)), 15000, "a hard limit still refused");
  const slack = await spawnTask("auto slack", "stub:ask=slack\nstub:report=ready-for-review", auto);
  const post = await card(slack);
  assert.equal(post.tool, "mcp__slack__slack_send_message", "a Slack post waits for you");
  assert.equal((await api("POST", `/api/runs/${slack.taskId}/answer`, { askId: post.askId, behavior: "deny" })).ok, true);
  await waitFor(statusIs(slack.taskId, "ready-for-review"), 15000, "auto slack report");
});

test("the Inbox's bulk actions: Approve All allows only Claude Code's own prompts, Deny All declines the rest, Answer All with Recommended takes the one recommended option", async () => {
  const transcript = async (id) => JSON.stringify((await api("GET", `/api/runs/${id}`)).run.messages);
  const answered = (id, re) => waitFor(async () => re.test(await transcript(id)), 15000, `${id} answered ${re}`);
  const bulk = async (action, ids) => {
    const r = await api("POST", "/api/inbox/bulk", { action, ids });
    assert.equal(r.ok, true, r.error);
    return [r.prompts, r.asks, r.skipped, r.gone];
  };
  // Relay off, in accept-edits: every prompt but an edit waits for you.
  const accept = { opts: { permissionMode: "acceptEdits" } };
  const spawned = [];
  for (const [i, k] of ["own", "own", "slack", "", "rm"].entries()) spawned.push(await spawnTask(`bulk ${i}`, `stub:ask${k ? `=${k}` : ""}\nstub:report=ready-for-review`, accept));
  const [own, later, slack, ticket, rm] = spawned;
  const prompt = (t) => waitFor(async () => (await api("GET", "/api/inbox")).permissions.find((p) => p.runId === t.taskId), 15000, `${t.taskId}'s prompt`);
  const [a, b, c, d, e] = await Promise.all([own, later, slack, ticket, rm].map(prompt));
  assert.deepEqual([a, b, c, d, e].map((p) => p.routine), [true, true, false, false, false], "a Slack post, a ticket write and a deletion are never routine");
  // Approve All on what you confirmed: the one prompt that arrived since isn't in it, and stays.
  assert.deepEqual(await bulk("approve", [a, c, d, e].map((p) => p.askId)), [1, 0, 3, 0]);
  await answered(own.taskId, /answer: allow"/);
  const left = (await api("GET", "/api/inbox")).permissions.map((p) => p.askId);
  for (const p of [b, c, d, e]) assert.ok(left.includes(p.askId), `${p.runId} still waits for you`);
  assert.deepEqual(await bulk("approve", [a.askId]), [0, 0, 0, 1], "an answered prompt is gone, not answered twice");

  // A report's asks: a question with one recommended option, one without, and an action request.
  const w = await spawnTask("bulk asks", "stub:report=needs-input\nstub:keep\nstub:question=Per user or per IP?\\nA) Per user\\nB) Per IP (recommended)\nstub:question=Which name?\nstub:action=Post the release note in #general");
  const asks = await waitFor(async () => {
    const l = (await api("GET", "/api/inbox")).decisions.filter((x) => x.taskId === w.taskId);
    return l.length === 3 && l;
  }, 15000, "three asks");
  await waitFor(idle(w.taskId), 5000, "idle");
  const [rec, open, action] = ["Per user or per IP?", "Which name?", "Post the release note"].map((q) => asks.find((x) => x.text.startsWith(q)));
  assert.equal(rec.pick, "B) Per IP");
  assert.equal(open.pick, "");
  assert.equal(action.pick, "");
  const ids = asks.map((x) => x.id);
  assert.deepEqual(await bulk("approve", ids), [0, 0, 3, 0], "an action request is a write: never approved in bulk");
  assert.deepEqual(await bulk("recommended", ids), [0, 1, 2, 0]);
  await waitFor(async () => /Answer, in Alex's words: B\) Per IP/.test(await transcript(w.taskId)), 15000, "the recommended answer reaches the worker");

  // Deny All: every prompt you confirmed is denied; the action request is declined (gone, no to-do), the open question stays.
  assert.deepEqual(await bulk("deny", [c, d, e].map((p) => p.askId).concat(open.id, action.id)), [3, 1, 1, 0]);
  for (const t of [slack, ticket, rm]) await answered(t.taskId, /answer: deny \(Denied by Alex from the dashboard\.\)/);
  const inbox = await api("GET", "/api/inbox");
  assert.ok(!inbox.todos.some((x) => x.key === `dismissed:${action.id}`) && !inbox.decisions.some((x) => x.id === action.id), "a declined action request is gone");
  assert.ok(inbox.decisions.some((x) => x.id === open.id), "a question isn't an approval: it stays");
  assert.ok(inbox.permissions.some((p) => p.askId === b.askId), "the prompt you never confirmed still waits");
  assert.deepEqual(await bulk("deny", [b.askId]), [1, 0, 0, 0]);
  assert.equal((await api("POST", "/api/inbox/bulk", { action: "everything", ids: [] })).status, 400);
});

test("relay on: workers start in accept-edits unless asked otherwise; a plan is approved, live or at the turn's end, and built in accept-edits", async (t0) => {
  await relay(true);
  t0.after(() => relay(false));
  // No mode, or only your default: relay's working mode. Another mode asked for is kept.
  const plain = await spawnTask("relay mode", "stub:report=ready-for-review");
  const asDefault = await spawnTask("relay default", "stub:report=ready-for-review", { opts: { permissionMode: "bypassPermissions" } });
  const manual = await spawnTask("relay manual", "stub:report=ready-for-review", { opts: { permissionMode: "manual" } });
  for (const [t, mode] of [[plain, "acceptEdits"], [asDefault, "acceptEdits"], [manual, "manual"]]) {
    await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, `${mode} report`);
    assert.equal(await modeOf(t.taskId), mode);
    assert.equal(modeFlag(argvOf(t.taskId)[0]), mode);
  }

  // `bridge spawn --mode plan`: Bridge approves the plan live; the turn builds on in accept-edits, and so does the next.
  const before = relayLines().length;
  const r = cliAs({ BRIDGE_ROLE: "orchestrator" }, "spawn", "--repo", REPO, "--title", "relay plan", "--brief", "stub:ask=plan\nstub:report=ready-for-review", "--mode", "plan");
  assert.equal(r.code, 0, r.err);
  const id = r.out.split(/\s/)[0];
  await waitFor(statusIs(id, "ready-for-review"), 15000, "built after the plan");
  const first = argvOf(id)[0];
  assert.equal(modeFlag(first), "plan");
  assert.ok(!first.includes("--allow-dangerously-skip-permissions"), "it builds in accept-edits: full access isn't on offer");
  assert.match(JSON.stringify((await api("GET", `/api/runs/${id}`)).run.messages), /answer: allow mode: acceptEdits"/);
  assert.equal(await modeOf(id), "acceptEdits");
  assert.deepEqual(relayLines().slice(before).map((e) => e.text), ['approved the plan "Add the store."']);
  const live = (await api("GET", `/api/runs/${id}`)).run.messages.find((m) => m.role === "assistant").steps.find((s) => s.ask && s.ask.tool === "ExitPlanMode").ask;
  assert.deepEqual([live.state, live.by], ["allowed", "relay"]);
  assert.equal(cliAs({ BRIDGE_ROLE: "orchestrator" }, "spawn", "--repo", REPO, "--title", "x", "--brief", "x", "--mode", "yolo").code, 1, "an unknown mode is refused");
  // A mode `bridge spawn` names (a rung, as the worker's agent's own mode) is kept even when it is your default; plan is kept when it is only your default.
  const full = cliAs({ BRIDGE_ROLE: "orchestrator" }, "spawn", "--repo", REPO, "--title", "relay full", "--brief", "stub:report=ready-for-review", "--mode", "full", "--no-start");
  assert.equal(full.code, 0, full.err);
  assert.equal(await modeOf(full.out.split(/\s/)[0]), "bypassPermissions");
  assert.equal((await api("POST", "/api/config", { followup: { modes: { claude: "plan" } } })).ok, true);
  try {
    const planDefault = await spawnTask("relay plan default", "x", { opts: { permissionMode: "plan" }, start: false });
    assert.equal(await modeOf(planDefault.taskId), "plan");
  } finally {
    await api("POST", "/api/config", { followup: { modes: { claude: "bypassPermissions" } } });
  }
  assert.equal((await api("POST", `/api/runs/${id}/followup`, { text: "one more thing" })).ok, true);
  await waitFor(() => argvOf(id).length === 2, 10000, "next turn");
  await waitFor(idle(id), 10000, "idle");
  assert.equal(modeFlag(argvOf(id)[1]), "acceptEdits");

  // A plan turn that ends without asking (its plan is its reply): approved at the turn's end, then built in a turn of its own.
  const q = await spawnTask("relay plan reply", "Plan the cache.", { opts: { permissionMode: "plan" } });
  await waitFor(statusIs(q.taskId, "ready-for-review"), 15000, "built after the plan");
  assert.deepEqual(argvOf(q.taskId).map(modeFlag), ["plan", "acceptEdits"]);
  assert.match(stubLines(q.taskId).filter((l) => l.prompt != null).pop().prompt, /^\[harness\] Relay is on, so Bridge approved your plan\. Build it now/);
  assert.doesNotMatch(stubLines(q.taskId).filter((l) => l.prompt != null).pop().prompt, /later asks/, "plan mode asks for the next plan as it should");
  assert.ok(relayLines().some((e) => e.taskId === q.taskId && e.text === "approved the plan; building in Accept edits"));
});

test("relay off: a plan you approve builds in your default mode, this turn and the next; one you send back keeps planning", async () => {
  const t = await spawnTask("my plan", "stub:ask=plan\nstub:report=ready-for-review", { opts: { permissionMode: "plan" } });
  const ask = await waitFor(async () => (await api("GET", `/api/runs/${t.taskId}`)).run.pendingAsk, 10000, "the plan waits for you");
  const argv = argvOf(t.taskId)[0];
  assert.equal(modeFlag(argv), "plan");
  assert.ok(argv.includes("--allow-dangerously-skip-permissions"), "full access on offer, for the approval");
  assert.ok(!argv.includes("--dangerously-skip-permissions"), "but not on");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/answer`, { askId: ask.id, behavior: "allow" })).ok, true);
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000);
  assert.match(JSON.stringify((await api("GET", `/api/runs/${t.taskId}`)).run.messages), /answer: allow mode: bypassPermissions"/);
  assert.equal(await modeOf(t.taskId), "bypassPermissions");

  const back = await spawnTask("my plan again", "stub:ask=plan\nstub:report=ready-for-review", { opts: { permissionMode: "plan" } });
  const ask2 = await waitFor(async () => (await api("GET", `/api/runs/${back.taskId}`)).run.pendingAsk, 10000, "the plan waits for you");
  assert.equal((await api("POST", `/api/runs/${back.taskId}/answer`, { askId: ask2.id, behavior: "deny", message: "smaller" })).ok, true);
  await waitFor(statusIs(back.taskId, "ready-for-review"), 15000);
  assert.match(JSON.stringify((await api("GET", `/api/runs/${back.taskId}`)).run.messages), /answer: deny \(smaller\)/);
  assert.equal(await modeOf(back.taskId), "plan", "nothing approved, nothing switched");

  // Your default on Auto: an approved plan builds in Auto.
  await api("POST", "/api/config", { followup: { modes: { claude: "auto" } } });
  try {
    const a = await spawnTask("my auto plan", "stub:ask=plan\nstub:report=ready-for-review", { opts: { permissionMode: "plan" } });
    const ask3 = await waitFor(async () => (await api("GET", `/api/runs/${a.taskId}`)).run.pendingAsk, 10000, "the plan waits for you");
    assert.ok(!argvOf(a.taskId)[0].includes("--allow-dangerously-skip-permissions"), "full access isn't on offer");
    assert.equal((await api("POST", `/api/runs/${a.taskId}/answer`, { askId: ask3.id, behavior: "allow" })).ok, true);
    await waitFor(statusIs(a.taskId, "ready-for-review"), 15000);
    assert.match(JSON.stringify((await api("GET", `/api/runs/${a.taskId}`)).run.messages), /answer: allow mode: auto"/);
    assert.equal(await modeOf(a.taskId), "auto");
  } finally {
    await api("POST", "/api/config", { followup: { modes: { claude: "bypassPermissions" } } });
  }
});

test("Cursor's questions and plan, skipped headless, wait for you after its turn: answered once into its own session, approved, built", async () => {
  const t = await spawnTask("cursor plan", "Plan the export cache.\nstub:cursorask", { opts: { agent: "cursor", permissionMode: "plan" } });
  const runOf = async () => (await api("GET", `/api/runs/${t.taskId}`)).run;
  const summary = async () => (await api("GET", "/api/runs")).runs.find((r) => r.runId === t.taskId);
  const p = await waitFor(async () => (await runOf()).pendingAsk, 15000, "Cursor's questions wait for you");
  await waitFor(idle(t.taskId), 10000, "turn over");
  assert.deepEqual([p.later, p.tool, p.questions, p.plan], [true, "askQuestion", 2, true]);
  const reply = (await runOf()).messages.filter((m) => m.role === "assistant").pop();
  const q = reply.steps.find((s) => s.name === "askQuestion");
  const plan = reply.steps.find((s) => s.name === "createPlan");
  assert.deepEqual([q.ask.id, q.ask.state, plan.ask.id, plan.ask.state], [p.id, "pending", p.id, "pending"], "one group, waiting on you");
  assert.deepEqual(q.ask.questions.map((x) => [x.id, x.multiSelect, x.options.map((o) => !!o.recommended)]), [["storage", false, [true, false]], ["backfill", false, [true, false]]]);
  assert.equal(q.ask.questions[0].options[0].plain, "A new table, filled as exports run");
  assert.equal(q.ask.questions[0].question, "Where should each exported file's **checksum** live?", "Cursor's Markdown prompt");
  assert.ok(plan.ask.plan.length > 4000 && plan.ask.plan.endsWith("END-OF-PLAN"), "the whole plan, past the 4,000 characters raw keeps");
  assert.ok(plan.raw.length <= 4000, "the tool's own input stays clipped");
  assert.equal(plan.ask.title, "Download each file once per export (v1)");
  const s1 = await summary();
  assert.deepEqual([s1.status, s1.awaiting, s1.ask.later, s1.ask.questions, s1.ask.plan], ["needs", true, true, 2, true]);
  assert.match(s1.askedFor, /checksum/);
  assert.equal(meta(t.taskId).status, "needs-input");
  assert.equal(argvOf(t.taskId).length, 1, "no nudge, no turn of its own");
  assert.ok(stubLines(t.taskId).find((l) => l.prompt != null).prompt.endsWith(`Alex approves or rejects it at the dashboard: once approved you build it straight away, so write the plan as something you are about to do. ${CURSOR_ASKS}`), "told its skipped askQuestion waits for you");

  // Nothing is answered for you: every question needs its answer, recommended or not, and approving isn't answering.
  const half = await api("POST", `/api/runs/${t.taskId}/answer`, { askId: p.id, behavior: "allow", answers: { storage: "A new table, filled as exports run (Recommended)" } });
  assert.equal(half.status, 409);
  assert.match(half.error, /answer question 2 too/);
  assert.equal((await runOf()).pendingAsk.id, p.id, "still waiting");
  // A restart keeps it: it waits on you, not on a process.
  await stopServer();
  await startServer();
  assert.equal((await runOf()).pendingAsk.id, p.id, "kept over a restart");
  assert.equal((await runOf()).messages.filter((m) => m.role === "assistant").pop().steps.find((x) => x.name === "askQuestion").ask.state, "pending");

  // Two clicks, one answer: the second finds it answered.
  const answers = { storage: "A new table, filled as exports run (Recommended)", backfill: ["On their next export", "and log the misses"] };
  const [a, b] = await Promise.all([api("POST", `/api/runs/${t.taskId}/answer`, { askId: p.id, behavior: "allow", answers }), api("POST", `/api/runs/${t.taskId}/answer`, { askId: p.id, behavior: "allow", answers })]);
  assert.deepEqual([a.ok, b.ok].sort(), [false, true], JSON.stringify([a, b]));
  assert.equal([a, b].find((x) => !x.ok).status, 409);
  const p2 = await waitFor(async () => (await runOf()).pendingAsk, 15000, "the revised plan");
  await waitFor(idle(t.taskId), 10000, "turn over");
  const turns = argvOf(t.taskId);
  assert.equal(turns.length, 2, "one resume, once");
  assert.ok(!turns[0].includes("--resume"));
  assert.equal(turns[1][turns[1].indexOf("--resume") + 1], `cu-${stubLines(t.taskId).find((l) => l.argv).pid}`, "its own session");
  assert.equal(turns[1][turns[1].indexOf("--mode") + 1], "plan", "answering isn't approving: it still plans");
  const said = stubLines(t.taskId).filter((l) => l.prompt != null).pop().prompt;
  assert.match(said, /Answers to your questions \(Export cache choices\):/);
  assert.match(said, /1\. Where should each exported file's checksum live\? \[storage\]\n {3}Answer: A new table, filled as exports run \(Recommended\)/);
  assert.match(said, /Answer: On their next export; and log the misses/);
  assert.match(said, /Don't build anything until I approve the plan/);
  assert.ok(!said.includes(CURSOR_ASKS), "said once per session");
  const settled = (await runOf()).messages.filter((m) => m.role === "assistant").slice(-2)[0].steps;
  assert.deepEqual(settled.filter((x) => x.ask).map((x) => [x.name, x.ask.state]), [["askQuestion", "allowed"], ["createPlan", "cancelled"]], "the draft is set aside, not approved");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/answer`, { askId: p.id, behavior: "allow", answers })).status, 409, "an old id finds nothing");

  // The revised plan alone: sent back needs words, then approval builds it in your working mode.
  assert.deepEqual([p2.tool, p2.questions, p2.plan], ["createPlan", 0, true]);
  assert.match((await api("POST", `/api/runs/${t.taskId}/answer`, { askId: p2.id, behavior: "deny" })).error, /say what to change/);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/answer`, { askId: p2.id, behavior: "deny", message: "Keep the backfill out of it" })).ok, true);
  const p3 = await waitFor(async () => {
    const r = await runOf();
    return r.pendingAsk && r.pendingAsk.id !== p2.id && r.pendingAsk;
  }, 15000, "the plan once more");
  await waitFor(idle(t.taskId), 10000, "turn over");
  assert.match(stubLines(t.taskId).filter((l) => l.prompt != null).pop().prompt, /Change the plan before I approve it:\n\nKeep the backfill out of it/);
  assert.equal(await modeOf(t.taskId), "plan", "sent back, still planning");
  // Cursor keeps the mode a chat started in and resumes in it: the build turn sets the chat's first.
  const store = cursorStore(`cu-${stubLines(t.taskId).find((l) => l.argv).pid}`, "plan");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/answer`, { askId: p3.id, behavior: "allow" })).mode, "run-everything");
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "built");
  const last = argvOf(t.taskId).pop();
  assert.ok(last.includes("--force") && !last.includes("--mode"), "built in full access");
  assert.deepEqual(store(), { agentId: "x", name: "New Agent", mode: "default", approvalMode: "unrestricted", isRunEverything: true }, "its stored mode and approval level, and nothing else, changed");
  assert.match(stubLines(t.taskId).filter((l) => l.prompt != null).pop().prompt, /I approved your plan "Download each file once per export \(v3\)"\. Build it now\./);
  assert.equal((await runOf()).pendingAsk, undefined);
  assert.equal((await summary()).ask, null);
});

test("Cursor's questions: none recommended, a multi-select; a message you send instead moves the chat on; relay on, Cursor decides", async (t0) => {
  const t = await spawnTask("cursor plain", "stub:cursorask=plain", { opts: { agent: "cursor", permissionMode: "plan" } });
  const runOf = async () => (await api("GET", `/api/runs/${t.taskId}`)).run;
  const p = await waitFor(async () => (await runOf()).pendingAsk, 15000, "waiting on you");
  await waitFor(idle(t.taskId), 10000, "turn over");
  const q = (await runOf()).messages.filter((m) => m.role === "assistant").pop().steps.find((s) => s.name === "askQuestion");
  assert.deepEqual(q.ask.questions.map((x) => [x.multiSelect, x.options.some((o) => o.recommended)]), [[false, false], [true, false]]);
  // You write your own message instead: the group is settled as moved on, never answered for you.
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "Go with the table and a backfill job." })).ok, true);
  await waitFor(async () => argvOf(t.taskId).length === 2, 10000, "your message's turn");
  await waitFor(idle(t.taskId), 10000, "turn over");
  const before = (await runOf()).messages.filter((m) => m.role === "assistant").slice(-2)[0];
  assert.deepEqual(before.steps.filter((s) => s.ask).map((s) => [s.ask.state, s.ask.answer]), [["cancelled", "Moved on: the chat carried on before an answer"], ["cancelled", "Moved on: the chat carried on before an answer"]]);
  const again = (await runOf()).pendingAsk;
  assert.ok(again && again.id !== p.id, "its new turn asked again: a new group");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/answer`, { askId: p.id, behavior: "allow", answers: { storage: "x", backfill: "y" } })).status, 409, "the old one can't be answered");
  // Dismissed: settled with nothing sent.
  assert.equal((await api("POST", `/api/runs/${t.taskId}/answer`, { askId: again.id, behavior: "dismiss" })).ok, true);
  assert.equal((await runOf()).pendingAsk, undefined);
  assert.equal(argvOf(t.taskId).length, 2, "nothing sent");

  // Relay on: Cursor went on deciding for itself and Bridge approves the plan, as it does every plan relay covers.
  await relay(true);
  t0.after(() => relay(false));
  const r = await spawnTask("cursor relay", "stub:cursorask", { opts: { agent: "cursor", permissionMode: "plan" } });
  await waitFor(statusIs(r.taskId, "ready-for-review"), 20000, "approved and built");
  const rr = (await api("GET", `/api/runs/${r.taskId}`)).run;
  assert.equal(rr.pendingAsk, undefined, "nothing waits on you");
  assert.equal(rr.messages.find((m) => m.role === "assistant").steps.find((s) => s.name === "askQuestion").ask.state, "asked", "left as Cursor left it");
  assert.ok(!stubLines(r.taskId).find((l) => l.prompt != null).prompt.includes(CURSOR_ASKS), "relay's Cursor decides for itself: not told to wait");
});

test("a Cursor chat moved off Run Everything stops running everything: its stored flag goes off before the next turn", async () => {
  const t = await spawnTask("cursor narrows", "stub:report=ready-for-review", { opts: { agent: "cursor", permissionMode: "run-everything" } });
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "first turn");
  await waitFor(idle(t.taskId), 10000, "turn over");
  // Cursor keeps Run Everything in the chat once a --force turn ran, and a resume without flags inherits it.
  const store = cursorStore(`cu-${stubLines(t.taskId).find((l) => l.argv).pid}`, "default");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/opts`, { opts: { permissionMode: "allowlist" } })).ok, true);
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "Carry on." })).ok, true);
  await waitFor(async () => argvOf(t.taskId).length === 2, 10000, "the next turn");
  await waitFor(idle(t.taskId), 10000, "turn over");
  const last = argvOf(t.taskId).pop();
  assert.ok(last.includes("--resume") && !last.includes("--force"), "no --force");
  assert.deepEqual(store(), { agentId: "x", name: "New Agent", mode: "default", approvalMode: "allowlist", isRunEverything: false }, "the chat's own flag is off too");
  // A row Bridge can't set: the turn fails unstarted rather than run on what the row says.
  const file = path.join(HISTORY, ".cursor", "chats", "0123456789abcdef0123456789abcdef", `cu-${stubLines(t.taskId).find((l) => l.argv).pid}`, "store.db");
  const db = new DatabaseSync(file);
  db.prepare("update meta set value = 'not json' where key = '0'").run();
  db.close();
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "And again." })).ok, true);
  const failed = await waitFor(async () => {
    const r = (await api("GET", `/api/runs/${t.taskId}`)).run.messages.filter((m) => m.role === "assistant").pop();
    return r && r.state === "error" && r;
  }, 10000, "the refused turn");
  assert.match(JSON.stringify(failed), /Bridge couldn't set this Cursor chat's stored mode to Agent \(allowlist\), so the turn didn't start/);
  assert.equal(argvOf(t.taskId).length, 2, "Cursor never ran");
});

test("approving a Cursor plan whose turn can't start leaves the plan waiting", async () => {
  const t = await spawnTask("cursor plan unset", "stub:cursorask=plan", { opts: { agent: "cursor", permissionMode: "allowlist" } });
  const runOf = async () => (await api("GET", `/api/runs/${t.taskId}`)).run;
  const p = await waitFor(async () => (await runOf()).pendingAsk, 15000, "the plan waits");
  await waitFor(idle(t.taskId), 10000, "turn over");
  cursorStore(`cu-${stubLines(t.taskId).find((l) => l.argv).pid}`, "default");
  const db = new DatabaseSync(path.join(HISTORY, ".cursor", "chats", "0123456789abcdef0123456789abcdef", `cu-${stubLines(t.taskId).find((l) => l.argv).pid}`, "store.db"));
  db.prepare("update meta set value = 'not json' where key = '0'").run();
  db.close();
  const res = await api("POST", `/api/runs/${t.taskId}/answer`, { askId: p.id, behavior: "allow" });
  assert.equal(res.ok, false);
  assert.match(res.error, /couldn't set this Cursor chat's stored mode to Agent \(allowlist\)/);
  assert.equal((await runOf()).pendingAsk.id, p.id, "still waiting on you");
  assert.equal(argvOf(t.taskId).length, 1, "no turn started");
});

test("a Cursor turn that ends on its plan waits on it in any mode, Bypass too; one that builds after it doesn't; relay approves it, tagged, and the next turn builds", async (t0) => {
  const runOf = async (id) => (await api("GET", `/api/runs/${id}`)).run;
  const replies = async (id) => (await runOf(id)).messages.filter((m) => m.role === "assistant");
  const planOf = (m) => m.steps.find((s) => s.name === "createPlan");
  const summary = async (id) => (await api("GET", "/api/runs")).runs.find((r) => r.runId === id);
  const prompts = (id) => stubLines(id).filter((l) => l.prompt != null).map((l) => l.prompt);

  // Bypass, relay off (woken by a message, as a PR review does): the turn ends on the plan, so it waits on you.
  const t = await spawnTask("cursor bypass plan", "stub:report=ready-for-review", { opts: { agent: "cursor", permissionMode: "run-everything" } });
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "first turn");
  assert.equal((await api("POST", `/api/runs/${t.taskId}/followup`, { text: "Address the review.\nstub:cursorask=plan" })).ok, true);
  const p = await waitFor(async () => (await runOf(t.taskId)).pendingAsk, 15000, "the plan waits on you");
  await waitFor(idle(t.taskId), 10000, "turn over");
  assert.deepEqual([p.later, p.tool, p.questions, p.plan], [true, "createPlan", 0, true]);
  const plan = planOf((await replies(t.taskId)).pop());
  assert.deepEqual([plan.ask.id, plan.ask.state], [p.id, "pending"]);
  assert.ok(plan.ask.plan.length > 4000 && plan.ask.plan.endsWith("END-OF-PLAN"), "its record opens on the whole plan, not the call's one-line result");
  const s = await summary(t.taskId);
  assert.deepEqual([s.status, s.ask.plan, s.ask.questions], ["needs", true, 0]);
  assert.match(s.askedFor, /^review the plan: Download each file once per export \(v1\)$/);
  // Approved, it builds in the mode it was in.
  const ok = await api("POST", `/api/runs/${t.taskId}/answer`, { askId: p.id, behavior: "allow" });
  assert.deepEqual([ok.ok, ok.mode], [true, undefined]);
  await waitFor(async () => (await replies(t.taskId)).length === 3 && (await replies(t.taskId)).pop().state === "done", 15000, "built");
  assert.match(prompts(t.taskId).pop(), /I approved your plan "Download each file once per export \(v1\)"\. Build it now\./);
  assert.equal(await modeOf(t.taskId), "run-everything");
  assert.equal(planOf((await replies(t.taskId))[1]).ask.state, "allowed");

  // Allowlist: ending on the plan waits too; building after it in the same turn leaves it a plain row.
  const a = await spawnTask("cursor edits plan", "stub:cursorask=plan", { opts: { agent: "cursor", permissionMode: "allowlist" } });
  const pa = await waitFor(async () => (await runOf(a.taskId)).pendingAsk, 15000, "allowlist: it waits");
  assert.deepEqual([pa.tool, pa.plan], ["createPlan", true]);
  const b = await spawnTask("cursor builds", "stub:cursorask=build", { opts: { agent: "cursor", permissionMode: "allowlist" } });
  const built = await waitFor(async () => {
    const r = (await replies(b.taskId)).pop();
    return r && r.state === "done" && r;
  }, 15000, "the building turn");
  await waitFor(idle(b.taskId), 10000, "turn over");
  assert.equal((await runOf(b.taskId)).pendingAsk, undefined, "nothing waits on you");
  assert.equal(planOf(built).ask.state, "asked", "a plain record of the plan it built on");
  assert.equal((await summary(b.taskId)).ask, null);

  // Relay on, Bypass: relay approves the plan the turn ended on, tagged as relay's, and the next turn builds it.
  await relay(true);
  t0.after(() => relay(false));
  const r = await spawnTask("cursor relay bypass", "stub:cursorask=plan", { opts: { agent: "cursor", permissionMode: "run-everything" } });
  await waitFor(statusIs(r.taskId, "ready-for-review"), 20000, "approved and built");
  assert.equal((await runOf(r.taskId)).pendingAsk, undefined, "nothing waits on you");
  assert.deepEqual([planOf((await replies(r.taskId))[0]).ask.state, planOf((await replies(r.taskId))[0]).ask.by], ["allowed", "relay"]);
  assert.match(prompts(r.taskId)[1], /^\[harness\] Relay is on, so Bridge approved your plan\. Build it now, then update your report\. Build later asks straight away too/, "outside plan mode it needn't stop on the next plan");
  assert.equal(await modeOf(r.taskId), "run-everything", "no mode to leave");
  const line = relayLines().find((e) => e.taskId === r.taskId && e.handled === "relay");
  assert.deepEqual([line.text, line.what, line.ask], ['approved the plan "Download each file once per export (v1)"; building it', "plan", "Download each file once per export (v1)"]);
  // Relay on, plan mode: the same, and the chat goes to its working mode.
  const rp = await spawnTask("cursor relay plan", "stub:cursorask=plan", { opts: { agent: "cursor", permissionMode: "plan" } });
  await waitFor(statusIs(rp.taskId, "ready-for-review"), 20000, "approved and built");
  assert.equal(await modeOf(rp.taskId), "run-everything");
  assert.ok(relayLines().some((e) => e.taskId === rp.taskId && e.handled === "relay" && e.text === 'approved the plan "Download each file once per export (v1)"; building in Run Everything'));
});

test("Codex under relay: full access to build in; plan is its own plan mode, approved as it proposes and built on in full access in the same process; a steer goes in through turn/steer; an agent switch moves the mode", async (t0) => {
  await relay(true);
  t0.after(() => relay(false));
  // Bridge can't decide Codex's prompts, and its accept-edits sandbox can't commit, push or write the report.
  const full = await spawnTask("codex relay", "stub:report=ready-for-review", { opts: { agent: "codex" } });
  await waitFor(statusIs(full.taskId, "ready-for-review"), 15000, "report");
  assert.equal(await modeOf(full.taskId), "full-access");
  const sandboxes = (id) => stubLines(id).filter((l) => l.rpc === "turn/start").map((l) => l.params.sandboxPolicy.type);
  assert.deepEqual(sandboxes(full.taskId), ["dangerFullAccess"]);

  const t = await spawnTask("codex plan", "Plan the cache.\nstub:report=ready-for-review", { opts: { agent: "codex", permissionMode: "plan" } });
  await waitFor(statusIs(t.taskId, "ready-for-review"), 15000, "built after the plan");
  assert.deepEqual(sandboxes(t.taskId), ["readOnly", "dangerFullAccess"], "planned read-only, built in full access");
  const starts = stubLines(t.taskId).filter((l) => l.rpc === "turn/start");
  assert.deepEqual(starts.map((l) => (l.params.collaborationMode || {}).mode), ["plan", "default"], "Codex's own plan mode, then out of it");
  assert.deepEqual([...new Set(starts.map((l) => l.pid))].length, 1, "the build in the same process and thread");
  assert.ok(!stubLines(t.taskId).some((l) => l.rpc === "thread/resume"));
  assert.equal(await modeOf(t.taskId), "full-access");
  assert.ok(relayLines().some((e) => e.taskId === t.taskId && e.text === 'approved the plan "Add the store"'));

  // Handed to another agent while on its agent's working mode, a worker takes the new agent's; a mode you set stays.
  const claude = await spawnTask("relay handoff", "stub:report=ready-for-review", { opts: { agent: "claude" }, start: false });
  assert.equal(await modeOf(claude.taskId), "acceptEdits");
  assert.equal(cliAs({ BRIDGE_ROLE: "orchestrator" }, "agent", claude.taskId, "codex").code, 0);
  assert.equal(await modeOf(claude.taskId), "full-access");
  assert.equal((await api("POST", `/api/runs/${claude.taskId}/opts`, { opts: { agent: "claude" } })).opts.permissionMode, "acceptEdits");
  assert.equal((await api("POST", `/api/runs/${claude.taskId}/opts`, { opts: { permissionMode: "manual" } })).ok, true);
  assert.equal((await api("POST", `/api/runs/${claude.taskId}/opts`, { opts: { agent: "codex" } })).opts.permissionMode, "read-only", "its rung, as Codex's own");
  // Handed to Codex while its Claude turn plans: the approval builds this turn in Claude's mode, the next in Codex's.
  const mid = await spawnTask("relay plan handoff", "stub:wait=2\nstub:ask=plan\nstub:report=ready-for-review", { opts: { agent: "claude", permissionMode: "plan" } });
  await waitFor(async () => (await api("GET", "/api/state")).jobs.running.includes(mid.taskId), 5000, "planning");
  assert.equal(cliAs({ BRIDGE_ROLE: "orchestrator" }, "agent", mid.taskId, "codex").code, 0);
  await waitFor(statusIs(mid.taskId, "ready-for-review"), 15000, "approved and built");
  const steps = (await api("GET", `/api/runs/${mid.taskId}`)).run.messages.filter((m) => m.role === "assistant").flatMap((m) => m.steps || []);
  assert.equal(steps.find((s) => s.name === "ExitPlanMode").ask.state, "allowed");
  assert.equal(await modeOf(mid.taskId), "full-access");

  // Codex takes a steer into the running turn (turn/steer), in the same process.
  const s = await spawnTask("codex steer", "stub:wait=2", { opts: { agent: "codex" } });
  await waitFor(async () => (await api("GET", "/api/state")).jobs.running.includes(s.taskId), 5000, "running");
  const r = await api("POST", `/api/runs/${s.taskId}/followup`, { text: "and the empty case", mode: "steer" });
  assert.equal(r.steered, true);
  await waitFor(idle(s.taskId), 10000, "idle");
  assert.ok(stubLines(s.taskId).some((l) => l.rpc === "turn/steer"));
  assert.equal(argvOf(s.taskId).length, 1);
  const steered = (await messagesOf(s.taskId)).filter((m) => m.role === "assistant").pop();
  assert.equal(steered.steps.find((x) => x.kind === "steer").state, "read");
  assert.ok(steered.steps.some((x) => x.kind === "text" && x.text.includes("Steered: and the empty case")));
});
