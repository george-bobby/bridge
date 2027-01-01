/**
 * `npm run demo` serves a fictional team and never calls out: fixture feeds,
 * seeded sessions in every state, and the CSV question still pending after boot.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, execFileSync } = require("child_process");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-demo-")));
const PORT = 28000 + Math.floor(Math.random() * 200);
const URL_ = `http://127.0.0.1:${PORT}`;
let server;

test.before(async () => {
  server = spawn(process.execPath, [path.join(__dirname, "..", "scripts", "demo.js")], {
    env: { ...process.env, BRIDGE_DEMO_DIR: path.join(tmp, "data"), BRIDGE_PORT: String(PORT) },
    stdio: "ignore",
  });
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    if (await fetch(`${URL_}/api/state`).then((r) => r.ok).catch(() => false)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  await new Promise((r) => setTimeout(r, 600)); // the post-boot rewrite of the sessions
});

test.after(() => {
  if (server) server.kill("SIGTERM"); // the exact PID this test started
  for (const d of [tmp, `${tmp}-worktrees`]) fs.rmSync(d, { recursive: true, force: true });
});

const get = (p) => fetch(URL_ + p).then((r) => r.json());

test("demo serves fixture PRs, Linear sub-issues, dev servers and the changelog", async () => {
  const pulls = await get("/api/sources/pulls");
  assert.ok(pulls.mine.length >= 3 && pulls.review.length >= 1 && pulls.merged.length >= 1);
  assert.deepEqual(pulls.closed, []);
  // Both demo accounts by default: Maya's PR asked of both is listed once.
  assert.deepEqual([pulls.login, pulls.accounts], ["", ["alex-rivera", "alex-acme"]]);
  assert.ok(pulls.mine.some((p) => p.repo === "acme/payments") && pulls.mine.some((p) => p.repo === "acme/storefront"));
  assert.equal(pulls.review.filter((p) => p.number === 485).length, 1);
  assert.equal(pulls.totals.review, pulls.review.length);
  // Either one: by ?account, or Settings' pick; the PRs the demo's chats link to stay found.
  const work = await get("/api/sources/pulls?account=alex-acme");
  assert.equal(work.login, "alex-acme");
  assert.ok(work.mine.some((p) => p.number === 312) && work.mine.some((p) => p.number === 482));
  assert.equal((await fetch(URL_ + "/api/sources/pulls?account=nobody")).status, 400);
  const save = (githubAccount) => fetch(URL_ + "/api/config", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ harness: { githubAccount } }) });
  assert.equal((await save("alex-acme")).status, 200);
  assert.equal((await get("/api/sources/pulls")).login, "alex-acme");
  await save("");
  assert.equal((await get("/api/sources/pulls")).login, pulls.login);
  const linear = await get("/api/sources/linear");
  const parent = linear.issues.find((i) => i.key === "WEB-120");
  assert.ok(parent.children.length >= 5, "the parent issue carries its sub-issues");
  assert.ok(linear.issues.some((i) => i.parent && i.parent.key === "WEB-120"));
  assert.ok((await get("/api/sources/ports")).servers.length >= 1);
  const log = await get("/api/changelog");
  assert.equal(log.repo, "acme/bridge");
  assert.ok(log.prs.length === 3 && log.prs.every((p) => typeof p.mergedAt === "number" && p.body));
  assert.ok(log.prs[0].mergedAt > log.prs[1].mergedAt, "newest first");
});

test("demo serves Vercel, incident.io, Granola, Datadog, Modal and AWS fixtures", async () => {
  const v = await get("/api/sources/vercel");
  assert.ok(v.signedIn && v.deployments.some((d) => d.state === "building") && v.deployments.some((d) => d.target === "production"));
  assert.ok(v.teams.length > 1 && new Set(v.deployments.map((d) => d.team)).size > 1, "more than one team, for the page's team menu");
  const inc = await get("/api/sources/incidents");
  assert.ok(inc.incidents.some((i) => i.category === "live"));
  const g = await get("/api/sources/granola");
  // The app percent-encodes everything but letters and digits (not_1 → not%5F1).
  const note = await get(`/api/sources/granola/${encodeURIComponent(g.notes[0].id).replace(/_/g, "%5F")}`);
  assert.ok(note.note.summary.length > 0 && note.note.attendees.length > 0);
  const dd = await get("/api/sources/datadog");
  assert.ok(dd.configured && dd.monitors.some((m) => m.status === "alert") && dd.issues.length > 0);
  const md = await get("/api/sources/modal");
  assert.ok(md.configured && md.apps.some((a) => a.tasks > 0 && a.gpus.length) && md.containers.length > 0 && md.spend.billed > 0);
  const app = await get(`/api/sources/modal/${md.apps[0].id}?env=${md.apps[0].env}`);
  assert.ok(app.app.functions.some((f) => f.webUrl) && app.app.history.length > 0);
  const aws = await get("/api/sources/aws");
  assert.ok(aws.signedIn && aws.regions.length > 1 && aws.instances.some((i) => i.state === "running") && aws.alarms.length > 0);
});

test("feed polls skip unchanged rows and send the full feed on a miss", async () => {
  for (const [route, key] of [["/api/sources/ports", "servers"], ["/api/slack/mentions", "mentions"]]) {
    const first = await get(route + "?have=");
    assert.ok(first.stamp && first[key].length);
    const poll = await get(`${route}?have=${first.stamp}`);
    assert.deepEqual(poll, { ok: true, same: true });
    const miss = await get(`${route}?have=old`);
    assert.ok(miss[key].length && miss.stamp);
  }
});

test("a GitHub account switch never reuses the previous account's feed", async () => {
  const all = await get("/api/sources/pulls?have=");
  const work = await get(`/api/sources/pulls?account=alex-acme&have=${all.stamp}`);
  assert.equal(work.login, "alex-acme");
  assert.notEqual(work.stamp, all.stamp);
});

test("demo sessions cover the board, and the pending question survives boot", async () => {
  const { runs } = await get("/api/runs");
  const csv = runs.find((r) => r.runId === "1732530001.000100");
  assert.strictEqual(csv.awaiting, true);
  assert.ok(runs.some((r) => r.kind === "task" && r.task && r.task.status === "ready-for-review"));
  const inbox = await get("/api/inbox");
  assert.strictEqual(inbox.counts.decisions, 4);
  assert.deepEqual(inbox.decisions.find((d) => d.id === "d-demo1").options.map((o) => o.key), ["A", "B", "C"]);
  assert.deepEqual([inbox.decisions.find((d) => d.id === "d-demo6").title, inbox.todos.find((t) => t.kind === "todo" && t.taskId === "orchestrator-storefront").title], ["Orchestrator · storefront", "Orchestrator · storefront"]);
  // The Apple Pay report's For-you bullet, caught up at boot through the real path.
  assert.match(inbox.todos.find((t) => t.taskId === "t-241125-web-124-apple-pay" && t.kind === "todo").text, /Turn on Apple Pay/);
});

test("demo chats start mostly from typed prompts, with artifacts across several", async () => {
  const runs = (await get("/api/runs")).runs.filter((r) => r.kind === "task");
  const typed = runs.filter((r) => !r.channel && !r.linearUrl);
  assert.ok(typed.length >= runs.filter((r) => r.channel).length, "no fewer typed than from Slack");
  const withArt = runs.filter((r) => r.artifacts.length);
  assert.ok(withArt.length >= 4 && withArt.some((r) => r.artifacts.length > 1));
  assert.deepEqual([...new Set(withArt.flatMap((r) => r.artifacts.map((a) => a.format)))].sort(), ["html", "markdown", "mermaid", "svg"]);
  for (const a of withArt.flatMap((r) => r.artifacts)) assert.ok(fs.existsSync(a.path) && a.ts > 0, a.path);
  // Two kept versions each, the latest the file as it is (nothing being edited).
  for (const [run, id] of [["t-241127-checkout-funnel", "7c1e5a90"], ["t-241125-frontend-onboarding", "51f6c0ad"]]) {
    const v = await get(`/api/runs/${run}/artifacts/${id}/versions`);
    assert.deepEqual([v.versions.map((x) => x.n), v.changed], [[1, 2], false], run);
  }
});

test("the demo's app arguments mark every walkthrough seen", () => {
  const { TOURS, appArgs } = require("../server/demo");
  const swift = fs.readFileSync(path.join(__dirname, "..", "app", "Sources", "Bridge", "Walkthrough.swift"), "utf8");
  const ids = [...swift.matchAll(/Tour\(id: "([^"]+)"/g)].map((m) => m[1]);
  assert.ok(ids.length > 3);
  assert.deepEqual([...TOURS].sort(), [...ids].sort());
  assert.deepEqual(appArgs, ["-walkthroughs.seen", `'(${TOURS.join(",")})'`]);
});

test("demo seeds a schedule of each kind, none due while it runs", async () => {
  const { schedules } = await get("/api/schedules");
  assert.deepEqual([...new Set(schedules.map((s) => s.when.kind))].sort(), ["cron", "hours", "once", "weekdays", "weekly"]);
  assert.ok(schedules.every((s) => (s.paused ? s.nextAt === null : s.nextAt > Date.now())));
  assert.deepEqual(schedules.filter((s) => s.target.kind === "task").map((s) => s.target.project), ["storefront", "storefront"]);
});

const post = (p, body) => fetch(URL_ + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) }).then(async (r) => ({ status: r.status, ...(await r.json()) }));

test("pin and move a session between projects; each project gets its own orchestrator", async () => {
  const id = "1732530002.000200";
  assert.strictEqual((await post(`/api/runs/${id}/pin`, { pinned: true })).pinned, true);
  assert.strictEqual((await post(`/api/runs/${id}/project`, { project: "mobile" })).project, "mobile");
  let r = (await get("/api/runs")).runs.find((x) => x.runId === id);
  assert.deepStrictEqual([r.pinned, r.project], [true, "mobile"]);
  assert.strictEqual((await post(`/api/runs/${id}/project`, { project: "nope" })).status, 400);
  // The app's move (a drop on a project, Move to Project) unpins in the same
  // call: the sidebar lists a pinned chat only under Pinned.
  const moved = await post(`/api/runs/${id}/project`, { project: "storefront", pinned: false });
  assert.deepStrictEqual([moved.project, moved.pinned], ["storefront", false]);
  r = (await get("/api/runs")).runs.find((x) => x.runId === id);
  assert.deepStrictEqual([!!r.pinned, r.project], [false, "storefront"]);
  const orch = await post("/api/projects/mobile/orchestrator");
  assert.strictEqual(orch.runId, "orchestrator-mobile");
  r = (await get("/api/runs")).runs.find((x) => x.runId === "orchestrator-mobile");
  assert.deepStrictEqual([r.kind, r.project], ["orchestrator", "mobile"]);
  assert.strictEqual((await post("/api/projects/storefront/orchestrator")).runId, "orchestrator-storefront");
  assert.strictEqual((await post("/api/projects/default/orchestrator")).runId, "orchestrator", "Default (the root folder) keeps the original chat");
});

test("Default is first and fixed; real projects reorder behind it", async () => {
  const list = async () => (await get("/api/projects")).projects;
  const ids = async () => (await list()).map((p) => p.id);
  const before = await ids();
  const def = (await list())[0];
  assert.deepStrictEqual([def.id, def.name, def.root], ["default", "Default", true]);
  assert.ok(!(await list()).some((p) => p.default), "no project is marked default");
  const real = before.slice(1);
  const last = real[real.length - 1];
  await post(`/api/projects/${last}`, { index: 0 });
  const after = await ids();
  assert.deepStrictEqual(after.slice(0, 2), ["default", last]);
  // An index past the end lands at the end (Move to Bottom, a drop on the last project).
  await post(`/api/projects/${last}`, { index: real.length + 5 });
  assert.strictEqual((await ids()).at(-1), last);
  assert.strictEqual((await post("/api/projects/default", { index: 1 })).status, 400, "Default can't move");
  // …but it can be renamed and pointed at another folder (any folder, not only a repo).
  const renamed = await post("/api/projects/default", { name: "General", path: tmp });
  assert.deepStrictEqual([renamed.project.name, renamed.project.path, renamed.project.root], ["General", tmp, true]);
  assert.strictEqual((await post("/api/projects/default", { path: path.join(tmp, "nope") })).status, 400);
  assert.strictEqual((await list())[0].name, "General");
  await post("/api/projects/default", { name: "" });
  assert.strictEqual((await list())[0].name, "Default", "an empty name goes back to Default");
  assert.strictEqual((await post("/api/projects/default/orchestrator")).runId, "orchestrator");
  await post(`/api/projects/${last}`, { index: real.length - 1 });
  assert.deepStrictEqual(await ids(), before);
});

test(".env editing keeps secrets out of responses and comments in the file", async () => {
  await post("/api/env", { values: { GITHUB_LOGIN: "octocat", SLACK_USER_TOKEN: "xoxp-secret-value" } });
  const { entries, file } = await get("/api/env");
  const login = entries.find((e) => e.key === "GITHUB_LOGIN");
  const token = entries.find((e) => e.key === "SLACK_USER_TOKEN");
  assert.strictEqual(login.value, "octocat");
  assert.deepStrictEqual([token.secret, token.set, token.value], [true, true, ""], "a secret is reported as set, never returned");
  assert.ok(!JSON.stringify(entries).includes("xoxp-secret-value"));
  assert.match(fs.readFileSync(file, "utf8"), /^SLACK_USER_TOKEN=xoxp-secret-value$/m);
  assert.strictEqual((await post("/api/env", { values: { "BAD KEY": "x" } })).status, 400);
});

test("demo refuses to wipe a folder that isn't its own", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-real-"));
  fs.writeFileSync(path.join(dir, "keep.json"), "{}");
  assert.throws(() => require("../server/demo").seed(dir), /refusing/);
  assert.ok(fs.existsSync(path.join(dir, "keep.json")));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("slack connector routes answer from the demo workspace", async () => {
  assert.strictEqual((await get("/api/slack/status")).team, "Acme");
  const { mentions } = await get("/api/slack/mentions");
  assert.ok(mentions.length >= 3);
  const t = await get(`/api/slack/thread?url=${encodeURIComponent(mentions[0].permalink)}`);
  assert.ok(t.messages.length >= 1 && t.channel);
});

test("demo serves a worker's Changes and the orchestrator's Source Control without touching git", async () => {
  const { runs } = await get("/api/runs");
  const orch = runs.find((r) => r.kind === "orchestrator");
  const worker = runs.find((r) => r.runId.includes("web-124"));
  const scm = await get(`/api/runs/${orch.runId}/changes`);
  assert.strictEqual(scm.branch, "main");
  assert.ok(scm.behind > 0);
  const graph = await get(`/api/runs/${orch.runId}/graph`);
  assert.ok(graph.commits.length >= 10 && graph.commits.some((c) => c.parents.length === 2), "the graph has merges to draw");
  const wt = await get(`/api/runs/${worker.runId}/changes`);
  assert.ok(wt.files.some((f) => f.path.includes("/")), "nested paths for the folder tree");
  assert.match((await get(`/api/runs/${worker.runId}/diff?file=${encodeURIComponent(wt.files[0].path)}`)).diff, /^\+\+\+ b\//m);
  // A picked commit: its PR's description first, or why there's none; one file's patch only when asked.
  const show = (c, q = "") => get(`/api/runs/${orch.runId}/show?sha=${c.sha}${q}`);
  const shown = await Promise.all(graph.commits.map((c) => show(c)));
  const pr = shown.find((c) => c.github.state === "pr" && c.github.pr.body);
  assert.match(pr.github.pr.files, /^https:\/\/github\.com\/acme\/storefront\/pull\/\d+\/files$/);
  assert.doesNotMatch(pr.github.pr.body, /<!--|Generated with/);
  assert.ok(["local", "none", "error"].every((s) => shown.some((c) => c.github.state === s && !c.github.pr)), "every state the view handles");
  assert.ok(shown.every((c) => c.github.url === "" || c.github.state === "pr" || c.github.state === "none"), "no link for a commit GitHub doesn't have");
  const big = shown.find((c) => c.filesTotal > c.files.length);
  assert.deepStrictEqual([big.files.length, big.counted, new Set(big.files.map((f) => f.path)).size], [1000, false, 1000]);
  const twins = shown.find((c) => c.files.filter((f) => f.path.endsWith("/index.ts")).length > 1);
  assert.ok(twins, "files that share a name");
  assert.ok(shown.every((c) => !("diff" in c)));
  const file = await show(pr, `&file=${encodeURIComponent(pr.files[0].path)}`);
  assert.match(file.diff, /^\+\+\+ b\//m);
});

test("the Details panel's PR: read from the fixture, or why it couldn't be, as an error the app shows", async () => {
  const pr = (url) => fetch(`${URL_}/api/runs/t-241125-web-124-apple-pay/pr?url=${encodeURIComponent(url)}`).then(async (r) => ({ status: r.status, ...(await r.json()) }));
  const ok = await pr("https://github.com/acme/storefront/pull/482");
  assert.deepStrictEqual([ok.status, ok.ok, ok.pr.number], [200, true, 482]);
  const walled = await pr("https://github.com/globex/api/pull/12");
  assert.deepStrictEqual([walled.status, walled.ok], [400, false]);
  assert.match(walled.error, /^globex allows only listed IP addresses.*first on your login shell's PATH/);
  assert.doesNotMatch(walled.error, /GraphQL|Although you appear/, "gh's own words stay on the server");
  assert.match((await pr("https://github.com/acme/storefront/pull/999")).error, /^alex-rivera can't see #999 in acme\/storefront/);
  assert.match((await pr("https://example.com/pull/1")).error, /isn't a GitHub pull request link/);
});

test("ordinary tasks use Linear's suggested branch only in the linked workspace", async () => {
  const repo = path.join(tmp, "example");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "initial", "--allow-empty"], { cwd: repo });
  const start = (brief) => fetch(URL_ + "/api/tasks", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ repo, brief, start: false }) }).then((r) => r.json());
  const issue = (await get("/api/sources/linear")).issues.find((i) => i.key === "WEB-127");
  assert.equal((await start("Fix WEB-127")).branch, issue.branch);
  assert.equal((await start(`Start here\n${issue.url}`)).branch, issue.branch + "-2");
  assert.equal((await start("See https://linear.app/other/issue/WEB-127/rotate-keys")).branch, "web-127-rotate-keys");
});

test("New task's links with words: the connector's thread names its chat, Linear's issue its task", async () => {
  const start = (text) => fetch(URL_ + "/api/runs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, project: "storefront" }) }).then((r) => r.json());
  const brief = (id) => fs.readFileSync(path.join(tmp, "data", "tasks", id, "brief.md"), "utf8");
  const meta = (id) => JSON.parse(fs.readFileSync(path.join(tmp, "data", "tasks", id, "meta.json"), "utf8"));
  const words = "https://acme.slack.com/archives/C0DEMO/p1732530006000600 check the sitemap job first";
  const thread = await start(words);
  assert.equal(thread.ok, true, thread.error);
  assert.equal(meta(thread.runId).title, "The nightly sitemap job failed twice this week. @Alex Rivera could it be the new");
  assert.match(brief(thread.runId), /From Kai Nakamura in #ops:\n\nThe nightly sitemap job failed/);
  assert.ok(brief(thread.runId).endsWith(`## From Alex Rivera\n\n${words}\n`));
  const issue = await start("https://linear.app/acme/issue/WEB-127 keep the old URLs");
  assert.equal(issue.ok, true, issue.error);
  assert.equal(meta(issue.runId).title, "WEB-127 Move product images to the new CDN");
  assert.match(brief(issue.runId), /^# WEB-127 Move product images to the new CDN\n\nhttps:\/\/linear\.app\/acme\/issue\/WEB-127\n\nServe product images from the new CDN/);
  // The same key in another workspace is another issue: named from its link, not from this workspace's.
  const elsewhere = await start("https://linear.app/globex/issue/WEB-127/rotate-the-keys");
  assert.equal(elsewhere.ok, true, elsewhere.error);
  assert.equal(meta(elsewhere.runId).title, "WEB-127 Rotate the keys");
  assert.match(brief(elsewhere.runId), /issue not fetched/);
});
