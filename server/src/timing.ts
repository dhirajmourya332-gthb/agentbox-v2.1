import { run, now as dbNow } from "./db.ts";
import { shellActivity } from "./progress.ts";
import { categoryOfCall, statFor, statForCall } from "./durations.ts";

/**
 * A sense of time (phase 1). Deterministic hooks, no LLM:
 * - clockLine: the time, how long the task has run and when it last did something (turn prompt).
 * - timeoutGuard (PreToolUse): every Bash call gets a timeout when the agent set none; uncapped
 *   watch/poll commands (--watch, tail -f, sleep loops) are refused with the right alternative.
 * - timeNotes (PostToolUse): a short ⏱ line, only when a call was slow or the turn has run long.
 * Phase 2: the notes and Bash timeouts use durations learned from history (durations.ts) when there are
 * enough samples, a repeat-failure detector adds a ⚠ note, and injected timeouts that fire and wait-guard
 * refusals are logged to the events table (timing.timeout / timing.refused) so defaults can be tuned.
 * AGENTBOX_TIMING=off switches all of it off; AGENTBOX_TIMING_LEARN=off uses the fixed defaults only;
 * AGENTBOX_TIMING_REPEAT=off disables the repeat-failure detector.
 */

const off = () => process.env.AGENTBOX_TIMING === "off";

/** Bash timeout (ms) applied when the agent set none: the SDK's own default (2 min) for quick or unknown commands... */
export const DEFAULT_BASH_TIMEOUT_MS = 2 * 60_000;
/** ...and its maximum (10 min) for work that is slow by nature: tests, builds, installs, containers, deploys. */
export const MAX_BASH_TIMEOUT_MS = 10 * 60_000;

/** Floor of the learned timeout for slow-by-nature work (tests, builds, installs, containers, deploys). */
const SLOW_FLOOR_MS = 5 * 60_000;
const SLOW_WORK = /^(Running tests|Installing dependencies|Building|Starting containers)/;
const DEPLOYING = /\b(terraform|pulumi|cdk|serverless|helm|ansible-playbook)\s+(apply|deploy|up|upgrade|install)\b|\bkubectl\s+(apply|rollout)\b|\bgh\s+workflow\s+run\b|\b(npm|pnpm|yarn)\s+(run\s+)?deploy\b|\bdocker\s+push\b/;
/**
 * The timeout for a command the agent gave none: learned p90 × 2 (floor 2 min), or p90 × 3 (floor 5 min) for slow-by-nature work; cap 10 min once there is history for its
 * category; before that, by what it does (shellActivity's categories, plus deploys).
 */
export function defaultTimeoutMs(command: string): number {
  const slow = SLOW_WORK.test(shellActivity(command)) || DEPLOYING.test(command);
  const learned = statFor(categoryOfCall("Bash", { command }));
  if (learned) {
    const [mult, floor] = slow ? [3, SLOW_FLOOR_MS] : [2, DEFAULT_BASH_TIMEOUT_MS];
    return Math.min(MAX_BASH_TIMEOUT_MS, Math.max(floor, Math.round(learned.p90 * mult)));
  }
  return slow ? MAX_BASH_TIMEOUT_MS : DEFAULT_BASH_TIMEOUT_MS;
}
/** A tool call longer than this is worth a note; so is every further SLOW_STEP of turn time. */
export const SLOW_CALL_MS = 2 * 60_000;
export const LONG_TURN_MS = 20 * 60_000;

export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

const hhmm = (d: Date) => d.toISOString().slice(11, 16) + " UTC";

/** One line at the start of a turn. `lastActivity` is the task's most recent step/heartbeat, if any. */
export function clockLine(now: Date, createdAt: string | null | undefined, lastActivity?: string | null): string {
  if (off()) return "";
  const parts = [`⏱ Now ${now.toISOString().slice(0, 10)} ${hhmm(now)}`];
  const start = createdAt ? Date.parse(createdAt) : NaN;
  if (Number.isFinite(start) && now.getTime() - start > 60_000) parts.push(`task started ${fmtDuration(now.getTime() - start)} ago`);
  const last = lastActivity ? Date.parse(lastActivity) : NaN;
  if (Number.isFinite(last) && now.getTime() - last > 60_000) parts.push(`last activity ${fmtDuration(now.getTime() - last)} ago`);
  return parts.join(" · ");
}

const WATCH_ADVICE =
  "Don't block on an open-ended wait. Use `timeout <seconds> <command>`, run it in the background and check back " +
  "(`cmd > /tmp/out.log 2>&1 &`, then read the log), or end your turn and call `mcp__team__schedule_wakeup` to check later.";

/** Why this shell command may block with no end (null: fine). Already-capped commands pass. */
export function uncappedWait(command: string): string | null {
  const c = command.trim();
  if (/^\s*(?:sudo\s+)?timeout\s/.test(c) || /\bgh\s+pr\s+checks\b[^|;&\n]*--watch[^|;&\n]*\|\s*head/.test(c)) return null;
  if (/\bgh\s+(?:pr\s+checks\b[^|;&\n]*--watch|run\s+watch)\b/.test(c)) return "`gh … --watch` waits until CI finishes, however long that takes.";
  if (/\btail\s+(?:-\w*[fF]\w*|--follow)\b/.test(c)) return "`tail -f` never ends.";
  if (/(?:^|[;&|(\n]|&&)\s*(?:sudo\s+)?watch\s+\S/.test(c)) return "`watch` repeats forever.";
  if (/\bwhile\s+(?:true|:|\[\s*1\s*\])\b/.test(c) || /\buntil\s+[^;]*;\s*do\b[^]*\bsleep\b/.test(c) && !/\btimeout\b|\bSECONDS\b|\bdate\b|\bi\+\+|\bseq\b/.test(c)) {
    return "A polling loop with no limit can run forever.";
  }
  if (/\bsleep\s+(\d+)(?:\.\d+)?([smhd]?)\b/.test(c)) {
    const m = c.match(/\bsleep\s+(\d+)(?:\.\d+)?([smhd]?)\b/)!;
    const secs = Number(m[1]) * ({ "": 1, s: 1, m: 60, h: 3600, d: 86400 } as Record<string, number>)[m[2]];
    if (secs > 120) return `\`sleep ${m[1]}${m[2]}\` idles for ${fmtDuration(secs * 1000)}.`;
  }
  return null;
}

const hook = (event: "PreToolUse" | "PostToolUse" | "PostToolUseFailure", text: string) => ({ hookSpecificOutput: { hookEventName: event, additionalContext: text } });

/** Tuning log: one events row per injected timeout that fired and per wait-guard refusal. */
export function logTiming(type: "timing.timeout" | "timing.refused" | "timing.interrupt" | "timing.overdue", ctx: { agentId?: string; taskId?: string }, payload: Record<string, unknown>) {
  try {
    run(`INSERT INTO events (ts, type, agent_id, task_id, payload) VALUES (?, ?, ?, ?, ?)`, dbNow(), type, ctx.agentId ?? null, ctx.taskId ?? null, JSON.stringify({ type, ...payload }));
  } catch { /* logging must never break a tool call */ }
}

/** The same command written two ways counts as one: whitespace, output redirects and trailing tail/head/grep pipes dropped. */
export function normaliseCommand(command: string): string {
  return command.trim().replace(/\s+/g, " ").replace(/\s*\|\s*(?:tail|head|grep|wc)\b[^|;&]*$/, "").replace(/\s*2>&1\s*$/, "").slice(0, 300);
}

/** The thing a failing call is about: a normalised command, or a browser action and its target. Null: not tracked. */
export function failureKey(toolName: string, input: any): string | null {
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  if (toolName === "Bash") return `bash:${normaliseCommand(str(input?.command))}`;
  if (toolName.startsWith("mcp__browser__")) return `${toolName}:${str(input?.url) || str(input?.ref) || str(input?.element) || str(input?.selector) || str(input?.text)}`;
  return null;
}

export const REPEAT_FAILURES = 3;
export const REPEAT_WINDOW_MS = 15 * 60_000;

/** Counts failures per key inside a window; says so once per key when it reaches REPEAT_FAILURES. */
export function repeatTracker(clock: () => number = Date.now) {
  const fails = new Map<string, number[]>();
  const warned = new Set<string>();
  return {
    ok(key: string) { fails.delete(key); },
    fail(key: string): string | null {
      const t = clock();
      const list = (fails.get(key) ?? []).filter((x) => t - x <= REPEAT_WINDOW_MS);
      list.push(t);
      fails.set(key, list);
      if (list.length < REPEAT_FAILURES || warned.has(key)) return null;
      warned.add(key);
      const mins = Math.max(1, Math.ceil((t - list[0]) / 60_000));
      return `⚠ this has failed ${list.length} times in ${mins} min; change approach or escalate (blocker protocol)`;
    },
  };
}

export type TimingCtx = { agentId?: string; taskId?: string; startedAt?: number; clock?: () => number };

/** One turn's hooks: they share what the guard injected with what the notes see. */
export function createTiming(ctx: TimingCtx = {}) {
  const clock = ctx.clock ?? Date.now;
  const startedAt = ctx.startedAt ?? clock();
  const injected = new Map<string, number>(); // tool_use_id → the timeout agentbox set
  const repeats = repeatTracker(clock);
  let lastLongNote = 0;

  /** PreToolUse: give Bash a timeout when the agent set none, and refuse blind waits. */
  const guard = async (input: any) => {
    if (off() || input?.hook_event_name !== "PreToolUse" || input.tool_name !== "Bash") return {};
    const ti = (input.tool_input ?? {}) as Record<string, unknown>;
    const command = String(ti.command ?? "");
    if (ti.run_in_background !== true) {
      const why = uncappedWait(command);
      if (why) {
        logTiming("timing.refused", ctx, { reason: why, command: command.slice(0, 300) });
        return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: `${why} ${WATCH_ADVICE}` } };
      }
    }
    if (ti.run_in_background === true || typeof ti.timeout === "number") return {};
    const timeout = defaultTimeoutMs(command);
    if (input.tool_use_id) { injected.set(String(input.tool_use_id), timeout); if (injected.size > 200) injected.delete(injected.keys().next().value!); }
    return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, updatedInput: { ...ti, timeout } } };
  };

  const slowNote = (input: any): string | null => {
    const took = Number(input.duration_ms);
    if (!Number.isFinite(took)) return null;
    const learned = statForCall(String(input.tool_name), input.tool_input);
    const slow = took >= SLOW_CALL_MS || (!!learned && took >= 30_000 && took > learned.p90 * 3);
    if (!slow) return null;
    const what = input.tool_name === "Bash" ? shellActivity(String(input.tool_input?.command ?? "")) : String(input.tool_name);
    return learned
      ? `${what} took ${fmtDuration(took)}, usually ~${fmtDuration(learned.p50)} here`
      : `${what} took ${fmtDuration(took)} (a slow call; expected under ${fmtDuration(SLOW_CALL_MS)})`;
  };

  const longTurnNote = () => {
    const t = clock(), running = t - startedAt;
    if (running < LONG_TURN_MS || t - Math.max(lastLongNote, startedAt) < LONG_TURN_MS) return null;
    lastLongNote = t;
    return `this turn has been running ${fmtDuration(running)}; if you're blocked, follow the blocker protocol`;
  };

  const trackRepeats = process.env.AGENTBOX_TIMING_REPEAT !== "off";

  /** PostToolUse: speak up only for slow calls and long turns; a success clears that call's failure count. */
  const notes = async (input: any) => {
    if (off() || input?.hook_event_name !== "PostToolUse") return {};
    const key = failureKey(String(input.tool_name), input.tool_input);
    if (key) repeats.ok(key);
    const out = [slowNote(input), longTurnNote()].filter(Boolean);
    return out.length ? hook("PostToolUse", `⏱ ${hhmm(new Date(clock()))} · ${out.join(" · ")}`) : {};
  };

  /** PostToolUseFailure: the same notes, the repeat-failure warning, and the timeout log. */
  const failures = async (input: any) => {
    if (off() || input?.hook_event_name !== "PostToolUseFailure") return {};
    const error = String(input.error ?? "");
    const timedOut = /timed out/i.test(error) && input.tool_name === "Bash";
    if (timedOut) {
      const id = String(input.tool_use_id ?? "");
      logTiming("timing.timeout", ctx, {
        command: String(input.tool_input?.command ?? "").slice(0, 300), category: categoryOfCall("Bash", input.tool_input),
        timeout_ms: input.tool_input?.timeout ?? null, injected: injected.has(id), took_ms: input.duration_ms ?? null,
      });
    }
    const out: (string | null)[] = [slowNote(input), longTurnNote()];
    const key = trackRepeats && !input.is_interrupt ? failureKey(String(input.tool_name), input.tool_input) : null;
    const warn = key ? repeats.fail(key) : null;
    const line = out.filter(Boolean).length ? `⏱ ${hhmm(new Date(clock()))} · ${out.filter(Boolean).join(" · ")}` : "";
    const text = [line, warn].filter(Boolean).join("\n");
    return text ? hook("PostToolUseFailure", text) : {};
  };

  return { guard, notes, failures };
}
