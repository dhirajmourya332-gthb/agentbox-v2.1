/**
 * Pause one group: its turns (group chat, workspace tree, department requests, routines it made) are held and run on
 * resume; others are untouched; stopRunning aborts a running turn. In-process against a throwaway database with the
 * SDK's query faked (no Claude is run).
 *
 *   node --disable-warning=ExperimentalWarning --import tsx --test test/group-pause.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentbox-gpause-")));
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

const { all, get } = await import("../src/db.ts");
const { setPaused } = await import("../src/control.ts");
const A = await import("../src/agents.ts");
const G = await import("../src/groups.ts");
const GW = await import("../src/groupWork.ts");
const R = await import("../src/routines.ts");
const RU = await import("../src/runner.ts");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
setPaused(false);

/** A fake query that answers at once, or (hang) waits until its turn is aborted. */
let hang = false;
RU.setQueryForTests(((args: any) => (async function* () {
  yield { type: "system", subtype: "init", session_id: "s1" };
  if (hang) {
    await new Promise<void>((resolve) => args.options.abortController.signal.addEventListener("abort", () => resolve()));
    throw new Error("aborted"); // as the SDK does when its turn is aborted
  }
  yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "ok" }] } };
  yield { type: "result", subtype: "success", session_id: "s1", result: "ok", total_cost_usd: 0 };
})()) as any);

const until = async (fn: () => boolean, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 30)); }
};
const status = (id: string) => get<any>(`SELECT status FROM tasks WHERE id = ?`, id).status;
const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms));
const mk = (name: string) => A.getAgent(A.createAgent({ name, title: name, summary: name, model: "sonnet", instructions: `# ${name}\n`, interview: {} }).id)!;
const lead = mk("lead");
const coder = mk("coder");
const other = mk("other");
const group = G.createGroup({ name: "alpha", purpose: "", members: [lead.id, coder.id], lead: lead.id });
const sibling = G.createGroup({ name: "beta", purpose: "", members: [other.id], lead: other.id });
const inGroup = G.groupInstance(group, lead.id);
const ws = A.spawnInstance(coder.id, { label: "Piece", createdBy: `${GW.CREATOR}${group.id}` });
const helper = A.spawnInstance(coder.id, { label: "Helper", createdBy: ws.id, parentInstanceId: ws.id });
const outside = A.spawnInstance(coder.id, { label: "Outside", createdBy: "owner" });
const requester = A.spawnInstance(coder.id, { label: "Requester", createdBy: "owner" });
const betaLead = G.groupInstance(sibling, other.id);
const queue = (agentId: string, threadId?: string) =>
  RU.enqueueTask({ agentId, threadId: threadId ?? A.dmThreadOf(agentId)!, source: "user", title: "t", prompt: "go", input: null });

test("groupIdOf: group chat, workspace tree, helper, group thread; none for outside work", () => {
  assert.equal(G.groupIdOf(inGroup.id), group.id);
  assert.equal(G.groupIdOf(ws.id), group.id);
  assert.equal(G.groupIdOf(helper.id), group.id);
  assert.equal(G.groupIdOf(outside.id), null);
  assert.equal(G.groupIdOf(requester.id, group.id), group.id);
  assert.equal(G.groupIdOf(betaLead.id), sibling.id);
});

test("a paused group holds group, workspace-tree and department turns, and runs them on resume; others run", async () => {
  G.pauseGroup(group.id);
  assert.ok(G.getGroup(group.id)!.pausedAt);
  assert.equal(G.getGroup(sibling.id)!.pausedAt, null);
  const held = [
    queue(inGroup.id, group.id), queue(ws.id), queue(helper.id),
    queue(requester.id, group.id), // a department request into the group: the turn sits on the group's thread
  ];
  const free = queue(outside.id);
  const freeBeta = queue(betaLead.id, sibling.id);
  await until(() => status(free.id) === "done" && status(freeBeta.id) === "done");
  await settle();
  for (const t of held) assert.equal(status(t.id), "queued");
  G.resumeGroup(group.id);
  await until(() => held.every((t) => status(t.id) === "done"));
  assert.equal(G.getGroup(group.id)!.pausedAt, null);
  const notes = all<any>(`SELECT content FROM messages WHERE thread_id = ? AND author = 'system'`, group.id).map((m) => m.content);
  assert.ok(notes.some((n) => /^Paused by you/.test(n)) && notes.some((n) => /^Resumed/.test(n)));
});

test("a pause after the turn is queued still holds it", async () => {
  setPaused(true);
  const t = queue(ws.id);
  G.pauseGroup(group.id);
  setPaused(false);
  await settle();
  assert.equal(status(t.id), "queued");
  G.resumeGroup(group.id);
  await until(() => status(t.id) === "done");
});

test("pause with stopRunning aborts a running turn in the group, not outside it", async () => {
  hang = true;
  const inside = queue(helper.id);
  const out = queue(outside.id);
  await until(() => status(inside.id) === "running" && status(out.id) === "running");
  assert.deepEqual(G.turnCounts(group.id), { runningTurns: 1, openTurns: 1 }, "counts the group's tree, not outside work");
  G.pauseGroup(group.id);
  await until(() => status(inside.id) === "stopped");
  assert.equal(status(out.id), "running");
  hang = false;
  RU.stopTask(out.id);
  await until(() => status(out.id) === "stopped");
  G.resumeGroup(group.id);
});

test("keep running: the running turn is left alone, new ones are held", async () => {
  hang = true;
  const first = queue(helper.id);
  await until(() => status(first.id) === "running");
  G.pauseGroup(group.id, false);
  const next = queue(helper.id);
  await settle();
  assert.equal(status(first.id), "running");
  assert.deepEqual(G.turnCounts(group.id), { runningTurns: 1, openTurns: 2 }, "open = running + queued, from a workspace helper alone");
  hang = false;
  RU.stopTask(first.id);
  await until(() => status(first.id) === "stopped");
  await settle();
  assert.equal(status(next.id), "queued");
  G.resumeGroup(group.id);
  await until(() => status(next.id) === "done");
});

test("a routine made by a group instance is skipped while paused and runs after resume; an outside agent's routine on a member role is held too (the role is a member)", () => {
  const input = { agent_id: coder.id, name: "daily", cron: "0 9 * * *", timezone: "UTC", prompt: "x", enabled: false };
  const mine = R.createRoutine(input, inGroup.id);
  const theirs = R.createRoutine({ ...input, name: "other" }, outside.id);
  const runsOf = (id: string) => all<any>(`SELECT outcome, reason FROM routine_runs WHERE routine_id = ?`, id);
  G.pauseGroup(group.id);
  R.runRoutine(mine.id, "manual");
  assert.deepEqual(runsOf(mine.id).map((r) => [r.outcome, r.reason]), [["skipped", "Group paused (#alpha)"]]);
  R.runRoutine(theirs.id, "manual");
  assert.deepEqual(runsOf(theirs.id).map((r) => r.reason), ["Group paused (#alpha)"], "coder is a member of alpha, so its routine is held whoever made it");
  G.resumeGroup(group.id);
  R.runRoutine(mine.id, "manual");
  R.runRoutine(theirs.id, "manual");
  for (const id of [mine.id, theirs.id]) assert.ok(runsOf(id).slice(1).every((r) => !/^Group paused/.test(r.reason ?? "")) && runsOf(id).length === 2, "runs (or is busy) once resumed, never skipped for the group");
});

test("paused_at is stored on the thread and survives reading the group again", () => {
  G.pauseGroup(group.id);
  const at = G.getGroup(group.id)!.pausedAt;
  assert.ok(at);
  assert.equal(get<any>(`SELECT paused_at FROM threads WHERE id = ?`, group.id).paused_at, at);
  assert.equal(G.listGroups().find((g) => g.id === group.id)!.pausedAt, at);
  G.pauseGroup(group.id); // pausing again keeps the first time
  assert.equal(G.getGroup(group.id)!.pausedAt, at);
  G.resumeGroup(group.id);
  assert.equal(G.getGroup(group.id)!.pausedAt, null);
});

test("an owner-made routine on a member role is held by the group pause, skipped with the group's name, and runs after resume", () => {
  const mine = R.createRoutine({ agent_id: coder.id, name: "owner-made", cron: "0 9 * * *", timezone: "UTC", prompt: "x", enabled: false }, "owner");
  const runsOf = () => all<any>(`SELECT outcome, reason FROM routine_runs WHERE routine_id = ? ORDER BY at`, mine.id).map((r) => [r.outcome, r.reason]);
  G.pauseGroup(group.id);
  assert.deepEqual(R.listRoutines().find((r: any) => r.id === mine.id)!.paused_by, { id: group.id, name: "alpha" });
  R.runRoutine(mine.id, "manual");
  assert.deepEqual(runsOf(), [["skipped", "Group paused (#alpha)"]]);
  assert.equal(R.listRoutines().find((r: any) => r.id === mine.id)!.enabled, false, "the routine's own switch is untouched");
  G.resumeGroup(group.id);
  assert.equal(R.listRoutines().find((r: any) => r.id === mine.id)!.paused_by, null);
  R.runRoutine(mine.id, "manual");
  assert.equal(runsOf().length, 2);
  assert.notEqual(runsOf()[1][1], "Group paused (#alpha)");
});

test("a wake-up of a group agent, and of an owner-made routine's instance for a member role, is held and runs on resume", async () => {
  const W = await import("../src/wakeups.ts");
  const routine = R.createRoutine({ agent_id: coder.id, name: "wk", cron: "0 9 * * *", timezone: "UTC", prompt: "x", enabled: false }, "owner");
  R.runRoutine(routine.id, "manual");
  await until(() => !!get<any>(`SELECT instance_id FROM routines WHERE id = ?`, routine.id).instance_id);
  const inst = A.getAgent(get<any>(`SELECT instance_id FROM routines WHERE id = ?`, routine.id).instance_id)!;
  await settle();
  G.pauseGroup(group.id);
  const mk = (a: any) => W.scheduleWakeup(a, null, { in_minutes: 1, note: "check" });
  const w1 = mk(ws);
  const w2 = mk(inst);
  assert.deepEqual(W.listWakeups().find((w) => w.id === w2.id)!.paused_by, { id: group.id, name: "alpha" });
  W.fire(w1.id);
  W.fire(w2.id);
  const wakeTasks = () => all<any>(`SELECT status FROM tasks WHERE title LIKE 'Wake-up:%' AND agent_id IN (?, ?)`, ws.id, inst.id);
  await settle();
  assert.equal(wakeTasks().length, 2);
  assert.ok(wakeTasks().every((t) => t.status === "queued"), "held while paused");
  G.resumeGroup(group.id);
  await until(() => wakeTasks().every((t) => t.status === "done"));
});
