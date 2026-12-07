import { all, get, newId, now, run } from "./db.ts";
import { subscribe } from "./bus.ts";
import { dmThreadOf, getAgent, reviveInstance, type Agent } from "./agents.ts";
import { enqueueTask, taskRow } from "./runner.ts";
import { activityFor } from "./progress.ts";
import { fmtDuration, logTiming } from "./timing.ts";
import { percentile } from "./durations.ts";

/**
 * Deadlines on delegated work (sense of time, phase 3). delegate_task takes an optional expect_within
 * (minutes); without it the default is the p90 of how long that role's delegated tasks took (floor 30 min, cap 8 h;
 * 2 h with too little history). If no report has come back by then, the delegator is woken once with "<task> by
 * <instance> is overdue" and what the helper is doing now; after that it's re-armed once (one more interval) and
 * then left alone. Persisted (restart-safe: swept at start and every minute), cancelled when the report arrives,
 * and not set for workspaces (groupWork.ts check-ins them on their own).
 * AGENTBOX_TIMING=off or AGENTBOX_TIMING_OVERDUE=off switches it off.
 */

run(`CREATE TABLE IF NOT EXISTS deadlines (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,            -- the delegated task
  delegator_id TEXT NOT NULL,
  assignee_id TEXT NOT NULL,
  title TEXT NOT NULL,
  expected_min INTEGER NOT NULL,    -- the interval, in minutes
  due_at TEXT NOT NULL,
  rearms INTEGER NOT NULL DEFAULT 0, -- overdue notices sent so far
  status TEXT NOT NULL,             -- pending | done (the report arrived) | spent (notices sent)
  created_at TEXT NOT NULL
)`);
run(`CREATE INDEX IF NOT EXISTS deadlines_status ON deadlines(status, due_at)`);

export const FLOOR_MIN = 30;
export const CAP_MIN = 8 * 60;
export const NO_HISTORY_MIN = 2 * 60;
export const MIN_SAMPLES = 5;
const HISTORY_DAYS = 90;

const off = () => process.env.AGENTBOX_TIMING === "off" || process.env.AGENTBOX_TIMING_OVERDUE === "off";

/** Default minutes to expect a report from this role: p90 of finished delegated tasks, floor 30 min, cap 8 h. */
export function defaultExpectMinutes(role: Agent, at = Date.now()): number {
  const roleId = role.base_agent_id ?? role.id;
  const since = new Date(at - HISTORY_DAYS * 86_400_000).toISOString();
  const rows = all<{ created_at: string; finished_at: string }>(
    `SELECT t.created_at, t.finished_at FROM tasks t JOIN agents a ON a.id = t.agent_id
     WHERE t.source = 'agent' AND t.status = 'done' AND t.finished_at IS NOT NULL AND t.created_at >= ? AND (a.id = ? OR a.base_agent_id = ?)`, since, roleId, roleId);
  const mins = rows.map((r) => (Date.parse(r.finished_at) - Date.parse(r.created_at)) / 60_000).filter((m) => Number.isFinite(m) && m >= 0).sort((a, b) => a - b);
  if (mins.length < MIN_SAMPLES) return NO_HISTORY_MIN;
  return Math.min(CAP_MIN, Math.max(FLOOR_MIN, Math.round(percentile(mins, 0.9))));
}

const isWorkspaceRoot = (id: string) => {
  try { return !!get(`SELECT 1 FROM group_workspaces WHERE root_id = ?`, id); } catch { return false; }
};

/** Arm a deadline for a task just delegated. Null when switched off, for a workspace's lead, or an invalid value. */
export function armDeadline(task: { id: string; title?: string }, delegator: Agent, assignee: Agent, expectWithin?: number | null, at = Date.now()) {
  if (off() || isWorkspaceRoot(assignee.id)) return null;
  let min = expectWithin == null ? defaultExpectMinutes(assignee, at) : Math.round(Number(expectWithin));
  if (!Number.isFinite(min) || min < 1) return null;
  min = Math.min(min, 7 * 24 * 60);
  const id = newId();
  run(`INSERT INTO deadlines (id, task_id, delegator_id, assignee_id, title, expected_min, due_at, rearms, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?)`,
    id, task.id, delegator.id, assignee.id, task.title ?? "a task", min, new Date(at + min * 60_000).toISOString(), now());
  return { id, expected_min: min };
}

const mins = (m: number) => (m >= 90 ? `${+(m / 60).toFixed(1)} h` : `${m} min`);
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** What the helper is doing now: the running step and its age, what's queued, its last reply. */
export function helperState(assignee: Agent, at = Date.now()): string {
  const open = all<{ id: string; title: string; status: string }>(`SELECT id, title, status FROM tasks WHERE agent_id = ? AND status IN ('running', 'queued') ORDER BY created_at`, assignee.id);
  const running = open.find((t) => t.status === "running");
  const lines: string[] = [];
  if (running) {
    const step = get<any>(`SELECT kind, name, summary, input, started_at FROM steps WHERE task_id = ? AND status = 'running' ORDER BY seq DESC LIMIT 1`, running.id);
    lines.push(step
      ? `Running now: ${activityFor(step)} (${fmtDuration(at - Date.parse(step.started_at))} on this step), in "${running.title}".`
      : `Running "${running.title}" (thinking, no tool call in progress).`);
  } else lines.push("Nothing running.");
  const queued = open.filter((t) => t.status === "queued");
  lines.push(queued.length ? `Queued, not started: ${queued.map((t) => `"${t.title}"`).join("; ")}.` : "Nothing queued.");
  const last = get<{ content: string; created_at: string }>(`SELECT content, created_at FROM messages WHERE author = ? ORDER BY created_at DESC LIMIT 1`, assignee.id);
  lines.push(last ? `Its last reply (${fmtDuration(at - Date.parse(last.created_at))} ago): ${clip(last.content.replace(/\s+/g, " "), 400)}` : "It has not replied yet.");
  return lines.join("\n");
}

type Row = { id: string; task_id: string; delegator_id: string; assignee_id: string; title: string; expected_min: number; due_at: string; rearms: number; status: string };

/** Fire every due deadline whose report hasn't come back. Safe to call any time, any number of times. */
export function sweepDeadlines(at = Date.now()): number {
  if (off()) return 0;
  let sent = 0;
  for (const d of all<Row>(`SELECT * FROM deadlines WHERE status = 'pending' AND due_at <= ?`, new Date(at).toISOString())) {
    try {
      const task = taskRow(d.task_id);
      if (!task || ["done", "failed", "stopped"].includes(task.status)) { run(`UPDATE deadlines SET status = 'done' WHERE id = ?`, d.id); continue; }
      // Claim it first (status flips before anything is sent), so a second sweep can't send it again.
      const again = d.rearms === 0;
      run(`UPDATE deadlines SET rearms = rearms + 1, status = ?, due_at = ? WHERE id = ? AND status = 'pending'`,
        again ? "pending" : "spent", new Date(at + d.expected_min * 60_000).toISOString(), d.id);
      if (notify(d, task, at)) sent++;
    } catch (e) { console.error("deadlines: sweep failed", d.id, e); }
  }
  return sent;
}

function notify(d: Row, task: any, at: number): boolean {
  let delegator = getAgent(d.delegator_id);
  const assignee = getAgent(d.assignee_id);
  if (!delegator || !assignee) return false;
  if (delegator.retired_at) delegator = reviveInstance(delegator.id, delegator.created_by ?? "owner") ?? delegator;
  const parent = task.parent_task_id ? taskRow(task.parent_task_id) : undefined;
  const threadId = parent?.thread_id ?? dmThreadOf(delegator.id);
  if (!threadId) return false;
  const waited = at - Date.parse(task.created_at);
  const text = `"${d.title}" by ${assignee.name} is overdue (expected within ${mins(d.expected_min)}; delegated ${fmtDuration(waited)} ago, no report yet).\n\n${helperState(assignee, at)}`;
  logTiming("timing.overdue", { agentId: delegator.id, taskId: d.task_id }, { deadline_id: d.id, assignee: assignee.id, expected_min: d.expected_min, waited_ms: waited, notice: d.rearms + 1 });
  enqueueTask({
    agentId: delegator.id, threadId, source: "result", title: `Overdue: ${d.title}`.slice(0, 200),
    prompt: `[agentbox] ${text}\n\nDecide: if it's progressing, leave it and set a wake-up (schedule_wakeup) to check again; if it's stuck, look (get_task), nudge it (send_message), or stop it (stop_task) and re-delegate with a different approach; if only the owner can unblock it, say so (ask_owner).${d.rearms === 0 ? "" : " (This is the last overdue notice for this task.)"}`,
    fromAgentId: null, parentTaskId: null, depth: 0,
    input: { author: "system", content: `Overdue: ${text}` },
  });
  return true;
}

let started = false;
export function startDeadlines() {
  if (started) return;
  started = true;
  // The report arrived: that delegation's deadline is done.
  subscribe((e) => {
    if (e.type !== "task.updated" || !["done", "failed", "stopped"].includes((e as any).task?.status)) return;
    try { run(`UPDATE deadlines SET status = 'done' WHERE task_id = ? AND status = 'pending'`, (e as any).task.id); } catch { /* ignore */ }
  });
  const sweep = () => { try { sweepDeadlines(); } catch (e) { console.error("deadlines: sweep failed", e); } };
  setTimeout(sweep, 15_000).unref();
  setInterval(sweep, 60_000).unref();
}
