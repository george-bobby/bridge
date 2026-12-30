/**
 * Cleaning up after a task: removing its worktree (never one another task
 * borrows, or with work not pushed), archiving a chat, and the automatic
 * archive of finished ones on the watcher's tick. Exported through
 * server/harness.js.
 */

const fs = require("fs");
const path = require("path");
const store = require("./store");
const jobs = require("./jobs");
const tasks = require("./tasks");
const bus = require("./bus");
const projects = require("./projects");
const checkpoint = require("./checkpoint");
const chatStatus = require("./status");

// Required late: server/harness.js requires this module.
const harness = () => require("./harness");
const now = () => Math.floor(Date.now() / 1000);
const cfg = () => store.readConfig().harness;

/** Another live task working in this task's checkout (it adopted it, or holds it as its own), if any. */
function borrowerOf(taskId, meta) {
  if (!meta.worktree || meta.adopted) return null;
  return tasks.holder(meta.worktree, taskId);
}

async function cleanup(taskId, { force = false } = {}) {
  if (jobs.isRunning(taskId)) throw new Error("stop the worker before cleaning up its worktree");
  const meta = tasks.readMeta(taskId);
  if (!meta) throw new Error(`no such task: ${taskId}`);
  // Another live task working in this checkout (it adopted it): leave it be.
  const borrower = borrowerOf(taskId, meta);
  if (borrower) {
    const err = new Error(`refusing: ${borrower.id} is working in ${meta.worktree}. Clean that task up first.`);
    err.refused = true;
    throw err;
  }
  // Its checkpoints go with it (they live in the repo, beside its branches).
  const dropCheckpoints = () => checkpoint.drop([meta.repo, meta.worktree].find((d) => d && fs.existsSync(d)), taskId);
  if (!meta.worktree || meta.adopted) {
    await dropCheckpoints();
    tasks.writeMeta(taskId, { status: "cleaned", cleanedAt: now() });
    closeInbox(taskId);
    return { removed: false, note: meta.adopted ? `${meta.adopted === "local" ? "the main checkout" : "an existing worktree"} isn't Bridge's to remove: left in place` : "no worktree recorded" };
  }
  const insp = await tasks.inspectWorktree(meta.worktree);
  // Anything but a linked worktree (a main checkout, a plain folder, home or /)
  // stays, and nobody working in it is stopped, forced or not.
  if (insp.exists && !(await tasks.linkedWorktree(meta.worktree))) {
    const err = new Error(`refusing: ${meta.worktree} isn't a git worktree, so it isn't Bridge's to remove`);
    err.refused = true;
    throw err;
  }
  if (insp.exists && (insp.dirty || insp.unpushed) && !force) {
    const why = [insp.dirty ? `${insp.dirtyFiles} uncommitted change(s)` : "", insp.unpushed ? `${insp.unpushed} unpushed commit(s)` : ""].filter(Boolean).join(" and ");
    const err = new Error(`refusing: ${meta.worktree} has ${why}. Push or commit first, or clean up with force.`);
    err.refused = true;
    throw err;
  }
  const killed = [];
  if (insp.exists) {
    for (const pid of await tasks.pidsInside(meta.worktree)) {
      try {
        process.kill(pid, "SIGTERM"); // exact PID, never a group or pattern
        killed.push(pid);
      } catch {}
    }
    await tasks.removeWorktree({ repo: meta.repo, worktree: meta.worktree, force: force && (insp.dirty || insp.unpushed > 0) });
  }
  await dropCheckpoints();
  tasks.writeMeta(taskId, { status: "cleaned", cleanedAt: now() });
  closeInbox(taskId);
  tasks.appendEvent({ taskId, name: "cleaned", text: `${meta.worktree} removed; branch ${meta.branch || "?"} kept${killed.length ? `; stopped pids ${killed.join(", ")}` : ""}` });
  bus.runsChanged();
  return { removed: insp.exists, killed, branch: meta.branch };
}

/** A cleaned-up or archived task has nothing left to ask: its open decisions and to-dos close. */
function closeInbox(taskId) {
  // Closed with the chat, not settled by anyone: `by` says so, and Activity tags none of them.
  const decisions = tasks.closeTaskDecisions(taskId, null, "dismissed", undefined, { by: "archive" });
  const todos = tasks.closeTaskTodos(taskId);
  if (decisions || todos) bus.broadcast("inbox", harness().inbox());
  return { decisions, todos };
}

/**
 * What archiving could do with a chat's checkout. `owned`: Bridge made the
 * worktree, it's still there and nobody else works in it, so it may go;
 * `dirty`/`unpushed` say what deleting it would lose. Otherwise `reason`.
 */
async function worktreeState(id) {
  const meta = tasks.exists(id) ? tasks.readMeta(id) : null;
  if (!meta || !meta.worktree) return { owned: false, exists: false, reason: "no worktree" };
  const base = { path: meta.worktree, branch: meta.branch || "" };
  if (meta.adopted) {
    const what = meta.adopted === "local" ? "the main checkout" : meta.adopted === "folder" ? "a plain folder" : meta.adopted === "import" ? "an imported chat's folder" : "an existing worktree";
    return { ...base, owned: false, exists: fs.existsSync(meta.worktree), reason: `${what}, not Bridge's to delete` };
  }
  if (meta.status === "cleaned") return { ...base, owned: false, exists: false, reason: "already removed" };
  const borrower = borrowerOf(id, meta);
  if (borrower) return { ...base, owned: false, exists: true, reason: `${borrower.id} is working in it` };
  const insp = await tasks.inspectWorktree(meta.worktree);
  if (!insp.exists) return { ...base, owned: false, exists: false, reason: "already removed" };
  if (!(await tasks.linkedWorktree(meta.worktree))) return { ...base, owned: false, exists: true, reason: "not a git worktree, not Bridge's to delete" };
  return { ...base, owned: true, ...insp };
}

const deleting = new Set();

/**
 * Archiving a chat puts it away without losing it: its open decisions and
 * to-dos close and it leaves the sidebar, board, Workers and the roster.
 * With `deleteWorktree`, a worktree Bridge made goes too (the branch stays),
 * through cleanup: uncommitted or unpushed work refuses (`err.refused`)
 * unless `force`. Anything else is left on disk. The chat leaves the lists
 * before the worktree's checks and removal, which can take a while; a refusal
 * or failure puts it back as it was, its Inbox items still open.
 * Unarchiving brings the chat back as it was; the closed Inbox items stay closed.
 */
async function archive(id, on = true, { deleteWorktree = false, force = false } = {}) {
  if (on && jobs.isRunning(id)) throw new Error("stop the running job first");
  if (deleting.has(id)) throw new Error("its worktree is still being deleted");
  const mark = (v, opts) => {
    const archived = store.setArchived(id, v, opts);
    if (tasks.exists(id)) tasks.writeMeta(id, { archived });
    bus.runsChanged();
    return archived;
  };
  let worktree = null;
  if (on && deleteWorktree) {
    const was = !!(store.runSummary(id) || {}).archived;
    mark(true);
    deleting.add(id);
    try {
      if ((await worktreeState(id)).owned) worktree = await cleanup(id, { force });
    } catch (err) {
      if (!was) mark(false, { undo: true });
      throw err;
    } finally {
      deleting.delete(id);
    }
  }
  const archived = mark(on);
  if (tasks.exists(id)) tasks.appendEvent({ taskId: id, name: archived ? "archived" : "unarchived", text: archived ? "chat archived; its open decisions and to-dos were dismissed" : "chat unarchived" });
  if (archived) closeInbox(id);
  return { archived, ...(worktree ? { worktree } : {}) };
}

/**
 * Settings › General › Auto-archive Done chats: archive a chat `autoArchiveDays`
 * (0 = off) after it finished (server/status.js `finished` and `doneAt`), with
 * nothing queued for it, never a pinned one nor one you brought back from the
 * archive. With `autoArchiveCleanup` its worktree goes too when that's safe
 * (safeCleanup); else, or when it isn't, the worktree stays. Returns the ids
 * it archived.
 */
async function autoArchive(nowMs = Date.now()) {
  const { autoArchiveDays: days, autoArchiveCleanup: clean } = cfg();
  if (!days) return [];
  const done = [];
  for (const s of store.listRunSummaries()) {
    if (s.archived || s.pinned || s.restored || !s.finished || nowMs - s.doneAt < days * 86400_000) continue;
    if (projects.isOrchestrator(s.runId) || jobs.isRunning(s.runId) || jobs.pendingCount(s.runId)) continue;
    try {
      await archive(s.runId, true);
      const kept = clean ? await safeCleanup(s.runId) : "";
      if (tasks.exists(s.runId)) tasks.appendEvent({ taskId: s.runId, name: "auto-archived", text: `Done for ${days} day${days === 1 ? "" : "s"}${kept ? `; worktree kept: ${kept}` : ""}` });
      done.push(s.runId);
    } catch (err) {
      console.error(`harness: auto-archive of ${s.runId} failed:`, err.message);
    }
  }
  return done;
}

/**
 * Auto-archive's worktree cleanup: only a worktree Bridge made that no other
 * chat uses (worktreeState `owned`) and that holds nothing found nowhere else:
 * no uncommitted or untracked change, every commit on a remote, every PR of
 * its own merged, no ignored file but a byte-for-byte copy of the main
 * checkout's (the env files Bridge copied in), nothing running in it. Never
 * forced; its branch and the chat stay. "" once removed, else why it stayed.
 */
async function safeCleanup(id) {
  const w = await worktreeState(id);
  if (!w.owned) return w.exists ? w.reason : "";
  if (w.dirty) return "it has uncommitted changes";
  if (w.unpushed) return `${w.unpushed} commit${w.unpushed === 1 ? "" : "s"} on no remote`;
  const run = store.loadRun(id);
  const meta = tasks.readMeta(id);
  if (store.prLinks(run, meta).some((u) => chatStatus.prState(u) !== "MERGED")) return "a PR of its own isn't merged";
  const listed = await tasks.git(["status", "--porcelain", "-z", "--ignored=traditional", "--untracked-files=all"], w.path).catch(() => null);
  if (listed == null) return "git couldn't list its files";
  for (const e of listed.split("\0")) {
    if (!e.startsWith("!! ")) continue;
    const rel = e.slice(3);
    const same = (() => {
      try {
        return !rel.endsWith("/") && fs.readFileSync(path.join(w.path, rel)).equals(fs.readFileSync(path.join(meta.repo, rel)));
      } catch {
        return false;
      }
    })();
    if (!same) return `it has ignored files only it holds (${rel})`;
  }
  if ((await tasks.pidsInside(fs.realpathSync(w.path))).length) return "something is running in it";
  try {
    await cleanup(id);
    return "";
  } catch (err) {
    return err.message;
  }
}

module.exports = { cleanup, worktreeState, archive, autoArchive, safeCleanup };
