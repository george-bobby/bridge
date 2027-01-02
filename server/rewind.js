/**
 * Going back in a chat: retry a turn (its files put back from its
 * checkpoint, or kept), fork the chat at a message, and resume a turn that
 * stopped before it finished. Exported through server/harness.js.
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const versions = require("./versions");
const store = require("./store");
const jobs = require("./jobs");
const tasks = require("./tasks");
const bus = require("./bus");
const projects = require("./projects");
const checkpoint = require("./checkpoint");
const stuck = require("./stuck");
const naming = require("./naming");

// Required late: server/harness.js requires this module.
const harness = () => require("./harness");

const worked = (m) => m.role === "assistant" && (m.state === "done" || m.state === "stopped" || String(m.text || "").trim() || (m.steps || []).length);
const PROMPT = new Set(["user", "harness", "relay"]);

/** Where a chat's files are: its worktree, else its folder. */
const checkoutOf = (run) => (tasks.readMeta(run.runId) || {}).worktree || jobs.resolveWorkdir(run);

/**
 * Point a chat's agent sessions at its first `cut` messages, all it keeps.
 * Claude carries on from a copy of the session that wrote the last reply
 * kept, cut at that reply (`run.resumeAt`, jobs.launch), and Codex from a fork
 * of its thread through that reply's turn (`agent: "codex"`); Cursor and Devin,
 * which can't cut a session, the rest,
 * and a reply from before Bridge recorded where to cut, start a fresh session
 * from a briefing of what's kept. Only an automatic retry of a turn that
 * failed before doing anything can carry on in its original session.
 * `note` rides on the next prompt of a cut copy.
 */
function rewindSession(run, cut, { config = store.readConfig(), note = "", automatic = false } = {}) {
  const kept = run.messages.slice(0, cut);
  const last = [...kept].reverse().find((m) => worked(m) && m.agent === "claude");
  const agent = store.jobOpts(config, run).agent || "claude";
  // Codex's, when its reply is the last kept and says its thread and turn: a fork of that thread through that turn.
  const lastWorked = [...kept].reverse().find(worked);
  const codex = agent === "codex" && lastWorked && lastWorked.agent === "codex" && lastWorked.session && lastWorked.turnId ? lastWorked : null;
  const did = (m) => m.role === "assistant" && (m.state === "done" || (m.steps || []).length);
  if (automatic && agent !== "claude" && (run.agentSessions || {})[agent] && !run.messages.slice(cut).some(did)) return;
  run.agentSessions = {};
  delete run.compactBrief;
  delete run.resumeAt;
  run.sessionId = null;
  if (codex) run.resumeAt = { agent: "codex", from: codex.session, at: codex.turnId, ...(note ? { note } : {}) };
  else if (last && last.uuid && last.session) {
    run.resumeAt = { from: last.session, at: last.uuid, ...(note ? { note } : {}) };
    run.sessionId = crypto.randomUUID();
  }
  if (run.imported && !kept.some((m) => m.role === "assistant" && m.kind && m.kind !== "imported")) run.imported = { ...run.imported, briefed: false };
  const native = run.resumeAt && (run.resumeAt.agent || "claude") === agent;
  if (!native && kept.some(worked)) {
    const has = tasks.exists(run.runId);
    const text = require("./agents").briefing(
      { ...run, messages: kept },
      {
        meta: has ? tasks.readMeta(run.runId) || {} : {},
        report: has ? tasks.readReport(run.runId) : null,
        title: "# Earlier in this session",
        intro: "This chat was taken back to an earlier point (a retry or a fork), so this is all you have of it. Check it against the repo (`git status`, `git log -5`) and carry on.",
      }
    );
    run.compactBrief = { agent, text, at: Date.now() };
  }
}

/**
 * A retry of message `id`: a prompt, or a reply (its prompt). `cut` is how
 * much of the chat stays, `turn` the reply being redone (its checkpoint has
 * the files as it found them), `later` the prompts after it that go too.
 * A worker's brief starts its task over.
 */
function retryPlan(run, id) {
  const msgs = run.messages;
  let i = msgs.findIndex((m) => m.id === id);
  if (i < 0) throw new Error("no such message");
  if (msgs[i].role === "assistant") {
    if (msgs[i].kind === "compact") throw new Error("a compaction can't be retried");
    do i--;
    while (i >= 0 && msgs[i].role === "event");
  }
  const m = msgs[i];
  if (!m || !PROMPT.has(m.role) || m.queued) throw new Error("only a prompt or its reply can be retried");
  const turn = msgs.slice(i + 1).find((x) => x.role === "assistant") || null;
  if (turn && turn.kind === "compact") throw new Error("a compaction can't be retried");
  const task = run.kind === "task" && tasks.exists(run.runId) && !msgs.slice(0, i).some((x) => x.role === "assistant");
  const later = msgs.slice(i + 1).filter((x) => PROMPT.has(x.role)).length;
  let cut = task ? i + 1 : i;
  // Follow-up retries put the marker immediately before the re-sent prompt.
  while (!task && msgs[cut - 1]?.phase === "retry") cut--;
  return { cut, prompt: { text: m.parts ? jobs.together(m.parts) : m.text, role: m.role, parts: m.parts || null, by: m.by || "", from: m.from || "" }, task, turn, later };
}

/** What a fork after message `id` (the end when none) starts from: `next` is the turn after it, whose checkpoint has the files as they were. */
function forkPoint(run, id) {
  const at = id ? run.messages.findIndex((m) => m.id === id) : run.messages.length - 1;
  if (at < 0 && id) throw new Error("no such message");
  return { cut: at + 1, next: run.messages.slice(at + 1).find((m) => m.role === "assistant") || null };
}

/**
 * What going back to a message would touch, for the app to ask about only
 * what matters: the files changed since its checkpoint (none to ask about
 * when nothing changed or there's no checkpoint), the commits made since,
 * and for a retry the later prompts that would leave the chat.
 */
async function rewind(runId, { message, mode = "retry" }) {
  const run = store.loadRun(runId);
  if (!run) throw new Error("unknown chat");
  const plan = mode === "fork" ? forkPoint(run, message) : retryPlan(run, message);
  const cp = mode === "fork" ? plan.next && plan.next.checkpoint : plan.turn && plan.turn.checkpoint;
  const dir = checkoutOf(run);
  const seen = cp && dir && fs.existsSync(dir) ? await checkpoint.changes(dir, cp.sha).catch(() => null) : null;
  const files = seen ? seen.files : [];
  return { checkpoint: !!seen, files: files.slice(0, 50), count: files.length, commits: seen ? seen.commits : 0, later: plan.later || 0, live: jobs.isRunning(runId) };
}

/**
 * Redo a prompt from where it was sent: the chat cut there, its files put
 * back first with `revert`. No turn starts in the chat meanwhile (a message
 * sent then waits), and the retried prompt goes ahead of anything queued.
 * `note`: Bridge's own retry after an agent error, which says so instead,
 * its event tagged with `tag` (Settings › Health counts it).
 */
async function retry(runId, { message, revert = false, note = "", tag = null } = {}) {
  const release = jobs.reserve(runId);
  let plan, put, run;
  const config = store.readConfig();
  try {
    run = store.loadRun(runId);
    if (!run) throw new Error("unknown chat");
    plan = retryPlan(run, message);
    if (revert) {
      const cp = plan.turn && plan.turn.checkpoint;
      if (!cp) throw new Error("that turn has no checkpoint to go back to");
      put = await checkpoint.restore(checkoutOf(run), cp.sha);
      run = store.loadRun(runId);
      plan = retryPlan(run, message);
    }
    if (plan.turn) versions.archive(run, plan.turn, !!note);
    rewindSession(run, plan.cut, { config, automatic: !!note });
    run.messages = run.messages.slice(0, plan.cut);
    delete run.pendingAsk;
  } finally {
    release();
  }
  const what = note || (put ? `Retried, with ${put} file${put === 1 ? "" : "s"} put back as ${put === 1 ? "it was" : "they were"}` : "Retried");
  tasks.appendEvent({ taskId: runId, name: "retried", text: what, ...tag });
  if (plan.task) {
    store.saveRun(run);
    bus.broadcast("run-updated", { runId });
    return { started: !!jobs.startTask(runId, { config, note: what }) };
  }
  store.appendMessage(run, { role: "event", phase: "retry", text: what, ...(note ? { auto: true } : {}) });
  store.saveRun(run);
  bus.broadcast("run-updated", { runId });
  const out = jobs.startFollowup(runId, plan.prompt.text, { config, role: plan.prompt.role, label: "retry", parts: plan.prompt.parts, by: plan.prompt.by, from: plan.prompt.from });
  return { started: !(out && out.queued), queued: !!(out && out.queued) };
}

/**
 * A worker's chat as a new worker that carries on from message `message`
 * (the end when none), in a worktree of its own on a new branch: its files
 * as they are now, or `files: "then"`, as the turn after that point found
 * them. The original is untouched. Nothing runs until you send a message.
 */
async function fork(runId, { message = "", files = "now" } = {}) {
  const src = store.loadRun(runId);
  if (!src) throw new Error("unknown chat");
  if (src.kind === "orchestrator" || !tasks.exists(runId)) throw new Error("only a worker's chat can be forked");
  if (jobs.isRunning(runId)) throw new Error("wait for its turn to end, or stop it");
  const meta = tasks.readMeta(runId) || {};
  const { cut, next } = forkPoint(src, message);
  const then = files === "then" ? next && next.checkpoint : null;
  if (files === "then" && !then) throw new Error("there's no checkpoint for that point: fork with the files as they are now");
  const name = String(meta.title || src.who || "Chat").replace(/ \(fork\)$/, "");
  const title = `${name.slice(0, 73)} (fork)`;
  const dir = checkoutOf(src);
  const repo = meta.repo && fs.existsSync(path.join(meta.repo, ".git")) ? meta.repo : "";
  let wt = { worktree: dir, branch: meta.branch || "", adopted: "folder" };
  if (repo) {
    const here = dir && fs.existsSync(dir);
    const commit = then ? then.head : here ? await checkpoint.head(dir) : meta.branch || "HEAD";
    const tree = then ? then.sha : here ? (await checkpoint.snapshot(dir)).tree : commit;
    wt = await naming.automatic({ repo, project: projects.of(src, meta), title, text: src.linearUrl || src.text || "", linear: src.links?.linear, commit });
    await checkpoint.apply(wt.worktree, tree);
  }
  const id = tasks.newTaskId(title);
  let brief = "";
  try {
    brief = fs.readFileSync(tasks.paths(runId).brief, "utf8");
  } catch {}
  tasks.writeBrief(id, brief || `# ${title}\n\n${src.text || ""}\n`);
  tasks.writeMeta(id, { kind: "task", title, repo: meta.repo || "", worktree: wt.worktree, branch: wt.branch, base: meta.base || "", from: meta.branch || "", status: "forked", autoBranch: wt.autoBranch, forkedFrom: runId, ...(wt.adopted ? { adopted: wt.adopted } : {}) });
  const run = store.blankRun(id, { who: title, text: src.text, action: "pending", linearUrl: src.links?.linear ?? src.linearUrl });
  if (typeof src.links?.linear === "string") run.links = { linear: src.links.linear };
  run.kind = "task";
  if (src.project) run.project = src.project;
  run.opts = { ...src.opts, workdir: wt.worktree };
  run.messages = src.messages.slice(0, cut).map(({ checkpoint: _, ...m }) => m);
  const moved = wt.worktree !== dir ? ` Work in ${wt.worktree} on branch ${wt.branch}; leave ${dir} alone.` : "";
  rewindSession(run, run.messages.length, { note: `(Bridge: this chat is a fork of ${runId}, "${name}", carried on as task ${id}.${moved} Your report goes to ${tasks.paths(id).report}.)` });
  const how = wt.adopted ? "in the same folder" : `in its own worktree on \`${wt.branch}\`${then ? ", with the files as they were at that point" : ""}`;
  store.appendMessage(run, { role: "event", phase: "fork", text: `Forked from **${name}** ${how}. Your next message carries on from here.` });
  store.saveRun(run);
  tasks.appendEvent({ taskId: id, name: "forked", text: `from ${runId}${wt.adopted ? "" : ` · ${wt.branch} in ${wt.worktree}`}` });
  bus.runsChanged();
  return { taskId: id, worktree: wt.worktree, branch: wt.branch };
}

/** Carry on after a turn that stopped or failed partway: a worker relaunches, any other chat gets a nudge to pick up. `note`: why, when Bridge does it; `tag`: its event's, for Bridge's own retry. */
async function resume(runId, { note = "", turn = "", tag = null } = {}) {
  // From a Stuck card: only the turn it showed, never one that started since.
  if (turn && !(jobs.isRunning(runId) && stuck.get(runId, turn))) throw new Error("that stuck turn already ended");
  if (jobs.isRunning(runId) && stuck.get(runId)) return harness().unstick(runId, { note });
  if (jobs.isRunning(runId)) throw new Error("it's already running");
  // Yours (or Bridge's own retry): it goes now, not behind a wait for the agent.
  jobs.awaitAgent(runId, false);
  const run = store.loadRun(runId);
  if (!run) throw new Error("unknown chat");
  if (run.kind === "task" && tasks.exists(runId)) return { message: await harness().relaunch(runId, note || "Resumed from the chat.", { tag }) };
  if (tag) tasks.appendEvent({ taskId: runId, name: "retried", text: note, ...tag });
  return { message: jobs.startFollowup(runId, `[harness] Your last turn stopped before it finished. Pick up where you left off.${note ? ` (${note})` : ""}`, { config: store.readConfig(), role: "harness", label: "resume", queue: true }) };
}

module.exports = { retryPlan, rewind, retry, fork, resume };
