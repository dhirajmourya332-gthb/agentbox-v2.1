import { all, now, run } from "./db.ts";
import { withPreview } from "./replies.ts";
import { publish } from "./bus.ts";
import { KEEP_DONE_MS, dmThreadOf, getAgent, instanceTree, listAgents, retireReplica, spawnInstance, type Agent } from "./agents.ts";
import { agentStatus, openTasksOf, sendMessage } from "./runner.ts";
import { bindRepo, deleteRoomWorktrees, getRepo, roleAllowed } from "./repos.ts";
import { pauseRoutinesBy } from "./routines.ts";
import { setGate } from "./plans.ts";
import { documentsInFolder, documentsForWork } from "./documents.ts";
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

export function workList() {
  const live = listAgents().filter(isTopLevel).map(room);
  const cutoff = new Date(Date.now() - KEEP_DONE_MS).toISOString();
  const done = all<Agent>(
    `SELECT * FROM agents WHERE base_agent_id IS NOT NULL AND parent_instance_id IS NULL AND retired_at IS NOT NULL
       AND (created_by IS NULL OR (created_by NOT LIKE 'routine:%' AND created_by NOT LIKE 'group:%'))
       AND closed_at IS NULL AND (retired_at >= ? OR kept = 1)
     ORDER BY retired_at DESC LIMIT 50`,
    cutoff,
  ).map((a) => ({ ...room(a), hides_at: a.kept ? null : new Date(new Date(a.retired_at!).getTime() + KEEP_DONE_MS).toISOString() }));
  live.sort((a, b) => (b.last_activity ?? "").localeCompare(a.last_activity ?? ""));
  return { live, done };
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

/** Room lists show a task's prompt and result cut to this; GET /api/tasks/:id has the full text. */
export const TASK_PREVIEW = 300;
/** A task for a list: long prompt and result cut to a preview, with their full lengths. */
export function slimTask(t: any) {
  const cut = (v: unknown) => (typeof v === "string" && v.length > TASK_PREVIEW ? v.slice(0, TASK_PREVIEW) : v);
  return { ...t, prompt: cut(t.prompt), result: cut(t.result), prompt_len: String(t.prompt ?? "").length, result_len: String(t.result ?? "").length };
}

/** The threads of a task room's instances (their conversations). */
function roomThreads(ids: string[]) {
  return all<{ id: string; agent_id: string; kind: string }>(
    `SELECT id, agent_id, kind FROM threads WHERE agent_id IN (${ids.map(() => "?").join(",")}) AND kind IN ('dm', 'handoff', 'routine')`, ...ids,
  );
}

/** How many of the newest messages a room opens with (and how many each "older" page holds). */
export const ROOM_PAGE = 200;
const PAGE_MAX = 500;
/** Where a page of older messages starts from: the oldest message already shown, as `<created_at>|<id>`. */
export type MessageCursor = string;
const cursorOf = (m: { created_at: string; id: string }): MessageCursor => `${m.created_at}|${m.id}`;
function parseCursor(c: string) {
  const i = c.lastIndexOf("|");
  if (i < 1 || i === c.length - 1) throw new Error("Bad cursor");
  return { at: c.slice(0, i), id: c.slice(i + 1) };
}

/**
 * Messages of some threads, merged by time, newest page first: the `limit` messages just before `before`
 * (everything, newest, when there's no cursor), oldest first. `until` (a message id) extends the page back to
 * and including that message, so a jump to an old message loads one gap-free stretch. `has_more` says
 * whether older ones exist; `cursor` is where the next page starts (the oldest message returned).
 * Order is (created_at, id) in both directions, so pages neither overlap nor skip.
 */
export function messagePage(threadIds: string[], opts: { before?: MessageCursor; limit?: number; until?: string } = {}) {
  const none = { messages: [] as any[], has_more: false, cursor: null as MessageCursor | null };
  if (!threadIds.length) return none;
  const marks = threadIds.map(() => "?").join(",");
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? ROOM_PAGE), 1), PAGE_MAX);
  let args: unknown[] = [...threadIds];
  let where = `thread_id IN (${marks})`;
  if (opts.before) {
    const c = parseCursor(opts.before);
    where += ` AND (created_at < ? OR (created_at = ? AND id < ?))`;
    args.push(c.at, c.at, c.id);
  }
  let take = limit;
  if (opts.until) {
    const target = all<{ created_at: string; id: string }>(`SELECT created_at, id FROM messages WHERE id = ? AND thread_id IN (${marks})`, opts.until, ...threadIds)[0];
    if (!target) throw new Error("No such message in this room");
    // How many messages lie between the cursor and the target (inclusive): the page covers them, up to a cap.
    const n = all<{ n: number }>(`SELECT COUNT(*) AS n FROM messages WHERE ${where} AND (created_at > ? OR (created_at = ? AND id >= ?))`, ...args, target.created_at, target.created_at, target.id)[0]?.n ?? 0;
    take = Math.min(Math.max(limit, n), UNTIL_MAX);
  }
  const rows = all<any>(`SELECT * FROM messages WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ?`, ...args, take + 1);
  const has_more = rows.length > take;
  const messages = rows.slice(0, take).reverse().map(withPreview);
  return { messages, has_more, cursor: messages[0] ? cursorOf(messages[0]) : null };
}
const UNTIL_MAX = 2000;

/** Older messages of a task room (GET /api/work/:id/messages). */
export function roomMessages(rootId: string, opts: { before?: MessageCursor; limit?: number; until?: string }) {
  const root = getAgent(rootId);
  if (!root || !root.base_agent_id) throw new Error("No such task");
  return messagePage(roomThreads(instanceTree(rootId).map((a) => a.id)).map((t) => t.id), opts);
}

/** Tasks the given messages came from, as list previews. */
function tasksOfMessages(messages: any[]) {
  const ids = [...new Set(messages.map((m) => m.task_id).filter(Boolean))] as string[];
  const out: any[] = [];
  for (let i = 0; i < ids.length; i += 400) {
    const part = ids.slice(i, i + 400);
    out.push(...all<any>(`SELECT * FROM tasks WHERE id IN (${part.map(() => "?").join(",")})`, ...part));
  }
  return out;
}

/**
 * One conversation (an agent's chat), paged like a room: the newest page of messages (`limit`, default ROOM_PAGE) or
 * the page before `before` (back to `until` if given), with `has_more` and `cursor`. Tasks are only those the
 * messages came from, plus what's running or queued and the newest few, as previews (GET /api/tasks/:id has the
 * full text); step logs only for running tasks and the newest few. An older page carries its messages' tasks and no steps.
 */
export function threadPage(threadId: string, opts: { before?: MessageCursor; limit?: number; until?: string } = {}) {
  const page = messagePage([threadId], opts);
  const byId = new Map<string, any>(tasksOfMessages(page.messages).map((t) => [t.id, t]));
  if (opts.before) return { ...page, tasks: [...byId.values()].map(slimTask), steps: [] as any[] };
  const newest = all<any>(`SELECT * FROM tasks WHERE thread_id = ? ORDER BY created_at DESC LIMIT ?`, threadId, RECENT_TASKS);
  const open = all<any>(`SELECT * FROM tasks WHERE thread_id = ? AND status IN ('running', 'queued')`, threadId);
  for (const t of [...newest, ...open]) byId.set(t.id, t);
  const tasks = [...byId.values()].sort((a, b) => a.created_at.localeCompare(b.created_at));
  const stepIds = [...new Set([...newest, ...open].map((t) => t.id))];
  const steps = stepIds.length ? all(`SELECT * FROM steps WHERE task_id IN (${stepIds.map(() => "?").join(",")}) ORDER BY seq`, ...stepIds).map(capStep) : [];
  return { ...page, tasks: tasks.map(slimTask), steps };
}

/**
 * Everything that happened in a task room: all its instances' conversations, merged by time. The messages
 * are the newest ROOM_PAGE (`has_more` + `cursor` for older ones); `all` returns every message (agents reading a room).
 */
export function roomView(rootId: string, opts: { all?: boolean } = {}) {
  const root = getAgent(rootId);
  if (!root || !root.base_agent_id) throw new Error("No such task");
  const tree = instanceTree(rootId);
  const threads = roomThreads(tree.map((a) => a.id));
  const tIds = threads.map((t) => t.id);
  const tMarks = tIds.map(() => "?").join(",") || "''";
  const page = opts.all
    ? { messages: tIds.length ? all<any>(`SELECT * FROM messages WHERE thread_id IN (${tMarks}) ORDER BY created_at, id`, ...tIds).map(withPreview) : [], has_more: false, cursor: null as MessageCursor | null }
    : messagePage(tIds);
  const messages = page.messages;
  const tasks = tIds.length ? all<any>(`SELECT * FROM tasks WHERE thread_id IN (${tMarks}) ORDER BY created_at`, ...tIds).map(slimTask) : [];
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
    messages, has_more: page.has_more, cursor: page.cursor, tasks, steps,
  };
}

export function roomDocuments(rootId: string) {
  const root = getAgent(rootId);
  if (!root || !root.base_agent_id) throw new Error("No such task");
  const threads = roomThreads(instanceTree(rootId).map((a) => a.id));
  const tIds = threads.map((t) => t.id);
  const taskIds = tIds.length ? all<{ id: string }>(`SELECT id FROM tasks WHERE thread_id IN (${tIds.map(() => "?").join(",")})`, ...tIds).map((t) => t.id) : [];
  const docs = documentsForWork(taskIds, tIds);
  // Plus everything in the room's shared folder (state, scripts, notes).
  const seen = new Set(docs.map((d) => d.path));
  const shared = root.workspace ? documentsInFolder(root.workspace).filter((d) => !seen.has(d.path)) : [];
  return [...docs, ...shared].sort((a, b) => b.modified.localeCompare(a.modified));
}

/** Finish a task and everything started under it. Refuses while any of it is still working. */
export function finishTree(rootId: string) {
  const tree = instanceTree(rootId).filter((a) => !a.retired_at);
  const busy = tree.filter((a) => openTasksOf(a.id).length);
  if (busy.length) throw new Error(`Still working: ${busy.map((a) => `${a.name} (${a.label})`).join(", ")}. Stop them first.`);
  pauseRoutinesBy(tree.map((a) => a.id)); // its routines don't outlive it (the owner can re-enable them)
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
