import { shellActivity } from "./progress.ts";

/**
 * A sense of time (phase 1). Deterministic hooks, no LLM:
 * - clockLine: the time, how long the task has run and when it last did something (turn prompt).
 * - timeoutGuard (PreToolUse): every Bash call gets a timeout when the agent set none; uncapped
 *   watch/poll commands (--watch, tail -f, sleep loops) are refused with the right alternative.
 * - timeNotes (PostToolUse): a short ⏱ line, only when a call was slow or the turn has run long.
 * Defaults are fixed here (phase 2 replaces them with durations learned from history).
 * AGENTBOX_TIMING=off switches all of it off.
 */

const off = () => process.env.AGENTBOX_TIMING === "off";

/** Bash timeout (ms) applied when the agent set none: the SDK's own default (2 min) for quick or unknown commands... */
export const DEFAULT_BASH_TIMEOUT_MS = 2 * 60_000;
/** ...and its maximum (10 min) for work that is slow by nature: tests, builds, installs, containers, deploys. */
export const MAX_BASH_TIMEOUT_MS = 10 * 60_000;

const SLOW_WORK = /^(Running tests|Installing dependencies|Building|Starting containers)/;
const DEPLOYING = /\b(terraform|pulumi|cdk|serverless|helm|ansible-playbook)\s+(apply|deploy|up|upgrade|install)\b|\bkubectl\s+(apply|rollout)\b|\bgh\s+workflow\s+run\b|\b(npm|pnpm|yarn)\s+(run\s+)?deploy\b|\bdocker\s+push\b/;
/** The timeout for a command the agent gave none, by what it does (shellActivity's categories, plus deploys). */
export function defaultTimeoutMs(command: string): number {
  return SLOW_WORK.test(shellActivity(command)) || DEPLOYING.test(command) ? MAX_BASH_TIMEOUT_MS : DEFAULT_BASH_TIMEOUT_MS;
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

const asContext = (event: "PreToolUse" | "PostToolUse", text: string) => ({ hookSpecificOutput: { hookEventName: event, additionalContext: text } });

/** PreToolUse: give Bash a timeout when the agent set none, and refuse blind waits. */
export function timeoutGuard() {
  return async (input: any) => {
    if (off() || input?.hook_event_name !== "PreToolUse" || input.tool_name !== "Bash") return {};
    const ti = (input.tool_input ?? {}) as Record<string, unknown>;
    const command = String(ti.command ?? "");
    if (ti.run_in_background !== true) {
      const why = uncappedWait(command);
      if (why) {
        return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: `${why} ${WATCH_ADVICE}` } };
      }
    }
    if (ti.run_in_background === true || typeof ti.timeout === "number") return {};
    return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, updatedInput: { ...ti, timeout: defaultTimeoutMs(command) } } };
  };
}

/** PostToolUse: speak up only for slow calls and long turns. */
export function timeNotes(startedAt: number, clock: () => number = Date.now) {
  let lastLongNote = 0;
  return async (input: any) => {
    if (off() || input?.hook_event_name !== "PostToolUse") return {};
    const now = clock();
    const notes: string[] = [];
    const took = Number(input.duration_ms);
    if (Number.isFinite(took) && took >= SLOW_CALL_MS) {
      const what = input.tool_name === "Bash" ? shellActivity(String(input.tool_input?.command ?? "")) : String(input.tool_name);
      notes.push(`${what} took ${fmtDuration(took)} (a slow call; expected under ${fmtDuration(SLOW_CALL_MS)})`);
    }
    const running = now - startedAt;
    if (running >= LONG_TURN_MS && now - Math.max(lastLongNote, startedAt) >= LONG_TURN_MS) {
      lastLongNote = now;
      notes.push(`this turn has been running ${fmtDuration(running)}; if you're blocked, follow the blocker protocol`);
    }
    if (!notes.length) return {};
    return asContext("PostToolUse", `⏱ ${hhmm(new Date(now))} · ${notes.join(" · ")}`);
  };
}
