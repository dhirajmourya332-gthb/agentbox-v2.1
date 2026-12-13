import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { showDialog } from "../ui/dialog";
import { ActivityIndicator, KeyboardAvoidingView, StyleSheet, Text, View } from "react-native";
import { useHeaderHeight } from "@react-navigation/elements";
import type { Props } from "../nav";
import { api } from "../lib/api";
import { useStore } from "../lib/store";
import type { InstanceSummary, RoomView } from "../lib/types";
import { applyRoomEvent, prependOlder, refetched } from "../lib/roomLive";
import { useAttachments } from "../ui/Attachments";
import { ChatList, type ChatListHandle } from "../ui/ChatList";
import { TagEditor } from "../ui/Tags";
import { Composer } from "../ui/Composer";
import { Button, Dot, ErrorBox, Screen, Segmented, T } from "../ui/kit";
import {
  DocumentsList, entryFromProgress, entryFromTask, FilterChip, LiveBars, MembersSheet, MemberStack, type LiveEntry, type MemberRow,
} from "../ui/Live";
import { NotesPanel } from "../ui/Notes";
import { RoadmapPanel, useRoadmapsTab } from "../ui/Roadmap";
import { buildRows, isMessageRow, isMineRow, TimelineItem, type TimelineRow } from "../ui/Timeline";
import { excerptOf, useReplyTarget, type ReplyApi, type ReplyTarget } from "../ui/Reply";
import { TodosPanel, todosTab, useTodos } from "../ui/Todos";
import { statusColor, usePalette } from "../ui/theme";
import { useVoice } from "../ui/Voice";

/**
 * A task room: the lead task and every task it started, as one timeline (like the portal's Room).
 * The composer talks to the room's lead task thread. Header: members (with live status and a
 * per-member filter). Tabs: conversation and documents.
 */

export function memberBadge(m: InstanceSummary): MemberRow["badge"] {
  if (m.status === "done" || m.retired_at) return "done";
  if (m.status === "working") return "working";
  if (m.queued > 0) return "queued";
  if (m.status === "error") return "error";
  if (m.status === "limited") return "limited";
  return "idle";
}

export function RoomScreen({ route, navigation }: Props<"Room">) {
  const { id } = route.params;
  const p = usePalette();
  const headerHeight = useHeaderHeight();
  const { live, work, progress, attention, markSeen, agents, nameOf, subscribe } = useStore();
  const [view, setView] = useState<RoomView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<"chat" | "docs" | "notes" | "roadmap" | "todos">("chat");
  const td = useTodos({ room: id });
  const tdTab = todosTab(td.todos.length);
  useEffect(() => { if (tab === "todos" && td.data && !td.todos.length) setTab("chat"); }, [tab, td.data, td.todos.length]);
  const [sheet, setSheet] = useState(false);
  const [filter, setFilter] = useState<string | null>(null);
  const chat = useRef<ChatListHandle>(null);
  const [reply, setReply] = useReplyTarget(id);

  // The room is fetched (its newest page of messages) and kept current from live events; it's fetched
  // again only when its membership changes (debounced) or after a finish/close.
  const memberKey = [...work.live, ...work.done].find((w) => w.root.id === id)?.members.map((m) => m.id).join(",") ?? "";
  const load = useCallback(() => {
    api.room(id)
      .then((v) => { setView((prev) => refetched(prev, v)); setError(null); })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Couldn't load the room"));
  }, [id]);
  const firstLoad = useRef(true);
  useEffect(() => {
    if (firstLoad.current) { firstLoad.current = false; load(); return; }
    const t = setTimeout(load, 1500);
    return () => clearTimeout(t);
  }, [load, memberKey]);
  useEffect(() => subscribe((e) => setView((v) => (v ? applyRoomEvent(v, e) : v))), [subscribe]);
  const viewRef = useRef<RoomView | null>(null);
  viewRef.current = view;
  const loadingOlder = useRef(false);
  const [olderState, setOlderState] = useState<"idle" | "loading" | "error">("idle");
  /** The page before the oldest message held, or back to message `to` (a jump). */
  const loadOlder = useCallback((to?: string) => {
    const cur = viewRef.current;
    if (!cur || (!cur.has_more && !to) || loadingOlder.current) return Promise.resolve();
    loadingOlder.current = true; setOlderState("loading");
    return api.roomMessages(id, { before: cur.cursor, to })
      .then((page) => { setView((v) => (v ? prependOlder(v, page) : v)); setOlderState("idle"); })
      .catch(() => setOlderState("error"))
      .finally(() => { loadingOlder.current = false; });
  }, [id]);

  // Opening a room marks its "needs you" items seen (like the portal).
  const unseenHere = (attention ?? []).filter((a) => !a.seen_at && a.room_id === id).map((a) => a.id);
  const unseenKey = unseenHere.join(",");
  useEffect(() => {
    if (unseenHere.length) markSeen(unseenHere);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unseenKey, markSeen]);

  const members = useMemo(() => (view ? [view.root, ...view.members.filter((m) => m.id !== view.root.id)] : []), [view]);
  const member = useCallback((iid: string | undefined) => members.find((m) => m.id === iid), [members]);
  const byThread = useMemo(() => new Map((view?.threads ?? []).map((t) => [t.id, t.agent_id])), [view]);

  const merged = useMemo(() => ({ msgs: view?.messages ?? [], tasks: view?.tasks ?? [], steps: view?.steps ?? [] }), [view]);
  const taskById = useMemo(() => new Map(merged.tasks.map((t) => [t.id, t])), [merged]);
  const running = merged.tasks.filter((t) => t.status === "running");
  const stoppable = merged.tasks.filter((t) => t.status === "running" || t.status === "queued").length;

  const memberIds = useMemo(() => new Set(members.map((m) => m.id)), [members]);
  const progressOf = useCallback(
    (iid: string) => Object.values(progress ?? {}).find((x) => x.agent_id === iid),
    [progress],
  );

  const threadAgent = useCallback((tid: string) => byThread.get(tid), [byThread]);
  const taskOf = useCallback((tid: string) => taskById.get(tid), [taskById]);
  const rows: TimelineRow[] = useMemo(
    () => buildRows(merged.msgs, merged.tasks, filter, threadAgent),
    [merged, filter, threadAgent],
  );

  const replyApi: ReplyApi = {
    arm: setReply, has: (mid) => merged.msgs.some((m) => m.id === mid) || !!view?.has_more,
    // A member filter hides the original: clear it, then scroll once the rows are back. One not loaded yet (older
    // than the newest page): load back to it first.
    jump: (mid, author) => {
      if (chat.current?.scrollToId(mid, author)) return;
      setFilter(null);
      const loaded = viewRef.current?.messages.some((m) => m.id === mid);
      (loaded ? Promise.resolve() : loadOlder(mid)).then(() => { setTimeout(() => { chat.current?.scrollToId(mid, author); }, 300); });
    },
  };

  const memberRows: MemberRow[] = useMemo(() => members.map((m) => {
    const role = agents.find((a) => a.id === m.role_id);
    return {
      id: m.id, name: m.name,
      role: [role?.title || role?.name, m.label].filter(Boolean).join(" · ") || "Agent",
      color: m.color, badge: memberBadge(m), current: progressOf(m.id)?.activity ?? m.current,
      lead: m.id === view?.root.id, indent: !!m.parent_instance_id,
    };
  }), [members, agents, progressOf, view]);

  const liveEntries: LiveEntry[] = useMemo(() => {
    if (progress) {
      return Object.values(progress)
        .filter((x) => memberIds.has(x.agent_id))
        .map((x) => entryFromProgress(x, member(x.agent_id)?.name ?? nameOf(x.agent_id) ?? "agent", member(x.agent_id)?.color));
    }
    return running.map((t) => entryFromTask(t, merged.steps, member(t.agent_id)?.name ?? "agent", member(t.agent_id)?.color));
  }, [progress, memberIds, member, nameOf, running, merged.steps]);

  const root = view?.root;
  const done = !!root?.retired_at;
  const rmTab = useRoadmapsTab(root?.id);

  const stopAll = useCallback(() => {
    showDialog("Stop?", `Stop everything in this room (${running.length} running, ${stoppable - running.length} queued)?`, [
      { text: "Cancel", style: "cancel" },
      { text: "Stop", style: "destructive", onPress: () => { api.stopRoom(id).catch((e: unknown) => showDialog("Couldn't stop", e instanceof Error ? e.message : "")); } },
    ]);
  }, [running, stoppable]);

  const finish = useCallback((close: boolean) => {
    if (!root) return;
    api.finishTask(root.id, close ? { close: true } : undefined).then(load, (e: unknown) => showDialog(close ? "Couldn't close" : "Couldn't finish", e instanceof Error ? e.message : ""));
  }, [root, load]);

  const markDone = useCallback(() => {
    if (!root) return;
    showDialog("Mark the whole room done?",
      `Finishes ${root.label ?? root.name} and every task in it. History stays.\n\n` +
      "Mark done: leaves Work after 24 hours.\n" +
      "Mark done and close: leaves Work and deletes its worktrees now. Uncommitted or unpushed work is lost.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Mark done", onPress: () => finish(false) },
        { text: "Mark done and close", style: "destructive", onPress: () => finish(true) },
      ]);
  }, [root, finish]);

  const closeNow = useCallback(() => {
    showDialog("Close this room now?",
      `Removes ${root?.label ?? root?.name ?? "it"} from Work and deletes its worktrees now. Uncommitted or unpushed work is lost. History stays.`,
      [{ text: "Cancel", style: "cancel" }, { text: "Close now", style: "destructive", onPress: () => finish(true) }]);
  }, [finish, root]);

  useLayoutEffect(() => {
    navigation.setOptions({
      title: root ? root.label ?? root.name : route.params.title ?? "Task",
      headerRight: () => (
        <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
          {memberRows.length > 0 && <MemberStack members={memberRows} onPress={() => setSheet(true)} />}
          {stoppable > 0 && <Button small variant="danger" label="Stop" onPress={stopAll} />}
          {root && !done && <Button small label="Done" onPress={markDone} />}
          {root && done && !root.closed_at && <Button small variant="danger" label="Close" onPress={closeNow} />}
        </View>
      ),
    });
  }, [navigation, root, done, stoppable, stopAll, markDone, closeNow, route.params.title, memberRows]);

  if (error && !view) return <Screen style={{ padding: 16 }}><ErrorBox text={error} /></Screen>;
  if (!view || !root) return <Screen style={{ justifyContent: "center" }}><ActivityIndicator color={p.muted} /></Screen>;

  const rootThread = view.threads.find((t) => t.agent_id === root.id && t.kind === "dm")?.id;
  // Tags from the Work list (kept current by events); routine and group rooms aren't listed and have none.
  const listed = [...work.live, ...work.done].find((w) => w.root.id === root.id);

  const filtered = filter ? member(filter) : undefined;

  return (
    <Screen>
      {listed && <View style={{ paddingHorizontal: 16, paddingTop: 8 }}><TagEditor workId={root.id} tags={listed.root.tags ?? []} /></View>}
      <View style={st.tabs}>
        <Segmented value={tab} onChange={setTab} options={[{ key: "chat", label: "Chat" }, ...(tdTab ? [{ key: "todos" as const, label: tdTab.label, a11y: tdTab.a11y }] : []), { key: "roadmap", label: rmTab?.label ?? "Roadmaps", a11y: rmTab?.a11y }, { key: "docs", label: "Docs" }, { key: "notes", label: "Notes" }]} />
      </View>
      {tab === "todos" ? (
        <TodosPanel todos={td.todos}
          onShow={(t) => { setTab("chat"); setTimeout(() => t.message_id && replyApi.jump(t.message_id), 300); }}
          onReply={(t) => {
            if (t.message_id) replyApi.arm({ id: t.message_id, author: t.requested_by?.name ?? "agent", excerpt: excerptOf(t.title.replace(/^.*? asks: /s, "")) });
            setTab("chat"); setTimeout(() => t.message_id && replyApi.jump(t.message_id), 300);
          }} />
      ) : tab === "roadmap" ? (
        <RoadmapPanel instanceId={root.id} />
      ) : tab === "notes" ? (
        <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }} keyboardVerticalOffset={headerHeight}>
          <NotesPanel instanceId={root.id} />
        </KeyboardAvoidingView>
      ) : tab === "docs" ? (
        <DocumentsList load={() => api.roomDocuments(root.id)} nameOf={(a) => member(a)?.name ?? nameOf(a)}
          onOpen={(d) => navigation.navigate("Doc", { path: d.path, name: d.name })} empty="No documents in this room yet." />
      ) : (
        <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }} keyboardVerticalOffset={headerHeight}>
          {filtered && <FilterChip name={filtered.label ?? filtered.name} onClear={() => setFilter(null)} />}
          <ChatList
            ref={chat}
            data={rows}
            isMessage={isMessageRow}
            isMine={isMineRow}
            resetKey={filter}
            footer={<>
              <RoomHeader root={root} members={members} />
              {view?.has_more && olderState !== "error" && <Button small variant="ghost" label={olderState === "loading" ? "Loading earlier messages…" : "Load earlier messages"} busy={olderState === "loading"} onPress={() => { loadOlder(); }} />}
              {view?.has_more && olderState === "error" && <Button small variant="ghost" label="Couldn't load earlier messages · Try again" onPress={() => { loadOlder(); }} />}
              {view && !view.has_more && view.messages[0] && <T muted size={13} style={{ textAlign: "center", paddingVertical: 8 }}>Start of this room · {new Date(view.messages[0].created_at).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}</T>}
            </>}
            onEndReached={() => { if (olderState !== "error") loadOlder(); }}
            renderItem={({ item }) => (
              <TimelineItem item={item} member={member} threadAgent={threadAgent} task={taskOf} steps={merged.steps} live={live} reply={replyApi} />
            )}
          />
          <LiveBars entries={liveEntries} steps={merged.steps} />
          {!done && rootThread && <RoomComposer threadId={rootThread} lead={root} onSent={() => chat.current?.scrollToBottom()}
            reply={reply} onReplyDone={() => setReply(null)} onShowReply={replyApi.jump} />}
          {done && <T muted size={13} style={{ textAlign: "center", padding: 16 }}>This task room is done; its history stays readable.</T>}
        </KeyboardAvoidingView>
      )}
      <MembersSheet visible={sheet} members={memberRows} filter={filter}
        onFilter={(f) => { setFilter(f); setTab("chat"); }} onClose={() => setSheet(false)} />
    </Screen>
  );
}

function RoomHeader({ root, members }: { root: InstanceSummary; members: InstanceSummary[] }) {
  const p = usePalette();
  return (
    <View style={[st.head, { borderColor: p.border }]}>
      <T muted size={13}>Task room · led by {root.name}</T>
      {members.map((m) => (
        <View key={m.id} style={st.memberRow}>
          <Dot color={statusColor(p, m.status)} size={8} />
          <T size={13} numberOfLines={1} style={{ flex: 1, paddingLeft: m.parent_instance_id ? 12 : 0 }}>
            {m.label ?? m.name} <Text style={{ color: p.muted }}>· {m.name}{m.current ? ` · ${m.current}` : m.status === "done" ? " · done" : ""}</Text>
          </T>
        </View>
      ))}
    </View>
  );
}

function RoomComposer({ threadId, lead, onSent, reply, onReplyDone, onShowReply }: {
  threadId: string; lead: InstanceSummary; onSent: () => void;
  reply: ReplyTarget | null; onReplyDone: () => void; onShowReply: (id: string, author?: string) => void;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const att = useAttachments();
  const voice = useVoice({ purpose: "message", agentId: lead.id, setText });
  const can = (!!text.trim() || att.paths.length > 0) && !att.uploading && !busy && !voice.busy;

  const send = async () => {
    const v = text.trim();
    if (!can) return;
    setBusy(true);
    setError(null);
    try {
      await api.send(threadId, v, att.paths, reply?.id);
      onReplyDone();
      setText("");
      att.clear();
      voice.dismiss();
      onSent();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't send");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Composer text={text} setText={setText} att={att} voice={voice} onSend={send} busy={busy} error={error}
      placeholder={`Message ${lead.name}…`} inputLabel={`Message ${lead.name}, the room's lead`} sendLabel={`Send to ${lead.name}`}
      reply={reply ? { target: reply, onCancel: onReplyDone, onPress: () => onShowReply(reply.id, reply.author) } : null} />
  );
}

const st = StyleSheet.create({
  tabs: { paddingHorizontal: 14, paddingTop: 8, paddingBottom: 4 },
  head: { borderBottomWidth: StyleSheet.hairlineWidth, paddingBottom: 10, marginBottom: 4, gap: 4 },
  memberRow: { flexDirection: "row", alignItems: "center", gap: 8 },
});
