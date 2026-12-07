import { all } from "./db.ts";
import { subscribe } from "./bus.ts";
import { shellActivity } from "./progress.ts";

/**
 * Learned durations: how long a kind of step usually takes on this machine (p50 / p90 per category),
 * from the `steps` table of the last 30 days. A category needs MIN_SAMPLES finished steps; below that
 * callers use their fixed defaults. Built at start, rebuilt nightly, and updated as steps finish
 * (an in-memory cache, no query on the hot path). Steps with no finished_at (killed by a restart) and
 * failed steps (a timeout kill would teach us the timeout) don't count.
 * AGENTBOX_TIMING=off or AGENTBOX_TIMING_LEARN=off: no learned values at all.
 */

export const WINDOW_DAYS = 30;
export const MIN_SAMPLES = 10;
const KEEP = 500; // newest samples kept per category

export type Stat = { n: number; p50: number; p90: number };

/** Linear-interpolated percentile (p in 0..1) of an ascending array. */
export function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return NaN;
  const i = (sorted.length - 1) * Math.min(1, Math.max(0, p));
  const lo = Math.floor(i), hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

export const statOf = (samples: number[]): Stat => {
  const s = [...samples].sort((a, b) => a - b);
  return { n: s.length, p50: percentile(s, 0.5), p90: percentile(s, 0.9) };
};

/** shellActivity's words without the specifics (PR numbers, folders, hosts): "Running tests in x" → "Running tests". */
export function shellCategory(command: string): string {
  const what = shellActivity(command);
  if (/^Calling /.test(what)) return "Calling a web service";
  if (/^Reading issue/.test(what)) return "Reading an issue";
  if (/^(Merging PR|Reviewing PR|Commenting on PR)/.test(what)) return what.replace(/ #?\d+.*$/, "");
  if (/^Running (?!tests)/.test(what)) return "Other command";
  return what.replace(/ (in|for) .*$/, "");
}

/** The category of a recorded step (steps table columns) or of a live tool call; null: not timed. */
export function categoryOf(kind: string, name: string, summary: string): string | null {
  if (kind === "shell") return `shell:${shellCategory(summary)}`;
  if (kind === "browser") return `browser:${summary.split(" · ")[0] || name}`;
  if (kind === "web") return `web:${name}`;
  if (kind === "tool") return `tool:${name}`;
  return null;
}

/** The same category for a hook's (tool_name, tool_input). */
export function categoryOfCall(toolName: string, input: any): string | null {
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  if (toolName === "Bash") return categoryOf("shell", "Shell", str(input?.command).split("\n")[0].slice(0, 200));
  if (toolName.startsWith("mcp__browser__")) return `browser:${toolName.slice("mcp__browser__".length).replace(/^browser_/, "").replace(/_/g, " ")}`;
  if (toolName === "WebFetch" || toolName === "WebSearch") return `web:${toolName}`;
  if (toolName.startsWith("mcp__") && !toolName.startsWith("mcp__team__")) return `tool:${toolName}`;
  return null;
}

const samples = new Map<string, number[]>(); // category → durations in ms, oldest first
const stats = new Map<string, Stat>();
const counted = new Set<string>(); // step ids already added incrementally

const off = () => process.env.AGENTBOX_TIMING === "off" || process.env.AGENTBOX_TIMING_LEARN === "off";

function add(key: string, ms: number) {
  if (!Number.isFinite(ms) || ms < 0) return;
  const list = samples.get(key) ?? [];
  list.push(ms);
  if (list.length > KEEP) list.shift();
  samples.set(key, list);
  stats.set(key, statOf(list));
}

/** Rebuild from the steps table (start, nightly). */
export function rebuild(at = Date.now()) {
  const since = new Date(at - WINDOW_DAYS * 86_400_000).toISOString();
  const rows = all<any>(
    `SELECT id, kind, name, summary, started_at, finished_at FROM steps
     WHERE finished_at IS NOT NULL AND status = 'done' AND started_at >= ? ORDER BY started_at`, since);
  samples.clear(); stats.clear(); counted.clear();
  for (const r of rows) {
    const key = categoryOf(r.kind, r.name, r.summary ?? "");
    if (key) add(key, Date.parse(r.finished_at) - Date.parse(r.started_at));
  }
}

/** A step finished (bus step.updated): count it once. */
export function onStep(step: any) {
  if (!step || step.status !== "done" || !step.finished_at || counted.has(step.id)) return;
  counted.add(step.id);
  if (counted.size > 5000) counted.clear();
  const key = categoryOf(step.kind, step.name, step.summary ?? "");
  if (key) add(key, Date.parse(step.finished_at) - Date.parse(step.started_at));
}

/** Learned stats for a category, or null with too little history. */
export function statFor(key: string | null): Stat | null {
  if (!key || off()) return null;
  const s = stats.get(key);
  return s && s.n >= MIN_SAMPLES ? s : null;
}

export const statForCall = (toolName: string, input: any) => statFor(categoryOfCall(toolName, input));

const round = (ms: number) => (ms < 60_000 ? Math.max(1, Math.round(ms / 1000)) + "s" : ms < 3_600_000 ? Math.round(ms / 60_000) + " min" : (ms / 3_600_000).toFixed(1) + " h");

const SHOWN = [
  ["shell:Running tests", "tests"], ["shell:Installing dependencies", "installs"], ["shell:Building", "builds"],
  ["shell:Pushing to GitHub", "git push"], ["shell:Checking CI", "CI check"],
  ["browser:navigate", "page load"], ["web:WebFetch", "web fetch"],
] as const;

/** Two lines for the instructions ("" until something is learned). Rounded so the text rarely changes. */
export function typicalTimes(): string {
  if (off()) return "";
  const parts = SHOWN.map(([k, label]) => { const s = statFor(k); return s ? `${label} ~${round(s.p50)} (slow ${round(s.p90)})` : null; });
  const line = (xs: (string | null)[]) => xs.filter(Boolean).join(", ");
  const a = line(parts.slice(0, 5)), b = line(parts.slice(5));
  return [a && `Typical times on this machine: ${a}`, b && `${a ? "" : "Typical times on this machine: "}${b}`].filter(Boolean).join("\n");
}

let started = false;
/** Build now, refresh nightly, and keep up as steps finish. */
export function startDurations() {
  if (started) return;
  started = true;
  const build = () => { try { rebuild(); } catch (e) { console.error("durations: rebuild failed", e); } };
  build();
  subscribe((e) => { if (e.type === "step.updated") onStep((e as any).step); });
  setInterval(build, 24 * 3_600_000).unref();
}

/** Test hook. */
export function _reset() { samples.clear(); stats.clear(); counted.clear(); }
