import { useEffect, useRef, useState } from "react";
import { api, type BenchStatus } from "../api.ts";
import { useStore } from "../store.tsx";
import type { AgentboxDesktop, DeviceShare } from "../desktop.ts";

type Tone = "ok" | "warn" | "bad";

/** What the desktop app's bridge says went wrong, in words the owner can act on (null: show it as is). */
function explain(detail: string | null): { text: string; link?: boolean; retrying?: boolean } | null {
  const d = detail ?? "";
  if (/\b401\b|token|rejected|refused/i.test(d)) return { text: "The agentbox refused this computer. Reconnect the Device bridge in Integrations.", link: true };
  if (/ENOTFOUND|ECONN|ETIMEDOUT|unreachable|fetch failed|timed out/i.test(d)) return { text: "Can't reach the agentbox from this computer. Check your connection; it retries by itself.", retrying: true };
  if (/EACCES|permission denied/i.test(d)) {
    const port = /\/dev\/\S+|COM\d+/.exec(d)?.[0] ?? "the port";
    return { text: `This computer won't let the app open ${port}. On Linux, add yourself to the dialout group and sign in again.` };
  }
  return null;
}

/** Settings → Devices on this computer. Rendered only inside the desktop app (window.agentboxDesktop). */
export function DevicesSection({ app }: { app: AgentboxDesktop }) {
  const { onEvent } = useStore();
  const [st, setSt] = useState<DeviceShare | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [bench, setBench] = useState<BenchStatus | null>(null);
  const pending = useRef(false);

  useEffect(() => {
    let live = true;
    app.devices.status().then((s) => live && setSt(s), (e) => live && setError(String(e?.message ?? e)));
    const off = app.devices.onChange((s) => { if (live) setSt(s); });
    return () => { live = false; off(); };
  }, [app]);

  // The device list is what the agentbox itself sees (it knows ids, /dev/bench paths and "in use").
  const loadBench = () => api.benchStatus().then(setBench, () => {});
  useEffect(() => { if (st?.state === "connected") loadBench(); }, [st?.state, st?.devices]);
  useEffect(() => onEvent((e: any) => { if (e.type === "bench.status") setBench(e.status); }), [onEvent]);

  async function change(on: boolean) {
    if (pending.current) return; // ignored until the change settles
    pending.current = true; setBusy(true); setError(null);
    try { setSt(await app.devices.set(on)); }
    catch (e: any) { setError(`Couldn't change device sharing: ${String(e?.message ?? e).replace(/^Error invoking remote method '[^']*': (Error: )?/, "")}`); }
    finally { pending.current = false; setBusy(false); }
  }
  async function retry() {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError(null);
    try { await app.devices.set(false); setSt(await app.devices.set(true)); }
    catch (e: any) { setError(`Couldn't change device sharing: ${String(e?.message ?? e)}`); }
    finally { pending.current = false; setBusy(false); }
  }

  const state = st?.state ?? "off";
  const on = state !== "off";
  const why = state === "error" || state === "reconnecting" ? explain(st?.detail ?? null) : null;
  // An unreachable agentbox retries by itself: shown as reconnecting, not as an error.
  const view = state === "error" && why?.retrying ? "reconnecting" : state;
  const devices = bench?.connected ? bench.devices : [];

  let line: { tone: Tone; text: string } | null = null;
  if (view === "starting") line = { tone: "warn", text: "Connecting…" };
  else if (view === "reconnecting") line = { tone: "warn", text: "Connection lost. Reconnecting…" };
  else if (view === "connected") line = { tone: "ok", text: devices.length ? `On · sharing ${devices.length} device${devices.length === 1 ? "" : "s"}` : "On · no USB devices found. Plug one in and it shows up here." };
  else if (view === "waiting") line = { tone: "warn", text: "Waiting for the Device bridge integration, which is off on this agentbox." };
  else if (view === "error") line = { tone: "bad", text: "Couldn't share devices." };

  return (
    <>
      <h2>Devices on this computer</h2>
      <div className="field">
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <label htmlFor="s-devices" style={{ fontWeight: 500, display: "flex", gap: 8, alignItems: "center" }}>
            {/* Not disabled while a change is pending (focus would jump); changes are ignored until it settles. */}
            <input id="s-devices" type="checkbox" aria-describedby="s-devices-help" checked={on} disabled={!st}
              onChange={(e) => { if (!busy) void change(e.target.checked); }} />
            Let agents use this computer's USB devices
          </label>
        </div>
        <span className="hint" id="s-devices-help">
          Agents on this agentbox can use USB serial devices plugged into this computer (Arduino, ESP32…): read, write and flash them, as <code>/dev/bench/&lt;id&gt;</code> on
          the agentbox. Sharing runs while the agentbox app is open, also in the background. Nothing listens on this computer.
        </span>
        <div role="status">
          {line && (
            <div className="bench-line">
              <span className={`dot ${line.tone}`} aria-hidden="true" />
              <span>{line.text}</span>
              {view === "waiting" && <a href="#/integrations">Turn it on in Integrations</a>}
            </div>
          )}
        </div>
        {view === "connected" && devices.length > 0 && (
          <ul className="bench-devices">
            {devices.map((d) => (
              <li key={d.id}><code>{d.id}</code> <span className="hint">{d.description}{d.vid ? ` · ${d.vid}:${d.pid}` : ""}</span> <code className="hint">{d.dev ?? d.url}</code>{d.in_use && <span className="tag">in use</span>}</li>
            ))}
          </ul>
        )}
        {view === "error" && (
          <div className="error-box" role="alert">
            {why ? why.text : `Couldn't share devices${st?.detail ? `: ${st.detail}` : "."}`}
            {why?.link && <> <a href="#/integrations">Open Integrations</a></>}
            <div><button className="btn sm" onClick={retry}>Try again</button></div>
          </div>
        )}
        {error && <div className="error-box" role="alert">{error}</div>}
      </div>
    </>
  );
}
