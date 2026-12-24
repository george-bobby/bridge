# Sources

Sources are the tools Bridge reads beside your sessions: GitHub, Linear, Slack, Vercel, incident.io, Granola, Datadog, Modal and AWS. Each one you connect gets a page in the sidebar's Sources, cross-linked to the sessions working on it.

Connect them in Settings › Sources, connected ones first. Each has its status and an **In sidebar** switch, then only what it needs: a key, a login, and a picker where there's a choice. Bridge works out the rest itself: your GitHub login, your Slack and Linear identity, and each project's repository from its git remote.

Sources keep themselves current while a Bridge window is on screen, each on its own clock: dev servers every 15 seconds, GitHub, Vercel and incident.io every minute, Linear, Slack and Datadog every two, Modal every three, Granola and AWS every five. Nothing is read while Bridge is hidden or minimized, and coming back catches up at once. A source that fails waits longer before each next try, up to 16 times its clock. `⌘R` reads everything again now.

Vercel, Modal and AWS have no key: Bridge reads each one through its own command-line tool and the login you made there (CLI logins, below). Keys are saved in `.env` in Bridge's folder and apply when the server restarts (**Save & restart**). Settings never shows a saved key again, only that it's set. Keys are kept out of the environment sessions inherit, and Bridge's guard refuses a Claude Code session reading `.env`.

## GitHub

Bridge uses the GitHub CLI's login: run `gh auth login`, then click Check again in Settings › Sources › GitHub.

The GitHub page lists your open pull requests, the reviews requested from you and what merged in the last 14 days, with their checks and preview deployments.

- **Several accounts**: when `gh` is signed in to more than one account, the page's header switches which one it reads as, for as long as the app is open. The default is set in Settings › Sources › GitHub.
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

## CLI logins

Vercel, Modal and AWS use their command-line tool's own login: `vercel login`, `modal token new`, and `aws login` (or `aws sso login` for an SSO profile). Bridge never sees a token.

- **Log in**: the button in Settings › Sources or on the source's page runs that login in the terminal panel. The tool opens your browser, and anything it asks is answered right there. The page fills in once you're signed in; no restart.
- **Signed out**: when a login expires or is revoked, the page and its sidebar row say **Signed out** instead of showing errors, and Bridge stops calling the tool until you log in again, here or in any terminal.
- **Not installed**: the page offers to install the tool (`npm i -g vercel`, `uv tool install modal`, `brew install awscli`).

## Vercel

Bridge reads Vercel as the `vercel` CLI's login. Settings › Sources › Vercel lists your teams, each with a switch: all are read until you turn one off. A team the login can't read (one that enforces SAML it hasn't signed in to) is listed as blocked.

The Vercel page shows deployments across the teams you picked; its header narrows to one team. Open one in Bridge (a browser tab beside the session on that branch), in your browser or in Vercel.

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

Bridge reads Modal as the `modal` CLI's active profile. When your workspace caps how long a token lasts, Settings shows when yours expires, and the page turns to Signed out when it does.

The Modal page shows apps per environment with their functions and web endpoints, live containers, GPU spend and this month's bill (the bill needs a workspace manager). It's read-only.

## AWS

Bridge reads AWS as the `aws` CLI's default profile (or `AWS_PROFILE`), signed in with `aws login`. Settings › Sources › AWS picks the regions it reads; the profile's own region by default.

The AWS page shows the account and your role, counts for EC2, ECS, Lambda, RDS, EKS and S3, what's running (instances, ECS clusters with tasks, databases, Kubernetes clusters) and the CloudWatch alarms that are firing, which badge the sidebar. Its header narrows to one region, and everything opens in the AWS console. It's read-only; a service your role can't read says so and the rest still loads.

## Dev servers

Home's Dev servers card lists the servers listening in your folders, with their ports and commands, and a session's Details links the ones on its branch. Stop one from either place: Bridge asks first, and never stops its own server.
