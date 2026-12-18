// agentbox Teams bridge: service worker. Owns the network (agentbox on 127.0.0.1) and the Teams window.
// The secret comes from config.json (written by the module's install.sh, readable only by this
// Chromium's user) and goes only into the X-Agentbox-Teams-Bridge header; it is never logged.
importScripts("selectors.js");

const API = "/api/teams/bridge";
const SELFTEST_EVERY_MS = 60 * 60 * 1000;
const SEND_TIMEOUT_MS = 120_000, ABORT_GRACE_MS = 15_000; // a send's hard stop, then how long the page gets to clean up after the abort
const state = { cfg: null, loop: false, selftest: null, selftestAt: 0, windowId: null, tabId: null, misses: 0 };

async function config() {
  if (state.cfg) return state.cfg;
  const r = await fetch(chrome.runtime.getURL("config.json"));
  const c = await r.json();
  if (!c.url || !c.secret) throw new Error("config.json needs url and secret");
  // teams_url, selftest_every_ms and send_timeout_ms are optional (tests point them at a fixture page / a short interval).
  state.cfg = { url: String(c.url).replace(/\/$/, ""), secret: c.secret, teams_url: c.teams_url || "https://teams.cloud.microsoft/v2/", selftest_every_ms: Number(c.selftest_every_ms) || SELFTEST_EVERY_MS, send_timeout_ms: Number(c.send_timeout_ms) || 0, post_wait_ms: Number(c.post_wait_ms) || 0 };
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

// ---------- the Teams window: its own popup, separate from the agents' tabs ----------
// A popup window never gets new tabs from Chrome (an `aws sso login`, agentbox-open or the agents' browser tool open theirs in
// a normal window), so Teams stays the active tab. This worker never focuses a window or activates a tab outside its own window.
// One at a time: startup, the heartbeat and a send all ask for the window, and two asks must not open two windows.
let tabLock = Promise.resolve();
function teamsTab() {
  const run = tabLock.then(findOrOpenTeamsTab);
  tabLock = run.catch(() => {});
  return run;
}
const ours = (t) => isTeamsUrl(t.url) || isTeamsUrl(t.pendingUrl) || /login\./.test(t.url || "");
async function remember(w, tab) {
  state.windowId = w.id; state.tabId = tab.id;
  await chrome.storage.session.set({ windowId: w.id, tabId: tab.id });
  return tab;
}
async function findOrOpenTeamsTab() {
  await config();
  if (state.windowId != null) {
    try {
      const w = await chrome.windows.get(state.windowId, { populate: true });
      const tabs = w.tabs || [];
      const t = tabs.find((x) => x.id === state.tabId) || tabs.find(ours) || tabs[0];
      if (t) { state.tabId = t.id; return t; }
    } catch { /* closed */ }
    state.windowId = null; state.tabId = null;
  }
  // After a worker restart, find our window again: a popup holding a Teams tab (strays that got in meanwhile are moved out by tidy()).
  const wins = await chrome.windows.getAll({ populate: true, windowTypes: ["normal", "popup"] });
  const onlyTeams = (w) => (w.tabs || []).length >= 1 && w.tabs.every((t) => isTeamsUrl(t.url));
  const mine = wins.find((w) => w.type === "popup" && (w.tabs || []).some((t) => isTeamsUrl(t.url)));
  if (mine) return remember(mine, mine.tabs.find((t) => isTeamsUrl(t.url)));
  // Migration: the old version kept Teams in a normal window. Move its tab into a new popup (no second Teams tab).
  const old = wins.find((w) => w.type === "normal" && onlyTeams(w));
  if (old) {
    try {
      const w = await chrome.windows.create({ tabId: old.tabs[0].id, focused: false, type: "popup" });
      return remember(w, (await chrome.tabs.query({ windowId: w.id }))[0]);
    } catch { /* fall through to a fresh popup; the old tab is closed below */ }
  }
  const cfg = await config();
  // focused:false: the window opens without taking keyboard focus from whoever is using the screen.
  const w = await chrome.windows.create({ url: cfg.teams_url, focused: false, type: "popup" });
  if (old) chrome.tabs.remove(old.tabs[0].id).catch(() => {});
  return remember(w, w.tabs[0]);
}

chrome.windows.onRemoved.addListener((id) => {
  if (id !== state.windowId) return;
  state.windowId = null; state.tabId = null;
  setTimeout(() => teamsTab().catch(() => {}), 2000); // re-open it if it's closed
});

// Backstop: a tab that isn't ours must not sit in the Teams window (it would cover Teams). Move it to a normal window, never
// focusing or activating anything there; with no normal window, give it its own unfocused one.
async function evict(tabId) {
  try {
    await teamsTab(); // also waits for our own window to be created or found
    if (state.windowId == null) return;
    const t = await chrome.tabs.get(tabId);
    if (t.windowId !== state.windowId || t.id === state.tabId || isTeamsUrl(t.url) || isTeamsUrl(t.pendingUrl)) return;
    const normals = await chrome.windows.getAll({ windowTypes: ["normal"] });
    const last = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null);
    const dest = normals.find((w) => last && w.id === last.id) || normals[0];
    if (dest) await chrome.tabs.move(tabId, { windowId: dest.id, index: -1 });
    else await chrome.windows.create({ tabId, focused: false, type: "normal" });
    // the stray tab may have been the active one here: put Teams back on top (our own window only)
    if (state.tabId != null) chrome.tabs.update(state.tabId, { active: true }).catch(() => {});
  } catch { /* tab closed meanwhile */ }
}
chrome.tabs.onCreated.addListener((t) => { if (state.windowId == null || t.windowId === state.windowId) evict(t.id); });
chrome.tabs.onAttached.addListener((id, info) => { if (info.newWindowId === state.windowId) evict(id); });

// ---------- watchdog: keep the Teams tab alive, visible and answering ----------
// Runs on every beat and before a send. Only ever touches our own window: strays are moved out, our own tab is re-activated,
// a dead page is reloaded in place. Returns the tab (refreshed) and why it is unhealthy, if it is.
async function tidy(t) {
  let unhealthy = null;
  try {
    if (t.autoDiscardable !== false) await chrome.tabs.update(t.id, { autoDiscardable: false });
    for (const x of await chrome.tabs.query({ windowId: state.windowId })) if (x.id !== t.id) await evict(x.id);
    t = await chrome.tabs.get(t.id);
    if (!t.active) { await chrome.tabs.update(t.id, { active: true }); t = await chrome.tabs.get(t.id); }
    if (t.discarded || t.frozen) { await chrome.tabs.reload(t.id); state.misses = 0; unhealthy = "reloading"; }
  } catch { /* the tab or window went away; the next beat finds it again */ }
  return { t, unhealthy };
}
// Count beats where the page doesn't answer; the third in a row reloads it, but never within RELOAD_GRACE_MS of the last navigation
// (whatever the tab status): a cold-cache Teams load takes minutes, is "complete" long before the app renders, and a busy page
// answers late. Reloading it restarts that load and loops forever. A page still silent after the grace period is reloaded.
const MISS_LIMIT = 3, RELOAD_GRACE_MS = 5 * 60 * 1000;
state.navAt = Date.now(); // a restarted worker doesn't know when the page last loaded: assume just now
chrome.tabs.onUpdated.addListener((id, info) => { if (id === state.tabId && info.status === "loading") state.navAt = Date.now(); });
async function missed(t) {
  if (++state.misses < MISS_LIMIT) return "not answering";
  if (Date.now() - state.navAt < (state.cfg?.reload_grace_ms ?? RELOAD_GRACE_MS)) { state.misses = MISS_LIMIT - 1; return "not answering"; }
  state.misses = 0;
  await chrome.tabs.reload(t.id).catch(() => {});
  return "reloading";
}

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

// Wait (a few seconds at most) until every buffered event has been posted.
async function drainEvents() {
  for (let i = 0; i < 40; i++) {
    await flush();
    const { pending = [] } = await chrome.storage.local.get("pending");
    if (!pending.length && !flushing) return;
    await sleep(250);
  }
}

// ---------- heartbeat ----------
async function heartbeat() {
  let body = { signed_in: false, url: "", chats: [], version: chrome.runtime.getManifest().version, build: chrome.runtime.getManifest().version_name || "", caps: ["history"], visible: false };
  try {
    const { t, unhealthy } = await tidy(await teamsTab());
    body.url = (t.url || "").split("?")[0];
    if (unhealthy) body.unhealthy = unhealthy;
    if (isTeamsUrl(t.url) && !unhealthy) {
      try {
        const s = await tabMessage({ type: "state" }, 8000);
        state.misses = 0;
        body = { ...body, signed_in: !!s.signed_in, visible: s.visible !== false, ...(s.account ? { account: s.account } : {}), url: s.url || body.url, chats: s.chats || [] };
        if (!body.visible) body.unhealthy = "hidden";
        if (Date.now() - state.selftestAt > (state.cfg?.selftest_every_ms || SELFTEST_EVERY_MS) && s.signed_in) {
          state.selftest = s.selftest;
          state.selftestAt = Date.now();
        }
      } catch { body.unhealthy = await missed(t); }
    }
  } catch { /* signed_in stays false: no Teams page to ask */ }
  if (state.selftest) body.selftest = { ok: state.selftest.ok, at: state.selftest.at, failed: state.selftest.failed };
  try {
    await call("POST", "/heartbeat", body);
  } catch { /* agentbox down: next beat */ }
  flush();
  flushResults();
}

// ---------- send results: kept until agentbox has them ----------
// A result is stored before it is posted and removed only when the server answers (any 2xx or 4xx: it has it, or it doesn't know the item).
// If agentbox is down or restarting meanwhile, the next beat posts it again; the server takes it even after the item timed out, so the
// message it records is known as our own. Nothing is ever sent to Teams again: only the result is retried.
async function storeResult(id, body) {
  const { results = [] } = await chrome.storage.local.get("results");
  await chrome.storage.local.set({ results: results.filter((r) => r.id !== id).concat({ id, body, at: Date.now() }).slice(-100) });
}
let flushingResults = false;
async function flushResults() {
  if (flushingResults) return;
  flushingResults = true;
  try {
    const { results = [] } = await chrome.storage.local.get("results");
    for (const r of results) {
      let res;
      try { res = await call("POST", `/outbox/${encodeURIComponent(r.id)}/result`, r.body); } catch { return; } // down: next beat
      if (res.status >= 500 || res.status === 401 || res.status === 403) return;
      const now = (await chrome.storage.local.get("results")).results || [];
      await chrome.storage.local.set({ results: now.filter((x) => x.id !== r.id) });
    }
  } finally { flushingResults = false; }
}

// One send at a time, end to end: the next item isn't taken until this one has answered. At the hard stop the page is told
// to abort (stop typing, clear its draft) and we wait for that answer too, so a slow send never overlaps the next one.
async function sendToTab(item) {
  const t = await teamsTab();
  if (!isTeamsUrl(t.url)) throw new Error("the Teams window is not on Teams (sign-in page?)");
  const hardStop = (state.cfg && state.cfg.send_timeout_ms) || SEND_TIMEOUT_MS;
  const answer = chrome.tabs.sendMessage(t.id, { type: "send", item: { ...item, budget_ms: hardStop, ...(item.post_wait_ms || !state.cfg.post_wait_ms ? {} : { post_wait_ms: state.cfg.post_wait_ms }) } });
  const TIMED_OUT = Symbol("timeout");
  let timer;
  const first = await Promise.race([answer, new Promise((r) => { timer = setTimeout(() => r(TIMED_OUT), hardStop); })]);
  clearTimeout(timer);
  if (first !== TIMED_OUT) return first;
  chrome.tabs.sendMessage(t.id, { type: "abort", id: item.id }).catch(() => {});
  const late = await Promise.race([answer.catch(() => null), sleep(ABORT_GRACE_MS).then(() => null)]);
  const note = late && late.cleared_draft ? { cleared_draft: late.cleared_draft } : {};
  return { ok: false, error: "not sent: the Teams page took too long (aborted); the message may or may not have been posted. Check with teams_read before sending again.", ...note };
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
      // Only a "send" item with text is ever typed. Anything else is answered with an error, never sent to the page.
      if (item.kind !== "history" && !(item.kind === "send" && typeof item.text === "string" && item.text)) {
        await storeResult(item.id, { ok: false, error: `not sent: unsupported outbox item (kind ${JSON.stringify(item.kind)}, ${typeof item.text === "string" && item.text ? "with" : "no"} text)` }); await flushResults();
        continue;
      }
      if (item.kind === "history") {
        // History is read, never typed: same one-at-a-time loop as a send, its own page call.
        let r;
        try {
          await tidy(await teamsTab());
          r = await tabMessage({ type: "history", item }, 100000);
        } catch (e) { r = { ok: false, error: String(e.message || e).slice(0, 300) }; }
        if (r.ok) await drainEvents(); // the messages are on the server before the result says "done"
        await storeResult(item.id, r.ok ? { ok: true, oldest_ts: r.oldest_ts, reached: r.reached, count: r.count } : { ok: false, error: r.error || "history failed" });
        await flushResults();
        continue;
      }
      let result;
      try {
        await tidy(await teamsTab());
        result = await sendToTab(item);
      } catch (e) {
        result = { ok: false, error: String(e.message || e).slice(0, 300) };
      }
      const cleared = result.cleared_draft ? { cleared_draft: String(result.cleared_draft).slice(0, 2000) } : {};
      const body = result.ok ? { ok: true, message_id: result.message_id, ...cleared } : { ok: false, error: result.error || "send failed", ...cleared };
      await storeResult(item.id, body); await flushResults();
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
  if (msg?.type === "attachment") {
    call("POST", "/attachment", { message_id: msg.message_id, index: msg.index, data: msg.data }, 30000)
      .then((res) => reply({ ok: res.ok, status: res.status }), () => reply({ ok: false }));
    return true;
  }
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
chrome.storage.session.get(["windowId", "tabId"]).then((s) => { if (s.windowId != null) { state.windowId = s.windowId; state.tabId = s.tabId ?? null; } wake(); });
