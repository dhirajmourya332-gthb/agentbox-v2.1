import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, KeyboardAvoidingView, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useHeaderHeight } from "@react-navigation/elements";
import type { Props } from "../nav";
import { api } from "../lib/api";
import { useStore } from "../lib/store";
import type { Agent, Group, Message, Task } from "../lib/types";
import { RoadmapPanel, useRoadmapsTab } from "../ui/Roadmap";
import { useAttachments } from "../ui/Attachments";
import { ChatList, type ChatListHandle } from "../ui/ChatList";
import { Composer } from "../ui/Composer";
import { PauseControl } from "../ui/PauseControl";
import { showDialog } from "../ui/dialog";
import { Avatar, Button, ErrorBox, Screen, Segmented, T } from "../ui/kit";
import {
  DocumentsList, entryFromProgress, entryFromTask, FilterChip, LiveBars, MembersSheet, MemberStack, type LiveEntry, type MemberRow,
} from "../ui/Live";
import { Markdown } from "../ui/Markdown";
import { canReply, excerptOf, QuoteChip, Replyable, useReplyTarget, type ReplyA11y, type ReplyApi, type ReplyTarget } from "../ui/Reply";
import { TodosPanel, todosTab, useTodos } from "../ui/Todos";
import { relTime, usePalette } from "../ui/theme";
import { useVoice } from "../ui/Voice";

/**
 * A group: one shared conversation with several agents (the portal's GroupChat). The group's id
 * is its thread id. Read and post; @mention members to bring them in.
 */

type Row = { kind: "msg"; id: string; m: Message } | { kind: "pending"; id: string; t: Task };

const CARD_TITLE: Record<string, string> = {
  setup_request: "Setup request card", plan: "Plan card", approval: "Approval card", roadmap: "Roadmap card", review: "Review card", integration: "Integration card",
};
const isMessage = (r: Row) => r.kind === "msg" && r.m.author !== "system";
const isMine = (r: Row) => r.kind === "msg" && r.m.author === "user";

export function GroupScreen({ route, navigation }: Props<"Group">) {
  const { id } = route.params;
  const p = usePalette();
  const headerHeight = useHeaderHeight();
  const { groups, agents, threads, live, loadThread, progress, attention, markSeen, nameOf, colorOf, loaded } = useStore();
  const group = groups.find((g) => g.id === id);
  const data = threads[id];
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<"chat" | "roadmaps" | "docs" | "todos">("chat");
  const td = useTodos({ group: id });
  const tdTab = todosTab(td.todos.length);
  useEffect(() => { if (tab === "todos" && td.data && !td.todos.length) setTab("chat"); }, [tab, td.data, td.todos.length]);
  const { subscribe } = useStore();
  const [leadId, setLeadId] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => api.groupLead(route.params.id).then((r) => alive && setLeadId(r.lead_instance_id)).catch(() => {});
    load();
    // Only look again while there's no lead yet (a roadmap may start one), or when one retires.
    const off = subscribe((e) => { if ((e.type === "roadmap.updated" && !leadRef.current) || e.type === "agent.retired") load(); });
    return () => { alive = false; off(); };
  }, [route.params.id, subscribe]);
  const leadRef = useRef(leadId);
  leadRef.current = leadId;
  const rmTab = useRoadmapsTab(leadId);
  const [sheet, setSheet] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [filter, setFilter] = useState<string | null>(null);
  const chat = useRef<ChatListHandle>(null);
  const [reply, setReply] = useReplyTarget(id);
  const replyApi: ReplyApi = {
    arm: setReply, has: (mid) => !!data?.messages.some((m) => m.id === mid),
    // A member filter hides the original: clear it, then scroll once the rows are back.
    jump: (mid, author) => { if (!chat.current?.scrollToId(mid, author)) { setFilter(null); setTimeout(() => { chat.current?.scrollToId(mid, author); }, 300); } },
  };

  useEffect(() => {
    loadThread(id).then(() => setError(null), (e: unknown) => setError(e instanceof Error ? e.message : "Couldn't load the group"));
  }, [id, loadThread]);

  const unseenHere = (attention ?? []).filter((a) => !a.seen_at && a.room_id === id).map((a) => a.id);
  const unseenKey = unseenHere.join(",");
  useEffect(() => {
    if (unseenHere.length) markSeen(unseenHere);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unseenKey, markSeen]);

  const members: Agent[] = useMemo(
    () => (group?.members ?? []).map((m) => agents.find((a) => a.id === m)).filter((a): a is Agent => !!a),
    [group, agents],
  );
  const lead = members.find((a) => a.id === group?.lead_agent_id) ?? members[0];
  const tasks = useMemo(() => new Map((data?.tasks ?? []).map((t) => [t.id, t])), [data]);
  const running = (data?.tasks ?? []).filter((t) => t.status === "running");
  // Stop covers the whole group (its workspaces too): the server counts what's open there; the chat's own tasks count at once.
  const [openTurns, setOpenTurns] = useState(0);
  useEffect(() => {
    let alive = true;
    const load = () => api.group(id).then((g) => alive && setOpenTurns(g.openTurns)).catch(() => {});
    load();
    // A burst of task events makes one request, a second after the last.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = subscribe((e) => { if (e.type === "task.updated") { clearTimeout(timer); timer = setTimeout(load, 1000); } });
    return () => { alive = false; clearTimeout(timer); off(); };
  }, [id, subscribe]);
  const stoppable = Math.max(openTurns, (data?.tasks ?? []).filter((t) => t.status === "running" || t.status === "queued").length);
  const groupProgress = useMemo(() => Object.values(progress ?? {}).filter((x) => x.group_id === id || x.root_id === id), [progress, id]);

  const memberRows: MemberRow[] = useMemo(() => members.map((a) => {
    const mine = (data?.tasks ?? []).filter((t) => t.agent_id === a.id);
    const run = mine.find((t) => t.status === "running");
    const queued = mine.some((t) => t.status === "queued");
    const pr = groupProgress.find((x) => x.agent_id === a.id);
    return {
      id: a.id, name: a.name, role: a.title || "Agent", color: a.color, lead: a.id === lead?.id,
      badge: run ? "working" : queued ? "queued" : a.status === "error" ? "error" : a.status === "limited" ? "limited" : "idle",
      current: pr?.activity ?? (run ? run.title ?? "Replying" : null),
    };
  }), [members, data, groupProgress, lead]);

  const liveEntries: LiveEntry[] = useMemo(() => {
    if (progress) return groupProgress.map((x) => entryFromProgress(x, nameOf(x.agent_id) ?? "agent", colorOf(x.agent_id)));
    return running.map((t) => entryFromTask(t, data?.steps ?? [], nameOf(t.agent_id) ?? "agent", colorOf(t.agent_id)));
  }, [progress, groupProgress, running, data, nameOf, colorOf]);

  const rows: Row[] = useMemo(() => {
    if (!data) return [];
    const replied = new Set(data.messages.map((m) => m.task_id).filter(Boolean));
    const pending = data.tasks.filter((t) => (t.status === "running" || t.status === "queued") && !replied.has(t.id));
    const list: Row[] = [
      ...data.messages.filter((m) => !filter || m.author === filter).map((m) => ({ kind: "msg" as const, id: m.id, m })),
      ...pending.filter((t) => !filter || t.agent_id === filter).map((t) => ({ kind: "pending" as const, id: `p-${t.id}`, t })),
    ];
    return list.reverse();
  }, [data, filter]);

  const stopAll = useCallback(() => {
    showDialog("Stop?", `Stop everything in this group (${stoppable} running or queued)?`, [
      { text: "Cancel", style: "cancel" },
      { text: "Stop", style: "destructive", onPress: () => { api.stopRoom(id).catch((e: unknown) => showDialog("Couldn't stop", e instanceof Error ? e.message : "")); } },
    ]);
  }, [running, stoppable]);

  useLayoutEffect(() => {
    navigation.setOptions({
      title: group ? `#${group.name}` : route.params.title ? `#${route.params.title}` : "Group",
      headerRight: () => (
        <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
          {memberRows.length > 0 && <MemberStack members={memberRows} onPress={() => setSheet(true)} />}
          {group && <PauseControl group={group} />}
          {stoppable > 0 && <Button small variant="danger" label="Stop" onPress={stopAll} />}
        </View>
      ),
    });
  }, [navigation, group, route.params.title, memberRows, stoppable, stopAll]);

  if (loaded && !group) return <Screen style={{ padding: 16 }}><ErrorBox text="This group doesn't exist any more." /></Screen>;
  if (!group) return <Screen style={{ justifyContent: "center" }}><ActivityIndicator color={p.muted} /></Screen>;
  const filtered = filter ? members.find((a) => a.id === filter) : undefined;

  return (
    <Screen>
      <View style={st.tabs}>
        <Segmented value={tab} onChange={setTab} options={[{ key: "chat", label: "Conversation" }, ...(tdTab ? [{ key: "todos" as const, label: tdTab.label, a11y: tdTab.a11y }] : []), ...(rmTab ? [{ key: "roadmaps" as const, label: rmTab.label, a11y: rmTab.a11y }] : []), { key: "docs", label: "Documents" }]} />
      </View>
      {tab === "todos" ? (
        <TodosPanel todos={td.todos}
          onShow={(t) => { setTab("chat"); setTimeout(() => t.message_id && chat.current?.scrollToId(t.message_id), 300); }}
          onReply={(t) => {
            if (t.message_id) setReply({ id: t.message_id, author: t.requested_by?.name ?? "agent", excerpt: excerptOf(t.title.replace(/^.*? asks: /s, "")) });
            setTab("chat"); setTimeout(() => t.message_id && chat.current?.scrollToId(t.message_id), 300);
          }} />
      ) : tab === "roadmaps" && leadId ? (
        <RoadmapPanel instanceId={leadId} />
      ) : tab === "docs" ? (
        <DocumentsList load={() => api.groupDocuments(group.id)} nameOf={nameOf}
          onOpen={(d) => navigation.navigate("Doc", { path: d.path, name: d.name })} empty="No documents from this group yet." />
      ) : (
        <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }} keyboardVerticalOffset={headerHeight}>
          {filtered && <FilterChip name={filtered.name} onClear={() => setFilter(null)} />}
          {error && !data && <View style={{ padding: 16 }}><ErrorBox text={error} /></View>}
          {!data && !error ? <ActivityIndicator style={{ flex: 1 }} color={p.muted} /> : (
            <ChatList
              ref={chat}
              data={rows}
              isMessage={isMessage}
              isMine={isMine}
              resetKey={filter}
              footer={<Intro group={group} lead={lead} />}
              renderItem={({ item }) => {
                if (item.kind === "pending") {
                  const t = item.t;
                  const steps = (data?.steps ?? []).filter((s) => s.task_id === t.id);
                  const last = steps[steps.length - 1];
                  const name = nameOf(t.agent_id) ?? "agent";
                  if (t.status === "queued") return <T muted size={13} style={{ textAlign: "center" }}>{name} {group?.pausedAt ? "replies when you resume" : "is up next"}</T>;
                  return (
                    <View style={st.msg}>
                      <Meta name={name} color={colorOf(t.agent_id)} note="replying…" />
                      {last && <T muted size={13} numberOfLines={2}>{last.summary || last.name}</T>}
                      {live[t.id] ? <Markdown text={live[t.id]} /> : <ActivityIndicator color={p.muted} style={{ alignSelf: "flex-start" }} />}
                    </View>
                  );
                }
                const m = item.m;
                if (m.author === "system") return <T muted size={13} style={{ textAlign: "center" }}>{m.content.replace(/\[([^\]]*)\]\(#\/work\/[\w-]+\)/, "$1")}</T>;
                if (CARD_TITLE[m.author]) {
                  // Cards (the content is the card's id) aren't built for the phone yet: say what it is and where to act on it.
                  return (
                    <View style={[st.msg, { backgroundColor: p.surface2, borderRadius: 12, padding: 10 }]}>
                      <T weight="600" size={14}>{CARD_TITLE[m.author]}</T>
                      <T muted size={13}>Open it in the web portal to see it or answer it.</T>
                    </View>
                  );
                }
                const mine = m.author === "user";
                const task = m.task_id ? tasks.get(m.task_id) : undefined;
                const author = mine ? "You" : nameOf(m.author) ?? "Deleted agent";
                return (
                  <Replyable api={canReply(m.author) ? replyApi : undefined} id={m.id} author={author} content={m.content}>
                    {(a11y) => (
                    <View style={[st.msg, mine && { backgroundColor: p.surface2, borderRadius: 12, padding: 10 }]}>
                      <Meta name={author} color={mine ? undefined : colorOf(m.author)} a11y={a11y}
                        note={!mine && m.author === group.lead_agent_id ? "lead" : undefined} time={m.created_at} />
                      <QuoteChip m={m} api={replyApi} />
                      {mine ? <T selectable>{m.content}</T> : <Markdown text={m.content} />}
                      {task?.status === "failed" && <T size={13} style={{ color: p.bad }}>✕ {task.error ?? "Failed"}</T>}
                    </View>
                    )}
                  </Replyable>
                );
              }}
            />
          )}
          {group.pausedAt && (
            <View style={[st.paused, { backgroundColor: p.surface2, borderWidth: 1, borderColor: p.warn, gap: 6 }]} accessibilityRole="summary">
              <T size={13} weight="600" style={{ color: p.warn }}>#{group.name} is paused.</T>
              <T size={13} muted>Replies, workspace work, routines and wake-ups wait until you resume.</T>
              <Button label="Resume" busy={resuming} onPress={() => {
                setResuming(true);
                api.resumeGroup(group.id).catch((e: unknown) => showDialog("Couldn't do that", e instanceof Error ? e.message : "")).finally(() => setResuming(false));
              }} />
            </View>
          )}
          {group.paused && !group.pausedAt && (
            <View style={[st.paused, { backgroundColor: p.surface2 }]}>
              <T size={13} muted>Paused after {group.turnLimit} agent replies since your last message, so agents can't loop without you. Send a message to continue.</T>
            </View>
          )}
          <LiveBars entries={liveEntries} steps={data?.steps ?? []} />
          <GroupComposer group={group} members={members} lead={lead} onSent={() => chat.current?.scrollToBottom()}
            reply={reply} onReplyDone={() => setReply(null)} onShowReply={replyApi.jump} />
        </KeyboardAvoidingView>
      )}
      <MembersSheet visible={sheet} members={memberRows} filter={filter}
        onFilter={(f) => { setFilter(f); setTab("chat"); }} onClose={() => setSheet(false)} />
    </Screen>
  );
}

function Intro({ group, lead }: { group: Group; lead?: Agent }) {
  const p = usePalette();
  // Connected departments (departments.ts): other groups whose leads work with this one's.
  const [depts, setDepts] = useState<{ names: string[]; open: number } | null>(null);
  useEffect(() => {
    api.departments(group.id).then((d) => setDepts({
      names: d.connections.map((c) => c.group.name),
      open: d.requests.filter((r) => r.status === "open" || r.status === "accepted").length,
    })).catch(() => setDepts(null));
  }, [group.id]);
  return (
    <View style={[st.intro, { borderColor: p.border }]}>
      <T weight="600">#{group.name}</T>
      {!!group.purpose && <T muted size={13}>{group.purpose}</T>}
      <T muted size={12}>
        @mention members to bring them in, or @everyone for all of them; a message without a mention goes to the lead{lead ? ` (${lead.name})` : ""}.
      </T>
      {depts && depts.names.length > 0 && (
        <T muted size={12}>
          Connected departments: {depts.names.map((n) => `#${n}`).join(", ")}{depts.open ? ` · ${depts.open} open request${depts.open > 1 ? "s" : ""}` : ""}
        </T>
      )}
    </View>
  );
}

function Meta({ name, color, note, time, a11y }: { name: string; color?: string; note?: string; time?: string; a11y?: ReplyA11y }) {
  const p = usePalette();
  return (
    <View style={st.meta} {...a11y}>
      {color ? <Avatar name={name} color={color} size={18} /> : null}
      <T weight="600" size={14}>{name}</T>
      {note && <T muted size={12}>· {note}</T>}
      {time && <Text style={{ color: p.muted, fontSize: 12, marginLeft: "auto" }}>{relTime(time)}</Text>}
    </View>
  );
}

function GroupComposer({ group, members, lead, onSent, reply, onReplyDone, onShowReply }: {
  group: Group; members: Agent[]; lead?: Agent; onSent: () => void;
  reply: ReplyTarget | null; onReplyDone: () => void; onShowReply: (id: string, author?: string) => void;
}) {
  const p = usePalette();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const att = useAttachments();
  const voice = useVoice({ purpose: "message", agentId: lead?.id, setText });
  const can = (!!text.trim() || att.paths.length > 0) && !att.uploading && !busy && !voice.busy;

  // @mention picker: suggest members while typing "@na…".
  const partial = text.match(/@([A-Za-z0-9_-]*)$/)?.[1];
  const suggestions = partial === undefined ? [] : members.filter((a) => a.slug.startsWith(partial.toLowerCase())).slice(0, 6);
  const pick = (a: Agent) => setText((t) => t.replace(/@([A-Za-z0-9_-]*)$/, `@${a.slug} `));
  // @everyone brings in every member (the owner's only).
  const everyone = partial !== undefined && members.length > 1 && "everyone".startsWith(partial.toLowerCase());

  const send = async () => {
    const v = text.trim();
    if (!can) return;
    setBusy(true);
    setError(null);
    try {
      await api.send(group.id, v, att.paths, reply?.id);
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

  const mentions = (suggestions.length > 0 || everyone) && !voice.busy ? (
    <ScrollView horizontal keyboardShouldPersistTaps="always" showsHorizontalScrollIndicator={false}
      contentContainerStyle={{ gap: 6, paddingVertical: 4, paddingHorizontal: 4 }}>
      {everyone && (
        <Pressable onPress={() => setText((t) => t.replace(/@([A-Za-z0-9_-]*)$/, "@everyone "))} accessibilityRole="button" accessibilityLabel="Mention everyone"
          style={[st.suggest, { backgroundColor: p.surface, borderColor: p.border }]}>
          <T size={14}>@everyone</T><T muted size={12}>{members.length}</T>
        </Pressable>
      )}
      {suggestions.map((a) => (
        <Pressable key={a.id} onPress={() => pick(a)} accessibilityRole="button" accessibilityLabel={`Mention ${a.name}`}
          style={[st.suggest, { backgroundColor: p.surface, borderColor: p.border }]}>
          <Avatar name={a.name} color={a.color} size={18} />
          <T size={14}>@{a.slug}</T>
        </Pressable>
      ))}
    </ScrollView>
  ) : null;

  return (
    <Composer text={text} setText={setText} att={att} voice={voice} onSend={send} busy={busy} error={error} above={mentions}
      placeholder={group.pausedAt ? "Paused: agents reply when you resume" : `Message #${group.name} — @ to mention`} inputLabel={`Message #${group.name}. Type @ to mention a member`}
      sendLabel={`Send to #${group.name}`}
      reply={reply ? { target: reply, onCancel: onReplyDone, onPress: () => onShowReply(reply.id, reply.author) } : null} />
  );
}

const st = StyleSheet.create({
  tabs: { paddingHorizontal: 14, paddingTop: 8, paddingBottom: 4 },
  msg: { gap: 4 },
  meta: { flexDirection: "row", alignItems: "center", gap: 6 },
  intro: { borderBottomWidth: StyleSheet.hairlineWidth, paddingBottom: 10, marginBottom: 4, gap: 4 },
  paused: { marginHorizontal: 10, marginBottom: 6, padding: 10, borderRadius: 10 },
  suggest: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 12, minHeight: 36, borderRadius: 18, borderWidth: StyleSheet.hairlineWidth },
});
