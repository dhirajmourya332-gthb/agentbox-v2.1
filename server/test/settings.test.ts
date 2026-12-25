/**
 * The owner's settings (server/src/settings.ts): the live task limit, in-process against a
 * throwaway database. Agents stay paused.
 *
 *   node --disable-warning=ExperimentalWarning --import tsx --test test/settings.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentbox-settings-")));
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

const { run, newId, now } = await import("../src/db.ts");
const { setPaused } = await import("../src/control.ts");
setPaused(true);
const A = await import("../src/agents.ts");
const ST = await import("../src/settings.ts");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const lead = A.getAgent(A.createAgent({ name: "lead", title: "lead", summary: "lead", model: "sonnet", instructions: "# lead\n", interview: {} }).id)!;

test("the live task limit: default, validation, and the error the portal links to Settings from", () => {
  assert.equal(ST.liveTaskLimit(), 40);
  assert.throws(() => ST.updateSettings({ max_live_tasks: 2 }), /from 5 to 1000/);
  assert.throws(() => ST.updateSettings({ max_live_tasks: 5.5 }), /whole number/);
  assert.equal(ST.updateSettings({ max_live_tasks: 5 }).max_live_tasks, 5);

  for (let i = 0; i < 5; i++) A.spawnInstance(lead.id, { label: `t${i}`, createdBy: "owner" });
  let err: any;
  try { A.spawnInstance(lead.id, { label: "one too many", createdBy: "owner" }); } catch (e) { err = e; }
  assert.ok(err instanceof ST.LiveLimitError);
  assert.equal(err.statusCode, 409);
  assert.equal(err.reason, "live_task_limit");
  assert.match(err.message, /5 live tasks, the limit \(5\).*raise the limit in Settings/);

  // Raised: the next one starts straight away.
  const v = ST.updateSettings({ max_live_tasks: 300 });
  assert.deepEqual([v.max_live_tasks, v.live_tasks], [300, 5]);
  assert.ok(A.spawnInstance(lead.id, { label: "now fine", createdBy: "owner" }).id);
});

test("the running agents limit: default, validation, env var wins", () => {
  assert.equal(ST.runningTurnLimit(), 6);
  const v = ST.settingsView();
  assert.deepEqual([v.max_running_turns, v.default_max_running_turns, v.min_running_turns, v.limit_running_turns, v.running_turns, v.running_turns_pinned], [6, 6, 1, 20, 0, false]);
  assert.throws(() => ST.updateSettings({ max_running_turns: 0 }), /from 1 to 20/);
  assert.throws(() => ST.updateSettings({ max_running_turns: 21 }), /from 1 to 20/);
  assert.throws(() => ST.updateSettings({ max_running_turns: 2.5 }), /whole number/);
  assert.equal(ST.updateSettings({ max_running_turns: 12 }).max_running_turns, 12);
  assert.equal(ST.runningTurnLimit(), 12);
  process.env.AGENTBOX_MAX_RUNNING = "0"; // throwaway copies
  try {
    assert.equal(ST.runningTurnLimit(), 0);
    assert.equal(ST.settingsView().running_turns_pinned, true);
  } finally { delete process.env.AGENTBOX_MAX_RUNNING; }
  assert.equal(ST.runningTurnLimit(), 12);
  ST.updateSettings({ max_running_turns: 6 });
});

test("show_group_workspaces: default true, validated, stored, and the Work list is not filtered", async () => {
  const W = await import("../src/work.ts");
  const g1 = A.spawnInstance(lead.id, { label: "group ws", createdBy: "glead:g1" });
  assert.equal(ST.settingsView().show_group_workspaces, true);
  assert.throws(() => ST.updateSettings({ show_group_workspaces: "no" }), /true or false/);
  const { subscribe } = await import("../src/bus.ts");
  const events: any[] = [];
  const off = subscribe((e: any) => { if (e.type === "settings.updated") events.push(e); });
  assert.equal(ST.updateSettings({ show_group_workspaces: false }).show_group_workspaces, false);
  off();
  // The event carries the setting, which the portal and phones apply without a reload.
  assert.equal(events.length, 1);
  assert.equal(events[0].settings.show_group_workspaces, false);
  assert.equal(ST.showGroupWorkspaces(), false);
  assert.equal(ST.updateSettings({ max_live_tasks: 300 }).show_group_workspaces, false);
  // The setting only drives the clients' rendering: the server's list still has the room.
  assert.ok(W.workList().live.some((r) => r.root.id === g1.id));
  ST.updateSettings({ show_group_workspaces: true });
});

test("PUT /api/settings is the owner's: refused with the agents' local token", async () => {
  const Fastify = (await import("fastify")).default;
  const app = Fastify();
  ST.registerSettingsRoutes(app);
  const agent = await app.inject({ method: "PUT", url: "/api/settings", headers: { "x-agentbox-local-token": "t" }, payload: { show_group_workspaces: false } });
  assert.equal(agent.statusCode, 403);
  assert.equal(ST.showGroupWorkspaces(), true);
  const owner = await app.inject({ method: "PUT", url: "/api/settings", payload: { show_group_workspaces: false } });
  assert.equal(owner.statusCode, 200);
  assert.equal(owner.json().show_group_workspaces, false);
  assert.equal((await app.inject({ method: "GET", url: "/api/settings" })).json().show_group_workspaces, false);
  await app.close();
});

test("the compaction size is no longer a global setting", async () => {
  const v = ST.settingsView() as any;
  for (const k of ["compact_at_tokens", "default_compact_at_tokens", "min_compact_at_tokens", "limit_compact_at_tokens"]) assert.ok(!(k in v), k);
  const Fastify = (await import("fastify")).default;
  const app = Fastify();
  ST.registerSettingsRoutes(app);
  app.setErrorHandler((e: any, _q, r) => r.status(e.statusCode ?? 500).send({ error: e.message }));
  assert.ok(!("compact_at_tokens" in (await app.inject({ method: "GET", url: "/api/settings" })).json()));
  // A leftover row from the old setting is ignored.
  run(`INSERT INTO settings (key, value, updated_at) VALUES ('compact_at_tokens', '60000', ?)`, now());
  assert.ok(!("compact_at_tokens" in (await app.inject({ method: "GET", url: "/api/settings" })).json()));
  await app.close();
});
