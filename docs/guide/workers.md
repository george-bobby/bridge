# Workers and sessions

A worker is an agent session doing one task. It runs in the background, normally in its own git worktree, with a chat you can follow, steer and reply in. Every session in Bridge, worker or orchestrator, is a chat.

## Start a task

Press `⌘N` (or New task in the sidebar), pick the project and describe what you want. In the text, `@` adds a file, `#` adds another session's context and `/` picks a skill or command (in a Devin chat, Devin's own, such as `/context` and `/goal`); paste or attach screenshots and files. Then choose:

- **Plan with the orchestrator**: it writes the brief, picks the agent and starts the worker.
- **Start it now**: a worker starts on your text right away. Choose where it works (a new worktree off a base branch, fetched fresh from origin when it has it, named if you like; an existing worktree; or the local checkout, which edits your main checkout), and its agent, model, thinking and permissions. Thinking left on Auto is picked from the task and the agent's plan usage where the model's levels are known.

Paste a Slack thread or Linear issue link instead, alone or with instructions before or after it, and one card naming it takes the place of the two choices. Start starts a worker on it right away, with the agent and permissions you pick: it reads the thread or issue, works it the way its project does and reports back, with your instructions in its brief.

- **A Linear issue**: the worker is named after the issue and works on Linear's branch name. With a Slack thread in the text too, it starts on the issue and reads the thread as well.
- **A Slack thread**: a message's link, top-level or a reply in the thread. A thread that already has a chat opens that chat, and your instructions become its next message; once you archive that chat, the link starts a new one. A channel's link is no thread, so it starts a task like any other text. See [Connecting Slack](slack.md).

Press `↩` to send or start (`⇧↩` adds a new line). A worker's chat opens at once, for a pasted link too, and says when its new worktree is ready; what you send meanwhile waits for its first turn. Closing the page keeps your draft.

Other ways to start a worker:

- Ask the orchestrator, in its panel.
- **Linear**: Start on an issue, or right-click it › Start Session With to pick the agent.
- **Slack**: Start session on a thread.
- **GitHub**: right-click your PR › Ask the Orchestrator › Fix CI, Resolve Comments or Fix Conflicts; on someone else's PR, Review.

## How a worker works

- **Its own worktree**: a folder in the `worktrees` folder inside Bridge's own (`worktrees/<project>/<branch>`), on its own branch named from the first few words of the task unless you choose a name. For one Linear issue, Bridge uses its suggested branch or the issue key and title. If you attach an issue later or add its key to the chat title, Bridge can rename an unpublished automatic branch when the worker is idle. The folder stays where it is. A folder that isn't a git checkout, like Default's, is worked in place.
- **Working a ticket**: a worker handed a Linear issue or Slack thread follows the house rules (Settings › Rules) and its project's memory: check the work isn't already done, find a bug's root cause, plan a large change with you or build a small one, verify it on the running app, open the PR and see it through review and CI.
- **Its report**: a worker that changes code keeps a short report: its status, a TL;DR, what it changed and verified, open questions, action requests and what only you can do. The report shows in the chat's Details, not as a line in the chat, each question and request saying where it stands (open, with relay, answered by relay or by you, dismissed), and what's still yours lands in your Inbox. A worker that only answers a question just answers.
- **Its task list**: every separate thing you ask for, even several in one dictated message, becomes an item in the chat's task list, the "2/5 tasks" chip over the composer. Orchestrators keep one too: a worker the orchestrator starts is an item there, ticked once that worker is done (its PR merged, or you mark it Done). When a turn you started ends with an item still open, Bridge sends one message asking the agent to finish it or say why it's left.
- **Checking what it started**: a worker that reports ready for review while a subagent or background command it started failed, or was cut off when its session ended, gets one message from Bridge listing them, and checks each before its report stands. A failure still left after that is named to the orchestrator with the report.
- **When its agent fails**: if the agent itself fails a turn (its service refuses this Mac's IP, the network is down, its login ran out, a rate limit), the reply shows the agent's own error and the worker isn't asked for a report. For a failure that passes, the chat says Retrying and Bridge runs the turn again, in the same session, once the agent answers again: checked after 30 seconds, then less often, for about two hours. A message you send meanwhile waits for it; Retry or Resume under the reply goes at once. Anything else, or one that outlasts that, shows Agent error with Resume in your Inbox.
- **No cap**: every task starts at once, each in its own worktree unless you picked an existing worktree or the local checkout.

## The chat

The transcript streams as the agent works, on every agent: its replies and thinking as they are written, the tools it runs with their output, and its edits with their diffs. "Working…" shows only while nothing is streaming; a tool still running has a live mark on its row. Select any text, across paragraphs, lists and code, and two icons appear by it: Quote in reply adds the selection to that chat's reply as a quote, ready for you to write under it (or press `⌘L`), and Copy copies it. Hover a table for Copy table (its Markdown, with tab-separated cells for spreadsheets) and Copy as image.

- **Tool calls**: a run of the agent's commands, reads, searches and thoughts folds into one quiet line that counts them, such as "Ran 12 commands, read 5 files, 1 failed"; click it to see each step. Between the folds you always see its edits (each with the lines it added and removed when the agent says; click one for the file and its diff, or the text the agent sent when no diff was kept), a call still running, a failed call it stopped on, subagents, approvals, questions, plans and artifacts. **Show tool calls in full** in Settings › General shows every step instead.
- **Cards**: an approval (Allow or Deny, with the exact command or text), a question with options, or a plan to approve. They wait in your Inbox too.
- **Explain and Summary**: two buttons over the message box ask the chat itself, as your message (after the current turn, if one runs), whether or not the orchestrator panel is open beside it. Explain (`⇧⌘U`) has it explain itself in plain words: what it is, whether a PR is open, the fix, what users see change and open questions, through your own `/explain` skill when it runs on Claude Code and has one. Summary (`⇧⌘B`) has it say where its work stands: what's done, what's in flight, what waits on you, and its links.
- **Prompt suggestions**: once a turn ends, an empty message box can show your likely next prompt, faded; `Tab` takes it, `Esc` or typing waves it off (Settings › General › Prompt suggestions).
- **Questions and plans**: a question with options or a plan to approve waits over the message box, one question at a time, until you answer; the chat keeps one line saying what became of it. Cursor can't wait mid-turn, so its questions and plan wait there once its turn ends, and your answer starts its next turn.
- **Task progress**: the agent's to-do list as a chip on the same line as Explain and Summary (`3/10 tasks`); click it for the list.
- **Subagents and background commands**: a button on the line above the message box, beside Explain and Summary, shows what's still running; open one in its own tab, or stop it. When one finishes after the agent's reply, Claude Code carries on by itself in a reply of its own, and an approval it needs then is a card like any other. A Codex command left running in a background terminal keeps its session too, for Codex to check in a later turn. Codex, Cursor and Devin chats list theirs the same way. Cursor shows a subagent's steps only once it finishes, and Devin's background commands end with its turn; Devin's, and Cursor's and Devin's subagents, have no Stop, since those agents can't stop one on its own.
- **What Bridge watches**: the same button shows what Bridge checks for the chat on its own: its PRs when the project reviews, resolves or merges (Bridge wakes the chat when checks finish or someone else reviews), a failed turn it runs again once the agent answers, a turn that looks stuck, and schedules that send it a prompt. Click it for each one's state: a PR shows its checks on its icon and leads with them ("1 of 92 checks failed"), and hovering a row says what Bridge does about it. Its ⋯ menu opens the PR or copies its link, and the orchestrator's lists them for its whole project, each under its chat's name. While a turn runs, Bridge also flags it if it goes quiet for 20 minutes (an hour while a tool runs, or 20 minutes past a Cursor wait's own limit when that's later) or works for 3 hours, not counting time a build or test run it started is busy. Polling CI counts: a worker should end its turn, and Bridge wakes it when checks finish.
- **Loops**: `/loop` (or asking Claude Code to check back later) schedules prompts in its session; Bridge keeps the session for them, and each run is a reply of its own until you stop the chat.
- **Moving around**: the stepper at the top right jumps from prompt to prompt and lists them all; `⌥↑` and `⌥↓` do the same (add `⇧` for every message). The two double arrows at the bottom right jump to the first message and to the latest, which follows new text again; away from the end, a dot on the latest says new output came in (a ring: a reply is still running).

### Retry, fork and resume

- **Retry**: hover a prompt you sent and click the arrow to send it again from where it was sent. The agent gets the conversation and worker report from before that prompt, not the answer you're replacing. Later prompts and their replies leave the chat after you confirm. If files changed, Bridge lists them and offers Revert and retry or Keep files and retry. Reverting puts back every file changed since, yours included; commits made since stay on the branch.
- **Compare answers**: after a retry, use the arrows beside Retry to move between answers, for example 1 of 3, 2 of 3 and 3 of 3. Reading an older answer doesn't run the agent or change files. Follow-ups continue from the newest answer.
- **What it can't put back**: files git ignores and untracked files over 5 MB aren't in the checkpoint, so Retry neither lists nor reverts them.
- **Fork**: hover a worker's reply and click the branch icon (Fork from here), or right-click the chat › Fork Chat, for a new worker that carries on from that point in a worktree of its own, on a new branch. The original chat and its files stay as they are. A worker in a folder that isn't a git checkout has no worktree to copy: its fork works in the same folder. Forking from an earlier reply whose files have changed since asks which files the fork starts with: as they are now, or as they were then.
- **Resume**: when the latest turn stopped or failed partway (an error, a crash, a server restart), Retry and Resume sit under it: Retry sends its prompt again, Resume carries on from where it stopped in the same session.

On Claude Code and Codex a retry or fork carries on in a copy of the agent's own session, cut at that point. Cursor and Devin can't cut a session, so they start a new one with a summary of the chat up to there.

Bridge keeps a checkpoint of a worker's files at the start of every turn (whatever the agent, whatever tool made the change; not ignored files or untracked ones over 5 MB), which is what Retry puts back and Fork starts from. Nothing can be retried or forked while a turn runs.

### Sending

- `↩` sends and `⇧↩` adds a line.
- Pasted and dictated text stays in the message box as text you can read and edit. Only a paste over 200 lines or 20,000 characters, a log or a whole file, becomes a Pasted text chip, which the agent gets as a file to read; click the chip to put it back as text.
- While a turn runs, `↩` sends the way you last sent mid-turn, in any chat: steer at first. The message box's hint and the send menu show which key does what. `⌘↩` queues and `⌥↩` interrupts, unless `↩` already does that; then that key steers.
- Steering: Claude Code, Codex and Devin read your message at their next step, without stopping; Cursor gets it next.
- Queueing holds the message for after the current turn, and it waits there however long the turn runs. Everything queued, yours and the orchestrator's, goes together as the next turn, each part saying who sent it. In the chat your words stay your message and Bridge's or the orchestrator's notes show as their own folded cards above or below it, and you can edit or remove any of it until then. With several queued, drag a row by its handle to change the order they go in; click, ⌘-click or ⇧-click rows to move several together, or use Move Up, Move Down and Move to Top in a row's ⋯ menu. A queued message's Steer button sends it into the running turn instead, without stopping it.
- Steers sent within half a second of each other, yours and the orchestrator's, reach the agent as one message, in order, each saying who sent it. The orchestrator picks for each message it sends a worker: it steers a fix or addition to the work in progress, queues the next step, and interrupts when the current work is wrong or wasted. On Cursor a steer waits in the queue. Its messages show in the worker's chat as the Orchestrator's, not yours. It can edit, withdraw or send on only what it queued, never your queued messages, and it checks whether a worker's turn is still moving without sending it anything.
- Interrupting stops the turn and sends; what the turn did stays. On Claude Code and Codex it ends only the turn: background commands and subagents keep running.
- While the agent is only waiting on background work or a loop, every way of sending starts a turn at once.
- `⌘.`, or the stop square, stops the turn.
- The arrow beside the send button lists the ways to send and their shortcuts. The menu updates while it’s open. In any pane, including the orchestrator, choose Queue to wait for the current turn. When the turn ends, the menu returns to Send, even if a background command is still running.

The pickers under the message box set the chat's agent, model, thinking, fast mode and context window, and its permissions (see [Inbox and relay](inbox.md)). A New task in a project whose Workers setting is Adaptive shows that choice until you pick a fixed model; Start it now then has Bridge choose from the task and plan usage, while Plan with the orchestrator lets the orchestrator override it. In the model picker, `↑` and `↓` move through the models and `←` and `→` switch the agent tabs; Thinking, Fast mode and Context at its foot offer only what the chat's model has, and stay set when you switch models. Every chat runs in the largest context window its model offers (1M for Claude, Codex's long context, Devin's 1M models); Context switches a chat to the model's standard window where it has two. Typing a level or "fast" with a model's name ("opus max fast") picks all three at once. The context meter shows how full the chat's context is, and compacts it (see [Tokens and usage](tokens.md)). A change made while a turn runs applies from the next turn: the running one finishes on the agent and settings it started with, and a message you queue or send with Interrupt and Send goes to the new pick. Another agent opens its first turn with a briefing of the chat so far, your steers in it.

## Tabs

- **Chat**: the transcript.
- **Changes** (`⇧⌘G`): the files the worker changed, as a tree, with their diffs; Commit all, Push and Create PR, or a link to the PR once there is one. Files it wrote outside its git checkout (a notebook saved to Documents, a deck, or anything in a folder that isn't a repo) are listed under Outside the checkout, and files it wrote in another worktree of the same repo under Another worktree (or Main checkout, for the repo's own folder) with that worktree's name. Those lists leave out temp folders and caches; the worker's own checkout shows everything Git sees there, untracked files included. Click a section's header to fold or unfold it: they start folded while the worktree has changes of its own, and each chat remembers what you chose. Click any file to preview it: notebooks, Markdown, web pages and code render formatted, and Keynote, PowerPoint, Excel, PDFs and images show as Quick Look shows them.
- **Terminal**: a shell that resumes the agent's own session, for when you want its CLI.
- **Browser** (`⌘T`): web pages beside the chat; preview deployments open here.
- **Task tabs**: a subagent's or background command's output.
- **Artifact tabs**: a chart, diagram, page or document the worker made, rendered and kept current as it edits it (see [Artifacts](artifacts.md)).

`⌃Tab` and `⌃⇧Tab` step through the tabs; `⌘W` closes a browser, terminal, task or artifact tab. With more tabs than room, the ones you're not on show as icons. Opening a page the chat already has in a browser tab goes to that tab.

## Split panes

- `⌘\` splits the page. Drag a session from the sidebar, or a tab, onto a pane; `⌥`-click a session, or choose Open to the Side, to open it in a new pane.
- A tab lives in one pane. Drag one to the side and it moves there, leaving the tab strip it came from; drag it back, or close its pane, and it returns. A pane that loses its last tab closes. Drag a pane's header to move the whole pane.
- Each pane has its own header and tabs, with Open in, Pin to Sidebar and the chat's menu, as a single chat's header has (in a narrow pane they're in its menu). Two panes of the same chat side by side share one header across the top. Minimize one to a strip, or close it (`⇧⌘W`).
- When the window can't give every pane room for a chat (a narrow window, a high zoom), the panes farthest from the one you're in show as strips until there's room; click one to bring it back.
- A chat's Details sit folded under its pane (under the first, when the chat is in two): the strip shows its status, PR and issue, and a click (or `⌥⌘I`) unfolds them.
- `⌥⌘←` and `⌥⌘→` move between panes; keys act on the focused one.
- Panes belong to the project you're in: they hold its chats, `⌘\` splits to the next of them, and another project's chat opens in that project's own panes instead (see [Projects and orchestrators](projects.md)). Your panes are kept per project, and come back when you switch back or start Bridge again.

## Details

The info button beside the chat's title (or `⌥⌘I`) shows a worker's Details beside its chat:

- **Properties**: its status, as the sidebar and the board show it (tagged Linear when its issue decides it, Manual when you set it), project, branch, worktree, and any uncommitted or unpushed work
- **Links**: every PR (the worker's own, yours that name its Linear issue and the ones attached to the issue; the sidebar and the board show the same ones), the Linear issue, the Slack thread, preview deployments and dev servers
- **Pull request**: its state, checks, reviewers and conversation, read as the project's GitHub account; with several PRs, pick which one from its header. The checks show as one line ("1 check failing"); click it for the list, which stays open for that chat. When GitHub won't answer, it says why and what to change, with Retry
- **Report**: the worker's TL;DR in a few sentences, with its questions and requests called out
- **Next step**: Start a worker on a Slack chat nothing has run on yet

The + beside Links adds a PR or sets the Linear issue (its link or its ID). Hover a link to edit or remove it: a PR you remove stays off even when the worker or Linear names it again, and Reset Links in the same menu goes back to what the work links on its own.

## Terminals

Besides a chat's Terminal tab, a terminal panel opens under any page (`` ⌃` ``): plain login shells in the folder you're in, with VS Code's keys. `` ⌃⇧` `` opens another and `⌘J` hides the panel; drag its top edge to resize it, or double-click it to maximize it.

Type `exit` (or press `⌃D`) to close a terminal; when the last one closes, the panel hides. In a chat's Terminal tab, once the shell ends you can restart it or close the tab.

## The Sessions page

Every worker as a card on a board, or as a list. Each chat has one status, the same on the board, in the list, the sidebar, Home, ⌘K and its Details, in Linear's words:

- **Pinned**: the chats you pinned, such as a schedule's chat or one you keep for context. It isn't a status: each card's icon still shows its status, and a pinned chat stays pinned when it's done and is never archived on its own. Drag a card in to pin it to the sidebar, or out to unpin it.
- **Needs you**: waiting on your answer, or blocked. Questions relay is handling don't count.
- **In Progress**: working now, waiting for GitHub to report a PR's state, or still working through a plan or Linear issue. The ring spins only while a turn is running.
- **In Review**: a worker has finished its turn and at least one of its PRs is open, even if another merged or Linear says Done. A Linear issue in review also puts a chat here.
- **Done**: the work landed or there's nothing left to do. A worker finishing its turn or merging just one of several PRs doesn't finish the task.

A chat linked to a Linear issue follows the issue, except while it has unfinished work or is waiting on you. Cards move on their own as their sessions work, until you drag one or pick a status from Set Status or the Details panel. A lock on a card means you set its status; click the lock, or pick Automatic (Follow Linear on a linked chat), to let it follow its work again. A status you pick stays in Bridge: it never moves the Linear issue. Filter by project, search, or show archived chats.

When the sidebar shows an open PR with line changes, the green and red numbers show lines added and removed across the whole PR. For local edits, open Changes in the chat.

Right-click any session (here, in the sidebar or in a pane) for Open, Open to the Side, Open Terminal Tab, Open in (VS Code, Finder, GitHub, Linear, Slack), Rename, Pin to Sidebar, Set Status, Move to Project, Schedule (see [Schedules](schedules.md)), Copy (branch name, PR link, issue ID, title, session ID), Stop, Fork Chat and Archive.

Rename a chat from that menu, the ⋯ in its header, or by double-clicking its title in the header. The new name shows at once and is what the orchestrator calls it too.

## Archive

Archive puts a finished chat away: it leaves the sidebar, the board and the orchestrator's view.

- The dialog offers to delete the chat's worktree: on by default, and off with a warning when the worktree has uncommitted or unpushed work. Bridge never deletes a checkout it didn't create.
- The dialog closes as soon as you choose and the chat leaves the list at once; the worktree is deleted in the background, which can take a while for a big one. If that fails, the chat comes back and Bridge says why.
- Sessions › Archived (or the project's right-click menu) lists archived chats; Unarchive brings one back.
- A chat that finished leaves the sidebar on its own (Hide Done chats), and can archive itself a few days later (Auto-archive Done chats), its worktree too when that's safe (Remove their worktrees when safe), all in Settings › General.

## Import a chat

`⇧⌘I`, or Import a chat on the New task page, lists your agents' chats on this Mac. Pick one and the project to file it under: it becomes a worker that carries on the same agent session, in the folder it ran in. The list closes at once and the chat opens when it's in, unless you've moved on to another page by then.

Its transcript holds what you and the agent said. What the agent's app added as if you had said it isn't shown as yours: a background task finishing is a quiet line in the agent's reply, a compaction is a line between turns, and context the app injected (reminders, the file open in your editor) is left out.
