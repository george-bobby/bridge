"use strict";

/**
 * Each agent's own permission modes, under its own names (docs/dev/adapters.md
 * › Permission modes): what the picker lists and what a chat stores as
 * `opts.permissionMode`. Every mode sits on one rung of a shared ladder, by
 * what runs without asking, and every agent has a mode on every rung, so a
 * chat that changes agent keeps its rung: `native` resolves any agent's id
 * (or a rung's name, `bridge spawn --mode`) to the agent at hand's. An id two
 * agents share (`plan`, `ask`) is on the same rung for both.
 *
 * `how` is what Bridge passes (agents.command, codexAccess, acp, permissionArgs).
 */

const RUNGS = ["plan", "reads", "edits", "auto", "full"];

const row = (id, name, rung, meaning, how) => ({ id, name, rung, meaning, how });

const MODES = {
  claude: [
    row("plan", "Plan mode", "plan", "Reads and plans, changes nothing; builds once approved.", "--permission-mode plan"),
    row("manual", "Manual", "reads", "Asks before anything it isn't already allowed to do.", "--permission-mode manual"),
    row("dontAsk", "Don't ask", "reads", "Only pre-approved tools run; the rest is refused unasked.", "--permission-mode dontAsk"),
    row("acceptEdits", "Accept edits", "edits", "Edits files unasked; asks before commands and the rest.", "--permission-mode acceptEdits"),
    row("auto", "Auto", "auto", "Its classifier runs routine calls and blocks risky ones.", "--permission-mode auto"),
    row("bypassPermissions", "Bypass permissions", "full", "Runs everything unasked, outward writes too.", "--dangerously-skip-permissions"),
  ],
  codex: [
    row("plan", "Plan", "plan", "Its Plan mode, read-only; builds once approved.", "collaboration mode plan, sandbox read-only"),
    row("read-only", "Read Only", "reads", "Reads; asks before edits, commands and the network.", "sandbox read-only, approvals on-request"),
    row("default", "Default", "edits", "Works in the folder; asks to go outside it or online.", "sandbox workspace-write, approvals on-request"),
    row("approve-for-me", "Approve for me", "auto", "Default, with its reviewer deciding each ask for you.", "sandbox workspace-write, approvals reviewer auto_review"),
    row("full-access", "Full Access", "full", "No sandbox, never asks.", "sandbox danger-full-access, approvals never"),
  ],
  cursor: [
    row("plan", "Plan", "plan", "Read-only; proposes a plan, builds once approved.", "--mode plan"),
    row("ask", "Ask", "reads", "Answers questions; no edits or commands.", "--mode ask"),
    row("allowlist", "Agent (allowlist)", "edits", "Edits; runs only allowlisted commands, refuses the rest.", "no --force"),
    row("auto-review", "Auto-review", "auto", "Its classifier runs safe calls and refuses the rest.", "--auto-review"),
    row("run-everything", "Run Everything", "full", "Runs every command unless explicitly denied.", "--force"),
  ],
  devin: [
    row("plan", "Plan", "plan", "Plans changes before implementing; builds once approved.", "session mode plan"),
    row("ask", "Ask", "reads", "Answers questions without code changes.", "session mode ask"),
    row("accept-edits", "Code", "edits", "Writes and edits code; asks before commands.", "session mode accept-edits"),
    row("smart", "Smart", "auto", "Runs what a model judges safe; asks the rest.", "session mode smart"),
    row("bypass", "Bypass Permissions", "full", "Runs every tool unasked.", "session mode bypass"),
  ],
};

const list = (agent) => MODES[agent] || MODES.claude;

/** The rung of any agent's mode id, or of a rung's own name; "" for neither. */
function rungOf(id) {
  const s = String(id || "");
  if (RUNGS.includes(s)) return s;
  for (const rows of Object.values(MODES)) {
    const m = rows.find((r) => r.id === s);
    if (m) return m.rung;
  }
  return "";
}

/** `id` as `agent`'s own mode: itself when the agent has it, else the agent's first mode on its rung; "" when unknown. */
function native(agent, id) {
  const rows = list(agent);
  if (rows.some((r) => r.id === id)) return id;
  const rung = rungOf(id);
  const m = rung && rows.find((r) => r.rung === rung);
  return m ? m.id : "";
}

const nameOf = (agent, id) => (list(agent).find((r) => r.id === id) || { name: id }).name;
const full = (id) => rungOf(id) === "full";

module.exports = { MODES, RUNGS, list, rungOf, native, nameOf, full };
