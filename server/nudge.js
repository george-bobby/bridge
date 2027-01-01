/**
 * The harness's word into a running turn (jobs.nudge: steered in, or not at
 * all; never a turn of its own), each kind once per turn:
 *
 *   load    the Mac is strained (server/load.js) and this session is one of
 *           the heaviest: run only what changed, with less parallelism
 *   sleep   a shell call waiting in `sleep N` for 2 min or more: end the
 *           turn instead (a worker Bridge wakes on its PRs is told so), as
 *           every wake re-reads the whole context and a steer waits for it
 *
 * And what the orchestrators hear of a strain, riding with their next turn
 * (jobs.ride, keyed `load`: the cleared note replaces an overloaded one not
 * yet read). Pure: the harness sends.
 */

const SLEEP = 120;
const said = new Map(); // runId -> { msgId, kinds }

/** The longest `sleep N` in a command, in seconds (0 for none). */
function sleepFor(command) {
  let max = 0;
  for (const m of String(command || "").matchAll(/(?:^|[\s;&|(])sleep\s+(\d+)\b/g)) max = Math.max(max, Number(m[1]));
  return max;
}

/** Whether `kind` is still to say in this turn (`t`: jobs.turns()'s). */
function due(t, kind) {
  const s = said.get(t.runId);
  return !(s && s.msgId === t.msgId && s.kinds.has(kind));
}

/** It was said in this turn. */
function mark(t, kind) {
  let s = said.get(t.runId);
  if (!s || s.msgId !== t.msgId) said.set(t.runId, (s = { msgId: t.msgId, kinds: new Set() }));
  s.kinds.add(kind);
}

/** The turn ended: a next one may be told again. */
const ended = (runId) => said.delete(runId);

/** The turns sleeping in a shell call now, not yet told this turn: [{ t, seconds }]. */
function sleeps(turns) {
  return turns
    .filter((t) => t.calls && t.last && t.last.name === "Bash" && !t.awaiting && !t.idle && !t.stopping && due(t, "sleep"))
    .map((t) => ({ t, seconds: sleepFor(t.last.detail) }))
    .filter((x) => x.seconds >= SLEEP);
}

const strainWords = (v) => `load ${v.load} on ${v.cores} cores${v.pressure ? `, memory pressure ${v.pressure}` : ""}`;

/** A sleeping worker's word (`wakes`: Bridge wakes it on its PRs). */
function sleepText(wakes) {
  return wakes
    ? "[harness] Don't wait in `sleep`: end the turn. Bridge starts your next one when your PR's checks finish (a draft's only if they fail) or a review lands."
    : "[harness] Don't wait in `sleep` loops: every wake re-reads your whole context. End the turn and say what you're waiting on.";
}

/** A heavy session's word (`v`: load.view(); `s`: its { cores, top }). */
function loadText(v, s) {
  return `[harness] The Mac is overloaded (${strainWords(v)}) and your processes use ${s.cores} cores${s.top ? ` (${s.top})` : ""}. Run only the tests you changed, with less parallelism (e.g. pytest -n 2, no full release builds), and start nothing else heavy while it lasts.`;
}

/** The orchestrators' note when it starts (`heavy`: [{ title, runId, cores, top }]). */
function strainedText(v, heavy) {
  const who = heavy.map((h) => `"${h.title}" (${h.runId}: ${h.top ? `${h.top}, ` : ""}${h.cores} cores)`).join("; ");
  return `[harness] The Mac is overloaded: ${strainWords(v)}.${who ? ` Heaviest: ${who}.` : ""} Hold off spawning heavy work (test suites, release builds) until Bridge says it has cleared.`;
}

/** ...and when it's over. */
function clearedText(s) {
  return `[harness] The Mac's load has cleared (${strainWords(s)}): heavy work can start again.`;
}

module.exports = { SLEEP, sleepFor, due, mark, ended, sleeps, sleepText, loadText, strainedText, clearedText };
