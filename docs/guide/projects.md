# Projects and orchestrators

A project is a git checkout you've added to Bridge. Each has its own orchestrator, memory and settings, and its chats are listed under it in the sidebar.

## Projects

- **Add one**: click **+** next to Projects in the sidebar (or Go › Add Project…) and choose a git checkout.
- **Default** is always first. It holds work outside any repository and runs in your home folder; right-click it to pick another folder (Change Folder…) or rename it.
- **Right-click a project** for New Task, Import Chat, Memory, its archived sessions, Show Only (filters the Sessions page), Move Up and Move Down, Rename, Reveal in Finder, Copy Path and Remove from Bridge.
- **New task button** on a project's row: opens the New task page on that project with Start it now chosen, so a worker starts as soon as you describe the task (see [Workers](workers.md)).
- **Remove from Bridge** only takes the project out of the sidebar: its sessions and files stay.

A chat belongs to the project it was started in. Move it with Move to Project in its right-click menu.

## The orchestrator

Each project's orchestrator is a chat that runs the project's work. Tell it what you want: it writes a brief, picks the agent, starts a worker and keeps track of it. When a worker finishes or gets stuck, it tells you in a few lines what happened and what you need to do.

- It answers quick questions itself (where something is, what a task did, what's waiting), reading the code when it needs to.
- It doesn't edit code or run long jobs: those go to a worker, so you never wait on the orchestrator.
- It never posts to Slack or edits a ticket on its own initiative.
- A project's orchestrator sees that project's chats; Default's sees every chat.

### The panel

The orchestrator lives in a panel on the right of the window, beside whatever you're looking at. It follows the project of the chat you're in. Collapse it to a strip when you need the room, and expand it again (`⌥⌘O`).

Its header has:

- **Project picker**: switch to another project's orchestrator.
- **Git**: Source Control for the project's own checkout: uncommitted changes, commit, sync with its upstream (fast-forward, then push; never a force-push) and the commit graph.
- **Relay**: whether the project's workers run on their own (Bridge decides what they ask except Slack posts, the orchestrator handles their outcomes) or wait for you. See [Inbox and relay](inbox.md).

A project with no chats yet shows a page that says "Start a worker with the orchestrator": the panel beside it is where you start.

### Status and Summary

A pill on top of the orchestrator's message box asks it for one of two things:

- **Status** (`⇧⌘U`): asks "What's the status now?" for a short answer.
- **Summary** (`⇧⌘B`): a full catch-up on the last 8 hours: what needs you, Slack, your workers and what moved. Its arrow picks the last 3 hours, 24 hours or 3 days instead. Typing `/brief 24h` does the same.

Hover either one to see exactly what it sends.

`/clear` in the orchestrator's message box (or Clear Chat… in its menu) starts it over with an empty chat, once you confirm. `/compact` shrinks its context instead (see [Tokens and usage](tokens.md)).

## Memory

Each project has one memory, shared by Claude Code, Codex, Cursor and Devin: short notes on how the project works, one file each, with an index.

- Agents don't edit the memory. They propose notes, and you approve, edit or discard each one, here or in Inbox › Memory, where each new proposal also lands with a notification.
- Agents are told to propose only durable facts a future agent would otherwise get wrong: your preferences and corrections, confirmed gotchas, where things live outside the repo. Not task progress, guesses, or what the repo, its docs or the memory already say.
- Open it from the project's right-click menu in the sidebar (Memory).
- Edit a note and press `⌘S` to save it.
- Bridge sessions read the memory's index with their instructions. Bridge also points each agent's own config at it (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md` and Cursor's rules), so sessions you run outside Bridge read the same memory, and it turns Claude Code's own auto-memory off so there's only one.

## Per-project settings

Settings › Projects lists every project. Pick one in its Automation section to set:

- **Agent** (Default: the one in Settings › General): the agent the project's orchestrator and its new workers run on, so they always match. A worker started with another agent (New task's picker, `--agent`) keeps that one, and changing this never moves a worker mid-task. Picking an agent in the orchestrator's own composer changes this setting too; the orchestrator switches on its next turn with a handoff briefing.
- **GitHub account**: workers in the project commit, push and use `gh` as this account. Your active `gh` account doesn't change.
- **Linear team**: the team for the project's issues and branch names, instead of the one in Settings › Sources › Linear. None takes the project off Linear entirely: no tickets, every Linear step drops out of its workers' and orchestrator's prompts, and if it works the Slack pipeline, out of the pipeline itself.
- **Merge PRs when green** (off): workers merge their own PR once CI passes and it's mergeable; never an admin merge.
- **Review PRs** (off): run the review flow after opening a PR.
- **Resolve review comments** (off): fix the real ones and reply to every thread.
- **Rebase before every push** (on): onto `origin/main`; when off, only to resolve conflicts.
- **Take small decisions** (off): go with the recommended option instead of asking; costly calls still ask.

Whatever you turn on, Slack messages, Linear issues and new threads stay drafts for you to approve.
