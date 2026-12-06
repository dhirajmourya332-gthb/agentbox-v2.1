/**
 * Admin Todos (todos.ts): the cards waiting on the owner per room, group and instance. In-process, throwaway
 * database, agents paused (tasks only queue).
 *
 *   node --disable-warning=ExperimentalWarning --import tsx --test test/todos.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentbox-todos-")));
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
const { run, get, newId, now } = await import("../src/db.ts");
const A = await import("../src/agents.ts");
const G = await import("../src/groups.ts");
const TM = await import("../src/team.ts");
const SR = await import("../src/setupRequests.ts");
const PL = await import("../src/plans.ts");
const AP = await import("../src/approvals.ts");
const AT = await import("../src/attention.ts");
const T = await import("../src/todos.ts");
const bus = await import("../src/bus.ts");
AT.startAttention();
const Fastify = (await import("fastify")).default;
const app = Fastify();
T.registerTodoRoutes(app);
after(async () => { await app.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const mk = (name: string) => A.getAgent(A.createAgent({ name, title: name, summary: name, model: "sonnet", instructions: `# ${name}\n`, interview: {} }).id)!;
const lead = mk("tech-lead"), coder = mk("coder");
run(`UPDATE agents SET can_scale = 1 WHERE id = ?`, lead.id);
const group = G.createGroup({ name: "g1", purpose: "", members: [lead.id, coder.id], lead: lead.id });
const other = G.createGroup({ name: "g2", purpose: "", members: [coder.id], lead: coder.id });
const gl = G.groupInstance(group, lead.id);

const taskIn = (agentId: string, threadId: string) => {
  const id = newId();
  run(`INSERT INTO tasks (id, agent_id, thread_id, source, title, prompt, status, created_at) VALUES (?, ?, ?, 'user', 't', 'p', 'running', ?)`, id, agentId, threadId, now());
  return id;
};
const plan = (title: string) => ({ title, summary: "s", diagram: { before: { nodes: [], edges: [] }, after: { nodes: [{ id: "a", label: "New" }], edges: [] } }, changes: ["add"], wait_for_owner: true });
const ask = async (agent: any, q: string) => {
  const t = TM.teamTools(agent, taskIn(agent.id, A.dmThreadOf(agent.id)!)).find((x: any) => x.name === "ask_owner")!;
  await (t as any).handler({ question: q }, {});
};
const cards = (agent: any, tag: string) => {
  const th = A.dmThreadOf(agent.id)!, tk = taskIn(agent.id, th);
  const s = SR.requestSetup(agent, tk, { title: `setup ${tag}`, for_setup_agent: "do it" }).request;
  // A helper's plan goes to its lead, not the owner: the work's top instance submits the owner's.
  const root = A.rootOf(agent);
  const p = PL.submitPlan(root, taskIn(root.id, A.dmThreadOf(root.id)!), plan(`plan ${tag}`));
  return { s, p, th };
};
const kinds = (todos: any[]) => todos.map((t) => t.kind);
const get_ = async (url: string) => (await app.inject({ method: "GET", url })).json();

// A room (owner-started) with a helper under it, another room, and a workspace launched from the group.
const roomA = A.spawnInstance(coder.id, { label: "A", createdBy: "owner" });
const helperA = A.spawnInstance(coder.id, { label: "hA", createdBy: roomA.id, parentInstanceId: roomA.id });
const roomB = A.spawnInstance(coder.id, { label: "B", createdBy: "owner" });
let ws: any, wsHelper: any;

test("each kind appears for its room's whole tree, setup first; other rooms and agents don't see it", async () => {
  const a = cards(helperA, "a");
  const approval = AP.create(helperA, taskIn(helperA.id, A.dmThreadOf(helperA.id)!), "team_rule", "Add a rule", { rule: "x" });
  await ask(roomA, "Which DB?");
  // The agent repeats the question in its reply (a message of the task that asked).
  const qa = get<any>(`SELECT * FROM attention WHERE title LIKE '%Which DB%'`);
  run(`INSERT INTO messages (id, thread_id, author, task_id, content, created_at) VALUES (?, ?, ?, ?, 'Which DB?', ?)`, newId(), A.dmThreadOf(roomA.id), roomA.id, qa.task_id, now());
  cards(roomB, "b");

  const todos = (await get_(`/api/todos?room=${roomA.id}`)).todos;
  assert.deepEqual(kinds(todos), ["setup", "plan", "approval", "question"]);
  assert.deepEqual(todos.map((t: any) => t.id).slice(0, 3), [a.s.id, a.p.id, approval.id]);
  const setup = todos[0];
  assert.equal(setup.title, "setup a");
  assert.deepEqual(setup.requested_by, { id: helperA.id, name: helperA.name });
  assert.equal(setup.workspace, null);
  assert.equal(setup.status, "pending");
  assert.equal(setup.thread_id, a.th);
  assert.ok(get<any>(`SELECT 1 AS x FROM messages WHERE id = ? AND thread_id = ? AND author = 'setup_request'`, setup.message_id, a.th), "points at the card message");
  assert.equal(todos[3].status, "open");
  assert.ok(todos[3].message_id === null || get(`SELECT 1 FROM messages WHERE id = ?`, todos[3].message_id));

  assert.deepEqual(kinds((await get_(`/api/todos?room=${roomB.id}`)).todos), ["setup", "plan"], "room B has its own two");
  assert.deepEqual(todos.map((t: any) => t.task), todos.map(() => ({ id: roomA.id, label: "A" })), "the work each came from");
  assert.deepEqual(kinds((await get_(`/api/todos?agent=${helperA.id}`)).todos), ["setup", "approval"], "one instance");
  assert.deepEqual(kinds((await get_(`/api/todos?agent=${roomA.id}`)).todos), ["plan", "question"]);
  PL.submitPlan(helperA, taskIn(helperA.id, A.dmThreadOf(helperA.id)!), plan("helper plan"));
  assert.equal((await get_(`/api/todos?room=${roomA.id}`)).todos.length, 4, "a helper's plan is its lead's to decide");
  assert.deepEqual((await get_(`/api/todos?group=${group.id}`)).todos, []);
  assert.equal((await get_(`/api/todos`)).todos.length, 4 + 2);
});

test("oldest first within a kind", async () => {
  const c = cards(helperA, "later");
  const setups = (await get_(`/api/todos?room=${roomA.id}`)).todos.filter((t: any) => t.kind === "setup");
  assert.deepEqual(setups.map((t: any) => t.title), ["setup a", "setup later"]);
  assert.equal(setups[1].id, c.s.id);
});

test("group scope: group instances and every workspace's tree; not another group", async () => {
  const t = TM.teamTools(gl, taskIn(gl.id, group.id)).find((x: any) => x.name === "launch_workspace")!;
  await (t as any).handler({ title: "Payments", brief: "b" }, {});
  ws = A.listAgents().find((a) => a.label === "Payments")!;
  wsHelper = A.spawnInstance(coder.id, { label: "h", createdBy: ws.id, parentInstanceId: ws.id });
  const w = cards(wsHelper, "ws");
  const g = cards(gl, "grp");
  const inGroup = (await get_(`/api/todos?group=${group.id}`)).todos;
  assert.deepEqual(inGroup.map((t: any) => t.id).sort(), [w.s.id, w.p.id, g.s.id, g.p.id].sort());
  const fromWs = inGroup.find((t: any) => t.id === w.s.id);
  assert.deepEqual(fromWs.workspace, { root_id: ws.id, title: "Payments" });
  assert.equal(fromWs.thread_id, group.id, "shown in the group chat (mirrored card)");
  assert.equal(inGroup.find((t: any) => t.id === g.s.id).workspace, null);
  assert.deepEqual((await get_(`/api/todos?group=${other.id}`)).todos, []);
  // The workspace's own room sees its cards, with the card in its own conversation.
  const room = (await get_(`/api/todos?room=${ws.id}`)).todos;
  assert.deepEqual(room.map((t: any) => t.id).sort(), [w.s.id, w.p.id].sort());
  assert.equal(room.find((t: any) => t.id === w.s.id).thread_id, w.th);
  assert.equal((await get_(`/api/todos?room=${roomA.id}`)).todos.some((t: any) => t.id === w.s.id), false);
});

test("a resolved card leaves the list: setup rejected, plan decided, approval rejected, question seen", async () => {
  const before = (await get_(`/api/todos?room=${roomA.id}`)).todos;
  const find = (k: string) => before.find((t: any) => t.kind === k);
  run(`UPDATE setup_requests SET status = 'rejected' WHERE id = ?`, find("setup").id);
  run(`UPDATE plans SET status = 'approved' WHERE id = ?`, find("plan").id);
  run(`UPDATE approvals SET status = 'rejected' WHERE id = ?`, find("approval").id);
  AT.markSeen(find("question").id); // opening the room: still waiting
  assert.ok((await get_(`/api/todos?room=${roomA.id}`)).todos.some((t: any) => t.kind === "question"));
  const m = find("question").message_id;
  assert.ok(m, "the question points at the agent's message");
  bus.publish({ type: "message.created", message: { id: newId(), thread_id: A.dmThreadOf(roomA.id), author: "user", content: "hi", reply_to: null } });
  assert.ok((await get_(`/api/todos?room=${roomA.id}`)).todos.some((t: any) => t.kind === "question"), "a plain owner message doesn't answer it");
  bus.publish({ type: "message.created", message: { id: newId(), thread_id: A.dmThreadOf(roomA.id), author: "user", content: "Postgres", reply_to: m } });
  const left = (await get_(`/api/todos?room=${roomA.id}`)).todos;
  assert.deepEqual(left.map((t: any) => t.title), ["setup later"], "only the second setup remains");
});

test("not included: shared plans, a lead's pending plans, replies, in-progress setup, plan/setup attention rows", async () => {
  const after0 = (await get_(`/api/todos?room=${roomB.id}`)).todos.filter((t: any) => t.kind === "plan");
  const before = 2;
  const planId = after0[0].id;
  run(`UPDATE plans SET status = 'shared' WHERE id = ?`, planId); // shared: there to look at, not waited on
  assert.deepEqual(kinds((await get_(`/api/todos?room=${roomB.id}`)).todos), ["setup"]);
  run(`UPDATE plans SET status = 'pending' WHERE id = ?`, planId);
  run(`UPDATE setup_requests SET status = 'in_progress' WHERE requester_id = ?`, roomB.id);
  run(`INSERT INTO attention (id, kind, agent_id, task_id, room_id, title, created_at) VALUES (?, 'reply', ?, NULL, ?, 'r', ?)`, newId(), roomB.id, roomB.id, now());
  run(`INSERT INTO attention (id, kind, agent_id, task_id, room_id, title, created_at) VALUES (?, 'question', ?, NULL, NULL, 'agentbox started a helper: x', ?)`, newId(), roomB.id, now());
  const after_ = (await get_(`/api/todos?room=${roomB.id}`)).todos;
  assert.deepEqual(kinds(after_), ["plan"], `was ${before}; the setup went in progress, the rest isn't a decision`);
  run(`UPDATE plans SET reviewer_id = ? WHERE id = ?`, lead.id, after_[0].id);
  assert.deepEqual((await get_(`/api/todos?room=${roomB.id}`)).todos, []);
});

test("counts match the lists, per room, group and instance", async () => {
  const c = await get_(`/api/todos/counts`);
  for (const r of [roomA, roomB, ws]) assert.equal(c.rooms[r.id] ?? 0, (await get_(`/api/todos?room=${r.id}`)).todos.length, r.label);
  assert.equal(c.groups[group.id], (await get_(`/api/todos?group=${group.id}`)).todos.length);
  assert.equal(c.groups[other.id], undefined);
  assert.equal(c.agents[wsHelper.id], (await get_(`/api/todos?agent=${wsHelper.id}`)).todos.length);
  assert.equal(c.total, (await get_(`/api/todos`)).todos.length);
});

test("Mark answered resolves a question; seen never does", async () => {
  await ask(roomB, "Which region?");
  const q = get<any>(`SELECT * FROM attention WHERE title LIKE '%Which region%'`);
  AT.markSeen(q.id);
  assert.ok((await get_(`/api/todos?room=${roomB.id}`)).todos.some((t: any) => t.id === q.id));
  const r = await app.inject({ method: "POST", url: `/api/attention/${q.id}/answered` });
  assert.equal(r.statusCode, 404, "this test app has no attention route");
  AT.markAnswered(q.id);
  assert.ok(!(await get_(`/api/todos?room=${roomB.id}`)).todos.some((t: any) => t.id === q.id));
});

test("a todos.changed event follows a card being raised or decided", async () => {
  T.startTodos();
  const { subscribe } = await import("../src/bus.ts");
  let n = 0;
  const off = subscribe((e: any) => { if (e.type === "todos.changed") n++; });
  const c = cards(roomB, "ev");
  assert.ok(n >= 2, `raised: ${n}`);
  n = 0;
  PL.decidePlan(c.p.id, "reject", "no");
  assert.ok(n >= 1, "decided");
  off?.();
});
