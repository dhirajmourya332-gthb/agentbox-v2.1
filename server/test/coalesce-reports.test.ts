/**
 * Several reports queued for one lead and thread are read in one turn: the running one absorbs the queued others
 * (quietly, marked done); other sources, threads and agents are left alone; a held turn absorbs nothing.
 * In-process against a throwaway database with the SDK's query faked.
 *
 *   node --disable-warning=ExperimentalWarning --import tsx --test test/coalesce-reports.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentbox-coalesce-")));
const dirs = Object.fromEntries(["data", "agents", "work", "skills", "team", "secrets", "integrations"].map((d) => {
  fs.mkdirSync(path.join(tmp, d), { recursive: true });
  return [d, path.join(tmp, d)];
}));
const configFile = path.join(tmp, "config.yaml");
fs.writeFileSync(configFile, `host: lima\naccess: ssh-tunnel\nuser: ${os.userInfo().username}\npaths: { data: ${dirs.data}, work: ${dirs.work}, agents: ${dirs.agents}, skills: ${dirs.skills}, team: ${dirs.team}, secrets: ${dirs.secrets}, integrations: ${dirs.integrations} }\nmodules: { display: false }\n`);
Object.assign(process.env, {
  AGENTBOX_CONFIG: configFile, AGENTBOX_DATA: dirs.data, AGENTBOX_AGENTS: dirs.agents, AGENTBOX_WORK: dirs.work, AGENTBOX_SKILLS: dirs.skills,
  AGENTBOX_TEAM: dirs.team, AGENTBOX_SECRETS: dirs.secrets, AGENTBOX_INTEGRATIONS: dirs.integrations, AGENTBOX_CLI: "/nonexistent/agentbox",
  AGENTBOX_PROGRESS_TICK_MS: "3600000", NO_COLOR: "1",
});

const { all, get, run } = await import("../src/db.ts");
const { setPaused } = await import("../src/control.ts");
const A = await import("../src/agents.ts");
const G = await import("../src/groups.ts");
const RU = await import("../src/runner.ts");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
setPaused(false);

/** A fake query that records its prompts; while `hold` is set the turn waits until released. */
let hold: Promise<void> | null = null;
const prompts: string[] = [];
RU.setQueryForTests(((args: any) => (async function* () {
  prompts.push(String(args.prompt));
  yield { type: "system", subtype: "init", session_id: "s1" };
  if (hold) await hold;
  yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "ok" }] } };
  yield { type: "result", subtype: "success", session_id: "s1", result: "ok", total_cost_usd: 0 };
})()) as any);

const until = async (fn: () => boolean, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 30)); }
};
const row = (id: string) => get<any>(`SELECT * FROM tasks WHERE id = ?`, id);
const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms));
const mk = (name: string) => A.getAgent(A.createAgent({ name, title: name, summary: name, model: "sonnet", instructions: `# ${name}\n`, interview: {} }).id)!;
const lead = A.spawnInstance(mk("lead").id, { label: "Lead", createdBy: "owner" });
const lead2 = A.spawnInstance(mk("lead2").id, { label: "Lead2", createdBy: "owner" });
const dm = A.dmThreadOf(lead.id)!;
const enqueue = (agentId: string, threadId: string, source: any, title: string, prompt = `body of ${title}`) =>
  RU.enqueueTask({ agentId, threadId, source, title, prompt, input: null });
const report = (title: string, threadId = dm, agentId = lead.id) => enqueue(agentId, threadId, "result", `Report: ${title}`);
const otherThread = G.createGroup({ name: "alpha", purpose: "", members: [lead.id], lead: lead.id }).id; // a different thread of the same agent
/** Hold the lead's slot with a running turn, so what follows queues behind it. */
const block = async () => {
  let release!: () => void;
  hold = new Promise<void>((r) => { release = r; });
  const t = enqueue(lead.id, dm, "user", "busy");
  await until(() => row(t.id).status === "running");
  return () => { hold = null; release(); };
};

test("three queued reports become one turn, oldest first; the others are delivered quietly", async () => {
  prompts.length = 0;
  const release = await block();
  const [a, b, c] = [report("one"), report("two"), report("three")];
  const before = get<any>(`SELECT COUNT(*) AS n FROM tasks`).n;
  release();
  await until(() => ["done", "failed"].includes(row(a.id).status) && row(b.id).status === "done" && row(c.id).status === "done");
  await settle();
  const merged = prompts.find((p) => p.includes("3 reports arrived"))!;
  assert.ok(merged, "one prompt carries all three");
  const at = ["Report: one", "Report: two", "Report: three"].map((t) => merged.indexOf(`## Report`) >= 0 ? merged.indexOf(`: ${t}`) : -1);
  assert.ok(at[0] > 0 && at[0] < at[1] && at[1] < at[2]);
  for (const t of ["body of Report: one", "body of Report: two", "body of Report: three"]) assert.ok(merged.includes(t));
  assert.equal(prompts.filter((p) => p.includes("body of Report")).length, 1, "a single turn ran");
  assert.equal(row(a.id).title, "Reports: one (+2 more)");
  assert.equal(row(a.id).status, "done");
  for (const t of [b, c]) {
    assert.equal(row(t.id).status, "done");
    assert.equal(row(t.id).result, "Delivered together with Reports: one (+2 more)");
    assert.equal(row(t.id).started_at, null);
  }
  assert.equal(get<any>(`SELECT COUNT(*) AS n FROM tasks`).n, before, "no extra turns or reports were queued");
});

test("a single report is unchanged", async () => {
  prompts.length = 0;
  const t = report("solo");
  await until(() => row(t.id).status === "done");
  assert.equal(row(t.id).title, "Report: solo");
  assert.ok(!prompts.some((p) => p.includes("reports arrived")));
  assert.ok(prompts.some((p) => p.includes("body of Report: solo")));
});

test("reports for another thread or agent are not absorbed, nor are other sources", async () => {
  prompts.length = 0;
  const release = await block();
  const first = report("first");
  const thread = report("elsewhere", otherThread);
  const agent = report("theirs", A.dmThreadOf(lead2.id)!, lead2.id);
  const msg = enqueue(lead.id, dm, "user", "owner says hi");
  const second = report("second");
  release();
  await until(() => [first, thread, agent, msg, second].every((t) => ["done", "failed"].includes(row(t.id).status)));
  assert.equal(row(first.id).title, "Reports: first (+1 more)");
  assert.equal(row(second.id).result, "Delivered together with Reports: first (+1 more)");
  for (const t of [thread, agent, msg]) assert.notEqual(row(t.id).result?.startsWith("Delivered together"), true);
  assert.equal(row(msg.id).status, "done");
  assert.ok(prompts.some((p) => p.includes("body of owner says hi")), "the owner message ran as its own turn");
  assert.equal(all<any>(`SELECT 1 FROM tasks WHERE title = 'Report: elsewhere' AND started_at IS NOT NULL`).length, 1);
});

test("with the group paused nothing is absorbed until resume", async () => {
  prompts.length = 0;
  setPaused(true);
  const a = report("p1");
  const b = report("p2");
  await settle();
  assert.equal(row(a.id).status, "queued");
  assert.equal(row(b.id).status, "queued");
  assert.equal(row(a.id).title, "Report: p1");
  setPaused(false);
  await until(() => row(a.id).status === "done" && row(b.id).status === "done");
  assert.equal(row(a.id).title, "Reports: p1 (+1 more)");
  assert.equal(row(b.id).started_at, null);
});
