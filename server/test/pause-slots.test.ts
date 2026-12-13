/**
 * Turns waiting for a slot when a pause comes: the slot is given back and they run only after resume (pause all, and one group). Slots: 1.
 * (Pause one group: its turns (group chat, workspace tree, department requests, routines it made) are held and run on
 * resume.) In-process against a throwaway database with the
 * SDK's query faked (no Claude is run).
 *
 *   node --disable-warning=ExperimentalWarning --import tsx --test test/pause-slots.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentbox-slots-")));
const dirs = Object.fromEntries(["data", "agents", "work", "skills", "team", "secrets", "integrations"].map((d) => {
  fs.mkdirSync(path.join(tmp, d), { recursive: true });
  return [d, path.join(tmp, d)];
}));
const configFile = path.join(tmp, "config.yaml");
fs.writeFileSync(configFile, `host: lima\naccess: ssh-tunnel\nuser: ${os.userInfo().username}\npaths: { data: ${dirs.data}, work: ${dirs.work}, agents: ${dirs.agents}, skills: ${dirs.skills}, team: ${dirs.team}, secrets: ${dirs.secrets}, integrations: ${dirs.integrations} }\nmodules: { display: false }\n`);
Object.assign(process.env, {
  AGENTBOX_CONFIG: configFile, AGENTBOX_DATA: dirs.data, AGENTBOX_AGENTS: dirs.agents, AGENTBOX_WORK: dirs.work, AGENTBOX_SKILLS: dirs.skills,
  AGENTBOX_TEAM: dirs.team, AGENTBOX_SECRETS: dirs.secrets, AGENTBOX_INTEGRATIONS: dirs.integrations, AGENTBOX_CLI: "/nonexistent/agentbox",
  AGENTBOX_PROGRESS_TICK_MS: "3600000", NO_COLOR: "1", AGENTBOX_MAX_RUNNING: "1",
});


const { get } = await import("../src/db.ts");
const { setPaused } = await import("../src/control.ts");
const A = await import("../src/agents.ts");
const G = await import("../src/groups.ts");
const RU = await import("../src/runner.ts");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
setPaused(false);

/** Turns of the "hog" agent hold the only slot until released; everyone else answers at once. */
let release: () => void = () => {};
const held = new Promise<void>((r) => { release = r; });
RU.setQueryForTests(((args: any) => (async function* () {
  yield { type: "system", subtype: "init", session_id: "s1" };
  if (String(args.prompt).includes("hog")) await held;
  yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "ok" }] } };
  yield { type: "result", subtype: "success", session_id: "s1", result: "ok", total_cost_usd: 0 };
})()) as any);

const until = async (fn: () => boolean, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 30)); }
};
const status = (id: string) => get<any>(`SELECT status FROM tasks WHERE id = ?`, id).status;
const settle = () => new Promise((r) => setTimeout(r, 400));
const role = A.getAgent(A.createAgent({ name: "r", title: "r", summary: "r", model: "sonnet", instructions: "# r\n", interview: {} }).id)!;
const group = G.createGroup({ name: "alpha", purpose: "", members: [role.id], lead: role.id });
const inst = (label: string, createdBy = "owner") => A.spawnInstance(role.id, { label, createdBy });
const queue = (agentId: string, prompt: string, threadId?: string) =>
  RU.enqueueTask({ agentId, threadId: threadId ?? A.dmThreadOf(agentId)!, source: "user", title: prompt, prompt, input: null });

const hog = inst("hog");
const hogTask = queue(hog.id, "hog");
await until(() => status(hogTask.id) === "running"); // the only slot is taken

test("pause all while turns wait for a slot: nothing starts when the slot frees, until resume", async () => {
  const waiting = [queue(inst("a").id, "go"), queue(inst("b").id, "go")];
  await settle();
  assert.deepEqual(waiting.map((t) => status(t.id)), ["queued", "queued"]);
  RU.pauseAll(false);
  release();
  await until(() => status(hogTask.id) === "done");
  await settle();
  assert.deepEqual(waiting.map((t) => status(t.id)), ["queued", "queued"], "paused: nothing new starts");
  setPaused(false);
  await until(() => waiting.every((t) => status(t.id) === "done"));
});

test("pause one group while its turn waits for a slot: held until resume, others run", async () => {
  // Take the only slot again with a turn that runs until the test lets it go.
  const gate = inst("gate");
  let free: () => void = () => {};
  RU.setQueryForTests(((args: any) => (async function* () {
    yield { type: "system", subtype: "init", session_id: "s2" };
    if (String(args.prompt).includes("block")) await new Promise<void>((r) => { free = r; });
    yield { type: "result", subtype: "success", session_id: "s2", result: "ok", total_cost_usd: 0 };
  })()) as any);
  const blocker = queue(gate.id, "block");
  await until(() => status(blocker.id) === "running");
  const inside = queue(G.groupInstance(group, role.id).id, "go", group.id);
  const outside = queue(inst("out").id, "go");
  await settle();
  assert.deepEqual([status(inside.id), status(outside.id)], ["queued", "queued"]);
  G.pauseGroup(group.id);
  free();
  await until(() => status(outside.id) === "done");
  await settle();
  assert.equal(status(inside.id), "queued", "the group's turn gave the slot back and waits");
  G.resumeGroup(group.id);
  await until(() => status(inside.id) === "done");
});
