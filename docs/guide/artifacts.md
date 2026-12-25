# Artifacts

Ask an agent to show you something and it makes an artifact: a chart, a diagram, a page or a document, rendered beside the chat instead of described in it. Every agent can make one (Claude Code, Codex, Cursor and Devin), because Bridge renders it, not the agent.

## Asking for one

Say what you want to see: "chart the p95 by region", "draw how a request flows through the server", "write it up as a doc". A worker also makes one on its own when a diagram or page explains something better than text, and so does Explain on the orchestrator's message box. The file goes in the chat's own folder, next to its report, so it never lands in your repo's changes.

## In the chat

- **The card**: where the agent showed it, a card names it and its file. Click it to open the artifact in a tab of its own; the split icon opens it beside the chat. You can also drag the card onto the edge of a pane. An artifact from Explain opens in the chat you're looking at.
- **The tab**: the artifact rendered, with Copy (its source, or the image), Share, Open in default browser and Reveal in Finder. A closed one comes back from the + menu by the tabs, under Artifacts.
- **Share**: one click publishes it and puts the link on your clipboard. A Markdown or Mermaid artifact goes up as a secret gist on gh's active account, where GitHub renders it. A page, SVG, image or PDF goes to Vercel, to the team you pick in Settings › Sources › Vercel (your own by default), or another one from the menu beside the button. The first share to a team asks first: it creates Bridge's own `bridge-artifacts` project there and turns Vercel's login check off for it, so the link opens for anyone. Anyone with the link can see it, and the menu says so. Sharing again after an edit updates the same link. Nothing leaves your Mac until you click Share: an artifact stays local while the agent makes and edits it. A team that needs SAML SSO shows Needs SSO until you sign in to it (Settings › Sources › Vercel).
- **Live**: when the agent edits the file, the tab reloads within a second, where you were scrolled.
- **Light and dark**: artifacts get Bridge's colors, so pages that use them switch with the app.

## What it can show

- A web page (`.html`): the main kind. Charts, diagrams and interactive pieces (React too) work through scripts from the CDNs below, in one file.
- A diagram in Mermaid (`.mmd`).
- A document in Markdown (`.md`), with tables and Mermaid diagrams.
- An SVG or an image (PNG, JPEG, GIF, WebP), centred on Bridge's background, or a PDF.

## What it can't do

An artifact runs in a sandbox. It can load scripts, styles and fonts from four public CDNs (jsDelivr, unpkg, cdnjs and esm.sh), but it can't send anything anywhere: requests, uploads and live connections are blocked. It can't reach Bridge, the agents, or any file on your Mac besides its own, and a link you click opens in your browser. Diagrams and documents need those CDNs the first time; offline, they show their source instead.

An artifact belongs to the reply that showed it: retry that turn and its card goes with it.
