import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import WebSocket from "ws";
import { openPort } from "./ports.mjs";
import { PortManager } from "./rfc2217.mjs";

/**
 * The device bridge (docs/BENCH.md), switched on and off from the app instead of a terminal. It's the
 * bench protocol of agentbox-bench.py (the installer's bridge), spoken here in Node with the
 * `serialport` module: no Python, nothing to install. The app writes the portal's settings into a
 * folder of its own per agentbox (the simulators can be edited there), dials out to the
 * portal and relays what's enabled. It opens no port here. Off stops it: nothing is shared.
 */

export const bridgeEvents = new EventEmitter();
const bridges = new Map(); // box name → { core, state, detail, devices, lines, wanted }
let baseDir = null;
export function initBridges(dir) { baseDir = path.join(dir, "bench"); }

const emit = (name) => bridgeEvents.emit("bridge", { name, ...bridgeStatus(name) });

export function bridgeStatus(name) {
  const b = bridges.get(name);
  return b ? { state: b.state, detail: b.detail, devices: b.devices, lines: b.lines.slice(-30) } : { state: "off", detail: null, devices: [], lines: [] };
}

/** The bridge's settings from the portal: /api/bench/config, or (older agentboxes) the installer's JSON. */
async function fetchConfig(fetcher, url) {
  const r = await fetcher(`${url}/api/bench/config`);
  if (r.ok) return r.json();
  if (r.status === 404) {
    const inst = await fetcher(`${url}/api/bench/install.sh`);
    if (inst.status === 404) throw new Error("The Device bridge integration is off on this agentbox. Connect it in Integrations → Device bridge first.");
    if (!inst.ok) throw new Error((await inst.json().catch(() => ({}))).error ?? `the portal said ${inst.status}`);
    const m = /<<'JSON'\n([\s\S]*?)\nJSON\n/.exec(await inst.text());
    if (!m) throw new Error("Couldn't read the bridge settings from this agentbox (update it)");
    return JSON.parse(m[1]);
  }
  throw new Error((await r.json().catch(() => ({}))).error ?? `the portal said ${r.status}`);
}


// --- devices -----------------------------------------------------------------------------------------

/** A stable, readable id: the port's base name (usbserial-0001, ttyUSB0, COM4). */
export function deviceId(portPath, platform = process.platform) {
  let name = portPath.split(/[\\/]/).pop();
  if (platform === "darwin") for (const p of ["cu.", "tty."]) if (name.startsWith(p)) { name = name.slice(p.length); break; }
  return name;
}

const hex4 = (v) => String(v ?? "").toLowerCase().padStart(4, "0");

/**
 * What this computer would share: every serial port serialport lists, the simulators in `extra_devices`,
 * and the loopback test port. `deps.listPorts` is serialport's SerialPort.list. On macOS serialport lists
 * each port once, by its dial-in path (/dev/tty.X); we open the call-out twin (/dev/cu.X), which doesn't
 * wait for carrier detect. `deps.exists` says whether a path is on disk (a tty.X with no cu.X stays as is).
 */
export async function listDevices(cfg, deps = {}) {
  const platform = deps.platform ?? process.platform;
  const exists = deps.exists ?? fs.existsSync;
  const out = [];
  const seen = new Set();
  if (cfg.serial) {
    for (const p of deps.listPorts ? await deps.listPorts() : []) {
      let portPath = p.path;
      if (platform === "darwin") {
        const m = /^(.*\/)tty\.([^/]+)$/.exec(portPath);
        if (m && exists(`${m[1]}cu.${m[2]}`)) portPath = `${m[1]}cu.${m[2]}`;
      }
      if (seen.has(portPath)) continue; // a serialport that lists both twins: one entry
      seen.add(portPath);
      const id = deviceId(portPath, platform);
      out.push({ id, kind: "serial", path: portPath, description: p.friendlyName || [p.manufacturer, p.vendorId && `${hex4(p.vendorId)}:${hex4(p.productId)}`].filter(Boolean).join(" ") || id,
        manufacturer: p.manufacturer ?? "", vid: p.vendorId ? hex4(p.vendorId) : "", pid: p.vendorId ? hex4(p.productId) : "", serial_number: p.serialNumber ?? "" });
    }
  }
  for (const x of cfg.extra_devices ?? []) { // simulators / tests: {"id": "sim-uno", "url": "socket://127.0.0.1:5555"}
    if (x.id && x.url) out.push({ id: x.id, kind: "serial", path: x.url, description: x.description ?? "Simulated device", manufacturer: "simulated", vid: "", pid: "", serial_number: "" });
  }
  if (cfg.loopback) out.push({ id: "loopback", kind: "serial", path: "loop://", description: "Test port: echoes what it gets", manufacturer: "agentbox", vid: "", pid: "", serial_number: "" });
  return out;
}

// --- who has a device open -------------------------------------------------------------------------------

// The app can run bridges for several agentboxes in one process, and a serial port opens once: this is
// the one place that knows who holds which device. Keyed by port path; loop:// is virtual (one per session).
const holders = new Map(); // path → { box, channels: Set }
const shared = (path) => path !== "loop://";

/** The name of another agentbox that has this device open, or null. */
export function deviceHolder(path, box) {
  const h = holders.get(path);
  return h && h.box !== box && h.channels.size ? h.box : null;
}
/** Takes the device for (box, channel): null when it's yours, else the holder's name. */
export function claimDevice(path, box, channel) {
  if (!shared(path)) return null;
  const other = deviceHolder(path, box);
  if (other) return other;
  if (!holders.has(path)) holders.set(path, { box, channels: new Set() });
  holders.get(path).channels.add(channel);
  return null;
}
export function releaseDevice(path, box, channel) {
  const h = holders.get(path);
  if (!h || h.box !== box) return;
  h.channels.delete(channel);
  if (!h.channels.size) holders.delete(path);
}

// --- one serial session (RFC 2217 spoken here, bytes relayed over the WebSocket) ---------------------------

class Session {
  constructor(core, channel, dev) {
    Object.assign(this, { core, channel, dev, alive: true, port: null, mgr: null, pending: [], modemTimer: null });
  }

  async start() {
    const port = await openPort(this.dev.path, this.core.deps.SerialPort);
    if (!this.alive) { await port.close(); throw new Error("closed while opening"); }
    this.port = port;
    this.mgr = new PortManager(port, (d) => this.core.sendData(this.channel, d)); // its negotiation goes out now
    port.on("data", (d) => this.core.sendData(this.channel, this.mgr.escape(d)));
    port.on("error", (e) => { if (this.alive) this.core.sendJson({ type: "error", channel: this.channel, message: String(e.message ?? e) }); this.close(true); });
    port.on("close", () => this.close(true));
    port.on("warn", (e) => this.core.log(`${this.dev.id}: ${e.message ?? e}`));
    let busy = false;
    this.modemTimer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try { await port.refreshModem(); this.mgr?.checkModemLines(); } finally { busy = false; }
    }, 250);
    for (const d of this.pending.splice(0)) this.incoming(d);
  }

  incoming(data) {
    if (!this.alive) return;
    if (!this.port) return void this.pending.push(data);
    const bytes = this.mgr.filter(data);
    if (bytes.length) this.port.write(bytes);
  }

  close(notify = false) {
    if (!this.alive) return;
    this.alive = false;
    clearInterval(this.modemTimer);
    void this.port?.close().catch(() => {});
    this.core.sessions.delete(this.channel);
    releaseDevice(this.dev.path, this.core.name, this.channel);
    if (notify) this.core.sendJson({ type: "closed", channel: this.channel });
  }
}

// --- the bridge: one connection to the portal, with reconnects ----------------------------------------------

class Paused extends Error {} // the Device bridge is off on the portal: wait and retry, quietly
class Refused extends Error {} // the portal doesn't take this bridge's token: stop

export const VERSION = 1;
const SCAN_MS = 2000; // plug / unplug
const SILENT_MS = 60_000; // the portal pings every 15 s

/** `ui`: { state(state, detail), devices(ids), log(line) }. `deps`: { SerialPort, listPorts, WebSocket, hostname, osName }. */
export class Core {
  constructor(cfg, ui, deps = {}) {
    this.cfg = { serial: true, loopback: true, devices: [], ...cfg };
    this.ui = ui;
    this.deps = { WebSocket, ...deps };
    this.name = this.deps.name ?? "";
    this.ws = null;
    this.sessions = new Map();
    this.devices = null;
    this.enabled = {};
    this.stopped = false;
    this.wake = null;
  }

  log(line) { this.ui.log(line); }

  url() {
    const p = this.cfg.portal.replace(/\/+$/, "");
    return (p.startsWith("https://") ? "wss://" + p.slice(8) : p.startsWith("http://") ? "ws://" + p.slice(7) : p) + "/api/bench/connect";
  }

  sendJson(obj) { if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(obj)); }
  sendData(channel, data) {
    if (!data.length || this.ws?.readyState !== 1) return;
    const h = Buffer.alloc(4); h.writeUInt32BE(channel);
    this.ws.send(Buffer.concat([h, data]));
  }

  async announce(ws) {
    const devs = this.enabled.serial ? await listDevices(this.cfg, { listPorts: this.deps.listPorts, platform: this.deps.platform }) : [];
    if (this.ws !== ws) return;
    for (const d of devs) { // still listed to every agentbox, with who has it
      const other = shared(d.path) ? deviceHolder(d.path, this.name) : null;
      if (other) d.description = `${d.description} (in use by agentbox “${other}”)`;
    }
    if (JSON.stringify(devs) !== JSON.stringify(this.devices)) {
      this.devices = devs;
      this.sendJson({ type: "devices", devices: devs });
      this.ui.devices(devs.map((d) => d.id));
      this.log(`sharing ${devs.length} device(s): ${devs.map((d) => d.id).join(", ") || "none"}`);
    }
  }

  async open(msg) {
    const ch = Number(msg.channel);
    const dev = (this.devices ?? []).find((d) => d.id === msg.device);
    if (!dev) return this.sendJson({ type: "error", channel: ch, message: `no such device: ${msg.device}` });
    const other = claimDevice(dev.path, this.name, ch);
    if (other) return this.sendJson({ type: "error", channel: ch, message: `in use by agentbox “${other}”` });
    const s = new Session(this, ch, dev);
    this.sessions.set(ch, s);
    try {
      await s.start();
      this.sendJson({ type: "opened", channel: ch });
      this.log(`agent opened ${dev.id}`);
    } catch (e) {
      s.close();
      this.sendJson({ type: "error", channel: ch, message: String(e.message ?? e) });
    }
  }

  handle(msg, ws, end) {
    switch (msg.type) {
      case "welcome": {
        // Shared = enabled here AND on the portal; this computer's settings always win.
        const server = msg.enable ?? {};
        this.enabled = { serial: !!this.cfg.serial && (server.serial ?? true) !== false };
        const on = Object.keys(this.enabled).filter((k) => this.enabled[k]).join(", ") || "nothing enabled";
        this.ui.state("connected", `Connected · ${on}`);
        this.log(`connected to ${this.cfg.portal} (${on})`);
        this.devices = null;
        this.connected = true;
        void this.announce(ws).catch((e) => this.log(`couldn't list devices: ${e.message}`));
        break;
      }
      case "ping": this.sendJson({ type: "pong", nonce: msg.nonce, at: Date.now() / 1000 }); break;
      case "open": void this.open(msg); break;
      case "close": this.sessions.get(Number(msg.channel))?.close(); break;
      case "refused":
        end(msg.reason === "off" ? new Paused(msg.message || "the Device bridge is off on the portal") : new Refused(msg.message ?? "refused"));
        break;
    }
  }

  runOnce() {
    return new Promise((resolve, reject) => {
      const ws = new this.deps.WebSocket(this.url(), { headers: { "X-Agentbox-Bench-Token": this.cfg.token, "User-Agent": `agentbox-bench/${VERSION}` }, handshakeTimeout: 15_000, maxPayload: 1 << 22 });
      this.ws = ws;
      let done = false, silent = null, scan = null;
      const end = (err) => {
        if (done) return;
        done = true;
        clearTimeout(silent); clearInterval(scan);
        for (const s of [...this.sessions.values()]) s.close();
        this.ws = null; this.devices = null; this.enabled = {};
        try { ws.terminate(); } catch { /* gone */ }
        err ? reject(err) : resolve();
      };
      this.endNow = () => end();
      const touch = () => { clearTimeout(silent); silent = setTimeout(() => end(new Error("the portal went silent")), SILENT_MS); };
      ws.on("open", () => {
        touch();
        this.sendJson({ type: "hello", version: VERSION, host: this.deps.hostname ?? os.hostname(), os: this.deps.osName ?? `${{ darwin: "Darwin", win32: "Windows", linux: "Linux" }[process.platform] ?? process.platform} ${os.release()}`,
          capabilities: { serial: !!this.cfg.serial, camera: false, screen: false } });
        scan = setInterval(() => { if (this.enabled.serial) this.announce(ws).catch(() => {}); }, SCAN_MS);
      });
      ws.on("message", (raw, binary) => {
        touch();
        if (binary) {
          const m = Buffer.isBuffer(raw) ? raw : Buffer.concat([].concat(raw));
          if (m.length >= 4) this.sessions.get(m.readUInt32BE(0))?.incoming(m.subarray(4));
          return;
        }
        let msg;
        try { msg = JSON.parse(raw.toString()); } catch { return; }
        this.handle(msg, ws, end);
      });
      ws.on("close", (code) => end(new Error(`connection closed (${code})`)));
      ws.on("error", (e) => end(e));
    });
  }

  async run() {
    let delay = 2;
    while (!this.stopped) {
      this.connected = false;
      try {
        await this.runOnce();
      } catch (e) {
        if (this.stopped) break;
        if (e instanceof Refused) { this.ui.state("error", `the portal refused this bridge: ${e.message}`); this.log(`the portal refused this bridge: ${e.message}`); return; }
        if (e instanceof Paused) {
          this.ui.state("waiting", "The Device bridge is off on the agentbox; waiting for it to be turned on");
          this.log(`${e.message}; sharing nothing, waiting for it to be turned on`);
          delay = 30;
        } else {
          if (this.connected) delay = 2; // it was up: start the backoff over
          this.ui.state("reconnecting", `disconnected (${e.message}); retrying in ${delay}s`);
          this.log(`disconnected (${e.message}); retrying in ${delay}s`);
        }
      }
      this.ui.devices([]);
      if (this.stopped) break;
      await new Promise((r) => { this.wake = r; this.timer = setTimeout(r, delay * 1000); });
      clearTimeout(this.timer);
      delay = Math.min(delay * 2, 30);
    }
  }

  stop() {
    this.stopped = true;
    this.endNow?.();
    clearTimeout(this.timer);
    this.wake?.();
  }
}

/** Switch a box's bridge on: its settings from the portal, then connect. */
export async function startBridge(box, fetcher, deps = {}) {
  if (bridges.get(box.name)?.core) return bridgeStatus(box.name);
  const b = { core: null, state: "starting", detail: "Getting the bridge settings from the portal…", devices: [], lines: [], wanted: true };
  bridges.set(box.name, b);
  emit(box.name);
  const ui = {
    state: (state, detail) => { b.state = state; b.detail = detail; emit(box.name); },
    devices: (ids) => { b.devices = ids; emit(box.name); },
    log: (line) => { b.lines.push(line); if (b.lines.length > 300) b.lines.shift(); emit(box.name); },
  };
  try {
    if (!deps.SerialPort) {
      try { const m = await import("serialport"); deps = { ...deps, SerialPort: m.SerialPort, listPorts: () => m.SerialPort.list() }; }
      catch (e) { throw new Error(`The device bridge couldn't load its USB serial module (${e.message}). Reinstall the app.`); }
    }
    const cfg = await fetchConfig(fetcher, box.url);
    // Each agentbox gets its own folder (its own token); the simulators are kept across runs.
    const dir = path.join(baseDir, box.name.replace(/[^A-Za-z0-9._-]/g, "_"));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const conf = path.join(dir, "config.json");
    let mine = {};
    try { mine = JSON.parse(fs.readFileSync(conf, "utf8")); } catch { /* first time */ }
    // The portal address the bridge dials is the one this app reaches (a tunnel's localhost too).
    const merged = { ...cfg, portal: box.url, ...(mine.extra_devices ? { extra_devices: mine.extra_devices } : {}) };
    fs.writeFileSync(conf, JSON.stringify(merged, null, 2), { mode: 0o600 });
    for (const k of ["portal", "token"]) if (!merged[k]) throw new Error(`The portal's bridge settings have no ${k}`);
    if (!b.wanted) return bridgeStatus(box.name);
    b.detail = "Starting…";
    emit(box.name);
    b.core = new Core(merged, ui, { ...deps, name: box.name });
    b.core.log(`agentbox-bench ${VERSION} → ${merged.portal}`);
    void b.core.run().then(() => {
      b.core = null;
      if (!b.wanted) { b.state = "off"; b.detail = null; b.devices = []; emit(box.name); }
    }, (e) => { b.core = null; ui.state("error", String(e.message ?? e)); });
  } catch (e) {
    b.state = "error"; b.detail = String(e.message ?? e);
    emit(box.name);
  }
  return bridgeStatus(box.name);
}

export function stopBridge(name) {
  const b = bridges.get(name);
  if (!b) return bridgeStatus(name);
  b.wanted = false;
  if (b.core) b.core.stop();
  else { b.state = "off"; b.detail = null; b.devices = []; }
  emit(name);
  return bridgeStatus(name);
}

export function stopAllBridges() { for (const n of bridges.keys()) stopBridge(n); }
