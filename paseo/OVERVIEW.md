# Bridge

Shows the chats of [Bridge](https://github.com/george-bobby/bridge), a macOS command center for coding agents, as Paseo agents. Every Bridge orchestrator and worker becomes a chat in Paseo: you can read it as it streams, reply, steer or stop a turn, and answer its questions and permission requests from any Paseo app, your phone included.

## How it works

Bridge keeps running the agents (Claude Code, Codex, Cursor or Devin). The plugin's `Bridge` provider opens a window onto one Bridge chat: it reads the chat from Bridge's local HTTP API, follows Bridge's event stream for changes, and sends your messages, stops and answers back through the same API.

While a Paseo client is connected, the plugin keeps one Paseo agent for each Bridge chat that isn't archived. Each agent sits in the workspace for the chat's folder. When Bridge archives a chat, the plugin archives its agent, and archives the worker's worktree workspace once nothing else runs there. Paseo never deletes a worktree it didn't create. If you start a new agent on the Bridge provider from Paseo, its first message starts a Bridge task in that same checkout.

## Setup

- Bridge must run on the same Mac as the Paseo daemon. Bridge's Settings › Connect runs a Paseo host of Bridge's own with this plugin installed, and pairs a phone with it; installing the plugin on any other daemon on that Mac works too.
- The plugin talks to Bridge at `http://127.0.0.1:4319`. When Bridge listens on another port, change the address in this plugin's settings. Only loopback addresses are accepted.
- macOS only, because Bridge is. Requires Paseo 0.17 or later.

## Data and permissions

- The plugin reads chat transcripts, turn state and pending questions from Bridge on the same Mac, and sends your messages and answers back to it. It makes no other network requests and stores nothing outside Paseo's own agent records and its address setting.
- Agent work runs in Bridge's sessions under Bridge's own rules. What those agents send to their providers is governed by Bridge, not by this plugin.
- Bridge's Inbox, sources and Details panel stay in the Bridge app.
