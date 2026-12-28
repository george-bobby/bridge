/** Previous answers stay out of transcript pages, agent briefings and task folders. */
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const env = require("./env");
const store = require("./store");
const tasks = require("./tasks");
const { readJson, writeAtomic, writeJson } = require("./text");

const dir = path.join(env.dataDir, "versions");
const reportFile = (hash) => path.join(dir, `${hash}.md`);

// A report often survives many turns unchanged. Keep one copy of each state.
function snapshot(report) {
  if (!report) return "";
  const file = reportFile(report.hash);
  if (!fs.existsSync(file)) writeAtomic(file, report.text);
  return report.hash;
}

function archive(run, turn, automatic) {
  const { versions = [], ...reply } = turn;
  if (automatic) {
    if (versions.length) run.retryVersions = versions;
    return;
  }
  const id = crypto.randomUUID();
  writeJson(path.join(dir, `${id}.json`), { ...reply, id }, { compact: true });
  run.retryVersions = [...versions, id];

  // Restore before rewindSession builds a briefing, even on Keep files:
  // report.md is Bridge context, not part of the worktree checkpoint.
  if (!tasks.exists(run.runId)) return;
  const prior = turn.reportBefore || "";
  restoreReport(run.runId, prior);
  tasks.writeMeta(run.runId, { reportHash: prior, nudged: false });
}

function restoreReport(runId, prior) {
  const file = tasks.paths(runId).report;
  const current = tasks.readReport(runId);
  if ((current?.hash || "") === prior) return;
  if (prior && !/^[a-f0-9]{12}$/.test(prior)) throw new Error("invalid report snapshot");
  const text = prior ? fs.readFileSync(reportFile(prior), "utf8") : null;
  if (text !== null) {
    snapshot(current);
    writeAtomic(file, text);
  } else if (current) {
    fs.renameSync(file, reportFile(current.hash));
  }
}

function get(runId, message, version) {
  const turn = store.loadRun(runId)?.messages.find((m) => m.id === message && m.role === "assistant");
  if (!turn?.versions?.includes(version) || !/^[a-f0-9-]{36}$/.test(version)) return null;
  const reply = readJson(path.join(dir, `${version}.json`));
  // The live artifact tab can only open files from the active transcript.
  if (reply?.steps) reply.steps = reply.steps.map((s) => s.kind === "artifact" ? { kind: "text", text: `Artifact from this answer: ${s.title}` } : s);
  return reply;
}

module.exports = { archive, snapshot, get };
