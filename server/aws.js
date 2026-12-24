/**
 * AWS through the aws CLI's own login (`aws login`, or `aws sso login` for an
 * SSO profile; logins.js): who you are, what's running and what's alarming in
 * the regions you watch (Settings › Sources › AWS, harness `awsRegions`; the
 * profile's region by default). Read-only. Each service answers on its own, so
 * a permission you lack empties one part and says why in `errors`.
 *
 * The identity call runs alone first (it renews the login when due), then the
 * rest four at a time: every aws process is a Python start, about ten a load.
 */

const logins = require("./logins");

const REGION = /^[a-z]{2}(-gov)?-[a-z]+-\d$/;
const DAY = 86_400_000;

const aws = (args, region) => logins.json("aws", [...args, "--output", "json", "--no-cli-pager", ...(region ? ["--region", region] : [])]);

/** `jobs` (functions returning promises) run `n` at a time, results in order. */
async function limit(jobs, n = 4) {
  const out = new Array(jobs.length);
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const i = next++;
      out[i] = await jobs[i]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, jobs.length) }, worker));
  return out;
}

/** The profile's region: AWS_REGION, else its `region`, else us-east-1. */
function profileRegion() {
  const r = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || (logins.awsConfig()[logins.awsProfile()] || {}).region || "";
  return REGION.test(r) ? r : "us-east-1";
}

const host = (r) => `https://${r}.console.aws.amazon.com`;
const link = {
  instance: (r, id) => `${host(r)}/ec2/home?region=${r}#InstanceDetails:instanceId=${encodeURIComponent(id)}`,
  cluster: (r, name) => `${host(r)}/ecs/v2/clusters/${encodeURIComponent(name)}/services?region=${r}`,
  database: (r, id) => `${host(r)}/rds/home?region=${r}#database:id=${encodeURIComponent(id)};is-cluster=false`,
  kubernetes: (r, name) => `${host(r)}/eks/home?region=${r}#/clusters/${encodeURIComponent(name)}`,
  alarm: (r, name) => `${host(r)}/cloudwatch/home?region=${r}#alarmsV2:alarm/${encodeURIComponent(name)}`,
};

/** "AdministratorAccess" and "george" from an assumed-role ARN; the user from an IAM one. */
function who(arn) {
  const role = String(arn).match(/:assumed-role\/([^/]+)\/(.+)$/);
  if (role) return { role: role[1].replace(/^AWSReservedSSO_/, "").replace(/_[0-9a-f]{16}$/, ""), session: role[2] };
  const user = String(arn).match(/:user\/(?:.*\/)?([^/]+)$/);
  if (user) return { role: "", session: user[1] };
  return { role: "", session: /:root$/.test(arn) ? "root" : "" };
}

// The account alias and the region list change rarely: once a day.
const daily = new Map();
async function once(key, load) {
  const c = daily.get(key);
  if (c && Date.now() - c.at < DAY) return c.value;
  const value = await load();
  daily.set(key, { at: Date.now(), value });
  return value;
}

const time = (s) => (s ? Date.parse(s) || 0 : 0);

/** One region's services: each job returns its own part, or its error. */
function regionJobs(r) {
  const job = (service, run) => () =>
    run().then(
      (value) => ({ r, service, value }),
      (error) => ({ r, service, error }),
    );
  return [
    job("ec2", async () =>
      ((await aws(["ec2", "describe-instances", "--filters", "Name=instance-state-name,Values=pending,running,stopping,stopped"], r)).Reservations || [])
        .flatMap((x) => x.Instances || [])
        .map((i) => ({
          id: i.InstanceId,
          name: ((i.Tags || []).find((t) => t.Key === "Name") || {}).Value || "",
          type: i.InstanceType || "",
          state: (i.State && i.State.Name) || "",
          zone: (i.Placement && i.Placement.AvailabilityZone) || r,
          launchedAt: time(i.LaunchTime),
          region: r,
          url: link.instance(r, i.InstanceId),
        })),
    ),
    job("ecs", async () => {
      const arns = (await aws(["ecs", "list-clusters"], r)).clusterArns || [];
      if (!arns.length) return [];
      return ((await aws(["ecs", "describe-clusters", "--clusters", ...arns.slice(0, 100)], r)).clusters || []).map((c) => ({
        name: c.clusterName,
        status: String(c.status || "").toLowerCase(),
        tasks: c.runningTasksCount || 0,
        pending: c.pendingTasksCount || 0,
        services: c.activeServicesCount || 0,
        region: r,
        url: link.cluster(r, c.clusterName),
      }));
    }),
    job("rds", async () =>
      ((await aws(["rds", "describe-db-instances"], r)).DBInstances || []).map((d) => ({
        id: d.DBInstanceIdentifier,
        engine: d.Engine || "",
        size: d.DBInstanceClass || "",
        status: d.DBInstanceStatus || "",
        region: r,
        url: link.database(r, d.DBInstanceIdentifier),
      })),
    ),
    job("eks", async () => ((await aws(["eks", "list-clusters"], r)).clusters || []).map((name) => ({ name, region: r, url: link.kubernetes(r, name) }))),
    job("lambda", async () => ((await aws(["lambda", "list-functions"], r)).Functions || []).length),
    job("alarms", async () => {
      const o = await aws(["cloudwatch", "describe-alarms", "--state-value", "ALARM"], r);
      return [...(o.MetricAlarms || []), ...(o.CompositeAlarms || [])].map((a) => ({
        name: a.AlarmName,
        metric: [a.Namespace, a.MetricName].filter(Boolean).join(" · "),
        reason: String(a.StateReason || "").split("\n")[0].slice(0, 300),
        since: time(a.StateUpdatedTimestamp),
        region: r,
        url: link.alarm(r, a.AlarmName),
      }));
    }),
  ];
}

/** Everything the AWS page shows, for the regions in `watch` (or the profile's). */
async function load(watch = []) {
  const id = await aws(["sts", "get-caller-identity"]);
  const region = profileRegion();
  const regions = [...new Set(watch.filter((r) => REGION.test(r)))].slice(0, 6);
  if (!regions.length) regions.push(region);
  const errors = {};
  const [alias, available, buckets, ...parts] = await limit([
    () => once(`alias:${id.Account}`, async () => ((await aws(["iam", "list-account-aliases"])).AccountAliases || [])[0] || "").catch(() => ""),
    () => once("regions", async () => ((await aws(["ec2", "describe-regions"], region)).Regions || []).map((x) => x.RegionName).filter(Boolean).sort()).catch(() => []),
    () => aws(["s3api", "list-buckets"]).then((o) => (o.Buckets || []).length, (e) => ((errors.s3 = String(e.message || e)), null)),
    ...regions.flatMap(regionJobs),
  ]);
  const out = { instances: [], clusters: [], databases: [], kubernetes: [], alarms: [] };
  const into = { ec2: "instances", ecs: "clusters", rds: "databases", eks: "kubernetes", alarms: "alarms" };
  const counts = Object.fromEntries(regions.map((r) => [r, { instances: 0, running: 0, tasks: 0, services: 0, functions: null, databases: 0, kubernetes: 0 }]));
  for (const p of parts) {
    if (p.error) {
      // The login ended mid-load: the whole page is signed out, not one service.
      if (p.error.signedOut) throw p.error;
      const msg = String(p.error.message || p.error);
      errors[p.service] = errors[p.service] || (regions.length > 1 ? `${p.r}: ${msg}` : msg);
      continue;
    }
    const c = counts[p.r];
    if (p.service === "lambda") c.functions = p.value;
    else out[into[p.service]].push(...p.value);
    if (p.service === "ec2") Object.assign(c, { instances: p.value.length, running: p.value.filter((i) => i.state === "running").length });
    if (p.service === "ecs") Object.assign(c, { tasks: p.value.reduce((s, x) => s + x.tasks, 0), services: p.value.reduce((s, x) => s + x.services, 0) });
    if (p.service === "rds") c.databases = p.value.length;
    if (p.service === "eks") c.kubernetes = p.value.length;
  }
  out.instances.sort((a, b) => (a.state === "running" ? 0 : 1) - (b.state === "running" ? 0 : 1) || b.launchedAt - a.launchedAt);
  out.clusters.sort((a, b) => b.tasks - a.tasks || a.name.localeCompare(b.name));
  out.alarms.sort((a, b) => b.since - a.since);
  return {
    profile: logins.awsProfile(),
    account: id.Account || "",
    arn: id.Arn || "",
    ...who(id.Arn || ""),
    alias,
    region,
    regions,
    available: available.length ? available : regions,
    ...out,
    counts,
    buckets,
    errors,
    at: Date.now(),
  };
}

module.exports = { load, who, REGION };
