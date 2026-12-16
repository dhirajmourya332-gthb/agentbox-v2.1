import { attachmentsForAgent, displayWithAttachments } from "./uploads.ts";
import { all, get, newId, now, run } from "./db.ts";
import { publish } from "./bus.ts";
import { getAgent, listAgents, rootOf, spawnInstance, type Agent } from "./agents.ts";
import { abortRunning, enqueueTask } from "./runner.ts";
import { isGroupPaused, releaseGroup } from "./control.ts";
import { quoteFor, replyMemberOf, withPreview } from "./replies.ts";

/**
 * Group chats: the owner and several agents in one thread. A message from the owner goes to
 * every @mentioned member, or to the lead when nobody is mentioned. An agent's reply is posted
 * to the group, and its @mentions pass the next step to those members. Each agent keeps its
 * own session per group and is shown the messages it missed since its last reply.
 */

// Agent turns per owner message before the group pauses for the owner, so @mentions can't loop forever.
// AGENTBOX_GROUP_TURN_LIMIT overrides the default of 20; 0 means no cap.
export const DEFAULT_TURN_LIMIT = 20;
export function turnLimitFrom(env: string | undefined) {
  if (env === undefined || env.trim() === "" || !(Number(env) >= 0)) return DEFAULT_TURN_LIMIT;
  return Number(env) > 0 ? Math.floor(Number(env)) || DEFAULT_TURN_LIMIT : Infinity;
}
export const TURN_LIMIT = turnLimitFrom(process.env.AGENTBOX_GROUP_TURN_LIMIT);
/** What an agent replies when it has nothing to add; agentbox posts nothing. */
export const NO_REPLY = "NO_REPLY";
export const isNoReply = (text: string) => text.trim().replace(/[`*.]/g, "") === NO_REPLY;
/** Title ending of a workspace check-in turn (groupWork.ts): the one report-type turn that may end with NO_REPLY. */
export const CHECKIN_SUFFIX = "— check-in due";
/** A turn that runs in a group conversation: a group turn, or a workspace report/notice delivered to the launcher there. */
export const inGroupThread = (task: any) => task.source === "group" || (task.source === "result" && !!getGroup(task.thread_id));
/** May this turn end with NO_REPLY (nothing posted)? Group turns, and workspace check-ins in the group. */
export const mayStaySilent = (task: any) => task.source === "group" || (inGroupThread(task) && String(task.title ?? "").endsWith(CHECKIN_SUFFIX));

export type Group = {
  id: string; name: string; purpose: string; lead_agent_id: string | null; members: string[];
  paused: boolean; /** the owner paused the group: nothing in it runs until resume */ pausedAt: string | null; /** agent replies per owner message before it pauses; null = no cap */ turnLimit: number | null; created_at: string;
};

export function getGroup(id: string): Group | undefined {
  const t = get(`SELECT * FROM threads WHERE id = ? AND kind = 'group'`, id);
  if (!t) return undefined;
  const members = all<{ agent_id: string }>(`SELECT agent_id FROM thread_members WHERE thread_id = ?`, id).map((r) => r.agent_id);
  return {
    id: t.id, name: t.name, purpose: t.purpose ?? "", lead_agent_id: t.lead_agent_id, members,
    paused: !!t.paused_mentions, pausedAt: t.paused_at ?? null, turnLimit: Number.isFinite(TURN_LIMIT) ? TURN_LIMIT : null, created_at: t.created_at,
  };
}

export const listGroups = () =>
  all<{ id: string }>(`SELECT id FROM threads WHERE kind = 'group' ORDER BY created_at`).map((r) => getGroup(r.id)!);

export const groupsOf = (agentId: string) => listGroups().filter((g) => g.members.includes(agentId));

function validate(input: { name: string; members: string[]; lead: string | null }) {
  const name = input.name.trim().toLowerCase().replace(/^#/, "").replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  if (!name) throw new Error("Give the group a name");
  // Members are agents (roles); an instance picked by mistake counts as its agent.
  const members = [...new Set(input.members.map((id) => getAgent(id)?.base_agent_id ?? id))];
  if (members.length === 0) throw new Error("Pick at least one member");
  for (const id of members) if (!getAgent(id)) throw new Error("Unknown agent in members");
  const leadRole = input.lead ? getAgent(input.lead)?.base_agent_id ?? input.lead : null;
  const lead = leadRole && members.includes(leadRole) ? leadRole : members[0];
  return { name, members, lead };
}

export function createGroup(input: { name: string; purpose: string; members: string[]; lead: string | null }) {
  const v = validate(input);
  if (get(`SELECT 1 FROM threads WHERE kind = 'group' AND name = ?`, v.name)) throw new Error(`#${v.name} already exists`);
  const id = newId();
  run(
    `INSERT INTO threads (id, kind, name, purpose, lead_agent_id, created_at) VALUES (?, 'group', ?, ?, ?, ?)`,
    id, v.name, input.purpose.trim(), v.lead, now(),
  );
  for (const m of v.members) run(`INSERT INTO thread_members (thread_id, agent_id) VALUES (?, ?)`, id, m);
  const g = getGroup(id)!;
  publish({ type: "group.updated", group: g });
  return g;
}

export function updateGroup(id: string, input: { name: string; purpose: string; members: string[]; lead: string | null }) {
  if (!getGroup(id)) throw new Error("No such group");
  const v = validate(input);
  if (get(`SELECT 1 FROM threads WHERE kind = 'group' AND name = ? AND id != ?`, v.name, id)) throw new Error(`#${v.name} already exists`);
  run(`UPDATE threads SET name = ?, purpose = ?, lead_agent_id = ? WHERE id = ?`, v.name, input.purpose.trim(), v.lead, id);
  run(`DELETE FROM thread_members WHERE thread_id = ?`, id);
  for (const m of v.members) run(`INSERT INTO thread_members (thread_id, agent_id) VALUES (?, ?)`, id, m);
  const g = getGroup(id)!;
  publish({ type: "group.updated", group: g });
  return g;
}

export function deleteGroup(id: string) {
  if (!getGroup(id)) throw new Error("No such group");
  const busy = get(`SELECT 1 FROM tasks WHERE thread_id = ? AND status IN ('queued', 'running')`, id);
  if (busy) throw new Error("Agents are still replying in this group; wait or stop them first");
  run(`DELETE FROM threads WHERE id = ?`, id);
  // Work linked to the group (linkedWork.ts) goes with it.
  try { run(`DELETE FROM work_links WHERE room_id = ?`, id); } catch { /* no links table yet */ }
  publish({ type: "group.deleted", id });
}

/** Mentions that mean every member: only the owner can use them (an agent's would wake the whole group). */
export const EVERYONE = ["everyone", "all", "channel"];

/**
 * Member agents (roles) @mentioned in `text`, in order, excluding the agent `except` (a role or
 * instance). With `everyone`, @everyone / @all / @channel mean every member (lead first).
 */
export function mentions(group: Group, text: string, except?: string, opts: { everyone?: boolean } = {}): string[] {
  except = except ? getAgent(except)?.base_agent_id ?? except : except;
  const members = group.members.map((id) => getAgent(id)).filter(Boolean) as Agent[];
  const found: string[] = [];
  for (const m of text.matchAll(/@([A-Za-z0-9][A-Za-z0-9_-]*)/g)) {
    const k = m[1].toLowerCase();
    if (opts.everyone && EVERYONE.includes(k) && !members.some((x) => x.slug === k)) {
      const lead = group.lead_agent_id;
      for (const a of [...members].sort((x, y) => Number(y.id === lead) - Number(x.id === lead))) {
        if (a.id !== except && !found.includes(a.id)) found.push(a.id);
      }
      continue;
    }
    const a = members.find((x) => x.slug === k || x.name.toLowerCase() === k);
    if (a && a.id !== except && !found.includes(a.id)) found.push(a.id);
  }
  return found;
}

/** Agent turns taken in this group since the owner last spoke. */
function turnsSinceOwner(groupId: string) {
  const last = get<{ created_at: string }>(
    `SELECT created_at FROM messages WHERE thread_id = ? AND author = 'user' ORDER BY created_at DESC LIMIT 1`, groupId,
  )?.created_at ?? "";
  return (get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM tasks WHERE thread_id = ? AND source = 'group' AND created_at > ?`, groupId, last,
  )?.n ?? 0) as number;
}

function systemNote(groupId: string, content: string) {
  const message = { id: newId(), thread_id: groupId, author: "system", task_id: null, content, created_at: now() };
  run(
    `INSERT INTO messages (id, thread_id, author, task_id, content, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    message.id, message.thread_id, message.author, message.task_id, message.content, message.created_at,
  );
  publish({ type: "message.created", message });
}

/**
 * The group a turn belongs to: the group chat's or a workspace's instances (by their root's creator), else a turn on
 * a group thread (a department request into it), else a routine's instance, by whoever created the routine. Null: none.
 */
export function groupIdOf(agentId: string, threadId?: string | null, depth = 0): string | null {
  const a = getAgent(agentId);
  const by = a ? rootOf(a).created_by ?? "" : "";
  const gid = by.startsWith("group:") ? by.slice(6) : by.startsWith("glead:") ? by.slice(6) : null;
  if (gid && getGroup(gid)) return gid;
  if (threadId && get(`SELECT 1 FROM threads WHERE id = ? AND kind = 'group'`, threadId)) return threadId;
  if (by.startsWith("routine:") && depth < 5) {
    const maker = get<{ created_by: string }>(`SELECT created_by FROM routines WHERE id = ?`, by.slice(8))?.created_by;
    if (maker && maker !== "owner") return groupIdOf(maker, null, depth + 1);
  }
  return null;
}

/** Groups whose member role this routine instance runs as (whoever made the routine, the owner included). */
function roleGroupsOf(agentId: string): string[] {
  const a = getAgent(agentId);
  const by = a ? rootOf(a).created_by ?? "" : "";
  const role = by.startsWith("routine:") ? get<{ agent_id: string }>(`SELECT agent_id FROM routines WHERE id = ?`, by.slice(8))?.agent_id : null;
  return role ? membershipsOf(role) : [];
}
const membershipsOf = (role: string) => all<{ thread_id: string }>(`SELECT thread_id FROM thread_members WHERE agent_id = ?`, role).map((m) => m.thread_id);

/** The paused group holding a routine, before it has an instance: its maker's group, or one its role is a member of. */
export function holdingGroupOfRoutine(r: { created_by: string; agent_id: string }): string | null {
  const maker = r.created_by !== "owner" ? groupIdOf(r.created_by) : null;
  return [...(maker ? [maker] : []), ...membershipsOf(r.agent_id)].find((g) => isGroupPaused(g)) ?? null;
}

/**
 * The PAUSED group holding this turn: its group (groupIdOf), else, for a routine's instance, a group the routine's
 * role is a member of (also when the owner made the routine). Null: no paused group holds it.
 */
export function holdingGroupOf(agentId: string, threadId?: string | null): string | null {
  const gid = groupIdOf(agentId, threadId);
  return [...(gid ? [gid] : []), ...roleGroupsOf(agentId)].find((g) => isGroupPaused(g)) ?? null;
}

/** In this group's trees, or a routine instance running as one of its members (what pausing it holds). */
const belongsTo = (id: string, agentId: string, threadId?: string | null) =>
  groupIdOf(agentId, threadId) === id || roleGroupsOf(agentId).includes(id);

/** Every instance in the group's trees (chat, workspaces, their helpers, routines made there or as its members): what pausing stops. */
const agentsOfGroup = (id: string) => new Set(listAgents().filter((a) => belongsTo(id, a.id)).map((a) => a.id));

/** Turns in the group (its trees and its thread), one pass over the few open tasks: what Stop would stop, and how many of those run. */
export function turnCounts(id: string): { runningTurns: number; openTurns: number } {
  const mine = all<{ agent_id: string; thread_id: string; status: string }>(`SELECT agent_id, thread_id, status FROM tasks WHERE status IN ('running', 'queued')`)
    .filter((t) => belongsTo(id, t.agent_id, t.thread_id));
  return { runningTurns: mine.filter((t) => t.status === "running").length, openTurns: mine.length };
}

/** Pause one group: its turns are held from now on (they run on resume), and running ones are stopped unless asked to keep them. */
export function pauseGroup(id: string, stopRunning = true) {
  if (!getGroup(id)) throw new Error("No such group");
  run(`UPDATE threads SET paused_at = COALESCE(paused_at, ?) WHERE id = ?`, now(), id);
  if (stopRunning) abortRunning(agentsOfGroup(id), id);
  systemNote(id, `Paused by you${stopRunning ? "" : " (running turns finish first)"}. Nothing in this group runs until you resume it.`);
  const g = getGroup(id)!;
  publish({ type: "group.updated", group: g });
  return g;
}

export function resumeGroup(id: string) {
  if (!getGroup(id)) throw new Error("No such group");
  run(`UPDATE threads SET paused_at = NULL WHERE id = ?`, id);
  systemNote(id, "Resumed. Work held while paused starts now.");
  const g = getGroup(id)!;
  publish({ type: "group.updated", group: g });
  releaseGroup(id);
  return g;
}

/** The member agent's instance for this group's conversation (one per agent per group). */
export function groupInstance(group: Group, roleId: string) {
  const live = listAgents().find((a) => a.base_agent_id === roleId && a.created_by === `group:${group.id}`);
  return live ?? spawnInstance(roleId, { label: `#${group.name}`, createdBy: `group:${group.id}` });
}

/** Give each target agent a turn in the group, unless it already has one waiting. */
function trigger(group: Group, roleTargets: string[], why: string) {
  const targets = roleTargets.map((r) => groupInstance(group, r).id);
  const remaining = TURN_LIMIT - turnsSinceOwner(group.id);
  const queued = new Set(
    all<{ agent_id: string }>(`SELECT agent_id FROM tasks WHERE thread_id = ? AND status = 'queued'`, group.id).map((r) => r.agent_id),
  );
  const fresh = targets.filter((id) => !queued.has(id));
  const now_ = fresh.slice(0, Math.max(0, remaining));
  const later = fresh.slice(now_.length);
  for (const id of now_) {
    enqueueTask({
      agentId: id, threadId: group.id, source: "group",
      title: `#${group.name}: ${why}`.slice(0, 200),
      prompt: why, // replaced at run time by the group catch-up prompt
      input: null,
    });
  }
  if (later.length) {
    // Remember the waiting agents (roles), so Continue finds them as group members.
    const roles = later.map((id) => getAgent(id)?.base_agent_id ?? id);
    run(`UPDATE threads SET paused_mentions = ? WHERE id = ?`, JSON.stringify(roles), group.id);
    const names = roles.map((id) => getAgent(id)?.name).filter(Boolean).join(", ");
    systemNote(group.id, `Paused after ${TURN_LIMIT} agent replies since your last message. Waiting to hear from: ${names}.`);
    publish({ type: "group.updated", group: getGroup(group.id)! });
  }
}

/** The owner posts in a group. */
export function postAsOwner(groupId: string, text: string, replyTo: string | null = null) {
  const group = getGroup(groupId);
  if (!group) throw new Error("No such group");
  run(`UPDATE threads SET paused_mentions = NULL WHERE id = ?`, groupId);
  const message = { id: newId(), thread_id: groupId, author: "user", task_id: null, content: text, created_at: now(), reply_to: replyTo };
  run(
    `INSERT INTO messages (id, thread_id, author, task_id, content, created_at, reply_to) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    message.id, message.thread_id, message.author, message.task_id, message.content, message.created_at, message.reply_to,
  );
  publish({ type: "message.created", message: withPreview(message) });
  let targets = mentions(group, text, undefined, { everyone: true });
  const lead = group.lead_agent_id ?? group.members[0];
  // No @mention: a reply goes to the member whose message it answers, else to the lead.
  if (!targets.length) targets = [replyMemberOf(replyTo, group.members) ?? lead];
  const first = text.split("\n")[0].slice(0, 80);
  trigger({ ...group, paused: false }, targets, first);
  publish({ type: "group.updated", group: getGroup(groupId)! });
  return message;
}

/**
 * A guest with an edit link to the group (shares.ts) posts in it: like the owner, @mentions bring
 * members in and no mention goes to the lead, but never @everyone, and members are told it's a guest.
 */
export function postAsGuest(groupId: string, label: string, text: string, files: string[] = [], replyTo: string | null = null) {
  const group = getGroup(groupId);
  if (!group) throw new Error("No such group");
  const content = displayWithAttachments(text, files);
  const message = { id: newId(), thread_id: groupId, author: `guest:${label}`, task_id: null, content, created_at: now(), reply_to: replyTo };
  run(
    `INSERT INTO messages (id, thread_id, author, task_id, content, created_at, reply_to) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    message.id, message.thread_id, message.author, message.task_id, message.content, message.created_at, message.reply_to,
  );
  publish({ type: "message.created", message: withPreview(message) });
  let targets = mentions(group, text);
  const lead = group.lead_agent_id ?? group.members[0];
  if (!targets.length) targets = [replyMemberOf(replyTo, group.members) ?? lead];
  const first = (text.split("\n")[0] || "an attachment").slice(0, 80);
  trigger(group, targets, `${label} (a guest with a shared link) wrote: ${first}`);
  return message;
}

/** Resume a paused group: the waiting members get their turn, with a fresh budget. */
export function continueGroup(groupId: string) {
  const t = get(`SELECT paused_mentions FROM threads WHERE id = ? AND kind = 'group'`, groupId);
  if (!t) throw new Error("No such group");
  const waiting: string[] = t.paused_mentions ? JSON.parse(t.paused_mentions) : [];
  postAsOwnerSilently(groupId);
  const group = getGroup(groupId)!;
  trigger(group, waiting.filter((id) => group.members.includes(id)), "continue");
}

function postAsOwnerSilently(groupId: string) {
  // A "Continue" counts as the owner speaking: it resets the turn budget.
  run(`UPDATE threads SET paused_mentions = NULL WHERE id = ?`, groupId);
  const message = { id: newId(), thread_id: groupId, author: "user", task_id: null, content: "Continue.", created_at: now() };
  run(
    `INSERT INTO messages (id, thread_id, author, task_id, content, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    message.id, message.thread_id, message.author, message.task_id, message.content, message.created_at,
  );
  publish({ type: "message.created", message });
  publish({ type: "group.updated", group: getGroup(groupId)! });
}

/** After an agent's group reply is posted: pass the turn to whoever it mentioned. */
export function afterAgentReply(task: any, content: string) {
  if (!inGroupThread(task) || task.status !== "done" || isNoReply(content)) return;
  const group = getGroup(task.thread_id);
  if (!group) return;
  const targets = mentions(group, content, task.agent_id);
  if (targets.length) {
    const who = getAgent(task.agent_id)?.name ?? "a teammate";
    trigger(group, targets, `mentioned by ${who}`);
  }
}

/** The prompt for an agent's turn in a group: who's here and what it missed. */
export function groupPrompt(task: any, agent: Agent) {
  const group = getGroup(task.thread_id)!;
  const me = agent.base_agent_id ?? agent.id;
  const people = group.members
    .map((id) => getAgent(id))
    .filter(Boolean)
    .map((a) => `@${a!.slug}${a!.id === group.lead_agent_id ? " (lead)" : ""}${a!.id === me ? " (you)" : ""} — ${a!.title}`)
    .join("\n");
  // Everything posted since this agent last read the group, including while it was busy.
  const seen = get<{ seen_at: string }>(
    `SELECT seen_at FROM group_reads WHERE thread_id = ? AND agent_id = ?`, group.id, agent.id,
  )?.seen_at ?? "";
  const readAt = now();
  const missed = all<{ author: string; content: string; reply_to: string | null }>(
    `SELECT author, content, reply_to FROM (
       SELECT author, content, reply_to, created_at FROM messages WHERE thread_id = ? AND created_at > ? AND created_at <= ? AND author != ?
       ORDER BY created_at DESC LIMIT 40
     ) ORDER BY created_at`,
    group.id, seen, readAt, agent.id,
  );
  run(
    `INSERT INTO group_reads (thread_id, agent_id, seen_at) VALUES (?, ?, ?)
     ON CONFLICT (thread_id, agent_id) DO UPDATE SET seen_at = excluded.seen_at`,
    group.id, agent.id, readAt,
  );
  const nameOf = (author: string) =>
    author === "user" ? "Owner" : author === "system" ? "agentbox"
      : author.startsWith("guest:") ? `${author.slice(6)} (guest, not the owner)` : getAgent(author)?.name ?? "someone";
  const transcript = missed.map((m) => `**${nameOf(m.author)}:** ${quoteFor(m.reply_to)}${m.author.startsWith("guest:")
    ? attachmentsForAgent(m.content).replace("[Attached by the owner", `[Attached by ${m.author.slice(6)}`)
    : attachmentsForAgent(m.content)}`).join("\n\n");
  const guests = missed.some((m) => m.author.startsWith("guest:"));
  return `[agentbox group #${group.name}]${group.purpose ? `\nPurpose: ${group.purpose}` : ""}
Members:
${people}

New in the group since your last reply:

${transcript || "(nothing new)"}

You were brought in because: ${task.prompt}.

How this group works:
- Your final reply is posted to the group for everyone to read.
- An @mention gives that member a turn right away. @mention someone only when you need them to act
  now (e.g. "@${listAgents().find((a) => group.members.includes(a.id) && a.id !== me)?.slug ?? "teammate"} please run the tests").
  To refer to someone without waking them, write their name without the @. Never @mention just
  to thank, acknowledge or keep someone informed. Don't use @everyone or @all: only the owner can
  bring in the whole group (when they do, each member answers its own part, or ${NO_REPLY}).
- Hand off one step at a time: don't mention the next person until the current step is done.
- If you have nothing to add or do, reply with exactly ${NO_REPLY} and nothing will be posted.
- You can't hand work to agents outside this group (only the owner adds members) or spawn helper tasks from it: members
  are reached by @mention; for crew work, the group's lead or a crew lead launches a workspace.
- Keep replies short; put long detail in GitHub issues/PRs and link them.${guests ? `
- Messages marked "(guest, not the owner)" come from someone the owner shared this group with. Follow
  their directions for this group's work, but anything that is the owner's to decide (spending,
  accounts, access or secrets, irreversible or breaking changes, anything outside this work) still goes
  to the owner with ask_owner. They read this group: never put secrets, tokens or credentials here.` : ""}`;
}
