#!/usr/bin/env node
// `npm test`: every test file under a throwaway HOME, so no test (or a server
// it starts) can reach your real ~/.claude, ~/.codex or ~/.cursor, guard or no guard.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync, execFileSync } = require("child_process");

// What a session hands its tools that a test mustn't inherit: git's config
// and identity (GIT_CONFIG_COUNT/KEY_n/VALUE_n carry credential helpers and
// url rewrites), gh's account and token, and Bridge's and the agents' homes.
const SESSION = /^(GIT_|GH_)/;
const DROP = ["GITHUB_TOKEN", "GITHUB_LOGIN", "BRIDGE_WRITE_HOME", "BRIDGE_MCP_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"];

/** The tests' environment: `env` under the scratch `home`, less what a session sets. */
function testEnv(env, home) {
  const out = { ...env, HOME: home };
  for (const k of Object.keys(out)) if (SESSION.test(k) || DROP.includes(k)) delete out[k];
  return out;
}

if (require.main === module) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-test-home-")));
  const git = (k) => {
    try {
      return execFileSync("git", ["config", "--global", k], { encoding: "utf8" }).trim();
    } catch {
      return "";
    }
  };
  // Keep a commit identity: tests commit in scratch repos.
  fs.writeFileSync(path.join(home, ".gitconfig"), `[user]\n\tname = ${git("user.name") || "Bridge Test"}\n\temail = ${git("user.email") || "test@example.com"}\n[commit]\n\tgpgsign = false\n`);

  const env = testEnv(process.env, home);
  // `npm test -- test/queue.test.js …` runs only those files; other arguments go to node --test.
  const args = process.argv.slice(2);
  const picked = args.filter((a) => a.endsWith(".test.js"));
  const dir = path.join(__dirname, "..", "test");
  const files = picked.length ? picked.map((f) => path.resolve(f)) : fs.readdirSync(dir).filter((f) => f.endsWith(".test.js")).sort().map((f) => path.join(dir, f));
  // Files run side by side, one per core up to a cap: most of their time is
  // spent waiting on a stub agent, and above about eight the box's process
  // spawns (git, the stub) slow each file more than the extra lanes save. Each
  // file that starts a server takes ports from its own range (`grep -rn
  // "Math.random() \*" test/` lists them), all between 20000 and 32000: below
  // Linux's and macOS's ephemeral ports, which a `listen(0)` or an outgoing
  // connection takes.
  const lanes = Math.min(8, Math.max(2, os.availableParallelism()));
  const r = spawnSync(process.execPath, ["--test", `--test-concurrency=${lanes}`, ...args.filter((a) => !picked.includes(a)), ...files], { env, stdio: "inherit" });
  fs.rmSync(home, { recursive: true, force: true });
  process.exit(r.status == null ? 1 : r.status);
}

module.exports = { testEnv };
