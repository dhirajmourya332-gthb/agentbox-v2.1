import { test } from "node:test";
import assert from "node:assert/strict";
import { runDeviceFlow } from "../src/deviceFlow.ts";

const okTest = { ok: true, steps: [{ name: "round trip", ok: true, detail: "3 ms" }] };
const deps = (over = {}) => ({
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

test("a failed setup stops there and names the stage", async () => {
  const calls = [];
  const r = await runDeviceFlow(deps({ enable: async () => { throw new Error("Setting up the Device bridge failed"); }, share: async (on) => { calls.push(on); return { state: "starting" }; } }), () => {});
  assert.deepEqual([r.ok, r.stage, r.message], [false, "setup", "Setting up the Device bridge failed"]);
  assert.deepEqual(calls, []);
});

test("the app not connecting is a connect failure; a down agentbox reads as a connection problem", async () => {
  const r = await runDeviceFlow(deps({ waitConnected: async () => { throw new Error("connect ECONNREFUSED 1.2.3.4:443"); } }), () => {});
  assert.equal(r.stage, "connect");
  assert.match(r.message, /Can't reach the agentbox/);
});

test("a failing test names the failed steps", async () => {
  const bad = { ok: false, steps: [{ name: "round trip", ok: true, detail: "" }, { name: "serial relay", ok: false, detail: "no echo" }] };
  const r = await runDeviceFlow(deps({ test: async () => bad }), () => {});
  assert.deepEqual([r.ok, r.stage, r.message], [false, "test", "serial relay: no echo"]);
  assert.equal(r.test, bad);
});

test("declining the app's consent prompt stops quietly; Try again restarts the bridge first", async () => {
  const seen = [];
  assert.equal((await runDeviceFlow(deps({ share: async () => ({ state: "off" }) }), () => {})).ok, "declined");
  await runDeviceFlow(deps({ share: async (on) => { seen.push(on); return { state: "starting" }; } }), () => {}, true);
  assert.deepEqual(seen, [false, true]);
});
