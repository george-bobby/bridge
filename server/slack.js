/**
 * The native Slack connector: your own Slack account through a user token.
 *
 * A user token (`xoxp-…`) acts as you, so there is no bot to invite and
 * nothing to add to a channel: it reads what you can read and posts as you.
 * Getting one takes a Slack app installed to yourself once, from the manifest
 * in docs/manifest.json.
 *
 *   status     who the token is, and in which workspace
 *   mentions   recent messages that mention you, newest first
 *   thread     a thread's messages, with names
 *   reply      post in a thread, as you (only ever on your click)
 *   recipient  whom a session's post would reach, for its approval card
 *
 * Read when asked (the app's Slack page, a chat made from a link, a post's
 * approval card naming its recipient); nothing
 * reads Slack in the background.
 *
 * The token lives in .env as SLACK_USER_TOKEN, is read by the server only,
 * and is removed from the environment sessions inherit.
 */

const fs = require("fs");
const path = require("path");
const env = require("./env");

/** Slack's own create-an-app page with Bridge's manifest filled in (its documented `manifest_json` link). */
function createUrl() {
  try {
    const manifest = JSON.stringify(JSON.parse(fs.readFileSync(path.join(__dirname, "..", "docs", "manifest.json"), "utf8")));
    return `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(manifest)}`;
  } catch {
    return "https://api.slack.com/apps?new_app=1";
  }
}

const token = () => env.slackUserToken;
const configured = () => /^xox[pe]-/.test(token() || "");

async function call(method, params = {}) {
  if (!configured()) throw new Error("Slack isn't connected: add SLACK_USER_TOKEN in Settings");
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") body.set(k, String(v));
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token()}`, "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(20_000),
  });
  const out = await res.json().catch(() => ({}));
  if (!out.ok) throw new Error(out.error === "missing_scope" ? `Slack token is missing the ${out.needed || "required"} scope` : `Slack: ${out.error || res.status}`);
  return out;
}

/* ------------------------------------------------------------- caches */

let me = null;
let meAt = 0;
// Names by id, kept a day (a rename shows by then) or until `status({ refresh })`.
const NAMES_TTL = 24 * 3600_000;
const users = new Map(); // id -> { at, name: Promise }
const channels = new Map();

/** `look()` once per id a day; a failed one is asked again next time. */
function named(map, id, look, fallback) {
  const hit = map.get(id);
  if (hit && Date.now() - hit.at < NAMES_TTL) return hit.name;
  for (const [k, v] of map) if (Date.now() - v.at >= NAMES_TTL) map.delete(k);
  const entry = { at: Date.now() };
  entry.name = look().catch(() => {
    if (map.get(id) === entry) map.delete(id);
    return fallback;
  });
  map.set(id, entry);
  return entry.name;
}

async function status({ refresh = false } = {}) {
  if (!configured()) return { configured: false, create: createUrl() };
  if (refresh) {
    users.clear();
    channels.clear();
    recipients.clear();
  }
  if (!me || refresh || Date.now() - meAt > 10 * 60_000) {
    const a = await call("auth.test");
    me = { configured: true, team: a.team, teamId: a.team_id, user: a.user, userId: a.user_id, url: a.url };
    meAt = Date.now();
  }
  return me;
}

async function user(id) {
  if (!id) return { name: "someone", avatar: "" };
  return named(users, id, () => call("users.info", { user: id }).then((u) => ({ name: u.user.profile.display_name || u.user.real_name || u.user.name, avatar: u.user.profile.image_72 || "" })), { name: id, avatar: "" });
}

async function channel(id) {
  return named(channels, id, () => call("conversations.info", { channel: id }).then((c) => (c.channel.is_im ? "Direct message" : `#${c.channel.name}`)), "");
}

const recipients = new Map();

/** Whom a post to `id` (a channel, DM or user id) reaches: `#name`, `@name` or "a group DM"; "" when Slack can't say. */
async function recipient(id) {
  if (!configured() || !/^[CDGUW][A-Z0-9]{4,}$/.test(String(id || ""))) return "";
  if (/^[UW]/.test(id)) return user(id).then((u) => (u.name === id ? "" : `@${u.name}`));
  return named(
    recipients,
    id,
    () => call("conversations.info", { channel: id }).then(async ({ channel: c }) => (c.is_im ? `@${(await user(c.user)).name}` : c.is_mpim ? "a group DM" : `#${c.name}`)),
    "",
  );
}

/** `<@U123>` and `<#C123|name>` to readable names, for display. */
async function humanize(text) {
  let out = String(text || "");
  for (const id of new Set([...out.matchAll(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g)].map((m) => m[1]))) {
    const u = await user(id);
    out = out.replaceAll(new RegExp(`<@${id}(\\|[^>]*)?>`, "g"), `@${u.name}`);
  }
  return out.replace(/<#[A-Z0-9]+\|([^>]+)>/g, "#$1").replace(/<(https?:[^|>]+)\|([^>]+)>/g, "$2").replace(/<(https?:[^>]+)>/g, "$1");
}

/* ------------------------------------------------------------ reading */

async function mentions() {
  const s = await status();
  const out = await call("search.messages", { query: `<@${s.userId}>`, sort: "timestamp", sort_dir: "desc", count: 40 });
  const matches = (out.messages && out.messages.matches) || [];
  return Promise.all(
    matches.map(async (m) => {
      const u = await user(m.user);
      const thread = (String(m.permalink).match(/thread_ts=(\d+\.\d+)/) || [])[1] || m.ts;
      return {
        ts: m.ts,
        user: m.user || "",
        threadTs: thread,
        channelId: m.channel && m.channel.id,
        channel: m.channel && m.channel.is_im ? "Direct message" : m.channel && m.channel.name ? `#${m.channel.name}` : "",
        who: u.name,
        avatar: u.avatar,
        text: await humanize(m.text),
        permalink: m.permalink,
      };
    }),
  );
}

async function thread({ channelId, threadTs }) {
  const out = await call("conversations.replies", { channel: channelId, ts: threadTs, limit: 200 });
  const messages = await Promise.all(
    (out.messages || []).map(async (m) => {
      const u = await user(m.user);
      return { ts: m.ts, user: m.user || "", who: m.user ? u.name : m.username || "bot", avatar: u.avatar, text: await humanize(m.text), files: (m.files || []).map((f) => f.name) };
    }),
  );
  return { channelId, threadTs, channel: await channel(channelId), messages };
}

async function reply({ channelId, threadTs, text }) {
  const t = String(text || "").trim();
  if (!t) throw new Error("empty reply");
  const out = await call("chat.postMessage", { channel: channelId, thread_ts: threadTs, text: t });
  return { ts: out.ts };
}

/** Who asked and what, for a chat made from a pasted link. Best effort. */
async function describeThread({ channelId, threadTs }) {
  if (!configured()) return null;
  const t = await thread({ channelId, threadTs });
  const root = t.messages[0];
  return root ? { who: root.who, channel: t.channel, text: root.text, userId: root.user } : null;
}

module.exports = { configured, status, mentions, thread, reply, describeThread, recipient };
