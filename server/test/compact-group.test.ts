/**
 * Group and workspace sessions are compacted like routines' once a turn leaves them at the compaction size (settings): one queued
 * compact task on the thread the turn ran on, quiet (no group reply, mention, report, note in the group). In-process,
 * throwaway database, the SDK's query faked (no Claude is run).
 *
 *   node --disable-warning=ExperimentalWarning --import tsx --test test/compact-group.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentbox-compact-")));
const dirs = Object.fromEntries(["data", "agents", "work", "skills", "team", "secrets", "integrations"].map((d) => {
  fs.mkdirSync(path.join(tmp, d), { recursive: true });
  return [d, path.join(tmp, d)];
}));
const configFile = path.join(tmp, "config.yaml");
fs.writeFileSync(configFile, `host: lima\naccess: ssh-tunnel\nuser: ${os.userInfo().username}\npaths: { data: ${dirs.data}, work: ${dirs.work}, agents: ${dirs.agents}, skills: ${dirs.skills}, team: ${dirs.team}, secrets: ${dirs.secrets}, integrations: ${dirs.integrations} }\nmodules: { display: false }\n`);
Object.assign(process.env, {
  AGENTBOX_CONFIG: configFile, AGENTBOX_DATA: dirs.data, AGENTBOX_AGENTS: dirs.agents, AGENTBOX_WORK: dirs.work, AGENTBOX_SKILLS: dirs.skills,
  AGENTBOX_TEAM: dirs.team, AGENTBOX_SECRETS: dirs.secrets, AGENTBOX_INTEGRATIONS: dirs.integrations, AGENTBOX_CLI: "/nonexistent/agentbox",
  AGENTBOX_PROGRESS_TICK_MS: "3600000", AGENTBOX_WS_IDLE_MS: "100000", NO_COLOR: "1",
});

const { all, get, run, now, newId } = await import("../src/db.ts");
const { setPaused } = await import("../src/control.ts");
const A = await import("../src/agents.ts");
const G = await import("../src/groups.ts");
const C = await import("../src/compaction.ts");
const RU = await import("../src/runner.ts");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** Every turn reads `tokens` of context; a /compact turn emits a compact_boundary. Prompts are recorded. */
let tokens = 150_000;
const prompts: string[] = [];
RU.setQueryForTests(((args: any) => {
  const p = String(args.prompt);
  prompts.push(p);
  return (async function* () {
    yield { type: "system", subtype: "init", session_id: "s1" };
    if (p.includes("/compact")) yield { type: "system", subtype: "compact_boundary", compact_metadata: { pre_tokens: tokens, post_tokens: 9000 } };
    else yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "Done, nothing to hand on." }], usage: { input_tokens: tokens, output_tokens: 10 } } };
    yield { type: "result", subtype: "success", session_id: "s1", result: "ok", total_cost_usd: 0 };
  })();
}) as any);
const until = async (fn: () => boolean, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 30)); }
};
const idle = () => !get(`SELECT 1 FROM tasks WHERE status IN ('queued','running')`);
const compacts = (agentId: string) => all<any>(`SELECT * FROM tasks WHERE agent_id = ? AND source = 'compact'`, agentId);

const mk = (name: string) => A.createAgent({ name, title: name, summary: name, model: "sonnet", instructions: `# ${name}\n`, interview: {} });
const lead = mk("lead");
const coder = mk("coder");
const group = G.createGroup({ name: "g", purpose: "p", members: [lead.id, coder.id], lead: lead.id });
setPaused(false);
const groupTurn = (agentId: string) => RU.enqueueTask({ agentId, threadId: group.id, source: "group", title: "turn", prompt: "go", input: null });

test("a group instance's turn ending at 100k+ queues one compact task on the group thread; it stays quiet", async () => {
  tokens = 150_000;
  const inst = G.groupInstance(group, coder.id);
  const msgsBefore = all<any>(`SELECT id FROM messages WHERE thread_id = ?`, group.id).length;
  const turns = (all<any>(`SELECT id FROM tasks WHERE thread_id = ? AND source = 'group'`, group.id)).length;
  groupTurn(inst.id);
  await until(() => compacts(inst.id).length === 1 && idle());
  const [c] = compacts(inst.id);
  assert.equal(c.thread_id, group.id);
  assert.equal(c.status, "done");
  assert.match(c.prompt, /^\/compact .*acceptance criteria/s);
  assert.ok(prompts.some((p) => p.startsWith("/compact")));
  // Only the turn's own reply: the compaction posted nothing (no reply, no "Context compacted" note) and started no turn.
  const posted = all<any>(`SELECT author, content FROM messages WHERE thread_id = ?`, group.id).slice(msgsBefore);
  assert.deepEqual(posted.map((m) => m.author), [inst.id]);
  assert.equal(all<any>(`SELECT id FROM tasks WHERE thread_id = ? AND source = 'group'`, group.id).length, turns + 1);
  assert.equal(all<any>(`SELECT id FROM tasks WHERE source IN ('result','agent')`).length, 0);
  assert.equal(get<any>(`SELECT context_tokens FROM agents WHERE id = ?`, inst.id).context_tokens, 9000);
});

test("below the threshold nothing is queued", async () => {
  tokens = 99_000;
  const inst = G.groupInstance(group, lead.id);
  groupTurn(inst.id);
  await until(() => idle() && !!get(`SELECT 1 FROM tasks WHERE agent_id = ? AND status = 'done'`, inst.id));
  assert.equal(compacts(inst.id).length, 0);
});

test("a workspace helper is compacted on its own thread", async () => {
  tokens = 150_000;
  const root = A.spawnInstance(lead.id, { label: "ws", createdBy: `glead:${group.id}`, asLead: true });
  const helper = A.spawnInstance(coder.id, { label: "ws helper", createdBy: root.id, parentInstanceId: root.id });
  assert.ok(C.compactsBySize(root) && C.compactsBySize(helper));
  const thread = A.dmThreadOf(helper.id)!;
  RU.enqueueTask({ agentId: helper.id, threadId: thread, source: "user", title: "work", prompt: "go", input: null });
  await until(() => compacts(helper.id).length === 1 && idle());
  assert.equal(compacts(helper.id)[0].thread_id, thread);
  assert.equal(compacts(helper.id)[0].status, "done");
  // The compaction isn't a workspace report: nothing was sent to a launcher.
  assert.equal(all<any>(`SELECT id FROM tasks WHERE source = 'result'`).length, 0);
});

test("a task-room lead and helper started by the owner are compacted after the turn; a base role agent is not", async () => {
  tokens = 150_000;
  const own = A.spawnInstance(coder.id, { label: "solo", createdBy: "owner", asLead: true });
  const helper = A.spawnInstance(coder.id, { label: "solo helper", createdBy: own.id, parentInstanceId: own.id });
  assert.ok(C.compactsBySize(own) && C.compactsBySize(helper));
  assert.equal(C.compactsBySize(coder), false);
  for (const a of [own, helper]) RU.enqueueTask({ agentId: a.id, threadId: A.dmThreadOf(a.id)!, source: "user", title: "t", prompt: "go", input: null });
  await until(() => compacts(own.id).length === 1 && compacts(helper.id).length === 1 && idle());
  tokens = 150_000;
  RU.enqueueTask({ agentId: coder.id, threadId: A.dmThreadOf(coder.id)!, source: "user", title: "t", prompt: "go", input: null });
  await until(() => idle()); // (a base role agent's turn may fail in this harness; only its compactions matter)
  assert.equal(compacts(coder.id).length, 0);
});

test("a session already at 100k+ is compacted before the next turn, which runs after it; no duplicates; a compaction never queues another", async () => {
  tokens = 150_000;
  const inst = A.spawnInstance(coder.id, { label: "revived", createdBy: "owner", asLead: true });
  const thread = A.dmThreadOf(inst.id)!;
  run(`INSERT INTO agent_sessions (agent_id, thread_id, session_id, updated_at) VALUES (?, ?, 'old', ?)`, inst.id, thread, now());
  run(`UPDATE agents SET context_tokens = 845000 WHERE id = ?`, inst.id);
  tokens = 40_000; // what a turn reads after the compaction: below the threshold
  prompts.length = 0;
  const real = RU.enqueueTask({ agentId: inst.id, threadId: thread, source: "user", title: "real", prompt: "go", input: null });
  RU.enqueueTask({ agentId: inst.id, threadId: thread, source: "user", title: "real 2", prompt: "go again", input: null });
  await until(() => idle());
  const cs = compacts(inst.id);
  assert.equal(cs.length, 1);
  assert.ok(cs[0].created_at <= real.created_at);
  assert.deepEqual(prompts.map((p) => (p.startsWith("/compact") ? "compact" : p.includes("again") ? "second" : "first")), ["compact", "first", "second"]);
  // The compaction itself (at 845k before) queued nothing further.
  assert.equal(all<any>(`SELECT id FROM tasks WHERE agent_id = ? AND source = 'compact'`, inst.id).length, 1);
});

test("no pre-turn compaction without a session or below the threshold", async () => {
  tokens = 40_000;
  const inst = A.spawnInstance(coder.id, { label: "fresh", createdBy: "owner", asLead: true });
  run(`UPDATE agents SET context_tokens = 845000 WHERE id = ?`, inst.id);
  RU.enqueueTask({ agentId: inst.id, threadId: A.dmThreadOf(inst.id)!, source: "user", title: "t", prompt: "go", input: null });
  await until(() => idle());
  assert.equal(compacts(inst.id).length, 0);
});

test("routine carriers are left to their routine", async () => {
  tokens = 150_000;
  const carrier = A.spawnInstance(coder.id, { label: "routine run", createdBy: "routine:r1", asLead: true });
  const rlead = A.spawnInstance(lead.id, { label: "routine lead", createdBy: `lead:${carrier.id}`, parentInstanceId: carrier.id });
  assert.equal(C.compactsBySize(carrier) || C.compactsBySize(rlead), false);
  for (const a of [carrier, rlead]) RU.enqueueTask({ agentId: a.id, threadId: A.dmThreadOf(a.id)!, source: "user", title: "t", prompt: "go", input: null });
  await until(() => idle() && !!get(`SELECT 1 FROM tasks WHERE agent_id = ? AND status = 'done'`, rlead.id) && !!get(`SELECT 1 FROM tasks WHERE agent_id = ? AND status = 'done'`, carrier.id));
  assert.equal(compacts(carrier.id).length + compacts(rlead.id).length, 0);
});

test("no second compaction while one is queued", async () => {
  tokens = 150_000;
  const inst = A.spawnInstance(coder.id, { label: "busy ws", createdBy: `glead:${group.id}`, asLead: true });
  const thread = A.dmThreadOf(inst.id)!;
  // Two turns queued together: the first ends and queues the compaction behind the second; the second must not queue another.
  for (const t of ["one", "two"]) RU.enqueueTask({ agentId: inst.id, threadId: thread, source: "user", title: t, prompt: "go", input: null });
  await until(() => idle() && all<any>(`SELECT 1 FROM tasks WHERE agent_id = ? AND source = 'user' AND status = 'done'`, inst.id).length === 2);
  assert.equal(compacts(inst.id).length, 1);
});

test("a lead: instance inside a workspace is compacted", async () => {
  tokens = 150_000;
  const root = A.spawnInstance(lead.id, { label: "ws2", createdBy: `glead:${group.id}`, asLead: true });
  const wsLead = A.spawnInstance(lead.id, { label: "joined lead", createdBy: `lead:${root.id}`, parentInstanceId: root.id });
  assert.ok(C.compactsBySize(wsLead));
  const thread = A.dmThreadOf(wsLead.id)!;
  RU.enqueueTask({ agentId: wsLead.id, threadId: thread, source: "user", title: "t", prompt: "go", input: null });
  await until(() => compacts(wsLead.id).length === 1 && idle());
  assert.equal(compacts(wsLead.id)[0].thread_id, thread);
});

test("a compaction that leaves the session still large isn't repeated before a real turn", async () => {
  const inst = A.spawnInstance(coder.id, { label: "stubborn", createdBy: "owner", asLead: true });
  const thread = A.dmThreadOf(inst.id)!;
  tokens = 150_000;
  RU.enqueueTask({ agentId: inst.id, threadId: thread, source: "user", title: "t", prompt: "go", input: null });
  await until(() => compacts(inst.id).length === 1 && idle());
  // Pretend the compaction left 120k: the next turn must not compact first, but its own end (a real turn, still large) may.
  run(`UPDATE agents SET context_tokens = 120000 WHERE id = ?`, inst.id);
  tokens = 50_000;
  prompts.length = 0;
  RU.enqueueTask({ agentId: inst.id, threadId: thread, source: "user", title: "t2", prompt: "again", input: null });
  await until(() => idle());
  assert.equal(compacts(inst.id).length, 1);
  assert.ok(!prompts[0].startsWith("/compact"));
});

test("the owner's compaction size applies at once: 60k compacts at 50k, not at the default", async () => {
  const ST = await import("../src/settings.ts");
  const RT = await import("../src/routines.ts");
  const inst = A.spawnInstance(coder.id, { label: "setting", createdBy: "owner", asLead: true });
  const thread = A.dmThreadOf(inst.id)!;
  tokens = 60_000;
  RU.enqueueTask({ agentId: inst.id, threadId: thread, source: "user", title: "t", prompt: "go", input: null });
  await until(() => idle() && !!get(`SELECT 1 FROM tasks WHERE agent_id = ? AND status = 'done'`, inst.id));
  assert.equal(compacts(inst.id).length, 0); // default 100k
  ST.updateSettings({ compact_at_tokens: 50_000 });
  try {
    RU.enqueueTask({ agentId: inst.id, threadId: thread, source: "user", title: "t2", prompt: "again", input: null });
    await until(() => compacts(inst.id).length >= 1 && idle());
    // Routines read the same setting for their "k tokens" due reason.
    const r = { runs_since_compact: 0, last_compact_at: now(), created_at: now() };
    const carrier = { ...inst, created_by: "routine:r1", context_tokens: 60_000 } as any;
    assert.deepEqual(RT.compactionStatus(r, [carrier]).due, ["60k tokens"]);
    ST.updateSettings({ compact_at_tokens: 100_000 });
    assert.deepEqual(RT.compactionStatus(r, [carrier]).due, []);
  } finally { ST.updateSettings({ compact_at_tokens: 100_000 }); }
});
