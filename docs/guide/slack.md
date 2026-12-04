# Connecting Slack

Slack only issues tokens to an app, so you create a small one once. There are two kinds, and Bridge takes either token in the same place:

- **User token** (`xoxp-…`): Bridge reads Slack as you. It finds every message that mentions you, reads any thread you can read, and replies as you when you press Reply. Nothing to invite anywhere.
- **Bot token** (`xoxb-…`): for workspaces whose admins don't allow apps that act as you. Bridge reads only the channels you invite its bot to, finds the messages there that mention you (or the bot), and adds reactions as Bridge. It can't read DMs or reply as you.

Try the user-token app first. If your workspace declines it, use the bot-token app, or no app at all (see Workers on threads below).

## Create the Slack app

1. Open [api.slack.com/apps](https://api.slack.com/apps) and choose **Create New App › From a manifest**. If you already made one that was declined, open it instead and replace its manifest under **App Manifest**.
2. Pick your workspace and paste one of Bridge's manifests, from Bridge's folder: [`docs/manifest.json`](../manifest.json) for a user token, [`docs/bot.json`](../bot.json) for a bot token.
3. Choose **Install to Workspace** (or **Request to Install**) and allow it. Some workspaces need an admin to approve new apps first.
4. Copy the token from **OAuth & Permissions**: the **User OAuth Token** (`xoxp-…`) or the **Bot User OAuth Token** (`xoxb-…`).
5. In Bridge, paste it in Settings › Sources › Slack. With a bot token, also fill in **Your member ID**: in Slack, open your profile, choose **⋯ › Copy member ID** (it starts with `U`). Then **Save & restart**.
6. With a bot token, invite the bot to each channel you want Bridge to watch: `/invite @Bridge` in that channel.

## What the scopes are for

User token (`docs/manifest.json`):

- `search:read`: your mentions, for the Slack page
- `channels:history`, `groups:history`, `im:history`, `mpim:history`: reading a thread
- `channels:read`, `groups:read`, `im:read`, `mpim:read`, `users:read`: channel and people names
- `chat:write`: replying in a thread, as you, when you press Reply

Bot token (`docs/bot.json`), all limited to the channels the bot is in:

- `channels:history`, `groups:history`: reading the channels' recent messages and threads, to find your mentions
- `channels:read`, `groups:read`: which channels the bot is in, and their names
- `users:read`: people's names and pictures (leave it out if your admin asks; Bridge then shows member IDs)
- `reactions:write`: a reaction on a message, as Bridge, when you click one

The app hands the token to the server once, when you save it. The server keeps it in `.env` on your Mac, never sends it back (Settings only shows that it's set), and keeps it out of the environment sessions inherit.

## The Slack page

- **Mentions**: messages that mention you, read again every couple of minutes while Bridge is on screen. With a bot token, these are the last week's messages in the bot's channels that mention you or the bot. Pick one to read its thread.
- **A thread**: read it, open it in Slack, or Start session on it in the project you pick. With a user token you can Reply in it as yourself; with a bot token you can react to the message (👀, ✅, 👍) as Bridge instead. A thread that has a session links to it.

Nothing on Slack starts work on its own: a worker runs only on a thread you hand it.

## Workers on threads

Paste a Slack thread link on the New task page, or Start session on a thread, and a worker starts on it in the project you pick: its brief is the thread link and the thread's text, and it works it like any other task, reporting back when it's done.

Workers read threads through Claude Code's own Slack connector, not your token, so this works with no Slack app at all: if your workspace allows neither app, skip the setup above and paste thread links. To have a worker pick up a later reply, tell it in its chat.
