const test = require("node:test");
const assert = require("node:assert");

const adaptive = require("../server/adaptive");

const catalog = {
  agents: [
    {
      id: "claude",
      label: "Claude",
      installed: true,
      models: [
        { id: "opus", label: "Opus", hint: "For complex work", efforts: ["low", "medium", "high", "xhigh"], fast: true, alias: true },
        { id: "haiku", label: "Haiku", hint: "Fastest for quick answers", efforts: ["low", "medium", "high"], fast: false, alias: true },
      ],
    },
    {
      id: "codex",
      label: "Codex",
      installed: true,
      models: [{ id: "gpt-5.3-codex", label: "GPT-5.3 Codex", hint: "Agentic coding", efforts: ["low", "medium", "high", "xhigh", "max"], fast: true }],
    },
    { id: "cursor", label: "Cursor", installed: false, models: [{ id: "composer", label: "Composer", efforts: ["medium"], fast: true }] },
  ],
};

const now = Date.parse("2026-12-30T10:00:00Z");
const provider = (id, usedPct, resetHours = 72) => ({
  id,
  status: "ok",
  windows: [{ id: id === "claude" ? "weekly" : "secondary", label: "Weekly", short: "wk", usedPct, resetsAt: now + resetHours * 3600_000, duration: 604800 }],
});

test("adaptive difficulty is deterministic and plan mode is complex", () => {
  assert.equal(adaptive.difficultyOf("Where is the project picker?"), 0);
  assert.equal(adaptive.difficultyOf("Implement the project picker and tests."), 1);
  assert.equal(adaptive.difficultyOf("Change the architecture and migrate every stored record."), 2);
  assert.equal(adaptive.difficultyOf("Fix this.", "plan"), 2);
});

test("adaptive agent moves a complex task away from a constrained agent", () => {
  const out = adaptive.pick({
    text: "Refactor the architecture and migrate its stored data.",
    role: { mode: "adaptive-agent" },
    fallback: { agent: "claude", model: "opus" },
    catalog,
    usage: { providers: [provider("claude", 95), provider("codex", 20)] },
    now,
  });
  assert.deepEqual([out.agent, out.model, out.effort, out.fast], ["codex", "gpt-5.3-codex", "max", false]);
  assert.match(out.why, /^Complex task; 80% wk left/);
});

test("adaptive model keeps its agent but spends less when its reset is far away", () => {
  const out = adaptive.pick({
    text: "Refactor the architecture and migrate its stored data.",
    role: { mode: "adaptive-model", agent: "claude" },
    fallback: { agent: "claude", model: "opus" },
    catalog,
    usage: { providers: [provider("claude", 95)] },
    now,
  });
  assert.deepEqual([out.agent, out.model, out.effort], ["claude", "haiku", "low"]);
});

test("a soon reset keeps the stronger model and fast needs its separate opt-in", () => {
  const usage = { providers: [provider("claude", 40, 1)] };
  const base = { text: "Refactor the architecture.", fallback: { agent: "claude", model: "opus" }, catalog, usage, now };
  const off = adaptive.pick({ ...base, role: { mode: "adaptive-model", agent: "claude" } });
  const on = adaptive.pick({ ...base, role: { mode: "adaptive-model", agent: "claude", allowFast: true } });
  assert.deepEqual([off.model, off.effort, off.fast], ["opus", "xhigh", false]);
  assert.deepEqual([on.model, on.effort, on.fast], ["opus", "xhigh", true]);
});

test("a soon session reset does not hide a constrained weekly limit", () => {
  const usage = {
    providers: [
      {
        id: "claude",
        status: "ok",
        windows: [
          { id: "session", short: "5h", usedPct: 95, resetsAt: now + 3600_000, duration: 18000 },
          { id: "weekly", short: "wk", usedPct: 90, resetsAt: now + 72 * 3600_000, duration: 604800 },
        ],
      },
    ],
  };
  const out = adaptive.pick({ text: "Refactor the architecture.", role: { mode: "adaptive-model", agent: "claude" }, fallback: { agent: "claude", model: "opus" }, catalog, usage, now });
  assert.deepEqual([out.model, out.effort], ["haiku", "low"]);
  assert.match(out.why, /10% wk left, resets in 3d/);
});

test("unknown usage is neutral and an empty catalog safely uses Settings", () => {
  const out = adaptive.pick({
    text: "Implement the change.",
    role: { mode: "adaptive-agent" },
    fallback: { agent: "codex", agentModel: "gpt-5", effort: "low" },
    catalog: null,
    usage: { providers: [{ id: "codex", status: "unavailable" }] },
    now,
  });
  assert.deepEqual([out.agent, out.model, out.effort, out.fast], ["codex", "gpt-5", "medium", false]);
  assert.equal(out.why, "Standard task; capacity unknown");
});

test("a fixed agent and model's effort follows the task on every agent, among the levels its model offers", () => {
  const more = {
    agents: [
      ...catalog.agents,
      { id: "devin", label: "Devin", installed: true, models: [{ id: "swe-2-1", label: "SWE 2.1", efforts: ["low", "medium", "high", "max"], variants: [{ id: "swe-2-1-max", effort: "max" }] }] },
    ],
  };
  const at = (agent, model, text, mode = "", usage = null) => (adaptive.effortPick({ text, permissionMode: mode, agent, model, catalog: more, usage, now }) || {}).effort;
  assert.equal(at("claude", "opus", "Where is the project picker?"), "low");
  assert.equal(at("claude", "opus", "Implement the project picker."), "medium");
  assert.equal(at("claude", "opus", "Refactor the architecture."), "high", "capacity unknown: high, not max");
  assert.equal(at("claude", "opus", "Refactor the architecture.", "", { providers: [provider("claude", 10)] }), "xhigh", "plenty left: the heaviest opus offers");
  assert.equal(at("claude", "opus", "Refactor the architecture.", "", { providers: [provider("claude", 90)] }), "low", "nearly spent: lighter");
  assert.equal(at("claude", "", "Fix it.", "plan"), "high", "Claude's default model takes --effort's levels");
  assert.equal(at("codex", "gpt-5.3-codex", "Refactor the architecture.", "", { providers: [provider("codex", 10)] }), "max");
  assert.equal(at("codex", "", "Where is it?"), "low", "Codex's default: what all its models offer");
  assert.equal(at("cursor", "composer", "Where is it?"), "medium", "a model's only level");
  assert.equal(at("devin", "swe-2-1", "Implement it."), "medium");
  assert.equal(adaptive.effortPick({ text: "Implement it.", agent: "devin", model: "swe-2-1-max", catalog: more, now }), null, "a variant's id keeps the effort it encodes");
  const bare = { agents: [{ id: "claude", installed: true, models: [{ id: "opus", label: "Opus" }] }] };
  assert.equal(adaptive.effortPick({ text: "Implement it.", agent: "claude", model: "opus", catalog: bare, now }).effort, "medium", "a Claude alias without levels takes --effort's");
  assert.equal(adaptive.effortPick({ text: "Implement it.", agent: "cursor", model: "unknown", catalog: more, now }), null, "no level known, none picked");
  const out = adaptive.effortPick({ text: "Implement it.", agent: "codex", model: "gpt-5.3-codex", catalog: more, now });
  assert.equal(adaptive.event(out), "Adaptive: **Codex · GPT-5.3 Codex · Medium** — Standard task; capacity unknown");
  assert.deepEqual(adaptive.opts(out, {}), { agent: "codex", agentModel: "gpt-5.3-codex", effort: "medium" }, "fast stays Settings'");
});
