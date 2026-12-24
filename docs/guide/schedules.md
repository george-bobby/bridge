# Schedules

A schedule runs a prompt at a set time or on a repeat, on any agent. It either follows up a chat you keep coming back to, or starts a new task in a project each time.

## Follow up a chat

Right-click a chat (or open its ⋯ menu) and choose Schedule…. Write what to send, pick when, and Schedule. Each run is a message from you in that chat, marked Scheduled, on whatever agent the chat runs on.

- In an orchestrator, `/brief 24h` (or `3h`, `8h`, `3d`) runs a Summary, the same as the Summary button: for example, every weekday at 9:00.
- A chat that already has schedules shows them in its menu under Schedules, with New Schedule… below them.
- Once the chat is archived, its schedules pause the next time they come due, and the Schedules page says why.

## Start a task

On the Schedules page, click + in its header (or New schedule in ⌘K). Write the task's brief and pick its project, agent, model and where it works: a new worktree each run, or the project's own checkout. Each run starts a new worker, titled with the schedule's name and the date, exactly as New task would.

## When it runs

- Once, at a date and time.
- Every day, every weekday, or on the days of the week you pick, at a time.
- Every 1, 2, 3, 4, 6, 8 or 12 hours from a time.
- A cron line, for anything else: five fields (minute, hour, day of the month, month, day of the week), like `0 9 * * 1-5`.

Times are your Mac's local time. The sheet shows the next three runs as you edit.

## The Schedules page

Schedules in the sidebar lists every schedule: its agent, name, what it runs in, when it repeats (a plain cron line in words too, like "Weekdays at 08:00, 13:00 and 18:00") and when it runs next. Click one to edit it, or use its ⋯ menu for Run Now, Pause or Resume, Open Chat (or Open Last Run for a task) and Delete. The editor lists its last runs and what each did.

- Run now runs it once straight away; a one-off runs now instead of at its time.
- A resume counts from now: runs that came due while it was paused don't run.

## Runs that overlap or are missed

- A run whose last run is still going (its turn is running, or waiting in the chat's queue, or its worker is still working) is skipped, not stacked. A run that comes due while you're in the middle of a turn in that chat waits behind it, like a queued message.
- While the Mac sleeps or Bridge is off, nothing runs. When Bridge is back, the latest missed run runs once if it's under 12 hours late and nearer its own time than the next run's; otherwise it's skipped. Missed runs never pile up: after a week away, at most one runs, and the editor's last runs say how many were missed.
- A restart of Bridge never runs anything twice.

## What a scheduled run is

A normal turn: it streams in its chat, and its questions, approvals and outcomes reach you like any other turn's. Relay, the house rules and the chat's or task's permission mode apply as usual.
