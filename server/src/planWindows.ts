/** The claude.ai plan windows in a usage snapshot's raw_json (the SDK's rate_limits). Pure: settings.ts and usage.ts both read them. */
export const WINDOWS = [
  ["five_hour", "5-hour window"], ["seven_day", "Weekly"], ["seven_day_opus", "Weekly Opus"], ["seven_day_sonnet", "Weekly Sonnet"],
] as const;
export const ALERT_PCT = 90;

export type PlanWindow = { key: string; label: string; used_pct: number; resets_at: string | null };

export function windowsOf(rawJson: string | null | undefined): PlanWindow[] {
  let raw: any;
  try { raw = JSON.parse(rawJson ?? "null"); } catch { return []; }
  const out: PlanWindow[] = [];
  for (const [key, label] of WINDOWS) {
    const w = raw?.[key];
    const pct = w?.utilization_precise ?? w?.utilization;
    if (typeof pct === "number") out.push({ key, label, used_pct: Math.round(pct * 10) / 10, resets_at: w.resets_at ?? null });
  }
  return out;
}

/** The fullest window at or over 90 %: what the nav dot warns about. */
export function alertOf(rawJson: string | null | undefined): PlanWindow | null {
  const hot = windowsOf(rawJson).filter((w) => w.used_pct >= ALERT_PCT).sort((a, b) => b.used_pct - a.used_pct);
  return hot[0] ?? null;
}
