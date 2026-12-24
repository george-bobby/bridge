#!/usr/bin/env node
/**
 * A fake `aws` CLI for the AWS feed tests (BRIDGE_AWS): the profiles in
 * ~/.aws/config under HOME, each signed in its own way, with the real CLI's
 * words for each state:
 *   - an `aws login` profile reads ~/.aws/login/cache/<profile>.json: missing
 *     is logged out, {"expired": true} expired;
 *   - an SSO profile reads ~/.aws/sso/cache/<sso session>.json the same way
 *     (the real cache is named by a hash: the fake keeps it readable);
 *   - no config at all is no credentials.
 * The default profile is account 123456789012 with resources in us-east-1
 * and eu-west-1; any other is account 210987654321 with one instance.
 * FAKE_AWS_RDS=deny refuses RDS. Each run is logged to FAKE_LOG with its start and end.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");

const a = process.argv.slice(2);
const flag = (f) => (a.includes(f) ? a[a.indexOf(f) + 1] : "");
const profile = flag("--profile") || process.env.AWS_PROFILE || "default";
const log = (s) => process.env.FAKE_LOG && fs.appendFileSync(process.env.FAKE_LOG, `aws ${s} ${a.slice(0, 2).join(" ")} ${profile} ${Date.now()}\n`);
const fail = (msg, code = 255) => {
  process.stderr.write(`\naws: [ERROR]: ${msg}\n`);
  process.exit(code);
};
log("start");
if (process.env.AWS_ACCESS_KEY_ID) fail("AWS_ACCESS_KEY_ID reached the CLI");
const dir = path.join(os.homedir(), ".aws");
const config = {};
try {
  let cur = null;
  for (const line of fs.readFileSync(path.join(dir, "config"), "utf8").split("\n")) {
    const sec = line.trim().match(/^\[(?:profile )?([^\]]+)\]$/);
    if (sec) cur = sec[1].startsWith("sso-session ") ? null : (config[sec[1]] = {});
    else if (cur && line.includes("=")) cur[line.split("=")[0].trim()] = line.split("=").slice(1).join("=").trim();
  }
} catch {}
const has = (...w) => w.every((x, i) => a[i] === x);
if (has("configure", "list-profiles")) {
  process.stdout.write(Object.keys(config).join("\n") + "\n");
  process.exit(0);
}
const c = config[profile];
if (!c) fail('An error occurred (NoCredentials): Unable to locate credentials. You can configure credentials by running "aws login".', 253);
const read = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return null;
  }
};
if (c.sso_session) {
  const token = read(path.join(dir, "sso", "cache", `${c.sso_session}.json`));
  if (!token) fail(`Error loading SSO Token: Token for ${c.sso_session} does not exist`);
  if (token.expired) fail("Error when retrieving token from sso: Token has expired and refresh failed");
} else {
  const session = read(path.join(dir, "login", "cache", `${profile}.json`));
  if (!session) fail(`Error loading login session token: Unable to load a existing login session for session ${c.login_session}, Please reauthenticate with 'aws login'.`);
  if (session.expired) fail("Your session has expired. Please reauthenticate using 'aws login'.");
}
if (!a.includes("--output") || !a.includes("--no-cli-pager")) fail("expected --output json --no-cli-pager");
const main = profile === "default";
const r = flag("--region") || c.region || "us-east-1";
const out = (o) => {
  // A little work, so parallel runs overlap.
  setTimeout(() => {
    log("end");
    process.stdout.write(JSON.stringify(o));
  }, 50);
};
const inst = (id, name, state) => ({ InstanceId: id, InstanceType: "m7g.large", State: { Name: state }, Tags: [{ Key: "Name", Value: name }], LaunchTime: "2026-12-01T10:00:00+00:00", Placement: { AvailabilityZone: `${r}a` } });
const role = main ? "AWSReservedSSO_AdministratorAccess_0123456789abcdef" : `AWSReservedSSO_${c.sso_role_name || "Dev"}_fedcba9876543210`;
if (has("sts", "get-caller-identity")) out({ UserId: "AROA:alex", Account: main ? "123456789012" : "210987654321", Arn: `arn:aws:sts::${main ? "123456789012" : "210987654321"}:assumed-role/${role}/alex` });
else if (has("iam", "list-account-aliases")) out({ AccountAliases: [main ? "acme-prod" : "acme-dev"] });
else if (has("ec2", "describe-regions")) out({ Regions: [{ RegionName: "us-east-1" }, { RegionName: "eu-west-1" }, { RegionName: "us-west-2" }] });
else if (has("s3api", "list-buckets")) out({ Buckets: main ? [{ Name: "a" }, { Name: "b" }, { Name: "c" }] : [{ Name: "d" }] });
else if (has("ec2", "describe-instances")) {
  if (!main) out({ Reservations: [{ Instances: [inst("i-9", "dev-box", "running")] }] });
  else out({ Reservations: r === "us-east-1" ? [{ Instances: [inst("i-1", "web-1", "running"), inst("i-2", "ci", "stopped")] }] : [{ Instances: [inst("i-3", "web-eu", "running")] }] });
} else if (has("ecs", "list-clusters")) out({ clusterArns: main && r === "us-east-1" ? ["arn:aws:ecs:us-east-1:123456789012:cluster/prod"] : [] });
else if (has("ecs", "describe-clusters")) out({ clusters: [{ clusterName: "prod", status: "ACTIVE", runningTasksCount: 7, pendingTasksCount: 1, activeServicesCount: 3 }] });
else if (has("rds", "describe-db-instances")) {
  if (process.env.FAKE_AWS_RDS === "deny") fail("An error occurred (AccessDenied) when calling the DescribeDBInstances operation: not authorized", 254);
  out({ DBInstances: main ? [{ DBInstanceIdentifier: `orders-${r}`, Engine: "postgres", DBInstanceClass: "db.r7g.large", DBInstanceStatus: "available" }] : [] });
} else if (has("eks", "list-clusters")) out({ clusters: main && r === "us-east-1" ? ["ml"] : [] });
else if (has("lambda", "list-functions")) out({ Functions: main ? (r === "us-east-1" ? [{}, {}, {}] : [{}]) : [{}, {}] });
else if (has("cloudwatch", "describe-alarms")) out({ MetricAlarms: main && r === "eu-west-1" ? [{ AlarmName: "5xx high", Namespace: "AWS/ApplicationELB", MetricName: "HTTPCode_Target_5XX_Count", StateReason: "Threshold Crossed", StateUpdatedTimestamp: "2026-12-24T10:00:00+00:00" }] : [], CompositeAlarms: [] });
else fail(`unknown ${a.join(" ")}`, 252);
