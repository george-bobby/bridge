/**
 * The GitHub feed through the fake gh (test/gh.js, BRIDGE_GH): read as every
 * one of gh's accounts (the default) or one of them, and the PRs Bridge's
 * chats link to that the searches miss looked up by URL in one batched query,
 * as another account when the feed's can't see them, cached once settled.
 * Auto-archive reads the same feed.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-pulls-")));
const GH = path.join(tmp, "gh");
fs.writeFileSync(GH, `#!/bin/sh\nexec "${process.execPath}" "${path.join(__dirname, "gh.js")}" "$@"\n`, { mode: 0o755 });
const LOG = path.join(tmp, "gh.log");
Object.assign(process.env, { BRIDGE_DATA_DIR: path.join(tmp, "data"), BRIDGE_ENV_FILE: path.join(tmp, "none.env"), BRIDGE_GH: GH, FAKE_GH_LOG: LOG, BRIDGE_DEMO: "" });
// A token in the developer's environment isn't one of the fake's accounts.
delete process.env.GH_TOKEN;

const store = require("../server/store");
const sources = require("../server/sources");
const harness = require("../server/harness");
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const A = "https://github.com/acme";
const chat = (id, prUrl, extra = {}) => store.saveRun({ ...store.blankRun(id), kind: "task", prUrl, ...extra });
const calls = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : []);
const urls = (list) => list.map((p) => p.url);

test("an account that can't be read is a note beside the others' PRs; none readable is stale, or an error", async () => {
  process.env.FAKE_GH_FAIL = "feed:alex-work";
  try {
    const feed = await sources.pulls({ refresh: true });
    assert.equal(feed.login, "", "every account");
    assert.deepEqual(feed.accounts, ["alex"]);
    assert.deepEqual(feed.failed, [{ login: "alex-work", error: "HTTP 401: Bad credentials (https://api.github.com/graphql)" }]);
    assert.equal(feed.stale, undefined, "not an error over the whole feed");
    assert.deepEqual(urls(feed.mine), [`${A}/web/pull/1`]);
    await assert.rejects(sources.pulls({ account: "alex-work", refresh: true }), /Bad credentials/, "one account, never read");

    process.env.FAKE_GH_FAIL = "feed";
    const down = await sources.pulls({ refresh: true });
    assert.deepEqual(down.failed.map((f) => f.login), ["alex", "alex-work"]);
    assert.match(down.stale, /Bad credentials/, "nobody answered: stale");
    assert.deepEqual(urls(down.mine), [`${A}/web/pull/1`], "alex's last answer stays");
  } finally {
    delete process.env.FAKE_GH_FAIL;
  }
});

test("every account at once: each PR once, sorted as a search sorts, totals not double counted", async () => {
  const feed = await sources.pulls({ refresh: true });
  assert.deepEqual([feed.login, feed.accounts, feed.failed], ["", ["alex", "alex-work"], []]);
  assert.deepEqual(urls(feed.mine), [`${A}/tools/pull/3`, `${A}/web/pull/1`], "updated, newest first, across accounts");
  assert.deepEqual(urls(feed.review), [`${A}/web/pull/12`], "asked of both accounts: listed once; alex's own web/1 stays in Mine");
  assert.deepEqual(feed.totals, { mine: 2, review: 1, merged: 71 });
});

test("a chat's PR the searches miss carries its real state, looked up in one batch per account", async () => {
  chat("listed", `${A}/web/pull/2`); // already in the merged search
  chat("merged", `${A}/web/pull/7/files`); // a link into the PR, not just the PR
  chat("other-account", `${A}/private/pull/9`); // only the second account can see it
  chat("closed", `${A}/web/pull/8`);
  chat("open", `${A}/web/pull/10 (draft)`);
  chat("gone", `${A}/web/pull/404`);
  chat("archived", `${A}/web/pull/77`, { archivedAt: 1 });
  chat("no-pr", "");

  fs.rmSync(LOG, { force: true });
  const feed = await sources.pulls({ account: "alex", refresh: true });
  assert.equal(feed.login, "alex");
  assert.deepEqual(urls(feed.mine), [`${A}/web/pull/1`, `${A}/web/pull/10`]);
  assert.deepEqual(urls(feed.merged), [`${A}/web/pull/7`, `${A}/web/pull/2`, `${A}/private/pull/9`], "newest merge first, the searched and the linked together");
  assert.deepEqual(urls(feed.closed), [`${A}/web/pull/8`]);
  assert.deepEqual(feed.totals, { mine: 1, review: 1, merged: 71 }, "how many each search found, past its page");

  const look = calls().filter((c) => c.kind === "resource");
  assert.equal(look.length, 2, "one batched lookup as the feed's account, one as the other for what it couldn't see");
  assert.deepEqual([look[0].as, look[0].urls.length], ["alex", 5]);
  assert.deepEqual([look[1].as, look[1].urls.sort()], ["alex-work", [`${A}/private/pull/9`, `${A}/web/pull/404`]]);

  // Read again past the feed's cache (Bridge pushed to another PR): settled
  // PRs aren't asked about again; an open one is; one nobody could see waits a while.
  fs.rmSync(LOG);
  sources.prChanged([`${A}/web/pull/1`]);
  const again = await sources.pulls({ account: "alex" });
  assert.deepEqual(calls().filter((c) => c.kind === "resource").map((c) => c.urls), [[`${A}/web/pull/10`]]);
  assert.ok(urls(again.merged).includes(`${A}/private/pull/9`), "the other account's merge is remembered");
  assert.deepEqual(urls(again.closed), [`${A}/web/pull/8`]);

  // ⇧⌘R asks again about the closed one and the one nobody could see; a merge never changes.
  fs.rmSync(LOG);
  const fresh = await sources.pulls({ account: "alex", refresh: true });
  assert.deepEqual([...new Set(calls().filter((c) => c.kind === "resource").flatMap((c) => c.urls))].sort(), [`${A}/web/pull/10`, `${A}/web/pull/404`, `${A}/web/pull/8`]);
  assert.deepEqual(urls(fresh.closed), [`${A}/web/pull/8`]);
});

test("the feed as one account: ?account, Settings' pick, a cache each, unknown logins refused", async () => {
  fs.rmSync(LOG, { force: true });
  const work = await sources.pulls({ account: "alex-work", refresh: true });
  assert.equal(work.login, "alex-work");
  assert.deepEqual(urls(work.mine).slice(0, 1), [`${A}/tools/pull/3`]);
  assert.equal(calls()[0].as, "alex-work", "its searches ran on its own token");
  await assert.rejects(sources.pulls({ account: "mallory" }), (e) => e.status === 400 && /isn't logged in to mallory/.test(e.message));

  store.writeConfig({ harness: { githubAccount: "alex-work" } });
  assert.equal((await sources.pulls()).login, "alex-work", "Settings' pick is the default");
  assert.equal((await sources.pulls({ account: "alex" })).login, "alex");
  assert.equal((await sources.pulls({ account: "*" })).login, "", "?account=* reads every account over Settings' pick");
  fs.rmSync(LOG, { force: true });
  await sources.pulls({ account: "alex-work" });
  assert.equal(calls().length, 0, "cached per account");
  store.writeConfig({ harness: { githubAccount: "" } });
  assert.equal((await sources.pulls()).login, "", "no pick: every account");
  assert.equal(store.writeConfig({ harness: { githubAccount: "bad login!" } }).harness.githubAccount, "", "not a login: ignored");
});

test("a lookup that failed isn't taken for a PR nobody can see: the next refresh asks again", async () => {
  chat("flaky", `${A}/web/pull/11`);
  process.env.FAKE_GH_FAIL = "resource";
  try {
    await sources.pulls({ refresh: true });
  } finally {
    delete process.env.FAKE_GH_FAIL;
  }
  fs.rmSync(LOG, { force: true });
  await sources.pulls({ refresh: true });
  assert.ok(calls().some((c) => c.kind === "resource" && c.urls.includes(`${A}/web/pull/11`)), "asked again once GitHub answers");
  store.saveRun({ ...store.loadRun("flaky"), archivedAt: 1 });
});

test("auto-archive reads the same feed: a merge only the second account can see archives its chat", async () => {
  const feed = await sources.pulls({ refresh: true });
  const done = await harness.autoArchive(feed, Date.now());
  assert.deepEqual(done.sort(), ["listed", "merged", "other-account"]);
  assert.ok(!store.loadRun("closed").archivedAt && !store.loadRun("open").archivedAt);
});
