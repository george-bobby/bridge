// The installed-agents catalog (Settings › Agents, the composer's model
// pickers): one agent binary the OS can't run must not take the others down;
// Cursor's and Devin's per-effort, per-speed model ids fold into one row per
// model; and a chat's effort and fast mode reach each CLI its own way.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-catalog-"));
process.env.BRIDGE_DATA_DIR = tmp;
process.env.BRIDGE_ENV_FILE = path.join(tmp, "none.env");
process.env.EXTRA_PATH = tmp;
// A broken npm install of Claude Code leaves a shebang-less placeholder; on
// macOS execve rejects it and execFile throws ENOEXEC synchronously (glibc
// falls back to /bin/sh instead), so the throw is reproduced here.
const broken = path.join(tmp, "claude");
const cp = require("child_process");
const execFile = cp.execFile;
cp.execFile = (bin, ...rest) => {
  if (bin === broken) throw Object.assign(new Error("spawn ENOEXEC"), { code: "ENOEXEC", errno: -8, syscall: "spawn" });
  return execFile(bin, ...rest);
};
/** A stand-in CLI: its version, and `out` for the listing command. */
const fake = (name, version, listing, out) => {
  const file = path.join(tmp, name);
  fs.writeFileSync(path.join(tmp, `${name}.out`), typeof out === "string" ? out : JSON.stringify(out));
  fs.writeFileSync(file, `#!/bin/sh\n[ "$1" = --version ] && echo "${version}" && exit 0\n[ "$*" = "${listing}" ] && cat "${file}.out"\n`, { mode: 0o755 });
  return file;
};
const level = (...efforts) => efforts.map((effort) => ({ effort }));
process.env.CLAUDE_BIN = broken;
process.env.CODEX_BIN = fake("codex", "codex-cli 9.9.9", "debug models", {
  models: [
    { slug: "gpt-a", display_name: "GPT-A", description: "The quick one", default_reasoning_level: "medium", supported_reasoning_levels: level("low", "medium", "high", "max", "ultra"), visibility: "list", service_tiers: [{ id: "priority", name: "Fast", description: "2x speed" }], context_window: 272000, max_context_window: 872000 },
    { slug: "gpt-b", display_name: "GPT-B", default_reasoning_level: "low", supported_reasoning_levels: level("low", "medium"), visibility: "list", service_tiers: [] },
    { slug: "gpt-hidden", visibility: "hide", supported_reasoning_levels: [] },
  ],
});
process.env.CURSOR_AGENT_BIN = fake(
  "cursor-agent",
  "2026.12.10",
  "--list-models",
  [
    "Available models",
    "",
    "auto - Auto (default)",
    "gpt-5.3-codex-low - Codex 5.3 Low",
    "gpt-5.3-codex-low-fast - Codex 5.3 Low Fast",
    "gpt-5.3-codex - Codex 5.3",
    "gpt-5.3-codex-fast - Codex 5.3 Fast",
    "gpt-5.3-codex-xhigh - Codex 5.3 Extra High",
    "claude-opus-5-5-low - Claude Opus 5.5 1M Low",
    "claude-opus-5-5-medium - Claude Opus 5.5 1M",
    "claude-opus-5-5-max - Claude Opus 5.5 1M Max",
    "claude-opus-5-5-max-fast - Claude Opus 5.5 1M Max Fast",
    "claude-4.6-sonnet-medium-thinking - Claude Sonnet 4.6 1M Thinking",
    "claude-4.6-sonnet-high-thinking - Claude Sonnet 4.6 1M High Thinking",
    "grok-4.7-low-fast - Grok 4.7 Low Fast\u200b\u200b",
    "grok-4.7-low - Grok 4.7 Low",
    "",
    "Tip: use --model <id> (or /model <id> in interactive mode) to switch.",
  ].join("\n"),
);
const v = (model_uid, label, max_context_tokens = 262144) => ({ model_uid, label, cost_tier: "Med cost", max_context_tokens });
process.env.DEVIN_BIN = fake("devin", "devin 3000.18.2", "models list --format json", {
  families: [
    { family_label: "SWE-2.1", family_uid: "swe-2-1", slug: "swe-2.1", variants: [v("swe-2-1-medium", "SWE-2.1 Medium"), v("swe-2-1", "SWE-2.1"), v("swe-2-1-high", "SWE-2.1 High"), v("swe-2-1-medium-lightning", "SWE-2.1 Ultrafast Medium"), v("swe-2-1-lightning", "SWE-2.1 Ultrafast")] },
    { family_label: "GPT-6 Sol", family_uid: "gpt-6-sol", slug: "gpt-6-sol", variants: [v("gpt-6-sol-medium", "GPT-6 Sol Medium Thinking"), v("gpt-6-sol-none", "GPT-6 Sol No Thinking"), v("gpt-6-sol-none-priority", "GPT-6 Sol No Thinking Fast")] },
    { family_label: "GLM-5.2", family_uid: "glm-5.2", slug: "glm-5.2", variants: [v("glm-5-2", "GLM-5.2 High", 200000), v("glm-5-2-max", "GLM-5.2 Max", 200000), v("glm-5-2-1m", "GLM-5.2 High 1M", 1000000), v("glm-5-2-max-1m", "GLM-5.2 Max 1M", 1000000)] },
    { family_label: "Fusion", family_uid: "fusion", slug: "fusion", variants: [v("fusion-claude-opus-5-5-high-sidekick-gpt-6-luna-high", "Fusion (Claude Opus 5.5 High + GPT-6 Luna High Thinking)"), v("fusion-claude-opus-5-5-high-fast-sidekick-gpt-6-luna-high-priority", "Fusion (Claude Opus 5.5 High Fast + GPT-6 Luna High Thinking Fast)")] },
  ],
});
const { catalog, tune, command, adapter, checkModel } = require("../server/agents");
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const row = (agents, agent, id) => agents.find((a) => a.id === agent).models.find((m) => m.id === id);
const brief = (m) => m && { label: m.label, efforts: m.efforts, effort: m.effort, fast: m.fast };

test("an agent binary that can't execute counts as not installed instead of failing the catalog", async () => {
  const { agents } = await catalog({ refresh: true });
  const by = Object.fromEntries(agents.map((a) => [a.id, a]));
  assert.equal(by.claude.installed, false);
  assert.equal(by.codex.installed, true);
  assert.equal(by.codex.version, "codex-cli 9.9.9");
  assert.equal(by.cursor.installed, true);
  assert.equal(by.devin.installed, true);
});

test("Codex models carry their levels, default level and fast tier", async () => {
  const { agents } = await catalog();
  assert.deepEqual(agents.find((a) => a.id === "codex").models.map((m) => m.id), ["gpt-a", "gpt-b"], "hidden ones stay out");
  assert.deepEqual(brief(row(agents, "codex", "gpt-a")), { label: "GPT-A", efforts: ["low", "medium", "high", "max", "ultra"], effort: "medium", fast: true });
  assert.equal(row(agents, "codex", "gpt-a").tier, "priority");
  assert.equal(row(agents, "codex", "gpt-b").fast, false);
});

test("Cursor's and Devin's effort and speed variants fold into one row per model", async () => {
  const { agents } = await catalog();
  assert.deepEqual(agents.find((a) => a.id === "cursor").models.map((m) => m.id), ["auto", "gpt-5.3-codex", "claude-opus-5-5-medium", "claude-4.6-sonnet-medium-thinking", "grok-4.7-low"]);
  // The id without a level is Cursor's default, medium; its row runs it.
  assert.deepEqual(brief(row(agents, "cursor", "gpt-5.3-codex")), { label: "Codex 5.3", efforts: ["low", "medium", "xhigh"], effort: "medium", fast: true });
  assert.deepEqual(brief(row(agents, "cursor", "claude-opus-5-5-medium")), { label: "Claude Opus 5.5 1M", efforts: ["low", "medium", "max"], effort: "medium", fast: true });
  assert.deepEqual(brief(row(agents, "cursor", "claude-4.6-sonnet-medium-thinking")), { label: "Claude Sonnet 4.6 1M Thinking", efforts: ["medium", "high"], effort: "medium", fast: false });
  assert.deepEqual(brief(row(agents, "cursor", "grok-4.7-low")), { label: "Grok 4.7", efforts: ["low"], effort: "low", fast: true }, "zero-width characters in a label are dropped");
  assert.deepEqual(brief(row(agents, "cursor", "auto")), { label: "Auto", efforts: [], effort: "", fast: false });

  assert.deepEqual(agents.find((a) => a.id === "devin").models.map((m) => m.id), ["swe-2.1", "gpt-6-sol", "glm-5.2", "fusion-claude-opus-5-5-high-sidekick-gpt-6-luna-high"]);
  // A family runs by its own name; Devin's default is the variant it lists first.
  assert.deepEqual(brief(row(agents, "devin", "swe-2.1")), { label: "SWE-2.1", efforts: ["medium", "high"], effort: "medium", fast: true });
  assert.equal(row(agents, "devin", "swe-2.1").hint, "Med cost · 262k context");
  assert.deepEqual(brief(row(agents, "devin", "gpt-6-sol")), { label: "GPT-6 Sol", efforts: ["none", "medium"], effort: "medium", fast: true });
  assert.deepEqual(brief(row(agents, "devin", "glm-5.2")), { label: "GLM-5.2", efforts: ["high", "max"], effort: "high", fast: false });
  assert.deepEqual(row(agents, "devin", "glm-5.2").windows, [200000, 1000000], "its 1M variants are the same model in a longer window");
  assert.equal(row(agents, "devin", "glm-5.2").hint, "Med cost · 1M context", "the largest it offers");
  assert.equal(row(agents, "devin", "swe-2.1").windows, undefined, "one window: nothing to choose");
  assert.deepEqual(row(agents, "codex", "gpt-a").windows, [272000, 872000], "Codex's standard window and the long one");
  assert.equal(row(agents, "codex", "gpt-b").windows, undefined);
  assert.deepEqual(brief(row(agents, "devin", "fusion-claude-opus-5-5-high-sidekick-gpt-6-luna-high")), { label: "Fusion (Claude Opus 5.5 + GPT-6 Luna High Thinking)", efforts: ["high"], effort: "high", fast: true }, "a fusion's sidekick speeds up with its lead");
});

test("a chat's effort and fast mode reach each agent its own way", async () => {
  await catalog();
  const t = (agent, model, effort = "", fast = false) => tune(agent, { model, effort, fast });
  // Claude (not listed here): any level `claude --effort` takes, fast as asked.
  assert.deepEqual(t("claude", "opus[1m]", "ultra", true), { model: "opus[1m]", effort: "max", fast: true, tier: "", window: 0 });
  // Codex: the nearest level the model offers; the fast tier where it has one.
  assert.deepEqual(t("codex", "gpt-a", "ultra", true), { model: "gpt-a", effort: "ultra", fast: true, tier: "priority", window: 872000 }, "its long context by default");
  assert.deepEqual(t("codex", "gpt-a", "none"), { model: "gpt-a", effort: "low", fast: false, tier: "", window: 872000 }, "below its lightest: its lightest");
  assert.equal(tune("codex", { model: "gpt-a", window: "standard" }).window, 272000);
  assert.deepEqual(t("codex", "gpt-b", "ultra", true), { model: "gpt-b", effort: "medium", fast: false, tier: "", window: 0 });
  assert.deepEqual(t("codex", "", "max", true), { model: "", effort: "medium", fast: false, tier: "", window: 0 }, "Codex's own default: what every model offers");
  assert.equal(t("codex", "gpt-hidden", "high").effort, "high", "a model it doesn't list keeps the level asked");
  // Cursor and Devin: the variant's own id.
  assert.deepEqual(t("cursor", "claude-opus-5-5-medium", "max", true), { model: "claude-opus-5-5-max-fast", effort: "max", fast: true, tier: "", window: 0 });
  assert.equal(t("cursor", "claude-opus-5-5-medium", "high", true).model, "claude-opus-5-5-medium", "no fast variant at that level: standard speed");
  assert.equal(t("cursor", "claude-opus-5-5-medium").model, "claude-opus-5-5-medium");
  assert.equal(t("cursor", "gpt-5.3-codex", "", true).model, "gpt-5.3-codex-fast");
  assert.equal(t("cursor", "claude-opus-5-5-max", "low", true).model, "claude-opus-5-5-max", "a variant picked by its own id runs as it is");
  assert.deepEqual(t("cursor", "", "high", true), { model: "", effort: "", fast: false, tier: "", window: 0 }, "Cursor's own default has no variants to pick");
  assert.equal(t("devin", "swe-2.1").model, "swe-2.1");
  assert.equal(t("devin", "swe-2.1", "", true).model, "swe-2-1-medium-lightning");
  assert.equal(t("devin", "swe-2.1", "high", true).model, "swe-2-1-high");
  assert.equal(t("devin", "gpt-6-sol", "none", true).model, "gpt-6-sol-none-priority");
  assert.equal(t("devin", "gpt-6-sol", "ultra").model, "gpt-6-sol-medium");
  assert.equal(t("devin", "glm-5.2").model, "glm-5-2-1m", "its largest window by default");
  assert.equal(t("devin", "glm-5.2", "max").model, "glm-5-2-max-1m");
  assert.equal(tune("devin", { model: "glm-5.2", effort: "max", window: "standard" }).model, "glm-5-2-max");
  assert.equal(tune("devin", { model: "glm-5.2", window: "standard" }).window, 200000);
  assert.equal(t("devin", "glm-5-2", "max").model, "glm-5-2", "a variant named by its own id runs as it is");

  const argv = (agent, o) => command(agent, { workdir: tmp, permissionMode: "bypassPermissions", ...tune(agent, o) }).args;
  // Codex takes them on its app server's turn/start.
  const turn = (o) => {
    const sent = [];
    const ad = adapter("codex", { send: (m) => sent.push(m), workdir: tmp, permissionMode: "bypassPermissions", ...tune("codex", o) });
    const answer = (result) => ad.line(JSON.stringify({ jsonrpc: "2.0", id: sent.filter((m) => m.id != null).at(-1).id, result }));
    ad.prompt("Go.");
    answer({});
    answer({ thread: { id: "th1" } });
    return sent.at(-1).params;
  };
  const codex = turn({ model: "gpt-a", effort: "max", fast: true });
  assert.deepEqual([codex.model, codex.effort, codex.serviceTier], ["gpt-a", "max", "priority"]);
  assert.deepEqual(argv("codex", { model: "gpt-a" }), ["app-server", "-c", "model_context_window=872000"], "Codex's window is its process's config");
  assert.deepEqual(argv("codex", { model: "gpt-b" }), ["app-server"]);
  assert.equal(turn({ model: "gpt-b", fast: true }).serviceTier, undefined, "no fast tier listed: none asked");
  const cursor = argv("cursor", { model: "claude-opus-5-5-medium", effort: "max", fast: true });
  assert.equal(cursor[cursor.indexOf("--model") + 1], "claude-opus-5-5-max-fast");
  const devin = argv("devin", { model: "swe-2.1", fast: true });
  assert.equal(devin[devin.indexOf("--model") + 1], "swe-2-1-medium-lightning");
});

test("a Cursor turn's window is what Cursor's model list calls the id that ran, not its stream's shorter name", async () => {
  await catalog();
  const window = (model, shown) => {
    const ad = adapter("cursor", { model });
    ad.line(JSON.stringify({ type: "system", subtype: "init", session_id: "c1", model: shown }));
    const end = ad.line(JSON.stringify({ type: "result", subtype: "success", result: "", usage: {} })).at(-1);
    return Object.values(end.modelUsage || {}).map((m) => m.contextWindow)[0] || 0;
  };
  assert.equal(window("claude-opus-5-5-max-fast", "Claude Opus 5.5"), 1000000, "listed as Claude Opus 5.5 1M Max Fast");
  assert.equal(window("gpt-5.3-codex-low", "Codex 5.3"), 200000);
  assert.equal(window("", "Claude Sonnet 4.6 1M Thinking"), 1000000, "Cursor's own default: the stream's name is all there is");
  assert.equal(window("auto", "Auto"), 0, "Auto runs whichever model it picks: no window to claim");
});

test("a model a worker is pinned to must be one its agent lists: a model's id or a variant's, else refused with the ones it has", async () => {
  await catalog();
  assert.equal(await checkModel("devin", "swe-2.1"), "swe-2.1");
  assert.equal(await checkModel("devin", "swe-2-1-high"), "swe-2-1-high", "a variant by its own id");
  assert.equal(await checkModel("cursor", "claude-opus-5-5-max-fast"), "claude-opus-5-5-max-fast");
  assert.equal(await checkModel("codex", "gpt-a"), "gpt-a");
  // Devin's `--model` would quietly fall back to the default on any of these.
  await assert.rejects(checkModel("devin", "swe-9"), { message: 'Devin has no model "swe-9". Its models: swe-2.1, gpt-6-sol, glm-5.2, fusion-claude-opus-5-5-high-sidekick-gpt-6-luna-high' });
  assert.equal(await checkModel("devin", "glm-5-2-1m"), "glm-5-2-1m", "a window's variant by its own id");
  assert.equal(await checkModel("devin", "fusion-claude-opus-5-5-high-sidekick-gpt-6-luna-high"), "fusion-claude-opus-5-5-high-sidekick-gpt-6-luna-high");
  await assert.rejects(checkModel("codex", "gpt-hidden"), /Codex has no model "gpt-hidden". Its models: gpt-a, gpt-b$/, "one it hides isn't offered");
  await assert.rejects(checkModel("claude", "opus"), /Claude lists no models here, so "opus" can't be checked/, "an agent that can't run checks nothing");
});
