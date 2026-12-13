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
const SETUP = await import("../src/setup.ts");
const U = await import("../src/usage.ts");
const { LOCAL_TOKEN_HEADER } = await import("../src/access.ts");
const Fastify = (await import("fastify")).default;
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const role = (name: string) => A.getAgent(A.createAgent({ name, title: name, summary: name, model: "sonnet", instructions: `# ${name}\n`, interview: {} }).id)!;
const lead = role("lead"), coder = role("coder");

let seq = 0;
/** A finished turn at `at` (ISO), with tokens and cost; cost_usd is the raw column, turn_cost_usd only when `turn` is given. */
function turn(agentId: string, at: string, o: { source?: string; title?: string; cost?: number | null; turn?: number; tok?: [number, number, number, number]; thread?: string | null } = {}) {
  const id = `t${String(++seq).padStart(6, "0")}`;
  const tok = o.tok ?? [0, 0, 0, 0];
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
  const rep = U.usageReport("24h", at);
  assert.equal(rep.headline.turns, 6);
  const cat = rep.series.at(-2)!.by_category;
  assert.deepEqual(Object.fromEntries(Object.entries(cat).map(([k, v]) => [k, v.cost])), { room: 3, group: 4, workspace: 8, routine: 16, setup: 32 });
  assert.deepEqual(rep.top.rooms.map((r) => [r.id, r.cost, r.turns]), [[room.id, 3, 2]]); // the helper is in the room's tree
  assert.deepEqual(rep.top.workspaces.map((r) => [r.id, r.name, r.cost]), [[ws.id, "Workspace W", 8]]);
  assert.deepEqual(rep.top.groups.map((r) => [r.id, r.name, r.cost]), [[g.id, "alpha", 12]]); // chat 4 + workspace 8
  assert.deepEqual(rep.top.routines.map((r) => [r.id, r.name, r.cost, r.runs, r.cost_per_run]), [[routine.id, "Nightly", 16, 1, 16]]);
  assert.equal(rep.top.routines[0].type, "routine");
  assert.equal(rep.top.rooms[0].share, Math.round((3 / 63) * 1000) / 10);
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
  const d24 = U.usageReport("24h", at), d7 = U.usageReport("7d", at), d30 = U.usageReport("30d", at);
  assert.equal(d24.series.length, 24); assert.equal(d7.series.length, 7); assert.equal(d30.series.length, 30);
  assert.equal(d24.bucket, "hour"); assert.equal(d7.bucket, "day");
  assert.equal(d24.series.at(-1)!.at, "2026-12-20T12:00:00.000Z");
  assert.equal(d7.series[0].at, "2026-12-14T00:00:00.000Z");
  near(d24.headline.turn_cost, 3); near(d7.headline.turn_cost, 15); near(d30.headline.turn_cost, 31);
  near(d24.headline.previous.turn_cost, 4);                    // the 24 h before: the compact turn (its day-1 12:10 is inside)
  assert.equal(d24.headline.total, 100 + 50 + 800 + 100 + 10 + 5 + 80 + 5);
  assert.equal(d24.series.at(-1)!.cost, 1);
  assert.deepEqual(d24.by_kind.map((k) => k.kind).sort(), ["owner_message", "wake_up"]);
  assert.ok(d7.by_kind.some((k) => k.kind === "continuation"));
  assert.equal(d24.efficiency.cache_hit_pct, Math.round((880 / (880 + 105 + 110)) * 1000) / 10);
  near(d24.efficiency.avg_cost_per_turn, 1.5);
  assert.equal(d24.efficiency.compactions, 0); assert.equal(d7.efficiency.compactions, 1);
  assert.equal(d30.efficiency.compactions, 1);
  assert.deepEqual(d30.outliers.turns.map((t) => t.cost).slice(0, 3), [16, 8, 4]);
  assert.equal(d30.outliers.turns[0].agent, "coder");
  assert.equal(d30.outliers.biggest_riser?.id, inst.id);
  assert.ok(d24.data_since.tokens && d24.data_since.cost);
  assert.throws(() => U.usageReport("1y" as any));
});

test("contexts: the biggest live sessions", () => {
  const big = instance("owner", "big");
  run(`UPDATE agents SET context_tokens = 150000 WHERE id = ?`, big.id);
  const rep = U.usageReport("24h");
  assert.equal(rep.efficiency.top_contexts[0].agent_id, big.id);
  assert.equal(rep.efficiency.top_contexts[0].context_tokens, 150000);
  assert.equal(rep.efficiency.top_contexts[0].room.id, big.id);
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

test("plan snapshots: only while the setting is on; null when unavailable; series in the report", async () => {
  let calls = 0;
  let reading: any = { five_hour_pct: 12.5, five_hour_resets_at: "2026-12-13T15:00:00Z", seven_day_pct: 60, seven_day_resets_at: "2026-12-17T04:00:00Z", raw: { a: 1 } };
  U.setPlanProbe(async () => { calls++; return reading; });
  ST.updateSettings({ usage_tracking: false });
  assert.equal(await U.snapshotPlan(), false);
  assert.equal(calls, 0, "never polled while off");
  assert.equal(U.usageReport("7d").plan, null);
  ST.updateSettings({ usage_tracking: true });
  assert.equal(await U.snapshotPlan(), true);
  assert.equal(await U.snapshotPlan(), false, "not again within the interval");
  assert.equal(calls, 1);
  const plan = U.usageReport("7d").plan!;
  assert.equal(plan.latest.five_hour_pct, 12.5);
  assert.equal(plan.series.length, 1);
  reading = null; // API-key install: rate limits don't apply
  assert.equal(await U.snapshotPlan(true), false);
  assert.equal(all(`SELECT 1 FROM usage_snapshots`).length, 1);
  U.setPlanProbe(async () => { throw new Error("boom"); });
  assert.equal(await U.snapshotPlan(true), false, "a failing probe doesn't throw");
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
  const rep = U.usageReport("30d", new Date(base));
  const ms = performance.now() - t0;
  console.log(`usageReport(30d) over ${get<any>(`SELECT COUNT(*) n FROM tasks`).n} tasks: ${ms.toFixed(0)} ms`);
  assert.ok(rep.headline.turns > 10_000);
  assert.ok(ms < 1500, `${ms} ms`);
});
