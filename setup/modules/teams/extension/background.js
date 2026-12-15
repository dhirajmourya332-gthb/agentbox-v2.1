// agentbox Teams bridge: service worker. Owns the network (agentbox on 127.0.0.1) and the Teams window.
// The secret comes from config.json (written by the module's install.sh, readable only by this
// Chromium's user) and goes only into the X-Agentbox-Teams-Bridge header; it is never logged.
importScripts("selectors.js");

const API = "/api/teams/bridge";
const SELFTEST_EVERY_MS = 60 * 60 * 1000;
const state = { cfg: null, loop: false, selftest: null, selftestAt: 0, windowId: null };

async function config() {
  if (state.cfg) return state.cfg;
  const r = await fetch(chrome.runtime.getURL("config.json"));
  const c = await r.json();
  if (!c.url || !c.secret) throw new Error("config.json needs url and secret");
  // teams_url and selftest_every_ms are optional (tests point them at a fixture page / a short interval).
  state.cfg = { url: String(c.url).replace(/\/$/, ""), secret: c.secret, teams_url: c.teams_url || "https://teams.cloud.microsoft/v2/", selftest_every_ms: Number(c.selftest_every_ms) || SELFTEST_EVERY_MS };
  return state.cfg;
}

async function call(method, path, body, timeoutMs = 15000) {
  const cfg = await config();
  const res = await fetch(cfg.url + API + path, {
    method,
    headers: { "X-Agentbox-Teams-Bridge": cfg.secret, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  return res;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isTeamsUrl = (u) => /^https:\/\/(teams\.microsoft\.com|teams\.cloud\.microsoft)\//.test(u || "") || !!(state.cfg && state.cfg.teams_url !== "https://teams.cloud.microsoft/v2/" && (u || "").startsWith(new URL(state.cfg.teams_url).origin + "/"));

// ---------- the Teams window: its own, separate from the agents' tabs ----------
// One at a time: startup, the heartbeat and a send all ask for the window, and two asks must not open two windows.
let tabLock = Promise.resolve();
function teamsTab() {
  const run = tabLock.then(findOrOpenTeamsTab);
  tabLock = run.catch(() => {});
  return run;
}
async function findOrOpenTeamsTab() {
  await config();
  if (state.windowId != null) {
    try {
      const w = await chrome.windows.get(state.windowId, { populate: true });
      const t = (w.tabs || []).find((x) => isTeamsUrl(x.url) || /login\./.test(x.url || "")) || (w.tabs || [])[0];
      if (t) return t;
    } catch { /* closed */ }
    state.windowId = null;
  }
  // After a worker restart, find our window again: the one holding a Teams tab that no agent opened in a mixed window.
  const wins = await chrome.windows.getAll({ populate: true, windowTypes: ["normal"] });
  const mine = wins.find((w) => (w.tabs || []).length >= 1 && w.tabs.every((t) => isTeamsUrl(t.url)));
  if (mine) { state.windowId = mine.id; return mine.tabs[0]; }
  const cfg = await config();
  // focused:false: the window opens without taking keyboard focus from whoever is using the screen.
  const w = await chrome.windows.create({ url: cfg.teams_url, focused: false, type: "normal" });
  state.windowId = w.id;
  await chrome.storage.session.set({ windowId: w.id });
  return w.tabs[0];
}

chrome.windows.onRemoved.addListener((id) => {
  if (id !== state.windowId) return;
  state.windowId = null;
  setTimeout(() => teamsTab().catch(() => {}), 2000); // re-open it if it's closed
});

async function tabMessage(msg, timeoutMs = 20000) {
  const t = await teamsTab();
  if (!isTeamsUrl(t.url)) throw new Error("the Teams window is not on Teams (sign-in page?)");
  return await Promise.race([
    chrome.tabs.sendMessage(t.id, msg),
    new Promise((_, rej) => setTimeout(() => rej(new Error("the Teams page didn't answer")), timeoutMs)),
  ]);
}

// ---------- events: buffered so a restart of agentbox loses nothing ----------
async function pushEvents(events) {
  const { pending = [] } = await chrome.storage.local.get("pending");
  await chrome.storage.local.set({ pending: pending.concat(events).slice(-1000) });
  await flush();
}
let flushing = false;
async function flush() {
  if (flushing) return;
  flushing = true;
  try {
    for (;;) {
      const { pending = [] } = await chrome.storage.local.get("pending");
      if (!pending.length) return;
      const batch = pending.slice(0, 50);
      const res = await call("POST", "/events", { events: batch });
      if (!res.ok) return;
      const now = (await chrome.storage.local.get("pending")).pending || [];
      await chrome.storage.local.set({ pending: now.slice(batch.length) });
      await chrome.storage.local.set({ lastEventAt: Date.now() });
    }
  } catch { /* retried on the next event or heartbeat */ } finally { flushing = false; }
}

// ---------- heartbeat ----------
async function heartbeat() {
  let body = { signed_in: false, url: "", chats: [], version: chrome.runtime.getManifest().version };
  try {
    const t = await teamsTab();
    body.url = (t.url || "").split("?")[0];
    if (isTeamsUrl(t.url)) {
      const s = await tabMessage({ type: "state" }, 8000);
      body = { ...body, signed_in: !!s.signed_in, ...(s.account ? { account: s.account } : {}), url: s.url || body.url, chats: s.chats || [] };
      if (Date.now() - state.selftestAt > (state.cfg?.selftest_every_ms || SELFTEST_EVERY_MS) && s.signed_in) {
        state.selftest = s.selftest;
        state.selftestAt = Date.now();
      }
    }
  } catch { /* signed_in stays false: no Teams page to ask */ }
  if (state.selftest) body.selftest = { ok: state.selftest.ok, at: state.selftest.at, failed: state.selftest.failed };
  try { await call("POST", "/heartbeat", body); } catch { /* agentbox down: next beat */ }
  flush();
}

// ---------- sending: long-poll the outbox, one item at a time ----------
async function outboxLoop() {
  if (state.loop) return;
  state.loop = true;
  try {
    for (;;) {
      let item = null;
      try {
        const res = await call("GET", "/outbox?wait=25", null, 35000);
        if (res.status === 200) item = await res.json();
        else if (res.status !== 204) await sleep(5000);
      } catch { await sleep(3000); continue; }
      if (!item) continue;
      let result;
      try {
        result = await tabMessage({ type: "send", item }, 60000);
      } catch (e) {
        result = { ok: false, error: String(e.message || e).slice(0, 300) };
      }
      const body = result.ok ? { ok: true, message_id: result.message_id } : { ok: false, error: result.error || "send failed" };
      for (let i = 0; i < 3; i++) {
        try { const r = await call("POST", `/outbox/${encodeURIComponent(item.id)}/result`, body); if (r.ok) break; } catch { /* retry */ }
        await sleep(1000);
      }
    }
  } finally { state.loop = false; }
}

// ---------- trusted input ----------
// Teams ignores script-made events (execCommand text with "@", the send button's click), so typing and Enter go through
// the debugger API like a real keyboard. The debugger is attached only while a send is typing, then let go.
let detachTimer = null;
async function trustedInput(tabId, op, arg) {
  const target = { tabId };
  clearTimeout(detachTimer);
  try { await chrome.debugger.attach(target, "1.3"); } catch (e) { if (!/already attached/i.test(String(e?.message))) throw e; }
  detachTimer = setTimeout(() => chrome.debugger.detach(target).catch(() => {}), 4000);
  const key = (type, k, code, vk, modifiers = 0, text) =>
    chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", { type, key: k, code, windowsVirtualKeyCode: vk, modifiers, ...(text ? { text } : {}) });
  if (op === "text") return chrome.debugger.sendCommand(target, "Input.insertText", { text: String(arg) });
  if (op === "enter") { await key("keyDown", "Enter", "Enter", 13, 0, "\r"); return key("keyUp", "Enter", "Enter", 13); }
  if (op === "newline") { await key("keyDown", "Enter", "Enter", 13, 8, "\r"); return key("keyUp", "Enter", "Enter", 13, 8); }
  if (op === "clear") { await key("rawKeyDown", "a", "KeyA", 65, 2); await key("keyUp", "a", "KeyA", 65, 2); await key("rawKeyDown", "Backspace", "Backspace", 8); return key("keyUp", "Backspace", "Backspace", 8); }
  throw new Error("unknown input " + op);
}

// ---------- wiring ----------
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg?.type === "input" && sender.tab?.id != null) {
    trustedInput(sender.tab.id, msg.op, msg.arg).then(() => reply({ ok: true }), (e) => reply({ ok: false, error: String(e?.message || e) }));
    return true;
  }
  if (msg?.type === "events") { pushEvents(msg.events || []).then(() => reply({ ok: true })); return true; }
  if (msg?.type === "since") {
    chrome.storage.local.get("installedAt").then(async ({ installedAt }) => {
      if (!installedAt) { installedAt = Date.now(); await chrome.storage.local.set({ installedAt }); }
      reply({ since: installedAt });
    });
    return true;
  }
  return false;
});

async function wake() {
  await teamsTab().catch(() => {});
  heartbeat();
  outboxLoop();
}
chrome.alarms.create("beat", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === "beat") { heartbeat(); outboxLoop(); } });
chrome.runtime.onStartup.addListener(wake);
chrome.runtime.onInstalled.addListener(wake);
chrome.storage.session.get("windowId").then((s) => { if (s.windowId != null) state.windowId = s.windowId; wake(); });
