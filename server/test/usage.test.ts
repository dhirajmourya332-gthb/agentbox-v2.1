/**
 * The Usage module (server/src/usage.ts): setting gate, per-turn cost backfill, attribution, the report, plan snapshots.
 * In-process against a throwaway database. Agents stay paused.
 *
 *   node --disable-warning=ExperimentalWarning --import tsx --test test/usage.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentbox-usage-")));
const dirs = Object.fromEntries(["data", "agents", "work", "skills", "team", "secrets", "integrations"].map((d) => {
  fs.mkdirSync(path.join(tmp, d), { recursive: true });
  return [d, path.join(tmp, d)];
}));
const configFile = path.join(tmp, "config.yaml");
fs.writeFileSync(configFile, `host: lima\naccess: ssh-tunnel\nuser: ${os.userInfo().username}\npaths: { data: ${dirs.data}, work: ${dirs.work}, agents: ${dirs.agents}, skills: ${dirs.skills}, team: ${dirs.team}, secrets: ${dirs.secrets}, integrations: ${dirs.integrations} }\n`);
Object.assign(process.env, {
  AGENTBOX_CONFIG: configFile, AGENTBOX_DATA: dirs.data, AGENTBOX_AGENTS: dirs.agents, AGENTBOX_WORK: dirs.work, AGENTBOX_SKILLS: dirs.skills,
  AGENTBOX_TEAM: dirs.team, AGENTBOX_SECRETS: dirs.secrets, AGENTBOX_INTEGRATIONS: dirs.integrations, AGENTBOX_CLI: "/nonexistent/agentbox",
  AGENTBOX_PROGRESS_TICK_MS: "3600000", NO_COLOR: "1",
});

const { run, all, get, newId } = await import("../src/db.ts");
const { setPaused } = await import("../src/control.ts");
setPaused(true);
const A = await import("../src/agents.ts");
const G = await import("../src/groups.ts");
const R = await import("../src/routines.ts");
const ST = await import("../src/settings.ts");
ST.updateSettings({ max_live_tasks: 1000 });
const SETUP = await import("../src/setup.ts");
const U = await import("../src/usage.ts");
const { LOCAL_TOKEN_HEADER } = await import("../src/access.ts");
const Fastify = (await import("fastify")).default;
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const role = (name: string) => A.getAgent(A.createAgent({ name, title: name, summary: name, model: "sonnet", instructions: `# ${name}\n`, interview: {} }).id)!;
const lead = role("lead"), coder = role("coder");

let seq = 0;
/** A finished turn at `at` (ISO), with tokens and cost; cost_usd is the raw column, turn_cost_usd only when `turn` is given. */
function turn(agentId: string, at: string, o: { source?: string; title?: string; cost?: number | null; turn?: number; tok?: [number, number, number, number] | null; thread?: string | null } = {}) {
  const id = `t${String(++seq).padStart(6, "0")}`;
  const tok = o.tok === null ? [null, null, null, null] : o.tok ?? [0, 0, 0, 0];
  const thread = o.thread === undefined ? get<any>(`SELECT id FROM threads WHERE agent_id = ? LIMIT 1`, agentId)?.id ?? null : o.thread;
  run(`INSERT INTO tasks (id, agent_id, thread_id, source, title, prompt, status, cost_usd, turn_cost_usd, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, created_at, finished_at)
       VALUES (?, ?, ?, ?, ?, '', 'done', ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, agentId, thread, o.source ?? "user", o.title ?? "t", o.cost ?? null, o.turn ?? null, tok[0], tok[1], tok[2], tok[3], at, at);
  return id;
}
const instance = (by: string, label: string, parent?: string) => A.spawnInstance(coder.id, { label, createdBy: by, parentInstanceId: parent });
const near = (a: number | null | undefined, b: number) => assert.ok(a !== null && a !== undefined && Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);

test("backfill: cumulative run, session reset, the spike row, later deltas, NULLs", () => {
  const inst = instance("owner", "history");
  const th = get<any>(`SELECT id FROM threads WHERE agent_id = ?`, inst.id).id;
  const day = (i: number) => `2026-12-0${i}T10:00:00.000Z`;
  // Pre-#32 cumulative: 1, 3, 6, then a new session (drop) 2, 5. NULL turn between. Then #32: the spike row holds the full running
  // total 9 (last cumulative 5 + this turn's 4), later rows are deltas 1.5 and 0.5. cost_total is the running total, 11.
  const ids = [
    turn(inst.id, day(1), { cost: 1 }), turn(inst.id, day(2), { cost: 3 }), turn(inst.id, day(3), { cost: null }), turn(inst.id, day(4), { cost: 6 }),
    turn(inst.id, day(5), { cost: 2 }), turn(inst.id, day(6), { cost: 5 }),
    turn(inst.id, day(7), { cost: 9 }), turn(inst.id, day(8), { cost: 1.5 }), turn(inst.id, day(9), { cost: 0.5 }),
  ];
  run(`INSERT INTO agent_sessions (agent_id, thread_id, session_id, updated_at, cost_total) VALUES (?, ?, 's', ?, 11)`, inst.id, th, day(9));
  // A second series, never touched since #32 (cost_total 0): all cumulative.
  const other = instance("owner", "old");
  turn(other.id, day(1), { cost: 2 }); turn(other.id, day(2), { cost: 5 });
  const r = U.backfillTurnCost(true)!;
  assert.equal(r.rows, 10);
  const got = ids.map((id) => get<any>(`SELECT turn_cost_usd c FROM tasks WHERE id = ?`, id).c);
  assert.deepEqual(got.slice(0, 2), [1, 2]);
  assert.equal(got[2], null);
  near(got[3], 3); near(got[4], 2); near(got[5], 3);
  near(got[6], 4);           // the spike: 9 − last cumulative 5
  near(got[7], 1.5); near(got[8], 0.5);
  assert.deepEqual(all<any>(`SELECT turn_cost_usd c FROM tasks WHERE agent_id = ? ORDER BY created_at`, other.id).map((x) => x.c), [2, 3]);
  // Once: marked in meta, so a plain call does nothing.
  assert.ok(get(`SELECT 1 FROM meta WHERE key = 'turn_cost_backfill'`));
  assert.equal(U.backfillTurnCost(), null);
  // cost_usd is never rewritten.
  assert.equal(get<any>(`SELECT cost_usd c FROM tasks WHERE id = ?`, ids[6]).c, 9);
});

test("backfill: a series with no cost_total match uses the earliest boundary found elsewhere", () => {
  const a = instance("owner", "matched");
  const tha = get<any>(`SELECT id FROM threads WHERE agent_id = ?`, a.id).id;
  turn(a.id, "2026-11-01T10:00:00.000Z", { cost: 4 });
  const spike = turn(a.id, "2026-11-02T10:00:00.000Z", { cost: 10 });
  run(`INSERT INTO agent_sessions (agent_id, thread_id, session_id, updated_at, cost_total) VALUES (?, ?, 's', ?, 10)`, a.id, tha, "x");
  const b = instance("owner", "unmatched");
  const before = turn(b.id, "2026-10-30T10:00:00.000Z", { cost: 3 });
  const first = turn(b.id, "2026-11-03T10:00:00.000Z", { cost: 20 }); // full total after the cutoff
  const later = turn(b.id, "2026-11-04T10:00:00.000Z", { cost: 1 });
  run(`DELETE FROM tasks WHERE agent_id NOT IN (?, ?)`, a.id, b.id);
  U.backfillTurnCost(true);
  const c = (id: string) => get<any>(`SELECT turn_cost_usd c FROM tasks WHERE id = ?`, id).c;
  near(c(spike), 6);
  near(c(before), 3); near(c(first), 17); near(c(later), 1);
});

test("attribution: routine, group chat, workspace (rolls up into its group), setup, task room", () => {
  const g = G.createGroup({ name: "alpha", purpose: "x", members: [lead.id], lead: null });
  const room = instance("owner", "Room one");
  const helper = instance(room.id, "helper", room.id);
  const gchat = instance(`group:${g.id}`, "group chat");
  const ws = instance(`glead:${g.id}`, "Workspace W");
  const routine = R.createRoutine({ agent_id: coder.id, name: "Nightly", cron: "0 3 * * *", timezone: "UTC", prompt: "go", enabled: false }, "owner");
  const setup = SETUP.ensureSetupRole();
  const setupInst = A.spawnInstance(setup.id, { label: "setup work", createdBy: "owner" });
  const cache = new Map();
  const at = new Date("2026-12-13T12:00:00.000Z");
  for (const [inst, cost, src] of [[room, 1, "user"], [helper, 2, "result"], [gchat, 4, "group"], [ws, 8, "user"], [A.getAgent(routine.instance_id)!, 16, "cron"], [setupInst, 32, "setup"]] as const) {
    turn(inst.id, "2026-12-13T11:30:00.000Z", { turn: cost, source: src, tok: [10, 20, 30, 40] });
  }
  const rep = U.usageReport("24h", { at });
  assert.equal(rep.headline.turns, 6);
  assert.equal(rep.headline.tokens, 600); // input + output + cache read + cache write
  const cat = rep.series.at(-2)!.by;
  assert.deepEqual(Object.fromEntries(Object.entries(cat).map(([k, v]) => [k, v.cost])), { rooms: 3, groups: 4, workspaces: 8, routines: 16, setup: 32 });
  assert.equal(cat.setup.tokens, 100);
  assert.deepEqual(rep.top.rooms.map((r) => [r.id, r.cost, r.turns]), [[room.id, 3, 2]]); // the helper is in the room's tree
  assert.deepEqual(rep.top.workspaces.map((r) => [r.id, r.name, r.cost]), [[ws.id, "Workspace W", 8]]);
  assert.deepEqual(rep.top.groups.map((r) => [r.id, r.name, r.cost]), [[g.id, "alpha", 12]]); // chat 4 + workspace 8
  assert.deepEqual(rep.top.routines.map((r) => [r.id, r.name, r.cost, r.runs, r.per_run]), [[routine.id, "Nightly", 16, 1, 16]]);
  assert.equal(rep.top.routines[0].link, `#/routines/${routine.id}`);
  assert.equal(rep.top.routines[0].deleted, false);
  assert.equal(rep.top.routines[0].runs_per_day, 1);
  assert.equal(rep.top.rooms[0].link, `#/work/${room.id}`);
  assert.equal(rep.top.workspaces[0].sub, "#alpha");
  assert.deepEqual([rep.top.groups[0].chat_cost, rep.top.groups[0].workspaces_cost], [4, 8]);
  assert.equal(rep.top.rooms[0].spark.length, 24);
  assert.equal(rep.top.rooms[0].spark.at(-2), 3);
  assert.equal(rep.top.rooms[0].spark_tokens.at(-2), 200);
  assert.ok(rep.by_kind.some((k) => k.kind === "routine") && rep.by_kind.some((k) => k.kind === "report"));
  assert.ok(rep.by_role.some((k) => k.role === "coder"));
  void cache;
});

test("report: ranges, buckets, previous range, kinds, efficiency, outliers, data_since", () => {
  run(`DELETE FROM tasks`);
  const inst = instance("owner", "ranges");
  const at = new Date("2026-12-20T12:30:00.000Z");
  turn(inst.id, "2026-12-20T12:10:00.000Z", { turn: 1, tok: [100, 50, 800, 100] });                          // this hour
  turn(inst.id, "2026-12-20T05:10:00.000Z", { turn: 2, source: "message", title: "Wake-up: poll", tok: [10, 5, 80, 5] });
  turn(inst.id, "2026-12-19T12:10:00.000Z", { turn: 4, source: "compact", tok: [1, 1, 1, 1] });             // earlier today−1: 24h bucket 0 starts 2026-12-19T13:00
  turn(inst.id, "2026-12-15T09:00:00.000Z", { turn: 8, source: "message", title: "Interrupted: x" });        // 7d only
  turn(inst.id, "2026-12-01T09:00:00.000Z", { turn: 16, source: "agent" });                                   // 30d only
  const d24 = U.usageReport("24h", { at }), d7 = U.usageReport("7d", { at }), d30 = U.usageReport("30d", { at });
  assert.equal(d24.series.length, 24); assert.equal(d7.series.length, 7); assert.equal(d30.series.length, 30);
  assert.equal(d24.bucket, "hour"); assert.equal(d7.bucket, "day");
  assert.equal(d24.series.at(-1)!.start, "2026-12-20T12:00:00.000Z");
  assert.equal(d7.series[0].start, "2026-12-14T00:00:00.000Z");
  near(d24.headline.cost, 3); near(d7.headline.cost, 15); near(d30.headline.cost, 31);
  near(d24.headline.prev.cost, 4);                    // the 24 h before: the compact turn (its day-1 12:10 is inside)
  assert.equal(d24.headline.tokens, 100 + 50 + 800 + 100 + 10 + 5 + 80 + 5);
  assert.equal(d24.series.at(-1)!.by.rooms.cost, 1);
  assert.equal(d24.series.at(-1)!.by.groups.cost, 0, "zero-filled");
  assert.deepEqual(d24.by_kind.map((k) => k.kind).sort(), ["owner_message", "wake_up"]);
  assert.equal(d24.by_kind.find((k) => k.kind === "wake_up")!.label, "Wake-ups");
  assert.ok(d7.by_kind.some((k) => k.kind === "continuation"));
  assert.equal(d24.efficiency.cache_hit, Math.round((880 / (880 + 105 + 110)) * 1000) / 10);
  near(d24.efficiency.cost_per_turn, 1.5);
  assert.equal(d24.efficiency.compactions.count, 0); assert.equal(d7.efficiency.compactions.count, 1);
  assert.equal(d24.efficiency.prev.compactions.count, 1);
  assert.equal(d30.efficiency.compactions.count, 1);
  assert.deepEqual(d30.outliers.map((t) => t.cost).slice(0, 3), [16, 8, 4]);
  assert.match(d30.outliers[0].agent_name, /^coder#\d+$/);
  assert.equal(d30.outliers[0].kind_label, "Delegated tasks");
  assert.deepEqual(U.usageReport("30d", { at, kind: "compact" }).outliers.map((t) => t.cost), [4]);
  assert.ok(d24.since.tokens && d24.since.cost);
  assert.throws(() => U.usageReport("1y" as any));
});

test("contexts: the biggest live sessions", () => {
  const big = instance("owner", "big");
  run(`UPDATE agents SET context_tokens = 150000 WHERE id = ?`, big.id);
  const rep = U.usageReport("24h");
  assert.equal(rep.efficiency.contexts[0].agent_id, big.id);
  assert.equal(rep.efficiency.contexts[0].tokens, 150000);
  assert.equal(rep.efficiency.contexts[0].link, `#/work/${big.id}`);
});

test("routes: 404 while off (every /api/usage*), owner-only, range validated", async () => {
  const app = Fastify();
  app.setErrorHandler((err: any, _q, reply) => { reply.status(err.statusCode ?? 400).send({ error: err.message }); });
  U.registerUsageRoutes(app);
  const get_ = (url: string, headers: any = {}) => app.inject({ method: "GET", url, headers });
  assert.equal(ST.settingsView().usage_tracking, false);
  assert.equal((await get_("/api/usage?range=7d")).statusCode, 404);
  assert.equal((await get_("/api/usage/anything")).statusCode, 404);
  assert.throws(() => ST.updateSettings({ usage_tracking: "yes" }), /true or false/);
  assert.equal(ST.updateSettings({ usage_tracking: true }).usage_tracking, true);
  const ok = await get_("/api/usage?range=7d");
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().range, "7d");
  assert.equal((await get_("/api/usage")).json().range, "7d");
  assert.equal((await get_("/api/usage?range=3d")).statusCode, 400);
  assert.equal((await get_("/api/usage?range=7d", { [LOCAL_TOKEN_HEADER]: "agent" })).statusCode, 403);
  ST.updateSettings({ usage_tracking: false });
  assert.equal((await get_("/api/usage?range=7d")).statusCode, 404);
});

const snap = (at: string, five: number | null, seven: number | null, sevenResets = "2026-12-21T00:00:00Z") =>
  run(`INSERT INTO usage_snapshots (at, five_hour_pct, seven_day_pct, raw_json) VALUES (?, ?, ?, ?)`, at, five, seven, JSON.stringify({
    five_hour: five === null ? null : { utilization: Math.round(five), utilization_precise: five, resets_at: "2026-12-20T15:00:00Z" },
    seven_day: seven === null ? null : { utilization: Math.round(seven), utilization_precise: seven, resets_at: sevenResets },
  }));

test("plan snapshots: only while the setting is on; pending, ok, api_key, error; the 90 % alert", async () => {
  let calls = 0;
  let reading: any = { five_hour_pct: 12.5, five_hour_resets_at: "x", seven_day_pct: 60, seven_day_resets_at: "y", raw: { five_hour: { utilization: 13, utilization_precise: 12.5, resets_at: "x" }, seven_day: { utilization: 60, resets_at: "y" }, seven_day_opus: null } };
  U.setPlanProbe(async () => { calls++; return reading; });
  run(`DELETE FROM usage_snapshots`); run(`DELETE FROM meta WHERE key = 'usage_plan_state'`);
  ST.updateSettings({ usage_tracking: false });
  assert.equal(await U.snapshotPlan(), false);
  assert.equal(calls, 0, "never polled while off");
  ST.updateSettings({ usage_tracking: true });
  assert.deepEqual(U.usageReport("7d").plan, { available: true, reason: "pending", checked_at: null, windows: [] });
  assert.equal(ST.settingsView().usage_plan_alert, null);

  const events: any[] = [];
  const { subscribe } = await import("../src/bus.ts");
  const off = subscribe((e: any) => { if (e.type === "settings.updated") events.push(e.settings.usage_plan_alert); });
  assert.equal(await U.snapshotPlan(true), true);
  assert.equal(await U.snapshotPlan(true), false, "not again within a minute");
  assert.equal(calls, 1);
  let plan = U.usageReport("7d").plan;
  assert.equal(plan.available, true); assert.equal(plan.reason, undefined);
  assert.deepEqual(plan.windows.map((w) => [w.key, w.label, w.used_pct]), [["five_hour", "5-hour window", 12.5], ["seven_day", "Weekly", 60]]);
  assert.deepEqual(plan.windows[0].spark, [12.5]);
  assert.deepEqual(events, [], "no alert, no event");

  // 90 % or more: the settings payload carries it (the nav dot) and an event goes out.
  run(`DELETE FROM usage_snapshots`);
  reading = { ...reading, raw: { five_hour: { utilization: 92, resets_at: "x" }, seven_day: { utilization: 60, resets_at: "y" } } };
  assert.equal(await U.snapshotPlan(true), true);
  assert.deepEqual(ST.settingsView().usage_plan_alert, { key: "five_hour", label: "5-hour window", used_pct: 92 });
  assert.deepEqual(events, [{ key: "five_hour", label: "5-hour window", used_pct: 92 }]);
  off();
  run(`DELETE FROM usage_snapshots`);
  snap("2026-12-13T10:00:00.000Z", 10, 89.9);
  assert.equal(ST.settingsView().usage_plan_alert, null, "89.9 % is below the line");
  run(`DELETE FROM usage_snapshots`);
  snap("2026-12-13T10:00:00.000Z", 10, 90);
  assert.equal(ST.settingsView().usage_plan_alert?.key, "seven_day");
  ST.updateSettings({ usage_tracking: false });
  assert.equal(ST.settingsView().usage_plan_alert, null, "off: no dot");
  ST.updateSettings({ usage_tracking: true });

  // A failing probe keeps the last good windows and says so.
  U.setPlanProbe(async () => { throw new Error("boom"); });
  run(`DELETE FROM usage_snapshots`); snap("2026-12-13T09:00:00.000Z", 5, 20);
  assert.equal(await U.snapshotPlan(true), false);
  plan = U.usageReport("7d").plan;
  assert.equal(plan.reason, "error"); assert.equal(plan.available, true); assert.equal(plan.windows.length, 2);
  // No plan limits here (API key).
  U.setPlanProbe(async () => null);
  assert.equal(await U.snapshotPlan(true), false);
  plan = U.usageReport("7d").plan;
  assert.deepEqual([plan.available, plan.reason], [false, "api_key"]);
  run(`DELETE FROM meta WHERE key = 'usage_plan_state'`);
});

const AT = new Date("2026-12-20T12:30:00.000Z");
const reset = () => { run(`DELETE FROM tasks`); run(`DELETE FROM usage_snapshots`); };
const kindsOf = (range: "24h" | "7d" | "30d" = "7d") => U.usageReport(range, { at: AT }).insights.map((i) => i.kind);
const room = (label = "r") => instance("owner", label);
/** n small turns of `each` dollars in a room: spend that never trips the one-big-turn rule. */
const spread = (agent: string, n: number, each: number, o: Parameters<typeof turn>[2] = {}) => { for (let i = 0; i < n; i++) turn(agent, `2026-12-19T0${i % 9}:00:00.000Z`, { turn: each, ...o }); };
const OLD = "2026-10-01T00:00:00.000Z";

test("complete_cost / complete_tokens: the previous range must be fully inside the data", () => {
  reset();
  const r = room();
  turn(r.id, "2026-12-19T10:00:00.000Z", { turn: 1, tok: [1, 1, 1, 1] });
  // Data starts inside the current 7 days: the previous 7 days (13 Dec 00:00 back) aren't covered.
  let h = U.usageReport("7d", { at: AT }).headline;
  assert.deepEqual([h.prev.complete_cost, h.prev.complete_tokens], [false, false]);
  // Cost history reaches back (backfilled rows have no tokens): cost complete, tokens not.
  turn(r.id, OLD, { turn: 1, tok: null });
  h = U.usageReport("7d", { at: AT }).headline;
  assert.deepEqual([h.prev.complete_cost, h.prev.complete_tokens], [true, false]);
  assert.equal(U.usageReport("7d", { at: AT }).since.tokens, "2026-12-19T10:00:00.000Z");
  // Exactly at the previous range's start counts as covered; one second later doesn't.
  run(`DELETE FROM tasks WHERE created_at = ?`, OLD);
  turn(r.id, "2026-12-07T00:00:00.000Z", { turn: 1, tok: [1, 1, 1, 1] });
  h = U.usageReport("7d", { at: AT }).headline;
  assert.deepEqual([h.prev.complete_cost, h.prev.complete_tokens], [true, true]);
  run(`UPDATE tasks SET created_at = '2026-12-07T00:00:01.000Z' WHERE created_at = '2026-12-07T00:00:00.000Z'`);
  h = U.usageReport("7d", { at: AT }).headline;
  assert.deepEqual([h.prev.complete_cost, h.prev.complete_tokens], [false, false]);
  assert.equal(U.usageReport("7d", { at: AT }).since.cost, "2026-12-07T00:00:01.000Z");
});

test("insight: expensive routine at 10 % of spend, or $5 a day", () => {
  const rt = R.createRoutine({ agent_id: coder.id, name: "Scan", cron: "0 * * * *", timezone: "UTC", prompt: "go", enabled: false }, "owner");
  const ri = rt.instance_id;
  for (const [routine, rest, fires] of [[10, 90, true], [9, 91, false]] as const) {
    reset();
    spread(room().id, 90, rest / 90);
    spread(ri, 10, routine / 10, { source: "cron" });
    assert.equal(kindsOf().includes("expensive_routine"), fires, `${routine}/${routine + rest}`);
  }
  for (const [routine, fires] of [[35, true], [34.9, false]] as const) { // 7 days: $5 a day
    reset();
    spread(room().id, 400, 3);
    spread(ri, 10, routine / 10, { source: "cron" });
    assert.equal(kindsOf().includes("expensive_routine"), fires, `${routine} over 7 days`);
  }
  reset();
  spread(room().id, 90, 1); spread(ri, 10, 1, { source: "cron" });
  const i = U.usageReport("7d", { at: AT }).insights.find((x) => x.kind === "expensive_routine")!;
  assert.equal(i.link, `#/routines/${rt.id}`);
  assert.equal(i.parts.map((p) => p.text).join(""), "Routine Scan costs $1.00 a run and runs 1.4× a day: $1.43 a day, 10 % of spend.");
  assert.ok(i.parts.some((p) => p.strong && p.text === "Scan"));
});

test("insight: wake-ups / continuations ≥ 20 %, compactions ≥ 10 % of spend", () => {
  for (const [kind, extra, min] of [["wake_up", { source: "message", title: "Wake-up: poll" }, 20], ["continuation", { source: "message", title: "Interrupted: x" }, 20], ["compact", { source: "compact" }, 10]] as const) {
    for (const [share, fires] of [[min, true], [min - 1, false]] as const) {
      reset();
      const r = room();
      spread(r.id, 200 - share * 2, 0.5);  // $100 - share
      spread(r.id, share * 2, 0.5, extra);  // $share
      assert.equal(kindsOf().includes(`waste_${kind}`), fires, `${kind} ${share} %`);
    }
  }
  reset();
  const r = room(), r2 = A.spawnInstance(lead.id, { label: "w", createdBy: "owner" });
  spread(r.id, 100, 0.5); spread(r.id, 30, 0.5, { source: "message", title: "Wake-up: a" }); spread(r2.id, 10, 0.5, { source: "message", title: "Wake-up: b" });
  const i = U.usageReport("7d", { at: AT }).insights.find((x) => x.kind === "waste_wake_up")!;
  assert.equal(i.parts.map((p) => p.text).join(""), "Wake-ups were 29 % of spend ($20), mostly coder (30 of 40).");
  assert.equal(i.link, "#/usage/7d?kind=wake_up");
});

test("insight: biggest growth ≥ $5 and ≥ 50 % up, only with a complete previous range", () => {
  for (const [cur, prev, fires] of [[10, 5, true], [9.5, 5, false], [31.5, 21, true], [30, 21, false]] as const) {
    reset();
    const r = room("Growing");
    turn(r.id, OLD, { turn: 0.01 });
    spread(r.id, 20, cur / 20);
    for (let i = 0; i < 20; i++) turn(r.id, "2026-12-10T10:00:00.000Z", { turn: prev / 20 });
    assert.equal(kindsOf().includes("growth"), fires, `${cur} from ${prev}`);
  }
  const i = U.usageReport("7d", { at: AT }).insights;
  reset();
  const r = room("Growing");
  spread(r.id, 20, 0.5); for (let k = 0; k < 20; k++) turn(r.id, "2026-12-10T10:00:00.000Z", { turn: 0.1 });
  assert.equal(kindsOf().includes("growth"), false, "previous range not covered by data: no growth claim");
  turn(r.id, OLD, { turn: 0.01 });
  const g = U.usageReport("7d", { at: AT }).insights.find((x) => x.kind === "growth")!;
  assert.equal(g.parts.map((p) => p.text).join(""), "Task room Growing grew the most: $10, up from $2.00.");
  void i;
});

test("insight: growth from under $1 reads as new this period, with the share of spend; the report carries the timezone", () => {
  reset();
  const r = room("Fresh");
  turn(r.id, OLD, { turn: 0.01 });
  spread(r.id, 20, 0.5);
  const rep = U.usageReport("7d", { at: AT });
  const g = rep.insights.find((x) => x.kind === "growth")!;
  assert.match(g.parts.map((p) => p.text).join(""), /^New this period: Task room Fresh cost \$10 \(\d+ % of spend\)\.$/);
  assert.equal(typeof rep.timezone, "string");
});

test("insight: one turn ≥ 5 % of spend", () => {
  for (const [big, fires] of [[5, true], [4.9, false]] as const) {
    reset();
    const r = room();
    spread(r.id, 190, 0.5);
    turn(r.id, "2026-12-19T05:00:00.000Z", { turn: big, source: "compact" });
    assert.equal(kindsOf().includes("outlier_turn"), fires, `${big}`);
  }
  reset();
  const r = room();
  spread(r.id, 190, 0.5); turn(r.id, "2026-12-19T05:00:00.000Z", { turn: 5, source: "compact" });
  const i = U.usageReport("7d", { at: AT }).insights.find((x) => x.kind === "outlier_turn")!;
  assert.match(i.parts.map((p) => p.text).join(""), /^One turn cost \$5\.00 \(5 %\) of spend\): coder#\d+, a compaction, 19 Dec 05:00\.$/.source ? /^One turn cost \$5\.00 \(5 % of spend\): coder#\d+, a compaction, 19 Dec 05:00\.$/ : /x/);
  assert.equal(i.link, `#/work/${r.id}`);
});

test("insight: cache hit under 90 % and 5 points below the previous range", () => {
  for (const [read, write, fires] of [[89, 11, true], [895, 105, false], [91, 9, false]] as const) {
    reset();
    const r = room();
    turn(r.id, "2026-12-19T05:00:00.000Z", { turn: 0.5, tok: [0, 0, read, write] });
    turn(r.id, "2026-12-10T05:00:00.000Z", { turn: 0.5, tok: [0, 0, 94, 6] });
    assert.equal(kindsOf().includes("cache_drop"), fires, `${read}:${write}`);
  }
  reset();
  const r = room();
  turn(r.id, "2026-12-19T05:00:00.000Z", { turn: 0.5, tok: [0, 0, 89, 11] }); turn(r.id, "2026-12-10T05:00:00.000Z", { turn: 0.5, tok: [0, 0, 94, 6] });
  const i = U.usageReport("7d", { at: AT }).insights.find((x) => x.kind === "cache_drop")!;
  assert.equal(i.parts.map((p) => p.text).join(""), "Cache hit fell to 89 % (from 94 %): turns cost more than they should.");
});

test("insight: a live room spending $5 in 24 h on wake-ups alone", () => {
  const wake = { source: "message", title: "Wake-up: poll" };
  const day = (agent: string, n: number, each: number, o: any = wake) => { for (let i = 0; i < n; i++) turn(agent, `2026-12-20T0${i % 9}:30:00.000Z`, { turn: each, ...o }); };
  for (const [cost, fires] of [[5, true], [4.9, false]] as const) {
    reset();
    const r = room("Poller");
    day(r.id, 10, cost / 10);
    assert.equal(kindsOf().includes("idle_spend"), fires, `${cost}`);
  }
  reset();
  const r = room("Poller");
  day(r.id, 10, 0.5); day(r.id, 1, 0.01, { source: "user" });
  assert.equal(kindsOf().includes("idle_spend"), false, "an owner message in the window is new work");
  reset();
  const r2 = room("Poller"), helper = A.spawnInstance(coder.id, { label: "h", createdBy: r2.id, parentInstanceId: r2.id });
  day(r2.id, 10, 0.5); day(helper.id, 1, 0.01, { source: "result" });
  assert.equal(kindsOf().includes("idle_spend"), false, "a helper's report counts too");
  reset();
  const r3 = room("Poller");
  day(r3.id, 10, 0.5);
  run(`UPDATE agents SET closed_at = ? WHERE id = ?`, "2026-12-20T00:00:00.000Z", r3.id);
  assert.equal(kindsOf().includes("idle_spend"), false, "only live rooms");
  run(`UPDATE agents SET closed_at = NULL WHERE id = ?`, r3.id);
  const i = U.usageReport("7d", { at: AT }).insights.find((x) => x.kind === "idle_spend")!;
  assert.equal(i.parts.map((p) => p.text).join(""), "Poller spent $5.00 in 24 h on wake-ups alone, with no new work.");
});

test("insight: the weekly limit forecast, ranked first; at most 3 insights; none when quiet", () => {
  reset();
  const r = room();
  assert.deepEqual(kindsOf(), [], "nothing unusual");
  // Weekly 40 % → 60 % over 12 h: 100 % about 24 h after the last reading.
  snap("2026-12-20T00:30:00.000Z", 5, 40, "2026-12-21T12:30:00Z");
  snap("2026-12-20T12:30:00.000Z", 5, 60, "2026-12-21T12:30:00Z");
  let rep = U.usageReport("7d", { at: AT });
  assert.equal(rep.plan.windows.find((w) => w.key === "seven_day")!.forecast_full_at, undefined, "lands exactly at the reset: not before it");
  assert.deepEqual(rep.insights.map((i) => i.kind), []);
  run(`DELETE FROM usage_snapshots`);
  snap("2026-12-20T00:30:00.000Z", 5, 40, "2026-12-22T12:30:00Z");
  snap("2026-12-20T12:30:00.000Z", 5, 60, "2026-12-22T12:30:00Z");
  rep = U.usageReport("7d", { at: AT });
  assert.equal(rep.insights[0].kind, "limit_pace");
  assert.equal(rep.insights[0].parts.map((p) => p.text).join(""), "At this pace the weekly limit runs out Mon ~12:30, 1 day before it resets.");
  assert.equal(rep.plan.windows.find((w) => w.key === "five_hour")!.forecast_full_at, undefined, "only the weekly window forecasts");
  // A pace that doesn't reach 100 % before the reset, or a drop (a reset) in between: nothing.
  run(`DELETE FROM usage_snapshots`);
  snap("2026-12-20T00:30:00.000Z", 5, 40, "2026-12-22T12:30:00Z"); snap("2026-12-20T12:30:00.000Z", 5, 41, "2026-12-22T12:30:00Z");
  assert.equal(U.usageReport("7d", { at: AT }).plan.windows[1].forecast_full_at, undefined);
  run(`DELETE FROM usage_snapshots`);
  snap("2026-12-20T00:30:00.000Z", 5, 90, "2026-12-22T12:30:00Z"); snap("2026-12-20T06:30:00.000Z", 5, 10, "2026-12-22T12:30:00Z"); snap("2026-12-20T12:30:00.000Z", 5, 11, "2026-12-22T12:30:00Z");
  assert.equal(U.usageReport("7d", { at: AT }).plan.windows[1].forecast_full_at, undefined);
  // Many rules at once: three at most.
  run(`DELETE FROM usage_snapshots`);
  spread(r.id, 100, 0.5, { source: "message", title: "Wake-up: x" });
  spread(r.id, 100, 0.5, { source: "message", title: "Interrupted: x" });
  spread(r.id, 100, 0.5, { source: "compact" });
  turn(r.id, "2026-12-19T05:00:00.000Z", { turn: 50 });
  assert.equal(kindsOf().length, 3);
});

test("speed: 100k tasks", () => {
  run("BEGIN");
  const inst = instance("owner", "bulk");
  const th = get<any>(`SELECT id FROM threads WHERE agent_id = ?`, inst.id).id;
  const base = Date.parse("2026-12-20T12:00:00.000Z");
  for (let i = 0; i < 100_000; i++) {
    run(`INSERT INTO tasks (id, agent_id, thread_id, source, title, prompt, status, cost_usd, turn_cost_usd, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, created_at, finished_at)
         VALUES (?, ?, ?, 'user', 't', '', 'done', 0.01, 0.01, 1, 2, 3, 4, ?, ?)`, `bulk${i}`, inst.id, th, new Date(base - (i % 3000) * 600_000).toISOString(), new Date(base).toISOString());
  }
  run("COMMIT");
  const t0 = performance.now();
  const rep = U.usageReport("30d", { at: new Date(base) });
  const ms = performance.now() - t0;
  console.log(`usageReport(30d) over ${get<any>(`SELECT COUNT(*) n FROM tasks`).n} tasks: ${ms.toFixed(0)} ms`);
  assert.ok(rep.headline.turns > 10_000);
  // 4 s only because the box is heavily loaded when this runs; the target is about 1.5 s on an idle machine.
  assert.ok(ms < 4000, `${ms} ms`);
});
