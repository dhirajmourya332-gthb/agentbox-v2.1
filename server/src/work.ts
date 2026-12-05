import { all, get, now, run } from "./db.ts";
import { withPreview } from "./replies.ts";
import { publish } from "./bus.ts";
import { KEEP_DONE_MS, dmThreadOf, getAgent, instanceTree, listAgents, retireReplica, spawnInstance, type Agent } from "./agents.ts";
import { agentStatus, openTasksOf, sendMessage } from "./runner.ts";
import { bindRepo, deleteRoomWorktrees, getRepo, roleAllowed } from "./repos.ts";
import { setGate } from "./plans.ts";
import { documentsInFolder, documentsForWork } from "./documents.ts";
import { showGroupWorkspaces } from "./settings.ts";
import { normalizeTags, tagsOf } from "./tags.ts";

/**
 * Work: top-level tasks (instances started by the owner) and the task rooms they grow into
 * (every instance started under them). Routine and group instances live with their routine or
 * group, not here. A finished room stays listed for 24 hours, or until un-kept.
 */


const isTopLevel = (a: Agent) =>
  !!a.base_agent_id && !a.parent_instance_id && !a.created_by?.startsWith("routine:") && !a.created_by?.startsWith("group:");

export function instanceSummary(a: Agent) {
  const open = a.retired_at ? [] : openTasksOf(a.id);
  const running = open.find((t) => t.status === "running");
  return {
    id: a.id, name: a.name, label: a.label, role_id: a.base_agent_id, color: a.color, parent_instance_id: a.parent_instance_id,
    created_by: a.created_by, created_at: a.created_at, retired_at: a.retired_at, closed_at: a.closed_at ?? null, kept: !!a.kept, tags: tagsOf(a),
    status: a.retired_at ? "done" : agentStatus(a.id).status, current: running?.title ?? null, queued: open.length - (running ? 1 : 0),
  };
}

function lastActivity(ids: string[]) {
  if (!ids.length) return null;
  return all<{ at: string }>(
    `SELECT MAX(m.created_at) AS at FROM messages m JOIN threads t ON t.id = m.thread_id WHERE t.agent_id IN (${ids.map(() => "?").join(",")})`,
    ...ids,
  )[0]?.at ?? null;
}

function room(root: Agent) {
  const tree = instanceTree(root.id);
  return {
    root: instanceSummary(root),
    members: tree.map(instanceSummary),
    last_activity: lastActivity(tree.map((a) => a.id)) ?? root.created_at,
  };
}

/** Rooms a group launched (groupWork.ts CREATOR; not imported, that file imports this one). */
const isGroupWorkspace = (a: Agent) => !!a.created_by?.startsWith("glead:");

/** Whether a room waits on the owner: an unseen question, a plan to decide, or a pending approval from its instances. */
function waitingOnOwner(root: Agent) {
  const ids = instanceTree(root.id).map((a) => a.id);
  const marks = ids.map(() => "?").join(",");
  return !!(
    get(`SELECT 1 FROM attention WHERE kind = 'question' AND seen_at IS NULL AND (room_id = ? OR agent_id IN (${marks})) LIMIT 1`, root.id, ...ids) ||
    get(`SELECT 1 FROM plans WHERE root_id = ? AND status IN ('pending', 'shared') AND reviewer_id IS NULL LIMIT 1`, root.id) ||
    get(`SELECT 1 FROM approvals WHERE status = 'pending' AND proposed_by IN (${marks}) LIMIT 1`, ...ids)
  );
}

export function workList() {
  const showGroups = showGroupWorkspaces();
  const hidden = { count: 0, waiting_on_owner: 0 };
  const hide = (a: Agent) => {
    if (showGroups || !isGroupWorkspace(a)) return false;
    hidden.count++;
    if (!a.retired_at && waitingOnOwner(a)) hidden.waiting_on_owner++;
    return true;
  };
  const live = listAgents().filter(isTopLevel).filter((a) => !hide(a)).map(room);
  const cutoff = new Date(Date.now() - KEEP_DONE_MS).toISOString();
  const done = all<Agent>(
    `SELECT * FROM agents WHERE base_agent_id IS NOT NULL AND parent_instance_id IS NULL AND retired_at IS NOT NULL
       AND (created_by IS NULL OR (created_by NOT LIKE 'routine:%' AND created_by NOT LIKE 'group:%'))
       AND closed_at IS NULL AND (retired_at >= ? OR kept = 1)
     ORDER BY retired_at DESC LIMIT 50`,
    cutoff,
  ).filter((a) => !hide(a)).map((a) => ({ ...room(a), hides_at: a.kept ? null : new Date(new Date(a.retired_at!).getTime() + KEEP_DONE_MS).toISOString() }));
  live.sort((a, b) => (b.last_activity ?? "").localeCompare(a.last_activity ?? ""));
  return showGroups ? { live, done } : { live, done, hidden_group_workspaces: hidden };
}

export const RECENT_TASKS = 30;
const STEP_FIELD_MAX = 4000;
/** A step with its input and output cut to a readable size (the end of output is what matters). */
export function capStep(s: any) {
  const cut = (v: unknown, tail: boolean) => {
    if (typeof v !== "string" || v.length <= STEP_FIELD_MAX) return v;
    return tail ? `… (${v.length - STEP_FIELD_MAX} chars cut)\n` + v.slice(-STEP_FIELD_MAX) : v.slice(0, STEP_FIELD_MAX) + `\n… (${v.length - STEP_FIELD_MAX} chars cut)`;
  };
  return { ...s, input: cut(s.input, false), output: cut(s.output, true) };
}

/** Everything that happened in a task room: all its instances' conversations, merged by time. */
export function roomView(rootId: string) {
  const root = getAgent(rootId);
  if (!root || !root.base_agent_id) throw new Error("No such task");
  const tree = instanceTree(rootId);
  const ids = tree.map((a) => a.id);
  const marks = ids.map(() => "?").join(",");
  const threads = all<{ id: string; agent_id: string; kind: string }>(
    `SELECT id, agent_id, kind FROM threads WHERE agent_id IN (${marks}) AND kind IN ('dm', 'handoff', 'routine')`, ...ids,
  );
  const tIds = threads.map((t) => t.id);
  const tMarks = tIds.map(() => "?").join(",") || "''";
  const messages = tIds.length ? all<any>(`SELECT * FROM messages WHERE thread_id IN (${tMarks}) ORDER BY created_at, rowid`, ...tIds).map(withPreview) : [];
  const tasks = tIds.length ? all(`SELECT * FROM tasks WHERE thread_id IN (${tMarks}) ORDER BY created_at`, ...tIds) : [];
  // Step logs only for running tasks and the most recent ones, each field capped: a long-lived
  // room has thousands of steps (MBs of tool output) and building that froze the whole server.
  const recent = new Set((tasks as any[]).slice(-RECENT_TASKS).map((t) => t.id));
  for (const t of tasks as any[]) if (t.status === "running" || t.status === "queued") recent.add(t.id);
  const stepIds = [...recent];
  const steps = stepIds.length
    ? all(`SELECT * FROM steps WHERE task_id IN (${stepIds.map(() => "?").join(",")}) ORDER BY seq`, ...stepIds).map(capStep)
    : [];
  return {
    root: instanceSummary(root),
    members: tree.map(instanceSummary),
    workspace: root.workspace ?? null,
    threads,
    messages, tasks, steps,
  };
}

export function roomDocuments(rootId: string) {
  const v = roomView(rootId);
  const docs = documentsForWork((v.tasks as any[]).map((t) => t.id), v.threads.map((t) => t.id));
  // Plus everything in the room's shared folder (state, scripts, notes).
  const seen = new Set(docs.map((d) => d.path));
  const shared = v.workspace ? documentsInFolder(v.workspace).filter((d) => !seen.has(d.path)) : [];
  return [...docs, ...shared].sort((a, b) => b.modified.localeCompare(a.modified));
}

/** Finish a task and everything started under it. Refuses while any of it is still working. */
export function finishTree(rootId: string) {
  const tree = instanceTree(rootId).filter((a) => !a.retired_at);
  const busy = tree.filter((a) => openTasksOf(a.id).length);
  if (busy.length) throw new Error(`Still working: ${busy.map((a) => `${a.name} (${a.label})`).join(", ")}. Stop them first.`);
  for (const a of tree.reverse()) retireReplica(a.id);
  return { finished: tree.length, at: now() };
}

/**
 * "Mark done and close": finish the room (if it isn't yet), take it off the Work list and delete all
 * its worktrees now, unpushed work included. Its history stays viewable by link.
 */
export async function closeTree(rootId: string) {
  const out = finishTree(rootId);
  run(`UPDATE agents SET closed_at = COALESCE(closed_at, ?), kept = 0 WHERE id = ?`, now(), rootId);
  // Tell the portal now (retire events fire before closed_at is set, and a done room has none), and again once the worktrees are gone.
  publish({ type: "agent.updated", agent: getAgent(rootId)! });
  const worktrees = await deleteRoomWorktrees(rootId);
  publish({ type: "agent.updated", agent: getAgent(rootId)! });
  return { ...out, closed: true, worktrees };
}

/**
 * Start a top-level task for the owner (the New task page, or the helper agent asked to by the owner):
 * a new instance of the role, its repos bound, the request as its first message.
 */
export function startOwnerWork(input: {
  role: Agent; text: string; images?: string[]; repos?: string[]; title?: string; requirePlan?: boolean;
  /** The owner's tags for the new work (tags.ts). */
  tags?: unknown;
  /** Runs once the task exists, before its first turn is queued (e.g. linking other work to it). */
  beforeStart?: (inst: Agent) => void;
}) {
  const { role } = input;
  if (role.base_agent_id) throw new Error("Pick an agent, not an instance");
  const text = input.text.trim();
  const images = input.images ?? [];
  if (!text && !images.length) throw new Error("Say what needs doing");
  const firstLine = text.split("\n")[0] || "Task from an image";
  const label = String(input.title ?? "").trim() || (firstLine.length > 70 ? firstLine.slice(0, 67) + "…" : firstLine);
  // Repos for this task (each gets its worktree before the first turn): checked before it starts.
  const tags = normalizeTags(input.tags);
  const repoNames = [...new Set((input.repos ?? []).map((x) => String(x).trim()).filter(Boolean))];
  for (const n of repoNames) {
    const repo = getRepo(n);
    if (!repo || repo.status === "archived") throw new Error(`No repo called "${n}"`);
    if (repo.status !== "ready") throw new Error(`${repo.name} isn't ready (${repo.status})`);
    if (!roleAllowed(repo, role)) throw new Error(`${role.name} isn't allowed to use ${repo.name}`);
  }
  const inst = spawnInstance(role.id, { label, createdBy: "owner" });
  for (const n of repoNames) bindRepo(inst, n);
  if (tags.length) { run(`UPDATE agents SET tags = ? WHERE id = ?`, JSON.stringify(tags), inst.id); inst.tags = JSON.stringify(tags); }
  if (input.requirePlan) setGate(inst.id, true);
  input.beforeStart?.(inst);
  sendMessage(inst.id, dmThreadOf(inst.id)!, text, images);
  return inst;
}
