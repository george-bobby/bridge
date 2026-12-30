# Artifacts

Ask a worker to show you something and it makes an artifact: a chart, a diagram, a page or a document, rendered beside the chat instead of described in it. A worker also puts anything longer than a screen there, such as a report, a plan, a table or an explanation, as one web page, so the chat stays short and there's one copy of it. Every agent can make one (Claude Code, Codex, Cursor and Devin), because Bridge renders it, not the agent. The orchestrator doesn't make them: it answers in text, or asks a worker to draw one.

## Asking for one

Say what you want to see: "chart the p95 by region", "draw how a request flows through the server", "write it up as a doc". A worker also makes one on its own when a diagram or page explains something better than text. The file goes in the chat's own folder, next to its report, so it never lands in your repo's changes. A page, diagram, image or PDF a worker writes there is an artifact even when it forgets to show it: its card is added at the end of the reply that wrote it. Files in folders inside that folder are the worker's sources and never show.

## In the chat

- **Beside the chat**: a new artifact opens beside its chat by itself while you have that chat open, next to the chat or in place of the artifact already beside it. It never covers another pane: with every pane in use, it waits in its card and on the Artifacts page. One the worker wrote without showing it waits there too.
- **The card**: where the agent showed it, a card names it and its file. Click it to open the artifact in a tab of its own; the split icon opens it beside the chat. You can also drag the card onto the edge of a pane. One the orchestrator made before it stopped making them opens in the chat you're looking at.
- **The tab**: the artifact rendered, with Copy (its source, or the image), Share, Open in default browser (the same page Bridge renders, opened from your Mac: nothing is uploaded) and Reveal in Finder. For a page, SVG, diagram or document, the eye and code buttons switch between Preview and Code: its source, with line numbers and colors. A closed one comes back from the + menu by the tabs, which lists the chat's artifacts first.
- **Share**: the Share button opens a panel that says where the artifact goes and who can open the link before anything leaves your Mac. It goes to a Vercel team: the one this artifact went to last, else the one you pick in Settings › Feeds › Vercel (your own by default), or another you pick in the panel. Anyone with the link can open it; its address can't be guessed, and it isn't listed or indexed. Click **Publish** to send it: the panel shows its progress or what went wrong, then the link, already on your clipboard, with Copy and Open. What goes up is the page Open in default browser shows: a page, SVG, diagram or document as Bridge renders it, an image or PDF as it is. Before the first share to a team, the panel says what it does: it creates Bridge's own `bridge-artifacts` project there and turns Vercel's login check off for it, so the link opens for anyone. After an edit, **Update link** publishes it again behind the same link. An SVG shared as a raw file by an earlier Bridge gets a new link the next time, because it now goes up as the page Bridge renders so no script in it runs; the panel says so first. A team that needs SAML SSO says so until you log in to it (Settings › Feeds › Vercel). Nothing leaves your Mac until you click Publish: an artifact stays local while the agent makes and edits it. Gists shared from earlier versions of Bridge stay on GitHub as they were.
- **Live**: when the agent edits the file, the tab reloads within a second, where you were scrolled.
- **Versions**: each reply that changes an artifact keeps a version, as Claude numbers them: v1, v2 and so on. Once there are two, the tab's v2 of 2 menu picks one, and a bar over an earlier version says which it is, with Back to latest. The newest is always the file as it is now, "being edited" while a reply is still changing it. Copy copies the version on screen; Share and Open in default browser use the latest. Bridge keeps up to 25 MB of versions for each artifact, dropping the oldest first and always keeping the newest: in practice every version of a page, diagram or document, and the last two of a large image or PDF. The menu says when older ones were removed.
- **Documents**: Markdown reads like a document: a serif type, a comfortable line length and room between paragraphs, for long reads.
- **Light and dark**: artifacts get Bridge's colors, so pages that use them switch with the app.

## The Artifacts page

Artifacts, under Overview in the sidebar, shows every artifact your chats made as a grid of cards, the newest first, as many side by side as the window fits. Each card shows its kind, title and file, the chat that made it and when it was shown. Click one to open it as a tab of its chat, selected: in the pane you were last in, or in the one already showing that chat's artifacts, and never in a new pane. The speech bubble on a card opens its chat. Right-click a card to open it beside the chat, open its chat, open it in your browser or reveal its file in Finder. Filter by title, file name or chat, or by project with the menu beside the filter. Archived chats' artifacts leave the page, and come back when you unarchive them.

Inside a chat, the + menu by the tabs lists that chat's own artifacts, so you can reopen one without leaving it.

## What it can show

- A web page (`.html`): the main kind. Charts, diagrams and interactive pieces (React too) work through scripts from the CDNs below, in one file. Write-ups too: a report, plan, explanation or table is one page with real headings, lists and tables.
- A diagram in Mermaid (`.mmd`).
- A Markdown file (`.md`), with tables and Mermaid diagrams: one from your repo, or a write-up a worker made before write-ups were pages. Bridge refuses a new one in the chat's folder and asks for a page instead.
- An SVG or an image (PNG, JPEG, GIF, WebP), centred on Bridge's background, or a PDF.

## What it can't do

An artifact runs in a sandbox. It can load scripts, styles and fonts from four public CDNs (jsDelivr, unpkg, cdnjs and esm.sh), but it can't send anything anywhere: requests, uploads and live connections are blocked. It can't reach Bridge, the agents, or any file on your Mac besides its own, and a link you click opens in your browser. Diagrams and documents need those CDNs the first time; offline, they show their source instead.

An artifact belongs to the reply that showed it: retry that turn and its card goes with it.
