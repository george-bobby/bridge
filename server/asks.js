/**
 * Questions and plans a chat puts to you, in one shape whichever agent asks:
 * Claude Code's AskUserQuestion and ExitPlanMode (Codex's and Devin's arrive
 * as those, server/agents.js) and Cursor's askQuestion and createPlan.
 *
 * Lifted from a call's whole input as it arrives (stream.js), never from the
 * `raw` a step keeps, which stops at 4,000 characters: a plan runs to tens of
 * thousands, and a cut one no longer parses.
 *
 * Cursor asks nobody headless: its askQuestion comes back "skipped by the
 * user" at once and the turn goes on, and createPlan ends a plan-mode turn
 * with nothing approved. What it asked waits for you once its turn has ended
 * (`later`: jobs.defer), as one group, and your answer goes back as the next
 * turn in its session (jobs.answerAsk), once, whoever clicks first. A turn
 * that starts first (a message you typed, a relaunch) settles the group as
 * moved on: an old plan never comes back.
 *
 * A message a call would send (`message`) is lifted the same way, so its card
 * shows the whole text and its recipient, and you can edit it before it goes.
 *
 * Pure: jobs.js and stream.js read and write the run around it.
 */

const relay = require("./relay");
const { clip } = require("./text");

const QUESTIONS = new Set(["AskUserQuestion", "askQuestion"]);
const PLANS = new Set(["ExitPlanMode", "createPlan"]);
/** Cursor's: never asked live, so they wait for you once the turn has ended. */
const LATER = new Set(["askQuestion", "createPlan"]);
const MAX = { questions: 8, options: 12, question: 4000, label: 500, description: 1000, plan: 60000, answer: 4000 };

const isQuestion = (tool) => QUESTIONS.has(tool);
const isPlan = (tool) => PLANS.has(tool);
const asked = (tool) => QUESTIONS.has(tool) || PLANS.has(tool);

/**
 * A call's questions as AskUserQuestion has them, `{id, question, header,
 * options: [{id, label, description}], multiSelect}`, from Claude's own
 * shape or Cursor's (`{id, prompt, promptMarkdown, options: [{id, label}],
 * allowMultiple}`). The texts stay as the agent wrote them (Claude's answers
 * are keyed by them); an option marked recommended, however it was marked
 * (relay.marked), says so (`recommended`) with its label without the mark
 * (`plain`). None is marked unless the agent marked it.
 */
function questions(input) {
  const qs = Array.isArray(input && input.questions) ? input.questions : [];
  return qs.slice(0, MAX.questions).map((raw, n) => {
    const q = raw && typeof raw === "object" ? raw : {};
    const options = (Array.isArray(q.options) ? q.options : []).slice(0, MAX.options).map((rawOption, k) => {
      const o = rawOption && typeof rawOption === "object" ? rawOption : { label: String(rawOption || "") };
      const label = clip(String(o.label || o.text || ""), MAX.label, "…");
      const plain = relay.marked(label);
      return {
        id: String(o.id || k + 1),
        label,
        ...(o.description ? { description: clip(String(o.description), MAX.description, "…") } : {}),
        ...(plain !== null ? { plain, recommended: true } : o.recommended === true ? { recommended: true } : {}),
      };
    });
    return {
      id: String(q.id || n + 1),
      question: clip(String(q.question || q.promptMarkdown || q.prompt || ""), MAX.question, "…"),
      header: clip(String(q.header || ""), 60, "…"),
      options,
      multiSelect: !!(q.multiSelect || q.allowMultiple),
    };
  });
}

/** A plan call's plan, whole up to MAX.plan. */
const planOf = (input) => String((input && input.plan) || "");

/** A plan's title: its name when the call gives one, else its first line without the Markdown. */
function planTitle(input) {
  const named = input && (input.name || input.title);
  if (named) return clip(String(named), 160, "…");
  const first = planOf(input)
    .split("\n")
    .map((l) => l.replace(/^[\s#>*\d.)-]+/, "").trim())
    .find(Boolean);
  return first ? clip(first, 160, "…") : "";
}

/**
 * What a question or plan call puts to you, lifted from its whole input:
 * `{title, questions}` or `{title, plan, clipped}`, or null for any other call.
 */
function lift(tool, input) {
  if (isQuestion(tool)) return { title: clip(String((input && input.title) || ""), 160, "…"), questions: questions(input) };
  if (!isPlan(tool)) return null;
  const plan = planOf(input);
  return { title: planTitle(input), plan: clip(plan, MAX.plan), ...(plan.length > MAX.plan ? { clipped: true } : {}) };
}

// Where a message tool keeps its text and whom it goes to, most common first (Slack's connector: `message`, `channel_id`).
const TEXT_FIELDS = ["message", "text", "body", "content", "markdown"];
const TO_FIELDS = ["channel_id", "channel", "user_id", "user", "recipient", "to", "conversation_id"];
// Slack's own cap on a message: past it the card shows the raw call, nothing to edit.
const MESSAGE_MAX = 40000;

/**
 * An MCP call that sends a message (its tool sends, posts, replies, schedules
 * or adds a message), as its card shows it and you may edit it: `{to, thread,
 * text, field}`, `field` being the input key the text goes back in; null for
 * any other call, one with no text or recipient, text past MESSAGE_MAX, or an
 * argument the card doesn't show (a send time, cc, a subject): that one gets
 * the whole call's card, so what you approve is all you saw.
 */
function message(tool, input) {
  const m = /^mcp__.+?__(.+)$/.exec(String(tool || ""));
  if (!m || !/(send|post|reply|schedule|add_message)/i.test(m[1]) || !input || typeof input !== "object") return null;
  const field = TEXT_FIELDS.find((k) => typeof input[k] === "string" && input[k].trim());
  const key = TO_FIELDS.find((k) => input[k] && (typeof input[k] === "string" || Array.isArray(input[k])));
  if (!field || !key || input[field].length > MESSAGE_MAX) return null;
  const shown = new Set([field, key, "thread_ts", "thread_id"]);
  if (Object.keys(input).some((k) => !shown.has(k) && input[k] != null && input[k] !== false && input[k] !== "")) return null;
  const to = [].concat(input[key]).map(String).join(", ");
  return { to, thread: String(input.thread_ts || input.thread_id || ""), text: input[field], field };
}

/** A question's text on one line, for a summary or a reply. */
const oneLine = (q, n = 140) => clip(String(q || "").replace(/[`*_]/g, "").replace(/\s+/g, " ").trim(), n, "…");

/** Whether Cursor's askQuestion came back without answers: skipped, rejected or failed. */
function unanswered(step) {
  if (!step || step.ok === false) return true;
  const r = String(step.result || "").trim();
  if (!r) return true;
  try {
    const j = JSON.parse(r);
    return !(j && j.success);
  } catch {
    return /skipped|rejected/i.test(r);
  }
}

/** Calls that ask, plan or keep a list: after a plan they aren't work on it. */
const QUIET = new Set(["askQuestion", "createPlan", "TodoWrite", "todo_write", "update_plan"]);

/**
 * The createPlan a turn ends on: its last plan, with no work after it (any
 * call but a question, another plan or a to-do list; words are fine), still
 * as Cursor left it. Whatever the mode: a turn on Bypass can stop on a plan
 * too. null when it went on to build, or planned nothing.
 */
function endsOnPlan(m) {
  const steps = (m && m.steps) || [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    if (!s || s.kind !== "tool") continue;
    if (s.name === "createPlan") return s.ask && s.ask.state === "asked" ? s : null;
    if (!QUIET.has(s.name)) return null;
  }
  return null;
}

/** The steps of a message `group` is made of: `[{step, i}]`. */
const stepsOf = (m, id) => ((m && m.steps) || []).map((step, i) => ({ step, i })).filter(({ step }) => step && step.ask && step.ask.id === id);

/**
 * Cursor's questions and plan from a finished turn, as one group waiting on
 * you: every askQuestion that came back unanswered, and the turn's last
 * createPlan when it planned (`planning`) or ended on it (`endsOnPlan`, in
 * any mode); any earlier plan of the turn is cancelled as drafted over. A
 * plan it went on to build stays as it was. Marks those steps pending under
 * one id and returns the run's `pendingAsk` for them, or null when nothing waits.
 */
function defer(m, { planning = false, at = Math.floor(Date.now() / 1000) } = {}) {
  if (!m || !Array.isArray(m.steps)) return null;
  const id = `${m.id}-later`;
  const qs = m.steps.filter((s) => s && s.kind === "tool" && s.name === "askQuestion" && s.ask && s.ask.state === "asked" && unanswered(s));
  const plans = m.steps.filter((s) => s && s.kind === "tool" && s.name === "createPlan" && s.ask && s.ask.state === "asked");
  const plan = planning ? plans[plans.length - 1] || null : endsOnPlan(m);
  if (plan) for (const s of plans.slice(0, plans.indexOf(plan))) Object.assign(s.ask, { state: "cancelled", answer: "Drafted over by a later plan" });
  const group = [...qs, ...(plan ? [plan] : [])];
  if (!group.length) return null;
  for (const s of group) Object.assign(s.ask, { id, state: "pending", later: true, askedAt: at });
  const count = qs.reduce((n, s) => n + (s.ask.questions || []).length, 0);
  const first = qs.length ? (qs[0].ask.questions || [])[0] : null;
  return {
    id,
    msgId: m.id,
    tool: qs.length ? "askQuestion" : "createPlan",
    later: true,
    questions: count,
    plan: !!plan,
    summary: first ? oneLine(first.question, 120) : `review the plan${plan.ask.title ? `: ${oneLine(plan.ask.title, 100)}` : ""}`,
    askedAt: at,
  };
}

/** The group `run.pendingAsk` stands for, when it's one of Cursor's: `{p, m, steps}`, or null. */
function group(run) {
  const p = run && run.pendingAsk;
  if (!p || !p.later) return null;
  const m = (run.messages || []).find((x) => x.id === p.msgId);
  const steps = stepsOf(m, p.id);
  return m && steps.length ? { p, m, steps } : null;
}

/** Close a group's steps that are still pending: `state` with `answer` (a step's own, by `answerOf`). */
function close(g, state, answer, answerOf = null) {
  const at = Math.floor(Date.now() / 1000);
  for (const { step } of g.steps) {
    if (step.ask.state !== "pending") continue;
    Object.assign(step.ask, { state, answer: answerOf ? answerOf(step) : answer, decidedAt: at });
  }
}

/**
 * Your answer to a group as the message that resumes its session, and how
 * each step settles: `{text, label, approve, steps: [[step, state, answer]]}`.
 * Throws what's missing, so nothing is sent half-answered.
 *
 *   questions    answers keyed by question id or text (a string, or a list
 *                for a multi-select); every question needs one: none is
 *                picked for you, recommended or not
 *   plan alone   allow approves it (the chat builds); deny sends it back
 *                with what to change (`message`, required)
 *
 * With questions and a draft plan, answering is not approval: the draft is
 * set aside and the agent plans again with the answers.
 */
function reply(g, { behavior = "allow", answers = null, message = "" } = {}, { planning = false } = {}) {
  const qSteps = g.steps.filter(({ step }) => step.name === "askQuestion");
  const planStep = g.steps.find(({ step }) => step.name === "createPlan");
  const note = String(message || "").trim().slice(0, MAX.answer);
  if (qSteps.length) {
    if (behavior !== "allow") throw new Error("answer the questions, or dismiss them");
    const given = answers && typeof answers === "object" ? answers : {};
    const lines = [];
    const out = [];
    let n = 0;
    for (const { step } of qSteps) {
      const said = [];
      for (const q of step.ask.questions || []) {
        n++;
        const raw = given[q.id] !== undefined ? given[q.id] : given[q.question];
        const value = (Array.isArray(raw) ? raw : [raw])
          .map((v) => String(v == null ? "" : v).trim())
          .filter(Boolean)
          .join("; ")
          .slice(0, MAX.answer);
        if (!value) throw new Error(`answer question ${n} too: "${oneLine(q.question, 80)}"`);
        lines.push(`${n}. ${oneLine(q.question, 300)}${q.id ? ` [${q.id}]` : ""}\n   Answer: ${value.replace(/\n/g, "\n   ")}`);
        said.push(value);
      }
      out.push([step, "allowed", said.join("; ")]);
    }
    const title = qSteps[0].step.ask.title;
    const next = planStep || planning ? "Update your plan with these answers and present it again. Don't build anything until I approve the plan." : "Carry on with these answers.";
    if (planStep) out.push([planStep.step, "cancelled", "Set aside: it plans again with your answers"]);
    return { text: [`Answers to your questions${title ? ` (${oneLine(title, 100)})` : ""}:`, lines.join("\n"), note ? `Also: ${note}` : "", next].filter(Boolean).join("\n\n"), label: "answer", approve: false, steps: out };
  }
  if (!planStep) throw new Error("nothing to answer");
  if (behavior === "allow") return { text: `I approved your plan${planStep.step.ask.title ? ` "${oneLine(planStep.step.ask.title, 100)}"` : ""}. Build it now.${note ? `\n\n${note}` : ""}`, label: "plan approved", approve: true, steps: [[planStep.step, "allowed", note]] };
  if (!note) throw new Error("say what to change about the plan");
  return { text: `Change the plan before I approve it:\n\n${note}\n\nPresent the revised plan when it's ready.`, label: "plan sent back", approve: false, steps: [[planStep.step, "denied", note]] };
}

module.exports = { LATER, MAX, MESSAGE_MAX, isPlan, asked, questions, lift, message, planTitle, oneLine, unanswered, endsOnPlan, defer, group, close, reply };
