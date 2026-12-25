import { useEffect, useState } from "react";
import { useStore } from "../store.tsx";
import { api, type Settings as SettingsData } from "../api.ts";
import { desktop } from "../desktop.ts";
import { DevicesSection } from "./DevicesSection.tsx";

/**
 * The owner's settings (server/src/settings.ts). How many tasks may be live at once (the
 * New task page links here when that limit is reached), and whether Work lists group workspaces.
 */
export function Settings() {
  const [s, setS] = useState<SettingsData | null>(null);
  const [limit, setLimit] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [running, setRunning] = useState("");
  const [runSaved, setRunSaved] = useState(false);
  const [runBusy, setRunBusy] = useState(false);

  const load = () => api.settings().then((d) => { setS(d); setLimit(String(d.max_live_tasks)); setRunning(String(d.max_running_turns)); }, (e) => setError(e.message));
  useEffect(() => { load(); }, []);

  const n = Number(limit);
  const valid = !!s && Number.isInteger(n) && n >= s.min_live_tasks && n <= s.limit_live_tasks;
  const changed = !!s && valid && n !== s.max_live_tasks;
  const rn = Number(running);
  const runValid = !!s && Number.isInteger(rn) && rn >= s.min_running_turns && rn <= s.limit_running_turns;
  const runChanged = !!s && runValid && rn !== s.max_running_turns;


  // The store follows settings.updated, so a change made on the phone shows here too.
  const { showGroupWorkspaces } = useStore();
  const [groupPending, setGroupPending] = useState<boolean | null>(null);
  const [groupBusy, setGroupBusy] = useState(false);
  const [groupSaved, setGroupSaved] = useState(false);
  async function setShowGroups(value: boolean) {
    setGroupBusy(true);
    setGroupPending(value);
    setError(null);
    setGroupSaved(false);
    try {
      setS(await api.saveSettings({ show_group_workspaces: value }));
      setGroupSaved(true);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setGroupPending(null);
      setGroupBusy(false);
    }
  }

  const { usageTracking } = useStore();
  const [usagePending, setUsagePending] = useState<boolean | null>(null);
  const [usageBusy, setUsageBusy] = useState(false);
  const [usageSaved, setUsageSaved] = useState<boolean | null>(null);
  async function setUsage(value: boolean) {
    setUsageBusy(true);
    setUsagePending(value);
    setError(null);
    setUsageSaved(null);
    try {
      setS(await api.saveSettings({ usage_tracking: value }));
      setUsageSaved(value);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setUsagePending(null);
      setUsageBusy(false);
    }
  }

  async function save() {
    if (!changed) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const d = await api.saveSettings({ max_live_tasks: n });
      setS(d);
      setLimit(String(d.max_live_tasks));
      setSaved(true);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function saveRunning() {
    if (!runChanged) return;
    setRunBusy(true);
    setError(null);
    setRunSaved(false);
    try {
      const d = await api.saveSettings({ max_running_turns: rn });
      setS(d);
      setRunning(String(d.max_running_turns));
      setRunSaved(true);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setRunBusy(false);
    }
  }

  return (
    <div className="page">
      <div className="page-inner" style={{ maxWidth: 680, display: "flex", flexDirection: "column", gap: 20 }}>
        <div>
          <h1>Settings</h1>
          <p className="lede" style={{ marginBottom: 0 }}>How this agentbox runs.</p>
        </div>
        {error && <div className="error-box" role="alert">{error}</div>}

        <div className="field">
          <label htmlFor="s-live" style={{ fontWeight: 500 }}>Live tasks at once</label>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <input id="s-live" className="text" type="number" inputMode="numeric" style={{ width: 120 }}
              min={s?.min_live_tasks} max={s?.limit_live_tasks} value={limit}
              onChange={(e) => { setLimit(e.target.value); setSaved(false); }}
              onKeyDown={(e) => { if (e.key === "Enter") save(); }} disabled={!s} />
            <button className="btn primary" onClick={save} disabled={!changed || busy}>{busy ? "Saving…" : "Save"}</button>
            {saved && <span className="hint" role="status">Saved. It applies to the next task.</span>}
          </div>
          {s && (
            <span className="hint">
              {s.live_tasks} live now. Every task that hasn't been finished counts, including helpers an agent started, routines and groups.
              A waiting task costs nothing but its folder (and repo checkouts) on disk: Claude only runs while a task takes a turn, and at
              most {s.max_running_turns} turns run at once (the rest queue; see Agents running at once), whatever this limit is. Default {s.default_max_live_tasks}; from {s.min_live_tasks} to {s.limit_live_tasks}.
              {!valid && limit !== "" ? ` Enter a whole number from ${s.min_live_tasks} to ${s.limit_live_tasks}.` : ""}
            </span>
          )}
        </div>

        <div className="field">
          <label htmlFor="s-running" style={{ fontWeight: 500 }}>Agents running at once</label>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <input id="s-running" className="text" type="number" inputMode="numeric" style={{ width: 120 }}
              min={s?.min_running_turns} max={s?.limit_running_turns} value={running}
              onChange={(e) => { setRunning(e.target.value); setRunSaved(false); }}
              onKeyDown={(e) => { if (e.key === "Enter") saveRunning(); }} disabled={!s || s.running_turns_pinned} />
            <button className="btn primary" onClick={saveRunning} disabled={!runChanged || runBusy || !!s?.running_turns_pinned}>{runBusy ? "Saving…" : "Save"}</button>
            {runSaved && <span className="hint" role="status">Saved. It applies at once.</span>}
          </div>
          {s && (
            <span className="hint">
              {s.running_turns} running now.{s.running_turns_pinned ? " Set by AGENTBOX_MAX_RUNNING." : ""} Each running agent is a Claude process using memory on this
              computer; raise it only if the VM has room. Lowering it lets running turns finish and holds new ones. Default {s.default_max_running_turns}; from {s.min_running_turns} to {s.limit_running_turns}.
              {!s.running_turns_pinned && !runValid && running !== "" ? ` Enter a whole number from ${s.min_running_turns} to ${s.limit_running_turns}.` : ""}
            </span>
          )}
        </div>

        <div className="field">
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <label htmlFor="s-group-ws" style={{ fontWeight: 500, display: "flex", gap: 8, alignItems: "center" }}>
              {/* Not disabled while saving (focus would jump); changes are ignored until the save ends. */}
              <input id="s-group-ws" type="checkbox" aria-describedby="s-group-ws-help" checked={groupPending ?? showGroupWorkspaces}
                disabled={!s} onChange={(e) => { if (!groupBusy) setShowGroups(e.target.checked); }} />
              Show group workspaces in Work
            </label>
            <span className="hint" role="status">{groupSaved ? "Saved." : ""}</span>
          </div>
          <span className="hint" id="s-group-ws-help">
            Workspaces a group launches are listed in Work next to your own tasks. Turn this off to reach them from the group's Workspaces
            button instead. Ones waiting on you stay in Work. Nothing is deleted.
          </span>
        </div>

        <div className="field">
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <label htmlFor="s-usage" style={{ fontWeight: 500, display: "flex", gap: 8, alignItems: "center" }}>
              <input id="s-usage" type="checkbox" aria-describedby="s-usage-help" checked={usagePending ?? usageTracking}
                disabled={!s} onChange={(e) => { if (!usageBusy) setUsage(e.target.checked); }} />
              Track token usage
            </label>
            <span className="hint" role="status">
              {usageSaved === null ? "" : <>Saved. {usageSaved && <a href="#/usage">Open Usage</a>}</>}
            </span>
          </div>
          <span className="hint" id="s-usage-help">
            Adds a Usage page with what your agents spend in tokens and estimated cost, by workspace, group, routine and task, with trends.
            While it's on, agentbox also checks your Claude plan limits every 15 minutes. Turning it off hides the page; nothing is deleted.
          </span>
        </div>

        {desktop() && <DevicesSection app={desktop()!} />}
      </div>
    </div>
  );
}
