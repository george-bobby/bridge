# Connecting Slack

Bridge reads Slack as you, with a user token. There's no bot: nothing to invite and nothing to add to any channel. It reads what you can read, and posts only when you press Reply or approve a draft.

## Create the Slack app

Slack only issues tokens to an app, so you create a small one once and install it to yourself:

1. Open [api.slack.com/apps](https://api.slack.com/apps) and choose **Create New App › From a manifest**.
2. Pick your workspace and paste Bridge's manifest, [`docs/manifest.json`](../manifest.json) in Bridge's folder.
3. Choose **Install to Workspace** and allow it. Some workspaces need an admin to approve new apps first; it's then approved once, for you.
4. Copy the **User OAuth Token** (`xoxp-…`) from **OAuth & Permissions**.
5. In Bridge, paste it in Settings › Sources › Slack, then **Save & restart**.

## What the scopes are for

- `search:read`: your mentions, for the Slack page
- `channels:history`, `groups:history`, `im:history`, `mpim:history`: reading a thread
- `channels:read`, `groups:read`, `im:read`, `mpim:read`, `users:read`: channel and people names
- `chat:write`: replying in a thread, as you, when you press Reply

The app hands the token to the server once, when you save it. The server keeps it in `.env` on your Mac, never sends it back (Settings only shows that it's set), and keeps it out of the environment sessions inherit.

## The Slack page

- **Mentions**: messages that mention you. Pick one to read its thread.
- **Not started**: what the Slack watch found that no session has picked up yet. Start it or dismiss it.
- **A thread**: read it, Reply in it as yourself, open it in Slack, or Start session on it in the project you pick. A thread that has a session links to it.

## Slack watch

The Slack watch (Settings › Sources › Slack) reads Slack on a timer, with your token:

- **Off**: nothing is read on its own.
- **Watch** (the default): new mentions, and new top-level posts in your watched channels, are listed on the Slack page under Not started.
- **Triage**: the orchestrator also goes through each new item, starts the real work and skips the rest.
- **Check every**: how often, in minutes (every 2 by default).
- **Watched channels**: the channels whose new posts count too.

A reply in a thread that has a chat is added to that chat, and the worker reads it on its next turn. No agent runs unless you start one, or triage is on.

## Slack pipeline

Paste a Slack thread link on the New task page, or Start session on a thread, and a worker runs the pipeline on it: it triages the thread, then fixes it or replies, with a PR when it needs one. Settings › Sources › Slack sets:

- **Works in**: the project Slack threads are worked in
- **Model**: the Claude model the pipeline runs on
- **Draft the reply in the thread**: posted only after you approve it
- **Offer a Linear ticket**: created only after you approve it; off when the pipeline's project has no Linear team (Settings › Projects)
- **Wait for bot review, then resolve**: once the PR is open, wait for the review bots, then resolve their comments
- **Propose memories**: nothing is saved without your approval

The pipeline's workers read threads through Claude Code's own Slack connector; your token powers Bridge's own pages and replies.
