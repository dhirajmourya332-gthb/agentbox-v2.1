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
const { run, get, newId, now, all: D_all } = await import("../src/db.ts");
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

// --- pagination -------------------------------------------------------------------------------
const lead2 = A.spawnInstance(role.id, { label: "Paged room", createdBy: "owner", asLead: true });
const kid2 = A.spawnInstance(role.id, { label: "kid", createdBy: `lead:${lead2.id}`, parentInstanceId: lead2.id, asLead: true });
const threads2 = [A.dmThreadOf(lead2.id)!, A.dmThreadOf(kid2.id)!];
const TOTAL = 457;
const ids: string[] = [];
for (let i = 0; i < TOTAL; i++) {
  // Pairs share a timestamp (ties), alternating threads: the cursor must break ties by id.
  const id = `m${String(i).padStart(4, "0")}`;
  ids.push(id);
  run(`INSERT INTO messages (id, thread_id, author, task_id, content, created_at) VALUES (?,?,?,?,?,?)`,
    id, threads2[i % 2], "user", null, `msg ${i}`, new Date(Date.UTC(2026, 1, 1, 0, 0, Math.floor(i / 2))).toISOString());
}

test("roomView returns the newest page with has_more and a cursor", () => {
  const v = W.roomView(lead2.id);
  assert.equal(v.messages.length, W.ROOM_PAGE);
  assert.equal(v.has_more, true);
  assert.deepEqual(v.messages.map((m: any) => m.id), ids.slice(-W.ROOM_PAGE));
  const first = v.messages[0] as any;
  assert.equal(v.cursor, `${first.created_at}|${first.id}`);
  // A small room is complete.
  const small = W.roomView(lead.id);
  assert.equal(small.has_more, false);
});

test("paging back through a room has no gaps or duplicates, ties included", () => {
  const v = W.roomView(lead2.id);
  let got = (v.messages as any[]).map((m) => m.id);
  let cursor = v.cursor!, more = v.has_more, pages = 0;
  while (more) {
    const p = W.roomMessages(lead2.id, { before: cursor, limit: 100 });
    assert.ok(p.messages.length <= 100);
    got = [...p.messages.map((m: any) => m.id), ...got];
    cursor = p.cursor!; more = p.has_more; pages++;
  }
  assert.deepEqual(got, ids);
  assert.equal(pages, 3);
  assert.equal(new Set(got).size, TOTAL);
  // A cursor in the middle of a tie: the page ends right before it.
  const mid = W.roomMessages(lead2.id, { before: `${new Date(Date.UTC(2026, 1, 1, 0, 0, 10)).toISOString()}|m0021`, limit: 3 });
  assert.deepEqual(mid.messages.map((m: any) => m.id), ["m0018", "m0019", "m0020"]);
});

test("loading back to a message returns one gap-free stretch that includes it", () => {
  const v = W.roomView(lead2.id);
  const p = W.roomMessages(lead2.id, { before: v.cursor!, until: "m0010", limit: 50 });
  assert.equal(p.messages[0].id, "m0010");
  assert.equal(p.messages.at(-1).id, "m0256");
  assert.equal(p.has_more, true);
  assert.equal(p.messages.length, 257 - 10);
  assert.throws(() => W.roomMessages(lead2.id, { until: "nope" }), /No such message/);
  assert.throws(() => W.roomMessages(lead2.id, { before: "garbage" }), /Bad cursor/);
  assert.throws(() => W.roomMessages(newId(), {}), /No such task/);
});

test("all: true returns every message (agents reading a room)", () => {
  const v = W.roomView(lead2.id, { all: true });
  assert.equal(v.messages.length, TOTAL);
  assert.equal(v.has_more, false);
});

test("the web merges refetches and older pages without losing or doubling messages (web/src/roomLive.ts)", async () => {
  const { prependOlder, refetched } = await import("../../web/src/roomLive.ts");
  const msg = (i: number) => ({ id: `m${i}`, created_at: String(i) });
  const view = (a: number, b: number, more: boolean): any => ({ root: { id: "r" }, messages: Array.from({ length: b - a + 1 }, (_, k) => msg(a + k)), has_more: more, cursor: `${a}|m${a}` });
  const held = view(50, 59, true);
  const older = prependOlder(held, { messages: [msg(40), msg(41), msg(59)], has_more: false, cursor: "40|m40" });
  assert.deepEqual(older.messages.map((m: any) => m.id.slice(1)), ["40", "41", ...Array.from({ length: 10 }, (_, k) => String(50 + k))]);
  assert.equal(older.has_more, false);
  // Fresh newest page (55–62) over a view holding 40–59: keeps 40–54, takes 55–62.
  const merged = refetched(older, view(55, 62, true));
  assert.deepEqual(merged.messages.map((m: any) => Number(m.id.slice(1))), [40, 41, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62]);
  assert.equal(merged.has_more, false);
  // No overlap (events missed): the fresh page stands alone.
  assert.equal(refetched(held, view(80, 90, true)).messages.length, 11);
});

test("messages are indexed by author and by task (todos and roadmaps look cards up that way)", () => {
  const idx = (D_all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'messages'`)).map((r) => r.name);
  assert.ok(idx.includes("messages_author") && idx.includes("messages_task"), idx.join(","));
  assert.ok(D_all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'agents'`).some((r) => r.name === "agents_parent"));
});

// --- an agent's chat (threadPage) ---------------------------------------------------------------
test("threadPage: newest page, tasks only for loaded messages (as previews), older pages without gaps", () => {
  // threads2[0] holds the even-numbered messages (229 of them): give some a task.
  const tid = threads2[0];
  const owner = A.dmThreadOf(lead2.id)!;
  assert.equal(tid, owner);
  const oldTask = newId(), newTask = newId();
  for (const [id, at] of [[oldTask, "2026-01-01T00:00:00.000Z"], [newTask, "2026-01-02T00:00:00.000Z"]] as const) {
    run(`INSERT INTO tasks (id, agent_id, thread_id, source, prompt, status, result, created_at) VALUES (?,?,?,?,?,?,?,?)`, id, lead2.id, tid, "user", long(2000, "p"), "done", long(2000, "r"), at);
  }
  run(`UPDATE messages SET task_id = ? WHERE id = 'm0000'`, oldTask);
  run(`UPDATE messages SET task_id = ? WHERE id = 'm0456'`, newTask);
  const p = W.threadPage(tid, { limit: 100 });
  assert.equal(p.messages.length, 100);
  assert.equal(p.has_more, true);
  assert.ok(p.messages.every((m: any, i: number, a: any[]) => i === 0 || a[i - 1].created_at <= m.created_at));
  // Only the newest tasks (the cap is far above 2 here, so both show): previews + lengths.
  const t = (p.tasks as any[]).find((x) => x.id === newTask);
  assert.equal(t.prompt.length, W.TASK_PREVIEW);
  assert.equal(t.prompt_len, 2000);
  // Walk back to the start: every message exactly once, and the old message's task arrives with its page.
  let got = p.messages.map((m: any) => m.id), cursor = p.cursor!, more = p.has_more, tasks = new Set((p.tasks as any[]).map((x) => x.id));
  while (more) {
    const o = W.threadPage(tid, { before: cursor, limit: 60 });
    assert.deepEqual(o.steps, []);
    got = [...o.messages.map((m: any) => m.id), ...got];
    for (const x of o.tasks as any[]) tasks.add(x.id);
    cursor = o.cursor!; more = o.has_more;
  }
  const evens = ids.filter((_, i) => i % 2 === 0);
  assert.deepEqual(got, evens);
  assert.ok(tasks.has(oldTask));
  // Back to a given message in one stretch.
  const back = W.threadPage(tid, { before: p.cursor!, until: "m0010", limit: 20 });
  assert.equal(back.messages[0].id, "m0010");
  assert.throws(() => W.threadPage(tid, { until: "m0001" }), /No such message/);
});
