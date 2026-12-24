/**
 * The agents a session can run on: Claude Code (the default, driven directly
 * by server/jobs.js), Codex, Cursor and Devin.
 *
 * Each non-Claude agent runs headless in the session's folder and its output
 * is translated, line by line, into the same stream-json events Claude Code
 * emits. So one transcript, one watcher and one report contract serve all four:
 * the rest of Bridge never needs to know which agent ran a turn.
 *
 * Switching agents mid-session is a handoff: the incoming agent has none of
 * the conversation, so its first turn opens with a briefing built from the
 * transcript (task, where it runs, what happened, current state), the way a
 * person would hand work over.
 */

const fs = require("fs");
const path = require("path");
const env = require("./env");
const { clip: clipText } = require("./text");

const AGENTS = {
  claude: { label: "Claude", bin: () => env.claudeBin },
  codex: { label: "Codex", bin: () => process.env.CODEX_BIN || "codex" },
  cursor: { label: "Cursor", bin: () => process.env.CURSOR_AGENT_BIN || "cursor-agent" },
  devin: { label: "Devin", bin: () => process.env.DEVIN_BIN || "devin" },
};
const NAMES = Object.keys(AGENTS);

/** Command line for one turn. The prompt always goes on stdin (or a file):
 *  briefings run long, and a long argv is fragile. `model`, `effort` and
 *  `tier` (Codex's fast service tier) come from `tune`. */
function command(agent, { workdir, sessionId, permissionMode, model, effort, tier, promptFile, exportFile, memoryDir, taskDir }) {
  const full = permissionMode === "bypassPermissions";
  const bin = AGENTS[agent].bin();
  if (agent === "codex") {
    // Plan is its read-only sandbox. `--sandbox` and `--add-dir` are exec's
    // own options: `exec resume` refuses them, so they go before it.
    const sandbox = full ? [] : ["--sandbox", permissionMode === "plan" ? "read-only" : "workspace-write"];
    // The shared memory and the task folder sit outside the worktree: memory
    // proposals and the report must be writable.
    const extra = !full && permissionMode !== "plan" ? [memoryDir, taskDir].filter(Boolean).flatMap((d) => ["--add-dir", d]) : [];
    const base = ["exec", ...sandbox, ...extra, ...(sessionId ? ["resume", sessionId] : []), "--json", "--skip-git-repo-check", ...(full ? ["--dangerously-bypass-approvals-and-sandbox"] : [])];
    if (!sessionId) base.push("-C", workdir);
    if (model) base.push("-m", model);
    if (effort) base.push("-c", `model_reasoning_effort=${effort}`);
    if (tier) base.push("-c", `service_tier=${tier}`);
    return { bin, args: [...base, "-"], stdin: true };
  }
  if (agent === "cursor") {
    // --approve-mcps: headless, an unapproved server is silently skipped, so
    // the servers enabled in Settings › Servers would never load. Not when
    // the repo brings its own .cursor/mcp.json: those still need your OK in Cursor.
    const ownServers = fs.existsSync(path.join(workdir, ".cursor", "mcp.json"));
    const args = ["-p", "--output-format", "stream-json", "--trust", ...(ownServers ? [] : ["--approve-mcps"]), "--workspace", workdir];
    // Cursor has no edits-only mode: --force lets it edit and run commands.
    if (full || permissionMode === "acceptEdits") args.push("--force");
    else if (permissionMode === "plan") args.push("--mode", "plan");
    if (sessionId) args.push("--resume", sessionId);
    if (model) args.push("--model", model);
    return { bin, args, stdin: true };
  }
  if (agent === "devin") {
    const mode = full ? "dangerous" : permissionMode === "acceptEdits" ? "accept-edits" : "auto";
    // Print mode answers in plain text; --export leaves the session id and
    // ACU cost in a JSON trajectory after the turn.
    const args = ["-p", "--permission-mode", mode, "--respect-workspace-trust", "false", "--prompt-file", promptFile, "--export", exportFile];
    if (sessionId) args.push("-r", sessionId);
    if (model) args.push("--model", model);
    return { bin, args, stdin: false };
  }
  throw new Error(`unknown agent: ${agent}`);
}

/* ------------------------------------------------------------ adapters */

const TOOL = {
  shellToolCall: "Bash",
  readToolCall: "Read",
  editToolCall: "Edit",
  writeToolCall: "Write",
  deleteToolCall: "Delete",
  grepToolCall: "Grep",
  globToolCall: "Glob",
  lsToolCall: "LS",
  todoToolCall: "TodoWrite",
  webSearchToolCall: "WebSearch",
  fetchToolCall: "WebFetch",
};

const text = (t) => ({ type: "assistant", message: { content: [{ type: "text", text: t }] } });
const toolUse = (id, name, input) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
const toolResult = (id, content, isError) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: String(content || "").slice(0, 20000), is_error: !!isError }] } });

/** A translator for one turn: `line(json)` returns Claude-shaped events,
 *  `end()` returns whatever closes the turn. */
function adapter(agent) {
  const started = Date.now();
  let last = "";
  let usage = null;
  let thinking = "";
  let out = "";
  let resulted = false;
  const result = (extra = {}) => {
    resulted = true;
    return {
      type: "result",
      subtype: "success",
      result: last,
      duration_ms: Date.now() - started,
      usage: usage || {},
      total_cost_usd: 0,
      ...extra,
    };
  };

  const codex = (ev) => {
    if (ev.type === "thread.started") return [{ type: "system", subtype: "init", session_id: ev.thread_id, bridgeAgent: agent }];
    const it = ev.item || {};
    if (ev.type === "item.started" && it.type === "command_execution") return [toolUse(it.id, "Bash", { command: unwrapShell(it.command) })];
    if (ev.type === "item.completed") {
      if (it.type === "agent_message") return [text((last = it.text || ""))];
      if (it.type === "reasoning") return [{ type: "assistant", message: { content: [{ type: "thinking", thinking: it.text || "" }] } }];
      if (it.type === "command_execution") return [toolResult(it.id, it.aggregated_output, it.exit_code !== 0)];
      if (it.type === "file_change") {
        const files = (it.changes || []).map((c) => `${c.kind || "edit"} ${c.path}`).join("\n");
        return [toolUse(it.id, "Edit", { file_path: (it.changes || []).map((c) => c.path).join(", ") }), toolResult(it.id, files, it.status === "failed")];
      }
      if (it.type === "mcp_tool_call") return [toolUse(it.id, `mcp__${it.server}__${it.tool}`, it.arguments || {}), toolResult(it.id, JSON.stringify(it.result || it.error || ""), !!it.error)];
      if (it.type === "web_search") return [toolUse(it.id, "WebSearch", { query: it.query }), toolResult(it.id, "", false)];
      if (it.type === "error") return [text(`Error: ${it.message}`)];
    }
    if (ev.type === "turn.completed") {
      const u = ev.usage || {};
      usage = { input_tokens: u.input_tokens || 0, output_tokens: (u.output_tokens || 0) + (u.reasoning_output_tokens || 0), cache_read_input_tokens: u.cached_input_tokens || 0 };
      return [result()];
    }
    if (ev.type === "turn.failed" || ev.type === "error") return [result({ subtype: "error", result: (ev.error && ev.error.message) || ev.message || "Codex failed" })];
    return [];
  };

  const cursor = (ev) => {
    if (ev.type === "system" && ev.subtype === "init") return [{ type: "system", subtype: "init", session_id: ev.session_id, bridgeAgent: agent, model: ev.model }];
    if (ev.type === "thinking") {
      if (ev.subtype === "delta") thinking += ev.text || "";
      if (ev.subtype === "completed" && thinking) {
        const t = thinking;
        thinking = "";
        return [{ type: "assistant", message: { content: [{ type: "thinking", thinking: t }] } }];
      }
      return [];
    }
    if (ev.type === "assistant") {
      const t = ((ev.message || {}).content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
      if (t) last = t;
      return t ? [text(t)] : [];
    }
    if (ev.type === "tool_call") {
      const [key, call] = Object.entries(ev.tool_call || {})[0] || ["tool", {}];
      const name = TOOL[key] || key.replace(/ToolCall$/, "");
      const args = call.args || {};
      const input = name === "Bash" ? { command: args.command } : args.path ? { file_path: args.path, ...args } : args;
      if (ev.subtype === "started") return [toolUse(ev.call_id, name, input)];
      if (ev.subtype === "completed") {
        const r = call.result || {};
        const ok = r.success || (!r.error && !r.failure);
        const body = (r.success && (r.success.stdout || r.success.content || r.success.output)) || (r.error && (r.error.message || r.error.stderr)) || JSON.stringify(r).slice(0, 4000);
        return [toolResult(ev.call_id, typeof body === "string" ? body : JSON.stringify(body), !ok)];
      }
      return [];
    }
    if (ev.type === "result") return [result({ subtype: ev.is_error ? "error" : "success", result: ev.result || last, duration_ms: ev.duration_ms || Date.now() - started })];
    return [];
  };

  return {
    line(raw) {
      if (agent === "devin") {
        out += raw + "\n";
        return [];
      }
      let ev;
      try {
        ev = JSON.parse(raw);
      } catch {
        return [];
      }
      return agent === "codex" ? codex(ev) : cursor(ev);
    },
    /** The child closed its stdout. Devin answers in plain text, all at once;
     *  its export file has the session id, tokens and ACU cost. */
    end(exportFile) {
      if (agent === "devin") {
        const answer = out.trim();
        last = answer;
        const evs = [];
        let acu = 0;
        try {
          const x = JSON.parse(fs.readFileSync(exportFile, "utf8"));
          if (x.session_id) evs.push({ type: "system", subtype: "init", session_id: x.session_id, bridgeAgent: agent });
          for (const st of x.steps || []) acu += Number((st.extra || {}).committed_acu_cost) || 0;
          const f = x.final_metrics || {};
          usage = { input_tokens: f.total_prompt_tokens || f.input_tokens || 0, output_tokens: f.total_completion_tokens || f.output_tokens || 0, cache_read_input_tokens: f.total_cached_tokens || 0 };
        } catch {}
        return [...evs, ...(answer ? [text(answer), result({ acu })] : [result({ subtype: "error", result: "Devin returned nothing", acu })])];
      }
      return resulted ? [] : [result({ subtype: "error", result: last || `${AGENTS[agent].label} ended without finishing the turn` })];
    },
  };
}

/** `/bin/zsh -lc 'cat a.txt'` reads better as `cat a.txt`. */
function unwrapShell(cmd) {
  const c = String(cmd || "");
  const single = /^\/bin\/(?:ba|z)?sh -lc '([\s\S]*)'$/.exec(c);
  if (single) return single[1].replace(/'\\''/g, "'");
  const double = /^\/bin\/(?:ba|z)?sh -lc "([\s\S]*)"$/.exec(c);
  return double ? double[1].replace(/\\(["\\$`])/g, "$1") : c;
}

/* ------------------------------------------------------------- handoff */

/**
 * The briefing an agent gets when it picks a session up from another agent:
 * everything since it last worked here (or all of it, if it never has).
 * Returns "" when no handoff is needed.
 */
function handoff(run, agent, { meta = {}, report = null } = {}) {
  const msgs = run.messages || [];
  const assistants = msgs.filter(worked);
  if (!assistants.length) return "";
  const prev = assistants[assistants.length - 1].agent;
  if (prev === agent) return "";
  let since = 0;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (worked(msgs[i]) && msgs[i].agent === agent) {
      since = i + 1;
      break;
    }
  }
  return briefing(run, {
    meta,
    report,
    since,
    title: `# Handoff: you are taking over this session from ${AGENTS[prev].label}`,
    intro: "You have none of the earlier conversation, so here is the briefing. Treat it as the state of the work, check it against the repo (`git status`, `git log -5`), and carry on.",
  });
}

// A turn that failed before doing anything isn't "having worked here".
const worked = (m) => m.role === "assistant" && (m.state === "done" || m.state === "stopped" || String(m.text || "").trim() || (m.steps || []).length);

/**
 * A briefing of a session: task, where it runs, latest report and the
 * conversation from message `since` on. Shared by the handoff, compaction
 * for agents without a native /compact, and `#` session references.
 */
function briefing(run, { meta = {}, report = null, since = 0, title = "", intro = "", transcript = "", now = true, lines: max = 30 } = {}) {
  const msgs = run.messages || [];
  const clip = (s, n) => clipText(String(s || "").trim(), n, "…");
  const lines = [];
  for (const m of msgs.slice(since)) {
    if (m.role === "assistant") {
      if (m.kind === "compact") continue;
      const tools = (m.steps || []).filter((s) => s.kind === "tool").map((s) => `${s.name}${s.detail ? ` ${clip(s.detail, 80)}` : ""}`);
      // Messages steered into the turn were the user's too.
      for (const s of (m.steps || []).filter((x) => x.kind === "steer")) lines.push(`- User (mid-turn): ${clip(s.text, 1500)}`);
      lines.push(`- ${(AGENTS[m.agent] || { label: m.agent }).label}${tools.length ? ` (used: ${tools.slice(-8).join("; ")})` : ""}: ${clip(m.text, 1200) || "(no reply)"}`);
    } else if (m.role === "user" || m.role === "slack") {
      lines.push(`- ${m.role === "user" ? "User" : m.who || "Slack"}: ${clip(m.text, 1500)}`);
    } else if (m.role === "event") {
      lines.push(`- Event: ${clip(m.text, 300)}`);
    }
  }
  const linear = run.links && typeof run.links.linear === "string" ? run.links.linear : run.linearUrl;
  const where = [
    meta.worktree && `- Worktree (work here): ${meta.worktree}`,
    meta.branch && `- Branch: ${meta.branch}`,
    meta.repo && `- Main checkout (do not edit): ${meta.repo}`,
    ...require("./store").prLinks(run, meta).map((u) => `- Pull request: ${u}`),
    linear && `- Linear issue: ${linear}`,
    run.permalink && `- Slack thread: ${run.permalink}`,
    transcript && `- Full transcript (JSON): ${transcript}`,
  ].filter(Boolean);
  return [
    title,
    "",
    intro,
    "",
    "## Task",
    clip(run.who && run.kind === "task" ? `${run.who}\n\n${run.text}` : run.text, 2000) || "(see the conversation below)",
    where.length ? "\n## Where" : "",
    ...where,
    report && report.parsed && report.parsed.tldr ? `\n## Latest report\n${clip(report.parsed.tldr, 1500)}` : "",
    "",
    `## Conversation so far${since ? ` (since you last worked here)` : ""}`,
    ...lines.slice(-max),
    "",
    now ? "## Now" : "",
  ]
    .filter((l) => l != null && l !== false)
    .join("\n");
}

/* ------------------------------------------------------------- catalog */

const { execFile } = require("child_process");

// A binary the OS can't run (ENOEXEC, EACCES) makes execFile throw instead of
// calling back: count it as missing rather than failing the whole catalog.
const sh = (bin, args, timeout = 30000) =>
  new Promise((resolve) => {
    try {
      execFile(bin, args, { timeout, maxBuffer: 64e6, env: env.childEnv() }, (err, out) => resolve(err ? null : String(out)));
    } catch {
      resolve(null);
    }
  });

const CLAUDE_MODELS = [
  { id: "opus", label: "Opus", hint: "Latest Opus · most capable", alias: true },
  { id: "sonnet", label: "Sonnet", hint: "Latest Sonnet · fast, still strong at code", alias: true },
  { id: "haiku", label: "Haiku", hint: "Latest Haiku · cheapest", alias: true },
  { id: "fable", label: "Fable", hint: "Latest Fable · the frontier model", alias: true },
];

/**
 * What Claude Code itself offers in a folder: its slash commands (built-ins,
 * skills, plugins, with descriptions) and its model menu (aliases, versions,
 * effort levels). Both come back in the answer to the stream-json
 * `initialize` handshake, which costs no tokens: nothing is sent to a model.
 * Cached per folder for ten minutes.
 */
const probes = new Map();
function claudeProbe(dir, { refresh = false } = {}) {
  const key = dir || "";
  const hit = probes.get(key);
  if (hit && !refresh && Date.now() - hit.at < 10 * 60_000) return hit.promise;
  const promise = new Promise((resolve) => {
    const { spawn } = require("child_process");
    const bin = env.claudeBin;
    const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence"];
    const [cmd, argv] = bin.endsWith(".js") ? [process.execPath, [bin, ...args]] : [bin, args];
    let child;
    try {
      child = spawn(cmd, argv, { cwd: dir && fs.existsSync(dir) ? dir : require("os").homedir(), stdio: ["pipe", "pipe", "ignore"], env: env.childEnv() });
    } catch {
      return resolve(null);
    }
    let buf = "";
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {}
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), 12000);
    child.on("error", () => finish(null));
    child.on("close", () => finish(null));
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          const ev = JSON.parse(line);
          if (ev.type === "control_response" && ev.response && ev.response.request_id === "probe") {
            const r = ev.response.response || {};
            finish({ commands: Array.isArray(r.commands) ? r.commands : [], models: Array.isArray(r.models) ? r.models : [] });
          }
        } catch {}
      }
    });
    child.stdin.write(JSON.stringify({ type: "control_request", request_id: "probe", request: { subtype: "initialize", hooks: {} } }) + "\n");
  });
  probes.set(key, { at: Date.now(), promise });
  promise.then((v) => {
    if (!v) probes.delete(key);
  });
  return promise;
}

/** Every model the Anthropic API lists for Claude Code's login (or an API
 *  key): the versions the CLI's own menu leaves out. */
async function anthropicModels() {
  const headers = { "anthropic-version": "2023-06-01" };
  if (process.env.ANTHROPIC_API_KEY) headers["x-api-key"] = process.env.ANTHROPIC_API_KEY;
  else {
    const c = await require("./usage").claudeCreds().catch(() => null);
    if (!c || !c.accessToken || (c.expiresAt && c.expiresAt <= Date.now())) return [];
    headers.Authorization = `Bearer ${c.accessToken}`;
    headers["anthropic-beta"] = "oauth-2025-04-20";
  }
  try {
    const res = await fetch("https://api.anthropic.com/v1/models?limit=1000", { headers, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return [];
    const j = await res.json();
    return Array.isArray(j.data) ? j.data : [];
  } catch {
    return [];
  }
}

const tokensLabel = (n) => (!n ? "" : n >= 1e6 ? `${Math.round(n / 1e5) / 10}M context` : `${Math.round(n / 1000)}k context`);

/* ---------------------------------------------------- effort and fast */

/** Thinking levels, lightest first: what a chat's `opts.effort` may hold
 *  ("" is the model's own default). Each model offers some of them. */
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
const byLevel = (a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b);
// What `claude --effort` takes, for a model the catalog doesn't list.
const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/** The level in `offered` nearest to `effort`: itself, else the closest
 *  lighter one, else the lightest. "" when nothing is offered. */
function clampEffort(effort, offered) {
  if (!effort || !offered || !offered.length) return "";
  if (offered.includes(effort)) return effort;
  const sorted = [...offered].sort(byLevel);
  const lighter = sorted.filter((e) => byLevel(e, effort) < 0);
  return lighter.length ? lighter[lighter.length - 1] : sorted[0];
}

// Cursor and Devin list each effort and speed of a model as a model id of its
// own (`claude-opus-5-5-max-fast`, `gpt-6-sol-low-priority`,
// `swe-2-1-medium-lightning`). `collapse` folds them into one row per model.
const SPEEDS = new Set(["fast", "priority", "lightning"]);
const LABEL_EFFORTS = [
  [/\bNo Thinking\b/, "none"],
  [/\b(?:Extra High|XHigh|X-High)\b/, "xhigh"],
  [/\bNone\b/, "none"],
  [/\bMinimal\b/, "minimal"],
  [/\bLow\b/, "low"],
  [/\bMedium\b/, "medium"],
  [/\bHigh\b/, "high"],
  [/\bMax\b/, "max"],
  [/\bUltra\b/, "ultra"],
];

/** A variant id's effort and speed, and `base`, the rest of it: the model.
 *  A fusion keeps its sidekick in `base`, whose speed follows the lead's. */
function splitVariant(id, prefix = "") {
  let own = id;
  if (prefix && id === prefix) own = "";
  else if (prefix && id.startsWith(`${prefix}-`)) own = id.slice(prefix.length + 1);
  else prefix = "";
  const [head, ...side] = own.split("-sidekick-");
  const t = head ? head.split("-") : [];
  const fast = SPEEDS.has(t[t.length - 1]);
  if (fast) t.pop();
  let effort = "";
  for (let i = t.length - 1; i >= 0 && !effort; i--) {
    if (t[i] === "high" && t[i - 1] === "extra") {
      t.splice(i - 1, 2);
      effort = "xhigh";
    } else if (EFFORTS.includes(t[i])) [effort] = t.splice(i, 1);
  }
  const sidekick = side.map((s) => `sidekick-${s.split("-").filter((w, i, all) => i < all.length - 1 || !SPEEDS.has(w)).join("-")}`);
  return { base: [prefix, t.join("-"), ...sidekick].filter(Boolean).join("-"), effort, fast };
}

/** A variant's label without its effort and speed words, and the effort they named
 *  (a fusion's sidekick keeps its effort). */
function labelParts(label) {
  const [head, ...side] = String(label).split(" + ");
  let effort = "";
  let h = head;
  for (const [re, e] of LABEL_EFFORTS) {
    if (!effort && re.test(h)) {
      effort = e;
      h = h.replace(re, " ");
    }
  }
  const slow = (x) => x.replace(/\b(?:Ultrafast|Fast)\b/, " ").replace(/\s+/g, " ").replace(/\(\s/, "(").replace(/\s\)/, ")").trim();
  return { label: [h, ...side].map(slow).join(" + "), effort };
}

/**
 * Variants (`{ id, label, prefix }`) grouped into one entry per model: `def`,
 * the variant it runs as by default (Devin's is the first it lists; Cursor's
 * the one whose label names no effort), the levels it offers, whether any
 * variant is fast, and every variant's effort and speed for `tune`.
 */
function collapse(list, { firstIsDefault = false } = {}) {
  const groups = new Map();
  for (const v of list) {
    const { base, effort, fast } = splitVariant(v.id, v.prefix);
    const words = labelParts(v.label);
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push({ ...v, base, effort: effort || words.effort, fast, plain: words.label, stock: !words.effort });
  }
  return [...groups.values()].map((vs) => {
    // Cursor leaves the default level out of the id (`gpt-5.3-codex` beside
    // `-low` and `-high`): medium, unless a variant already says medium.
    if (vs.some((v) => v.effort) && !vs.some((v) => v.effort === "medium")) for (const v of vs) v.effort = v.effort || "medium";
    const slow = vs.filter((v) => !v.fast);
    const def = (!firstIsDefault && (slow.find((v) => v.stock) || slow.find((v) => v.effort === "medium"))) || slow[0] || vs[0];
    return {
      def,
      efforts: [...new Set(vs.map((v) => v.effort).filter(Boolean))].sort(byLevel),
      fast: vs.some((v) => v.fast),
      variants: vs.map((v) => ({ id: v.id, effort: v.effort, fast: v.fast })),
    };
  });
}

/** The variant of a collapsed row for an effort and speed: the asked level
 *  (or the nearest it has) at the asked speed, else at standard speed. */
function pickVariant(row, effort, fast) {
  const e = clampEffort(effort, row.efforts);
  const want = e || row.effort || "";
  const at = (f) => row.variants.find((v) => v.fast === f && v.effort === want) || (!e && row.variants.find((v) => v.fast === f && !v.effort));
  const quick = fast && row.fast && at(true);
  if (quick) return quick;
  return (e && at(false)) || { id: row.id, effort: row.effort || "", fast: false };
}

/**
 * What a chat's model, effort and fast mode come to on its agent's command
 * line, from the catalog as last fetched (the app fetches it as it connects;
 * a turn never waits for one). The effort is the level the model offers
 * nearest to the one asked; fast holds only where the model has it; on
 * Cursor and Devin both pick the model id of that variant, and a variant
 * named by its own id runs as it is. A model the catalog doesn't list keeps
 * what was asked (Claude and Codex skip a fast mode their model lacks).
 * Returns `{ model, effort, fast, tier }`, `tier` being Codex's service tier.
 */
function tune(agent, { model = "", effort = "", fast = false } = {}) {
  const rows = ((catalogCache && catalogCache.data.agents.find((a) => a.id === agent)) || {}).models || [];
  const bare = String(model || "").replace(/\[[^\]]*\]$/, "");
  const row = bare ? rows.find((m) => m.id === bare) || rows.find((m) => (m.variants || []).some((v) => v.id === bare)) : null;
  if (agent === "cursor" || agent === "devin") {
    if (!row || !row.variants) return { model, effort: "", fast: false, tier: "" };
    const v = row.id === bare ? pickVariant(row, effort, fast) : row.variants.find((x) => x.id === bare);
    return { model: v.id, effort: v.effort, fast: v.fast, tier: "" };
  }
  if (!row) {
    // Codex's own default model could be any it lists: what they all offer.
    if (agent === "codex" && !bare && rows.length) {
      const quick = !!fast && rows.every((m) => m.fast);
      return { model, effort: clampEffort(effort, EFFORTS.filter((e) => rows.every((m) => (m.efforts || []).includes(e)))), fast: quick, tier: quick ? rows[0].tier : "" };
    }
    return { model, effort: agent === "claude" ? clampEffort(effort, CLAUDE_EFFORTS) : effort, fast: !!fast, tier: fast && agent === "codex" ? "priority" : "" };
  }
  const quick = !!fast && !!row.fast;
  // A Claude alias listed without levels (the probe failed): what `--effort` takes.
  const offered = row.efforts || (agent === "claude" ? CLAUDE_EFFORTS : null);
  return { model, effort: offered ? clampEffort(effort, offered) : effort, fast: quick, tier: quick ? row.tier || "" : "" };
}

async function claudeModels() {
  const [probe, api] = await Promise.all([claudeProbe(require("./projects").rootDir()), anthropicModels()]);
  const out = [];
  const seen = new Set();
  const apiById = new Map(api.map((m) => [m.id, m]));
  for (const m of (probe && probe.models) || []) {
    if (!m.value || m.value === "default" || seen.has(m.value)) continue;
    seen.add(m.value);
    if (m.resolvedModel) seen.add(m.resolvedModel);
    const alias = !/^claude-/.test(m.value);
    const a = apiById.get(m.resolvedModel || m.value);
    const ctx = a ? tokensLabel(a.max_input_tokens) : "";
    out.push({
      id: m.value,
      label: m.displayName || m.value,
      hint: [m.description, alias && m.resolvedModel ? `→ ${m.resolvedModel}` : "", ctx].filter(Boolean).join(" · "),
      efforts: m.supportedEffortLevels || [],
      fast: !!m.supportsFastMode,
      alias,
      resolves: m.resolvedModel || "",
      group: alias ? "Latest" : "Versions",
    });
  }
  for (const a of api) {
    if (seen.has(a.id)) continue;
    seen.add(a.id);
    const efforts = Object.keys((a.capabilities && a.capabilities.effort) || {}).filter((k) => k !== "supported" && a.capabilities.effort[k] && a.capabilities.effort[k].supported);
    out.push({ id: a.id, label: a.display_name || a.id, hint: [a.id, tokensLabel(a.max_input_tokens), a.lifecycle && a.lifecycle !== "active" ? a.lifecycle : ""].filter(Boolean).join(" · "), efforts, fast: false, group: "Versions", deprecated: a.lifecycle === "deprecated" });
  }
  if (!out.some((m) => m.alias)) out.unshift(...CLAUDE_MODELS.map((m) => ({ ...m, fast: false, group: "Latest" })));
  return out;
}

async function models(agent) {
  if (agent === "claude") return claudeModels();
  if (agent === "codex") {
    const out = await sh(AGENTS.codex.bin(), ["debug", "models"]);
    try {
      return JSON.parse(out)
        .models.filter((m) => m.visibility !== "hide")
        .map((m) => {
          const tiers = m.service_tiers || [];
          const tier = tiers.find((t) => /fast/i.test(`${t.name} ${t.id}`)) || tiers[0];
          return {
            id: m.slug,
            label: m.display_name || m.slug,
            hint: (m.description || "").slice(0, 120),
            efforts: (m.supported_reasoning_levels || []).map((r) => r.effort).filter((e) => EFFORTS.includes(e)),
            effort: m.default_reasoning_level || "",
            fast: !!tier,
            tier: tier ? tier.id : "",
          };
        });
    } catch {
      return [];
    }
  }
  if (agent === "cursor") {
    const out = await sh(AGENTS.cursor.bin(), ["--list-models"]);
    const list = String(out || "")
      .replace(/[\u200b-\u200f\u2060\ufeff]/g, "")
      .split("\n")
      .map((l) => /^(\S+) - (.+?)(?:\s+\((.*)\))?$/.exec(l.trim()))
      .filter(Boolean)
      .map((m) => ({ id: m[1], label: m[2], notes: m[3] || "" }));
    return collapse(list).map(({ def, ...row }) => ({ id: def.id, label: def.plain, hint: [def.base, def.notes].filter(Boolean).join(" · "), isDefault: /default/.test(def.notes), effort: def.effort, ...row }));
  }
  if (agent === "devin") {
    const out = await sh(AGENTS.devin.bin(), ["models", "list", "--format", "json"]);
    try {
      const rows = JSON.parse(out).families.flatMap((f) => {
        const prefix = String(f.family_uid || f.slug).replace(/\./g, "-");
        const own = collapse((f.variants || []).map((v) => ({ id: v.model_uid, label: v.label || v.model_uid, prefix, v })), { firstIsDefault: true });
        return own.map(({ def, ...row }) => {
          // The family's own name runs its default variant (`--model swe-2.1`).
          const main = def.base === prefix;
          return {
            id: main ? f.slug : def.id,
            label: main ? f.family_label || f.slug : def.plain,
            hint: [def.v.cost_tier, tokensLabel(def.v.max_context_tokens), def.v.is_new ? "new" : "", def.v.is_beta ? "beta" : ""].filter(Boolean).join(" · ") || def.id,
            // A family that is many models (Fusion's pairs) gets a heading, at the end.
            group: own.length > 8 ? f.family_label || f.slug : "",
            effort: def.effort,
            ...row,
          };
        });
      });
      return [...rows.filter((m) => !m.group), ...rows.filter((m) => m.group)];
    } catch {
      return [];
    }
  }
  return [];
}

let catalogCache = null;
/** Which agents are installed, their versions and models. Cached 30 minutes. */
async function catalog({ refresh = false } = {}) {
  if (catalogCache && !refresh && Date.now() - catalogCache.at < 30 * 60_000) return catalogCache.data;
  if (refresh) probes.clear();
  const list = await Promise.all(
    NAMES.map(async (id) => {
      const version = await sh(AGENTS[id].bin(), ["--version"], 10000);
      return { id, label: AGENTS[id].label, installed: !!version, version: version ? version.trim().split("\n")[0].slice(0, 60) : "", models: version ? await models(id) : [] };
    }),
  );
  catalogCache = { at: Date.now(), data: { agents: list, fetchedAt: Date.now() } };
  return catalogCache.data;
}

module.exports = { AGENTS, EFFORTS, command, tune, adapter, handoff, briefing, catalog, claudeProbe };
