// What Bridge works out instead of asking (server/identity.js): an explicit
// .env value always wins; otherwise the facts fill in.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-identity-"));
process.env.BRIDGE_DATA_DIR = tmp;
process.env.BRIDGE_ENV_FILE = path.join(tmp, "none.env");
const id = require("../server/identity");

const facts = {
  github: { login: "octo" },
  slack: { userId: "U1", name: "Octo Cat" },
  linear: { workspace: "acme", teams: [{ key: "WEB", name: "Web" }, { key: "MOB", name: "Mobile" }] },
  path: "/Users/x/.nvm/bin:/usr/bin",
};
const fresh = (raw = {}) => ({ raw: { githubLogin: "", branchPrefix: "", slackUserName: "", extraPath: "", ...raw } });

test("facts fill what .env left empty", () => {
  const e = id.apply(fresh(), facts);
  assert.deepEqual([e.githubLogin, e.branchPrefix, e.slackUserName], ["octo", "octo", "Octo Cat"]);
  assert.ok(e.extraPath.split(":").includes("/Users/x/.nvm/bin"), "the login shell's PATH is added");
});

test("an explicit .env value is an override and always wins", () => {
  // env.js has already set extraPath from EXTRA_PATH; apply leaves it alone.
  const e = id.apply({ ...fresh({ githubLogin: "me", branchPrefix: "ar", extraPath: "/only" }), extraPath: "/only" }, facts);
  assert.deepEqual([e.githubLogin, e.branchPrefix, e.extraPath], ["me", "ar", "/only"]);
});

test("gh is the one your login shell runs: its PATH order wins over EXTRA_PATH's (a proxy's wrapper ahead of Homebrew's)", () => {
  const env = require("../server/env");
  const dir = (n) => {
    const d = path.join(tmp, n);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "gh"), "#!/bin/sh\n", { mode: 0o755 });
    return d;
  };
  const [wrapper, brew] = [dir("shims"), dir("homebrew")];
  const was = { extraPath: env.extraPath, shellPath: env.shellPath, gh: process.env.BRIDGE_GH };
  delete process.env.BRIDGE_GH;
  try {
    // An explicit EXTRA_PATH that names only Homebrew's, as an older .env does.
    Object.assign(env, { extraPath: brew, shellPath: `${wrapper}:/usr/bin:${brew}` });
    assert.equal(env.ghBin(), path.join(wrapper, "gh"));
    // Before the shell's PATH is known: EXTRA_PATH's.
    env.shellPath = "";
    assert.equal(env.ghBin(), path.join(brew, "gh"));
    id.apply(env, { path: `${wrapper}:${brew}` });
    assert.equal(env.ghBin(), path.join(wrapper, "gh"), "identity keeps the shell's PATH for it");
    process.env.BRIDGE_GH = "/fake/gh";
    assert.equal(env.ghBin(), "/fake/gh", "the tests' fake still wins");
  } finally {
    Object.assign(env, { extraPath: was.extraPath, shellPath: was.shellPath });
    if (was.gh === undefined) delete process.env.BRIDGE_GH;
    else process.env.BRIDGE_GH = was.gh;
  }
});

test("nothing known: the old defaults", () => {
  const e = id.apply(fresh(), {});
  assert.deepEqual([e.branchPrefix, e.slackUserName], ["task", "the user"]);
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
