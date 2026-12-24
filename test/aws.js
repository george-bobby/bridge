#!/usr/bin/env node
/**
 * A fake `aws` CLI for the AWS feed tests (BRIDGE_AWS): one account in two
 * regions, on an `aws login` session under HOME (~/.aws/config and
 * ~/.aws/login/cache), with the real CLI's words when there's no login, when
 * it was logged out and when it expired ({"expired": true} in the cache).
 * FAKE_AWS_RDS=deny refuses RDS. Each run is logged to FAKE_LOG with its start and end.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");

const a = process.argv.slice(2);
const log = (s) => process.env.FAKE_LOG && fs.appendFileSync(process.env.FAKE_LOG, `aws ${s} ${a.slice(0, 2).join(" ")} ${Date.now()}\n`);
const fail = (msg, code = 255) => {
  process.stderr.write(`\naws: [ERROR]: ${msg}\n`);
  process.exit(code);
};
log("start");
if (process.env.AWS_ACCESS_KEY_ID) fail("AWS_ACCESS_KEY_ID reached the CLI");
const aws = path.join(os.homedir(), ".aws");
if (!fs.existsSync(path.join(aws, "config"))) fail('An error occurred (NoCredentials): Unable to locate credentials. You can configure credentials by running "aws login".', 253);
let session;
try {
  session = JSON.parse(fs.readFileSync(path.join(aws, "login", "cache", "session.json"), "utf8"));
} catch {
  fail("Error loading login session token: Unable to load a existing login session for session arn:aws:iam::123456789012:user/alex, Please reauthenticate with 'aws login'.");
}
if (session.expired) fail("Your session has expired. Please reauthenticate using 'aws login'.");
if (!a.includes("--output") || !a.includes("--no-cli-pager")) fail("expected --output json --no-cli-pager");
const r = a.includes("--region") ? a[a.indexOf("--region") + 1] : "us-east-1";
const has = (...w) => w.every((x, i) => a[i] === x);
const out = (o) => {
  // A little work, so a parallel run overlaps.
  setTimeout(() => {
    log("end");
    process.stdout.write(JSON.stringify(o));
  }, 50);
};
const inst = (id, name, state) => ({ InstanceId: id, InstanceType: "m7g.large", State: { Name: state }, Tags: [{ Key: "Name", Value: name }], LaunchTime: "2026-12-01T10:00:00+00:00", Placement: { AvailabilityZone: `${r}a` } });
if (has("sts", "get-caller-identity")) out({ UserId: "AROA:alex", Account: "123456789012", Arn: "arn:aws:sts::123456789012:assumed-role/AWSReservedSSO_AdministratorAccess_0123456789abcdef/alex" });
else if (has("iam", "list-account-aliases")) out({ AccountAliases: ["acme-prod"] });
else if (has("ec2", "describe-regions")) out({ Regions: [{ RegionName: "us-east-1" }, { RegionName: "eu-west-1" }, { RegionName: "us-west-2" }] });
else if (has("s3api", "list-buckets")) out({ Buckets: [{ Name: "a" }, { Name: "b" }, { Name: "c" }] });
else if (has("ec2", "describe-instances")) out({ Reservations: r === "us-east-1" ? [{ Instances: [inst("i-1", "web-1", "running"), inst("i-2", "ci", "stopped")] }] : [{ Instances: [inst("i-3", "web-eu", "running")] }] });
else if (has("ecs", "list-clusters")) out({ clusterArns: r === "us-east-1" ? ["arn:aws:ecs:us-east-1:123456789012:cluster/prod"] : [] });
else if (has("ecs", "describe-clusters")) out({ clusters: [{ clusterName: "prod", status: "ACTIVE", runningTasksCount: 7, pendingTasksCount: 1, activeServicesCount: 3 }] });
else if (has("rds", "describe-db-instances")) {
  if (process.env.FAKE_AWS_RDS === "deny") fail("An error occurred (AccessDenied) when calling the DescribeDBInstances operation: not authorized", 254);
  out({ DBInstances: [{ DBInstanceIdentifier: `orders-${r}`, Engine: "postgres", DBInstanceClass: "db.r7g.large", DBInstanceStatus: "available" }] });
} else if (has("eks", "list-clusters")) out({ clusters: r === "us-east-1" ? ["ml"] : [] });
else if (has("lambda", "list-functions")) out({ Functions: r === "us-east-1" ? [{}, {}, {}] : [{}] });
else if (has("cloudwatch", "describe-alarms")) out({ MetricAlarms: r === "eu-west-1" ? [{ AlarmName: "5xx high", Namespace: "AWS/ApplicationELB", MetricName: "HTTPCode_Target_5XX_Count", StateReason: "Threshold Crossed", StateUpdatedTimestamp: "2026-12-24T10:00:00+00:00" }] : [], CompositeAlarms: [] });
else fail(`unknown ${a.join(" ")}`, 252);
