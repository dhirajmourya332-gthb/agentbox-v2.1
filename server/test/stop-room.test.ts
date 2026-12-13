/**
 * "Stop this room" (stopRoom.ts): one call ends the whole tree: running and queued turns, deadlines, wake-ups, routines,
 * without the "was stopped" reports waking anyone inside it. In-process against a throwaway database, SDK query faked.
 *
 *   node --disable-warning=ExperimentalWarning --import tsx --test test/stop-room.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentbox-stoproom-")));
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
const DL = await import("../src/deadlines.ts");
const WK = await import("../src/wakeups.ts");
const RT = await import("../src/routines.ts");
const WORK = await import("../src/work.ts");
const GRP = await import("../src/groups.ts");
const { stopRoom } = await import("../src/stopRoom.ts");
const A = await import("../src/agents.ts");
const RU = await import("../src/runner.ts");
after(() => { for (const r of all<any>(`SELECT id FROM routines`)) RT.deleteRoutine(r.id); });
after(() => fs.rmSync(tmp, { recursive: true, force: true }));


/** Turns whose prompt is "work" stay open until stopped; any other turn (a report, a wake-up) answers at once. Every prompt is recorded. */
const prompts: string[] = [];
RU.setQueryForTests(((args: any) => {
  prompts.push(String(args.prompt));
  return (async function* () {
    yield { type: "system", subtype: "init", session_id: "s1" };
    if (String(args.prompt).endsWith("work")) {
      await new Promise((_, rej) => args.options.abortController.signal.addEventListener("abort", () => rej(new Error("aborted"))));
    }
    yield { type: "result", subtype: "success", session_id: "s1", result: "ok", total_cost_usd: 0 };
  })();
}) as any);
const until = async (fn: () => boolean, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 30)); }
};
const lead = A.createAgent({ name: "lead", title: "Lead", summary: "leads", model: "sonnet", instructions: "# lead\n", interview: {} });
const coder = A.createAgent({ name: "coder", title: "Coder", summary: "codes", model: "sonnet", instructions: "# coder\n", interview: {} });
setPaused(false);

const status = (id: string) => get<any>(`SELECT status FROM tasks WHERE id = ?`, id).status;
const open = (agentIds: string[]) => all<any>(`SELECT id FROM tasks WHERE status IN ('queued','running') AND agent_id IN (${agentIds.map(() => "?").join(",")})`, ...agentIds);
const turn = (agentId: string, o: Partial<{ source: any; from: string; title: string; prompt: string }> = {}) =>
  RU.enqueueTask({ agentId, threadId: A.dmThreadOf(agentId)!, source: o.source ?? "user", title: o.title ?? "t", prompt: o.prompt ?? "work", fromAgentId: o.from, depth: o.from ? 1 : 0, input: null });
/** A room: a lead and a helper it started, each with a running turn and a queued one. */
async function room(name: string) {
  const l = A.spawnInstance(lead.id, { label: name, createdBy: "owner", asLead: true });
  const h = A.spawnInstance(coder.id, { label: `${name} helper`, createdBy: l.id, parentInstanceId: l.id });
  const lt = turn(l.id, { title: "lead work" });
  const ht = turn(h.id, { source: "agent", from: l.id, title: "helper work" });
  await until(() => status(lt.id) === "running" && status(ht.id) === "running");
  const lq = turn(l.id, { title: "lead queued" });
  const hq = turn(h.id, { source: "agent", from: l.id, title: "helper queued" });
  return { l, h, lt, ht, lq, hq, ids: [l.id, h.id] };
}
const settle = () => new Promise((r) => setTimeout(r, 400));

test("one stop ends the whole tree and nothing starts afterwards (reports, deadlines, wake-ups, queue)", async () => {
  const r = await room("A");
  DL.armDeadline({ id: r.ht.id, title: "helper work" }, r.l, r.h, 30);
  const wake = WK.scheduleWakeup(r.l, null, { in_minutes: 5, note: "check" });
  const before = prompts.length;
  const s = stopRoom(r.l.id);
  assert.deepEqual([s.stopped, s.queued], [2, 2]);
  await until(() => open(r.ids).length === 0);
  await settle();
  for (const t of [r.lt, r.ht, r.lq, r.hq]) assert.equal(status(t.id), "stopped");
  // the delegated helper's "was stopped" report never woke the lead, and the queued turns never started
  assert.equal(all<any>(`SELECT id FROM tasks WHERE agent_id IN (?, ?) AND source = 'result'`, r.l.id, r.h.id).length, 0);
  // the deadline and wake-up sweeps, long after, start nothing
  assert.equal(DL.sweepDeadlines(Date.now() + 10 * 3600_000), 0);
  assert.equal(get<any>(`SELECT status FROM wakeups WHERE id = ?`, wake.id).status, "cancelled");
  WK.fire(wake.id);
  await settle();
  assert.equal(open(r.ids).length, 0);
  assert.equal(prompts.length, before, "no new turn ran");
  const note = all<any>(`SELECT content FROM messages WHERE thread_id = ? AND author = 'system'`, A.dmThreadOf(r.l.id)!).map((m) => m.content);
  assert.ok(note.includes("Stopped by you: 2 turns stopped, 2 queued cancelled, 0 routines paused."), note.join("|"));
});

test("a delegator outside the tree hears once; nothing inside runs", async () => {
  const outside = A.spawnInstance(lead.id, { label: "Outside", createdBy: "owner", asLead: true });
  const l = A.spawnInstance(coder.id, { label: "Root", createdBy: outside.id, parentInstanceId: null });
  const t = turn(l.id, { source: "agent", from: outside.id, title: "delegated in" });
  await until(() => status(t.id) === "running");
  stopRoom(l.id);
  await until(() => status(t.id) === "stopped");
  await until(() => all<any>(`SELECT id FROM tasks WHERE agent_id = ? AND source = 'result' AND status = 'done'`, outside.id).length === 1);
  await settle();
  assert.equal(all<any>(`SELECT id FROM tasks WHERE agent_id = ? AND source = 'result'`, outside.id).length, 1);
  assert.equal(open([l.id]).length, 0);
});

test("routines created in the tree are paused; others are untouched", async () => {
  const r = await room("B");
  const input = (name: string) => ({ agent_id: coder.id, name, cron: "0 3 * * *", timezone: "UTC", prompt: "ping", enabled: true });
  const mine = RT.createRoutine(input("mine"), r.h.id);
  const lead_ = RT.createRoutine(input("lead's"), r.l.id);
  const owners = RT.createRoutine(input("owner's"), "owner");
  const s = stopRoom(r.l.id);
  assert.equal(s.routines, 2);
  assert.equal(RT.getRoutine(mine.id)!.enabled, false);
  assert.equal(RT.getRoutine(lead_.id)!.enabled, false);
  assert.equal(RT.getRoutine(owners.id)!.enabled, true);
  await until(() => open(r.ids).length === 0);
});

test("finishing a work tree pauses its routines", async () => {
  const l = A.spawnInstance(lead.id, { label: "Done soon", createdBy: "owner", asLead: true });
  const h = A.spawnInstance(coder.id, { label: "h", createdBy: l.id, parentInstanceId: l.id });
  const rt = RT.createRoutine({ agent_id: coder.id, name: "nightly", cron: "0 3 * * *", timezone: "UTC", prompt: "ping", enabled: true }, h.id);
  WORK.finishTree(l.id);
  assert.equal(RT.getRoutine(rt.id)!.enabled, false);
});

test("stopping room A leaves room B running", async () => {
  const a = await room("RoomA");
  const b = await room("RoomB");
  stopRoom(a.l.id);
  await until(() => open(a.ids).length === 0);
  await settle();
  assert.equal(status(b.lt.id), "running");
  assert.equal(status(b.ht.id), "running");
  assert.equal(status(b.lq.id), "queued");
  stopRoom(b.l.id);
  await until(() => open(b.ids).length === 0);
});

test("a group's stop also stops its workspaces (lead, helper, routines) and the routines' own instances", async () => {
  const group = GRP.createGroup({ name: "crew", purpose: "p", members: [lead.id], lead: lead.id });
  const gi = GRP.groupInstance(group, lead.id);
  const gt = RU.enqueueTask({ agentId: gi.id, threadId: group.id, source: "message", title: "group work", prompt: "work", input: null });
  // a workspace the group launched: its lead and helper, each running and queued
  const wl = A.spawnInstance(lead.id, { label: "WS", createdBy: `glead:${group.id}`, asLead: true });
  run(`INSERT INTO group_workspaces (id, group_id, root_id, item_id, title, created_at) VALUES ('gw1', ?, ?, 'i1', 'WS', ?)`, group.id, wl.id, new Date().toISOString());
  const wh = A.spawnInstance(coder.id, { label: "WS helper", createdBy: wl.id, parentInstanceId: wl.id });
  const t1 = turn(wl.id, { title: "ws lead" });
  const t2 = turn(wh.id, { source: "agent", from: wl.id, title: "ws helper" });
  const rt = RT.createRoutine({ agent_id: coder.id, name: "ws nightly", cron: "0 3 * * *", timezone: "UTC", prompt: "ping", enabled: true }, wh.id);
  const ri = A.getAgent(RT.getRoutine(rt.id)!.instance_id!)!;
  const t3 = turn(ri.id, { title: "routine run" });
  await until(() => [gt, t1, t2, t3].every((t) => status(t.id) === "running"));
  const q1 = turn(wl.id, { title: "q1" });
  const q2 = turn(wh.id, { source: "agent", from: wl.id, title: "q2" });
  const rw = WK.scheduleWakeup(ri, null, { in_minutes: 5, note: "routine wake" });
  const all_ = [gi.id, wl.id, wh.id, ri.id];
  const before = prompts.length;
  stopRoom(group.id);
  await until(() => open(all_).length === 0);
  await settle();
  for (const t of [gt, t1, t2, t3, q1, q2]) assert.equal(status(t.id), "stopped");
  assert.equal(RT.getRoutine(rt.id)!.enabled, false);
  assert.equal(get<any>(`SELECT status FROM wakeups WHERE id = ?`, rw.id).status, "cancelled");
  assert.deepEqual(prompts.slice(before), [], "nothing ran after the stop");
  const sys = (th: string) => all<any>(`SELECT content FROM messages WHERE thread_id = ? AND author = 'system'`, th).map((m) => m.content);
  assert.ok(sys(group.id).some((c) => /^Stopped by you: \d+ turns stopped, \d+ queued cancelled, 1 routine paused\./.test(c)));
  assert.ok(sys(A.dmThreadOf(wl.id)!).some((c) => /^Stopped from the group/.test(c)));
});
