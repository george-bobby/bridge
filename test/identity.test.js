// What Bridge works out instead of asking (server/identity.js): an explicit
// .env value always wins (the pipeline's picked project is the one exception:
// its github.login is the pipeline's account); otherwise the facts fill in,
// and the Linear team picked in Settings sets the issue prefix.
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
const fresh = (raw = {}) => ({ raw: { githubLogin: "", githubRepo: "", branchPrefix: "", slackUserId: "", slackUserName: "", linearWorkspace: "", linearTeam: "", linearIssuePrefix: "", targetRepo: "", productName: "", pipelineModel: "", extraPath: "", ...raw } });

test("facts fill what .env left empty", () => {
  const e = id.apply(fresh(), facts, { harness: { linearTeam: "MOB", pipelineModel: "sonnet" } });
  assert.deepEqual([e.githubLogin, e.branchPrefix, e.slackUserName, e.linearWorkspace, e.linearTeam, e.linearIssuePrefix, e.pipelineModel], ["octo", "octo", "Octo Cat", "acme", "Mobile", "MOB", "sonnet"]);
  assert.ok(e.extraPath.split(":").includes("/Users/x/.nvm/bin"), "the login shell's PATH is added");
});

test("an explicit .env value is an override and always wins", () => {
  // env.js has already set extraPath from EXTRA_PATH; apply leaves it alone.
  const e = id.apply({ ...fresh({ githubLogin: "me", branchPrefix: "ar", linearTeam: "Web", linearIssuePrefix: "WEB", extraPath: "/only" }), extraPath: "/only" }, facts, { harness: { linearTeam: "MOB" } });
  assert.deepEqual([e.githubLogin, e.branchPrefix, e.linearTeam, e.linearIssuePrefix, e.extraPath], ["me", "ar", "Web", "WEB", "/only"]);
});

test("the pipeline's picked project supplies its GitHub account and Linear team", () => {
  fs.writeFileSync(path.join(tmp, "projects.json"), JSON.stringify([{ id: "web", name: "web", path: "/repo/web", github: { login: "octo-web" }, linear: "MOB" }]));
  try {
    const e = id.apply(fresh(), facts, { harness: { pipelineProject: "web" } });
    assert.deepEqual([e.githubLogin, e.linearTeam, e.linearIssuePrefix], ["octo-web", "Mobile", "MOB"]);
    // The project's account beats even an explicit GITHUB_LOGIN; the team
    // key stays a lesser fallback that .env still overrides.
    const o = id.apply(fresh({ githubLogin: "me", linearTeam: "Web" }), facts, { harness: { pipelineProject: "web" } });
    assert.deepEqual([o.githubLogin, o.linearTeam], ["octo-web", "Web"]);
  } finally {
    fs.rmSync(path.join(tmp, "projects.json"), { force: true });
  }
});

test("a project's \"none\" pick takes it off Linear entirely", () => {
  fs.writeFileSync(path.join(tmp, "projects.json"), JSON.stringify([{ id: "web", name: "web", path: "/repo/web", linear: "none" }]));
  try {
    // Even an explicit .env LINEAR_TEAM loses to the pick: no team resolves, so
    // the rendered pipeline skill drops every ticket step.
    const e = id.apply(fresh({ linearTeam: "Web", linearIssuePrefix: "WEB" }), facts, { harness: { pipelineProject: "web" } });
    assert.deepEqual([e.linearTeam, e.linearIssuePrefix], ["", ""]);
  } finally {
    fs.rmSync(path.join(tmp, "projects.json"), { force: true });
  }
});

test("nothing known: the old defaults", () => {
  const e = id.apply(fresh(), {}, {});
  assert.deepEqual([e.branchPrefix, e.slackUserName, e.linearIssuePrefix, e.pipelineModel], ["task", "the user", "ISSUE", "opus"]);
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
