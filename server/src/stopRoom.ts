import { all, get, run } from "./db.ts";
import { getAgent, instanceTree, listAgents } from "./agents.ts";
import { postSystemNote, stopTask } from "./runner.ts";
import { cancelWakeupsOf } from "./wakeups.ts";
import { muted } from "./groupWork.ts";
import { pauseRoutinesBy } from "./routines.ts";
import { endSubscriptionsOf } from "./teams.ts";

/**
 * "Stop this room" (the Stop button, Esc): ends everything in one press, so nothing restarts it.
 * Stopping only the running turns lets their "was stopped" reports wake the lead, queued turns start next, and
 * deadlines, wake-ups and routines wake it later. So, for the whole set of instances:
 *  - queued turns are marked stopped, and running ones aborted, with no report to a delegator inside the set
 *    (one to a delegator outside it, e.g. a workspace's launcher, still goes out, once);
 *  - pending deadlines and wake-ups are cancelled;
 *  - routines created by those instances are paused (enabled = 0: the owner can re-enable them);
 *  - one system note says what was stopped.
 * A turn still finishing a tool call can queue one more task; when an aborted turn ends, the queue is swept again.
 */

export type StopSummary = { stopped: number; queued: number; routines: number };

const ids = (n: number) => Array.from({ length: n }, () => "?").join(",");

type Scope = { agents: string[]; groupThread?: string; rooms: { rootId: string; agents: Set<string> }[] };

/** Instances of routines created by anyone in `agents` (a routine's own instance and what it started), added until nothing new turns up. */
function withRoutineInstances(agents: Set<string>) {
  for (let grew = true; grew;) {
    grew = false;
    for (const r of all<{ instance_id: string }>(`SELECT instance_id FROM routines WHERE instance_id IS NOT NULL AND created_by IN (${ids(agents.size)})`, ...agents)) {
      for (const a of instanceTree(r.instance_id)) if (!agents.has(a.id)) { agents.add(a.id); grew = true; }
    }
  }
}

/**
 * What a room's Stop covers: a task room's whole tree, or a group's own members plus every workspace it launched
 * (each workspace's tree); in both cases the instances of routines created inside.
 */
function scope(rootId: string): Scope {
  const g = get<{ id: string }>(`SELECT id FROM threads WHERE id = ? AND kind = 'group'`, rootId);
  const all_ = new Set<string>();
  const rooms: Scope["rooms"] = [];
  let groupThread: string | undefined;
  if (g) {
    groupThread = g.id;
    for (const a of listAgents()) if (a.created_by === `group:${g.id}`) all_.add(a.id);
    for (const w of all<{ root_id: string }>(`SELECT root_id FROM group_workspaces WHERE group_id = ?`, g.id)) {
      const tree = new Set(instanceTree(w.root_id).map((a) => a.id));
      rooms.push({ rootId: w.root_id, agents: tree });
      tree.forEach((id) => all_.add(id));
    }
  } else {
    const root = getAgent(rootId);
    if (!root || !root.base_agent_id) throw new Error("No such room");
    instanceTree(rootId).forEach((a) => all_.add(a.id));
  }
  withRoutineInstances(all_);
  return { agents: [...all_], groupThread, rooms };
}

function openTasks(agents: string[], groupThread?: string) {
  const where = groupThread ? `(agent_id IN (${ids(agents.length)}) OR thread_id = ?)` : `agent_id IN (${ids(agents.length)})`;
  return all<any>(`SELECT * FROM tasks WHERE status IN ('queued', 'running') AND ${where} ORDER BY created_at`, ...agents, ...(groupThread ? [groupThread] : []));
}

export function stopRoom(rootId: string): StopSummary {
  const sc = scope(rootId);
  const inside = new Set(sc.agents);
  for (const room of sc.rooms) muted.add(room.rootId);
  const summary: StopSummary = { stopped: 0, queued: 0, routines: 0 };
  const sweep = () => {
    for (const t of openTasks(sc.agents, sc.groupThread)) {
      if (t.status === "queued" && stopTask(t.id, { quiet: true })) summary.queued++;
    }
  };
  // Queued first, so an aborted turn ending can't start the next one before it's cancelled.
  const tasks = openTasks(sc.agents, sc.groupThread);
  for (const t of tasks.filter((x) => x.status === "queued")) {
    const outside = t.source === "agent" && t.from_agent_id && !inside.has(t.from_agent_id);
    if (stopTask(t.id, { quiet: !outside })) summary.queued++;
  }
  // Deadlines and wake-ups next: nothing may wake an agent once its turn ends.
  if (sc.agents.length) {
    const ph = ids(sc.agents.length);
    run(`UPDATE deadlines SET status = 'done' WHERE status = 'pending' AND (delegator_id IN (${ph}) OR assignee_id IN (${ph}))`, ...sc.agents, ...sc.agents);
    cancelWakeupsOf(sc.agents);
  }
  for (const id of sc.agents) endSubscriptionsOf(id, "stopped"); // Teams subscriptions end with the work
  summary.routines = pauseRoutinesBy(sc.agents);
  for (const t of tasks.filter((x) => x.status === "running")) {
    const outside = t.source === "agent" && t.from_agent_id && !inside.has(t.from_agent_id);
    if (stopTask(t.id, { quiet: !outside, after: sweep }) === "running") summary.stopped++;
  }
  for (const room of sc.rooms) {
    const hit = tasks.some((t) => room.agents.has(t.agent_id));
    const th = get<{ id: string }>(`SELECT id FROM threads WHERE kind = 'dm' AND agent_id = ?`, room.rootId)?.id;
    if (hit && th) postSystemNote(th, "Stopped from the group: everything running or queued here was stopped.");
  }
  const thread = sc.groupThread ?? get<{ id: string }>(`SELECT id FROM threads WHERE kind = 'dm' AND agent_id = ?`, rootId)?.id;
  if (thread) {
    postSystemNote(thread, `Stopped by you: ${summary.stopped} turn${summary.stopped === 1 ? "" : "s"} stopped, ${summary.queued} queued cancelled, ${summary.routines} routine${summary.routines === 1 ? "" : "s"} paused.`);
  }
  return summary;
}
