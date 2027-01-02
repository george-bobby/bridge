/**
 * The safety rails and the write policy, as pure functions.
 *
 *   guard(toolName, toolInput) -> null | { decision: "deny", reason, category: "safety" }
 *   check(toolName, toolInput, ctx) -> null | { decision: "deny" | "ask", reason, category }
 *
 * guard() is what hooks/guard.js refuses before every tool call of every
 * Claude session the harness launches, in every mode, Bypass included. It is
 * only the protections, never an ask, so a session's permission mode behaves
 * as Claude Code's own does with nothing added on top:
 *
 *  1. Safety rails: never right, so `deny` with the safe alternative in the
 *     reason. Kill by pattern / process group, env dumps, process listings
 *     that print argv (tokens live there), reading .env files, `rm -rf` of a
 *     home or root.
 *  2. Bridge's own API and data folder: a session writes there only what
 *     bin/bridge sends (BRIDGE_WRITES, checkStateWrite), so it can't relax
 *     its own guard or answer its own prompts.
 *  3. The session's project's heavy commands (`heavy`, server/projects.js)
 *     outside the heavy lane: `bridge lane -- <command>` (server/lane.js).
 *
 * check() also sorts destructive git and outward writes into categories, for
 * whoever answers a prompt the agent itself raised: relay (server/relay.js
 * live: Slack waits for you, the hard limits are refused) and the Inbox's
 * Approve All, which never takes one. Each category can be relaxed to
 * `allow` in config (`harness.policy`); the defaults are below. On "Bypass
 * permissions" none of them holds a call back (relay.gate).
 *
 * A known service's API (Slack, Linear, Notion, Google, GitHub) is judged by
 * the same categories whether it's called through its CLI, an MCP tool, curl
 * or a script, so another way to call it never skips its category.
 *
 * Deliberately conservative about what it can't parse: a `kill` whose target
 * is a variable or a command substitution is not an exact PID, so it is denied.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const env = require("./env");
const relay = require("./relay");

const DATA = env.dataDir;
const CONFIG = path.join(DATA, "config.json");

/**
 * What each outward category does by default.
 *
 * prComments is `allow` because /resolve replies to every review thread as
 * part of the PR workflow already in use, and gating each reply would
 * make /resolve unusable. Merging stays with the user. Opening a PR, pushing to
 * it and editing its description are not outward writes here: they are how
 * work is handed over for review.
 */
const DEFAULT_POLICY = {
  chat: "ask", // Slack posts, reactions, canvases, DMs
  tickets: "ask", // Linear and GitHub issue writes
  docs: "ask", // Notion, Google Workspace
  prComments: "allow", // review replies and PR comments (/resolve)
  prMerge: "ask", // merging or closing a PR
  otherWrites: "ask", // any other connector write, outbound POSTs
  destructiveGit: "ask", // force-push, reset --hard, branch -D, clean -f
};

const CATEGORY_LABEL = {
  chat: "an outward chat write",
  tickets: "a ticket write",
  docs: "a doc write",
  prComments: "a PR comment",
  prMerge: "merging/closing a PR",
  otherWrites: "an outward write",
  destructiveGit: "a destructive git command",
};

function loadPolicy() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG, "utf8"));
    const over = (raw.harness && raw.harness.policy) || {};
    const out = { ...DEFAULT_POLICY };
    for (const k of Object.keys(DEFAULT_POLICY)) {
      // destructiveGit can be relaxed to allow, never below ask-or-allow; an
      // unknown value keeps the default rather than widening anything.
      if (over[k] === "allow" || over[k] === "ask") out[k] = over[k];
    }
    return out;
  } catch {
    return { ...DEFAULT_POLICY };
  }
}

const deny = (reason, category = "safety") => ({ decision: "deny", reason, category });

/**
 * An outward or destructive call: `ask` per the policy, then adjusted for
 * relay (`policy.relay`) and Bypass (`policy.bypass`, which lets it pass).
 * `hard` names a destructive hard limit: "main", "deletes" or "admin"
 * (server/relay.js). Nothing for the guard (`policy.protect`): it holds back
 * only the protections.
 */
function gate(category, what, policy, { hard = "" } = {}) {
  if (policy.protect) return null;
  // A category relaxed to allow passes, except a hard limit inside it (deleting
  // a PR comment); destructive git relaxed to allow is that very choice.
  if (policy[category] !== "ask" && (!hard || category === "destructiveGit")) return null;
  const m = relay.gate(policy.relay, { category, hard, bypass: policy.bypass });
  if (m === "allow") return null;
  if (m === "deny") return { decision: "deny", category, reason: relay.denyReason(env.slackUserName, { hard, what }) };
  return {
    decision: "ask",
    category,
    reason: `${what} is ${CATEGORY_LABEL[category]}.`,
  };
}

/* ------------------------------------------------------------------ bash */

/**
 * Split a shell command into simple commands, roughly. Not a shell parser:
 * quoting is respected only well enough that `echo "a; b"` stays one command.
 * Command substitutions are split out as their own commands, which is what
 * lets `$(gh auth token)` pass while a bare `gh auth token` is refused.
 */
function segments(cmd) {
  const out = [];
  let cur = "";
  let q = null;
  // Open substitutions: the quote they were opened in (a `$(...)` inside
  // "..." runs just the same), whether it's a backtick, and paren depth.
  const subs = [];
  const cut = () => {
    out.push(cur);
    cur = "";
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    const top = subs[subs.length - 1];
    if (q === "'") {
      if (c === q) q = null;
      cur += c;
      continue;
    }
    if (q === '"') {
      if (c === '"') q = null;
      else if (c === "\\") {
        cur += c + (cmd[i + 1] || "");
        i++;
        continue;
      } else if ((c === "$" && cmd[i + 1] === "(") || c === "`") {
        cut();
        subs.push({ q, tick: c === "`", depth: 0 });
        q = null;
        if (c === "$") i++;
        continue;
      }
      cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      q = c;
      cur += c;
      continue;
    }
    if (c === "$" && cmd[i + 1] === "(") {
      cut();
      subs.push({ q: null, tick: false, depth: 0 });
      i++;
      continue;
    }
    if (c === "`") {
      cut();
      if (top && top.tick) q = subs.pop().q;
      else subs.push({ q: null, tick: true, depth: 0 });
      continue;
    }
    if (c === "(" && top && !top.tick) top.depth++;
    if (c === ")" && top && !top.tick) {
      if (top.depth === 0) {
        cut();
        q = subs.pop().q;
        continue;
      }
      top.depth--;
    }
    if (c === ";" || c === "\n" || c === "|" || c === "&" || c === "(" || c === ")") {
      cut();
      continue;
    }
    cur += c;
  }
  cut();
  return out.map((x) => x.trim()).filter(Boolean);
}

/** Whitespace tokens with surrounding quotes stripped, leading VAR=x dropped. */
function tokens(seg) {
  const t = (seg.match(/"[^"]*"|'[^']*'|\S+/g) || []).map((x) => x.replace(/^(["'])(.*)\1$/, "$2"));
  return unwrap(t);
}

const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Wrappers that run the rest of the line as the command: drop them, with
 * their flags, so `env X=1 git push --force` is judged as the git it runs. A
 * bare `env` (nothing after its flags and assignments) stays, for the
 * env-dump check.
 */
function unwrap(t) {
  for (;;) {
    while (t.length && ASSIGN.test(t[0])) t.shift();
    const w = t.length ? path.basename(t[0]) : "";
    if (["sudo", "command", "exec", "nohup", "time", "builtin", "nice", "caffeinate"].includes(w)) {
      t.shift();
      while (t[0] && t[0].startsWith("-")) {
        const f = t.shift();
        if ((w === "nice" && f === "-n") || (w === "sudo" && ["-u", "-g", "-C"].includes(f))) t.shift();
      }
      continue;
    }
    if (w === "env" || w === "xargs") {
      let j = 1;
      while (t[j] && (t[j].startsWith("-") || (w === "env" && ASSIGN.test(t[j])))) {
        j += (w === "xargs" && /^-[nILPsEd]$/.test(t[j])) || (w === "env" && /^-[uSC]$/.test(t[j])) ? 2 : 1;
      }
      if (j >= t.length) return t;
      t.splice(0, j);
      continue;
    }
    return t;
  }
}

const SIGNAL = /^-(\d{1,2}|[A-Z]{2,8}|SIG[A-Z]{2,8})$/;

/** A command's words without its redirections (`2>/dev/null`, `> out`, a `2>` whose `&1` the split took). */
function unredirected(t) {
  const out = [];
  for (let i = 0; i < t.length; i++) {
    if (/^(\d*|&)(>>?|<)$/.test(t[i])) i++;
    else if (!/^(\d*|&)(>>?|<)./.test(t[i])) out.push(t[i]);
  }
  return out;
}

function checkKill(t) {
  const args = unredirected(t).slice(1);
  let i = 0;
  if (args[i] === "-s" || args[i] === "-n") i += 2;
  else if (args[i] && SIGNAL.test(args[i])) i += 1;
  if (args[i] === "-l" || args[i] === "-L") return null; // listing signals
  const targets = args.slice(i).filter((a) => a !== "--");
  if (!targets.length) return null;
  for (const a of targets) {
    if (!/^\d+$/.test(a)) {
      return deny(
        `kill target "${a}" is not an exact PID. Kill only an exact PID this session started (kill <pid>); never a pattern, a process group, a variable or a command substitution.`
      );
    }
    if (a === "0" || a === "1") return deny(`kill ${a} signals a whole process group or init. Kill only an exact PID this session started.`);
  }
  return null;
}

function checkPs(t) {
  const rest = t.slice(1).join(" ");
  const o = rest.match(/-o\s*(\S+)/);
  if (o) {
    const fields = o[1].split(",").map((f) => f.replace(/=.*$/, ""));
    if (fields.some((f) => /^(args|command|cmd|comm=.*args)$/.test(f))) {
      return deny("ps output fields include argv (args/command), which can hold tokens. Use `ps -o pid=,comm=` instead.");
    }
    return null;
  }
  if (!rest || /^-p\s*\d+$/.test(rest)) return deny("bare ps prints full command lines. Use `ps -o pid=,comm= [-p <pid>]`.");
  return deny("this ps form prints full command lines (argv can hold tokens). Use `ps -o pid=,comm=` (add -p <pid> or -A).");
}

const ENVFILE = /(^|\/)\.env(\.(?!example$|sample$|template$)[^/\s]+)?$/;

/** `laned`: the command runs inside `bridge lane`, so its project's heavy commands pass. */
function checkBash(cmd, policy, branchAt = NO_BRANCH, laned = false) {
  const c = withoutBriefs(String(cmd || "")).replace(/\\\r?\n/g, " ");

  // Anything piping into kill, or killing whatever a substitution printed.
  if (/\bxargs\b[^;&|\n]*\bkill\b/.test(c)) return deny("xargs kill is a kill by pattern. Look up the PID, then kill that exact PID.");
  if (/(^|[;&|\s(])kill\b[^;&|\n]*(\$\(|`|\$[A-Za-z_{])/.test(c)) {
    return deny("kill with a variable or command substitution is not an exact PID. Print the PID, check it is yours, then kill <pid>.");
  }
  // A bare token print. Inside $(...) it is consumed, not printed.
  if (/(^|[;&|\n]\s*)gh\s+auth\s+token\b/.test(c.trim()) && !/\$\(\s*gh\s+auth\s+token/.test(c)) {
    return deny("`gh auth token` on its own prints a secret. Use it only inside $(...) as GH_TOKEN=$(gh auth token --user <login>).");
  }

  const httpSegs = [];
  const vars = {};
  let cdDir = "";
  const text = heredocText(c);
  for (const seg of segments(c)) {
    // `P=http://localhost:4420/api/x; curl -X POST $P/y`: remember the value so
    // the curl is judged by where it really goes, not as "a URL in a variable".
    const a = /^(?:export\s+)?([A-Za-z_]\w*)=(?:"([^"]*)"|'([^']*)'|(\S*))$/.exec(seg);
    if (a) vars[a[1]] = expand(a[2] ?? a[3] ?? a[4] ?? "", vars);
    const t = tokens(seg);
    if (!t.length) continue;
    const [bin] = t;
    const base = path.basename(bin);

    if (base === "pkill" || base === "killall") {
      return deny(`${base} kills by pattern and can take down unrelated apps. Kill only an exact PID this session started.`);
    }
    if (base === "kill") {
      const v = checkKill(t);
      if (v) return v;
    }
    // `bridge lane -- <command>`: the command is judged as its own, in the lane (a single argument runs in sh).
    const b = base === "node" && path.basename(t[1] || "") === "bridge" ? 1 : 0;
    if (path.basename(t[b]) === "bridge" && t[b + 1] === "lane") {
      const k = t.indexOf("--");
      const v = k > 0 && t[k + 1] ? checkBash(t.length === k + 2 ? t[k + 1] : t.slice(k + 1).join(" "), policy, branchAt, true) : null;
      if (v) return v;
    }
    const heavy = !laned && heavyOf(t, policy.heavy);
    if (heavy) {
      const run = withoutRedirects(t).join(" ");
      return deny(`\`${run}\` is on this project's heavy list: run it in the heavy lane, where every session's heavy commands wait for a free slot instead of swapping the Mac: ${BRIDGE_BIN} lane -- ${run}`, "heavy");
    }
    if (base === "printenv") return deny("printenv prints secret values. To check a variable, print its name and length: echo ${#VAR}.");
    // A shell given a string, or eval: judge the string as its own command line.
    if (["bash", "sh", "zsh", "dash", "ksh"].includes(base)) {
      const k = t.findIndex((a, i) => i > 0 && /^-[a-z]*c[a-z]*$/.test(a));
      if (k > 0 && t[k + 1]) {
        const v = checkBash(t[k + 1], policy, branchAt, laned);
        if (v) return v;
      }
    }
    if (base === "eval" && t.length > 1) {
      const v = checkBash(t.slice(1).join(" "), policy, branchAt, laned);
      if (v) return v;
    }
    if (base === "env" && (t.length === 1 || t.slice(1).every((a) => a.startsWith("-") || ASSIGN.test(a)))) {
      return deny("env with no command dumps every variable, secrets included. Check one with: echo ${#VAR}.");
    }
    if ((base === "export" && t[1] === "-p") || (base === "declare" && /^-[xp]/.test(t[1] || "")) || (base === "set" && t.length === 1)) {
      return deny(`${t.slice(0, 2).join(" ")} dumps variables, secrets included. Check one with: echo \${#VAR}.`);
    }
    if (base === "ps") {
      const v = checkPs(t);
      if (v) return v;
    }
    if (base === "pgrep" && t.some((a) => /^-[a-zA-Z]*[al]/.test(a))) {
      return deny("pgrep -a/-l prints command lines. Use plain `pgrep` (PIDs only), then `ps -o pid=,comm= -p <pid>`.");
    }
    // The one safe read: strip everything after `=` so only key names print.
    const namesOnly = base === "sed" && t.some((a) => /^s\/=\.\*\/\/p?$/.test(a));
    const fed = t.find((a, n) => (n > 0 && t[n - 1] === "<" && ENVFILE.test(a)) || (/^\d*<[^<]/.test(a) && ENVFILE.test(a.replace(/^\d*</, ""))));
    if (fed && !namesOnly) return deny(`reading ${fed.replace(/^\d*</, "")} prints secret values. Check key names only: sed -n 's/=.*//p' <file>.`);
    if (["cat", "less", "more", "head", "tail", "grep", "rg", "sed", "awk", "bat", "strings", "xxd", "od", "nl", "cut", "sort", "uniq", "tac", "base64", "jq"].includes(base)) {
      const f = t.slice(1).find((a) => !a.startsWith("-") && ENVFILE.test(a));
      if (f && !namesOnly) return deny(`reading ${f} prints secret values. To check a key exists, print key names only: sed -n 's/=.*//p' ${f}.`);
    }
    if (base === "doppler" && t.includes("secrets") && !t.includes("--only-names")) {
      return deny("doppler secrets prints values. Use `doppler secrets --only-names`.");
    }
    if (base === "rm" && t.some((a) => /^-[a-zA-Z]*r/.test(a))) {
      const target = t.slice(1).find((a) => !a.startsWith("-"));
      if (target && /^(\/|~\/?|\$HOME\/?|\/Users\/[^/]+\/?|\.\.?\/?)$/.test(target)) {
        return deny(`rm -r ${target} would delete a home, root or the whole working directory.`);
      }
    }

    // A file this segment writes with no tool of its own: `> f`, `>>f`, `2> f`,
    // `tee f`. The same question Write and Edit answer, so Bridge's own state
    // isn't rewritten by a shell instead. An interpreter's code (`node -e '…'`,
    // a heredoc it reads) is no redirect, and its own writes still aren't read.
    for (const target of text.has(seg) ? [] : writeTargets(seg, t, base)) {
      const v = checkStateWrite(path.resolve(home(cdDir) || ".", home(expand(target, vars))));
      if (v) return v;
    }

    if (base === "cd" && t[1]) cdDir = expand(t[1], vars);
    if (base === "git") {
      const v = checkGit(t.map((x) => expand(x, vars)), policy, (dir, how) => branchAt(dir ? (cdDir && !path.isAbsolute(dir) ? path.join(cdDir, dir) : dir) : cdDir, how));
      if (v) return v;
    }
    if (base === "gh") {
      const v = checkGh(t, policy, seg);
      if (v) return v;
    }
    if (HTTP_TOOLS.includes(base)) {
      httpSegs.push(seg);
      const v = checkHttp(t.map((x) => expand(x, vars)), policy, expand(seg, vars));
      if (v) return v;
    }
  }
  return checkLoopScript(c, httpSegs, policy);
}

const HTTP_TOOLS = ["curl", "wget", "http", "https", "xh"];

/** A command's words without its redirects (`2>&1`, `> out.txt`) or a `timeout <duration>` in front. */
function withoutRedirects(t) {
  const out = [];
  for (let i = 0; i < t.length; i++) {
    if (/^(\d*|&)(>>?|<)(&\d+|&-)?$/.test(t[i])) i++;
    else if (!/^(\d*|&)(>>?|<)/.test(t[i])) out.push(t[i]);
  }
  if (["timeout", "gtimeout"].includes(path.basename(out[0] || ""))) {
    let j = 1;
    while (out[j] && out[j].startsWith("-")) j += /^-[sk]$/.test(out[j]) ? 2 : 1;
    return out.slice(j + 1);
  }
  return out;
}

/**
 * The entry of `list` (a project's heavy commands) that command words `t`
 * match, or "": the same words, the first compared by file name (`npm`,
 * `./scripts/gate.sh`), and any arguments after them when the entry ends in `*`.
 */
function heavyOf(t, list) {
  if (!list || !list.length) return "";
  const w = withoutRedirects(t);
  for (const entry of list) {
    const e = tokens(String(entry));
    const any = e[e.length - 1] === "*";
    const want = any ? e.slice(0, -1) : e;
    if (!want.length || w.length < want.length || (!any && w.length !== want.length)) continue;
    if (want.every((x, i) => (i ? x === w[i] : path.basename(x) === path.basename(w[0])))) return entry;
  }
  return "";
}

/** `~` and `$HOME`, which the shell expands and `expand` (assignments only) doesn't. */
const home = (p) => String(p).replace(/^(~|\$\{?HOME\}?)(?=\/|$)/, os.homedir());

/**
 * The files a segment writes by itself: a redirect's target (`> f`, `>>f`,
 * `2> f`; `2>&1` and a process substitution name no file) and tee's
 * arguments. Each names a file, never a folder, so checkStateWrite can judge
 * it as it judges a Write.
 */
function writeTargets(seg, t, base) {
  const s = String(seg);
  const out = [];
  for (let i = 0, q = null; i < s.length; i++) {
    const c = s[i];
    // Inside quotes a `>` is text (`node -e 'x>y'`, `echo "a > b"`), never a redirect.
    if (q) {
      if (c === q) q = null;
      else if (c === "\\" && q === '"') i++;
      continue;
    }
    if (c === "'" || c === '"') q = c;
    // Anything but `-`, `=` or another `>` may sit in front: `echo x>f` redirects too, while `a->b`, `x=>y` and `x >= 1` don't.
    if (c !== ">" || "-=>".includes(s[i - 1] || "")) continue;
    let j = s[i + 1] === ">" ? i + 2 : i + 1;
    if (s[j] === "=") continue;
    while (s[j] === " " || s[j] === "\t") j++;
    const m = /^(?:"([^"]*)"|'([^']*)'|([^\s;&|<>()"']+))/.exec(s.slice(j));
    if (m) out.push(m[1] ?? m[2] ?? m[3]);
    i = j + (m ? m[0].length : 0) - 1;
  }
  if (base === "tee") out.push(...t.slice(1).filter((a) => !a.startsWith("-")));
  return out;
}

const SHELLS = ["bash", "sh", "zsh", "dash", "ksh", "source", ".", "eval"];

/**
 * The segments of heredoc bodies fed to something other than a shell
 * (`node - <<'EOF'`, `python3 <<EOF`, `cat <<EOF`): script or text, whose `>`
 * writes nothing. A body a shell runs stays a command line.
 */
function heredocText(c) {
  const lines = String(c).split("\n");
  const out = new Set();
  for (let i = 0; i < lines.length; i++) {
    const h = /<<(-?)\s*(['"]?)([A-Za-z_][\w.-]*)\2/.exec(lines[i]);
    if (!h) continue;
    const opener = lines[i].slice(0, h.index).split(/[;&|(]/).pop();
    const shell = SHELLS.includes(path.basename(tokens(opener)[0] || ""));
    for (i++; i < lines.length && (h[1] ? lines[i].trim() : lines[i]) !== h[3]; i++) if (!shell) for (const sg of segments(lines[i])) out.add(sg);
  }
  return out;
}

const BRIDGE_BIN = path.join(__dirname, "..", "bin", "bridge");

/**
 * The command without its brief: the whole command one bin/bridge spawn
 * (one segment, no comment) whose line ends in a quoted heredoc (`<<'X'`:
 * nothing expands), its delimiter the command's last line. A brief is text,
 * whatever commands it quotes; any other shape is checked whole. Read before
 * backslash-newlines are joined: a quoted body joins none.
 */
function withoutBriefs(c) {
  const lines = String(c).split("\n");
  const t = tokens(lines[0]);
  const h = /^<<(-?)(['"])([A-Za-z_][\w.-]*)\2$/.exec(t[t.length - 1] || "");
  if (!h || t[1] !== "spawn" || path.resolve(t[0] || "/") !== BRIDGE_BIN || segments(lines[0]).length !== 1) return c;
  if (t.slice(0, -1).some((a) => a.startsWith("#") || a.startsWith("<<"))) return c;
  const end = lines.findIndex((l, k) => k > 0 && (h[1] ? l.replace(/^\t+/, "") : l) === h[3]);
  return end > 0 && lines.slice(end + 1).every((l) => !l.trim()) ? lines[0] : c;
}

/** `$NAME`/`${NAME}` replaced from assignments seen earlier on the line; unknown ones stay. */
function expand(s, vars) {
  return String(s).replace(/\$\{?([A-Za-z_]\w*)\}?/g, (m, k) => (Object.prototype.hasOwnProperty.call(vars, k) ? vars[k] : m));
}

/** Options whose next word is their value, not a URL, per tool (curl's -i and -O take none). */
const CURL_VALUE = [
  "-H", "--header", "-A", "--user-agent", "-e", "--referer", "-u", "--user", "-b", "--cookie", "-c", "--cookie-jar",
  "-o", "--output", "-w", "--write-out", "-m", "--max-time", "--connect-timeout", "-x", "--proxy", "-U", "--proxy-user",
  "-K", "--config", "-r", "--range", "-E", "--cert", "--key", "--cacert", "--capath", "--resolve", "--connect-to",
  "--retry", "--retry-delay", "--retry-max-time", "-Y", "--speed-limit", "-y", "--speed-time", "--limit-rate",
  "-z", "--time-cond", "--interface", "--dns-servers", "--output-dir", "--trace", "--trace-ascii", "--stderr",
  "--unix-socket", "--abstract-unix-socket", "-C", "--continue-at", "--max-filesize", "--max-redirs", "--oauth2-bearer",
];
const VALUE_FLAGS = {
  curl: new Set(CURL_VALUE),
  wget: new Set(["-O", "-o", "-a", "-e", "-U", "-t", "-T", "-w", "-P", "-i", "-B", "--header", "--user", "--password", "--user-agent", "--referer"]),
  http: new Set(["-a", "--auth", "-o", "--output", "--session", "--session-read-only", "--timeout", "--cert", "--cert-key", "--verify", "--proxy"]),
};
VALUE_FLAGS.https = VALUE_FLAGS.xh = VALUE_FLAGS.http;

function checkGit(t, policy, branchAt = NO_BRANCH) {
  // Skip global options, remembering -C's directory: git -C <dir> push ...
  let i = 1;
  let gitDir = "";
  while (t[i] && t[i].startsWith("-")) {
    if (t[i] === "-C") {
      gitDir = t[i + 1] || "";
      i += 2;
      continue;
    }
    i += t[i] === "-c" ? 2 : 1;
  }
  const sub = t[i];
  const args = t.slice(i + 1);
  const has = (re) => args.some((a) => re.test(a));
  const what = `git ${[sub, ...args].join(" ")}`.slice(0, 120);

  if (sub === "push") {
    // A refspec's target is its dst (src:dst, refs/heads/x, x); a bare `HEAD`
    // and no refspec at all push the current branch, resolved in the session's
    // folder. A force-push that can reach main is a hard limit (server/relay.js).
    const dst = (r) => (r.replace(/^\+/, "").split(":").pop() || "").replace(/^refs\/heads\//, "").replace(/^HEAD$/, "");
    const pushed = args.filter((a) => !a.startsWith("-")).slice(1).map(dst);
    // An explicit HEAD is the branch checked out; no refspec at all is where git would push it.
    const targets = pushed.length ? pushed.map((b) => b || branchAt(gitDir, "head")) : [branchAt(gitDir, "push")];
    // A target Bridge can't tell counts as main: it may be.
    const main = has(/^(--all|--mirror)$/) || targets.some((b) => !b || /^(main|master)$/.test(b)) ? "main" : "";
    // Deletes and prunes delete data; a force (no lease) is gated whatever the branch.
    if (has(/^(--delete|-d|--prune)$/) || has(/^:/)) return gate("destructiveGit", what, policy, { hard: "deletes" });
    if (has(/^(-f|--force|--mirror)$/) || has(/^-[a-zA-Z]*f[a-zA-Z]*$/) || has(/^\+/)) return gate("destructiveGit", what, policy, { hard: main });
    // The workflow's own rebase push: allowed unless it can reach main or master.
    if (has(/^--force-with-lease/)) return main ? gate("destructiveGit", what, policy, { hard: main }) : null;
  }
  // The rest discards work or history: deleting data.
  const discards =
    (sub === "reset" && has(/^--hard$/)) ||
    (sub === "clean" && has(/^-[a-zA-Z]*f/)) ||
    (sub === "branch" && (has(/^-[a-zA-Z]*D/) || (has(/^(--delete|-d)$/) && has(/^(--force|-f)$/)))) ||
    (sub === "worktree" && args[0] === "remove" && has(/^(--force|-f)$/)) ||
    sub === "filter-branch" ||
    sub === "filter-repo" ||
    (sub === "update-ref" && has(/^-d$/)) ||
    (sub === "stash" && ["drop", "clear"].includes(args[0]));
  return discards ? gate("destructiveGit", what, policy, { hard: "deletes" }) : null;
}

/** `gh api`'s flags that take a value: what each one tells (the method, a field that makes it a POST) or "". */
const GH_API_FLAGS = new Map([["X", "method"], ["method", "method"], ["f", "field"], ["F", "field"], ["field", "field"], ["raw-field", "field"], ["input", "input"], ...["H", "header", "q", "jq", "t", "template", "p", "preview", "hostname", "cache"].map((k) => [k, ""])]);

/** A `gh api` call's method, its field values (`input`: a body from a file), and its endpoint, read the way pflag does (`-XPUT`, `-X=PUT`, `--method=PUT`, `-iXPUT`). */
function ghApi(t) {
  const out = { method: "", fields: [], input: false, endpoint: "" };
  const take = (flag, value) => {
    const kind = GH_API_FLAGS.get(flag);
    if (kind === "method") out.method = String(value).toUpperCase();
    if (kind === "field") out.fields.push(String(value));
    if (kind === "input") out.input = true;
  };
  for (let i = t.indexOf("api") + 1; i < t.length; i++) {
    const a = t[i];
    const long = /^--([\w-]+)(?:=([\s\S]*))?$/.exec(a);
    if (long) {
      if (GH_API_FLAGS.has(long[1])) take(long[1], long[2] ?? t[++i] ?? "");
    } else if (/^-\w/.test(a)) {
      // A cluster of switches ends at the first flag that takes a value: the rest is its value.
      const j = [...a.slice(1)].findIndex((c) => GH_API_FLAGS.has(c)) + 1;
      if (j > 0) take(a[j], a.slice(j + 1).replace(/^=/, "") || t[++i] || "");
    } else if (!out.endpoint) out.endpoint = a;
  }
  return out;
}

function checkGh(t, policy, seg = "") {
  // `gh pr -R o/r merge 1` merges as surely as `gh pr merge 1`: the repo flag can sit before the command.
  const words = [];
  for (let i = 1; i < t.length; i++) {
    if (t[i] === "-R" || t[i] === "--repo") i++;
    else if (!t[i].startsWith("-")) words.push(t[i]);
  }
  const [group, verb] = words;
  const what = t.join(" ").slice(0, 140);
  const deletes = verb === "delete" ? "deletes" : "";
  if (group === "pr") {
    // A project with auto-merge on lets its sessions merge without asking;
    // an admin override (skips required checks) is a hard limit.
    const admin = t.includes("--admin") ? "admin" : "";
    if (verb === "merge" && policy.autoMerge && !admin) return null;
    if (verb === "merge") return gate("prMerge", what, policy, { hard: admin });
    if (verb === "close") return gate("prMerge", what, policy, { hard: t.some((a) => a === "-d" || a === "--delete-branch") ? "deletes" : "" });
    if (verb === "comment" || verb === "review") return gate("prComments", what, policy);
    return null; // create, edit, ready, view, checks, diff: the PR workflow
  }
  if (group === "issue" && ["create", "comment", "edit", "close", "delete", "reopen", "transfer", "lock"].includes(verb)) {
    return gate("tickets", what, policy, { hard: deletes });
  }
  if (group === "release" && ["create", "edit", "delete", "upload"].includes(verb)) return gate("otherWrites", what, policy, { hard: deletes });
  if (group === "repo" && ["create", "delete", "edit", "rename", "archive"].includes(verb)) return gate("otherWrites", what, policy, { hard: deletes });
  if (group === "api") {
    const { method, fields, input, endpoint } = ghApi(t);
    if (method ? method === "GET" || method === "HEAD" : !fields.length && !input) return null;
    // A GraphQL query's text as the line holds it: tokens split it at its spaces, the segment doesn't.
    let text = null;
    const q = seg.search(/\bquery=/);
    if (!input && q >= 0 && !/^["']?[@$]/.test(seg.slice(q + 6))) text = seg.slice(q + 6);
    // A field read from a file still shows its key (`body=@notes.md`); --input hides them all.
    const body = input ? null : fields.join("\n");
    return githubWrite(endpoint, { method: method || "POST", body, graphql: text }, what, policy);
  }
  return null;
}

/**
 * A write to GitHub's API (`gh api`, or curl or a script to api.github.com),
 * judged by endpoint as gh's own commands are: opening a PR and editing its
 * title, body or base are the PR workflow; merging and closing are prMerge;
 * review threads and conversation comments prComments; issues tickets; a
 * GraphQL call by its operation (graphqlWrite). A DELETE deletes data.
 * `body` is the request's fields as text, null when Bridge can't see them.
 */
function githubWrite(endpoint, { method = "POST", body = null, graphql = body } = {}, what, policy) {
  const ep = String(endpoint || "").replace(/^https?:\/\/[^/]+/i, "").replace(/^\/+/, "").split(/[?#]/)[0].replace(/\/+$/, "");
  const hard = method === "DELETE" ? "deletes" : "";
  if (/(^|\/)graphql$/.test(ep)) return graphqlWrite(graphql, "github", what, policy);
  if (/\/merge\b|\/merges$/.test(ep)) return gate("prMerge", what, policy, { hard });
  if (/^repos\/[^/]+\/[^/]+\/pulls(\/\d+)?$/.test(ep) && !hard) {
    // A state it sets that isn't open (or can't be read) closes the PR.
    const closes = body === null || /\bstate["']?\s*[:=]\s*(?!["']?open\b)/i.test(body);
    return /\/\d+$/.test(ep) && closes ? gate("prMerge", what, policy) : null;
  }
  if (/\/pulls\/\d+\/(comments|reviews)|\/comments\/\d+\/replies|\/pulls\/comments/.test(ep)) return gate("prComments", what, policy, { hard });
  if (/\/issues\/\d+\/comments/.test(ep)) return gate("prComments", what, policy, { hard });
  if (/\/issues/.test(ep)) return gate("tickets", what, policy, { hard });
  return gate("otherWrites", what, policy, { hard });
}

// GitHub's mutations by what they do; any other mutation is another write.
const GQL_MERGE = /^(mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest|closePullRequest|mergeBranch)$/;
const GQL_COMMENT = /^(addComment|updateIssueComment|deleteIssueComment|addPullRequestReview\w*|submitPullRequestReview|updatePullRequestReview\w*|deletePullRequestReview\w*|resolveReviewThread|unresolveReviewThread|minimizeComment|unminimizeComment|addReaction|removeReaction)$/;
const GQL_WORKFLOW = /^(createPullRequest|updatePullRequest|markPullRequestReadyForReview|convertPullRequestToDraft|requestReviews|updatePullRequestBranch)$/;

/**
 * A GraphQL call by its operation: a query reads; a mutation sorts by the
 * fields it calls (merging is prMerge, issues tickets, review threads
 * prComments, the PR's own edits the workflow). Linear's mutations are all
 * ticket writes. `text` is the document as the command holds it, null when it
 * comes from a file or a variable: then it is a write of its service's kind.
 */
function graphqlWrite(text, service, what, policy) {
  const t = text == null ? "" : String(text);
  const mutation = /\bmutation\b/.test(t);
  if (!mutation && /\bquery\b|\{/.test(t)) return null;
  // Every name called with arguments: a mutation's own fields always take them.
  const fields = mutation ? [...t.matchAll(/\b([A-Za-z_]\w*)\s*\(/g)].map((m) => m[1]).filter((f) => f !== "mutation" && f !== "query") : [];
  const hard = fields.some((f) => /^delete[A-Z]|[a-z]Delete$/.test(f)) ? "deletes" : "";
  if (service === "linear") return gate("tickets", what, policy, { hard });
  if (!fields.length) return gate("otherWrites", what, policy, { hard });
  const any = (re) => fields.some((f) => re.test(f));
  if (any(GQL_MERGE) || (any(/^updatePullRequest$/) && /\bstate\s*:\s*CLOSED\b/.test(t))) return gate("prMerge", what, policy, { hard });
  if (fields.some((f) => /Issue/.test(f) && !GQL_COMMENT.test(f))) return gate("tickets", what, policy, { hard });
  if (any(GQL_COMMENT)) return gate("prComments", what, policy, { hard });
  if (fields.some((f) => !GQL_WORKFLOW.test(f))) return gate("otherWrites", what, policy, { hard });
  return null;
}

const SERVICE_API = /^(hooks\.slack\.com\/(services|workflows|triggers)\/|([\w-]+\.)?slack\.com\/api\/|api\.linear\.app\/graphql|api\.notion\.com\/v1\/|[\w-]+\.googleapis\.com\/|api\.github\.com\/)/;
const SLACK_READ = /^(auth\.test|api\.test|search\.[\w.]+|users\.conversations|[\w.]+\.(list|info|history|replies|members|get\w*|lookup\w*))$/;
const GOOGLE_DOCS = /^(docs|sheets|slides|drive|forms|keep|tasks|calendar)\.googleapis\.com$/;

/**
 * A write to a known service's API by URL, judged by the categories its CLI
 * and MCP tools get: Slack is chat, Linear tickets, Notion and Google
 * Workspace docs (Gmail and Google Chat chat), GitHub by endpoint. `text` is
 * the request as the command holds it (null: from a file). undefined: not a
 * known service.
 */
function serviceWrite(url, { method = "POST", text = null, script = false } = {}, what, policy) {
  let u;
  try {
    u = new URL(/^[a-z][\w+.-]*:\/\//i.test(url) ? url : `https://${url}`);
  } catch {
    return undefined;
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  const p = u.pathname;
  // A script only names a URL: count it when it is one of the APIs' own endpoints.
  if (script && !SERVICE_API.test(`${host}${p}`)) return undefined;
  const hard = method === "DELETE" ? "deletes" : "";
  if (host === "hooks.slack.com") return gate("chat", what, policy, { hard });
  if (host === "slack.com" || host.endsWith(".slack.com")) {
    const m = /^\/api\/([\w.]+)/.exec(p);
    if (m && SLACK_READ.test(m[1]) && !hard) return null;
    return gate("chat", what, policy, { hard: hard || (m && /(^|\.)delete\w*$/i.test(m[1]) ? "deletes" : "") });
  }
  if (host === "api.linear.app") return graphqlWrite(text, "linear", what, policy);
  if (host === "api.notion.com") {
    if (!hard && /^\/v1\/(search|databases\/[^/]+\/query|data_sources\/[^/]+\/query)\/?$/.test(p)) return null;
    return gate("docs", what, policy, { hard });
  }
  if (/^(gmail|chat)\.googleapis\.com$/.test(host) || (host === "www.googleapis.com" && /^\/(upload\/)?gmail\//.test(p))) return gate("chat", what, policy, { hard });
  if (GOOGLE_DOCS.test(host) || (host === "www.googleapis.com" && /^\/(upload\/)?(drive|calendar)\//.test(p))) return gate("docs", what, policy, { hard });
  if (host === "api.github.com") return githubWrite(p, { method, body: text, graphql: text }, what, policy);
  return undefined;
}

/**
 * A GET to Slack's Web API that writes: its methods take their arguments in
 * the query string, so `chat.postMessage?channel=…&text=…` posts. Judged by
 * its method as a POST is; a read or a file download passes.
 */
function slackGet(url, what, policy) {
  let u;
  try {
    u = new URL(/^[a-z][\w+.-]*:\/\//i.test(url) ? url : `https://${url}`);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  const m = (host === "slack.com" || host.endsWith(".slack.com")) && /^\/api\/([\w.]+)/.exec(u.pathname);
  return m && !SLACK_READ.test(m[1]) ? gate("chat", what, policy, { hard: /(^|\.)delete\w*$/i.test(m[1]) ? "deletes" : "" }) : null;
}

/* ------------------------------------------------------- Bridge's own API */

/**
 * The writes a session may make to the dashboard: what bin/bridge sends.
 * Every other write is the app's (Settings, .env, restart, Slack replies,
 * answering an ask), or a session could relax its own policy, post to Slack
 * as you or approve its own tool calls. Each route keeps an orchestrator's
 * write to its scope by the `by` it sends (server/roster.js).
 */
const BRIDGE_WRITES = [
  /^\/api\/tasks$/,
  /^\/api\/tasks\/[^/]+\/(relaunch|plan|cleanup|merge|lane)$/,
  /^\/api\/runs$/,
  /^\/api\/runs\/[^/]+\/(followup|agent|artifact)$/,
  /^\/api\/decisions\/[^/]+$/,
  /^\/api\/tell$/,
];
/** Writes only an orchestrator session makes: `bridge archive|unarchive|stop|rename|move`, `bridge ask|todo` into your Inbox, and `bridge todo --done` ticking one off. */
const ORCHESTRATOR_WRITES = [/^\/api\/runs\/[^/]+\/(archive|stop|title|status|pin)$/, /^\/api\/inbox\/(ask|todo)$/, /^\/api\/todos\/done$/];

/**
 * Why the server refuses a write it traced to a session (server/caller.js), or
 * "": a session may use bin/bridge's routes (ORCHESTRATOR_WRITES only as an
 * orchestrator) and `/api/restart` (`npm restart` runs scripts/idle.js);
 * everything else is the app's, whatever agent the session runs on.
 */
function sessionRefusal(p, role) {
  if (BRIDGE_WRITES.some((re) => re.test(p)) || p === "/api/restart") return "";
  if (ORCHESTRATOR_WRITES.some((re) => re.test(p))) return role === "orchestrator" ? "" : `${p} is the orchestrator's: ask ${env.slackUserName} to do it from the app`;
  return `${p} is the app's: a session writes only through bin/bridge, and ${env.slackUserName} does the rest in the app`;
}
/** The calling session's role (`BRIDGE_ROLE`) and task (`BRIDGE_TASK_ID`), set per check(). */
let role = "";
let taskId = "";

const LOOP_HOST = String.raw`(?:127(?:\.\d{1,3}){0,3}|localhost|[\w.-]+\.localhost|\[::1?\]|\[::ffff:127(?:\.\d{1,3}){3}\]|\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]|0\.0\.0\.0|0)`;
const LOOP_URL = new RegExp(String.raw`^(?:(https?):\/\/)?(?:[^@\/\s]*@)?${LOOP_HOST}(?=[:/]|$)(?::(\d+))?(\/[^\s?#]*)?`, "i");
const BRIDGE_VAR = /^\$\{?BRIDGE_URL\}?(\/[^\s?#'"]*)?/;
// URLs inside a script (node -e, python -c, a heredoc); loopTarget picks the loopback ones.
const URL_IN_TEXT = new RegExp(String.raw`(?:https?:\/\/[^\s\/?#'"\x60);&|<>]+|\$\{?BRIDGE_URL\}?)(?:\/[^\s?#'"\x60);&|<>]*)?`, "gi");
// A `data` variable holding a parsed response (`data = r.json()`, `json.load(…)`) reads.
const WRITE_HINT = /\b(POST|PUT|PATCH|DELETE)\b|\bmethod\s*[:=]|\.(post|put|patch|delete)\s*\(|\bdata\s*=(?!=|\s*(await\s+)?(json\.loads?\s*\(|JSON\.parse\s*\(|[^;\n]*\.json\s*\(\s*\)))|\bbody\s*:|--data|\s-d\s/i;
// Case matters for these: urllib's positional data makes a POST (`urlopen(url, payload)`,
// `Request(url, body)`), and so does curl's -d, -F or -T quoted in a script's argv.
const CASED_HINT = /\b(urlopen|Request)\(\s*[^(),]+,\s*(?![A-Za-z_]\w*\s*=[^=]|\{)\S|["']-[dFT]["']/;
const INTERPRETER = /(^|[\s;&|(/])(node|nodejs|python[\d.]*|ruby|perl|php|deno|bun|osascript)(\s|$)/;

/** The dashboard's port(s): its .env, and the BRIDGE_URL every session gets. */
const PORTS = new Set([String(env.port)]);
try {
  const u = new URL(process.env.BRIDGE_URL);
  PORTS.add(u.port || "80");
} catch {}
/** The browser Inbox's port (server/mobile.js), on this Mac and on your network: answering there is yours alone. */
const MOBILE = String(env.mobilePort);
PORTS.add(MOBILE);

/** `s` with its host read the way curl reaches it (the URL parser agrees with getaddrinfo):
 *  2130706433, 0x7f000001 and 0177.0.0.1 are 127.0.0.1, `localhost.` is localhost. */
function canonical(s) {
  try {
    const u = new URL(/^[a-z][\w+.-]*:\/\//i.test(s) ? s : `http://${s}`);
    return `${u.protocol}//${u.hostname.replace(/\.$/, "")}${u.port ? `:${u.port}` : ""}${u.pathname}`;
  } catch {
    return "";
  }
}

/** A URL aimed at this machine, as { path, bridge }, or null. */
function loopTarget(a) {
  const s = String(a || "");
  const v = BRIDGE_VAR.exec(s);
  const m = v ? null : LOOP_URL.exec(canonical(s)) || LOOP_URL.exec(s);
  if (!v && (!m || (!m[1] && !m[2] && !m[3]))) return null;
  let p = (v ? v[1] : m[3]) || "/";
  try {
    p = new URL(p, "http://x").pathname; // the dot segments curl and the server both resolve
  } catch {}
  // `:04420` is port 4420 to curl, as to the URL parser.
  const port = v ? null : m[2] ? String(Number(m[2])) : /^https$/i.test(m[1] || "") ? "443" : "80";
  return { path: p.replace(/\/+$/, "") || "/", port, bridge: !!v || PORTS.has(port) };
}

/** A URL on any host at the browser Inbox's port (its LAN address or .local name), or null. */
function mobileTarget(a) {
  try {
    const u = new URL(canonical(String(a || "")));
    return u.port === MOBILE ? { path: u.pathname.replace(/\/+$/, "") || "/", port: MOBILE, bridge: true } : null;
  } catch {
    return null;
  }
}

/**
 * A write to a server on this machine. Bridge's own API: only what bin/bridge
 * sends. Another local server's API is an outward write (it may be a daemon
 * that acts outward).
 */
function loopWrite(target, what, policy, hard = "") {
  if (target.port === MOBILE) return deny(`${what} writes to Bridge's browser Inbox. Only ${env.slackUserName} answers or sends there; a session's writes go through bin/bridge.`);
  if (role === "task" && target.bridge && /^\/api\/runs\/[^/]+\/followup$/.test(target.path)) return deny(`${what} would message a chat as ${env.slackUserName}. A worker messages only its orchestrator: bin/bridge tell "<message>".`);
  if (BRIDGE_WRITES.some((re) => re.test(target.path))) return null;
  if (role === "orchestrator" && ORCHESTRATOR_WRITES.some((re) => re.test(target.path))) return null;
  if (target.bridge) {
    return deny(`${what} writes to Bridge's own API (${target.path}). Only the app changes settings, .env, Slack replies or answers; a session's writes go through bin/bridge.`);
  }
  if (!target.path.startsWith("/api/")) return null;
  return gate("otherWrites", what, policy, { hard });
}

const NO_BRANCH = () => "";

function checkHttp(t, policy, seg = "") {
  const base = path.basename(t[0]);
  const args = t.slice(1);
  let method = "";
  let body = false;
  // A body read from a file (or stdin) can't be judged by its text.
  let fromFile = false;
  const urls = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const m = /^(?:-X|--request=|--method=)(.+)$/.exec(a);
    if (a === "-X" || a === "--request" || a === "--method") method = args[++i] || "";
    else if (m) method = m[1];
    else if (VALUE_FLAGS[base].has(a)) i++;
    else if (/^(-d|--data[\w-]*|-F|--form[\w-]*|--json|-T|--upload-file|--post-data|--post-file|--body-data|--body-file)$/.test(a)) {
      body = true;
      if (/^(-T|--upload-file|--post-file|--body-file)$/.test(a) || /^@/.test(args[i + 1] || "")) fromFile = true;
      i++;
    } else if (/^(-d|-F|-T)./.test(a) || /^--(data[\w-]*|form[\w-]*|json|upload-file|post-data|post-file|body-data|body-file)=/.test(a)) {
      body = true;
      if (/^(-T|--upload-file|--post-file|--body-file)/.test(a) || /^(-d|-F|--[\w-]+=)@/.test(a)) fromFile = true;
    } else if (a === "--url") urls.push(args[++i] || "");
    else if (!a.startsWith("-")) urls.push(a);
  }
  if (["http", "https", "xh"].includes(base)) {
    // HTTPie: `http [METHOD] URL [items]`; `:4319/x` is localhost; a data item means POST.
    if (/^[A-Z]+$/.test(urls[0] || "")) method = urls.shift();
    if (/^:\d*\//.test(urls[0] || "")) urls[0] = `localhost${urls[0]}`;
    if (urls.slice(1).some((a) => /^[^=:\s]+(:?=|==|@)/.test(a) && !/==/.test(a))) body = true;
  }
  if (!((method && !/^(GET|HEAD|OPTIONS)$/i.test(method)) || body)) return strictest(urls.map((u) => slackGet(u, `${t[0]} GET ${u}`.slice(0, 140), policy)));
  const verb = method.toUpperCase() || "POST";
  const what = `${t[0]} ${verb} ${urls[0] || ""}`.slice(0, 140);
  const hard = verb === "DELETE" ? "deletes" : "";
  // curl sends the request to every URL it's given: each is judged, the strictest answer wins.
  return strictest(
    urls.map((u) => {
      const target = loopTarget(u) || mobileTarget(u);
      if (target) return loopWrite(target, what, policy, hard);
      // A known service's API, judged like its CLI and MCP tools.
      const v = serviceWrite(u, { method: verb, text: fromFile ? null : seg }, what, policy);
      if (v !== undefined) return v;
      // Somewhere else, or a URL held in a variable: an outward write.
      return /^(https?:\/\/|\$)/.test(u) ? gate("otherWrites", what, policy, { hard }) : null;
    }),
  );
}

/** The strictest of several verdicts: a deny, else an ask, else null. */
const strictest = (vs) => vs.find((v) => v && v.decision === "deny") || vs.find(Boolean) || null;

/**
 * A script or raw socket writing to the dashboard, or a script writing to a
 * known service's API (Slack, Linear, Notion, Google, GitHub), where no curl
 * shows the method. Other outward calls from a script aren't judged here.
 */
function checkLoopScript(c, httpSegs, policy) {
  for (const s of segments(c)) {
    const t = tokens(s);
    const base = t.length ? path.basename(t[0]) : "";
    if (!["nc", "ncat", "netcat", "socat", "telnet"].includes(base) || t.includes("-z")) continue;
    // A port is read as a number (`04420` is 4420), alone or after a colon (socat's TCP:host:port).
    const rest = ` ${t.slice(1).join(" ")} `.replace(/([\s:])0+(?=\d+[\s,])/g, "$1");
    if (new RegExp(String.raw`[\s:]${LOOP_HOST}[\s:]`, "i").test(rest) && [...PORTS].some((p) => new RegExp(String.raw`[\s:]${p}[\s,]`).test(rest))) {
      return deny(`${base} to Bridge's own port can make any request to its API. A session's writes go through bin/bridge.`);
    }
  }
  const dev = new RegExp(String.raw`/dev/(?:tcp|udp)/${LOOP_HOST}/(\d+)`, "gi");
  for (const m of c.matchAll(dev)) if (PORTS.has(String(Number(m[1])))) return deny("a /dev/tcp connection to Bridge's own port can make any request to its API. A session's writes go through bin/bridge.");
  if (!INTERPRETER.test(c)) return null;
  const writes = WRITE_HINT.test(c) || CASED_HINT.test(c);
  const verb = /\bDELETE\b|\.delete\s*\(/.test(c) ? "DELETE" : "POST";
  const verdicts = [];
  for (const m of c.matchAll(URL_IN_TEXT)) {
    if (httpSegs.some((s) => s.includes(m[0]))) continue;
    if (!writes) {
      verdicts.push(slackGet(m[0], `a script calling ${m[0]}`.slice(0, 140), policy));
      continue;
    }
    const what = `a script writing to ${m[0]}`.slice(0, 140);
    const target = loopTarget(m[0]) || mobileTarget(m[0]);
    verdicts.push(target ? loopWrite(target, what, policy, verb === "DELETE" ? "deletes" : "") : serviceWrite(m[0], { method: verb, text: c, script: true }, what, policy));
  }
  return strictest(verdicts);
}

/* ------------------------------------------------------------------- mcp */

// Tool names that only read, whatever server they come from. Extra prefixes
// for tools specific to your own MCP servers go in MCP_READ_PREFIXES (.env).
const READ_VERB = new RegExp(
  "^((" +
    "get|list|search|read|fetch|find|lookup|query|describe|inspect|view|check|analy[sz]e|aggregate|explain|estimate|summari[sz]e|rank|recommend|whoami|download|extract|validate|preview|export|discover|load|guide|ask|forecast|diff|explore|filter|pull(?!_request)|batch_get|retrieve|render|detect|wait|my|can" +
    ")(_|$)" +
    env.mcpReadPrefixes
      .filter((s) => {
        try {
          return !!new RegExp(s);
        } catch {
          return false;
        }
      })
      .map((s) => `|${s}`)
      .join("") +
    ")"
);
// Servers whose writes stay on this machine or in the user's own private space.
const LOCAL_SERVER = /^(chrome-devtools|claude-vscode|claude_ai_Claude_Docs|skl|ide)$/;

// A tool that deletes, by its name (dashes read as underscores).
const MCP_DELETE = /(^|_)(delete|destroy|drop|purge|wipe|erase|truncate)(_|$)/;

/** A name as words: camelCase split, dashes read as underscores, lower case (`ListIssues` is list_issues). */
const words = (s) =>
  String(s)
    .replace(/([a-z\d])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/-/g, "_")
    .toLowerCase();

/**
 * The services the policy knows, found in the tool's own name (`slack_send_message`),
 * a gateway's namespace (`linear__ListIssues`) or the server's name (`claude.ai
 * Gmail`), in that order: each one's writes are its category, whatever server
 * carries them. GitHub sorts its own (prMerge, prComments, tickets, the PR workflow).
 */
const MCP_SERVICES = [
  [/slack/, "chat"],
  [/(^|_)linear(_|$)/, "tickets"],
  [/notion/, "docs"],
  [/(^|_)github(_|$)/, "github"],
  [/(^|_)(gmail|google_chat)(_|$)/, "chat"],
  [/(^|_)google_(calendar|drive|docs|sheets|slides|forms|keep|tasks)(_|$)/, "docs"],
];
// What such a service's tools that only read start with, once its own name is cut off.
const SERVICE_READ = /^(get|list|search|read|fetch|find|lookup|query|retrieve|describe|view|aggregate|check|extract|download|whoami|wait|suggest)(_|$)|^(connector_search|memory_search|open_conversation|pull_request_read|issue_read|ui_get|actions_(get|list)|run_secret_scanning)$/;
// Names that start like a read but create or grant: `get_or_create_drive`, Vercel's
// `get_access_to_vercel_url` (a shareable link past deployment protection).
const NOT_READ = /(^|_)or_(create|update|upsert|insert|add|set)(_|$)|^get_access_to_/;

function checkMcp(name, input, policy) {
  const m = /^mcp__([^_].*?)__(.+)$/.exec(name);
  if (!m) return null;
  const [, server, tool] = m;
  if (LOCAL_SERVER.test(server)) return null;
  // A gateway namespaces each backend's tools (`linear__ListIssues`): the last part is the tool.
  const parts = words(tool).split(/__+/).filter(Boolean);
  const t = parts.pop() || "";
  const what = `${tool}`;
  // A request tool that multiplexes an HTTP API says its method: GET reads, DELETE deletes.
  const verb = String((input && (input.method || input.http_method || input.httpMethod)) || "").toUpperCase();
  const hard = MCP_DELETE.test(t) || verb === "DELETE" ? "deletes" : "";
  const g = (category) => gate(category, what, policy, { hard });

  // Drafts are not sent; reading is not writing.
  if (/draft/.test(t) && !/send_message$/.test(t)) return null;

  if (/^google_workspace_.*_call$/.test(t)) {
    // These multiplex reads and writes behind one tool; the method name says which.
    const method = String((input && (input.method || input.operation || input.name)) || "").toLowerCase();
    if (method && /(^|\.)(get|list|search|watch|export)$/.test(method.split(".").pop())) return null;
    return gate(/gmail|chat/.test(t) ? "chat" : "docs", what, policy, { hard: hard || (/(^|\.)delete$/.test(method) ? "deletes" : "") });
  }
  const known = (s) => MCP_SERVICES.find(([re]) => re.test(s));
  // The rest of Google Workspace's gateway (`_schema`, `export_status`) is no service write.
  const service = !/^google_workspace_/.test(t) && (known(t) || known(parts.join("__")) || known(words(server)));
  if (service) {
    const op = t.replace(/^((slack|linear|notion|github|gmail|calendar)_)+/, "");
    if (!hard && SERVICE_READ.test(op) && !NOT_READ.test(op)) return null;
    if (service[1] !== "github") return g(service[1]);
    if (/merge_pull_request/.test(op)) return g("prMerge");
    if (/reply_to_pull_request_comment|pull_request_review_write|add_comment_to_pending_review|request_copilot_review/.test(op)) return g("prComments");
    if (!hard && /create_pull_request$|update_pull_request(_branch)?$|create_branch|push_files|create_or_update_file/.test(op)) return null; // the PR workflow
    if (/issue/.test(op)) return g("tickets");
    return g("otherWrites");
  }
  if (/^(GET|HEAD|OPTIONS)$/.test(verb)) return null;
  if (/^send_|_send_|^launch_|^activate_|^deploy_|^run_modal|^manage_modal|^merge/.test(t)) return g("otherWrites");
  if (!hard && READ_VERB.test(t) && !NOT_READ.test(t)) return null;
  if (!hard && /^(execute_sql|execute_code|datadog_execute_code|depot_ci_methods|upload_get_url|upload_list|upload_get_download_url)$/.test(t)) return null;
  return g("otherWrites");
}

/* ------------------------------------------------------ Bridge's own state */

/**
 * Where a write to `p` lands: through every link, even one to a file that isn't
 * there yet, in the case the volume stores (the native realpath: a
 * case-insensitive volume's DATA is data). null when the links never end.
 */
function real(p, hops = 0) {
  if (hops > 40) return null;
  try {
    return fs.realpathSync.native(p);
  } catch {
    const dir = path.dirname(p);
    if (dir === p) return p;
    const parent = real(dir, hops + 1);
    if (parent == null) return null;
    let link = null;
    try {
      link = fs.readlinkSync(p);
    } catch {}
    return link == null ? path.join(parent, path.basename(p)) : real(path.resolve(parent, link), hops + 1);
  }
}

/**
 * Bridge's data folder holds the policy, projects (relay, auto-merge) and task
 * meta this guard reads, every chat, and the rules and memory every session is
 * given: one Write there would relax every gate. A session writes only its own
 * report, artifacts and memory proposals; the rest is the app's (and bin/bridge's).
 *
 * Asked of a Write's path and of a Bash redirect's or `tee`'s target alike,
 * against the calling session's task (`taskId`, kept per check()).
 */
function checkStateWrite(p) {
  if (!p) return null;
  const to = real(path.resolve(String(p)));
  const rel = to && path.relative(real(DATA) || DATA, to);
  // Outside the folder, or the folder itself; links that never end count as inside.
  if (to && (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel))) return null;
  if (rel && ((taskId && rel === path.join("tasks", taskId, "report.md")) || /^memory\/[^/]+\/\.proposed\/[^/]+$/.test(rel))) return null;
  // Its artifacts (`bridge artifact`): files directly in its own folder, never a dotfile.
  if (rel && taskId && path.dirname(rel) === path.join("tasks", taskId, "artifacts") && !path.basename(rel).startsWith(".")) return null;
  return deny(`${p} is Bridge's own state (settings, projects, chats, rules, memory). A session writes only its report, artifacts and memory proposals there; anything else goes through bin/bridge or ${env.slackUserName}.`);
}

/**
 * The branch a push updates when its command line doesn't name one, read
 * with `git(...args)` (trimmed stdout, "" on failure): for an explicit HEAD
 * the branch checked out; with no refspec, where git would push it
 * (`@{push}`: push.default and the upstream), and unknown ("", treated as
 * main) when the remote has push refspecs of its own. Detached: unknown.
 */
function pushBranch(git, how = "push") {
  const head = git("rev-parse", "--abbrev-ref", "HEAD");
  if (!head || head === "HEAD") return "";
  if (how === "head") return head;
  const push = git("rev-parse", "--abbrev-ref", "@{push}");
  if (push) return push.replace(/^[^/]+\//, "");
  const remote = git("config", `branch.${head}.pushRemote`) || git("config", "remote.pushDefault") || git("config", `branch.${head}.remote`) || "origin";
  return git("config", "--get-all", `remote.${remote}.push`) ? "" : head;
}

/* ----------------------------------------------------------------- entry */

/** The session's project (BRIDGE_PROJECT), read fresh per call: its automation and relay switch. */
function sessionProject(id = process.env.BRIDGE_PROJECT) {
  if (!id) return null;
  try {
    return require("./projects").get(id);
  } catch {
    return null;
  }
}

/** Whether relay covers the calling session (server/relay.js covers): its project's switch, and task meta (a worker's, never an orchestrator's). */
function sessionRelay(project, task) {
  if (!project || !project.relay || !task) return false;
  try {
    return relay.covers(require("./tasks").readMeta(task), project);
  } catch {
    return false;
  }
}

/**
 * What a call is, for whoever answers it: a protection's deny, or an outward
 * or destructive call's category. `bypass`: the session runs on "Bypass
 * permissions", so no write is held back (server/relay.js gate). `relay`:
 * relay covers the session, read from its project and task. `protect`: only
 * the protections (guard()).
 */
function check(toolName, toolInput = {}, { policy = loadPolicy(), project = sessionProject(), auto = (project && project.auto) || {}, role: who = process.env.BRIDGE_ROLE || "", task = process.env.BRIDGE_TASK_ID || "", relay: on = sessionRelay(project, task), heavy = (project && project.heavy) || [], branchAt = NO_BRANCH, bypass = false, protect = false } = {}) {
  role = who;
  taskId = task;
  policy = { ...policy, autoMerge: !!(auto && auto.merge), relay: !!on, bypass: !!bypass, protect: !!protect, heavy };
  const name = String(toolName || "");
  const input = toolInput || {};
  if (name === "Bash") return checkBash(input.command, policy, branchAt);
  if (name === "Read" || name === "Grep" || name === "NotebookRead") {
    const p = String(input.file_path || input.path || "");
    if (ENVFILE.test(p)) return deny(`reading ${path.basename(p)} prints secret values. Check key names only, never values.`);
    const glob = String(input.glob || "");
    if (name === "Grep" && /(^|[/{,])\.env/.test(glob) && !/\.env\.(example|sample|template)$/.test(glob)) return deny(`grepping ${glob} prints secret values. Check key names only, never values.`);
    return null;
  }
  if (name.startsWith("mcp__")) return checkMcp(name, input, policy);
  if (["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(name)) return checkStateWrite(input.file_path || input.notebook_path);
  return null;
}

/**
 * What the guard hook refuses before a tool call runs, in every mode: the
 * rails (printing secrets, killing by pattern, `rm -r` of a home or root)
 * Bridge's own API and data folder, and the session's project's heavy
 * commands outside the lane. null for everything else, which the session's
 * own permission mode decides. Reads no config or meta, and of the project
 * only its heavy list: nothing else changes a protection.
 */
const guard = (toolName, toolInput = {}) => check(toolName, toolInput, { policy: DEFAULT_POLICY, project: null, relay: false, heavy: (sessionProject() || {}).heavy || [], protect: true });

module.exports = { check, guard, pushBranch, sessionRefusal, segments, tokens, DEFAULT_POLICY, BRIDGE_WRITES, ORCHESTRATOR_WRITES };
