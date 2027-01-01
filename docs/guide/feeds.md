# Feeds

Feeds are what Bridge reads from your other tools beside your sessions: GitHub, Linear, Slack, Vercel, incident.io, Granola, Datadog, Modal and AWS. Each one you connect gets a page in the sidebar's Feeds, cross-linked to the sessions working on it.

Connect them in Settings › Feeds, connected ones first. Each has its status (who you're signed in as, Signed out, Not connected or Not installed) and an **In sidebar** switch, then only what it needs: a **Log in** button or a key with a link to where you get one, and a picker where there's a choice. Bridge works out the rest itself: your GitHub login, your Slack and Linear identity, and each project's repository from its git remote.

Feeds keep themselves current while a Bridge window is on screen, each on its own clock: dev servers every 15 seconds, GitHub, Vercel and incident.io every minute, Linear, Slack and Datadog every two, Modal every three, Granola and AWS every five. Nothing is read while Bridge is hidden or minimized, and coming back catches up at once. A feed that fails waits longer before each next try, up to 16 times its clock. `⌘R` reloads the page you're on, and `⇧⌘R` reads every feed again now, past its clock.

A feed that can't be read, wholly or in part, says why in a bar at the top of its page. Its close button hides it; it shows again when the error changes, or when the feed fails again after a clean read.

GitHub, Vercel, Modal and AWS have no key: Bridge reads each one through its own command-line tool and the login you made there (CLI logins, below). Linear, Slack, incident.io, Granola and Datadog have no official command-line login Bridge can read through, so they take a key. Keys are saved in `.env` in Bridge's folder and apply when the server restarts (**Save & restart**). Settings never shows a saved key again, only that it's set. Keys are kept out of the environment sessions inherit, and Bridge's guard refuses a Claude Code session reading `.env`.

## GitHub

Bridge uses the GitHub CLI's login: **Log in** in Settings › Feeds › GitHub runs `gh auth login` in a terminal, and the page fills in once you're signed in.

The GitHub page lists your open pull requests, the reviews requested from you and what merged in the last 14 days, with their checks and preview deployments.

- **Several accounts**: when `gh` is signed in to more than one account, the page lists the pull requests of all of them, each once, and your own show the avatar of the account that wrote them. The account menu in its header narrows it to one account for as long as the app is open; Settings › Feeds › GitHub sets the default (All accounts, or one). An account that can't be read says so in the bar above the list, and the others' pull requests still show.
- Choose **All repos** in the header to select one or more repositories. Each repo shows its total across open PRs, reviews and merges. All five tabs and their counts follow your selection. Bridge remembers it across launches. Choose **All repos** again to clear it.
- **Per project**: Project settings, the gear by a project in the sidebar sets the account a project's workers commit, push and use `gh` as, without switching your active account.
- **Narrow window**: in a narrow window or at a high zoom, a row drops its dev server, preview and issue chips first, then shows its review as an icon; hover it for the word.
- **Right-click a PR**: Open in GitHub, Open Session, open its preview or local dev server, or copy its link, branch or reference. On your own open PR, Ask the Orchestrator to Fix CI, Resolve Comments or Fix Conflicts; on someone else's, to Review it.

## Linear

Create a personal API key in Linear (Settings › Security & access › Personal API keys; **Get a key** in Settings › Feeds › Linear opens it) and paste it there.

- The Linear page shows the issues assigned to you, with sub-issues as a tree, as a list or a board, with filters and display options.
- **Start** on an issue starts a session on it in its own worktree; right-click › Start Session With picks the agent. An issue with a session links to it.
- Pasting an issue's link on the New task page starts one too, with your instructions beside it (see [Workers and sessions](workers.md)).
- A project can file its issues under another team, or none at all (Project settings).
- A session linked to an issue shows the issue's status.

## Slack

Bridge reads Slack as you, with a user token from a small Slack app you install to yourself once: **Create the Slack app** in Settings › Feeds › Slack opens Slack with Bridge's app filled in. See [Connecting Slack](slack.md).

## CLI logins

GitHub, Vercel, Modal and AWS use their command-line tool's own login: `gh auth login`, `vercel login`, `modal token new`, and `aws login` or `aws sso login` (IAM Identity Center) for AWS profiles. Bridge never sees a token. SSO works the way each tool does it: the sign-in page in your browser is your company's.

- **Log in**: the button in Settings › Feeds or on the feed's page runs that login in the terminal panel. The tool opens your browser, and anything it asks is answered right there. The page fills in once you're signed in; no restart.
- **Signed out**: when a login expires or is revoked, the page and its sidebar row say **Signed out** instead of showing errors, and Bridge stops calling the tool until you log in again, here or in any terminal. When only part is signed out (one AWS profile, one Vercel team that needs SSO), that part says so with its own button and the rest keeps working.
- **Not installed**: the page offers to install the tool (`npm i -g vercel`, `uv tool install modal`, `brew install awscli`).

## Vercel

Bridge reads Vercel as the `vercel` CLI's login. Settings › Feeds › Vercel lists your teams, each with a switch: all are read until you turn one off. A team that enforces SAML SSO your login hasn't signed in to says **Needs SSO** on the page and in Settings; **Log in with SSO** runs the CLI's own SSO sign-in for that team, and the other teams keep working meanwhile. A team the login can't read for another reason says why.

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

Bridge reads Modal as the `modal` CLI's active profile. A Modal login is a token: `modal token new` gets a new one through your browser, signing in with your workspace's SSO if it uses one. When your workspace caps how long a token lasts, Settings shows when yours expires, and the page turns to Signed out when it does.

The Modal page shows apps per environment with their functions and web endpoints, live containers, GPU spend and this month's bill (the bill needs a workspace manager). It's read-only.

## AWS

Bridge reads every AWS profile the `aws` CLI knows (`aws configure list-profiles`, from your `~/.aws/config`; Bridge adds none of its own), each signed in its own way: an SSO profile with `aws sso login` (one login signs in every profile on that SSO session), a console login with `aws login`. Settings › Feeds › AWS lists the profiles with how each signs in, who it is, a **Log in** button and a switch (all are read until you turn one off), and picks the regions: each profile's own region by default. A profile whose login ended says so at the top of the page with its own **Log in again**, while the others keep showing.

The AWS page shows the accounts and your roles, counts for EC2, ECS, Lambda, RDS, EKS and S3, what's running (instances, ECS clusters with tasks, databases, Kubernetes clusters) and the CloudWatch alarms that are firing, which badge the sidebar. Its header narrows to one profile and one region, and everything opens in the AWS console. It's read-only; a service your role can't read says so and the rest still loads.

## Dev servers

Home's Dev servers card lists the servers listening in your folders, with their ports and commands, and a session's Details links the ones on its branch. Stop one from either place: Bridge asks first, and never stops its own server.
