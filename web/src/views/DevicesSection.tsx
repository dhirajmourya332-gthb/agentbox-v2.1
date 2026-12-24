import { useEffect, useRef, useState } from "react";
import { api, type BenchStatus } from "../api.ts";
import { useStore } from "../store.tsx";
import { explain, ipcMessage } from "../deviceErrors.ts";
import type { AgentboxDesktop, DeviceShare } from "../desktop.ts";
import { runDeviceFlow, STAGE_NAME, STAGE_TEXT, type Stage, type TestResult } from "../deviceFlow.ts";

type Tone = "ok" | "warn" | "bad";

/** Settings → Devices on this computer. Rendered only inside the desktop app (window.agentboxDesktop). */
export function DevicesSection({ app }: { app: AgentboxDesktop }) {
  const { onEvent } = useStore();
  const [st, setSt] = useState<DeviceShare | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [bench, setBench] = useState<BenchStatus | null>(null);
  const pending = useRef(false);
  // Switching on: set up on the agentbox → connect this computer → test. `stage` is the one running.
  const [stage, setStage] = useState<Stage | null>(null);
  const [failed, setFailed] = useState<{ stage: Stage; message: string } | null>(null);
  const [test, setTest] = useState<TestResult | null>(null);
  const watchers = useRef(new Set<(s: DeviceShare) => void>());

  useEffect(() => {
    let live = true;
    app.devices.status().then((s) => live && setSt(s), (e) => live && setError(ipcMessage(e)));
    const off = app.devices.onChange((s) => { if (live) { setSt(s); setError(null); watchers.current.forEach((f) => f(s)); } });
    return () => { live = false; off(); };
  }, [app]);

  // The device list is what the agentbox itself sees (it knows ids, /dev/bench paths and "in use").
  const loadBench = () => api.benchStatus().then(setBench, () => {});
  useEffect(() => { if (st?.state === "connected") loadBench(); }, [st?.state, st?.devices]);
  useEffect(() => onEvent((e: any) => { if (e.type === "bench.status") setBench(e.status); }), [onEvent]);

  // Resolves once the app's bridge is connected; rejects when it can't be (or after 30 s).
  const waitConnected = (first: DeviceShare) => new Promise<void>((resolve, reject) => {
    const end = (f: () => void) => { clearTimeout(timer); watchers.current.delete(check); f(); };
    const check = (s: DeviceShare) => {
      if (s.state === "connected") end(resolve);
      else if (s.state === "off") end(() => reject(new Error("Sharing was switched off")));
      else if (s.state === "error" && !explain(s.detail)?.retrying) end(() => reject(new Error(explain(s.detail)?.text ?? s.detail ?? "Couldn't connect")));
    };
    const timer = setTimeout(() => end(() => reject(new Error("This computer couldn't connect to the agentbox in 30 seconds."))), 30_000);
    watchers.current.add(check);
    check(first);
  });
  async function start(restart: boolean) {
    if (pending.current) return; // ignored until the change settles
    pending.current = true; setBusy(true); setError(null); setFailed(null); setTest(null);
    try {
      const r = await runDeviceFlow({
        enable: () => api.benchEnable(), share: (on) => app.devices.set(on), waitConnected, test: () => api.benchTest(),
      }, setStage, restart);
      if (r.ok === true) setTest(r.test);
      else if (r.ok === false) { setFailed({ stage: r.stage, message: r.message }); if (r.test) setTest(r.test); }
      setSt(await app.devices.status());
    } finally { pending.current = false; setBusy(false); setStage(null); }
  }
  async function change(on: boolean) {
    if (on) return start(false);
    if (pending.current) return;
    pending.current = true; setBusy(true); setError(null); setFailed(null); setTest(null);
    try { setSt(await app.devices.set(false)); }
    catch (e: any) { setError(`Couldn't change device sharing: ${ipcMessage(e)}`); }
    finally { pending.current = false; setBusy(false); }
  }

  const state = st?.state ?? "off";
  const on = state !== "off" || !!stage;
  const why = state === "error" || state === "reconnecting" ? explain(st?.detail ?? null) : null;
  // An unreachable agentbox retries by itself: shown as reconnecting, not as an error.
  const view = state === "error" && why?.retrying ? "reconnecting" : state;
  const devices = bench?.connected ? bench.devices : [];

  let line: { tone: Tone; text: string } | null = null;
  if (stage) line = { tone: "warn", text: STAGE_TEXT[stage] };
  else if (failed) line = { tone: "bad", text: `Couldn't turn it on. Failed at: ${STAGE_NAME[failed.stage].toLowerCase()}.` };
  else if (view === "starting") line = { tone: "warn", text: "Connecting…" };
  else if (view === "reconnecting") line = { tone: "warn", text: "Connection lost. Reconnecting…" };
  else if (view === "connected") line = { tone: "ok", text: `On${test?.ok ? " · tested" : ""} · ${devices.length ? `sharing ${devices.length} device${devices.length === 1 ? "" : "s"}` : "no USB devices found. Plug one in and it shows up here."}` };
  else if (view === "waiting") line = { tone: "warn", text: "The Device bridge is off on this agentbox." };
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
              {view === "waiting" && !stage && <button className="btn sm" onClick={() => start(true)}>Set it up</button>}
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
        {test && !stage && (
          <ul className="bench-test">
            {test.steps.map((t) => <li key={t.name} className={t.ok ? "ok" : "bad"}>{t.ok ? "✔" : "✖"} <strong>{t.name}</strong> <span className="hint">{t.detail}</span></li>)}
          </ul>
        )}
        {failed && !stage && (
          <div className="error-box" role="alert">
            {failed.message}
            <div><button className="btn sm" onClick={() => start(true)}>Try again</button></div>
          </div>
        )}
        {view === "error" && !failed && !stage && (
          <div className="error-box" role="alert">
            {why ? why.text : `Couldn't share devices${st?.detail ? `: ${st.detail}` : "."}`}
            {why?.link && <> <a href="#/integrations">Open Integrations</a></>}
            <div><button className="btn sm" onClick={() => start(true)}>Try again</button></div>
          </div>
        )}
        {error && <div className="error-box" role="alert">{error}</div>}
      </div>
    </>
  );
}
