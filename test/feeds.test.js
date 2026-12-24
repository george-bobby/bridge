/**
 * The sources on a CLI's own login run fake CLIs (test/vercel.js, test/modal.js,
 * test/aws.js) in a scratch HOME: signed out is an answer that stops running
 * the CLI until its login files change, a new login is picked up without a
 * restart, and no token variable reaches a CLI. Datadog runs on a stubbed
 * fetch: its two halves fail on their own.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-feeds-"));
const home = path.join(tmp, "home");
fs.mkdirSync(home);
const fake = (name) => {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, `#!/bin/sh\nexec "${process.execPath}" "${path.join(__dirname, `${name}.js`)}" "$@"\n`, { mode: 0o755 });
  return p;
};
for (const k of Object.keys(process.env)) if (/^(AWS_|MODAL_|VERCEL_)/.test(k) || k === "XDG_DATA_HOME") delete process.env[k];
Object.assign(process.env, {
  BRIDGE_ENV_FILE: path.join(tmp, "none.env"),
  BRIDGE_DATA_DIR: tmp,
  HOME: home,
  DD_API_KEY: "k",
  DD_APP_KEY: "a",
  DD_SITE: "us5.datadoghq.com",
  // An older .env's token pair: env.js drops it.
  MODAL_TOKEN_ID: "ak-stray",
  BRIDGE_MODAL: fake("modal"),
  BRIDGE_VERCEL: fake("vercel"),
  BRIDGE_AWS: fake("aws"),
  FAKE_LOG: path.join(tmp, "calls.log"),
});
const sources = require("../server/sources");
const logins = require("../server/logins");
const store = require("../server/store");

const calls = (cli) => (fs.existsSync(process.env.FAKE_LOG) ? fs.readFileSync(process.env.FAKE_LOG, "utf8") : "").split("\n").filter((l) => l.startsWith(`${cli} `));
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const vercelLogin = (token) => write(logins.CLIS.vercel.files()[0], JSON.stringify({ token }));
const harness = (h) => store.writeConfig({ harness: h });

let fetches = [];
const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });
function stub(handler) {
  fetches = [];
  globalThis.fetch = async (url, init = {}) => {
    fetches.push({ url: String(url), init });
    return handler(new URL(url), init);
  };
}

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("Vercel: no login is signed out without running the CLI, and a login is picked up without a restart", async () => {
  const out = await sources.vercel();
  assert.deepStrictEqual([out.configured, out.signedIn, out.expired, out.login], [true, false, false, "vercel login"]);
  assert.match(out.loginCommand, /vercel login$/);
  await sources.vercel();
  assert.strictEqual(calls("vercel").length, 0, "with no login file the CLI would start a device login: never run it");

  vercelLogin("ok");
  process.env.VERCEL_TOKEN = "tok-from-launchd"; // the fake refuses to run with it set
  const v = await sources.vercel();
  delete process.env.VERCEL_TOKEN;
  assert.deepStrictEqual([v.signedIn, v.user], [true, "alex"]);
  assert.deepStrictEqual(v.deployments.map((d) => [d.id, d.team]), [["dpl_acme", "acme"]]);
  assert.deepStrictEqual(v.teams.map((t) => [t.id, t.slug, t.watched, t.blocked]), [["team_acme", "acme", true, false], ["team_corp", "corp", true, true]]);
  assert.deepStrictEqual(v.blocked.map((b) => [b.team, b.saml]), [["corp", true]], "the SAML team the login can't read is reported, not empty");
  assert.match(calls("vercel")[0], /\/v2\/user/, "the identity call runs first, alone: it renews the login");
});

test("Vercel: a team turned off in Settings isn't read", async () => {
  harness({ vercelHidden: ["team_corp"] });
  const before = calls("vercel").length;
  const v = await sources.vercel();
  assert.deepStrictEqual(v.teams.map((t) => [t.slug, t.watched]), [["acme", true], ["corp", false]]);
  assert.deepStrictEqual(v.blocked, []);
  assert.ok(!calls("vercel").slice(before).some((c) => c.includes("team_corp")));
  harness({ vercelHidden: [] });
});

test("Vercel: a refused or lapsed login is Log in again, and stays quiet until it changes", async () => {
  vercelLogin("bad");
  const out = await sources.vercel({ refresh: true });
  assert.deepStrictEqual([out.signedIn, out.expired, out.reason], [false, true, "Not authorized (403)"]);
  const n = calls("vercel").length;
  await sources.vercel();
  assert.strictEqual(calls("vercel").length, n, "signed out: the CLI isn't run again until its login changes");

  vercelLogin("stale");
  const lapsed = await sources.vercel();
  assert.deepStrictEqual([lapsed.signedIn, lapsed.reason], [false, "The request is missing an authentication token (403)"]);
  assert.ok(!fs.existsSync(logins.CLIS.vercel.files()[0]), "the CLI dropped its login");
});

test("Datadog: alerting monitors and open issues on the configured site; one failing half keeps the other", async () => {
  stub((u, init) => {
    assert.strictEqual(u.host, "api.us5.datadoghq.com");
    assert.strictEqual(init.headers["DD-APPLICATION-KEY"], "a");
    if (u.pathname === "/api/v1/monitor/search") {
      assert.match(u.searchParams.get("query"), /status:\(alert OR warn/);
      return reply(200, { monitors: [{ id: 7, name: "5xx", status: "Alert", last_triggered_ts: 1 }, { id: 8, name: "lag", status: "No Data" }] });
    }
    const body = JSON.parse(init.body);
    assert.strictEqual(init.method, "POST");
    assert.strictEqual(body.data.attributes.persona, "ALL");
    return reply(200, {
      data: [
        { id: "i1", attributes: { total_count: 12 }, relationships: { issue: { data: { id: "i1", type: "issue" } } } },
        { id: "i2", attributes: { total_count: 3 }, relationships: { issue: { data: { id: "i2", type: "issue" } } } },
      ],
      included: [
        { id: "i1", type: "issue", attributes: { error_type: "TypeError", error_message: "boom\nstack", service: "web", state: "OPEN" } },
        { id: "i2", type: "issue", attributes: { error_type: "Old", state: "RESOLVED" } },
      ],
    });
  });
  const d = await sources.datadog({ refresh: true });
  assert.deepStrictEqual(d.monitors.map((m) => [m.id, m.status, m.url]), [[7, "alert", "https://us5.datadoghq.com/monitors/7"], [8, "nodata", "https://us5.datadoghq.com/monitors/8"]]);
  assert.deepStrictEqual(d.issues.map((i) => [i.id, i.message, i.count]), [["i1", "boom", 12]], "resolved issues are dropped");

  stub((u) => (u.pathname.startsWith("/api/v2") ? reply(403, { errors: ["Forbidden"] }) : reply(200, { monitors: [] })));
  const half = await sources.datadog({ refresh: true });
  assert.strictEqual(half.configured, true);
  assert.strictEqual(half.errors.issues, "Forbidden");
});

test("Modal: the CLI's profile; apps per environment with today's cost and GPUs, live containers, the month's bill", async () => {
  assert.strictEqual(process.env.MODAL_TOKEN_ID, undefined, "an old .env's token never reaches a session or the CLI");
  const none = await sources.modal();
  assert.deepStrictEqual([none.signedIn, none.expired, none.login], [false, false, "modal token new"]);
  assert.match(none.reason, /^Token missing\. Could not authenticate client\./, "the boxed error, in one line");

  const profile = path.join(home, ".modal.toml");
  write(profile, '[acme]\ntoken_id = "ak-test"\ntoken_secret = "as-test"\nactive = true\n');
  const m = await sources.modal();
  assert.deepStrictEqual([m.signedIn, m.workspace, m.user, m.environments, m.expiresAt], [true, "acme", "alex", ["main", "dev"], 0]);
  assert.deepStrictEqual(m.apps.map((a) => [a.id, a.env, a.state, a.tasks, a.costToday, a.gpus]), [
    ["ap-llm", "main", "deployed", 3, 11, ["GPU H100"]],
    ["ap-idle", "main", "deployed", 0, 0.5, []],
    ["ap-dev", "dev", "stopped", 0, null, []],
  ], "busiest first; an app with no cost today has null, not 0");
  assert.strictEqual(m.apps[0].createdAt, Date.parse("2026-11-20T10:00:00+05:30"));
  assert.strictEqual(m.apps[0].url, "https://modal.com/id/ap-llm");
  assert.deepStrictEqual(m.containers.map((c) => c.id), ["ta-3", "ta-2", "ta-1"], "newest first");
  assert.deepStrictEqual([m.spend.metered, m.spend.billed, m.spend.credits, m.spend.today, m.spend.breakdown.deployed_apps], [120.5, 90.5, 30, 11.5, 100.25]);
  assert.deepStrictEqual(m.gpus, [{ type: "GPU H100", cost: 10 }]);
  assert.strictEqual(m.dashboard, "https://modal.com/apps/acme");

  const app = await sources.modalApp("ap-llm", "main");
  assert.deepStrictEqual([app.version, app.deployedBy, app.history[0].commit], [7, "github-actions", "abc1234"]);
  assert.deepStrictEqual(app.functions.map((f) => [f.name, f.web, f.webUrl, f.schedule, f.gpus, f.stats.failed]), [
    ["generate", false, "", "", ["H100"], 2],
    ["web", true, "https://acme--llm-serve-web.modal.run", "", [], 0],
    ["warm", false, "", "*/10 * * * *", [], 0],
  ]);
  await assert.rejects(sources.modalApp("ap-nope", "main"), /No App with name 'ap-nope' found/, "the CLI's boxed error comes back as its words");
  await assert.rejects(sources.modalApp("../etc", "main"), /bad app id/);

  process.env.FAKE_MODAL_BILLING = "deny";
  try {
    const half = await sources.modal({ refresh: true });
    assert.strictEqual(half.spend, null);
    assert.strictEqual(half.errors.billing, "Workspace manager permissions required");
    assert.strictEqual(half.apps.length, 3, "apps still load");
  } finally {
    delete process.env.FAKE_MODAL_BILLING;
  }
});

test("Modal: a token past its expiry is signed out at once; a revoked one says so", async () => {
  const exp = Math.ceil((Date.now() + 1500) / 1000) * 1000; // whole seconds, as Modal prints it
  process.env.FAKE_MODAL_EXPIRES = String(exp);
  const m = await sources.modal({ refresh: true });
  delete process.env.FAKE_MODAL_EXPIRES;
  assert.deepStrictEqual([m.signedIn, m.expiresAt], [true, exp], "the expiry, read in UTC");
  await new Promise((r) => setTimeout(r, m.expiresAt - Date.now() + 50));
  const out = await sources.modal();
  assert.deepStrictEqual([out.signedIn, out.expired, out.reason], [false, true, "The login expired"]);

  write(path.join(home, ".modal.toml"), '[acme]\ntoken_id = "ak-revoked"\ntoken_secret = "as-test"\nactive = true\n');
  const revoked = await sources.modal();
  assert.deepStrictEqual([revoked.signedIn, revoked.expired, revoked.reason], [false, true, "Token not found"], "a changed profile is read again");
});

test("AWS: no login, a logged-out one, then the account's running resources and alarms", async () => {
  const none = await sources.aws();
  assert.deepStrictEqual([none.signedIn, none.expired, none.login], [false, false, "aws login"]);
  assert.match(none.reason, /Unable to locate credentials/);

  write(path.join(home, ".aws", "config"), "[default]\nlogin_session = arn:aws:iam::123456789012:user/alex\nregion = us-east-1\n");
  const out = await sources.aws();
  assert.deepStrictEqual([out.signedIn, out.expired], [false, true], "after aws logout: Log in again");
  assert.match(out.reason, /Unable to load a existing login session/);

  write(path.join(home, ".aws", "login", "cache", "session.json"), "{}");
  fs.rmSync(process.env.FAKE_LOG, { force: true });
  process.env.AWS_ACCESS_KEY_ID = "AKIA-stray"; // the fake refuses to run with it set
  const a = await sources.aws();
  delete process.env.AWS_ACCESS_KEY_ID;
  assert.deepStrictEqual([a.signedIn, a.account, a.alias, a.role, a.session, a.region, a.regions], [true, "123456789012", "acme-prod", "AdministratorAccess", "alex", "us-east-1", ["us-east-1"]]);
  assert.deepStrictEqual(a.instances.map((i) => [i.id, i.name, i.state]), [["i-1", "web-1", "running"], ["i-2", "ci", "stopped"]], "running first");
  assert.strictEqual(a.instances[0].url, "https://us-east-1.console.aws.amazon.com/ec2/home?region=us-east-1#InstanceDetails:instanceId=i-1");
  assert.deepStrictEqual(a.clusters.map((c) => [c.name, c.tasks, c.services]), [["prod", 7, 3]]);
  assert.deepStrictEqual([a.databases.map((d) => d.id), a.kubernetes.map((k) => k.name), a.buckets, a.available], [["orders-us-east-1"], ["ml"], 3, ["eu-west-1", "us-east-1", "us-west-2"]]);
  assert.deepStrictEqual(a.counts["us-east-1"], { instances: 2, running: 1, tasks: 7, services: 3, functions: 3, databases: 1, kubernetes: 1 });
  const log = calls("aws");
  const stsEnd = log.findIndex((l) => l.startsWith("aws end sts"));
  assert.ok(log[0].startsWith("aws start sts") && log.slice(1, stsEnd).every((l) => !l.startsWith("aws start")), "the identity call runs alone before the rest");
});

test("AWS: the regions Settings watches, a service you can't read, an SSO profile, an expired session", async () => {
  harness({ awsRegions: ["us-east-1", "eu-west-1"] });
  process.env.FAKE_AWS_RDS = "deny";
  try {
    const a = await sources.aws();
    assert.deepStrictEqual(a.regions, ["us-east-1", "eu-west-1"]);
    assert.deepStrictEqual(a.alarms.map((x) => [x.name, x.region]), [["5xx high", "eu-west-1"]]);
    assert.deepStrictEqual(a.instances.map((i) => i.id).sort(), ["i-1", "i-2", "i-3"]);
    assert.deepStrictEqual(a.databases, []);
    assert.match(a.errors.rds, /^us-east-1: An error occurred \(AccessDenied\)/, "RDS says why; the rest loads");
  } finally {
    delete process.env.FAKE_AWS_RDS;
    harness({ awsRegions: [] });
  }

  write(path.join(home, ".aws", "config"), "[default]\nlogin_session = arn:aws:iam::123456789012:user/alex\nregion = us-east-1\n[profile dev]\nsso_session = acme\n");
  process.env.AWS_PROFILE = "dev";
  assert.strictEqual(logins.login("aws").login, "aws sso login --profile dev");
  delete process.env.AWS_PROFILE;

  write(path.join(home, ".aws", "login", "cache", "session.json"), '{"expired": true}');
  const out = await sources.aws({ refresh: true }); // signed in, a feed keeps its cache's time; ⌘R reads it now
  assert.deepStrictEqual([out.signedIn, out.expired, out.reason], [false, true, "Your session has expired. Please reauthenticate using 'aws login'."]);
});
