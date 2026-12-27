/**
 * Prompt suggestions: the faded next prompt in the chat composer, Tab to take.
 *
 * Claude Code makes its own: the session's initialize asks for them
 * (`promptSuggestions`), and after a turn the CLI sends a `prompt_suggestion`
 * from a short request on the session's model and its warm cache (jobs.wire
 * keeps it on the reply). It costs plan usage, so a Claude turn whose chat
 * isn't on screen with an empty composer is paused (`set_prompt_suggestions_paused`).
 *
 * Codex (its thread/prediction/request answers "not implemented yet"), Cursor
 * and Devin have none, so once their turn ends, for a chat on screen with an
 * empty composer, Bridge asks a small model once per reply (harness
 * `suggestAgent`/`suggestModel`, Haiku by default) from the reply's end and
 * your own recent prompts, with secrets taken out.
 *
 * The app says which chats are on screen with an empty composer (`focus`);
 * a suggestion goes out as the `suggestion` event and stays on its reply.
 */

const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const env = require("./env");
const store = require("./store");
const bus = require("./bus");
const agents = require("./agents");
const { clip } = require("./text");

const MAX = 600;
const TIMEOUT = 30000;
let focus = new Set();
const tried = new Set(); // replies asked for already: one ask per finished turn
const asking = new Set(); // chats with an ask in flight

const settings = (config = store.readConfig()) => config.harness || {};
const on = (config) => settings(config).suggest !== false;
const shown = (runId) => focus.has(runId);

/** The app's chats on screen with an empty composer. Claude turns running in them resume suggesting; the others pause. */
function setFocus(ids) {
  const next = new Set((Array.isArray(ids) ? ids : []).map(String).filter((id) => store.safeId(id)).slice(0, 20));
  const changed = [...new Set([...focus, ...next])].filter((id) => focus.has(id) !== next.has(id));
  focus = next;
  const jobs = require("./jobs");
  for (const id of changed) jobs.pauseSuggestions(id);
  for (const id of next) if (changed.includes(id)) ask(id);
  return { focus: [...focus] };
}

// No app connected, no composer on screen: an app that quit or crashed leaves none behind (it says again on reconnecting).
bus.onIdle(() => setFocus([]));

/** A token, key or password-looking value, replaced before anything goes to a model. */
const SECRETS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[secret]"],
  [/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{16,}/gi, "$1 [secret]"],
  [/\b(\w*(?:key|token|secret|password|passwd|pwd|credential))(\s*[:=]\s*)["']?[^\s"']{6,}["']?/gi, "$1$2[secret]"],
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, "[secret]"],
  [/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}/g, "[secret]"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, "[secret]"],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[secret]"],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, "[secret]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "[secret]"],
  // Anything long and random-looking (a key with no telltale prefix); paths and words have separators.
  [/(?<![\w/.-])(?=[A-Za-z0-9+_-]*\d)(?=[A-Za-z0-9+_-]*[A-Za-z])[A-Za-z0-9+_-]{40,}={0,2}(?![\w/.-])/g, "[secret]"],
];
const scrub = (text) => SECRETS.reduce((s, [re, to]) => s.replace(re, to), String(text || ""));

/** Your own recent prompts, newest first: this chat's, then other chats'. Short ones only (a brief or a paste says little about style). */
function recentPrompts(run, n = 8) {
  const mine = (r) => (r.messages || []).filter((m) => m.role === "user" && !m.schedule && !m.imported && typeof m.text === "string" && m.text.trim() && !m.text.startsWith("/") && m.text.length <= 1500);
  const out = [];
  const add = (t) => {
    const one = clip(scrub(t.replace(/\s+/g, " ").trim()), 300, "…");
    if (!out.includes(one)) out.push(one);
  };
  for (const m of mine(run).reverse()) if (out.length < n) add(m.text);
  for (const s of store.listRunSummaries().slice(0, 12)) {
    if (out.length >= n) break;
    if (s.runId === run.runId) continue;
    const other = store.loadRun(s.runId);
    if (!other) continue;
    for (const m of mine(other).reverse().slice(0, 3)) if (out.length < n) add(m.text);
  }
  return out;
}

const SYSTEM = "You predict the next message a developer sends to their coding agent.";
/** What the small model is told: the reply's end and your prompts, each cut short. */
function promptFor(run, reply) {
  const prompts = recentPrompts(run);
  return [
    `Write the user's most likely next message to their coding agent, in their own words and style. Answer with only that message (at most 200 characters), or NONE if the next step isn't clear.`,
    prompts.length ? `The user's recent messages (their style and the follow-ups they repeat):\n${prompts.map((p) => `- ${p}`).join("\n")}` : "",
    // Scrubbed whole, then cut: a cut first could leave a value without the name that marks it.
    `The agent's latest reply (its end):\n${scrub(reply.text).slice(-2000)}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** One answer from `agent`'s CLI in print mode, no tools or session kept, in an empty folder (no repo rules). */
function oneShot(agent, model, prompt) {
  const dir = path.join(os.tmpdir(), "bridge-suggest");
  fs.mkdirSync(dir, { recursive: true });
  const bin = agents.AGENTS[agent].bin();
  let args;
  let stdin = prompt;
  if (agent === "claude") args = ["-p", "--model", model || "haiku", "--output-format", "json", "--no-session-persistence", "--strict-mcp-config", "--tools", "", "--setting-sources", "", "--disable-slash-commands", "--system-prompt", SYSTEM];
  else if (agent === "cursor") args = ["-p", "--output-format", "json", "--mode", "ask", "--trust", "--workspace", dir, ...(model ? ["--model", model] : [])];
  else if (agent === "codex") args = ["exec", "--json", "--skip-git-repo-check", "--ephemeral", "-s", "read-only", "-C", dir, ...(model ? ["-m", model] : []), "-"];
  else if (agent === "devin") {
    const file = path.join(dir, `prompt-${process.pid}-${Date.now()}.md`);
    fs.writeFileSync(file, prompt);
    args = ["-p", "--prompt-file", file, "--permission-mode", "normal", "--respect-workspace-trust", "false", ...(model ? ["--model", model] : [])];
    stdin = "";
  } else return Promise.reject(new Error(`unknown agent: ${agent}`));
  const [cmd, argv] = bin.endsWith(".js") ? [process.execPath, [bin, ...args]] : [bin, args];
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, argv, { cwd: dir, stdio: ["pipe", "pipe", "pipe"], env: env.childEnv() });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), TIMEOUT);
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err = (err + c).slice(-2000)));
    child.on("error", (e) => reject(e));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(failure(out, err) || `exit ${code}`));
      resolve(answerOf(agent, out));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
  });
}

/** Why a CLI failed: an error event on stdout (Codex's --json), else stderr's last error line. */
function failure(out, err) {
  for (const line of out.split("\n").reverse()) {
    try {
      const e = JSON.parse(line);
      const m = e.type === "error" ? e.message : e.is_error ? e.result : "";
      if (m) return String(m);
    } catch {}
  }
  const lines = err.trim().split("\n");
  return lines.filter((l) => /error/i.test(l)).pop() || lines.pop();
}

/** The answer's text and usage out of each CLI's output. */
function answerOf(agent, out) {
  if (agent === "devin") return { text: out.trim() };
  if (agent === "codex") {
    let text = "";
    let usage = null;
    for (const line of out.split("\n")) {
      try {
        const e = JSON.parse(line);
        if (e.type === "item.completed" && e.item && e.item.type === "agent_message") text = e.item.text || text;
        if (e.type === "turn.completed" && e.usage) usage = { input: e.usage.input_tokens || 0, output: e.usage.output_tokens || 0, cacheRead: e.usage.cached_input_tokens || 0, cacheWrite: 0 };
      } catch {}
    }
    return { text, usage };
  }
  try {
    const r = JSON.parse(out.trim().split("\n").pop());
    const u = r.usage || {};
    const usage = { input: u.input_tokens || u.inputTokens || 0, output: u.output_tokens || u.outputTokens || 0, cacheRead: u.cache_read_input_tokens || u.cacheReadTokens || 0, cacheWrite: u.cache_creation_input_tokens || u.cacheWriteTokens || 0 };
    return { text: String(r.result || ""), usage, cost: Number(r.total_cost_usd) || 0 };
  } catch {
    return { text: "" };
  }
}

/** What a model's answer offers to type: one message, or nothing when it said NONE. */
function tidy(text) {
  const t = String(text || "")
    .trim()
    .replace(/^["'`]+|["'`]+$/g, "")
    .trim();
  return !t || /^none\.?$/i.test(t) ? "" : clip(t, MAX);
}

/** The chat's latest reply when it can take a suggestion: finished, the last message, nothing queued or running. */
function latest(runId) {
  const jobs = require("./jobs");
  if (jobs.isRunning(runId) || jobs.pendingCount(runId)) return null;
  const run = store.loadRun(runId);
  const m = run && (run.messages || []).filter((x) => x.role === "user" || x.role === "assistant").pop();
  return m && m.role === "assistant" && m.state === "done" && m.kind !== "compact" ? { run, reply: m } : null;
}

/** Keep `text` on its reply and tell the app, unless the chat has moved on. */
function keep(runId, msgId, text, by) {
  const now = latest(runId);
  if (!now || now.reply.id !== msgId || !text) return false;
  now.reply.suggestion = { text, by };
  store.saveRun(now.run);
  bus.broadcast("suggestion", { runId, msgId, text });
  return true;
}

/**
 * Ask the small model for a chat on screen whose latest reply is another
 * agent's and has none yet: once per reply, never while a turn runs or waits.
 */
async function ask(runId, config = store.readConfig()) {
  if (!on(config) || !shown(runId) || asking.has(runId)) return null;
  const now = latest(runId);
  if (!now || (now.reply.agent || "claude") === "claude" || now.reply.suggestion || tried.has(now.reply.id)) return null;
  tried.add(now.reply.id);
  if (tried.size > 5000) tried.delete(tried.values().next().value);
  const h = settings(config);
  const agent = agents.AGENTS[h.suggestAgent] ? h.suggestAgent : "claude";
  const model = h.suggestModel || (agent === "claude" ? "haiku" : "");
  asking.add(runId);
  const started = Date.now();
  try {
    const a = await oneShot(agent, model, promptFor(now.run, now.reply));
    const text = tidy(a.text);
    if (keep(runId, now.reply.id, text, { agent, model, ms: Date.now() - started, ...(a.usage ? { usage: a.usage } : {}), ...(a.cost ? { cost: a.cost } : {}) })) return text;
    return "";
  } catch (e) {
    console.error(`[suggest] ${runId}: ${e.message}`);
    return null;
  } finally {
    asking.delete(runId);
    // A turn that finished while this one was asked for: its own ask, now (`tried` stops a repeat).
    setImmediate(() => ask(runId));
  }
}

module.exports = { setFocus, shown, on, ask, keep, scrub, tidy, oneShot, recentPrompts, promptFor };
