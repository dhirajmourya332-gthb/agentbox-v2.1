import { test } from "node:test";
import assert from "node:assert/strict";
import { runDeviceFlow } from "../src/deviceFlow.ts";

const okTest = { ok: true, steps: [{ name: "round trip", ok: true, detail: "3 ms" }] };
const deps = (over = {}) => ({
  isSetUp: async () => false,
  enable: async () => ({ ok: true }),
  share: async (on) => ({ state: on ? "starting" : "off", detail: null, devices: [] }),
  waitConnected: async () => {},
  test: async () => okTest,
  ...over,
});

test("runs setup → connect → test and reports each stage", async () => {
  const seen = [];
  const r = await runDeviceFlow(deps(), (s) => seen.push(s));
  assert.deepEqual(seen, ["setup", "connect", "test"]);
  assert.equal(r.ok, true);
});

test("already set up: no setting-up stage", async () => {
  const seen = [];
  await runDeviceFlow(deps({ isSetUp: async () => true, enable: async () => { throw new Error("not called"); } }), (s) => seen.push(s));
  assert.deepEqual(seen, ["connect", "test"]);
});

test("a failed setup names the stage and says why", async () => {
  const calls = [];
  const r = await runDeviceFlow(deps({ enable: async () => { throw new Error("apt failed"); }, share: async (on) => { calls.push(on); return { state: "starting" }; } }), () => {});
  assert.deepEqual([r.ok, r.stage, r.message], [false, "setup", "Couldn't set up the Device bridge on the agentbox: apt failed"]);
  assert.deepEqual(calls, []);
});

test("connect failures: plain detail, an explained one wins, a refused token says try again", async () => {
  const fail = (m) => runDeviceFlow(deps({ waitConnected: async () => { throw new Error(m); } }), () => {});
  assert.equal((await fail("boom")).message, "Couldn't connect to the agentbox: boom");
  assert.match((await fail("connect ECONNREFUSED 1.2.3.4:443")).message, /Can't reach the agentbox/);
  assert.match((await fail("the portal refused this bridge: wrong token")).message, /Try again to set up a fresh connection/);
});

test("a failing test names the failed step", async () => {
  const bad = { ok: false, steps: [{ name: "round trip", ok: true, detail: "" }, { name: "serial relay", ok: false, detail: "no echo in 3 s" }] };
  const r = await runDeviceFlow(deps({ test: async () => bad }), () => {});
  assert.deepEqual([r.ok, r.stage, r.message], [false, "test", "Connected, but the connection test failed at serial relay: no echo in 3 s"]);
});

test("Try again resumes at the failed stage", async () => {
  const seen = [], shared = [];
  await runDeviceFlow(deps({ share: async (on) => { shared.push(on); return { state: "starting" }; } }), (s) => seen.push(s), "test");
  assert.deepEqual([seen, shared], [["test"], []]);
  seen.length = 0;
  await runDeviceFlow(deps({ share: async (on) => { shared.push(on); return { state: "starting" }; } }), (s) => seen.push(s), "connect");
  assert.deepEqual([seen, shared], [["connect", "test"], [false, true]]);
});

test("declining the app's consent prompt stops quietly", async () => {
  assert.equal((await runDeviceFlow(deps({ share: async () => ({ state: "off" }) }), () => {})).ok, "declined");
});

test("a refused token reads once, without the connect prefix; a test request that throws says it couldn't run", async () => {
  const r = await runDeviceFlow(deps({ waitConnected: async () => { throw new Error("the portal refused this bridge: bad token"); } }), () => {});
  assert.equal(r.message, "The agentbox refused this computer. Try again to set up a fresh connection.");
  const t = await runDeviceFlow(deps({ test: async () => { throw new Error("Request failed (500)"); } }), () => {});
  assert.equal(t.stage, "test");
  assert.equal(t.message, "Connected, but the connection test couldn't run: Request failed (500)");
});
