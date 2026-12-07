import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject, type RefObject } from "react";
import { Spinner } from "./ui.tsx";

/**
 * Older history above a timeline. `has`: more exists; `load` fetches the page before the oldest message shown;
 * `first`: that oldest message's id; `count`: messages held; `error`: the last load failed (`load` retries);
 * `start`: when the conversation began (its first message), shown at the top once everything is loaded.
 */
export type Older = { has: boolean; loading: boolean; load: () => void; first?: string; count?: number; error?: boolean; start?: string; noun?: string };

/**
 * A timeline that loads older pages above what's shown: follows the bottom while `stick`, and when a page lands above
 * (`older.first` changes) holds the view still instead of jumping. Returns the onScroll handler, which also asks for the
 * next page when the reader is within ~1.5 screens of the top.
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
    if (older?.has && !older.loading && !older.error && el.scrollTop < Math.max(300, el.clientHeight * 1.5)) older.load();
  };
}

const dateLabel = (iso?: string) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "");

/**
 * The top of a paged timeline: the button (also the keyboard way to load more; it stays focusable while loading), a
 * failed load with "Try again", the start of the history once it's all here, and a status line for screen readers
 * (the timeline itself is `aria-busy` while a page loads, so the old messages aren't read out).
 */
export function OlderButton({ older }: { older?: Older }) {
  const [said, setSaid] = useState("");
  const prev = useRef<{ first?: string; count: number }>({ first: older?.first, count: older?.count ?? 0 });
  useEffect(() => {
    const p = prev.current, n = older?.count ?? 0;
    if (p.first && older?.first && p.first !== older.first && n > p.count) setSaid(`Loaded ${n - p.count} earlier messages${older.has ? "" : `. Start of this ${older.noun ?? "conversation"}`}`);
    prev.current = { first: older?.first, count: n };
  }, [older?.first, older?.count]);
  if (!older) return null;
  return (
    <div className="older-top">
      <span className="sr-only" role="status">{said}</span>
      {older.has && !older.error && (
        <button className="btn ghost sm" aria-disabled={older.loading} onClick={() => { if (!older.loading) older.load(); }}>
          {older.loading ? <><Spinner />Loading earlier messages…</> : "Load earlier messages"}
        </button>
      )}
      {older.has && older.error && (
        <p className="hint" role="alert">Couldn't load earlier messages · <button className="link-button" onClick={older.load}>Try again</button></p>
      )}
      {!older.has && older.start && <p className="hint">Start of this {older.noun ?? "conversation"} · {dateLabel(older.start)}</p>}
    </div>
  );
}
