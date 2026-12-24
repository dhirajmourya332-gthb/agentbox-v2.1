import { ipcMain } from "electron";
import { boxForEvent, originOf, pub } from "./portal-check.mjs";

/**
 * The one thing a portal may ask of the app: switch sharing this computer's USB devices (the device
 * bridge) on/off for ITS OWN agentbox, and hear about changes. Every call is checked: the sender must
 * be that agentbox's portal view, in its top frame, and the page's current address must be that
 * agentbox's own origin. Nothing else is exposed (see src/preload/portal.cjs).
 */

export const CH = { status: "agentbox-desktop:devices:status", set: "agentbox-desktop:devices:set", change: "agentbox-desktop:devices:change" };

/**
 * deps: owner(webContents) → box|null, viewOf(name) → webContents, getStatus(name), setDevices(box, on), bridgeEvents,
 * consent(box) → Promise<boolean> (asked only when switching on; the app remembers an Allow per agentbox).
 */
export function registerPortalApi({ owner, getStatus, setDevices, bridgeEvents, viewOf, consent }) {
  const guard = (fn) => (event, ...args) => {
    const box = boxForEvent(event, owner);
    if (!box) throw new Error("Not allowed");
    return fn(box, ...args);
  };
  const handlers = {
    [CH.status]: guard((box) => pub(getStatus(box.name))),
    [CH.set]: guard(async (box, on) => {
      if (typeof on !== "boolean") throw new Error("Expected true or false");
      if (on && !(await consent(box))) return pub(getStatus(box.name));
      return pub(await setDevices(box, on));
    }),
  };
  for (const [ch, fn] of Object.entries(handlers)) ipcMain.handle(ch, fn);
  // Changes go to that agentbox's portal only, and only while it's on its own origin.
  bridgeEvents.on("bridge", (b) => {
    const wc = viewOf(b.name);
    if (!wc || wc.isDestroyed()) return;
    const box = owner(wc);
    if (!box || originOf(wc.getURL()) !== originOf(box.url)) return;
    wc.send(CH.change, pub(b));
  });
  return handlers;
}
