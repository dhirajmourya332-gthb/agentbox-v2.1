import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, type UsageItem, type UsageReport } from "../api.ts";
import { go } from "../router.ts";
import { useStore } from "../store.tsx";
import { Avatar, Icon } from "../components/ui.tsx";
import "./usage.css";
import { Spark, StackedBars, type Bar } from "../components/charts.tsx";

/**
 * The Usage page (server/src/usage.ts, spec: ux#24 usage-view-spec). Everything here is shown from one
 * GET /api/usage response; cost vs tokens is a client-side switch. Charts are inline SVG (components/charts.tsx).
 */
type Range = "24h" | "7d" | "30d";
type Unit = "cost" | "tokens";
const RANGES: { key: Range; label: string; prev: string }[] = [
  { key: "24h", label: "24 h", prev: "24 h" },
  { key: "7d", label: "7 days", prev: "7 days" },
  { key: "30d", label: "30 days", prev: "30 days" },
];
const CATS = [
  { key: "routines", label: "Routines", color: "var(--use-routines)" },
  { key: "groups", label: "Groups", color: "var(--use-groups)" },
  { key: "workspaces", label: "Workspaces", color: "var(--use-workspaces)" },
  { key: "rooms", label: "Task rooms", color: "var(--use-rooms)" },
  { key: "setup", label: "Setup", color: "var(--use-setup)" },
] as const;
const TABS = [
  { key: "workspaces", label: "Workspaces", cat: "var(--use-workspaces)" },
  { key: "groups", label: "Groups", cat: "var(--use-groups)" },
  { key: "routines", label: "Routines", cat: "var(--use-routines)" },
  { key: "rooms", label: "Task rooms", cat: "var(--use-rooms)" },
] as const;
type TabKey = (typeof TABS)[number]["key"];
// `insights[].kind` -> the kind of turn to filter "Most expensive turns" by.
const WASTE_KIND: Record<string, string> = { waste_wake_up: "wake_up", waste_continuation: "continuation", waste_compact: "compact" };
const FLAG: Record<string, number> = { wake_up: 0.2, continuation: 0.2, compact: 0.1 };

const store = (key: string, fallback: string) => { try { return localStorage.getItem(`agentbox.usage.${key}`) ?? fallback; } catch { return fallback; } };
const keep = (key: string, value: string) => { try { localStorage.setItem(`agentbox.usage.${key}`, value); } catch { /* storage unavailable */ } };

// ---- formatting (spec §10) ----
export const money = (v: number) => (v < 1 ? `$${v.toFixed(2)}` : v < 1000 ? `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : `$${Math.round(v).toLocaleString("en-US")}`);
export const tok = (n: number) => (n < 1000 ? String(Math.round(n)) : n < 1e6 ? `${Math.round(n / 1e3)}k` : n < 1e9 ? `${(n / 1e6).toFixed(1)}M` : `${(n / 1e9).toFixed(1)}B`);
const axisMoney = (v: number) => (v >= 1000 ? `$${Math.round(v / 1000)}k` : v >= 10 ? `$${Math.round(v)}` : `$${+v.toFixed(2)}`);
const axisTok = (v: number) => (v === 0 ? "0" : tok(v));
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
// Times follow the owner's timezone (data.timezone, set on each load), not the browser's, so the plan card matches the server's insight text.
let TZ: string | undefined;
const parts = (d: Date, o: Intl.DateTimeFormatOptions) => {
  let p: Intl.DateTimeFormatPart[];
  try { p = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour12: false, ...o }).formatToParts(d); } catch { p = new Intl.DateTimeFormat("en-GB", { hour12: false, ...o }).formatToParts(d); }
  return (t: string) => p.find((x) => x.type === t)?.value ?? "";
};
const hm = (d: Date) => { const g = parts(d, { hour: "2-digit", minute: "2-digit" }); return `${g("hour")}:${g("minute")}`; };
const dateTime = (iso: string | number) => { const d = new Date(iso); const g = parts(d, { day: "numeric", month: "short" }); return `${g("day")} ${g("month")} ${hm(d)}`; };
const dayTime = (iso: string) => { const d = new Date(iso); return `${parts(d, { weekday: "short" })("weekday")} ${hm(d)}`; };
/** "Mon ~03:15": rounded to 15 min, like the server's insight text. */
const approx = (iso: string) => { const d = new Date(Math.round(Date.parse(iso) / 900_000) * 900_000); return `${parts(d, { weekday: "short" })("weekday")} ~${hm(d)}`; };
const resetsIn = (iso: string | null) => {
  if (!iso) return "";
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return "resets now";
  if (ms >= 86400000) return `resets ${dayTime(iso)}`;
  const m = Math.round(ms / 60000);
  return m < 60 ? `resets in ${m} min` : `resets in ${Math.floor(m / 60)} h ${m % 60} min`;
};

/** The change against the previous period (spec §6): nothing unless it is meaningful. */
function Change({ cur, prev, complete, floor, unit, row = true }: { cur: number; prev: number; complete: boolean; floor: number; unit: Unit; row?: boolean }) {
  if (!complete) return null;
  const f = (v: number) => (unit === "cost" ? money(v) : `${tok(v)} tokens`);
  const title = `${f(cur)} vs ${f(prev)} in the previous period`;
  if (row && cur < floor) return null;
  if (prev <= 0) return row ? <span className="chg up" title={title}>new</span> : null;
  if (row && prev < floor) return null;
  const d = (cur - prev) / prev;
  if (Math.abs(d) < 0.2) return null;
  const up = d > 0;
  const text = d >= 1 ? `${(cur / prev).toFixed(1)}×` : `${Math.round(Math.abs(d) * 100)} %`;
  return <span className={`chg ${up ? "up" : "down"}`} title={title}>{up ? "▲" : "▼"} {text}</span>;
}

export function Usage({ range: routeRange }: { range?: Range }) {
  const { usageTracking, routines, everyone, activityVersion } = useStore();
  // The store learns the setting a moment after load: confirm before showing "off", so a reload doesn't flash it.
  const [settingOn, setSettingOn] = useState<boolean | null>(null);
  useEffect(() => { if (!usageTracking) api.settings().then((s) => setSettingOn(s.usage_tracking), () => setSettingOn(false)); }, [usageTracking]);
  const on = usageTracking || settingOn === true;

  const stored = store("range", "7d");
  const range: Range = routeRange ?? (stored === "24h" || stored === "30d" ? stored : "7d");
  const [unit, setUnit] = useState<Unit>(store("unit", "cost") === "tokens" ? "tokens" : "cost");
  const [tab, setTab] = useState<TabKey>("workspaces");
  const [showAll, setShowAll] = useState(false);
  const [asTable, setAsTable] = useState(false);
  const [kind, setKind] = useState<string | null>(null);
  const [turnsOpen, setTurnsOpen] = useState(false);
  const [effOpen, setEffOpen] = useState(store("eff", "0") === "1");
  const [data, setData] = useState<UsageReport | null>(null);
  const [filtered, setFiltered] = useState<UsageReport["outliers"] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [fetchedAt, setFetchedAt] = useState<Date | null>(null);
  const last = useRef(0);
  const planRef = useRef<HTMLDivElement>(null);
  const effRef = useRef<HTMLDetailsElement>(null);
  const turnsRef = useRef<HTMLDetailsElement>(null);

  const load = useCallback(() => {
    last.current = Date.now();
    return api.usage(range).then((d) => { TZ = d.timezone; setData(d); setFailed(null); setFetchedAt(new Date()); }, (e) => setFailed(e.message));
  }, [range]);
  useEffect(() => { setShowAll(false); if (on) load(); }, [on, load]);
  // Refresh every minute while the tab is visible, and when a turn finished (at most every 15 s).
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => { if (document.visibilityState === "visible") load(); }, 60000);
    return () => clearInterval(t);
  }, [on, load]);
  useEffect(() => {
    if (!on || !data) return;
    const t = setTimeout(load, Math.max(1500, 15000 - (Date.now() - last.current)));
    return () => clearTimeout(t);
  }, [activityVersion]);
  // The kind filter of "Most expensive turns" is asked of the server (its top 10 for that kind).
  useEffect(() => {
    if (!on || !kind) { setFiltered(null); return; }
    api.usage(range, kind).then((d) => setFiltered(d.outliers), () => setFiltered([]));
  }, [on, kind, range, data?.generated_at]);

  const pick = (key: Range) => { keep("range", key); go({ name: "usage", range: key }); };
  const pickUnit = (u: Unit) => { setUnit(u); keep("unit", u); };
  const val = (x: { cost: number; tokens: number }) => (unit === "cost" ? x.cost : x.tokens);
  const fmt = (v: number) => (unit === "cost" ? money(v) : tok(v));
  const busy = !!data && data.range !== range;

  const openTurns = (k: string | null) => { setKind(k); setTurnsOpen(true); setTimeout(() => turnsRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }), 0); };

  const head = (
    <>
      <div className="use-title">
        <div>
          <h1>Usage</h1>
          <p className="lede">{on ? `What your agents ${unit === "cost" ? "spent" : "used"}. Updates every minute.` : "Token usage and estimated cost."}</p>
        </div>
        {on && (
          <div className="use-switches">
            <div className="segmented" role="group" aria-label="Range">
              {RANGES.map((r) => <button key={r.key} aria-pressed={range === r.key} onClick={() => pick(r.key)}>{r.label}</button>)}
            </div>
            <div className="segmented" role="group" aria-label="Show">
              <button aria-pressed={unit === "cost"} onClick={() => pickUnit("cost")}>Cost</button>
              <button aria-pressed={unit === "tokens"} onClick={() => pickUnit("tokens")}>Tokens</button>
            </div>
          </div>
        )}
      </div>
    </>
  );

  if (!on) {
    return (
      <div className="page"><div className="page-inner use" style={{ maxWidth: 1000 }}>
        {head}
        {settingOn === null ? <div className="use-skel" style={{ height: 40 }} /> : (
          <div className="card use-off">
            <p>Usage tracking is off.</p>
            <a className="btn primary" href="#/settings">Turn on in Settings</a>
          </div>
        )}
      </div></div>
    );
  }

  const prevLabel = RANGES.find((r) => r.key === range)!.prev;
  return (
    <div className="page"><div className="page-inner use" style={{ maxWidth: 1000 }}>
      {head}
      {failed && data && (
        <p className="hint use-stale" role="status">Couldn't refresh. Showing data from {fetchedAt ? hm(fetchedAt) : "earlier"}. <button className="link" onClick={load}>Retry</button></p>
      )}
      {failed && !data && <div className="error-box" role="alert" title={failed}>Couldn't load usage. <button className="link" onClick={load}>Retry</button></div>}
      {!data && !failed && <Skeleton />}
      {data && (
        <div className={`use-body${busy ? " busy" : ""}`} aria-busy={busy}>
          <PlanCard data={data} refEl={planRef} />
          <Headline data={data} unit={unit} fmt={fmt} prevLabel={prevLabel} />
          <Insights data={data} onKind={openTurns} onEff={() => { setEffOpen(true); keep("eff", "1"); setTimeout(() => effRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }), 0); }} onPlan={() => planRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" })} />
          {data.headline.turns > 0 && <>
            <TrendCard data={data} unit={unit} fmt={fmt} asTable={asTable} setAsTable={setAsTable} />
            <TopCard data={data} unit={unit} fmt={fmt} val={val} tab={tab} setTab={setTab} showAll={showAll} setShowAll={setShowAll} routines={routines} />
            <div className="use-pair">
              <KindCard data={data} unit={unit} fmt={fmt} val={val} onKind={openTurns} />
              <RoleCard data={data} fmt={fmt} val={val} />
            </div>
            <details className="use-fold" ref={effRef} open={effOpen} onToggle={(e) => { const o = (e.target as HTMLDetailsElement).open; setEffOpen(o); keep("eff", o ? "1" : "0"); }}>
              <summary>
                <span>Efficiency</span>
                <span className="hint">cache hit {data.efficiency.cache_hit === null ? "–" : `${data.efficiency.cache_hit.toFixed(1)} %`} · {data.efficiency.cost_per_turn === null ? "–" : `${money(data.efficiency.cost_per_turn)} a turn`} · {data.efficiency.compactions.count} compaction{data.efficiency.compactions.count === 1 ? "" : "s"}</span>
              </summary>
              <Efficiency data={data} unit={unit} />
            </details>
            <details className="use-fold" ref={turnsRef} open={turnsOpen} onToggle={(e) => setTurnsOpen((e.target as HTMLDetailsElement).open)}>
              <summary>
                <span>Most expensive turns</span>
                {data.outliers[0] && <span className="hint">top: {money(data.outliers[0].cost)} · {data.outliers[0].agent_name} · {dateTime(data.outliers[0].at)}</span>}
              </summary>
              <Turns rows={kind ? filtered : data.outliers} kind={kind} label={data.by_kind.find((k) => k.kind === kind)?.label ?? kind} clear={() => setKind(null)} everyone={everyone} />
            </details>
          </>}
        </div>
      )}
    </div></div>
  );
}

function Skeleton() {
  return (
    <div aria-hidden="true" className="use-body">
      <div className="use-skel" style={{ height: 76 }} />
      <div className="use-skel" style={{ height: 44, width: "60%" }} />
      <div className="use-skel" style={{ height: 60 }} />
      <div className="use-skel" style={{ height: 240 }} />
      <div className="use-skel" style={{ height: 300 }} />
    </div>
  );
}

function PlanCard({ data, refEl }: { data: UsageReport; refEl: React.RefObject<HTMLDivElement | null> }) {
  const p = data.plan;
  if (!p.available) return null; // an API-key install: no plan, nothing to show
  const unavailable = p.reason === "error";
  return (
    <div className="card use-plan" ref={refEl}>
      <h2>Claude plan</h2>
      {p.windows.length === 0 && (
        <p className="hint">{unavailable ? `Plan limits unavailable right now.${p.checked_at ? ` Last checked ${hm(new Date(p.checked_at))}.` : ""}` : "Checking your plan limits…"}</p>
      )}
      {p.windows.map((w) => {
        const tone = w.used_pct >= 90 ? "bad" : w.used_pct >= 75 ? "warn" : "";
        return (
          <div key={w.key} className="use-win">
            <span className="use-win-label">{w.label}</span>
            <span className="use-bar" role="img" aria-label={`${w.label}: ${Math.round(w.used_pct)} % used`}><i className={tone} style={{ width: `${Math.min(100, w.used_pct)}%` }} /></span>
            <b className={`use-pct ${tone}`}>{w.used_pct >= 90 && <Icon name="alert" size={13} />}{Math.round(w.used_pct)} %</b>
            <span className="hint use-resets">{resetsIn(w.resets_at)}</span>
            <Spark values={w.spark} w={90} h={20} color={tone ? `var(--${tone})` : "var(--accent)"} />
            {w.forecast_full_at && <span className="use-forecast"><Icon name="alert" size={13} /> At this pace: full {approx(w.forecast_full_at)}</span>}
          </div>
        );
      })}
      {p.windows.length > 0 && unavailable && <p className="hint">Plan limits unavailable right now.{p.checked_at ? ` Last checked ${hm(new Date(p.checked_at))}.` : ""}</p>}
    </div>
  );
}

function Headline({ data, unit, fmt, prevLabel }: { data: UsageReport; unit: Unit; fmt: (v: number) => string; prevLabel: string }) {
  const h = data.headline;
  const other = unit === "cost" ? `${tok(h.tokens)} tokens` : `${money(h.cost)} est. cost`;
  const sinceTok = data.since.tokens, sinceCost = data.since.cost;
  const notes: string[] = [];
  if (!sinceTok || data.from < sinceTok) notes.push(sinceTok ? `Token counts since ${dateTime(sinceTok)}.` : "No token counts yet.");
  if (sinceCost && data.from < sinceCost) notes.push(`Cost history since ${dateTime(sinceCost)}.`);
  return (
    <div className="use-head">
      <div className="use-head-main">
        <span className="use-big">{fmt(unit === "cost" ? h.cost : h.tokens)}</span>
        <span className="hint">{unit === "cost" ? "est. cost" : "tokens"}</span>
        {h.turns > 0 && <Change unit={unit} row={false} cur={unit === "cost" ? h.cost : h.tokens} prev={unit === "cost" ? h.prev.cost : h.prev.tokens} complete={unit === "cost" ? h.prev.complete_cost : h.prev.complete_tokens} floor={0} />}
        <span className="hint">vs previous {prevLabel}</span>
        <span className="hint use-other">{other} · {h.turns.toLocaleString("en-US")} turns</span>
      </div>
      {notes.length > 0 && <p className="hint">{notes.join(" ")}</p>}
    </div>
  );
}

function Insights({ data, onKind, onEff, onPlan }: { data: UsageReport; onKind: (k: string) => void; onEff: () => void; onPlan: () => void }) {
  return (
    <section aria-labelledby="use-ins">
      <h2 id="use-ins">What stands out</h2>
      {data.insights.length === 0
        ? <p className="hint">{data.headline.turns === 0 ? `No agent turns in the last ${data.range === "24h" ? "24 h" : data.range === "7d" ? "7 days" : "30 days"}.` : "Nothing unusual: spend is steady and spread out."}</p>
        : (
          <ul className="use-ins">
            {data.insights.map((i, n) => {
              const text = <span>{i.parts.map((p, k) => (p.strong ? <strong key={k}>{p.text}</strong> : <span key={k}>{p.text}</span>))}</span>;
              const act = WASTE_KIND[i.kind] ? { label: "→ see turns", run: () => onKind(WASTE_KIND[i.kind]) }
                : i.kind === "cache_drop" ? { label: "→ see efficiency", run: onEff }
                : i.kind === "limit_pace" ? { label: "→ see plan", run: onPlan }
                : null;
              return (
                <li key={n}>
                  {text}{" "}
                  {act ? <button className="link" onClick={act.run}>{act.label}</button> : i.link ? <a href={i.link}>→ open</a> : null}
                </li>
              );
            })}
          </ul>
        )}
    </section>
  );
}

function TrendCard({ data, unit, fmt, asTable, setAsTable }: { data: UsageReport; unit: Unit; fmt: (v: number) => string; asTable: boolean; setAsTable: (v: boolean) => void }) {
  const hourly = data.bucket === "hour";
  const sinceTok = data.since.tokens ? new Date(data.since.tokens).getTime() : Infinity;
  const step = hourly ? 3600000 : 86400000;
  const n = data.series.length;
  const bars: Bar[] = data.series.map((s, i) => {
    const d = new Date(s.start);
    const label = hourly ? `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}, ${hm(d)}` : `${i === n - 1 ? "Today, " : ""}${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`;
    return { start: s.start, label, parts: CATS.map((c) => s.by[c.key][unit]), noData: unit === "tokens" && d.getTime() + step <= sinceTok };
  });
  const xLabels = data.series.map((s, i) => {
    const d = new Date(s.start);
    if (hourly) return d.getHours() % 3 === 0 ? hm(d) : null;
    if (i === n - 1) return "Today";
    if (n <= 7) return `${DAYS[d.getDay()]} ${d.getDate()}`;
    return (n - 1 - i) % 5 === 0 ? `${d.getDate()} ${MONTHS[d.getMonth()]}` : null;
  });
  const totals = CATS.map((c, k) => bars.reduce((a, b) => a + (b.noData ? 0 : b.parts[k]), 0));
  const sums = bars.map((b) => b.parts.reduce((a, c) => a + c, 0));
  const hi = sums.indexOf(Math.max(...sums));
  const title = `${unit === "cost" ? "Spend" : "Tokens"} by ${hourly ? "hour" : "day"}`;
  const summary = `${title}, last ${data.range === "24h" ? "24 hours" : data.range === "7d" ? "7 days" : "30 days"}: total ${fmt(sums.reduce((a, c) => a + c, 0))}${sums[hi] > 0 ? `, highest ${bars[hi].label} ${fmt(sums[hi])}` : ""}`;
  return (
    <div className="card use-trend">
      <div className="use-card-head">
        <h2>{title}</h2>
        <button className="link" onClick={() => setAsTable(!asTable)} aria-pressed={asTable}>{asTable ? "Show as chart" : "Show as table"}</button>
      </div>
      {asTable ? (
        <div className="use-table-wrap">
          <table className="use-table">
            <caption className="sr-only">{summary}</caption>
            <thead><tr><th scope="col">{hourly ? "Hour" : "Day"}</th>{CATS.map((c) => <th scope="col" key={c.key}>{c.label}</th>)}<th scope="col">Total</th></tr></thead>
            <tbody>
              {[...bars].reverse().map((b, i) => (
                <tr key={b.start}><th scope="row">{b.label}</th>{b.parts.map((v, k) => <td key={k}>{b.noData ? "–" : v > 0 ? fmt(v) : ""}</td>)}<td>{b.noData ? "–" : fmt(sums[bars.length - 1 - i])}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <StackedBars bars={bars} cats={CATS.map((c) => c.label)} colors={CATS.map((c) => c.color)} fmt={fmt} fmtAxis={unit === "cost" ? axisMoney : axisTok}
          xLabels={xLabels} summary={summary} hatchNote={data.since.tokens ? `No token data before ${dateTime(data.since.tokens)}` : "No token data yet"} />
      )}
      {unit === "tokens" && bars.some((b) => b.noData) && <p className="hint">{data.since.tokens ? `Hatched: no token data before ${dateTime(data.since.tokens)}.` : "Hatched: no token data yet."}</p>}
      <ul className="use-legend">
        {CATS.map((c, k) => <li key={c.key}><i style={{ background: c.color }} />{c.label} <b>{fmt(totals[k])}</b></li>)}
      </ul>
    </div>
  );
}

function TopCard({ data, unit, fmt, val, tab, setTab, showAll, setShowAll, routines }: {
  data: UsageReport; unit: Unit; fmt: (v: number) => string; val: (x: { cost: number; tokens: number }) => number;
  tab: TabKey; setTab: (t: TabKey) => void; showAll: boolean; setShowAll: (v: boolean) => void; routines: { id: string; describe: string }[];
}) {
  const tabs = TABS.filter((t) => data.top[t.key].length > 0);
  const cur = tabs.find((t) => t.key === tab) ?? tabs[0];
  const total = val(data.headline);
  const h = data.headline.prev;
  const complete = unit === "cost" ? h.complete_cost : h.complete_tokens;
  if (!cur) return <div className="card"><h2>Top spenders</h2><p className="hint">Nothing in this range.</p></div>;
  const rows = [...data.top[cur.key]].sort((a, b) => val(b) - val(a));
  const shown = showAll ? rows : rows.slice(0, 8);
  const isR = cur.key === "routines";
  return (
    <div className="card use-top">
      <div className="use-card-head">
        <h2>Top spenders</h2>
        <div className="segmented" role="group" aria-label="List">
          {tabs.map((t) => <button key={t.key} aria-pressed={t.key === cur.key} onClick={() => { setTab(t.key); setShowAll(false); }}>{t.label}</button>)}
        </div>
      </div>
      <div className={`use-rows${isR ? " routines" : ""}${cur.key === "rooms" ? " rooms" : ""}`}>
        <div className="use-row use-row-head" aria-hidden="true">
          <span>Name</span>
          {isR ? <><span>Runs</span><span>Per run</span><span>A day</span></> : <span>Share</span>}
          <span className="num">{unit === "cost" ? "Est. cost" : "Tokens"}</span><span>Trend</span>{cur.key !== "rooms" && <span>Change</span>}
        </div>
        {shown.map((it) => <TopRow key={it.id} it={it} cur={cur} total={total} unit={unit} fmt={fmt} val={val} complete={complete} routines={routines} />)}
      </div>
      {rows.length > 8 && <button className="link use-more" onClick={() => setShowAll(!showAll)}>{showAll ? "Show top 8" : `Show all ${rows.length}`}</button>}
    </div>
  );
}

function TopRow({ it, cur, total, unit, fmt, val, complete, routines }: {
  it: UsageItem; cur: (typeof TABS)[number]; total: number; unit: Unit; fmt: (v: number) => string; val: (x: { cost: number; tokens: number }) => number;
  complete: boolean; routines: { id: string; describe: string }[];
}) {
  const v = val(it);
  const share = total > 0 ? Math.min(100, Math.round((v / total) * 100)) : 0;
  const isR = cur.key === "routines";
  let sub: string | null = it.sub;
  if (cur.key === "groups" && it.chat_cost !== undefined) sub = [it.chat_cost > 0 && `chat ${money(it.chat_cost)}`, (it.workspaces_cost ?? 0) > 0 && `workspaces ${money(it.workspaces_cost ?? 0)}`].filter(Boolean).join(" · ") || null;
  if (isR) sub = [it.sub, routines.find((r) => r.id === it.id)?.describe ?? it.schedule].filter(Boolean).join(" · ") || null;
  const d = it.detail;
  const turns = `${it.turns.toLocaleString("en-US")} turns`;
  // No token figures for turns from before token tracking (they would read as "used no tokens").
  const title = it.tokens <= 0 ? turns : `${turns} · input ${tok(d.input)} · output ${tok(d.output)} · cache read ${tok(d.cache_read)} · cache write ${tok(d.cache_write)}`;
  const body = (
    <>
      <span className="use-name">
        <span className="use-ell" title={it.name}>{it.name}{it.deleted && !/^\(deleted/.test(it.name) && <span className="hint"> (deleted)</span>}</span>
        {sub && <span className="hint use-ell" title={sub}>{sub}</span>}
      </span>
      {isR ? (
        <>
          <span className="num">{it.runs ?? 0}</span>
          <span className="num">{it.per_run != null ? (unit === "cost" ? money(it.per_run) : tok(it.tokens / Math.max(1, it.runs ?? 1))) : "–"}</span>
          <span className="num">{it.runs_per_day ?? 0}</span>
        </>
      ) : (
        <span className="use-share"><span className="use-share-bar"><i style={{ width: `${share}%`, background: cur.cat }} /></span><span className="num">{share} %</span></span>
      )}
      <span className="num"><b>{fmt(v)}</b></span>
      <Spark values={unit === "cost" ? it.spark : it.spark_tokens} color={cur.cat} />
      {cur.key !== "rooms" && <span><Change unit={unit} cur={v} prev={unit === "cost" ? it.prev_cost : it.prev_tokens} complete={complete} floor={unit === "cost" ? 1 : 1e6} /></span>}
    </>
  );
  return it.link && !it.deleted
    ? <a className="use-row" href={it.link} title={title}>{body}</a>
    : <div className="use-row muted" title={title}>{body}</div>;
}

function Bars({ rows, fmt, flag, onPick }: { rows: { key: string; label: string; v: number; flagged?: boolean }[]; fmt: (v: number) => string; flag?: boolean; onPick?: (k: string) => void }) {
  const max = Math.max(...rows.map((r) => r.v), 0);
  const sum = rows.reduce((a, r) => a + r.v, 0);
  return (
    <ul className="use-bars">
      {rows.map((r) => {
        const inner = (
          <>
            <span className="use-bars-label">{r.flagged && flag && <Icon name="alert" size={13} />}{r.label}</span>
            <span className="use-share-bar wide"><i style={{ width: `${max ? (r.v / max) * 100 : 0}%` }} /></span>
            <b className="num">{fmt(r.v)}</b>
            <span className="num hint">{sum ? Math.round((r.v / sum) * 100) : 0} %</span>
          </>
        );
        return <li key={r.key} className={r.flagged ? "flag" : ""}>{onPick ? <button onClick={() => onPick(r.key)} title="See the most expensive turns of this kind">{inner}</button> : <div>{inner}</div>}</li>;
      })}
    </ul>
  );
}

function condense<T extends { cost: number; tokens: number; turns: number }>(rows: T[], make: (rest: { cost: number; tokens: number; turns: number }) => T): T[] {
  if (rows.length <= 7) return rows;
  const rest = rows.slice(6).reduce((a, r) => ({ cost: a.cost + r.cost, tokens: a.tokens + r.tokens, turns: a.turns + r.turns }), { cost: 0, tokens: 0, turns: 0 });
  return [...rows.slice(0, 6), make(rest)];
}

function KindCard({ data, unit, fmt, val, onKind }: { data: UsageReport; unit: Unit; fmt: (v: number) => string; val: (x: { cost: number; tokens: number }) => number; onKind: (k: string) => void }) {
  const total = val(data.headline);
  const rows = [...data.by_kind].sort((a, b) => val(b) - val(a));
  const list = condense(rows.map((r) => ({ ...r })), (rest) => ({ kind: "other", label: "Other", ...rest }));
  return (
    <div className="card">
      <h2>By kind of turn</h2>
      <Bars flag fmt={fmt} onPick={(k) => k !== "other" && onKind(k)}
        rows={list.map((r) => ({ key: r.kind, label: r.label, v: val(r), flagged: total > 0 && FLAG[r.kind] !== undefined && val(r) / total > FLAG[r.kind] }))} />
      {unit === "tokens" && <span className="sr-only">Tokens</span>}
    </div>
  );
}

function RoleCard({ data, fmt, val }: { data: UsageReport; fmt: (v: number) => string; val: (x: { cost: number; tokens: number }) => number }) {
  const rows = [...data.by_role].filter((r) => r.role).sort((a, b) => val(b) - val(a));
  const list = condense(rows, (rest) => ({ role: "other", ...rest }));
  return (
    <div className="card">
      <h2>By role</h2>
      <Bars fmt={fmt} rows={list.map((r) => ({ key: r.role, label: r.role === "other" ? "Other" : r.role, v: val(r) }))} />
    </div>
  );
}

function Efficiency({ data, unit }: { data: UsageReport; unit: Unit }) {
  const e = data.efficiency, p = e.prev;
  const h = data.headline.prev;
  const diff = e.cache_hit !== null && p.cache_hit !== null ? e.cache_hit - p.cache_hit : 0;
  return (
    <div className="use-eff">
      <div className="use-tiles">
        <div><span className="hint">Cache hit</span><b>{e.cache_hit === null ? "–" : `${e.cache_hit.toFixed(1)} %`}</b>{h.complete_tokens && Math.abs(diff) >= 1 && <span className={`chg ${diff > 0 ? "down" : "up"}`} title={`${p.cache_hit?.toFixed(1)} % in the previous period`}>{diff > 0 ? "▲" : "▼"} {Math.abs(diff).toFixed(0)} pts</span>}</div>
        <div><span className="hint">Average cost a turn</span><b>{e.cost_per_turn === null ? "–" : money(e.cost_per_turn)}</b>{e.cost_per_turn !== null && p.cost_per_turn !== null && <Change unit="cost" row={false} cur={e.cost_per_turn} prev={p.cost_per_turn} complete={h.complete_cost} floor={0} />}</div>
        <div><span className="hint">Compactions</span><b>{e.compactions.count}</b><span className="hint">{money(e.compactions.cost)}</span></div>
      </div>
      {unit === "tokens" && <p className="hint">Cache hit is cache reads ÷ all input tokens; the other tiles are cost.</p>}
      <h3>Largest contexts now</h3>
      {e.contexts.length === 0 ? <p className="hint">No live sessions with a context yet.</p> : (
        <ul className="use-ctx">
          {e.contexts.slice(0, 5).map((c) => (
            <li key={c.agent_id}>
              {c.link ? <a href={c.link}>{c.name}</a> : c.name} <span className="hint">· {tok(c.tokens)} tokens · {c.compacted_at ? `last compacted ${hm(new Date(c.compacted_at))}` : "never compacted"}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Turns({ rows, kind, label, clear, everyone }: { rows: UsageReport["outliers"] | null; kind: string | null; label: string | null; clear: () => void; everyone: { id: string; name: string; color: string }[] }) {
  return (
    <div className="use-turns">
      {kind && <button className="chip use-pill" onClick={clear} aria-label={`Remove filter ${label}`}>{label} ✕</button>}
      {rows === null ? <p className="hint">Loading…</p> : rows.length === 0 ? <p className="hint">No turns of this kind in the range.</p> : rows.map((o) => {
        const who = everyone.find((a) => a.id === o.agent_id);
        const body = (
          <>
            <time dateTime={o.at}>{dateTime(o.at)}</time>
            <Avatar name={o.agent_name || "?"} color={who?.color ?? "var(--muted)"} size={20} />
            <span className="feed-text"><span><strong>{o.agent_name}</strong> · <span title={o.title}>{o.item_name}</span></span><span className="feed-detail">{o.kind_label}{o.tokens > 0 && ` · ${tok(o.tokens)} tokens`}</span></span>
            <b className="num">{money(o.cost)}</b>
          </>
        );
        return o.link ? <a key={o.task_id} className="feed-row use-turn" href={o.link}>{body}</a> : <div key={o.task_id} className="feed-row use-turn">{body}</div>;
      })}
    </div>
  );
}
