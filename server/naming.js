/** Automatic names only. A branch supplied by the caller never comes through here. */
const fs = require("fs");
const accounts = require("./accounts");
const projects = require("./projects");
const tasks = require("./tasks");
const store = require("./store");
const status = require("./status");

const workspace = (url) => String(url).split("/")[3];
const words = (s) => s.replace(/https?:\/\/\S+/g, " ").trim();
const slug = (s) => tasks.slugify(words(s)).replace(/-$/, "");

// Use the same association as the chat, but don't pick a winner between tickets.
function ticket(project, text) {
  let link;
  for (const [url, id, slug] of store.linearIssues(text)) {
    const key = id.toUpperCase();
    if (link && (link.key !== key || workspace(url) !== workspace(link.url))) return null;
    if (!link?.slug) link = { key, url, slug };
  }
  const plain = words(text);
  const key = status.issueKey({ project, linearUrl: link?.url, text: plain });
  if (!key || (link && link.key !== key)) return null;
  const keys = plain.match(/\b[A-Z][A-Z0-9]{1,9}-\d+\b/g) || [];
  if (keys.some((k) => k !== key)) return null;
  return link || { key };
}

async function lookup(link) {
  const issue = await require("./sources").linearIssue(link.key).catch(() => null);
  return issue && (!link.url || workspace(issue.url) === workspace(link.url)) ? issue : null;
}

function suggested(link, issue, title) {
  const branch = issue?.branch;
  if (branch && /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,119}$/.test(branch) && !/\.\.|\/\.|\/\/|\.lock(?:\/|$)|[./]$/.test(branch)) return branch;
  const label = issue?.title || link.slug || title.replace(link.key, "");
  return slug(`${link.key} ${label}`);
}

async function automatic({ repo, title, text, from, commit, linear, project = projects.of({}, { repo }) }) {
  const link = ticket(project, linear ?? (text.startsWith(title) ? text : `${title}\n${text}`));
  const branch = link ? suggested(link, await lookup(link), title) : slug(title) || slug(tasks.firstLine(words(text))) || "task";
  const wt = commit ? await tasks.forkWorktree({ repo, branch, commit }) : await tasks.createWorktree({ repo, branch, from, unique: true });
  // Only Bridge's own prompt names can follow a ticket attached later.
  if (!link) wt.autoBranch = wt.branch;
  return wt;
}

// A hand-set link (including its removal) wins, just as it does in Details.
// For automatic matches, keep the full brief in the ambiguity check. Tool
// output, which can list many unrelated tickets, isn't an assignment.
function lateTicket(run, meta) {
  const project = projects.of(run, meta);
  if (typeof run.links?.linear === "string") return ticket(project, run.links.linear);
  const messages = run.messages.filter((m) => m.role === "user" || m.role === "assistant").map((m) => m.text);
  const text = [meta.title, run.linearUrl, ...messages].join("\n");
  if (!status.issueKey({ project, text })) return null;
  const brief = fs.readFileSync(tasks.paths(run.runId).brief, "utf8");
  return ticket(project, `${brief}\n${text}`);
}

// A push without -u can leave no upstream. Check each remote too (as the
// project's GitHub account), failing closed if Git can't tell us or if pushes go somewhere else.
async function unpublished(dir, old, next, from, account) {
  const git = (...args) => tasks.git(args, dir, 5000);
  const refs = [old, next].map((b) => `refs/heads/${b}`);
  // Worktree creation from origin/main can set that base as the upstream.
  const upstream = await git("for-each-ref", "--format=%(upstream)", refs[0]);
  if (upstream && upstream !== `refs/remotes/${from}`) return false;
  if (await git("for-each-ref", "--format=%(refname)", `refs/remotes/*/${old}`, `refs/remotes/*/${next}`)) return false;
  for (const remote of (await git("remote")).split("\n").filter(Boolean)) {
    if (await git("remote", "get-url", "--push", "--all", remote) !== await git("remote", "get-url", remote)) return false;
    if (await tasks.git(["ls-remote", "--heads", "--", remote, ...refs], dir, 5000, await accounts.gitEnv(account, dir, [remote]))) return false;
  }
  return (await git("symbolic-ref", "HEAD")) === refs[0];
}

function candidate(id, running) {
  const meta = tasks.readMeta(id);
  if (!meta?.autoBranch || meta.autoBranch !== meta.branch || meta.adopted || meta.archived || meta.status === "cleaned" || running(id)) return null;
  const run = store.loadRun(id);
  if (!run || run.prUrl || meta.prUrl || meta.prUrls?.length || run.links?.prs?.length || run.links?.hidden?.length) return null;
  return { run, meta };
}

async function rename(id, running) {
  const initial = candidate(id, running);
  if (!initial) return false;
  const { run, meta } = initial;
  const link = lateTicket(run, meta);
  if (!link) return false;
  const { worktree, branch } = meta;
  const next = suggested(link, await lookup(link), meta.title);
  const account = (projects.get(projects.of(run, meta)) || {}).github;
  if (next === branch || !(await tasks.linkedWorktree(worktree)) || !(await unpublished(worktree, branch, next, meta.from, account))) return false;
  // Either lookup may have taken seconds. Recheck ownership and the request
  // before renaming the exact old ref, without force or moving a live folder.
  const current = candidate(id, running);
  if (!current || current.meta.branch !== branch || current.meta.worktree !== worktree || tasks.holder(worktree, id)) return false;
  if (current.meta.title !== meta.title || JSON.stringify(lateTicket(current.run, current.meta)) !== JSON.stringify(link)) return false;
  await tasks.git(["branch", "-m", branch, next], worktree);
  tasks.writeMeta(id, { branch: next, autoBranch: "" });
  tasks.appendEvent({ taskId: id, name: "branch", text: `${branch} → ${next} (${link.key})` });
  return true;
}

module.exports = { lookup, suggested, automatic, rename };
