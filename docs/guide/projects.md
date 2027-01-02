# Projects and orchestrators

A project is a git checkout you've added to Bridge. Each has its own orchestrator, memory and settings, and its chats are listed under it in the sidebar.

## Projects

- **Add one**: click **+** next to Projects in the sidebar (or Go › Add Project…) and choose a git checkout.
- **Default** is always first. It holds work outside any repository and runs in your home folder; right-click it to pick another folder (Change Folder…) or rename it.
- **Right-click a project** for New Task, Import Chat, Memory, its archived sessions, Show Only (filters the Sessions page), Move Up, Move Down, Move to Top and Move to Bottom, Rename, Reveal in Finder, Copy Path and Remove from Bridge.
- **Reorder them**: drag a project onto another one and it takes that one's place; drop it on Default to send it to the top. The order is saved and comes back next time.
- **New task button** on a project's row: opens the New task page on that project with Start it now chosen, so a worker starts as soon as you describe the task (see [Workers](workers.md)).
- **Show more**: a project lists its first eight chats in the sidebar; **Show N more** under them lists the rest, and **Show less** goes back to eight.
- **Remove from Bridge** only takes the project out of the sidebar: its sessions and files stay.

A chat belongs to the project it was started in. Move it with Move to Project in its right-click menu, or drag it onto the project you want: from Pinned, from another project or from the Sessions board. A chat you move is unpinned, so it shows up under its new project. It leaves the layout of the project it came from, and if it's the chat you're looking at, the page goes with it.

## Switching projects

The chat page is on one project at a time: the chats open in it are that project's, and the orchestrator beside them is its own.

- **Where you left it**: click a project in the sidebar (or pick one in the panel's project picker) and its page comes back as you left it: the same chats in the same panes, their tabs, widths, details and folded strips, or its Source Control if that's where you were. The project you leave is kept the same way, so switching back and forth costs you nothing.
- **First time**: a project you haven't opened yet starts on its latest chat, or on its own empty page with Ask the orchestrator when it has none.
- **Opening another project's chat** (from search, `⌘K`, the Inbox, a notification, the Sessions page or a link) switches the page to that project: you get its layout with that chat in the pane you were in, and its orchestrator in the panel.
- **Inside the project**: `⌘\` and `⌥⌘↑`/`⌥⌘↓` step through that project's chats only, and a chat from another project can't be dropped into a pane; open it instead and Bridge switches for you.
- **A chat that leaves** (archived, or moved to another project) leaves the panes and the saved layout it was in. A project you remove from Bridge takes its layout with it.
- Layouts are kept between launches: Bridge still starts on Home, with the orchestrator of the project you were last on in the panel, and that project's panes are there when you open a chat. Terminals, browser tabs, subagent tabs and artifacts aren't reopened, so those panes come back on the chat.

## The orchestrator

Each project's orchestrator is a chat that runs the project's work. Tell it what you want: it writes a brief, picks the agent, starts a worker and keeps track of it. When a worker finishes or gets stuck, it tells you in a few lines what happened and what you need to do.

- It answers quick questions itself (where something is, what a task did, what's waiting), reading the code when it needs to.
- Bridge reminds the orchestrator to send code edits, tests and long jobs to a worker, even after a chat resumes. It should follow up with the worker already handling the task or start one you can track in Workers.
- A worker it started can send it a short message, such as a question only the orchestrator can answer, capped at four an hour. That message, and a worker's report when relay is on, shows in the orchestrator's chat under the worker's name, which opens the worker's chat. Bridge's own notes show as Bridge, and your messages as yours.
- It never posts to Slack or edits a ticket on its own initiative.
- Asked to, it renames, stops or archives its chats, sets their status (Needs you, In Progress, In Review, Done, or back to Automatic), or pins and unpins them; the status and the pin are apart, so neither changes the other.
- A question it has for you, or something only you can do, goes in your Inbox as well as its reply, so you can't miss it. Answering there sends your answer back to its chat.
- A project's orchestrator sees that project's chats and acts only on them: it starts workers only in its own project, and messages, stops, archives or merges only its own project's chats. Its workers can still read and edit other repos when their task needs it. Default's orchestrator sees and acts on every chat.

### The panel

The orchestrator lives in a panel on the right of the window, beside whatever you're looking at. It's always the orchestrator of the project the chat page is on, so it changes with the project, never with a single chat. Collapse it to a strip when you need the room, and expand it again (`⌥⌘O`).

Its header has:

- **Project picker**: switch to another project's orchestrator.
- **Git**: Source Control for the project's own checkout: uncommitted changes, commit, sync with its upstream (fast-forward, then push; never a force-push) and the commit graph. Click a commit to read it: its pull request's description first (read as the project's GitHub account), else its commit message, then the files it changed, each one's diff a click away. View changes on GitHub opens the pull request's Files page; a commit GitHub doesn't have yet says so and links nowhere.
- **Relay**: whether the project's workers run on their own (Bridge decides what they ask except Slack posts, the orchestrator handles their outcomes) or wait for you. See [Inbox and relay](inbox.md).

A project with no chats yet opens on an empty page with Ask the orchestrator: the panel beside it is where you start.

### Explain and Summary

Two buttons above the orchestrator's message box ask it about its own project's work, or every project's for the Default orchestrator. A worker open beside it doesn't change what they cover.

- **Explain** (`⇧⌘U`): the project's work in plain words: for each piece of work, what it is and why it matters, whether its PR is open and ready, and what users will see change, then what's open or waiting on you.
- **Summary** (`⇧⌘B`): where things stand right now and a catch-up on a stretch of time, 8 hours by default. Bridge gathers what needs you, your to-dos, what each worker is doing and what moved in that project, and the orchestrator sums it up. The arrow beside it picks how far back: Summary of the Last 3 Hours, 8 Hours, 24 Hours or 3 Days. Typing `/brief 24h`, or a schedule that sends it, does the same.

Hover either one to see exactly what it sends. The keys ask the orchestrator while you type in its message box, or when no chat is open; in a worker they ask the worker. A worker's message box has the same two buttons, which ask the worker itself (see [Workers and sessions](workers.md)).

`/clear` in the orchestrator's message box (or Clear Chat… in its menu) starts it over with an empty chat, once you confirm. `/compact` shrinks its context instead (see [Tokens and usage](tokens.md)).

## Memory

Each project has one memory, shared by every agent: short notes on how the project works, one file each, with an index.

- Agents don't edit the memory. They propose notes, and you approve, edit or discard each one on the Memory page (in the sidebar, `⌘4`), which has two tabs. A new proposal also sends a notification.
- **Requests**: every project's proposals, from agents run inside or outside Bridge, newest first. Approve keeps one as written, Discard drops it, and Edit (or a click on the card) opens it in Memories to change before approving. A card warns when a note can't be approved as is (no description, or no type Bridge knows) or would change nothing. Its type picker changes the note's type, and Approve waits until the note has a description and a type.
- **Approve all** and **Discard all**, in the header while there are requests (or right-click Memory in the sidebar), decide every request at once, after a confirmation that counts them. Approve all leaves out the notes a card warns about and names them; Discard all drops every request.
- Each note has one of the four types Claude Code's own memory uses: User (your role, expertise and working preferences), Feedback (corrections you give and approaches you confirm), Project (ongoing work, deadlines and decisions not in the code) and Reference (where to find things outside the repo, like a tracker).
- **Memories**: one project's notes and the proposals waiting for it, picked in the header. A project's right-click menu in the sidebar (Memory) opens it there too. Edit a note and press `⌘S` to save it.
- **Clean up**, in the Memories header, starts a chat in that project that reads its whole memory and proposes a tidier one: deleting stale notes, trimming long ones, merging overlaps, fixing types and rewriting the index. Nothing changes until you approve its requests, which say what each does (Delete, Merge, Update, New index); Approve all applies a new index last, and its confirmation says how many memories it deletes and merges. A deleted or merged-away memory goes to the Trash, in one folder per approve (or per Approve all) named "Bridge memory", the project and the time, with a list of where each file came from, so you can put one back from Finder. The same folder keeps the version of each memory a clean-up trims or rewrites, and the index as it was before; an agent's ordinary update keeps no copy. While that chat runs, Clean up opens it instead of starting another.
- Agents are told to propose only durable facts a future agent would otherwise get wrong: your preferences and corrections, confirmed gotchas, where things live outside the repo. Not task progress, guesses, or what the repo, its docs or the memory already say. They're told the four types too, in Bridge or not.
- Bridge sessions read the memory's index with their instructions. Bridge also points each agent's own config at it (a file `~/.claude/CLAUDE.md` imports, `~/.codex/AGENTS.md` and Cursor's rules, which Devin reads too), so sessions you run outside Bridge read the same memory, and it turns Claude Code's own auto-memory off so there's only one.
- What holds in every project goes in Settings › Rules instead (Rules for every project, in the Memory page's header): the house rules every agent reads, in Bridge or not.

## Per-project settings

Each project in the sidebar has a gear beside its New task button: it opens that project's settings over the window (also Project Settings… in its right-click menu, or Project settings in `⌘K` for the project you're in). Esc or a click outside closes it. Add a project with the **+** on the sidebar's Projects label. The settings:

- **Orchestrator** (Default: Settings › Agents › New sessions start with): the agent and model the project's orchestrator runs on, picked from the same list as the chat's model picker. **Adaptive model** keeps the agent you pick and chooses its model and thinking for each turn; **Adaptive agent** chooses all three. Picking a fixed agent or model in the orchestrator's own composer changes this setting back to that fixed choice; on another agent the orchestrator switches with a handoff briefing.
- **Workers** (Default: the same): the agent and model the project's new workers start on. Adaptive model keeps the agent you pick; Adaptive agent also picks the agent. Bridge weighs the task, each plan's remaining capacity and when it resets, then pins the concrete agent, model and thinking so the worker never chooses or changes mid-task. A worker started with its own fixed pick (New task's picker, or the orchestrator's `--agent`, `--agent-model` and `--effort`) keeps that instead. Whatever the setting, every new worker's thinking is picked the same way from its task and its agent's plan usage, among the levels its model offers (none for a model whose levels Bridge doesn't know, such as Cursor's or Devin's default, which keeps Settings' thinking), unless New task's picker or `--effort` names one.
- **Allow fast variants** (off, shown for either adaptive choice): lets adaptive picks use fast, priority or lightning variants when there is enough capacity. Without it, automatic choices always use standard speed.
- **GitHub account** (Default: gh's active account, named in the menu, and your Git settings): the one account the project's Git and GitHub work runs as, its workers' and orchestrator's (the agent a chat's Terminal tab resumes too; the shell left after it exits is your own) and what Bridge does for it: commits, fetch, pull, push and sync in Source Control, new worktrees, pull requests and merges. Commits use the account's GitHub noreply address, never your email. GitHub's default SSH addresses (`git@github.com:…`) go over https as the account; a remote with its own SSH identity (a `~/.ssh/config` alias, an organization's SSH certificate) keeps it. Your active `gh` account doesn't change, and other projects aren't affected. If gh is signed out of the account, the row says so in red and anything that reaches GitHub stops with the fix (`gh auth login`, or pick another account) instead of using another account; commits and other local work go on.
- **Linear team**: the team for the project's issues and branch names. None takes the project off Linear entirely: no tickets, and every Linear step drops out of its workers' and orchestrator's prompts.
- **Orchestrator's MCP servers** and **Workers' MCP servers** (Default: Settings › Servers): which MCP servers the project's Claude sessions load. Each one's tool names ride on every call, so load only what the project uses; the row shows what the choice costs a call.
- **Heavy commands** (none): commands the project's sessions may run only in the heavy lane, separated by commas, such as `npm test`. A session that runs one outside the lane is refused and told to run it with `bridge lane`, which waits for one of Settings' slots first, so parallel workers' full test runs and builds take turns instead of slowing the Mac to a crawl. A command matches with exactly those words (`npm test`, but not `npm test -- one.test.js`); end it with `*` to match any arguments after them. Your own terminals are never held back.

Below them, its Automation:

- **Relay**: the orchestrator handles workers' routine approvals, logged in Inbox › Activity; off, they wait for you. It's also the orchestrator panel's switch.
- **Send completion reports to orchestrator** (on, shown with relay on): each worker report is an orchestrator turn, which costs tokens. A report the orchestrator already acted on (it followed up, answered, relaunched or merged that worker after the report was written) is one "already handled" line added to its next turn instead, unless a question or action request in it is still open. Off, a report that is ready for review or a pushed follow-up and asks nothing starts no orchestrator turn and isn't added to its next one: it notifies you instead, and the worker's status, report and PR still show in Workers. Questions, action requests, to-dos, blocked or needs-input reports, lost or stuck workers and errors still go to the orchestrator, and relay still takes approvals. The orchestrator merges green PRs from these reports, so with this off a PR waits for you unless Merge PRs when green is on.
- **Fail over when usage runs out** (Default: Settings › Agents): whether the project's workers move to another agent when theirs runs out of usage. Its orchestrator always does, whatever this says. See [Settings](settings.md).
- **Merge PRs when green** (off): workers merge their own PR once CI passes and it's mergeable; never an admin merge.
- **Review PRs** (off): run the review flow after opening a PR.
- **Resolve review comments** (off): fix the real ones and reply to every thread.
- **Rebase before every push** (on): onto `origin/main`; when off, only to resolve conflicts.
- **Take small decisions** (off): go with the recommended option instead of asking; costly calls still ask.

With Merge, Review or Resolve on, a worker doesn't wait for CI or a review inside its turn: after pushing it ends the turn, and Bridge starts its next one when the PR's checks finish (once per push) or someone else reviews it. Its own replies on its threads never wake it, and Inbox › Activity lists each wake.

Outside an agent's full mode, whatever you turn on, Slack messages, Linear issues and new threads stay drafts for you to approve.
