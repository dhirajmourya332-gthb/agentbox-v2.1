import net from "node:net";
import { EventEmitter } from "node:events";

/**
 * The device side of one bridge session: a USB serial port (the `serialport` module), the loopback
 * test port (`loop://`) or a simulator (`socket://host:port`), behind one interface for rfc2217.mjs.
 * Emits "data" (Buffer), "close" and "error"; keeps the settings an RFC 2217 client sets.
 * Everything that touches the device runs one after the other (a queue): a write never overtakes the
 * DTR/RTS change the agent made before it, which esptool's reset into the bootloader depends on.
 */
class Port extends EventEmitter {
  constructor() {
    super();
    Object.assign(this, { baudRate: 9600, dataBits: 8, parity: "none", stopBits: 1, dtr: false, rts: false, brk: false });
    this.modem = { cts: false, dsr: false, ri: false, cd: false };
    this.queue = Promise.resolve();
    this.closed = false;
  }
  /** Runs `fn` after everything queued before it; a failure is reported as "warn", not fatal. */
  enqueue(fn) {
    this.queue = this.queue.then(fn).catch((e) => { if (!this.closed) this.emit("warn", e); });
    return this.queue;
  }
  configure(s) { Object.assign(this, s); }
  setControl(s) { Object.assign(this, s); }
  purge() {}
  write() {}
  async refreshModem() {}
  async open() {}
  async close() { this.closed = true; }
}

/** pyserial's loop://: what's written comes back; RTS shows on CTS and DTR on DSR. */
export class LoopPort extends Port {
  write(data) { const d = Buffer.from(data); setImmediate(() => { if (!this.closed) this.emit("data", d); }); }
  async refreshModem() { this.modem = { cts: this.rts, dsr: this.dtr, ri: false, cd: false }; }
}

/** socket://host:port: a simulator's serial port (a TCP connection this computer makes; nothing listens). */
export class SocketPort extends Port {
  constructor(url) {
    super();
    const u = new URL(url);
    this.host = u.hostname;
    this.tcp = Number(u.port);
    if (!this.host || !this.tcp) throw new Error(`bad socket URL: ${url}`);
  }
  open() {
    return new Promise((resolve, reject) => {
      const s = (this.sock = net.connect(this.tcp, this.host));
      s.once("connect", () => { s.removeListener("error", reject); resolve(); });
      s.once("error", reject);
      s.on("data", (d) => this.emit("data", d));
      s.on("error", (e) => { if (!this.closed) this.emit("error", e); });
      s.on("close", () => { if (!this.closed) this.emit("close"); });
    });
  }
  write(data) { this.sock?.write(data); }
  async close() { this.closed = true; this.sock?.destroy(); }
}

/** serialport's set / update / flush / get take a callback: this makes them awaitable. */
const call = (sp, fn, ...args) => new Promise((resolve, reject) => sp[fn](...args, (e, v) => (e ? reject(e) : resolve(v))));

/** A real USB serial port through `serialport` (SerialPort is the class from that module). */
export class UsbPort extends Port {
  constructor(path, SerialPort) { super(); this.path = path; this.SerialPort = SerialPort; this.sp = null; }

  async open() {
    await this.openPort();
    await call(this.sp, "set", { dtr: false, rts: false, brk: false }).catch(() => {}); // opening mustn't reset the board
  }

  openPort() {
    const sp = new this.SerialPort({ path: this.path, baudRate: this.baudRate, dataBits: this.dataBits, parity: this.parity, stopBits: this.stopBits, autoOpen: false });
    this.sp = sp;
    sp.on("data", (d) => { if (this.sp === sp) this.emit("data", d); });
    sp.on("error", (e) => { if (this.sp === sp && !this.closed) this.emit("error", e); });
    sp.on("close", (e) => { if (this.sp === sp && !this.closed && !this.reopening) this.emit(e?.disconnected ? "error" : "close", e?.disconnected ? new Error("the device was unplugged") : undefined); });
    return new Promise((resolve, reject) => sp.open((e) => (e ? reject(e) : resolve())));
  }

  applyControl() {
    return call(this.sp, "set", { dtr: this.dtr, rts: this.rts, brk: this.brk });
  }

  /** A baud change is live; data bits, parity and stop bits need the port reopened (serialport can't change them). */
  configure(s) {
    const before = { ...this };
    super.configure(s);
    const framing = ["dataBits", "parity", "stopBits"].some((k) => before[k] !== this[k]);
    const baud = before.baudRate !== this.baudRate;
    if (!framing && !baud) return;
    this.enqueue(async () => {
      if (framing) {
        this.reopening = true;
        try {
          await new Promise((r) => this.sp.close(() => r()));
          await this.openPort();
          await this.applyControl();
        } finally { this.reopening = false; }
      } else await call(this.sp, "update", { baudRate: this.baudRate });
    });
  }

  setControl(s) { super.setControl(s); this.enqueue(() => this.applyControl()); }
  purge() { this.enqueue(() => call(this.sp, "flush")); }
  write(data) {
    const d = Buffer.from(data);
    this.enqueue(() => new Promise((resolve, reject) => this.sp.write(d, (e) => (e ? reject(e) : resolve()))));
  }
  async refreshModem() {
    if (this.closed || !this.sp?.isOpen) return;
    try { const g = await call(this.sp, "get"); this.modem = { cts: !!g.cts, dsr: !!g.dsr, ri: false, cd: !!g.dcd }; } catch { /* not every driver can say */ }
  }
  async close() {
    this.closed = true;
    const sp = this.sp;
    if (sp?.isOpen) await new Promise((r) => sp.close(() => r()));
  }
}

/** The adapter for a device's `path` ("loop://", "socket://host:port" or a serial port's path), opened. */
export async function openPort(path, SerialPort) {
  let p;
  if (path === "loop://") p = new LoopPort();
  else if (path.startsWith("socket://")) p = new SocketPort(path);
  else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) throw new Error(`unsupported port URL: ${path.split("://")[0]}://`);
  else {
    if (!SerialPort) throw new Error("the USB serial module isn't available");
    p = new UsbPort(path, SerialPort);
  }
  await p.open();
  return p;
}
