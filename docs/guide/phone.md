# Bridge on your phone

Bridge's chats come with you through [Paseo](https://paseo.sh), a free app for iPhone, iPad and Android. Every orchestrator and worker shows up there as a chat: read it as it streams, reply, steer or stop a turn, and answer a worker's questions and permission cards. Your phone talks to this Mac over Paseo's end-to-end encrypted relay, so nothing needs a port opened, and Paseo can't read your code or your chats.

## Set it up

1. Install Paseo on this Mac from [paseo.sh/download](https://paseo.sh/download) and open it. It runs the daemon your phone connects to.
2. In Bridge, open Settings › Connect. Under On this Mac, click **Install** next to Bridge plugin. When it says Running, Paseo shows your Bridge chats.
3. Install Paseo on your phone from the [App Store](https://apps.apple.com/app/paseo-pocket-engineer/id6758887924) or [Google Play](https://play.google.com/store/apps/details?id=sh.paseo).
4. Click **Show QR code**. In Paseo on your phone, tap Add host, then Scan QR code, and scan it. A phone that can't scan can use **Copy link** and Paste pairing link instead.

If the relay is off, Bridge offers to turn it on before it shows a code.

## What you see in Paseo

- Each project's chats sit in the folder they work in: an orchestrator in its project's checkout, a worker in its worktree.
- A new chat in Bridge appears in Paseo on its own, and an archived one is archived there too.
- Messages you send from your phone go to the same session as the Mac app's composer. A message sent while a turn runs waits its turn, as it does in Bridge.
- Starting a new Bridge agent in a folder from Paseo starts a Bridge task there, in that same checkout.

Bridge's Inbox, sources and Details panel stay on the Mac.

## Good to know

- Each code pairs one phone, once, and anyone holding it can reach this Mac's agents: don't share it. **New code** makes another.
- Paseo needs to be running on this Mac for your phone to connect, and shows your chats only while Bridge's server runs.
- When Bridge runs on a port other than 4319, Settings › Connect says so: copy the address into Paseo's Settings › Plugins › Bridge.
