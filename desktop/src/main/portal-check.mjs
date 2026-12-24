// The portal API's sender check, apart from Electron so it can be tested.

/** The origin of a URL, or null. */
export const originOf = (u) => { try { return new URL(u).origin; } catch { return null; } };

/**
 * Which agentbox is this call from? `owner(sender)` gives the box whose portal view the sender is (or null);
 * the call is accepted only when the frame that sent it is that view's top frame and sits on the box's origin.
 */
export function boxForEvent(event, owner) {
  const box = owner(event.sender);
  if (!box) return null;
  const frame = event.senderFrame;
  if (!frame || frame.parent) return null; // top frame only: no iframes
  const origin = originOf(box.url);
  if (!origin || originOf(frame.url) !== origin || originOf(event.sender.getURL()) !== origin) return null;
  return box;
}


/** All the portal ever gets of a bridge status: no log lines, no extra fields. */
export function pub(st) {
  const { state = "off", detail = "", devices = [] } = st ?? {};
  return { state, detail, devices: Array.isArray(devices) ? devices : [] };
}
