import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { FastifyInstance } from "fastify";
import { all, get, now, run } from "./db.ts";
import { LOCAL_TOKEN_HEADER } from "./access.ts";
import { publish, subscribe } from "./bus.ts";
import { usageTracking, settingsView, usagePlanAlert } from "./settings.ts";
import { windowsOf } from "./planWindows.ts";

/**
 * The Usage module (portal → Usage, behind the `usage_tracking` setting): what the work cost, from the per-turn rows the runner
 * already writes to `tasks` (tokens, cost) plus the category of the task's root instance. Nothing here records anything new
 * per turn, except the plan-usage snapshots (every 15 minutes while the setting is on).
 */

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
type Attribution = {
  category: Category; id: string; link: string | null; name: string; deleted: boolean; sub: string | null; schedule?: string | null;
  group: string | null; role: string; live: boolean;
};

const link = {
  room: (id: string) => `#/work/${id}`,
  group: (id: string) => `#/groups/${id}`,
  routine: (id: string) => `#/routines/${id}`,
};

/**
 * Who a task's cost belongs to, from its instance's root `created_by`: routine:<id> → routine, group:<gid> → group chat (a group),
 * glead:<gid> → workspace (and it rolls up into group gid), the setup agent → setup, anything else → a task room (the root tree).
 * groupIdOf also rolls up a routine a group made. Cached per report.
 */
type Env = {
  attr: Map<string, Attribution>;
  agents: Map<string, any>;
  groups: Map<string, { id: string; name: string }>;
  routines: Map<string, { name: string; cron: string; created_by: string }>;
};
/** One read of the agents, groups and routines a report needs (a per-agent lookup costs ~0.5 ms on a big DB, and a report touches hundreds). */
function makeEnv(): Env {
  return {
    attr: new Map(),
    agents: new Map(all<any>(`SELECT * FROM agents`).map((a) => [a.id, a])),
    groups: new Map(all<{ id: string; name: string }>(`SELECT id, name FROM threads WHERE kind = 'group'`).map((g) => [g.id, g])),
    routines: new Map(all<any>(`SELECT id, name, cron, created_by FROM routines`).map((r) => [r.id, r])),
  };
}
const rootIn = (env: Env, a: any) => {
  let cur = a;
  for (let i = 0; i < 20 && cur.parent_instance_id; i++) cur = env.agents.get(cur.parent_instance_id) ?? cur;
  return cur;
};
/** Keep in sync with groups.ts groupIdOf (this is it on the preloaded maps): the group a tree belongs to, also through a routine a group's agent made. */
function groupIn(env: Env, agentId: string, depth = 0): string | null {
  const a = env.agents.get(agentId);
  const by: string = a ? rootIn(env, a).created_by ?? "" : "";
  const gid = by.startsWith("group:") || by.startsWith("glead:") ? by.slice(6) : null;
  if (gid && env.groups.has(gid)) return gid;
  if (by.startsWith("routine:") && depth < 5) {
    const maker = env.routines.get(by.slice(8))?.created_by;
    if (maker && maker !== "owner") return groupIn(env, maker, depth + 1);
  }
  return null;
}

function attributionOf(agentId: string, env: Env): Attribution {
  const hit = env.attr.get(agentId);
  if (hit) return hit;
  const a = env.agents.get(agentId);
  const root = a ? rootIn(env, a) : undefined;
  const by = root?.created_by ?? "";
  // Setup detection below: keep in sync with setup.ts isSetupAgent (inlined: it reads the DB per call).
  // Same value as routineRuns.ts routineOfAgent(a.id) ?? by.slice(8): the root's creator is the routine either way.
  const base = a?.base_agent_id ? env.agents.get(a.base_agent_id) : a;
  const rootBase = root?.base_agent_id ? env.agents.get(root.base_agent_id) : root;
  const group = a ? groupIn(env, a.id) : null;
  const roomName = root ? root.label || root.name : "(removed)";
  const live = !!root && !root.closed_at && !root.retired_at;
  let r: Attribution;
  if (a && by.startsWith("routine:")) {
    const id = by.slice(8);
    const row = env.routines.get(id);
    r = { category: "routine", id, link: row ? link.routine(id) : null, name: row?.name ?? "(deleted routine)", deleted: !row, sub: rootBase?.name ?? null, schedule: row?.cron ?? null, group, role: "", live };
  } else if (by.startsWith("group:")) {
    const gid = by.slice(6), g = env.groups.get(gid);
    r = { category: "group", id: gid, link: g ? link.group(gid) : null, name: g?.name ?? roomName, deleted: !g, sub: null, group, role: "", live };
  } else if (by.startsWith("glead:")) {
    const g = group ? env.groups.get(group) : undefined;
    r = { category: "workspace", id: root!.id, link: link.room(root!.id), name: roomName, deleted: false, sub: g ? `#${g.name}` : null, group, role: "", live };
  } else if (a && (a.builtin === "setup" && !a.base_agent_id || (!!a.base_agent_id && env.agents.get(a.base_agent_id)?.builtin === "setup"))) {
    r = { category: "setup", id: root!.id, link: link.room(root!.id), name: "Setup", deleted: false, sub: null, group: null, role: "", live };
  } else {
    r = { category: "room", id: root?.id ?? agentId, link: root ? link.room(root.id) : null, name: roomName, deleted: !root, sub: `${rootBase?.name ?? ""} · ${live ? "live" : "finished"}`, group, role: "", live };
  }
  r.role = base?.name ?? "";
  env.attr.set(agentId, r);
  return r;
}

/** How a task's source reads in the report; a "message" is a follow-up the system queued (wake-up, interrupted turn, recovery). */
const KIND_SQL = `CASE WHEN source = 'message' AND title LIKE 'Wake-up:%' THEN 'wake_up' WHEN source = 'message' THEN 'continuation'
  WHEN source = 'user' THEN 'owner_message' WHEN source = 'agent' THEN 'delegated_task' WHEN source = 'result' THEN 'report'
  WHEN source = 'cron' THEN 'routine' WHEN source = 'group' THEN 'group_chat' ELSE source END`;
const KIND_LABEL: Record<string, string> = {
  owner_message: "Your messages", report: "Reports from helpers", wake_up: "Wake-ups", routine: "Routine runs", group_chat: "Group chat",
  continuation: "Continuations", compact: "Compactions", setup: "Setup", delegated_task: "Delegated tasks",
};
const KIND_ONE: Record<string, string> = {
  owner_message: "your message", report: "a report", wake_up: "a wake-up", routine: "a routine run", group_chat: "group chat",
  continuation: "a continuation", compact: "a compaction", setup: "setup", delegated_task: "a delegated task",
};
const kindLabel = (k: string) => KIND_LABEL[k] ?? "Other";
const CATEGORY_KEY: Record<Category, string> = { routine: "routines", group: "groups", workspace: "workspaces", room: "rooms", setup: "setup" };

/** What "What stands out" fires on (docs: the usage view spec §7). */
export const INSIGHT = {
  routineShare: 0.10, routinePerDay: 5, wasteShare: 0.20, compactShare: 0.10, growthMin: 5, growthFactor: 1.5,
  outlierShare: 0.05, cacheBelow: 90, cacheDrop: 5, idleSpend: 5,
  floor: 1, // cost below this is never "a share" worth a sentence
} as const;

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
  cur = zero(); prevTokens = 0; prevCost = 0; runs = 0; chat = 0;
  spark: number[]; sparkTokens: number[];
  constructor(n: number, public a: Attribution, public type: "workspace" | "group" | "routine" | "room") { this.spark = new Array(n).fill(0); this.sparkTokens = new Array(n).fill(0); }
}

// Dates in insight text follow the owner's timezone (set when they make a routine), else UTC.
const zone = () => get<{ value: string }>(`SELECT value FROM meta WHERE key = 'timezone'`)?.value ?? "UTC";
function fmtWhen(iso: string, withWeekday = false) {
  const tz = zone();
  try {
    // A forecast is approximate: round to 15 min (the Usage plan card does the same, so both show one time).
    const at = withWeekday ? new Date(Math.round(Date.parse(iso) / 900_000) * 900_000) : new Date(iso);
    const p = new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(at);
    const g = (t: string) => p.find((x) => x.type === t)?.value ?? "";
    return withWeekday ? `${g("weekday")} ~${g("hour")}:${g("minute")}` : `${g("day")} ${g("month")} ${g("hour")}:${g("minute")}`;
  } catch { return iso; }
}
const money = (n: number) => (n < 10 ? `$${n.toFixed(2)}` : n < 1000 ? `$${Math.round(n)}` : `$${Math.round(n).toLocaleString("en-US")}`);
type Part = { text: string; strong?: boolean };
const parts = (...xs: (string | [string])[]): Part[] => xs.map((x) => (Array.isArray(x) ? { text: x[0], strong: true } : { text: x }));
const span = (ms: number) => {
  const h = Math.round(ms / 3600_000), d = Math.round(h / 24);
  return h < 24 ? `${Math.max(1, h)} hour${h <= 1 ? "" : "s"}` : `${d} day${d === 1 ? "" : "s"}`;
};

export function usageReport(range: RangeName, opts: { at?: Date; kind?: string } = {}) {
  const at = opts.at ?? new Date();
  const { buckets: n, hourly } = RANGES[range];
  const days = hourly ? 1 : n;
  const keys = bucketKeys(at, n, hourly);
  const prevKeys = bucketKeys(at, n, hourly, 1);
  const index = new Map(keys.map((k, i) => [k, i]));
  const startKey = keys[0];
  const prevIndex = new Set(prevKeys);
  const len = hourly ? 13 : 10;
  const cache = makeEnv();
  const until = new Date(at.getTime() + 1000).toISOString();

  const rows = all<any>(
    `SELECT agent_id, ${KIND_SQL} AS kind, substr(created_at, 1, ${len}) AS b, COUNT(*) AS turns,
            SUM(COALESCE(input_tokens, 0)) AS i, SUM(COALESCE(output_tokens, 0)) AS o,
            SUM(COALESCE(cache_read_tokens, 0)) AS cr, SUM(COALESCE(cache_write_tokens, 0)) AS cw, SUM(COALESCE(turn_cost_usd, 0)) AS c
     FROM tasks WHERE created_at >= ? AND created_at < ? AND finished_at IS NOT NULL GROUP BY agent_id, kind, b`,
    bucketIso(prevKeys[0]), until,
  );

  const head = zero(), prevHead = zero();
  const series = keys.map((k) => ({
    start: bucketIso(k),
    by: Object.fromEntries(Object.values(CATEGORY_KEY).map((c) => [c, { cost: 0, tokens: 0 }])) as Record<string, { cost: number; tokens: number }>,
  }));
  const lists: Record<"workspaces" | "groups" | "routines" | "rooms", Map<string, Item>> = { workspaces: new Map(), groups: new Map(), routines: new Map(), rooms: new Map() };
  const kinds = new Map<string, Tot>(), roles = new Map<string, Tot>(), kindRole = new Map<string, number>();
  const eff = { compactions: 0, compaction_cost: 0, prev_compactions: 0, prev_compaction_cost: 0 };
  const add = (t: Tot, r: any) => {
    t.input += r.i; t.output += r.o; t.cache_read += r.cr; t.cache_write += r.cw; t.total += r.i + r.o + r.cr + r.cw; t.cost += r.c; t.turns += r.turns;
  };
  const touch = (m: Map<string, Item>, a: Attribution, type: Item["type"], r: any, bi: number | undefined, chat = false) => {
    let it = m.get(a.id);
    if (!it) m.set(a.id, (it = new Item(n, a, type)));
    const tokens = r.i + r.o + r.cr + r.cw;
    if (bi === undefined) { it.prevTokens += tokens; it.prevCost += r.c; return; }
    add(it.cur, r); it.spark[bi] += r.c; it.sparkTokens[bi] += tokens;
    if (chat) it.chat += r.c;
    if (r.kind === "routine") it.runs += r.turns;
  };

  for (const r of rows) {
    const bi = index.get(r.b);
    if (bi === undefined && !prevIndex.has(r.b)) continue;
    const a = attributionOf(r.agent_id, cache);
    const tokens = r.i + r.o + r.cr + r.cw;
    if (bi === undefined) {
      add(prevHead, r);
      if (r.kind === "compact") { eff.prev_compactions += r.turns; eff.prev_compaction_cost += r.c; }
    } else {
      add(head, r);
      const c = series[bi].by[CATEGORY_KEY[a.category]]; c.tokens += tokens; c.cost += r.c;
      add(kinds.get(r.kind) ?? kinds.set(r.kind, zero()).get(r.kind)!, r);
      add(roles.get(a.role) ?? roles.set(a.role, zero()).get(a.role)!, r);
      kindRole.set(`${r.kind}|${a.role}`, (kindRole.get(`${r.kind}|${a.role}`) ?? 0) + r.turns);
      if (r.kind === "compact") { eff.compactions += r.turns; eff.compaction_cost += r.c; }
    }
    if (a.category === "workspace") touch(lists.workspaces, a, "workspace", r, bi);
    else if (a.category === "room") touch(lists.rooms, a, "room", r, bi);
    else if (a.category === "routine") touch(lists.routines, a, "routine", r, bi);
    if (a.category === "group") touch(lists.groups, a, "group", r, bi, true);
    else if (a.group) {
      const g = cache.groups.get(a.group);
      touch(lists.groups, { ...a, category: "group", id: a.group, link: link.group(a.group), name: g?.name ?? a.group, deleted: !g, sub: null }, "group", r, bi);
    }
  }

  const since = {
    tokens: get<{ t: string | null }>(`SELECT MIN(created_at) AS t FROM tasks WHERE input_tokens IS NOT NULL`)?.t ?? null,
    cost: get<{ t: string | null }>(`SELECT MIN(created_at) AS t FROM tasks WHERE turn_cost_usd IS NOT NULL`)?.t ?? null,
  };
  const prevStart = bucketIso(prevKeys[0]);
  const complete_cost = since.cost !== null && since.cost <= prevStart;
  const complete_tokens = since.tokens !== null && since.tokens <= prevStart;

  const detail = (t: Tot) => ({ input: t.input, output: t.output, cache_read: t.cache_read, cache_write: t.cache_write });
  const itemRow = (it: Item) => ({
    id: it.a.id, name: it.a.name, deleted: it.a.deleted, sub: it.a.sub, link: it.a.link,
    cost: r6(it.cur.cost), tokens: it.cur.total, turns: it.cur.turns, detail: detail(it.cur),
    prev_cost: r6(it.prevCost), prev_tokens: it.prevTokens, spark: it.spark.map(r6), spark_tokens: it.sparkTokens,
    ...(it.type === "routine" ? {
      schedule: it.a.schedule ?? null, runs: it.runs, per_run: it.runs ? r6(it.cur.cost / it.runs) : null, runs_per_day: Math.round((it.runs / days) * 10) / 10,
    } : {}),
    ...(it.type === "group" ? { chat_cost: r6(it.chat), workspaces_cost: r6(it.cur.cost - it.chat) } : {}),
  });
  const top = (m: Map<string, Item>) =>
    [...m.values()].filter((i) => i.cur.turns > 0).sort((a, b) => b.cur.cost - a.cur.cost || b.cur.total - a.cur.total).map(itemRow);
  const grouped = (m: Map<string, Tot>, key: string, label: (k: string) => any) =>
    [...m.entries()].sort((a, b) => b[1].cost - a[1].cost || b[1].total - a[1].total)
      .map(([k, t]) => ({ [key]: k, ...label(k), cost: r6(t.cost), tokens: t.total, turns: t.turns }));

  const cacheOf = (t: Tot) => pct(t.cache_read, t.cache_read + t.cache_write + t.input);
  const effOf = (t: Tot, c: number, cc: number) => ({
    cache_hit: cacheOf(t), cost_per_turn: t.turns ? r6(t.cost / t.turns) : null, compactions: { count: c, cost: r6(cc) },
  });
  const contexts = [...cache.agents.values()].filter((a) => a.base_agent_id && !a.retired_at && (a.context_tokens ?? 0) > 0)
    .sort((a, b) => (b.context_tokens ?? 0) - (a.context_tokens ?? 0)).slice(0, 10).map((a) => ({
      agent_id: a.id, name: a.name, link: attributionOf(a.id, cache).link, tokens: a.context_tokens,
      compacted_at: get<{ t: string | null }>(`SELECT MAX(finished_at) AS t FROM tasks WHERE agent_id = ? AND source = 'compact'`, a.id)?.t ?? null,
    }));

  const outlierRows = all<any>(
    `SELECT id, agent_id, thread_id, title, ${KIND_SQL} AS kind, turn_cost_usd AS cost, created_at,
            COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(cache_read_tokens, 0) + COALESCE(cache_write_tokens, 0) AS tokens
     FROM tasks WHERE created_at >= ? AND created_at < ? AND turn_cost_usd IS NOT NULL ${opts.kind ? `AND ${KIND_SQL} = ?` : ""}
     ORDER BY turn_cost_usd DESC LIMIT 10`,
    ...[bucketIso(startKey), until, ...(opts.kind ? [opts.kind] : [])],
  );
  const outliers = outlierRows.map((t) => {
    const a = attributionOf(t.agent_id, cache);
    return { task_id: t.id, at: t.created_at, agent_id: t.agent_id, agent_name: cache.agents.get(t.agent_id)?.name ?? "", item_name: a.name, kind: t.kind, kind_label: kindLabel(t.kind), cost: r6(t.cost), tokens: t.tokens, title: t.title, thread_id: t.thread_id, link: a.link };
  });

  const plan = planView(at);
  const insights = insightsFor({
    range, at, days, head, prevHead, complete_cost, lists, kinds, kindRole, outlierRows, outliers, plan,
    cur: effOf(head, eff.compactions, eff.compaction_cost), prev: effOf(prevHead, eff.prev_compactions, eff.prev_compaction_cost), cache,
    itemRow,
  });

  return {
    range, generated_at: at.toISOString(), from: bucketIso(startKey), bucket: hourly ? "hour" : "day",
    since, timezone: zone(),
    headline: {
      cost: r6(head.cost), tokens: head.total, turns: head.turns, detail: detail(head),
      prev: { cost: r6(prevHead.cost), tokens: prevHead.total, turns: prevHead.turns, complete_cost, complete_tokens },
    },
    series: series.map((s) => ({ start: s.start, by: Object.fromEntries(Object.entries(s.by).map(([k, v]) => [k, { cost: r6(v.cost), tokens: v.tokens }])) })),
    top: { workspaces: top(lists.workspaces), groups: top(lists.groups), routines: top(lists.routines), rooms: top(lists.rooms) },
    by_kind: grouped(kinds, "kind", (k) => ({ label: kindLabel(k) })),
    by_role: grouped(roles, "role", () => ({})),
    efficiency: { ...effOf(head, eff.compactions, eff.compaction_cost), prev: effOf(prevHead, eff.prev_compactions, eff.prev_compaction_cost), contexts },
    outliers,
    insights,
    plan,
  };
}

type Ctx = {
  range: RangeName; at: Date; days: number; head: Tot; prevHead: Tot; complete_cost: boolean;
  lists: Record<string, Map<string, Item>>; kinds: Map<string, Tot>; kindRole: Map<string, number>;
  outlierRows: any[]; outliers: any[]; plan: ReturnType<typeof planView>; cache: Env;
  cur: { cache_hit: number | null }; prev: { cache_hit: number | null }; itemRow: (i: Item) => any;
};
type Insight = { kind: string; parts: Part[]; value_usd: number | null; link: string | null };

/** "What stands out": the rules of the usage view spec §7, strongest first (the plan limit, then by money), at most 3. */
function insightsFor(c: Ctx): Insight[] {
  const out: Insight[] = [];
  const T = INSIGHT, spend = c.head.cost;
  const label = { workspaces: "Workspace", groups: "Group", routines: "Routine", rooms: "Task room" } as const;
  const nameOf = (it: Item) => (it.type === "group" ? `#${it.a.name}` : it.a.name);

  // Limit pace: the weekly window's forecast reaches 100 % before it resets.
  const wk = c.plan?.windows.find((w) => w.key === "seven_day");
  if (wk?.forecast_full_at && wk.resets_at) {
    out.push({ kind: "limit_pace", value_usd: null, link: "#plan", parts: parts(
      "At this pace the weekly limit runs out ", [fmtWhen(wk.forecast_full_at, true)], ", ", [span(Date.parse(wk.resets_at) - Date.parse(wk.forecast_full_at))], " before it resets.") });
  }

  // Expensive routine: one with ≥ 10 % of spend, or ≥ $5 a day.
  const hot = [...c.lists.routines.values()].filter((it) => {
    const perDay = it.cur.cost / c.days;
    return it.runs > 0 && ((spend > 0 && it.cur.cost >= T.floor && it.cur.cost / spend >= T.routineShare) || perDay >= T.routinePerDay);
  }).sort((a, b) => b.cur.cost - a.cur.cost)[0];
  if (hot) {
    out.push({ kind: "expensive_routine", value_usd: r6(hot.cur.cost), link: hot.a.link, parts: parts(
      "Routine ", [hot.a.name], " costs ", [money(hot.cur.cost / hot.runs)], " a run and runs ", [`${Math.round((hot.runs / c.days) * 10) / 10}×`], " a day: ",
      [`${money(hot.cur.cost / c.days)} a day`], ", ", [`${Math.round((hot.cur.cost / spend) * 100)} %`], " of spend.") });
  }

  // Waste kind: wake-ups or continuations ≥ 20 %, compactions ≥ 10 % of spend.
  for (const [kind, min] of [["wake_up", T.wasteShare], ["continuation", T.wasteShare], ["compact", T.compactShare]] as const) {
    const t = c.kinds.get(kind);
    if (!t || spend <= 0 || t.cost < T.floor || t.cost / spend < min) continue;
    const roles = [...c.kindRole.entries()].filter(([k]) => k.startsWith(`${kind}|`)).sort((a, b) => b[1] - a[1]);
    const total = roles.reduce((s, [, v]) => s + v, 0);
    out.push({ kind: `waste_${kind}`, value_usd: r6(t.cost), link: `#/usage/${c.range}?kind=${kind}`, parts: parts(
      `${kindLabel(kind)} were `, [`${Math.round((t.cost / spend) * 100)} %`], " of spend (", [money(t.cost)], ")",
      ...(roles[0] ? [", mostly ", [roles[0][0].split("|")[1]], ` (${roles[0][1]} of ${total})`] as (string | [string])[] : []), ".") });
  }

  // Biggest growth: the largest absolute increase, ≥ $5 and ≥ 50 % up (only when the previous range has cost data).
  if (c.complete_cost) {
    let best: { it: Item; list: keyof typeof label; d: number } | null = null;
    for (const [list, m] of Object.entries(c.lists)) for (const it of m.values()) {
      const d = it.cur.cost - it.prevCost;
      if (d > 0 && (!best || d > best.d)) best = { it, list: list as keyof typeof label, d };
    }
    if (best && best.d >= T.growthMin && best.it.cur.cost >= best.it.prevCost * T.growthFactor) {
      out.push({ kind: "growth", value_usd: r6(best.d), link: best.it.a.link, parts: best.it.prevCost < 1
        ? parts("New this period: ", `${label[best.list]} `, [nameOf(best.it)], " cost ", [money(best.it.cur.cost)], " (", [`${Math.round((best.it.cur.cost / spend) * 100)} %`], " of spend).")
        : parts(`${label[best.list]} `, [nameOf(best.it)], " grew the most: ", [money(best.it.cur.cost)], ", up from ", [money(best.it.prevCost)], ".") });
    }
  }

  // Outlier turn: one turn ≥ 5 % of the range's spend.
  const big = c.outlierRows[0];
  if (big && spend > 0 && big.cost >= T.floor && big.cost / spend >= T.outlierShare) {
    const o = c.outliers[0];
    out.push({ kind: "outlier_turn", value_usd: o.cost, link: o.link, parts: parts(
      "One turn cost ", [money(big.cost)], " (", [`${Math.round((big.cost / spend) * 100)} %`], " of spend): ", [o.agent_name], `, ${KIND_ONE[big.kind] ?? "a turn"}, ${fmtWhen(big.created_at)}.`) });
  }

  // Cache drop: hit rate under 90 % and 5 points below the previous range.
  const { cache_hit: now_ } = c.cur, { cache_hit: was } = c.prev;
  if (now_ !== null && was !== null && now_ < T.cacheBelow && was - now_ >= T.cacheDrop) {
    out.push({ kind: "cache_drop", value_usd: null, link: "#efficiency", parts: parts(
      "Cache hit fell to ", [`${Math.round(now_)} %`], " (from ", [`${Math.round(was)} %`], "): turns cost more than they should.") });
  }

  // Idle spend: a live room that, in the last 24 h, spent ≥ $5 on wake-ups and nothing else (no owner, helper or report turns).
  const day = all<any>(
    `SELECT agent_id, ${KIND_SQL} AS kind, COUNT(*) AS turns, SUM(COALESCE(turn_cost_usd, 0)) AS c FROM tasks
     WHERE created_at >= ? AND created_at < ? AND finished_at IS NOT NULL GROUP BY agent_id, kind`,
    new Date(c.at.getTime() - 86400_000).toISOString(), new Date(c.at.getTime() + 1000).toISOString(),
  );
  const rooms = new Map<string, { a: Attribution; cost: number; active: boolean }>();
  for (const r of day) {
    const a = attributionOf(r.agent_id, c.cache);
    if ((a.category !== "room" && a.category !== "workspace") || !a.live) continue;
    const e = rooms.get(a.id) ?? rooms.set(a.id, { a, cost: 0, active: false }).get(a.id)!;
    if (r.kind === "wake_up" || r.kind === "continuation" || r.kind === "compact") e.cost += r.c; else e.active = true;
  }
  const idle = [...rooms.values()].filter((e) => !e.active && e.cost >= T.idleSpend).sort((a, b) => b.cost - a.cost)[0];
  if (idle) out.push({ kind: "idle_spend", value_usd: r6(idle.cost), link: idle.a.link, parts: parts([idle.a.name], " spent ", [money(idle.cost)], " in 24 h on wake-ups alone, with no new work.") });

  return out.sort((a, b) => (a.kind === "limit_pace" ? -1 : b.kind === "limit_pace" ? 1 : (b.value_usd ?? 0) - (a.value_usd ?? 0))).slice(0, 3);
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

const STATE_KEY = "usage_plan_state"; // ok | api_key | error: how the last probe went
const setState = (v: string) => run(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, STATE_KEY, v);

let polling = false;
/**
 * Snapshot the plan windows now, if the setting is on and the last snapshot is older than the interval. `force` (setting just
 * turned on) only waits a minute. Never throws. A change in the 90 % warning is published as settings.updated (the nav dot).
 */
export async function snapshotPlan(force = false): Promise<boolean> {
  if (polling || !usageTracking()) return false;
  const last = get<{ at: string }>(`SELECT MAX(at) AS at FROM usage_snapshots`)?.at;
  const gap = force ? 60_000 : POLL_MS - 60_000;
  if (last && Date.now() - Date.parse(last) < gap) return false;
  polling = true;
  const before = JSON.stringify(usagePlanAlert());
  try {
    const p = await probe();
    if (!p) { setState("api_key"); return false; }
    run(`INSERT INTO usage_snapshots (at, five_hour_pct, five_hour_resets_at, seven_day_pct, seven_day_resets_at, raw_json) VALUES (?, ?, ?, ?, ?, ?)`,
      now(), p.five_hour_pct, p.five_hour_resets_at, p.seven_day_pct, p.seven_day_resets_at, JSON.stringify(p.raw));
    run(`DELETE FROM usage_snapshots WHERE at < ?`, new Date(Date.now() - 90 * 86400_000).toISOString());
    setState("ok");
    if (JSON.stringify(usagePlanAlert()) !== before) publish({ type: "settings.updated", settings: settingsView() } as any);
    return true;
  } catch (e: any) {
    console.error("plan usage snapshot failed:", e?.message ?? e);
    setState("error");
    return false;
  } finally { polling = false; }
}

/** Every 15 minutes, and straight away when the owner turns the setting on. */
export function startPlanPolling() {
  const timer = setInterval(() => { void snapshotPlan(); }, POLL_MS);
  timer.unref();
  subscribe((e: any) => { if (e.type === "settings.updated" && e.settings?.usage_tracking) void snapshotPlan(true); });
  setTimeout(() => { void snapshotPlan(); }, 15_000).unref();
}

/**
 * The plan card: windows with their trend (7 days of snapshots) and, for the weekly one, when the last-24 h pace reaches 100 %
 * before the reset. available false: no plan limits here (API key). reason: api_key, pending (no snapshot yet) or error (the
 * last probe failed; the windows are the last good reading, checked_at says when).
 */
function planView(at: Date) {
  const state = get<{ value: string }>(`SELECT value FROM meta WHERE key = ?`, STATE_KEY)?.value;
  const latest = get<{ at: string; raw_json: string }>(`SELECT at, raw_json FROM usage_snapshots ORDER BY at DESC LIMIT 1`);
  if (state === "api_key") return { available: false, reason: "api_key" as const, checked_at: latest?.at ?? null, windows: [] as any[] };
  if (!latest) return { available: true, reason: (state === "error" ? "error" : "pending") as "error" | "pending", checked_at: null, windows: [] as any[] };
  const snaps = all<{ at: string; raw_json: string }>(`SELECT at, raw_json FROM usage_snapshots WHERE at >= ? ORDER BY at`, new Date(at.getTime() - 7 * 86400_000).toISOString())
    .map((s) => ({ t: Date.parse(s.at), w: new Map(windowsOf(s.raw_json).map((x) => [x.key, x.used_pct])) }));
  const windows = windowsOf(latest.raw_json).map((w) => {
    const spark = snaps.map((s) => s.w.get(w.key)).filter((x): x is number => typeof x === "number");
    return { ...w, spark, ...(w.key === "seven_day" ? forecast(snaps.map((s) => ({ t: s.t, pct: s.w.get(w.key) })), w, at) : {}) };
  });
  return { available: true, ...(state === "error" ? { reason: "error" as const } : {}), checked_at: latest.at, windows };
}

/** Linear pace over the last 24 h (since the last reset: a drop in % starts over); full_at only if it lands before the reset. */
function forecast(points: { t: number; pct: number | undefined }[], w: { used_pct: number; resets_at: string | null }, at: Date): { forecast_full_at?: string } {
  const pts = points.filter((p): p is { t: number; pct: number } => typeof p.pct === "number" && p.t >= at.getTime() - 86400_000);
  let from = pts.length - 1;
  while (from > 0 && pts[from - 1].pct <= pts[from].pct) from--;
  const seg = pts.slice(from);
  if (seg.length < 2 || !w.resets_at) return {};
  const dt = seg.at(-1)!.t - seg[0].t, dp = seg.at(-1)!.pct - seg[0].pct;
  if (dt < 3600_000 || dp <= 0) return {};
  const full = seg.at(-1)!.t + ((100 - seg.at(-1)!.pct) / dp) * dt;
  return full < Date.parse(w.resets_at) ? { forecast_full_at: new Date(full).toISOString() } : {};
}

// --- routes -------------------------------------------------------------------------------------------------------

export function registerUsageRoutes(app: FastifyInstance) {
  // Off: the module doesn't exist (404 for every /api/usage*, whoever asks).
  app.addHook("onRequest", async (req) => {
    if (req.url.split("?")[0].startsWith("/api/usage") && !usageTracking()) throw Object.assign(new Error("Not found"), { statusCode: 404 });
  });
  app.get("/api/usage", async (req) => {
    if (req.headers[LOCAL_TOKEN_HEADER]) throw Object.assign(new Error("Usage is the owner's to see"), { statusCode: 403 });
    const q = req.query as any;
    const range = String(q?.range ?? "7d");
    if (!(range in RANGES)) throw Object.assign(new Error("range must be 24h, 7d or 30d"), { statusCode: 400 });
    return { ...usageReport(range as RangeName, { kind: q?.kind ? String(q.kind) : undefined }), plan_alert: usagePlanAlert() };
  });
}
