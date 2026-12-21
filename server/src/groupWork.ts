import type { FastifyInstance } from "fastify";
import { all, get, newId, now, run } from "./db.ts";
import { publish, subscribe } from "./bus.ts";
import { dmThreadOf, getAgent, instanceTree, listAgents, rootOf, spawnInstance, type Agent } from "./agents.ts";
import { enqueueTask, openTasksOf, taskRow } from "./runner.ts";
import { isGroupPaused } from "./control.ts";
import { getGroup, groupInstance, type Group } from "./groups.ts";
import { counts, createRoadmap, getRoadmap, itemsOf, LIMITS as ROADMAP_LIMITS, roadmapsOf, updateRoadmap } from "./roadmaps.ts";
import { addRepoGuard, bindRepo, getRepo, roleAllowed, type Repo } from "./repos.ts";
import { crewIdOf, crewLead, crewName, sameCrew } from "./crews.ts";
import { addLink, linksOf, removeLink } from "./linkedWork.ts";
import { finishTree, instanceSummary } from "./work.ts";

/**
 * Group workspaces: the owner sets the high-level direction in a group, and the group's lead turns each
 * independent item into a workspace (a task room of its own, under Work), staffed from its crew. The lead
 * keeps one roadmap for the group, a step per workspace, that agentbox moves along (launched → doing,
 * a question waiting → blocked, finished → done); reads each workspace (linked work); sends them
 * instructions; and is asked first when a workspace needs a decision: questions from a workspace's
 * agents go to the group lead, whose answer comes back as their report. Only what the lead can't
 * decide reaches the owner (its own ask_owner). That keeps the owner on direction, not delegation.
 */

run(`CREATE TABLE IF NOT EXISTS group_workspaces (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  root_id TEXT NOT NULL UNIQUE,        -- the workspace's lead task (a top-level instance)
  item_id TEXT NOT NULL,               -- its step on the group's roadmap
  title TEXT NOT NULL,
  question TEXT,                       -- a question from the workspace waiting on the group lead
  question_task TEXT,                  -- the group lead's task answering it
  created_at TEXT NOT NULL
)`);
if (!all<{ name: string }>(`PRAGMA table_info(group_workspaces)`).some((c) => c.name === "launched_by")) run(`ALTER TABLE group_workspaces ADD COLUMN launched_by TEXT`); // instance id; NULL = the group lead
if (!all<{ name: string }>(`PRAGMA table_info(group_workspaces)`).some((c) => c.name === "last_notified_task")) run(`ALTER TABLE group_workspaces ADD COLUMN last_notified_task TEXT`); // the task a launcher report was last sent (or skipped) for
if (!all<{ name: string }>(`PRAGMA table_info(group_workspaces)`).some((c) => c.name === "last_checkin_at")) run(`ALTER TABLE group_workspaces ADD COLUMN last_checkin_at TEXT`); // when the launcher was last sent a check-in due
run(`CREATE TABLE IF NOT EXISTS workspace_notices (
  key TEXT PRIMARY KEY,                -- "<kind>:<card id>:<workspace root id>": one notice per card per workspace
  kind TEXT NOT NULL,                  -- setup | plan | approval
  launcher_id TEXT NOT NULL,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT
)`);
run(`CREATE TABLE IF NOT EXISTS group_programs (
  group_id TEXT PRIMARY KEY,
  roadmap_id TEXT NOT NULL             -- the group's roadmap (one step per workspace)
)`);

export const LIMITS = { live: 8, brief: 20_000 };
export const CREATOR = "glead:";

type Row = { id: string; group_id: string; root_id: string; item_id: string; title: string; question: string | null; question_task: string | null; created_at: string; launched_by: string | null };

const httpError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
const changed = (groupId: string) => publish({ type: "group.workspaces", groupId });

/** The group an instance leads: its group conversation's instance of the group's lead agent. */
export function ledGroup(agent: Agent): Group | undefined {
  const by = agent.created_by ?? "";
  if (!agent.base_agent_id || !by.startsWith("group:")) return undefined;
  const g = getGroup(by.slice(6));
  return g && g.lead_agent_id === agent.base_agent_id ? g : undefined;
}

/**
 * The group an instance may run workspaces from: its group conversation's instance of the group's lead, or of
 * a member role that leads its crew (checked live, never cached; a role with no crew is never a crew lead).
 */
export function memberGroup(agent: Agent): Group | undefined {
  const by = agent.created_by ?? "";
  if (!agent.base_agent_id || !by.startsWith("group:")) return undefined;
  const g = getGroup(by.slice(6));
  if (!g || !g.members.includes(agent.base_agent_id)) return undefined;
  if (g.lead_agent_id === agent.base_agent_id) return g;
  const role = getAgent(agent.base_agent_id);
  const crew = role ? crewIdOf(role) : null;
  return crew && crewLead(crew)?.id === agent.base_agent_id ? g : undefined;
}

const groupOfInstance = (a: Agent) => (a.created_by?.startsWith("group:") ? getGroup(a.created_by.slice(6)) : undefined);
const NOT_ALLOWED = (g?: Group) => `Only the group's lead or a crew lead${g ? ` in #${g.name}` : " in a group"} launches workspaces.`;

/** The group lead's instance in its group, if it has one. */
const leadInstanceOf = (g: Group) => g.lead_agent_id ? listAgents().find((a) => a.base_agent_id === g.lead_agent_id && a.created_by === `group:${g.id}`) : undefined;

/** Who launched a workspace: the instance recorded, else (older rows, or it's gone) the group lead's. */
function launcherOf(row: Row): Agent | undefined {
  const a = row.launched_by ? getAgent(row.launched_by) : undefined;
  if (a && !a.retired_at && memberGroup(a)?.id === row.group_id) return a;
  const g = getGroup(row.group_id);
  return g ? leadInstanceOf(g) : undefined;
}

/** May this agent steer the workspace: its launcher, or the group lead (oversight). */
function mustControl(agent: Agent, group: Group, row: Row) {
  if (ledGroup(agent)?.id === group.id || row.launched_by === agent.id) return;
  const by = launcherOf(row);
  throw new Error(`"${row.title}" was launched by ${by?.name ?? "another member"}, who steers it (so does the group lead): ask them, or post in #${group.name}.`);
}

/**
 * What a workspace's creator limits it to, for any instance in its tree: the crew it may be staffed from and the
 * repos it may use. The creator is its launcher's role (the group lead's role for older rows); read live.
 */
export function workspaceLimits(agent: Agent): { creator: Agent; crewId: string | null; crewName: string } | undefined {
  const row = workspaceOf(agent);
  if (!row) return undefined;
  const g = getGroup(row.group_id);
  const roleId = (row.launched_by ? getAgent(row.launched_by)?.base_agent_id : null) ?? g?.lead_agent_id;
  const creator = roleId ? getAgent(roleId) : undefined;
  if (!creator) return undefined;
  const crewId = crewIdOf(creator);
  return { creator, crewId, crewName: crewName(crewId) };
}

/** A refusal when the workspace's creator can't use this repo (null: fine, or not workspace work). */
export function repoRefusal(agent: Agent, repo: Repo): string | null {
  const lim = workspaceLimits(agent);
  if (!lim || roleAllowed(repo, lim.creator)) return null;
  return `${repo.name} isn't available in this workspace: ${lim.creator.name}, who launched it, isn't allowed to use it, so work launched from the group can't either.`;
}
addRepoGuard(repoRefusal);

/** A refusal when a workspace's agent tries to staff someone outside the creator's crew (null: fine). */
export function staffRefusal(from: Agent, target: Agent): string | null {
  const lim = workspaceLimits(from);
  if (!lim || crewIdOf(target) === lim.crewId) return null;
  return `${target.name} is in ${crewName(crewIdOf(target))}. This workspace was launched by ${lim.creator.name}, who leads ${lim.crewName}, so it can only be staffed from ${lim.crewName}.`;
}

/**
 * A group's instance (or anyone working under one) hands work only inside the group's own conversation: never to a
 * non-member (only the owner adds members), and never a task to a member (they get work by @mention, or in a
 * workspace). Messages to a member's instance are fine. Crew work goes through a workspace.
 */
export function groupHandoffRefusal(from: Agent, target: Agent, kind: "task" | "message"): string | null {
  const root = rootOf(from);
  const g = groupOfInstance(root);
  if (!g) return null;
  const roleId = target.base_agent_id ?? target.id;
  const isMember = g.members.includes(roleId);
  const how = memberGroup(from)
    ? "To get this done by your crew, launch a workspace with mcp__team__launch_workspace."
    : `Ask the group's lead or a crew lead in #${g.name} to launch a workspace for it.`;
  if (!isMember) {
    return `${target.name} isn't a member of #${g.name} (only the owner adds members), so you can't hand it work or message it from the group. ${how}`;
  }
  if (kind === "task") {
    return `${target.name} is already in #${g.name}: group conversations don't spawn helper tasks. They pick up work by @mention in the group. ${how}`;
  }
  return null;
}

/** The workspace (row) an instance works in, if its work was launched from a group. */
export function workspaceOf(agent: Agent): Row | undefined {
  if (!agent.base_agent_id) return undefined;
  const root = rootOf(agent);
  if (!root.created_by?.startsWith(CREATOR)) return undefined;
  return get<Row>(`SELECT * FROM group_workspaces WHERE root_id = ?`, root.id);
}

const rowsOf = (groupId: string) => all<Row>(`SELECT * FROM group_workspaces WHERE group_id = ? ORDER BY created_at`, groupId);
const isLive = (r: Row) => { const a = getAgent(r.root_id); return !!a && !a.retired_at; };

/** The group's roadmap, if it has one still showing. */
function programOf(groupId: string) {
  const p = get<{ roadmap_id: string }>(`SELECT roadmap_id FROM group_programs WHERE group_id = ?`, groupId);
  const r = p ? getRoadmap(p.roadmap_id) : null;
  return r && r.status !== "archived" ? r : null;
}

/** Move a workspace's step on the group roadmap (as whoever made the roadmap). Never fails the caller. */
function setStep(row: Row, change: { status?: string; note?: string; owner?: string }) {
  const r = programOf(row.group_id);
  if (!r) return;
  const by = getAgent(r.created_by);
  if (!by || !itemsOf(r.id).some((i) => i.id === row.item_id)) return;
  try { updateRoadmap(by, { roadmap: r.id, items: [{ id: row.item_id, ...change }] }); } catch (e) { console.error("groupWork: roadmap step", e); }
}

/**
 * A roadmap holds at most ROADMAP_LIMITS.items steps and finished steps never leave it, so a long-lived group would
 * stop launching after that many workspaces. When the program is full, move its unfinished steps (same ids: group_workspaces
 * points at them) to a fresh roadmap with the same title and repoint the group at it. The old roadmap keeps its finished
 * steps and, with nothing open left, settles to "done" (off the strip, history kept; "archived" is the owner's hide switch).
 * Returns null when there's nothing to roll over (no finished step, or the unfinished ones alone fill it).
 */
function rollOver(program: NonNullable<ReturnType<typeof programOf>>, group: Group, fallback: Agent) {
  const items = itemsOf(program.id);
  const open = items.filter((i) => i.status !== "done" && i.status !== "skipped");
  if (open.length === 0 || open.length >= items.length || open.length >= ROADMAP_LIMITS.items) return null;
  const by = getAgent(program.created_by) ?? fallback;
  const ids = new Set(open.map((i) => i.id));
  const stem = program.title.slice(0, ROADMAP_LIMITS.title - 8);
  const earlier = `${stem} (${roadmapsOf(program.root_id, { archived: true }).filter((r) => r.title.startsWith(stem)).length})`;
  // Unfinished steps leave the old roadmap (it settles to done) and it gets out of the way of the title.
  // Finished steps that follow an unfinished one lose that ref, or the graph check would refuse the removal.
  const kept = items.filter((i) => !ids.has(i.id) && i.after.some((a) => ids.has(a)));
  updateRoadmap(by, { roadmap: program.id, title: earlier, remove: [...ids], items: kept.map((i) => ({ id: i.id, after: i.after.filter((a) => !ids.has(a)) })) });
  try {
    const next = createRoadmap(by, null, {
      title: program.title,
      items: open.map((i) => ({ id: i.id, title: i.title, phase: i.phase, after: i.after.filter((a) => ids.has(a)), status: i.status, owner: i.owner, note: i.note, link: i.link })),
    });
    run(`UPDATE group_programs SET roadmap_id = ? WHERE group_id = ?`, next.id, group.id);
    return getRoadmap(next.id)!;
  } catch (e) {
    updateRoadmap(by, { roadmap: program.id, title: program.title, add: open.map((i) => ({ ...i })), items: kept.map((i) => ({ id: i.id, after: i.after })) });
    throw e;
  }
}

const stepId = (title: string, taken: Set<string>) => {
  const base = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "ws";
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
};

/** Find one of this group's workspaces by its title, step id, lead's name or id. */
function mustWorkspace(group: Group, ref: string): Row {
  const k = String(ref ?? "").trim().toLowerCase();
  const rows = rowsOf(group.id);
  const hit = rows.find((r) => r.root_id === ref || r.item_id === k || r.title.toLowerCase() === k || getAgent(r.root_id)?.name.toLowerCase() === k)
    ?? rows.find((r) => r.title.toLowerCase().includes(k));
  if (!hit) throw new Error(`No workspace "${ref}" in #${group.name}. Workspaces: ${rows.map((r) => `"${r.title}" (${getAgent(r.root_id)?.name})`).join(", ") || "none yet"}`);
  return hit;
}

export function launchWorkspace(agent: Agent, taskId: string, input: { title?: unknown; brief?: unknown; lead?: unknown; repos?: unknown; after?: unknown }) {
  const group = memberGroup(agent);
  if (!group) throw new Error(NOT_ALLOWED(groupOfInstance(agent)));
  const isLead = ledGroup(agent) !== undefined;
  const title = String(input.title ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
  const brief = String(input.brief ?? "").trim();
  if (!title) throw new Error("Give the workspace a short title (it's the roadmap step too)");
  if (!brief) throw new Error("Write the brief: the goal, scope, constraints, what done looks like");
  if (brief.length > LIMITS.brief) throw new Error(`The brief is ${brief.length} characters; keep it to ${LIMITS.brief}`);
  const live = rowsOf(group.id).filter(isLive);
  if (live.length >= LIMITS.live) throw new Error(`#${group.name} has ${live.length} live workspaces, the limit. Finish some first (finish_workspace).`);
  // Who leads it: an agent of your crew (default: your own agent, e.g. a fresh tech-lead).
  const ref = String(input.lead ?? "").trim().toLowerCase().replace(/^@/, "");
  const role = ref
    ? listAgents().find((a) => !a.base_agent_id && !a.builtin && (a.slug === ref || a.name.toLowerCase() === ref))
    : getAgent(agent.base_agent_id!);
  if (!role || role.base_agent_id || role.builtin) throw new Error(`No agent called "${input.lead}"`);
  if (!sameCrew(agent, role)) throw new Error(`${role.name} is in ${crewName(crewIdOf(role))}, not the crew you lead (${crewName(crewIdOf(agent))}): staff workspaces from your own crew`);
  const repos = [...new Set((Array.isArray(input.repos) ? input.repos : []).map((x) => String(x).trim()).filter(Boolean))];
  for (const n of repos) {
    const repo = getRepo(n);
    if (!repo || repo.status === "archived") throw new Error(`No repo called "${n}"`);
    if (repo.status !== "ready") throw new Error(`${repo.name} isn't ready (${repo.status})`);
    if (!roleAllowed(repo, role)) throw new Error(`${role.name} isn't allowed to use ${repo.name}`);
    if (!roleAllowed(repo, agent)) throw new Error(`${repo.name}: you aren't allowed to use it, so a workspace you launch can't either`);
  }

  // The step first (it can fail on a bad "after"), then the workspace.
  let program = programOf(group.id);
  if (program && itemsOf(program.id).length >= ROADMAP_LIMITS.items) program = rollOver(program, group, agent) ?? program;
  const taken = new Set(program ? itemsOf(program.id).map((i) => i.id) : []);
  const item = stepId(title, taken);
  const after = (Array.isArray(input.after) ? input.after : []).map((x) => String(x).trim()).filter((x) => taken.has(x));
  const inst = spawnInstance(role.id, { label: title, createdBy: `${CREATOR}${group.id}`, asLead: true });
  const step = { id: item, title, owner: inst.name, status: "doing", link: `#/work/${inst.id}`, after };
  try {
    if (program) updateRoadmap(getAgent(program.created_by) ?? agent, { roadmap: program.id, add: [step] });
    else {
      const r = createRoadmap(agent, taskId, { title: `Workspaces · #${group.name}`.slice(0, 60), items: [step] });
      run(`INSERT INTO group_programs (group_id, roadmap_id) VALUES (?, ?) ON CONFLICT (group_id) DO UPDATE SET roadmap_id = excluded.roadmap_id`, group.id, r.id);
    }
  } catch (e) {
    run(`UPDATE agents SET retired_at = ? WHERE id = ?`, now(), inst.id);
    throw e;
  }
  run(`INSERT INTO group_workspaces (id, group_id, root_id, item_id, title, created_at, launched_by) VALUES (?, ?, ?, ?, ?, ?, ?)`, newId(), group.id, inst.id, item, title, now(), agent.id);
  for (const n of repos) bindRepo(inst, n);
  // The launcher reads it like linked work (progress, conversation, documents).
  try { addLink(agent.id, inst.id); } catch (e) { console.error("groupWork: link", e); }
  enqueueTask({
    agentId: inst.id, threadId: dmThreadOf(inst.id)!, source: "agent", title,
    prompt: `[agentbox] Workspace from ${agent.name}, ${isLead ? "the lead of" : "a member of"} #${group.name} (${agent.title})

Title: ${title}

${brief}

You lead this workspace: plan it, delegate and see it through, as you would for the owner. ${agent.name}
oversees it from the group: your reply to this message goes back to them as your first report.${repos.length ? `\n\nRepos for this work: ${repos.join(", ")}.` : ""}`,
    fromAgentId: agent.id, parentTaskId: null, depth: 1,
    input: { author: agent.id, content: `**${title}**\n\n${brief}` },
  });
  changed(group.id);
  return inst;
}

/** What the group lead (and the owner's group page) see: each workspace and where it stands. */
export function workspacesView(groupId: string) {
  const program = programOf(groupId);
  const items = program ? itemsOf(program.id) : [];
  return rowsOf(groupId).map((r) => {
    const root = getAgent(r.root_id);
    const maps = root ? roadmapsOf(root.id).map((m: any) => ({ title: m.title, ...counts(itemsOf(m.id)) })) : [];
    return {
      id: r.id, title: r.title, root_id: r.root_id, item_id: r.item_id, created_at: r.created_at,
      launched_by: launcherOf(r)?.name ?? null,
      question: r.question, step: items.find((i) => i.id === r.item_id)?.status ?? null,
      lead: root ? instanceSummary(root) : null, roadmaps: maps,
    };
  });
}

function describe(groupId: string) {
  const ws = workspacesView(groupId);
  if (!ws.length) return "No workspaces yet.";
  return ws.map((w) => {
    const l = w.lead;
    const state = !l ? "deleted" : l.status === "done" ? "finished" : `${l.status}${l.current ? `, on "${l.current}"` : ""}${l.queued ? `, ${l.queued} queued` : ""}`;
    const maps = w.roadmaps.map((m) => `${m.title} ${m.done}/${m.total}${m.blocked ? ` (${m.blocked} blocked)` : ""}`).join("; ");
    return `- "${w.title}" — ${l?.name ?? "?"} (launched by ${w.launched_by ?? "?"}): ${state}${maps ? ` · roadmap ${maps}` : ""}${w.question ? ` · ASKS YOU: ${w.question}` : ""} (id ${w.root_id})`;
  }).join("\n");
}

/** Instructions or an answer to a workspace's lead, as a task: its reply comes back to the group lead. */
export function messageWorkspace(agent: Agent, taskId: string, ref: string, text: string) {
  const group = memberGroup(agent);
  if (!group) throw new Error(NOT_ALLOWED(groupOfInstance(agent)));
  const row = mustWorkspace(group, ref);
  mustControl(agent, group, row);
  const root = getAgent(row.root_id);
  if (!root || root.retired_at) throw new Error(`"${row.title}" is finished`);
  const body = String(text ?? "").trim();
  if (!body) throw new Error("Say what they should do");
  enqueueTask({
    agentId: root.id, threadId: dmThreadOf(root.id)!, source: "agent", title: `From #${group.name}: ${body.split("\n")[0].slice(0, 80)}`,
    prompt: `[agentbox] From ${agent.name}, ${ledGroup(agent) ? "the lead of" : "a member of"} #${group.name}, who ${row.launched_by === agent.id ? "launched and oversees" : "oversees"} this workspace:\n\n${body}\n\nYour reply goes back to ${agent.name}.`,
    fromAgentId: agent.id, parentTaskId: null, depth: 1,
    input: { author: agent.id, content: body },
  });
  if (row.question) { run(`UPDATE group_workspaces SET question = NULL WHERE id = ?`, row.id); setStep(row, { status: "doing", note: "" }); }
  changed(group.id);
  return root;
}

export function finishWorkspace(agent: Agent, ref: string) {
  const group = memberGroup(agent);
  if (!group) throw new Error(NOT_ALLOWED(groupOfInstance(agent)));
  const row = mustWorkspace(group, ref);
  mustControl(agent, group, row);
  // The launcher finishing its own workspace knows: no "was marked done" report back to it.
  const self = launcherOf(row)?.id === agent.id;
  if (self) quiet.add(row.root_id);
  try { finishTree(row.root_id); } finally { quiet.delete(row.root_id); }
  setStep(row, { status: "done", note: "" });
  changed(group.id);
  return row;
}

/** A member's note in the group: posted as itself, nobody woken. */
export function postToGroup(agent: Agent, text: string) {
  const group = memberGroup(agent);
  if (!group) throw new Error(NOT_ALLOWED(groupOfInstance(agent)));
  const content = String(text ?? "").trim();
  if (!content) throw new Error("Nothing to post");
  const message = { id: newId(), thread_id: group.id, author: agent.id, task_id: null, content, created_at: now() };
  run(`INSERT INTO messages (id, thread_id, author, task_id, content, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    message.id, message.thread_id, message.author, message.task_id, message.content, message.created_at);
  publish({ type: "message.created", message });
  return message;
}

/**
 * ask_owner from inside a workspace a group launched: it goes to the group's lead first, as a task whose
 * reply is the answer (it comes back to the asker as a report). Returns the lead's name, or null when
 * this isn't group work (then it goes to the owner as usual).
 */
export function askGroupLead(agent: Agent, taskId: string, question: string): string | null {
  const row = workspaceOf(agent);
  if (!row) return null;
  const group = getGroup(row.group_id);
  if (!group?.lead_agent_id) return null;
  // The launcher answers first; when its instance is gone, the group lead.
  let lead: Agent | undefined = launcherOf(row);
  if (!lead) { try { lead = groupInstance(group, group.lead_agent_id); } catch { return null; } }
  if (lead.id === agent.id) return null;
  const from = taskRow(taskId);
  const t = enqueueTask({
    agentId: lead.id, threadId: dmThreadOf(lead.id)!, source: "agent", title: `Question from "${row.title}"`,
    prompt: `[agentbox] ${agent.name} (${agent.title}) in the workspace "${row.title}" (one ${lead.id === leadInstanceOf(group)?.id ? "" : "a member of "}#${group.name} launched) needs a decision:

${question}

Answer it yourself if you can: you set this work's direction, so routine and technical calls are yours. Your reply goes
straight back to ${agent.name} as the answer. Only if it's truly the owner's call (spend, a breaking or risky change,
product direction, access) call mcp__team__ask_owner with the context and your recommendation, then reply to
${agent.name} with what to do meanwhile.`,
    fromAgentId: agent.id, parentTaskId: taskId, depth: Math.min((from?.depth ?? 0) + 1, 3),
    input: { author: agent.id, content: `**Question from "${row.title}"**\n\n${question}` },
  });
  run(`UPDATE group_workspaces SET question = ?, question_task = ? WHERE id = ?`, question.slice(0, 500), t.id, row.id);
  setStep(row, { status: "blocked", note: `asks: ${question}`.slice(0, 200) });
  changed(row.group_id);
  return lead.name;
}

// --- what the agents are told ----------------------------------------------------------------------

/** For the group's lead and its crew leads, in the group: how to run workspaces from it (the lead's variant adds oversight). */
export function groupLeadNote(agent: Agent): string {
  const group = memberGroup(agent);
  if (!group) return "";
  const isLead = ledGroup(agent) !== undefined;
  return `## ${isLead ? `You lead #${group.name}` : `You're a crew lead in #${group.name}`}
**You own every workspace you launch until it's finished.** You're accountable for it reaching done: keep it moving (check in when there's
no news, nudge, unblock, re-plan, escalate in the group). Handing the work off doesn't end your job; finishing it does.
The owner sets the direction in #${group.name}; ${isLead ? "you turn it into work and run it" : "you, as a crew lead, can turn it into work and run it"}. When the owner asks for items or
areas to be worked on, give each independent one its own **workspace**: \`mcp__team__launch_workspace\` (a short
title, a complete brief, who leads it from your crew, repos). Each is a step on the group's roadmap, which agentbox
keeps current. Only launch what the owner asked for; at most ${LIMITS.live} live at once for the whole group (the Current state says how many are live now).
- Follow them: \`mcp__team__list_workspaces\`, and \`mcp__team__read_linked_work\` for one's progress or conversation.
- Steer the ones you launched: \`mcp__team__message_workspace\` (their reply comes back to you). Close one that's done with
  \`mcp__team__finish_workspace\`.${isLead ? " As the group's lead you can steer and finish any member's workspace too." : " Other crew leads' workspaces are theirs (and the lead's) to steer."}
- Questions from a workspace you launched come to you first. Decide what you can; only the owner's own calls go to \`mcp__team__ask_owner\`.
- You can't hand work to agents outside #${group.name} (only the owner adds members), nor spawn helper tasks from the group: for crew work, launch a workspace.
- Workspaces report back on their own: when one finishes, goes idle (nothing left running or queued), or its lead's turn fails,
  you get a "Workspace: …" report with the lead's last reply. Check it against what you asked, then steer it
  (\`mcp__team__message_workspace\`) or finish it (\`mcp__team__finish_workspace\`), and tell the group what the owner should know with
  \`mcp__team__post_to_group\`.
- When a workspace raises a setup request, plan or approval, agentbox shows that same card in #${group.name} for the owner. If it's
  missing there, re-show it with \`mcp__team__post_to_group\` (\`card\`: the card's id).
- A "Workspace: … needs …" notice means someone in it is waiting on a setup, a plan decision or an approval (the owner's card stays
  for them). Unblock what you can (\`mcp__team__message_workspace\`); if only the owner can, say so with \`mcp__team__post_to_group\`.
- **You own it.** Following up is your job. After launching or steering a workspace, don't wait in silence: if no report has come in after a
  reasonable time, check it (\`mcp__team__list_workspaces\`, \`mcp__team__read_linked_work\`), nudge it with \`mcp__team__message_workspace\`,
  or escalate with \`mcp__team__post_to_group\` if it's stuck. Set \`mcp__team__schedule_wakeup\` to come back and check, rather than
  waiting. A hung turn, a lost event or a restart sends no report; agentbox also sends a "check-in due" after ${Math.round(CHECKIN_MS / 60000)} min of silence.
- Reports and questions reach you outside the group. Tell the group what the owner should know with
  \`mcp__team__post_to_group\` (a short status, a finished item, a decision you need): not every step.
`;
}

/** How many workspaces the group has live, for the turn's Current state (the group's lead and crew leads). */
export function groupLeadState(agent: Agent): string {
  const group = memberGroup(agent);
  if (!group) return "";
  return `## Live workspaces in #${group.name}\nAt most ${LIMITS.live} live at once for the whole group (now ${rowsOf(group.id).filter(isLive).length}).\n`;
}

/** For everyone working in a workspace a group launched. */
export function workspaceNote(agent: Agent): string {
  const row = workspaceOf(agent);
  if (!row) return "";
  const group = getGroup(row.group_id);
  const by = launcherOf(row);
  const lead = group?.lead_agent_id ? getAgent(group.lead_agent_id) : undefined;
  const who = by?.name ?? lead?.name ?? "the group's lead";
  return `## This workspace comes from #${group?.name ?? "a group"}
"${row.title}" was launched by ${who}, a member of #${group?.name ?? "the group"} (it works for the owner), who oversees this work${lead && by && by.base_agent_id !== group?.lead_agent_id ? `; ${lead.name}, the group's lead, oversees it too` : ""}.
mcp__team__ask_owner reaches ${who} first; they answer, or take it to the owner if it's truly theirs.
`;
}

// --- keeping the roadmap current -------------------------------------------------------------------

// --- telling the launcher when a workspace's work ends ---------------------------------------------

/** How long a workspace must stay quiet before its launcher hears it went idle (a lead woken a moment later cancels it). */
export const IDLE_MS = Number(process.env.AGENTBOX_WS_IDLE_MS ?? 45_000);
const timers = new Map<string, ReturnType<typeof setTimeout>>();
/** Workspaces whose retirement the launcher itself just caused (finish_workspace): it needs no report. */
const quiet = new Set<string>();
export const pendingReports = () => timers.size;
/** Workspaces the owner just stopped along with their group: their stopped turns aren't reported to the launcher (it was stopped too). */
export const muted = new Set<string>();

type T = { id: string; agent_id: string; source: string; from_agent_id: string | null; status: string; result: string | null; error: string | null; title: string };
const TERMINAL = ["done", "failed", "stopped"];
const clip = (s: string, n = 6000) => (s.length > n ? `${s.slice(0, n)}…` : s);

const lastTask = (ids: string[], statuses = TERMINAL) => ids.length ? get<T>(
  `SELECT * FROM tasks WHERE source != 'compact' AND agent_id IN (${ids.map(() => "?").join(",")}) AND status IN (${statuses.map(() => "?").join(",")}) ORDER BY finished_at DESC, rowid DESC LIMIT 1`, ...ids, ...statuses) : undefined;

/** The lead's last reply: its latest finished turn's result. */
const lastReply = (rootId: string) => {
  const t = lastTask([rootId], ["done"]);
  return (t?.result ?? "").trim() || "(no reply yet)";
};

function mapsLine(rootId: string) {
  const maps = roadmapsOf(rootId).map((m: any) => ({ title: m.title, ...counts(itemsOf(m.id)) }));
  if (!maps.length) return "The workspace has no roadmap.";
  const complete = maps.every((m) => m.total > 0 && m.done === m.total);
  return `Roadmap ${complete ? "complete" : "not complete"}: ${maps.map((m) => `${m.title} ${m.done}/${m.total}${m.blocked ? ` (${m.blocked} blocked)` : ""}`).join("; ")}.`;
}

/** Send the launcher (the group lead when it's gone) a report card as its next turn. */
function reportToLauncher(row: Row, kind: "finished" | "idle" | "failed", body: string) {
  const to = launcherOf(row);
  const thread = to ? dmThreadOf(to.id) : null;
  if (!to || !thread) return;
  const group = getGroup(row.group_id);
  const head = kind === "finished" ? `Workspace "${row.title}" was marked done.`
    : kind === "idle" ? `Workspace "${row.title}" went idle: nothing in it is running or queued.`
    : `Workspace "${row.title}": its lead's turn did not complete.`;
  const text = `${head}\n\n${body}`;
  enqueueTask({
    agentId: to.id, threadId: thread, source: "result", title: `Workspace: ${row.title} — ${kind}`,
    prompt: `[agentbox] ${text}\n\nYou launched this workspace${group ? ` from #${group.name}` : ""}. Check what it did against the brief, then steer it (message_workspace) or finish it (finish_workspace) if it's done,
and tell the group what the owner should know with post_to_group. Don't repeat the report; say what matters.`,
    fromAgentId: null, parentTaskId: null, depth: 0,
    input: { author: row.root_id, content: `**Workspace: ${row.title} — ${kind}**\n\n${text}` },
  });
}

/** A turn the launcher started (first brief, message_workspace) already reports back by itself (team.ts returnResult). */
const launcherTurn = (t: T, row: Row) => t.source === "agent" && !!t.from_agent_id && t.from_agent_id === launcherOf(row)?.id;

/**
 * Decide whether the workspace's launcher hears something now. Called once the workspace has been quiet for IDLE_MS
 * (and directly by tests). Each ending is reported once: group_workspaces.last_notified_task holds the task it was for.
 */
export function settleWorkspace(rootId: string) {
  timers.delete(rootId);
  const row = get<Row & { last_notified_task: string | null }>(`SELECT * FROM group_workspaces WHERE root_id = ?`, rootId);
  const root = row ? getAgent(rootId) : undefined;
  if (!row || !root || root.retired_at) return;
  const tree = instanceTree(rootId).filter((a) => !a.retired_at).map((a) => a.id);
  const rootLast = lastTask([rootId]);
  let kind: "idle" | "failed" | null = null;
  let key: T | undefined;
  if (rootLast && rootLast.status !== "done" && !openTasksOf(rootId).length) { kind = "failed"; key = rootLast; }
  else if (!tree.some((id) => openTasksOf(id).length)) { kind = "idle"; key = lastTask(tree); }
  if (!kind || !key || key.id === row.last_notified_task) return;
  run(`UPDATE group_workspaces SET last_notified_task = ? WHERE id = ?`, key.id, row.id);
  if (muted.has(rootId)) { if (key.status === "stopped") return; muted.delete(rootId); }
  if (launcherTurn(key, row)) return;
  const outcome = key.status === "done" ? "" : `\nLast turn ${key.status === "stopped" ? "was stopped" : "failed"}: "${key.title}"${key.error ? ` (${clip(key.error, 500)})` : ""}.\n`;
  const reply = kind === "failed" ? `${outcome}${(key.result ?? "").trim() ? `\nIts partial reply:\n\n${clip(key.result!.trim())}\n` : ""}`
    : `${outcome}\n${root.name}'s last reply:\n\n${clip(lastReply(rootId))}\n`;
  reportToLauncher(row, kind, `${reply}\n${mapsLine(rootId)}`);
}

/**
 * After a restart the debounce timers are gone: settle every live workspace whose last task ended recently (settleWorkspace
 * skips anything already reported, or still busy). Older ones are left alone, so a first start doesn't flood launchers.
 */
export function sweepWorkspaces(sinceMs = 6 * 3600_000) {
  const cutoff = new Date(Date.now() - sinceMs).toISOString();
  for (const row of all<Row>(`SELECT * FROM group_workspaces`)) {
    if (!isLive(row)) continue;
    const ids = instanceTree(row.root_id).filter((a) => !a.retired_at).map((a) => a.id);
    const last = lastTask(ids);
    if (!last || (get<{ f: string | null }>(`SELECT finished_at f FROM tasks WHERE id = ?`, last.id)?.f ?? "") < cutoff) continue;
    try { settleWorkspace(row.root_id); } catch (e) { console.error("groupWork: sweep", e); }
  }
}
setTimeout(() => sweepWorkspaces(), 5_000).unref?.();

// --- the backstop: a check-in when a workspace has been silent too long ------------------------------
// A hung turn, a task that never starts or a lost event raises no event, so the launcher would wait forever. The system
// guarantees the interval: every CHECKIN_EVERY_MS (and at startup) live workspaces silent for CHECKIN_MS get one check-in.

/** How long a workspace may stay silent toward its launcher before it gets a "check-in due" (env only, no UI). */
export const CHECKIN_MS = Number(process.env.AGENTBOX_WS_CHECKIN_MS ?? 2 * 3600_000);
const CHECKIN_EVERY_MS = Number(process.env.AGENTBOX_WS_CHECKIN_TICK_MS ?? 15 * 60_000);
/** A turn running longer than this, or a task queued longer than QUEUED_STALL_MS with its agent idle, is flagged as a likely stall. */
export const RUNNING_STALL_MS = 60 * 60_000;
export const QUEUED_STALL_MS = 15 * 60_000;

const mins = (ms: number) => ms >= 90 * 60_000 ? `${(ms / 3600_000).toFixed(1)} h` : `${Math.max(1, Math.round(ms / 60_000))} min`;

/** The last time the launcher heard from, or spoke to, the workspace: its launch, a report or notice to the launcher, a launcher turn into it (and its reply). */
function lastContact(row: Row, launcher: Agent): string {
  const t = get<{ at: string | null }>(
    `SELECT MAX(x) at FROM (
       SELECT created_at x FROM tasks WHERE agent_id = ? AND source = 'result' AND title LIKE ?
       UNION ALL SELECT MAX(created_at, COALESCE(finished_at, '')) FROM tasks WHERE agent_id = ? AND from_agent_id = ?
       UNION ALL SELECT MAX(created_at, COALESCE(finished_at, '')) FROM tasks WHERE agent_id = ? AND from_agent_id = ? AND source = 'agent'
     )`, launcher.id, `Workspace: ${row.title.replace(/[%_\\]/g, "")}%`, row.root_id, launcher.id, launcher.id, row.root_id)?.at;
  return [row.created_at, (row as any).last_checkin_at, t].filter(Boolean).sort().pop() as string;
}

/** What describeWorkspaces knows about one workspace, plus the stalls worth flagging. */
function checkinBody(row: Row, root: Agent, nowMs: number) {
  const s = instanceSummary(root);
  const tree = instanceTree(root.id).filter((a) => !a.retired_at);
  const open = tree.flatMap((a) => all<{ id: string; title: string; status: string; created_at: string; started_at: string | null }>(
    `SELECT id, title, status, created_at, started_at FROM tasks WHERE agent_id = ? AND status IN ('running', 'queued') ORDER BY created_at`, a.id).map((t) => ({ ...t, by: a })));
  const age = (iso: string | null) => nowMs - new Date(iso ?? nowMs).getTime();
  const running = open.filter((t) => t.status === "running");
  const queued = open.filter((t) => t.status === "queued");
  const stalls: string[] = [];
  const held = isGroupPaused(row.group_id); // paused: nothing is meant to run, so nothing is stalled
  if (!held) for (const t of running) if (age(t.started_at ?? t.created_at) > RUNNING_STALL_MS) stalls.push(`${t.by.name}'s turn "${t.title}" has been running for ${mins(age(t.started_at ?? t.created_at))}, far longer than usual: it may be hung.`);
  if (!held) for (const t of queued) if (age(t.created_at) > QUEUED_STALL_MS && !running.some((r) => r.by.id === t.by.id)) stalls.push(`${t.by.name}'s task "${t.title}" has been queued for ${mins(age(t.created_at))} and ${t.by.name} is not running anything: it isn't starting.`);
  const maps = roadmapsOf(root.id).map((m: any) => counts(itemsOf(m.id)));
  if (!held && !open.length && maps.some((m) => m.total > 0 && m.done < m.total)) stalls.push("Nothing is running or queued, but the workspace roadmap is not complete: its lead may be waiting for something nobody is doing.");
  const lines = [
    `Lead ${root.name}: ${s.status}${s.current ? `, on "${s.current}"` : ""}.`,
    running.length ? `Running: ${running.map((t) => `"${t.title}" (${t.by.name}, ${mins(age(t.started_at ?? t.created_at))})`).join("; ")}.` : "Nothing running.",
    queued.length ? `Queued, not started: ${queued.map((t) => `"${t.title}" (${t.by.name}, ${mins(age(t.created_at))})`).join("; ")}.` : "Nothing queued.",
    mapsLine(root.id),
    `${root.name}'s last reply:\n\n${clip(lastReply(root.id), 3000)}`,
  ];
  return { stalls, text: `${stalls.length ? `LIKELY STALL:\n${stalls.map((x) => `- ${x}`).join("\n")}\n\n` : "No stall signs.\n\n"}${lines.join("\n")}` };
}

/**
 * Send one check-in per silent live workspace. Once per CHECKIN_MS per workspace (last_checkin_at is persisted, and any
 * report or launcher exchange restarts the clock), so a restart can't double-send. Finished workspaces get none.
 */
export function checkinWorkspaces(nowMs = Date.now(), intervalMs = CHECKIN_MS) {
  for (const row of all<Row>(`SELECT * FROM group_workspaces`)) {
    try {
      const root = getAgent(row.root_id);
      const to = launcherOf(row);
      const thread = to ? dmThreadOf(to.id) : null;
      if (!root || root.retired_at || !to || !thread || isGroupPaused(row.group_id)) continue;
      if (nowMs - new Date(lastContact(row, to)).getTime() < intervalMs) continue;
      run(`UPDATE group_workspaces SET last_checkin_at = ? WHERE id = ?`, new Date(nowMs).toISOString(), row.id);
      const b = checkinBody(row, root, nowMs);
      const group = getGroup(row.group_id);
      const text = `Workspace "${row.title}": check-in due. You've had no report from it, and no exchange with it, for ${mins(intervalMs)}.\n\n${b.text}`;
      enqueueTask({
        agentId: to.id, threadId: thread, source: "result", title: `Workspace: ${row.title} — check-in due`,
        prompt: `[agentbox] ${text}\n\nYou launched this workspace${group ? ` from #${group.name}` : ""}: following up is your job. If it's fine, say nothing more than needed and set a wake-up (schedule_wakeup) to check again. If it looks stuck, read it (read_linked_work),
nudge it (message_workspace), or tell the group (post_to_group) if only the owner can unblock it.`,
        fromAgentId: null, parentTaskId: null, depth: 0,
        input: { author: row.root_id, content: `**Workspace: ${row.title} — check-in due**\n\n${text}` },
      });
    } catch (e) { console.error("groupWork: check-in", e); }
  }
}
setTimeout(() => checkinWorkspaces(), 10_000).unref?.();
setInterval(() => checkinWorkspaces(), CHECKIN_EVERY_MS).unref?.();

function workspaceEnded(t: T) {
  const a = getAgent(t.agent_id);
  if (!a?.base_agent_id) return;
  const row = workspaceOf(a);
  if (!row) return;
  clearTimeout(timers.get(row.root_id));
  const timer = setTimeout(() => { try { settleWorkspace(row.root_id); } catch (e) { console.error("groupWork: report", e); } }, IDLE_MS);
  timer.unref?.();
  timers.set(row.root_id, timer);
}

// --- telling the launcher a workspace needs something from someone else ------------------------------
// Extra notices only: the owner's card stays where it is and nothing is resolved here. ask_owner is not covered
// (askGroupLead already sends the launcher that question). Reviews (the owner's feedback to the lead) and
// integration cards (the owner's own setup chats) have no workspace agent waiting, so they raise no notice.

type Need = { kind: "setup" | "plan" | "approval"; card: string; by: Agent; what: string; link: string; can: string; owner: string };

const CARD_AUTHOR = { setup: "setup_request", plan: "plan", approval: "approval" } as const;

/**
 * Show a workspace's card in its group's chat: a short "from workspace" note, then a card message holding the SAME card id,
 * so the owner decides it there and that one card resolves everywhere. Nobody is woken (plain inserts, like post_to_group).
 * Once per card per workspace, unless forced (the launcher re-showing it).
 */
const SHORT = { setup: "a setup request", plan: "a plan decision", approval: "an approval" } as const;
function mirrorCard(row: Row, kind: Need["kind"], card: string, what: string, force = false) {
  const key = `card:${kind}:${card}:${row.root_id}`;
  if (!force && get(`SELECT 1 FROM workspace_notices WHERE key = ?`, key)) return false;
  run(`INSERT OR REPLACE INTO workspace_notices (key, kind, launcher_id, title, created_at, resolved_at) VALUES (?, 'card', '', ?, ?, ?)`, key, what.slice(0, 200), now(), now());
  for (const [author, content] of [["system", `Workspace [${row.title.replace(/[\[\]()]/g, " ").replace(/\s+/g, " ").trim()}](#/work/${row.root_id}) needs you: ${SHORT[kind]}`], [CARD_AUTHOR[kind], card]] as const) {
    const message = { id: newId(), thread_id: row.group_id, author, task_id: null, content, created_at: now() };
    run(`INSERT INTO messages (id, thread_id, author, task_id, content, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      message.id, message.thread_id, message.author, message.task_id, message.content, message.created_at);
    publish({ type: "message.created", message });
  }
  return true;
}

/** The workspaces a card belongs to (its requester, or the setup request an approval was proposed for). */
function cardWorkspaces(kind: Need["kind"], id: string): { row: Row; what: string }[] {
  const ids: string[] = []; let what = "";
  if (kind === "plan") {
    const p = get<any>(`SELECT instance_id, title FROM plans WHERE id = ?`, id);
    if (p) { ids.push(p.instance_id); what = `a plan, "${p.title}"`; }
  } else if (kind === "setup") {
    const r = get<any>(`SELECT requester_id, title FROM setup_requests WHERE id = ?`, id);
    if (r) { ids.push(r.requester_id, ...all<{ instance_id: string }>(`SELECT instance_id FROM setup_request_waiters WHERE request_id = ?`, id).map((w) => w.instance_id)); what = `a setup request, "${r.title}"`; }
  } else {
    const a = get<any>(`SELECT proposed_by, title FROM approvals WHERE id = ?`, id);
    if (a) {
      for (const r of all<{ id: string; requester_id: string | null }>(`SELECT id, requester_id FROM setup_requests WHERE setup_instance_id = ?`, a.proposed_by)) {
        ids.push(r.requester_id as string, ...all<{ instance_id: string }>(`SELECT instance_id FROM setup_request_waiters WHERE request_id = ?`, r.id).map((w) => w.instance_id));
      }
      what = `an approval, "${a.title}"`;
    }
  }
  const rows = new Map<string, Row>();
  for (const i of ids.filter(Boolean)) { const by = getAgent(i); const row = by ? workspaceOf(by) : undefined; if (row) rows.set(row.id, row); }
  return [...rows.values()].map((row) => ({ row, what }));
}

/** show_card on post_to_group: re-show a card from one of the workspaces this agent steers (its own, or any for the group lead). */
export function showCardInGroup(agent: Agent, cardId: string) {
  const group = memberGroup(agent);
  if (!group) throw new Error(NOT_ALLOWED(groupOfInstance(agent)));
  const id = String(cardId ?? "").trim();
  for (const kind of ["setup", "plan", "approval"] as const) {
    const hits = cardWorkspaces(kind, id).filter((h) => h.row.group_id === group.id);
    if (!hits.length && !cardWorkspaces(kind, id).length) continue;
    const mine = hits.filter((h) => ledGroup(agent)?.id === group.id || h.row.launched_by === agent.id);
    if (!mine.length) throw new Error(`That card isn't from a workspace you launched in #${group.name}${hits.length ? ` (it's from "${hits[0].row.title}", launched by ${launcherOf(hits[0].row)?.name ?? "another member"})` : ""}.`);
    mirrorCard(mine[0].row, kind, id, mine[0].what, true);
    return `Showed it in #${group.name}.`;
  }
  throw new Error(`No setup request, plan or approval card with id "${id}" from your workspaces.`);
}

/** Tell the launcher once per card (and workspace) that one of its workspace's instances is waiting on someone. */
function needNotice(n: Need) {
  const row = workspaceOf(n.by);
  if (!row) return;
  mirrorCard(row, n.kind, n.card, n.what);
  const key = `${n.kind}:${n.card}:${row.root_id}`;
  const to = launcherOf(row);
  const thread = to ? dmThreadOf(to.id) : null;
  if (!to || !thread || get(`SELECT 1 FROM workspace_notices WHERE key = ?`, key)) return;
  const title = `Workspace: ${row.title} — needs ${n.kind === "setup" ? "setup" : n.kind === "plan" ? "plan approval" : "an approval"}`;
  run(`INSERT INTO workspace_notices (key, kind, launcher_id, title, created_at) VALUES (?, ?, ?, ?, ?)`, key, n.kind, to.id, n.what.slice(0, 200), now());
  const text = `${n.by.name} (${n.by.title}) in workspace "${row.title}" is waiting: ${n.what}\nWhere: ${n.link} (the workspace room: #/work/${row.root_id}).\n\nYou can: ${n.can}\nOnly the owner can: ${n.owner}\nThe owner's card stays as it is; this is an extra heads-up.`;
  enqueueTask({
    agentId: to.id, threadId: thread, source: "result", title,
    prompt: `[agentbox] ${text}\n\nUnblock what you can (message_workspace to change course or answer). If it's the owner's call, tell the group with post_to_group so they see it. Don't wait on it.`,
    fromAgentId: null, parentTaskId: null, depth: 0,
    input: { author: n.by.id, content: `**${title}**\n\n${text}` },
  });
}

/** A card the launcher was told about is decided: a short follow-up (nothing if it was never told, or already told). */
function needResolved(kind: Need["kind"], card: string, outcome: string) {
  // Approved or completed is the owner's own act (only they approve plans and approvals or start a setup): no noise for the
  // launcher. Declined, cancelled, failed, sent back or replaced may need steering, so those are told.
  const ownerDone = outcome === "approved" || outcome === "done";
  for (const n of all<{ key: string; launcher_id: string; title: string }>(`SELECT * FROM workspace_notices WHERE kind = ? AND key LIKE ? AND resolved_at IS NULL`, kind, `${kind}:${card}:%`)) {
    run(`UPDATE workspace_notices SET resolved_at = ? WHERE key = ?`, now(), n.key);
    if (ownerDone) continue;
    const to = getAgent(n.launcher_id);
    const thread = to && !to.retired_at ? dmThreadOf(to.id) : null;
    if (!to || !thread) continue;
    const text = `What you were told about is settled: ${n.title.split("\n")[0]} — ${outcome}.`;
    enqueueTask({ agentId: to.id, threadId: thread, source: "result", title: `Workspace: ${kind} ${outcome}`, prompt: `[agentbox] ${text}\nNothing for you to do unless you were holding the workspace for it.`, fromAgentId: null, parentTaskId: null, depth: 0, input: { author: "system", content: text } });
  }
}

const SETUP_OPEN = ["pending", "in_progress"];
function onSetupRequest(r: any) {
  if (!r?.id) return;
  if (r.status === "pending") {
    const who = [r.requester_id, ...(r.waiters ?? []).map((w: any) => w.instance_id)].filter(Boolean) as string[];
    for (const id of new Set(who)) {
      const by = getAgent(id);
      if (!by) continue;
      needNotice({
        kind: "setup", card: r.id, by, what: `a setup request, "${String(r.title).slice(0, 120)}"${r.why ? `: ${String(r.why).slice(0, 300)}` : ""}`,
        link: `setup request card in ${by.name}'s conversation`,
        can: "carry on with other parts of the workspace, or change the approach so it doesn't need this.",
        owner: "start the setup (accounts, logins, tools, access): the setup agent only runs once they approve the card.",
      });
    }
  } else if (!SETUP_OPEN.includes(r.status)) needResolved("setup", r.id, r.status === "done" ? "done" : r.status);
}

function onPlan(p: any) {
  if (!p?.id) return;
  if (p.status === "pending" && !p.reviewer_id) {
    const by = getAgent(p.instance_id);
    if (by) needNotice({
      kind: "plan", card: p.id, by, what: `its plan "${String(p.title).slice(0, 120)}" (v${p.version}) is waiting for the owner's decision before any work starts`,
      link: `plan card in ${by.name}'s conversation`,
      can: "nothing needs deciding for it; you can tell the group it is waiting.",
      owner: "approve, ask for changes, or reject the plan: no agent can.",
    });
  } else if (p.status !== "pending" && p.status !== "shared") needResolved("plan", p.id, p.status === "changes" ? "sent back for changes" : p.status);
}

/** An approval card comes from the setup agent: it reaches the workspaces whose setup requests that session is working. */
function onApproval(a: any) {
  if (!a?.id) return;
  if (a.status !== "pending") { needResolved("approval", a.id, a.status); return; }
  const reqs = all<{ id: string; requester_id: string | null }>(`SELECT id, requester_id FROM setup_requests WHERE setup_instance_id = ? AND status = 'in_progress'`, a.proposed_by);
  for (const r of reqs) {
    const ids = new Set([r.requester_id, ...all<{ instance_id: string }>(`SELECT instance_id FROM setup_request_waiters WHERE request_id = ?`, r.id).map((w) => w.instance_id)].filter(Boolean) as string[]);
    for (const id of ids) {
      const by = getAgent(id);
      if (by) needNotice({
        kind: "approval", card: a.id, by, what: `an approval card from the setup agent, "${String(a.title).slice(0, 120)}", for the setup ${by.name} asked for`,
        link: "approval card in the setup agent's conversation",
        can: "keep the workspace moving on other work.",
        owner: "approve or reject the card: nothing is applied until they do.",
      });
    }
  }
}

subscribe((e) => {
  try {
    if (e.type === "setup_request.updated") onSetupRequest((e as any).request);
    else if (e.type === "plan.updated") onPlan(e.plan);
    else if (e.type === "approval.updated") onApproval(e.approval);
  } catch (err) { console.error("groupWork: notice", err); }
  if (e.type === "task.updated" && TERMINAL.includes(e.task?.status)) workspaceEnded(e.task);
  // A workspace finished (marked done by the owner, or by the group lead): its step is done.
  if (e.type === "agent.retired") {
    const row = get<Row>(`SELECT * FROM group_workspaces WHERE root_id = ?`, e.agentId);
    if (row) {
      setStep(row, { status: "done", note: "" });
      clearTimeout(timers.get(row.root_id)); timers.delete(row.root_id);
      if (!quiet.has(row.root_id)) {
        try { reportToLauncher(row, "finished", `The lead's last reply:\n\n${clip(lastReply(row.root_id))}\n\n${mapsLine(row.root_id)}`); } catch (err) { console.error("groupWork: report", err); }
      }
      // The launcher's (and the lead's) reading link frees up for the next workspace (links are capped).
      const g = getGroup(row.group_id);
      const holders = [row.launched_by ? getAgent(row.launched_by) : undefined, g ? leadInstanceOf(g) : undefined].filter((a): a is Agent => !!a);
      for (const lead of holders) for (const l of linksOf(lead.id).links.filter((l) => l.work.id === row.root_id && !l.via_group && !l.via_department)) { try { removeLink(l.id); } catch { /* already gone */ } }
      changed(row.group_id);
    }
  }
  // The group lead answered a workspace's question: unblock its step.
  if (e.type === "task.updated" && ["done", "failed", "stopped"].includes(e.task?.status)) {
    const row = get<Row>(`SELECT * FROM group_workspaces WHERE question_task = ?`, e.task.id);
    if (row) {
      run(`UPDATE group_workspaces SET question = NULL, question_task = NULL WHERE id = ?`, row.id);
      setStep(row, { status: "doing", note: "" });
      changed(row.group_id);
    }
  }
});

export function registerGroupWorkRoutes(app: FastifyInstance) {
  app.get("/api/groups/:id/workspaces", async (req) => {
    const group = getGroup((req.params as any).id);
    if (!group) throw httpError(404, "No such group");
    const lead = group.lead_agent_id
      ? listAgents().find((a) => a.base_agent_id === group.lead_agent_id && a.created_by === `group:${group.id}`) : undefined;
    const program = programOf(group.id);
    return { lead_instance_id: program ? getRoadmap(program.id)!.root_id : lead?.id ?? null, workspaces: workspacesView(group.id) };
  });
}

export { describe as describeWorkspaces };
