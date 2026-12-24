import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, shell, Tray } from "electron";
import { fixPath, isMac, isWin } from "./env.mjs";
import * as store from "./store.mjs";
import * as gcloud from "./gcloud.mjs";
import * as tunnels from "./tunnels.mjs";
import * as flows from "./flows.mjs";
import { bridgeEvents, bridgeStatus, initBridges, startBridge, stopAllBridges, stopBridge } from "./bridge.mjs";
import { cancelJob, getJob, jobEvents, listJobs, runJob } from "./jobs.mjs";
import { registerPortalApi } from "./portal-api.mjs";
import { boxOfPortal, boxSession, closePortal, portalContents, hidePortal, initViews, reloadPortal, resizePortal, showGuide, showPortal, shownPortal } from "./views.mjs";
import { startNotifier } from "./notify.mjs";
import { aboutText, menuTemplate, removeDialog, trayTemplate, trayTooltip, windowTitle } from "./menu.mjs";

/**
 * The agentbox desktop app (docs/DESKTOP.md). The window IS the portal: a locked-down view (views.mjs)
 * fills it edge to edge, over the app's own status page (loading, tunnel, "couldn't open"), which is
 * only seen while the portal isn't showing. Everything the app adds lives in the native menus, the
 * tray and one small Setup window (add, create, connect, update, sign in). The privileged parts
 * (tunnels, the device bridge, gcloud) run here, in the main process, and only on the owner's clicks
 * in the app's own pages.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const STATUS_PAGE = path.join(here, "..", "renderer", "index.html");
const SETUP_PAGE = path.join(here, "..", "renderer", "setup.html");
const ICON = path.join(here, "..", "..", "build", "icon.png");
const TRAY_ICON = path.join(here, "..", "..", "build", isMac ? "trayTemplate.png" : "tray.png");
const PRELOAD = path.join(here, "..", "preload", "preload.cjs");

// Trying the app without touching your real settings: AGENTBOX_DESKTOP_DATA=<dir> (and AGENTBOX_CLIENT_DIR for profiles).
if (process.env.AGENTBOX_DESKTOP_DATA) app.setPath("userData", process.env.AGENTBOX_DESKTOP_DATA);
if (!app.requestSingleInstanceLock()) app.quit();
fixPath();

let win = null;       // the main window: the portal
let setupWin = null;  // the Setup window
let tray = null;
let quitting = false;
let attention = { total: 0, byBox: {} };
let current = null;   // the agentbox open in the main window
const portalErr = {}; // box → why its portal didn't open
let status = { kind: "none" }; // what the window's own page shows while the portal isn't

const sendTo = (w, channel, payload) => { if (w && !w.isDestroyed()) w.webContents.send(channel, payload); };
const send = (channel, payload) => { sendTo(win, channel, payload); sendTo(setupWin, channel, payload); };
const live = (w) => (w && !w.isDestroyed() ? w : null);

// --- the main window ----------------------------------------------------------------------------------

const contentBounds = () => { const [width, height] = win.getContentSize(); return { x: 0, y: 0, width, height }; };

function createWindow({ hidden = false } = {}) {
  win = new BrowserWindow({
    width: 1440, height: 920, minWidth: 900, minHeight: 600, title: windowTitle(current), show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#0E0F12" : "#F7F7F8", icon: fs.existsSync(ICON) ? ICON : undefined,
    autoHideMenuBar: !isMac, // Windows/Linux: Alt shows the menu bar, so the window looks like the portal
    webPreferences: { preload: PRELOAD, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  initViews(win, {
    onLoaded: (name) => { delete portalErr[name]; if (name === current) setStatus({ kind: "none" }); refreshMenus(); },
    onError: (name, error) => { portalErr[name] = error; if (name === current) setStatus({ kind: "error", error }); refreshMenus(); },
  });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) void shell.openExternal(url); return { action: "deny" }; });
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.on("page-title-updated", (e) => e.preventDefault()); // the title is "<box> — agentbox"
  win.on("resize", () => { if (win && !win.isDestroyed()) resizePortal(contentBounds()); });
  if (!hidden) win.once("ready-to-show", () => win.show());
  // Development: AGENTBOX_DESKTOP_SNAPSHOT=<file.png> saves what the window shows after a few seconds, then quits.
  if (process.env.AGENTBOX_DESKTOP_SNAPSHOT) {
    win.webContents.once("did-finish-load", () => setTimeout(async () => {
      fs.writeFileSync(process.env.AGENTBOX_DESKTOP_SNAPSHOT, (await win.webContents.capturePage()).toPNG());
      const portal = shownPortal();
      if (portal) fs.writeFileSync(process.env.AGENTBOX_DESKTOP_SNAPSHOT.replace(/\.png$/, "-portal.png"), (await portal.capturePage()).toPNG());
      quitting = true;
      app.quit();
    }, Number(process.env.AGENTBOX_DESKTOP_SNAPSHOT_MS ?? 3500)));
  }
  void win.loadFile(STATUS_PAGE);
  // Closing the window keeps the app (bridges, tunnels, notifications) running in the tray.
  win.on("close", (e) => {
    if (quitting || !tray) return;
    e.preventDefault();
    win.hide();
    if (isMac && !live(setupWin)?.isVisible()) app.dock?.hide();
  });
  win.on("closed", () => { win = null; });
}

/** The window, on the box you were on (or the Setup window if there's none yet). */
function showWindow() {
  if (!store.listBoxes().length) return openSetup({ view: "welcome" });
  if (!live(win)) { createWindow(); void openBox(current && store.getBox(current) ? current : startBox()); return; }
  if (isMac) void app.dock?.show();
  win.show();
  win.focus();
}

const startBox = () => { const last = store.settings().lastBox; return store.getBox(last) ? last : store.listBoxes()[0]?.name; };

function setStatus(next) {
  status = next;
  sendTo(win, "status", status);
}

/** Open an agentbox's portal in the main window (a "#/route" opens that page). */
async function openBox(name, route) {
  const box = store.getBox(name);
  if (!box) return;
  if (!live(win)) createWindow();
  if (isMac) void app.dock?.show();
  win.show();
  current = name;
  win.setTitle(windowTitle(name));
  store.updateSettings({ lastBox: name });
  delete portalErr[name];
  const spec = tunnels.tunnelFor(box);
  setStatus(spec ? { kind: "tunnel", name, instance: box.cloud?.instance ?? name } : { kind: "loading", name });
  refreshMenus();
  try {
    if (spec) { hidePortal(); await tunnels.ensure(box); }
    if (current !== name) return;
    setStatus({ kind: "loading", name });
    showPortal(box, contentBounds(), route);
  } catch (e) {
    portalErr[name] = String(e?.message ?? e);
    if (current === name) setStatus({ kind: "error", name, error: portalErr[name], cloud: !!box.cloud });
    refreshMenus();
  }
}

/** The status page's state, with what its buttons need. */
const statusView = () => {
  const box = current ? store.getBox(current) : null;
  return { ...status, name: current, cloud: !!box?.cloud, error: status.kind === "error" ? (status.error ?? portalErr[current]) : null };
};

function retryPortal() {
  if (!current) return;
  closePortal(current);
  void openBox(current);
}

// --- the Setup window: first run, Add, and job progress ----------------------------------------------------

/** { view: "welcome" | "add" } or { job: id }. */
function openSetup({ view, job }) {
  const first = !store.listBoxes().length;
  const init = job ? { job } : { view: view ?? (first ? "welcome" : "add") };
  if (isMac) void app.dock?.show();
  if (live(setupWin)) {
    sendTo(setupWin, "setup:go", init);
    if (setupWin.isMinimized()) setupWin.restore();
    setupWin.show();
    setupWin.focus();
    return;
  }
  setupWin = new BrowserWindow({
    width: 640, height: 600, minWidth: 520, minHeight: 480, title: "agentbox", show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#0E0F12" : "#F7F7F8", icon: fs.existsSync(ICON) ? ICON : undefined,
    autoHideMenuBar: !isMac,
    webPreferences: { preload: PRELOAD, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  setupWin.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) void shell.openExternal(url); return { action: "deny" }; });
  setupWin.webContents.on("will-navigate", (e) => e.preventDefault());
  setupWin.once("ready-to-show", () => setupWin.show());
  setupWin.on("closed", () => { setupWin = null; });
  void setupWin.loadFile(SETUP_PAGE, { query: init.job ? { job: init.job } : { view: init.view } });
  if (process.env.AGENTBOX_DESKTOP_SETUP_SNAPSHOT) {
    setupWin.webContents.once("did-finish-load", () => setTimeout(async () => {
      fs.writeFileSync(process.env.AGENTBOX_DESKTOP_SETUP_SNAPSHOT, (await setupWin.webContents.capturePage()).toPNG());
      quitting = true;
      app.quit();
    }, 1500));
  }
}

// --- boxes ---------------------------------------------------------------------------------------------

/** Requests to a box's portal from here: its tunnel up, its own cookies. */
function fetcherFor(box) {
  return async (url, opts) => {
    await tunnels.ensure(box);
    return boxSession(box).fetch(url, opts);
  };
}

function mustBox(name) {
  const b = store.getBox(name);
  if (!b) throw new Error(`No agentbox called ${name}`);
  return b;
}

function removeBox(name) {
  stopBridge(name);
  tunnels.close(name);
  closePortal(name);
  store.removeBox(name);
  delete portalErr[name];
  const s = store.settings();
  delete s.bridges[name];
  store.updateSettings({ bridges: s.bridges });
  if (current === name) {
    current = null;
    const next = store.listBoxes()[0]?.name;
    if (next) void openBox(next);
    else { win?.hide(); openSetup({ view: "welcome" }); setStatus({ kind: "none" }); }
  }
  refreshMenus();
}

async function confirmRemove(name) {
  const r = await dialog.showMessageBox(live(win) ?? undefined, removeDialog(name));
  if (r.response === 0) removeBox(name);
}

// --- IPC: only from the app's own pages ------------------------------------------------------------------

function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    const ours = [live(win), live(setupWin)].some((w) => w && event.sender === w.webContents);
    if (!ours || !event.senderFrame?.url.startsWith("file://")) throw new Error("Not allowed");
    return fn(...args);
  });
}

// The window's status page (loading, tunnel, "couldn't open"):
handle("status:get", () => statusView());
handle("status:retry", () => retryPortal());
handle("status:external", () => act.openExternal(current));
handle("status:reconnect", () => act.reconnect(current));

// The Setup window:
handle("boxes:save", (name, fields, makeDefault) => {
  const prev = store.getBox(name);
  const box = store.saveBox(name, fields, { makeDefault });
  if (prev && prev.url !== box.url) closePortal(name);
  refreshMenus();
  return box;
});
/** Does a portal answer at this address (and from this computer)? */
handle("boxes:test", async (url) => {
  const clean = store.cleanUrl(url);
  try {
    const r = await fetch(`${clean}/api/config/public`, { signal: AbortSignal.timeout(10_000) });
    if (r.ok) { const c = await r.json().catch(() => ({})); return { ok: true, access: c.access ?? null, host: c.host ?? null }; }
    return { ok: false, error: r.status === 401 || r.status === 403 ? "The portal answered but didn't let this computer in. In Tailscale mode this computer must be on your tailnet." : `The portal said ${r.status}` };
  } catch (e) {
    return { ok: false, error: `Nothing answered at ${clean} (${e.cause?.code ?? e.message})` };
  }
});
/** Done in the Setup window: open the agentbox in the main window and close this one. */
handle("setup:open", (name) => { mustBox(name); void openBox(name); live(setupWin)?.close(); return true; });

// The portal's own switch (Settings → Devices on this computer): same effect as bridge:set, for its own agentbox only.
registerPortalApi({
  owner: boxOfPortal,
  viewOf: portalContents,
  bridgeEvents,
  getStatus: (name) => bridgeStatus(name),
  // First time on for this agentbox: ask, natively (the page can't fake or skip it); Allow is remembered per agentbox + address.
  consent: async (box) => {
    const origin = new URL(box.url).origin;
    if (store.settings().deviceConsent?.[box.name] === origin) return true;
    const { response } = await dialog.showMessageBox(win && !win.isDestroyed() ? win : undefined, {
      type: "question", buttons: ["Allow", "Cancel"], defaultId: 1, cancelId: 1, noLink: true,
      message: `Let agents on “${box.name}” use this computer's USB devices?`,
      detail: "They can read and write to boards and serial devices plugged into this computer while sharing is on. You can switch it off in Settings at any time.",
    });
    if (response !== 0) return false;
    store.updateSettings({ deviceConsent: { ...store.settings().deviceConsent, [box.name]: origin } });
    return true;
  },
  setDevices: async (box, on) => {
    store.updateSettings({ bridges: { ...store.settings().bridges, [box.name]: on } });
    return on ? startBridge(box, fetcherFor(box)) : stopBridge(box.name);
  },
});

handle("cloud:status", () => gcloud.status());
handle("cloud:login", () => startLogin());
handle("cloud:projects", (configuration) => gcloud.projects(configuration));
handle("cloud:instances", (cloud) => gcloud.instances(cloud));
handle("cloud:defaults", () => ({ zones: gcloud.ZONES, vm: gcloud.DEFAULT_VM }));

const startLogin = () => runJob("login", "Sign in to Google Cloud", {}, async (job) => {
  job.step("Sign in in your browser (gcloud opened it)");
  const r = await gcloud.login(job.log);
  if (r.code !== 0) throw new Error(r.err.trim().split("\n").pop() || "Sign-in didn't finish");
  return gcloud.status();
});
const openGuide = (job, name, cloud) => flows.guide(job, name, cloud, (url, n) => showGuide(url, n));
const startGuide = (name, cloud) => runJob("guide", `Set up ${name}`, { box: name, cloud }, (job) => openGuide(job, name, cloud ?? mustBox(name).cloud));
const startConnect = (name, cloud) => runJob("connect", `Connect ${name}`, { box: name, cloud }, (job) => flows.connect(job, name, gcloud.checkCloud(cloud ?? mustBox(name).cloud)));
const startUpdate = (name) => runJob("update", `Update ${name}`, { box: name }, (job) => flows.update(job, name));
handle("flow:create", (opts) => runJob("create", `Create ${opts?.name ?? "agentbox"}`, { box: opts?.name, cloud: opts?.cloud, vm: opts?.vm }, (job) => flows.createAgentbox(job, opts, openGuide)));
handle("flow:guide", startGuide);
handle("flow:connect", startConnect);
handle("flow:update", startUpdate);

handle("jobs:get", (id) => getJob(id));
handle("jobs:cancel", (id) => cancelJob(id));

handle("settings:get", () => store.settings());
handle("settings:set", (patch) => { // the Setup window's: only the repository (the menus own the checkboxes)
  if (typeof patch?.repoUrl !== "string" || !/^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._\/-]+$/.test(patch.repoUrl)) throw new Error("The repository is an https:// git URL");
  return store.updateSettings({ repoUrl: patch.repoUrl });
});

// --- launch at login: macOS / Windows through Electron, Linux through an autostart entry ------------------

function setLaunchAtLogin(on) {
  if (process.platform === "linux") {
    const dir = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "autostart");
    const file = path.join(dir, "agentbox.desktop");
    if (on) {
      fs.mkdirSync(dir, { recursive: true });
      const exec = process.env.APPIMAGE || process.execPath;
      fs.writeFileSync(file, `[Desktop Entry]\nType=Application\nName=agentbox\nExec="${exec}" --hidden\nX-GNOME-Autostart-enabled=true\n`);
    } else fs.rmSync(file, { force: true });
    return;
  }
  app.setLoginItemSettings({ openAtLogin: on, args: ["--hidden"], openAsHidden: true });
}

// --- menus and tray -------------------------------------------------------------------------------------

function setting(key, on) {
  store.updateSettings({ [key]: !!on });
  if (key === "launchAtLogin") setLaunchAtLogin(!!on);
  refreshMenus();
}

function stopSharing() {
  const bridges = { ...store.settings().bridges };
  for (const b of store.listBoxes()) { stopBridge(b.name); bridges[b.name] = false; }
  store.updateSettings({ bridges });
  refreshMenus();
}

async function about() {
  const t = aboutText(app.getVersion(), process.platform, store.CONFIG_DIR);
  if (isMac) { app.setAboutPanelOptions({ applicationName: "agentbox", applicationVersion: app.getVersion(), version: "", credits: `${t.line}\n${t.detail}` }); app.showAboutPanel(); return; }
  await dialog.showMessageBox(live(win) ?? undefined, { type: "info", title: "About agentbox", message: t.line, detail: t.detail, buttons: ["OK"] });
}

const act = {
  openBox: (name) => { void openBox(name); },
  add: () => openSetup({ view: store.listBoxes().length ? "add" : "welcome" }),
  open: showWindow,
  quit: () => { quitting = true; app.quit(); },
  about: () => { void about(); },
  setting,
  stopSharing,
  openExternal: async (name) => { const b = mustBox(name); await tunnels.ensure(b); await shell.openExternal(b.url); },
  update: (name) => openSetup({ job: startUpdate(name) }),
  reconnect: (name) => openSetup({ job: startConnect(name, mustBox(name).cloud) }),
  guide: (name) => openSetup({ job: startGuide(name, mustBox(name).cloud) }),
  remove: (name) => { void confirmRemove(name); },
  openJob: (id) => openSetup({ job: id }),
  openAttention: () => { const name = Object.keys(attention.byBox).find((n) => attention.byBox[n] > 0 && store.getBox(n)); if (name) void openBox(name, "#/"); else showWindow(); },
  reload: () => { const p = shownPortal(); if (p) p.reload(); else retryPortal(); },
  nav: (dir) => { const h = shownPortal()?.navigationHistory; if (!h) return; if (dir === "back" && h.canGoBack()) h.goBack(); if (dir === "forward" && h.canGoForward()) h.goForward(); },
  zoom: (d) => { const p = shownPortal(); if (p) p.setZoomLevel(d === 0 ? 0 : p.getZoomLevel() + d * 0.5); },
  devtools: () => shownPortal()?.openDevTools({ mode: "detach" }),
};

/** What the menus show now, as plain data (menu.mjs builds the items). */
function menuModel() {
  const s = store.settings();
  const boxes = store.listBoxes().map((b) => {
    const t = tunnels.tunnelFor(b) ? tunnels.statusOf(b.name) : null;
    return { name: b.name, cloud: !!b.cloud, problem: t && ["error", "reconnecting"].includes(t.state) ? "tunnel" : portalErr[b.name] ? "connect" : null };
  });
  const sharing = { count: 0, boxes: {} };
  for (const b of boxes) {
    const st = bridgeStatus(b.name);
    if (["connected", "starting", "reconnecting", "waiting"].includes(st.state)) sharing.count++;
    if (st.state === "connected" && st.devices?.length) sharing.boxes[b.name] = st.devices.length;
  }
  return {
    platform: process.platform, version: app.getVersion(), packaged: app.isPackaged, boxes, current, settings: { launchAtLogin: s.launchAtLogin, notify: s.notify },
    running: listJobs().filter((j) => j.state === "running").map((j) => ({ id: j.id, label: j.heading })),
    attention, sharing,
  };
}

function buildTray() {
  let img = fs.existsSync(TRAY_ICON) ? nativeImage.createFromPath(TRAY_ICON) : nativeImage.createEmpty();
  if (isMac) img.setTemplateImage(true);
  tray = new Tray(img);
  tray.on("click", () => { if (!isMac) showWindow(); });
  refreshMenus();
}

function refreshMenus() {
  const m = menuModel();
  Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate(m, act)));
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate(trayTemplate(m, act)));
  tray.setToolTip(trayTooltip(attention.total));
  tray.setTitle?.(attention.total ? String(attention.total) : "");
}

// --- events ---------------------------------------------------------------------------------------------------

const notified = new Set();
jobEvents.on("job", (j) => {
  send("job", j);
  refreshMenus();
  if (j.kind === "update" && j.state !== "running" && !notified.has(j.id) && Notification.isSupported()) {
    notified.add(j.id);
    const n = new Notification({ title: j.state === "done" ? `${j.meta.box} updated` : `${j.meta.box}: update failed`, body: j.state === "done" ? "" : String(j.error ?? "").slice(0, 200) });
    n.on("click", () => openSetup({ job: j.id }));
    n.show();
  }
});
jobEvents.on("line", (l) => send("job:line", l));
bridgeEvents.on("bridge", refreshMenus);
tunnels.tunnelEvents.on("tunnel", () => refreshMenus());

// --- lifecycle -------------------------------------------------------------------------------------------------

app.on("second-instance", () => showWindow());
app.on("activate", () => showWindow());
app.on("before-quit", () => { quitting = true; });
app.on("will-quit", () => { stopAllBridges(); tunnels.closeAll(); });
app.on("window-all-closed", () => { if (!tray) app.quit(); });

app.whenReady().then(() => {
  store.initSettings(app.getPath("userData"));
  initBridges(app.getPath("userData"));
  buildTray();
  const hidden = process.argv.includes("--hidden") || app.getLoginItemSettings().wasOpenedAsHidden;
  if (!store.listBoxes().length) openSetup({ view: "welcome" }); // first run: only the Setup window
  else {
    createWindow({ hidden });
    if (hidden && isMac) app.dock?.hide();
    void openBox(startBox());
  }
  // Bridges that were on stay on across restarts.
  for (const [name, on] of Object.entries(store.settings().bridges ?? {})) {
    const box = store.getBox(name);
    if (on && box) void startBridge(box, fetcherFor(box));
  }
  startNotifier({
    boxes: () => store.listBoxes(),
    fetcherFor,
    enabled: () => store.settings().notify,
    onOpen: (name, route) => { void openBox(name, route); },
    onCount: (n, byBox) => { attention = { total: n, byBox: byBox ?? {} }; refreshMenus(); if (isMac) app.dock?.setBadge(n ? String(n) : ""); },
  });
});
