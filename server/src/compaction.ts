// What compacts a conversation, shared by routines (routines.ts) and group / workspace sessions (runner.ts).
import { rootOf, type Agent } from "./agents.ts";

/** Compact when a conversation is this large: about half a 200k context window. */
export const COMPACT_AT_TOKENS = 100_000;

export const ROUTINE_COMPACT_INSTRUCTIONS = `Keep what this routine needs next run: open PRs and issues and their state; alerts or items
already fixed or deliberately skipped, and why; decisions taken and anything waiting on the owner;
how the repo and its tests are run (commands, paths) as discovered; scripts saved in the shared
folder and what they do. Drop step-by-step tool output and anything already finished and recorded.`;

export const GROUP_COMPACT_INSTRUCTIONS = `Keep what this work needs next: the goal and its acceptance criteria; open tasks, PRs and issues
and their state; decisions taken and why; who is doing what; anything waiting on the owner or on
another agent; commands and paths as discovered. Drop step-by-step tool output and anything already
finished and recorded.`;

/**
 * Instances whose conversation is compacted once a turn leaves it this large: those in a group chat (a group:
 * instance is its own root) and in a workspace tree (root created_by glead:), leads and helpers alike. Routine
 * instances and their lead: carriers have a routine: root, so their routine compacts them instead. Widen the scope here.
 */
export function compactsBySize(agent: Agent): boolean {
  const by = rootOf(agent).created_by ?? "";
  return by.startsWith("group:") || by.startsWith("glead:");
}
