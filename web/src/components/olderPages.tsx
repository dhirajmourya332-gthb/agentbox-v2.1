import { useLayoutEffect, useRef, type MutableRefObject, type RefObject } from "react";

/** Older history above a timeline: more exists (`has`); `load` fetches the page before the oldest message shown; `first` is that oldest message's id. */
export type Older = { has: boolean; loading: boolean; load: () => void; first?: string };

/**
 * A timeline that loads older pages above what's shown: follows the bottom while `stick`, and when a page lands above
 * (`older.first` changes) holds the view still instead of jumping. Returns the onScroll handler, which also asks for the
 * next page near the top.
 */
export function useOlderPages(ref: RefObject<HTMLDivElement | null>, stick: MutableRefObject<boolean>, older?: Older) {
  const seen = useRef({ h: 0, top: 0, first: older?.first });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (seen.current.first && older?.first && seen.current.first !== older.first && !stick.current) el.scrollTop = seen.current.top + (el.scrollHeight - seen.current.h);
    else if (stick.current) el.scrollTop = el.scrollHeight;
    seen.current = { h: el.scrollHeight, top: el.scrollTop, first: older?.first };
  });
  return () => {
    const el = ref.current!;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    seen.current = { ...seen.current, h: el.scrollHeight, top: el.scrollTop };
    if (older?.has && !older.loading && el.scrollTop < 300) older.load();
  };
}

/** The button above the oldest message: also the keyboard way to load more. */
export function OlderButton({ older }: { older?: Older }) {
  if (!older?.has) return null;
  return (
    <div style={{ textAlign: "center" }}>
      <button className="btn ghost sm" disabled={older.loading} onClick={older.load}>{older.loading ? "Loading earlier messages…" : "Load earlier messages"}</button>
    </div>
  );
}
