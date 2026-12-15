// What compacts a conversation, shared by routines (routines.ts) and group / workspace sessions (runner.ts).
import { getAgent, rootOf, validCompactAt, MIN_COMPACT_AT_TOKENS, MAX_COMPACT_AT_TOKENS, DEFAULT_COMPACT_AT_TOKENS, type Agent } from "./agents.ts";

export { MIN_COMPACT_AT_TOKENS, MAX_COMPACT_AT_TOKENS, DEFAULT_COMPACT_AT_TOKENS };

/** The size that triggers compaction is the owner's per-role setting (agents.compact_at_tokens), read from the role on every check. */
export function compactAtTokensFor(agent: Agent): number {
  const role = agent.base_agent_id ? getAgent(agent.base_agent_id) : agent;
  const n = role?.compact_at_tokens;
  return validCompactAt(n) ? n : DEFAULT_COMPACT_AT_TOKENS;
}

export const ROUTINE_COMPACT_INSTRUCTIONS = `Keep what this routine needs next run: open PRs and issues and their state; alerts or items
already fixed or deliberately skipped, and why; decisions taken and anything waiting on the owner;
how the repo and its tests are run (commands, paths) as discovered; scripts saved in the shared
folder and what they do. Drop step-by-step tool output and anything already finished and recorded.`;

export const WORK_COMPACT_INSTRUCTIONS = `Keep what this work needs next: the goal and its acceptance criteria; open tasks, PRs and issues
and their state; decisions taken and why; who is doing what; anything waiting on the owner or on
another agent; commands and paths as discovered. Drop step-by-step tool output and anything already
finished and recorded.`;

/**
 * Instances whose conversation is compacted once a turn leaves it this large (and before a turn that finds it so):
 * every task instance (group:, glead:, owner-started, lead: and helpers alike) except those in a routine's tree,
 * whose routine compacts them (routines.ts). Base role agents (no base_agent_id) are not compacted here.
 */
export function compactsBySize(agent: Agent): boolean {
  if (!agent.base_agent_id) return false;
  return !(rootOf(agent).created_by ?? "").startsWith("routine:");
}
