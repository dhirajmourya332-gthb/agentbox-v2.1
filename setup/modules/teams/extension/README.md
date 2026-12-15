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
The worker keeps **one separate window** on Teams (`teams.cloud.microsoft/v2/`), opened with `focused:false`, and re-opens
it 2 s after it's closed. Nothing in the extension focuses or raises it: clicks and typing are DOM events
(`element.click()`, `document.execCommand("insertText")`), which work in an unfocused window; the three Chromium flags the
launcher adds keep the page rendering while it's hidden. If a send ever fails with "typing into the compose box failed",
the page needs focus: raise the window by hand once (the extension never does), and report it.
Opening an unread chat to read it marks it read in Teams (also for the owner's other devices).

## Not done / not verified live
- A chat that isn't in the left list is not searched for (error "unknown chat"); send by `chat_id`/exact title.
- The @-picker selectors (`mentionPicker`, `mentionOption`) are best guesses until the first live send in a test chat.
- Messages the bridge itself posts are not reported back as events; the owner's own typed messages are.

## Tests
`node setup/modules/teams/test/test_extension.mjs` (real extension in a throwaway headless Chromium, a fixture page with the
Teams DOM landmarks and a stub of the bridge routes) and `python3 setup/modules/teams/test/test_teams_module.py`.
