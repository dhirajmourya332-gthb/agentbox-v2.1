import { useEffect, useState } from "react";
import { useStore } from "../store.tsx";
import { api, type Settings as SettingsData } from "../api.ts";

/**
 * The owner's settings (server/src/settings.ts). How many tasks may be live at once, when conversations are compacted (the
 * New task page links here when that limit is reached), and whether Work lists group workspaces.
 */
export function Settings() {
  const [s, setS] = useState<SettingsData | null>(null);
  const [limit, setLimit] = useState("");
  const [compact, setCompact] = useState("");
  const [compactBusy, setCompactBusy] = useState(false);
  const [compactSaved, setCompactSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = () => api.settings().then((d) => { setS(d); setLimit(String(d.max_live_tasks)); setCompact(String(d.compact_at_tokens / 1000)); }, (e) => setError(e.message));
  useEffect(() => { load(); }, []);

  const n = Number(limit);
  const valid = !!s && Number.isInteger(n) && n >= s.min_live_tasks && n <= s.limit_live_tasks;
  const changed = !!s && valid && n !== s.max_live_tasks;

  // Shown and typed in thousands of tokens; stored in tokens.
  const ck = Number(compact);
  const compactValid = !!s && compact !== "" && Number.isInteger(ck) && ck * 1000 >= s.min_compact_at_tokens && ck * 1000 <= s.limit_compact_at_tokens;
  const compactChanged = compactValid && ck * 1000 !== s!.compact_at_tokens;
  async function saveCompact() {
    if (!compactChanged) return;
    setCompactBusy(true);
    setError(null);
    setCompactSaved(false);
    try {
      const d = await api.saveSettings({ compact_at_tokens: ck * 1000 });
      setS(d);
      setCompact(String(d.compact_at_tokens / 1000));
      setCompactSaved(true);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setCompactBusy(false);
    }
  }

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
              most 6 turns run at once (the rest queue), whatever this limit is. Default {s.default_max_live_tasks}; from {s.min_live_tasks} to {s.limit_live_tasks}.
              {!valid && limit !== "" ? ` Enter a whole number from ${s.min_live_tasks} to ${s.limit_live_tasks}.` : ""}
            </span>
          )}
        </div>

        <div className="field">
          <label htmlFor="s-compact" style={{ fontWeight: 500 }}>Compact context at</label>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
            <input id="s-compact" className="text" type="number" inputMode="numeric" style={{ width: 120 }}
              min={s ? s.min_compact_at_tokens / 1000 : undefined} max={s ? s.limit_compact_at_tokens / 1000 : undefined} value={compact}
              onChange={(e) => { setCompact(e.target.value); setCompactSaved(false); }}
              onKeyDown={(e) => { if (e.key === "Enter") saveCompact(); }} disabled={!s} />
            <span className="hint" style={{ whiteSpace: "nowrap" }}>k tokens</span>
            <button className="btn primary" onClick={saveCompact} disabled={!compactChanged || compactBusy}>{compactBusy ? "Saving…" : "Save"}</button>
            {compactSaved && <span className="hint" role="status">Saved. It applies from the next turn.</span>}
          </div>
          {s && (
            <span className="hint">
              Once an agent's conversation reaches this size, agentbox summarises it between turns. Higher keeps more detail but makes every turn
              cost more. Claude also compacts on its own near the model's limit (200k on most models), so values above about 160k only matter
              on 1M-context models. Default {s.default_compact_at_tokens / 1000}k; from {s.min_compact_at_tokens / 1000}k to {s.limit_compact_at_tokens / 1000}k.
              {!compactValid && compact !== "" ? ` Enter a whole number from ${s.min_compact_at_tokens / 1000} to ${s.limit_compact_at_tokens / 1000}.` : ""}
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
      </div>
    </div>
  );
}
