import { useEffect, useRef, useState } from "react";
import { api, type Integration, type TeamsMessage, type TeamsStatus, type TeamsSubscription } from "../api.ts";
import { useStore } from "../store.tsx";
import { Avatar, relTime } from "../components/ui.tsx";
import { STEP_ICON } from "../components/Setup.tsx";
import { agoText, endReasonText, filterSummary, noteTitle, pausedText, sendErrorText, teamsHealth, type TeamsHealth } from "../teamsView.ts";

/** The Teams bridge in the portal (ux spec #40): the card's panel, and the #/integrations/teams page. */

/** Status that follows `teams.updated` (debounced 400 ms on the server); times re-render every 30 s. */
export function useTeamsStatus(on = true) {
  const { onEvent } = useStore();
  const [st, setSt] = useState<TeamsStatus | null>(null);
  const [subs, setSubs] = useState<TeamsSubscription[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [, tick] = useState(0);
  // Subscriptions come from their own route: the status lists only the active ones, and paused or just-ended ones matter here.
  const load = () => Promise.all([api.teamsStatus(), api.teamsSubscriptions()])
    .then(([s, l]) => { setSt(s); setSubs(l.subscriptions); setError(null); }).catch((e) => setError(e.message));
  useEffect(() => { if (on) load(); }, [on]);
  useEffect(() => {
    if (!on) return;
    const off = onEvent((e: any) => { if (e.type === "teams.updated") load(); });
    const t = setInterval(() => tick((n) => n + 1), 30000);
    return () => { off(); clearInterval(t); };
  }, [on, onEvent]);
  return { st, subs, error, reload: load, health: st ? teamsHealth(st) : null };
}

function HealthLine({ h, loading }: { h: TeamsHealth | null; loading: boolean }) {
  return (
    <div className={`bench-line${h?.tone ? ` tone-${h.tone}` : ""}`} role="status">
      {h ? <span className="sc-icon" aria-hidden="true">{STEP_ICON[h.step]}</span> : <span className="dot" aria-hidden="true" />}
      <span>{h ? h.line : loading ? <span className="hint">Checking Teams…</span> : null}</span>
    </div>
  );
}

/** The card's extra block: health, who posts, and the way to the detail page. */
export function TeamsPanel({ it, st, subs, error, h }: { it: Integration; st: TeamsStatus | null; subs: TeamsSubscription[]; error: string | null; h: TeamsHealth | null }) {
  const live = subs.filter((s) => s.status !== "ended").length;
  // The spec: not shown when off; while connecting only once a heartbeat exists (else the gate hint is enough).
  if (it.state === "available" || it.state === "disconnected") return null;
  if (!error && st && (st.state === "off" || (st.state === "connecting" && !st.last_heartbeat_at))) return null;
  return (
    error ? <div className="error-box">Couldn't read the Teams bridge status: {error}</div> : (
      <div className="bench-panel teams-panel">
        <HealthLine h={h} loading={!st} />
        {h?.detail && <div className="hint">{h.detail}</div>}
        {st?.account && st.state !== "connecting" && <div className="hint">Posting as {st.account}</div>}
        {st && <div className="hint">{live > 0 ? `${live} listening` : "Nothing listening"} · <a href="#/integrations/teams">View</a></div>}
      </div>
    )
  );
}

// --- the page ---------------------------------------------------------------------------------------

export function TeamsPage() {
  const { st, subs, error, reload, health } = useTeamsStatus();
  const [busy, setBusy] = useState(false);
  const [actError, setActError] = useState<string | null>(null);
  const act = async (action: "connect" | "reconnect") => {
    setBusy(true); setActError(null);
    try { const r = await api.integrationTask("teams", action); location.hash = `#/helper/${r.instance_id}`; } catch (e: any) { setActError(e.message); setBusy(false); }
  };
  const off = st?.state === "off";
  return (
    <div className="page">
      <div className="page-inner" style={{ maxWidth: 1000 }}>
        <a className="hint" href="#/integrations">← Integrations</a>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <h1 style={{ flex: 1 }}>Microsoft Teams</h1>
          {health && !off && <span className={`int-state st-${health.step}`}><span className="sc-icon" aria-hidden="true">{STEP_ICON[health.step]}</span>{health.label}</span>}
        </div>
        <p className="lede">Agents read your Teams chats and post in them as you. Their messages look like yours: Teams shows no bot label.</p>
        {error && <div className="error-box" style={{ marginBottom: 16 }}>Couldn't read the Teams bridge status: {error}</div>}
        {!error && <div className="bench-panel teams-panel" style={{ marginBottom: 16 }}>
          <HealthLine h={health} loading={!st && !error} />
          {health?.detail && <div className="hint">{health.detail}</div>}
          {st?.account && !off && st.state !== "connecting" && <div className="hint">Posting as {st.account}</div>}
          {st?.build && !off && <div className="hint">Extension build {st.build}{st.build_staged && st.build_staged !== st.build ? ` (${st.build_staged} staged). Update pending: loads on the next browser restart` : ""}</div>}
          {actError && <div className="error-box">{actError}</div>}
          {(off || st?.state === "connecting" || st?.state === "offline") && (
            <div className="int-actions">
              {off && <button className="btn sm primary" disabled={busy} onClick={() => act("connect")}>Connect</button>}
              {st?.state === "connecting" && <button className="btn sm" disabled={busy} onClick={() => act("connect")}>Continue setup</button>}
              {st?.state === "offline" && <button className="btn sm" disabled={busy} onClick={() => act("reconnect")}>Reconnect</button>}
            </div>
          )}
        </div>}
        {st && !off && <Listening subs={subs} onChange={reload} />}
        {st && !off && <RecentMessages />}
      </div>
    </div>
  );
}

function CancelRow({ s, onDone, rowRef, onError }: { s: TeamsSubscription; onDone: () => Promise<void>; rowRef: (el: HTMLButtonElement | null) => void; onError: (m: string | null) => void }) {
  const [busy, setBusy] = useState(false);
  const who = s.instance.name ?? "deleted";
  return (
    <button ref={rowRef} className="btn sm ghost" aria-disabled={busy || undefined} aria-label={`Cancel listening: ${s.note.split("\n")[0].slice(0, 60)} (${who})`}
      onClick={async () => {
        // aria-disabled, not disabled: a disabled button drops keyboard focus, and a failed cancel must keep it for the retry.
        if (busy) return;
        setBusy(true); onError(null);
        try { await api.cancelTeamsSubscription(s.id); await onDone(); } catch (e: any) { onError(`Couldn't cancel: ${e.message}`); setBusy(false); }
      }}>Cancel</button>
  );
}

/** Live subscriptions (active and paused) with Cancel, and the last day's ended ones. */
function Listening({ subs, onChange }: { subs: TeamsSubscription[]; onChange: () => Promise<unknown> }) {
  const { agents } = useStore();
  const live = subs.filter((s) => s.status !== "ended");
  const ended = subs.filter((s) => s.status === "ended");
  const heading = useRef<HTMLHeadingElement>(null);
  const cancels = useRef<(HTMLButtonElement | null)[]>([]);
  const [error, setError] = useState<{ id: string; msg: string } | null>(null);
  // After a cancel, focus the next row's Cancel, or the heading when none is left.
  // Only once the list has reloaded (and rendered): the cancelled row is gone by then, whatever the latency.
  const cancelled = async (i: number) => {
    await onChange();
    await new Promise((r) => requestAnimationFrame(r));
    const next = cancels.current.slice(i).find((el) => el && el.isConnected) ?? null;
    (next ?? heading.current)?.focus();
  };
  const row = (s: TeamsSubscription, i?: number) => {
    const a = agents.find((x) => x.id === s.instance.id);
    const who = s.target === "group" ? `→ group ${s.group?.name ?? "deleted"}` : s.instance.name ?? "deleted";
    const done = s.status === "ended";
    return (
      <div key={s.id}>
        <div className="row routine-row">
          <a className="routine-main" href={`#/agents/${s.instance.id}`}>
            {a && <Avatar name={a.name} color={a.color} size={24} />}
            <span className="routine-text">
              <strong title={noteTitle(s.note).full}>{noteTitle(s.note).short || "Listening to Teams"}</strong>
              <span className="hint">{s.target === "group" ? `${s.instance.name ?? "deleted"} ${who}` : who} · {filterSummary(s)}</span>
            </span>
          </a>
          <span className="routine-next">
            {done ? <span className="hint">{endReasonText(s.end_reason)}</span> : (
              <>
                {s.status === "paused" ? <span className="hint">{pausedText(s)}</span> : <span>{s.last_match_at ? <>Matched <time dateTime={s.last_match_at} title={new Date(s.last_match_at).toLocaleString()}>{agoText(s.last_match_at)}</time></> : "No match yet"}</span>}
                <span className="hint">Ends <time dateTime={s.expires_at} title={new Date(s.expires_at).toLocaleString()}>{untilText(s.expires_at)}</time></span>
              </>
            )}
          </span>
          {!done && <CancelRow s={s} rowRef={(el) => { cancels.current[i ?? 0] = el; }} onDone={() => cancelled(i ?? 0)} onError={(m) => setError(m ? { id: s.id, msg: m } : null)} />}
        </div>
        {error?.id === s.id && <div className="error-box" role="alert">{error.msg}</div>}
      </div>
    );
  };
  cancels.current.length = live.length;
  return (
    <>
      <h2 ref={heading} tabIndex={-1}>Listening</h2>
      <p className="hint" style={{ marginTop: -4 }}>Agents start listening when a task needs replies from Teams, and stop when the task ends. A match wakes the agent.</p>
      {live.length > 0 ? <div className="rows">{live.map((s, i) => row(s, i))}</div> : <p className="hint">No agent is listening right now. Agents start when a task needs replies from Teams.</p>}
      {ended.length > 0 && (
        <details style={{ marginTop: 8 }}>
          <summary className="hint">Last day: {ended.length} ended</summary>
          <div className="rows">{ended.map((s) => row(s))}</div>
        </details>
      )}
    </>
  );
}

function untilText(iso: string) {
  const m = Math.round((new Date(iso).getTime() - Date.now()) / 60000);
  if (m < 1) return "in under a minute";
  if (m < 60) return `in ${m} min`;
  const h = Math.floor(m / 60);
  return h < 24 ? `in ${h} h` : `in ${Math.floor(h / 24)} d`;
}

/** The last 20 messages, collapsed: debugging, and which agent sent what. */
function RecentMessages() {
  const { onEvent } = useStore();
  const [list, setList] = useState<TeamsMessage[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => api.teamsMessages(20).then((r) => { if (alive) { setList(r.messages); setErr(null); } }).catch((e) => alive && setErr(e.message));
    load();
    const off = onEvent((e: any) => { if (e.type === "teams.updated") load(); });
    return () => { alive = false; off(); };
  }, [onEvent]);
  return (
    <details style={{ marginTop: 16 }}>
      <summary><h2 style={{ display: "inline", fontSize: "inherit" }}>Recent messages{list ? ` (${list.length})` : ""}</h2></summary>
      {err && <div className="error-box">Couldn't read the messages: {err}</div>}
      {list && list.length === 0 && <p className="hint">No messages seen yet. They appear once a chat gets a new message while the Teams window is open.</p>}
      {list && list.length > 0 && (
        <div className="rows">
          {list.map((m) => {
            const failed = m.direction === "out" && (m.status === "failed" || m.status === "timeout");
            const by = m.sent_by?.name ?? "an agent";
            return (
              <div key={m.id} className="row teams-msg">
                <time dateTime={m.ts} title={new Date(m.ts).toLocaleString()}>{relTime(m.ts)}</time>
                <span className="teams-chat">{m.chat_title || "—"}</span>
                <span className="teams-sender">{m.direction === "out" ? `You · sent by ${by}` : m.sender || "?"}</span>
                <button className={`teams-text${open === m.id ? " open" : ""}`} title={m.text} aria-expanded={open === m.id} onClick={() => setOpen(open === m.id ? null : m.id)}>{m.text}</button>
                {failed && <span className="teams-fail">✖ Not sent: {sendErrorText(m.error)}</span>}
                {m.direction === "out" && !failed && m.status !== "sent" && <span className="hint">{m.status === "picked" ? "Sending…" : "Queued"}</span>}
              </div>
            );
          })}
        </div>
      )}
    </details>
  );
}
