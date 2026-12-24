# The desktop app

`desktop/`: an Electron app for macOS, Windows and Linux. It does what needed a terminal on your
computer before, and keeps your agentboxes in one window. **The window is the portal**, edge to edge
under a standard title bar (`<box> — agentbox`); what the app adds lives in the native menus, the tray
and one small Setup window:

- **Your agentboxes**, each one's portal in the window; switch with the **Agentboxes** menu (⌘1–9 /
  Ctrl+1–9) or the tray. The list is the `agentbox` CLI's profiles
  (`~/.config/agentbox/profiles.json`), so the app and the CLI share it. Agentboxes menu: Add (⌘N),
  Open in Browser, and for Google Cloud boxes Update, Reconnect, Open Setup Guide; Remove… confirms
  in a native dialog.
- **Device bridge on/off** (docs/BENCH.md) is the portal's Settings page (inside the app only); the
  tray keeps "Stop sharing devices" while any box shares. Bridges that were on come back on when the
  app starts. The bridge runs inside the app in Node (the `serialport` module): **no Python** and no
  installer script.
- **Open at Login** and **Notifications** are checkboxes in the app menu (File on Windows/Linux);
  **About agentbox** shows the version, platform and where the profiles are.
- **Create a new agentbox on Google Cloud** from the Setup window (first run, or Add): the VM (Ubuntu 24.04, shielded, no open
  ports: SSH only from IAP's range), the install, then the **setup guide in a window** (its one-time
  link through an SSH forward over IAP). When the guide finishes, **Connect** reads the address it set
  up (Tailscale or Cloudflare) and adds the agentbox.
- **Connect an existing VM** the same way (it reads the access mode over IAP SSH).
- **Update** an agentbox (`sudo agentbox update` over IAP SSH; refuses while agents work), with
  its output live.
- **Tunnels** for agentboxes in ssh-tunnel mode: the portal through an SSH forward over IAP, opened
  when you open the agentbox and kept up (also usable by the CLI on that port while the app runs).
- **"Needs you" notifications** and a count in the tray / Dock.
- **Runs in the background** in the tray (closing the window keeps bridges and tunnels up); **open
  at login** is a setting.

## Run it

```sh
cd desktop
npm install
npm start            # the app
npm test             # its logic (no Electron needed)
npm run dist:mac     # or dist:win / dist:linux → desktop/dist/
```

Builds are unsigned: macOS asks to confirm the first open (right-click → Open), Windows SmartScreen
asks too. Signing needs an Apple Developer ID / a Windows code-signing certificate
(electron-builder's `CSC_LINK` / `CSC_KEY_PASSWORD`). Each platform is built on that platform;
`desktop/ci/desktop.yml`, copied to `.github/workflows/`, builds all three (run it by hand from the Actions tab).

## What it needs on your computer

| For | Needs |
|---|---|
| Agentboxes in Tailscale mode | this computer on your tailnet (as for the browser) |
| Google Cloud: create, connect, update, tunnels | the Google Cloud CLI (`gcloud`); **Sign in** in the app runs `gcloud auth login` in your browser |
| The device bridge | nothing: it runs inside the app in Node (`serialport`, prebuilt for each platform); no Python |

## How it's built (and kept safe)

```
src/main/main.mjs      window, Setup window, tray, IPC (only from the app's own pages), launch at login
src/main/menu.mjs      the menu bar, tray and dialogs as plain data (tested)
src/main/views.mjs     portals in locked-down views; the setup guide's window
src/main/store.mjs     profiles (shared with the CLI) and the app's settings
src/main/tunnels.mjs   SSH forwards over IAP (and the CLI's Lima forward), kept up
src/main/bridge.mjs    the device bridge, in Node: settings from the portal, the bench protocol over a WebSocket, one folder per agentbox
src/main/ports.mjs     the device side: a USB serial port (`serialport`), `loop://` or a `socket://` simulator, behind one interface
src/main/rfc2217.mjs   the RFC 2217 (Telnet COM-PORT) server side the agent's tools talk to
src/main/portal-api.mjs  the one API a portal gets: devices on/off/status for its own agentbox (every call checked)
src/main/portal-check.mjs  that check (sender is the agentbox's portal view, top frame, own origin), apart from Electron so it's tested
src/main/gcloud.mjs    gcloud: status, sign-in, VMs, IAP SSH, forwards, the create steps
src/main/flows.mjs     create / guide / connect / update, as jobs with steps and a live log
src/main/jobs.mjs      jobs
src/main/notify.mjs    "needs you" notifications
src/main/env.mjs       the computer: PATH (apps opened from the Dock don't get the shell's), finding and running programs on any OS
src/preload/preload.cjs  the app pages' API
src/preload/portal.cjs   the portal's preload: only `window.agentboxDesktop.devices` (status, set, onChange)
src/renderer/          the app's own pages: status.js (loading / tunnel / "couldn't open", under the portal) and
                       setup.js (the Setup window); plain JS, no build step
```

- **A portal gets one narrow power.** It's a web page from the agentbox, shown in a
  `WebContentsView`, sandboxed and context-isolated, with its own cookie jar per agentbox. Its preload
  (`portal.cjs`) exposes only `window.agentboxDesktop.devices` (status, on/off, change events), which
  switches the device bridge for **its own** agentbox; the main process re-checks on every call that the
  sender is that agentbox's portal view, top frame, on the agentbox's own origin, and asks once before
  the first "on" (the app remembers an Allow per agentbox). The portal gets no log lines or paths back. It can't
  navigate away from its own address (other links open in your browser). Only the microphone
  (voice), the clipboard, fullscreen and notifications are allowed, for its own origin.
- **Only the app's own page talks to the main process**, through a fixed list of calls; the main
  process checks the sender is that page. Everything privileged (gcloud, ssh) runs only when
  you click something there, with arguments it checks (VM names, zones, project ids, ports, the
  repository URL). Programs run without a shell on macOS/Linux; Windows `.cmd` files (gcloud)
  go through the shell with quoted arguments.
- **No credentials pass through the app.** gcloud keeps its own login; the bridge's token is written
  to the bridge's settings file (0600) in the app's folder, as the installer writes it to
  `~/.agentbox-bench`.
- **Nothing listens on this computer** but the tunnels' `127.0.0.1` ports; the bridge dials out.

## The portal side

`GET /api/bench/config`: the bridge's settings as JSON (the same as the installer's), for the app.
Older agentboxes without it work too: the app reads the settings from the installer instead. The
app keeps one folder (and token) per agentbox, `bench/<agentbox>` in its data folder: it writes the
settings to `config.json` there on each start and keeps the device allowlist and simulators you edited.
The bench protocol on the server is unchanged; the Node bridge speaks the same one as the installer's
`agentbox-bench.py`.

## Not yet

AWS and Azure VMs (Google Cloud first); signing and auto-update; the app's own bridge settings
(device allowlist) in the UI: edit `config.json` in the app's `bench/<agentbox>` folder for now.
