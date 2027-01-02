#!/usr/bin/env node
/**
 * A fake `claude` for the harness tests. Speaks enough of the stream-json
 * protocol for server/jobs.js and does what the brief tells it to, via
 * `stub:` directives, so every watcher outcome can be forced for free:
 *
 *   stub:report=<status>      write report.md with that status, then end the turn
 *   stub:question=<text>      (with report) add an open question ("\n" for its next line)
 *   stub:you=<text>           (with report) add a "For you" item
 *   stub:action=<text>        (with report) add an action request
 *   stub:note=<text>          (with report) add a line to the summary (same status and asks)
 *   stub:tldr=<text>          (with report) the TL;DR says that instead
 *   stub:pr=<url>             (with report) the report links that PR
 *   stub:notes=<text>         (with report) add a Notes bullet, for the orchestrator
 *   stub:keep                 (with report) an answer or approval leaves the report as it
 *                             was, its asks listed (else it reports ready-for-review)
 *   stub:noreport             end the turn without a report
 *   stub:say=<text>           end the turn saying that ("\n" for a line break; a follow-up's wins)
 *   stub:report-on-nudge      write a ready-for-review report when nudged
 *   stub:edit                 leave an uncommitted file in the worktree (real work to report)
 *   stub:append               add a line to stub-append.txt in the worktree, every turn
 *   stub:wait=<seconds>       open a Bash call, go silent, then end (sooner once
 *                             the test lets it go: rig.js's `release`)
 *   stub:hang=<seconds>       run a Bash call that comes back, then go silent with
 *                             nothing open (a frozen turn), then end
 *   stub:poll=<seconds>       a short Bash call every 200ms for that long (a turn
 *                             polling CI in a loop), then end
 *   stub:limit                end with a usage-limit error (after any wait)
 *   stub:devinlimit           (Devin) fail the prompt on a usage limit
 *   stub:exit                 die without a result
 *   stub:ask                  ask to run a ticket write (the guard's kind of prompt,
 *                             which waits for you in normal mode even on full access)
 *                             and wait for the answer
 *   stub:ask=suggest          the same, offering an "always allow" rule
 *   stub:ask=routine          ask for a routine outward write (a POST)
 *   stub:ask=slack            ask to post to Slack (an MCP tool)
 *   stub:ask=rm               Claude Code's own prompt for an rm it can't resolve
 *   stub:ask=own              Claude Code's own prompt for a plain command (accept-edits asks)
 *   stub:ask=question         a live AskUserQuestion with no recommended option
 *   stub:ask=plan             an ExitPlanMode plan approval
 *   stub:cursorask[=plain|plan|build]  (Cursor) ask as Cursor headless does: two
 *                             questions (askQuestion, each with a recommended option;
 *                             =plain: none, the second a multi-select) skipped at once,
 *                             then a plan longer than a step's raw input keeps
 *                             (createPlan, ending END-OF-PLAN); =plan: the plan alone,
 *                             the turn ending on it; =build: the plan alone, then a
 *                             command run on it. Answers bring a revised plan, a plan
 *                             sent back another, an approval the report
 *   stub:approve              (in an action request's text) once you approve the
 *                             request, make the ticket write, which may ask again
 *   stub:stream=<n>           stream a reply as partial messages: n text deltas,
 *                             a tool call and its result, a second call's text
 *   stub:failtask[=rerun]     a background `npm test` that fails (rerun: then passes
 *                             when run again); the harness's check turn says "Checked."
 *   stub:todo=<a>|<b>         write that to-do list (TodoWrite), every item pending;
 *                             with stub:tododone, every item completed
 *   stub:tasks                run a subagent (its own tool call) and a background
 *                             command, with the task_* events Claude sends
 *   stub:background=<seconds>[,<id>]  (a worker's first turn, or a message that
 *                             says it) start background command <id> (bg2)
 *                             before anything else; when it finishes, a turn of
 *                             its own asks for a ticket write (stub:after=<kind>:
 *                             a stub:ask kind instead), which fails as Claude's
 *                             does ("Stream closed") if stdin has ended by then.
 *                             A message sent while it runs starts a turn at
 *                             once, during which the command finishes too late
 *                             for it: the asking turn follows that turn's result
 *   stub:loop=<seconds>       schedule a one-shot prompt (CronCreate) that fires a
 *                             turn of its own that many seconds later, unless the
 *                             process has gone by then (Claude's die with it)
 *   stub:resume-notice=<id>   before reading the prompt, settle background task
 *                             <id> as a process left by the last one, in a
 *                             result of its own (num_turns 0), as resumed
 *                             Claude does
 *   stub:artifact             write chart.html in the chat's artifacts folder (once) and
 *                             show it with `bridge artifact`, twice, as a Bash call
 *   stub:artifact=quiet       write guide.html there and never show it, beside what
 *                             never shows (a new .md, a .py, a dotfile, a subfolder's page)
 *   stub:child=<seconds>      a Bash call running a real idle child process that
 *                             long (no CPU: a hung command); it comes back when
 *                             the child ends, failed when it was killed
 *   stub:leftover=<seconds>[,listen]  leave a detached idle child that outlives
 *                             the turn (`listen`: listening on a port, its pid in
 *                             listening-<task id> beside $STUB_LOG)
 *   stub:orphan=<seconds>     leave a `sleep` holding stdout open that long
 *                             after the stub itself exits
 *   stub:post=<path> [json]   POST to Bridge's API from a child process, as a
 *                             tool's curl would (Codex and Devin too); the
 *                             answer is logged as `post` and `said`
 *   stub:suggest=<text>       after the turn's result, a prompt_suggestion with that
 *                             text, if initialize asked for them and they aren't
 *                             paused (set_prompt_suggestions_paused, logged)
 *
 * A message written mid-turn steers it, like Claude: during a wait it is read
 * at the wait's end, during a poll at its next call (echoed back with --replay-user-messages, then "Steered:
 * <text>"); otherwise it runs as a further turn once this one's result is out.
 * An `interrupt` control request ends a wait at once, as an aborted turn
 * (error_during_execution); background work runs on. A prompt asked once
 * stdin has ended fails as Claude's does ("Stream closed").
 *
 * Run as `codex app-server` (CODEX_BIN) it is Codex instead, and as
 * `devin acp` (DEVIN_BIN) Devin: JSON-RPC on stdio, one process per turn, a
 * thread or session per process unless resumed (Devin's load replays a line
 * first); every request is logged (`rpc`, its params, the prompt's text as
 * `prompt`); a turn streams its words around stub:wait and honours stub:report.
 * Codex's stub:steerlate ends the turn when a steer comes, then refuses it;
 * its stub:codexsay=<text> is the turn's answer.
 * Each asks as its own CLI does, waiting for the answer (logged as `answered`):
 * stub:codexask=command|edit|input (a command outside its sandbox, a file
 * change, a request_user_input question), and in a turn whose collaboration
 * mode is plan Codex proposes a plan (a `plan` item) and writes no report;
 * stub:devinask (a command; =slack a Slack post, which it sends again as told
 * when refused with an edit), and in its plan mode Devin asks to leave it with
 * its plan, building on (and reporting) only once that's allowed.
 * Run as `cursor-agent -p … --workspace` (CURSOR_AGENT_BIN) it is Cursor: the
 * prompt on stdin (logged as `prompt`), one stream-json turn that honours
 * stub:report; its stub:cursoredits makes six edits to one file in a row (the
 * fifth long), then one rejected, one failed, one that changed nothing and one
 * the turn ends in the middle of: editToolCall started, then (but the last)
 * completed with the whole file before and after, as Cursor's are.
 * Each answers its model list (`devin models list --format json`,
 * `codex debug models`, `cursor-agent --list-models`) with a small catalog.
 *
 * While the file $STUB_DOWN exists, the agent's service is down, failing the
 * way the real ones do: Devin's session/new and session/load refuse with its
 * IP-allowlist error (the file says `prompt`: session/prompt does, before a
 * word; `gone`: session/load answers "Session not found"), its model list exits 1; Claude ends each turn with its API error
 * (`bad` in the file: a 400 that trying again won't fix); Cursor exits 1 with
 * its error on stderr. Removing the file brings it back.
 *
 * `/compact` compacts (a compact_boundary event; Codex's thread/compact/start and
 * Devin's `/compact` as theirs do); the initialize handshake
 * answers with a small command and model list; `mcp_status` lists one
 * connected stdio server and one claude.ai connector; `mcp_toggle` and
 * `stop_task` succeed.
 *
 * In print mode it is a one-shot answer: the prompt on
 * stdin (logged as `oneshot`), $STUB_SUGGEST (or a stock line) as the result,
 * $STUB_ONESHOT_MS later.
 *
 * Follow-up turns: an "[harness] <name> answered" message (or a relaunch, or
 * a restart's resume) writes a ready-for-review report; anything else
 * repeats the brief's directives.
 * Every argv and every prompt is appended to $STUB_LOG, so tests can check
 * the flags and what each turn was told; so is each process's exit, with
 * its pid and time like its argv line, so tests can tell turns never overlap.
 */

const fs = require("fs");

if (process.env.STUB_LOG) {
  fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ argv: process.argv.slice(2), pid: process.pid, at: Date.now(), env: { BRIDGE_ROLE: process.env.BRIDGE_ROLE, BRIDGE_TASK_ID: process.env.BRIDGE_TASK_ID, BRIDGE_GUARD: process.env.BRIDGE_GUARD, BRIDGE_PROJECT: process.env.BRIDGE_PROJECT, GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL, GH_TOKEN: process.env.GH_TOKEN, CLAUDE_CODE_MCP_STARTUP_WAIT_MS: process.env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS, CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: process.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION } }) + "\n");
  process.on("exit", () => fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ exit: true, pid: process.pid, at: Date.now(), env: { BRIDGE_TASK_ID: process.env.BRIDGE_TASK_ID } }) + "\n"));
}

if (process.argv.includes("--version")) {
  process.stdout.write("0.0.0 (stub)\n");
  process.exit(0);
}

const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
/** What $STUB_DOWN says while the service is down ("" for the usual way), else null. */
const down = () => {
  try {
    return process.env.STUB_DOWN ? fs.readFileSync(process.env.STUB_DOWN, "utf8").trim() : null;
  } catch {
    return null;
  }
};
const ALLOWLIST = "Permission denied: Your IP address (203.0.113.7) is not on your team's IP allowlist. Ask your administrator to add it.";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** stub:wait's silence: its seconds, or until the test writes go-<task id> beside $STUB_LOG (that chat's waits are over from then on), or `stop` (given the call that ends it: an interrupt). */
function hold(d, stop = () => {}) {
  const end = Date.now() + Number([].concat(d.wait)[0]) * 1000;
  const go = process.env.STUB_LOG && require("path").join(require("path").dirname(process.env.STUB_LOG), `go-${process.env.BRIDGE_TASK_ID}`);
  let stopped = false;
  const wait = async () => {
    while (!stopped && Date.now() < end) {
      if (go && fs.existsSync(go)) return;
      await sleep(Math.min(50, end - Date.now()));
    }
  };
  return Promise.race([wait(), new Promise((r) => stop(() => ((stopped = true), r())))]);
}
let waitingAnswer = null;
let inputClosed = false;
let abortWait = null; // ends the wait in progress: an interrupt
let interrupted = false;
let background = null; // stub:background's command: `over` once it ends, `read` once a turn has read it
const replay = process.argv.includes("--replay-user-messages");
let steerBox = null; // messages steered into the wait in progress
const echo = (content) => replay && out({ type: "user", isReplay: true, message: { role: "user", content } });

function directives(text) {
  const d = {};
  for (const m of String(text).matchAll(/stub:([a-z-]+)(?:=([^\n]*))?/g)) {
    const v = m[2] === undefined ? true : m[2].trim();
    if (d[m[1]] === undefined) d[m[1]] = v;
    // A brief inlined into the prompt repeats its directives: count each once.
    else if (![].concat(d[m[1]]).includes(v)) d[m[1]] = [].concat(d[m[1]], v);
  }
  return d;
}

function briefText(prompt) {
  const m = /Read (\S+brief\.md)/.exec(prompt);
  if (m) {
    try {
      return fs.readFileSync(m[1], "utf8");
    } catch {}
  }
  const report = process.env.BRIDGE_REPORT;
  if (report) {
    try {
      return fs.readFileSync(report.replace(/report\.md$/, "brief.md"), "utf8");
    } catch {}
  }
  return "";
}

function writeReport(status, d = {}) {
  // A literal "\n" in a question starts its next line (context, options).
  const q = [].concat(d.question || []).filter((x) => x !== true).map((x) => x.replace(/\\n/g, "\n  "));
  const a = [].concat(d.action || []).filter((x) => x !== true);
  const y = [].concat(d.you || []).filter((x) => x !== true);
  const notes = [].concat(d.notes || []).filter((x) => x !== true);
  const text = `---
status: ${status}
branch: stub-branch${d.pr ? `\npr: ${[].concat(d.pr)[0]}` : ""}
---
## TL;DR
${d.tldr ? [].concat(d.tldr).join(" ") : `Stub worker finished with ${status}.`}

## Summary
Did the stub thing.${d.note ? ` ${[].concat(d.note).join(" ")}` : ""}

## Changes
- none

## Verification
- ran nothing (stub)

## Open questions
${q.length ? q.map((x) => `- ${x}`).join("\n") : "None"}

## Action requests
${a.length ? a.map((x) => `- ${x}`).join("\n") : "None"}

## For you
${y.length ? y.map((x) => `- ${x}`).join("\n") : "None"}
${notes.length ? `\n## Notes\n${notes.map((x) => `- ${x}`).join("\n")}\n` : ""}
## Proposed commit/PR text
stub
`;
  fs.writeFileSync(process.env.BRIDGE_REPORT, text);
}

const say = (text) => out({ type: "assistant", uuid: require("crypto").randomUUID(), message: { role: "assistant", content: [{ type: "text", text }] } });
const done = (text, extra = {}) => out({ type: "result", subtype: "success", result: text, total_cost_usd: 0, duration_ms: 5, num_turns: 1, usage: {}, ...extra });

// The mode line Bridge puts in front of a turn (jobs.modeLine) isn't the message.
const message = (text) => String(text).replace(/^You are (in|on) [A-Z ]+:[^\n]*\n\n/, "");

async function turn(said) {
  const notice = /stub:resume-notice=(\S+)/.exec(said);
  if (notice) {
    out({ type: "system", subtype: "task_notification", task_id: notice[1], tool_use_id: "", status: "stopped", output_file: "", summary: "Background shell command didn't finish before the previous session ended" });
    out({ type: "system", subtype: "init", session_id: "stub" });
    done("", { num_turns: 0 });
    await sleep(300);
  }
  out({ type: "system", subtype: "init", session_id: "stub" });
  echo(said);
  const prompt = message(said);
  const off = down();
  if (off !== null) {
    const text = off === "bad" ? 'API Error: 400 {"type":"invalid_request_error","message":"prompt is malformed"}' : "API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)";
    out({ type: "assistant", uuid: require("crypto").randomUUID(), error: "server_error", is_api_error_message: true, message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text }] } });
    return done(text, { is_error: true, terminal_reason: "api_error", api_error: off === "bad" ? "invalid_request" : "connection_failed" });
  }
  if (/^\/compact\b/.test(prompt)) {
    out({ type: "system", subtype: "status", status: "compacting" });
    out({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 42000, post_tokens: 6000 } });
    return done("", { num_turns: 0 });
  }
  if (/^\[harness\] (\S+ answered|(The orchestrator|\S+) approved|Relay is on, so|You were interrupted|Your last turn was stuck|Bridge's server restarted)/.test(prompt)) {
    if (/^\[harness\] (The orchestrator|\S+) approved/.test(prompt) && /stub:approve\b/.test(prompt)) await ask(true);
    // An orchestrator has no report.
    const b = directives(briefText(prompt));
    if (process.env.BRIDGE_REPORT) b.keep && b.report ? writeReport(b.report, b) : writeReport("ready-for-review");
    say("Applied the answer.");
    return done("ok");
  }
  const d = directives(/^\[harness\] You changed code/.test(prompt) ? "" : briefText(prompt) + "\n" + prompt);
  if (/^\[harness\] Check what you started/.test(prompt)) {
    say("Checked.");
    return done("ok");
  }
  if (/^\[harness\] You changed code/.test(prompt)) {
    const b = directives(briefText(prompt));
    if (b["report-on-nudge"]) writeReport("ready-for-review");
    say("Nudged.");
    return done("ok");
  }
  if (d.exit) process.exit(1);
  if (d.orphan) require("child_process").spawn("sleep", [String([].concat(d.orphan)[0])], { stdio: ["ignore", "inherit", "ignore"], detached: true }).unref();
  const idler = (s) => [process.execPath, ["-e", `setTimeout(() => {}, ${Number(s) * 1000})`]];
  for (const v of [].concat(d.leftover || [])) {
    const [s, listen] = String(v).split(",");
    // `,listen`: one listening on a port, as a dev server does; its pid goes in listening-<task id> beside $STUB_LOG.
    const file = require("path").join(require("path").dirname(process.env.STUB_LOG || "/tmp/x"), `listening-${process.env.BRIDGE_TASK_ID}`);
    const code = listen ? `require("net").createServer().listen(0, "127.0.0.1", () => require("fs").writeFileSync(${JSON.stringify(file)}, String(process.pid))); setTimeout(() => process.exit(), ${Number(s) * 1000})` : idler(s)[1][1];
    require("child_process").spawn(process.execPath, ["-e", code], { stdio: "ignore", detached: true }).unref();
  }
  if (d.child) {
    const [bin, args] = idler([].concat(d.child)[0]);
    out({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "tc1", name: "Bash", input: { command: `node -e "setTimeout(() => {}, ${Number([].concat(d.child)[0]) * 1000})"` } }] } });
    const kid = require("child_process").spawn(bin, args, { stdio: "ignore" });
    const code = await Promise.race([new Promise((r) => kid.on("exit", (c, sig) => r(sig || c))), new Promise((r) => (abortWait = () => (kid.kill(), r("interrupted"))))]);
    abortWait = null;
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tc1", is_error: code !== 0, content: code === 0 ? "done" : `Exit ${code}` }] } });
  }
  const bg = (/stub:background=(\S+)/.exec(prompt) || [])[1] || (/Read \S+brief\.md/.test(prompt) && d.background && String([].concat(d.background)[0]));
  if (bg) backgroundTask(Number(bg.split(",")[0]) || 1, bg.split(",")[1] || "bg2", d.after && String([].concat(d.after)[0]));
  if (d.wait) {
    out({ type: "stream_event", event: { type: "message_start" } });
    out({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu1", name: "Bash" } } });
    steerBox = [];
    await hold(d, (r) => (abortWait = r));
    abortWait = null;
    const steered = steerBox;
    steerBox = null;
    if (interrupted) {
      interrupted = false;
      out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", is_error: true, content: "The user doesn't want to proceed with this tool use." }] } });
      return done("", { subtype: "error_during_execution", is_error: true });
    }
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: "ok" }] } });
    for (const t of steered) {
      echo(t);
      say(`Steered: ${t}`);
    }
  }
  // A wait that comes back, or a loop of short ones: an interrupt ends either at once, as an aborted turn.
  const spell = async (id, ms, command) => {
    out({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } });
    await Promise.race([sleep(ms), new Promise((r) => (abortWait = r))]);
    abortWait = null;
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "pending" }] } });
  };
  if (d.hang) {
    await spell("th1", 50, "gh pr checks 1");
    // Interrupted during that first call: no second wait to sit through.
    if (!interrupted) await Promise.race([sleep(Number([].concat(d.hang)[0]) * 1000), new Promise((r) => (abortWait = r))]);
    abortWait = null;
  }
  if (d.poll) {
    const end = Date.now() + Number([].concat(d.poll)[0]) * 1000;
    // A steer is read at the loop's next step, as an agent reads one after its tool call.
    steerBox = [];
    for (let i = 1; Date.now() < end && !interrupted; i++) {
      await spell(`tp${i}`, 200, "sleep 590; gh pr checks 1");
      for (const t of steerBox.splice(0)) {
        echo(t);
        say(`Steered: ${t}`);
      }
    }
    steerBox = null;
  }
  if (interrupted) {
    interrupted = false;
    return done("", { subtype: "error_during_execution", is_error: true });
  }
  if (d.limit) {
    say("You've hit your usage limit. Resets at 5pm.");
    return done("You've hit your usage limit", { subtype: "error_during_execution" });
  }
  if (d.ask) await ask(d.ask);
  if (d.tasks) await tasks();
  if (d.todo) {
    const todos = String([].concat(d.todo)[0]).split("|").map((content) => ({ content, status: d.tododone ? "completed" : "pending", activeForm: content }));
    out({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "tu-todo", name: "TodoWrite", input: { todos } }] } });
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-todo", content: "Todos have been modified successfully." }] } });
  }
  if (d.failtask) {
    failTask("bf1", "failed");
    if ([].concat(d.failtask).includes("rerun")) failTask("bf2", "completed");
  }
  if (d.loop) scheduleOnce(Number([].concat(d.loop)[0]) || 1);
  if (d.artifact) [].concat(d.artifact).includes("quiet") ? leave() : artifact();
  posts(d);
  if (d.stream) await stream(Number(d.stream) || 20);
  if (d.edit) fs.writeFileSync("stub-edit.txt", "edited\n");
  if (d.append) fs.appendFileSync("stub-append.txt", `turn ${process.pid}\n`);
  if (d.report) writeReport(d.report, d);
  const words = d.say && [].concat(d.say).filter((x) => x !== true).pop();
  say(words ? words.replace(/\\n/g, "\n") : "Stub turn done.");
  done(words ? words.replace(/\\n/g, "\n") : "stub done");
  if (d.suggest && suggestions.on && !suggestions.paused) {
    await sleep(100);
    out({ type: "prompt_suggestion", suggestion: String([].concat(d.suggest).pop()) });
  }
}

/** One prompt to the dashboard (the kinds stub:ask names; anything else a ticket write), and its answer said back. */
async function ask(kind) {
  // stub:ask=suggest offers "always allow" rules, as Claude Code's own prompts do.
  const suggestions = kind === "suggest" ? [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test:*" }], behavior: "allow", destination: "localSettings" }] : undefined;
  const asks = {
    routine: { tool_name: "Bash", input: { command: "curl -X POST https://api.example.com/hook -d x" } },
    slack: { tool_name: "mcp__slack__slack_send_message", input: { channel_id: "C123", message: "Shipped the export fix", thread_ts: "1732530001.000100" } },
    rm: { tool_name: "Bash", input: { command: 'rm -rf "$(mktemp -d)/x"' }, decision_reason: "Dangerous rm operation on statically-unresolvable target: command substitution output" },
    own: { tool_name: "Bash", input: { command: "npm test" } },
    question: { tool_name: "AskUserQuestion", input: { questions: [{ question: "Which store?", options: [{ label: "Redis" }, { label: "Postgres" }] }] }, requires_user_interaction: true },
    plan: { tool_name: "ExitPlanMode", input: { plan: "1. Add the store." }, requires_user_interaction: true },
  };
  const req = asks[kind] || { tool_name: "Bash", input: { command: "gh issue create --title stub" } };
  if (inputClosed) {
    out({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "tu-ask", name: req.tool_name, input: req.input }] } });
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-ask", is_error: true, content: "Tool permission request failed: AbortError: Stream closed" }] } });
    return say("The prompt failed: Stream closed.");
  }
  out({ type: "control_request", request_id: "rq1", request: { subtype: "can_use_tool", tool_use_id: "tu-ask", permission_suggestions: suggestions, ...req } });
  const answer = await new Promise((r) => (waitingAnswer = r));
  // A plan's approval may switch the session's mode (setMode); "always allow" sends rules.
  const updates = answer.updatedPermissions || [];
  const rules = updates.filter((u) => u.type !== "setMode");
  const mode = updates.find((u) => u.type === "setMode");
  const answers = answer.updatedInput && answer.updatedInput.answers;
  // A message sent as edited: the call's input came back changed.
  const sent = answer.updatedInput && answer.updatedInput.message !== req.input.message && answer.updatedInput.message;
  say(`answer: ${answer.behavior}${rules.length ? ` always: ${rules.length}` : ""}${mode ? ` mode: ${mode.mode}` : ""}${answer.message ? ` (${answer.message})` : ""}${answers ? ` answers: ${JSON.stringify(answers)}` : ""}${sent ? ` sent: ${JSON.stringify(sent)}` : ""}`);
}

async function stream(n) {
  const ev = (event) => out({ type: "stream_event", event });
  const text = async (index) => {
    ev({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
    for (let i = 0; i < n; i++) {
      ev({ type: "content_block_delta", index, delta: { type: "text_delta", text: `tok${i} ` } });
      await sleep(10);
    }
    ev({ type: "content_block_stop", index });
  };
  ev({ type: "message_start" });
  await text(0);
  ev({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu-stream", name: "Bash" } });
  ev({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"command":' } });
  ev({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"ls"}' } });
  ev({ type: "content_block_stop", index: 1 });
  ev({ type: "message_delta", usage: { output_tokens: 40, input_tokens: 10, cache_read_input_tokens: 9000, cache_creation_input_tokens: 500 } });
  out({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "tu-stream", name: "Bash", input: { command: "ls" } }] } });
  await sleep(30);
  out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-stream", content: "a.txt\nb.txt" }] } });
  // The delta leaves out cache_creation: message_start's value still counts.
  ev({ type: "message_start", message: { usage: { input_tokens: 5, cache_read_input_tokens: 9500, cache_creation_input_tokens: 200 } } });
  await text(0);
  ev({ type: "message_delta", usage: { output_tokens: 30, input_tokens: 5, cache_read_input_tokens: 9500 } });
}

/** What a worker does to show a chart: write it beside its report, then `bridge artifact` it (twice: one tab, two cards). */
function artifact() {
  const dir = require("path").join(process.env.BRIDGE_DATA_DIR, "tasks", process.env.BRIDGE_TASK_ID, "artifacts");
  fs.mkdirSync(dir, { recursive: true });
  const file = require("path").join(dir, "chart.html");
  // Once: a later turn replaying the brief leaves the file as it was edited since.
  if (!fs.existsSync(file)) fs.writeFileSync(file, "<!doctype html><title>Checkout latency</title><p>p95 by region</p>\n");
  out({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "tu-artifact", name: "Bash", input: { command: `bridge artifact ${file}` } }] } });
  const bridge = require("path").join(__dirname, "..", "bin", "bridge");
  // A refusal (an orchestrator's) is the call's result, as a shell tool reports it.
  const run = (...a) => {
    try {
      return require("child_process").execFileSync(process.execPath, [bridge, "artifact", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      return String(e.stderr || e.message);
    }
  };
  const said = run(file) + run(file, "--title", "Latency by region");
  out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-artifact", content: said }] } });
}

/** stub:artifact=quiet: what an agent that never runs `bridge artifact` leaves in the folder. */
function leave() {
  const dir = require("path").join(process.env.BRIDGE_DATA_DIR, "tasks", process.env.BRIDGE_TASK_ID, "artifacts");
  fs.mkdirSync(require("path").join(dir, "src"), { recursive: true });
  const files = { "guide.html": "<!doctype html><title>Session guide</title><p>Run of show.</p>", "notes.md": "# Notes", "build.py": "print('guide')", ".draft.html": "<p>draft</p>", "src/page.html": "<title>Source</title>" };
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(require("path").join(dir, name), `${text}\n`);
}

/** stub:post: each write from a child process of the session, the way a shell tool's curl reaches the API; status and body logged. */
function posts(d) {
  for (const spec of [].concat(d.post || []).filter((x) => x !== true)) {
    const [p, ...body] = spec.split(" ");
    const script = `fetch(process.env.BRIDGE_URL + ${JSON.stringify(p)}, { method: "POST", headers: { "Content-Type": "application/json" }, body: ${JSON.stringify(body.join(" ") || "{}")} }).then(async (r) => console.log(r.status + " " + (await r.text())))`;
    rpcLog({ post: p, said: require("child_process").execFileSync(process.execPath, ["-e", script], { encoding: "utf8" }).trim() });
  }
}

async function tasks() {
  const asst = (content, parent) => out({ type: "assistant", parent_tool_use_id: parent || null, message: { role: "assistant", content } });
  const res = (id, content, parent) => out({ type: "user", parent_tool_use_id: parent || null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] } });
  asst([{ type: "tool_use", id: "tu-agent", name: "Agent", input: { description: "Survey the repo", subagent_type: "Explore", prompt: "List the files." } }]);
  out({ type: "system", subtype: "task_started", task_id: "a1", tool_use_id: "tu-agent", description: "Survey the repo", subagent_type: "Explore", is_backgrounded: false, task_type: "local_agent", prompt: "List the files." });
  asst([{ type: "tool_use", id: "tu-sub", name: "Bash", input: { command: "ls" } }], "tu-agent");
  res("tu-sub", "a.txt\nb.txt", "tu-agent");
  asst([{ type: "text", text: "Two files." }], "tu-agent");
  out({ type: "system", subtype: "task_progress", task_id: "a1", tool_use_id: "tu-agent", description: "Running ls", usage: { total_tokens: 1200, tool_uses: 1, duration_ms: 40 }, last_tool_name: "Bash" });
  out({ type: "system", subtype: "task_notification", task_id: "a1", tool_use_id: "tu-agent", status: "completed", summary: "Two files: a.txt, b.txt", usage: { total_tokens: 1500, tool_uses: 1, duration_ms: 60 } });
  res("tu-agent", "Two files: a.txt, b.txt");
  const dir = require("path").join(require("os").tmpdir(), `stub-${process.pid}`, "tasks");
  fs.mkdirSync(dir, { recursive: true });
  const file = require("path").join(dir, "bg1.output");
  fs.writeFileSync(file, "building...\ndone\n");
  asst([{ type: "tool_use", id: "tu-bg", name: "Bash", input: { command: "npm run build", run_in_background: true } }]);
  out({ type: "system", subtype: "task_started", task_id: "bg1", tool_use_id: "tu-bg", description: "Build", is_backgrounded: true, task_type: "local_bash" });
  res("tu-bg", `Command running in background with ID: bg1. Output is being written to: ${file}`);
  out({ type: "system", subtype: "task_updated", task_id: "bg1", patch: { status: "completed", end_time: Date.now() } });
  out({ type: "system", subtype: "task_notification", task_id: "bg1", tool_use_id: "tu-bg", status: "completed", output_file: file, summary: "Background command \"Build\" completed (exit code 0)" });
}

/** A background `npm test` that ends `status`. */
function failTask(id, status) {
  out({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: `tu-${id}`, name: "Bash", input: { command: "npm test", run_in_background: true } }] } });
  out({ type: "system", subtype: "task_started", task_id: id, tool_use_id: `tu-${id}`, description: "Run the tests", is_backgrounded: true, task_type: "local_bash" });
  out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `tu-${id}`, content: `Command running in background with ID: ${id}.` }] } });
  out({ type: "system", subtype: "task_notification", task_id: id, tool_use_id: `tu-${id}`, status, summary: `Background command "Run the tests" ${status} (exit code ${status === "failed" ? 1 : 0})` });
}

/** Like Claude: the process outlives the turn's result while the command runs, then a turn of its own reads it. */
function backgroundTask(seconds, id = "bg2", after = "") {
  const task = { task_id: id, task_type: "local_bash", description: "Watch CI" };
  out({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: `tu-${id}`, name: "Bash", input: { command: "gh pr checks 1 --watch", run_in_background: true } }] } });
  out({ type: "system", subtype: "task_started", tool_use_id: `tu-${id}`, is_backgrounded: true, ...task });
  out({ type: "system", subtype: "background_tasks_changed", tasks: [task] });
  out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `tu-${id}`, content: `Command running in background with ID: ${id}.` }] } });
  let markRead;
  background = { id, after, over: false, read: new Promise((r) => (markRead = r)), markRead };
  background.timer = setTimeout(() => {
    backgroundEnds();
    busy = busy.then(afterBackground).then(markRead);
  }, seconds * 1000);
}

function backgroundEnds() {
  clearTimeout(background.timer);
  background.over = true;
  out({ type: "system", subtype: "task_notification", task_id: background.id, tool_use_id: `tu-${background.id}`, status: "completed", summary: 'Background command "Watch CI" completed (exit code 0)' });
  out({ type: "system", subtype: "background_tasks_changed", tasks: [] });
}

/** A message sent while the command runs: a turn at once, ending with the command still unread. */
async function steeredTurn(text) {
  out({ type: "system", subtype: "init", session_id: "stub" });
  echo(text);
  backgroundEnds();
  say(`Steered: ${text}`);
  done("steered");
  busy = busy.then(afterBackground).then(background.markRead);
}

async function afterBackground() {
  out({ type: "system", subtype: "init", session_id: "stub" });
  await sleep(300); // the model's call before its tool call
  await ask(background.after || true);
  return done("after the background command");
}

/** A /loop's one-shot prompt (CronCreate): a turn of its own when it fires, if the process is still there. */
function scheduleOnce(seconds) {
  const at = Date.now() + seconds * 1000;
  out({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "tu-cron", name: "CronCreate", input: { cron: "* * * * *", prompt: "check again", recurring: false } }] } });
  out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-cron", content: "Scheduled one-shot task c1 (every minute). Session-only (not written to disk, dies when Claude exits). It will fire once then auto-delete." }] }, tool_use_result: { id: "c1", humanSchedule: "every minute", recurring: false, durable: false, nextFireAt: at } });
  setTimeout(() => {
    busy = busy.then(async () => {
      out({ type: "command_lifecycle", command_uuid: "cl1", state: "started", wakeup_source: "schedule_wakeup" });
      out({ type: "system", subtype: "init", session_id: "stub" });
      say("Scheduled check ran.");
      done("scheduled");
      out({ type: "command_lifecycle", command_uuid: "cl1", state: "completed" });
    });
  }, seconds * 1000).unref();
}

const MCP_STATUS = [
  { name: "stub-tools", status: "connected", config: { type: "stdio", command: "stub-mcp", args: [] }, scope: "user", tools: [{ name: "echo", annotations: { readOnly: true } }] },
  { name: "claude.ai Docs", status: "connected", config: { type: "claudeai-proxy", url: "https://docs.example/mcp", id: "x" }, scope: "claudeai", tools: [{ name: "search", annotations: {} }] },
];

let buf = "";
let busy = Promise.resolve();
const suggestions = { on: false, paused: false };
/** Claude Code's stream-json session: messages on stdin, one turn each (or steered into the turn running). */
function claude() {
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        continue;
      }
      if (m.type === "control_request" && m.request && m.request.subtype === "set_prompt_suggestions_paused") {
        if (process.env.STUB_LOG) fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ control: m.request, env: { BRIDGE_TASK_ID: process.env.BRIDGE_TASK_ID } }) + "\n");
        suggestions.paused = !!m.request.paused;
        out({ type: "control_response", response: { subtype: "success", request_id: m.request_id } });
      } else if (m.type === "control_request" && m.request && m.request.subtype === "initialize") {
        suggestions.on = !!m.request.promptSuggestions;
        out({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { commands: [{ name: "stub-skill", description: "A skill the stub reports (user)", argumentHint: "" }, { name: "compact", description: "Clear conversation history but keep a summary in context", argumentHint: "" }], models: [{ value: "default", displayName: "Default" }, { value: "opus", resolvedModel: "claude-opus-stub", displayName: "Opus", description: "Stub opus", supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"], supportsFastMode: true }, { value: "sonnet", displayName: "Sonnet" }, { value: "haiku", displayName: "Haiku" }] } } });
      } else if (m.type === "control_request" && m.request && m.request.subtype === "mcp_status") {
        out({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { mcpServers: MCP_STATUS } } });
      } else if (m.type === "control_request" && m.request && m.request.subtype === "interrupt") {
        if (process.env.STUB_LOG) fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ control: m.request, env: { BRIDGE_TASK_ID: process.env.BRIDGE_TASK_ID } }) + "\n");
        out({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { still_queued: [] } } });
        if (abortWait) {
          interrupted = true;
          abortWait();
        }
      } else if (m.type === "control_request" && m.request && (m.request.subtype === "mcp_toggle" || m.request.subtype === "stop_task")) {
        if (process.env.STUB_LOG) fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ control: m.request, env: { BRIDGE_TASK_ID: process.env.BRIDGE_TASK_ID } }) + "\n");
        out({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {} } });
      } else if (m.type === "control_response" && waitingAnswer) {
        const r = waitingAnswer;
        waitingAnswer = null;
        r(m.response.response);
      } else if (m.type === "user") {
        const content = typeof m.message.content === "string" ? m.message.content : JSON.stringify(m.message.content);
        if (process.env.STUB_LOG) fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ prompt: content, pid: process.pid, env: { BRIDGE_ROLE: process.env.BRIDGE_ROLE, BRIDGE_TASK_ID: process.env.BRIDGE_TASK_ID } }) + "\n");
        if (steerBox) steerBox.push(content);
        else if (background && !background.over) busy = busy.then(() => steeredTurn(content));
        else busy = busy.then(() => turn(content));
      }
    }
  });
  process.stdin.on("end", () => {
    inputClosed = true;
    Promise.resolve(background && background.read)
      .then(() => busy)
      .then(() => process.exit(0));
  });
}

const rpcLog = (o) => process.env.STUB_LOG && fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ ...o, pid: process.pid, env: { BRIDGE_ROLE: process.env.BRIDGE_ROLE, BRIDGE_TASK_ID: process.env.BRIDGE_TASK_ID } }) + "\n");
const rpcReply = (id, result) => out({ jsonrpc: "2.0", id, result });
const turnDirectives = (said) => {
  const text = message(said);
  return /^\[harness\] (Relay is on, so|Your last turn was stuck)/.test(text) ? { report: "ready-for-review" } : directives(briefText(text) + "\n" + text);
};

/** A request of the agent's own to the client (an approval, a question); resolves with the answer. */
let asked = 0;
const replies = new Map();
function askClient(method, params, id = asked++) {
  out({ jsonrpc: "2.0", id, method, params });
  return new Promise((r) => replies.set(id, r));
}

/** JSON-RPC requests on stdin, each logged before `handle` gets it; answers to askClient resolve it. */
function rpcServer(handle) {
  let line = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => {
    line += c;
    let i;
    while ((i = line.indexOf("\n")) >= 0) {
      let m;
      try {
        m = JSON.parse(line.slice(0, i));
      } catch {}
      line = line.slice(i + 1);
      if (m && !m.method && replies.has(m.id)) {
        replies.get(m.id)(m.result || m.error);
        replies.delete(m.id);
        continue;
      }
      if (!m || !m.method || m.id == null) continue;
      if (m.method !== "initialize") rpcLog({ rpc: m.method, params: { ...m.params, prompt: undefined, input: undefined } });
      handle(m, m.params || {});
    }
  });
  // A process dying on its own (stub:exit) finishes saying why first.
  process.stdin.on("end", () => dying || process.exit(0));
}
let dying = false;

/** `codex app-server`: a thread per process unless resumed. */
function codex() {
  let thread = "";
  let turns = 0;
  let steers = null; // turn/steer input for the turn in flight
  let abort = null;
  let stopped = false;
  let terminal = false;
  let term = null; // the background terminal's end, which terminate brings forward
  let late = false; // stub:steerlate: the turn ends before the steer is answered, which is refused
  const note = (method, params) => out({ jsonrpc: "2.0", method, params: { threadId: thread, turnId: `tu${turns}`, ...params } });
  async function turn(text, id, params = {}) {
    rpcLog({ prompt: text });
    const d = turnDirectives(text);
    const planning = (params.collaborationMode || {}).mode === "plan";
    late = !!d.steerlate;
    note("item/started", { item: { type: "agentMessage", id: "m1", text: "" } });
    note("item/agentMessage/delta", { itemId: "m1", delta: "Codex stub " });
    // stub:bgterm=<seconds>: a command left running in a background terminal, its end reported after the turn.
    if (d.bgterm && !terminal) {
      terminal = true;
      const cmd = { type: "commandExecution", id: "ex1", command: "sleep 4", processId: "p1", status: "inProgress" };
      note("item/started", { item: cmd });
      note("item/commandExecution/outputDelta", { itemId: "ex1", delta: "bg-started\n" });
      const end = (exitCode) => {
        clearTimeout(term.timer);
        term = null;
        note("item/completed", { item: { ...cmd, status: exitCode ? "failed" : "completed", exitCode, aggregatedOutput: "bg-finished" } });
      };
      term = { end, timer: setTimeout(() => end(0), Number([].concat(d.bgterm)[0]) * 1000) };
      setTimeout(() => note("item/commandExecution/outputDelta", { itemId: "ex1", delta: "bg-later\n" }), 500);
    }
    if (d.wait) await hold(d, (r) => (abort = r));
    abort = null;
    posts(d);
    const steered = steers || [];
    steers = null;
    if (stopped) {
      stopped = false;
      return note("turn/completed", { turn: { id, status: "interrupted" } });
    }
    steered.forEach((t, i) => note("item/completed", { item: { type: "agentMessage", id: `s${i}`, text: `Steered: ${t}` } }));
    // A plan's build (Codex's own words for it) asks nothing the plan turn asked.
    for (const kind of text === "Implement the plan." ? [] : [].concat(d.codexask || [])) {
      if (kind === "command") {
        const item = { type: "commandExecution", id: `ex-${turns}`, command: "/bin/zsh -lc 'git push origin feat'", status: "inProgress" };
        note("item/started", { item });
        const r = await askClient("item/commandExecution/requestApproval", { threadId: thread, turnId: id, itemId: item.id, command: item.command, reason: "Pushing needs the network." });
        rpcLog({ answered: r });
        note("item/completed", { item: { ...item, status: r.decision === "accept" ? "completed" : "declined", exitCode: r.decision === "accept" ? 0 : null, aggregatedOutput: "" } });
      }
      if (kind === "edit") {
        const item = { type: "fileChange", id: `fc-${turns}`, changes: [{ path: `${process.cwd()}/notes.md`, kind: { type: "add" }, diff: "hi\n" }], status: "inProgress" };
        note("item/started", { item });
        const r = await askClient("item/fileChange/requestApproval", { threadId: thread, turnId: id, itemId: item.id, reason: null });
        rpcLog({ answered: r });
        note("item/completed", { item: { ...item, status: r.decision === "accept" ? "completed" : "declined" } });
      }
      if (kind === "input") {
        const r = await askClient("item/tool/requestUserInput", { threadId: thread, turnId: id, itemId: `ui-${turns}`, isBlocking: true, questions: [{ id: "store", header: "Store", question: "Which store?", options: [{ label: "SQLite (Recommended)", description: "One file." }, { label: "Postgres", description: "A server." }] }] });
        rpcLog({ answered: r });
      }
    }
    if (planning) {
      note("item/started", { item: { type: "plan", id: `pl-${turns}`, text: "" } });
      note("item/completed", { item: { type: "plan", id: `pl-${turns}`, text: "# Add the store\n\n1. Add the store." } });
    } else if (d.report && process.env.BRIDGE_REPORT) writeReport([].concat(d.report)[0], d);
    note("item/agentMessage/delta", { itemId: "m1", delta: "turn done." });
    note("item/completed", { item: { type: "agentMessage", id: "m1", text: d.codexsay ? String([].concat(d.codexsay).pop()) : "Codex stub turn done." } });
    note("thread/tokenUsage/updated", { tokenUsage: { total: { totalTokens: 15 }, last: { totalTokens: 15, inputTokens: 10, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 0 }, modelContextWindow: 258400 } });
    note("turn/completed", { turn: { id, status: "completed" } });
  }
  rpcServer((m, p) => {
    if (m.method === "initialize") return rpcReply(m.id, { userAgent: "stub" });
    if (m.method === "thread/start") thread = `th-${process.pid}`;
    if (m.method === "thread/resume") thread = p.threadId;
    // A fork through a turn: a thread of its own, named for where it was cut.
    if (m.method === "thread/fork") thread = `${p.threadId}~${p.lastTurnId}`;
    if (m.method === "turn/steer") {
      const refuse = () => out({ jsonrpc: "2.0", id: m.id, error: { code: -32600, message: "no active turn" } });
      if (!steers) return refuse();
      if (late) {
        late = false;
        steers = null;
        if (abort) abort();
        return setTimeout(refuse, 100);
      }
      steers.push((p.input || []).map((b) => b.text).join(""));
      return rpcReply(m.id, { turnId: p.expectedTurnId });
    }
    if (m.method === "thread/backgroundTerminals/terminate") {
      rpcReply(m.id, { terminated: !!term && p.processId === "p1" });
      if (term && p.processId === "p1") term.end(143);
      return;
    }
    if (m.method === "turn/interrupt") {
      rpcReply(m.id, {});
      if (abort) {
        stopped = true;
        abort();
      }
      return;
    }
    // Its compaction is a turn of its own, as the real one's: started, a contextCompaction item, completed.
    if (m.method === "thread/compact/start") {
      rpcLog({ compact: p.threadId });
      rpcReply(m.id, {});
      const id = `tu${++turns}`;
      note("turn/started", { turn: { id, status: "inProgress" } });
      note("item/started", { item: { type: "contextCompaction", id: `cc${turns}` } });
      note("item/completed", { item: { type: "contextCompaction", id: `cc${turns}` } });
      return note("turn/completed", { turn: { id, status: "completed" } });
    }
    if (m.method !== "turn/start") return rpcReply(m.id, { thread: { id: thread } });
    const id = `tu${++turns}`;
    steers = [];
    rpcReply(m.id, { turn: { id, status: "inProgress" } });
    turn((p.input || []).map((b) => b.text).join(""), id, p);
  });
}

/** `devin acp`: a session per process unless loaded. */
function devin() {
  let session = "";
  const update = (u) => out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: session, update: u } });
  const words = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  const usage = (input, output) => update({ sessionUpdate: "usage_update", used: input + output, size: 262144, _meta: { "cognition.ai/inputTokens": input, "cognition.ai/outputTokens": output, "cognition.ai/cachedReadTokens": 1000 } });
  const modes = { currentModeId: "accept-edits", availableModes: [] };
  const exec = (toolCallId, command) => update({ sessionUpdate: "tool_call", toolCallId, title: `Ran ${command}`, kind: "execute", rawInput: { command }, _meta: { "cognition.ai/inferenceToolName": "exec" } });
  // A prompt sent mid-turn, as Devin takes one: read at the turn's next step, answered with its end.
  let steers = null;
  async function prompt(id, text) {
    steers = [];
    rpcLog({ prompt: text });
    // `/compact` answers at once and compacts after, as the real one does.
    if (text === "/compact") {
      rpcReply(id, { stopReason: "end_turn" });
      out({ jsonrpc: "2.0", method: "_cognition.ai/compaction", params: { status: "started", sessionId: session } });
      await sleep(200);
      out({ jsonrpc: "2.0", method: "_cognition.ai/compaction", params: { status: "completed", summary: "<summary>stub</summary>", sessionId: session } });
      return words("Context compacted");
    }
    const d = turnDirectives(text);
    // Its plan mode: it asks to leave it with its plan, and builds only once allowed.
    if (modes.currentModeId === "plan") {
      update({ sessionUpdate: "tool_call", toolCallId: "xp1", title: "Exit plan mode", kind: "switch_mode", rawInput: { plan: "1. Add the store." }, _meta: { "cognition.ai/inferenceToolName": "exit_plan_mode", "cognition.ai/isExitPlan": true } });
      const r = await askClient("session/request_permission", { sessionId: session, toolCall: { toolCallId: "xp1" }, options: [{ optionId: "plan_accept_edits", name: "Yes, implement plan and accept edits", kind: "allow_once" }, { optionId: "plan_bypass", name: "Yes, implement plan and bypass permissions", kind: "allow_once" }, { optionId: "reject_once", name: "No, plan needs changes", kind: "reject_once" }] }, `perm-${Date.now()}`);
      rpcLog({ answered: r });
      const picked = ((r || {}).outcome || {}).optionId || "";
      if (!picked.startsWith("plan_")) {
        update({ sessionUpdate: "tool_call_update", toolCallId: "xp1", status: "failed", content: [{ type: "content", content: { type: "text", text: "Tool execution was rejected: User rejected this tool call" } }], _meta: { "cognition.ai/inferenceToolName": "exit_plan_mode", "cognition.ai/rejected": true } });
        words("Plan ready.");
        steers = null;
        return rpcReply(id, { stopReason: "end_turn" });
      }
      modes.currentModeId = picked === "plan_bypass" ? "bypass" : "accept-edits";
      update({ sessionUpdate: "tool_call_update", toolCallId: "xp1", status: "completed", _meta: { "cognition.ai/inferenceToolName": "exit_plan_mode" } });
    }
    // A Slack post (an MCP call), asked about; told to send an edited one again, it sends exactly that.
    const resend = /Send it again with exactly this text[^\n]*\n\n([\s\S]*)$/.exec(text);
    if (d.devinask === "slack" || resend) {
      const message = resend ? resend[1] : "Shipped the export fix";
      update({ sessionUpdate: "tool_call", toolCallId: "ts1", title: "slack_send_message", kind: "other", rawInput: { server_name: "slack", tool_name: "slack_send_message", arguments: { channel_id: "C123", message } }, _meta: { "cognition.ai/inferenceToolName": "mcp_call_tool" } });
      const r = await askClient("session/request_permission", { sessionId: session, toolCall: { toolCallId: "ts1" }, options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }, { optionId: "reject_once", name: "Reject", kind: "reject_once" }] }, `perm-${Date.now()}`);
      const ok = ((r || {}).outcome || {}).optionId === "allow_once";
      rpcLog({ answered: r, ...(ok ? { sent: message } : {}) });
      update({ sessionUpdate: "tool_call_update", toolCallId: "ts1", status: ok ? "completed" : "failed", content: [] });
    } else if (d.devinask) {
      exec("t9", "git push origin feat");
      const r = await askClient("session/request_permission", { sessionId: session, toolCall: { toolCallId: "t9", _meta: { "cognition.ai/editableCommand": "git push origin feat" } }, options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }, { optionId: "allow_session", name: "Yes, allow for this session", kind: "allow_always" }, { optionId: "reject_once", name: "Reject", kind: "reject_once" }] }, `perm-${Date.now()}`);
      rpcLog({ answered: r });
      update({ sessionUpdate: "tool_call_update", toolCallId: "t9", status: ((r || {}).outcome || {}).optionId === "allow_once" ? "completed" : "failed", content: [] });
    }
    update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Looking." } });
    usage(1200, 20);
    update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Ran ls", kind: "execute", rawInput: { command: "ls" }, _meta: { "cognition.ai/inferenceToolName": "exec" } });
    update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "content", content: { type: "text", text: "a.txt" } }] });
    words("Devin stub ");
    // Its ACUs spent: the prompt fails in Devin's words.
    if (d.devinlimit) {
      steers = null;
      return out({ jsonrpc: "2.0", id, error: { code: -32000, message: "You've hit your usage limit: this month's ACUs are spent" } });
    }
    // Dies mid-turn, saying why on stderr as Devin logs it (an INFO line the
    // server leaves out, then the error), the error only after stdout has
    // closed: the order a loaded machine can deliver them in.
    if (d.exit) {
      dying = true;
      process.stderr.write("2026-12-24T23:36:00Z INFO agent: turn started\n");
      process.stdout.end(() => setTimeout(() => {
        process.stderr.write("2026-12-24T23:36:01Z ERROR agent: Permission denied: not on your team's IP allowlist\n");
        process.exit(1);
      }, 300));
      return;
    }
    if (d.wait) await hold(d);
    posts(d);
    if (d.report && process.env.BRIDGE_REPORT) writeReport([].concat(d.report)[0], d);
    for (const st of steers) words(`Steered: ${st.text} `);
    words("turn done.");
    usage(1500, 30);
    out({ jsonrpc: "2.0", method: "_cognition.ai/turn_stats", params: { sessionId: session, responseDimensions: [{ uid: "acu", kind: { type: "cumulativeMetric", value: 0.5 } }] } });
    const read = steers;
    steers = null;
    rpcReply(id, { stopReason: "end_turn" });
    for (const st of read) rpcReply(st.id, { stopReason: "end_turn" });
  }
  const refuse = (id, code, message, data) => out({ jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } });
  rpcServer((m, p) => {
    const off = down();
    if (m.method === "initialize") rpcReply(m.id, { protocolVersion: 1 });
    else if (off === "gone" && m.method === "session/load") refuse(m.id, -32016, "Session not found", { "cognition.ai/errorKind": "session_not_found", "cognition.ai/retryable": false });
    else if (off !== null && off !== "prompt" && off !== "gone" && (m.method === "session/new" || m.method === "session/load")) refuse(m.id, -32000, `Authentication failed: that API key was rejected by the Windsurf API server: ${ALLOWLIST}`);
    else if (off === "prompt" && m.method === "session/prompt") {
      rpcLog({ prompt: (p.prompt || []).map((b) => b.text).join("") });
      refuse(m.id, -32022, ALLOWLIST);
    } else if (m.method === "session/new") {
      session = `dv-${process.pid}`;
      // Its slash commands, as the real one advertises them when a session opens.
      const cat = (category, name, description, hint) => ({ name, description, ...(hint ? { input: { hint } } : {}), _meta: { "cognition.ai/category": category } });
      update({ sessionUpdate: "available_commands_update", availableCommands: [cat("Account", "login", "Authenticate with an API key", "[api-key]"), cat("Session", "plan", "Switch to Plan mode", "[prompt]"), cat("Session", "compact", "Force conversation compaction"), cat("Session", "context", "Show context window usage"), cat("Session", "goal", "Set a goal the agent keeps working on", "[<objective>|resume|clear]"), cat("Skills", "stub-devin-skill", "A skill Devin loads"), cat("Skills", "playbooks:ship", "A plugin's skill")] });
      rpcReply(m.id, { sessionId: session, modes, configOptions: [] });
    } else if (m.method === "session/load") {
      session = p.sessionId;
      words("replayed from the last turn");
      rpcReply(m.id, { modes, configOptions: [] });
    } else if (m.method === "session/prompt" && steers) {
      const text = (p.prompt || []).map((b) => b.text).join("");
      rpcLog({ steer: text });
      steers.push({ id: m.id, text });
    } else if (m.method === "session/prompt") prompt(m.id, (p.prompt || []).map((b) => b.text).join(""));
    else {
      if (m.method === "session/set_mode") modes.currentModeId = p.modeId;
      rpcReply(m.id, {});
    }
  });
}

/** stub:cursoredits: Cursor's edit calls, as `cursor-agent` streams them. */
function cursorEdits() {
  const file = `${process.cwd()}/tests/test_invoice_export.py`;
  const body = Array.from({ length: 60 }, (_, i) => `def test_case_${i}():\n    assert export_row(${i}).total == ${i * 3}\n`).join("\n");
  // A hunk at `at` in the old file: ` ` context, `-` removed, `+` added.
  const diffOf = (at, lines) => {
    const old = lines.filter((l) => !l.startsWith("+")).length;
    const neu = lines.filter((l) => !l.startsWith("-")).length;
    return [`--- a/tests/test_invoice_export.py`, `+++ b/tests/test_invoice_export.py`, `@@ -${at},${old} +${at},${neu} @@`, ...lines].join("\n");
  };
  const count = (lines, c) => lines.filter((l) => l.startsWith(c)).length;
  const edit = (stream, at, lines) => ({ stream, success: { path: file, linesAdded: count(lines, "+"), linesRemoved: count(lines, "-"), diffString: diffOf(at, lines), beforeFullFileContent: body, afterFullFileContent: `${body}\n${stream}\n`, message: `Wrote ${lines.length} lines to ${file}` } });
  const bucket = [
    "@dataclass",
    "class FakeBucket:",
    '    """Content-addressed: one object per digest, however often it is uploaded."""',
    "    objects: dict[str, bytes] = field(default_factory=dict)",
    "    uploads: int = 0",
    "    def put(self, data: bytes) -> str:",
    "        self.uploads += 1; key = hashlib.sha256(data).hexdigest(); self.objects.setdefault(key, data); return key",
  ];
  const digests = ["class DigestStore:", "    def __init__(self):", "        self.seen = {}", "", "    def remember(self, name, digest):", "        self.seen[name] = digest", "", "    def known(self, digest):", "        return digest in self.seen.values()"];
  const cases = Array.from({ length: 120 }, (_, i) => `    ("invoice_${String(i).padStart(3, "0")}.csv", ${i * 7}, "EUR" if ${i} % 2 else "USD"),`);
  const long = ["CASES = [", ...cases, "]", "", "@pytest.mark.parametrize(\"name,size,currency\", CASES)", "def test_bundle_rows(name, size, currency):", "    assert ExportBundle(name, size, currency).rows() == size"];
  return [
    edit(["import hashlib", "from dataclasses import dataclass, field", "", "import pytest", "", "from billing.export import ExportBundle, write_bundle"].join("\n"), 1, ["+import hashlib", "+from dataclasses import dataclass, field", "+", " import pytest", " ", "-from billing.export import write_bundle", "+from billing.export import ExportBundle, write_bundle"]),
    edit(bucket.join("\n"), 8, [" ", " ", ...bucket.map((l) => `+${l}`), "+", "+", " def test_export_writes_bundle(tmp_path):", "     bundle = write_bundle(tmp_path, rows=[])", "     assert bundle.exists()", "     assert bundle.manifest()[\"rows\"] == 0", " ", " ", " def test_export_names_bundle_by_date(tmp_path):", "     bundle = write_bundle(tmp_path, rows=[], day=\"2026-01-31\")", "     assert bundle.name == \"invoices-2026-01-31.zip\""]),
    edit(digests.join("\n"), 18, [" ", ...digests.map((l) => `+${l}`), "+", " "]),
    edit("", 30, [" ", "-def test_old_upload_counts():", "-    bucket = FakeBucket()", "-    assert bucket.uploads == 0", "-", " "]),
    edit(long.join("\n"), 40, [" ", ...long.map((l) => `+${l}`), " "]),
    edit("    assert bucket.uploads == 1", 52, ["     write_bundle(bucket, rows)", "-    assert bucket.uploads == 2", "+    assert bucket.uploads == 1"]),
    { stream: "def test_mismatch():\n    pass", rejected: { path: file, reason: "The user rejected this edit" } },
    { stream: "    assert digest == other", error: { path: file, error: "The string to replace was not found in the file" } },
    { stream: "import pytest", success: { path: file, linesAdded: 0, linesRemoved: 0, afterFullFileContent: body, message: "No changes" } },
    { stream: "def test_identical_output(tmp_path):\n    first = write_bundle(tmp_path, rows=ROWS)" },
  ];
}

/** `cursor-agent -p --output-format stream-json …`: the prompt on stdin, one turn. */
function cursor() {
  let prompt = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => (prompt += c));
  process.stdin.on("end", async () => {
    rpcLog({ prompt });
    if (down() !== null) {
      process.stderr.write("Error: [unavailable] connect ECONNREFUSED 127.0.0.1:9\n");
      process.exit(1);
    }
    const d = turnDirectives(prompt);
    const id = process.argv.includes("--model") ? process.argv[process.argv.indexOf("--model") + 1] : "auto";
    // Its init names the model as its list does, less the "1M" (as the real one's can).
    const line = MODELS.cursor.split("\n").find((l) => l.startsWith(`${id} - `));
    const listed = line ? line.slice(id.length + 3).replace(/ \(default\)$/, "") : id;
    // A session per process unless resumed, as the real one keeps its id on --resume.
    const session_id = process.argv.includes("--resume") ? process.argv[process.argv.indexOf("--resume") + 1] : `cu-${process.pid}`;
    out({ type: "system", subtype: "init", session_id, model: listed.replace(/ 1M\b/, "") });
    if (d.cursorask) {
      const said = message(prompt);
      if (/^I approved your plan/m.test(said)) writeReport("ready-for-review", {});
      else if (/^(Answers to your questions|Change the plan before I approve it)/m.test(said)) cursorPlan(/^Answers/m.test(said) ? 2 : 3);
      else {
        const kind = [].concat(d.cursorask)[0];
        if (kind !== "plan" && kind !== "build") cursorQuestions(kind === "plain");
        cursorPlan(1);
        if (kind === "build") cursorWork();
      }
    }
    if (d.wait) await hold(d);
    if (d.cursoredits) {
      const said = (text, n) => out({ type: "assistant", model_call_id: `mc-say-${n}`, message: { role: "assistant", content: [{ type: "text", text }] } });
      said("Now the export tests: a content-addressed fake bucket and a digest store, then dedupe, fallback and identical output.", 0);
      cursorEdits().forEach((e, i) => {
        if (i === 6) said("Now the edits that don't go through.", 1);
        const call = { args: { path: `${process.cwd()}/tests/test_invoice_export.py`, streamContent: e.stream } };
        out({ type: "tool_call", subtype: "started", call_id: `edit-${i}`, model_call_id: `mc-${i}`, tool_call: { editToolCall: call } });
        const result = e.success ? { success: e.success } : e.rejected ? { rejected: e.rejected } : e.error ? { error: e.error } : null;
        if (result) out({ type: "tool_call", subtype: "completed", call_id: `edit-${i}`, model_call_id: `mc-${i}`, tool_call: { editToolCall: { ...call, result } } });
      });
    }
    if (d.report && process.env.BRIDGE_REPORT) writeReport([].concat(d.report)[0], d);
    // stub:calls=<n>: n model calls, each but the last running a command; with
    // CURSOR_EMIT_MODEL_CALL_USAGE each ends with its usage (input without the
    // cached part), its prompt 10k bigger than the last; without, only the sum.
    const n = Math.max(1, Number([].concat(d.calls || 1)[0]) || 1);
    const sum = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    for (let i = 1; i <= n; i++) {
      const call = `mc${i}`;
      if (i < n) {
        const tool = { shellToolCall: { args: { command: `ls ${i}` } } };
        out({ type: "tool_call", subtype: "started", call_id: `tc${i}`, tool_call: tool, model_call_id: call, session_id });
        out({ type: "tool_call", subtype: "completed", call_id: `tc${i}`, tool_call: { shellToolCall: { ...tool.shellToolCall, result: { success: { stdout: "a.txt" } } } }, model_call_id: call, session_id });
      } else out({ type: "assistant", model_call_id: call, message: { role: "assistant", content: [{ type: "text", text: "Cursor stub turn done." }] }, session_id });
      const u = { inputTokens: 10, outputTokens: 5, cacheReadTokens: n > 1 ? 30000 + 10000 * (i - 1) : 0, cacheWriteTokens: 0 };
      for (const k of Object.keys(sum)) sum[k] += u[k];
      if (process.env.CURSOR_EMIT_MODEL_CALL_USAGE === "1") out({ type: "usage", subtype: "model_call", model_call_id: call, usage: u, session_id });
    }
    out({ type: "result", subtype: "success", is_error: false, result: "Cursor stub turn done.", duration_ms: 5, usage: sum });
  });
}

/** Cursor's askQuestion, as it streams headless: two questions, skipped at once. */
function cursorQuestions(plain) {
  const rec = plain ? "" : " (Recommended)";
  const args = {
    title: "Export cache choices",
    questions: [
      { id: "storage", prompt: "Where should each exported file's checksum live?", promptMarkdown: "Where should each exported file's **checksum** live?", options: [{ id: "table", label: `A new table, filled as exports run${rec}` }, { id: "bucket", label: "The storage bucket's own object checksum" }], allowMultiple: false },
      { id: "backfill", prompt: "How should files that already exist get theirs?", options: plain ? [{ id: "job", label: "A one-off backfill job" }, { id: "lazy", label: "On their next export" }, { id: "upload", label: "On their next upload" }] : [{ id: "job", label: `A one-off backfill job${rec}` }, { id: "lazy", label: "On their next export" }], allowMultiple: plain },
    ],
    runAsync: false,
  };
  const call = { type: "tool_call", call_id: "tu-cursor-ask" };
  out({ ...call, subtype: "started", tool_call: { askQuestionToolCall: { args } } });
  out({ ...call, subtype: "completed", tool_call: { askQuestionToolCall: { args, result: { rejected: { reason: "Questions skipped by the user, continue with the information you already have" } } } } });
  out({ type: "assistant", model_call_id: "mc0", message: { role: "assistant", content: [{ type: "text", text: "You skipped the questions, so I'll draft the plan with the recommended options." }] } });
}

/** Cursor's createPlan: a plan well past the 4,000 characters a step's raw input keeps. */
function cursorPlan(version) {
  const section = (n) => `## Step ${n}\n\nRead each file's key, look its checksum up, and download it only when no earlier task in the export has. Keep a note of the key it was linked under, so every task still finds its copy where it expects it.\n\n\`\`\`ts\nconst seen = new Map<string, string>(); // checksum -> stored path\n\`\`\`\n`;
  const plan = `# Download each file once per export (v${version})\n\nToday every task's spec links its own copy of a shared file, so a ten-task export downloads it ten times.\n\n${Array.from({ length: 30 }, (_, i) => section(i + 1)).join("\n")}\nEND-OF-PLAN`;
  const args = { name: `Download each file once per export (v${version})`, overview: "Dedupe downloads by checksum.", plan, todos: [] };
  const call = { type: "tool_call", call_id: `tu-cursor-plan-${version}` };
  out({ ...call, subtype: "started", tool_call: { createPlanToolCall: { args } } });
  out({ ...call, subtype: "completed", tool_call: { createPlanToolCall: { args, result: { success: {}, planUri: "" } } } });
}

/** Work after a plan in the same turn: a command, as Cursor's shell calls stream. */
function cursorWork() {
  const call = { type: "tool_call", call_id: "tu-cursor-work" };
  const args = { command: "npm test -- export" };
  out({ ...call, subtype: "started", tool_call: { shellToolCall: { args } } });
  out({ ...call, subtype: "completed", tool_call: { shellToolCall: { args, result: { success: { stdout: "12 passing", exitCode: 0 } } } } });
  out({ type: "assistant", model_call_id: "mc-work", message: { role: "assistant", content: [{ type: "text", text: "Started on step 1: the export tests pass." }] } });
}

/** Print mode: a single answer in the requested agent’s format. */
function oneShot() {
  let prompt = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => (prompt += c));
  process.stdin.on("end", async () => {
    const devin = argv.includes("--prompt-file");
    if (devin) prompt = fs.readFileSync(argv[argv.indexOf("--prompt-file") + 1], "utf8");
    const rules = devin ? argv[argv.indexOf("--config") + 1] : process.env.CURSOR_CONFIG_DIR && require("path").join(process.env.CURSOR_CONFIG_DIR, "hooks.json");
    rpcLog({ oneshot: prompt, argv, cwd: process.cwd(), rules: rules && JSON.parse(fs.readFileSync(rules, "utf8")) });
    await sleep(Number(process.env.STUB_ONESHOT_MS) || 0);
    const result = process.env.STUB_SUGGEST || "push it and open the PR";
    if (devin) return process.stdout.write(result);
    if (argv[0] === "exec") {
      out({ type: "item.completed", item: { type: "agent_message", text: result } });
      return out({ type: "turn.completed", usage: { input_tokens: 2, output_tokens: 9 } });
    }
    out({ type: "result", subtype: "success", is_error: false, result, total_cost_usd: 0.0002, usage: { input_tokens: 2, output_tokens: 9, cache_creation_input_tokens: 800 } });
  });
}

/** Each agent's model list, small. */
const MODELS = {
  devin: {
    families: [
      { slug: "swe-2.1", family_uid: "swe-2-1", family_label: "SWE-2.1", variants: [{ model_uid: "swe-2-1", label: "SWE-2.1" }, { model_uid: "swe-2-1-max", label: "SWE-2.1 Max" }] },
      { slug: "glm-5.2", family_uid: "glm-5.2", family_label: "GLM-5.2", variants: [{ model_uid: "glm-5-2", label: "GLM-5.2 High", max_context_tokens: 200000 }, { model_uid: "glm-5-2-1m", label: "GLM-5.2 High 1M", max_context_tokens: 1000000 }] },
    ],
  },
  codex: { models: ["gpt-5", "gpt-6-luna"].map((slug) => ({ slug, display_name: slug, supported_reasoning_levels: ["low", "medium", "high", "max", "ultra"].map((effort) => ({ effort })), service_tiers: [{ id: "priority", name: "Fast" }], context_window: 272000, max_context_window: 872000 })) },
  cursor: "auto - Auto\nclaude-opus-5-5-medium - Claude Opus 5.5 1M (default)\nclaude-opus-5-5-max - Claude Opus 5.5 1M Max\n",
};

if (process.env.STUB_SUGGEST) {
  MODELS.cursor += "gpt-5.4-nano-medium - GPT-5.4 Nano\ngpt-5.4-nano-none - GPT-5.4 Nano None\n";
  MODELS.devin.families.push({ slug: "swe-2-flash", variants: [{ model_uid: "swe-2-flash-medium", label: "SWE-2 Flash Medium", cost_tier: "Low cost" }] });
}

const argv = process.argv.slice(2);
if (argv[0] === "models" && argv[1] === "list") {
  if (down() !== null) {
    process.stderr.write(`Error: ${ALLOWLIST}\n`);
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(MODELS.devin));
} else if (argv[0] === "debug" && argv[1] === "models") process.stdout.write(JSON.stringify(MODELS.codex));
else if (argv.includes("--list-models")) process.stdout.write(down() !== null ? "" : MODELS.cursor);
else if (argv[0] === "app-server") codex();
else if (argv[0] === "acp") devin();
else if (argv[0] === "exec" || argv.includes("--prompt-file")) oneShot();
else if (argv[argv.indexOf("--output-format") + 1] === "json" && !argv.includes("--input-format")) oneShot();
else if (argv.includes("--workspace")) cursor();
else claude();
