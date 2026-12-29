const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

// A fake gh, run under this node (a #! line can land on a version-manager shim).
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-accounts-")));
const GH = path.join(tmp, "gh");
fs.writeFileSync(GH, `#!/bin/sh\nexec "${process.execPath}" "${path.join(__dirname, "gh.js")}" "$@"\n`, { mode: 0o755 });
process.env.BRIDGE_GH = GH;
process.env.BRIDGE_DATA_DIR = path.join(tmp, "data");
process.env.BRIDGE_ENV_FILE = path.join(tmp, "none.env");

const accounts = require("../server/accounts");

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("lists gh's accounts and builds a commit identity on the noreply address, even when the profile shows an email", async () => {
  assert.deepEqual(await accounts.list({ refresh: true }), [
    { host: "github.com", login: "alex", active: true },
    { host: "github.com", login: "alex-work", active: false },
  ]);
  assert.deepEqual(await accounts.profile("alex"), { login: "alex", host: "github.com", name: "Alex Rivera", email: "7+alex@users.noreply.github.com" });
  assert.deepEqual(await accounts.profile("alex-work"), { login: "alex-work", host: "github.com", name: "alex-work", email: "42+alex-work@users.noreply.github.com" });
  await assert.rejects(accounts.profile("stranger"), /isn't logged in to stranger/);
  assert.equal(accounts.token("alex-work"), "tok-work");
  assert.equal(accounts.token("stranger"), "");
});

test("a session's env commits as the account and hands git its token, without the active account", async () => {
  const e = accounts.sessionEnv(await accounts.profile("alex-work"));
  assert.equal(e.GH_TOKEN, "tok-work");
  assert.deepEqual(accounts.sessionEnv(null), {});

  const repo = path.join(tmp, "repo");
  fs.mkdirSync(repo);
  const git = (args, extra = {}) => execFileSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, ...extra } }).trim();
  git(["init", "-q"]);
  git(["config", "user.name", "Global Me"]);
  git(["config", "user.email", "me@example.com"]);
  git(["config", "credential.https://github.com.helper", "store --file=/nonexistent"]);
  git(["commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "x"], e);
  assert.equal(git(["log", "-1", "--format=%an <%ae> / %cn <%ce>"]), "alex-work <42+alex-work@users.noreply.github.com> / alex-work <42+alex-work@users.noreply.github.com>");

  // git asks the fake gh (not the repo's own helper), which answers with GH_TOKEN's account.
  const cred = execFileSync("git", ["credential", "fill"], { cwd: repo, input: "protocol=https\nhost=github.com\n\n", encoding: "utf8", env: { ...process.env, ...e, GIT_TERMINAL_PROMPT: "0" } });
  assert.match(cred, /username=alex-work/);
  assert.match(cred, /password=tok-work/);
});

const remoteRepo = (name, origin) => {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["remote", "add", "origin", origin], { cwd: dir });
  return dir;
};
const effective = (dir, e, push = false) => execFileSync("git", ["remote", "get-url", ...(push ? ["--push"] : []), "origin"], { cwd: dir, encoding: "utf8", env: { ...process.env, ...e } }).trim();

test("an account gh is signed out of never falls back: sessions get a token GitHub refuses, Bridge's own commands stop", async () => {
  const ghost = { login: "ghost", host: "github.com", name: "Ghost", email: "ghost@example.com" };
  const e = accounts.sessionEnv(ghost);
  assert.equal(e.GIT_AUTHOR_EMAIL, "ghost@users.noreply.github.com", "a stored personal email is never committed");
  assert.equal(e.GH_TOKEN, "signed-out", "not gh's active account (alex)");
  const ssh = remoteRepo("ghost-ssh", "git@github.com:acme/web.git");
  assert.equal(effective(ssh, e), "https://github.com/acme/web.git", "nor your default SSH key");
  const cred = execFileSync("git", ["credential", "fill"], { cwd: ssh, input: "protocol=https\nhost=github.com\n\n", encoding: "utf8", env: { ...process.env, ...e } });
  assert.match(cred, /password=signed-out/);
  assert.doesNotMatch(cred, /tok-alex/);

  await assert.rejects(accounts.gitEnv(ghost, ssh, ["origin"]), /^Error: This project's GitHub account, ghost, isn't signed in to gh on github\.com, and Bridge won't use another one: run gh auth login/);
  await assert.rejects(accounts.ghEnv(ghost), /ghost, isn't signed in to gh/);
  // Local work goes on: a commit, or a remote on another host.
  assert.equal((await accounts.gitEnv(ghost, ssh)).GIT_AUTHOR_EMAIL, "ghost@users.noreply.github.com");
  const other = remoteRepo("ghost-gitlab", "https://gitlab.com/acme/web.git");
  assert.equal((await accounts.gitEnv(ghost, other, ["origin"])).GH_TOKEN, undefined);
  assert.deepEqual(await accounts.gitEnv(null, ssh, ["origin"]), {}, "Default: git's own settings");
});

test("Bridge's own Git commands sign in as the account, over https, or say why they can't", async () => {
  const work = await accounts.profile("alex-work");
  const https = remoteRepo("work-https", "https://github.com/acme/web.git");
  let e = await accounts.gitEnv(work, https, ["origin"]);
  assert.equal(e.GH_TOKEN, "tok-work", "the project's account, not gh's active one");
  assert.match(execFileSync("git", ["credential", "fill"], { cwd: https, input: "protocol=https\nhost=github.com\nusername=alex\n\n", encoding: "utf8", env: { ...process.env, ...e } }), /password=tok-work/);

  // GitHub's default SSH form is read as https for that command; an identity the remote names itself stays.
  const ssh = remoteRepo("work-ssh", "ssh://git@github.com/acme/web.git");
  e = await accounts.gitEnv(work, ssh, ["origin"]);
  assert.deepEqual([effective(ssh, e), effective(ssh, e, true)], ["https://github.com/acme/web.git", "https://github.com/acme/web.git"]);
  assert.equal(effective(ssh, {}), "ssh://git@github.com/acme/web.git", "the remote itself is unchanged");
  const cert = remoteRepo("work-cert", "org-123@github.com:acme/web.git");
  assert.equal(effective(cert, await accounts.gitEnv(work, cert, ["origin"])), "org-123@github.com:acme/web.git");

  // Your own pushInsteadOf back to the default key can't be honored: it says so instead of pushing with it.
  execFileSync("git", ["config", "url.git@github.com:.pushInsteadOf", "https://github.com/"], { cwd: https });
  await assert.rejects(accounts.gitEnv(work, https, ["origin"]), /^Error: origin reaches github\.com over SSH \(git@github\.com:acme\/web\.git\) with whatever key ssh offers, not as alex-work/);

  assert.deepEqual(
    ["https://github.com/a/b", "https://alex@github.com/a/b.git", "git@github.com:a/b", "ssh://git@github.com:22/a/b", "github.com:a/b", "org-1@github.com:a/b", "git@work-github:a/b", "https://gitlab.com/a/b", "/tmp/origin.git", "file:///tmp/o.git"].map((u) => accounts.transport(u, "github.com")),
    ["https", "https", "ssh", "ssh", "ssh", "", "", "", "", ""],
  );
});
