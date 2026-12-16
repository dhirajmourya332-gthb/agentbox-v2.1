# agentbox Teams bridge (browser extension)

MV3, plain JS, no build step, no third-party code. Loaded into the shared Chromium by `agentbox-chromium`
(`--load-extension`) while the `teams` integration is on. Contract: epic #39 (`/api/teams/bridge/*`, header
`X-Agentbox-Teams-Bridge`).

- `selectors.js`: **every** Teams DOM selector. Fix a broken one here only.
- `content.js` (in the Teams page): MutationObserver (+5 s safety poll) → new messages → worker; opens unread chats
  briefly and returns to the previous one; types/sends (one at a time); self-test. DOM only: no Teams API, no tokens.
- `background.js` (service worker): owns the network and the Teams window; heartbeat every 30 s; long-polls the outbox.
- `config.json` (written by `install.sh`, mode 0600, never in git): agentbox's URL and the secret. The secret only goes in
  the request header; it is never logged or sent in a body.

## The Teams window and focus
The worker keeps **one separate popup window** on Teams (`teams.cloud.microsoft/v2/`), opened with `type:"popup"` and `focused:false` (Chrome opens other tabs, e.g. from `aws sso login`, in normal windows only; a stray tab that still lands in it is moved to a normal window, and an old normal-window Teams tab is moved into the popup), and re-opens
it 2 s after it's closed. Nothing in the extension focuses or raises it: row clicks are DOM events, which work in an unfocused window; typing and Enter go through the `debugger` permission
(`Input.insertText` / `Input.dispatchKeyEvent`, attached only while a send types), because Teams ignores script-made text with "@" and
the send button's synthetic click (verified live). Chrome shows a "started debugging this browser" bar in that window while it does; the three Chromium flags the
launcher adds keep the page rendering while it's hidden. If a send ever fails with "typing into the compose box failed",
the page needs focus: raise the window by hand once (the extension never does), and report it.
Opening an unread chat to read it marks it read in Teams (also for the owner's other devices).

## Not done / not verified live
- A chat that isn't in the left list is not searched for (error "unknown chat"); send by `chat_id`/exact title.
- The @-picker selectors were checked live (Teams v2, 2026-12-15): `ul[role=listbox] > li[role=option]`, aria-label "Name email".
- An unread chat stays "unread" in a window Teams doesn't treat as focused, so the scan revisits a chat only when its list row changed, and yields to a waiting send.
- Messages the bridge itself posts are not reported back as events; the owner's own typed messages are.

## Tests
`node setup/modules/teams/test/test_extension.mjs` (real extension in a throwaway headless Chromium, a fixture page with the
Teams DOM landmarks and a stub of the bridge routes) and `python3 setup/modules/teams/test/test_teams_module.py`.

## Watchdog
Every beat (30 s) and before each send, `tidy()` in background.js keeps the Teams tab healthy, touching only the extension's own window:
`autoDiscardable:false` on the tab; any stray tab in the window is moved out; the tab is re-activated if it isn't the active one; a discarded or frozen tab is reloaded.
If content.js doesn't answer `state` on 3 beats in a row (6 while the tab is still loading), the tab is reloaded in place. The heartbeat carries `visible` and, when something is wrong, `unhealthy` (`hidden`, `not answering`, `reloading`); the portal status shows both.
A send while the page isn't visible fails at once with "not sent: the Teams tab is hidden".
