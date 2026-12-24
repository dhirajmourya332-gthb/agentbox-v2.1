/**
 * The RFC 2217 (Telnet COM-PORT option) server side, in Node: what pyserial's rfc2217.PortManager does
 * for agentbox-bench.py. The agent's tool (esptool, pyserial, PlatformIO…) is the RFC 2217 client; the
 * bytes reach this through the portal's relay (docs/BENCH.md). `port` is one of ports.mjs's adapters:
 * it keeps baudRate / dataBits / parity / stopBits / dtr / rts / brk, and applies them to the device.
 */

export const IAC = 255, DONT = 254, DO = 253, WONT = 252, WILL = 251, SB = 250, SE = 240;
export const BINARY = 0, ECHO = 1, SGA = 3, COM_PORT = 44;

// COM-PORT subnegotiation commands (client → server; the server answers with command + 100)
const SIGNATURE = 0, SET_BAUDRATE = 1, SET_DATASIZE = 2, SET_PARITY = 3, SET_STOPSIZE = 4, SET_CONTROL = 5,
  SET_LINESTATE_MASK = 10, SET_MODEMSTATE_MASK = 11, PURGE_DATA = 12;
const NOTIFY_MODEMSTATE_ANSWER = 107;

const PARITY = { none: 1, odd: 2, even: 3, mark: 4, space: 5 };
const PARITY_NAME = Object.fromEntries(Object.entries(PARITY).map(([k, v]) => [v, k]));
const STOPSIZE = { 1: 1, 2: 2, 1.5: 3 };
const STOP_NAME = { 1: 1, 2: 2, 3: 1.5 };

const SERVER_WILL = new Set([SGA, ECHO, COM_PORT, BINARY]); // options we can say yes to (we: WILL)
const CLIENT_WILL = new Set([COM_PORT, BINARY]);             // options the client may offer (they: WILL)

/** Doubles every 0xFF: the telnet escape for data going to the client. */
export function escapeData(data) {
  let n = 0;
  for (const b of data) if (b === IAC) n++;
  if (!n) return Buffer.from(data);
  const out = Buffer.alloc(data.length + n);
  let i = 0;
  for (const b of data) { out[i++] = b; if (b === IAC) out[i++] = IAC; }
  return out;
}

export class PortManager {
  /** @param port the device adapter; @param write (Buffer) => void: bytes to the client (already telnet-framed) */
  constructor(port, write) {
    this.port = port;
    this.write = write;
    this.mode = "normal"; // normal | iac | negotiate | sb | sbiac
    this.command = 0;
    this.sb = [];
    this.we = new Map();   // option → "requested" | "yes" | "no": what we do
    this.they = new Map(); // option → "yes" | "no": what the client does
    this.modemMask = 0xff;
    this.lastModem = null;
    for (const o of [SGA, ECHO, COM_PORT]) { this.we.set(o, "requested"); this.send([IAC, WILL, o]); }
  }

  send(bytes) { this.write(Buffer.from(bytes)); }

  /** Bytes from the client: returns the data for the device; negotiation is answered here. */
  filter(data) {
    const out = [];
    for (const b of data) {
      switch (this.mode) {
        case "normal":
          if (b === IAC) this.mode = "iac"; else out.push(b);
          break;
        case "iac":
          if (b === IAC) { out.push(IAC); this.mode = "normal"; }
          else if (b === DO || b === DONT || b === WILL || b === WONT) { this.command = b; this.mode = "negotiate"; }
          else if (b === SB) { this.sb = []; this.mode = "sb"; }
          else this.mode = "normal"; // NOP, GA, … ignored
          break;
        case "negotiate":
          this.negotiate(this.command, b);
          this.mode = "normal";
          break;
        case "sb":
          if (b === IAC) this.mode = "sbiac"; else this.sb.push(b);
          break;
        case "sbiac":
          if (b === IAC) { this.sb.push(IAC); this.mode = "sb"; }
          else if (b === SE) { this.subnegotiation(this.sb); this.mode = "normal"; }
          else this.mode = "normal"; // malformed: drop it
          break;
      }
      if (this.sb.length > 4096) { this.sb = []; this.mode = "normal"; }
    }
    return Buffer.from(out);
  }

  escape(data) { return escapeData(data); }

  negotiate(cmd, opt) {
    if (cmd === DO) {
      if (!SERVER_WILL.has(opt)) return this.send([IAC, WONT, opt]);
      const st = this.we.get(opt);
      if (st === "yes") return;
      if (st !== "requested") this.send([IAC, WILL, opt]);
      this.we.set(opt, "yes");
      if (opt === COM_PORT) this.checkModemLines(true);
    } else if (cmd === DONT) {
      if (this.we.get(opt) === "yes") this.send([IAC, WONT, opt]);
      this.we.set(opt, "no");
    } else if (cmd === WILL) {
      if (!CLIENT_WILL.has(opt)) return this.send([IAC, DONT, opt]);
      if (this.they.get(opt) !== "yes") this.send([IAC, DO, opt]);
      this.they.set(opt, "yes");
    } else if (cmd === WONT) {
      if (this.they.get(opt) === "yes") this.send([IAC, DONT, opt]);
      this.they.set(opt, "no");
    }
  }

  subnegotiation(sb) {
    if (sb[0] !== COM_PORT || sb.length < 2) return;
    const cmd = sb[1], data = Buffer.from(sb.slice(2)), p = this.port;
    const reply = (c, bytes) => this.send([IAC, SB, COM_PORT, c + 100, ...escapeData(Buffer.from(bytes)), IAC, SE]);
    switch (cmd) {
      case SIGNATURE:
        if (!data.length) reply(SIGNATURE, Buffer.from("agentbox-bench"));
        break;
      case SET_BAUDRATE: {
        if (data.length < 4) break;
        const v = data.readUInt32BE(0);
        if (v) p.configure({ baudRate: v });
        const b = Buffer.alloc(4); b.writeUInt32BE(p.baudRate); reply(cmd, b);
        break;
      }
      case SET_DATASIZE:
        if (data[0] >= 5 && data[0] <= 8) p.configure({ dataBits: data[0] });
        reply(cmd, [p.dataBits]);
        break;
      case SET_PARITY:
        if (PARITY_NAME[data[0]]) p.configure({ parity: PARITY_NAME[data[0]] });
        reply(cmd, [PARITY[p.parity]]);
        break;
      case SET_STOPSIZE:
        if (STOP_NAME[data[0]]) p.configure({ stopBits: STOP_NAME[data[0]] });
        reply(cmd, [STOPSIZE[p.stopBits]]);
        break;
      case SET_CONTROL:
        reply(cmd, [this.control(data[0])]);
        break;
      case SET_LINESTATE_MASK:
        reply(cmd, [data[0] ?? 0]);
        break;
      case SET_MODEMSTATE_MASK:
        this.modemMask = data[0] ?? 0;
        reply(cmd, [this.modemMask]);
        this.checkModemLines(true);
        break;
      case PURGE_DATA:
        if (data[0] >= 1 && data[0] <= 3) p.purge(!!(data[0] & 1), !!(data[0] & 2));
        reply(cmd, [data[0] ?? 0]);
        break;
      default: break; // flow-control suspend/resume, line-state notifications: nothing to do
    }
  }

  /** SET_CONTROL's value → what we do, and the value to answer with. */
  control(v) {
    const p = this.port;
    if (v === 5) p.setControl({ brk: true });
    else if (v === 6) p.setControl({ brk: false });
    else if (v === 8) p.setControl({ dtr: true });
    else if (v === 9) p.setControl({ dtr: false });
    else if (v === 11) p.setControl({ rts: true });
    else if (v === 12) p.setControl({ rts: false });
    if (v === 4 || v === 5 || v === 6) return p.brk ? 5 : 6;
    if (v === 7 || v === 8 || v === 9) return p.dtr ? 8 : 9;
    if (v === 10 || v === 11 || v === 12) return p.rts ? 11 : 12;
    if (v >= 13 && v <= 19) return 14; // inbound flow control: none
    return 1; // outbound flow control: none (hardware/software flow isn't offered)
  }

  /** Tells the client when CTS/DSR/RI/CD changed (or always, when forced). */
  checkModemLines(force = false) {
    if (this.we.get(COM_PORT) !== "yes") return;
    const m = this.port.modem ?? {};
    const cur = (m.cts ? 0x10 : 0) | (m.dsr ? 0x20 : 0) | (m.ri ? 0x40 : 0) | (m.cd ? 0x80 : 0);
    const prev = this.lastModem ?? cur;
    const changed = prev ^ cur;
    if (!force && !changed) return;
    this.lastModem = cur;
    // low nibble: what changed since last time (RI: trailing edge only)
    const state = cur | ((changed >> 4) & 0x0b) | ((prev & 0x40) && !(cur & 0x40) ? 0x04 : 0);
    this.send([IAC, SB, COM_PORT, NOTIFY_MODEMSTATE_ANSWER, ...escapeData(Buffer.from([state & this.modemMask])), IAC, SE]);
  }
}
