// The native menus and tray as data (no Electron needed), and the job wording the Setup window and menus share.   npm test
import { test } from "node:test";
import assert from "node:assert/strict";

const menu = await import("../src/main/menu.mjs");
const jobs = await import("../src/main/jobs.mjs");

const noop = () => {};
const act = new Proxy({}, { get: () => noop });
const base = {
  platform: "darwin", version: "0.1.0", packaged: true, current: "prod",
  boxes: [{ name: "prod", cloud: true, problem: null }, { name: "lab", cloud: false, problem: "tunnel" }, { name: "staging", cloud: false, problem: "connect" }],
  settings: { launchAtLogin: true, notify: false }, running: [], attention: { total: 0, byBox: {} }, sharing: { count: 0, boxes: {} },
};
const labels = (items) => items.map((i) => (i.type === "separator" ? "---" : i.label ?? i.role));
const top = (t, label) => t.find((x) => x.label === label);

test("macOS menu bar: agentbox · Edit · View · Agentboxes · Window", () => {
  const t = menu.menuTemplate(base, act);
  assert.deepEqual(t.map((x) => x.label ?? x.role), ["agentbox", "editMenu", "View", "Agentboxes", "windowMenu"]);
  const app = top(t, "agentbox").submenu;
  assert.deepEqual(labels(app).slice(0, 5), ["About agentbox", "---", "Open at Login", "Notifications", "---"]);
  assert.deepEqual(app.filter((i) => i.type === "checkbox").map((i) => i.checked), [true, false]);
});

test("Agentboxes: ⌘1–9, radio on the open one, suffix only when something's wrong, Add on macOS", () => {
  const items = top(menu.menuTemplate(base, act), "Agentboxes").submenu;
  assert.deepEqual(items.slice(0, 3).map((i) => [i.label, i.accelerator, i.checked]), [
    ["prod", "Cmd+1", true], ["lab — tunnel down", "Cmd+2", false], ["staging — can't connect", "Cmd+3", false]]);
  assert.ok(items.some((i) => i.label === "Add an Agentbox…" && i.accelerator === "Cmd+N"));
  const rest = labels(items);
  assert.ok(rest.includes("Open in Browser") && rest.includes("Update “prod”…") && rest.includes("Reconnect") && rest.includes("Open Setup Guide") && rest.includes("Remove “prod”…"));
  assert.equal(items.find((i) => i.label === "prod" && i.enabled === false)?.enabled, false); // the open box's disabled header
});

test("Agentboxes: Update / Reconnect / Setup Guide only for Google Cloud boxes; none past ⌘9", () => {
  const items = top(menu.menuTemplate({ ...base, current: "lab" }, act), "Agentboxes").submenu;
  assert.deepEqual(labels(items).filter((l) => /Update|Reconnect|Setup Guide/.test(l)), []);
  assert.ok(labels(items).includes("Remove “lab”…"));
  const many = Array.from({ length: 11 }, (_, i) => ({ name: `b${i}`, cloud: false, problem: null }));
  const m = menu.agentboxesMenu({ ...base, boxes: many, current: "b0" }, act);
  assert.equal(m[8].accelerator, "Cmd+9");
  assert.equal(m[9].accelerator, undefined);
});

test("a running job shows in the Agentboxes menu and opens its window", () => {
  const opened = [];
  const items = menu.agentboxesMenu({ ...base, running: [{ id: "j1", label: "Updating “lab”" }] }, { ...act, openJob: (id) => opened.push(id) });
  const it = items.find((i) => i.label === "Updating “lab”…");
  it.click();
  assert.deepEqual(opened, ["j1"]);
});

test("Windows/Linux menu bar: File · Edit · View · Agentboxes · Help, Ctrl accelerators", () => {
  const t = menu.menuTemplate({ ...base, platform: "linux" }, act);
  assert.deepEqual(t.map((x) => x.label ?? x.role), ["File", "editMenu", "View", "Agentboxes", "Help"]);
  const file = top(t, "File").submenu;
  assert.deepEqual(labels(file), ["Add an Agentbox…", "---", "Open at Login", "Notifications", "---", "Close Window", "Quit agentbox"]);
  const ag = top(t, "Agentboxes").submenu;
  assert.equal(ag[0].accelerator, "Ctrl+1");
  assert.ok(!labels(ag).includes("Add an Agentbox…")); // it's in File
  assert.equal(ag.find((i) => i.label === "Open in Browser").accelerator, "Ctrl+Shift+O");
  assert.deepEqual(labels(top(t, "Help").submenu), ["About agentbox"]);
});

test("View: Reload, Back, Forward, zoom; Developer Tools only when unpackaged", () => {
  const v = menu.viewMenu(base, act).submenu;
  assert.deepEqual(labels(v).filter((l) => l !== "---"), ["Reload", "Back", "Forward", "Actual Size", "Zoom In", "Zoom Out", "togglefullscreen"]);
  assert.equal(v[0].accelerator, "Cmd+R");
  assert.ok(labels(menu.viewMenu({ ...base, packaged: false }, act).submenu).includes("Developer Tools"));
});

test("tray: needs-you count, boxes, Stop sharing only while sharing, running job, Add, Open, Quit", () => {
  const idle = menu.trayTemplate(base, act);
  assert.deepEqual([idle[0].label, idle[0].enabled], ["Nothing needs you", false]);
  assert.ok(!labels(idle).includes("Stop sharing devices"));
  assert.deepEqual(labels(idle).slice(-3), ["Add an Agentbox…", "Open agentbox", "Quit agentbox"]);
  assert.ok(!idle.some((i) => /Device bridge/.test(i.label ?? ""))); // the per-box switch moved to the portal's Settings

  const busy = menu.trayTemplate({ ...base, attention: { total: 2, byBox: { lab: 2 } }, sharing: { count: 1, boxes: { prod: 2 } }, running: [{ id: "j", label: "Updating “lab”" }] }, act);
  assert.deepEqual([busy[0].label, busy[0].enabled], ["2 things need you", true]);
  assert.equal(busy[2].label, "prod  · sharing 2 devices");
  assert.equal(busy[3].label, "lab — tunnel down");
  const l = labels(busy);
  assert.ok(l.indexOf("Stop sharing devices") > 0 && l.indexOf("Updating “lab”…") > l.indexOf("Stop sharing devices"));
  assert.equal(menu.needsYou(1), "1 thing needs you");
  assert.equal(menu.sharingText(1), "sharing 1 device");
  assert.equal(menu.trayTooltip(2), "agentbox — 2 things need you");
  assert.equal(menu.trayTooltip(0), "agentbox");
});

test("Remove… confirm, About text and window title use the spec's wording", () => {
  const d = menu.removeDialog("prod");
  assert.equal(d.message, "Remove “prod” from this computer?");
  assert.equal(d.detail, "It's removed from this app and the agentbox command here. The agentbox itself isn't touched.");
  assert.deepEqual([d.buttons, d.defaultId, d.cancelId], [["Remove", "Cancel"], 1, 1]);
  assert.deepEqual(menu.aboutText("0.1.0", "darwin", "/h/.config/agentbox"), { line: "agentbox 0.1.0 · darwin", detail: "Profiles: /h/.config/agentbox/profiles.json (shared with the agentbox command)" });
  assert.equal(menu.windowTitle("prod"), "prod — agentbox");
  assert.equal(menu.windowTitle(null), "agentbox");
});

test("job headings and when a failure needs a Google Cloud sign-in", () => {
  assert.equal(jobs.jobHeading("create", { box: "lab" }), "Creating “lab”");
  assert.equal(jobs.jobHeading("connect", { box: "lab" }), "Connecting “lab”");
  assert.equal(jobs.jobHeading("update", { box: "lab" }), "Updating “lab”");
  assert.equal(jobs.jobHeading("login", {}), "Signing in to Google Cloud");
  assert.equal(jobs.needsSignIn("Reauthentication failed. Please run: gcloud auth login"), true);
  assert.equal(jobs.needsSignIn("Sign in to Google Cloud first (Sign in, on the previous screen)"), true);
  assert.equal(jobs.needsSignIn("The update stopped (exit 1)"), false);
});
