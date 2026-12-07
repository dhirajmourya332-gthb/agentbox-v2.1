/**
 * Showing a message from a link (a roadmap step's question, …). Navigating to the URL you're already
 * on fires nothing, and a conversation scrolls to a linked message only when the link first opens;
 * so links go through openMessage(): same URL → the open conversation is asked directly to scroll
 * to the message again and flash it; another URL → navigate as usual (the conversation focuses it).
 */
import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from "react";

const EVENT = "agentbox:focus-message";

export function openMessage(href: string, messageId: string | null) {
  if (location.hash === href) {
    if (messageId) window.dispatchEvent(new CustomEvent(EVENT, { detail: messageId }));
    return;
  }
  location.hash = href;
}

const BOTTOM = "agentbox:scroll-bottom";
/** After the owner sends a message: every open timeline sticks to the bottom and scrolls down. */
export const scrollToLatest = () => window.dispatchEvent(new Event(BOTTOM));
function onBottomRequest(cb: () => void) {
  window.addEventListener(BOTTOM, cb);
  return () => window.removeEventListener(BOTTOM, cb);
}

/** Ask the open conversation to show a message (again), e.g. once it has loaded it. */
export const requestFocus = (messageId: string) => window.dispatchEvent(new CustomEvent(EVENT, { detail: messageId }));

/** A conversation listens: `cb(messageId)` for every request, including repeats. */
export function onFocusRequest(cb: (messageId: string) => void) {
  const h = (e: Event) => cb(String((e as CustomEvent).detail));
  window.addEventListener(EVENT, h);
  return () => window.removeEventListener(EVENT, h);
}

/**
 * A conversation's scroller shows a message on request (a link, a quote chip): scrolled to and flashed once it's
 * rendered, no longer following the bottom (`stick`). `initial` is a message linked on open. Needs `id="msg-<id>"`
 * on the message element (give it tabIndex -1: focus moves there for screen readers).
 */
export function useFocusMessage(stick: MutableRefObject<boolean>, initial?: string) {
  const want = useRef<string | null>(initial ?? null);
  const [, again] = useState(0);
  // A request for a message that never renders (filtered out, gone) is dropped soon, so it can't fire later by surprise.
  const expire = useRef<ReturnType<typeof setTimeout>>(undefined);
  const ask = (id: string | null) => {
    want.current = id;
    clearTimeout(expire.current);
    if (id) expire.current = setTimeout(() => { if (want.current === id) want.current = null; }, 3000);
    again((n) => n + 1);
  };
  useEffect(() => { ask(initial ?? null); return () => clearTimeout(expire.current); }, [initial]);
  useEffect(() => onFocusRequest((id) => ask(id)), []);
  // After a send: follow the bottom again (the layout effect of the timeline scrolls on the re-render).
  useEffect(() => onBottomRequest(() => { stick.current = true; again((n) => n + 1); }), [stick]);
  useLayoutEffect(() => {
    const id = want.current;
    if (!id) return;
    const el = document.getElementById(`msg-${id}`);
    if (!el) return; // not rendered yet: tried again after the next render
    want.current = null;
    clearTimeout(expire.current);
    stick.current = false;
    // Instant: a smooth scroll starts at the bottom, where "follow new output" would pull it back.
    el.scrollIntoView({ block: "center" });
    el.focus({ preventScroll: true });
    el.classList.remove("msg-flash");
    void el.offsetWidth; // restart the flash animation
    el.classList.add("msg-flash");
    setTimeout(() => el.classList.remove("msg-flash"), 2600);
  });
}
