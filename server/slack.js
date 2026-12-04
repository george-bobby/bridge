/**
 * The native Slack connector, on one token of either kind:
 *
 *   user token (xoxp-)  acts as you: reads what you can read, finds your
 *                       mentions with search, replies as you. Its app comes
 *                       from docs/manifest.json.
 *   bot token (xoxb-)   for workspaces that don't allow user-token apps: reads
 *                       only the channels its bot was invited to, finds your
 *                       mentions by reading their recent history, and reacts
 *                       (as the bot) instead of replying. Its app comes from
 *                       docs/bot.json; it needs SLACK_USER_ID to know who you are.
 *
 *   status     who the token is, and in which workspace (`mode` user or bot)
 *   mentions   recent messages that mention you, newest first
 *   thread     a thread's messages, with names
 *   reply      post in a thread, as you (user token, only ever on your click)
 *   react      add a reaction to a message (bot token, only ever on your click)
 *
 * Read when asked (the app's Slack page, a chat made from a link); nothing
 * reads Slack in the background.
 *
 * The token lives in .env as SLACK_TOKEN, is read by the server only, and is
 * removed from the environment sessions inherit.
 */

const env = require("./env");

const token = () => env.slackToken || "";
const configured = () => /^xox[peb]-/.test(token());
const isBot = () => token().startsWith("xoxb-");

const ERRORS = {
  not_in_channel: "Bridge's bot isn't in that channel: invite it there with /invite @Bridge",
  channel_not_found: "Slack can't find that channel for this token (with a bot token, invite the bot there first)",
  ratelimited: "Slack is rate-limiting Bridge: try again in a minute",
};

async function call(method, params = {}) {
  if (!configured()) throw new Error("Slack isn't connected: add SLACK_TOKEN in Settings");
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") body.set(k, String(v));
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token()}`, "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(20_000),
  });
  const out = await res.json().catch(() => ({ error: res.status === 429 ? "ratelimited" : "" }));
  if (!out.ok) {
    if (out.error === "missing_scope") throw new Error(`Slack token is missing the ${out.needed || "required"} scope`);
    throw new Error(ERRORS[out.error] || `Slack: ${out.error || res.status}`);
  }
  return out;
}

/* ------------------------------------------------------------- caches */

let me = null;
let meAt = 0;
const users = new Map();
const channels = new Map();

async function status() {
  if (!configured()) return { configured: false };
  if (!me || Date.now() - meAt > 10 * 60_000) {
    const a = await call("auth.test");
    const base = { configured: true, mode: isBot() ? "bot" : "user", team: a.team, teamId: a.team_id, url: a.url };
    if (!isBot()) me = { ...base, user: a.user, userId: a.user_id };
    else {
      // The token is the bot; you are SLACK_USER_ID.
      const you = env.slackUserId ? await user(env.slackUserId) : null;
      me = { ...base, bot: a.user, botId: a.user_id, user: you ? you.name : "", userId: env.slackUserId || "" };
    }
    meAt = Date.now();
  }
  return me;
}

async function user(id) {
  if (!id) return { name: "someone", avatar: "" };
  if (!users.has(id)) {
    users.set(
      id,
      call("users.info", { user: id })
        .then((u) => ({ name: u.user.profile.display_name || u.user.real_name || u.user.name, avatar: u.user.profile.image_72 || "" }))
        .catch(() => {
          users.delete(id);
          return { name: id, avatar: "" };
        }),
    );
  }
  return users.get(id);
}

async function channel(id) {
  if (!channels.has(id)) {
    channels.set(
      id,
      call("conversations.info", { channel: id })
        .then((c) => (c.channel.is_im ? "Direct message" : `#${c.channel.name}`))
        .catch(() => {
          channels.delete(id);
          return "";
        }),
    );
  }
  return channels.get(id);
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
  if (s.mode === "bot") return botMentions(s);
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

/*
 * A bot can't search, so its mentions come from reading: the last week of
 * each channel it's in, and the replies of threads active in that week. A
 * thread's replies are kept until its latest reply changes, and the whole
 * list for a minute, so the Slack page's poll stays well inside Slack's rate
 * limits.
 */
const WINDOW = 7 * 86400;
const MAX_CHANNELS = 40;
const MAX_THREADS = 60;
const replies = new Map(); // `${channel}:${ts}` -> { latest, messages }
let botList = null;
let botAt = 0;

async function botMentions(s) {
  if (!s.userId) throw new Error("With a bot token, Bridge needs your Slack member ID: add SLACK_USER_ID in Settings › Sources › Slack");
  if (botList && Date.now() - botAt < 60_000) return botList;
  const oldest = Date.now() / 1000 - WINDOW;
  const tags = [`<@${s.userId}`, s.botId ? `<@${s.botId}` : null].filter(Boolean);
  const mentionsYou = (m) => tags.some((t) => String(m.text || "").includes(t));

  const joined = [];
  let cursor = "";
  do {
    const out = await call("users.conversations", { types: "public_channel,private_channel", exclude_archived: true, limit: 200, cursor });
    joined.push(...(out.channels || []));
    cursor = (out.response_metadata && out.response_metadata.next_cursor) || "";
  } while (cursor && joined.length < MAX_CHANNELS);
  for (const c of joined) channels.set(c.id, Promise.resolve(`#${c.name}`));

  const hits = [];
  const threads = [];
  await pool(joined.slice(0, MAX_CHANNELS), 4, async (c) => {
    const out = await call("conversations.history", { channel: c.id, oldest: oldest.toFixed(6), limit: 200 }).catch((e) => {
      if (/scope/.test(e.message)) throw e;
      return { messages: [] };
    });
    for (const m of out.messages || []) {
      if (mentionsYou(m)) hits.push({ c, m });
      if (m.reply_count && Number(m.latest_reply) >= oldest) threads.push({ c, m });
    }
  });
  threads.sort((a, b) => Number(b.m.latest_reply) - Number(a.m.latest_reply));
  await pool(threads.slice(0, MAX_THREADS), 4, async ({ c, m }) => {
    const key = `${c.id}:${m.ts}`;
    let r = replies.get(key);
    if (!r || r.latest !== m.latest_reply) {
      const out = await call("conversations.replies", { channel: c.id, ts: m.ts, oldest: oldest.toFixed(6), limit: 200 }).catch(() => null);
      if (!out) return;
      r = { latest: m.latest_reply, messages: out.messages || [] };
      replies.set(key, r);
    }
    for (const x of r.messages) if (x.ts !== m.ts && mentionsYou(x)) hits.push({ c, m: x });
  });

  hits.sort((a, b) => Number(b.m.ts) - Number(a.m.ts));
  const base = String(s.url || "").replace(/\/?$/, "/");
  botList = await Promise.all(
    hits.slice(0, 40).map(async ({ c, m }) => {
      const u = await user(m.user);
      const threadTs = m.thread_ts || m.ts;
      const link = `${base}archives/${c.id}/p${m.ts.replace(".", "")}`;
      return {
        ts: m.ts,
        user: m.user || "",
        threadTs,
        channelId: c.id,
        channel: `#${c.name}`,
        who: m.user ? u.name : m.username || "bot",
        avatar: u.avatar,
        text: await humanize(m.text),
        permalink: threadTs === m.ts ? link : `${link}?thread_ts=${threadTs}&cid=${c.id}`,
      };
    }),
  );
  botAt = Date.now();
  return botList;
}

/** Run `fn` over `items`, `n` at a time. */
async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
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
  if (isBot()) throw new Error("Replying as you needs a user token: open the thread in Slack to reply");
  const t = String(text || "").trim();
  if (!t) throw new Error("empty reply");
  const out = await call("chat.postMessage", { channel: channelId, thread_ts: threadTs, text: t });
  return { ts: out.ts };
}

/** A reaction on the linked message, as the bot. */
async function react({ channelId, messageTs, name }) {
  if (!isBot()) throw new Error("Reactions are for a bot token: with a user token, reply instead");
  const emoji = String(name || "").replace(/:/g, "");
  if (!/^[a-z0-9_+'-]+$/.test(emoji)) throw new Error("not an emoji name");
  await call("reactions.add", { channel: channelId, timestamp: messageTs, name: emoji }).catch((e) => {
    if (!/already_reacted/.test(e.message)) throw e;
  });
  return { name: emoji };
}

/** Who asked and what, for a chat made from a pasted link. Best effort. */
async function describeThread({ channelId, threadTs }) {
  if (!configured()) return null;
  const t = await thread({ channelId, threadTs });
  const root = t.messages[0];
  return root ? { who: root.who, channel: t.channel, text: root.text, userId: root.user } : null;
}

module.exports = { configured, status, mentions, thread, reply, react, describeThread };
