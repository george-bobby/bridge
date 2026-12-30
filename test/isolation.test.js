/**
 * npm test's environment (scripts/test.js): a session's git and gh settings
 * never reach the tests, whoever runs them.
 */

const test = require("node:test");
const assert = require("node:assert");
const { testEnv } = require("../scripts/test");

const leaked = (env) => Object.keys(env).filter((k) => /^(GIT_|GH_)/.test(k) || ["GITHUB_TOKEN", "GITHUB_LOGIN"].includes(k));

test("a session's git config, identity and gh token are left out of the tests' environment", () => {
  const session = {
    PATH: "/usr/bin",
    CI: "true",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "url.https://github.com/.insteadOf",
    GIT_CONFIG_VALUE_0: "git@github.com:",
    GIT_CONFIG_GLOBAL: "/elsewhere/.gitconfig",
    GIT_AUTHOR_NAME: "a",
    GIT_AUTHOR_EMAIL: "a@example.com",
    GIT_COMMITTER_NAME: "a",
    GIT_COMMITTER_EMAIL: "a@example.com",
    GIT_TERMINAL_PROMPT: "0",
    GH_TOKEN: "tok",
    GH_HOST: "github.com",
    GITHUB_TOKEN: "tok",
    GITHUB_LOGIN: "a",
    CLAUDE_CONFIG_DIR: "/elsewhere/.claude",
  };
  const env = testEnv(session, "/scratch");
  assert.deepEqual(leaked(env), []);
  assert.deepEqual(env, { PATH: "/usr/bin", CI: "true", HOME: "/scratch" }, "the rest passes through");
});

test("this run's own environment carries none of them", () => {
  assert.deepEqual(leaked(process.env), [], "npm test runs every file through testEnv");
});
