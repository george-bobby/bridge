/**
 * The Slack connector on a bot token, against a stubbed fetch: mentions come
 * from the bot's channels (top-level and thread replies, of you or the bot),
 * with permalinks the thread page can open; replying is refused, reacting
 * works, and an unchanged thread isn't read twice.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-slack-"));
Object.assign(process.env, { BRIDGE_ENV_FILE: path.join(tmp, "none.env"), BRIDGE_DATA_DIR: tmp, SLACK_TOKEN: "xoxb-test", SLACK_USER_ID: "UME" });

const now = Math.floor(Date.now() / 1000);
const ts = (ago) => `${now - ago}.000100`;
const calls = [];
global.fetch = async (url, { body }) => {
  const method = url.split("/api/")[1];
  const p = Object.fromEntries(new URLSearchParams(body));
  calls.push({ method, p });
  const ok = (o) => ({ status: 200, json: async () => ({ ok: true, ...o }) });
  if (method === "auth.test") return ok({ team: "Acme", team_id: "T1", url: "https://acme.slack.com/", user: "bridge", user_id: "UBOT" });
  if (method === "users.info") return ok({ user: { name: p.user, profile: { display_name: { UME: "Ada", UBOT: "Bridge" }[p.user] || "Kai" } } });
  if (method === "users.conversations") return ok({ channels: [{ id: "C1", name: "eng" }] });
  if (method === "conversations.history")
    return ok({ messages: [
      { ts: ts(100), user: "UKAI", text: "<@UME> can you look?" },
      { ts: ts(200), user: "UKAI", text: "unrelated", reply_count: 2, latest_reply: ts(50) },
      { ts: ts(9 * 86400), user: "UKAI", text: "old", reply_count: 1, latest_reply: ts(8 * 86400) },
    ] });
  if (method === "conversations.replies") return ok({ messages: [{ ts: ts(200), user: "UKAI", text: "unrelated" }, { ts: ts(50), thread_ts: ts(200), user: "UKAI", text: "<@UBOT> pick this up" }] });
  if (method === "reactions.add") return ok({});
  return { status: 200, json: async () => ({ ok: false, error: "unknown_method" }) };
};

const slack = require("../server/slack");
const store = require("../server/store");

test("a bot token finds mentions of you and the bot in its channels", async () => {
  const s = await slack.status();
  assert.deepStrictEqual([s.mode, s.userId, s.user, s.botId], ["bot", "UME", "Ada", "UBOT"]);
  const m = await slack.mentions();
  assert.deepStrictEqual(m.map((x) => x.text), ["@Bridge pick this up", "@Ada can you look?"]);
  assert.strictEqual(m[0].permalink, `https://acme.slack.com/archives/C1/p${ts(50).replace(".", "")}?thread_ts=${ts(200)}&cid=C1`);
  const link = store.parseSlackLink(m[0].permalink);
  assert.deepStrictEqual([link.channelId, link.threadTs, link.messageTs], ["C1", ts(200), ts(50)]);
  assert.strictEqual(calls.filter((c) => c.method === "conversations.replies").length, 1, "only the thread active this week is read");
});

test("a bot token reacts but never replies", async () => {
  const link = store.parseSlackLink(`https://acme.slack.com/archives/C1/p${ts(100).replace(".", "")}`);
  await assert.rejects(slack.reply({ ...link, text: "hi" }), /user token/);
  assert.deepStrictEqual(await slack.react({ ...link, name: ":eyes:" }), { name: "eyes" });
  const r = calls.find((c) => c.method === "reactions.add");
  assert.deepStrictEqual(r.p, { channel: "C1", timestamp: ts(100), name: "eyes" });
  await assert.rejects(slack.react({ ...link, name: "<script>" }), /emoji/);
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
