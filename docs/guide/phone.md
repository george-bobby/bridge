# Bridge on your phone

Bridge's chats come with you through [Paseo](https://paseo.sh), a free app for iPhone, iPad and Android. Bridge runs a Paseo host of its own on this Mac, so the app lists Bridge beside your own Paseo, and every orchestrator and worker shows up there as a chat: read it as it streams, reply, steer or stop a turn, and answer a worker's questions and permission cards. Your phone talks to this Mac over Paseo's end-to-end encrypted relay, so nothing needs a port opened, and Paseo can't read your code or your chats.

## Set it up

1. Install Paseo on this Mac from [paseo.sh/download](https://paseo.sh/download). Bridge's host runs on its daemon.
2. In Bridge, open Settings › Remote and click **Set up** next to Bridge's host. Bridge starts its own Paseo daemon (its files live in Bridge's `data/paseo`, it listens on port 6768, and it uses your own Paseo's speech models rather than downloading its own), turns its relay on and installs Bridge's plugin there. This can take a few minutes: the page says Setting up meanwhile, and you can leave it. When Bridge's host and Bridge plugin both say Running, it's ready. Bridge starts its host again whenever its server starts.
3. Install Paseo on your phone from the [App Store](https://apps.apple.com/app/paseo-pocket-engineer/id6758887924) or [Google Play](https://play.google.com/store/apps/details?id=sh.paseo).
4. Click **Show QR code**. In Paseo on your phone, open Hosts, tap Add host, then Scan QR code, and scan it. A phone that can't scan can use **Copy link** and Paste pairing link instead.
5. Bridge joins as a second host named after this Mac, beside your own Paseo. Tap it and rename it Bridge.

To see Bridge's chats in Paseo on this Mac too, add a host there with Direct connection, 127.0.0.1 and port 6768.

## What you see in Paseo

- Each project's chats sit in the folder they work in: an orchestrator in its project's checkout, a worker in its worktree.
- A new chat in Bridge appears in Paseo on its own, and an archived one is archived there too.
- Messages you send from your phone go to the same session as the Mac app's composer. A message sent while a turn runs waits its turn, as it does in Bridge.
- Starting a new Bridge agent in a folder from Paseo starts a Bridge task there, in that same checkout.

Bridge's Inbox, feeds and Details panel stay on the Mac. Any browser on your Wi-Fi can also use the Inbox and message your chats: see [The Inbox in a browser](mobile.md).

## Good to know

- Each code pairs one phone, once, and anyone holding it can reach this Mac's agents: don't share it. **New code** makes another.
- Your phone reaches Bridge's host while this Mac is awake, and sees your chats while Bridge's server runs.
- A new Bridge chat reaches Paseo while a Paseo app is open on Bridge's host.
- The **Phone remote** switch at the top of Settings › Remote turns this off: Bridge's Paseo daemon and plugin actually stop, not just the pairing and host rows below it, and they stay stopped until you turn it back on, even across a restart. Turning it back on starts them again in the background, like Set up.
- When Paseo on this Mac updates itself, Bridge's host keeps running the old version and can't start Bridge's plugin again until it restarts. Settings › Remote then shows the host as Outdated: click **Restart**. Setting up, turning the phone remote back on and Bridge's server starting all restart an outdated host on their own.
- If Bridge plugin says Not running, the row says why: click **Repair** to try again.
