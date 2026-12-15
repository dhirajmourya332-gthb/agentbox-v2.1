import { useEffect, useState, type ReactNode } from "react";
import { AskHelper, openAskHelper } from "./AskHelper.tsx";
import { type Agent, type Usage, type WorkRoom } from "../api.ts";
import { useStore } from "../store.tsx";
import { href, type Route } from "../router.ts";
import { Avatar, Icon, StatusGlyph } from "./ui.tsx";
import { PauseControl, PausedBar, ScreenPip, ThemeSwitch } from "./Controls.tsx";
import { MarkDot, needsOwner, useRoomMarks, type Mark } from "./Live.tsx";
import { RailRuns } from "./Runs.tsx";
import { VmAlertBar, VmChip } from "./VmHealth.tsx";
import { TagChip, tagHue, UNTAGGED, matchesFilter, useWorkFilter } from "./Tags.tsx";

function UsageChip({ usage }: { usage: Usage | null }) {
  if (!usage) return null;
  const w = usage.unifiedWindows ?? {};
  const five = w.five_hour?.utilization;
  const week = w.seven_day?.utilization;
  const pct = (n?: number) => (n === undefined ? "–" : `${Math.round(n * 100)}%`);
  const resets = (t?: number) => (t ? new Date(t * 1000).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" }) : "");
  const rejected = usage.status === "rejected";
  const high = Math.max(five ?? 0, week ?? 0) >= 0.8;
  const tone = rejected ? "bad" : high ? "warn" : "";
  const title = [
    `5-hour window: ${pct(five)}${w.five_hour ? ` · resets ${resets(w.five_hour.resetsAt)}` : ""}`,
    `7-day window: ${pct(week)}${w.seven_day ? ` · resets ${resets(w.seven_day.resetsAt)}` : ""}`,
  ].join("\n");
  return (
    <span className={`chip ${tone}`} title={title}>
      <span className={`dot ${tone || "ok"}`} />
      {rejected ? (
        <>Claude limited<span className="long">&nbsp;· resumes {resets(usage.resetsAt)}</span></>
      ) : (
        <>Claude {pct(five)}<span className="long">&nbsp;· week {pct(week)}</span></>
      )}
    </span>
  );
}

function RailLink({ to, current, icon, children, className }: { to: Route; current: Route; icon?: ReactNode; children: ReactNode; className?: string }) {
  const skillsArea = ["skills", "skill", "new-skill", "draft"];
  const active = to.name === "routines"
    ? ["routines", "routine", "new-routine", "routine-run"].includes(current.name)
    : to.name === "group"
    ? (current.name === "group" || current.name === "group-settings") && current.id === to.id
    : to.name === "integrations"
    ? current.name === "integrations" || current.name === "teams"
    : to.name === "skills"
    ? skillsArea.includes(current.name)
    : to.name === "room"
    ? current.name === "room" && current.id === to.id
    : to.name === "setup"
    ? current.name === "setup" && (!to.id || to.id === current.id)
    : to.name === current.name && (to.name !== "agent" || (current.name === "agent" && current.id === to.id));
  return (
    <a className={`item${className ? ` ${className}` : ""}`} href={href(to)} aria-current={active ? "page" : undefined}>
      {icon}
      {children}
    </a>
  );
}

/** A collapsible sidebar section whose open/closed state is remembered. */
function Section({ id, label, action, children, defaultOpen = true, badge, forceOpen = false }: {
  id: string; label: string; action?: ReactNode; children: ReactNode; defaultOpen?: boolean;
  /** Shown on the header while the section is closed, so something waiting inside isn't missed. */
  badge?: ReactNode;
  /** Open while the current page lives in this section (without changing the remembered choice). */
  forceOpen?: boolean;
}) {
  const [remembered, setOpen] = useRemembered(`rail.${id}`, defaultOpen);
  const open = remembered || forceOpen;
  return (
    <>
      <div className="rail-section" data-section={id}>
        <button className="rail-label rail-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className="chev"><Icon name="chevron" size={10} /></span>{label}
          {!open && badge}
        </button>
        {action}
      </div>
      {open && children}
    </>
  );
}

function useRemembered(key: string, initial: boolean): [boolean, (v: boolean) => void] {
  const [v, setV] = useState<boolean>(() => {
    try { const s = localStorage.getItem(`agentbox.${key}`); return s === null ? initial : s === "1"; } catch { return initial; }
  });
  const set = (next: boolean) => {
    setV(next);
    try { localStorage.setItem(`agentbox.${key}`, next ? "1" : "0"); } catch { /* storage unavailable */ }
  };
  return [v, set];
}

function Glyph({ status }: { status: string }) {
  if (status === "done") return <span className="status" title="Done"><span className="glyph done" /></span>;
  return <StatusGlyph status={status as any} />;
}

/** One top-level task in Work: a single task, or a task room with its tasks folded under it. */
function WorkItem({ room, route, mark }: { room: WorkRoom; route: Route; mark?: { mark: Mark; title: string } }) {
  const { groups } = useStore();
  const groupPaused = !!groups.find((g) => room.root.created_by === `glead:${g.id}`)?.pausedAt;
  const isRoom = room.members.length > 1;
  const busy = room.members.some((m) => m.status === "working");
  const [open, setOpen] = useRemembered(`work.${room.root.id}`, true);
  const to: Route = isRoom ? { name: "room", id: room.root.id } : { name: "agent", id: room.root.id };
  const children = room.members.filter((m) => m.id !== room.root.id);
  return (
    <>
      <div className="work-row">
        {isRoom ? (
          <button className="icon-btn tiny" aria-expanded={open} aria-label={open ? "Collapse" : "Expand"} onClick={() => setOpen(!open)}>
            <span className={`chev${open ? " open" : ""}`}><Icon name="chevron" size={10} /></span>
          </button>
        ) : <span className="tiny-spacer" />}
        <RailLink to={to} current={route} className="work-link"
          icon={isRoom ? <span className={`room-dot${busy ? " busy" : ""}`}><Icon name="room" size={12} /></span> : <Glyph status={room.root.status} />}>
          <span className="grow" title={`${room.root.label} · ${room.root.name}`}>{room.root.label ?? room.root.name}</span>
          {mark && <MarkDot mark={mark.mark} title={mark.title} />}
          {groupPaused && <span className="rail-sub">paused</span>}
          {room.root.tags?.length > 0 && <span className="rail-tags-dots" title={room.root.tags.map((t) => `#${t}`).join(" ")}>
            {room.root.tags.slice(0, 3).map((t) => <span key={t} className="tag-dot" style={{ "--tag-h": tagHue(t) } as React.CSSProperties} />)}
          </span>}
          {isRoom && <span className="count subtle">{children.length + 1}</span>}
        </RailLink>
      </div>
      {isRoom && open && children.map((m) => (
        <RailLink key={m.id} to={{ name: "agent", id: m.id }} current={route} className="work-child" icon={<Glyph status={m.status} />}>
          <span className="grow" title={`${m.label} · ${m.name}`}>{m.label ?? m.name}</span>
          <span className="rail-sub">{m.name}</span>
        </RailLink>
      ))}
    </>
  );
}

/** An agent (role) in Team: live-task count, expandable to its live tasks. */
function TeamItem({ role, route }: { role: Agent; route: Route }) {
  const { agents } = useStore();
  const live = agents.filter((a) => a.base_agent_id === role.id);
  const working = live.filter((a) => a.status === "working").length;
  const [open, setOpen] = useRemembered(`team.${role.id}`, false);
  return (
    <>
      <div className="work-row">
        {live.length ? (
          <button className="icon-btn tiny" aria-expanded={open} aria-label={open ? "Hide tasks" : "Show tasks"} onClick={() => setOpen(!open)}>
            <span className={`chev${open ? " open" : ""}`}><Icon name="chevron" size={10} /></span>
          </button>
        ) : <span className="tiny-spacer" />}
        <RailLink to={role.builtin === "setup" ? { name: "setup" } : { name: "agent", id: role.id }} current={route} className="work-link" icon={<Avatar name={role.name} color={role.color} size={18} />}>
          <span className="grow">{role.name}</span>
          <span className="rail-sub">{working ? `${working} working` : live.length ? `${live.length} idle` : role.builtin ? "built-in" : ""}</span>
        </RailLink>
      </div>
      {open && live.map((a) => (
        <RailLink key={a.id} to={role.builtin === "setup" ? { name: "setup", id: a.id } : { name: "agent", id: a.id }} current={route} className="work-child" icon={<StatusGlyph status={a.status} />}>
          <span className="grow" title={`${a.label} · ${a.name}`}>{a.label ?? a.name}</span>
          <span className="rail-sub">{a.name}</span>
        </RailLink>
      ))}
    </>
  );
}

export function Shell({ route, children }: { route: Route; children: ReactNode }) {
  const { agents, crews, usage, drafts, board, groups, work, attention, activeRuns, showGroupWorkspaces, usageTracking, usagePlanAlert } = useStore();
  const marks = useRoomMarks();
  const needsYou = attention.filter(needsOwner).length;
  const running = Object.values(board).filter((t) => t.status === "running" || t.status === "queued").length;
  // The built-in helper (setup) agent lives under Configure and the Ask helper box, not in Team or Work.
  const setupRole = agents.find((a) => !a.base_agent_id && a.builtin === "setup");
  const setupIds = new Set(setupRole ? [setupRole.id, ...agents.filter((a) => a.base_agent_id === setupRole.id).map((a) => a.id)] : []);
  const setupWorking = agents.filter((a) => setupIds.has(a.id) && a.status === "working").length;
  const roles = agents.filter((a) => !a.base_agent_id && !a.builtin);
  // Owner setting: workspaces a group launched (glead:) leave the list, before the tag filter, unless
  // they need the owner or are open. Done ones just go (nothing there needs the owner).
  const openId = route.name === "room" || route.name === "agent" ? route.id : null;
  const askingRooms = new Set(attention.filter((i) => needsOwner(i) && i.room_id).map((i) => i.room_id));
  const isGroupWs = (w: WorkRoom) => !!w.root.created_by?.startsWith("glead:");
  const groupHidden = (w: WorkRoom) => !showGroupWorkspaces && isGroupWs(w) && !askingRooms.has(w.root.id) && w.root.id !== openId && !w.members.some((m) => m.id === openId);
  const notSetup = work.live.filter((w) => !setupIds.has(w.root.id));
  const groupWsHidden = notSetup.filter(groupHidden).length;
  const allLive = notSetup.filter((w) => !groupHidden(w));
  const allDone = work.done.filter((w) => !setupIds.has(w.root.id) && !groupHidden(w));
  // Tag filter (Tags.tsx): tags in use on the listed work, most used first. A tag nobody has any
  // more falls back to everything. The open room always stays listed.
  const [tagFilter, setTagFilter] = useWorkFilter();
  const tagCounts = new Map<string, number>();
  for (const w of [...allLive, ...allDone]) for (const t of w.root.tags ?? []) tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);
  const railTags = [...tagCounts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t]) => t);
  const anyUntagged = [...allLive, ...allDone].some((w) => !(w.root.tags ?? []).length);
  const filter = tagFilter === UNTAGGED ? (railTags.length && anyUntagged ? UNTAGGED : "") : railTags.includes(tagFilter) ? tagFilter : "";
  const shown = (w: (typeof allLive)[number]) => matchesFilter(w.root.tags, filter) || w.root.id === openId || w.members.some((m) => m.id === openId);
  const liveWork = allLive.filter(shown);
  const doneWork = allDone.filter(shown);
  const hidden = allLive.filter((w) => !shown(w));
  // Hidden work that needs the owner is still counted, so a filter never hides a question.
  const hiddenIds = new Set(hidden.map((w) => w.root.id));
  const hiddenNeedsYou = new Set(attention.filter((i) => needsOwner(i) && i.room_id && hiddenIds.has(i.room_id)).map((i) => i.room_id)).size;
  const inConfigure = ["setup", "integrations", "teams", "repos", "skills", "skill", "new-skill", "draft"].includes(route.name);
  const inComputer = ["screen", "terminal", "system", "devices", "settings"].includes(route.name);
  const [showDone, setShowDone] = useRemembered("work.done", false);
  // Narrow screens: the rail is a drawer behind the burger. It closes on navigation and Escape.
  const [railOpen, setRailOpen] = useState(false);
  const routeKey = JSON.stringify(route);
  useEffect(() => { setRailOpen(false); }, [routeKey]);
  useEffect(() => {
    if (!railOpen) return;
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setRailOpen(false); };
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [railOpen]);
  return (
    <div className={`shell${railOpen ? " rail-open" : ""}`}>
      <header className="topbar">
        <button className="rail-burger" aria-label={needsYou ? `Menu, ${needsYou} need you` : "Menu"} aria-expanded={railOpen} aria-controls="main-rail"
          onClick={() => setRailOpen(!railOpen)}>
          <span className="bars" aria-hidden="true"><span /><span /><span /></span>
          {needsYou > 0 && !railOpen && <span className="burger-dot" aria-hidden="true" />}
        </button>
        <a className="brand" href="#/">
          <span className="brand-mark">a</span>agentbox
        </a>
        <UsageChip usage={usage} />
        <VmChip />
        <ThemeSwitch />
        <PauseControl />
      </header>
      <div className="bar-slot"><PausedBar /><VmAlertBar /></div>

      <div className="rail-backdrop" aria-hidden="true" onClick={() => setRailOpen(false)} />
      <nav className="rail" id="main-rail" aria-label="Main">
        <a className="btn primary new-task-btn" href="#/new"><Icon name="plus" />New task</a>
        <button className="btn ghost sm ask-helper-btn" onClick={openAskHelper} title="Ask the helper (⌘K / Ctrl+K): change agents, add skills, create agents, connect things">
          <Icon name="sparkle" size={14} /><span className="grow">Ask helper</span><kbd>{/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl K"}</kbd>
        </button>

        <div className="rail-nav">
          <RailLink to={{ name: "home" }} current={route} icon={<Icon name="team" />}>
            <span className="grow">Overview</span>
            {needsYou > 0 && <span className="badge" title={`${needsYou} thing${needsYou > 1 ? "s" : ""} need${needsYou > 1 ? "" : "s"} you`}>{needsYou}</span>}
          </RailLink>
          <RailLink to={{ name: "activity" }} current={route} icon={<Icon name="activity" />}>Activity</RailLink>
          {usageTracking && (
            <RailLink to={{ name: "usage" }} current={route} icon={<Icon name="usage" />}>
              <span className="grow">Usage</span>
              {usagePlanAlert && <span className="use-dot" role="img" aria-label={`${usagePlanAlert.label} limit ${usagePlanAlert.used_pct} % used`} title={`${usagePlanAlert.label} limit ${usagePlanAlert.used_pct} % used`} />}
            </RailLink>
          )}
          <RailLink to={{ name: "tasks" }} current={route} icon={<Icon name="board" />}>
            <span className="grow">Tasks</span>
            {running > 0 && <span className="count" title={`${running} running or queued`}>{running}</span>}
          </RailLink>
          <RailLink to={{ name: "routines" }} current={route} icon={<Icon name="routine" />}>Routines</RailLink>
          <RailLink to={{ name: "documents" }} current={route} icon={<Icon name="doc" />}>Documents</RailLink>
        </div>

        <Section id="work" label="Work" badge={filter ? <span className="rail-filter-badge">#{filter === UNTAGGED ? "untagged" : filter}</span> : undefined}>
          {railTags.length > 0 && (
            <div className="rail-tags" role="group" aria-label="Show work tagged">
              <button type="button" className="tag-chip small all" aria-pressed={!filter} onClick={() => setTagFilter("")}>All</button>
              {railTags.map((t) => <TagChip key={t} tag={t} small pressed={filter === t} onClick={() => setTagFilter(filter === t ? "" : t)} />)}
              {anyUntagged && <button type="button" className="tag-chip small all" aria-pressed={filter === UNTAGGED} onClick={() => setTagFilter(filter === UNTAGGED ? "" : UNTAGGED)}>untagged</button>}
            </div>
          )}
          {liveWork.map((w) => <WorkItem key={w.root.id} room={w} route={route} mark={marks.get(w.root.id)} />)}
          {allLive.length === 0 && groupWsHidden === 0 && activeRuns.length === 0 && <p className="empty">Nothing in progress. <a href="#/new">Start a task</a></p>}
          {hidden.length > 0 && (
            <button className="rail-more" onClick={() => setTagFilter("")} title="Show all work">
              {hidden.length} more not #{filter === UNTAGGED ? "untagged" : filter}{hiddenNeedsYou > 0 && <span className="badge" title={`${hiddenNeedsYou} of them need you`}>{hiddenNeedsYou}</span>}
            </button>
          )}
          {groupWsHidden > 0 && (
            <a className="rail-more" href="#/settings" title="Show them again in Settings">
              {groupWsHidden} group workspace{groupWsHidden === 1 ? "" : "s"} hidden
            </a>
          )}
          <RailRuns currentRunId={route.name === "routine-run" ? route.runId : undefined} />
          {doneWork.length > 0 && (
            <>
              <button className="rail-more" aria-expanded={showDone} onClick={() => setShowDone(!showDone)}>
                <span className={`chev${showDone ? " open" : ""}`}><Icon name="chevron" size={10} /></span>Done ({doneWork.length})
              </button>
              {showDone && doneWork.map((w) => <WorkItem key={w.root.id} room={w} route={route} mark={marks.get(w.root.id)} />)}
            </>
          )}
        </Section>

        <Section id="team" label="Team"
          action={<span style={{ display: "inline-flex" }}>
            <a className="icon-btn" href="#/crews" aria-label="Crews" title="Crews: separate teams"><Icon name="team" size={14} /></a>
            <a className="icon-btn" href="#/agents/new" aria-label="New agent" title="New agent"><Icon name="plus" /></a>
          </span>}>
          {crews.length === 0 && roles.map((r) => <TeamItem key={r.id} role={r} route={route} />)}
          {crews.length > 0 && [...crews.map((c) => ({ id: c.id, name: c.name })), { id: "", name: "No crew" }].map((c) => {
            const members = roles.filter((r) => (crews.some((x) => x.id === r.crew_id) ? r.crew_id : "") === c.id);
            if (!members.length && !c.id) return null;
            return (
              <div key={c.id || "none"} className="rail-crew">
                <a className="rail-crew-name" href="#/crews" title={`${c.name}: its agents only work with each other`}>{c.name}</a>
                {members.map((r) => <TeamItem key={r.id} role={r} route={route} />)}
                {!members.length && <p className="empty">No agents yet.</p>}
              </div>
            );
          })}
          {roles.length === 0 && <p className="empty">No agents yet.</p>}
        </Section>

        <Section id="groups" label="Groups" defaultOpen={groups.length > 0}
          badge={groups.some((g) => g.pausedAt) ? <span className="rail-sub" title="Paused by you">{groups.filter((g) => g.pausedAt).length} paused</span> : undefined}
          action={<a className="icon-btn" href="#/groups/new" aria-label="New group" title="New group"><Icon name="plus" /></a>}>
          {groups.map((g) => (
            <RailLink key={g.id} to={{ name: "group", id: g.id }} current={route} icon={<span className="hash" aria-hidden="true">#</span>}>
              <span className="grow">{g.name}</span>
              {marks.get(g.id) && <MarkDot mark={marks.get(g.id)!.mark} title={marks.get(g.id)!.title} />}
              {g.pausedAt ? <span className="rail-sub" title="Paused by you">paused</span>
                : g.paused && <span className="badge" title="Paused, waiting for you">!</span>}
            </RailLink>
          ))}
          {groups.length === 0 && <p className="empty">No groups yet.</p>}
        </Section>

        <div className="rail-spacer" aria-hidden="true" />

        <Section id="configure" label="Configure" defaultOpen={false} forceOpen={inConfigure}
          badge={drafts.length > 0 || setupWorking > 0
            ? <span className="badge" title={[drafts.length ? `${drafts.length} proposed skill${drafts.length > 1 ? "s" : ""} to review` : "", setupWorking ? "helper working" : ""].filter(Boolean).join(" · ")}>{drafts.length || "•"}</span>
            : undefined}>
          <RailLink to={{ name: "setup" }} current={route} icon={<Icon name="sparkle" />}>
            <span className="grow">Helper</span>
            {setupWorking > 0 && <span className="rail-sub">working</span>}
          </RailLink>
          <RailLink to={{ name: "integrations" }} current={route} icon={<Icon name="plug" />}>Integrations</RailLink>
          <RailLink to={{ name: "repos" }} current={route} icon={<Icon name="repo" />}>Repos</RailLink>
          <RailLink to={{ name: "skills" }} current={route} icon={<Icon name="skill" />}>
            <span className="grow">Skills</span>
            {drafts.length > 0 && <span className="badge" title={`${drafts.length} proposed skill${drafts.length > 1 ? "s" : ""} to review`}>{drafts.length}</span>}
          </RailLink>
        </Section>

        <Section id="computer" label="Computer" defaultOpen={false} forceOpen={inComputer}>
          <RailLink to={{ name: "screen" }} current={route} icon={<Icon name="screen" />}>Screen</RailLink>
          <RailLink to={{ name: "terminal" }} current={route} icon={<Icon name="terminal" />}>Terminal</RailLink>
          <RailLink to={{ name: "system" }} current={route} icon={<Icon name="pulse" />}>System</RailLink>
          <RailLink to={{ name: "devices" }} current={route} icon={<Icon name="phone" />}>Devices</RailLink>
          <RailLink to={{ name: "settings" }} current={route} icon={<Icon name="settings" />}>Settings</RailLink>
        </Section>
      </nav>

      <main className="main">{children}</main>
      {route.name !== "screen" && <ScreenPip />}
      <AskHelper />
    </div>
  );
}
