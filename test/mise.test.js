const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

// A fake mise ahead of any real one, answering `bin-paths` with the node and
// pnpm folders a config would pin, only when told to skip the global config.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-mise-")));
const bin = path.join(tmp, "bin");
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, "mise"), `#!/bin/sh\n[ "$1" = bin-paths ] && [ "$MISE_GLOBAL_CONFIG_FILE" = /dev/null/mise.toml ] || exit 1\necho /mise/installs/pnpm/10.2.0\necho /mise/installs/node/22.14.0/bin\n`, { mode: 0o755 });
process.env.EXTRA_PATH = bin;
process.env.BRIDGE_DATA_DIR = path.join(tmp, "data");
process.env.BRIDGE_ENV_FILE = path.join(tmp, "none.env");

const { sessionEnv } = require("../server/session");
const env = require("../server/env");

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const run = { runId: "t-mise", project: "" };

test("a session in a repo with a mise config gets its node and pnpm ahead of PATH, from any folder in it", () => {
  const repo = path.join(tmp, "pinned");
  fs.mkdirSync(path.join(repo, "web"), { recursive: true });
  fs.writeFileSync(path.join(repo, "mise.toml"), '[tools]\nnode = "22.14.0"\npnpm = "10.2.0"\n');
  for (const dir of [repo, path.join(repo, "web")]) {
    assert.equal(sessionEnv(run, "worker", dir).PATH, `/mise/installs/pnpm/10.2.0:/mise/installs/node/22.14.0/bin:${env.childPath()}`);
  }
});

test("a session in a repo without a mise config keeps the PATH it had", () => {
  const repo = path.join(tmp, "plain");
  fs.mkdirSync(repo);
  assert.equal(sessionEnv(run, "worker", repo).PATH, env.childPath());
});
