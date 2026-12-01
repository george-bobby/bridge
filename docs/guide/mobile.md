# Approvals in a browser

A small web page for an old iPad, or any browser on your home Wi-Fi, that shows what's waiting on you and lets you answer it. It works in Safari 12 (iOS 12), so an iPad that can't run Paseo can still approve Bridge's requests. For everything else on your phone, see [Bridge on your phone](phone.md).

## What it does

- **Waiting**: every permission card (Allow, Always allow, Deny), a session's live question with its options, a plan waiting for review (Approve and build, Send back), and the Inbox's asks: a worker's open questions with their options, approvals, the relay digest, and stopped workers you can Resume. Dismiss moves an ask to Decisions on your Mac, as in the Inbox.
- **Workers**: each worker's status, TL;DR and PR. Tap one to read its last turns and answer what it's waiting on.
- The page refreshes itself when something changes. While you're typing an answer it waits and offers to refresh instead.
- Every answer you give there is logged in Inbox › Activity, named after the browser that gave it.

## Set it up

1. In Bridge, open Settings › Connect and turn on **Approvals page**. It's off until you do, and while it's off the page isn't served to your network (Paseo, if you paired a phone, is separate). The first time, macOS may ask whether Bridge may accept incoming connections: allow it.
2. On the iPad, on the same Wi-Fi, open the address Settings shows, like `http://your-mac.local:4321/m`. If the `.local` name doesn't load, use the IP address shown below it.
3. In Settings, click **Show code**. Type the 6-digit code on the iPad and tap Pair this browser.
4. Add the page to the iPad's Home Screen or bookmarks. It stays paired until you revoke it, or for 90 days after you last use it.

## Good to know

- A code works once, for 10 minutes, and five wrong tries void it. **New code** makes another.
- Each paired browser is listed in Settings › Connect with when it was last seen. **Revoke** unpairs it, and Unpair this browser at the bottom of the page does the same from the iPad.
- The page uses plain HTTP, so anyone on your Wi-Fi can read what it shows as it goes by, chats included, and could copy the paired browser's cookie and answer as it. Use it on a network you trust, turn it off when you don't need it, and revoke a browser you think was exposed.
- It never shows Bridge's own keys from `.env`, and it serves only these pages, not the rest of Bridge's API. Chats, commands and plans appear as their sessions wrote them, as in the app. Sessions can't answer through it: Bridge's guard refuses their writes to its port.
- It listens on port 4321. For another port, add the key `BRIDGE_MOBILE_PORT` in Settings › Advanced, then restart Bridge's server.
- The iPad reaches the page while this Mac is awake and Bridge's server runs.
