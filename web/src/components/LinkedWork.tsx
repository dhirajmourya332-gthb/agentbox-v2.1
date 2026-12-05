import { useEffect, useMemo, useRef, useState } from "react";
import { api, type WorkLink, type WorkRoom } from "../api.ts";
import { useStore } from "../store.tsx";
import { Icon } from "./ui.tsx";

/** What links are for: a piece of work (any task in it), or a group (every member reads them there). */
type Target = { instanceId: string; groupId?: undefined } | { groupId: string; instanceId?: undefined };

/** Other work linked to this one (linkedWork.ts): any task in the work gives the same links. Live via links.updated. */
export function useLinks(t: Target) {
  const { onEvent } = useStore();
  const [state, setState] = useState<{ room: string; links: WorkLink[]; from: WorkLink[] } | null>(null);
  const key = t.groupId ?? t.instanceId;
  useEffect(() => {
    let alive = true;
    const load = () => (t.groupId
      ? api.groupLinks(t.groupId).then((r) => ({ room: r.group_id, links: r.links, from: [] as WorkLink[] }))
      : api.links(t.instanceId!).then((r) => ({ room: r.room_id, links: r.links, from: r.linked_from })))
      .then((s) => { if (alive) setState(s); })
      .catch(() => { if (alive) setState((s) => s ?? { room: "", links: [], from: [] }); });
    load();
    const off = onEvent((e) => { if (e.type === "links.updated") load(); });
    return () => { alive = false; off(); };
  }, [key, onEvent]);
  return state;
}

/** Work you could link: every task and task room, newest activity first (the helper's own excluded). */
export function useLinkableWork(exclude: string[] = []) {
  const { work, agents, crews } = useStore();
  return useMemo(() => {
    const helper = agents.find((a) => !a.base_agent_id && a.builtin === "setup");
    const crewOfRole = (roleId: string | null) => {
      const role = agents.find((a) => a.id === roleId);
      return crews.find((c) => c.id === role?.crew_id)?.name ?? null;
    };
    return [...work.live, ...work.done]
      .filter((w) => w.root.role_id !== helper?.id && !exclude.includes(w.root.id))
      .map((w) => ({ room: w, crew: crewOfRole(w.root.role_id) }));
  }, [work, agents, crews, exclude.join(",")]);
}

const workHref = (id: string) => `#/work/${id}`;

/**
 * A header button: the work linked to this one (count), in a popover. Each link opens it and can be
 * unlinked (with an Undo); "Link more" searches other work to link, so the agents here can read it.
 * Read-only on finished work. Nothing linked and nobody reading: it goes straight to the search.
 */
export function LinkWorkButton(t: Target & { readOnly?: boolean }) {
  const { readOnly, ...target } = t as Target & { readOnly?: boolean };
  const links = useLinks(target);
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"list" | "picker">("list");
  const btn = useRef<HTMLButtonElement>(null);
  const anchor = useRef<HTMLDivElement>(null);
  const close = () => { setOpen(false); btn.current?.focus(); };
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (!anchor.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [open]);
  const some = !!links && (links.links.length > 0 || links.from.length > 0);
  if (readOnly && !some) return null;
  const n = links?.links.length ?? 0;
  const tip = n
    ? `Linked work: ${n} (agents here can read ${n === 1 ? "it" : "them"}). Click to see, open${readOnly ? "" : " or unlink"} ${n === 1 ? "it" : "them"}`
    : target.groupId
      ? "Link work to this group: every member can read its progress, conversation and documents in the group"
      : "Link other work (e.g. another crew's) so the agents here can read its progress, conversation and documents";
  return (
    <div className="popover-anchor" ref={anchor}>
      <button ref={btn} className="btn sm" aria-expanded={open} aria-haspopup="dialog" title={tip}
        onClick={() => { if (!open) setMode(some || readOnly ? "list" : "picker"); setOpen(!open); }}>
        <Icon name="web" size={14} />Link{n ? <span className="tab-count">{n}</span> : null}
      </button>
      {open && links && <LinkPopover target={target} links={links} mode={mode} setMode={setMode} readOnly={!!readOnly} onClose={close} />}
    </div>
  );
}

function LinkPopover({ target, links, mode, setMode, readOnly, onClose }: {
  target: Target; links: { room: string; links: WorkLink[]; from: WorkLink[] }; mode: "list" | "picker"; setMode: (m: "list" | "picker") => void; readOnly: boolean; onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [undo, setUndo] = useState<{ key: number; label: string; workId: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  useEffect(() => { ref.current?.querySelector<HTMLElement>(mode === "picker" ? "input" : "a, button")?.focus(); }, [mode]);
  const add = (workId: string) => (target.groupId ? api.addGroupLink(target.groupId, workId) : api.addLink(target.instanceId!, workId));
  const unlink = async (l: WorkLink) => {
    setError(null);
    try {
      await api.removeLink(l.id);
      const key = ++seq.current;
      setUndo((u) => [...u, { key, label: l.work.label, workId: l.work.id }]);
      setTimeout(() => setUndo((u) => u.filter((x) => x.key !== key)), 6000);
    } catch { setError("Couldn't unlink it. Try again."); }
  };
  const redo = async (u: { key: number; workId: string }) => {
    setUndo((x) => x.filter((y) => y.key !== u.key));
    try {
      await add(u.workId);
      // Undo removed its own row: put focus on the re-added link (it arrives with the next links.updated).
      for (let i = 0; i < 20; i++) {
        const el = ref.current?.querySelector<HTMLElement>(`a[href="${workHref(u.workId)}"]`);
        if (el) { el.focus(); return; }
        await new Promise((r) => setTimeout(r, 100));
      }
      ref.current?.querySelector<HTMLElement>("a, button")?.focus();
    } catch { setError("Couldn't link it again. Try again."); }
  };
  if (mode === "picker") {
    return <LinkPicker target={target} room={links.room} linked={links.links} onClose={onClose}
      onBack={links.links.length || links.from.length || undo.length ? () => setMode("list") : undefined} onLinked={() => setMode("list")} />;
  }
  return (
    <div ref={ref} className="popover link-list" role="dialog" aria-label="Linked work" onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}>
      <strong>Linked work</strong>
      <p className="hint" style={{ margin: 0 }}>{target.groupId ? "Every member can read these in the group" : "Agents here can read these"} (progress, roadmap, conversation, documents).</p>
      {error && <div className="error-box" role="status">{error}</div>}
      <ul className="link-options link-rows">
        {links.links.map((l) => (
          <li key={l.id} className="link-row">
            <span className="link-option-text">
              <a href={workHref(l.work.id)} title={`${l.work.label} · ${l.work.crew_name} crew · led by ${l.work.name}`} onClick={onClose}>{l.work.label}</a>
              <span className="hint">{l.work.crew_name}{l.work.status === "done" ? " · done" : ""}{l.via_group ? " · via the group" : ""}</span>
            </span>
            {!l.via_group && !readOnly && <button className="linked-x" aria-label={`Unlink ${l.work.label}`} title="Unlink" onClick={() => unlink(l)}><Icon name="x" size={10} /></button>}
          </li>
        ))}
        {undo.map((u) => (
          <li key={u.key} className="link-row" role="status">
            <span className="hint">Unlinked “{u.label}”. </span><button className="link-button" autoFocus onClick={() => redo(u)}>Undo</button>
          </li>
        ))}
        {!links.links.length && !undo.length && <li className="hint" style={{ padding: "4px 0" }}>Nothing linked.</li>}
      </ul>
      {links.from.length > 0 && (
        <p className="hint" style={{ margin: 0 }}>
          Read by {links.from.map((l, i) => <span key={l.id}>{i ? ", " : ""}<a href={l.work.group ? `#/groups/${l.work.id}` : workHref(l.work.id)} onClick={onClose}>{l.work.label}</a></span>)}
        </p>
      )}
      {!readOnly && <button className="btn sm" style={{ justifySelf: "start" }} onClick={() => setMode("picker")}>+ Link more</button>}
    </div>
  );
}

function LinkPicker({ target, room, linked, onClose, onBack, onLinked }: { target: Target; room: string; linked: WorkLink[]; onClose: () => void; onBack?: () => void; onLinked: () => void }) {
  const [q, setQ] = useState("");
  const [error, setError] = useState<string | null>(null);
  const options = useLinkableWork([room, ...linked.map((l) => l.work.id)])
    .filter(({ room: w, crew }) => !q.trim() || `${w.root.label} ${w.root.name} ${crew ?? ""}`.toLowerCase().includes(q.trim().toLowerCase()))
    .slice(0, 30);
  return (
    <div className="popover link-picker" role="dialog" aria-label="Link other work" onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}>
      {onBack && <button className="link-button" style={{ justifySelf: "start" }} onClick={onBack}>← Back</button>}
      <strong>{target.groupId ? "Link work to this group" : "Link other work"}</strong>
      <p className="hint" style={{ margin: 0 }}>{target.groupId ? "Every member can then read it in the group" : "Agents here can then read it"} (progress, roadmap, conversation, documents, links), but not hand it work.</p>
      <input className="text" autoFocus placeholder="Search work…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search work" />
      {error && <div className="error-box">{error}</div>}
      <ul className="link-options">
        {options.map(({ room: w, crew }) => (
          <li key={w.root.id}>
            <button className="menu-item" onClick={async () => {
              setError(null);
              try { await (target.groupId ? api.addGroupLink(target.groupId, w.root.id) : api.addLink(target.instanceId!, w.root.id)); onLinked(); } catch (e: any) { setError(e.message); }
            }}>
              <span className="link-option-text">
                <span>{w.root.label ?? w.root.name}</span>
                <span className="hint">{crew ? `${crew} · ` : ""}{w.root.name}{w.root.status === "done" ? " · done" : ""}</span>
              </span>
            </button>
          </li>
        ))}
        {!options.length && <li className="hint" style={{ padding: "6px 10px" }}>No other work{q ? " matches" : ""}.</li>}
      </ul>
    </div>
  );
}

/** New task: pick other work for the new task to read from the start. */
export function LinkChoices({ picked, setPicked }: { picked: string[]; setPicked: (ids: string[]) => void }) {
  const [q, setQ] = useState("");
  const all = useLinkableWork();
  const shown = all.filter(({ room: w, crew }) => picked.includes(w.root.id)
    || (q.trim() ? `${w.root.label} ${w.root.name} ${crew ?? ""}`.toLowerCase().includes(q.trim().toLowerCase()) : w.root.status !== "done"))
    .slice(0, 12);
  if (!all.length) return null;
  return (
    <div className="field">
      <span style={{ fontWeight: 500 }} id="nt-links">Link other work <span className="hint">(optional; this task can read its progress, conversation and documents)</span></span>
      {all.length > 6 && <input className="text" placeholder="Search work…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search work to link" />}
      <div className="choices" role="group" aria-labelledby="nt-links">
        {shown.map(({ room: w, crew }: { room: WorkRoom; crew: string | null }) => (
          <button key={w.root.id} className="pill" aria-pressed={picked.includes(w.root.id)} title={`${w.root.name}${crew ? ` · ${crew} crew` : ""}`}
            onClick={() => setPicked(picked.includes(w.root.id) ? picked.filter((x) => x !== w.root.id) : [...picked, w.root.id])}>
            <Icon name="web" size={12} /> {w.root.label ?? w.root.name}{crew ? <span className="hint"> · {crew}</span> : null}
          </button>
        ))}
      </div>
    </div>
  );
}
