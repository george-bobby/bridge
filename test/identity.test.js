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

test("owner/name from any GitHub remote", () => {
  assert.equal(id.slugOf("git@github.com:Acme-io/web.git"), "Acme-io/web");
  assert.equal(id.slugOf("https://github.com/alex-rivera/bridge"), "alex-rivera/bridge");
  assert.equal(id.slugOf("https://gitlab.com/a/b.git"), "");
});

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

test("nothing known: the old defaults", () => {
  const e = id.apply(fresh(), {});
  assert.deepEqual([e.branchPrefix, e.slackUserName], ["task", "the user"]);
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
