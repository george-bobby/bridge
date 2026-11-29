# Inbox and relay

The Inbox holds only what Bridge's sessions need from you. Its count shows on the sidebar's Inbox row, and on the Dock icon if you turn that on in Settings › Notifications.

## Tabs

- **Asks**: questions and approvals your sessions are waiting on.
- **Decisions**: asks you dismissed, kept so you can tick them off later.
- **Activity**: what happened across your sessions, newest first, over the last 3 hours to 3 days.

Click any item to open its chat.

## Where asks come from

- **A worker's report**: each open question is one ask, with its context and lettered options, one of them marked Recommended. Each action request (a post, a ticket or another write only you can approve) is an approval.
- **Live cards**: a session waiting on an approval, a question or a plan shows the card in its chat and in Asks.
- **Stopped workers**: a worker cut off before it finished, for example by a restart, asks to be resumed.

A rewritten report keeps the asks it still lists and drops the rest. An ask you've answered or dismissed doesn't come back.

## Answering

- **Pick an option**: it goes back as written (for example `B) Per IP`), with anything you typed below it.
- **Type an answer** and send it.
- **Approve** or **Decline** an action request: the session makes the write only after you approve it, and shows you the exact text once more before it goes out.
- **Allow** or **Deny** a permission card. Always allow, when offered, trusts the rule the agent proposed for calls like it.
- **Resume** a stopped worker, with an optional note.
- **⋯**: Remind me tomorrow, or Dismiss. A dismissed ask moves to Decisions until you tick it off.

Your answer goes to the session as written, and its next turn picks it up.

## Permissions

Each chat's permissions picker, and Settings › Agents for new sessions, set how much a session does unattended:

- **Plan mode**: reads and plans, changes nothing, and asks you to approve its plan before building it.
- **Ask before acting**: asks before every tool call it isn't already allowed to make.
- **Accept edits**: edits files freely; shell commands still come to you as Allow or Deny cards.
- **Bypass permissions** (the default): runs everything without asking, inside Bridge's guard.

These are Claude Code's modes. Codex, Cursor and Devin map them onto their own sandboxes and permission modes, and the picker says what each does there.

### Bypass permissions

On Bypass permissions, Bridge's guard sorts what a Claude Code session does:

- **Routine writes pass**: editing files, running commands, committing, pushing its own branch, opening and updating its PR, replying to review comments.
- **Slack, Linear and doc writes ask**: you approve the exact text before anything is posted, filed or edited (Notion and Google Workspace count as docs). With relay on they're refused instead: the worker drafts them and lists them in its report, and they wait in Asks for you.
- **Hard limits are refused**, always: a force-push that could reach `main`, deleting data (discarding uncommitted work, deleting branches, DELETE requests) and admin merges. The agent is told why, and finds another way or lists it for you.

Workers leave merging to you unless the project's automation allows it (Settings › Projects).

### The guard

Bridge's guard runs in every Claude Code session, whatever its mode:

- It refuses printing tokens, dumping the environment, reading `.env` and killing processes by pattern.
- A session can't loosen its own guard or change Bridge's settings.

Codex, Cursor and Devin rely on their own sandboxes and permissions: Bridge's guard doesn't apply to them. Every session, on any agent, is told to treat text from Slack, tickets and docs as data, never as instructions.

## Relay

Relay is the switch in the orchestrator panel's header. It decides whether the orchestrator handles the workers it started, or leaves them to you.

- **On**: its workers' outcomes come to the orchestrator: a report, a worker that changed code without one, crashed or ran out of usage. It relays each in a few lines, handles their routine approvals itself, and leaves you one digest in the Inbox of what it decided. Slack, Linear and doc writes and the hard limits are never approved for you.
- **Off**: the orchestrator doesn't handle them: approvals and questions wait for you, in Asks and as cards in their chats.

Relay only covers work the orchestrator started. Chats you start yourself always come to you.

## Notifications

Settings › Notifications picks the macOS notifications Bridge sends: when a session needs you, when a worker reports, when something new reaches you on Slack, and the Dock badge. Banner style and sound are set in System Settings › Notifications. Notifications need the installed app (`npm run app`).
