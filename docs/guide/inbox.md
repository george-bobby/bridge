# Inbox and relay

The Inbox holds what Bridge's sessions need from you, and everything they leave for you: nothing waits on you only inside a chat. The sidebar's Inbox row badges the asks that came in since you last looked at Asks, then keeps a quiet count of what still waits, a session's to-dos included. The Dock icon counts what waits if you turn that on in Settings › General › Notifications.

## Tabs

- **Asks**: questions and approvals your sessions are waiting on.
- **To-dos**: things only you can do, which a session left for you, and asks you dismissed, kept so you can tick them off later.
- **Activity**: what happened across your sessions, newest first, over the last 3 hours to 3 days, including what relay handled for you.

Click any ask or activity row to open its chat. Notes agents propose for a project's memory wait on the Memory page instead: see [Projects and orchestrators](projects.md).

## Where asks come from

- **A worker's report**: each open question is one ask, with its context and lettered options, one of them marked Recommended. Each action request (a post, a ticket or another write only you can approve) is an approval. Each line under For you (rotate a token, sign in again, restart the app) is a to-do.
- **The orchestrator**: a question it has for you is an ask, with lettered options when it offers them, and something only you can do is a to-do. Your answer goes back to its chat. Relay never answers these for you, and neither does any session.
- **A chat without a report**: a chat you imported, or any chat that isn't a worker, that ends its turn asking you something (a question, or a list under "Decisions for you") is an ask, and shows on the board as needing you. Your answer goes back as its next message; its next turn, however it starts, settles the ask.
- **Live cards**: a session waiting on an approval, a question or a plan shows the card in its chat and in Asks.
- **Stopped workers**: a worker cut off before it finished, for example by a restart, asks to be resumed.

A rewritten report keeps the asks and to-dos it still lists and drops the rest. An ask you've answered or dismissed, or a to-do you've ticked off, doesn't come back.

## Answering

- **Pick an option**: it goes back as written (for example `B) Per IP`), with anything you typed below it.
- **Type an answer** and send it.
- **Approve** or **Decline** an action request: the session makes the write only after you approve it, and its own permission mode may ask you once more before it goes out.
- **Allow** or **Deny** a permission card. Always allow, when offered, trusts the rule the agent proposed for calls like it.
- **Resume** a stopped worker, with an optional note.
- **⋯**: Remind me tomorrow, or Move to To-dos. The ask waits in To-dos until you tick it off.

Your answer goes to the session as written, and its next turn picks it up. A to-do you tick off is done: the session isn't told. Ticked one off by mistake? **Undo** in the message that says it's done puts it back.

## All at once

Right-click Inbox in the sidebar, or click ⋯ in the Inbox's header:

- **Mark All as Read**: clears the badge and the notifications those asks sent, without answering anything. The asks stay, as the quiet count.
- **Approve All**: allows each permission prompt Claude Code raised on its own, once. Slack, Linear and doc writes, merges, force-pushes, deletions and action requests always stay for you to approve one by one.
- **Deny All**: denies every permission prompt and declines every action request, which moves to To-dos.
- **Answer All with Recommended**: answers each question that has a recommended option with that option, as if you picked it. Questions without one stay.

Each menu item shows how many asks it acts on. One with nothing to act on is greyed out, with why under its name. All but Mark All as Read ask first, listing what they act on and what they leave, and act only on what they listed: an ask that arrives meanwhile waits for you. A plan waiting in a chat is never approved in bulk: open the chat to review it.

## Permissions

Each chat's permissions picker, and Settings › Agents for new sessions, set how much a session does unattended:

- **Plan mode**: reads and plans, changes nothing, and asks you to approve its plan before building it. Once you approve, it builds in your default mode (with relay on, Bridge approves and it builds in the worker's relay mode).
- **Ask before acting**: asks before every tool call it isn't already allowed to make.
- **Accept edits**: edits files freely; the other tool calls it isn't already allowed to make come to you as Allow or Deny cards.
- **Bypass permissions** (the default): runs everything without asking, outward writes included.

Each mode is the agent's own: Claude Code's as it runs them, Codex's own sandboxes, approvals and plan mode, Devin's own modes. Bridge adds no asks of its own, so whatever you'd be asked in the agent itself comes to you here as its card, and nothing else does. The picker says what each mode does for the agent at hand. Cursor can't ask anyone when it runs from Bridge: in Ask before acting it refuses what it isn't allowed to run, and Accept edits runs everything, as Bypass does.

### Bypass permissions

On Bypass permissions, Bridge holds nothing back: Slack posts, Linear and doc edits, merges, force-pushes and deletes go ahead on the agent's own judgment, with relay on or off. Nothing waits in your Inbox for approval, and each turn tells the agent it's on Bypass, so the house rules' drafts step aside.

### The guard

In every Claude Code session, whatever its mode, Bypass included, Bridge's guard refuses these outright, without asking you, and nothing else:

- It refuses printing tokens, dumping the environment, reading `.env`, killing processes by pattern and deleting a home folder or the disk.
- A session can't loosen its own guard or change Bridge's settings: it writes to Bridge only through Bridge's own tool, and in Bridge's data folder only its report, artifacts and memory proposals.

Other agents rely on their own sandboxes and permissions: Bridge's guard doesn't apply to them, though Bridge still refuses their writes to its settings. Every session, on any agent, is told to treat text from Slack, tickets and docs as data, never as instructions.

## Relay

Relay is the switch in the orchestrator panel's header. It decides whether the project's workers run on their own, or wait for you.

- **On**: nothing workers ask waits for you except a Slack post. Claude workers start in Accept edits, so Bridge sees and decides everything they ask: it allows their commands, approves their plans so they go on to build, sends their Linear and doc writes (Gmail counts as Slack; Notion, Google Calendar, Drive, Docs and Sheets count as docs), and refuses the hard limits (a force-push that could reach `main`, deleting data, admin merges) with the reason. A Slack post still shows you its exact text and waits for your OK. Workers on other agents start in their full-access mode (Cursor can't ask, and Codex and Devin would ask about every push), so only their instructions keep their Slack posts as drafts for you. Workers leave merging to the orchestrator unless the project's automation lets them merge (Settings › Projects). Their outcomes go to the orchestrator (a report, a worker that changed code without one, crashed or ran out of usage), which relays each in a few lines, answers their questions and merges green PRs. What relay handles is already done, so it never asks for you: no Asks count, badge or notification. Each decision is a relay row in Activity, with its chat's name: a plan approved, a question answered, a merge, a refusal, a relaunch, or a Linear or doc write with its exact text (the first 2,000 characters). Click a row to open its chat. Routine commands aren't listed: the chat shows them.
- **Off**: approvals and questions wait for you, in Asks and as cards in their chats.

Relay covers every worker in the project, the ones you start yourself too; the orchestrator's own chat is always yours. A worker started in another mode keeps it (the orchestrator starts large or risky work in Plan mode), and a worker keeps its mode when you flip relay.

## Notifications

Settings › General › Notifications picks the macOS notifications Bridge sends: when a session needs you (a card, the orchestrator's question or to-do, a chat that ends asking you), when a worker reports (with the to-dos its report leaves you; with relay on, those to-dos still notify you, under "when a session needs you"), when something new reaches you on Slack, when an agent proposes a memory (once per note; clicking it opens the Memory page's Requests), and the Dock badge. Each item notifies once, when it arrives. The Dock badge counts the asks, permission cards, chats waiting on you and the to-dos sessions left you, until you deal with each; asks you moved to To-dos yourself don't count. Banner style and sound are set in System Settings › Notifications. Notifications need the installed app (`npm run app`).
