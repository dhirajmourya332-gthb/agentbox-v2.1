/**
 * The Teams card/page wording (web/src/teamsView.ts): the derived bridge state, filter summaries, end reasons, send errors.
 *
 *   node --disable-warning=ExperimentalWarning --import tsx --test test/teams-ui.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { agoText, endReasonText, filterSummary, noteTitle, pausedText, sendErrorText, teamsHealth } from "../../web/src/teamsView.ts";

const NOW = Date.parse("2026-12-15T12:00:00Z");
const st = (o: any = {}) => ({ enabled: true, state: "healthy", account: "Dhiraj", connected: true, last_heartbeat_at: "2026-12-15T11:59:30Z", last_event_at: "2026-12-15T11:58:00Z", signed_in: true, selftest: null, subscriptions: [], ...o });

test("each bridge state: badge word, step and one sentence", () => {
  const h = (o: any) => teamsHealth(st(o), NOW);
  assert.deepEqual([h({ state: "off" }).label, h({ state: "off" }).step], ["Not connected", "pending"]);
  assert.equal(h({ state: "connecting" }).step, "running");
  const off = h({ state: "offline", last_heartbeat_at: "2026-12-15T11:46:00Z" });
  assert.deepEqual([off.label, off.step], ["Needs attention", "failed"]);
  assert.match(off.line, /closed or not responding/); assert.match(off.detail!, /Last seen 14 min ago/);
  assert.deepEqual([h({ state: "signed_out" }).label, h({ state: "signed_out" }).step], ["Your turn", "human"]);
  const t = h({ state: "selftest_failing", selftest: { ok: false, failed: [{ name: "chat list", detail: "" }, { name: "compose box", detail: "" }] } });
  assert.equal(t.detail, "Failed: chat list, compose box");
  assert.equal(h({}).line, "Working · last message 2 min ago");
  assert.equal(h({ last_event_at: null }).line, "Working · no messages yet");
});

test("times", () => {
  assert.equal(agoText(null, NOW), "—");
  assert.equal(agoText("2026-12-15T11:59:50Z", NOW), "just now");
  assert.equal(agoText("2026-12-15T09:00:00Z", NOW), "3 h ago");
});

test("subscription wording", () => {
  const f = (filters: any) => filterSummary({ filters: { chat: null, from: null, mentions: null, contains: null, ...filters } });
  assert.equal(f({}), "any chat");
  assert.equal(f({ chat: "Ops", from: "Priya", contains: "deploy" }), 'Ops · from Priya · contains "deploy"');
  assert.equal(f({ mentions: "owner" }), "any chat · @you");
  assert.equal(f({ mentions: "Ravi" }), "any chat · @Ravi");
  assert.equal(endReasonText("cancelled"), "Cancelled by you");
  assert.equal(endReasonText("ttl"), "Expired");
  assert.equal(endReasonText("retired"), "Task ended");
  assert.equal(pausedText({ paused_by: "agentbox" }), "Paused with agentbox");
  assert.equal(pausedText({ paused_by: { id: "g", name: "ops" } }), "Paused with #ops");
});

test("failed-send errors in plain words", () => {
  assert.equal(sendErrorText("bridge offline: the extension hasn't reported in"), "Teams window was offline");
  assert.equal(sendErrorText('mention not found: "Ravi"'), "couldn't find @Ravi");
  assert.equal(sendErrorText("chat not found: Ops"), "chat not found");
  assert.equal(sendErrorText("timeout: the extension didn't pick it up"), "Teams didn't confirm in 2 min");
});

test("noteTitle cuts long notes at a word with an ellipsis", () => {
  assert.deepEqual(noteTitle("Watch for @mentions\nsecond line"), { short: "Watch for @mentions", full: "Watch for @mentions" });
  const long = "Watch the release chat for anything about the staging deploy and tell me when someone mentions a rollback or a failed migration in any thread";
  const t = noteTitle(long, 60);
  assert.equal(t.full, long);
  assert.match(t.short, /…$/); assert.ok(t.short.length <= 61);
  assert.ok(long.startsWith(t.short.slice(0, -1)) && long[t.short.length - 1] === " ");
});
