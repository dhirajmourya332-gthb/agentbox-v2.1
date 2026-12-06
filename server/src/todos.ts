import type { FastifyInstance } from "fastify";
import { all, get } from "./db.ts";
import { publish, subscribe } from "./bus.ts";
import { getAgent, rootOf } from "./agents.ts";
import { getGroup } from "./groups.ts";
import { workspaceOf } from "./groupWork.ts";

/**
 * Admin Todos: every card waiting on the owner, in one list per place (a room, a group or one instance), so a
 * card lost in a long chat can be found again. Read-only: the owner decides each with the card's own endpoint.
 *
 * Included (still waiting on the owner, by the card's id):
 *  - setup: a setup request still `pending` (in_progress is the setup agent's turn, not the owner's);
 *  - approval: an approval card `pending`;
 *  - plan: a plan `pending` with no reviewing lead (a lead's `pending` plans are the lead's to decide; `shared` ones
 *    aren't waited on);
 *  - question: an unanswered `question` attention item from ask_owner (the ones plans and setup requests raise are their
 *    own cards above; agentbox's "started a helper" notice isn't a decision). It is answered by the owner's Reply
 *    to the agent's message or POST /api/attention/:id/answered; opening the room (seen) doesn't clear it.
 *  - integration steps in state `human` are left out: "your turn" there is the owner's own checklist in the Setup
 *    workspace (no agent waits on a card), not a pending card.
 * Excluded: replies, failures and stalls (information, not a decision), review feedback, setup requests the owner
 * raised herself (no chat card), and anything already decided.
 * Sorted setup, plan, approval, question; oldest first within each.
 */

export type TodoKind = "setup" | "approval" | "plan" | "question";
export type Todo = {
  kind: TodoKind;
  /** The card id the card components take (setup request, approval or plan id; the attention id for a question). */
  id: string;
  title: string;
  requested_by: { id: string; name: string } | null;
  workspace: { root_id: string; title: string } | null;
  /** The work (task room) the requester belongs to: where the card came from. */
  task: { id: string; label: string } | null;
  created_at: string;
  /** The chat message showing the card (null: none was posted). */
  message_id: string | null;
  thread_id: string | null;
  status: "pending" | "open";
};
type Internal = Todo & { agents: string[]; rooms: string[]; groups: string[] };

const ORDER: TodoKind[] = ["setup", "plan", "approval", "question"];
const HELPER_NOTICE = "agentbox started a helper%";

/** The message showing a card; in a group scope the group's own copy first, else the oldest outside any group. */
function messageOf(author: string, content: string, groupId?: string | null) {
  const rows = all<{ id: string; thread_id: string; kind: string }>(
    `SELECT m.id, m.thread_id, t.kind FROM messages m JOIN threads t ON t.id = m.thread_id WHERE m.author = ? AND m.content = ? ORDER BY m.created_at, m.rowid`, author, content);
  return (groupId ? rows.find((r) => r.thread_id === groupId) : undefined) ?? rows.find((r) => r.kind !== "group") ?? rows[0];
}

function build(kind: TodoKind, id: string, title: string, created_at: string, agents: string[], card: { id: string; thread_id: string } | undefined, by: string | null): Internal {
  const people = agents.map((a) => getAgent(a)).filter(Boolean) as NonNullable<ReturnType<typeof getAgent>>[];
  const rooms = new Set<string>(), groups = new Set<string>();
  let workspace: Todo["workspace"] = null;
  for (const a of people) {
    rooms.add(rootOf(a).id);
    if (a.created_by?.startsWith("group:")) groups.add(a.created_by.slice(6));
    const w = workspaceOf(a);
    if (w) { groups.add(w.group_id); workspace ??= { root_id: w.root_id, title: w.title }; }
  }
  const top = people[0] ? rootOf(people[0]) : undefined;
  const who = by ? getAgent(by) : undefined;
  return {
    kind, id, title, created_at, workspace,
    task: top?.base_agent_id && !top.created_by?.startsWith("group:") ? { id: top.id, label: top.label ?? top.name } : null,
    requested_by: who ? { id: who.id, name: who.name } : null,
    message_id: card?.id ?? null, thread_id: card?.thread_id ?? null,
    status: kind === "question" ? "open" : "pending",
    agents, rooms: [...rooms], groups: [...groups],
  };
}

const waiterIds = (request: string) => all<{ instance_id: string }>(`SELECT instance_id FROM setup_request_waiters WHERE request_id = ?`, request).map((w) => w.instance_id);

function collect(groupId?: string | null): Internal[] {
  const out: Internal[] = [];
  for (const r of all<any>(`SELECT * FROM setup_requests WHERE status = 'pending' AND requester_id IS NOT NULL`)) {
    out.push(build("setup", r.id, r.title, r.created_at, [r.requester_id, ...waiterIds(r.id)], messageOf("setup_request", r.id, groupId), r.requester_id));
  }
  for (const a of all<any>(`SELECT * FROM approvals WHERE status = 'pending'`)) {
    // An approval proposed while the setup agent works a workspace's request belongs to that workspace too.
    const served = all<{ id: string; requester_id: string | null }>(`SELECT id, requester_id FROM setup_requests WHERE setup_instance_id = ? AND status = 'in_progress'`, a.proposed_by)
      .flatMap((r) => [r.requester_id, ...waiterIds(r.id)].filter(Boolean) as string[]);
    out.push(build("approval", a.id, a.title, a.created_at, [a.proposed_by, ...served], messageOf("approval", a.id, groupId), a.proposed_by));
  }
  for (const p of all<any>(`SELECT * FROM plans WHERE status = 'pending' AND reviewer_id IS NULL`)) {
    out.push(build("plan", p.id, p.title, p.created_at, [p.instance_id], messageOf("plan", p.id, groupId), p.instance_id));
  }
  for (const q of all<any>(
    `SELECT * FROM attention WHERE kind = 'question' AND answered_at IS NULL AND title NOT LIKE ?
       AND id NOT IN (SELECT attention_id FROM plans WHERE attention_id IS NOT NULL)
       AND id NOT IN (SELECT attention_id FROM setup_requests WHERE attention_id IS NOT NULL)`, HELPER_NOTICE)) {
    const m = q.task_id ? get<{ id: string; thread_id: string }>(`SELECT id, thread_id FROM messages WHERE task_id = ? AND author = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`, q.task_id, q.agent_id) : undefined;
    const thread = m ?? (q.task_id ? get<{ id: string; thread_id: string }>(`SELECT NULL AS id, thread_id FROM tasks WHERE id = ?`, q.task_id) : undefined);
    out.push(build("question", q.id, q.title, q.created_at, [q.agent_id], thread as any, q.agent_id));
  }
  return out.sort((x, y) => ORDER.indexOf(x.kind) - ORDER.indexOf(y.kind) || x.created_at.localeCompare(y.created_at) || x.id.localeCompare(y.id));
}

export type TodoScope = { room?: string; group?: string; agent?: string };

const strip = ({ agents, rooms, groups, ...todo }: Internal): Todo => todo;
const inScope = (t: Internal, s: TodoScope) =>
  s.room ? t.rooms.includes(s.room) : s.group ? t.groups.includes(s.group) : s.agent ? t.agents.includes(s.agent) : true;

/** The owner's pending cards for one place (a room's whole instance tree, a group and its workspaces, or one instance); no scope: all. */
export function listTodos(scope: TodoScope = {}): Todo[] {
  return collect(scope.group).filter((t) => inScope(t, scope)).map(strip);
}

/** Pending counts per room (task-room root id) and per group, in one pass: cheap enough for badges. */
export function todoCounts() {
  const rooms: Record<string, number> = {}, groups: Record<string, number> = {}, agents: Record<string, number> = {};
  const all_ = collect();
  for (const t of all_) {
    for (const r of t.rooms) rooms[r] = (rooms[r] ?? 0) + 1;
    for (const g of t.groups) if (getGroup(g)) groups[g] = (groups[g] ?? 0) + 1;
    for (const a of new Set(t.agents)) agents[a] = (agents[a] ?? 0) + 1;
  }
  return { total: all_.length, rooms, groups, agents };
}

const WATCH = new Set(["setup_request.updated", "approval.updated", "plan.updated", "attention.updated"]);
let started = false;
/** Tell the portals a card was raised or decided (or a question seen): they refetch the list and counts. */
export function startTodos() {
  if (started) return;
  started = true;
  subscribe((e: any) => {
    if (!WATCH.has(e.type)) return;
    if (e.type === "attention.updated" && e.item?.kind !== "question") return;
    publish({ type: "todos.changed" });
  });
}

export function registerTodoRoutes(app: FastifyInstance) {
  const scopeOf = (q: any): TodoScope => {
    const s: TodoScope = {};
    for (const k of ["room", "group", "agent"] as const) if (typeof q?.[k] === "string" && q[k]) { s[k] = q[k]; break; }
    return s;
  };
  app.get("/api/todos", async (req) => {
    return { todos: listTodos(scopeOf(req.query)) };
  });
  app.get("/api/todos/counts", async () => todoCounts());
}
