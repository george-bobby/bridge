/**
 * AWS through the aws CLI's own logins (logins.js): every profile in
 * ~/.aws/config (the ones Settings leaves on, harness `awsHidden`; all by
 * default), each signed in its own way: an SSO profile by `aws sso login`
 * (one login per SSO session), a console login by `aws login`. A profile whose
 * login ended is signed out on its own; the others keep reading. For each
 * signed-in profile: who it is, what's running and what's alarming in its
 * region (or the regions Settings picks, harness `awsRegions`). Read-only.
 * Each service answers on its own, so a permission a role lacks empties one
 * part and says why in `errors`.
 *
 * The identity calls run one at a time (each renews its login when due, and
 * profiles on one SSO session share its token), then the rest four at a
 * time: every aws process is a Python start, about ten per profile and region.
 */

const logins = require("./logins");

const REGION = /^[a-z]{2}(-gov)?-[a-z]+-\d$/;
const PROFILE = /^[\w.+@-]{1,64}$/;
const DAY = 86_400_000;

const aws = (args, { profile, region } = {}) =>
  logins.json("aws", [...args, "--output", "json", "--no-cli-pager", ...(profile ? ["--profile", profile] : []), ...(region ? ["--region", region] : [])]);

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

/** A profile's region: AWS_REGION, else its `region`, else us-east-1. */
function regionOf(c = {}) {
  const r = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || c.region || "";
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

// Account aliases and the region list change rarely: once a day.
const daily = new Map();
async function once(key, load) {
  const c = daily.get(key);
  if (c && Date.now() - c.at < DAY) return c.value;
  const value = await load();
  daily.set(key, { at: Date.now(), value });
  return value;
}

// Profiles signed in at least once since the server started: a later sign-out is "Log in again".
const seen = new Set();

const time = (s) => (s ? Date.parse(s) || 0 : 0);

/** One profile's services in one region: each job returns its own part, or its error. */
function regionJobs(profile, r) {
  const at = { profile, region: r };
  const job = (service, run) => () =>
    run().then(
      (value) => ({ profile, r, service, value }),
      (error) => ({ profile, r, service, error }),
    );
  return [
    job("ec2", async () =>
      ((await aws(["ec2", "describe-instances", "--filters", "Name=instance-state-name,Values=pending,running,stopping,stopped"], at)).Reservations || [])
        .flatMap((x) => x.Instances || [])
        .map((i) => ({
          id: i.InstanceId,
          name: ((i.Tags || []).find((t) => t.Key === "Name") || {}).Value || "",
          type: i.InstanceType || "",
          state: (i.State && i.State.Name) || "",
          zone: (i.Placement && i.Placement.AvailabilityZone) || r,
          launchedAt: time(i.LaunchTime),
          profile,
          region: r,
          url: link.instance(r, i.InstanceId),
        })),
    ),
    job("ecs", async () => {
      const arns = (await aws(["ecs", "list-clusters"], at)).clusterArns || [];
      if (!arns.length) return [];
      return ((await aws(["ecs", "describe-clusters", "--clusters", ...arns.slice(0, 100)], at)).clusters || []).map((c) => ({
        name: c.clusterName,
        status: String(c.status || "").toLowerCase(),
        tasks: c.runningTasksCount || 0,
        pending: c.pendingTasksCount || 0,
        services: c.activeServicesCount || 0,
        profile,
        region: r,
        url: link.cluster(r, c.clusterName),
      }));
    }),
    job("rds", async () =>
      ((await aws(["rds", "describe-db-instances"], at)).DBInstances || []).map((d) => ({
        id: d.DBInstanceIdentifier,
        engine: d.Engine || "",
        size: d.DBInstanceClass || "",
        status: d.DBInstanceStatus || "",
        profile,
        region: r,
        url: link.database(r, d.DBInstanceIdentifier),
      })),
    ),
    job("eks", async () => ((await aws(["eks", "list-clusters"], at)).clusters || []).map((name) => ({ name, profile, region: r, url: link.kubernetes(r, name) }))),
    job("lambda", async () => ((await aws(["lambda", "list-functions"], at)).Functions || []).length),
    job("alarms", async () => {
      const o = await aws(["cloudwatch", "describe-alarms", "--state-value", "ALARM"], at);
      return [...(o.MetricAlarms || []), ...(o.CompositeAlarms || [])].map((a) => ({
        name: a.AlarmName,
        metric: [a.Namespace, a.MetricName].filter(Boolean).join(" · "),
        reason: String(a.StateReason || "").split("\n")[0].slice(0, 300),
        since: time(a.StateUpdatedTimestamp),
        profile,
        region: r,
        url: link.alarm(r, a.AlarmName),
      }));
    }),
  ];
}

/** One profile: who it is, or that its login ended and what logs it in again. */
async function identify(name, config) {
  const c = config[name] || {};
  const base = { name, kind: logins.awsKind(c), sso: c.sso_session || "", region: regionOf(c), ...logins.login("aws", logins.awsLogin(name)) };
  try {
    const id = await aws(["sts", "get-caller-identity"], { profile: name });
    seen.add(name);
    const alias = await once(`alias:${id.Account}`, async () => ((await aws(["iam", "list-account-aliases"], { profile: name })).AccountAliases || [])[0] || "").catch(() => "");
    return { ...base, signedIn: true, account: id.Account || "", arn: id.Arn || "", ...who(id.Arn || ""), alias };
  } catch (e) {
    if (e.missing) throw e;
    return { ...base, signedIn: false, expired: seen.has(name) || !e.never, reason: String(e.message || e) };
  }
}

/**
 * Everything the AWS page shows: every profile (its own sign-in), and for the
 * signed-in ones you watch, their resources in `regions` (or each one's own).
 */
async function load({ hidden = [], regions: pick = [] } = {}) {
  const config = logins.awsConfig();
  const listed = (await logins.run("aws", ["configure", "list-profiles"])).split("\n").map((l) => l.trim()).filter((p) => PROFILE.test(p));
  const names = [...new Set([...listed, ...Object.keys(config).filter((p) => PROFILE.test(p))])];
  if (!names.length) names.push("default");
  const off = new Set(hidden);
  const profiles = [];
  for (const name of names.slice(0, 12)) profiles.push(off.has(name) ? { name, kind: logins.awsKind(config[name]), watched: false } : { ...(await identify(name, config)), watched: true });
  const live = profiles.filter((p) => p.watched && p.signedIn);
  const watch = [...new Set(pick.filter((r) => REGION.test(r)))].slice(0, 6);
  const regionsOf = (p) => (watch.length ? watch : [p.region]);
  const errors = {};
  const first = live[0];
  const [available, ...rest] = await limit([
    () => (first ? once("regions", async () => ((await aws(["ec2", "describe-regions"], { profile: first.name, region: first.region })).Regions || []).map((x) => x.RegionName).filter(Boolean).sort()).catch(() => []) : Promise.resolve([])),
    ...live.map((p) => () => aws(["s3api", "list-buckets"], { profile: p.name }).then((o) => ({ profile: p.name, buckets: (o.Buckets || []).length }), (error) => ({ profile: p.name, service: "s3", error }))),
    ...live.flatMap((p) => regionsOf(p).flatMap((r) => regionJobs(p.name, r))),
  ]);
  const out = { instances: [], clusters: [], databases: [], kubernetes: [], alarms: [] };
  const into = { ec2: "instances", ecs: "clusters", rds: "databases", eks: "kubernetes", alarms: "alarms" };
  const counts = Object.fromEntries(live.map((p) => [p.name, Object.fromEntries(regionsOf(p).map((r) => [r, { instances: 0, running: 0, tasks: 0, services: 0, functions: null, databases: 0, kubernetes: 0 }]))]));
  const buckets = {};
  const many = live.length > 1;
  for (const part of rest) {
    const where = [many ? part.profile : "", part.r && (watch.length > 1 || many) ? part.r : ""].filter(Boolean).join(" · ");
    if (part.error) {
      // The login ended mid-load: that profile is signed out, not one service.
      if (part.error.signedOut) {
        Object.assign(profiles.find((p) => p.name === part.profile), { signedIn: false, expired: true, reason: String(part.error.message) });
        continue;
      }
      const msg = String(part.error.message || part.error);
      errors[part.service] = errors[part.service] || (where ? `${where}: ${msg}` : msg);
      continue;
    }
    if (part.buckets !== undefined) {
      buckets[part.profile] = part.buckets;
      continue;
    }
    const c = counts[part.profile][part.r];
    if (part.service === "lambda") c.functions = part.value;
    else out[into[part.service]].push(...part.value);
    if (part.service === "ec2") Object.assign(c, { instances: part.value.length, running: part.value.filter((i) => i.state === "running").length });
    if (part.service === "ecs") Object.assign(c, { tasks: part.value.reduce((s, x) => s + x.tasks, 0), services: part.value.reduce((s, x) => s + x.services, 0) });
    if (part.service === "rds") c.databases = part.value.length;
    if (part.service === "eks") c.kubernetes = part.value.length;
  }
  const signedIn = profiles.some((p) => p.watched && p.signedIn);
  for (const k of Object.keys(out)) out[k] = out[k].filter((x) => profiles.find((p) => p.name === x.profile).signedIn);
  out.instances.sort((a, b) => (a.state === "running" ? 0 : 1) - (b.state === "running" ? 0 : 1) || b.launchedAt - a.launchedAt);
  out.clusters.sort((a, b) => b.tasks - a.tasks || a.name.localeCompare(b.name));
  out.alarms.sort((a, b) => b.since - a.since);
  // What logs the signed-out profiles in, once per command (profiles on one SSO session share theirs).
  const outs = profiles.filter((p) => p.watched && !p.signedIn && p.loginCommand);
  const needs = [...new Set(outs.map((p) => p.loginCommand))].map((cmd) => {
    const ps = outs.filter((p) => p.loginCommand === cmd);
    return { login: ps[0].login, loginCommand: cmd, profiles: ps.map((p) => p.name), expired: ps.some((p) => p.expired) };
  });
  const single = !signedIn && needs.length === 1 ? needs[0] : null;
  return {
    configured: true,
    signedIn,
    // Some profiles signed out while others read: sources.js reads again as soon as a login lands.
    partial: signedIn && outs.length > 0,
    expired: !signedIn && profiles.some((p) => p.watched && p.expired),
    reason: signedIn ? "" : (profiles.find((p) => p.watched && p.reason) || {}).reason || "",
    login: single ? single.login : "",
    loginCommand: single ? single.loginCommand : "",
    logins: needs,
    profiles,
    regions: [...new Set(live.flatMap(regionsOf))],
    available: available.length ? available : [...new Set(live.flatMap(regionsOf))],
    ...out,
    counts,
    buckets,
    errors,
    at: Date.now(),
  };
}

module.exports = { load, who, REGION };
