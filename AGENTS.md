# Bridge

A native macOS command center for coding agents: a zero-dependency Node server (`server/`, stdlib only, no `npm install`) runs Claude Code, Codex, Cursor and Devin sessions in their own git worktrees; the SwiftUI app (`app/`) is its only client, over HTTP + SSE on 127.0.0.1.

- Layout (README › Development): one-word folders `app/ bin/ data/ docs/ hooks/ paseo/ prompts/ scripts/ server/ test/`, one-word file names; keep it that way when adding files
- `npm run lint`: `node --check` on every server script, JSON parse, and fails on any non-builtin `require` (zero-dependency rule; `paseo/`, the Paseo plugin, is TypeScript that Paseo compiles: its packages are for typechecking only)
- `npm test` (`scripts/test.js`): policy, report parsing, end-to-end harness and workspace tests (stub agent, scratch data dir, scratch `HOME`; never touches `data/` or your home), two files at a time: a test file that starts a server takes its ports from a range no other file uses, between 20000 and 32000 (below the ephemeral ports)
- CI (`.github/workflows/ci.yml`, on PRs and on main via `release.yml`): lint + shellcheck + actionlint always; `npm test` on Node 22 Linux unless only `app/`, `docs/` or top-level Markdown changed; the `plugin` job when `paseo/` changes; when `app/` `scripts/` `server/` or `package.json` change, `scripts/build.sh` on macos-15 then `scripts/smoke.sh` (the built app renders its main pages against the demo; a missing or blank page fails); a workflow change runs them all, and a skipped job passes a required check. The macOS jobs restore main's `app/.build` (`scripts/swiftcache.sh`, which dates `app/` files by content: unchanged `app/` builds nothing, a changed one recompiles only the Bridge module); locally `./scripts/smoke.sh app/.build/release/Bridge`. The runner's Swift type-checker is slower than a local Mac: keep SwiftUI `body`s split into small computed views or it times out there while building fine locally. Minutes are billed (private repo, macOS at 10x): keep macOS jobs out of always-run paths
- Releases: every push to main runs CI once in `release.yml` (the only CI a merge gets, without the macOS `app` job its PR already ran); it picks the version (`package.json`'s if untagged, else the next patch after its major.minor's highest tag; tag only, nothing committed back) and, when the app bundle's inputs moved (`app/`, `scripts/`, `package.json`: the `BridgeSourceStamp` in build.sh), builds `Bridge-<version>.dmg` on macos-15 (`BRIDGE_VERSION=… scripts/build.sh dmg`: no checkout path baked in, the app asks for the clone on first run), smoke-tests that app, saves the Swift build cache and creates the tagged GitHub release with it. A push touching none of those gets no DMG and no tag. Bump `package.json` only for a new major/minor
- After every change, apply it to the installed app before calling the task done: Swift edits (`app/`) → `npm run app` (rebuilds `dist/Bridge.app`, installs it to `~/Applications`, never restarts the server and says whether it owes one; rebuild after moving the repo, its path is baked in); server edits (`server/`, `.env`) → `npm restart` (waits until no turn runs, holding new ones for the next server; `npm restart -- --now` doesn't wait; skip it if `npm run dev` is running and only `server/` changed, it reloads those on save); `prompts/` and `hooks/` need neither, they are read fresh every turn and tool call; plugin edits (`paseo/`) → `paseo plugin reload bridge`
- `npm run dev`: server in the foreground, restarting on `server/` saves at once, without waiting for running turns (stops the launchd server first, also without waiting; `npm start` to go back). No watcher exists for the Swift app
- Demo: `npm run demo` (fictional team on :4420, fixture feeds from `server/demo.js`, stub agent), then the app with `BRIDGE_PORT=4420`. Try UI changes on scratch data: `BRIDGE_DATA_DIR=/tmp/x BRIDGE_PORT=4400 node server` (`BRIDGE_PORT` only; a stray `PORT` is ignored)
- Check the UI without screen-recording permission: `BRIDGE_SNAPSHOT_DIR=/tmp/shots app/.build/release/Bridge` writes a PNG per page (docs/dev/app.md › Snapshots)

## House rules

- Clean cutover: no compat shims for old data, config or names; delete what's superseded
- No personal data in the repo: paths, workspace ids and names live in `.env` (documented in `.env.example`); fixtures and screenshots come from the demo's fictional team, never real data. The README stays short: features as one-liners, the screenshots it uses and nothing else
- Env vars are `BRIDGE_*`. Sessions get `BRIDGE_URL`, `BRIDGE_ROLE`, `BRIDGE_TASK_ID`, `BRIDGE_PROJECT`, `BRIDGE_REPORT`, `BRIDGE_GUARD`, `BRIDGE_DATA_DIR` (`sessionEnv` in jobs.js); the server also reads `BRIDGE_PORT`, `BRIDGE_MOBILE_PORT`, `BRIDGE_ENV_FILE`, `BRIDGE_WRITE_HOME`; tests use the knob `BRIDGE_TICK_MS` and the scratch homes and fakes `BRIDGE_MCP_HOME`, `BRIDGE_HISTORY_HOME`, `BRIDGE_GH`, `BRIDGE_MODAL`, `BRIDGE_PASEO`; the app reads `BRIDGE_SNAPSHOT_*`, `BRIDGE_APPEARANCE`
- `bin/bridge` is the agents' tool, not a user CLI; prompts take its path as `{{BRIDGE}}`
- What Bridge adds to a session is paid on every API call: terse prompts, each rule said once (`test/context.test.js` pins the sizes)

## Security

- Every request must carry a loopback Host (DNS rebinding), and a loopback Origin or same-origin/none `Sec-Fetch-Site` when it sends one (checked once at the top of `handle()`, not per route). The server answers only `/api/*` (anything else is a 404); the handler is wrapped so a throwing route answers 500 instead of crashing the server
- The browser Inbox (`server/mobile.js`, docs/dev/server.md) is the one listener beyond loopback: off by default, only `/m`, every page behind a paired browser's cookie and every form but pairing behind its CSRF token, calling the same functions as the API's routes and never proxying to it. Its pairing code comes only from a POST, and only the cookie's hash is stored. Never render a secret there
- Sessions can reach the API too, so the guard (`hooks/guard.js` on `policy.js` `BRIDGE_WRITES`) denies a session's writes to it (and any write to the browser Inbox's port, on any host) except the routes `bin/bridge` posts to: a new `bin/bridge` write route must be added there (orchestrator-only ones to `ORCHESTRATOR_WRITES`). The same goes for the files behind it: Write/Edit inside the data folder are denied (the policy, projects (relay, auto-merge) and task meta the guard reads live there) except the task's own report, its `artifacts/` and memory `.proposed/`; a new file sessions must write there goes in `checkStateWrite`
- Artifacts are untrusted pages: they render only through `Sandbox.swift` (the `bridge-artifact` scheme serving one file, `Sandbox.csp` with no `connect-src` beyond blob/data, the content-rule list blocking loopback and `file:`, their own data store, no script message handler, navigation kept on the document). Never load one from Bridge's API origin or a `file://` URL in the app, and never add a JS bridge to its web view
- Secrets live in `.env` only: `server/env.js` deletes `LINEAR_API_KEY`, `SLACK_USER_TOKEN`, `VERCEL_TOKEN`, `INCIDENT_API_KEY`, `GRANOLA_API_KEY`, `DD_API_KEY`, `DD_APP_KEY`, `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET` from `process.env` so sessions never inherit them, and the app's terminals drop the same keys (`TermSession.environment`): a new secret goes in both. Settings treats them as write-only; never log or return one

## SwiftUI (`app/`)

- SwiftPM + SwiftUI, macOS 15, built with the Command Line Tools: `cd app && swift build -c release`. `@State` is unavailable without full Xcode (its macro plugin isn't shipped): keep view state in `@StateObject private var x = Box(value)`
- Use `Text(verbatim:)` for interpolated numbers (plain `Text("\(n)")` adds locale grouping: "#35,749")
- Colors only from `T`/`NT` (Theme.swift), which resolve per appearance (light and dark): no ad-hoc colors, no `Color.white`/`.black` for surfaces or text, `T.shade` for shadows and scrims, `T.rim` for floating-panel hairlines; never `.preferredColorScheme`
- Buttons: `LButton` (text), `IconButton` (icon only), `MoreMenu` (every "⋯" or "+" menu), `LinkButton` (quiet links), `PickerChip` (value pickers), sized by `B`; never hand-roll a button's frame, radius or hover fill. No refresh buttons: a feed keeps itself current through `AppModel.pollEvery` (docs/dev/app.md › Navigation). Motion: `M` curves, `.hoverBox`, `Pressable` and the rest of Theme.swift, not bare `onHover`/ad-hoc animations
- Menu items are Title Case; buttons, alert buttons, tooltips and labels sentence case; one wording per action (Copy Link, Reveal in Finder, Open in GitHub, Open Session, Quote in Reply, Pin to Sidebar)
- Endless animations run in Core Animation (`LayerIcon`, `ShimmerBand`), never as a SwiftUI `repeatForever`: that re-renders the whole window every frame
- Keep `.scrollIndicators(.never)` on the chat transcript: with always-visible scroll bars, wrapped text near the fold makes the scroller appear/disappear forever and hangs the main thread in layout
- Don't use SwiftUI `.inspector` in the chat: with the hidden title bar it re-adds the title-bar safe area inconsistently (expanded vs collapsed sidebar). The Details panel is a plain animated trailing column
- Drag sources must be `.onDrag` on a non-Button view: a SwiftUI `Button` swallows the drag and it never starts
- A sidebar row must never be wider than the sidebar: it shifts the whole column

## Reference

Read the one your task touches before you start:

- `docs/dev/app.md`: UI outside the chat: sidebar, ⌘K palette, key bindings, Sessions page, Settings, theme/menu/motion details, snapshot pages, README screenshots
- `docs/dev/chat.md`: the chat page: transcript, tabs, artifacts, split panes, the orchestrator panel, Details panel, terminals, composer, send modes, selectable text
- `docs/dev/server.md`: `server/` internals: projects and Default, stop/restart/archive/clear/compact, streaming, JSON, changes and Source Control, files, worktrees, the Paseo plugin (`paseo/`) and Settings › Connect
- `docs/dev/harness.md`: what a session is told and what comes back: `prompts/`, context budget, Common rules, worker openings, memory, roster, `bin/bridge`, Inbox, relay
- `docs/dev/sources.md`: feeds and connections: Vercel, incident.io, Granola, Datadog, Modal, previews, the Slack connector, the changelog, dev servers, identity
- `docs/dev/agents.md`: per-agent pieces: adapters, Claude's models and subagents, plan usage, MCP servers, skills, plugins, token savers, import, task list, Open in
- `docs/guide/`: the user guide, which the app shows as Settings › Docs (`index.json` orders the pages; plain Markdown with each paragraph or list item on one line, no tables or HTML, pages linked by file name); a change users can see updates the page it touches. `docs/manifest.json` is the Slack app manifest its Slack page links to
- `NOTES.md`: why the harness works the way it does
