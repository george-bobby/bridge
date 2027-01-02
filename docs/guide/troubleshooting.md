# Troubleshooting

## The app stays on "Starting Bridge…"

The app couldn't reach the server, so it's starting it (the same as `npm start`). If it stays there:

- Read `logs/dashboard.err.log` in Bridge's folder: the server writes its errors there, and the app shows the exit code when starting failed.
- `.env` must exist, even empty: if it's missing, run `cp .env.example .env` in Bridge's folder.
- Node must be on your login shell's `PATH`. After switching Node versions, run `npm start` again: the server keeps running the Node it was started with.
- The server listens on port 4319, and `npm start` stops anything else listening there. If another program needs that port, set `BRIDGE_PORT` in `.env`, then run `npm start` and `npm run app` (the app is built with the port).

## You moved Bridge's folder

The app and the server still point at the old folder. Run `npm start` and `npm run app` in the new one.

## macOS asks for a permission, or lists node

Workers that take screenshots, control the Mac or open your Desktop, Documents or Downloads need macOS's permission. macOS asks for Bridge, and Bridge is what you allow in System Settings › Privacy & Security (Screen & System Audio Recording, Accessibility, Files and Folders): one grant covers the app, the server and every worker.

Bridge used to ask as "node". After updating, allow Bridge when macOS asks, then remove node from those lists with the − button: Bridge no longer uses it, and a grant to node lets any Node script on your Mac record the screen. If a prompt still says node, run `npm start` in Bridge's folder: the server picks Bridge up when it starts.

With the server running under `npm run dev`, macOS asks for your terminal app instead.

## A chat says Retrying or Agent error

Its agent failed the turn, and the reply under it says why in the agent's words. Retrying means it should pass on its own (the network, a proxy, an IP allow list, a login, a rate limit): Bridge runs the turn again once the agent answers. For an IP allow list, check that the route your team allows is up (a VPN or proxy). Agent error means it won't pass by waiting: read the error, fix what it says, then click Resume in the Inbox or Retry under the reply.

## Something failed and you don't know why

Settings › Health shows how loaded the Mac is and which chats load it, with Stop and Pause Turns for each, and lists the server's errors, Bridge's crash reports and how often each agent failed, stopped moving or ran out of usage this week. See [Settings](settings.md).

## A key or setting didn't take effect

Changes to `.env` (keys and overrides) apply when the server restarts: use **Save & restart** in Settings, Check for updates, or `npm restart` in Bridge's folder. Each waits until no chat is mid-turn; see [Restarting the server](start.md).

## GitHub shows nothing

- Press **Log in** in Settings › Feeds › GitHub, which runs `gh auth login` in a terminal; the page fills in once you're signed in.
- With several `gh` accounts, check what the GitHub page reads (All accounts, or one account, in its header) and the default in Settings › Feeds › GitHub. A project's workers use the account set in Project settings, the gear by a project in the sidebar.
- An organization with an IP allow list drops out of GitHub's search without an error when `gh` reaches GitHub from an address it doesn't allow. Bridge runs the `gh` your login shell runs, in its `PATH`'s order: if your allowed route is a `gh` wrapper, put its folder first on your shell's `PATH` (as you would for a terminal), then restart the server.

## An agent is missing or not signed in

- Settings › Agents lists what Bridge finds on your login shell's `PATH`. If an agent is installed elsewhere, add its folder with the `EXTRA_PATH` key in Bridge’s `.env` file.
- Sign in to the agent's own CLI, for example by running `claude` and logging in. Bridge uses each agent's own login.

## A chat's pull request won't load

The Details panel reads a chat's PR as its project's GitHub account (Project settings), or, when the project has none, as each of gh's accounts in turn until one can see it, and says why when GitHub refuses:

- **Can't see it**: that account has no access to the repo. Give the project an account that does, or log in to one with `gh auth login`.
- **Isn't signed in to gh**: gh no longer holds the project's account. Run `gh auth login` for it, or pick another account in Project settings. The same message stops a push, pull, fetch, pull request or new worktree in that project: Bridge never uses another account instead.
- **IP allow list**: the organization only accepts requests from addresses it lists. If your allowed route is a `gh` wrapper, put its folder first on your login shell's `PATH`, then restart the server.

## A worker stopped

A restart waits for running turns, but one you force or one that waited ten minutes still stops a chat mid-turn. Its turn ends as stopped, keeps everything it streamed, and the chat says "Stopped by a server restart": the session didn't crash. Once the server is back, the chat says "Resumed automatically after a restart" and carries on in the same session, with anything you had queued. A crash or a reboot stops chats the same way, but nothing resumes them by itself: a worker that was busy asks to be resumed in your Inbox (Resume carries on the same session, starting with a check of its git state), or with relay on Bridge resumes it for you. Sending any stopped chat a message resumes it too.

## Archive won't delete a worktree

Bridge won't delete a worktree with uncommitted or unpushed work unless you tell the archive dialog to. Commit and push first, or archive and keep the worktree.

If the chat comes back a moment after you archived it, deleting its worktree failed (a file it couldn't remove, say) and Bridge said why. Fix that and archive it again; a folder that's no longer a git worktree is left on disk.

## No notifications

Notifications need the installed app (`npm run app`). Allow them in System Settings › Notifications › Bridge, and check Settings › General › Notifications.

## A feed shows an error

The bar at the top of its page says why; its close button hides it until the error changes or comes back after a clean read.

- **Vercel, Modal, AWS say Signed out**: their CLI login expired or was revoked; Log in again runs it in the terminal panel. An AWS profile on SSO logs in with `aws sso login`; a Vercel team that says Needs SSO has its own Log in with SSO.
- **Datadog**: set your site if it isn't `datadoghq.com`; the application key needs `monitors_read` and `error_tracking_read`.
- **Modal**: the bill needs a workspace manager.
- **AWS**: a service your role can't read is named at the top of the page; the rest still loads.
- **Granola**: Only my notes needs git's `user.email` set.
- **Slack**: some workspaces need an admin to approve the app before you can install it.

## A chat is slow or expensive

A long chat sends its whole context with every call. Compact it from its context meter, check which MCP servers its sessions load (Settings › Servers), and start a new task for unrelated work. See [Tokens and usage](tokens.md).

## Workers are slow

Bridge watches for what slows workers down besides thinking, and fixes what is safe to fix on its own:

- **Your Mac is overloaded**: once the load passes one and a half times the number of cores, or memory pressure turns high, and until both settle (the load back under the core count), Home shows a This Mac card with the sessions using the most CPU and memory and what outside Bridge is busy. Bridge tells a heavy session once per turn to run only the tests its change touches with less parallelism, and its orchestrator to hold off starting heavy work. When it clears, the orchestrator is told it can go on. If Spotlight or your backup is on the card, it says which folders to exclude; Bridge never changes those settings.
- **A command hangs**: a command whose processes use no CPU for 15 minutes is listed in Inbox › Stuck as No CPU, where Stop command ends just that command. Bridge never stops a running turn's processes on its own.
- **A worker waits in `sleep`**: Bridge tells it once per turn to end the turn instead, since each wake re-reads its whole context. A worker Bridge wakes on its PRs is told its next turn starts when checks finish (a draft's only when they fail) or a review lands.
- **Processes left behind**: a process a turn started that keeps running after the turn ended, isn't listening on a port and no running session owns is stopped a minute later, and Activity says which. A dev server a worker left running stays up.
- **Tool setup keeps failing**: when the same setup error (a missing command, a pnpm or corepack failure, a missing Python module, Xcode's tools) hits two chats in a project within three days, Bridge tells the orchestrator once, or adds a to-do for you without relay.
- **CI never got a runner**: when every failed check on a worker's PR is a GitHub Actions job GitHub cancelled before it ran a step, Bridge re-runs those jobs (twice per commit at most) instead of waking the worker for a failure it can't fix. A job refused at once (an environment's protection rules) isn't re-run: it would be refused again.
- **A check that isn't required keeps failing**: when only checks the repo's branch protection doesn't require fail, Bridge doesn't wake the worker for them. It waits for the required checks and wakes it as passed once they all pass, or as failed if one of them fails. With relay on, the orchestrator hears they passed, but the merge is yours: Bridge never merges a PR with a red check.

A server restart that cuts a turn off resumes it (see A worker stopped above), and the processes that turn left behind are cleaned up after the restart.

## Reporting a bug

Open an issue on GitHub with what you did, what you expected and what happened, plus the relevant lines of `logs/dashboard.err.log`. Check first that nothing you paste contains a token.
