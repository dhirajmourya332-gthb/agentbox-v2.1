/**
 * Sense of time, phase 3: interrupt + resume of a hung call (interrupt.ts, runner.interruptTask) and
 * delegate_task deadlines with overdue notices (deadlines.ts). In-process against a throwaway database,
 * with the SDK's query faked (no Claude is run).
 *
 *   node --disable-warning=ExperimentalWarning --import tsx --test test/timing-phase3.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentbox-phase3-")));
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

const { all, get, run, newId, now } = await import("../src/db.ts");
const { setPaused, useDisplay, releaseDisplay } = await import("../src/control.ts");
const A = await import("../src/agents.ts");
const RU = await import("../src/runner.ts");
const D = await import("../src/durations.ts");
const I = await import("../src/interrupt.ts");
const DL = await import("../src/deadlines.ts");
const B = await import("../src/bus.ts");
const TM = await import("../src/team.ts");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
run(`PRAGMA foreign_keys = OFF`);
setPaused(false);

const until = async (fn: () => boolean, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 25)); }
};
const idle = (agentId: string) => until(() => !all<any>(`SELECT 1 FROM tasks WHERE agent_id = ? AND status IN ('queued','running')`, agentId).length);
const MIN = 60_000;
const coder = A.createAgent({ name: "coder", title: "Coder", summary: "codes", model: "sonnet", instructions: "# coder\n", interview: {} });
const leadRole = A.createAgent({ name: "lead", title: "Lead", summary: "leads", model: "sonnet", instructions: "# lead\n", interview: {} });
const lead = A.spawnInstance(leadRole.id, { label: "Lead of the work", createdBy: "owner", asLead: true }); // a delegator is an instance (roles have no conversation)

/** A fake query: the first `hangs` turns start a Bash call and never finish it (until aborted); every turn records its prompt and resume id. */
function hangingQuery(hangs: number) {
  const turns: { prompt: string; resume?: string }[] = [];
  let n = 0;
  RU.setQueryForTests(((args: any) => {
    turns.push({ prompt: String(args.prompt), resume: args.options?.resume });
    const hang = n++ < hangs;
    return (async function* () {
      yield { type: "system", subtype: "init", session_id: "s1" };
      if (hang) {
        yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: newId(), name: "Bash", input: { command: "npm test" } }] } };
        await new Promise((_, rej) => args.options.abortController.signal.addEventListener("abort", () => rej(new Error("aborted"))));
      }
      yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "recovered" }] } };
      yield { type: "result", subtype: "success", session_id: "s1", result: "recovered", total_cost_usd: 0 };
    })();
  }) as any);
  return turns;
}
const runningStep = (taskId: string) => get<any>(`SELECT * FROM steps WHERE task_id = ? AND status = 'running'`, taskId);
const backdate = (taskId: string, ms: number) => run(`UPDATE steps SET started_at = ? WHERE task_id = ? AND status = 'running'`, new Date(Date.now() - ms).toISOString(), taskId);
const events = (type: string) => all<any>(`SELECT * FROM events WHERE type = ? ORDER BY id`, type).map((e) => ({ ...e, p: JSON.parse(e.payload) }));
const stuckNotices = (leadId: string) => all<any>(`SELECT * FROM tasks WHERE agent_id = ? AND title LIKE '%may be stuck%'`, leadId);

test("interrupt: only past max(p90 × 3, 20 min); resumes in the same thread and session with the message; logged", async () => {
  D._reset();
  const turns = hangingQuery(1);
  const t = A.spawnInstance(coder.id, { label: "Hang", createdBy: "owner", asLead: true });
  const thread = A.dmThreadOf(t.id)!;
  const task = RU.sendMessage(t.id, thread, "run the tests");
  await until(() => !!runningStep(task.id));
  backdate(task.id, 19 * MIN);
  assert.deepEqual(I.checkInterrupts(), [], "19 min: not yet");
  backdate(task.id, 21 * MIN);
  assert.deepEqual(I.checkInterrupts(), [task.id]);
  await idle(t.id);
  assert.equal(get<any>(`SELECT status FROM tasks WHERE id = ?`, task.id).status, "stopped");
  const follow = get<any>(`SELECT * FROM tasks WHERE agent_id = ? AND title LIKE 'Interrupted:%'`, t.id);
  assert.equal(follow.thread_id, thread, "same thread");
  assert.equal(follow.status, "done");
  assert.match(turns[1].prompt, /Your Bash command `npm test` ran 2[01]m \d\ds and was stopped by agentbox\. Find out why, try another way, or escalate \(blocker protocol\)\./);
  assert.equal(turns[1].resume, "s1", "the same session: context kept");
  const ev = events("timing.interrupt");
  assert.equal(ev.length, 1);
  assert.deepEqual([ev[0].task_id, ev[0].agent_id, ev[0].p.followup_task_id, ev[0].p.chain, ev[0].p.nth], [task.id, t.id, follow.id, task.id, 1]);
  assert.equal(stuckNotices(lead.id).length, 0);
});

test("learned p90 raises the threshold; the usual time is in the message", () => {
  D._reset();
  assert.equal(I.interruptAfterMs("shell", "Shell", "npm test"), 20 * MIN);
  const step = (id: string) => ({ id, kind: "shell", name: "Shell", summary: "npm test", status: "done", started_at: new Date(0).toISOString(), finished_at: new Date(12 * MIN).toISOString() });
  for (let i = 0; i < 10; i++) D.onStep(step(`x${i}`));
  assert.equal(I.interruptAfterMs("shell", "Shell", "npm test"), 36 * MIN, "12 min × 3");
  assert.equal(I.interruptAfterMs("shell", "Shell", "git push"), 20 * MIN, "no history for this category");
});

test("interrupt: at most once per hour; the second time (after an hour) also tells the lead, and the delegator still gets the report", async () => {
  D._reset();
  const turns = hangingQuery(2);
  const helper = A.spawnInstance(coder.id, { label: "Delegated hang", createdBy: lead.id, parentInstanceId: null });
  const thread = A.dmThreadOf(helper.id)!;
  const task = RU.enqueueTask({ agentId: helper.id, threadId: thread, source: "agent", title: "Delegated job", prompt: "do it", fromAgentId: lead.id, depth: 1, input: null });
  await until(() => !!runningStep(task.id));
  backdate(task.id, 25 * MIN);
  assert.deepEqual(I.checkInterrupts(), [task.id]);
  const follow = () => get<any>(`SELECT * FROM tasks WHERE agent_id = ? AND id <> ? ORDER BY created_at DESC, rowid DESC LIMIT 1`, helper.id, task.id);
  await until(() => !!follow() && !!runningStep(follow().id)); // the follow-up hangs too
  assert.equal(follow().source, "agent", "still a delegated task");
  assert.equal(follow().from_agent_id, lead.id);
  assert.equal(all<any>(`SELECT 1 FROM tasks WHERE agent_id = ? AND title LIKE 'Report:%'`, lead.id).length, 0, "no 'was stopped' report for the interrupt itself");
  backdate(follow().id, 25 * MIN);
  assert.deepEqual(I.checkInterrupts(), [], "within the hour: no second interrupt");
  assert.equal(stuckNotices(lead.id).length, 0);
  const firstFollow = follow().id;
  assert.deepEqual(I.checkInterrupts(Date.now() + 61 * MIN), [firstFollow], "an hour later");
  await idle(helper.id);
  assert.equal(events("timing.interrupt").filter((e) => e.p.chain === task.id).length, 2);
  assert.equal(events("timing.interrupt").at(-1)!.p.nth, 2);
  await until(() => stuckNotices(lead.id).length > 0);
  assert.equal(stuckNotices(lead.id).length, 1, "the second time tells the lead");
  await until(() => all<any>(`SELECT 1 FROM tasks WHERE agent_id = ? AND title LIKE 'Report:%'`, lead.id).length > 0);
  const reports = all<any>(`SELECT prompt FROM tasks WHERE agent_id = ? AND title LIKE 'Report:%'`, lead.id);
  assert.equal(reports.length, 1, "the final follow-up's report reaches the delegator");
  assert.ok(turns.some((x) => /stopped by agentbox/.test(x.prompt)));
  assert.equal(follow().title, "Delegated job", "a delegated task keeps its title");
  A.retireReplica(helper.id);
});

test("interrupt: skips the screen holder, browser/group/setup turns, and honours the flags", async () => {
  D._reset();
  hangingQuery(1);
  const t = A.spawnInstance(coder.id, { label: "Screen", createdBy: "owner", asLead: true });
  const task = RU.sendMessage(t.id, A.dmThreadOf(t.id)!, "go");
  await until(() => !!runningStep(task.id));
  backdate(task.id, 30 * MIN);
  useDisplay(t.id, "driving the browser", task.id);
  assert.deepEqual(I.checkInterrupts(), [], "holding the owner's screen");
  releaseDisplay(t.id);
  process.env.AGENTBOX_TIMING_INTERRUPT = "off";
  assert.deepEqual(I.checkInterrupts(), [], "sub-flag off");
  delete process.env.AGENTBOX_TIMING_INTERRUPT;
  process.env.AGENTBOX_TIMING = "off";
  assert.deepEqual(I.checkInterrupts(), [], "timing off");
  delete process.env.AGENTBOX_TIMING;
  run(`UPDATE tasks SET source = 'group' WHERE id = ?`, task.id);
  assert.deepEqual(I.checkInterrupts(), [], "group turns are left alone");
  run(`UPDATE tasks SET source = 'message' WHERE id = ?`, task.id);
  run(`UPDATE steps SET kind = 'browser' WHERE task_id = ?`, task.id);
  assert.deepEqual(I.checkInterrupts(), [], "browser steps");
  run(`UPDATE steps SET kind = 'shell' WHERE task_id = ?`, task.id);
  assert.deepEqual(I.checkInterrupts(), [task.id], "and it does interrupt once nothing excludes it");
  await idle(t.id);
  A.retireReplica(t.id);
});

// ---- deadlines ----

const seedDelegated = (role: any, minutes: number[]) => {
  const inst = A.spawnInstance(role.id, { label: "hist", createdBy: "owner" });
  for (const m of minutes) {
    const start = Date.now() - 5 * 86_400_000;
    run(`INSERT INTO tasks (id, agent_id, thread_id, source, title, prompt, status, created_at, started_at, finished_at) VALUES (?, ?, ?, 'agent', 'h', 'p', 'done', ?, ?, ?)`,
      newId(), inst.id, A.dmThreadOf(inst.id), new Date(start).toISOString(), new Date(start).toISOString(), new Date(start + m * MIN).toISOString());
  }
};

test("expect_within default: 2 h with no history; p90 with floor 30 min and cap 8 h", () => {
  const r1 = A.createAgent({ name: "rolea", title: "A", summary: "a", model: "sonnet", instructions: "# a\n", interview: {} });
  const r2 = A.createAgent({ name: "roleb", title: "B", summary: "b", model: "sonnet", instructions: "# b\n", interview: {} });
  const r3 = A.createAgent({ name: "rolec", title: "C", summary: "c", model: "sonnet", instructions: "# c\n", interview: {} });
  const r4 = A.createAgent({ name: "roled", title: "D", summary: "d", model: "sonnet", instructions: "# d\n", interview: {} });
  assert.equal(DL.defaultExpectMinutes(r1), 120, "no history");
  seedDelegated(r1, [10, 20, 30]);
  assert.equal(DL.defaultExpectMinutes(r1), 120, "too few samples");
  seedDelegated(r1, [10, 20, 40, 50, 100, 10, 20, 30, 40, 100]); // 13 samples
  const p90 = DL.defaultExpectMinutes(r1);
  assert.ok(p90 > 60 && p90 <= 100, `p90 ${p90}`);
  seedDelegated(r2, [1, 2, 3, 2, 1, 2]);
  assert.equal(DL.defaultExpectMinutes(r2), 30, "floor");
  seedDelegated(r3, [900, 1000, 1200, 1100, 1300, 1000]);
  assert.equal(DL.defaultExpectMinutes(r3), 480, "cap");
  // an instance of the role counts as the role
  assert.equal(DL.defaultExpectMinutes(A.spawnInstance(r2.id, { label: "x", createdBy: "owner" })), 30);
  assert.equal(DL.defaultExpectMinutes(r4), 120);
});

const delegated = (title: string) => {
  const helper = A.spawnInstance(coder.id, { label: title, createdBy: lead.id });
  const t = RU.enqueueTask({ agentId: helper.id, threadId: A.dmThreadOf(helper.id)!, source: "agent", title, prompt: "p", fromAgentId: lead.id, depth: 1, input: null });
  return { helper, t };
};
const overdueNotices = () => all<any>(`SELECT * FROM tasks WHERE agent_id = ? AND title LIKE 'Overdue:%' ORDER BY created_at`, lead.id);
const holdQueue = () => RU.setQueryForTests(((args: any) => (async function* () {
  await new Promise((_, rej) => args.options.abortController.signal.addEventListener("abort", () => rej(new Error("aborted")))); // stays open until stopped
})()) as any);

test("overdue: nothing before the deadline; one notice when it passes with what the helper is doing; re-armed once; then silence", async () => {
  holdQueue();
  const { helper, t } = delegated("Slow job");
  await until(() => get<any>(`SELECT status FROM tasks WHERE id = ?`, t.id).status === "running");
  run(`INSERT INTO steps (id, task_id, seq, kind, name, summary, input, output, status, started_at) VALUES ('ov1', ?, 1, 'shell', 'Shell', 'npm test', '{"command":"npm test"}', NULL, 'running', ?)`, t.id, new Date(Date.now() - 7 * MIN).toISOString());
  const d = DL.armDeadline({ id: t.id, title: "Slow job" }, lead, helper, 45)!;
  assert.equal(d.expected_min, 45);
  const start = Date.now();
  assert.equal(DL.sweepDeadlines(start + 44 * MIN), 0, "not due yet");
  assert.equal(DL.sweepDeadlines(start + 46 * MIN), 1);
  assert.equal(DL.sweepDeadlines(start + 46 * MIN), 0, "no double-sending");
  const first = overdueNotices();
  assert.equal(first.length, 1);
  assert.match(first[0].prompt, /"Slow job" by coder#\d+ is overdue \(expected within 45 min; delegated .* no report yet\)/);
  assert.match(first[0].prompt, /Running now: Running tests \(53m 00s on this step\), in "Slow job"/);
  assert.match(first[0].prompt, /Nothing queued\./);
  assert.equal(DL.sweepDeadlines(start + 60 * MIN), 0, "re-armed one more interval, not due");
  assert.equal(DL.sweepDeadlines(start + 92 * MIN), 1, "the one re-arm");
  assert.match(overdueNotices()[1].prompt, /last overdue notice/);
  assert.equal(DL.sweepDeadlines(start + 400 * MIN), 0, "then it's left alone");
  assert.equal(overdueNotices().length, 2);
  assert.equal(events("timing.overdue").length, 2);
  assert.equal(get<any>(`SELECT status FROM deadlines WHERE task_id = ?`, t.id).status, "spent");
  RU.stopTask(t.id);
  await idle(helper.id);
  A.retireReplica(helper.id);
});

test("overdue: cancelled when the report arrives (by event, and by the sweep); restart-safe", async () => {
  DL.startDeadlines();
  holdQueue();
  const a = delegated("Reports in time");
  await until(() => get<any>(`SELECT status FROM tasks WHERE id = ?`, a.t.id).status === "running");
  DL.armDeadline({ id: a.t.id, title: "Reports in time" }, lead, a.helper, 10);
  RU.stopTask(a.t.id); // the report: the task ends
  await idle(a.helper.id);
  assert.equal(get<any>(`SELECT status FROM deadlines WHERE task_id = ?`, a.t.id).status, "done", "closed by the task's end");
  const before = overdueNotices().length;
  assert.equal(DL.sweepDeadlines(Date.now() + 60 * MIN), 0);
  assert.equal(overdueNotices().length, before);
  // a deadline whose end event was missed (restart): the sweep notices the task is over
  const b = delegated("Missed event");
  await until(() => get<any>(`SELECT status FROM tasks WHERE id = ?`, b.t.id).status === "running");
  DL.armDeadline({ id: b.t.id, title: "Missed event" }, lead, b.helper, 10);
  run(`UPDATE tasks SET status = 'done', finished_at = ? WHERE id = ?`, now(), b.t.id);
  assert.equal(DL.sweepDeadlines(Date.now() + 60 * MIN), 0);
  assert.equal(get<any>(`SELECT status FROM deadlines WHERE task_id = ?`, b.t.id).status, "done");
  // restart-safe: a pending deadline is just a row; a "fresh process" sweep fires it exactly once
  const c = delegated("Across a restart");
  await until(() => get<any>(`SELECT status FROM tasks WHERE id = ?`, c.t.id).status === "running");
  DL.armDeadline({ id: c.t.id, title: "Across a restart" }, lead, c.helper, 10);
  const n = overdueNotices().length;
  assert.equal(DL.sweepDeadlines(Date.now() + 11 * MIN), 1);
  assert.equal(DL.sweepDeadlines(Date.now() + 11 * MIN), 0);
  assert.equal(overdueNotices().length, n + 1);
  RU.stopTask(b.t.id); RU.stopTask(c.t.id);
  await idle(c.helper.id);
  for (const h of [a.helper, b.helper, c.helper]) A.retireReplica(h.id);
});

test("no duplicate with workspace check-ins; flags; the delegate_task tool arms a deadline", async () => {
  holdQueue();
  const ws = delegated("Workspace lead work");
  run(`INSERT INTO group_workspaces (id, group_id, root_id, item_id, title, created_at) VALUES ('w1', 'g1', ?, 'i1', 'WS', ?)`, ws.helper.id, now());
  assert.equal(DL.armDeadline({ id: ws.t.id, title: "x" }, lead, ws.helper, 10), null, "a workspace has its own check-in");
  process.env.AGENTBOX_TIMING_OVERDUE = "off";
  assert.equal(DL.armDeadline({ id: ws.t.id, title: "x" }, lead, coder, 10), null, "flag off");
  assert.equal(DL.sweepDeadlines(Date.now() + 999 * MIN), 0);
  delete process.env.AGENTBOX_TIMING_OVERDUE;
  assert.equal(DL.armDeadline({ id: ws.t.id, title: "x" }, lead, coder, 0), null, "invalid value");
  // through the tool: explicit expect_within, then the role's default
  const fake = newId();
  run(`INSERT INTO tasks (id, agent_id, thread_id, source, title, prompt, status, created_at) VALUES (?, ?, ?, 'user', 't', 'p', 'running', ?)`, fake, lead.id, A.dmThreadOf(lead.id), now());
  const tools: any[] = TM.teamTools(lead, fake);
  const call = (args: any) => tools.find((x) => x.name === "delegate_task").handler(args, {});
  const r1 = await call({ to: "coder", title: "Tool job one", instructions: "x", expect_within: 50 });
  assert.match(r1.content[0].text, /woken if there's no report within 50 min/);
  const r2 = await call({ to: "coder", title: "Tool job two", instructions: "x" });
  assert.match(r2.content[0].text, /woken if there's no report within (2\.0 h|2 h|\d+ min|\d+(\.\d)? h)/);
  assert.equal(all<any>(`SELECT 1 FROM deadlines WHERE title LIKE 'Tool job%'`).length, 2);
  for (const t of all<any>(`SELECT id, agent_id FROM tasks WHERE title LIKE 'Tool job%'`)) RU.stopTask(t.id);
  A.retireReplica(ws.helper.id);
});
