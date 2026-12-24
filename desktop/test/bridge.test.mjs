// The Node device bridge (src/main/bridge.mjs, rfc2217.mjs, ports.mjs) without Electron or hardware:
// RFC 2217 framing and negotiation, the device allowlist, and a whole session against a fake portal.   npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { WebSocketServer } from "ws";
import { PortManager, escapeData, IAC, DO, DONT, WILL, WONT, SB, SE, COM_PORT, BINARY, ECHO, SGA } from "../src/main/rfc2217.mjs";
import { Core, claimDevice, deviceHolder, releaseDevice, deviceId, listDevices } from "../src/main/bridge.mjs";
import { LoopPort } from "../src/main/ports.mjs";

const sub = (cmd, ...data) => Buffer.from([IAC, SB, COM_PORT, cmd, ...escapeData(Buffer.from(data)), IAC, SE]);
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return [...b]; };

/** A port that records what the manager asks of it. */
function fakePort() {
  const calls = [];
  const p = { baudRate: 9600, dataBits: 8, parity: "none", stopBits: 1, dtr: false, rts: false, brk: false, modem: {}, calls,
    configure(s) { calls.push(["configure", s]); Object.assign(p, s); },
    setControl(s) { calls.push(["control", s]); Object.assign(p, s); },
    purge(rx, tx) { calls.push(["purge", rx, tx]); } };
  return p;
}
function manager() {
  const sent = [];
  const port = fakePort();
  const m = new PortManager(port, (b) => sent.push(b));
  const out = () => Buffer.concat(sent.splice(0));
  return { m, port, out };
}

test("0xFF is doubled going to the client and undoubled coming back, across chunk boundaries", () => {
  assert.deepEqual([...escapeData(Buffer.from([1, 255, 2, 255, 255]))], [1, 255, 255, 2, 255, 255, 255, 255]);
  assert.deepEqual([...escapeData(Buffer.from([1, 2]))], [1, 2]);
  const { m } = manager();
  const a = m.filter(Buffer.from([65, IAC]));
  const b = m.filter(Buffer.from([IAC, 66, IAC, IAC, IAC, DO, ECHO, 67]));
  assert.deepEqual([...a, ...b], [65, 255, 66, 255, 67]);
});

test("negotiation: offers SGA, ECHO and COM-PORT first, answers the client once, refuses what it doesn't know", () => {
  const { m, out } = manager();
  assert.deepEqual([...out()], [IAC, WILL, SGA, IAC, WILL, ECHO, IAC, WILL, COM_PORT]);
  m.filter(Buffer.from([IAC, DO, COM_PORT, IAC, DO, SGA, IAC, DO, ECHO])); // they accept what we offered: no reply
  m.filter(Buffer.from([IAC, DO, BINARY])); // new: we say WILL
  m.filter(Buffer.from([IAC, WILL, BINARY, IAC, WILL, COM_PORT]));
  m.filter(Buffer.from([IAC, WILL, BINARY])); // twice: no second DO
  const got = out();
  assert.ok(got.includes(Buffer.from([IAC, WILL, BINARY])));
  assert.equal(got.toString("latin1").split(Buffer.from([IAC, DO, BINARY]).toString("latin1")).length - 1, 1);
  assert.deepEqual([...manager().m.filter(Buffer.from([IAC, DO, 99]))], []);
  const x = manager(); x.out();
  x.m.filter(Buffer.from([IAC, DO, 99, IAC, WILL, 98]));
  assert.deepEqual([...x.out()], [IAC, WONT, 99, IAC, DONT, 98]);
});

test("COM-PORT: baud, data bits, parity, stop bits are applied and answered with the value now in force", () => {
  const { m, port, out } = manager(); out();
  m.filter(Buffer.from([IAC, DO, COM_PORT]));
  out();
  m.filter(sub(1, ...u32(115200)));
  assert.equal(port.baudRate, 115200);
  assert.deepEqual([...out()], [IAC, SB, COM_PORT, 101, ...u32(115200), IAC, SE]);
  m.filter(sub(1, ...u32(0))); // 0 = just tell me
  assert.deepEqual([...out()], [IAC, SB, COM_PORT, 101, ...u32(115200), IAC, SE]);
  m.filter(sub(2, 7)); m.filter(sub(3, 3)); m.filter(sub(4, 3));
  assert.deepEqual({ d: port.dataBits, p: port.parity, s: port.stopBits }, { d: 7, p: "even", s: 1.5 });
  assert.deepEqual([...out()], [IAC, SB, COM_PORT, 102, 7, IAC, SE, IAC, SB, COM_PORT, 103, 3, IAC, SE, IAC, SB, COM_PORT, 104, 3, IAC, SE]);
  m.filter(sub(2, 9)); // invalid: unchanged
  assert.equal(port.dataBits, 7);
});

test("a baud rate with a 0xFF byte in it is escaped in the answer and read back from the request", () => {
  const { m, port, out } = manager(); out();
  m.filter(Buffer.from([IAC, DO, COM_PORT])); out();
  m.filter(sub(1, ...u32(0x0001ff00 + 0xff)));
  assert.equal(port.baudRate, 0x0001ffff);
  const r = out();
  assert.deepEqual([...r.subarray(0, 4)], [IAC, SB, COM_PORT, 101]);
  assert.equal(r.filter((b) => b === IAC).length, 2 + 4); // IAC SB … IAC SE, plus the doubled 0xFF 0xFF
});

test("esptool's reset: DTR/RTS/break go to the port in order, and each is answered", () => {
  const { m, port, out } = manager(); out();
  m.filter(Buffer.from([IAC, DO, COM_PORT])); out();
  m.filter(Buffer.concat([sub(5, 9), sub(5, 11), sub(5, 8), sub(5, 12), sub(5, 5), sub(5, 6)]));
  assert.deepEqual(port.calls.map((c) => c[1]), [{ dtr: false }, { rts: true }, { dtr: true }, { rts: false }, { brk: true }, { brk: false }]);
  assert.deepEqual([...out()].filter((b, i, a) => a[i - 1] === 105), [9, 11, 8, 12, 5, 6]);
  m.filter(sub(5, 7)); m.filter(sub(5, 10)); m.filter(sub(5, 4));
  assert.deepEqual([...out()].filter((b, i, a) => a[i - 1] === 105), [8, 12, 6]); // queries answer the state
});

test("purge, signature, masks", () => {
  const { m, port, out } = manager(); out();
  m.filter(Buffer.from([IAC, DO, COM_PORT])); out();
  m.filter(sub(12, 3));
  assert.deepEqual(port.calls.at(-1), ["purge", true, true]);
  assert.deepEqual([...out()], [IAC, SB, COM_PORT, 112, 3, IAC, SE]);
  m.filter(sub(0));
  assert.match(out().toString("latin1"), /agentbox-bench/);
  m.filter(sub(10, 0xff));
  assert.deepEqual([...out()], [IAC, SB, COM_PORT, 110, IAC, IAC, IAC, SE]);
});

test("modem lines: a change is reported once, masked", () => {
  const { m, port, out } = manager(); out();
  m.filter(Buffer.from([IAC, DO, COM_PORT])); out();
  m.checkModemLines(); assert.equal(out().length, 0);
  port.modem = { cts: true };
  m.checkModemLines();
  assert.deepEqual([...out()], [IAC, SB, COM_PORT, 107, 0x11, IAC, SE]); // CTS + its delta
  m.checkModemLines(); assert.equal(out().length, 0);
});

test("every port is shared: the owner's Mac (no vendorId on the Arduino), a stale allowlist ignored", async () => {
  const paths = ["Bluetooth-Incoming-Port", "debug-console", "NoiseBudsN1Pro1", "usbmodem1101"].map((n) => ({ path: `/dev/tty.${n}` })); // serialport on macOS lists the dial-in (tty.*) path only
  const all = await listDevices({ serial: true, loopback: true, devices: ["something-else"] }, { listPorts: async () => paths, platform: "darwin", exists: () => true });
  assert.deepEqual(all.map((d) => d.id), ["Bluetooth-Incoming-Port", "debug-console", "NoiseBudsN1Pro1", "usbmodem1101", "loopback"]);
  assert.equal(all[3].description, "usbmodem1101"); assert.equal(all[3].vid, ""); assert.equal(all[3].path, "/dev/cu.usbmodem1101");
});

test("macOS tty→cu mapping, dedupe, simulators and loopback", async () => {
  const ports = [
    { path: "/dev/tty.usbserial-0001", vendorId: "0403", productId: "6001", manufacturer: "FTDI", serialNumber: "A1" },
    { path: "/dev/cu.usbserial-0001", vendorId: "0403", productId: "6001" }, // a future serialport listing both twins
    { path: "/dev/tty.usbmodem14101", vendorId: "2341", productId: "0043" },
    { path: "/dev/tty.nocu" }, // no cu twin on disk: kept as is
  ];
  const deps = { listPorts: async () => ports, platform: "darwin", exists: (p) => !p.endsWith("cu.nocu") };
  const cfg = { serial: true, loopback: true, devices: [], extra_devices: [{ id: "sim-uno", url: "socket://127.0.0.1:5555" }] };
  const all = await listDevices(cfg, deps);
  assert.deepEqual(all.map((d) => d.id), ["usbserial-0001", "usbmodem14101", "nocu", "sim-uno", "loopback"]); // tty→cu, deduped by path
  assert.equal(all[0].vid, "0403"); assert.equal(all[0].path, "/dev/cu.usbserial-0001");
  assert.deepEqual((await listDevices({ ...cfg, serial: false, loopback: false }, deps)).map((d) => d.id), ["sim-uno"]);
  assert.equal(deviceId("/dev/ttyUSB0", "linux"), "ttyUSB0");
  assert.equal(deviceId("/dev/tty.x", "linux"), "tty.x");
  assert.equal(deviceId("COM4", "win32"), "COM4");
});

test("loopback port echoes and ties RTS to CTS", async () => {
  const p = new LoopPort();
  const got = new Promise((r) => p.once("data", r));
  p.write(Buffer.from("hi"));
  assert.equal((await got).toString(), "hi");
  p.setControl({ rts: true }); await p.refreshModem();
  assert.equal(p.modem.cts, true);
});

// --- a whole session against a fake portal ---------------------------------------------------------

async function portal(onConn) {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  wss.on("connection", (ws, req) => onConn(ws, req));
  await new Promise((r) => wss.on("listening", r));
  return { wss, url: `http://127.0.0.1:${wss.address().port}` };
}
const until = async (f, ms = 3000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 10)); } };
const status = () => { const s = { state: null, detail: null, devices: [], lines: [] }; return { s, ui: { state: (a, b) => { s.state = a; s.detail = b; }, devices: (d) => { s.devices = d; }, log: (l) => s.lines.push(l) } }; };

test("a session: welcome → devices → open loopback → RFC 2217 + echo → close; plug/unplug is announced", async () => {
  const seen = [], data = [];
  let conn, headers;
  const { wss, url } = await portal((ws, req) => {
    conn = ws; headers = req.headers;
    ws.on("message", (raw, bin) => { if (bin) data.push(Buffer.from(raw)); else seen.push(JSON.parse(raw.toString())); });
    ws.send(JSON.stringify({ type: "welcome", enable: { serial: true } }));
  });
  let ports = [];
  const { s, ui } = status();
  const core = new Core({ portal: url, token: "tok", devices: [] }, ui, { listPorts: async () => ports, hostname: "h", osName: "Test 1" });
  const run = core.run();
  await until(() => seen.some((m) => m.type === "devices"));
  assert.equal(headers["x-agentbox-bench-token"], "tok");
  assert.deepEqual(seen[0], { type: "hello", version: 1, host: "h", os: "Test 1", capabilities: { serial: true, camera: false, screen: false } });
  assert.equal(s.state, "connected");
  assert.deepEqual(s.devices, ["loopback"]);

  ports = [{ path: "/dev/ttyUSB0", vendorId: "10c4", productId: "ea60" }]; // plugged in: announced within the poll
  await until(() => seen.filter((m) => m.type === "devices").length === 2, 5000);
  assert.deepEqual(s.devices, ["ttyUSB0", "loopback"]);

  conn.send(JSON.stringify({ type: "open", channel: 7, device: "nope" }));
  await until(() => seen.some((m) => m.type === "error" && m.channel === 7));
  conn.send(JSON.stringify({ type: "open", channel: 5, device: "loopback" }));
  await until(() => seen.some((m) => m.type === "opened" && m.channel === 5));
  conn.send(Buffer.concat([Buffer.from([0, 0, 0, 5]), Buffer.from([IAC, DO, COM_PORT]), sub(5, 8), Buffer.from([1, 255, 255, 2])]));
  await until(() => Buffer.concat(data).includes(Buffer.from([1, 255, 255, 2])));
  const all = Buffer.concat(data.map((d) => d.subarray(4)));
  assert.deepEqual([...all.subarray(0, 9)], [IAC, WILL, SGA, IAC, WILL, ECHO, IAC, WILL, COM_PORT]);
  assert.ok(all.includes(Buffer.from([IAC, SB, COM_PORT, 105, 8, IAC, SE]))); // DTR on, answered
  conn.send(JSON.stringify({ type: "ping", nonce: "n1" }));
  await until(() => seen.some((m) => m.type === "pong" && m.nonce === "n1"));
  conn.send(JSON.stringify({ type: "close", channel: 5 }));
  await until(() => core.sessions.size === 0);

  core.stop(); await run; wss.close();
});

test("the portal can turn serial off: nothing is shared, not even loopback", async () => {
  const seen = [];
  const { wss, url } = await portal((ws) => { ws.on("message", (r, bin) => { if (!bin) seen.push(JSON.parse(r.toString())); }); ws.send(JSON.stringify({ type: "welcome", enable: { serial: false } })); });
  const { s, ui } = status();
  const core = new Core({ portal: url, token: "t", serial: true, devices: [] }, ui, { listPorts: async () => [{ path: "/dev/ttyUSB0", vendorId: "10c4" }] });
  const run = core.run();
  await until(() => s.state === "connected");
  await new Promise((r) => setTimeout(r, 2500));
  assert.deepEqual(seen.filter((m) => m.type === "devices").map((m) => m.devices.length), [0]);
  core.stop(); await run; wss.close();
});

test("a refused token stops the bridge for good; 'off' waits and retries", async () => {
  let n = 0;
  const { wss, url } = await portal((ws) => { n++; ws.send(JSON.stringify({ type: "refused", reason: "token", message: "wrong token" })); ws.close(4401); });
  const { s, ui } = status();
  await new Promise((r) => setTimeout(r, 0));
  await new Core({ portal: url, token: "x" }, ui, { listPorts: async () => [] }).run(); // returns by itself
  assert.equal(s.state, "error"); assert.match(s.detail, /wrong token/); assert.equal(n, 1);
  wss.close();

  const off = await portal((ws) => { ws.send(JSON.stringify({ type: "refused", reason: "off", message: "off" })); ws.close(4401); });
  const b = status();
  const core = new Core({ portal: off.url, token: "x" }, b.ui, { listPorts: async () => [] });
  const run = core.run();
  await until(() => b.s.state === "waiting");
  core.stop(); await run; off.wss.close();
});

test("a device two agentboxes share: the second open is refused clearly, both still see it, and it frees up", async () => {
  assert.equal(claimDevice("/dev/cu.x", "alpha", 1), null);
  assert.equal(claimDevice("/dev/cu.x", "alpha", 2), null); // same agentbox: not a conflict here
  assert.equal(claimDevice("/dev/cu.x", "beta", 1), "alpha");
  assert.equal(deviceHolder("/dev/cu.x", "beta"), "alpha");
  assert.equal(deviceHolder("/dev/cu.x", "alpha"), null);
  assert.equal(claimDevice("loop://", "alpha", 3), null);
  assert.equal(claimDevice("loop://", "beta", 3), null); // virtual: never in conflict
  releaseDevice("/dev/cu.x", "beta", 1); // not the holder: no effect
  assert.equal(deviceHolder("/dev/cu.x", "beta"), "alpha");
  releaseDevice("/dev/cu.x", "alpha", 1); releaseDevice("/dev/cu.x", "alpha", 2);
  assert.equal(deviceHolder("/dev/cu.x", "beta"), null);

  // whole thing: alpha holds a simulator, beta's open of it is refused and its device list says so
  const sim = await new Promise((r) => { const srv = net.createServer((c) => c.on("data", (d) => c.write(d))); srv.listen(0, "127.0.0.1", () => r(srv)); });
  const url = `socket://127.0.0.1:${sim.address().port}`;
  const mk = async (name) => {
    const seen = []; let conn;
    const p = await portal((ws) => { conn = ws; ws.on("message", (r, bin) => { if (!bin) seen.push(JSON.parse(r.toString())); }); ws.send(JSON.stringify({ type: "welcome", enable: { serial: true } })); });
    const { ui } = status();
    const core = new Core({ portal: p.url, token: "t", loopback: false, extra_devices: [{ id: "sim", url }] }, ui, { listPorts: async () => [], name });
    const run = core.run();
    await until(() => seen.some((m) => m.type === "devices"));
    return { seen, send: (m) => conn.send(JSON.stringify(m)), stop: async () => { core.stop(); await run; p.wss.close(); } };
  };
  const a = await mk("alpha"), b = await mk("beta");
  a.send({ type: "open", channel: 1, device: "sim" });
  await until(() => a.seen.some((m) => m.type === "opened"));
  b.send({ type: "open", channel: 1, device: "sim" });
  await until(() => b.seen.some((m) => m.type === "error"));
  assert.equal(b.seen.find((m) => m.type === "error").message, "in use by agentbox “alpha”");
  await until(() => b.seen.filter((m) => m.type === "devices").length >= 2, 5000);
  assert.match(b.seen.filter((m) => m.type === "devices").at(-1).devices[0].description, /in use by agentbox “alpha”/);
  assert.doesNotMatch(a.seen.filter((m) => m.type === "devices").at(-1).devices[0].description, /in use/);
  a.send({ type: "close", channel: 1 });
  await until(() => deviceHolder(url, "beta") === null);
  b.send({ type: "open", channel: 2, device: "sim" });
  await until(() => b.seen.some((m) => m.type === "opened"));
  await a.stop(); await b.stop(); sim.close();
});
