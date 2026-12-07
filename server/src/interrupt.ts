import { all, get } from "./db.ts";
import { getAgent } from "./agents.ts";
import { isSetupAgent } from "./setup.ts";
import { displayState } from "./control.ts";
import { onTick } from "./progress.ts";
import { interruptTask } from "./runner.ts";
import { tellLeadInterrupted } from "./attention.ts";
import { categoryOf, statFor } from "./durations.ts";
import { fmtDuration, logTiming } from "./timing.ts";

/**
 * Interrupt and resume (sense of time, phase 3): one tool call that has been running far longer than it
 * ever does (max(learned p90 × 3, 20 min)) is a hung call. agentbox stops that turn and queues a follow-up
 * in the same conversation (runner.interruptTask) telling the agent what happened, so it recovers itself
 * instead of waiting for someone else to notice. Checked on progress.ts's 30 s tick.
 * - At most once per hour per chain (a task and its follow-ups); the second time also tells the lead.
 * - Never the setup agent's sessions, a turn holding the owner's screen, browser steps, group/compact/setup turns,
 *   or a Monitor (meant to run long).
 * - Logged: events row timing.interrupt. AGENTBOX_TIMING=off or AGENTBOX_TIMING_INTERRUPT=off switches it off.
 */

export const MIN_INTERRUPT_MS = 20 * 60_000;
export const INTERRUPT_EVERY_MS = 60 * 60_000;
const SKIP_SOURCES = new Set(["group", "compact", "setup"]);
const SKIP_TOOLS = new Set(["Monitor"]);

const off = () => process.env.AGENTBOX_TIMING === "off" || process.env.AGENTBOX_TIMING_INTERRUPT === "off";

type Running = { step_id: string; kind: string; name: string; summary: string; step_started: string; task_id: string; agent_id: string; thread_id: string; source: string; title: string };

/** How long this step may run before it's called hung. */
export function interruptAfterMs(kind: string, name: string, summary: string): number {
  const learned = statFor(categoryOf(kind, name, summary));
  return Math.max(MIN_INTERRUPT_MS, learned ? Math.round(learned.p90 * 3) : 0);
}

/** The first task of the chain this task belongs to (a follow-up belongs to the chain of the task it replaced). */
function chainOf(taskId: string): string {
  const e = get<{ payload: string }>(`SELECT payload FROM events WHERE type = 'timing.interrupt' AND json_extract(payload, '$.followup_task_id') = ?`, taskId);
  try { return e ? JSON.parse(e.payload).chain ?? taskId : taskId; } catch { return taskId; }
}

const label = (r: Pick<Running, "kind" | "name">) => (r.kind === "shell" ? "command" : r.kind === "web" ? `${r.name} call` : r.kind === "tool" ? `${r.name} call` : "call");
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** Look at every running call; interrupt the hung ones. Returns the task ids interrupted. */
export function checkInterrupts(at = Date.now(), stop: typeof interruptTask = interruptTask): string[] {
  if (off()) return [];
  const done: string[] = [];
  const rows = all<Running>(
    `SELECT s.id AS step_id, s.kind, s.name, s.summary, s.started_at AS step_started, t.id AS task_id, t.agent_id, t.thread_id, t.source, t.title
     FROM steps s JOIN tasks t ON t.id = s.task_id
     WHERE s.status = 'running' AND t.status = 'running' AND s.kind IN ('shell', 'web', 'tool')`);
  for (const r of rows) {
    try {
      if (SKIP_SOURCES.has(r.source) || SKIP_TOOLS.has(r.name) || !r.thread_id) continue;
      const age = at - Date.parse(r.step_started);
      if (!(age >= interruptAfterMs(r.kind, r.name, r.summary ?? ""))) continue;
      const agent = getAgent(r.agent_id);
      if (!agent || isSetupAgent(agent)) continue;
      const screen = displayState();
      if (screen && screen.holder === agent.id) continue;
      if (done.includes(r.task_id)) continue;

      const chain = chainOf(r.task_id);
      const prior = all<{ ts: string }>(`SELECT ts FROM events WHERE type = 'timing.interrupt' AND json_extract(payload, '$.chain') = ? ORDER BY id`, chain);
      if (prior.length && at - Date.parse(prior[prior.length - 1].ts) < INTERRUPT_EVERY_MS) continue;

      const learned = statFor(categoryOf(r.kind, r.name, r.summary ?? ""));
      const what = `${r.kind === "shell" ? "Bash" : r.name} ${label(r)} \`${clip((r.summary ?? "").split("\n")[0], 160)}\``;
      const text = `[agentbox] Your ${what} ran ${fmtDuration(age)}${learned ? ` (usually ~${fmtDuration(learned.p50)})` : ""} and was stopped by agentbox. Find out why, try another way, or escalate (blocker protocol).`;
      const queued = stop(r.task_id, text, (followup) => {
        logTiming("timing.interrupt", { agentId: r.agent_id, taskId: r.task_id }, {
          chain, task_id: r.task_id, followup_task_id: followup, thread_id: r.thread_id, category: categoryOf(r.kind, r.name, r.summary ?? ""),
          summary: clip(r.summary ?? "", 300), ran_ms: age, p50_ms: learned?.p50 ?? null, nth: prior.length + 1,
        });
      });
      if (!queued) continue;
      done.push(r.task_id);
      if (prior.length) {
        const task = get<any>(`SELECT * FROM tasks WHERE id = ?`, r.task_id);
        if (task) tellLeadInterrupted(task, `a call ran ${fmtDuration(age)} and was stopped by agentbox for the second time on this work: ${clip((r.summary ?? "").split("\n")[0], 100)}`);
      }
    } catch (e) { console.error("interrupt: check failed", r.task_id, e); }
  }
  return done;
}

let started = false;
export function startInterrupts() {
  if (started) return;
  started = true;
  onTick((at) => checkInterrupts(at));
}
