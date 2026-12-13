/**
 * Restart recovery (runner.recoverInterruptedTasks): turns a server stop left queued or running carry on instead of failing.
 * In-process against a throwaway database, SDK query faked.
 *
 *   node --disable-warning=ExperimentalWarning --import tsx --test test/restart-requeue.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentbox-restart-")));
const dirs = Object.fromEntries(["data", "agents", "work", "skills", "team", "secrets", "integrations"].map((d) => {
  fs.mkdirSync(path.join(tmp, d), { recursive: true });
  return [d, path.join(tmp, d)];
}));
const configFile = path.join(tmp, "config.yaml");
fs.writeFileSync(configFile, `host: lima\naccess: ssh-tunnel\nuser: ${os.userInfo().username}\npaths: { data: ${dirs.data}, work: ${dirs.work}, agents: ${dirs.agents}, skills: ${dirs.skills}, team: ${dirs.team}, secrets: ${dirs.secrets}, integrations: ${dirs.integrations} }\nmodules: { display: false }\n`);
Object.assign(process.env, {
  AGENTBOX_CONFIG: configFile, AGENTBOX_DATA: dirs.data, AGENTBOX_AGENTS: dirs.agents, AGENTBOX_WORK: dirs.work, AGENTBOX_SKILLS: dirs.skills,
  AGENTBOX_TEAM: dirs.team, AGENTBOX_SECRETS: dirs.secrets, AGENTBOX_INTEGRATIONS: dirs.integrations, AGENTBOX_CLI: "/nonexistent/agentbox",
  AGENTBOX_PROGRESS_TICK_MS: "3600000", NO_COLOR: "1",
});

const { all, get, run } = await import("../src/db.ts");
const { setPaused } = await import("../src/control.ts");
const A = await import("../src/agents.ts");
const RU = await import("../src/runner.ts");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const prompts: string[] = [];
RU.setQueryForTests(((args: any) => {
  prompts.push(String(args.prompt));
  return (async function* () {
    yield { type: "system", subtype: "init", session_id: "s1" };
    yield { type: "result", subtype: "success", session_id: "s1", result: "ok", total_cost_usd: 0 };
  })();
}) as any);
const until = async (fn: () => boolean, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 30)); }
};
const settle = () => new Promise((r) => setTimeout(r, 300));
const leadBase = A.createAgent({ name: "lead", title: "Lead", summary: "leads", model: "sonnet", instructions: "# lead\n", interview: {} });
const coderBase = A.createAgent({ name: "coder", title: "Coder", summary: "codes", model: "sonnet", instructions: "# coder\n", interview: {} });
const lead = A.spawnInstance(leadBase.id, { label: "L", createdBy: "owner", asLead: true });
const coder = A.spawnInstance(coderBase.id, { label: "C", createdBy: lead.id, parentInstanceId: lead.id });
setPaused(false);

let n = 0;
/** A task row as a stopped server left it. */
function seed(agentId: string, o: Partial<{ status: string; source: string; from: string; parent: string; title: string; prompt: string; age: number; recovered: string }> = {}) {
  const id = `seed${++n}`;
  run(
    `INSERT INTO tasks (id, agent_id, thread_id, source, title, prompt, from_agent_id, parent_task_id, depth, status, created_at, recovered_from)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    id, agentId, A.dmThreadOf(agentId)!, o.source ?? "user", o.title ?? "t", o.prompt ?? "do it", o.from ?? null, o.parent ?? null,
    o.status ?? "queued", new Date(Date.now() - (o.age ?? 1000)).toISOString(), o.recovered ?? null,
  );
  return id;
}
const row = (id: string) => get<any>(`SELECT * FROM tasks WHERE id = ?`, id);
const followUps = (id: string) => all<any>(`SELECT * FROM tasks WHERE recovered_from = ?`, id);

test("a queued turn runs as it was; a delegated one still reports to its delegator", async () => {
  const q = seed(coder.id, { source: "agent", from: lead.id, title: "delegated", prompt: "queued work" });
  assert.equal(RU.recoverInterruptedTasks(), 1);
  await until(() => row(q).status === "done");
  assert.ok(prompts.some((p) => p.endsWith("queued work")));
  await until(() => all<any>(`SELECT id FROM tasks WHERE agent_id = ? AND source = 'result' AND parent_task_id = ?`, lead.id, q).length === 1);
  const note = all<any>(`SELECT content FROM messages WHERE thread_id = ? AND author = 'system'`, A.dmThreadOf(coder.id)!).map((m) => m.content);
  assert.ok(note.includes("agentbox restarted: 1 turn resumed."), note.join("|"));
});

test("a running turn is closed and gets exactly one follow-up with the same routing", async () => {
  const parent = seed(lead.id, { status: "done" });
  const r = seed(coder.id, { status: "running", source: "agent", from: lead.id, parent, title: "big job" });
  const before = prompts.length;
  assert.equal(RU.recoverInterruptedTasks(), 1);
  assert.equal(row(r).status, "failed");
  assert.equal(row(r).error, "Interrupted by a server restart");
  const f = followUps(r);
  assert.equal(f.length, 1);
  assert.deepEqual([f[0].thread_id, f[0].source, f[0].from_agent_id, f[0].parent_task_id, f[0].title], [row(r).thread_id, "agent", lead.id, parent, "big job"]);
  await until(() => row(f[0].id).status === "done");
  assert.ok(prompts.slice(before).some((p) => p.includes("agentbox restarted while you were working")));
  // the interrupted row itself sent no report; only the follow-up did
  await until(() => all<any>(`SELECT id FROM tasks WHERE source = 'result' AND parent_task_id = ?`, f[0].id).length === 1);
  assert.equal(all<any>(`SELECT id FROM tasks WHERE source = 'result' AND parent_task_id = ?`, r).length, 0);
  // a second restart finds nothing to recover again
  assert.equal(RU.recoverInterruptedTasks(), 0);
  assert.equal(followUps(r).length, 1);
});

test("a follow-up that was itself interrupted is not recovered again", async () => {
  const r = seed(coder.id, { status: "running", recovered: "seed-earlier" });
  assert.equal(RU.recoverInterruptedTasks(), 0);
  assert.equal(row(r).status, "failed");
  assert.equal(all<any>(`SELECT id FROM tasks WHERE recovered_from = ?`, r).length, 0);
});

test("compact turns and turns older than 24 h are dropped", async () => {
  const c = seed(coder.id, { source: "compact", prompt: "/compact" });
  const old = seed(coder.id, { status: "running", age: 25 * 3600_000 });
  const oldQ = seed(coder.id, { age: 25 * 3600_000 });
  const before = prompts.length;
  assert.equal(RU.recoverInterruptedTasks(), 0);
  for (const id of [c, old, oldQ]) { assert.equal(row(id).status, "failed"); assert.equal(followUps(id).length, 0); }
  await settle();
  assert.equal(prompts.length, before);
});

test("pause all holds the recovered turns", async () => {
  const q = seed(coder.id, { prompt: "held work" });
  const r = seed(coder.id, { status: "running" });
  setPaused(true);
  assert.equal(RU.recoverInterruptedTasks(), 2);
  await settle();
  assert.equal(row(q).status, "queued");
  assert.equal(followUps(r)[0].status, "queued");
  setPaused(false);
  await until(() => row(q).status === "done" && followUps(r)[0].status === "done");
});
