# Artifacts

Ask a worker to show you something and it makes an artifact: a chart, a diagram, a page or a document, rendered beside the chat instead of described in it. Every agent can make one (Claude Code, Codex, Cursor and Devin), because Bridge renders it, not the agent.

## Asking for one

Say what you want to see: "chart the p95 by region", "draw how a request flows through the server", "write it up as a doc", "give me a widget to try query lengths". The worker writes one file in its chat's own folder, next to its report, so it never lands in your repo's changes, and shows it.

## In the chat

- **The card**: where the worker showed it, a card names it and its file. Click it to open the artifact in a tab of its own; the split icon opens it beside the chat. You can also drag the card onto the edge of a pane.
- **The tab**: the artifact rendered, with Copy (its source, or the image), Open in default browser and Reveal in Finder. A closed one comes back from the + menu by the tabs, under Artifacts.
- **Live**: when the worker edits the file, the tab follows within a second. Diagrams, documents and components redraw in place; pages reload where you were scrolled.
- Light and dark: artifacts use Bridge's colors, so they switch with the app.

## What it can show

- A web page (`.html`): anything a page can do, charts included, in one file.
- A diagram in Mermaid (`.mmd`).
- A document in Markdown (`.md`), with tables and Mermaid diagrams.
- A React component (`.jsx` or `.tsx`), interactive; it can use packages from npm by name.
- An SVG, an image (PNG, JPEG, GIF, WebP) or a PDF.

## What it can't do

An artifact runs in a sandbox. It can load scripts, styles and fonts from four public CDNs (jsDelivr, unpkg, cdnjs and esm.sh), but it can't send anything anywhere: requests, uploads and live connections are blocked. It can't reach Bridge, the agents, or any file on your Mac besides its own, and a link you click opens in your browser. Diagrams, documents and components need those CDNs the first time; offline, they show their source instead.

An artifact belongs to the reply that showed it: retry that turn and its card goes with it. The orchestrator doesn't make artifacts: ask a worker.
