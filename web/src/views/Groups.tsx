import { PauseControl, ResumeGroupButton } from "../components/Controls.tsx";
import { ScrollToBottom } from "../components/ScrollToBottom.tsx";
import { AttachButton, AttachmentStrip, useAttachments } from "../components/Attachments.tsx";
import { MicButton, VoiceStatus, useVoice } from "../components/Voice.tsx";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { api, type Agent, type Group, type Message, type Step, type Task } from "../api.ts";
import { useStore } from "../store.tsx";
import { go } from "../router.ts";
import { Avatar, Icon, Markdown, Spinner, relTime, useEscToStop } from "../components/ui.tsx";
import { AgentPicker } from "./Skills.tsx";
import { WorkLog } from "./AgentChat.tsx";
import { WorkDocuments } from "./Room.tsx";
import { TodosButton, TodosCount, TodosTab, todosTabName, useTodos, TAB_LABEL } from "../components/Todos.tsx";
import { openMessage } from "../components/focusMessage.ts";
import { QuoteChip, ReplyBar, ReplyButton, ReplyProvider, jumpTo, useReplyTarget, type ReplyTarget } from "../components/Reply.tsx";
import { scrollToLatest, useFocusMessage } from "../components/focusMessage.ts";
import { CARD_AUTHORS, CardMessage } from "../components/CardMessage.tsx";
import { LiveBar, useSeenRoom } from "../components/Live.tsx";

/** A system note; "Workspace [title](#/work/id) needs you: …" (a workspace's card posted here) links to the workspace. */
function SystemText({ text }: { text: string }) {
  const m = text.match(/^(Workspace )\[([^\]]*)\]\((#\/work\/[\w-]+)\)(.*)$/s);
  if (!m) return <>{text}</>;
  return <>{m[1]}<a href={m[3]}>{m[2]}</a>{m[4]}</>;
}

const MENTION = /@([A-Za-z0-9][A-Za-z0-9_-]*)/g;

/** @everyone / @all / @channel bring in every member (the owner's only; server/src/groups.ts). */
const EVERYONE = ["everyone", "all", "channel"];

function mentioned(text: string, members: Agent[]) {
  const out: Agent[] = [];
  for (const m of text.matchAll(MENTION)) {
    if (EVERYONE.includes(m[1].toLowerCase()) && !members.some((x) => x.slug === m[1].toLowerCase())) {
      for (const a of members) if (!out.includes(a)) out.push(a);
      continue;
    }
    const a = members.find((x) => x.slug === m[1].toLowerCase() || x.name.toLowerCase() === m[1].toLowerCase());
    if (a && !out.includes(a)) out.push(a);
  }
  return out;
}

// ---------------------------------------------------------------------------

import { GroupWorkspaceList, useGroupWorkspaces } from "../components/GroupWorkspaces.tsx";
import { RoadmapStrip, RoadmapsButton, RoadmapsCount, RoadmapsSection } from "../components/Roadmap.tsx";
import { LinkWorkButton } from "../components/LinkedWork.tsx";
import { ShareButton } from "../components/Share.tsx";
import { DepartmentsPanel, useDepartments } from "../components/Departments.tsx";

export function GroupChat({ id }: { id: string }) {
  const { groups, agents, everyone, threads, live, loadThread, progress, onEvent } = useStore();
  const group = groups.find((g) => g.id === id);
  const thread = threads[id];
  useSeenRoom(id);
  const [reply, setReply] = useReplyTarget(id);
  useEffect(() => {
    loadThread(id).catch(() => {});
  }, [id, loadThread]);

  const running = thread?.tasks.filter((t) => t.status === "running") ?? [];
  // Stop covers the whole group (its workspaces too), so ask the server how much is open; the chat's own tasks count at once.
  const [open, setOpen] = useState(0);
  useEffect(() => {
    let alive = true;
    const load = () => api.group(id).then((g) => alive && setOpen(g.openTurns)).catch(() => {});
    load();
    // A burst of task events (any group's) makes one request, a second after the last.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = onEvent((e) => { if (e.type === "task.updated") { clearTimeout(timer); timer = setTimeout(load, 1000); } });
    return () => { alive = false; clearTimeout(timer); off(); };
  }, [id, onEvent]);
  const stoppable = open > 0 || !!thread?.tasks.some((t) => t.status === "running" || t.status === "queued");
  const stopGroup = () => { api.stopRoom(id).catch(() => {}); };
  useEscToStop(stoppable, stopGroup);
  const [docs, setDocs] = useState(false);
  const todos = useTodos({ group: id });
  const [side, setSide] = useState<"todos" | "roadmaps" | "workspaces" | "documents" | "departments">("workspaces");
  const depts = useDepartments(id);
  const openReqs = depts?.requests.filter((r) => r.status === "open" || r.status === "accepted").length ?? 0;
  const program = useGroupWorkspaces(id);
  const liveWs = program?.workspaces.filter((w) => w.lead && w.lead.status !== "done").length ?? 0;

  if (!group) return <div className="page"><div className="page-inner"><p className="lede">No such group.</p></div></div>;
  const members = group.members.map((m) => everyone.find((a) => a.id === m)).filter(Boolean) as Agent[];
  const lead = everyone.find((a) => a.id === group.lead_agent_id) ?? members[0];

  return (
    <>
    <section className="chat" aria-label={`Group ${group.name}`}>
      <header className="chat-head">
        <span className="avatar you-avatar" style={{ width: 32, height: 32, fontSize: 16 }} aria-hidden="true">#</span>
        <div className="who">
          <strong>{group.name}</strong>
          <span>{group.purpose || `${members.length} member${members.length === 1 ? "" : "s"}`}</span>
        </div>
        <div className="actions">
          <span className="member-stack" aria-label="Members">
            {members.map((a) => (
              <span key={a.id} className="member" title={`${a.name}${a.id === lead?.id ? " (lead)" : ""}`}>
                <Avatar name={a.name} color={a.color} size={24} />
                {a.id === lead?.id && <span className="lead-star" aria-hidden="true">★</span>}
              </span>
            ))}
          </span>
          <PauseControl group={group} />
          {stoppable && (
            <button className="btn sm danger" onClick={stopGroup} title="Stop (Esc)">
              <Icon name="stop" size={14} />Stop
            </button>
          )}
          <TodosButton n={todos.todos?.length} onClick={() => {
            setSide("todos"); setDocs(true);
            setTimeout(() => document.querySelector<HTMLElement>(".panel [data-show]")?.focus(), 0);
          }} />
          {program?.lead_instance_id && (
            <RoadmapsButton instanceId={program.lead_instance_id} pressed={docs && side === "roadmaps"}
              onClick={() => { setSide("roadmaps"); setDocs(!(docs && side === "roadmaps")); }} />
          )}
          <LinkWorkButton groupId={group.id} />
          <ShareButton roomId={group.id} group />
          <button className="btn sm" aria-pressed={docs && side === "workspaces"} title="Workspaces the group's lead launched"
            onClick={() => { setSide("workspaces"); setDocs(!(docs && side === "workspaces")); }}>
            <Icon name="room" size={14} />Workspaces{liveWs ? <span className="tab-count">{liveWs}</span> : null}
          </button>
          <button className="btn sm" aria-pressed={docs && side === "departments"} title="Departments: other groups connected to this one (they see each other's work, ask each other and hand each other work)"
            onClick={() => { setSide("departments"); setDocs(!(docs && side === "departments")); }}>
            <Icon name="team" size={14} />Departments{depts?.connections.length ? <span className="tab-count">{depts.connections.length}</span> : null}
          </button>
          <button className="icon-btn" aria-pressed={docs && side === "documents"} aria-label="Group documents" title="Documents" onClick={() => { setSide("documents"); setDocs(!(docs && side === "documents")); }}><Icon name="doc" /></button>
          <a className="icon-btn" href={`#/groups/${id}/settings`} aria-label="Group settings" title="Group settings"><Icon name="panel" /></a>
        </div>
      </header>
      {program?.lead_instance_id && <RoadmapStrip instanceId={program.lead_instance_id} onOpenRoadmaps={() => { setSide("roadmaps"); setDocs(true); }} />}

      {thread ? (
        <ReplyProvider arm={setReply} has={(mid) => thread.messages.some((m) => m.id === mid)} jump={jumpTo}>
          <GroupTimeline group={group} members={members} lead={lead} data={thread} live={live} />
        </ReplyProvider>
      ) : <div className="timeline" />}

      <LiveBar
        items={Object.values(progress).filter((p) => p.group_id === id)}
        taskOf={(tid) => thread?.tasks.find((t) => t.id === tid)}
        stepsOf={(tid) => thread?.steps.filter((s) => s.task_id === tid) ?? []}
      />

      {group.pausedAt && (
        <div className="paused-bar" role="status">
          <span>
            <Icon name="pause" size={14} />{" "}
            {running.length > 0
              ? `#${group.name} is paused. ${running.length} running turn${running.length > 1 ? "s are" : " is"} finishing; nothing new starts.`
              : `#${group.name} is paused. Replies, workspace work, routines and wake-ups wait until you resume.`}
          </span>
          <ResumeGroupButton group={group} aria={`Resume #${group.name}`} />
        </div>
      )}
      {group.paused && !group.pausedAt && (
        <div className="paused-bar" role="status">
          Paused after {group.turnLimit} agent replies since your last message, so agents can't loop without you.
          <button className="btn sm" onClick={() => api.continueGroup(id)}>Continue</button>
          <span className="hint">or send a message</span>
        </div>
      )}
      <GroupComposer group={group} members={members} lead={lead} reply={reply} onReplyDone={() => setReply(null)} />
    </section>
    {docs && (
      <aside className="panel" aria-label="Group details">
        <div className="tabs" role="tablist">
          <button role="tab" aria-selected={side === "todos"} aria-label={todosTabName(todos.todos?.length)} onClick={() => setSide("todos")}>{TAB_LABEL}<TodosCount n={todos.todos?.length} /></button>
          {program?.lead_instance_id && (
            <button role="tab" aria-selected={side === "roadmaps"} onClick={() => setSide("roadmaps")}>
              Roadmaps<RoadmapsCount instanceId={program.lead_instance_id} />
            </button>
          )}
          <button role="tab" aria-selected={side === "workspaces"} onClick={() => setSide("workspaces")}>
            Workspaces{liveWs ? <span className="tab-count">{liveWs}</span> : null}
          </button>
          <button role="tab" aria-selected={side === "departments"} onClick={() => setSide("departments")}>
            Departments{openReqs ? <span className="tab-count">{openReqs}</span> : null}
          </button>
          <button role="tab" aria-selected={side === "documents"} onClick={() => setSide("documents")}>Documents</button>
          <button className="icon-btn" style={{ marginLeft: "auto", alignSelf: "center" }} aria-label="Close" onClick={() => setDocs(false)}><Icon name="close" /></button>
        </div>
        <div className="panel-body">
          {side === "todos" && (
            <TodosTab {...todos} noun="group" onShow={(t) => {
              // A workspace's card with no copy in this group's chat: open it where it is.
              if (t.workspace && t.thread_id !== group.id) openMessage(`#/work/${t.workspace.root_id}${t.message_id ? `/m/${t.message_id}` : ""}`, t.message_id);
              else jumpTo(t.message_id ?? "");
            }} />
          )}
          {side === "roadmaps" && program?.lead_instance_id && <RoadmapsSection instanceId={program.lead_instance_id} place={group.id} />}
          {side === "workspaces" && (
            <>
              <p className="hint" style={{ margin: 0 }}>{lead?.name ?? "The lead"} launches a workspace per item you ask for, follows them and answers their questions; only what's yours comes to you.</p>
              <GroupWorkspaceList workspaces={program?.workspaces ?? []} />
            </>
          )}
          {side === "departments" && <DepartmentsPanel groupId={group.id} data={depts} />}
          {side === "documents" && <WorkDocuments load={() => api.groupDocuments(group.id)} empty="No documents from this group yet." />}
        </div>
      </aside>
    )}
    </>
  );
}

function GroupTimeline({ group, members, lead, data, live }: {
  group: Group; members: Agent[]; lead?: Agent;
  data: { messages: Message[]; tasks: Task[]; steps: Step[] }; live: Record<string, string>;
}) {
  const { agents, everyone, progress } = useStore();
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const tasks = useMemo(() => new Map(data.tasks.map((t) => [t.id, t])), [data.tasks]);
  const stepsOf = (taskId: string) => data.steps.filter((s) => s.task_id === taskId);
  const replied = new Set(data.messages.map((m) => m.task_id).filter(Boolean));
  const pending = data.tasks.filter((t) => (t.status === "running" || t.status === "queued") && !replied.has(t.id));

  useLayoutEffect(() => {
    const el = ref.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  });
  useFocusMessage(stick);

  return (
    <div className="timeline" ref={ref} aria-live="polite" aria-relevant="additions"
      onScroll={() => { const el = ref.current!; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}>
      <div className="timeline-inner">
        {data.messages.length === 0 && (
          <div className="group-intro">
            <p><strong>#{group.name}</strong>{group.purpose && <> — {group.purpose}</>}</p>
            <p className="hint">
              @mention members to bring them in, or @everyone for all of them; a message without a mention goes to the lead
              {lead && <> (<strong>{lead.name}</strong>)</>}. Agents reply here and can @mention each other to pass the next step.
            </p>
          </div>
        )}
        {data.messages.map((m) => {
          if (m.author === "system") return <p key={m.id} className="system-note"><SystemText text={m.content} /></p>;
          // A workspace's request card, shown here so the owner can act on it (the same card, by id).
          if (CARD_AUTHORS.includes(m.author)) return <CardMessage key={m.id} messageId={m.id} author={m.author} id={m.content} />;
          if (m.author === "user") {
            return (
              <div key={m.id} className="msg" id={`msg-${m.id}`} tabIndex={-1} data-msg-id={m.id} data-author="user">
                <span className="avatar you-avatar" style={{ width: 28, height: 28, fontSize: 12 }} aria-hidden="true">You</span>
                <div>
                  <div className="msg-meta"><strong>You</strong><time dateTime={m.created_at}>{relTime(m.created_at)}</time><ReplyButton id={m.id} author="You" content={m.content} /></div>
                  <QuoteChip message={m} />
                  <div className="prose" style={{ whiteSpace: "pre-wrap" }}>{m.content}</div>
                </div>
              </div>
            );
          }
          // A guest the owner shared the group with (shares.ts): "guest:<name>".
          if (m.author.startsWith("guest:")) {
            const name = m.author.slice(6);
            return (
              <div key={m.id} className="msg" id={`msg-${m.id}`} tabIndex={-1} data-msg-id={m.id} data-author={m.author}>
                <span className="avatar you-avatar guest-avatar" style={{ width: 28, height: 28, fontSize: 12 }} aria-hidden="true">{name.slice(0, 1).toUpperCase()}</span>
                <div style={{ minWidth: 0 }}>
                  <div className="msg-meta"><strong>{name}</strong><span className="tag">guest</span><time dateTime={m.created_at}>{relTime(m.created_at)}</time><ReplyButton id={m.id} author={`${name} (guest)`} content={m.content} /></div>
                  <QuoteChip message={m} />
                  <Markdown text={m.content} />
                </div>
              </div>
            );
          }
          const a = everyone.find((x) => x.id === m.author);
          const task = m.task_id ? tasks.get(m.task_id) : undefined;
          return (
            <div key={m.id} className="msg" id={`msg-${m.id}`} tabIndex={-1} data-msg-id={m.id} data-author={m.author}>
              {a ? <Avatar name={a.name} color={a.color} size={28} /> : <span className="avatar you-avatar" style={{ width: 28, height: 28 }} />}
              <div style={{ minWidth: 0 }}>
                <div className="msg-meta">
                  <strong>{a?.name ?? "Deleted agent"}</strong>
                  {a?.id === group.lead_agent_id && <span className="hint">lead</span>}
                  <time dateTime={m.created_at}>{relTime(m.created_at)}</time>
                  <ReplyButton id={m.id} author={a?.name ?? "Deleted agent"} content={m.content} />
                </div>
                {task && <WorkLog task={task} steps={stepsOf(task.id)} />}
                <Markdown text={m.content} home={a?.home} />
                {task?.status === "failed" && <p className="msg-note bad"><Icon name="x" size={14} />{task.error}</p>}
              </div>
            </div>
          );
        })}
        {pending.map((t) => {
          const a = everyone.find((x) => x.id === t.agent_id);
          if (!a) return null;
          if (t.status === "queued") {
            return <p key={t.id} className="system-note"><Avatar name={a.name} color={a.color} size={16} />{group.pausedAt && <Icon name="pause" size={12} />} {a.name} {group.pausedAt ? "replies when you resume" : "is up next"}</p>;
          }
          const text = live[t.id];
          // A working member's status lives in the bar below; here only its reply as it's written.
          const tracked = !!progress[t.id];
          if (tracked && !text) return null;
          return (
            <div key={t.id} className="msg">
              <Avatar name={a.name} color={a.color} size={28} />
              <div style={{ minWidth: 0 }}>
                <div className="msg-meta"><strong>{a.name}</strong><span className="hint">{t.source === "compact" ? "compacting…" : "replying…"}</span></div>
                {!tracked && <WorkLog task={t} steps={stepsOf(t.id)} />}
                {text ? <Markdown text={text} streaming home={a.home} /> : <p className="msg-note"><Spinner />{t.source === "compact" ? "Compacting context…" : "Thinking…"}</p>}
              </div>
            </div>
          );
        })}
      </div>
      <ScrollToBottom scroller={ref} onJump={() => { stick.current = true; }} />
    </div>
  );
}

function GroupComposer({ group, members, lead, reply, onReplyDone }: { group: Group; members: Agent[]; lead?: Agent; reply: ReplyTarget | null; onReplyDone: () => void }) {
  const [sending, setSending] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => ref.current?.focus(), [group.id]);
  useEffect(() => { if (reply) ref.current?.focus(); }, [reply?.id]);
  useEffect(() => setDismissed(false), [text]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [text]);

  const partial = text.match(/@([A-Za-z0-9_-]*)$/)?.[1];
  const memberHits = partial === undefined || dismissed ? [] : members.filter((a) => a.slug.startsWith(partial.toLowerCase()));
  const everyoneHit = partial !== undefined && !dismissed && members.length > 1 && "everyone".startsWith(partial.toLowerCase());
  const suggestions: (Agent | "everyone")[] = [...memberHits, ...(everyoneHit ? ["everyone" as const] : [])];
  const targets = mentioned(text, members);

  const att = useAttachments();
  const voice = useVoice({ input: ref, text, setText, purpose: "message", agentId: lead?.id });
  function insert(a: Agent | "everyone") {
    setText(text.replace(/@([A-Za-z0-9_-]*)$/, `@${a === "everyone" ? "everyone" : a.slug} `));
    ref.current?.focus();
  }
  async function send() {
    const v = text.trim();
    const images = att.paths;
    if ((!v && !images.length) || att.uploading) return;
    setError(null);
    setText("");
    setSending(true);
    try {
      await api.send(group.id, v, images, reply?.id);
      att.clear();
      onReplyDone();
      scrollToLatest();
    } catch (e: any) {
      setError(e.message);
      setText(v);
    }
    setSending(false);
  }
  const onKey = (e: KeyboardEvent) => {
    if (suggestions.length && e.key === "Escape") {
      e.preventDefault(); // closes the suggestions instead of stopping agents
      setDismissed(true);
      return;
    }
    if (e.key === "Escape" && reply) { e.preventDefault(); onReplyDone(); return; }
    if (suggestions.length && (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey))) {
      e.preventDefault();
      insert(suggestions[0]);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };

  return (
    <div className="composer-wrap">
      {suggestions.length > 0 && (
        <div className="choices" style={{ maxWidth: 820, margin: "0 auto 8px" }} role="listbox" aria-label="Mention a member" data-esc-owner="">
          {suggestions.map((a) => a === "everyone" ? (
            <button key="everyone" className="pill" onClick={() => insert(a)} title="Every member answers">
              <Icon name="team" size={14} />@everyone <span className="hint">{members.length} members</span>
            </button>
          ) : (
            <button key={a.id} className="pill" onClick={() => insert(a)}>
              <Avatar name={a.name} color={a.color} size={16} />@{a.slug}
            </button>
          ))}
        </div>
      )}
      <ReplyBar target={reply} onCancel={onReplyDone} busy={sending} />
      <AttachmentStrip a={att} />
      <VoiceStatus v={voice} />
      <div className={`composer${att.dragging ? " dropping" : ""}`} {...att.dropProps}>
        <textarea ref={ref} rows={1} value={text} aria-describedby={reply ? "reply-bar-text" : undefined} placeholder={group.pausedAt ? "Paused: agents reply when you resume" : `Message #${group.name} — @ to mention`} aria-label={`Message #${group.name}`}
          onChange={(e) => setText(e.target.value)} onKeyDown={onKey} onPaste={att.onPaste} />
        <AttachButton a={att} />
        <MicButton v={voice} />
        <button className="btn primary sm" style={{ minHeight: 34 }} disabled={(!text.trim() && !att.paths.length) || att.uploading} onClick={send} aria-label="Send">
          <Icon name="send" size={14} />
        </button>
      </div>
      <p className="composer-hint">
        {error ? <span style={{ color: "var(--bad)" }}>{error}</span>
          : targets.length ? <>→ {targets.map((a) => a.name).join(", ")} will reply</>
          : <>→ goes to the lead{lead && <> ({lead.name})</>} · ⏎ send · ⇧⏎ new line</>}
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------

export function GroupEditor({ id }: { id?: string }) {
  const { groups, agents, everyone } = useStore();
  const existing = id ? groups.find((g) => g.id === id) : undefined;
  const [form, setForm] = useState({
    name: existing?.name ?? "", purpose: existing?.purpose ?? "",
    members: existing?.members ?? ([] as string[]), lead: existing?.lead_agent_id ?? (null as string | null),
  });
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const lead = form.lead && form.members.includes(form.lead) ? form.lead : form.members[0] ?? null;

  async function save() {
    setError(null);
    try {
      const g = existing ? await api.updateGroup(existing.id, { ...form, lead }) : await api.createGroup({ ...form, lead });
      go({ name: "group", id: g.id });
    } catch (e: any) {
      setError(e.message);
    }
  }

  if (id && !existing) return <div className="page"><div className="page-inner"><p className="lede">No such group.</p></div></div>;
  return (
    <div className="page">
      <div className="page-inner" style={{ maxWidth: 680, display: "flex", flexDirection: "column", gap: 20 }}>
        <div>
          {existing && <a className="btn ghost sm" href={`#/groups/${existing.id}`} style={{ marginLeft: -10 }}><Icon name="back" />#{existing.name}</a>}
          <h1 style={{ marginTop: existing ? 8 : 0 }}>{existing ? "Group settings" : "New group"}</h1>
          {!existing && <p className="lede" style={{ marginBottom: 0 }}>A shared conversation with several agents. They see each other's replies and @mention each other to pass work along.</p>}
        </div>
        {error && <div className="error-box" role="alert">{error}</div>}
        <div className="field">
          <label htmlFor="g-name">Name</label>
          <input id="g-name" className="text" value={form.name} placeholder="release" maxLength={40}
            onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <span className="hint">Lowercase with dashes, like a channel: #release, #bug-triage.</span>
        </div>
        <div className="field">
          <label htmlFor="g-purpose">Purpose</label>
          <input id="g-purpose" className="text" value={form.purpose} placeholder="Plan, build and ship the next web-app release"
            onChange={(e) => setForm({ ...form, purpose: e.target.value })} />
          <span className="hint">Every member sees this with each message, so make it the shared goal.</span>
        </div>
        <div className="field">
          <span style={{ fontWeight: 500 }}>Members</span>
          <AgentPicker agents={agents} value={form.members} onChange={(members) => setForm({ ...form, members })} />
        </div>
        {form.members.length > 0 && (
          <div className="field">
            <span style={{ fontWeight: 500 }} id="g-lead">Lead</span>
            <div className="choices" role="radiogroup" aria-labelledby="g-lead">
              {form.members.map((mid) => {
                const a = everyone.find((x) => x.id === mid);
                if (!a) return null;
                return (
                  <button key={a.id} className="pill" role="radio" aria-checked={lead === a.id} aria-pressed={lead === a.id}
                    onClick={() => setForm({ ...form, lead: a.id })}>
                    <Avatar name={a.name} color={a.color} size={18} />{a.name}{lead === a.id && " ★"}
                  </button>
                );
              })}
            </div>
            <span className="hint">The lead answers messages that don't @mention anyone, and usually coordinates the rest.</span>
          </div>
        )}
        <div className="wizard-nav">
          {existing && (confirmDelete ? (
            <>
              <button className="btn danger" onClick={async () => {
                try { await api.deleteGroup(existing.id); go({ name: "home" }); } catch (e: any) { setError(e.message); }
              }}>Delete #{existing.name}</button>
              <button className="btn ghost" onClick={() => setConfirmDelete(false)}>Cancel</button>
            </>
          ) : (
            <button className="btn ghost danger" onClick={() => setConfirmDelete(true)}>Delete group…</button>
          ))}
          <span className="grow" />
          <a className="btn ghost" href={existing ? `#/groups/${existing.id}` : "#/"}>Cancel</a>
          <button className="btn primary" disabled={!form.name.trim() || form.members.length === 0} onClick={save}>
            {existing ? "Save" : "Create group"}
          </button>
        </div>
      </div>
    </div>
  );
}
