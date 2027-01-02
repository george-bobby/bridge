/**
 * Jobs — the thing that makes a chat a chat.
 *
 * Two kinds, one machine:
 *
 *   task       a worker's first turn, from a brief: `bridge spawn`, New task,
 *              or a Slack thread. It reads the brief and begins, in its own
 *              worktree.
 *   followup   every later turn: a message you typed, or one the harness
 *              sends (a relay, an answer, a nudge). It resumes the chat's
 *              session, on Claude Code, Codex, Cursor or Devin (the last
 *              three translated by server/agents.js), in the chat's workdir.
 *
 * Both default to running with permissions skipped:
 * they edit files, push commits and can reply in Slack. That is the point — a
 * dashboard where you can only leave notes is an archive, not a control panel.
 * The composer can narrow any single chat to plan, manual or edit mode (see
 * permissionArgs in server/session.js), and also picks the repo, model, effort and context
 * window per chat; Settings only supplies the starting values.
 *
 * Session continuity is by minted uuid rather than by scraping one out of the
 * output: the first job in a chat passes `--session-id <uuid>` and every later
 * one passes `--resume <uuid>`, so a follow-up already knows what the earlier
 * turns did.
 *
 * ## The session can talk back
 *
 * Jobs are spawned over the CLI's bidirectional stream protocol
 * (`--input-format stream-json` with a live stdin) rather than as a one-shot
 * `-p "<prompt>"`, and with `--permission-prompt-tool stdio`. That single flag
 * is what turns this from a viewer into a console:
 *
 *   - the CLI emits `control_request`/`can_use_tool` on stdout instead of
 *     silently refusing, so *you* decide, from the dashboard, mid-run;
 *   - it enables AskUserQuestion, EnterPlanMode and ExitPlanMode, which are
 *     absent from a headless session's toolset otherwise. A plan-mode run can
 *     now hand you a plan and wait, and you approve it into a build.
 *
 * Those prompts are the agent's own (the guard only ever denies) and reach
 * you unless Bridge answers them itself (onAsk, server/relay.js live()): a
 * worker relay covers leaves none waiting. Under `bypassPermissions` only
 * questions, plan approvals and Claude Code's own checks (an rm it can't
 * resolve) route here; Bridge allows the last itself, so a full-access job
 * stops only when it genuinely needs an answer. Codex and Devin raise theirs
 * through their adapters (server/agents.js), as the same control request.
 *
 * With a live stdin the child doesn't exit on its own: it waits for more
 * input. `result` is the signal to close stdin, and that is the only way a
 * job ends cleanly — see `wire()` in server/stream.js. Not while Claude has more coming (a
 * background task, a /loop's scheduled prompt): it starts turns of its own,
 * whose permission prompts need stdin like any other, and a message sent
 * meanwhile goes into the same process as a turn of its own.
 *
 * This file starts, queues and stops turns. What runs now is server/live.js,
 * what a session starts with server/session.js, and the parser that folds a
 * turn's output into its reply server/stream.js.
 */

const { spawn } = require("child_process");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const projects = require("./projects");
const agents = require("./agents");
const env = require("./env");
const store = require("./store");
const bus = require("./bus");
const tasks = require("./tasks");
const memory = require("./memory");
const roster = require("./roster");
const checkpoint = require("./checkpoint");
const relay = require("./relay");
const modes = require("./modes");
const asks = require("./asks");
const suggest = require("./suggest");
const { readJson, writeJson } = require("./text");
const versions = require("./versions");
const adaptive = require("./adaptive");
const failover = require("./failover");
const { events, pending, running, isRunning, reserved, retrying, awaitAgent, reserve, runningIds, activeTurns, sessionPids, activity, turns, awaitingIds, announceStart, waitingIds, pendingPermissions, liveAsks, pendingCount, briefingImport } = require("./live");
const { BRIDGE, WORKTREES, workingMode, startMode, agentMode, modeMove, resolveWorkdir, permissionArgs, tuneOf, modeLine, roleOf, mcpPolicy, codexMcpOff, sessionSettings, guardCommand, fill, projectOf, systemPrompt, relayLine, relayOf, orchestratorRoster, rosterRows, lead, MCP_OFF, mcpLabel, routingLine, asksLine, FROM_ORCHESTRATOR, fromOrchestrator, mcpWaitMs, sessionEnv, terminalCommand } = require("./session");
const { wire, writeLine, addLiveStep, flushLive } = require("./stream");

/* ------------------------------------------------------------------ launch */

/** A worker whose worktree is still being made, or couldn't be (harness.spawnTask), runs nothing. */
function ready(run) {
  if (run.setup === "pending") throw new Error("its worktree is still being set up");
  if (run.setup) throw new Error("its worktree couldn't be set up: start the task again");
}

function launch(run, { prompt: text, kind, config, label, sender, by = "" }) {
  const ask = fromOrchestrator(text, by);
  ready(run);
  // A turn that starts before Cursor's questions or plan are answered moves
  // the chat on: they're settled, never brought back (asks.js).
  const left = kind !== "compact" && asks.group(run);
  if (left) {
    asks.close(left, "cancelled", "Moved on: the chat carried on before an answer");
    delete run.pendingAsk;
  }
  const role = roleOf(run);
  let opts = store.jobOpts(config, run);
  let adaptiveChoice = role === "orchestrator" && kind !== "compact" ? adaptive.choose(run, ask, { permissionMode: opts.permissionMode, fallback: opts }) : null;
  if (adaptiveChoice) opts = { ...opts, ...adaptive.opts(adaptiveChoice) };
  // Its agent nearly or fully spent: the turn starts on the next one (server/failover.js).
  const moved = kind !== "compact" ? failover.before(run, opts, config) : null;
  if (moved && moved.adaptive) {
    adaptiveChoice = null;
    opts = { ...opts, agent: moved.agent, agentModel: "", ...(moved.agent === "claude" ? { model: store.jobOpts(config, null).model } : {}) };
  } else if (moved) opts = store.jobOpts(config, run);
  // An adaptive pick or failover may have changed the agent: its own mode on the chat's rung, else your default for it.
  opts = { ...opts, permissionMode: store.modeAfter(config, run, opts) };
  const turnPrompt = kind === "followup" ? lead(ask, modeLine(run, opts)) : ask;
  const workdir = resolveWorkdir(run);
  const model = opts.model || "opus";

  // Mint the chat's Claude session id on Claude's first turn here; reuse it
  // after. Turns other agents ran never made a Claude session to resume.
  const agentHere = opts.agent || "claude";
  const claudeBefore = (run.messages || []).some((m) => m.role === "assistant" && m.agent === "claude" && (m.state === "done" || m.state === "stopped" || m.turns > 0));
  // A retry or a fork carries on from a reply partway through: a copy of the
  // session that produced it, cut there (rewind.rewindSession).
  // Each try gets its own copy: one that failed before answering may exist.
  const fork = agentHere === "claude" && run.resumeAt && !run.resumeAt.agent ? run.resumeAt : null;
  // Codex's: a fork of the thread through the turn kept (the adapter's thread/fork).
  const codexFork = agentHere === "codex" && run.resumeAt && run.resumeAt.agent === "codex" ? run.resumeAt : null;
  const fresh = !fork && agentHere === "claude" && (!run.sessionId || !claudeBefore);
  if (fresh || fork) run.sessionId = crypto.randomUUID();

  const agent = opts.agent || "claude";
  // The model, effort, fast mode and window as this agent runs them (agents.tune).
  const tuned = tuneOf(agent, opts);
  // Another agent worked here since this one last did: brief it first.
  // A session compacted without a native /compact restarts its agent with
  // the summary taken at compaction instead.
  const compacted = kind !== "compact" && run.compactBrief && run.compactBrief.agent === agent ? run.compactBrief.text : "";
  if (compacted) delete run.compactBrief;
  const report = role === "orchestrator" ? null : tasks.readReport(run.runId);
  const brief = kind === "compact" ? "" : compacted || agents.handoff(run, agent, { meta: tasks.readMeta(run.runId) || {}, report, ask: kind === "followup" ? ask : "" });
  if (adaptiveChoice) store.appendMessage(run, { role: "event", phase: "agent", text: adaptive.event(adaptiveChoice) });
  if (brief && !compacted) store.appendMessage(run, { role: "event", phase: "handoff", text: `Handed over to **${agents.AGENTS[agent].label}** with a briefing of the session so far` });
  let prompt = lead(lead(lead(turnPrompt, kind === "compact" ? "" : asksLine(sender, ask)), brief), (fork || codexFork) && kind !== "compact" ? (fork || codexFork).note : "");
  // A chat imported from an agent's own history resumes a session Bridge
  // never set up, and a resumed session keeps the system prompt it started
  // with: its first turn here carries Bridge's instructions inline.
  // Recorded only once that turn completes (wire's finish), so a launch that
  // fails brings the instructions again next time.
  if (run.imported && !run.imported.briefed && kind !== "compact") {
    try {
      prompt = `<instructions>\n${systemPrompt(run, config)}\n</instructions>\n\n${prompt}`;
      briefingImport.add(run.runId);
    } catch {}
  }
  // The orchestrator's system prompt (relay line, MCP line, roster) is kept
  // for the whole chat: a later turn carries what changed since, once.
  if (role === "orchestrator") {
    const firstTurn = agent === "claude" ? fresh : !(run.agentSessions || {})[agent];
    const now = rosterRows(run);
    if (kind !== "compact") {
      const on = relayOf(run);
      const mcp = mcpPolicy("orchestrator", config, projectOf(run));
      const notes = [];
      if (!firstTurn && !run.imported && run.relaySeen !== on) notes.push(`(Bridge: relay changed. ${relayLine(on)})`);
      if (!firstTurn && JSON.stringify(run.mcpSeen || "all") !== JSON.stringify(mcp)) notes.push(mcp === "none" ? `(Bridge: ${MCP_OFF})` : `(Bridge: this chat's MCP servers are now ${mcpLabel(mcp)}.)`);
      if (!firstTurn) notes.push(run.rosterSeen ? roster.diff(run.rosterSeen, now, { bridge: BRIDGE }) : `(Bridge: where every chat stands now.\n${orchestratorRoster(run)})`);
      if (!firstTurn) notes.push(routingLine(role, sender));
      prompt = lead(prompt, notes.filter(Boolean).join("\n\n"));
      run.relaySeen = on;
      run.mcpSeen = mcp;
    }
    run.rosterSeen = now;
  }
  const reply = store.appendMessage(run, {
    role: "assistant",
    reportBefore: versions.snapshot(report),
    kind,
    label,
    text: "",
    steps: [],
    state: "running",
    agent,
    model: agent === "claude" ? model : tuned.model || "default",
    // The Claude session this turn runs in: a later retry or fork cuts a copy of it.
    ...(agent === "claude" ? { session: run.sessionId } : {}),
    // The window Claude runs in, from the catalog, until its result says: the meter fills against it mid-turn.
    ...(agent === "claude" && (tuned.compact || tuned.window) ? { contextWindow: tuned.compact || tuned.window } : {}),
    workdir,
    // Stamped so the turn footer can say what this particular job ran with —
    // the chat's settings may well have moved on by the time you read it back.
    permissionMode: opts.permissionMode,
    effort: tuned.effort,
    ...(tuned.fast ? { fast: true } : {}),
    cost: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, thinking: 0 },
  });
  if (run.retryVersions && (label === "retry" || kind === "task")) {
    reply.versions = run.retryVersions;
    delete run.retryVersions;
  }
  store.saveRun(run);
  bus.broadcast("message", { runId: run.runId, message: reply });

  const args = [
    "-p",
    "--model",
    tuned.model,
    ...permissionArgs(opts.permissionMode, opts.permissionMode === "plan" ? workingMode(run.runId, projectOf(run), "claude", config) : ""),
    // The prompt travels on stdin as a stream-json message rather than in argv,
    // because stdin has to stay open anyway: it is the channel a permission
    // answer goes back down. See wire()'s control_request handling.
    "--input-format",
    "stream-json",
    // What makes a prompt reach the dashboard instead of being auto-refused,
    // and what puts AskUserQuestion / ExitPlanMode in the session's toolset at
    // all. Passed in every mode — under full access it only routes the tools
    // that genuinely cannot proceed without a human.
    "--permission-prompt-tool",
    "stdio",
    "--output-format",
    "stream-json",
    "--verbose",
    // Without this the CLI only emits a content block once it is *finished*, so
    // a two-minute think lands as one lump and "streaming" means a spinner. With
    // it, thinking and prose arrive as deltas — which is the whole point of
    // watching a run rather than reading it afterwards. It also brings the
    // `thinking_tokens` counters, which is where the live token meter comes from.
    "--include-partial-messages",
    // Echoes each user message once the session has read it: how a message
    // steered into the running turn is known to have landed (see steer()).
    "--replay-user-messages",
    ...(fork ? ["--resume", fork.from, "--fork-session", "--session-id", run.sessionId, "--resume-session-at", fork.at] : [fresh ? "--session-id" : "--resume", run.sessionId]),
  ];
  if (tuned.effort) args.push("--effort", tuned.effort);
  // bin/bridge and the data folder (report, artifacts, memory), never the whole
  // checkout: it holds every other chat's worktree.
  for (const dir of [path.dirname(BRIDGE), env.dataDir]) {
    if (dir !== workdir && !dir.startsWith(workdir + path.sep)) args.push("--add-dir", dir);
  }
  // Every harness session gets the guard hook, its role's MCP servers and instructions.
  args.push("--settings", sessionSettings(role, config, projectOf(run), { fast: tuned.fast, compact: tuned.compact, workdir }));
  let sysFile = "";
  try {
    // By file rather than argv: the memory block can run to tens of KB, and on
    // this machine a node process with a long argv is SIGKILLed outright. The
    // file is also the place to look when asking "what was this worker told?".
    sysFile = role === "orchestrator" ? path.join(tasks.DIR, `${run.runId}.system.md`) : path.join(tasks.paths(run.runId).dir, "system.md");
    fs.mkdirSync(path.dirname(sysFile), { recursive: true });
    fs.writeFileSync(sysFile, systemPrompt(run, config));
    args.push("--append-system-prompt-file", sysFile);
  } catch (e) {
    // A missing instructions file must not stop a run; say so in the transcript.
    store.appendMessage(run, { role: "event", phase: "harness", text: `instructions not loaded: ${e.message}` });
  }
  if (role !== "orchestrator" && kind !== "compact") tasks.writeMeta(run.runId, { status: "working", lastStartAt: Math.floor(Date.now() / 1000) });
  // A worker's files as this turn finds them, for a retry or a fork. Taken
  // while the agent boots: its prompt waits for it (a few hundred ms at most).
  const gate = role === "orchestrator" || kind === "compact" ? Promise.resolve(null) : checkpointTurn(run.runId, reply.id, workdir);

  if (agent !== "claude") return launchAgent(run, { agent, opts, tuned, workdir, reply, prompt, kind, role, sysFile, gate, config, fork: codexFork });

  // A .js agent (the test stub) runs under this node directly: going through
  // `#!/usr/bin/env node` can land on a version-manager shim (mise), and the
  // mise shim is SIGKILLed on a long argv like the appended system prompt.
  const [bin, argv] = env.claudeBin.endsWith(".js") ? [process.execPath, [env.claudeBin, ...args]] : [env.claudeBin, args];
  const wait = !fresh && kind !== "compact" ? mcpWaitMs(role, config, projectOf(run)) : 0;
  // On, Claude makes them even near a usage limit and after unused ones (its own back-off); paused off screen.
  const suggests = suggest.on(config);
  const child = spawn(bin, argv, { cwd: workdir, stdio: ["pipe", "pipe", "pipe"], env: { ...sessionEnv(run, role, workdir), ...(wait ? { CLAUDE_CODE_MCP_STARTUP_WAIT_MS: String(wait) } : {}), ...(suggests ? { CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "true" } : {}) } });

  running.set(run.runId, {
    child,
    msgId: reply.id,
    kind,
    role,
    startedAt: Date.now(),
    lastEventAt: Date.now(),
    openTool: "",
    asks: new Map(),
    reportHashBefore: reply.reportBefore,
    // Claude's stdin stays open for the turn, so a message can be steered in.
    live: kind !== "compact",
    steers: [],
    // What Bridge answering a prompt itself needs (onAsk): where the session
    // works, its project and its mode (full access; plan, until approved).
    workdir,
    project: projectOf(run),
    permissionMode: opts.permissionMode,
    gate,
    // Where its standard window compacts: the window the meter reads.
    compact: tuned.compact || 0,
    // What it was launched with: a chat tuned otherwise since can't take a turn in it.
    tuning: JSON.stringify(tuned),
    suggests,
    // A further turn into this process (jobs.wire deliver), and an interrupt
    // that ends only the turn: its background tasks run on (perTaskStopAffordance).
    sendTurn: (text) => writeLine(child, { type: "user", message: { role: "user", content: text } }),
    interruptTurn: () => writeLine(child, { type: "control_request", request_id: `interrupt-${Date.now().toString(36)}`, request: { subtype: "interrupt", spare_background_tasks: true } }),
  });
  events.emit("start", { runId: run.runId, kind, role });
  announceStart();
  heard(run.runId, child);
  wire(child, run.runId, reply.id, kind, gate);

  // A broken pipe here is the child having died before it read anything — the
  // 'error'/'close' handlers in wire() own that, and an unhandled EPIPE on the
  // stream would take the whole dashboard down with it.
  child.stdin.on("error", () => {});
  // The handshake the CLI expects from a stream-json client. It is also what
  // it answers with the session's command list, which we don't need — but
  // skipping the handshake is not a documented option, so send it. Bridge
  // stops each background task on its own (stop_task), so an interrupt spares them.
  writeLine(child, { type: "control_request", request_id: "init", request: { subtype: "initialize", hooks: {}, perTaskStopAffordance: true, ...(suggests ? { promptSuggestions: true } : {}) } });
  pauseSuggestions(run.runId);
  gate.then(() => writeLine(child, { type: "user", message: { role: "user", content: prompt } }));
  return reply;
}

/** A turn's checkpoint (server/checkpoint.js), or null; never slower than 15s. */
function checkpointTurn(runId, msgId, dir) {
  if (!dir || !fs.existsSync(dir)) return Promise.resolve(null);
  let timer;
  const late = new Promise((resolve) => (timer = setTimeout(resolve, 15000, null)));
  return Promise.race([checkpoint.take(dir, runId, msgId), late]).finally(() => clearTimeout(timer));
}

/** The agent's first word on stdout: a turn that fails before it never started (`spoke` on the end event, server/errors.js). */
function heard(runId, child) {
  child.stdout.once("data", () => {
    const job = running.get(runId);
    if (job && job.child === child) job.spoke = true;
  });
}

/**
 * One turn on Codex, Cursor or Devin. Their output is translated into
 * Claude's stream-json (server/agents.js) and handed to the same wire(), so the
 * transcript, the watcher and the report contract don't care which ran.
 *
 * Claude's instructions arrive by --append-system-prompt-file; these agents
 * get them at the top of their first prompt instead, followed by a handoff
 * briefing when another agent worked on the session before.
 */
/** Cursor resumes in the chat's stored mode: why a turn can't start when Bridge can't set it there, else "" (--force covers Run Everything). */
function cursorUnset(sessionId, mode) {
  if (!sessionId) return "";
  try {
    require("./history").cursorMode(sessionId, mode);
    return "";
  } catch (e) {
    return mode === "run-everything" ? "" : `Bridge couldn't set this Cursor chat's stored mode to ${modes.nameOf("cursor", mode)}, so the turn didn't start: ${e.message}`;
  }
}

function launchAgent(run, { agent, opts, tuned, workdir, reply, prompt, kind, role, sysFile, gate, config, fork = null }) {
  const sessions = run.agentSessions || {};
  const sessionId = sessions[agent] || "";
  let instructions = "";
  // A fork's copy carries the instructions its first turn had.
  if (!sessionId && !fork && sysFile) {
    try {
      instructions = fs.readFileSync(sysFile, "utf8");
    } catch {}
  }
  const text = [instructions && `<instructions>\n${instructions}\n</instructions>`, prompt].filter(Boolean).join("\n\n");
  const dir = tasks.paths(run.runId).dir;
  fs.mkdirSync(dir, { recursive: true });
  let memoryDir = "";
  try {
    memoryDir = memory.dirOf(projects.of(run, tasks.readMeta(run.runId) || {}));
    fs.mkdirSync(path.join(memoryDir, ".proposed"), { recursive: true });
  } catch {}
  // Codex takes the guard and a role's MCP pick per process; Cursor and Devin read the guard from their files (home.js guardHooks), Cursor headless loads every MCP server it's given, and Devin's ACP only adds.
  const mcpOff = agent === "codex" ? codexMcpOff(mcpPolicy(role, config, projectOf(run)), workdir) : [];
  const refused = agent === "cursor" ? cursorUnset(sessionId, opts.permissionMode) : "";
  const turn = { workdir, sessionId, permissionMode: opts.permissionMode, model: tuned.model, effort: agent === "codex" ? tuned.effort : "", tier: tuned.tier, window: agent === "codex" ? tuned.window : 0, memoryDir, taskDir: dir, compact: kind === "compact", guard: agent === "codex" ? guardCommand("codex") : "", mcpOff, fork: fork && kind !== "compact" ? { from: fork.from, at: fork.at } : null };
  const cmd = refused ? { bin: process.execPath, args: ["-e", "process.stderr.write(process.argv[1]); process.exitCode = 1", refused], env: {} } : agents.command(agent, turn);
  const child = spawn(cmd.bin, cmd.args, { cwd: workdir, stdio: ["pipe", "pipe", "pipe"], env: { ...sessionEnv(run, role, workdir), ...cmd.env } });

  // The translated stream wire() reads, and a `close` that waits for it: the
  // child can exit before the last translated line has been consumed.
  const { PassThrough } = require("stream");
  const out = new PassThrough();
  const ad = agents.adapter(agent, { send: (m) => writeLine(child, m), ...turn });
  const emit = (evs) => evs.forEach((ev) => out.write(JSON.stringify(ev) + "\n"));
  let buf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      emit(ad.line(buf.slice(0, i)));
      buf = buf.slice(i + 1);
    }
  });
  let drained;
  const done = new Promise((r) => (drained = r));
  // The turn closes once stdout and stderr are both read: an agent that dies
  // without its answer says why on stderr, and the reply fails in those words.
  let said = "";
  let open = 2;
  const close = () => {
    if (--open) return;
    if (buf) emit(ad.line(buf));
    // A turn you stopped ends as stopped, not as one that died without an answer.
    if (!(running.get(run.runId) || {}).stopped) emit(ad.end(said));
    out.end();
  };
  child.stdout.on("end", close);
  out.on("end", drained);
  child.on("error", () => out.end());
  // The protocol servers log every step to stderr (Devin to its log file
  // too): only their warnings and errors say anything about a turn that failed.
  const errors = new PassThrough();
  let rest = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (c) => {
    const lines = (rest + c).split("\n");
    rest = lines.pop();
    for (const l of lines) {
      if (cmd.rpc && /^\S+\s+(TRACE|DEBUG|INFO)\s/.test(l)) continue;
      errors.write(`${l}\n`);
      said = `${said}${l}\n`.slice(-4000);
    }
  });
  child.stderr.on("end", () => {
    if (rest) {
      errors.write(rest);
      said += rest;
    }
    errors.end();
    close();
  });
  const proxy = {
    stdout: out,
    stderr: errors,
    stdin: child.stdin,
    pid: child.pid,
    kill: (...a) => child.kill(...a),
    on(event, fn) {
      if (event === "close") child.on("close", (code) => done.then(() => setImmediate(() => fn(code))));
      else child.on(event, fn);
      return proxy;
    },
  };

  // Codex's app server takes a steer into the running turn (turn/steer), an
  // interrupt that ends only the turn, and a further turn while a background
  // terminal keeps its process (jobs.wire deliver). Devin's ACP server takes a
  // steer (a further session/prompt mid-turn).
  // A compaction takes none: what you send meanwhile waits for it, as Claude's does.
  const codex = agent === "codex" && !!ad.steer && kind !== "compact";
  const devin = agent === "devin" && !!ad.steer && kind !== "compact";
  running.set(run.runId, {
    child,
    msgId: reply.id,
    kind,
    role,
    agent,
    // This turn opens the agent's session (a failed one that never got a word in is forgotten).
    fresh: !sessionId,
    // The agent's session id, once known (a new one's comes with its init): Devin's store is read by it (server/stuck.js).
    session: sessionId,
    tuning: JSON.stringify(tuned),
    startedAt: Date.now(),
    lastEventAt: Date.now(),
    openTool: "",
    asks: new Map(),
    reportHashBefore: reply.reportBefore,
    permissionMode: opts.permissionMode,
    gate,
    workdir,
    // Where relay and an approved plan's working mode look for its project (onAsk, settle).
    project: projectOf(run),
    ...(codex ? { live: true, steers: [], sendSteer: (t) => emit(ad.steer(t)), sendTurn: (t) => emit(ad.prompt(t) || []), interruptTurn: () => ad.interrupt() } : {}),
    ...(devin ? { live: true, steers: [], sendSteer: (t) => emit(ad.steer(t)) } : {}),
    // What it asks comes as a can_use_tool control request; the answer goes back in its protocol (settle).
    ...(ad.answer ? { answer: (id, response, to) => emit(ad.answer(id, response, to) || []) } : {}),
    // One subagent or background command, in the agent's own way (agents.js `stopTask`).
    ...(ad.stopTask ? { stopTask: (id) => ad.stopTask(id) } : {}),
  });
  events.emit("start", { runId: run.runId, kind, role });
  announceStart();
  heard(run.runId, child);
  wire(proxy, run.runId, reply.id, kind, gate);
  child.stdin.on("error", () => {});
  // The prompt goes once the turn's checkpoint is taken: all of stdin, or over the protocol.
  gate.then(() => (cmd.rpc ? ad.prompt(text) : child.stdin.end(text)));
  return reply;
}

/**
 * A follow-up: typed by you, or sent by the harness (`role: "relay"` for an
 * outcome relayed to the orchestrator, "harness" for a nudge or an answered
 * decision). `queue: true` waits for a running job to end instead of failing,
 * and behind what is already queued: the queue goes out in order, one turn
 * after another, and a message never jumps it. `schedule` is the id of the
 * schedule that sent it (server/schedules.js), kept on the queued item, the
 * message and the running turn, so its next run can tell this one still goes.
 * `by`: the orchestrator that sent it, kept on the queued item so it can
 * replace or withdraw its own (editQueued) and the turn says who it's from.
 * `from`: the worker whose words it carries (its report, `bridge tell`), which
 * the orchestrator's chat shows it under. `mode`: how it was sent, when not
 * plain queued (a steer that had to wait).
 */
function startFollowup(runId, text, { config, label = "follow-up", role = "user", queue = false, schedule = "", by = "", from = "", mode = "", parts = null, key = "", routine = false }) {
  if (!queue) retrying.delete(runId);
  // A message of your own to a chat you paused resumes it.
  const user = yours({ role, by, schedule });
  if (user && pausedChats.has(runId)) pauseChat(runId, false, config, { drain: false });
  const job = running.get(runId);
  const wait = waits(runId, config, { user });
  if (job && job.deliver && !wait && !retrying.has(runId) && !(queue && pending.has(runId))) {
    const reply = job.deliver({ text, role, label, schedule, config, parts, by, from });
    if (reply) return reply;
  }
  if (wait || running.has(runId) || reserved.has(runId) || retrying.has(runId) || (queue && pending.has(runId))) {
    if (!queue && !wait) throw new Error("a job is already running in this chat");
    // A newer message with the same key (a worker's OUTCOME) takes the place of the one still waiting; notes riding along stay.
    const q = (pending.get(runId) || []).filter((m) => !(key && m.key === key && !m.quiet));
    const item = { id: crypto.randomUUID().slice(0, 8), text, label, role, at: Date.now(), ...(schedule ? { schedule } : {}), ...(by ? { by } : {}), ...(from ? { from } : {}), ...(mode ? { mode } : {}), ...(key ? { key } : {}), ...(routine ? { routine } : {}), ...(parts ? { parts } : {}) };
    if (label === "retry") q.unshift(item);
    else q.push(item);
    pending.set(runId, q);
    queueChanged(runId);
    // Nothing running (a turn that just ended and isn't drained yet, or one
    // that hit a usage limit): the oldest goes now.
    drain(runId, config);
    const at = (pending.get(runId) || []).indexOf(item);
    return { queued: at >= 0, held: holding, id: item.id, position: at + 1 };
  }
  const run = store.loadRun(runId);
  if (!run) throw new Error("unknown run");
  ready(run);

  const userMsg = store.appendMessage(run, store.promptMessage({ role, text, parts, schedule, by, from }));
  bus.broadcast("message", { runId, message: userMsg });

  // The mode can change between turns of the same chat, and a resumed session
  // carries the previous turn's instructions (modeLine).
  const reply = launch(run, { kind: "followup", label, config, sender: role, prompt: text, by });
  if (schedule && running.has(runId)) running.get(runId).schedule = schedule;
  return reply;
}

/**
 * Compact a session's context, natively where the agent can headless: Claude's
 * `/compact` on the resumed session (the `compact_boundary` event says by how
 * much), Codex's thread/compact/start and Devin's `/compact` over ACP (the
 * adapters, `compact`). Their own commands take no focus, and Cursor's
 * Summarize is only in its terminal UI: for those it is a handoff to itself,
 * the session's briefing taken now, its session dropped, and its next turn
 * opening a fresh one with the briefing in front.
 */
function compact(runId, { config, instructions = "" }) {
  if (running.has(runId)) throw new Error("a job is already running in this chat");
  const run = store.loadRun(runId);
  if (!run) throw new Error("unknown run");
  const opts = store.jobOpts(config, run);
  const agent = opts.agent || "claude";
  const done = (run.messages || []).filter((m) => m.role === "assistant" && m.kind !== "compact" && (m.state === "done" || m.state === "stopped"));
  if (!done.length) throw new Error("nothing to compact yet");
  const last = done[done.length - 1].agent;
  const extra = String(instructions || "").replace(/\s+/g, " ").trim().slice(0, 500);
  // What the session was told goes with its context: the next turn says the mode again.
  delete run.modeSaid;
  const session = agent === "claude" ? run.sessionId : (run.agentSessions || {})[agent];
  if (last === agent && session && (agent === "claude" || (!extra && (agent === "codex" || agent === "devin")))) {
    if (holding) throw new Error("Bridge's server restarts once no turn is running: compact after that");
    if (paused.has(agent)) throw new Error(`${agents.AGENTS[agent].label} is updating: compact once it's done`);
    const userMsg = store.appendMessage(run, { role: "user", text: `/compact${extra ? ` ${extra}` : ""}` });
    bus.broadcast("message", { runId, message: userMsg });
    return { native: true, message: launch(run, { kind: "compact", label: "compact", config, prompt: `/compact${extra ? ` ${extra}` : ""}` }) };
  }
  const meta = tasks.exists(runId) ? tasks.readMeta(runId) || {} : {};
  const text = agents.briefing(run, {
    meta,
    report: tasks.exists(runId) ? tasks.readReport(runId) : null,
    title: "# Compacted session: carry on from this summary",
    intro: `The conversation so far was compacted to free up context, so this is all you have of it. Check it against the repo (\`git status\`, \`git log -5\`) and carry on.${extra ? `\n\nFocus: ${extra}` : ""}`,
    transcript: path.join(store.PATHS.runs, `${runId}.json`),
  });
  run.compactBrief = { agent, text, at: Date.now() };
  if (agent === "claude") run.sessionId = "";
  else run.agentSessions = { ...(run.agentSessions || {}), [agent]: "" };
  const msg = store.appendMessage(run, { role: "event", phase: "compact", text: `Compacted: ${agents.AGENTS[agent].label}'s next turn starts a fresh session from a summary of this one` });
  store.saveRun(run);
  bus.broadcast("message", { runId, message: msg });
  bus.broadcast("run-updated", { runId });
  return { native: false };
}

/** Forget an agent's session it no longer has (Devin's "Session not found"):
 *  its next turn opens a fresh one from a briefing, as after a compaction. */
function lostSession(run, agent) {
  const meta = tasks.exists(run.runId) ? tasks.readMeta(run.runId) || {} : {};
  const text = agents.briefing(run, {
    meta,
    report: tasks.exists(run.runId) ? tasks.readReport(run.runId) : null,
    title: "# Your earlier session is gone: carry on from this summary",
    intro: `${agents.AGENTS[agent].label} no longer has this chat's session, so this summary is all you have of it. Check it against the repo (\`git status\`, \`git log -5\`) and carry on.`,
    transcript: path.join(store.PATHS.runs, `${run.runId}.json`),
  });
  run.agentSessions = { ...(run.agentSessions || {}), [agent]: "" };
  run.compactBrief = { agent, text, at: Date.now() };
}

/**
 * Clear a chat: its transcript, every agent's session and the queue, so the
 * next turn starts from nothing. The run itself (id, kind, project, options)
 * stays, which is what an orchestrator needs: it can't be deleted.
 */
function clear(runId) {
  if (running.has(runId)) throw new Error("stop the running job first");
  const run = store.loadRun(runId);
  if (!run) throw new Error("unknown run");
  run.messages = [];
  run.sessionId = null;
  run.agentSessions = {};
  delete run.compactBrief;
  delete run.pendingAsk;
  gathering.delete(runId);
  if (pending.delete(runId)) queueChanged(runId);
  // A fresh session can start in the project's checkout (harness.ensureOrchestrator).
  const p = run.kind === "orchestrator" && projects.get(run.project);
  if (p && p.path && fs.existsSync(p.path)) run.opts = { ...run.opts, workdir: p.path };
  store.saveRun(run);
  bus.broadcast("run-updated", { runId });
  return run;
}

/** A queued item that must open a turn of its own: a retry, a slash command (it runs
 *  only as a turn's first words) or a schedule's run (scheduleBusy tracks one per turn). */
const alone = (m) => m.label === "retry" || !!m.schedule || /^\/[\w:.-]+/.test(m.text);
/** Who a queued part is from, said only when a turn carries several: the harness's own start with `[harness]`. */
const fromLine = (m) => (m.role !== "user" ? "" : m.by ? FROM_ORCHESTRATOR : `[from ${env.slackUserName}]\n`);

/** Take what's queued for a chat as its next turn: everything, in order, as
 *  Claude Code and Codex send input queued mid-turn, each part saying who
 *  sent it. A slash command or a schedule's run goes alone. */
function takePending(runId) {
  const q = pending.get(runId);
  if (!q || !q.length) return null;
  const cut = alone(q[0]) ? 1 : q.findIndex(alone);
  // Notes that only ride along never make a turn of their own: one that must go alone goes first, and they wait for the next.
  if (cut > 0 && q.slice(0, cut).every((m) => m.quiet)) return takeOne(runId, cut);
  const all = q.splice(0, cut < 0 ? q.length : cut);
  if (!q.length) pending.delete(runId);
  queueChanged(runId);
  const lead = all.find((m) => m.role === "user") || all[0];
  const parts = all.length > 1 ? all.map(({ role, text, by, from }) => ({ role, text, ...(by ? { by } : {}), ...(from ? { from } : {}) })) : all[0].parts || null;
  return { text: together(all), label: lead.label, role: lead.role, schedule: all[0].schedule || "", items: all, parts, by: (all.length === 1 && all[0].by) || "", from: (all.length === 1 && all[0].from) || "" };
}

/** Several messages as one: in order, joined by `---`, each saying who sent it; one alone as it is.
 *  What the agent is sent; the stored turn keeps them apart (store.promptMessage). */
const together = (all) => (all.length === 1 ? all[0].text : all.map((m) => `${fromLine(m)}${m.text}`).join("\n\n---\n\n"));

function takeOne(runId, at) {
  const q = pending.get(runId);
  const [m] = q.splice(at, 1);
  queueChanged(runId);
  return { text: m.text, label: m.label, role: m.role, schedule: m.schedule || "", items: [m], parts: m.parts || null, by: m.by || "", from: m.from || "" };
}

/**
 * Start the oldest queued follow-up when nothing runs in the chat (a turn's
 * end, server/harness.js; or a message queued while none runs). True when a
 * turn runs now: started here, or already running, whose end drains next.
 * Never takes one while a turn runs: it couldn't start, and would be lost.
 */
function drain(runId, config = store.readConfig()) {
  // A turn runs: its end drains next. A process only waiting on its background
  // work (jobs.wire, idle) takes the next message as a turn of its own.
  const job = running.get(runId);
  const nextText = ((pending.get(runId) || []).find((m) => !m.quiet) || {}).text || "";
  if (job && !(job.canTake && job.canTake(config, nextText))) {
    if (job.retireFor) job.retireFor(config, nextText);
    return true;
  }
  if (reserved.has(runId) || retrying.has(runId)) return pending.has(runId);
  // Held for a restart, its agent's update, a pause or the strain: the queue's next turn runs after it.
  if (waits(runId, config, queueWho(runId))) {
    if (!holding && pending.has(runId)) parked.add(runId);
    return pending.has(runId);
  }
  // Only notes that ride along (ride): no turn of their own.
  if (!pendingCount(runId)) return false;
  const next = takePending(runId);
  if (!next) return false;
  try {
    startFollowup(runId, next.text, { config, role: next.role, label: next.label, schedule: next.schedule, parts: next.parts, by: next.by, from: next.from });
    return true;
  } catch (e) {
    tasks.appendEvent({ taskId: runId, name: "followup-failed", text: e.message });
    // Never lost while its chat is there: it stays first in the queue, for the next drain or for you to edit.
    if (store.runSummary(runId)) {
      // The queued records themselves, ids and all, so Edit, Remove and Send still find them.
      pending.set(runId, [...next.items, ...(pending.get(runId) || [])]);
      queueChanged(runId);
    }
    return false;
  }
}

/**
 * A note for a chat's next turn that starts none itself (a relay saying
 * nothing new, server/harness.js): it waits in the queue, in place of an older
 * one with the same `key`, and goes with whatever opens the next turn.
 */
function ride(runId, text, key, { from = "" } = {}) {
  const q = (pending.get(runId) || []).filter((m) => !(m.quiet && m.key === key));
  q.push({ id: crypto.randomUUID().slice(0, 8), text, label: "relay", role: "relay", at: Date.now(), quiet: true, key, ...(from ? { from } : {}) });
  pending.set(runId, q);
  queueChanged(runId);
}
/**
 * A routine message still waiting under `key` (a worker's ready-for-review
 * OUTCOME) whose worker has started another turn: that turn reports again,
 * so it only rides along now, opening no turn of its own.
 */
function quietQueued(runId, key) {
  const m = (pending.get(runId) || []).find((x) => x.key === key && x.routine && !x.quiet);
  if (!m) return false;
  m.quiet = true;
  queueChanged(runId);
  return true;
}
/**
 * Messages still waiting under `key` (a worker's OUTCOMEs, a riding one and
 * a newer one that opens a turn alike) that its orchestrator has since acted
 * on: `fold(text)` takes each one's place, riding along with the next turn
 * instead of opening one. Once per message.
 */
function foldQueued(runId, key, fold) {
  const ms = (pending.get(runId) || []).filter((x) => x.key === key && !x.folded);
  for (const m of ms) Object.assign(m, { text: fold(m.text), quiet: true, folded: true });
  if (ms.length) queueChanged(runId);
  return ms.length > 0;
}
/** A schedule's run in this chat still goes: its turn runs, or it waits in the queue. */
const scheduleBusy = (runId, id) => (running.get(runId) || {}).schedule === id || (pending.get(runId) || []).some((m) => m.schedule === id);

/** What you and its orchestrator queued in a chat, for the strip over its
 *  composer. The harness's own relays wait in the same line but aren't yours to edit. */
const queueOf = (runId) => (pending.get(runId) || []).filter((m) => m.role === "user").map(({ id, text, at, by, mode }) => ({ id, text, at, ...(by ? { from: "orchestrator", by } : {}), ...(mode ? { mode } : {}) }));
const queueChanged = (runId) => {
  saveHeld();
  bus.broadcast("queue", { runId, queue: queueOf(runId) });
  pauseSuggestions(runId);
};

/**
 * Claude's own prompt suggestion after a turn (server/suggest.js) costs plan
 * usage: paused unless the chat is on screen with an empty composer and
 * nothing waits to go next. Told again whenever that changes mid-turn.
 */
function pauseSuggestions(runId) {
  const j = running.get(runId);
  if (!j || j.agent || !j.suggests || !j.child || j.child.stdin.writableEnded) return;
  // The setting as it is now: turned off mid-turn, the turn stops suggesting.
  const paused = !(suggest.on() && suggest.shown(runId) && !pending.has(runId) && j.kind !== "compact");
  if (paused === j.suggestPaused) return;
  j.suggestPaused = paused;
  writeLine(j.child, { type: "control_request", request_id: `suggest-${Date.now().toString(36)}`, request: { subtype: "set_prompt_suggestions_paused", paused } });
}

/** Edit or drop a queued message: any, from the app; `by` an orchestrator,
 *  only one it sent. False when it has already gone out (or isn't its). */
function editQueued(runId, id, text, { by = "" } = {}) {
  const q = pending.get(runId) || [];
  const i = q.findIndex((m) => m.id === id && m.role === "user" && (!by || m.by === by));
  if (i < 0) return false;
  if (text == null) q.splice(i, 1);
  // An edited retry is your text alone: the parts it carried are gone with the old one.
  else {
    q[i].text = text;
    delete q[i].parts;
  }
  if (!q.length) pending.delete(runId);
  queueChanged(runId);
  return true;
}

/** Put your queued messages in the app's order (`ids`, first goes first). Only
 *  the user's items move, within the slots they hold, so a retry or a relay's note
 *  stays where it is; one queued since the app looked keeps its place after them. */
function reorderQueued(runId, ids) {
  const q = pending.get(runId) || [];
  const slots = q.flatMap((m, i) => (m.role === "user" ? [i] : []));
  const mine = slots.map((i) => q[i]);
  const rank = new Map(ids.map((id, i) => [id, i]));
  const moved = [...mine].sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
  if (moved.every((m, i) => m === mine[i])) return false;
  slots.forEach((at, i) => (q[at] = moved[i]));
  queueChanged(runId);
  return true;
}

/** Steer a message you queued into the running turn now (the strip's Steer): out of the queue, read at the turn's next step.
 *  `turn`: the reply the strip showed running; another turn since is no match. `by`: an orchestrator, only one it sent. */
function steerItem(runId, id, turn = "", { by = "" } = {}) {
  const q = pending.get(runId) || [];
  const i = q.findIndex((m) => m.id === id && m.role === "user" && (!by || m.by === by));
  if (i < 0) throw new Error(by ? `no follow-up ${id} of yours is queued in ${runId}: it has gone out, or was never yours` : "that message has already gone out");
  const job = running.get(runId);
  if (!job || !job.live || !job.steer || job.stopped || job.interrupting || (job.idle && job.idle())) throw new Error("no turn running here takes a steer: send it now instead");
  if (turn && job.msgId !== turn) throw new Error("that turn has ended: the message stays queued for the next");
  if (alone(q[i])) throw new Error("a slash command or a schedule's run only opens a turn: it waits for the next one");
  const [m] = q.splice(i, 1);
  if (!q.length) pending.delete(runId);
  queueChanged(runId);
  job.steer(m.text, [m]);
  return { steered: true };
}

/* -------------------------------------------------------------------- hold */

/**
 * While a restart waits for the running turns (server/restart.js), no new
 * turn starts: every follow-up queues, the harness's too (`pending`, shown
 * in its chat like one sent mid-turn), and a worker's first turn waits in
 * `heldStarts`. Both, with the whole queue, are kept in data/held.json on
 * every change, so the next server starts them (resumeHeld); a restart
 * called off starts them here.
 */
let holding = false;
const heldStarts = new Map(); // runId -> the start's note
const HELD = path.join(env.dataDir, "held.json");
const held = () => holding;
const heldCount = () => heldStarts.size + [...pending.keys()].reduce((n, id) => n + pendingCount(id), 0);

/**
 * An agent whose binary an update is replacing (server/upgrades.js): for
 * those seconds its new turns wait the same way, and go once it's in place.
 * Turns already running keep the binary they started with.
 */
const paused = new Set();
const agentOf = (runId, config) => {
  const run = store.loadRun(runId);
  return run ? store.jobOpts(config || store.readConfig(), run).agent || "claude" : "";
};
/**
 * A chat you paused (Settings › Health's Pause Turns): its new turns wait the
 * same way, the orchestrator's, relay's and schedules' too, until you resume
 * it or send it a message yourself. Kept in data/paused.json.
 *
 * A worker an orchestrator spawned, while the Mac is strained with a worker
 * among its heavy sessions (server/load.js: holding turns helps only when
 * workers cause it) and Settings › Health's hold is on (`harness.strainHold`):
 * a turn the orchestrator, relay or the harness starts waits until that
 * passes or it has waited STRAIN_WAIT_MS; yours never do, nor an
 * orchestrator's or a chat of your own. `recheck`, on the tick, lets them go.
 */
const PAUSED = path.join(env.dataDir, "paused.json");
const pausedChats = new Set(readJson(PAUSED, []));
const STRAIN_WAIT_MS = 20 * 60_000;
const strainSince = new Map(); // runId -> when its held first turn was held for the strain
const parked = new Set(); // chats whose queue waits on a pause or the strain
/** A message you sent yourself: not an orchestrator's, relay's, the harness's or a schedule's. */
const yours = (m) => m.role === "user" && !m.by && !m.schedule;

function strainWaits(runId, config, { user = false, since = Date.now() } = {}) {
  if (user || !((config || store.readConfig()).harness || {}).strainHold) return false;
  const load = require("./load");
  if (!load.on() || Date.now() - since >= STRAIN_WAIT_MS || !load.heavies().some((h) => !projects.isOrchestrator(h.runId))) return false;
  const by = tasks.exists(runId) && (tasks.readMeta(runId) || {}).spawnedBy;
  return !!by && projects.isOrchestrator(by) && !projects.isOrchestrator(runId);
}

/**
 * A new turn in this chat waits: for a restart, for its agent's update, for
 * you to resume it, or (`who`: `user` when you sent it, `since` it first
 * waited) for the strain to pass.
 */
const waits = (runId, config, who = {}) => holding || (paused.size > 0 && paused.has(agentOf(runId, config))) || pausedChats.has(runId) || strainWaits(runId, config, who);

/** Who a chat's queue is from, for `waits`: yours if any of it is, since its oldest. */
function queueWho(runId) {
  const q = (pending.get(runId) || []).filter((m) => !m.quiet);
  return { user: q.some(yours), since: q.reduce((n, m) => Math.min(n, m.at || Date.now()), Date.now()) };
}

const chatPaused = (runId) => pausedChats.has(runId);
/** The chats you paused that are still there. */
const pausedIds = () => [...pausedChats].filter((id) => store.runSummary(id));

/**
 * Pause or resume a chat's new turns (Settings › Health). True when that
 * changed anything. Resumed, what waited goes now, unless (`drain: false`)
 * your own message is about to start the next turn itself.
 */
function pauseChat(runId, on, config = store.readConfig(), { drain: go = true } = {}) {
  if (on === pausedChats.has(runId)) return false;
  if (on) pausedChats.add(runId);
  else pausedChats.delete(runId);
  writeJson(PAUSED, pausedIds());
  bus.runsChanged();
  if (!on && go) {
    parked.add(runId);
    recheck(config);
  }
  return true;
}

/**
 * What waits only on a pause or the strain and may go now: a held first turn
 * starts and a parked queue drains (the tick, a resume). Not while a restart
 * holds everything.
 */
function recheck(config) {
  if (holding || (!heldStarts.size && !parked.size)) return;
  config = config || store.readConfig();
  const starts = [...heldStarts].filter(([runId]) => !waits(runId, config, { since: strainSince.get(runId) })).map(([runId, note]) => ({ runId, note }));
  for (const st of starts) heldStarts.delete(st.runId);
  const chats = [...parked].filter((id) => !running.has(id));
  for (const id of chats) parked.delete(id);
  if (starts.length || chats.length) release(starts, chats, config);
}

/** How many turns wait on the strain now: held first turns and parked queues (Health's hold line). */
const strainHeld = () => [...new Set([...strainSince.keys(), ...[...parked].filter((id) => !pausedChats.has(id))])].filter((id) => heldStarts.has(id) || pending.has(id));
/** The agents with a live process here: a turn, or one kept open for its background work. */
const liveAgents = () => [...running.values()].map((j) => j.agent || "claude");
/** `agent`'s live processes: whether each is mid-turn (not only waiting on its background work), and since when. */
const live = (agent) => [...running].filter(([, j]) => (j.agent || "claude") === agent).map(([runId, j]) => ({ runId, inTurn: !(j.idle && j.idle()), startedAt: j.startedAt }));

function pause(agent, on, config) {
  if (on) {
    paused.add(agent);
    return;
  }
  if (!paused.delete(agent) || holding) return;
  config = config || store.readConfig();
  const starts = [...heldStarts].filter(([runId]) => !waits(runId, config)).map(([runId, note]) => ({ runId, note }));
  for (const st of starts) heldStarts.delete(st.runId);
  if (paused.size) saveHeld();
  else fs.rmSync(HELD, { force: true });
  release(starts, [...pending.keys()], config);
}

function saveHeld() {
  if (!holding && !paused.size) return;
  const queues = Object.fromEntries([...pending].filter(([, q]) => q.length));
  writeJson(HELD, { at: Date.now(), restart: holding, queues, starts: [...heldStarts].map(([runId, note]) => ({ runId, note })) });
}

function hold(on, config) {
  if (on === holding) return;
  holding = on;
  if (on) return saveHeld();
  fs.rmSync(HELD, { force: true });
  const starts = [...heldStarts].map(([runId, note]) => ({ runId, note }));
  heldStarts.clear();
  release(starts, [...pending.keys()], config || store.readConfig());
}

function release(starts, chats, config) {
  for (const { runId, note } of starts) {
    try {
      startTask(runId, { config, note });
    } catch (e) {
      tasks.appendEvent({ taskId: runId, name: "start-failed", text: e.message });
    }
  }
  for (const runId of chats) drain(runId, config);
}

/** What a chat the restart cut off is told first: it picks up, re-asks what it asked and starts again what it left running. */
function resumeNote({ asked, background }) {
  const lines = ["[harness] Bridge's server restarted (it's done: don't restart it again) and stopped your last turn partway; the session didn't crash. Pick up where you left off: check where your work stands (git status) first."];
  if (asked) lines.push(`Your question "${asked}" was cancelled with it: ask it again if you still need the answer.`);
  if (background.length) lines.push(`Background work it stopped: ${background.join("; ")}. Start again what you still need.`);
  return lines.join(" ");
}

/**
 * At boot: what the last server held for its restart, started now. After a
 * restart Bridge made (`restart` in held.json: not an agent's update or a
 * crash), every chat it cut off (`cut`, store.settleInterrupted) picks up
 * too, in its own session: its note first in its queue, then the steers its
 * turn never read, then what was held, all as one turn; a worker cut off
 * before it had a session starts again.
 */
function resumeHeld(cut = [], config = store.readConfig()) {
  const h = readJson(HELD, null);
  fs.rmSync(HELD, { force: true });
  if (!h) return;
  const queues = { ...(h.queues || {}) };
  const starts = Array.isArray(h.starts) ? h.starts.filter((s) => s && store.safeId(s.runId)) : [];
  for (const c of h.restart ? cut : []) {
    const run = store.loadRun(c.runId);
    if (!run || run.archivedAt || starts.some((s) => s.runId === c.runId)) continue;
    const at = Date.now();
    if (!store.hasSession(run)) {
      if (tasks.exists(c.runId)) starts.push({ runId: c.runId, note: "Started again: Bridge's server restarted during its first turn." });
      continue;
    }
    // Each as it was sent: the orchestrator's keep its `by`, a harness nudge stays Bridge's.
    const mine = c.steers.filter((s) => s && s.text).map(({ text, by }) => ({ id: crypto.randomUUID().slice(0, 8), text, label: "follow-up", role: text.startsWith("[harness]") ? "harness" : "user", at, ...(by ? { by } : {}) }));
    queues[c.runId] = [{ id: crypto.randomUUID().slice(0, 8), text: resumeNote(c), label: "restart", role: "harness", at }, ...mine, ...(Array.isArray(queues[c.runId]) ? queues[c.runId] : [])];
    const msg = store.appendMessage(run, { role: "event", phase: "restart", text: "Resumed automatically after a restart" });
    store.saveRun(run);
    bus.broadcast("message", { runId: c.runId, message: msg });
  }
  const chats = [];
  for (const [runId, q] of Object.entries(queues)) {
    if (!store.safeId(runId) || !Array.isArray(q) || !q.length) continue;
    pending.set(runId, q);
    queueChanged(runId);
    chats.push(runId);
    // A chat still retrying a failed turn keeps its queue behind the retry, which harness.recover arms.
    if ((tasks.readMeta(runId) || {}).status === "retrying") retrying.add(runId);
  }
  release(starts, chats, config);
}

/**
 * Steer: hand a message to the turn that's running, without stopping it.
 * Claude reads it at its next step (a message written to the session's live
 * stdin mid-turn), Codex through turn/steer, Devin through a further
 * session/prompt; it shows in the reply as a `steer` step, marked read when
 * the session echoes it back (Devin: with the turn's end). Cursor runs a turn
 * as one process with its prompt closed off, so for it, for a
 * slash command, and once a turn has already finished, it is queued instead
 * (`steered: false`); a session only waiting on its background work takes it
 * as a turn of its own at once.
 */
function steer(runId, text, { config, by = "" }) {
  const job = running.get(runId);
  // Only waiting on its background work: no turn to steer, so this is one.
  if (job && job.idle && job.idle()) {
    const out = startFollowup(runId, text, { config, queue: true, by });
    return out && out.queued ? { steered: false, queued: true, id: out.id } : { steered: false, started: true };
  }
  const slash = /^\/[\w:.-]+/.test(text);
  if (steerable(job) && !slash) {
    // Gathered for a moment: steers sent close together go in as one, in order, each saying who sent it.
    const g = gathering.get(runId) || { items: [], timer: null };
    g.items.push({ id: crypto.randomUUID().slice(0, 8), text, label: "follow-up", role: "user", at: Date.now(), ...(by ? { by } : {}) });
    if (!g.timer) {
      g.timer = setTimeout(() => flushSteers(runId), GATHER);
      g.timer.unref();
    }
    gathering.set(runId, g);
    return { steered: true };
  }
  const out = startFollowup(runId, text, { config, queue: true, by, mode: "steer" });
  // Why it waits: Cursor's turn is one closed-off process, a slash command only opens a turn.
  const why = slash ? "a slash command only runs at the start of a turn" : job ? `${agents.AGENTS[job.agent || "claude"].label} can't take a message mid-turn` : "";
  return out && out.queued ? { steered: false, queued: true, id: out.id, held: out.held, position: out.position, ...(why ? { why } : {}) } : { steered: false, started: true };
}

/** A turn that takes a steer now. */
const steerable = (job) => !!(job && job.live && job.steer && !job.stopped && !job.interrupting && !(job.idle && job.idle()));

/**
 * The harness's word into a running turn (server/nudge.js): steered in when
 * the turn takes a steer, else nothing (no turn of its own). One the session
 * never reads is dropped, not queued. True when it went in.
 */
function nudge(runId, text) {
  const job = running.get(runId);
  if (!steerable(job)) return false;
  job.steer(text, []);
  return true;
}
const GATHER = 500;
const gathering = new Map(); // runId -> steers waiting to go in together

/** The gathered steers, into the turn as one; a turn that ended meanwhile takes them first in its queue, as it does a refused steer. */
function flushSteers(runId, { queue = false, drainAfter = true } = {}) {
  const g = gathering.get(runId);
  if (!g) return;
  gathering.delete(runId);
  clearTimeout(g.timer);
  const job = running.get(runId);
  if (!queue && steerable(job)) return job.steer(together(g.items), g.items);
  pending.set(runId, [...g.items, ...(pending.get(runId) || [])]);
  queueChanged(runId);
  if (drainAfter) drain(runId);
}

/**
 * Interrupt and send: stop the running turn, then send this as the next one.
 * It goes to the front of the queue before the stop, so the stop's end
 * starts it (server/harness.js drains on a stop), with the rest of the queue
 * behind it in the same turn. With nothing running it is a plain send.
 */
function interrupt(runId, text, { config, id = "", role = "user", label = "follow-up", by = "" }) {
  const job = running.get(runId);
  // A queued record sent now (the strip's ↑) keeps its id and sender.
  const own = id ? (pending.get(runId) || []).find((m) => m.id === id) : null;
  const sender = own ? own.by || "" : by;
  if (!job) {
    if (id) editQueued(runId, id, null);
    const out = startFollowup(runId, text, { config, role, label, by: sender });
    return out && out.queued ? { interrupted: false, queued: true, id: out.id } : { interrupted: false, started: true };
  }
  // Steers gathered a moment ago go with it, behind it: the turn they were for is ending.
  flushSteers(runId, { queue: true, drainAfter: false });
  const q = (pending.get(runId) || []).filter((m) => m.id !== id);
  q.unshift({ ...(own ? { ...own, text } : { id: crypto.randomUUID().slice(0, 8), text, label, role, at: Date.now(), ...(sender ? { by: sender } : {}) }), mode: "interrupt" });
  pending.set(runId, q);
  queueChanged(runId);
  // Only waiting on its background work: nothing to interrupt.
  if (job.canTake && job.canTake(config, text)) {
    drain(runId, config);
    return { interrupted: false, started: true };
  }
  if (job.retireFor && job.retireFor(config, text)) return { interrupted: false, started: true };
  // Claude's `interrupt` and Codex's turn/interrupt end the turn and leave its
  // background work running; its result sends this in (jobs.wire). A session
  // that doesn't answer within 10s is stopped as before.
  if (job.interruptTurn && !job.stopped && !job.interrupting && job.interruptTurn()) {
    job.interrupting = true;
    clearTimeout(job.interruptTimer);
    job.interruptTimer = setTimeout(() => {
      if (job.interrupting && running.get(runId) === job) stop(runId, { keepQueue: true });
    }, 10000);
    job.interruptTimer.unref();
    return { interrupted: true };
  }
  stop(runId, { keepQueue: true });
  return { interrupted: true };
}

const LINEAR = /https:\/\/linear\.app\/[^\s)>\]"'`]+\/issue\/[^\s)>\]"'`]+/;

/** A worker's first turn: read the brief and begin. Null while it's held for a restart or its agent's update. */
function startTask(runId, { config, note = "" }) {
  if (running.has(runId) || reserved.has(runId)) throw new Error("a job is already running in this chat");
  retrying.delete(runId);
  const run = store.loadRun(runId);
  if (!run) throw new Error("unknown run");
  ready(run);
  const since = strainSince.get(runId) || Date.now();
  if (waits(runId, config, { since })) {
    const strained = !holding && !pausedChats.has(runId) && !paused.has(agentOf(runId, config));
    if (!heldStarts.has(runId)) {
      const agent = holding || pausedChats.has(runId) || strained ? "" : agentOf(runId, config);
      const text = holding ? "Starts once Bridge's server has restarted" : pausedChats.has(runId) ? "Paused: starts once you resume it (Settings › Health)" : strained ? "Starts once the Mac is less loaded (Settings › Health)" : `Starts once ${agents.AGENTS[agent].label}'s update is in place`;
      const msg = store.appendMessage(run, { role: "event", phase: "restart", text });
      store.saveRun(run);
      bus.broadcast("message", { runId, message: msg });
    }
    if (strained) strainSince.set(runId, since);
    heldStarts.set(runId, note);
    saveHeld();
    return null;
  }
  strainSince.delete(runId);
  run.action = "running";
  const p = tasks.paths(runId);
  let brief = "";
  try {
    brief = fs.readFileSync(p.brief, "utf8");
  } catch {}
  const linear = LINEAR.exec(`${brief}\n${run.text || ""}`);
  if (linear && !run.linearUrl) run.linearUrl = linear[0].replace(/[.,;:]+$/, "");
  const msg = store.appendMessage(run, { role: "event", phase: "spawned", text: note || "Started" });
  bus.broadcast("message", { runId, message: msg });
  // The mode line rides on the first message; later turns restate it (modeLine).
  const rule = modeLine(run, store.jobOpts(config, run));
  // An orchestrator's brief says "I" for the orchestrator, not for you; and only its workers hear how to reach it.
  const by = (tasks.readMeta(runId) || {}).spawnedBy;
  const orchestrated = !!by && projects.isOrchestrator(by);
  const tell = orchestrated ? ` What it asked you to tell it, or must know before your report: \`${BRIDGE} tell "<msg>"\` (\`--now\` wakes it); don't wait for a reply.` : "";
  return launch(run, {
    kind: "task",
    label: "worker",
    config,
    prompt: `Read ${p.brief}${orchestrated ? " (the orchestrator wrote it)" : ""} and begin.${tell}${rule ? `\n\n## Bridge\n- ${rule}` : ""}`,
  });
}

/* --------------------------------------------------------------- answering */

/**
 * Answer a pending prompt.
 *
 * `decision` is `{behavior: "allow"|"deny", message?, answers?, text?}` — `answers`
 * being the AskUserQuestion map of question text to the option you picked,
 * which is folded into the tool's input rather than sent alongside it (that is
 * how the CLI expects the answer: as an amended call, not as a reply); `text`
 * a message the call would send, as you edited it (asks.message).
 *
 * Deliberately keyed by askId as well as runId. The app can be a few
 * hundred ms behind — a stale window clicking Allow on the question *before* the
 * one now on screen would otherwise approve something you never looked at.
 */
function answerAsk(runId, askId, decision) {
  const job = running.get(runId);
  const entry = job && job.asks.get(askId);
  if (!entry) return answerLater(runId, askId, decision || {});
  const behavior = decision && decision.behavior === "allow" ? "allow" : "deny";
  const answers =
    behavior === "allow" && decision.answers && typeof decision.answers === "object"
      ? Object.fromEntries(
          Object.entries(decision.answers)
            .slice(0, 8)
            .map(([k, v]) => [String(k).slice(0, 500), String(v).slice(0, 500)])
        )
      : null;
  // Before the ask is spent: a message past the cap waits for you to shorten it, never goes cut.
  if (behavior === "allow" && typeof decision.text === "string" && decision.text.length > asks.MESSAGE_MAX) throw new Error(`The message is over ${asks.MESSAGE_MAX.toLocaleString("en-US")} characters: shorten it, or Deny.`);

  job.asks.delete(askId);
  job.settle(askId, entry, {
    behavior,
    answers,
    always: behavior === "allow" && decision.always === true,
    message: String((decision && decision.message) || "").slice(0, 2000),
    // A message it would send, as you edited it (stream.js settle).
    ...(behavior === "allow" && typeof decision.text === "string" ? { text: decision.text } : {}),
  });
  return { ok: true, behavior };
}

/**
 * Cursor's questions and plan from a finished turn, waiting on you
 * (asks.defer): the harness calls it once the turn has ended and nothing
 * else went on in the chat (no queued message, no relay to decide). The
 * chat reads as needing you until an answer or a later turn settles it.
 * Returns the run's `pendingAsk`, or null when nothing waits.
 */
function defer(runId, msgId, { planning = false } = {}) {
  if (running.has(runId)) return null;
  const run = store.loadRun(runId);
  const m = run && (run.messages || []).find((x) => x.id === msgId);
  if (!m || m.role !== "assistant" || m.state !== "done") return null;
  const p = asks.defer(m, { planning });
  if (!p) return null;
  run.pendingAsk = p;
  store.saveRun(run);
  bus.broadcast("run-updated", { runId });
  bus.runsChanged();
  // The app's notification and the browser Inbox: as a live ask's, marked `later`.
  bus.broadcast("ask", { runId, msgId, ask: { id: p.id, tool: p.tool, later: true }, who: run.who || "", channel: run.channel || "", summary: p.summary, later: true });
  return p;
}

/**
 * Answer what a Cursor turn left waiting (`defer`): your answers, an approved
 * plan or one sent back go to its session as your next message (asks.reply
 * says it), once: the group is settled before the turn starts, so a second
 * click finds nothing. `dismiss` settles it with nothing sent. An approved
 * plan builds in the chat's working mode, as a live approval does. A turn
 * that couldn't start puts it all back as it was.
 */
function answerLater(runId, askId, decision, config = store.readConfig()) {
  const run = store.loadRun(runId);
  const g = asks.group(run);
  if (!g || g.p.id !== askId) throw new Error("that question has already been answered, or the chat moved on");
  if (running.has(runId)) throw new Error("a turn is running in this chat: answer once it ends");
  const behavior = ["allow", "deny", "dismiss"].includes(decision.behavior) ? decision.behavior : "allow";
  const settled = () => {
    bus.broadcast("run-updated", { runId });
    bus.runsChanged();
  };
  if (behavior === "dismiss") {
    asks.close(g, "cancelled", "Dismissed");
    delete run.pendingAsk;
    store.saveRun(run);
    settled();
    return { ok: true, behavior };
  }
  const opts = store.jobOpts(config, run);
  const r = asks.reply(g, decision, { planning: opts.permissionMode === "plan" });
  const mode = r.approve && opts.permissionMode === "plan" ? workingMode(runId, projectOf(run), opts.agent || "claude", config) : "";
  // Checked before anything is settled: an answer whose turn can't start leaves the ask waiting.
  const unset = (opts.agent || "claude") === "cursor" ? cursorUnset((run.agentSessions || {}).cursor, mode || opts.permissionMode) : "";
  if (unset) throw new Error(unset);
  const before = { mode: run.opts && run.opts.permissionMode, asks: g.steps.map(({ step }) => ({ ...step.ask })) };
  const at = Math.floor(Date.now() / 1000);
  for (const [step, state, answer] of r.steps) Object.assign(step.ask, { state, answer, decidedAt: at });
  delete run.pendingAsk;
  if (mode) run.opts = { ...run.opts, permissionMode: mode };
  store.saveRun(run);
  try {
    startFollowup(runId, r.text, { config, label: r.label, role: "user" });
  } catch (e) {
    const back = store.loadRun(runId);
    const m = back && back.messages.find((x) => x.id === g.p.msgId);
    if (m) {
      g.steps.forEach(({ i }, k) => m.steps[i] && (m.steps[i].ask = before.asks[k]));
      back.pendingAsk = g.p;
      if (mode) back.opts = { ...back.opts, permissionMode: before.mode };
      store.saveRun(back);
    }
    settled();
    throw e;
  }
  settled();
  return { ok: true, behavior, ...(mode ? { mode } : {}) };
}

/** Stop one subagent or background command, leaving the session running. */
function stopTask(runId, taskId) {
  const job = running.get(runId);
  if (!job || !job.child) return false;
  if (job.agent) return !!(job.stopTask && job.stopTask(taskId));
  return writeLine(job.child, { type: "control_request", request_id: `stop-${taskId}-${Date.now().toString(36)}`, request: { subtype: "stop_task", task_id: taskId } });
}

function stop(runId, { keepQueue = false, restart = false } = {}) {
  // Messages queued behind this turn would start the next one the moment it
  // ends; an interrupt keeps them, its own message first.
  if (!keepQueue) {
    const g = gathering.get(runId);
    if (g) clearTimeout(g.timer);
    gathering.delete(runId);
    if (pending.delete(runId)) queueChanged(runId);
  }
  if (heldStarts.delete(runId)) saveHeld();
  strainSince.delete(runId);
  if (!keepQueue) parked.delete(runId);
  const job = running.get(runId);
  if (!job) return settleStopped(runId);
  job.stopped = true;
  // Stopped to restart its agent (server/upgrades.js), which resumes it: no "stopped" outcome.
  job.restarting = restart;
  job.child.kill("SIGTERM");
  // SIGTERM is usually enough; a wedged session gets 3s then the hammer.
  setTimeout(() => {
    try {
      job.child.kill("SIGKILL");
    } catch {}
  }, 3000).unref();
  return true;
}

/** A restart's exit (server/restart.js): every session goes down with this
 *  process, as launchd would take them, its run file still saying `running`
 *  for the next server to settle (store.settleInterrupted). */
function killAll() {
  for (const j of running.values()) {
    try {
      j.child.kill("SIGTERM");
    } catch {}
  }
}

/** Stop with no process behind it: a chat whose file still says "running"
 *  after its process died. Settle it so Stop always ends it. */
function settleStopped(runId) {
  const run = store.loadRun(runId);
  if (!run) return false;
  let changed = false;
  if (run.action === "running") {
    run.action = "pending";
    changed = true;
  }
  for (const m of run.messages || []) {
    if (m.role === "assistant" && m.state === "running") {
      m.state = "stopped";
      changed = true;
    }
  }
  if (!changed) return false;
  store.saveRun(run);
  bus.broadcast("run-updated", { runId });
  bus.runsChanged();
  return true;
}

/**
 * The command that resumes this session in a shell: the app's Terminal tab
 * runs it in an embedded terminal. `path` is the PATH
 * jobs get (the app is started by launchd too, so it has the same bare one),
 * and `running` says a headless job holds the session right now; resuming it
 * twice corrupts it, so the tab waits for that job to stop.
 */
function terminalInfo(runId, { config }) {
  const run = store.loadRun(runId);
  if (!run) throw new Error("unknown run");
  return {
    ...terminalCommand(run, config),
    running: running.has(runId),
    path: env.childPath(),
  };
}

module.exports = {
  sessionPids,
  flushLive,
  addLiveStep,
  stopTask,
  clear,
  compact,
  events,
  activity,
  turns,
  startTask,
  drain,
  startMode,
  workingMode,
  agentMode,
  modeMove,
  pendingCount,
  pauseSuggestions,
  scheduleBusy,
  hold,
  held,
  pause,
  pauseChat,
  chatPaused,
  pausedIds,
  recheck,
  strainHeld,
  liveAgents,
  live,
  killAll,
  heldCount,
  resumeHeld,
  queueOf,
  editQueued,
  reorderQueued,
  steerItem,
  steer,
  nudge,
  interrupt,
  systemPrompt,
  fill,
  get USER() { return env.slackUserName; },
  BRIDGE,
  WORKTREES,
  sessionSettings,
  mcpWaitMs,
  startFollowup,
  together,
  ride,
  quietQueued,
  foldQueued,
  answerAsk,
  defer,
  stop,
  isRunning,
  reserve,
  awaitAgent,
  runningIds,
  activeTurns,
  awaitingIds,
  waitingIds,
  pendingPermissions,
  liveAsks,
  resolveWorkdir,
  terminalInfo,
  // For server/stream.js: a turn's end hands the chat back to its queue.
  checkpointTurn,
  lostSession,
  queueChanged,
  flushSteers,
};
