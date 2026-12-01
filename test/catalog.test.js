// The installed-agents catalog (Settings › Agents, the composer's model
// pickers): one agent binary the OS can't run must not take the others down.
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
const works = path.join(tmp, "codex");
fs.writeFileSync(works, '#!/bin/sh\n[ "$1" = --version ] && echo "codex-cli 9.9.9"\n', { mode: 0o755 });
process.env.CLAUDE_BIN = broken;
process.env.CODEX_BIN = works;
process.env.CURSOR_AGENT_BIN = path.join(tmp, "missing-cursor");
process.env.DEVIN_BIN = path.join(tmp, "missing-devin");
const { catalog } = require("../server/agents");
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("an agent binary that can't execute counts as not installed instead of failing the catalog", async () => {
  const { agents } = await catalog({ refresh: true });
  const by = Object.fromEntries(agents.map((a) => [a.id, a]));
  assert.equal(by.claude.installed, false);
  assert.equal(by.codex.installed, true);
  assert.equal(by.codex.version, "codex-cli 9.9.9");
  assert.equal(by.cursor.installed, false);
  assert.equal(by.devin.installed, false);
});
