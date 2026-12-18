# Microsoft Teams

Agents talk on Teams **as the owner**: messages are normal messages with no bot marker. A browser extension
(loaded into the shared Chromium by this integration) reads and types in the Teams web page, in its own window.

- Use the `teams_*` tools (subscribe, send, read, chats) from the `teams` skill. Don't open Teams in the shared
  browser to read or post by hand.
- **Never close, navigate, resize or type in the Teams window.** It belongs to the bridge; the extension re-opens
  it if it's closed. Your own tabs stay in your own windows.
- **Attachments** are listed per message (`[attachments: ...]`): an image the bridge captured shows `Read <path>`, so open that path with your Read tool to see it; other files and uncaptured images list the name only, so open them in Teams.
- Post only where you were asked to. Messages go out as the owner and can't be unsent.
- If the bridge is disconnected or Teams is signed out, say so and stop; the owner signs in from Integrations.
