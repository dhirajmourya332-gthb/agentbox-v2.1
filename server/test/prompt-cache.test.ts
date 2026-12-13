/**
 * The system prompt stays byte-identical between turns (so the prompt cache holds); what changes goes in the turn's Current state.
 * In-process against a throwaway database.
 *
 *   node --disable-warning=ExperimentalWarning --import tsx --test test/prompt-cache.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentbox-roadmaps-")));
const dirs = Object.fromEntries(["data", "agents", "work", "skills", "team", "secrets", "integrations"].map((d) => {
  fs.mkdirSync(path.join(tmp, d), { recursive: true });
  return [d, path.join(tmp, d)];
}));
const configFile = path.join(tmp, "config.yaml");
fs.writeFileSync(configFile, `host: lima\naccess: ssh-tunnel\nuser: ${os.userInfo().username}\npaths: { data: ${dirs.data}, work: ${dirs.work}, agents: ${dirs.agents}, skills: ${dirs.skills}, team: ${dirs.team}, secrets: ${dirs.secrets}, integrations: ${dirs.integrations} }\n`);
Object.assign(process.env, {
  AGENTBOX_CONFIG: configFile, AGENTBOX_DATA: dirs.data, AGENTBOX_AGENTS: dirs.agents, AGENTBOX_WORK: dirs.work, AGENTBOX_SKILLS: dirs.skills,
  AGENTBOX_TEAM: dirs.team, AGENTBOX_SECRETS: dirs.secrets, AGENTBOX_INTEGRATIONS: dirs.integrations, AGENTBOX_CLI: "/nonexistent/agentbox",
  AGENTBOX_PROGRESS_TICK_MS: "3600000", NO_COLOR: "1",
});

const { run, get, newId, now } = await import("../src/db.ts");
const { subscribe } = await import("../src/bus.ts");
const { setPaused } = await import("../src/control.ts");
setPaused(true);
const A = await import("../src/agents.ts");
const RU = await import("../src/runner.ts");
const TM = await import("../src/team.ts");
const RM = await import("../src/roadmaps.ts");
const S = await import("../src/setup.ts");
const { registerReviewRoutes } = await import("../src/reviewRoutes.ts");
const Fastify = (await import("fastify")).default;
after(() => fs.rmSync(tmp, { recursive: true, force: true }));


const mk = (name: string, scale = false) => {
  const a = A.createAgent({ name, title: name, summary: name, model: "sonnet", instructions: `# ${name}\n`, interview: {} });
  if (scale) run(`UPDATE agents SET can_scale = 1 WHERE id = ?`, a.id);
  return A.getAgent(a.id)!;
};
const lead = mk("tech-lead", true);
const coder = mk("coder");
const fakeTask = (agentId: string, status = "done") => {
  const id = newId();
  run(`INSERT INTO tasks (id, agent_id, thread_id, source, title, prompt, status, created_at) VALUES (?, ?, ?, 'user', 't', 'p', ?, ?)`, id, agentId, A.dmThreadOf(agentId), status, now());
  return id;
};
const call = async (tools: any[], name: string, args: any) => tools.find((x: any) => x.name === name).handler(args, {}) as Promise<{ content: { text: string }[]; isError?: boolean }>;
const system = (a: any) => RU.instructionLayers(a).map((l) => l.text).filter(Boolean).join("\n\n");

const STEPS = [
  { id: "spec", title: "Spec", phase: "Plan" },
  { id: "schema", title: "Schema", phase: "Build", after: ["spec"] },
  { id: "api", title: "API endpoints", phase: "Build", after: ["schema"], owner: "coder#1" },
  { id: "ui", title: "Settings page", phase: "Build", after: ["spec"] },
  { id: "ship", title: "Release", phase: "Ship", after: ["api", "ui"] },
];

test("the system prompt is byte-identical across turns; roadmap and live-task changes show up in the state block", async () => {
  const t = A.spawnInstance(lead.id, { label: "Stable work", createdBy: "owner", asLead: true });
  const tools = TM.teamTools(t, fakeTask(t.id));
  await call(tools, "roadmap_create", { title: "Rollout", items: STEPS });
  const sys1 = system(t);
  const state1 = RU.stateBlock(t);
  assert.match(state1, /^# Current state/);
  assert.match(state1, /\[ \] api: API endpoints \(coder#1\)/);

  // Next turn: a step moves on, a helper starts working (a live task for the roster), time passes.
  await call(tools, "roadmap_update", { roadmap: RM.roadmapsOf(t.id)[0].id, items: [{ id: "spec", status: "done" }, { id: "schema", status: "doing" }] });
  const helper = A.spawnInstance(coder.id, { label: "API endpoints", createdBy: t.id, parentInstanceId: t.id } as any);
  fakeTask(helper.id, "running");
  const sys2 = system(t);
  const state2 = RU.stateBlock(t);
  assert.equal(Buffer.from(sys2).compare(Buffer.from(sys1)), 0, "system prompt unchanged");
  assert.notEqual(state2, state1);
  assert.match(state2, /1 of 5 done, 1 in progress/);
  assert.match(state2, /\[>\] schema: Schema/);
  assert.ok(!sys2.includes("schema: Schema") && !state2.includes("spec: Spec"), "no step lists in the system prompt, none for done steps");
});

test("the roadmap text lists only the open steps, plus 'N of M done'", async () => {
  const t = A.spawnInstance(lead.id, { label: "Trim work", createdBy: "owner", asLead: true });
  const tools = TM.teamTools(t, fakeTask(t.id));
  await call(tools, "roadmap_create", { title: "Trim", items: STEPS });
  const id = RM.roadmapsOf(t.id)[0].id;
  await call(tools, "roadmap_update", { roadmap: id, items: [{ id: "spec", status: "done" }, { id: "schema", status: "done" }, { id: "ui", status: "skipped" }, { id: "api", status: "blocked", note: "waiting on keys" }] });
  const note = RM.roadmapNote(t);
  assert.match(note, new RegExp(`\\*\\*Trim\\*\\* \\(id ${id}\\): 2 of 5 done, 1 skipped, 1 blocked`));
  assert.match(note, /\[!\] api: API endpoints \(coder#1\) — blocked: waiting on keys/);
  assert.match(note, /\[ \] ship: Release/);
  assert.ok(!/spec: Spec|schema: Schema|ui: Settings/.test(note));
  assert.match(RM.roadmapRules(t), /Roadmaps of this work[\s\S]*roadmap_update/);
});

test("scaleNote is only for agents that can delegate", () => {
  assert.match(system(A.spawnInstance(lead.id, { label: "Lead", createdBy: "owner", asLead: true })), /You orchestrate; you don't do hands-on work/);
  assert.ok(!/You orchestrate/.test(system(A.spawnInstance(coder.id, { label: "Impl", createdBy: "owner" }))));
});

test("sizes (informational)", () => {
  const l = A.spawnInstance(lead.id, { label: "Size lead", createdBy: "owner", asLead: true });
  const c = A.spawnInstance(coder.id, { label: "Size coder", createdBy: "owner" });
  console.log(`# system prompt bytes: lead ${Buffer.byteLength(system(l))}, coder ${Buffer.byteLength(system(c))}; state: lead ${Buffer.byteLength(RU.stateBlock(l))}, coder ${Buffer.byteLength(RU.stateBlock(c))}`);
});
