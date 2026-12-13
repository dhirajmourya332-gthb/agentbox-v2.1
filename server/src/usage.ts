import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { FastifyInstance } from "fastify";
import { all, get, now, run } from "./db.ts";
import { subscribe } from "./bus.ts";
import { LOCAL_TOKEN_HEADER } from "./access.ts";
import { getAgent, listAgents, rootOf } from "./agents.ts";
import { getGroup, groupIdOf } from "./groups.ts";
import { routineOfAgent } from "./routineRuns.ts";
import { isSetupAgent } from "./setup.ts";
import { usageTracking } from "./settings.ts";

/**
 * The Usage module (portal → Usage, behind the `usage_tracking` setting): what the work cost, from the per-turn rows the runner
 * already writes to `tasks` (tokens, cost) plus the category of the task's root instance. Nothing here records anything new
 * per turn, except the plan-usage snapshots (every 15 minutes while the setting is on).
 */

run(`CREATE TABLE IF NOT EXISTS usage_snapshots (
  at TEXT PRIMARY KEY,
  five_hour_pct REAL, five_hour_resets_at TEXT,
  seven_day_pct REAL, seven_day_resets_at TEXT,
  raw_json TEXT NOT NULL
)`);

// --- per-turn cost backfill ---------------------------------------------------------------------------------------

const BACKFILL_KEY = "turn_cost_backfill";

/**
 * Fill tasks.turn_cost_usd for rows from before it existed. cost_usd history, per (agent, thread) — one SDK session's total:
 *   - before #32 every row is the SDK's cumulative total_cost_usd;
 *   - since #32 rows are deltas, except the first one, which holds the whole running total (agent_sessions.cost_total began at 0);
 *   - the deploy time isn't recorded, but the post-#32 rows (the first, full-total row included) sum to the session's current
 *     agent_sessions.cost_total, so walking back from the newest row until the sum reaches it finds that first row.
 * Cumulative rows become value − previous value (a drop is a new session: the value itself); the first post-#32 row is its value
 * minus the last cumulative value; later rows are already deltas. NULL costs stay NULL and are skipped as "previous".
 * Limits: a session reset after #32 stops the walk at the reset row, so any cumulative rows before it are read as deltas
 * (the first row's value is the whole total, so this undercounts nothing, it only spreads it over later days); a series whose sum
 * never matches (a failed turn still moved the total, a session row was removed) falls back to the earliest boundary found in any
 * other series, or to all-cumulative when there is none. Runs once (meta key); `force` re-runs it.
 */
export function backfillTurnCost(force = false): { series: number; matched: number; rows: number } | null {
  if (!force && get(`SELECT 1 FROM meta WHERE key = ?`, BACKFILL_KEY)) return null;
  type Row = { id: string; v: number | null; t: string };
  const series = all<{ agent_id: string; thread_id: string | null }>(`SELECT DISTINCT agent_id, thread_id FROM tasks WHERE cost_usd IS NOT NULL`);
  const plans: { rows: Row[]; k: number | null }[] = [];
  for (const s of series) {
    const rows = all<Row>(
      `SELECT id, cost_usd AS v, COALESCE(finished_at, created_at) AS t FROM tasks WHERE agent_id = ? AND thread_id IS ? ORDER BY COALESCE(finished_at, created_at), id`,
      s.agent_id, s.thread_id,
    );
    const total = get<{ c: number }>(`SELECT cost_total AS c FROM agent_sessions WHERE agent_id = ? AND thread_id IS ?`, s.agent_id, s.thread_id)?.c;
    let k: number | null = null;
    if (total === 0) k = rows.length; // nothing recorded since #32: all of it is cumulative
    else if (total !== undefined) {
      let sum = 0;
      for (let i = rows.length - 1; i >= 0; i--) {
        sum += rows[i].v ?? 0;
        if (Math.abs(sum - total) <= 1e-6 + 1e-9 * total) { k = i; break; }
        if (sum > total) break;
      }
    }
    plans.push({ rows, k });
  }
  const matched = plans.filter((p) => p.k !== null && p.k < p.rows.length);
  const cutoff = matched.map((p) => p.rows[p.k!].t).sort()[0] ?? null;
  let filled = 0;
  run("BEGIN");
  try {
    for (const p of plans) {
      let k = p.k;
      if (k === null) k = cutoff ? p.rows.findIndex((r) => r.t >= cutoff) : p.rows.length;
      if (k < 0) k = p.rows.length;
      let prev = 0; // the last cumulative value
      p.rows.forEach((r, i) => {
        if (r.v === null) return;
        let d: number;
        if (i < k) { d = r.v >= prev ? r.v - prev : r.v; prev = r.v; }
        else if (i === k) d = r.v >= prev ? r.v - prev : r.v; // the spike: the full running total
        else d = r.v;
        run(`UPDATE tasks SET turn_cost_usd = ? WHERE id = ?`, d, r.id);
        filled++;
      });
    }
    run(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, BACKFILL_KEY, now());
    run("COMMIT");
  } catch (e) { run("ROLLBACK"); throw e; }
  return { series: series.length, matched: matched.length, rows: filled };
}

// --- attribution --------------------------------------------------------------------------------------------------

export type Category = "workspace" | "group" | "routine" | "room" | "setup";
export type Link = { type: "room" | "group" | "routine"; id: string };
type Attribution = { category: Category; item: Link; name: string; group: string | null; role: string };

/**
 * Who a task's cost belongs to, from its instance's root `created_by`: routine:<id> → routine, group:<gid> → group chat (a group),
 * glead:<gid> → workspace (and it rolls up into group gid), the setup agent → setup, anything else → a task room (the root tree).
 * groupIdOf also rolls up a routine a group made. Cached per report.
 */
function attributionOf(agentId: string, cache: Map<string, Attribution>): Attribution {
  const hit = cache.get(agentId);
  if (hit) return hit;
  const a = getAgent(agentId);
  const root = a ? rootOf(a) : undefined;
  const by = root?.created_by ?? "";
  const base = a?.base_agent_id ? getAgent(a.base_agent_id) : a;
  const group = a ? groupIdOf(a.id) : null;
  const roomName = root ? root.label || root.name : "(removed)";
  let r: Attribution;
  if (a && by.startsWith("routine:")) {
    const id = routineOfAgent(a.id) ?? by.slice(8);
    r = { category: "routine", item: { type: "routine", id }, name: get<{ name: string }>(`SELECT name FROM routines WHERE id = ?`, id)?.name ?? "(deleted routine)", group, role: "" };
  } else if (by.startsWith("group:")) {
    const gid = by.slice(6);
    r = { category: "group", item: { type: "group", id: gid }, name: getGroup(gid)?.name ?? roomName, group, role: "" };
  } else if (by.startsWith("glead:")) {
    r = { category: "workspace", item: { type: "room", id: root!.id }, name: roomName, group, role: "" };
  } else if (a && isSetupAgent(a)) {
    r = { category: "setup", item: { type: "room", id: root!.id }, name: "Setup", group: null, role: "" };
  } else {
    r = { category: "room", item: { type: "room", id: root?.id ?? agentId }, name: roomName, group, role: "" };
  }
  r.role = base?.name ?? "";
  cache.set(agentId, r);
  return r;
}

/** How a task's source reads in the report; a "message" is a follow-up the system queued (wake-up, interrupted turn, recovery). */
const KIND_SQL = `CASE WHEN source = 'message' AND title LIKE 'Wake-up:%' THEN 'wake_up' WHEN source = 'message' THEN 'continuation'
  WHEN source = 'user' THEN 'owner_message' WHEN source = 'agent' THEN 'delegated_task' WHEN source = 'result' THEN 'report'
  WHEN source = 'cron' THEN 'routine' WHEN source = 'group' THEN 'group_chat' ELSE source END`;

// --- the report ---------------------------------------------------------------------------------------------------

export const RANGES = { "24h": { buckets: 24, hourly: true }, "7d": { buckets: 7, hourly: false }, "30d": { buckets: 30, hourly: false } } as const;
export type RangeName = keyof typeof RANGES;

type Tot = { input: number; output: number; cache_read: number; cache_write: number; total: number; cost: number; turns: number };
const zero = (): Tot => ({ input: 0, output: 0, cache_read: 0, cache_write: 0, total: 0, cost: 0, turns: 0 });
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);

/** UTC bucket starts, oldest first, ending with the bucket that holds `at`: hours for 24h, days otherwise. */
function bucketKeys(at: Date, n: number, hourly: boolean, back = 0): string[] {
  const step = hourly ? 3600_000 : 86400_000;
  const end = Math.floor(at.getTime() / step) * step - back * n * step;
  const keys: string[] = [];
  for (let i = n - 1; i >= 0; i--) keys.push(new Date(end - i * step).toISOString().slice(0, hourly ? 13 : 10));
  return keys;
}
const bucketIso = (key: string) => (key.length === 13 ? `${key}:00:00.000Z` : `${key}T00:00:00.000Z`);

class Item {
  cur = zero(); prevTokens = 0; prevCost = 0; runs = 0;
  spark: number[]; sparkTokens: number[];
  constructor(n: number, public link: Link, public name: string) { this.spark = new Array(n).fill(0); this.sparkTokens = new Array(n).fill(0); }
}

export function usageReport(range: RangeName, at = new Date()) {
  const { buckets: n, hourly } = RANGES[range];
  const keys = bucketKeys(at, n, hourly);
  const prevKeys = bucketKeys(at, n, hourly, 1);
  const index = new Map(keys.map((k, i) => [k, i]));
  const startKey = keys[0];
  const prevIndex = new Set(prevKeys);
  const len = hourly ? 13 : 10;
  const cache = new Map<string, Attribution>();

  const rows = all<any>(
    `SELECT agent_id, ${KIND_SQL} AS kind, substr(created_at, 1, ${len}) AS b, COUNT(*) AS turns,
            SUM(COALESCE(input_tokens, 0)) AS i, SUM(COALESCE(output_tokens, 0)) AS o,
            SUM(COALESCE(cache_read_tokens, 0)) AS cr, SUM(COALESCE(cache_write_tokens, 0)) AS cw, SUM(COALESCE(turn_cost_usd, 0)) AS c
     FROM tasks WHERE created_at >= ? AND created_at < ? AND finished_at IS NOT NULL GROUP BY agent_id, kind, b`,
    bucketIso(prevKeys[0]), new Date(at.getTime() + 1000).toISOString(),
  );

  const head = zero(), prevHead = zero();
  const series = keys.map((k) => ({ at: bucketIso(k), tokens: 0, cost: 0, by_category: {} as Record<string, { tokens: number; cost: number }> }));
  const lists: Record<"workspaces" | "groups" | "routines" | "rooms", Map<string, Item>> = { workspaces: new Map(), groups: new Map(), routines: new Map(), rooms: new Map() };
  const kinds = new Map<string, Tot>(), roles = new Map<string, Tot>();
  const eff = { compactions: 0, compaction_cost: 0 };
  const add = (t: Tot, r: any) => {
    t.input += r.i; t.output += r.o; t.cache_read += r.cr; t.cache_write += r.cw; t.total += r.i + r.o + r.cr + r.cw; t.cost += r.c; t.turns += r.turns;
  };
  const touch = (m: Map<string, Item>, link: Link, name: string, r: any, bi: number | undefined) => {
    const key = `${link.type}:${link.id}`;
    let it = m.get(key);
    if (!it) m.set(key, (it = new Item(n, link, name)));
    const tokens = r.i + r.o + r.cr + r.cw;
    if (bi === undefined) { it.prevTokens += tokens; it.prevCost += r.c; return; }
    add(it.cur, r); it.spark[bi] += r.c; it.sparkTokens[bi] += tokens;
    if (r.kind === "routine") it.runs += r.turns;
  };

  for (const r of rows) {
    const bi = index.get(r.b);
    if (bi === undefined && !prevIndex.has(r.b)) continue;
    const a = attributionOf(r.agent_id, cache);
    const tokens = r.i + r.o + r.cr + r.cw;
    if (bi === undefined) {
      add(prevHead, r);
    } else {
      add(head, r);
      const s = series[bi]; s.tokens += tokens; s.cost += r.c;
      const c = (s.by_category[a.category] ??= { tokens: 0, cost: 0 }); c.tokens += tokens; c.cost += r.c;
      add(kinds.get(r.kind) ?? kinds.set(r.kind, zero()).get(r.kind)!, r);
      add(roles.get(a.role) ?? roles.set(a.role, zero()).get(a.role)!, r);
      if (r.kind === "compact") { eff.compactions += r.turns; eff.compaction_cost += r.c; }
    }
    if (a.category === "workspace") touch(lists.workspaces, a.item, a.name, r, bi);
    else if (a.category === "room") touch(lists.rooms, a.item, a.name, r, bi);
    else if (a.category === "routine") touch(lists.routines, a.item, a.name, r, bi);
    if (a.category === "group") touch(lists.groups, a.item, a.name, r, bi);
    else if (a.group) touch(lists.groups, { type: "group", id: a.group }, getGroup(a.group)?.name ?? a.group, r, bi);
  }

  const share = (cost: number, tokens: number) => (head.cost > 0 ? pct(cost, head.cost) : pct(tokens, head.total));
  const rowOf = (it: Item) => ({
    ...it.link, name: it.name, tokens: it.cur.total, cost: r6(it.cur.cost), turns: it.cur.turns,
    share: share(it.cur.cost, it.cur.total), spark: it.spark.map(r6), spark_tokens: it.sparkTokens,
    prev_tokens: it.prevTokens, prev_cost: r6(it.prevCost),
    change: it.prevCost > 0 ? pct(it.cur.cost - it.prevCost, it.prevCost) : it.prevTokens > 0 ? pct(it.cur.total - it.prevTokens, it.prevTokens) : null,
    ...(it.link.type === "routine" ? { runs: it.runs, cost_per_run: it.runs ? r6(it.cur.cost / it.runs) : null } : {}),
  });
  const top = (m: Map<string, Item>, limit = 10) =>
    [...m.values()].filter((i) => i.cur.turns > 0).sort((a, b) => b.cur.cost - a.cur.cost || b.cur.total - a.cur.total).slice(0, limit).map(rowOf);
  const grouped = (m: Map<string, Tot>, key: string) =>
    [...m.entries()].sort((a, b) => b[1].cost - a[1].cost || b[1].total - a[1].total)
      .map(([k, t]) => ({ [key]: k, tokens: t.total, cost: r6(t.cost), turns: t.turns, share: share(t.cost, t.total) }));
  const tot = (t: Tot) => ({ input: t.input, output: t.output, cache_read: t.cache_read, cache_write: t.cache_write, total: t.total, turn_cost: r6(t.cost), turns: t.turns });

  const cacheDen = head.cache_read + head.cache_write + head.input;
  const contexts = listAgents().filter((a) => a.base_agent_id && !a.retired_at && (a.context_tokens ?? 0) > 0)
    .sort((a, b) => (b.context_tokens ?? 0) - (a.context_tokens ?? 0)).slice(0, 10).map((a) => {
      const at = attributionOf(a.id, cache);
      return { agent_id: a.id, agent: at.role, label: a.label ?? null, context_tokens: a.context_tokens, category: at.category, room: at.item, room_name: at.name };
    });

  const outliers = all<any>(
    `SELECT id, agent_id, title, source, turn_cost_usd AS cost, created_at FROM tasks
     WHERE created_at >= ? AND created_at < ? AND turn_cost_usd IS NOT NULL ORDER BY turn_cost_usd DESC LIMIT 10`,
    bucketIso(startKey), new Date(at.getTime() + 1000).toISOString(),
  ).map((t) => {
    const a = attributionOf(t.agent_id, cache);
    return { task_id: t.id, agent: a.role, room: a.item, room_name: a.name, category: a.category, cost: r6(t.cost), title: t.title, source: t.source, at: t.created_at };
  });
  // The item whose spend grew the most against the previous range (tokens where there is no cost data).
  let grew: any = null;
  for (const [list, m] of Object.entries(lists)) {
    for (const it of m.values()) {
      const d = head.cost > 0 || prevHead.cost > 0 ? it.cur.cost - it.prevCost : it.cur.total - it.prevTokens;
      if (d > 0 && (!grew || d > grew.delta)) grew = { list, ...rowOf(it), delta: r6(d) };
    }
  }

  return {
    range, generated_at: at.toISOString(), from: bucketIso(startKey), bucket: hourly ? "hour" : "day",
    headline: { ...tot(head), previous: tot(prevHead), change: pct(head.cost - prevHead.cost, prevHead.cost) },
    series: series.map((s) => ({ ...s, cost: r6(s.cost), by_category: Object.fromEntries(Object.entries(s.by_category).map(([k, v]) => [k, { tokens: v.tokens, cost: r6(v.cost) }])) })),
    top: { workspaces: top(lists.workspaces), groups: top(lists.groups), routines: top(lists.routines), rooms: top(lists.rooms) },
    by_kind: grouped(kinds, "kind"),
    by_role: grouped(roles, "role"),
    efficiency: {
      cache_hit_pct: pct(head.cache_read, cacheDen),
      avg_cost_per_turn: head.turns ? r6(head.cost / head.turns) : null,
      compactions: eff.compactions, compaction_cost: r6(eff.compaction_cost),
      top_contexts: contexts,
    },
    outliers: { turns: outliers, biggest_riser: grew },
    data_since: {
      tokens: get<{ t: string | null }>(`SELECT MIN(created_at) AS t FROM tasks WHERE input_tokens IS NOT NULL`)?.t ?? null,
      cost: get<{ t: string | null }>(`SELECT MIN(created_at) AS t FROM tasks WHERE turn_cost_usd IS NOT NULL`)?.t ?? null,
    },
    plan: planView(bucketIso(startKey)),
  };
}

// --- plan usage ---------------------------------------------------------------------------------------------------

const POLL_MS = 15 * 60_000;

/**
 * The SDK's structured /usage data (claude.ai plan windows). usage_EXPERIMENTAL… is a control request on a Query, answered by the
 * claude process from an HTTP call to the usage endpoint: with a streaming prompt that never sends a message, no model turn runs
 * and no tokens are spent (about 2 s for the process to start). null: no plan limits here (API key, Bedrock…).
 */
export type PlanReading = { five_hour_pct: number | null; five_hour_resets_at: string | null; seven_day_pct: number | null; seven_day_resets_at: string | null; raw: unknown };
async function probePlan(): Promise<PlanReading | null> {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "agentbox-usage-"));
  const abort = new AbortController();
  const never = (async function* () { await new Promise((_, rej) => abort.signal.addEventListener("abort", () => rej(new Error("closed")))); })();
  const q: any = query({ prompt: never as any, options: { cwd, model: "haiku", tools: [], settingSources: [], strictMcpConfig: true, persistSession: false, abortController: abort } });
  const timer = setTimeout(() => abort.abort(), 30_000);
  try {
    const u = await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
    if (!u?.rate_limits_available || !u.rate_limits) return null;
    const w = (x: any) => ({ pct: typeof (x?.utilization_precise ?? x?.utilization) === "number" ? x.utilization_precise ?? x.utilization : null, at: x?.resets_at ?? null });
    const five = w(u.rate_limits.five_hour), seven = w(u.rate_limits.seven_day);
    return { five_hour_pct: five.pct, five_hour_resets_at: five.at, seven_day_pct: seven.pct, seven_day_resets_at: seven.at, raw: u.rate_limits };
  } finally {
    clearTimeout(timer);
    abort.abort();
    try { q.close?.(); } catch { /* already closed */ }
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}
let probe: () => Promise<PlanReading | null> = probePlan;
/** Tests replace the live query. */
export const setPlanProbe = (fn: () => Promise<PlanReading | null>) => { probe = fn; };

let polling = false;
/** Snapshot the plan windows now, if the setting is on and the last snapshot is older than the interval. Never throws. */
export async function snapshotPlan(force = false): Promise<boolean> {
  if (polling || !usageTracking()) return false;
  const last = get<{ at: string }>(`SELECT MAX(at) AS at FROM usage_snapshots`)?.at;
  if (!force && last && Date.now() - Date.parse(last) < POLL_MS - 60_000) return false;
  polling = true;
  try {
    const p = await probe();
    if (!p) return false;
    run(`INSERT INTO usage_snapshots (at, five_hour_pct, five_hour_resets_at, seven_day_pct, seven_day_resets_at, raw_json) VALUES (?, ?, ?, ?, ?, ?)`,
      now(), p.five_hour_pct, p.five_hour_resets_at, p.seven_day_pct, p.seven_day_resets_at, JSON.stringify(p.raw));
    run(`DELETE FROM usage_snapshots WHERE at < ?`, new Date(Date.now() - 90 * 86400_000).toISOString());
    return true;
  } catch (e: any) {
    console.error("plan usage snapshot failed:", e?.message ?? e);
    return false;
  } finally { polling = false; }
}

/** Every 15 minutes, and straight away when the owner turns the setting on. */
export function startPlanPolling() {
  const timer = setInterval(() => { void snapshotPlan(); }, POLL_MS);
  timer.unref();
  subscribe((e: any) => { if (e.type === "settings.updated" && e.settings?.usage_tracking) void snapshotPlan(); });
  setTimeout(() => { void snapshotPlan(); }, 15_000).unref();
}

function planView(fromIso: string) {
  const cols = `at, five_hour_pct, five_hour_resets_at, seven_day_pct, seven_day_resets_at`;
  const latest = get<any>(`SELECT ${cols} FROM usage_snapshots ORDER BY at DESC LIMIT 1`);
  if (!latest) return null;
  return { latest, series: all<any>(`SELECT ${cols} FROM usage_snapshots WHERE at >= ? ORDER BY at`, fromIso) };
}

// --- routes -------------------------------------------------------------------------------------------------------

export function registerUsageRoutes(app: FastifyInstance) {
  // Off: the module doesn't exist (404 for every /api/usage*, whoever asks).
  app.addHook("onRequest", async (req) => {
    if (req.url.split("?")[0].startsWith("/api/usage") && !usageTracking()) throw Object.assign(new Error("Not found"), { statusCode: 404 });
  });
  app.get("/api/usage", async (req) => {
    if (req.headers[LOCAL_TOKEN_HEADER]) throw Object.assign(new Error("Usage is the owner's to see"), { statusCode: 403 });
    const range = String((req.query as any)?.range ?? "7d");
    if (!(range in RANGES)) throw Object.assign(new Error("range must be 24h, 7d or 30d"), { statusCode: 400 });
    return usageReport(range as RangeName);
  });
}
