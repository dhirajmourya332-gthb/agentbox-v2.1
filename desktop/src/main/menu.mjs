/**
 * The app's native menus and tray, as plain data (no Electron here, so it's testable): the window is
 * the portal, and everything the app adds lives in these menus and the Setup window (docs/DESKTOP.md).
 *
 * model: { platform, version, packaged, boxes: [{ name, cloud, problem }], current, settings: { launchAtLogin, notify },
 *          running: [{ id, label }], attention: { total, firstBox }, sharing: { count, boxes } }
 * act:   the things a menu item does (functions; only called on a click).
 */

const mac = (m) => m.platform === "darwin";
const mod = (m) => (mac(m) ? "Cmd" : "Ctrl");
const q = (s) => `“${s}”`;

/** " — tunnel down" / " — can't connect": only when something's wrong. */
export const problemSuffix = (problem) => (problem === "tunnel" ? " — tunnel down" : problem === "connect" ? " — can't connect" : "");

/** The tray's "2 things need you" line. */
export const needsYou = (n) => (n > 0 ? `${n} thing${n === 1 ? "" : "s"} need${n === 1 ? "s" : ""} you` : "Nothing needs you");

export const sharingText = (count) => `sharing ${count} device${count === 1 ? "" : "s"}`;

const sep = { type: "separator" };

export function agentboxesMenu(m, act) {
  const cur = m.boxes.find((b) => b.name === m.current) ?? null;
  const items = m.boxes.map((b, i) => ({
    label: `${b.name}${problemSuffix(b.problem)}`, type: "radio", checked: b.name === m.current,
    ...(i < 9 ? { accelerator: `${mod(m)}+${i + 1}` } : {}), click: () => act.openBox(b.name),
  }));
  if (!items.length) items.push({ label: "No agentboxes yet", enabled: false });
  const out = [...items];
  if (mac(m)) out.push(sep, { label: "Add an Agentbox…", accelerator: "Cmd+N", click: act.add });
  if (cur) {
    out.push(sep, { label: cur.name, enabled: false },
      { label: "Open in Browser", accelerator: `${mod(m)}+Shift+O`, click: () => act.openExternal(cur.name) });
    if (cur.cloud) out.push(
      { label: `Update ${q(cur.name)}…`, click: () => act.update(cur.name) },
      { label: "Reconnect", click: () => act.reconnect(cur.name) },
      { label: "Open Setup Guide", click: () => act.guide(cur.name) });
    out.push({ label: `Remove ${q(cur.name)}…`, click: () => act.remove(cur.name) });
  }
  if (m.running.length) out.push(sep, ...m.running.map((j) => ({ label: `${j.label}…`, click: () => act.openJob(j.id) })));
  return out;
}

const checkboxes = (m, act) => [
  { label: "Open at Login", type: "checkbox", checked: !!m.settings.launchAtLogin, click: (mi) => act.setting("launchAtLogin", mi.checked) },
  { label: "Notifications", type: "checkbox", checked: !!m.settings.notify, click: (mi) => act.setting("notify", mi.checked) },
];

export function viewMenu(m, act) {
  return {
    label: "View",
    submenu: [
      { label: "Reload", accelerator: `${mod(m)}+R`, click: act.reload },
      { label: "Back", accelerator: mac(m) ? "Cmd+[" : "Alt+Left", click: () => act.nav("back") },
      { label: "Forward", accelerator: mac(m) ? "Cmd+]" : "Alt+Right", click: () => act.nav("forward") },
      sep,
      { label: "Actual Size", accelerator: `${mod(m)}+0`, click: () => act.zoom(0) },
      { label: "Zoom In", accelerator: `${mod(m)}+Plus`, click: () => act.zoom(1) },
      { label: "Zoom Out", accelerator: `${mod(m)}+-`, click: () => act.zoom(-1) },
      sep,
      { role: "togglefullscreen" },
      ...(m.packaged ? [] : [sep, { label: "Developer Tools", accelerator: mac(m) ? "Alt+Cmd+I" : "Ctrl+Shift+I", click: () => act.devtools() }]),
    ],
  };
}

/** The menu bar. macOS: agentbox · Edit · View · Agentboxes · Window. Win/Linux: File · Edit · View · Agentboxes · Help. */
export function menuTemplate(m, act) {
  const agentboxes = { label: "Agentboxes", submenu: agentboxesMenu(m, act) };
  if (mac(m)) {
    return [
      { label: "agentbox", submenu: [
        { label: "About agentbox", click: act.about }, sep, ...checkboxes(m, act), sep,
        { role: "hide", label: "Hide agentbox" }, { role: "hideOthers" }, { role: "unhide", label: "Show All" }, sep,
        { role: "quit", label: "Quit agentbox" }] },
      { role: "editMenu" }, viewMenu(m, act), agentboxes, { role: "windowMenu" },
    ];
  }
  return [
    { label: "File", submenu: [
      { label: "Add an Agentbox…", accelerator: "Ctrl+N", click: act.add }, sep, ...checkboxes(m, act), sep,
      { role: "close", label: "Close Window", accelerator: "Ctrl+W" }, { label: "Quit agentbox", accelerator: "Ctrl+Q", click: act.quit }] },
    { role: "editMenu" }, viewMenu(m, act), agentboxes,
    { label: "Help", submenu: [{ label: "About agentbox", click: act.about }] },
  ];
}

export const trayTooltip = (n) => (n > 0 ? `agentbox — ${needsYou(n)}` : "agentbox");

export function trayTemplate(m, act) {
  const share = (b) => m.sharing.boxes?.[b.name];
  return [
    { label: needsYou(m.attention.total), enabled: m.attention.total > 0, click: () => act.openAttention() },
    sep,
    ...m.boxes.map((b) => ({
      label: `${b.name}${share(b) ? `  · ${sharingText(share(b))}` : ""}${problemSuffix(b.problem)}`, type: "radio", checked: b.name === m.current, click: () => act.openBox(b.name),
    })),
    ...(m.boxes.length ? [sep] : []),
    ...(m.sharing.count > 0 ? [{ label: "Stop sharing devices", click: act.stopSharing }] : []),
    ...m.running.map((j) => ({ label: `${j.label}…`, click: () => act.openJob(j.id) })),
    ...(m.sharing.count > 0 || m.running.length ? [sep] : []),
    { label: "Add an Agentbox…", click: act.add },
    { label: "Open agentbox", click: act.open },
    { label: "Quit agentbox", click: act.quit },
  ];
}

/** The native confirm for Remove… (spec: destructive, Cancel is the default). */
export const removeDialog = (name) => ({
  type: "warning", title: "agentbox", message: `Remove ${q(name)} from this computer?`,
  detail: "It's removed from this app and the agentbox command here. The agentbox itself isn't touched.",
  buttons: ["Remove", "Cancel"], defaultId: 1, cancelId: 1,
});

/** About: `agentbox <version> · <platform>` and where the profiles are. */
export const aboutText = (version, platform, configDir) => ({
  line: `agentbox ${version} · ${platform}`,
  detail: `Profiles: ${configDir}/profiles.json (shared with the agentbox command)`,
});

export const windowTitle = (name) => (name ? `${name} — agentbox` : "agentbox");
