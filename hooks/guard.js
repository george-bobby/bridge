#!/usr/bin/env node
/**
 * PreToolUse guard for every session the harness launches (workers, the
 * orchestrator, and Claude's terminal hand-off), whichever agent runs it.
 *
 *   guard.js          Claude Code, loaded per session with `claude --settings <json>`
 *   guard.js codex    Codex, per process (`-c hooks.PreToolUse=…`, agents.js `codexGuard`)
 *   guard.js cursor   Cursor, from ~/.cursor/hooks.json (server/home.js `guardHooks`)
 *   guard.js devin    Devin, from ~/.config/devin/config.json (the same)
 *
 * Cursor and Devin read hooks only from their files, so those entries run in
 * every session of theirs: the guard speaks only for one Bridge started
 * (BRIDGE_GUARD=1, session.js sessionEnv) and lets anyone else's through.
 *
 * One verdict, chosen by server/policy.js guard(): `deny`, for the
 * protections only: a kill by pattern, an env dump, a process listing that
 * prints argv, reading a .env file, `rm -r` of a home or root, and a write to
 * Bridge's own API or data folder. The reason goes back to the model so it
 * can do the safe version. Each agent honours a hook's deny in every mode,
 * full access included. Everything else falls through to the session's own
 * permission mode, so a mode behaves as the agent's own: the guard never asks.
 *
 * Fails open on a malformed hook payload (prints nothing, exits 0): a guard
 * that crashes on input it didn't expect would block every tool call in
 * every session. Its own tests live in test/policy.test.js.
 */

const path = require("path");
const policy = require("../server/policy");

const agent = process.argv[2] || "claude";

// Each agent's tools under Claude Code's names, which is what the policy reads.
const NAMES = {
  codex: { Bash: "Bash", shell: "Bash", exec_command: "Bash", apply_patch: "ApplyPatch" },
  cursor: { Shell: "Bash", Read: "Read", Write: "Write", Edit: "Edit", StrReplace: "Edit", MultiEdit: "Edit", Delete: "Write", Grep: "Grep" },
  devin: { exec: "Bash", read: "Read", write: "Write", edit: "Edit", multi_edit: "Edit", notebook_edit: "NotebookEdit", grep: "Grep" },
};

/** An apply_patch's files, each judged as a write (the data folder's rule). */
const patched = (text) => [...String(text || "").matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1].trim());

function verdict(name, input, cwd) {
  if (name === "ApplyPatch") {
    for (const file of patched(input.command || input.patch || input.input)) {
      const v = policy.guard("Write", { file_path: path.resolve(cwd || ".", file) });
      if (v) return v;
    }
    return null;
  }
  // Devin's grep names its folder `path` and its glob `glob_pattern`.
  if (agent === "devin" && name === "Grep") return policy.guard(name, { ...input, glob: input.glob_pattern || input.glob });
  return policy.guard(name, input);
}

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (raw += c));
process.stdin.on("end", () => {
  let input;
  try {
    input = JSON.parse(raw || "{}") || {};
  } catch {
    process.exit(0);
  }
  const mine = agent === "claude" || agent === "codex" || process.env.BRIDGE_GUARD === "1";
  const tool = String(input.tool_name || "");
  const name = agent === "claude" ? tool : (NAMES[agent] || {})[tool] || tool;
  const v = mine ? verdict(name, input.tool_input || {}, input.cwd) : null;
  // Cursor's answer is its own shape, and it takes `{}` as no opinion.
  if (agent === "cursor") {
    process.stdout.write(JSON.stringify(v ? { permission: "deny", user_message: v.reason, agent_message: v.reason } : {}));
    process.exit(0);
  }
  if (!v) process.exit(0);
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: v.decision,
        permissionDecisionReason: v.reason,
      },
    })
  );
  process.exit(0);
});
