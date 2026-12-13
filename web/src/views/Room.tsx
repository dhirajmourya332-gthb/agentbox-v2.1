import { TagEditor, useWorkTags } from "../components/Tags.tsx";
import { ScrollToBottom } from "../components/ScrollToBottom.tsx";
import { CARD_AUTHORS, CardMessage } from "../components/CardMessage.tsx";
import { RoadmapStrip, RoadmapsButton, RoadmapsCount, RoadmapsSection } from "../components/Roadmap.tsx";
import { HostedList, HostedStrip, useHosted } from "../components/Hosted.tsx";
import { NotesTab, SaveSelection, useNotes } from "../components/Notes.tsx";
import { LinkWorkButton } from "../components/LinkedWork.tsx";
import { ShareButton } from "../components/Share.tsx";
import { AttachButton, AttachmentStrip, useAttachments } from "../components/Attachments.tsx";
import { MicButton, VoiceStatus, useVoice } from "../components/Voice.tsx";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, type DocumentInfo, type InstanceSummary, type Message, type RoomView, type Step, type Task } from "../api.ts";
import { useStore } from "../store.tsx";
import { ResumeGroupButton } from "../components/Controls.tsx";
import { Avatar, Icon, Markdown, Spinner, StatusGlyph, relTime, useEscToStop } from "../components/ui.tsx";
import { WorkLog } from "./AgentChat.tsx";
import { DocumentReader } from "./Documents.tsx";
import { TodosButton, TodosCount, TodosTab, todosTabName, useTodos, TAB_LABEL } from "../components/Todos.tsx";
import type { Todo } from "../api.ts";
import { QuoteChip, ReplyBar, ReplyButton, ReplyProvider, jumpTo, useReplyTarget, type ReplyTarget } from "../components/Reply.tsx";
import { onFocusRequest, requestFocus, scrollToLatest, useFocusMessage } from "../components/focusMessage.ts";
import { LiveBar, useSeenRoom } from "../components/Live.tsx";
import { OlderButton, useOlderPages, type Older } from "../components/olderPages.tsx";
import { applyRoomEvent, prependOlder, refetched } from "../roomLive.ts";

/**
 * A task room: a task and every task it started, as one timeline. Each entry says which task it
 * belongs to; chips filter by task. The composer talks to the room's lead task.
 */
export function Room({ id, msg }: { id: string; msg?: string }) {
  const { work, onEvent, progress, connected, groups } = useStore();
  useSeenRoom(id);
  const [view, setView] = useState<RoomView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<string | null>(null);
  const [showFilter, setShowFilter] = useState(() => { try { return localStorage.getItem("room.filters") !== "closed"; } catch { return true; } });
  const toggleFilter = () => {
    const next = !showFilter;
    setShowFilter(next);
    try { localStorage.setItem("room.filters", next ? "open" : "closed"); } catch { /* fine without it */ }
  };
  const [panel, setPanel] = useState(true);
  const [panelTab, setPanelTab] = useState<RoomTab>("tasks");
  const [reply, setReply] = useReplyTarget(id);
  const todos = useTodos({ room: id });

  // The room is fetched once and kept current from live events (roomLive.ts). It's fetched again only
  // when its membership changes (a task added or retired), and then debounced, or when the page comes back.
  const memberKey = [...work.live, ...work.done].find((w) => w.root.id === id)?.members.map((m) => m.id).join(",") ?? "";
  const [reload, setReload] = useState(0);
  const viewRef = useRef<RoomView | null>(null);
  viewRef.current = view;
  useEffect(() => {
    const bump = () => { if (document.visibilityState === "visible") setReload((n) => n + 1); };
    const onShow = (e: PageTransitionEvent) => { if (e.persisted) setReload((n) => n + 1); };
    window.addEventListener("pageshow", onShow);
    document.addEventListener("visibilitychange", bump);
    return () => { window.removeEventListener("pageshow", onShow); document.removeEventListener("visibilitychange", bump); };
  }, []);
  // Events missed while the socket was down: fetch again once it's back.
  const wasConnected = useRef(connected);
  useEffect(() => {
    // (Not while the first load is still running: that load is already current.)
    if (connected && !wasConnected.current && viewRef.current) setReload((n) => n + 1);
    wasConnected.current = connected;
  }, [connected]);
  const lastMembers = useRef(memberKey);
  useEffect(() => {
    if (lastMembers.current === memberKey) return;
    lastMembers.current = memberKey;
    // Only when the Work list's members really differ from the ones we hold (it also fills in after the room opens).
    const differs = () => [...(viewRef.current?.members ?? []).map((m) => m.id)].sort().join(",") !== memberKey.split(",").filter(Boolean).sort().join(",");
    const t = setTimeout(() => { if (memberKey && differs()) setReload((n) => n + 1); }, 1500);
    return () => clearTimeout(t);
  }, [memberKey]);
  // One request at a time: a new load (or leaving the room) aborts the one in flight. A big room can
  // take many seconds, so the deadline is long; a network error is retried, a deadline is not.
  useEffect(() => {
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // With a room already on screen a failed refresh is quiet: keep what we have.
    const fail = (msg: string) => { if (viewRef.current) console.warn("Room refresh failed:", msg); else setError(msg); };
    const load = (attempt: number) => {
      const deadline = setTimeout(() => ctl.abort("deadline"), 45000);
      api.room(id, ctl.signal).then((v) => {
        clearTimeout(deadline);
        setView((prev) => refetched(prev, v)); setError(null);
      }).catch((e) => {
        clearTimeout(deadline);
        if (ctl.signal.aborted && ctl.signal.reason !== "deadline") return; // replaced or left
        if (ctl.signal.reason === "deadline") return fail("Couldn't load this room (the server took too long). Reload to try again.");
        // A 404 won't get better; a network error might.
        if (e?.status === 404 || attempt >= 2) fail(e.message);
        else timer = setTimeout(() => load(attempt + 1), 1000 * (attempt + 1));
      });
    };
    load(0);
    return () => { ctl.abort("replaced"); clearTimeout(timer); };
  }, [id, reload]);
  // Older messages: a page above the ones shown (scrolling up), or back to a given message (a jump to it).
  // One load at a time; the cursor read when it starts is the oldest message held.
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState(false);
  const olderBusy = useRef(false);
  const loadOlder = async (to?: string) => {
    const cur = viewRef.current;
    if (!cur || olderBusy.current || (!cur.has_more && !to)) return;
    olderBusy.current = true; setLoadingOlder(true); setOlderError(false);
    try {
      const page = await api.roomMessages(id, { before: cur.cursor, to });
      setView((v) => (v && v.root.id === id ? prependOlder(v, page) : v));
    } catch (e: any) { console.warn("Couldn't load earlier messages:", e?.message); setOlderError(true); }
    olderBusy.current = false; setLoadingOlder(false);
  };
  // Show a message that isn't loaded yet (Show in chat, a reply's quote, a roadmap link, #/work/<id>/m/<msg>):
  // load back to it, then ask the timeline to scroll there.
  const showMessage = (mid: string) => {
    const cur = viewRef.current;
    if (!mid || !cur || cur.messages.some((m) => m.id === mid) || !cur.has_more) return;
    loadOlder(mid).then(() => requestFocus(mid));
  };
  const showRef = useRef(showMessage);
  showRef.current = showMessage;
  useEffect(() => onFocusRequest((mid) => showRef.current(mid)), []);
  useEffect(() => { if (view && msg) showRef.current(msg); }, [!!view, msg]);
  // A member filter can hide a whole page: keep loading until a few of that member's entries show.
  const filterShown = filter ? (view?.messages ?? []).filter((m) => byThread.get(m.thread_id) === filter || m.author === filter).length : 0;
  useEffect(() => { if (filter && view?.has_more && !loadingOlder && !olderError && filterShown < 15) loadOlder(); }, [filter, filterShown, view?.has_more, loadingOlder, olderError]);
  // Live events patch the loaded room.
  useEffect(() => onEvent((e) => setView((v) => (v ? applyRoomEvent(v, e) : v))), [onEvent, id]);

  // Members come with their live status from the Work list (which the server keeps current).
  const workMembers = useMemo(() => new Map([...work.live, ...work.done].find((w) => w.root.id === id)?.members.map((m) => [m.id, m]) ?? []), [work, id]);
  const members = useMemo(() => (view?.members ?? []).map((m) => workMembers.get(m.id) ?? m), [view, workMembers]);
  const byThread = useMemo(() => new Map((view?.threads ?? []).map((t) => [t.id, t.agent_id])), [view]);
  const member = (instanceId: string | undefined) => members.find((m) => m.id === instanceId);

  const merged = useMemo(() => ({ msgs: view?.messages ?? [], tasks: view?.tasks ?? [], steps: view?.steps ?? [] }), [view]);
  const taskById = useMemo(() => new Map(merged.tasks.map((t) => [t.id, t])), [merged]);
  const running = merged.tasks.filter((t) => t.status === "running");
  const stoppable = merged.tasks.some((t) => t.status === "running" || t.status === "queued");
  const stopRoom = () => { api.stopRoom(id).catch(() => {}); };
  useEscToStop(stoppable, stopRoom);
  const listedTags = useWorkTags(view?.root.id);

  if (error) return <div className="page"><div className="page-inner"><div className="error-box">{error}</div></div></div>;
  if (!view) return <div className="page"><div className="page-inner"><Spinner /></div></div>;
  const root = { ...view.root, ...workMembers.get(view.root.id) };
  const done = !!root.retired_at;
  const pausedGroup = groups.find((g) => g.pausedAt && root.created_by === `glead:${g.id}`);
  const rootThread = view.threads.find((t) => t.agent_id === root.id && t.kind === "dm")?.id;
  const replied = new Set(merged.msgs.map((m) => m.task_id).filter(Boolean));
  const pending = merged.tasks.filter((t) => (t.status === "running" || t.status === "queued") && !replied.has(t.id));
  // An entry belongs to the task whose conversation it's in, and also to the task that wrote it.
  const visible = (...ids: (string | undefined)[]) => !filter || ids.includes(filter);

  return (
    <>
      <section className="chat room" aria-label={`Task room: ${root.label}`}>
        <header className="chat-head">
          <span className="room-mark" aria-hidden="true"><Icon name="room" size={18} /></span>
          <div className="who" style={{ minWidth: 0 }}>
            <strong>{root.label ?? root.name}</strong>
            <span>Task room · {members.length} task{members.length === 1 ? "" : "s"} · led by {root.name}</span>
            <TagEditor workId={root.id} tags={listedTags ?? root.tags ?? []} />
          </div>
          <div className="actions">
            {stoppable && (
              <button className="btn sm danger" onClick={stopRoom} title="Stop everything running here (Esc)">
                <Icon name="stop" size={14} />Stop
              </button>
            )}
            <TodosButton n={todos.todos?.length} onClick={() => {
              setPanelTab("todos"); setPanel(true);
              setTimeout(() => document.querySelector<HTMLElement>(".panel [data-show]")?.focus(), 0);
            }} />
            <RoadmapsButton instanceId={root.id} pressed={panel && panelTab === "roadmaps"}
              onClick={() => { setPanelTab("roadmaps"); setPanel(!(panel && panelTab === "roadmaps")); }} />
            <LinkWorkButton instanceId={root.id} readOnly={done} />
            {!done && <ShareButton roomId={root.id} />}
            <RoomLifecycle root={root} />
            <button className="icon-btn" aria-pressed={panel} aria-label="Room details" onClick={() => setPanel(!panel)}><Icon name="panel" /></button>
          </div>
        </header>
        {pausedGroup && (
          <div className="paused-bar" role="status">
            <span><Icon name="pause" size={14} /> Its group #{pausedGroup.name} is paused, so nothing here runs until you resume it.</span>
            <ResumeGroupButton group={pausedGroup} label="Resume group" />
            <a className="link-button" href={`#/groups/${pausedGroup.id}`}>Open #{pausedGroup.name}</a>
          </div>
        )}
        <RoadmapStrip instanceId={root.id} onOpenRoadmaps={() => { setPanelTab("roadmaps"); setPanel(true); }} />
        <HostedStrip roomId={root.id} />

        <nav className={`room-filter${showFilter ? "" : " collapsed"}`} aria-label="Show">
          <button className="room-filter-toggle" aria-expanded={showFilter} onClick={toggleFilter}
            title={showFilter ? "Hide the task filter" : "Show the task filter"}>
            <span className={`chev${showFilter ? " open" : ""}`}><Icon name="chevron" size={10} /></span>
            Show{!showFilter && <>: <strong>{filter ? (members.find((m) => m.id === filter)?.label ?? "one task") : "all tasks"}</strong></>}
          </button>
          {!showFilter && filter && (
            <button className="link-button" onClick={() => setFilter(null)}>Show all</button>
          )}
          {showFilter && <button className="pill" aria-pressed={!filter} onClick={() => setFilter(null)}>All</button>}
          {showFilter && members.map((m) => (
            <button key={m.id} className="pill" aria-pressed={filter === m.id} onClick={() => setFilter(filter === m.id ? null : m.id)} title={m.name}>
              <span className={`glyph ${m.status === "done" ? "" : m.status}`} />{m.label ?? m.name}
            </button>
          ))}
        </nav>

        <ReplyProvider arm={setReply} has={(mid) => merged.msgs.some((m) => m.id === mid) || !!view.has_more}
          jump={(mid) => { setFilter(null); jumpTo(mid); }}>
          <RoomTimeline focus={msg} older={{ has: view.has_more, loading: loadingOlder, load: () => loadOlder(), first: view.messages[0]?.id, count: view.messages.length, error: olderError, start: view.messages[0]?.created_at, noun: "room" }}
            last={view.messages.at(-1)?.id}>
            <TimelineEntries msgs={merged.msgs} pending={pending} steps={merged.steps} members={members} byThread={byThread} paused={!!pausedGroup}
              taskById={taskById} visible={visible} />
          </RoomTimeline>
        </ReplyProvider>

        <LiveBar
          items={Object.values(progress).filter((p) => p.root_id === id && visible(p.agent_id))}
          taskOf={(tid) => taskById.get(tid)}
          stepsOf={(tid) => merged.steps.filter((s) => s.task_id === tid)}
          labelOf={members.length > 1 ? (aid) => member(aid)?.label : undefined}
        />

        {!done && rootThread && <RoomComposer threadId={rootThread} lead={root} reply={reply} onReplyDone={() => setReply(null)} onShow={(mid) => { setFilter(null); jumpTo(mid); }} />}
        {done && <p className="composer-hint" style={{ padding: "12px 24px 20px", margin: 0, maxWidth: "none", textAlign: "center" }}>This task room is done; its history stays readable.</p>}
      </section>
      {panel && <RoomPanel id={id} todos={todos} onShowTodo={(t) => { setFilter(null); jumpTo(t.message_id ?? ""); }} tab={panelTab} setTab={setPanelTab} members={members} workspace={view.workspace} onClose={() => setPanel(false)} />}
      <SaveSelection instanceId={id} />
    </>
  );
}

/**
 * The entries of a room-style timeline (task rooms, routine runs): messages from several
 * instances' conversations merged by time, then what's still pending (queued, or running without
 * live progress).
 */
export function TimelineEntries({ msgs, pending, steps, members, byThread, taskById, visible = () => true, empty = "Nothing here yet.", paused = false }: {
  msgs: Message[]; pending: Task[]; steps: Step[]; members: InstanceSummary[];
  byThread: Map<string, string>; taskById: Map<string, Task>;
  visible?: (...ids: (string | undefined)[]) => boolean; empty?: string;
  /** The room's group is paused: queued work waits for the owner. */
  paused?: boolean;
}) {
  const { live, everyone, progress } = useStore();
  const member = (instanceId: string | undefined) => members.find((m) => m.id === instanceId);
  return (
    <>
          {msgs.length === 0 && pending.length === 0 && <p className="hint" style={{ textAlign: "center" }}>{empty}</p>}
          {msgs.map((m) => {
            const inst = member(byThread.get(m.thread_id));
            const from = m.author !== inst?.id ? member(m.author) : undefined;
            if (!visible(inst?.id, from?.id)) return null;
            if (m.author === "system") return <p key={m.id} className="system-note">{inst ? `${inst.label ?? inst.name}: ` : ""}{m.content}</p>;
            if (CARD_AUTHORS.includes(m.author)) return <CardMessage key={m.id} messageId={m.id} author={m.author} id={m.content} />;
            const task = m.task_id ? taskById.get(m.task_id) : undefined;
            const isReply = !!task && task.agent_id === m.author;
            const author = m.author === "user" ? null : everyone.find((a) => a.id === m.author);
            // A guest the owner shared this work with (shares.ts): "guest:<name>".
            const guest = m.author.startsWith("guest:") ? m.author.slice(6) : null;
            return (
              <div key={m.id} className="msg" id={`msg-${m.id}`} tabIndex={-1} data-msg-id={m.id} data-author={m.author}>
                {m.author === "user"
                  ? <span className="avatar you-avatar" style={{ width: 28, height: 28, fontSize: 12 }} aria-hidden="true">You</span>
                  : guest ? <span className="avatar you-avatar guest-avatar" style={{ width: 28, height: 28, fontSize: 12 }} aria-hidden="true">{guest.slice(0, 1).toUpperCase()}</span>
                  : <Avatar name={author?.name ?? "?"} color={author?.color ?? "var(--muted)"} size={28} />}
                <div style={{ minWidth: 0 }}>
                  <div className="msg-meta">
                    <strong>{m.author === "user" ? "You" : guest ? guest : author?.name ?? (m.author === "routine" ? "Routine" : "agent")}</strong>
                    {guest && <span className="tag">guest</span>}
                    {from && <><a className="room-tag" href={`#/agents/${from.id}`} title={`Open ${from.label}`}>{from.label ?? from.name}</a><span className="hint">→</span></>}
                    {inst && <a className="room-tag" href={`#/agents/${inst.id}`} title={`Open ${inst.label}`}>{inst.label ?? inst.name}</a>}
                    {!isReply && task?.source === "agent" && <span className="hint">handed off</span>}
                    {!isReply && task?.source === "result" && <span className="hint">reported back</span>}
                    <time dateTime={m.created_at}>{relTime(m.created_at)}</time>
                    <ReplyButton id={m.id} author={m.author === "user" ? "You" : guest ? `${guest} (guest)` : author?.name ?? "agent"} content={m.content} />
                  </div>
                  <QuoteChip message={m} />
                  {isReply && task && <WorkLog task={task} steps={steps.filter((s) => s.task_id === task.id)} />}
                  <div className={!isReply && task && task.source !== "user" ? "handoff" : undefined}>
                    <Markdown text={m.content} home={author?.home} />
                  </div>
                </div>
              </div>
            );
          })}
          {pending.map((t) => {
            const inst = member(t.agent_id);
            if (!inst || !visible(inst.id)) return null;
            const a = everyone.find((x) => x.id === t.agent_id);
            // A working task's status lives in the bar below; here only its reply as it's written.
            if (t.status === "running" && progress[t.id] && !live[t.id]) return null;
            const tracked = t.status === "running" && !!progress[t.id];
            return (
              <div key={t.id} className="msg">
                <Avatar name={a?.name ?? "?"} color={a?.color ?? "var(--muted)"} size={28} />
                <div style={{ minWidth: 0 }}>
                  <div className="msg-meta">
                    <strong>{a?.name}</strong>
                    <span className="room-tag">{inst.label ?? inst.name}</span>
                    <span className="hint">{t.status === "queued" ? (paused ? "replies when you resume" : "up next") : tracked ? "writing…" : "working…"}</span>
                  </div>
                  {t.status === "running" && !tracked && <WorkLog task={t} steps={steps.filter((s) => s.task_id === t.id)} />}
                  {t.status === "running" && (live[t.id] ? <Markdown text={live[t.id]} streaming home={a?.home} /> : <p className="msg-note"><Spinner />{t.source === "compact" ? "Compacting context…" : "Thinking…"}</p>)}
                </div>
              </div>
            );
          })}
    </>
  );
}

export function RoomTimeline({ children, focus, older, last }: { children: React.ReactNode; focus?: string; older?: Older; last?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const onScroll = useOlderPages(ref, stick, older);
  useFocusMessage(stick, focus);
  return (
    <div className="timeline" ref={ref} aria-live="polite" aria-relevant="additions" aria-busy={older?.loading || undefined} onScroll={onScroll}>
      <div className="timeline-inner">
        <OlderButton older={older} />
        {children}
      </div>
      <ScrollToBottom scroller={ref} last={last} onJump={() => { stick.current = true; }} />
    </div>
  );
}

function RoomComposer({ threadId, lead, reply, onReplyDone, onShow }: { threadId: string; lead: InstanceSummary; reply: ReplyTarget | null; onReplyDone: () => void; onShow: (id: string) => void }) {
  const [sending, setSending] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [text]);
  useEffect(() => { if (reply) ref.current?.focus(); }, [reply?.id]);
  const att = useAttachments();
  const voice = useVoice({ input: ref, text, setText, purpose: "message", agentId: lead.id });
  const send = async () => {
    const v = text.trim();
    const images = att.paths;
    if ((!v && !images.length) || att.uploading) return;
    setText(""); setError(null); setSending(true);
    try { await api.send(threadId, v, images, reply?.id); att.clear(); onReplyDone(); scrollToLatest(); } catch (e: any) { setError(e.message); setText(v); }
    setSending(false);
  };
  return (
    <div className="composer-wrap">
      <ReplyBar target={reply} onCancel={onReplyDone} onShow={onShow} busy={sending} />
      <AttachmentStrip a={att} />
      <VoiceStatus v={voice} />
      <div className={`composer${att.dragging ? " dropping" : ""}`} {...att.dropProps}>
        <textarea ref={ref} rows={1} value={text} aria-describedby={reply ? "reply-bar-text" : undefined} placeholder={`Message the room's lead (${lead.name})…`} aria-label="Message the room's lead"
          onChange={(e) => setText(e.target.value)} onPaste={att.onPaste}
          onKeyDown={(e) => {
            if (e.key === "Escape" && reply) { e.preventDefault(); onReplyDone(); return; }
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); }
          }} />
        <AttachButton a={att} />
        <MicButton v={voice} />
        <button className="btn primary sm" style={{ minHeight: 34 }} disabled={(!text.trim() && !att.paths.length) || att.uploading} onClick={send} aria-label="Send"><Icon name="send" size={14} /></button>
      </div>
      <p className="composer-hint">{error ? <span style={{ color: "var(--bad)" }}>{error}</span> : att.uploading ? "Uploading…" : <>Goes to {lead.name} ({lead.label}), who coordinates the room · ⏎ send · Esc stops</>}</p>
    </div>
  );
}

/** Done / Done and close while live; "hidden in 24 h: Keep, Close now" once done; "Closed" after a close. */
function RoomLifecycle({ root }: { root: InstanceSummary }) {
  const { work } = useStore();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState<null | "done" | "close">(null);
  const [error, setError] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  const closedText = useRef<HTMLSpanElement>(null);
  // Where focus goes once the room's new state renders (the buttons change with it): "Close now" after Mark done, "Closed" after a close.
  const refocus = useRef<"done" | "closed" | null>(null);
  useEffect(() => { if (confirm) first.current?.focus(); }, [confirm]);
  useEffect(() => {
    if (refocus.current === "closed" && root.closed_at) closedText.current?.focus();
    else if (refocus.current === "done" && root.retired_at && !root.closed_at) trigger.current?.focus();
    else return;
    refocus.current = null;
  }, [root.retired_at, root.closed_at]);
  const dismiss = () => { setConfirm(false); trigger.current?.focus(); };
  const act = async (close: boolean) => {
    setError(null); setBusy(close ? "close" : "done");
    refocus.current = close ? "closed" : "done";
    try { await api.finishTask(root.id, close ? { close: true } : undefined); setConfirm(false); } catch (e: any) { refocus.current = null; setError(e.message); }
    setBusy(null);
  };
  const onKey = (e: React.KeyboardEvent) => { if (e.key === "Escape") dismiss(); };
  const closeButton = (label: string) => (
    <button className="btn sm danger" disabled={!!busy} onClick={() => act(true)}>{busy === "close" ? "Closing…" : label}</button>
  );
  if (root.closed_at) return <span className="hint" ref={closedText} tabIndex={-1}>Closed</span>;
  if (root.retired_at) {
    const hides = work.done.find((w) => w.root.id === root.id)?.hides_at;
    return (
      <div className="popover-anchor" style={{ display: "inline-flex", gap: 8, alignItems: "center" }} onKeyDown={onKey}>
        <span className="hint">{root.kept ? "Kept" : hides ? `Hidden from Work ${relTime(hides)}` : "Done"}</span>
        <button className="btn sm" onClick={() => api.setTaskMeta(root.id, { kept: !root.kept })}>{root.kept ? "Stop keeping" : "Keep"}</button>
        <button ref={trigger} className="btn sm danger" onClick={() => { setError(null); setConfirm(!confirm); }}>Close now</button>
        {confirm && (
          <div className="popover" role="dialog" aria-label="Close task room" aria-describedby="close-room-text">
            <strong>Close this room now?</strong>
            <p className="hint" id="close-room-text">Removes {root.label ?? root.name} from Work and deletes its worktrees now. Uncommitted or unpushed work in them is lost. History stays readable by link.</p>
            {error && <div className="error-box">{error}</div>}
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {closeButton("Close now")}
              <button ref={first} className="btn sm ghost" disabled={!!busy} onClick={dismiss}>Cancel</button>
            </div>
          </div>
        )}
      </div>
    );
  }
  return (
    <div className="popover-anchor" onKeyDown={onKey}>
      <button ref={trigger} className="btn sm" onClick={() => { setError(null); setConfirm(!confirm); }}><Icon name="check" size={14} />Done</button>
      {confirm && (
        <div className="popover" role="dialog" aria-label="Finish task room" aria-describedby="finish-room-text">
          <strong>Mark the whole room done?</strong>
          <div id="finish-room-text">
            <p className="hint">Finishes {root.label ?? root.name} and every task in it. History stays readable by link.</p>
            <p className="hint"><strong>Mark done:</strong> leaves Work after 24 hours unless you keep it.</p>
            <p className="hint"><strong>Mark done and close:</strong> leaves Work now and deletes its worktrees now. Uncommitted or unpushed work in them is lost.</p>
          </div>
          {error && <div className="error-box">{error}</div>}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button ref={first} className="btn sm primary" disabled={!!busy} onClick={() => act(false)}>{busy === "done" ? "Marking done…" : "Mark done"}</button>
            {closeButton("Mark done and close")}
            <button className="btn sm ghost" disabled={!!busy} onClick={dismiss}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
}

type RoomTab = "todos" | "roadmaps" | "tasks" | "documents" | "notes" | "services";
function RoomPanel({ id, todos, onShowTodo, tab, setTab, members, workspace, onClose }: { id: string; todos: ReturnType<typeof useTodos>; onShowTodo: (t: Todo) => void; tab: RoomTab; setTab: (t: RoomTab) => void; members: InstanceSummary[]; workspace: string | null; onClose: () => void }) {
  const hosted = useHosted(id);
  const notes = useNotes(id);
  return (
    <aside className="panel" aria-label="Room details">
      <div className="tabs" role="tablist">
        <button role="tab" aria-selected={tab === "todos"} aria-label={todosTabName(todos.todos?.length)} onClick={() => setTab("todos")}>{TAB_LABEL}<TodosCount n={todos.todos?.length} /></button>
        <button role="tab" aria-selected={tab === "roadmaps"} onClick={() => setTab("roadmaps")}>Roadmaps<RoadmapsCount instanceId={id} /></button>
        <button role="tab" aria-selected={tab === "tasks"} onClick={() => setTab("tasks")}>Tasks</button>
        <button role="tab" aria-selected={tab === "documents"} onClick={() => setTab("documents")}>Documents</button>
        <button role="tab" aria-selected={tab === "notes"} onClick={() => setTab("notes")}>
          Notes{notes?.length ? <span className="tab-count">{notes.length}</span> : null}
        </button>
        <button role="tab" aria-selected={tab === "services"} onClick={() => setTab("services")}>
          Services{hosted?.length ? <span className="tab-count">{hosted.length}</span> : null}
        </button>
        <button className="icon-btn" style={{ marginLeft: "auto", alignSelf: "center" }} aria-label="Close details" onClick={onClose}><Icon name="close" /></button>
      </div>
      <div className="panel-body" role="tabpanel">
        {tab === "todos" && <TodosTab {...todos} noun="room" here={[id]} onShow={onShowTodo} />}
        {tab === "roadmaps" && <RoadmapsSection instanceId={id} place={id} />}
        {tab === "tasks" && workspace && (
          <p className="hint" style={{ margin: 0 }}>Shared folder: <span className="mono">{workspace}</span><br />State, scripts and notes for this work (also in Documents).</p>
        )}
        {tab === "tasks" && (
          <div className="rows">
            {members.map((m) => (
              <a key={m.id} className="row task-line" href={`#/agents/${m.id}`} style={{ paddingLeft: m.parent_instance_id ? 24 : 14 }}>
                {m.status === "done" ? <span className="status"><span className="glyph" style={{ borderColor: "var(--ok)", background: "var(--ok)" }} /></span> : <StatusGlyph status={m.status} />}
                <span className="task-line-main">
                  <span>{m.label ?? m.name}</span>
                  <span className="hint">{m.name}{m.current ? ` · ${m.current}` : m.status === "done" ? " · done" : ""}</span>
                </span>
              </a>
            ))}
          </div>
        )}
        {tab === "documents" && <WorkDocuments load={() => api.roomDocuments(id)} empty="No documents from this room yet." />}
        {tab === "notes" && <NotesTab instanceId={id} />}
        {tab === "services" && <HostedList roomId={id} empty="Nothing hosted in this room. Agents host pages, dashboards and servers here with a link for you." />}
      </div>
    </aside>
  );
}

/** Documents produced by a piece of work (room or group), newest first, with who wrote each. */
export function WorkDocuments({ load, empty }: { load: () => Promise<(DocumentInfo & { author: string | null })[]>; empty: string }) {
  const { everyone } = useStore();
  const [docs, setDocs] = useState<(DocumentInfo & { author: string | null })[] | null>(null);
  const [open, setOpen] = useState<DocumentInfo | null>(null);
  useEffect(() => {
    const go = () => load().then(setDocs).catch(() => setDocs([]));
    go();
    const t = setInterval(go, 15000);
    return () => clearInterval(t);
  }, []);
  if (!docs) return <p className="hint">Loading…</p>;
  if (!docs.length) return <p className="hint">{empty}</p>;
  return (
    <>
      <ul className="doc-list">
        {docs.map((d) => {
          const who = everyone.find((a) => a.id === d.author);
          return (
            <li key={d.path}>
              <button className="doc-row" onClick={() => setOpen(d)} title={d.path}>
                <span className="doc-badge">{d.name.split(".").pop()?.slice(0, 4)}</span>
                <span className="doc-text">
                  <span className="doc-name">{d.name}</span>
                  <span className="hint">{who ? `${who.name} · ` : ""}{relTime(d.modified)}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {open && <DocumentReader doc={open} onClose={() => setOpen(null)} />}
    </>
  );
}
