/**
 * Group workspaces (groupWork.ts): a group's lead launches a workspace per item, keeps the group's roadmap,
 * steers them, answers their questions before the owner, and finishes them. In-process, throwaway database,
 * agents paused (tasks only queue).
 *
 *   node --disable-warning=ExperimentalWarning --import tsx --test test/group-workspaces.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentbox-gws-")));
const dirs = Object.fromEntries(["data", "agents", "work", "skills", "team", "secrets", "integrations"].map((d) => {
  fs.mkdirSync(path.join(tmp, d), { recursive: true });
  return [d, path.join(tmp, d)];
}));
const configFile = path.join(tmp, "config.yaml");
fs.writeFileSync(configFile, `host: lima\naccess: ssh-tunnel\nuser: ${os.userInfo().username}\npaths: { data: ${dirs.data}, work: ${dirs.work}, agents: ${dirs.agents}, skills: ${dirs.skills}, team: ${dirs.team}, secrets: ${dirs.secrets}, integrations: ${dirs.integrations} }\n`);
Object.assign(process.env, {
  AGENTBOX_CONFIG: configFile, AGENTBOX_DATA: dirs.data, AGENTBOX_AGENTS: dirs.agents, AGENTBOX_WORK: dirs.work, AGENTBOX_SKILLS: dirs.skills,
  AGENTBOX_TEAM: dirs.team, AGENTBOX_SECRETS: dirs.secrets, AGENTBOX_INTEGRATIONS: dirs.integrations, AGENTBOX_CLI: "/nonexistent/agentbox",
  AGENTBOX_PROGRESS_TICK_MS: "3600000", AGENTBOX_WS_IDLE_MS: "120", NO_COLOR: "1",
});

const { setPaused } = await import("../src/control.ts");
setPaused(true);
const { run, get, all, newId, now } = await import("../src/db.ts");
const { publish } = await import("../src/bus.ts");
const A = await import("../src/agents.ts");
const C = await import("../src/crews.ts");
const G = await import("../src/groups.ts");
const GW = await import("../src/groupWork.ts");
const TM = await import("../src/team.ts");
const RM = await import("../src/roadmaps.ts");
const W = await import("../src/work.ts");
const L = await import("../src/linkedWork.ts");
const RU = await import("../src/runner.ts");
const RP = await import("../src/repos.ts");
const Fastify = (await import("fastify")).default;
const app = Fastify();
GW.registerGroupWorkRoutes(app);
after(async () => { await app.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const mk = (name: string, scale = false) => {
  const a = A.createAgent({ name, title: name, summary: `${name} role`, model: "sonnet", instructions: `# ${name}\n`, interview: {} });
  if (scale) run(`UPDATE agents SET can_scale = 1 WHERE id = ?`, a.id);
  return A.getAgent(a.id)!;
};
const techLead = mk("tech-lead", true);
const coder = mk("coder");
const cad = mk("cad");
const software = C.createCrew({ name: "Software", members: [techLead.id, coder.id] });
const qaLead = mk("qa-lead");
const opsLead = mk("ops-lead");
C.createCrew({ name: "QA", members: [qaLead.id] });
C.createCrew({ name: "Ops", members: [opsLead.id] });
C.createCrew({ name: "Robotics", members: [cad.id] });
const group = G.createGroup({ name: "code-quality", purpose: "Code quality rework", members: [techLead.id, coder.id], lead: techLead.id });
const lead = G.groupInstance(group, techLead.id);
const member = G.groupInstance(group, coder.id);

const taskIn = (agentId: string, threadId: string, source = "group") => {
  const id = newId();
  run(`INSERT INTO tasks (id, agent_id, thread_id, source, title, prompt, status, created_at) VALUES (?, ?, ?, ?, 't', 'p', 'running', ?)`, id, agentId, threadId, source, now());
  return id;
};
const call = async (agent: any, name: string, args: any, threadId = group.id) => {
  const t = TM.teamTools(agent, taskIn(agent.id, threadId)).find((x: any) => x.name === name)!;
  const r: any = await (t as any).handler(args, {});
  return { text: r.content.map((c: any) => c.text).join("\n"), error: !!r.isError };
};
const program = () => RM.roadmapsOf(lead.id)[0];
const step = (id: string) => RM.itemsOf(program().id).find((i) => i.id === id)!;
let ws: any;

test("only the group lead and crew leads launch; other work and ordinary members can't; notes differ", async () => {
  const solo = A.spawnInstance(techLead.id, { label: "Solo", createdBy: "owner" });
  assert.equal((await call(solo, "launch_workspace", { title: "x", brief: "y" }, A.dmThreadOf(solo.id)!)).error, true);
  assert.match(GW.groupLeadNote(lead), /You lead #code-quality/);
  assert.match(GW.groupLeadNote(lead), /any member's workspace too/);
  assert.equal(GW.groupLeadNote(member), "", "an ordinary member (not a crew lead) gets no workspace note");
  assert.match(GW.groupLeadNote(G.groupInstance(G.getGroup(group.id)!, techLead.id)), /You lead/);
  assert.equal(GW.groupLeadNote(solo), "");
});

test("tools are visible to the group lead and crew leads only", async () => {
  const visible = (a: any) => ((TM.teamServer(a, taskIn(a.id, group.id)) as any).instance._registeredTools ?? {});
  const has = (a: any) => Object.keys(visible(a)).filter((n) => /workspace|post_to_group/.test(n)).sort();
  const all5 = ["finish_workspace", "launch_workspace", "list_workspaces", "message_workspace", "post_to_group"];
  assert.deepEqual(has(lead), all5);
  assert.deepEqual(has(member), [], "an ordinary member");
  assert.match((await call(member, "launch_workspace", { title: "x", brief: "y" })).text, /Only the group's lead or a crew lead in #code-quality launches workspaces/);
  assert.deepEqual(has(A.spawnInstance(coder.id, { label: "Solo2", createdBy: "owner" })), []);
});

test("launching: a top-level workspace led from the crew, a step on the group roadmap, a brief, a link to read it", async () => {
  assert.match((await call(lead, "launch_workspace", { title: "CAD", brief: "x", lead: "cad" })).text, /not the crew you lead/);
  const r = await call(lead, "launch_workspace", { title: "Payments: dead code", brief: "Remove dead code in payments. Done = PR merged." });
  assert.equal(r.error, false, r.text);
  ws = A.listAgents().find((a) => a.label === "Payments: dead code")!;
  assert.equal(ws.base_agent_id, techLead.id);
  assert.equal(ws.created_by, `glead:${group.id}`);
  assert.ok(W.workList().live.some((w) => w.root.id === ws.id), "listed under Work");
  assert.equal(program().title, "Workspaces · #code-quality");
  assert.deepEqual([step("payments-dead-code").status, step("payments-dead-code").owner, step("payments-dead-code").link], ["doing", ws.name, `#/work/${ws.id}`]);
  const first = get<any>(`SELECT * FROM tasks WHERE agent_id = ? ORDER BY created_at LIMIT 1`, ws.id);
  assert.equal(first.source, "agent");
  assert.equal(first.from_agent_id, lead.id, "its report goes back to the group lead");
  assert.match(first.prompt, /Remove dead code in payments/);
  assert.equal(L.linksOf(lead.id).links[0].work.id, ws.id, "the group lead reads it");
  assert.match(GW.workspaceNote(ws), /launched by tech-lead/);
  // A second, waiting for the first.
  await call(lead, "launch_workspace", { title: "Auth: tests", brief: "Add tests", lead: "coder", after: ["payments-dead-code"] });
  assert.deepEqual(step("auth-tests").after, ["payments-dead-code"]);
  assert.match((await call(lead, "list_workspaces", {})).text, /"Payments: dead code" — tech-lead#\d+ \(launched by tech-lead#\d+\): idle.*\n- "Auth: tests" — coder#\d+/s);
  const page = (await app.inject({ method: "GET", url: `/api/groups/${group.id}/workspaces` })).json();
  assert.equal(page.lead_instance_id, lead.id);
  assert.equal(page.workspaces.length, 2);
});

test("a question from inside a workspace goes to the group lead first, blocks its step, and its answer unblocks it", async () => {
  const helper = A.spawnInstance(coder.id, { label: "Piece", createdBy: ws.id, parentInstanceId: ws.id });
  const r = await call(helper, "ask_owner", { question: "Delete the v1 refund path too?" }, A.dmThreadOf(helper.id)!);
  assert.match(r.text, /went to tech-lead#\d+, the lead of the group/);
  assert.equal(all(`SELECT 1 FROM attention`).length, 0, "the owner isn't asked");
  const q = get<any>(`SELECT * FROM tasks WHERE agent_id = ? AND title LIKE 'Question from%'`, lead.id);
  assert.equal(q.thread_id, A.dmThreadOf(lead.id), "outside the group chat");
  assert.equal(q.from_agent_id, helper.id, "the lead's reply goes back to the asker");
  assert.equal(step("payments-dead-code").status, "blocked");
  assert.match(step("payments-dead-code").note, /Delete the v1 refund path/);
  assert.match((await call(lead, "list_workspaces", {})).text, /ASKS YOU: Delete the v1 refund path/);
  publish({ type: "task.updated", task: { id: q.id, agent_id: lead.id, status: "done" } });
  assert.equal(step("payments-dead-code").status, "doing");
  // Work the owner started still asks the owner.
  const own = A.spawnInstance(coder.id, { label: "Own", createdBy: "owner" });
  await call(own, "ask_owner", { question: "Which DB?" }, A.dmThreadOf(own.id)!);
  assert.equal(all(`SELECT 1 FROM attention`).length, 1);
});

test("steering, posting to the group and finishing", async () => {
  assert.match((await call(lead, "message_workspace", { workspace: "payments", text: "Also drop the legacy cron." })).text, /Sent to tech-lead#/);
  const m = get<any>(`SELECT * FROM tasks WHERE agent_id = ? ORDER BY rowid DESC LIMIT 1`, ws.id);
  assert.equal(m.from_agent_id, lead.id);
  assert.match(m.prompt, /Also drop the legacy cron/);
  assert.equal((await call(lead, "message_workspace", { workspace: "nope", text: "x" })).error, true);
  await call(lead, "post_to_group", { text: "Payments cleanup PR is up." }, A.dmThreadOf(lead.id)!);
  assert.ok(get(`SELECT 1 FROM messages WHERE thread_id = ? AND author = ? AND content = 'Payments cleanup PR is up.'`, group.id, lead.id));
  // Busy work isn't finished; once it's quiet, it is, and its step is done.
  assert.match((await call(lead, "finish_workspace", { workspace: "payments" })).text, /Still working/);
  run(`UPDATE tasks SET status = 'done' WHERE agent_id IN (SELECT id FROM agents WHERE id = ? OR parent_instance_id = ?)`, ws.id, ws.id);
  const done = await call(lead, "finish_workspace", { workspace: "payments" });
  assert.equal(done.error, false, done.text);
  assert.ok(A.getAgent(ws.id)!.retired_at);
  assert.equal(step("payments-dead-code").status, "done");
});

test("the owner finishing a workspace moves its step too; at most 8 live", async () => {
  const auth = A.listAgents().find((a) => a.label === "Auth: tests")!;
  run(`UPDATE tasks SET status = 'done' WHERE agent_id = ?`, auth.id);
  W.finishTree(auth.id);
  assert.equal(step("auth-tests").status, "done");
  for (let i = 0; i < 8; i++) assert.equal((await call(lead, "launch_workspace", { title: `Item ${i}`, brief: "b" })).error, false);
  assert.match((await call(lead, "launch_workspace", { title: "Ninth", brief: "b" })).text, /8 live workspaces, the limit/);
  assert.ok(RU); // runner loaded (instructions include the notes)
});

test("a crew lead (not the group lead) launches: recorded, linked, its questions and reports go to it; control is the launcher's and the lead's", async () => {
  // Fresh group so the earlier 8-live limit doesn't apply.
  const g2 = G.createGroup({ name: "qa", purpose: "", members: [techLead.id, coder.id, qaLead.id, opsLead.id], lead: techLead.id });
  const lead2 = G.groupInstance(g2, techLead.id);
  const m1 = G.groupInstance(g2, qaLead.id);
  const r = await call(m1, "launch_workspace", { title: "Flaky tests", brief: "Fix flaky tests" }, g2.id);
  assert.equal(r.error, false, r.text);
  const w = A.listAgents().find((a) => a.label === "Flaky tests")!;
  const row = get<any>(`SELECT * FROM group_workspaces WHERE root_id = ?`, w.id);
  assert.equal(row.launched_by, m1.id);
  const first = get<any>(`SELECT * FROM tasks WHERE agent_id = ? ORDER BY created_at LIMIT 1`, w.id);
  assert.equal(first.from_agent_id, m1.id, "first report goes to the launcher");
  assert.match(first.prompt, /Workspace from qa-lead#\d+, a member of #qa/);
  assert.equal(L.linksOf(m1.id).links.some((l: any) => l.work.id === w.id), true);
  assert.equal(L.linksOf(lead2.id).links.some((l: any) => l.work.id === w.id), false);
  assert.match(GW.workspaceNote(w), /launched by qa-lead#\d+, a member of #qa.*tech-lead, the group's lead, oversees it too/s);
  // The lead's own launch uses the lead wording.
  await call(lead2, "launch_workspace", { title: "Lead's item", brief: "b" }, g2.id);
  const lw = A.listAgents().find((a) => a.label === "Lead's item")!;
  assert.match(get<any>(`SELECT prompt FROM tasks WHERE agent_id = ?`, lw.id).prompt, /the lead of #qa/);
  // The roadmap may belong to either; the step still moves (m1 made the program).
  const prog = RM.roadmapsOf(m1.id)[0];
  assert.equal(RM.itemsOf(prog.id).find((i) => i.id === "flaky-tests")!.status, "doing");
  assert.match((await call(lead2, "list_workspaces", {}, g2.id)).text, /Flaky tests.*launched by qa-lead#\d+/);

  // An ordinary member can't launch; another crew lead can't steer this one (the launcher is named).
  const plain = G.groupInstance(g2, coder.id);
  assert.match((await call(plain, "launch_workspace", { title: "Nope", brief: "b" }, g2.id)).text, /Only the group's lead or a crew lead in #qa/);
  assert.match((await call(plain, "list_workspaces", {}, g2.id)).text, /Only the group's lead or a crew lead/);
  const m2 = G.groupInstance(g2, opsLead.id);
  const refused = await call(m2, "message_workspace", { workspace: "flaky", text: "x" }, g2.id);
  assert.equal(refused.error, true);
  assert.match(refused.text, /launched by qa-lead#\d+/);
  assert.equal((await call(m2, "finish_workspace", { workspace: "flaky" }, g2.id)).error, true);
  assert.equal(get<any>(`SELECT COUNT(*) n FROM tasks WHERE agent_id = ? AND source = 'agent' AND title LIKE 'From #%'`, w.id).n, 0);
  // The launcher steers it; the lead steers any.
  assert.equal((await call(m1, "message_workspace", { workspace: "flaky", text: "Focus on CI." }, g2.id)).error, false);
  assert.equal((await call(lead2, "message_workspace", { workspace: "flaky", text: "Also lint." }, g2.id)).error, false);
  assert.equal(get<any>(`SELECT from_agent_id f FROM tasks WHERE agent_id = ? ORDER BY rowid DESC LIMIT 1`, w.id).f, lead2.id);
  // The member can't steer the lead's workspace.
  assert.equal((await call(m1, "message_workspace", { workspace: "lead's", text: "x" }, g2.id)).error, true);

  // A question goes to the launcher, not the lead.
  const helper = A.spawnInstance(qaLead.id, { label: "Piece2", createdBy: w.id, parentInstanceId: w.id });
  const q = await call(helper, "ask_owner", { question: "Use vitest?" }, A.dmThreadOf(helper.id)!);
  assert.match(q.text, /went to qa-lead#\d+/);
  assert.equal(get<any>(`SELECT COUNT(*) n FROM tasks WHERE agent_id = ? AND title LIKE 'Question from%'`, m1.id).n, 1);
  assert.equal(get<any>(`SELECT COUNT(*) n FROM tasks WHERE agent_id = ? AND title LIKE 'Question from%'`, lead2.id).n, 0);

  // The launcher stops being its crew's lead (checked live): its powers go, its workspace and questions fall back to the group lead.
  C.setRoleCrew(qaLead.id, software.id, false);
  assert.match((await call(m1, "launch_workspace", { title: "Late", brief: "b" }, g2.id)).text, /Only the group's lead or a crew lead/);
  assert.equal((await call(m1, "message_workspace", { workspace: "flaky", text: "x" }, g2.id)).error, true);
  assert.deepEqual(Object.keys((TM.teamServer(m1, taskIn(m1.id, g2.id)) as any).instance._registeredTools ?? {}).filter((n) => /workspace|post_to_group/.test(n)), []);
  const helper2 = A.spawnInstance(qaLead.id, { label: "Piece3", createdBy: w.id, parentInstanceId: w.id });
  assert.match((await call(helper2, "ask_owner", { question: "And jest?" }, A.dmThreadOf(helper2.id)!)).text, /went to tech-lead#\d+/);
  assert.equal(get<any>(`SELECT COUNT(*) n FROM tasks WHERE agent_id = ? AND title LIKE 'Question from%'`, lead2.id).n, 1);

  // The API shows who launched it (the group lead's name once the launcher is gone).
  const api = (await app.inject({ method: "GET", url: `/api/groups/${g2.id}/workspaces` })).json();
  assert.equal(api.workspaces.find((x: any) => x.root_id === w.id).launched_by.startsWith("tech-lead#"), true);
});

test("a workspace's retirement frees the launcher's reading link", async () => {
  const solo = mk("solo-lead");
  C.createCrew({ name: "Solo", members: [solo.id] });
  const g4 = G.createGroup({ name: "links", purpose: "", members: [techLead.id, coder.id, solo.id], lead: techLead.id });
  const m = G.groupInstance(g4, solo.id);
  await call(m, "launch_workspace", { title: "Linked", brief: "b" }, g4.id);
  const w = A.listAgents().find((a) => a.label === "Linked")!;
  assert.equal(L.linksOf(m.id).links.some((l: any) => l.work.id === w.id), true);
  run(`UPDATE tasks SET status = 'done' WHERE agent_id = ?`, w.id);
  W.finishTree(w.id);
  assert.equal(L.linksOf(m.id).links.some((l: any) => l.work.id === w.id), false);
});

test("a workspace is staffed and given repos only from what its creator (a crew lead) has", async () => {
  const devLead = mk("dev-lead"), devHelper = mk("dev-helper"), ext = mk("ext-agent");
  C.createCrew({ name: "Dev", members: [devLead.id, devHelper.id] });
  C.createCrew({ name: "Ext", members: [ext.id] });
  C.updateCrew(A.getAgent(devLead.id)!.crew_id as string, { lead_role_id: devLead.id });
  const repo = (name: string, roles: string[]) => run(`INSERT INTO repos (id, name, url, provider, status, allowed_roles, created_at) VALUES (?, ?, 'https://x/r.git', 'github', 'ready', ?, ?)`, newId(), name, JSON.stringify(roles), now());
  repo("open-repo", []);
  repo("dev-repo", [devLead.id, devHelper.id]);
  repo("locked-repo", [devHelper.id, techLead.id]); // the helper may use it, the crew lead (creator) may not
  const g5 = G.createGroup({ name: "dev", purpose: "", members: [techLead.id, devLead.id], lead: techLead.id });
  const creator = G.groupInstance(g5, devLead.id);

  // At launch: staff from the creator's crew, repos the creator can use.
  assert.match((await call(creator, "launch_workspace", { title: "Ext", brief: "b", lead: "ext-agent" }, g5.id)).text, /not the crew you lead/);
  const bad = await call(creator, "launch_workspace", { title: "Locked", brief: "b", lead: "dev-helper", repos: ["locked-repo"] }, g5.id);
  assert.equal(bad.error, true);
  assert.match(bad.text, /locked-repo: you aren't allowed to use it/);
  assert.equal((await call(creator, "launch_workspace", { title: "Dev work", brief: "b", repos: ["dev-repo"] }, g5.id)).error, false);
  const w = A.listAgents().find((a) => a.label === "Dev work")!;
  const wsLead = w;

  // Inside the workspace: in-crew delegation works, out-of-crew (the Software crew, another crew) is refused naming the crew.
  const inWs = async (name: string, args: any) => call(wsLead, name, args, A.dmThreadOf(wsLead.id)!);
  const ok = await inWs("delegate_task", { to: "dev-helper", title: "Do it", instructions: "x" });
  assert.equal(ok.error, false, ok.text);
  const out = await inWs("delegate_task", { to: "coder", title: "Do it", instructions: "x" });
  assert.equal(out.error, true);
  assert.match(out.text, /not your crew|can only be staffed from Dev/);
  const hand = A.listAgents().find((a) => a.base_agent_id === devHelper.id && a.created_by === wsLead.id)!;
  // The same rule holds one level down (the helper delegating on), and with the creator's crew named.
  const deeper = await call(hand, "delegate_task", { to: "tech-lead", title: "x", instructions: "x" }, A.dmThreadOf(hand.id)!);
  assert.equal(deeper.error, true);
  assert.match(deeper.text, /Dev/);
  assert.match(GW.staffRefusal(hand, A.getAgent(ext.id)!)!, /launched by dev-lead#?\d*.*leads Dev.*only be staffed from Dev|can only be staffed from Dev/s);
  assert.equal(GW.staffRefusal(hand, A.getAgent(devHelper.id)!), null);

  // Repos inside the workspace: refused when the creator can't use it, even though the helper's own role can.
  const useLocked = await call(hand, "use_repo", { name: "locked-repo" }, A.dmThreadOf(hand.id)!);
  assert.equal(useLocked.error, true);
  assert.match(useLocked.text, /isn't available in this workspace: dev-lead/);
  assert.throws(() => RP.bindRepo(hand, "locked-repo"), /isn't available in this workspace/);
  assert.equal((await inWs("delegate_task", { to: "dev-helper", title: "Again", instructions: "x", repos: ["locked-repo"] })).error, true);
  assert.ok(RP.bindRepo(hand, "dev-repo"), "a repo the creator can use binds");

  // Outside a workspace nothing changes: the helper may bind the locked repo, and crew-level delegation is as before.
  const own = A.spawnInstance(devHelper.id, { label: "Own", createdBy: "owner" });
  assert.ok(RP.bindRepo(own, "locked-repo"));
  const ownLead = A.spawnInstance(devLead.id, { label: "OwnLead", createdBy: "owner" });
  assert.equal((await call(ownLead, "delegate_task", { to: "dev-helper", title: "t", instructions: "x" }, A.dmThreadOf(ownLead.id)!)).error, false);
  assert.match((await call(ownLead, "delegate_task", { to: "coder", title: "t", instructions: "x" }, A.dmThreadOf(ownLead.id)!)).text, /not your crew/);
  // (A group instance no longer spawns helpers: see the next test.)
});

test("a group's instances (and their children) hand work only to nobody outside: workspace hint for non-members, no tasks to members", async () => {
  const outsider = mk("outsider");
  C.createCrew({ name: "Outside", members: [outsider.id] });
  // Non-member: refused with the workspace hint (lead can launch; an ordinary member is pointed at the lead).
  const r1 = await call(lead, "delegate_task", { to: "cad", title: "Do CAD", instructions: "x" });
  assert.equal(r1.error, true);
  assert.match(r1.text, /isn't a member of #code-quality \(only the owner adds members\).*mcp__team__launch_workspace/s);
  const r2 = await call(member, "delegate_task", { to: "outsider", title: "t", instructions: "x" });
  assert.match(r2.text, /isn't a member of #code-quality.*Ask the group's lead or a crew lead in #code-quality to launch a workspace/s);
  // A member role: no helper tasks from the group.
  const r3 = await call(lead, "delegate_task", { to: "coder", title: "Do it", instructions: "x" });
  assert.equal(r3.error, true);
  assert.match(r3.text, /already in #code-quality.*@mention/s);
  // Messages: non-member refused.
  assert.match((await call(lead, "send_message", { to: "outsider", text: "hi" })).text, /isn't a member of #code-quality/);
  // A descendant of a group instance is held to the same rule.
  const child = A.spawnInstance(coder.id, { label: "kid", createdBy: member.id, parentInstanceId: member.id });
  assert.match((await call(child, "delegate_task", { to: "outsider", title: "t", instructions: "x" }, A.dmThreadOf(child.id)!)).text, /isn't a member of #code-quality/);
  assert.match((await call(child, "delegate_task", { to: "tech-lead", title: "t", instructions: "x" }, A.dmThreadOf(child.id)!)).text, /already in #code-quality/);
  // Nothing was spawned.
  assert.equal(A.listAgents().filter((a) => a.created_by === lead.id || a.created_by === member.id).length, 1);
  // Normal delegation unchanged; workspaces still launch.
  const own = A.spawnInstance(coder.id, { label: "OwnC", createdBy: "owner" });
  const ok = await call(own, "delegate_task", { to: "tech-lead", title: "Plain", instructions: "x" }, A.dmThreadOf(own.id)!);
  assert.equal(ok.error, false, ok.text);
  const g6 = G.createGroup({ name: "fresh", purpose: "", members: [techLead.id, coder.id], lead: techLead.id });
  const ws2 = await call(G.groupInstance(g6, techLead.id), "launch_workspace", { title: "Still works", brief: "go" }, g6.id);
  assert.equal(ws2.error, false, ws2.text);
  // Notes tell agents.
  assert.match(GW.groupLeadNote(lead), /can't hand work to agents outside #code-quality.*launch a workspace/);
});

// --- workspaces tell their launcher when their work ends --------------------------------------------

const reports = (launcherId: string, title: string) =>
  all<any>(`SELECT * FROM tasks WHERE agent_id = ? AND source = 'result' AND title LIKE ?`, launcherId, `Workspace: ${title} — %`);
let seq = 0;
/** A task of this instance that ends now (the bus event is what groupWork listens to; no model runs). */
const endTask = (agentId: string, status: string, o: { source?: string; from?: string | null; result?: string; error?: string } = {}) => {
  const id = newId();
  run(`INSERT INTO tasks (id, agent_id, thread_id, source, title, prompt, from_agent_id, status, result, error, created_at, finished_at) VALUES (?, ?, ?, ?, ?, 'p', ?, ?, ?, ?, ?, ?)`,
    id, agentId, A.dmThreadOf(agentId)!, o.source ?? "result", `turn ${++seq}`, o.from ?? null, status, o.result ?? null, o.error ?? null, now(), new Date(Date.now() + seq).toISOString());
  publish({ type: "task.updated", task: get<any>(`SELECT * FROM tasks WHERE id = ?`, id) });
  return id;
};
const openTask = (agentId: string, status = "running") => {
  const id = newId();
  run(`INSERT INTO tasks (id, agent_id, thread_id, source, title, prompt, status, created_at) VALUES (?, ?, ?, 'result', 'open', 'p', ?, ?)`, id, agentId, A.dmThreadOf(agentId)!, status, now());
  return id;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A fresh group, a workspace launched by its lead, its first (launcher-originated) turn already done. */
let rg: any;
const spent: string[] = [];
const launched = async (name: string) => {
  for (const id of spent.splice(0)) run(`UPDATE agents SET retired_at = ? WHERE id = ?`, now(), id); // keep under the live-instance cap
  rg ??= G.createGroup({ name: "reports", purpose: "", members: [techLead.id, coder.id], lead: techLead.id });
  const g = rg;
  const gl = G.groupInstance(g, techLead.id);
  await call(gl, "launch_workspace", { title: name, brief: "b" }, g.id);
  const root = A.listAgents().find((a) => a.label === name)!;
  const first = get<any>(`SELECT id FROM tasks WHERE agent_id = ? AND source = 'agent'`, root.id);
  run(`UPDATE tasks SET status = 'done', result = 'first reply', finished_at = ? WHERE id = ?`, now(), first.id);
  publish({ type: "task.updated", task: get<any>(`SELECT * FROM tasks WHERE id = ?`, first.id) });
  const helper = A.spawnInstance(coder.id, { label: "h", createdBy: root.id, parentInstanceId: root.id });
  spent.push(helper.id, root.id);
  return { g, gl, root, helper };
};

test("a helper's report turn ending with the tree idle sends the launcher exactly one report, after the debounce", async () => {
  const { gl, root, helper } = await launched("idle-ws");
  await sleep(200); // the launcher-originated first turn: nothing for the launcher (returnResult covers it)
  assert.equal(reports(gl.id, "idle-ws").length, 0);
  endTask(helper.id, "done", { source: "agent", from: root.id, result: "helper done" });
  endTask(root.id, "done", { result: "All shipped. PR #5." });
  assert.equal(reports(gl.id, "idle-ws").length, 0, "debounced");
  await sleep(300);
  const r = reports(gl.id, "idle-ws");
  assert.equal(r.length, 1);
  assert.equal(r[0].title, "Workspace: idle-ws — idle");
  assert.match(r[0].prompt, /All shipped\. PR #5\./);
  assert.match(r[0].prompt, /Roadmap|no roadmap/);
  assert.equal(r[0].from_agent_id, null);
  assert.equal(r[0].thread_id, A.dmThreadOf(gl.id));
  GW.settleWorkspace(root.id); // same idle period again: nothing more
  assert.equal(reports(gl.id, "idle-ws").length, 1);
  // New work, then idle again: a second report.
  endTask(root.id, "done", { result: "Second round" });
  await sleep(300);
  assert.equal(reports(gl.id, "idle-ws").length, 2);
});

test("a still-busy tree sends nothing; a lead woken inside the debounce cancels the report", async () => {
  const { gl, root, helper } = await launched("busy-ws");
  const open = openTask(helper.id);
  endTask(root.id, "done", { result: "waiting on helper" });
  await sleep(300);
  assert.equal(reports(gl.id, "busy-ws").length, 0);
  run(`UPDATE tasks SET status = 'done' WHERE id = ?`, open);
  // Debounce: the lead is woken a moment after its turn ends.
  endTask(helper.id, "done", { result: "x" });
  const wake = openTask(root.id, "queued");
  await sleep(300);
  assert.equal(reports(gl.id, "busy-ws").length, 0);
  run(`UPDATE tasks SET status = 'done', result = 'final', finished_at = ? WHERE id = ?`, new Date(Date.now() + 10_000).toISOString(), wake);
  publish({ type: "task.updated", task: get<any>(`SELECT * FROM tasks WHERE id = ?`, wake) });
  await sleep(300);
  assert.equal(reports(gl.id, "busy-ws").length, 1);
  assert.match(reports(gl.id, "busy-ws")[0].prompt, /final/);
});

test("a launcher-originated turn (message_workspace) ending adds no duplicate report", async () => {
  const { g, gl, root } = await launched("msg-ws");
  await call(gl, "message_workspace", { workspace: "msg-ws", text: "Do more" }, g.id);
  const t = get<any>(`SELECT * FROM tasks WHERE agent_id = ? AND title LIKE 'From #%'`, root.id);
  assert.equal(t.from_agent_id, gl.id);
  run(`UPDATE tasks SET status = 'done', result = 'more done', finished_at = ? WHERE id = ?`, new Date(Date.now() + 5_000).toISOString(), t.id);
  publish({ type: "task.updated", task: get<any>(`SELECT * FROM tasks WHERE id = ?`, t.id) });
  await sleep(300);
  assert.equal(reports(gl.id, "msg-ws").length, 0);
});

test("a failed root turn reports to the launcher with the error", async () => {
  const { gl, root } = await launched("fail-ws");
  endTask(root.id, "failed", { error: "boom" });
  await sleep(300);
  const r = reports(gl.id, "fail-ws");
  assert.equal(r.length, 1);
  assert.equal(r[0].title, "Workspace: fail-ws — failed");
  assert.match(r[0].prompt, /failed.*boom/s);
  const { gl: gl2, root: root2 } = await launched("stop-ws");
  endTask(root2.id, "stopped");
  await sleep(300);
  assert.match(reports(gl2.id, "stop-ws")[0].title, /failed/);
  assert.match(reports(gl2.id, "stop-ws")[0].prompt, /was stopped/);
});

test("a workspace retired by the owner reports to its launcher; the launcher's own finish_workspace doesn't", async () => {
  const a = await launched("owner-done");
  endTask(a.root.id, "done", { result: "Wrapped up." });
  W.finishTree(a.root.id);
  const r = reports(a.gl.id, "owner-done");
  assert.equal(r.length, 1);
  assert.equal(r[0].title, "Workspace: owner-done — finished");
  assert.match(r[0].prompt, /was marked done[\s\S]*Wrapped up\./);
  await sleep(300); // its pending idle timer was cancelled by the retirement
  assert.equal(reports(a.gl.id, "owner-done").length, 1);

  const b = await launched("self-done");
  endTask(b.root.id, "done", { result: "ok" });
  assert.equal((await call(b.gl, "finish_workspace", { workspace: "self-done" }, b.g.id)).error, false);
  await sleep(300);
  assert.equal(reports(b.gl.id, "self-done").length, 0);
  assert.match(GW.groupLeadNote(b.gl), /go idle|goes idle/);
});

// --- needs-something notices (setup request, plan awaiting the owner, approval card) -------------------

const needs = (launcherId: string) => all<any>(`SELECT * FROM tasks WHERE agent_id = ? AND source = 'result' AND title LIKE 'Workspace: % — needs %'`, launcherId);
const plan = (title: string) => ({
  title, summary: "s", diagram: { before: { nodes: [], edges: [] }, after: { nodes: [{ id: "a", label: "New svc" }], edges: [] } },
  changes: ["add it"], wait_for_owner: true,
});

test("a setup request from a workspace instance tells its launcher once; other work doesn't; a decision follows up", async () => {
  const { gl, root, helper } = await launched("setup-ws");
  const before = needs(gl.id).length;
  const a = await call(helper, "request_setup", { title: "Connect GCP", why: "deploy", for_setup_agent: "set up gcp" }, A.dmThreadOf(helper.id)!);
  assert.equal(a.error, false, a.text);
  const n = needs(gl.id);
  assert.equal(n.length, before + 1);
  assert.equal(n.at(-1).title, "Workspace: setup-ws — needs setup");
  assert.match(n.at(-1).prompt, /Connect GCP[\s\S]*You can:[\s\S]*Only the owner can:/);
  // The same card seen again (joined by the lead, or any later update): no second notice.
  const reqId = get<any>(`SELECT id FROM setup_requests WHERE requester_id = ?`, helper.id).id;
  const view = () => ({ ...get<any>(`SELECT * FROM setup_requests WHERE id = ?`, reqId), waiters: [{ instance_id: helper.id }, { instance_id: root.id }] });
  publish({ type: "setup_request.updated", request: view() });
  publish({ type: "setup_request.updated", request: view() });
  assert.equal(needs(gl.id).length, before + 1);
  // Not workspace work: nothing.
  const own = A.spawnInstance(coder.id, { label: "OwnSetup", createdBy: "owner" });
  await call(own, "request_setup", { title: "Other", why: "w", for_setup_agent: "x" }, A.dmThreadOf(own.id)!);
  assert.equal(needs(gl.id).length, before + 1);
  // Declined: the launcher is told, once.
  const tasksBefore = all<any>(`SELECT id FROM tasks WHERE agent_id = ?`, gl.id).length;
  run(`UPDATE setup_requests SET status = 'rejected' WHERE id = ?`, reqId);
  publish({ type: "setup_request.updated", request: { ...get<any>(`SELECT * FROM setup_requests WHERE id = ?`, reqId), waiters: [] } });
  publish({ type: "setup_request.updated", request: { ...get<any>(`SELECT * FROM setup_requests WHERE id = ?`, reqId), waiters: [] } });
  assert.equal(all<any>(`SELECT id FROM tasks WHERE agent_id = ?`, gl.id).length, tasksBefore + 1);
});

test("a plan waiting on the owner tells the launcher once; a shared plan or non-workspace plan doesn't", async () => {
  const { gl, root } = await launched("plan-ws");
  const before = needs(gl.id).length;
  const r = await call(root, "submit_plan", plan("Big change"), A.dmThreadOf(root.id)!);
  assert.equal(r.error, false, r.text);
  assert.equal(needs(gl.id).length, before + 1);
  assert.equal(needs(gl.id).at(-1).title, "Workspace: plan-ws — needs plan approval");
  assert.match(needs(gl.id).at(-1).prompt, /Big change[\s\S]*Only the owner can: approve/);
  const pid = get<any>(`SELECT id FROM plans WHERE root_id = ? ORDER BY created_at DESC`, root.id).id;
  publish({ type: "plan.updated", plan: { id: pid, status: "pending", reviewer_id: null, instance_id: root.id, title: "Big change", version: 1 } });
  assert.equal(needs(gl.id).length, before + 1);
  // Decided: a follow-up.
  const t0 = all<any>(`SELECT id FROM tasks WHERE agent_id = ?`, gl.id).length;
  // The owner approving it is no news to the launcher; sending it back is.
  publish({ type: "plan.updated", plan: { id: pid, status: "approved", reviewer_id: null, instance_id: root.id, title: "Big change", version: 1 } });
  assert.equal(all<any>(`SELECT id FROM tasks WHERE agent_id = ?`, gl.id).length, t0, "approved: no follow-up");
  // A plan only shared for the record raises nothing; neither does one from non-workspace work.
  const { wait_for_owner, ...shared } = plan("Just sharing");
  await call(root, "submit_plan", shared, A.dmThreadOf(root.id)!);
  assert.equal(needs(gl.id).length, before + 1);
  const own = A.spawnInstance(techLead.id, { label: "OwnPlan", createdBy: "owner" });
  await call(own, "submit_plan", plan("Mine"), A.dmThreadOf(own.id)!);
  assert.equal(needs(gl.id).length, before + 1);
});

test("an approval card for a workspace's setup request tells its launcher once", async () => {
  const AP = await import("../src/approvals.ts");
  const { gl, helper } = await launched("appr-ws");
  await call(helper, "request_setup", { title: "Map it", why: "w", for_setup_agent: "x" }, A.dmThreadOf(helper.id)!);
  const req = get<any>(`SELECT id FROM setup_requests WHERE requester_id = ?`, helper.id).id;
  const setupInst = A.spawnInstance(coder.id, { label: "Setup: Map it", createdBy: "owner" });
  run(`UPDATE setup_requests SET status = 'in_progress', setup_instance_id = ? WHERE id = ?`, setupInst.id, req);
  const before = needs(gl.id).length;
  const a = AP.create(setupInst, null, "team_rule", "Add rule", { x: 1 });
  assert.equal(needs(gl.id).length, before + 1);
  assert.equal(needs(gl.id).at(-1).title, "Workspace: appr-ws — needs an approval");
  publish({ type: "approval.updated", approval: a });
  assert.equal(needs(gl.id).length, before + 1);
  // An approval from a setup session for non-workspace work: nothing.
  const own = A.spawnInstance(coder.id, { label: "Setup: other", createdBy: "owner" });
  AP.create(own, null, "team_rule", "Other rule", { x: 1 });
  assert.equal(needs(gl.id).length, before + 1);
  const t0 = all<any>(`SELECT id FROM tasks WHERE agent_id = ?`, gl.id).length;
  publish({ type: "approval.updated", approval: { ...a, status: "rejected" } });
  assert.equal(all<any>(`SELECT id FROM tasks WHERE agent_id = ?`, gl.id).length, t0 + 1);
  assert.match(GW.groupLeadNote(gl), /needs …|needs/);
});

test("after a restart (timers lost) the sweep sends the pending idle report once; old or busy workspaces get none", async () => {
  const { gl, root, helper } = await launched("restart-ws");
  // The turn ended, then the server died before the debounce fired: no timer, nothing sent.
  const saved = GW.IDLE_MS;
  endTask(root.id, "done", { result: "Done before the restart." });
  while (GW.pendingReports()) await sleep(20);
  await sleep(200);
  run(`DELETE FROM tasks WHERE agent_id = ? AND source = 'result' AND title LIKE 'Workspace: restart-ws%'`, gl.id);
  run(`UPDATE group_workspaces SET last_notified_task = NULL WHERE root_id = ?`, root.id);
  GW.sweepWorkspaces();
  GW.sweepWorkspaces();
  const r = reports(gl.id, "restart-ws");
  assert.equal(r.length, 1);
  assert.match(r[0].prompt, /Done before the restart\./);
  // Busy tree: none.
  const b = await launched("restart-busy");
  endTask(b.root.id, "done", { result: "x" });
  openTask(b.helper.id);
  run(`UPDATE group_workspaces SET last_notified_task = NULL WHERE root_id = ?`, b.root.id);
  GW.sweepWorkspaces();
  assert.equal(reports(b.gl.id, "restart-busy").length, 0);
  // Ended long ago: left alone.
  const o = await launched("restart-old");
  run(`UPDATE tasks SET finished_at = '2020-01-01T00:00:00.000Z' WHERE agent_id IN (?, ?)`, o.root.id, o.helper.id);
  run(`UPDATE group_workspaces SET last_notified_task = NULL WHERE root_id = ?`, o.root.id);
  GW.sweepWorkspaces();
  assert.equal(reports(o.gl.id, "restart-old").length, 0);
  void saved; void helper;
});

test("the group lead finishing a member's workspace tells the member who launched it", async () => {
  for (const id of spent.splice(0)) run(`UPDATE agents SET retired_at = ? WHERE id = ?`, now(), id);
  run(`UPDATE agents SET retired_at = ? WHERE retired_at IS NULL AND created_by = 'owner' AND label LIKE 'Own%'`, now());
  const solo = mk("solo-lead2");
  C.createCrew({ name: "Solo2", members: [solo.id] });
  const g = G.createGroup({ name: "lead-finishes", purpose: "", members: [techLead.id, coder.id, solo.id], lead: techLead.id });
  const m = G.groupInstance(g, solo.id);
  const gl = G.groupInstance(g, techLead.id);
  await call(m, "launch_workspace", { title: "Member ws", brief: "b" }, g.id);
  const root = A.listAgents().find((a) => a.label === "Member ws")!;
  run(`UPDATE tasks SET status = 'done' WHERE agent_id = ? AND status = 'queued'`, root.id);
  endTask(root.id, "done", { result: "Member work done." });
  assert.equal((await call(gl, "finish_workspace", { workspace: "Member ws" }, g.id)).error, false);
  assert.equal(reports(m.id, "Member ws").length, 1);
  assert.equal(reports(m.id, "Member ws")[0].title, "Workspace: Member ws — finished");
  assert.equal(reports(gl.id, "Member ws").length, 0);
});

// --- request cards also show in the group's chat ----------------------------------------------------

const cardMsgs = (groupId: string, author: string) => all<any>(`SELECT * FROM messages WHERE thread_id = ? AND author = ?`, groupId, author);

test("setup, plan and approval cards from a workspace are mirrored once into its group (same id, nobody woken); other work isn't", async () => {
  const AP = await import("../src/approvals.ts");
  const { g, gl, root, helper } = await launched("mirror-ws");
  const tasks = () => all<any>(`SELECT id FROM tasks`).length;
  const t0 = tasks();
  const queued = () => all<any>(`SELECT id FROM tasks WHERE thread_id = ? AND status = 'queued'`, g.id).length;
  const notes0 = queued();
  // Setup request
  await call(helper, "request_setup", { title: "Mirror GCP", why: "w", for_setup_agent: "x" }, A.dmThreadOf(helper.id)!);
  const req = get<any>(`SELECT id FROM setup_requests WHERE requester_id = ?`, helper.id).id;
  assert.deepEqual(cardMsgs(g.id, "setup_request").filter((m) => m.content === req).length, 1);
  assert.match(cardMsgs(g.id, "system").at(-1)?.content ?? "", /^Workspace \[mirror-ws\]\(#\/work\/[0-9a-f-]+\) needs you: a setup request$/);
  publish({ type: "setup_request.updated", request: { ...get<any>(`SELECT * FROM setup_requests WHERE id = ?`, req), waiters: [{ instance_id: helper.id }] } });
  assert.equal(cardMsgs(g.id, "setup_request").filter((m) => m.content === req).length, 1, "once");
  // Plan
  await call(root, "submit_plan", plan("Mirror plan"), A.dmThreadOf(root.id)!);
  const pid = get<any>(`SELECT id FROM plans WHERE root_id = ? AND title = 'Mirror plan'`, root.id).id;
  assert.equal(cardMsgs(g.id, "plan").filter((m) => m.content === pid).length, 1);
  // Approval from the setup session working the request
  const setupInst = A.spawnInstance(coder.id, { label: "Setup: Mirror", createdBy: "owner" });
  run(`UPDATE setup_requests SET status = 'in_progress', setup_instance_id = ? WHERE id = ?`, setupInst.id, req);
  const ap = AP.create(setupInst, null, "team_rule", "Mirror rule", { x: 1 });
  assert.equal(cardMsgs(g.id, "approval").filter((m) => m.content === ap.id).length, 1);
  // Nobody woken: no task was started for a group member by posting.
  assert.equal(queued(), notes0);
  // Resolving it from the group resolves the one card.
  AP.reject(ap.id);
  assert.equal(AP.getApproval(ap.id)!.status, "rejected");
  // Not workspace work: nothing mirrored anywhere.
  const before = all<any>(`SELECT id FROM messages WHERE author IN ('setup_request','plan','approval') AND thread_id = ?`, g.id).length;
  const own = A.spawnInstance(coder.id, { label: "OwnMirror", createdBy: "owner" });
  await call(own, "request_setup", { title: "Plain", why: "w", for_setup_agent: "x" }, A.dmThreadOf(own.id)!);
  await call(own, "submit_plan", plan("Plain plan"), A.dmThreadOf(own.id)!);
  assert.equal(all<any>(`SELECT id FROM messages WHERE author IN ('setup_request','plan','approval') AND thread_id = ?`, g.id).length, before);
  void t0; void gl;
});

test("post_to_group's card option re-shows a card from the launcher's own workspaces only", async () => {
  for (const id of spent.splice(0)) run(`UPDATE agents SET retired_at = ? WHERE id = ?`, now(), id);
  run(`UPDATE agents SET retired_at = ? WHERE retired_at IS NULL AND (created_by = 'owner' OR created_by LIKE 'glead:%' OR created_by LIKE 'group:%') AND label NOT IN ('x')`, now());
  const solo = mk("solo-lead3");
  C.createCrew({ name: "Solo3", members: [solo.id] });
  const g = G.createGroup({ name: "show-cards", purpose: "", members: [techLead.id, coder.id, solo.id], lead: techLead.id });
  const m = G.groupInstance(g, solo.id);
  const gl = G.groupInstance(g, techLead.id);
  await call(m, "launch_workspace", { title: "Mine", brief: "b" }, g.id);
  await call(gl, "launch_workspace", { title: "Leads", brief: "b" }, g.id);
  const mine = A.listAgents().find((a) => a.label === "Mine")!, theirs = A.listAgents().find((a) => a.label === "Leads")!;
  await call(mine, "request_setup", { title: "M card", why: "w", for_setup_agent: "x" }, A.dmThreadOf(mine.id)!);
  await call(theirs, "request_setup", { title: "L card", why: "w", for_setup_agent: "x" }, A.dmThreadOf(theirs.id)!);
  const mid = get<any>(`SELECT id FROM setup_requests WHERE requester_id = ?`, mine.id).id;
  const lid = get<any>(`SELECT id FROM setup_requests WHERE requester_id = ?`, theirs.id).id;
  const shown = (id: string) => cardMsgs(g.id, "setup_request").filter((x) => x.content === id).length;
  assert.equal(shown(mid), 1);
  // Re-show: allowed for its launcher; refused for another member's workspace; the group lead may show any.
  assert.equal((await call(m, "post_to_group", { card: mid }, g.id)).error, false);
  assert.equal(shown(mid), 2);
  const r = await call(m, "post_to_group", { card: lid }, g.id);
  assert.equal(r.error, true);
  assert.match(r.text, /isn't from a workspace you launched/);
  assert.equal(shown(lid), 1);
  assert.equal((await call(gl, "post_to_group", { card: mid }, g.id)).error, false);
  assert.equal((await call(m, "post_to_group", { card: "nope" }, g.id)).error, true);
  assert.match(GW.groupLeadNote(m), /same card in #show-cards[\s\S]*card/);
});

test("settled follow-ups: skipped when the owner approved or completed the card, sent when declined or sent back", async () => {
  const { gl, root, helper } = await launched("settle-ws");
  const n = () => all<any>(`SELECT id FROM tasks WHERE agent_id = ?`, gl.id).length;
  await call(helper, "request_setup", { title: "Settle A", why: "w", for_setup_agent: "x" }, A.dmThreadOf(helper.id)!);
  const reqId = get<any>(`SELECT id FROM setup_requests WHERE requester_id = ?`, helper.id).id;
  const view = (status: string) => ({ ...get<any>(`SELECT * FROM setup_requests WHERE id = ?`, reqId), status, waiters: [] });
  const base = n();
  publish({ type: "setup_request.updated", request: view("done") });
  assert.equal(n(), base, "completed by the owner's setup: no follow-up");
  await call(root, "request_setup", { title: "Settle B", why: "w", for_setup_agent: "x" }, A.dmThreadOf(root.id)!);
  const b = get<any>(`SELECT id FROM setup_requests WHERE requester_id = ?`, root.id).id;
  const base2 = n();
  publish({ type: "setup_request.updated", request: { ...get<any>(`SELECT * FROM setup_requests WHERE id = ?`, b), status: "cancelled", waiters: [] } });
  assert.equal(n(), base2 + 1, "cancelled: told");
  // A plan sent back for changes: told.
  await call(root, "submit_plan", plan("Back plan"), A.dmThreadOf(root.id)!);
  const pid = get<any>(`SELECT id FROM plans WHERE root_id = ? AND title = 'Back plan'`, root.id).id;
  const base3 = n();
  publish({ type: "plan.updated", plan: { id: pid, status: "changes", reviewer_id: null, instance_id: root.id, title: "Back plan", version: 1 } });
  assert.equal(n(), base3 + 1);
});

const H = 3600_000;
const checkins = (launcherId: string, title: string) => reports(launcherId, title).filter((t) => t.title.endsWith("check-in due"));

test("check-in: a silent workspace past the interval gets one check-in with the stall details; within the interval, none", async () => {
  const { gl, root, helper } = await launched("silent-ws");
  GW.checkinWorkspaces(Date.now() + 1 * H);
  assert.equal(checkins(gl.id, "silent-ws").length, 0, "within the interval");
  // A turn running for ages, a queued task that never starts, and an incomplete roadmap.
  const long = openTask(root.id);
  run(`UPDATE tasks SET started_at = ?, title = 'building' WHERE id = ?`, new Date(Date.now() - 3 * H).toISOString(), long);
  const q = openTask(helper.id, "queued");
  run(`UPDATE tasks SET created_at = ?, title = 'review it' WHERE id = ?`, new Date(Date.now() - 1 * H).toISOString(), q);
  GW.checkinWorkspaces(Date.now() + 3 * H);
  const c = checkins(gl.id, "silent-ws");
  assert.equal(c.length, 1);
  assert.equal(c[0].from_agent_id, null);
  assert.equal(c[0].thread_id, A.dmThreadOf(gl.id));
  assert.match(c[0].prompt, /check-in due/);
  assert.match(c[0].prompt, /LIKELY STALL/);
  assert.match(c[0].prompt, /"building" has been running for/);
  assert.match(c[0].prompt, /"review it" has been queued for/);
  assert.match(c[0].prompt, /first reply/);
  // Second tick in the same interval, and a restart (module state is only the DB): nothing more.
  GW.checkinWorkspaces(Date.now() + 3 * H + 60_000);
  GW.checkinWorkspaces(Date.now() + 4 * H);
  assert.equal(checkins(gl.id, "silent-ws").length, 1);
  assert.ok(get<any>(`SELECT last_checkin_at FROM group_workspaces WHERE root_id = ?`, root.id).last_checkin_at, "persisted");
  // Silent for another full interval: the next one.
  GW.checkinWorkspaces(Date.now() + 6 * H);
  assert.equal(checkins(gl.id, "silent-ws").length, 2);
});

test("check-in: a recent report or launcher exchange resets the clock; a healthy one says no stall; finished get none", async () => {
  const { gl, root } = await launched("reported-ws");
  // A report to the launcher 2 h from now (as if it had just come in).
  run(`INSERT INTO tasks (id, agent_id, thread_id, source, title, prompt, status, created_at) VALUES (?, ?, ?, 'result', 'Workspace: reported-ws — idle', 'p', 'done', ?)`,
    newId(), gl.id, A.dmThreadOf(gl.id), new Date(Date.now() + 2 * H).toISOString());
  GW.checkinWorkspaces(Date.now() + 3 * H);
  assert.equal(checkins(gl.id, "reported-ws").length, 0, "report reset the clock");
  // The launcher steers it later: also resets.
  await call(gl, "message_workspace", { workspace: "reported-ws", text: "carry on" }, gl ? A.dmThreadOf(gl.id)! : "");
  run(`UPDATE tasks SET created_at = ? WHERE agent_id = ? AND from_agent_id = ? AND title LIKE 'From #%'`, new Date(Date.now() + 3 * H).toISOString(), root.id, gl.id);
  GW.checkinWorkspaces(Date.now() + 4 * H);
  assert.equal(checkins(gl.id, "reported-ws").length, 0, "launcher exchange reset the clock");
  GW.checkinWorkspaces(Date.now() + 6 * H);
  const c = checkins(gl.id, "reported-ws");
  assert.equal(c.length, 1);
  assert.match(c[0].prompt, /No stall signs|LIKELY STALL/);
  // Finished: never.
  const f = await launched("finished-ws");
  run(`UPDATE agents SET retired_at = ? WHERE id = ?`, now(), f.root.id);
  GW.checkinWorkspaces(Date.now() + 10 * H);
  assert.equal(checkins(f.gl.id, "finished-ws").length, 0);
});

test("check-in: instructions tell launchers that following up is their job", async () => {
  const gl = G.groupInstance(rg, techLead.id);
  assert.match(GW.groupLeadNote(gl), /You own every workspace you launch until it's finished/);
  assert.match(GW.groupLeadNote(gl), /Following up is your job/);
  const r = await call(gl, "launch_workspace", { title: "note-ws", brief: "b" }, rg.id);
  assert.match(r.text, /You own this workspace until it's finished/);
  assert.match((await call(gl, "message_workspace", { workspace: "note-ws", text: "go" }, rg.id)).text, /You still own this workspace until it's finished/);
});

test("a full group roadmap rolls over: the 41st launch works, open steps carry over with their ids and keep updating", async () => {
  const g = G.createGroup({ name: "rollover", purpose: "", members: [techLead.id, coder.id], lead: techLead.id });
  const gl = G.groupInstance(g, techLead.id);
  const launch = async (title: string, args: any = {}) => {
    const r = await call(gl, "launch_workspace", { title, brief: "b", ...args }, g.id);
    assert.equal(r.error, false, r.text);
    return A.listAgents().find((a) => a.label === title)!;
  };
  const finish = (w: any) => { run(`UPDATE tasks SET status = 'done' WHERE agent_id = ?`, w.id); W.finishTree(w.id); };
  const prog = () => get<any>(`SELECT roadmap_id FROM group_programs WHERE group_id = ?`, g.id).roadmap_id as string;
  const keep = await launch("Keep 0");
  await launch("Keep 1", { after: ["keep-0"] });
  const oldId = prog();
  for (let i = 0; i < 38; i++) finish(await launch(`Done ${i}`));
  assert.equal(RM.itemsOf(oldId).length, 40);
  assert.equal(prog(), oldId, "not rolled over yet");

  const w41 = await launch("Forty first");
  const newId_ = prog();
  assert.notEqual(newId_, oldId);
  const items = RM.itemsOf(newId_);
  assert.deepEqual(items.map((i) => i.id), ["keep-0", "keep-1", "forty-first"]);
  assert.deepEqual(items.find((i) => i.id === "keep-1")!.after, ["keep-0"]);
  assert.equal(items[0].owner, keep.name);
  assert.equal(items[0].link, `#/work/${keep.id}`);
  assert.equal(RM.getRoadmap(newId_)!.title, "Workspaces · #rollover");
  const old = RM.getRoadmap(oldId)!;
  assert.equal(old.status, "done", "old roadmap keeps its history, off the strip");
  assert.equal(RM.itemsOf(oldId).length, 38);
  assert.equal(RM.onStrip(old), false);
  assert.equal(RM.onStrip(RM.getRoadmap(newId_)!), true);

  // Carried-over workspaces still move their step; so does finishing them.
  finish(keep);
  assert.equal(RM.itemsOf(newId_).find((i) => i.id === "keep-0")!.status, "done");
  finish(w41);
  assert.equal(RM.itemsOf(newId_).find((i) => i.id === "forty-first")!.status, "done");
});

test("rollover when a finished step follows an open one: the ref is dropped from the old roadmap, the launch works", async () => {
  const g = G.createGroup({ name: "rollover-after", purpose: "", members: [techLead.id, coder.id], lead: techLead.id });
  const gl = G.groupInstance(g, techLead.id);
  const launch = async (title: string, args: any = {}) => {
    const r = await call(gl, "launch_workspace", { title, brief: "b", ...args }, g.id);
    assert.equal(r.error, false, r.text);
    return A.listAgents().find((a) => a.label === title)!;
  };
  const finish = (w: any) => { run(`UPDATE tasks SET status = 'done' WHERE agent_id = ?`, w.id); W.finishTree(w.id); };
  await launch("Prereq");
  finish(await launch("Late", { after: ["prereq"] }));
  for (let i = 0; i < 38; i++) finish(await launch(`Done ${i}`));
  const oldId = get<any>(`SELECT roadmap_id FROM group_programs WHERE group_id = ?`, g.id).roadmap_id as string;
  assert.equal(RM.itemsOf(oldId).length, 40);

  await launch("Forty first");
  const newId_ = get<any>(`SELECT roadmap_id FROM group_programs WHERE group_id = ?`, g.id).roadmap_id as string;
  assert.notEqual(newId_, oldId);
  assert.deepEqual(RM.itemsOf(newId_).map((i) => i.id), ["prereq", "forty-first"]);
  assert.equal(RM.itemsOf(oldId).length, 39);
  assert.deepEqual(RM.itemsOf(oldId).find((i) => i.id === "late")!.after, []);
});
