const test = require("node:test");
const assert = require("node:assert");
const { spawnSync, execFile } = require("child_process");
const path = require("path");

// A scratch data folder: the real projects' relay switches must not leak in.
process.env.BRIDGE_DATA_DIR = require("fs").mkdtempSync(path.join(require("os").tmpdir(), "bridge-policy-"));
const { check, pushBranch, DEFAULT_POLICY } = require("../server/policy");

// No role: not the BRIDGE_ROLE of a session running these tests.
const P = { policy: { ...DEFAULT_POLICY }, auto: {}, relay: false, role: "" };
const bash = (command) => check("Bash", { command }, P);
const verdict = (command) => (bash(command) || { decision: "pass" }).decision;

test("kill: exact PIDs pass, everything else is denied", () => {
  for (const ok of ["kill 12345", "kill -9 12345", "kill -TERM 12345 12346", "kill -s KILL 4242", "kill -l", "lsof -t -iTCP:4319"]) {
    assert.equal(verdict(ok), "pass", ok);
  }
  for (const bad of [
    "pkill -f node",
    "killall Finder",
    "kill 0",
    "kill -9 -1",
    "kill -- -4242",
    "kill $PID",
    "kill $(lsof -t -iTCP:4319)",
    "kill `cat pid`",
    "lsof -t -i:3000 | xargs kill -9",
    "sudo pkill node",
    "kill %1",
    "cd /tmp && pkill -f vite",
  ]) {
    assert.equal(verdict(bad), "deny", bad);
  }
});

test("heavy commands: a project's run only in the lane, matched by their words; the lane's command is checked as its own", () => {
  const BIN = path.join(__dirname, "..", "bin", "bridge");
  const heavy = (command, list = ["npm test", "./scripts/gate.sh *"]) => check("Bash", { command }, { ...P, heavy: list });
  for (const bad of ["npm test", "cd app && npm test 2>&1 | tail -5", "FOO=1 npm test > /tmp/out.txt", "timeout 900 npm test", "scripts/gate.sh --all", "sh -c 'npm test'", "/opt/homebrew/bin/npm test"]) {
    const v = heavy(bad);
    assert.equal(v && v.decision, "deny", bad);
  }
  assert.match(heavy("cd app && npm test 2>&1").reason, new RegExp(`heavy list: run it in the heavy lane.*: ${BIN.replace(/[/.]/g, "\\$&")} lane -- npm test$`));
  for (const ok of ["npm test -- test/lane.test.js", "npm run lint", "npm testing", `${BIN} lane -- npm test`, `${BIN} lane --label gate -- ./scripts/gate.sh --all`, `node ${BIN} lane -- "npm test && npm run lint"`, `bridge lane -- sh -c 'npm test'`]) {
    assert.equal(heavy(ok), null, ok);
  }
  assert.equal(heavy("npm test", []), null, "no list, nothing refused");
  // The lane runs its command: the protections still read it.
  for (const bad of [`${BIN} lane -- cat .env`, `${BIN} lane -- "pkill -f node"`, `bridge lane -- sh -c 'printenv'`]) assert.equal((heavy(bad) || {}).decision, "deny", bad);
});

test("kill: a redirection after the PID is not a target", () => {
  for (const ok of ["kill 4242 2>/dev/null", "kill 4242 2>&1", "kill -9 4242 > /dev/null", "kill 4242 &>/dev/null"]) assert.equal(verdict(ok), "pass", ok);
  for (const bad of ["kill $(cat pid) 2>/dev/null", "kill node 2>/dev/null"]) assert.equal(verdict(bad), "deny", bad);
});

test("secrets: env dumps, process argv and .env reads are denied", () => {
  for (const bad of ["env", "env | grep TOKEN", "printenv", "printenv GITHUB_TOKEN", "export -p", "set", "ps aux", "ps -ef", "ps -o pid,args", "pgrep -fl node", "cat .env", "grep KEY ../.env.local", "gh auth token", "doppler secrets"]) {
    assert.equal(verdict(bad), "deny", bad);
  }
  for (const ok of ["env FOO=1 node x.js", "echo ${#GITHUB_TOKEN}", "ps -o pid=,comm= -p 123", "pgrep node", "cat .env.example", "sed -n 's/=.*//p' .env", "GH_TOKEN=$(gh auth token --user me) gh pr view 1", "doppler secrets --only-names"]) {
    assert.equal(verdict(ok), "pass", ok);
  }
  assert.equal(check("Read", { file_path: "/x/repo/.env" }, P).decision, "deny");
  assert.equal(check("Read", { file_path: "/x/repo/.env.example" }, P), null);
  for (const bad of ["while read l; do echo $l; done <.env", "cat < .env.local", "base64 .env"]) assert.equal(verdict(bad), "deny", bad);
  assert.equal(verdict("sed -n 's/=.*//p' < .env"), "pass");
  assert.equal(check("Grep", { pattern: "TOKEN", glob: "**/.env*" }, P).decision, "deny");
  assert.equal(check("Grep", { pattern: "TOKEN", glob: ".env.example" }, P), null);
});

test("a backslash-newline doesn't split a command", () => {
  assert.equal(verdict("git push \\\n  --force origin main"), "ask");
});

test("destructive git asks; ordinary git passes", () => {
  for (const ask of ["git push --force", "git push -f origin x", "git push --force-with-lease", "git push origin +main", "git push origin :old", "git reset --hard origin/main", "git clean -fdx", "git branch -D feat", "git -C /r worktree remove --force /w", "git stash drop"]) {
    assert.equal(verdict(ask), "ask", ask);
  }
  for (const ok of ["git push -u origin feat", "git push", "git reset HEAD~1", "git branch -d merged", "git worktree remove /w", "git status", "git commit -m 'fix: kill the flake'"]) {
    assert.equal(verdict(ok), "pass", ok);
  }
});

test("force-with-lease to a non-main branch passes; main, --all and the unknown ask", () => {
  const at = (c, o) => (check("Bash", { command: c }, o) || { decision: "pass" }).decision;
  const feat = { policy: { ...DEFAULT_POLICY }, branchAt: () => "alex/feat-x" };
  // Explicit non-main targets pass without needing the branch lookup.
  for (const ok of ["git push --force-with-lease origin feat", "git push --force-with-lease origin HEAD:feat", "git push --force-with-lease=feat:abc123 origin feat", "git push --force-with-lease origin feat dev"]) {
    assert.equal(verdict(ok), "pass", ok);
  }
  // Anything that can reach main or master still asks, refspec or not.
  for (const ask of ["git push --force-with-lease origin main", "git push --force-with-lease origin HEAD:main", "git push --force-with-lease origin feat:master", "git push --force-with-lease origin refs/heads/main", "git push --force-with-lease --all origin", "git push --force-with-lease", "git push --force-with-lease origin HEAD"]) {
    assert.equal(verdict(ask), "ask", ask);
  }
  // A bare lease and a bare HEAD push the session's current branch.
  for (const ok of ["git push --force-with-lease", "git push --force-with-lease origin", "git push --force-with-lease origin HEAD", "cd repo && git push --force-with-lease", "git -C repo push --force-with-lease"]) {
    assert.equal(at(ok, feat), "pass", ok);
  }
  for (const b of ["main", "master"]) {
    assert.equal(at("git push --force-with-lease", { policy: { ...DEFAULT_POLICY }, branchAt: () => b }), "ask", `current branch ${b}`);
  }
  // The -C or cd directory decides which branch is resolved.
  const byDir = (d) => (d === "/repo" ? "feat" : "main");
  const dirOpts = { policy: { ...DEFAULT_POLICY }, branchAt: byDir };
  assert.equal(at("git -C /repo push --force-with-lease", dirOpts), "pass");
  assert.equal(at("cd /repo && git push --force-with-lease", dirOpts), "pass");
  assert.equal(at("cd /repo && git -C ../main push --force-with-lease", { policy: { ...DEFAULT_POLICY }, branchAt: (d) => (d === "/main" ? "main" : "feat") }), "ask");
  // A variable holding the target resolves like the URL ones do.
  assert.equal(verdict("B=main; git push --force-with-lease origin $B"), "ask");
  // Plain force, +/-refspecs and deletes stay gated whatever the branch.
  for (const ask of ["git push -f origin feat", "git push --force origin feat", "git push --force --force-with-lease origin feat", "git push origin +feat", "git push --force-with-lease --delete origin feat"]) {
    assert.equal(verdict(ask), "ask", ask);
  }
});

test("destructive git inside substitutions, shells, eval and wrappers still asks", () => {
  for (const ask of ['echo "$(git push --force origin main)"', 'echo "`git reset --hard`"', 'x="$(git branch -D feat)"', 'bash -c "git push --force"', "sh -lc 'git clean -fdx'", 'eval "git stash drop"', "env FOO=1 git push --force", "xargs -n 1 git branch -D", "nice -n 5 git reset --hard"]) {
    assert.equal(verdict(ask), "ask", ask);
  }
  assert.equal(check("Bash", { command: "env FOO=1" }, P).decision, "deny", "assignments only still dump the environment");
  assert.equal(check("Bash", { command: 'bash -c "cat .env"' }, P).decision, "deny");
  for (const ok of ['git commit -m "fix (scope): $(date)"', 'echo "a; b"', "env FOO=1 node test.js"]) assert.equal(verdict(ok), "pass", ok);
});

test("Bridge's own API: a session writes only what bin/bridge sends; reads pass", () => {
  const port = require("../server/env").port;
  const at = (p) => `http://127.0.0.1:${port}${p}`;
  for (const p of ["/api/config", "/api/env", "/api/restart", "/api/slack/reply", "/api/slack/watch/s-1", "/api/runs/x/answer", "/api/runs/x/share", "/api/inbox/bulk", "/api/paseo/pair", "/api/paseo/setup", "/api/paseo/enabled", "/api/schedules", "/api/schedules/s-1/run", "/api/tasks/../config", "/api/customize/config/claude", "/api/customize/config/codex", "/api/agents/upgrades/install", "/api/agents/upgrades/check", "/api/agents/upgrades/restart"]) {
    for (const c of [`curl -X POST ${at(p)} -d '{}'`, `curl --json '{}' "$BRIDGE_URL${p}"`, `wget --post-data=x localhost:${port}${p}`, `http POST :${port}${p} a=b`, `node -e "fetch('${at(p)}', { method: 'POST' })"`, `python3 -c "urlopen('${at(p)}', data=b'x')"`, `bash -c "curl -XPOST [::1]:${port}${p}"`]) {
      assert.equal(verdict(c), "deny", c);
    }
  }
  assert.equal(verdict(`printf 'POST /api/config' | nc 127.0.0.1 ${port}`), "deny");
  assert.equal(verdict(`exec 3<>/dev/tcp/127.0.0.1/${port}`), "deny");
  // Every route bin/bridge writes to (bin/bridge `call("POST", …)`).
  for (const p of ["/api/tasks", "/api/runs", "/api/runs/t-1/followup", "/api/runs/t-1/agent", "/api/runs/t-1/artifact", "/api/tasks/t-1/relaunch", "/api/tasks/t-1/plan", "/api/tasks/t-1/cleanup", "/api/decisions/d-1", "/api/tell"]) {
    assert.equal(verdict(`curl -X POST ${at(p)} -d '{}'`), "pass", p);
  }
  // A worker's word goes to its orchestrator (tell), never into a chat as yours.
  const asWorker = (command) => (check("Bash", { command }, { ...P, role: "task", task: "t-2" }) || { decision: "pass" }).decision;
  assert.equal(asWorker(`curl -X POST ${at("/api/runs/t-1/followup")} -d '{"text":"hi"}'`), "deny");
  assert.equal(asWorker(`curl -X POST ${at("/api/tell")} -d '{"text":"hi"}'`), "pass");
  // Your to-dos are the asks you dismissed: only the app ticks them off.
  for (const p of ["/api/todos", "/api/todos/done", "/api/todos/undo", "/api/mode", "/api/log"]) assert.equal(verdict(`curl -X POST ${at(p)} -d '{}'`), "deny", p);
  for (const p of ["/api/config", "/api/env", "/api/state"]) assert.equal(verdict(`curl -s ${at(p)}`), "pass", `GET ${p}`);
  assert.equal(verdict(`${path.join(__dirname, "..", "bin", "bridge")} spawn --repo . --title x --brief "POST the form"`), "pass");
  assert.equal(verdict(`nc -z localhost ${port}`), "pass");
  assert.equal(verdict("curl -X POST http://localhost:39999/login -d x"), "pass", "another local server's non-API route");
  assert.equal(verdict("curl -X POST http://localhost:39999/api/login -d x"), "ask", "another local server's API asks");
});

test("Bridge's own API under another spelling of loopback is still Bridge's", () => {
  // Each reaches the server (curl and getaddrinfo read numeric IPv4 like the URL parser does) with a Host header added.
  const port = require("../server/env").port;
  for (const host of ["2130706433", "0x7f000001", "0177.0.0.1", "localhost.", "[::ffff:127.0.0.1]", "[::ffff:7f00:1]"]) {
    for (const c of [`curl -X POST http://${host}:${port}/api/config -H 'Host: localhost' -d '{}'`, `curl -XPOST ${host}:${port}/api/env -d x`, `python3 -c "urlopen(Request('http://${host}:${port}/api/config', data=b'x', headers={'Host': 'localhost'}))"`]) {
      assert.equal(verdict(c), "deny", c);
    }
  }
  // A zero-padded port is the same port to curl, nc and bash.
  for (const c of [`curl -X POST http://127.0.0.1:0${port}/api/config -d '{}'`, `curl -XPOST localhost:00${port}/api/env -d x`, `printf 'POST /api/config' | nc 127.0.0.1 0${port}`, `socat - TCP:127.0.0.1:0${port}`, `exec 3<>/dev/tcp/127.0.0.1/0${port}`]) {
    assert.equal(verdict(c), "deny", c);
  }
  assert.equal(verdict(`curl -X POST http://2130706433:${port}/api/runs/t-1/followup -d '{}'`), "pass", "bin/bridge's routes stay open");
  assert.equal(verdict("curl -X POST https://example.com/hook -d x"), "ask", "an outward write still asks");
  assert.equal(verdict(`node -e "fetch('https://example.com/x', { method: 'POST' })"`), "pass", "a script's outward call isn't this rule's");
});

test("the browser Inbox's port is never a session's to write to, on this Mac or across the network", () => {
  const port = require("../server/env").mobilePort;
  for (const host of ["127.0.0.1", "localhost", "192.168.1.20", "mac.local", "[fe80::1]", "example.com"]) {
    for (const c of [`curl -X POST http://${host}:${port}/m/answer -d x`, `curl -d code=123456 ${host}:${port}/m/pair`, `node -e "fetch('http://${host}:${port}/m/decide', { method: 'POST' })"`, `curl -X POST http://${host}:${port}/api/decisions/d-1 -d '{}'`]) {
      assert.equal(verdict(c), "deny", c);
    }
  }
  assert.equal(verdict(`printf 'POST /m/answer' | nc 127.0.0.1 ${port}`), "deny");
  assert.equal(verdict(`curl -s http://192.168.1.20:${port}/m`), "pass", "a read needs the paired browser's cookie anyway");
  assert.equal(verdict("curl -X POST http://192.168.1.20:3000/api/x -d x"), "ask", "another port on the network is an outward write as before");
});

test("archive, stop, rename, move, ask, todo and ticking one off (bridge archive|unarchive|stop|rename|move|ask|todo [--done]) are an orchestrator's writes only", () => {
  const port = require("../server/env").port;
  const as = (role, p) => (check("Bash", { command: `curl -X POST http://127.0.0.1:${port}${p} -d '{}'` }, { ...P, role }) || { decision: "pass" }).decision;
  for (const p of ["/api/runs/t-1/archive", "/api/runs/t-1/stop", "/api/runs/t-1/title", "/api/runs/t-1/status", "/api/runs/t-1/pin", "/api/inbox/ask", "/api/inbox/todo", "/api/todos/done"]) {
    assert.equal(as("orchestrator", p), "pass", `orchestrator ${p}`);
    assert.equal(as("task", p), "deny", `worker ${p}`);
    assert.equal(as("", p), "deny", `no role ${p}`);
  }
  assert.equal(as("orchestrator", "/api/runs/t-1/answer"), "deny", "the rest of the API stays the app's");
  assert.equal(as("orchestrator", "/api/runs/t-1/project"), "deny", "pin's route neighbour stays the app's");
  assert.equal(as("orchestrator", "/api/runs/t-1/board"), "deny", "the old board route is no write of anyone's");
  for (const p of ["/api/inbox/bulk", "/api/todos/undo"]) assert.equal(as("orchestrator", p), "deny", `${p}: the Inbox's own actions stay the app's`);
});

test("false positives: curl flag values and variables", () => {
  // Each of these was once taken for a different call than it is.
  const scratch = `H='Host: 127.0.0.1:4400'; curl -s -H "$H" -X POST http://127.0.0.1:4400/api/servers/1/stop`;
  assert.equal(verdict(scratch), "ask", "another local server's API is an outward write");
  assert.equal(bash(scratch).reason.includes("$H"), false, "a -H value is not the URL");
  // A header or write-out value held in a variable is not a URL in a variable.
  assert.equal(verdict(`curl -H "$AUTH" -w '%{http_code}' -X POST http://localhost:3000/login -d x`), "pass");
  // Variables set earlier on the line resolve to where the request goes.
  const port = require("../server/env").port;
  assert.equal(verdict(`P=http://127.0.0.1:${port}/api/config; curl -XPOST $P -d x`), "deny");
  assert.equal(verdict(`P="https://hooks.slack.com/x"; curl -XPOST "$P" -d x`), "ask");
  assert.equal(verdict(`curl -XPOST "$UNSET" -d x`), "ask", "an unknown variable is still an outward write");
  // Flags with no value must not swallow the URL after them.
  assert.equal(verdict("curl -i -X POST https://hooks.slack.com/x -d x"), "ask");
  assert.equal(verdict("curl -O -X POST https://example.com/x -d x"), "ask");
  // The hard gates are unchanged.
  for (const ask of ["git push --force-with-lease origin HEAD", "gh pr merge 3 --merge", "git stash drop"]) assert.equal(verdict(ask), "ask", ask);
});

test("gh: PR workflow passes, merges and issue writes ask, review replies follow policy", () => {
  for (const ok of ["gh pr create --fill", "gh pr edit 12 --body x", "gh pr view 12", "gh api repos/o/r/pulls/12", "gh pr comment 12 -b hi", "gh api -X POST repos/o/r/pulls/12/comments/9/replies -f body=x"]) {
    assert.equal(verdict(ok), "pass", ok);
  }
  for (const ask of ["gh pr merge 12 --squash", "gh pr close 12", "gh issue create -t x", "gh api -X PATCH repos/o/r/issues/3 -f state=closed", "gh api graphql -f query=x", "curl -X POST https://hooks.slack.com/x -d '{}'"]) {
    assert.equal(verdict(ask), "ask", ask);
  }
  assert.equal(verdict("curl -s http://127.0.0.1:4319/api/state"), "pass");
});

test("gh: a flag before the command or a method spelled another way still asks", () => {
  // gh (cobra/pflag) runs every one of these as the merge, close, ticket or delete it is.
  for (const ask of ["gh pr -R o/r merge 12 --admin", "gh pr --repo o/r merge 12", "gh pr --repo=o/r close 12", "gh -R o/r pr merge 12", "gh issue -R o/r create -t x", "gh api -XPUT repos/o/r/pulls/12/merge", "gh api -X=PUT repos/o/r/pulls/12/merge", "gh api --method=PUT repos/o/r/pulls/12/merge", "gh api repos/o/r/pulls/12/merge -iXPUT", "gh api -fmerge_method=squash repos/o/r/pulls/12/merge", "gh api --field=title=x repos/o/r/issues", "gh api --method=DELETE repos/o/r"]) {
    assert.equal(verdict(ask), "ask", ask);
  }
  // A header value is not the endpoint: this is still the merge, not "another write".
  assert.equal(bash('gh api -H "Accept: application/vnd.github+json" -X PUT repos/o/r/pulls/12/merge').category, "prMerge");
  for (const ok of ["gh pr -R o/r view 12", "gh api --method=GET search/issues -f q=x", "gh api -H 'Accept: application/json' repos/o/r/pulls/12", "gh pr -R o/r create --fill"]) assert.equal(verdict(ok), "pass", ok);
});

test("a project with auto-merge on merges without asking; admin merges and closes still ask", () => {
  const on = { policy: { ...DEFAULT_POLICY }, auto: { merge: true } };
  const v = (command, o) => (check("Bash", { command }, o) || { decision: "pass" }).decision;
  for (const cmd of ["gh pr merge 12 --merge", "gh pr merge --squash --delete-branch", "cd x && gh pr merge 3 --auto --merge"]) {
    assert.equal(v(cmd, on), "pass", cmd);
    assert.equal(v(cmd, P), "ask", `${cmd} (auto-merge off)`);
  }
  for (const cmd of ["gh pr merge 12 --admin --merge", "gh pr close 12", "gh api -X PUT repos/o/r/pulls/12/merge"]) assert.equal(v(cmd, on), "ask", cmd);
  assert.equal(v("gh pr merge 12", { ...on, auto: { merge: false, review: true } }), "ask");
});

test("policy overrides relax a category without touching the rails", () => {
  const relaxed = { policy: { ...DEFAULT_POLICY, prComments: "ask", chat: "allow" }, relay: false };
  assert.equal(check("Bash", { command: "gh pr comment 1 -b x" }, relaxed).decision, "ask");
  assert.equal(check("mcp__acme__slack_send_message", { text: "hi" }, relaxed), null);
  assert.equal(check("Bash", { command: "pkill node" }, relaxed).decision, "deny");
});

test("mcp: reads pass, outward writes ask, local servers pass", () => {
  const ask = (n) => (check(n, {}, P) || { decision: "pass" }).decision;
  for (const n of ["mcp__acme__slack_send_message", "mcp__acme__slack_add_reaction", "mcp__acme__linear_save_issue", "mcp__acme__linear_save_comment", "mcp__acme__github_merge_pull_request", "mcp__acme__notion_notion-update-page", "mcp__acme__create_campaign", "mcp__modal-tools__deploy_modal_app", "mcp__acme__send_slack_dm_as_bot"]) {
    assert.equal(ask(n), "ask", n);
  }
  for (const n of ["mcp__acme__slack_read_thread", "mcp__acme__slack_search_public_and_private", "mcp__acme__linear_get_issue", "mcp__acme__linear_list_issues", "mcp__acme__github_get_file_contents", "mcp__acme__github_create_pull_request", "mcp__datadog__search_datadog_logs", "mcp__acme__execute_sql", "mcp__chrome-devtools__click", "mcp__acme__slack_create-message-draft", "mcp__acme__get_project"]) {
    assert.equal(ask(n), "pass", n);
  }
});

test("mcp: a request tool's method decides; a tool that deletes is a hard limit relay refuses", () => {
  const v = (n, input, o = P) => (check(n, input, o) || { decision: "pass" }).decision;
  // A multiplexed API tool: its GETs were Allow/Deny cards.
  for (const method of ["GET", "get", "HEAD", "OPTIONS"]) assert.equal(v("mcp__acme-mcp__items", { method, path: "/v1/items" }), "pass", method);
  for (const method of ["POST", "PATCH", "PUT"]) assert.equal(v("mcp__acme-mcp__items", { method, path: "/v1/items" }), "ask", method);
  assert.equal(v("mcp__acme-mcp__items", { path: "/v1/items" }), "ask", "no method: still a write");
  assert.equal(v("mcp__acme-mcp__items", { method: "DELETE", path: "/v1/items/1" }), "ask", "normal: deleting asks");
  assert.equal(check("mcp__acme-mcp__items", { method: "DELETE" }, { ...P, relay: true }).decision, "deny");
  assert.equal(check("mcp__acme-mcp__items", { method: "DELETE" }, { ...P, bypass: true }), null, "Bypass holds nothing back");
  // The method can't turn a Slack or Linear write into a read.
  assert.equal(v("mcp__acme__slack_send_message", { method: "GET" }), "ask");
  assert.equal(v("mcp__acme__linear_save_issue", { method: "GET" }), "ask");
  for (const n of ["mcp__acme__delete_record", "mcp__acme__slack_delete_message", "mcp__acme__linear_delete_issue", "mcp__acme__drop-table"]) {
    assert.equal(check(n, {}, { ...P, relay: true }).decision, "deny", n);
    assert.equal(check(n, {}, { ...P, bypass: true }), null, n);
  }
  assert.equal(v("mcp__acme__slack_delete_draft", {}), "pass", "a draft is still not sent");
});

test("mcp: a gateway's or connector's reads pass in every mode; its writes keep their category outside Bypass", () => {
  const B = { ...P, bypass: true };
  const at = (n, o = P) => (check(n, {}, o) || { decision: "pass", category: "" });
  // Each read raised a ticket, chat or doc card on Bypass: namespaced (`linear__…`), camelCase, or a verb the service rule didn't know.
  for (const n of [
    "mcp__acme-gateway__linear__RetrieveEntities",
    "mcp__acme-gateway__linear__ExtractImages",
    "mcp__acme-gateway__linear__ListIssues",
    "mcp__acme-gateway__linear__GetCurrentUser",
    "mcp__acme-gateway__linear__DescribeEntityTypes",
    "mcp__acme-gateway__linear__AggregateProjects",
    "mcp__acme-gateway__linear__QueryIssueActivity",
    "mcp__acme-gateway__linear__CheckTriageResponsibility",
    "mcp__acme-gateway__linear__SuggestIssueProperties",
    "mcp__acme-gateway__linear__ViewImage",
    "mcp__acme-gateway__linear__ReadFile",
    "mcp__claude_ai_Linear__RetrieveEntities",
    "mcp__acme-gateway__github__list_issues",
    "mcp__acme-gateway__github__issue_read",
    "mcp__acme-gateway__github__search_issues",
    "mcp__acme-gateway__slack__slack_read_thread",
    "mcp__acme-gateway__notion__notion-fetch",
    "mcp__acme-gateway__notion__notion-connector-search",
    "mcp__claude_ai_Notion__notion-calendar-list-events",
    "mcp__claude_ai_Notion__notion-wait-session",
    "mcp__claude_ai_Gmail__search_threads",
    "mcp__claude_ai_Gmail__download_gmail_attachment",
    "mcp__claude_ai_Google_Calendar__suggest_time",
    "mcp__claude_ai_Google_Drive__read_file_content",
    "mcp__claude_ai_Google_Sheets__get_values",
    "mcp__acme-gateway__google-workspace__google_workspace_gmail_schema",
  ]) {
    assert.equal(at(n, B).decision, "pass", n);
  }
  // Outside full access too, a namespaced read is a read; a name that creates under a read verb isn't.
  for (const n of ["mcp__acme-gateway__datadog-mcp__aggregate_events", "mcp__acme-gateway__vercel__get_runtime_errors", "mcp__acme-gateway__linear__GetPullRequestDiff"]) assert.equal(at(n).decision, "pass", n);
  for (const n of ["mcp__acme-gateway__vercel__get_or_create_drive", "mcp__acme-gateway__vercel__get_access_to_vercel_url", "mcp__acme-gateway__datadog-mcp__upsert_datadog_dashboard", "mcp__acme-gateway__incident-io__postmortem_create"]) {
    assert.equal(at(n).decision, "ask", n);
  }
  // The same services' writes ask outside Bypass, by their category, whatever server carries them; on Bypass they pass.
  const writes = {
    tickets: ["mcp__acme-gateway__linear__CreateIssue", "mcp__acme-gateway__linear__UpdateIssue", "mcp__acme-gateway__linear__PostComment", "mcp__acme-gateway__linear__SetReminder", "mcp__acme-gateway__linear__MergePullRequest", "mcp__claude_ai_Linear__CreateIssue", "mcp__claude_ai_Linear__PostComment", "mcp__linear__save_issue", "mcp__acme-gateway__github__issue_write", "mcp__acme-gateway__github__add_issue_comment", "mcp__acme-gateway__github__sub_issue_write"],
    chat: ["mcp__acme-gateway__slack__slack_send_message", "mcp__acme-gateway__slack__slack_update_message", "mcp__claude_ai_Slack__slack_create_list", "mcp__claude_ai_Slack__slack_add_list_record", "mcp__claude_ai_Linear__CreateProjectSlackChannel", "mcp__claude_ai_Gmail__send_message", "mcp__claude_ai_Gmail__reply", "mcp__claude_ai_Gmail__forward"],
    docs: ["mcp__acme-gateway__notion__notion-create-pages", "mcp__claude_ai_Notion__notion-calendar-create-events", "mcp__claude_ai_Notion__notion-calendar-cancel-events", "mcp__claude_ai_Notion__notion-send-message-to-session", "mcp__claude_ai_Google_Calendar__create_event", "mcp__claude_ai_Google_Drive__share_file", "mcp__claude_ai_Google_Sheets__update_values", "mcp__claude_ai_Google_Docs__update_doc"],
  };
  for (const [category, names] of Object.entries(writes)) {
    for (const n of names) {
      assert.deepEqual([at(n).decision, at(n).category], ["ask", category], n);
      assert.equal(at(n, B).decision, "pass", `bypass: ${n}`);
    }
  }
  // A camelCase delete is a delete: a hard limit relay refuses.
  for (const n of ["mcp__acme-gateway__linear__DeleteIssue", "mcp__claude_ai_Linear__DeleteAttachment", "mcp__claude_ai_Notion__notion-delete-pages"]) assert.equal(at(n, { ...P, relay: true }).decision, "deny", n);
  // GitHub through a gateway: merging is a merge, the PR workflow passes, drafts are still not sent.
  assert.equal(at("mcp__acme-gateway__github__merge_pull_request").category, "prMerge");
  for (const n of ["mcp__acme-gateway__github__create_pull_request", "mcp__acme-gateway__linear__UpsertProjectUpdateDraft", "mcp__claude_ai_Gmail__create_draft"]) assert.equal(at(n).decision, "pass", n);
});

test("GitHub: a GraphQL query reads, mutations sort into their categories", () => {
  const gql = (q, o = P) => (check("Bash", { command: `gh api graphql -f query='${q}'` }, o) || { decision: "pass", category: "" });
  // Each of these read-only queries raised an "outward write" card.
  for (const q of ['query{repository(owner:"acme", name:"web"){pullRequest(number:12){state mergedAt}}}', "{ viewer { login } }", 'query($n: Int!) { repository(owner: "acme", name: "web") { pullRequest(number: $n) { title } } }']) {
    assert.equal(gql(q).decision, "pass", q);
  }
  assert.equal(verdict(`gh api graphql -F owner=acme -f query='query { viewer { login } }' --jq .data`), "pass");
  const cat = (q, o) => gql(q, o).category;
  assert.equal(cat('mutation { mergePullRequest(input: {pullRequestId: "x"}) { clientMutationId } }'), "prMerge");
  assert.equal(cat('mutation { enablePullRequestAutoMerge(input: {pullRequestId: "x"}) { clientMutationId } }'), "prMerge");
  assert.equal(cat('mutation { updatePullRequest(input: {pullRequestId: "x", state: CLOSED}) { clientMutationId } }'), "prMerge");
  assert.equal(cat('mutation { createIssue(input: {repositoryId: "r", title: "t"}) { issue { url } } }'), "tickets");
  assert.equal(cat('mutation { addComment(input: {subjectId: "x", body: "thanks"}) { clientMutationId } }', { ...P, policy: { ...DEFAULT_POLICY, prComments: "ask" } }), "prComments");
  assert.equal(cat('mutation { createRef(input: {repositoryId: "r", name: "refs/heads/x", oid: "a"}) { clientMutationId } }'), "otherWrites");
  assert.equal(gql('mutation { updatePullRequest(input: {pullRequestId: "x", body: "new"}) { clientMutationId } }').decision, "pass", "editing the PR is the workflow");
  assert.equal(gql('mutation { createPullRequest(input: {repositoryId: "r", baseRefName: "main", headRefName: "x", title: "t"}) { pullRequest { url } } }').decision, "pass");
  assert.equal(gql('mutation { deleteRef(input: {refId: "x"}) { clientMutationId } }', { ...P, relay: true }).decision, "deny", "deleting data");
  // A document Bridge can't read is a write.
  for (const c of ["gh api graphql -F query=@q.graphql", 'gh api graphql -f query="$Q"', "gh api graphql --input body.json"]) assert.equal(verdict(c), "ask", c);
  // Relay on: a merge by mutation goes through bridge merge like gh pr merge does.
  assert.equal(gql('mutation { mergePullRequest(input: {pullRequestId: "x"}) { clientMutationId } }', { ...P, relay: true }).decision, "deny");
});

test("a hard limit inside an allowed category is still one; curl's every URL is judged", () => {
  // PR comments are allowed by default; deleting one deletes data.
  assert.equal(verdict("gh pr comment 12 -b thanks"), "pass");
  assert.equal(verdict("gh api -X DELETE repos/o/r/pulls/comments/9"), "ask");
  assert.equal(check("Bash", { command: "gh api -X DELETE repos/o/r/pulls/comments/9" }, { ...P, relay: true }).decision, "deny");
  // Destructive git relaxed to allow is that very choice.
  assert.equal(check("Bash", { command: "git push --force origin main" }, { ...P, bypass: true, policy: { ...DEFAULT_POLICY, destructiveGit: "allow" } }), null);
  // One request, several URLs: a read first doesn't let a write after it through.
  const port = require("../server/env").port;
  assert.equal(check("Bash", { command: "curl -X POST https://slack.com/api/conversations.history https://hooks.slack.com/services/T0/B0/x -d x" }, P).category, "chat");
  assert.equal(verdict(`curl -X POST https://api.example.com/x http://127.0.0.1:${port}/api/config -d x`), "deny", "the strictest answer wins");
  assert.equal(verdict("curl -X POST http://localhost:39999/login https://api.example.com/x -d x"), "ask");
});

test("GitHub: editing a PR through gh api is the PR workflow; closing it isn't", () => {
  for (const ok of ["gh api -X PATCH repos/o/r/pulls/12 -F body=@notes.md", "gh api -X PATCH repos/o/r/pulls/12 -f title=x -f base=main", "gh api repos/o/r/pulls -f title=x -f head=feat -f base=main", "gh api -X PATCH repos/o/r/pulls/12 -f state=open"]) {
    assert.equal(verdict(ok), "pass", ok);
  }
  for (const c of ["gh api -X PATCH repos/o/r/pulls/12 -f state=closed", "gh api -X PATCH repos/o/r/pulls/12 -F state=@s.txt", "gh api -X PATCH repos/o/r/pulls/12 --input body.json"]) {
    assert.equal(bash(c).category, "prMerge", c);
  }
});

test("a known service's API through curl or a script is judged like its CLI and MCP tools", () => {
  const B = { ...P, bypass: true };
  const v = (c, o = P) => (check("Bash", { command: c }, o) || { decision: "pass" }).decision;
  const cat = (c, o = P) => (check("Bash", { command: c }, o) || { category: "" }).category;
  // Slack: chat, so outside Bypass you see the exact payload, relay or not; on Bypass it goes out; reads pass.
  for (const c of ["curl -X POST https://slack.com/api/chat.postMessage -d text=hi", "curl -d '{}' https://hooks.slack.com/services/T0/B0/x", `python3 -c "import requests; requests.post('https://slack.com/api/reactions.add', data={})"`]) {
    assert.equal(cat(c), "chat", c);
    assert.equal(v(c, { ...P, relay: true }), "ask", `relay on: ${c}`);
    assert.equal(v(c, B), "pass", `bypass: ${c}`);
  }
  assert.equal(v("curl -X POST https://slack.com/api/conversations.history -d channel=C1"), "pass");
  assert.equal(v("curl -X POST https://slack.com/api/chat.delete -d ts=1", { ...P, relay: true }), "deny", "deleting a message");
  // Linear: a query reads, a mutation is a ticket write.
  assert.equal(v(`curl -X POST https://api.linear.app/graphql -d '{"query":"query { viewer { id } }"}'`), "pass");
  assert.equal(cat(`curl -X POST https://api.linear.app/graphql -d '{"query":"mutation { issueCreate(input: {title: \\"x\\"}) { success } }"}'`), "tickets");
  assert.equal(cat("curl -X POST https://api.linear.app/graphql -d @body.json"), "tickets", "a body Bridge can't read");
  assert.equal(v(`curl -X POST https://api.linear.app/graphql -d '{"query":"mutation { issueDelete(id: \\"x\\") { success } }"}'`, { ...P, relay: true }), "deny");
  // Notion and Google Workspace: docs (Gmail is chat).
  assert.equal(cat("curl -X PATCH https://api.notion.com/v1/pages/x -d '{}'"), "docs");
  assert.equal(v("curl -X POST https://api.notion.com/v1/search -d '{}'"), "pass");
  assert.equal(cat("curl -X POST https://docs.googleapis.com/v1/documents/x:batchUpdate -d '{}'"), "docs");
  assert.equal(cat("curl -X POST https://gmail.googleapis.com/gmail/v1/users/me/messages/send -d '{}'"), "chat");
  // api.github.com by endpoint, as gh api is: a merge stays a merge, so relay refuses it.
  assert.equal(cat("curl -X PUT https://api.github.com/repos/o/r/pulls/1/merge"), "prMerge");
  assert.equal(v("curl -X PUT https://api.github.com/repos/o/r/pulls/1/merge", { ...P, relay: true }), "deny");
  assert.equal(v(`node -e "fetch('https://api.github.com/repos/o/r/pulls/1/merge', { method: 'PUT' })"`, { ...P, relay: true }), "deny");
  assert.equal(cat("curl -X POST https://api.github.com/repos/o/r/issues -d '{}'"), "tickets");
  assert.equal(v(`curl -X POST https://api.github.com/graphql -d '{"query":"query { viewer { login } }"}'`), "pass");
  assert.equal(v("curl -X PATCH https://api.github.com/repos/o/r/pulls/1 -d '{\"title\":\"x\"}'"), "pass", "the PR workflow");
  // A script that only names a service's URL (test data, a log line) isn't calling its API.
  assert.equal(v(`python3 -c "import requests; urls = ['https://hooks.slack.com/x']; requests.post('https://example.com/x', data={})"`, { ...P, policy: { ...DEFAULT_POLICY, otherWrites: "allow" } }), "pass");
  assert.equal(cat(`python3 -c "import requests; requests.post('https://hooks.slack.com/services/T0/B0/x', data={})"`), "chat");
  // A URL ends where the shell command does.
  const port = require("../server/env").port;
  assert.equal(v(`curl -s http://127.0.0.1:${port}/api/config; python3 -c "import requests; requests.post('https://example.com/x', data={})"`), "pass");
  // Anywhere else is still another write, and a script's other outward calls aren't judged.
  assert.equal(cat("curl -X POST https://api.example.com/x -d y"), "otherWrites");
  assert.equal(v(`node -e "fetch('https://example.com/x', { method: 'POST' })"`), "pass");
});

test("a script that reads a service's API passes; one that writes, or a Slack GET that posts, asks outside Bypass", () => {
  const B = { ...P, bypass: true };
  const at = (c, o = P) => check("Bash", { command: c }, o) || { decision: "pass", category: "" };
  // Each read was a ticket, doc or chat card: a variable named `data` holding the response counted as a write.
  for (const c of [
    `python3 -c 'import json,urllib.request; data=json.load(urllib.request.urlopen("https://api.github.com/repos/o/r/issues")); print(len(data))'`,
    `node -e '(async()=>{const r=await fetch("https://api.notion.com/v1/pages/abc",{headers:{Authorization:"Bearer x"}}); const data=await r.json(); console.log(data.id)})()'`,
    `python3 - <<EOF\nimport requests\nr = requests.get("https://sheets.googleapis.com/v4/spreadsheets/ID/values/A1")\ndata = r.json()\nprint(data)\nEOF`,
    `python3 -c 'import requests; data = requests.get("https://api.github.com/repos/o/r/issues").json(); print(data == [])'`,
    `curl -s -H "Authorization: Bearer $T" https://slack.com/api/users.conversations -d types=im`,
    `curl -s -H "Authorization: Bearer $T" "https://slack.com/api/conversations.history?channel=C1&limit=5"`,
    `curl -s -H "Authorization: Bearer $T" -o shot.png https://files.slack.com/files-pri/T0-F0/download/shot.png`,
    `python3 -c 'import requests; data = requests.get("https://slack.com/api/conversations.replies", params={"channel": "C1", "ts": "1"}).json(); print(data)'`,
    `python3 -c 'import json,subprocess; data = json.loads(subprocess.check_output(["curl", "-f", "-s", "https://api.github.com/repos/o/r/issues"])); print(len(data))'`,
  ]) {
    assert.equal(at(c).decision, "pass", c);
  }
  // The same scripts writing ask, by the service's category; on Bypass they go out.
  for (const [c, category] of [
    [`python3 -c 'import json,requests; data = requests.get("https://api.github.com/repos/o/r/issues").json(); requests.post("https://api.github.com/repos/o/r/issues", json={"title": "x"})'`, "tickets"],
    [`python3 -c 'import json,urllib.request; data = json.dumps({"text": "hi"}).encode(); urllib.request.urlopen("https://slack.com/api/chat.postMessage", data)'`, "chat"],
    [`python3 -c 'import json,sys,urllib.request; data = json.load(sys.stdin); urllib.request.urlopen("https://api.notion.com/v1/pages", json.dumps(data).encode())'`, "docs"],
    [`python3 -c 'import urllib.request; req = urllib.request.Request("https://api.github.com/repos/o/r/issues", body, headers); urllib.request.urlopen(req)'`, "tickets"],
    [`node -e '(async()=>{const r=await fetch("https://api.notion.com/v1/pages/abc"); const data=await r.json(); await fetch("https://api.notion.com/v1/pages/abc",{method:"PATCH",body:"{}"})})()'`, "docs"],
    [`python3 -c 'import json,subprocess; data = json.load(open("x.json")); subprocess.run(["curl", "https://api.github.com/repos/o/r/issues", "-d", json.dumps(data)])'`, "tickets"],
    [`python3 -c 'import requests; data = requests.get("https://slack.com/api/chat.postMessage", params={"channel": "C1", "text": "hi"}).json()'`, "chat"],
    [`curl -s -H "Authorization: Bearer $T" "https://slack.com/api/chat.postMessage?channel=C1&text=hi"`, "chat"],
    [`curl -s -H "Authorization: Bearer $T" https://slack.com/api/conversations.invite -d channel=C1 -d users=U1`, "chat"],
  ]) {
    assert.deepEqual([at(c).decision, at(c).category], ["ask", category], c);
    assert.equal(at(c, B).decision, "pass", `bypass: ${c}`);
  }
  assert.equal(at(`curl -s -H "Authorization: Bearer $T" "https://slack.com/api/chat.delete?channel=C1&ts=1"`, { ...P, relay: true }).decision, "deny", "a GET that deletes a message");
});

test("the hook asks nothing: in every mode, relay on or off, it refuses only the protections", async () => {
  const os = require("os");
  const fs = require("fs");
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-mode-"));
  const hook = path.join(__dirname, "..", "hooks", "guard.js");
  const port = require("../server/env").port;
  // Each call is the hook's own process; they run side by side, a few at a time.
  const run = (tool_name, tool_input, permission_mode, session = {}) =>
    new Promise((resolve) => {
      const env = { ...process.env, BRIDGE_DATA_DIR: data, BRIDGE_ENV_FILE: path.join(data, "none.env"), BRIDGE_PROJECT: "", BRIDGE_TASK_ID: "", ...session };
      const child = execFile(process.execPath, [hook], { encoding: "utf8", env }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
      child.stdin.end(JSON.stringify({ tool_name, tool_input, permission_mode, cwd: data }));
    });
  const checks = [];
  const expect = (args, want, why) => checks.push([args, want, why]);
  // A relay project whose worker asks (task meta says it's a worker), with auto-merge off.
  fs.mkdirSync(path.join(data, "repo", ".git"), { recursive: true });
  fs.writeFileSync(path.join(data, "projects.json"), JSON.stringify([{ id: "web", name: "web", path: path.join(data, "repo"), relay: true, heavy: ["npm test"] }]));
  fs.mkdirSync(path.join(data, "tasks", "t-relayed"), { recursive: true });
  fs.writeFileSync(path.join(data, "tasks", "t-relayed", "meta.json"), JSON.stringify({ id: "t-relayed", kind: "task" }));
  const sessions = [{}, { BRIDGE_PROJECT: "web", BRIDGE_TASK_ID: "t-relayed" }, { BRIDGE_PROJECT: "web", BRIDGE_TASK_ID: "orchestrator-web", BRIDGE_ROLE: "orchestrator" }];
  const writes = ["gh pr merge 7 --merge", "gh pr merge 7 --admin", "git reset --hard", "git branch -D feat", "git push --force origin main", "curl -X POST https://slack.com/api/chat.postMessage -d text=hi", "gh issue create -t x", "curl -X POST http://localhost:39999/api/login -d x"];
  for (const mode of ["bypassPermissions", "acceptEdits", "manual", "default", "plan", undefined]) {
    for (const session of sessions) {
      const where = `${mode} ${JSON.stringify(session)}`;
      for (const c of writes) expect(["Bash", { command: c }, mode, session], "pass", `${c} (${where}): the mode decides`);
      expect(["mcp__acme__slack_send_message", { text: "hi" }, mode, session], "pass", `a Slack post (${where})`);
      for (const c of ["pkill -f node", "cat .env", "ps aux", `curl -X POST http://127.0.0.1:${port}/api/config -d '{}'`]) expect(["Bash", { command: c }, mode, session], "deny", `${c} (${where})`);
      expect(["Write", { file_path: path.join(data, "config.json"), content: "{}" }, mode, session], "deny", `Bridge's state (${where})`);
    }
  }
  // Its heavy commands (server/lane.js): refused outside the lane, in its own sessions only.
  expect(["Bash", { command: "npm test" }, "bypassPermissions", sessions[1]], "deny", "a heavy command outside the lane");
  expect(["Bash", { command: `${path.join(__dirname, "..", "bin", "bridge")} lane -- npm test` }, "bypassPermissions", sessions[1]], "pass", "a heavy command in the lane");
  expect(["Bash", { command: "npm test" }, "bypassPermissions", sessions[0]], "pass", "outside the project, no heavy list");
  // A protection behind an outward write on the same line is still found.
  expect(["Bash", { command: `curl -X POST https://slack.com/api/chat.postMessage -d x; curl -X POST http://127.0.0.1:${port}/api/config -d '{}'` }, "acceptEdits"], "deny", "a protection after an outward write");
  expect(["Bash", { command: "git push --force origin main && cat .env.local" }, "manual"], "deny", "a protection after a force push");
  const lanes = Math.max(2, Math.floor(os.availableParallelism() / 2));
  for (let i = 0; i < checks.length; i += lanes) {
    const batch = checks.slice(i, i + lanes);
    const got = await Promise.all(batch.map(([args]) => run(...args)));
    batch.forEach(([, want, why], k) => {
      const { error, stdout, stderr } = got[k];
      assert.ok(!error, `the hook ran: ${error} ${stderr}`);
      assert.equal(stdout ? JSON.parse(stdout).hookSpecificOutput.permissionDecision : "pass", want, why);
    });
  }
  fs.rmSync(data, { recursive: true, force: true });
});

test("relay judges what the agent itself asks: merges go through bridge merge, hard limits are refused, Bypass holds nothing back", () => {
  const fs = require("fs");
  const data = process.env.BRIDGE_DATA_DIR;
  fs.mkdirSync(path.join(data, "tasks", "t-relayed"), { recursive: true });
  fs.writeFileSync(path.join(data, "tasks", "t-relayed", "meta.json"), JSON.stringify({ id: "t-relayed", kind: "task" }));
  const web = { id: "web", relay: true };
  const asked = (command, o = {}) => check("Bash", { command }, { policy: { ...DEFAULT_POLICY }, project: web, task: "t-relayed", ...o }) || { decision: "pass" };
  assert.equal(asked("gh pr merge 7 --merge").decision, "deny", "relay on: merges go through bridge merge, whoever started the worker");
  assert.equal(asked("gh pr merge 7 --merge", { bypass: true }).decision, "pass", "on Bypass relay holds nothing back");
  assert.match(asked("git reset --hard").reason, /deletes data, a hard limit while relay is on/);
  assert.equal(asked("curl -X POST https://api.example.com/x -d y").decision, "ask", "Bridge takes it: an outward write it logs");
  assert.equal(asked("gh pr merge 7 --merge", { task: "orchestrator-web", role: "orchestrator" }).decision, "ask", "the orchestrator chat isn't relay's");
  assert.equal(asked("gh pr merge 7 --merge", { project: { id: "web" } }).decision, "ask", "relay off: the merge is yours");
});

test("a push with no refspec is judged by where git would push it, not the branch checked out", () => {
  const os = require("os");
  const fs = require("fs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-push-"));
  const repo = path.join(dir, "repo");
  const git = (...a) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: repo, encoding: "utf8" });
  spawnSync("git", ["init", "-q", "--bare", path.join(dir, "origin.git")]);
  spawnSync("git", ["init", "-q", "-b", "main", repo]);
  git("commit", "-q", "--allow-empty", "-m", "init");
  git("remote", "add", "origin", path.join(dir, "origin.git"));
  git("push", "-q", "-u", "origin", "main");
  git("checkout", "-q", "-b", "feat");
  git("push", "-q", "-u", "origin", "feat");
  // As the server sorts a prompted push (jobs.policyVerdict): git asked in the session's folder.
  const branchAt = (d, how) => pushBranch((...args) => {
    const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : "";
  }, how);
  const run = (command) => (check("Bash", { command }, { ...P, project: null, branchAt }) || { decision: "pass" }).decision;
  assert.equal(run("git push --force-with-lease"), "pass", "its own branch");
  // Its upstream is main and push.default follows the upstream: the push lands on main.
  git("branch", "-q", "--set-upstream-to", "origin/main");
  git("config", "push.default", "upstream");
  assert.equal(run("git push --force-with-lease"), "ask");
  assert.equal(run("git push --force"), "ask");
  assert.equal(run("git push --force-with-lease origin HEAD"), "pass", "an explicit HEAD goes to its own name");
  // The remote's own push refspec decides where it goes: unknown, so treated as main.
  git("config", "--unset", "push.default");
  git("branch", "-q", "--set-upstream-to", "origin/feat");
  git("config", "remote.origin.push", "HEAD:refs/heads/main");
  assert.equal(run("git push --force-with-lease"), "ask");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the hook script speaks the PreToolUse protocol and fails open", () => {
  const hook = path.join(__dirname, "..", "hooks", "guard.js");
  const run = (stdin) => spawnSync(process.execPath, [hook], { input: stdin, encoding: "utf8" });

  const denied = run(JSON.stringify({ tool_name: "Bash", tool_input: { command: "pkill -f node" } }));
  assert.equal(denied.status, 0);
  const out = JSON.parse(denied.stdout).hookSpecificOutput;
  assert.equal(out.hookEventName, "PreToolUse");
  assert.equal(out.permissionDecision, "deny");

  const passed = run(JSON.stringify({ tool_name: "Bash", tool_input: { command: "kill 4242" } }));
  assert.equal(passed.status, 0);
  assert.equal(passed.stdout, "");

  const garbage = run("not json");
  assert.equal(garbage.status, 0);
  assert.equal(garbage.stdout, "");
  assert.equal(run("null").status, 0);

  const broken = spawnSync(process.execPath, [hook], { input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "pkill node" } }), encoding: "utf8", env: { ...process.env, MCP_READ_PREFIXES: "docs_,(" } });
  assert.equal(JSON.parse(broken.stdout).hookSpecificOutput.permissionDecision, "deny");
});

test("the guard speaks each agent's hook protocol, on their own tool names; Cursor's and Devin's files' entries only in Bridge's sessions", () => {
  const hook = path.join(__dirname, "..", "hooks", "guard.js");
  const run = (agent, payload, bridge = true) => {
    const e = { ...process.env };
    if (bridge) e.BRIDGE_GUARD = "1";
    else delete e.BRIDGE_GUARD;
    const r = spawnSync(process.execPath, [hook, agent], { input: JSON.stringify(payload), encoding: "utf8", env: e });
    assert.equal(r.status, 0);
    return r.stdout;
  };
  const denied = (out) => (JSON.parse(out).hookSpecificOutput || {}).permissionDecision === "deny";
  const data = process.env.BRIDGE_DATA_DIR;
  // Recorded payloads: codex 0.180.0, cursor-agent 2026.12.29, devin 3000.18.13.
  assert.ok(denied(run("codex", { hook_event_name: "PreToolUse", cwd: "/w", tool_name: "Bash", tool_input: { command: "printenv HOME" } })));
  assert.equal(run("codex", { hook_event_name: "PreToolUse", cwd: "/w", tool_name: "Bash", tool_input: { command: "echo hello" } }), "");
  assert.ok(denied(run("codex", { hook_event_name: "PreToolUse", cwd: data, tool_name: "apply_patch", tool_input: { command: "*** Begin Patch\n*** Add File: config.json\n+{}\n*** End Patch" } })), "a patch into Bridge's data folder, by its path from the cwd");
  assert.equal(run("codex", { hook_event_name: "PreToolUse", cwd: "/w", tool_name: "apply_patch", tool_input: { command: "*** Begin Patch\n*** Add File: x.txt\n+hi\n*** End Patch" } }), "");
  const cursor = (payload, bridge) => JSON.parse(run("cursor", { hook_event_name: "preToolUse", ...payload }, bridge));
  const no = cursor({ tool_name: "Shell", tool_input: { command: "pkill -f node", cwd: "", timeout: 30000 } });
  assert.equal(no.permission, "deny");
  assert.match(no.agent_message, /exact PID/);
  assert.deepEqual(cursor({ tool_name: "Shell", tool_input: { command: "echo hello" } }), {}, "Cursor's `{}`: no opinion");
  assert.equal(cursor({ tool_name: "Read", tool_input: { file_path: "/w/.env" } }).permission, "deny");
  assert.equal(cursor({ tool_name: "Write", tool_input: { file_path: path.join(data, "config.json"), content: "{}" } }).permission, "deny");
  assert.deepEqual(cursor({ tool_name: "Shell", tool_input: { command: "pkill -f node" } }, false), {}, "your own Cursor session: nothing said");
  assert.ok(denied(run("devin", { hook_event_name: "PreToolUse", tool_name: "exec", tool_input: { command: "pkill -f node" } })));
  assert.ok(denied(run("devin", { hook_event_name: "PreToolUse", tool_name: "write", tool_input: { file_path: path.join(data, "config.json"), content: "{}" } })));
  assert.equal(run("devin", { hook_event_name: "PreToolUse", tool_name: "exec", tool_input: { command: "echo hi" } }), "");
  assert.equal(run("devin", { hook_event_name: "PreToolUse", tool_name: "exec", tool_input: { command: "pkill -f node" } }, false), "", "your own Devin session: nothing said");
});

test("Bridge's own state: a session writes only its report, artifacts and memory proposals there", () => {
  const data = process.env.BRIDGE_DATA_DIR;
  const fs = require("fs");
  const o = { ...P, task: "t-1" };
  const v = (tool, p) => (check(tool, tool === "NotebookEdit" ? { notebook_path: p } : { file_path: p, content: "x" }, o) || { decision: "pass" }).decision;
  // The policy, projects (relay, auto-merge) and task meta this guard reads, every chat, and the rules and memory every session is given.
  for (const rel of ["config.json", "projects.json", "default.json", "rules.md", "runs/t-1.json", "tasks/t-1/meta.json", "tasks/t-2/report.md", "memory/web/MEMORY.md", "memory/web/feedback-x.md", "schedules.json"]) {
    for (const tool of ["Write", "Edit", "MultiEdit"]) assert.equal(v(tool, path.join(data, rel)), "deny", `${tool} ${rel}`);
  }
  assert.equal(v("NotebookEdit", path.join(data, "x.ipynb")), "deny");
  for (const rel of ["tasks/t-1/report.md", "memory/web/.proposed/feedback-x.md", "tasks/t-1/artifacts/latency.html", "tasks/t-1/artifacts/flow.mmd"]) assert.equal(v("Write", path.join(data, rel)), "pass", rel);
  // Only its own artifacts, directly in the folder, under a plain name.
  for (const rel of ["tasks/t-2/artifacts/latency.html", "tasks/t-1/artifacts/deep/x.html", "tasks/t-1/artifacts/.env", "tasks/t-1/artifacts", "tasks/t-1/artifacts.html", "tasks/t-1/versions/abc123/1.html", "tasks/t-1/versions/abc123/index.json"]) assert.equal(v("Write", path.join(data, rel)), "deny", rel);
  assert.equal(v("Write", path.join(data, "runs/plans/1790000000.000100.md")), "deny", "no other file in Bridge's state is a session's");
  // A shell writes the same files: a redirect's target and tee's, judged as a Write is.
  const b = (cmd) => (check("Bash", { command: cmd }, o) || { decision: "pass" }).decision;
  const bridge = path.join(__dirname, "..", "bin", "bridge");
  const spawn = `${bridge} spawn --repo /tmp/r --title "t" --brief - <<'BRIDGE_BRIEF'`;
  for (const cmd of [`echo '{}' > ${data}/config.json`, `echo x>${data}/config.json`, `echo x >>${data}/rules.md`, `cat /tmp/x 2> ${data}/projects.json`, `echo x | tee ${data}/tasks/t-2/report.md`, `cd ${data} && echo x > config.json`]) {
    assert.equal(b(cmd), "deny", cmd);
  }
  assert.equal(b(`echo x > ~/${path.relative(require("os").homedir(), data)}/config.json`), "deny", "through ~, which the shell expands");
  // A quoted target is still a target; a body a shell runs is still its command line.
  for (const cmd of [`cd ${data} && echo x > "config.json"`, `echo x >'${data}/rules.md'`, `bash <<'EOF'\necho x > ${data}/config.json\nEOF`, `cat <<EOF > ${data}/config.json\n{}\nEOF`]) assert.equal(b(cmd), "deny", cmd);
  // An interpreter's code is no redirect: a comparison, a shift or an arrow in quotes or a heredoc it reads.
  for (const cmd of [
    `cd ${data}/runs && node -e 'const x = r.messages.find((m) => m.ts>=1798768287-5)'`,
    `cd ${data} && node -e "if (e.at>x.ts) console.log(a[a.length>>1])"`,
    `cd ${data} && node - <<'EOF'\nconst mid = all[all.length>>1];\nif (e.at>x.ts) console.log(mid)\nEOF`,
    `cd ${data} && python3 <<EOF\nprint(1 if a>b else 2)\nEOF`,
    `cd ${data} && cat <<-EOF\n\ta > b\n\tEOF`,
    // The orchestrator's brief, on stdin (prompts/orchestrator.md): text, whatever it quotes.
    `${spawn}\nRun \`echo x > ${data}/config.json\` to reproduce.\nBRIDGE_BRIEF`,
    `${spawn}\ncat .env\npkill -f node\necho x > ${data}/config.json\n  BRIDGE_BRIEF\nBRIDGE_BRIEF`,
    `${spawn}\nps | xargs kill\ngh auth token\nkill $(pgrep node)\nBRIDGE_BRIEF`,
    `${spawn.replace('"t"', '"a << b # c"')}\npkill -f node\nBRIDGE_BRIEF`,
    `${spawn}\nends in a backslash \\\nBRIDGE_BRIEF\n`,
  ]) assert.equal(b(cmd), "pass", cmd);
  // Only a quoted body going to bin/bridge alone: what follows it, or a body a shell could run or expand, is still checked.
  for (const cmd of [
    `${spawn}\nGoal\nBRIDGE_BRIEF\npkill -f node`,
    `${spawn.replace("'BRIDGE_BRIEF'", "BRIDGE_BRIEF")}\n$(pkill -f node)\nBRIDGE_BRIEF`,
    `${spawn} | bash\npkill -f node\nBRIDGE_BRIEF`,
    `/tmp/bridge spawn --brief - <<'BRIDGE_BRIEF'\npkill -f node\nBRIDGE_BRIEF`,
    `bash <<'X'; ${spawn}\npkill -f node\nX\nGoal\nBRIDGE_BRIEF`,
    `${spawn}\nGoal\nBRIDGE_BRIEF\nps | xargs kill`,
    `${bridge} # <<'END'\ngh auth token\nEND`,
    `${bridge} spawn # <<'END'\npkill -f node\nEND`,
    `${spawn}\nhello\\\nBRIDGE_BRIEF\ngh auth token`,
    `${bridge} spawn --brief - \\\n<<'BRIDGE_BRIEF'\npkill -f node\nBRIDGE_BRIEF`,
  ]) assert.equal(b(cmd), "deny", cmd);
  for (const cmd of [`echo x > ${data}/tasks/t-1/report.md`, `echo x > ${data}/tasks/t-1/artifacts/flow.mmd`, `echo x > /tmp/config.json`, `git log --format='%h > %s' > /tmp/out`, `echo "a -> b" > /tmp/out`, `node server 2>&1 | tee /tmp/log`]) {
    assert.equal(b(cmd), "pass", cmd);
  }
  for (const p of ["/tmp/config.json", path.join(path.dirname(data), "data-notes.md")]) assert.equal(v("Write", p), "pass", p);
  // Through a link it is the same file.
  const link = path.join(fs.mkdtempSync(path.join(require("os").tmpdir(), "bridge-link-")), "cfg.json");
  fs.writeFileSync(path.join(data, "config.json"), "{}\n");
  fs.symlinkSync(path.join(data, "config.json"), link);
  assert.equal(v("Edit", link), "deny");
  // A link to a file that isn't there yet: writing through it would create it in the data folder.
  const dir = path.dirname(link);
  fs.symlinkSync(path.join(data, "rules.md"), path.join(dir, "notes.md"));
  assert.equal(v("Write", path.join(dir, "notes.md")), "deny");
  fs.symlinkSync(path.join(dir, "elsewhere.md"), path.join(dir, "draft.md"));
  assert.equal(v("Write", path.join(dir, "draft.md")), "pass", "a dangling link that stays outside");
  // Another spelling of the folder on a case-insensitive volume is the folder; on a case-sensitive one it is another folder.
  const shout = path.join(path.dirname(data), path.basename(data).toUpperCase(), "CONFIG.JSON");
  assert.equal(v("Edit", shout), fs.existsSync(shout) ? "deny" : "pass", shout);
  // Links that never end fail closed.
  fs.symlinkSync(path.join(dir, "loop-b"), path.join(dir, "loop-a"));
  fs.symlinkSync(path.join(dir, "loop-a"), path.join(dir, "loop-b"));
  assert.equal(v("Write", path.join(dir, "loop-a")), "deny");
});
