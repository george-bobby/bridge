# The Inbox in a browser

Bridge's Inbox as a web page, for an old iPad or any browser on your home Wi-Fi, with a message box to reach your chats while you're away from the Mac. It works in Safari 12 (iOS 12), so an iPad that can't run Paseo can still answer Bridge and send it work. For everything else on your phone, see [Bridge on your phone](phone.md).

## What it does

- **Asks**: every permission card (Allow, Always allow, Deny), a session's live question with its options, a plan waiting for review (Approve and build, Send back), and the Inbox's asks: a worker's open questions with their options, approvals, the relay digest, and stopped workers you can Resume. Remind me tomorrow and Dismiss to Decisions work as in the Inbox.
- **Decisions**: the asks you dismissed. Mark one decided once it is.
- **Activity**: what happened across your sessions in the last 3 hours, 8 hours, day or 3 days, newest first.
- **Memory**: memories agents proposed. Approve one as written, edit it first, or discard it.
- **Chats**: a message box to any project's orchestrator or any chat, then the orchestrators and each worker with its status, TL;DR and PR. Tap one to read its last turns, answer what it's waiting on and message it.
- A message goes in as your next message in that chat, as if you typed it on the Mac. A chat that's mid-turn gets it once that turn ends.
- The page refreshes itself when something changes. While you're typing it waits and offers to refresh instead.
- Everything you do there is logged in Inbox › Activity, named after the browser that did it.

## Set it up

1. In Bridge, open Settings › Connect and turn on **Browser Inbox**. It's off until you do, and while it's off the page isn't served to your network (Paseo, if you paired a phone, is separate). The first time, macOS may ask whether Bridge may accept incoming connections: allow it.
2. On the iPad, on the same Wi-Fi, open the address Settings shows, like `http://your-mac.local:4321/m`. If the `.local` name doesn't load, use the IP address shown below it.
3. In Settings, click **Show code**. Type the 6-digit code on the iPad and tap Pair this browser.
4. Add the page to the iPad's Home Screen or bookmarks. It stays paired until you revoke it, or for 90 days after you last use it.

## Good to know

- A code works once, for 10 minutes, and five wrong tries void it. **New code** makes another.
- Each paired browser is listed in Settings › Connect with when it was last seen. **Revoke** unpairs it, and Unpair this browser at the bottom of the page does the same from the iPad.
- The page uses plain HTTP, so anyone on your Wi-Fi can read what it shows as it goes by, chats included, and could copy the paired browser's cookie and use it as that browser: answer, approve, and message your sessions, which can act on this Mac. Use it on a network you trust, turn it off when you don't need it, and revoke a browser you think was exposed.
- It never shows Bridge's own keys from `.env`, and it serves only these pages, not the rest of Bridge's API. Chats, commands and plans appear as their sessions wrote them, as in the app. Sessions can't answer or send through it: Bridge's guard refuses their writes to its port.
- It listens on port 4321. For another port, add the key `BRIDGE_MOBILE_PORT` in Settings › Advanced, then restart Bridge's server.
- The iPad reaches the page while this Mac is awake and Bridge's server runs.
