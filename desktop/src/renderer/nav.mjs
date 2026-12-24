// The Setup window's navigation, as pure functions (tested without a DOM).

/** The view the add forms go Back to: Welcome on first run (no agentbox yet), else "Add an agentbox". */
export const addHome = (home) => ({ kind: home === "welcome" ? "welcome" : "add" });

/** Identifies a view for focus: the heading takes focus when this changes, not on every re-render of the same view. */
export const viewKey = (v) => `${v.kind}:${v.mode ?? v.id ?? ""}`;
