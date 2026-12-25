/**
 * The agents-running-at-once setting applies without a restart: raising it starts a queued turn at once, lowering it
 * never stops running turns. In-process against a throwaway database with the SDK's query faked (no Claude is run).
 *
 *   node --disable-warning=ExperimentalWarning --import tsx --test test/running-limit.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentbox-running-")));
const dirs = Object.fromEntries(["data", "agents", "work", "skills", "team", "secrets", "integrations"].map((d) => {
  fs.mkdirSync(path.join(tmp, d), { recursive: true });
  return [d, path.join(tmp, d)];
}));
const configFile = path.join(tmp, "config.yaml");
fs.writeFileSync(configFile, `host: lima\naccess: ssh-tunnel\nuser: ${os.userInfo().username}\npaths: { data: ${dirs.data}, work: ${dirs.work}, agents: ${dirs.agents}, skills: ${dirs.skills}, team: ${dirs.team}, secrets: ${dirs.secrets}, integrations: ${dirs.integrations} }\nmodules: { display: false }\n`);
delete process.env.AGENTBOX_MAX_RUNNING;
Object.assign(process.env, {
  AGENTBOX_CONFIG: configFile, AGENTBOX_DATA: dirs.data, AGENTBOX_AGENTS: dirs.agents, AGENTBOX_WORK: dirs.work, AGENTBOX_SKILLS: dirs.skills,
  AGENTBOX_TEAM: dirs.team, AGENTBOX_SECRETS: dirs.secrets, AGENTBOX_INTEGRATIONS: dirs.integrations, AGENTBOX_CLI: "/nonexistent/agentbox",
  AGENTBOX_PROGRESS_TICK_MS: "3600000", NO_COLOR: "1",
});

const { get } = await import("../src/db.ts");
const { setPaused } = await import("../src/control.ts");
const A = await import("../src/agents.ts");
const RU = await import("../src/runner.ts");
const ST = await import("../src/settings.ts");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
setPaused(false);

/** Every turn holds its slot until the test releases it. */
const releases: (() => void)[] = [];
RU.setQueryForTests(((args: any) => (async function* () {
  yield { type: "system", subtype: "init", session_id: "s1" };
  await new Promise<void>((r) => releases.push(r));
  yield { type: "result", subtype: "success", session_id: "s1", result: "ok", total_cost_usd: 0 };
})()) as any);

const until = async (fn: () => boolean, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 30)); }
};
const status = (id: string) => get<any>(`SELECT status FROM tasks WHERE id = ?`, id).status;
const settle = () => new Promise((r) => setTimeout(r, 300));
const role = A.getAgent(A.createAgent({ name: "r", title: "r", summary: "r", model: "sonnet", instructions: "# r\n", interview: {} }).id)!;
const queue = (label: string) => {
  const id = A.spawnInstance(role.id, { label, createdBy: "owner" }).id;
  return RU.enqueueTask({ agentId: id, threadId: A.dmThreadOf(id)!, source: "user", title: label, prompt: label, input: null });
};

test("raising the limit releases a queued turn; lowering it stops nothing and holds new turns", async () => {
  ST.updateSettings({ max_running_turns: 1 });
  const first = queue("one");
  await until(() => status(first.id) === "running");
  const second = queue("two");
  await settle();
  assert.equal(status(second.id), "queued", "the only slot is taken");
  assert.equal(ST.settingsView().running_turns, 1);

  ST.updateSettings({ max_running_turns: 2 });
  await until(() => status(second.id) === "running");
  assert.equal(status(first.id), "running");

  ST.updateSettings({ max_running_turns: 1 });
  const third = queue("three");
  await settle();
  assert.deepEqual([status(first.id), status(second.id), status(third.id)], ["running", "running", "queued"], "running turns are left alone");
  releases.shift()!(); // first ends: still 1 running (the limit), so the third keeps waiting
  await until(() => status(first.id) === "done");
  await settle();
  assert.equal(status(third.id), "queued");
  releases.shift()!();
  await until(() => status(third.id) === "running");
  while (releases.length) releases.shift()!();
  await until(() => status(third.id) === "done");
});
