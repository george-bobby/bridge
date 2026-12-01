#!/usr/bin/env node
/**
 * Render `skills/` into `.claude/` with this machine's .env baked in.
 *
 * The pipeline skill is a prompt, not code: a running Claude session cannot
 * read `process.env`, so the Slack id, the repo path and the Linear parameters
 * have to be *substituted in* before the session starts. `./install.sh` calls
 * this, then symlinks the result into `~/.claude`.
 *
 * That is why `skills/` is committed and `.claude/commands|skills` are
 * gitignored: the sources are the repo's, the rendered copies are yours.
 *
 * A `{{TOKEN}}` with no value is a hard error, not an empty string: a prompt
 * that silently says "work in ``" fails in a far more confusing place. The
 * optional-by-design values are handled explicitly below.
 */

const fs = require("fs");
const path = require("path");

const env = require("./env");

const ROOT = path.join(__dirname, "..");
const TEMPLATES = path.join(ROOT, "skills");
// Gitignored. A file here replaces the committed template of the same name, so
// a skill written for one company's repo never has to be published.
const LOCAL = path.join(ROOT, "skills.local");
const OUT = {
  "slack-fetch-pipeline/SKILL.md": path.join(
    ROOT,
    ".claude",
    "skills",
    "slack-fetch-pipeline",
    "SKILL.md"
  ),
};

/** A roster as a prose list the prompt can read: `Alice \`U01\`, Bob \`U02\``. */
function rosterLine(people, ifEmpty) {
  if (!people.length) return ifEmpty;
  return people.map((p) => `${p.name} \`${p.id}\``).join(", ");
}

/** Ask git and gh directly when identity.js hasn't run yet (a fresh install). */
function quick(cmd, args) {
  try {
    return require("child_process").execFileSync(cmd, args, { encoding: "utf8", timeout: 8000, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, PATH: `${env.extraPath}:${process.env.PATH || ""}` } }).trim();
  } catch {
    return "";
  }
}

function table() {
  const scope = env.targetScope || "the whole repo";
  const repo = String(env.targetRepo || "").replace(/\/+$/, "");
  if (!env.githubRepo && repo) env.githubRepo = require("./identity").slugOf(quick("git", ["-C", repo, "remote", "get-url", "origin"]));
  if (!env.githubLogin) env.githubLogin = quick("gh", ["api", "user", "--jq", ".login"]);
  return {
    PROJECT_DIR: ROOT,
    SLACK_USER_ID: env.slackUserId,
    SLACK_USER_NAME: env.slackUserName,
    GITHUB_LOGIN: env.githubLogin,
    GITHUB_REPO: env.githubRepo,
    TARGET_REPO: repo,
    TARGET_SCOPE: scope,
    WORKTREE_ROOT: env.worktreeRoot || (repo ? `${repo}-worktrees` : ""),
    PRODUCT_NAME: env.productName,
    PRODUCT_URL: env.productUrl,
    PIPELINE_MODEL: env.pipelineModel,
    LINEAR_WORKSPACE: env.linearWorkspace,
    LINEAR_TEAM: env.linearTeam,
    LINEAR_ISSUE_PREFIX: env.linearIssuePrefix,
    // Optional: most teams file straight into the team with no project.
    LINEAR_PROJECT_CLAUSE: env.linearProject
      ? `, project **${env.linearProject}**`
      : " (no project — leave it unset)",
    PRODUCT_TEAM_LIST: rosterLine(
      env.productTeam,
      "(no product-side roster configured — judge by the request itself)"
    ),
    ENGINEER_TEAM_LIST: rosterLine(
      env.engineerTeam,
      "(no engineering roster configured — judge by the request itself)"
    ),
  };
}

/**
 * `{{IF KEY}}…{{ELSE}}…{{ENDIF}}` keeps one side by whether KEY has a value:
 * the Linear steps drop out of the render when the pipeline's project has no
 * Linear tickets (`linear: "none"` resolves no LINEAR_TEAM at all). Optional
 * {{ELSE}}; no nesting.
 */
function render(text, values, file) {
  const kept = text.replace(/\{\{IF ([A-Z0-9_]+)\}\}([\s\S]*?)\{\{ENDIF\}\}/g, (m, key, body) => {
    const i = body.indexOf("{{ELSE}}");
    const [yes, no] = i < 0 ? [body, ""] : [body.slice(0, i), body.slice(i + "{{ELSE}}".length)];
    return values[key] ? yes : no;
  });
  const missing = new Set();
  const out = kept.replace(/\{\{([A-Z0-9_]+)\}\}/g, (whole, key) => {
    const v = values[key];
    if (v === undefined || v === "") {
      missing.add(key);
      return whole;
    }
    return String(v);
  });
  if (missing.size) {
    throw new Error(
      `${file}: no value for ${[...missing].join(", ")} — set ${missing.size > 1 ? "them" : "it"} in ${env.ENV_FILE} (see .env.example)`
    );
  }
  return out;
}

/**
 * A skill whose values aren't known yet (nothing connected, no project) is
 * skipped with a warning rather than failing the install: the Slack pipeline
 * just isn't available until Settings has what it needs.
 */
function main() {
  const values = table();
  const written = [];
  for (const [rel, dest] of Object.entries(OUT)) {
    const local = path.join(LOCAL, rel);
    const src = fs.existsSync(local) ? local : path.join(TEMPLATES, rel);
    const text = fs.readFileSync(src, "utf8");
    let out;
    try {
      out = render(text, values, rel);
    } catch (e) {
      console.warn(`  skipped ${e.message.replace(/ — set .*$/, "")}. Pick the pipeline's project in Settings › Sources and connect GitHub, or set them in .env.`);
      continue;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, out);
    written.push(dest);
  }
  return written;
}

if (require.main === module) {
  try {
    for (const f of main()) console.log(`  rendered ${path.relative(ROOT, f)}`);
  } catch (e) {
    console.error(`error: ${e.message}`);
    process.exit(1);
  }
}
