import { useEffect, useState, type ReactNode } from "react";
import { AccessibilityInfo, Modal, Pressable, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { Message } from "../lib/types";
import { T } from "./kit";
import { usePalette } from "./theme";

/**
 * Reply to a specific message (the portal's Reply, server/src/replies.ts): long-press a message → a sheet with
 * Reply → the Composer shows a "Replying to" bar → the sent message carries a one-line quote chip that jumps
 * back to the original. (No "Copy text": the app has no clipboard module yet.)
 */

export type ReplyTarget = { id: string; author: string; excerpt: string };

/** One line of a message for the bar (same rules as the server's reply_preview). */
export function excerptOf(content: string): string {
  const line = content.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  const plain = line.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/^#{1,6}\s+/, "").replace(/^>\s*/, "").replace(/[*_`]/g, "").replace(/\s+/g, " ").trim();
  if (!plain) return /\.(png|jpe?g|gif|webp)|attach/i.test(content) ? "Image" : "Message";
  return plain.length > 120 ? plain.slice(0, 119) + "…" : plain;
}

/** Messages that can be replied to: not system notes or the cards (plan, review, …) that carry their own actions. */
export const canReply = (author: string) => !["system", "integration", "approval", "setup_request", "plan", "review", "roadmap"].includes(author);

/** The armed reply of a screen's composer; a new conversation (`key`) clears it. */
export function useReplyTarget(key: unknown) {
  const [target, setTarget] = useState<ReplyTarget | null>(null);
  useEffect(() => setTarget(null), [key]);
  return [target, setTarget] as const;
}

/** What a timeline needs to offer Reply: arm a target, know if a message is loaded, jump to one. */
export type ReplyApi = { arm: (t: ReplyTarget) => void; has: (id: string) => boolean; jump: (id: string, author?: string) => void };

/** Spread on a message's author/time row: the screen-reader "Reply" action lives there, so links in the body stay reachable. */
export type ReplyA11y = { accessible?: boolean; accessibilityActions?: { name: string; label: string }[]; onAccessibilityAction?: (e: { nativeEvent: { actionName: string } }) => void };

/** A message that opens the Reply sheet on long-press; `children` gets the a11y props for its author row (Reply for screen readers). */
export function Replyable({ api, id, author, content, children }: {
  api?: ReplyApi; id: string; author: string; content: string; children: ReactNode | ((a11y: ReplyA11y) => ReactNode);
}) {
  const [sheet, setSheet] = useState(false);
  if (!api) return <>{typeof children === "function" ? children({}) : children}</>;
  const reply = () => { setSheet(false); api.arm({ id, author, excerpt: excerptOf(content) }); AccessibilityInfo.announceForAccessibility(`Replying to ${author}`); };
  return (
    <>
      <Pressable onLongPress={() => setSheet(true)} accessible={false}>
        {typeof children === "function" ? children({
          accessible: true, accessibilityActions: [{ name: "reply", label: "Reply" }],
          onAccessibilityAction: (e) => { if (e.nativeEvent.actionName === "reply") reply(); },
        }) : children}
      </Pressable>
      <ReplySheet visible={sheet} author={author} onReply={reply} onClose={() => setSheet(false)} />
    </>
  );
}

function ReplySheet({ visible, author, onReply, onClose }: { visible: boolean; author: string; onReply: () => void; onClose: () => void }) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  // An in-app sheet (RN's Modal keeps FLAG_SECURE), not a system dialog.
  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <Pressable style={st.backdrop} onPress={onClose} accessibilityLabel="Close">
        <Pressable style={[st.sheet, { backgroundColor: p.surface, borderColor: p.border, paddingBottom: 12 + insets.bottom }]} onPress={() => {}}>
          <View style={[st.handle, { backgroundColor: p.border }]} />
          <Pressable onPress={onReply} accessibilityRole="button" accessibilityLabel={`Reply to ${author}`}
            style={({ pressed }) => [st.item, { backgroundColor: pressed ? p.surface2 : "transparent" }]}>
            <T weight="600">Reply</T>
          </Pressable>
          <Pressable onPress={onClose} accessibilityRole="button" accessibilityLabel="Cancel"
            style={({ pressed }) => [st.item, { backgroundColor: pressed ? p.surface2 : "transparent" }]}>
            <T weight="600" muted>Cancel</T>
          </Pressable>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

/** "↩ You: excerpt" above a reply; jumps to the original when it's loaded here, else "Earlier message". */
export function QuoteChip({ m, api }: { m: Message; api?: ReplyApi }) {
  const p = usePalette();
  if (!m.reply_to) return null;
  const pv = m.reply_preview;
  const here = !!pv && !!api?.has(m.reply_to);
  const label = pv ? `${pv.author}: ${pv.excerpt}` : "Earlier message";
  return (
    <Pressable disabled={!here} onPress={() => api!.jump(m.reply_to!, pv!.author)} accessibilityRole={here ? "button" : undefined}
      accessibilityLabel={here ? `Go to ${pv!.author}'s message: ${pv!.excerpt}` : label}
      style={[st.chip, { borderLeftColor: p.border }]}>
      <T muted size={13} numberOfLines={1}>↩ {label}</T>
    </Pressable>
  );
}

/** Above the composer's pill while a reply is armed. */
export function ReplyBar({ target, onCancel, onPress }: { target: ReplyTarget; onCancel: () => void; onPress: () => void }) {
  const p = usePalette();
  return (
    <View style={[st.bar, { backgroundColor: p.surface, borderColor: p.border, borderLeftColor: p.accent }]} accessibilityRole="summary"
      accessibilityLabel={`Replying to ${target.author}`}>
      <Pressable onPress={onPress} style={{ flex: 1, minHeight: 44, justifyContent: "center" }} accessibilityRole="button"
        accessibilityLabel={`Replying to ${target.author}: ${target.excerpt}. Show the original`}>
        <T size={13} numberOfLines={1}>Replying to <T size={13} weight="600">{target.author}</T> · <T size={13} muted>{target.excerpt}</T></T>
      </Pressable>
      <Pressable onPress={onCancel} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }} accessibilityRole="button" accessibilityLabel="Cancel reply"
        style={st.x}>
        <T muted size={16}>✕</T>
      </Pressable>
    </View>
  );
}

const st = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.45)", justifyContent: "flex-end" },
  sheet: { borderTopLeftRadius: 20, borderTopRightRadius: 20, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 10, paddingTop: 8, gap: 2 },
  handle: { alignSelf: "center", width: 36, height: 4, borderRadius: 2, marginBottom: 8 },
  item: { flexDirection: "row", alignItems: "center", justifyContent: "center", minHeight: 56, paddingHorizontal: 10, borderRadius: 12 },
  chip: { borderLeftWidth: 2, paddingLeft: 8, minHeight: 44, justifyContent: "center", alignSelf: "flex-start", maxWidth: "100%" },
  bar: { flexDirection: "row", alignItems: "center", gap: 6, marginHorizontal: 10, marginBottom: 6, paddingLeft: 10, borderWidth: StyleSheet.hairlineWidth, borderLeftWidth: 3, borderRadius: 10 },
  x: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
});
