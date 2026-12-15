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

test("compact_at_tokens: default, validation, stored, and refused with the local token", async () => {
  assert.equal(ST.compactAtTokens(), 100_000);
  const v0 = ST.settingsView();
  assert.deepEqual([v0.compact_at_tokens, v0.default_compact_at_tokens, v0.min_compact_at_tokens, v0.limit_compact_at_tokens], [100_000, 100_000, 20_000, 900_000]);
  for (const bad of [19_999, 900_001, 50_000.5, "abc", "", null, true]) assert.throws(() => ST.updateSettings({ compact_at_tokens: bad }), /whole number of tokens from 20000 to 900000/);
  assert.equal(ST.compactAtTokens(), 100_000);
  assert.equal(ST.updateSettings({ compact_at_tokens: 50_000 }).compact_at_tokens, 50_000);
  assert.equal(ST.compactAtTokens(), 50_000);
  // An unreadable stored value falls back to the default.
  run(`UPDATE settings SET value = 'x' WHERE key = 'compact_at_tokens'`);
  assert.equal(ST.compactAtTokens(), 100_000);

  const Fastify = (await import("fastify")).default;
  const app = Fastify();
  ST.registerSettingsRoutes(app);
  app.setErrorHandler((e: any, _q, r) => r.status(e.statusCode ?? 500).send({ error: e.message }));
  assert.equal((await app.inject({ method: "PUT", url: "/api/settings", headers: { "x-agentbox-local-token": "t" }, payload: { compact_at_tokens: 60_000 } })).statusCode, 403);
  assert.equal((await app.inject({ method: "PUT", url: "/api/settings", payload: { compact_at_tokens: 5 } })).statusCode, 400);
  const ok = await app.inject({ method: "PUT", url: "/api/settings", payload: { compact_at_tokens: 60_000 } });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().compact_at_tokens, 60_000);
  assert.equal((await app.inject({ method: "GET", url: "/api/settings" })).json().compact_at_tokens, 60_000);
  await app.close();
});
