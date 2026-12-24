# Sources

Sources are the tools Bridge reads beside your sessions: GitHub, Linear, Slack, Vercel, incident.io, Granola, Datadog and Modal. Each one you connect gets a page in the sidebar's Sources, cross-linked to the sessions working on it.

Connect them in Settings › Sources, connected ones first. Each has its status and an **In sidebar** switch, then only what it needs: a key, and a picker where there's a choice. Bridge works out the rest itself: your GitHub login, your Slack and Linear identity, and each project's repository from its git remote.

Sources keep themselves current while a Bridge window is on screen, each on its own clock: dev servers every 15 seconds, GitHub, Vercel and incident.io every minute, Linear, Slack and Datadog every two, Modal every three and Granola every five. Nothing is read while Bridge is hidden or minimized, and coming back catches up at once. A source that fails waits longer before each next try, up to 16 times its clock. `⌘R` reloads the page you're on, and `⇧⌘R` reads every source again now, past its clock.

Keys are saved in `.env` in Bridge's folder and apply when the server restarts (**Save & restart**). Settings never shows a saved key again, only that it's set. Keys are kept out of the environment sessions inherit, and Bridge's guard refuses a Claude Code session reading `.env`.

## GitHub

Bridge uses the GitHub CLI's login: run `gh auth login`, then click Check again in Settings › Sources › GitHub.

The GitHub page lists your open pull requests, the reviews requested from you and what merged in the last 14 days, with their checks and preview deployments.

- **Several accounts**: when `gh` is signed in to more than one account, the page lists the pull requests of all of them, each once, and your own show the avatar of the account that wrote them. The account menu in its header narrows it to one account for as long as the app is open; Settings › Sources › GitHub sets the default (All accounts, or one). An account that can't be read is a note above the list, and the others' pull requests still show.
- **Per project**: Settings › Projects sets the account a project's workers commit, push and use `gh` as, without switching your active account.
- **Right-click a PR**: Open in GitHub, Open Session, open its preview or local dev server, or copy its link, branch or reference. On your own open PR, Ask the Orchestrator to Fix CI, Resolve Comments or Fix Conflicts; on someone else's, to Review it.

## Linear

Create a personal API key in Linear (Settings › Security & access › Personal API keys) and paste it in Settings › Sources › Linear.

- The Linear page shows the issues assigned to you, with sub-issues as a tree, as a list or a board, with filters and display options.
- **Start** on an issue starts a session on it in its own worktree; right-click › Start Session With picks the agent. An issue with a session links to it.
- A project can file its issues under another team, or none at all (Settings › Projects).
- A session linked to an issue shows the issue's status.

## Slack

Bridge reads Slack as you, with a user token from a small Slack app you install to yourself once. See [Connecting Slack](slack.md).

## Vercel

Paste a token from Vercel's Account Settings › Tokens. A team that enforces SAML only answers a token scoped to it: add one per team, comma-separated. Teams no token can read are listed as blocked.

The Vercel page shows deployments across your account and teams. Open one in Bridge (a browser tab beside the session on that branch), in your browser or in Vercel.

**Preview deployments**: each PR's Vercel or Netlify preview shows on the GitHub page and in its session's Details; a click opens it in a browser tab beside the chat.

## incident.io

An admin creates an API key in incident.io (Settings › API keys) with read access to incidents. The incident.io page shows live and recent incidents, and live ones badge the sidebar.

## Granola

Create an API key in the Granola app (Settings › Connectors › API keys, on Business and Enterprise plans). The Granola page shows your meeting notes with their summaries and attendees.

**Only my notes** hides notes others shared with you or posted to the workspace. Bridge matches each note's owner to git's `user.email`, so set that first.

## Datadog

Datadog needs an API key (Organization Settings › API Keys) and an application key with `monitors_read` and `error_tracking_read` (Personal Settings › Application Keys), plus your site (for example `us5.datadoghq.com`) if it isn't `datadoghq.com`.

The Datadog page shows monitors that are alerting, warning or missing data, and the last day's open Error Tracking issues. It's read-only.

## Modal

Install the `modal` CLI. Then paste a token pair from Modal's Settings › API Tokens, or leave both blank to use the CLI's own login (`modal setup`).

The Modal page shows apps per environment with their functions and web endpoints, live containers, GPU spend and this month's bill (the bill needs a workspace manager). It's read-only.

## Dev servers

Home's Dev servers card lists the servers listening in your folders, with their ports and commands, and a session's Details links the ones on its branch. Stop one from either place: Bridge asks first, and never stops its own server.
