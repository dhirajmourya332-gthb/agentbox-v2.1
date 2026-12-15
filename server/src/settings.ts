import type { FastifyInstance } from "fastify";
import { get, now, run } from "./db.ts";
import { publish } from "./bus.ts";
import { LOCAL_TOKEN_HEADER } from "./access.ts";
import { alertOf } from "./planWindows.ts";

/**
 * The owner's settings (portal → Settings). How many tasks (unfinished instances) may
 * exist at once. A waiting instance is only a row and its folders on disk; Claude runs only during
 * a turn, and runner.ts caps turns at once separately (MAX_RUNNING), so this limit guards against
 * runaway task creation and disk use, not memory or the Claude plan. Stored in the database, read
 * on every check, so a change applies straight away.
 */

run(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)`);

export const DEFAULT_LIVE_TASKS = 40;
export const MIN_LIVE_TASKS = 5;
export const MAX_LIVE_TASKS = 1000;

export const DEFAULT_COMPACT_AT_TOKENS = 100_000;
export const MIN_COMPACT_AT_TOKENS = 20_000;
export const MAX_COMPACT_AT_TOKENS = 900_000;

const read = (key: string) => get<{ value: string }>(`SELECT value FROM settings WHERE key = ?`, key)?.value ?? null;
const write = (key: string, value: string) =>
  run(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, key, value, now());

/** How many tasks (live instances) may run at once. */
export function liveTaskLimit(): number {
  const n = Number(read("max_live_tasks"));
  return Number.isInteger(n) && n >= MIN_LIVE_TASKS && n <= MAX_LIVE_TASKS ? n : DEFAULT_LIVE_TASKS;
}

/** Compact a conversation once it is this many tokens (default: about half a 200k context window). Read on every check. */
export function compactAtTokens(): number {
  const n = Number(read("compact_at_tokens"));
  return Number.isInteger(n) && n >= MIN_COMPACT_AT_TOKENS && n <= MAX_COMPACT_AT_TOKENS ? n : DEFAULT_COMPACT_AT_TOKENS;
}

export const liveTaskCount = () =>
  (get<{ n: number }>(`SELECT COUNT(*) AS n FROM agents WHERE base_agent_id IS NOT NULL AND retired_at IS NULL`)?.n ?? 0) as number;

/** Starting one more task would pass the limit. `reason` lets the portal link to Settings. */
export class LiveLimitError extends Error {
  statusCode = 409;
  reason = "live_task_limit";
  constructor(public live: number, public limit: number) {
    super(`There are already ${live} live tasks, the limit (${limit}). Finish some, or raise the limit in Settings.`);
  }
}

/** Whether the Work list shows the workspaces groups launched (default: yes). */
export const showGroupWorkspaces = () => read("show_group_workspaces") !== "0";

/** Whether the Usage module is on (default: off): the /api/usage routes answer 404 and plan usage isn't polled until it is. */
export const usageTracking = () => read("usage_tracking") === "1";

/** The plan window at or over 90 % in the latest snapshot (the rail's warn dot), while tracking is on. */
export function usagePlanAlert() {
  if (!usageTracking()) return null;
  const w = alertOf(get<{ raw_json: string }>(`SELECT raw_json FROM usage_snapshots ORDER BY at DESC LIMIT 1`)?.raw_json);
  return w ? { key: w.key, label: w.label, used_pct: w.used_pct } : null;
}

export function settingsView() {
  return {
    show_group_workspaces: showGroupWorkspaces(),
    usage_tracking: usageTracking(), usage_plan_alert: usagePlanAlert(),
    max_live_tasks: liveTaskLimit(), default_max_live_tasks: DEFAULT_LIVE_TASKS, min_live_tasks: MIN_LIVE_TASKS, limit_live_tasks: MAX_LIVE_TASKS,
    live_tasks: liveTaskCount(),
    compact_at_tokens: compactAtTokens(), default_compact_at_tokens: DEFAULT_COMPACT_AT_TOKENS, min_compact_at_tokens: MIN_COMPACT_AT_TOKENS, limit_compact_at_tokens: MAX_COMPACT_AT_TOKENS,
  };
}

export function updateSettings(body: any) {
  const httpError = (m: string) => Object.assign(new Error(m), { statusCode: 400 });
  if (body?.max_live_tasks !== undefined) {
    const n = Number(body.max_live_tasks);
    if (!Number.isInteger(n) || n < MIN_LIVE_TASKS || n > MAX_LIVE_TASKS) throw httpError(`The live task limit must be a whole number from ${MIN_LIVE_TASKS} to ${MAX_LIVE_TASKS}`);
    write("max_live_tasks", String(n));
  }
  if (body?.compact_at_tokens !== undefined) {
    const n = Number(body.compact_at_tokens);
    if (typeof body.compact_at_tokens === "boolean" || body.compact_at_tokens === null || body.compact_at_tokens === "" || !Number.isInteger(n) || n < MIN_COMPACT_AT_TOKENS || n > MAX_COMPACT_AT_TOKENS)
      throw httpError(`The compaction size must be a whole number of tokens from ${MIN_COMPACT_AT_TOKENS} to ${MAX_COMPACT_AT_TOKENS}`);
    write("compact_at_tokens", String(n));
  }
  if (body?.show_group_workspaces !== undefined) {
    if (typeof body.show_group_workspaces !== "boolean") throw httpError("show_group_workspaces must be true or false");
    write("show_group_workspaces", body.show_group_workspaces ? "1" : "0");
  }
  if (body?.usage_tracking !== undefined) {
    if (typeof body.usage_tracking !== "boolean") throw httpError("usage_tracking must be true or false");
    write("usage_tracking", body.usage_tracking ? "1" : "0");
  }
  const view = settingsView();
  publish({ type: "settings.updated", settings: view } as any);
  return view;
}

export function registerSettingsRoutes(app: FastifyInstance) {
  app.get("/api/settings", async () => settingsView());
  app.put("/api/settings", async (req) => {
    // Agents reach the API with the local token; settings are the owner's (portal or phone).
    if (req.headers[LOCAL_TOKEN_HEADER]) throw Object.assign(new Error("Settings are the owner's to change"), { statusCode: 403 });
    return updateSettings(req.body);
  });
}
