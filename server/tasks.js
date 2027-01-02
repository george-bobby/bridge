/**
 * Tasks: the harness's source of truth, as plain files.
 *
 *   data/tasks/<id>/brief.md     what the worker was asked to do (written at spawn)
 *   data/tasks/<id>/meta.json    repo, worktree, branch, status, timestamps
 *   data/tasks/<id>/report.md    written by the worker; frontmatter `status:`
 *   data/tasks/decisions.json    questions and action requests waiting on you
 *   data/tasks/todos.json        what's left for you to do: For-you bullets, the orchestrator's to-dos, asks you dismissed
 *   data/tasks/events.log        append-only JSON lines: every outcome, ever
 *
 * A task's id is its chat's runId, so a Slack thread's task folder is
 * `data/tasks/<thread_ts>/` and a typed task's is `data/tasks/t-<stamp>-<slug>/`.
 * The chat (data/runs/<id>.json) is the transcript; the task folder is the
 * contract. A restarted server rereads these and carries on (harness.recover).
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");

const env = require("./env");
const accounts = require("./accounts");
const projects = require("./projects");
const { safeId } = require("./store");
const { readJson, writeAtomic, writeJson } = require("./text");
const { marked } = require("./relay");

const DIR = path.join(env.dataDir, "tasks");
const FILES = {
  decisions: path.join(DIR, "decisions.json"),
  todos: path.join(DIR, "todos.json"),
  events: path.join(DIR, "events.log"),
};

const REPORT_STATUSES = ["ready-for-review", "needs-input", "blocked", "pushed-follow-up"];

/* ----------------------------------------------------------------- basics */

const now = () => Math.floor(Date.now() / 1000);
const hash = (s) => crypto.createHash("sha1").update(String(s)).digest("hex").slice(0, 12);

/** At most `n` items, the oldest closed ones dropped first: an open one never goes. */
function cap(all, open, n = 500) {
  let extra = all.length - n;
  return extra > 0 ? all.filter((x) => open(x) || extra-- <= 0) : all;
}
const openDecision = (d) => d.state === "open" || d.state === "deferred";

function taskDir(id) {
  const safe = safeId(id);
  if (!safe) throw new Error(`bad task id: ${id}`);
  return path.join(DIR, safe);
}

const paths = (id) => {
  const d = taskDir(id);
  return { dir: d, brief: path.join(d, "brief.md"), meta: path.join(d, "meta.json"), report: path.join(d, "report.md") };
};

/** `t-261113-1702-fix-login-redirect`: sortable, readable, and a valid runId; `-2`, `-3` when a task has it already. */
function newTaskId(title) {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  const stamp = `${String(d.getFullYear()).slice(2)}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  const base = `t-${stamp}-${slugify(title) || "task"}`.slice(0, 76);
  let id = base;
  for (let n = 2; fs.existsSync(taskDir(id)); n++) id = `${base}-${n}`;
  return id;
}

function slugify(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .split("-")
    .slice(0, 6)
    .join("-")
    .slice(0, 40);
}

/* ------------------------------------------------------------------- meta */

function readMeta(id) {
  return readJson(paths(id).meta, null);
}

function writeMeta(id, patch) {
  const p = paths(id);
  const cur = readJson(p.meta, null) || { id, createdAt: now() };
  const next = { ...cur, ...patch, id, updatedAt: now() };
  writeJson(p.meta, next);
  return next;
}

function exists(id) {
  try {
    return fs.existsSync(paths(id).meta);
  } catch {
    return false;
  }
}

function list() {
  let names = [];
  try {
    names = fs.readdirSync(DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  return names
    .filter((d) => d.isDirectory() && safeId(d.name))
    .map((d) => readMeta(d.name))
    .filter(Boolean)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

/** The task other than `except`, not cleaned up, whose checkout is the folder `dir` (through links), if any. */
function holder(dir, except) {
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const want = real(dir);
  return list().find((t) => t.id !== except && t.worktree && t.status !== "cleaned" && real(t.worktree) === want) || null;
}

function writeBrief(id, text) {
  const p = paths(id);
  fs.mkdirSync(p.dir, { recursive: true });
  fs.writeFileSync(p.brief, String(text).endsWith("\n") ? text : `${text}\n`);
  return p.brief;
}

/* ----------------------------------------------------------------- report */

/** The report's bytes and a content hash, or null when there is none yet. */
function readReport(id) {
  try {
    const text = fs.readFileSync(paths(id).report, "utf8");
    return { text, hash: hash(text), parsed: parseReport(text) };
  } catch {
    return null;
  }
}

/** The first http(s) URL in a value: `pr: <url> (merged)` is still just the URL. */
function firstUrl(v) {
  const m = /https?:\/\/[^\s<>"'`)\]]+/.exec(String(v || ""));
  return m ? m[0].replace(/[.,;:]+$/, "") : "";
}

/**
 * A bullet that only says there's nothing to list: "None", "None left.",
 * "Nothing yet", "N/A", "No open questions", "None. (an aside)". A real item
 * that starts with one of those words ("None of the tests cover it: add
 * one?", "No blockers: should I ship it?") is kept.
 */
const NOTHING = new RegExp(
  String.raw`^(?:(?:none|nothing|n\/a)(?:\s+(?:left|yet|remaining|open|pending|outstanding|needed|required|else|here|now|for now|so far|at the moment|for you|from me|to do|to decide|to report))?` +
    String.raw`|no (?:open |more |further |new )?(?:questions?|asks?|action requests?|actions?|requests?|to-?dos?|decisions?|blockers?)(?:\s+(?:left|yet|remaining|for now|open|pending))?|-|\(none\))(?:$|[.!]$|[.:,;!]\s|\s+\()`,
  "i"
);
const nothing = (b) => {
  const t = String(b || "").replace(/[*_`]/g, "").replace(/\s+/g, " ").trim();
  return NOTHING.test(t) && !/\?\)?$/.test(t);
};

/**
 * An Open questions bullet that records what's already decided ("Settled by
 * relay: …", "Decided: …", "Relay picked A for …"), not a question: its
 * first line starts so and doesn't end asking. It asks nothing of you.
 */
const SETTLED = /^\(?(?:settled|decided|resolved|answered)\b|^relay\s+(?:picked|took|chose|answered|settled|decided)\b|^(?:(?:a |one |small |minor )+)?decisions? (?:taken|made)\b/i;
const settled = (b) => {
  const first = String(b || "").split("\n")[0].replace(/[*_`]/g, "").trim();
  const m = SETTLED.exec(first);
  // "Decided to keep the route; should I also drop v0? This blocks release." still asks.
  return !!m && !/\?/.test(first.slice(m.index + m[0].length));
};

/**
 * Whether an Open questions bullet asks something still open, so it's an
 * Inbox question: it asks (its first line has a "?", or it offers lettered
 * options), it doesn't record a decision (`settled`), no option is already
 * taken ("A) Keep them out (taken)", "(chosen)", "(done)") and the worker
 * hasn't said it went ahead ("I went with A"). A statement ("The scroll
 * warnings stay as they are."), a choice already made files nothing.
 */
const OPTION = /^(?:[-*]\s+)?\(?[A-H][).:]\s+/;
const TAKEN = /\((?:[^)]*[,;:]\s*)?(?:taken|chosen|picked|done|decided|settled|applied|went with[^)]*)\s*\)/i;
const WENT = /\b(?:I|we)(?: already)? (?:went with|took|picked|chose|have gone with)\b/i;
function asksOpen(b) {
  if (settled(b)) return false;
  const lines = String(b || "").split("\n").map((l) => l.trim()).filter(Boolean);
  const options = lines.slice(1).filter((l) => OPTION.test(l));
  if (!/\?/.test(lines[0] || "") && !options.length) return false;
  // "I went with A." took it; "I picked CSV for the first export; should the rest use JSON?" asks on.
  const went = WENT.exec(lines[0] || "");
  return !options.some((l) => TAKEN.test(l)) && !(went && !/\?/.test(lines[0].slice(went.index + went[0].length)));
}

/** A section's text before its first bullet: "None open. Relay settled both:" says what follows asks nothing. */
const lead = (s) => {
  const out = [];
  for (const l of String(s || "").split("\n")) {
    if (/^\s{0,3}(?:[-*]|\d+[.)])\s+/.test(l)) break;
    if (l.trim()) out.push(l.trim());
  }
  return out.join(" ");
};

/**
 * A For-you bullet that is a note for the orchestrator or another worker,
 * not something only you can do ("The combining worker should know …",
 * "When #142 lands, this branch needs a rebase", "Left for other areas: …",
 * "Tell me when #142 merges"): it's one of the report's Notes, never your to-do.
 */
const FOR_OTHERS = /^(?:notes?|fyi)\b|^for (?:the )?(?:orchestrator|combining worker|next worker|other workers?)\b|^left for (?:other|another|later|the next)\b|^(?:the|a|another|each|any)\s+(?:[\w-]+\s+)?workers?\b|^the orchestrator\b|^(?:tell|ping|send|message|notify|remind) me\b|^(?:(?:when|once|after|before|until|if)\b[^,]*,\s*)?this (?:branch|pr|worktree) (?:needs|should|must|will need|has to)\b|\((?:for|to) the (?:orchestrator|combining worker)\)/i;
const forOthers = (b) => FOR_OTHERS.test(String(b || "").split("\n")[0].replace(/[*_`]/g, "").trim());

/**
 * A For-you bullet that is a PR's follow-through, which the orchestrator runs
 * once relay covers the chat (harness.outcome hands it over as a note): it
 * leads with re-running or watching CI, a retry, a rebase or a merge ("CI and
 * merge: …", "Re-run the app check on #182, then merge it"), and asks nothing
 * only a person can do. A bullet that also signs in, holds a token or key,
 * installs or restarts, approves or asks someone stays yours, as does any
 * bullet that leads with something else.
 */
const FOLLOW_THROUGH = /^(?:(?:ci|checks?|merge|pr|pull request)(?:\s+(?:and|&)\s+(?:ci|checks?|merge|rebase))?\s*:|(?:re-?run|retry|re-?trigger|rebase|merge|squash[- ]merge)\b|(?:watch|wait (?:for|on)|check|monitor|answer|resolve|address|reply to)\b[^.;:]{0,80}\b(?:ci|checks?|pipelines?|builds?|workflows?|bot threads?|review threads?|review comments?))/i;
const ONLY_YOU = /(?:\b(?:sign(?:ed|s)? ?in|log ?in|login|token|api key|secrets?|passwords?|credentials?|install|restart|npm run app|settings ›|approv|code[- ]owners?|ask (?:the|a|an|your)\b|permissions?|access|invite|billing|deploy|prod(?:uction)?|backfill)|\.env|_(?:token|key|secret))/i;
const delegated = (b) => FOLLOW_THROUGH.test(String(b || "").split("\n")[0].replace(/[*_`]/g, "").trim()) && !ONLY_YOU.test(String(b || ""));

/** Something only a person can do (sign in, a token, install, restart, approve, deploy…): relay on, the only For-you bullet still yours. */
const onlyYou = (b) => ONLY_YOU.test(String(b || ""));

// Whole words only: "without spending tokens" holds no token of yours.
const ONLY_YOU_WORD = new RegExp(`${ONLY_YOU.source}\\b`, "i");
const ACTION = /^(?:run|re-?run|add|set|sign|log|install|restart|approve|rotate|renew|turn|enable|disable|open|click|merge|review|check|update|upgrade|grant|invite|ask|tell|reply|answer|decide|pick|choose|confirm|delete|remove|revoke|create|deploy|give|put|paste|copy|move|drag|try|test|visit|go|email|request|accept|pay|buy|read|look|get|make|keep|use|start|stop|send|post|file|fix|discard|drop|close|reopen)\b/i;
/** Whether any clause of a bullet tells someone to do something ("…: run gh auth login", "…, then merge it"). */
const acts = (b) => String(b || "").replace(/[*_`]/g, "").split(/[.;:!?]\s+|,?\s+then\s+|\n/).some((c) => ACTION.test(c.replace(/^[-*\d.)\s]+/, "").trim()));

/**
 * A For-you bullet that is only a heading over a list ("Decisions, recommended
 * first:" and its sub-bullets): no action itself, so never one to-do. One that
 * leads with what to do ("Add these to .env:") or needs you stays yours.
 */
function heading(b) {
  const lines = String(b || "").split("\n");
  const first = lines[0].replace(/[*_`]/g, "").trim();
  return /:$/.test(first) && lines.slice(1).some((l) => l.trim()) && !ACTION.test(first) && !ONLY_YOU_WORD.test(String(b));
}

/**
 * A For-you bullet that only tells you something ("The load average is about
 * 52 to 65 again", "The plan is in the artifact lane.html"): a statement with
 * nothing to do in it, no question and nothing only you can do. One of the
 * report's Notes, never a to-do.
 */
const FYI = /^(?:the|this|that|these|those|it|its|it's|there|a|an|i|we|my|our|both|each)\b/i;
function fyi(b) {
  const t = String(b || "").replace(/[*_`]/g, "").trim();
  return FYI.test(t) && !/\?|\b(?:you|your|please)\b/i.test(t) && !acts(t) && !ONLY_YOU_WORD.test(t);
}

/**
 * Parse the report contract.
 *
 *   ---
 *   status: ready-for-review | needs-input | blocked | pushed-follow-up
 *   pr: <url>            (any other key: kept in `fields`)
 *   ---
 *   ## TL;DR
 *   ## Summary / Changes / Verification
 *   ## Open questions      one bullet per question (see parseAsk for options)
 *   ## Action requests     one bullet per outward write wanted
 *   ## For you             one bullet per thing only the user can do
 *   ## Notes               what the orchestrator or another worker should know (never a to-do)
 *   ## Proposed commit/PR text
 *
 * Lenient on purpose: a report a worker got slightly wrong is still a report,
 * and the harness would rather relay it with `status: unknown` than drop it.
 */
function parseReport(text) {
  const src = String(text || "");
  const fields = {};
  let prUrls = [];
  let body = src;
  const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(src);
  if (fm) {
    body = src.slice(fm[0].length);
    for (const line of fm[1].split("\n")) {
      const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line.trim());
      if (m) fields[m[1].toLowerCase()] = m[2].replace(/^["']|["']$/g, "").trim();
    }
    // A note after the link ("(merged)") would make the app open a wrong page and miss the PR's state.
    if (fields.pr) {
      prUrls = (fields.pr.match(/https?:\/\/[^\s<>"'`)\],]+/g) || []).map(firstUrl);
      fields.pr = prUrls[0] || fields.pr;
    }
  }
  const sections = {};
  let cur = "_lead";
  for (const line of body.split("\n")) {
    const h = /^#{1,3}\s+(.+?)\s*$/.exec(line);
    if (h) {
      cur = h[1].toLowerCase().replace(/[^a-z0-9;/ ]/g, "").trim();
      sections[cur] = "";
      continue;
    }
    sections[cur] = (sections[cur] || "") + line + "\n";
  }
  const pick = (...names) => {
    for (const n of names) {
      const k = Object.keys(sections).find((s) => s === n || s.startsWith(n));
      if (k) return sections[k].trim();
    }
    return "";
  };
  const bullets = (s) => {
    const out = [];
    let cur = null;
    for (const line of String(s).split("\n")) {
      const m = /^\s{0,3}(?:[-*]|\d+[.)])\s+(.*)$/.exec(line);
      // An indented bullet under one (options written as a sub-list) belongs to it.
      if (m && !(cur !== null && /^\s{2,}/.test(line))) {
        if (cur) out.push(cur.trim());
        cur = m[1];
      } else if (cur !== null && line.trim()) {
        cur += "\n" + line.replace(/^\s{2,}/, "");
      }
    }
    if (cur) out.push(cur.trim());
    return out.filter((b) => !nothing(b));
  };
  const status = REPORT_STATUSES.includes(fields.status) ? fields.status : "unknown";
  return {
    status,
    fields,
    prUrls,
    tldr: pick("tldr", "tl;dr", "tl dr") || (sections._lead || "").trim().split("\n\n")[0] || "",
    // Only what's still open: a "None…" lead-in's bullets, statements and decisions already taken file nothing.
    questions: nothing(lead(pick("open questions", "questions"))) ? [] : bullets(pick("open questions", "questions")).filter(asksOpen),
    actions: bullets(pick("action requests", "actions")),
    // A heading or an FYI under For you is a note too: nothing in it is yours to do.
    yours: bullets(pick("for you")).filter((b) => !forOthers(b) && !heading(b) && !fyi(b)),
    notes: [...bullets(pick("notes")), ...bullets(pick("for you")).filter((b) => forOthers(b) || heading(b) || fyi(b))],
    sections,
  };
}

/**
 * One ask, split for the Inbox. The first line is the question; `A) …` lines
 * (or `- A) …`) are options, one may be marked recommended (relay.marked); the rest is
 * context. A one-line ask is just a question.
 */
function parseAsk(text) {
  const lines = String(text || "").split("\n").map((l) => l.trim()).filter(Boolean);
  const question = (lines.shift() || "").trim();
  const options = [];
  const detail = [];
  for (const line of lines) {
    const o = /^(?:[-*]\s+)?\(?([A-H])[).:]\s+(.+)$/.exec(line);
    if (o) {
      const label = marked(o[2]);
      options.push({ key: o[1], label: label === null ? o[2].trim() : label, recommended: label !== null });
    } else detail.push(line.replace(/^(?:why|context):\s*(\S?)/i, (_, c) => c.toUpperCase()));
  }
  return { question, detail: detail.join("\n"), options };
}

/**
 * What a chat's last reply asks you, or "": from a line that hands you
 * questions or decisions ("Decisions for you:", "## Open questions",
 * "Waiting on you:") to the end of its section, else its last paragraph when
 * a line there ends in a question mark. Code blocks and quotes don't count.
 * A chat with no report to put its questions in (imported, plain) asks this way.
 */
const FOR_YOU = /^(?:open questions?|questions? for you|decisions? for you|choices? for you|for you to decide|waiting on you|still waiting on you|needs? your (?:input|answer|call|decision|ok|approval))\b/i;
function asking(text) {
  const lines = String(text || "")
    .replace(/^ {0,3}(```|~~~)[\s\S]*?^ {0,3}\1[^\n]*$/gm, "")
    .split("\n")
    .filter((l) => !/^\s*>/.test(l))
    .map((l) => l.trimEnd());
  const bare = (l) => l.replace(/^\s*#{1,6}\s*/, "").replace(/^[*_]+|[*_]+$/g, "").trim();
  const at = lines.findLastIndex((l) => FOR_YOU.test(bare(l)) && /^(\s*#|[^:]*:|\s*[*_])/.test(l) && bare(l).length <= 200);
  if (at >= 0) {
    // A heading's section runs to the next heading as big; a label's, to the paragraph after its list.
    const level = (/^\s*(#+)/.exec(lines[at]) || [])[1];
    const item = (l) => /^\s*(?:[-*]|\d+[.)]|[A-H][).])\s|^\s{2,}\S/.test(l || "");
    const inline = /:\s*\S/.test(bare(lines[at]).replace(/\*\*|__/g, ""));
    let end = lines.length;
    for (let i = at + 1; i < lines.length; i++) {
      const h = /^\s*(#+)\s/.exec(lines[i]);
      const next = lines.slice(i + 1).find((l) => l.trim());
      if ((h && (!level || h[1].length <= level.length)) || (!level && !lines[i].trim() && (inline || (i > at + 1 && !item(next))))) {
        end = i;
        break;
      }
    }
    const head = bare(lines[at]).replace(/\*\*|__/g, "").replace(/:\s*$/, "");
    // A section that only says there's nothing ("Open questions: none", "- None left.") asks nothing.
    const said = lines.slice(at + 1, end).map((l) => l.replace(/^\s*(?:[-*]|\d+[.)])\s+/, "").trim()).filter(Boolean);
    if (said.some((l) => !nothing(l)) || (inline && !nothing(head.replace(/^[^:]*:\s*/, "")))) return [head, ...lines.slice(at + 1, end)].join("\n").trim().slice(0, 3000);
  }
  const blocks = lines.join("\n").trim().split(/\n\s*\n/);
  const last = (blocks[blocks.length - 1] || "").trim();
  if (!last.split("\n").some((l) => /\?[*_`)"'\]]*\s*$/.test(l))) return "";
  // A paragraph is one line; a list keeps its lines (parseAsk: the first is the question).
  const list = /^\s*(?:[-*]|\d+[.)])\s/m.test(last);
  return (list ? last : last.replace(/\s*\n\s*/g, " ")).slice(0, 3000);
}

/* -------------------------------------------------------------- decisions */

/**
 * One entry per thing waiting on you. `key` dedupes: the same question
 * relayed twice (a report rewritten without changing it) is one decision.
 *
 *   kind: question   a worker's open question; answering sends it back
 *         action     an outward write a worker wants; "do it" sends it back
 *         resume     a worker that died, hit a limit or ended without a report
 *   from: (none)       a worker's report, or Bridge (resume)
 *         orchestrator `bridge ask`: yours alone to answer, never relay's
 *         chat         a chat without a report (imported, plain) ended its turn asking you
 *   yours              a report's question that was your own call when filed
 *                      (relay.yours): it stays yours if your name changes
 *   heldBy             the orchestrator relay sent a report's question to: it
 *                      settles it, out of Needs you, until its turn ends
 *   state: open | deferred | answered | dismissed | superseded; `toTodos`: you
 *                      moved it to your to-dos; `by`: who settled it (auto,
 *                      orchestrator, worker; none: you)
 */
function decisions() {
  return readJson(FILES.decisions, []);
}

/** The same ask, however a rewritten report spaces or capitalises it. */
const askText = (t) => String(t || "").replace(/\s+/g, " ").trim().toLowerCase();
const sameAsk = (d, taskId, kind, text) => d.taskId === taskId && d.kind === kind && askText(d.text) === askText(text);

/**
 * File an ask. `fromReport`: a report rewritten with the same ask must not
 * file it again, and one you already answered or dismissed stays that way;
 * only an ask the report had dropped (superseded) comes back as new.
 */
function addDecision({ taskId, kind, text, key, fromReport = false, from = "", yours = false }) {
  const all = decisions();
  const k = key || `${taskId}:${kind}:${hash(askText(text))}`;
  const dup = fromReport
    ? all.find((d) => sameAsk(d, taskId, kind, text) && d.state !== "superseded")
    : all.find((d) => d.key === k && openDecision(d));
  if (dup) return { decision: dup, duplicate: true };
  const d = {
    id: `d-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
    key: k,
    taskId,
    kind,
    text: String(text).slice(0, 4000),
    ...(from ? { from } : {}),
    ...(yours ? { yours } : {}),
    state: "open",
    createdAt: now(),
  };
  all.push(d);
  writeJson(FILES.decisions, cap(all, openDecision));
  return { decision: d, duplicate: false };
}

function updateDecision(id, patch) {
  const all = decisions();
  const d = all.find((x) => x.id === id);
  if (!d) throw new Error(`no such decision: ${id}`);
  Object.assign(d, patch, { updatedAt: now() });
  writeJson(FILES.decisions, all);
  return d;
}

/** Open decisions, minus the ones deferred to a later day. */
function openDecisions() {
  const today = new Date().toISOString().slice(0, 10);
  return decisions().filter((d) => d.state === "open" || (d.state === "deferred" && (!d.deferUntil || d.deferUntil <= today)));
}

/** Relay's report questions, held for the orchestrator `by` until its turn ends. */
function holdDecisions(ids, by) {
  if (!ids.length) return;
  const all = decisions();
  for (const d of all) if (ids.includes(d.id)) d.heldBy = by;
  writeJson(FILES.decisions, all);
}

/**
 * What `by` held and left open or deferred (no `by`: every held one) is
 * yours now: `askedAt`, when it reached you, is now. Returns those.
 */
function releaseDecisions(by) {
  const all = decisions();
  const out = all.filter((d) => d.heldBy && (!by || d.heldBy === by) && openDecision(d));
  for (const d of out) {
    delete d.heldBy;
    d.askedAt = now();
  }
  if (out.length) writeJson(FILES.decisions, all);
  return out;
}

/** Close every open decision of a task, e.g. once it reports again. */
function closeTaskDecisions(taskId, kinds, state = "superseded", keep = () => false, extra = {}) {
  const all = decisions();
  let n = 0;
  for (const d of all) {
    if (d.taskId === taskId && openDecision(d) && (!kinds || kinds.includes(d.kind)) && !keep(d)) {
      Object.assign(d, extra);
      d.state = state;
      d.updatedAt = now();
      n++;
    }
  }
  if (n) writeJson(FILES.decisions, all);
  return n;
}

/* ------------------------------------------------------------------ todos */

function todos() {
  return readJson(FILES.todos, []);
}

/**
 * A to-do, kept with its text and task so it can be ticked off later: an ask
 * you dismissed in the Inbox (`kind` question or action, its `decisionId`),
 * or something only you can do (`kind` todo: a report's For-you bullet, or
 * the orchestrator's `bridge todo`). Refuses a second open one with the same
 * key rather than stacking it.
 */
function addTodo({ key, text, taskId = "", kind = "", decisionId = "" }) {
  const all = todos();
  const dup = all.find((t) => t.key === key && !t.done);
  if (dup) return { todo: dup, duplicate: true };
  const t = { key, text: String(text).slice(0, 4000), taskId, ...(kind ? { kind } : {}), ...(decisionId ? { decisionId } : {}), done: false, createdAt: now() };
  all.push(t);
  writeJson(FILES.todos, cap(all, (x) => !x.done));
  return { todo: t, duplicate: false };
}

/** Tick a to-do off; `by` who did (`you`, `orchestrator`), kept on it as it happened. */
function doneTodo(key, by = "you") {
  const all = todos();
  const t = all.find((x) => x.key === key && !x.done);
  if (!t) throw new Error(`no open to-do: ${key}`);
  t.done = true;
  t.doneAt = now();
  t.doneBy = by;
  writeJson(FILES.todos, all);
  return t;
}

function reopenTodo(key) {
  const all = todos();
  if (all.some((x) => x.key === key && !x.done)) throw new Error(`already open: ${key}`);
  const t = all.filter((x) => x.key === key && x.done && !x.dropped && !x.obsolete && !x.dismissed).sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0))[0];
  if (!t) throw new Error(`no ticked-off to-do: ${key}`);
  t.done = false;
  delete t.doneAt;
  delete t.doneBy;
  writeJson(FILES.todos, all);
  return t;
}

/** A `kind: todo` to-do's key: one per chat and text, however it's spaced. */
const todoKey = (taskId, text) => `todo:${taskId}:${hash(askText(text))}`;

/**
 * A report's For-you bullets as its chat's to-dos, kept in step as the report
 * is rewritten: a bullet it still lists stays one to-do (ticked off stays
 * ticked off), one it dropped closes (`dropped`), and only a bullet it had
 * dropped comes back as new. Returns the to-dos it filed.
 */
function reportTodos(taskId, texts) {
  const all = todos();
  // Matched by key, which the whole text makes: a long bullet's stored text is cut.
  const want = new Map(texts.map((t) => [todoKey(taskId, t), t]));
  const mine = all.filter((t) => t.taskId === taskId && t.kind === "todo" && !t.dropped);
  let changed = false;
  for (const t of mine) {
    // Ticked off already, it stays ticked off; while its report no longer lists it (`obsolete`), Undo can't bring it back.
    if (t.done && !!t.obsolete === want.has(t.key)) {
      if (want.has(t.key)) delete t.obsolete;
      else t.obsolete = true;
      changed = true;
    }
    if (t.done || want.has(t.key)) continue;
    Object.assign(t, { done: true, dropped: true, doneAt: now() });
    changed = true;
  }
  const created = [];
  for (const [key, text] of want) {
    if (mine.some((t) => t.key === key)) continue;
    const t = { key, text: String(text).slice(0, 4000), taskId, kind: "todo", done: false, createdAt: now() };
    all.push(t);
    created.push(t);
  }
  if (changed || created.length) writeJson(FILES.todos, cap(all, (x) => !x.done));
  return created;
}

/** Close every open to-do of a task, once its chat is archived, cleaned up or deleted. */
function closeTaskTodos(taskId) {
  const all = todos();
  let n = 0;
  let closed = false;
  for (const t of all) {
    if (t.taskId !== taskId || t.dismissed) continue;
    // One ticked off already is closed too, so Undo can't reopen it on an archived chat.
    if (!t.done) {
      t.done = true;
      t.doneAt = now();
      n++;
    }
    t.dismissed = true;
    closed = true;
  }
  if (closed) writeJson(FILES.todos, all);
  return n;
}

/* ----------------------------------------------------------------- events */

const EVENTS_MAX = 4e6;
let appends = 0;

function appendEvent(ev) {
  fs.mkdirSync(DIR, { recursive: true });
  const line = { at: now(), ...ev };
  fs.appendFileSync(FILES.events, JSON.stringify(line) + "\n");
  // Every read parses the whole log: keep its newest half once it gets big.
  if (++appends % 200 === 1) {
    try {
      if (fs.statSync(FILES.events).size > EVENTS_MAX) {
        const text = fs.readFileSync(FILES.events, "utf8");
        const cut = text.indexOf("\n", text.length / 2);
        // A record straddling the midpoint would leave nothing: keep the newest one whole.
        const keep = cut >= 0 && cut < text.length - 1 ? text.slice(cut + 1) : text.slice(text.lastIndexOf("\n", text.length - 2) + 1);
        writeAtomic(FILES.events, keep);
      }
    } catch {}
  }
  return line;
}

function readEvents({ since = 0, limit = 200 } = {}) {
  let text = "";
  try {
    text = fs.readFileSync(FILES.events, "utf8");
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      const e = JSON.parse(line);
      if ((e.at || 0) >= since) out.push(e);
    } catch {}
  }
  return out.slice(-limit);
}

/** "3h" / "45m" / "2d" -> seconds ago as a unix timestamp. */
function parseSince(s) {
  const m = /^(\d+)\s*([mhd])$/.exec(String(s || "").trim());
  if (!m) return now() - 8 * 3600;
  return now() - Number(m[1]) * { m: 60, h: 3600, d: 86400 }[m[2]];
}

/* -------------------------------------------------------------- worktrees */

function git(args, cwd, timeout = 60000, extra = {}) {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, timeout, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, ...extra } }, (err, stdout, stderr) => {
      if (err) reject(new Error(`git ${args.join(" ")}: ${String(stderr || err.message).trim().split("\n").slice(-2).join(" ")}`));
      else resolve(String(stdout).trim());
    });
  });
}

async function defaultBranch(repo) {
  try {
    const ref = await git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], repo);
    return ref.replace(/^origin\//, "");
  } catch {
    for (const b of ["main", "master"]) {
      try {
        await git(["rev-parse", "--verify", "--quiet", b], repo);
        return b;
      } catch {}
    }
    return "main";
  }
}

/** Where `repo`'s worktrees go: its project's folder in Bridge's worktrees folder (projects.WORKTREES). */
function worktreeRoot(repo) {
  const dir = path.resolve(repo);
  return projects.worktrees(projects.withRoot().find((p) => !p.root && p.path === dir) || dir);
}

/**
 * A worktree's folder name: the branch without its leading `user/`, one
 * level deep (`alex/fix-login` → `fix-login`, `a/b/c` → `b-c`).
 */
function worktreeName(branch) {
  const parts = String(branch || "").split("/").filter(Boolean);
  return (parts.length > 1 ? parts.slice(1) : parts).join("-");
}

const branchExists = (repo, branch) => git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], repo).then(() => true, () => false);

/**
 * Validate everything, then make the worktree at `<bridge>/worktrees/<project>/<name>`.
 * Validation first so a bad spawn fails before it leaves a half-made branch
 * behind. `unique` (a branch Bridge named): a taken branch or folder moves
 * both on to `-2`, `-3`…; a branch the caller named must be free, and only
 * its folder gets the suffix. checkWorktree is the validation alone, for a
 * caller that answers before the fetch and `git worktree add`.
 */
async function checkWorktree({ repo, branch, from: pick = "", unique = false }) {
  if (!repo || !path.isAbsolute(repo) || !fs.existsSync(path.join(repo, ".git"))) {
    throw new Error(`not a git checkout: ${repo}`);
  }
  if (!/^[A-Za-z0-9._/-]{1,120}$/.test(branch) || branch.includes("..") || branch.endsWith("/") || branch.startsWith("-")) {
    throw new Error(`bad branch name: ${branch}`);
  }
  await git(["check-ref-format", "--branch", branch], repo);
  if (!unique && (await branchExists(repo, branch))) throw new Error(`branch already exists: ${branch}`);
  if (!worktreeName(branch)) throw new Error(`bad branch name: ${branch}`);
  // The base: the default branch unless the task picked another, local
  // (`feature`) or remote-tracking (`upstream/feature`).
  const picked = String(pick || "").trim();
  if (picked) {
    if (picked.startsWith("-")) throw new Error(`bad base branch: ${picked}`);
    await git(["check-ref-format", "--allow-onelevel", `refs/heads/${picked}`], repo).catch(() => {
      throw new Error(`bad base branch: ${picked}`);
    });
  }
  const remotes = picked ? (await git(["remote"], repo).catch(() => "")).split("\n").filter(Boolean) : [];
  const remote = remotes.find((r) => picked.startsWith(`${r}/`)) || "";
  const base = picked ? (remote ? picked.slice(remote.length + 1) : picked) : await defaultBranch(repo);
  if (!base || base.startsWith("-")) throw new Error(`bad base branch: ${picked || base}`);
  return { base, via: remote || "origin", picked };
}

// `checked`: checkWorktree's answer, when the caller ran it first.
async function createWorktree(where, checked = null) {
  const { base, via, picked } = checked || (await checkWorktree(where));
  const { repo, branch, unique = false } = where;
  let from = picked || base;
  // As the repo's project's GitHub account: one gh can't sign in as stops
  // here with the reason, rather than fetching as another or going stale.
  const as = await accounts.gitEnv((projects.get(projects.of({}, { repo })) || {}).github, repo, [via]);
  // Fresh base: fetch it, and branch from the remote copy so a stale local
  // copy never leaks into the task. No remote (scratch repos) or a branch
  // that only exists here: branch from what was picked, if it's there.
  try {
    await git(["fetch", "--quiet", "--", via, base], repo, 120000, as);
    from = `${via}/${base}`;
  } catch {
    if (picked) await git(["rev-parse", "--verify", "--quiet", `${from}^{commit}`], repo).catch(() => {
      throw new Error(`no branch called ${picked}`);
    });
  }
  return { ...(await addWorktree(repo, branch, from, unique)), base, from };
}

/** The first free `<bridge>/worktrees/<project>/<name>` (and, `unique`, branch), made on `from`; .worktreeinclude copied in. */
async function addWorktree(repo, branch, from, unique) {
  const root = worktreeRoot(repo);
  let dir = "";
  let name = branch;
  for (let n = 1; n <= 50 && !dir; n++) {
    const tail = n > 1 ? `-${n}` : "";
    const b = unique ? `${branch}${tail}` : branch;
    const d = path.join(root, `${worktreeName(branch)}${tail}`);
    if (fs.existsSync(d)) continue;
    // A short name like "fix" can also be a namespace (fix/sidebar).
    // Avoid reusing a fetched branch even when there's no local copy.
    if (unique && (await git(["for-each-ref", "--count=1", "--format=%(refname)", `refs/heads/${b}`, `refs/remotes/*/${b}`], repo))) continue;
    [dir, name] = [d, b];
  }
  if (!dir) throw new Error(`no free worktree folder for ${branch} in ${root}`);
  fs.mkdirSync(root, { recursive: true });
  await git(["worktree", "add", "--quiet", "-b", name, dir, from], repo, 120000);
  return { worktree: dir, branch: name, copied: await copyIncludes(repo, dir) };
}

/** A fork's worktree: a new branch (`-2`, `-3` when taken) at `commit`, laid out like createWorktree's. */
async function forkWorktree({ repo, branch, commit }) {
  if (!repo || !path.isAbsolute(repo) || !fs.existsSync(path.join(repo, ".git"))) throw new Error(`not a git checkout: ${repo}`);
  await git(["check-ref-format", "--branch", branch], repo);
  if (!worktreeName(branch)) throw new Error(`bad branch name: ${branch}`);
  const at = await git(["rev-parse", "--verify", "--quiet", `${commit}^{commit}`], repo);
  return addWorktree(repo, branch, at, true);
}

/** `git worktree list` of the checkout at `dir` (any of its worktrees): `[{path, branch, head, main, detached?, prunable?}]`, the main checkout first. */
async function worktreeList(dir) {
  if (!dir || !fs.existsSync(path.join(dir, ".git"))) return [];
  const out = await git(["worktree", "list", "--porcelain"], dir).catch(() => "");
  const worktrees = [];
  let cur = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) worktrees.push((cur = { path: line.slice(9), branch: "", head: "", main: worktrees.length === 0 }));
    else if (cur && line.startsWith("branch ")) cur.branch = line.slice(7).replace(/^refs\/heads\//, "");
    else if (cur && line.startsWith("HEAD ")) cur.head = line.slice(5, 12);
    else if (cur && line === "detached") cur.detached = true;
    else if (cur && line.startsWith("prunable")) cur.prunable = true;
  }
  return worktrees;
}

/**
 * A repo's branches (local and remote, newest first) and its worktrees,
 * for the New task picker: start from any branch, or work in the main
 * checkout or an existing worktree.
 */
async function branches(repo) {
  if (!repo || !path.isAbsolute(repo) || !fs.existsSync(path.join(repo, ".git"))) throw new Error(`not a git checkout: ${repo}`);
  const [def, current, refs, worktrees] = await Promise.all([
    defaultBranch(repo),
    git(["rev-parse", "--abbrev-ref", "HEAD"], repo).catch(() => ""),
    git(["for-each-ref", "--sort=-committerdate", "--count=400", "--format=%(refname)%09%(committerdate:unix)%09%(subject)", "refs/heads", "refs/remotes"], repo).catch(() => ""),
    worktreeList(repo),
  ]);
  const inTree = new Map(worktrees.map((w) => [w.branch, w.path]));
  const list = [];
  const seen = new Set();
  for (const line of refs.split("\n").filter(Boolean)) {
    const [ref, when, subject] = line.split("\t");
    const remote = ref.startsWith("refs/remotes/");
    const name = ref.replace(/^refs\/(heads|remotes)\//, "");
    // GitHub's merge-queue refs are machinery, not branches anyone starts from.
    if (remote && (name.endsWith("/HEAD") || !name.includes("/") || /\/gh-readonly-queue\//.test(`/${name}`))) continue;
    // origin's copy of a local branch is the same choice; other remotes' aren't.
    const short = remote ? name.replace(/^[^/]+\//, "") : name;
    if (remote && name.startsWith("origin/") && seen.has(short)) continue;
    if (!remote) seen.add(name);
    list.push({ name, remote, date: Number(when) || 0, subject: String(subject || "").slice(0, 120), worktree: remote ? "" : inTree.get(name) || "", default: short === def });
  }
  return { repo, default: def, current, branches: list, worktrees: worktrees.filter((w) => !w.prunable).map((w) => ({ ...w, name: path.basename(w.path) })) };
}

/** Is anything from `root` down to `file` (inclusive) a symlink, or does
 *  `file` already exist? Missing pieces are fine: they get created. */
function linkOnPath(root, file) {
  let cur = root;
  for (const part of path.relative(root, file).split(path.sep)) {
    cur = path.join(cur, part);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch {
      return false;
    }
    if (st.isSymbolicLink() || cur === file) return true;
  }
  return false;
}

/**
 * `.worktreeinclude` at the repo root lists, in .gitignore syntax, the
 * untracked files a fresh worktree needs and git won't bring (`.env`, local
 * certs, `.claude/settings.local.json`). Each match is copied from the main
 * checkout into the new worktree. Files only: a pattern naming a directory
 * copies what's in it, never a symlink out of the repo.
 */
async function copyIncludes(repo, dir) {
  const list = path.join(repo, ".worktreeinclude");
  if (!fs.existsSync(list)) return 0;
  const out = await git(["ls-files", "-z", "--others", "--ignored", `--exclude-from=${list}`], repo).catch(() => "");
  let n = 0;
  for (const rel of out.split("\0").filter(Boolean).slice(0, 500)) {
    const src = path.join(repo, rel);
    const dst = path.join(dir, rel);
    if (!src.startsWith(repo + path.sep) || !dst.startsWith(dir + path.sep)) continue;
    try {
      if (!fs.lstatSync(src).isFile()) continue;
      // Never write through a link: the destination and every folder between
      // it and the worktree must be real (a tracked symlink could point out).
      if (linkOnPath(dir, dst)) continue;
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
      n++;
    } catch {}
  }
  return n;
}

/**
 * What cleanup would lose. `dirty` is uncommitted changes; `unpushed` is
 * commits on the branch that no remote branch holds. Either one makes
 * cleanup refuse without --force.
 */
async function inspectWorktree(dir) {
  if (!dir || !fs.existsSync(dir)) return { exists: false, dirty: false, unpushed: 0 };
  const status = await git(["status", "--porcelain"], dir).catch(() => "");
  let unpushed = 0;
  try {
    const out = await git(["rev-list", "--count", "HEAD", "--not", "--remotes"], dir);
    unpushed = Number(out) || 0;
  } catch {}
  // A branch with no remote at all, but also no commits of its own, loses
  // nothing; one with commits and no remote is exactly the case to refuse.
  return { exists: true, dirty: !!status, dirtyFiles: status.split("\n").filter(Boolean).length, unpushed };
}

/**
 * Whether `dir` is the top of a linked worktree (`git worktree add`): never a
 * main checkout, a folder inside one or a plain folder. Git's registration
 * must point back here (`<common>/worktrees/<name>/gitdir`): a copied .git
 * file makes git read another worktree's state, not this folder one.
 */
async function linkedWorktree(dir) {
  if (!dir || !path.isAbsolute(dir) || !fs.existsSync(dir)) return false;
  const [top, own, common] = (await git(["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"], dir).catch(() => "")).split("\n");
  try {
    const here = fs.realpathSync(dir);
    const back = path.resolve(own, fs.readFileSync(path.join(own, "gitdir"), "utf8").trim());
    return fs.realpathSync(top) === here && fs.realpathSync(path.dirname(own)) === fs.realpathSync(path.join(common, "worktrees")) && fs.realpathSync(path.dirname(back)) === here;
  } catch {
    return false;
  }
}

/** PIDs of processes whose cwd is inside `dir`, via lsof. Exact PIDs only. */
function pidsInside(dir) {
  return new Promise((resolve) => {
    execFile("lsof", ["-a", "-d", "cwd", "-F", "pn", "-u", String(process.getuid())], { timeout: 15000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      const pids = [];
      let pid = null;
      for (const line of String(stdout || "").split("\n")) {
        if (line.startsWith("p")) pid = Number(line.slice(1));
        else if (line.startsWith("n") && pid) {
          const n = line.slice(1);
          if ((n === dir || n.startsWith(dir + "/")) && pid !== process.pid) pids.push(pid);
        }
      }
      resolve([...new Set(pids)]);
    });
  });
}

function removeWorktree({ repo, worktree, force }) {
  return new Promise((resolve, reject) => {
    execFile("git", ["worktree", "remove", ...(force ? ["--force"] : []), "--", worktree], { cwd: repo, timeout: 300000 }, (err, _out, stderr) => {
      if (!err) return resolve();
      const why = String(stderr || "").trim().split("\n").pop().replace(/^(error|fatal): /, "");
      reject(new Error(err.killed ? `deleting ${worktree} took over 5 minutes` : why || err.message));
    });
  });
}

/** A task's title from its brief: the first line that says something, not a
 *  pasted file path (a screenshot dropped in ahead of the ask) or the app's
 *  `[Attached image…: path]` line. Only files: "Attached image" / "Attached file". */
const PATH_LINE = /^["']?(?:file:\/\/|~\/|\/)\S.*\.[A-Za-z0-9]{1,5}["']?$/;
const ATTACHED = /^\[(Attached (image|file)|Referenced session)\b.*\]$/;
const fileLine = (l) => PATH_LINE.test(l) || ATTACHED.test(l);
/** The first line written: not a file, a bare path or a heading's #s; "" when there is none. */
function firstLine(text) {
  return (String(text || "").split("\n").map((l) => l.trim().replace(/^#+\s*/, "")).find((l) => l && !fileLine(l)) || "").slice(0, 80).trim();
}
function titleFrom(text) {
  const pick = firstLine(text);
  if (pick) return pick;
  const lines = String(text || "").split("\n").map((l) => l.trim().replace(/^#+\s*/, "")).filter(Boolean);
  if (lines.some((l) => /^\[Attached image/.test(l))) return "Attached image";
  return lines.length ? "Attached file" : "task";
}

module.exports = {
  cap,
  firstUrl,
  firstLine,
  titleFrom,
  DIR,
  paths,
  newTaskId,
  slugify,
  readMeta,
  writeMeta,
  exists,
  list,
  holder,
  writeBrief,
  readReport,
  parseReport,
  parseAsk,
  askText,
  asking,
  delegated,
  onlyYou,
  nothing,
  decisions,
  addDecision,
  updateDecision,
  holdDecisions,
  releaseDecisions,
  openDecisions,
  closeTaskDecisions,
  todos,
  addTodo,
  todoKey,
  reportTodos,
  doneTodo,
  reopenTodo,
  closeTaskTodos,
  appendEvent,
  readEvents,
  parseSince,
  git,
  checkWorktree,
  createWorktree,
  branches,
  worktreeList,
  copyIncludes,
  inspectWorktree,
  linkedWorktree,
  pidsInside,
  removeWorktree,
  forkWorktree,
};
