# Inbox and relay

The Inbox holds what Bridge's sessions need from you, and everything they leave for you: nothing waits on you only inside a chat. The sidebar's Inbox row badges what came into Needs you since you last looked, then keeps a quiet count of what still waits, a session's to-dos included. The Dock icon counts what needs you if you turn that on in Settings › General › Notifications.

## Tabs

- **Needs you**: what a chat can't go on without and relay can't take for you: a question, an approval, a permission card, or a worker that stopped and waits for Resume. Home's Needs you card and the board's Needs you column show the same.
- **To-dos**: things only you can do, which a session left for you, and asks you moved there, kept so you can tick them off later. They don't block a chat, so they don't count in Needs you or the Dock badge.
- **Stuck**: sessions whose turn is still running but has stopped moving, with what fixes it (below).
- **Activity**: what happened, newest first, over the last 3 hours to 3 days: reports landing, workers resumed, and each ask or to-do once it's settled, with its chat and what was decided, tagged Handled by you, Handled by Bridge (the orchestrator) or Auto-handled by Relay. One closed because its chat was archived, or dropped from its report, isn't tagged. It never counts or badges.

Click any ask or activity row to open its chat. Notes agents propose for a project's memory wait on the Memory page instead: see [Projects and orchestrators](projects.md).

## Where asks come from

- **A worker's report**: each open question is one ask, with its context and lettered options, one of them marked Recommended. Each action request (a post, a ticket or another write only you can approve) is an approval. Each line under For you (rotate a token, sign in again, restart the app) is a to-do. With relay on, only a line that needs you (a sign-in, a token or `.env`, an install, a restart, an approval) stays yours: the orchestrator gets the rest and files a to-do for what it can't do either. A heading over a list ("Decisions, recommended first:") or a line that only tells you something ("The load average is high again") is never a to-do, relay or not. Notes for the orchestrator or other workers (a branch that needs a rebase, what the combining worker should know) go under the report's Notes and go to the orchestrator, never to your Inbox; one written under For you anyway ("The combining worker should know …", "Tell me when #142 merges") counts as a note.
- **The orchestrator**: a question it has for you is an ask, with lettered options when it offers them, and something only you can do is a to-do. Your answer goes back to its chat. Relay never answers these for you, and neither does any session. Ask the orchestrator to clean up and it can dismiss a worker's ask or tick off a to-do that's done or was filed by mistake, in its own project only; each one shows in Activity.
- **A chat without a report**: a chat you imported, or any chat that isn't a worker, that ends its turn asking you something (a question, or a list under "Decisions for you") is an ask, and shows on the board as needing you. Your answer goes back as its next message; its next turn, however it starts, settles the ask.
- **Live cards**: a session waiting on an approval shows the card in its chat and in Needs you. One waiting on its question or plan shows it over the chat's message box, and in Needs you with its project, chat and how many questions.
- **Cursor's questions and plans**: Cursor can't wait for an answer mid-turn, so it skips its own questions and goes on. Once its turn ends, what it asked and the plan it stopped on wait over the chat's message box and in Needs you, in any mode, Run Everything included (a plan it went on to build in the same turn doesn't); your answer starts its next turn in the same session. With relay on, Cursor decides its questions for itself and Bridge approves the plan, which Activity shows as Auto-handled by Relay.
- **Stopped workers**: a worker cut off before it finished, for example by a restart, asks to be resumed. With relay on, Bridge resumes a lost worker itself, so it shows only in Activity.

Only what a report still asks is an ask: a question (it asks something, or offers options) with no option already taken. A statement, a decision the worker already took ("Small decision taken: …", an option marked "(taken)", "I went with A", "Settled by relay: …") and the lines under a "None open." lead-in file nothing. A report that says blocked or needs-input but asks you nothing files nothing either: a worker waiting on other workers isn't waiting on you.

A rewritten report keeps the asks and to-dos it still lists and drops the rest. An ask you've answered or dismissed, or a to-do you've ticked off, doesn't come back.

A worker's report also shows in its Details panel, each question and action request as a card that says where it stands: open, with Reply and Dismiss (Decline for an approval); With relay, while the orchestrator settles it; Answered by relay or Answered, with the answer; Dismissed or Moved to To-dos. In the chat, what relay sent the worker is marked Relay.

## Answering

- **Over the message box**: a chat's questions go one at a time, with Back and Next, then every answer once more before Send. Nothing is picked for you: Use recommended fills in what the agent recommended, and you still send it. A plan opens whole with Review plan; Request changes sends it back with what to change, and only Approve and build approves it. Answering a draft plan's questions sends it back to plan again. Your picks stay while you look at other chats. Needs you's Answer in chat, a notification or Answer below in the chat brings it up.
- **Pick an option**: it goes back as written (for example `B) Per IP`), with anything you typed below it.
- **Type an answer** and send it.
- **Approve** or **Decline** an action request: the session makes the write only after you approve it, and its own permission mode may ask you once more before it goes out. A declined one is gone.
- **Allow** or **Deny** a permission card. Always allow, when offered, trusts the rule the agent proposed for calls like it.
- **Send** a message a session wants to send (a Slack post or DM): its card shows whom it goes to, by name once Slack says, and the message as Slack shows it. **Edit** opens it in a box to change, and Send sends what the card holds (⌘↩ while you edit); **Deny** sends nothing. The chat's card keeps what was sent and says when you edited it. A send with settings this card can't show (a send time, cc) gets the usual Allow card instead.
- **Resume** a stopped worker, with an optional note.
- **×** dismisses a question or a stopped worker: it leaves the Inbox, and the session isn't told. The card in the chat's Details panel has Dismiss too.
- **⋯**: Remind me tomorrow, or Move to To-dos. The ask waits in To-dos until you tick it off.

Your answer goes to the session as written, and its next turn picks it up. A to-do you tick off is done: the session isn't told. Ticked one off by mistake? **Undo** in the message that says it's done puts it back.

## All at once

Right-click Inbox in the sidebar, or click ⋯ in the Inbox's header:

- **Mark All as Read**: clears the badge and the notifications what's in Needs you sent, without answering anything. It all stays, as the quiet count.
- **Approve All**: allows each permission prompt Claude Code raised on its own, once. Slack, Linear and doc writes, merges, force-pushes, deletions and action requests always stay for you to approve one by one.
- **Deny All**: denies every permission prompt and declines every action request.
- **Answer All with Recommended**: answers each question that has a recommended option with that option, as if you picked it. Questions without one and questions only you can answer stay.

Each menu item shows how many asks it acts on. One with nothing to act on is greyed out, with why under its name. All but Mark All as Read ask first, listing what they act on and what they leave, and act only on what they listed: an ask that arrives meanwhile waits for you. A plan waiting in a chat is never approved in bulk: open the chat to review it.

## Stuck sessions

Bridge checks every running turn every 30 seconds and lists one in Stuck when:

- **No output**: its agent has said nothing for 20 minutes with no command running, or for an hour with one still running (for Cursor waiting on a background command, 20 minutes past the wait's own limit when that's later).
- **No CPU**: a command has run for 15 minutes while its processes used no CPU at all, so it is most likely waiting on something that will never come (a prompt, a lock, a dead server). Waits that mean to wait, like `sleep` or `gh run watch` anywhere in the command, don't count.
- **Running long**: the turn has worked for 3 hours, not counting time a command it started was busy (a build, a test run, or Cursor waiting on one in the background). Time spent polling CI counts.

Messages waiting behind a turn don't make it stuck: they were queued to go after it. The orchestrator's messages to a worker are steered into its running turn unless it queues one for after it, so most don't wait at all.

A test run or a CI wait that finishes within the hour isn't stuck, and time your Mac spends asleep doesn't count. For a Devin session, Bridge also checks Devin's own record of the session before calling it stuck. Each stuck turn notifies you once, and Activity keeps a line for it.

- **Open**: go to its chat.
- **Stop command** (No CPU only): end just that command's processes. The agent sees the command fail and carries on in the same turn. The chat's background list has the same button.
- **Resume**: stop the turn and carry on in the same session, with an optional note. The session is told its last turn was stuck; messages that waited behind it go with that note.
- **Stop**: stop the turn, as the chat's stop button does.
- **×** dismisses it: the turn keeps running, and Bridge doesn't list that turn again.

With relay on, a stuck worker goes to the orchestrator instead of notifying you: it can resume the worker itself, and Stuck marks it With relay until it does. You can still act on it yourself.

## Permissions

Each chat's permissions picker lists its agent's own modes, under the names the agent itself uses, and Settings › Agents sets each agent's default for new sessions. Every agent has a mode at each of five levels, from the least unattended to the most:

- **Plan**: reads and plans, changes nothing, and asks you to approve its plan before building it. Once you approve, it builds in your default mode for that agent (with relay on, Bridge approves and it builds in the worker's relay mode). Claude Code calls it Plan mode, the others Plan.
- **Read only**: Claude Code's Manual asks before anything it isn't already allowed to do, and its Don't ask refuses that without asking. Codex's Read Only asks before edits and commands. Cursor's Ask and Devin's Ask answer questions and change nothing.
- **Edits**: Claude Code's Accept edits and Devin's Code edit files freely and ask before commands. Codex's Default works in the folder and asks to go outside it or online. Cursor can't ask anyone when it runs from Bridge, so its Agent (allowlist) runs only the commands you've allowed in Cursor and refuses the rest.
- **Auto**: the agent's own safety check runs routine calls without asking and holds risky ones: Claude Code's Auto, Codex's Approve for me, Cursor's Auto-review and Devin's Smart. What it holds is refused back to the agent (Codex, Cursor and Claude Code's classifier) or comes to you as a card (Devin, and whatever Claude Code still asks); with relay on, Bridge decides those cards as in Accept edits, a Slack post still waiting for you. It isn't full access: outward writes stay drafts.
- **Full** (the default): runs everything without asking, outward writes included: Claude Code's Bypass permissions, Codex's Full Access, Cursor's Run Everything and Devin's Bypass Permissions.

Bridge adds no asks of its own, so whatever you'd be asked in the agent itself comes to you here as its card, and nothing else does. Hover a mode in the picker for what Bridge passes the agent. A chat you hand to another agent keeps its level, in that agent's mode, and the chat says which.

Cursor and Devin can switch their own mode mid-turn, say from Plan to Agent. The chat shows the switch, in orange when it left Plan without a plan you approved, and the next turn starts in the chat's mode again.

### Full access

In an agent's full mode, Bridge holds nothing back: Slack posts, Linear and doc edits, merges, force-pushes and deletes go ahead on the agent's own judgment, with relay on or off. Nothing waits in your Inbox for approval, and each turn tells the agent it's on Bypass, so the house rules' drafts step aside.

### The guard

In every session Bridge starts, on Claude Code, Codex, Cursor or Devin, whatever its mode, full included, Bridge's guard refuses these outright, without asking you, and nothing else. Your own Cursor and Devin sessions outside Bridge run the guard's hook too, but it lets everything through there:

- It refuses printing tokens, dumping the environment, reading `.env`, killing processes by pattern and deleting a home folder or the disk.
- A session can't loosen its own guard or change Bridge's settings: it writes to Bridge only through Bridge's own tool, and in Bridge's data folder only its report, artifacts and memory proposals.

Every session, on any agent, is told to treat text from Slack, tickets and docs as data, never as instructions.

## Relay

Relay is the switch in the orchestrator panel's header. It decides whether the project's workers run on their own, or wait for you.

- **On**: Claude workers start in Accept edits. Bridge handles routine prompts: it allows their commands, approves their plans so they go on to build, sends their Linear and doc writes (Gmail counts as Slack; Notion, Google Calendar, Drive, Docs and Sheets count as docs), and refuses the hard limits (a force-push that could reach `main`, deleting data, admin merges) with the reason. A Slack post still shows you its exact text and waits for your OK. Workers on other agents start in their full-access mode (Cursor can't ask, and Codex and Devin would ask about every push), so only their instructions keep their Slack posts as drafts for you. Workers leave merging to the orchestrator unless the project's automation lets them merge (Project settings, the gear by a project in the sidebar). Their outcomes go to the orchestrator (a report, a worker that changed code without one, crashed or ran out of usage), which relays each in a few lines, answers their questions and merges green PRs. With Send completion reports to orchestrator off (Project settings), a routine report (ready for review or a pushed follow-up that asks nothing) skips the orchestrator and notifies you instead. A report question with a recommended option (however the worker marks it: "(recommended)", "(recommended, clean cutover)", "Recommended: …") gets that option at once; the rest are relay's while the orchestrator works through them, out of Needs you, and one it leaves comes to Needs you as new, with a notification. Some questions go straight to Needs you. Only you can answer if the worker says it’s your call or the recommended option would delete, rewrite or publish your data, message or email someone, ask another person for help, submit a form, or open or comment on an issue or PR in another repository. With no recommendation, any such option is enough. Asking a worker or the orchestrator stays with relay. What relay handles is already done, so it never asks for you: no Needs you count, badge or notification. Each decision is a relay row in Activity, with its chat's name: a plan approved, a question answered, a merge, a refusal, a relaunch, or a Linear or doc write with its exact text (the first 2,000 characters). Click a row to open its chat. Routine commands aren't listed: the chat shows them.
- **Off**: approvals and questions wait for you, in Needs you and as cards in their chats.

Relay covers every worker in the project, the ones you start yourself too; the orchestrator's own chat is always yours. A worker started in another mode keeps it (the orchestrator starts large or risky work in Plan mode), and a worker keeps its mode when you flip relay.

## Notifications

Settings › General › Notifications picks the macOS notifications Bridge sends: when a session needs you (a card, the orchestrator's question or to-do, a chat that ends asking you, a session that's stuck), when a worker reports (with the to-dos its report leaves you; with relay on, those to-dos still notify you, under "when a session needs you"), when something new reaches you on Slack, when an agent proposes a memory (once per note; clicking it opens the Memory page's Requests), and the Dock badge. Each item notifies once, when it arrives. The Dock badge counts what needs you (questions, approvals, permission cards, stopped workers, stuck sessions no orchestrator has and chats waiting on you), until you deal with each; to-dos don't count. Banner style and sound are set in System Settings › Notifications. Notifications need the installed app (`npm run app`).
