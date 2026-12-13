/**
 * A turn records its token usage (incl. prompt-cache tokens) on the task, summed over continuations.
 * In-process against a throwaway database, with the SDK's query faked (no Claude is run).
 *
 *   node --disable-warning=ExperimentalWarning --import tsx --test test/token-usage.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentbox-usage-")));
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

const { all, get } = await import("../src/db.ts");
const { setPaused } = await import("../src/control.ts");
const A = await import("../src/agents.ts");
const RU = await import("../src/runner.ts");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const coder = A.createAgent({ name: "coder", title: "Coder", summary: "codes", model: "sonnet", instructions: "# coder\n", interview: {} });
setPaused(false);
const until = async (fn: () => boolean, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 50)); }
};
function script(results: { subtype: string; usage?: any }[]) {
  let n = 0;
  RU.setQueryForTests(((_args: any) => {
    const r = results[Math.min(n++, results.length - 1)];
    return (async function* () {
      yield { type: "system", subtype: "init", session_id: "s1" };
      yield { type: "result", subtype: r.subtype, session_id: "s1", result: "ok", total_cost_usd: 0.5, usage: r.usage };
    })();
  }) as any);
}
async function runTurn(label: string) {
  const t = A.spawnInstance(coder.id, { label, createdBy: "owner", asLead: true });
  const task = RU.enqueueTask({ agentId: t.id, threadId: A.dmThreadOf(t.id)!, source: "user", title: label, prompt: "go" });
  await until(() => ["done", "failed"].includes(get<any>(`SELECT status FROM tasks WHERE id = ?`, task.id).status));
  return get<any>(`SELECT * FROM tasks WHERE id = ?`, task.id);
}

test("a result's usage is stored on the task and exposed by task rows", async () => {
  script([{ subtype: "success", usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 300, cache_creation_input_tokens: 40 } }]);
  const row = await runTurn("Usage");
  assert.equal(row.status, "done", row.error);
  assert.deepEqual([row.input_tokens, row.output_tokens, row.cache_read_tokens, row.cache_write_tokens], [10, 20, 300, 40]);
});

test("continuations of a turn are summed", async () => {
  const u = { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 };
  script([{ subtype: "error_max_turns", usage: u }, { subtype: "success", usage: u }]);
  const row = await runTurn("Continued");
  assert.equal(row.status, "done", row.error);
  assert.deepEqual([row.input_tokens, row.output_tokens, row.cache_read_tokens, row.cache_write_tokens], [2, 4, 6, 8]);
});

test("a result without usage leaves the columns null", async () => {
  script([{ subtype: "success" }]);
  const row = await runTurn("None");
  assert.equal(row.input_tokens, null);
});

test("cost_usd stores each resumed turn's cost, not the SDK's running total", async () => {
  const totals = [1.5, 2.0, 5.0];
  let n = 0;
  RU.setQueryForTests(((_args: any) => {
    const total = totals[n++];
    return (async function* () {
      yield { type: "system", subtype: "init", session_id: "cost-s" };
      yield { type: "result", subtype: "success", session_id: "cost-s", result: "ok", total_cost_usd: total };
    })();
  }) as any);
  const t = A.spawnInstance(coder.id, { label: "cost", createdBy: "owner", asLead: true });
  const thread = A.dmThreadOf(t.id)!;
  const costs: number[] = [];
  for (const i of [1, 2, 3]) {
    const task = RU.enqueueTask({ agentId: t.id, threadId: thread, source: "user", title: `t${i}`, prompt: "go" });
    await until(() => ["done", "failed"].includes(get<any>(`SELECT status FROM tasks WHERE id = ?`, task.id).status));
    costs.push(get<any>(`SELECT cost_usd FROM tasks WHERE id = ?`, task.id).cost_usd);
  }
  assert.deepEqual(costs, [1.5, 0.5, 3.0]);
  // A new session id that continues the total (resume): only the difference counts.
  const queryWith = (id: string, total: number) => RU.setQueryForTests(((_args: any) => (async function* () {
    yield { type: "system", subtype: "init", session_id: id };
    yield { type: "result", subtype: "success", session_id: id, result: "ok", total_cost_usd: total };
  })()) as any);
  const turn = async (title: string) => {
    const task = RU.enqueueTask({ agentId: t.id, threadId: thread, source: "user", title, prompt: "go" });
    await until(() => get<any>(`SELECT status FROM tasks WHERE id = ?`, task.id).status === "done");
    return get<any>(`SELECT cost_usd FROM tasks WHERE id = ?`, task.id).cost_usd;
  };
  queryWith("cost-s2", 6.0);
  assert.equal(await turn("t4"), 1.0);
  // A total that went down (fresh session, /clear) counts whole.
  queryWith("cost-s3", 0.25);
  assert.equal(await turn("t5"), 0.25);
});
