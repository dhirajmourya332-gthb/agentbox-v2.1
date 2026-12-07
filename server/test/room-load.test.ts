/**
 * Big task rooms load light: roomView sends task previews (full text via GET /api/tasks/:id), Documents
 * still lists everything without building the room view. In-process, throwaway database.
 *
 *   node --disable-warning=ExperimentalWarning --import tsx --test test/room-load.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentbox-roomload-")));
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
const W = await import("../src/work.ts");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const role = A.createAgent({ name: "coder", title: "Coder", summary: "codes", model: "sonnet", instructions: "# coder\n", interview: {} });
const lead = A.spawnInstance(role.id, { label: "Big room", createdBy: "owner", asLead: true });
const child = A.spawnInstance(role.id, { label: "child", createdBy: `lead:${lead.id}`, parentInstanceId: lead.id, asLead: true });
const thread = A.dmThreadOf(child.id)!;
const long = (n: number, c: string) => c.repeat(n);
let n = 0;
const addTask = (prompt: string, result: string | null) => {
  const id = newId();
  run(`INSERT INTO tasks (id, agent_id, thread_id, source, prompt, status, result, created_at) VALUES (?,?,?,?,?,?,?,?)`,
    id, child.id, thread, "agent", prompt, "done", result, new Date(Date.UTC(2026, 0, 1, 0, 0, n++)).toISOString());
  return id;
};

test("roomView sends tasks with short previews and their full lengths", () => {
  const big = addTask(long(5000, "p"), long(9000, "r"));
  const small = addTask("short prompt", null);
  const v = W.roomView(lead.id);
  const t = (v.tasks as any[]).find((x) => x.id === big);
  assert.equal(t.prompt.length, W.TASK_PREVIEW);
  assert.equal(t.result.length, W.TASK_PREVIEW);
  assert.equal(t.prompt_len, 5000);
  assert.equal(t.result_len, 9000);
  const s = (v.tasks as any[]).find((x) => x.id === small);
  assert.equal(s.prompt, "short prompt");
  assert.equal(s.result, null);
  assert.equal(s.result_len, 0);
  // The database still holds the full text (what GET /api/tasks/:id returns).
  assert.equal(get<any>(`SELECT prompt FROM tasks WHERE id = ?`, big).prompt.length, 5000);
});

test("the room payload stays small however long task text is", () => {
  for (let i = 0; i < 200; i++) addTask(long(3000, "x"), long(3000, "y"));
  const bytes = JSON.stringify(W.roomView(lead.id)).length;
  assert.ok(bytes < 200 * 1200, `room view is ${bytes} bytes`);
});

test("Documents lists everything (steps' writes and the shared folder) without the room view", () => {
  const root = A.getAgent(lead.id)!;
  const ws = A.ensureWorkspace(root);
  run(`UPDATE agents SET workspace = ? WHERE id = ?`, ws, lead.id);
  fs.writeFileSync(path.join(ws, "notes", "plan.md"), "# plan\n");
  const doc = path.join(ws, "scripts", "report.md");
  fs.writeFileSync(doc, "# report\n");
  const id = addTask("write it", "ok");
  run(`INSERT INTO steps (id, task_id, seq, kind, name, summary, input, output, status, started_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    newId(), id, 0, "tool", "Write", doc, null, null, "done", now());
  const docs = W.roomDocuments(lead.id).map((d) => d.path);
  assert.ok(docs.includes(doc));
  assert.ok(docs.includes(path.join(ws, "notes", "plan.md")));
  assert.throws(() => W.roomDocuments(newId()), /No such task/);
});

test("the portal patches a loaded room from live events (web/src/roomLive.ts)", async () => {
  const { applyRoomEvent } = await import("../../web/src/roomLive.ts");
  const v: any = {
    threads: [{ id: "t1" }], tasks: [{ id: "k1", thread_id: "t1", created_at: "2" }], steps: [], messages: [{ id: "m1", thread_id: "t1", created_at: "1", content: "a" }],
  };
  // A new message in the room is added in time order; one for another room changes nothing.
  assert.deepEqual(applyRoomEvent(v, { type: "message.created", message: { id: "m2", thread_id: "t1", created_at: "3" } }).messages.map((m: any) => m.id), ["m1", "m2"]);
  assert.deepEqual(applyRoomEvent(v, { type: "message.created", message: { id: "m0", thread_id: "t1", created_at: "0" } }).messages.map((m: any) => m.id), ["m0", "m1"]);
  assert.equal(applyRoomEvent(v, { type: "message.created", message: { id: "x", thread_id: "other", created_at: "9" } }), v);
  // Repeats merge instead of duplicating.
  assert.equal(applyRoomEvent(v, { type: "message.created", message: { id: "m1", thread_id: "t1", content: "b" } }).messages.length, 1);
  // Task and step updates.
  assert.equal(applyRoomEvent(v, { type: "task.updated", task: { id: "k1", thread_id: "t1", status: "done" } }).tasks[0].status, "done");
  assert.equal(applyRoomEvent(v, { type: "task.updated", task: { id: "k2", thread_id: "t1", created_at: "5" } }).tasks.length, 2);
  assert.equal(applyRoomEvent(v, { type: "step.updated", step: { id: "s1", task_id: "k1", seq: 0 } }).steps.length, 1);
  assert.equal(applyRoomEvent(v, { type: "step.updated", step: { id: "s2", task_id: "nope", seq: 0 } }), v);
  assert.equal(applyRoomEvent(v, { type: "agent.status" }), v);
});
