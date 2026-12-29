# Connecting Slack

Bridge reads Slack as you, with a user token. There's no bot: nothing to invite and nothing to add to any channel. It reads what you can read, and posts only when you press Reply or approve a draft.

## Create the Slack app

Slack only issues tokens to an app, so you create a small one once and install it to yourself:

1. In Settings › Feeds › Slack, press **Create the Slack app**. Slack's own Create an app page opens with Bridge's manifest ([`docs/manifest.json`](../manifest.json) in Bridge's folder) filled in.
2. Pick your workspace and create it.
3. Choose **Install to Workspace** and allow it. Some workspaces need an admin to approve new apps first; it's then approved once, for you.
4. Copy the **User OAuth Token** (`xoxp-…`) from **OAuth & Permissions**.
5. In Bridge, paste it in Settings › Feeds › Slack, then **Save & restart**.

## What the scopes are for

- `search:read`: your mentions, for the Slack page
- `channels:history`, `groups:history`, `im:history`, `mpim:history`: reading a thread
- `channels:read`, `groups:read`, `im:read`, `mpim:read`, `users:read`: channel and people names
- `chat:write`: replying in a thread, as you, when you press Reply

The app hands the token to the server once, when you save it. The server keeps it in `.env` on your Mac, never sends it back (Settings only shows that it's set), and keeps it out of the environment sessions inherit.

## The Slack page

- **Mentions**: messages that mention you, read again every couple of minutes while Bridge is on screen. Pick one to read its thread.
- **A thread**: read it, Reply in it as yourself, open it in Slack, or Start session on it in the project you pick. A thread that has a session links to it.

Nothing on Slack starts work on its own: a worker runs only on a thread you hand it.

## Workers on threads

Paste a Slack thread link on the New task page, alone or with your instructions, or Start session on a thread, and a worker starts on it in the project you pick: its brief is the thread link, the thread's text and your instructions, and it works it like any other task, reporting back when it's done. The chat is named after the thread's first message; without a token Bridge can't read it, so the chat takes your instructions' first line, or the thread's day, and the worker reads the thread itself.

Workers read threads through Claude Code's own Slack connector, so to have one pick up a later reply, tell it in its chat; your token powers Bridge's own pages and replies.
