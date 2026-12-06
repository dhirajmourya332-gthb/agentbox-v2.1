// Reply to a specific message: the Reply button on a message, the bar above the composer, and the quote chip
// on the sent message (server/src/replies.ts is the other half: reply_to + reply_preview on the message).
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Icon } from "./ui.tsx";
import { openMessage } from "./focusMessage.ts";
import type { Message } from "../api.ts";

export type ReplyTarget = { id: string; author: string; excerpt: string };

/** One line of a message for the bar and the chip (same rules as the server's reply_preview). */
export function excerptOf(content: string): string {
  const line = content.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  const plain = line.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/^#{1,6}\s+/, "").replace(/^>\s*/, "").replace(/[*_`]/g, "").replace(/\s+/g, " ").trim();
  if (!plain) return /\.(png|jpe?g|gif|webp)|attach/i.test(content) ? "Image" : "Message";
  return plain.length > 120 ? plain.slice(0, 119) + "…" : plain;
}

type Ctx = { arm: (t: ReplyTarget) => void; has: (id: string) => boolean; jump: (id: string) => void };
const ReplyCtx = createContext<Ctx | null>(null);

/** A conversation that can be replied in: its messages show Reply and chips (`has`: is this message loaded here?). */
export function ReplyProvider({ arm, has, jump, children }: Ctx & { children: ReactNode }) {
  return <ReplyCtx.Provider value={{ arm, has, jump }}>{children}</ReplyCtx.Provider>;
}

/** The armed reply of a composer; switching conversation (`key`) clears it. */
const ARM = "agentbox:arm-reply";
/** Arm a reply in the open conversation from elsewhere (the Admin Todos tab's "Answer in chat"). */
export const armReply = (t: ReplyTarget) => window.dispatchEvent(new CustomEvent(ARM, { detail: t }));

export function useReplyTarget(key: string) {
  const [target, setTarget] = useState<ReplyTarget | null>(null);
  useEffect(() => setTarget(null), [key]);
  useEffect(() => {
    const h = (e: Event) => setTarget((e as CustomEvent).detail as ReplyTarget);
    window.addEventListener(ARM, h);
    return () => window.removeEventListener(ARM, h);
  }, []);
  return [target, setTarget] as const;
}

/** The scroll-and-flash jump to a message, as the chip and the bar do it. */
export const jumpTo = (id: string) => openMessage(location.hash, id);

export function ReplyButton({ id, author, content }: { id: string; author: string; content: string }) {
  const ctx = useContext(ReplyCtx);
  if (!ctx) return null;
  return (
    <button className="btn ghost sm icon msg-reply" aria-label={`Reply to ${author}`} title="Reply"
      onClick={() => ctx.arm({ id, author, excerpt: excerptOf(content) })}>
      <Icon name="reply" size={14} />
    </button>
  );
}

/** "↩ Coder: Opened PR #42…" on a message that replies to another; jumps to the original when it's here. */
export function QuoteChip({ message }: { message: Message }) {
  const ctx = useContext(ReplyCtx);
  if (!message.reply_to) return null;
  const p = message.reply_preview;
  const here = !!ctx?.has(message.reply_to);
  if (!p || !here) {
    return (
      <span className="quote-chip" aria-disabled="true" title="The original message isn't available here">
        <Icon name="reply" size={12} /> {p ? <><strong>{`${p.author}:`}</strong> {p.excerpt}</> : "Earlier message"}
      </span>
    );
  }
  return (
    <button className="quote-chip" aria-label={`Go to ${p.author}'s message: ${p.excerpt}`} onClick={() => ctx!.jump(message.reply_to!)}>
      <Icon name="reply" size={12} /> <strong>{`${p.author}:`}</strong> <span className="quote-text">{p.excerpt}</span>
    </button>
  );
}

/** Above the composer while a reply is armed. Esc or × cancels (data-esc-owner keeps Esc from stopping agents). */
export function ReplyBar({ target, onCancel, onShow, busy }: {
  target: ReplyTarget | null; onCancel: () => void;
  /** Jump to the original (default: scroll and flash it; a Room also clears its member filter). */
  onShow?: (id: string) => void; busy?: boolean;
}) {
  // Esc with focus outside the composer cancels too (the bar's data-esc-owner keeps it from stopping agents).
  useEffect(() => {
    if (!target) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      if (document.querySelector(".reader-backdrop, .popover")) return;
      e.preventDefault();
      onCancel();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [target, onCancel]);
  return (
    <>
      <span className="sr-only" aria-live="polite">{target ? `Replying to ${target.author}` : ""}</span>
      {target && (
        <div className="reply-bar" role="group" aria-label={`Replying to ${target.author}`} data-esc-owner=""
          onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); onCancel(); } }}>
          <button className="reply-bar-text" id="reply-bar-text" onClick={() => (onShow ?? jumpTo)(target.id)} title="Show the original">
            Replying to <strong>{target.author}</strong> · <span className="reply-excerpt">{target.excerpt}</span>
          </button>
          <button className="btn ghost sm icon" aria-label="Cancel reply" disabled={busy} onClick={onCancel}><Icon name="close" size={14} /></button>
        </div>
      )}
    </>
  );
}
