// End to end, no real Teams and no real agentbox: the real extension in a throwaway Chromium profile, a fixture
// page with the Teams DOM landmarks (fixture_teams.mjs) and a stub of the bridge routes (stub_bridge.mjs).
//   node setup/modules/teams/test/test_extension.mjs        (headless; needs the Playwright Chromium)
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startStub } from "./stub_bridge.mjs";
import { page } from "./fixture_teams.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SECRET = "test-secret-not-real";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000, what = "condition") {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error("timed out waiting for " + what); await sleep(100); }
}

let stub, fixture, chrome, tmp, port, ws, msgId = 0, now = Date.now();
const pending = new Map();
const cdp = (method, params = {}, sessionId) => new Promise((res, rej) => {
  const id = ++msgId; pending.set(id, { res, rej });
  ws.send(JSON.stringify({ id, method, params, sessionId }));
});
let session;
const evalPage = async (expr) => {
  const r = await cdp("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, session);
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 300));
  return r.result.value;
};
const fx = (expr) => evalPage(`window.__fx.${expr}`);

before(async () => {
  const bin = fs.readdirSync(path.join(os.homedir(), ".cache/ms-playwright")).filter((d) => d.startsWith("chromium-")).sort().pop();
  const chromeBin = fs.globSync(path.join(os.homedir(), ".cache/ms-playwright", bin, "chrome-linux*/chrome"))[0];
  stub = await startStub({ secret: SECRET });
  fixture = http.createServer((req, res) => { res.writeHead(200, { "Content-Type": "text/html" }); res.end(page({ now })); });
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  port = fixture.address().port;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "teams-ext-test-"));
  // the extension as install.sh lays it out, plus config.json; the manifest also matches the fixture host
  const ext = path.join(tmp, "ext"); fs.mkdirSync(ext);
  for (const f of ["manifest.json", "selectors.js", "content.js", "background.js"]) fs.copyFileSync(path.join(HERE, "..", "extension", f), path.join(ext, f));
  const man = JSON.parse(fs.readFileSync(path.join(ext, "manifest.json"), "utf8"));
  man.content_scripts[0].matches.push("http://127.0.0.1/*");
  fs.writeFileSync(path.join(ext, "manifest.json"), JSON.stringify(man));
  fs.writeFileSync(path.join(ext, "config.json"), JSON.stringify({ url: stub.url, secret: SECRET, teams_url: `http://127.0.0.1:${port}/v2/`, selftest_every_ms: 1500, send_timeout_ms: 6000 }));
  chrome = spawn(chromeBin, ["--headless=new", "--no-sandbox", `--user-data-dir=${path.join(tmp, "profile")}`, `--load-extension=${ext}`, "--remote-debugging-port=0", "--no-first-run", "about:blank"], { stdio: "ignore" });
  const portFile = path.join(tmp, "profile", "DevToolsActivePort");
  await until(() => fs.existsSync(portFile), 15000, "chromium to start");
  const [dport, dpath] = fs.readFileSync(portFile, "utf8").trim().split("\n");
  ws = new WebSocket(`ws://127.0.0.1:${dport}${dpath}`);
  await new Promise((r) => (ws.onopen = r));
  ws.onmessage = (e) => { const m = JSON.parse(e.data); const p = pending.get(m.id); if (p) { pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); } };
  // the extension's worker opens its own window on the fixture; attach to that page
  const target = await until(async () => (await cdp("Target.getTargets")).targetInfos.find((t) => t.type === "page" && t.url.includes(`:${port}/v2/`)), 15000, "the extension to open the Teams window");
  session = (await cdp("Target.attachToTarget", { targetId: target.targetId, flatten: true })).sessionId;
});

after(async () => {
  if (process.env.DEBUG_TEAMS_TEST) {
    console.log("DEBUG heartbeats", stub.heartbeats.length, "last", JSON.stringify(stub.heartbeats.slice(-1)[0])?.slice(0, 200), "results", JSON.stringify(stub.results), "outbox left", stub.outbox.length);
    console.log("DEBUG fx", JSON.stringify(await fx("state()").catch((e) => "ERR " + e.message)), await evalPage(`document.getElementById("title").textContent + "|" + document.getElementById("rail").innerHTML.slice(0,600)`).catch((e) => "ERR " + e.message));
    console.log("DEBUG log", JSON.stringify(await fx("log").catch((e) => "ERR " + e.message)));
    console.log("DEBUG editor", await evalPage(`document.getElementById("editor").innerHTML`).catch((e) => "ERR " + e.message));
  }
  try { ws?.close(); } catch {}
  if (chrome) { const gone = new Promise((r) => chrome.once("exit", r)); chrome.kill(); await Promise.race([gone, sleep(5000)]); }
  await stub?.close(); fixture?.close();
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test("the heartbeat reports signed_in, the chat list and a passing self-test; the secret is required", async () => {
  const hb = await until(() => stub.heartbeats.find((h) => h.signed_in && h.chats.length === 3), 40000, "a heartbeat");
  assert.equal(hb.chats[0].chat_id, "19:aaa@thread.v2");
  assert.deepEqual(hb.chats.map((c) => c.chat_kind), ["chat", "chat", "dm"]);
  const st = await until(() => stub.heartbeats.find((h) => h.selftest), 20000, "the self-test");
  assert.equal(st.selftest.ok, true); assert.deepEqual(st.selftest.failed, []); assert.ok(Date.now() - Date.parse(st.selftest.at) < 60000);
  assert.equal(hb.account, "Dhiraj Kumar Mourya");
  assert.equal(stub.badAuth, 0);
});

test("an old message isn't reported; a new one in the open chat arrives within 5 s, with the owner's mention", async () => {
  await sleep(1500);
  assert.equal(stub.events.length, 0, "history before the first run must not be reported");
  const t0 = Date.now();
  await fx(`incoming("19:aaa@thread.v2", "Allwin N", "hi " + window.__fx.mention("Dhiraj  Kumar Mourya", true) + " please look")`);
  const ev = await until(() => stub.events[0], 5000, "the event");
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(ev.chat_id, "19:aaa@thread.v2");
  assert.equal(ev.chat_title, "Test Chat");
  assert.equal(ev.chat_kind, "chat");
  assert.equal(ev.sender, "Allwin N");
  assert.match(ev.text, /hi Dhiraj Kumar Mourya please look/);
  assert.deepEqual(ev.mentions, ["Dhiraj Kumar Mourya"]);
  assert.match(ev.ts, /^\d{4}-\d\d-\d\dT/);
});

test("a re-render of the same DOM doesn't send duplicates", async () => {
  const n = stub.events.length;
  await fx("rerender()"); await sleep(600); await fx("rerender()"); await sleep(1500);
  assert.equal(stub.events.length, n);
});

test("attachments: names and kinds in the event, the loaded thumbnail's bytes once; a placeholder yields no bytes until it loads", async () => {
  const PLACEHOLDER = "https://res.cdn.office.net/x/item-types/32/photo.svg";
  await evalPage(`(async () => { const u = await __fx.blobUrl(); window.__blob = u;
    __fx.incoming("19:aaa@thread.v2", "Priya Shah", "bug screenshots", { extra: __fx.grid([["one.png", u], ["late.png", ${JSON.stringify(PLACEHOLDER)}], ["report.pdf", ""]]) }); })()`);
  const ev = await until(() => stub.events.find((e) => e.text === "bug screenshots"), 5000, "the event");
  assert.deepEqual(ev.attachments, [{ name: "one.png", kind: "image" }, { name: "late.png", kind: "image" }, { name: "report.pdf", kind: "file" }]);
  assert.ok(!JSON.stringify(ev).includes("data:image"), "no bytes inside the event");
  const first = await until(() => stub.attachments[0], 5000, "the loaded image");
  assert.equal(first.message_id, ev.id);
  assert.equal(first.index, 0);
  assert.equal(Buffer.from(first.data, "base64").subarray(1, 4).toString(), "PNG");
  await sleep(1500);
  assert.equal(stub.attachments.length, 1, "the placeholder and the PDF yield no bytes");
  // the thumbnail finishes loading: only then its bytes are sent, once
  await evalPage(`__fx.setExtra("19:aaa@thread.v2", __fx.grid([["one.png", window.__blob], ["late.png", window.__blob], ["report.pdf", ""]]))`);
  await until(() => stub.attachments.length === 2, 6000, "the late image");
  assert.equal(stub.attachments[1].index, 1);
  await sleep(1500);
  assert.equal(stub.attachments.length, 2);
  assert.equal(stub.events.filter((e) => e.text === "bug screenshots").length, 1);
});

test("two image-only messages back to back: each is announced once, with its image, even when the second renders empty first", async () => {
  const n = stub.events.length, na = stub.attachments.length;
  await evalPage(`(async () => { const u = await __fx.blobUrl(); window.__blob = u;
    __fx.incoming("19:aaa@thread.v2", "Baby Y", "", { extra: __fx.grid([["Media", u]]) });
    __fx.incoming("19:aaa@thread.v2", "Baby Y", "", {}); })()`);
  await sleep(2500);
  await until(() => stub.events.length === n + 1, 5000, "the first image-only message");
  await sleep(1500);
  assert.equal(stub.events.length, n + 1, "the empty second one is held, not delivered with nothing");
  await evalPage(`__fx.setExtra("19:aaa@thread.v2", __fx.grid([["Media", window.__blob]]))`);
  await until(() => stub.events.length === n + 2, 6000, "the second image-only message");
  const [a, b] = stub.events.slice(n);
  for (const e of [a, b]) assert.deepEqual(e.attachments, [{ name: "Media", kind: "image" }]);
  await until(() => stub.attachments.length === na + 2, 6000, "both images' bytes");
  assert.notEqual(a.id, b.id);
  assert.deepEqual(stub.attachments.slice(na).map((x) => x.message_id).sort(), [a.id, b.id].sort());
});

test("an image-only message whose image never appears is delivered after the hold window with a name and kind, never empty", async () => {
  const n = stub.events.length;
  await evalPage(`__fx.incoming("19:aaa@thread.v2", "Baby Y", "", {})`);
  await sleep(5000);
  assert.equal(stub.events.length, n, "held while the window is open");
  const ev = await until(() => stub.events[n], 35000, "the event after the window");
  assert.deepEqual(ev.attachments, [{ name: "Media", kind: "image" }]);
});

test("a message in a chat that isn't open is picked up within 5 s, and the view goes back", async () => {
  const t0 = Date.now();
  await fx(`incoming("19:bbb@thread.v2", "Priya Shah", "hello from the other chat")`);
  const ev = await until(() => stub.events.find((e) => e.chat_id === "19:bbb@thread.v2"), 5000, "the event from the unopened chat");
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(ev.sender, "Priya Shah");
  await until(async () => (await fx("state()")).open === "19:aaa@thread.v2", 5000, "returning to the first chat");
});

test("a send with two @mentions is typed, mentioned for real, posted in the right chat and reported", async () => {
  if (process.env.DEBUG_TEAMS_TEST) console.log("DIAG", JSON.stringify(await evalPage(`(()=>{const e=document.getElementById('editor');e.focus();const r=[document.hasFocus(), document.activeElement===e, document.execCommand('insertText',false,'zz'), e.innerHTML];e.innerHTML='';return r})()`)));
  const t0 = Date.now();
  stub.queue({ id: "o1", kind: "send", chat_id: "19:bbb@thread.v2", chat_title: "Other Group", text: "ping @Allwin N and @Priya Shah: build is green", mentions: ["Allwin N", "Priya Shah"] });
  const r = await until(() => stub.results.find((x) => x.id === "o1"), 10000, "the result");
  if (process.env.DEBUG_TEAMS_TEST) console.log("DEBUG5", JSON.stringify(await evalPage(`JSON.stringify({ed: document.getElementById("editor").innerHTML, log: window.__fx.log, picker: document.getElementById("picker").outerHTML})`)));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(Date.now() - t0 < 10000);
  const last = await fx(`lastMessage("19:bbb@thread.v2")`);
  assert.equal(last.mid, r.message_id);
  assert.match(last.html, /ping <span itemtype="http:\/\/schema.skype.com\/Mention"[^>]*>Allwin N<\/span>(&nbsp;)? and <span itemtype="http:\/\/schema.skype.com\/Mention"[^>]*>Priya Shah<\/span>(&nbsp;)?: build is green/);
  await sleep(1500);
  assert.equal(stub.events.filter((e) => e.text.includes("build is green")).length, 0, "our own message must not come back as an event");
});

test("errors: unknown chat, unknown person, ambiguous person, a draft in the box", async () => {
  const before = (await fx(`state()`)).chats.find((c) => c.id === "19:aaa@thread.v2").n;
  stub.queue({ id: "e1", kind: "send", chat_title: "No Such Chat", text: "x", mentions: [] });
  stub.queue({ id: "e2", kind: "send", chat_id: "19:aaa@thread.v2", text: "hey @Nobody Here", mentions: ["Nobody Here"] });
  stub.queue({ id: "e3", kind: "send", chat_id: "19:aaa@thread.v2", text: "hey @Sam Lee", mentions: ["Sam Lee"] });
  for (const id of ["e1", "e2", "e3"]) await until(() => stub.results.find((x) => x.id === id), 15000, "result " + id);
  const by = (id) => stub.results.find((x) => x.id === id);
  assert.equal(by("e1").ok, false); assert.match(by("e1").error, /unknown chat/);
  assert.equal(by("e2").ok, false); assert.match(by("e2").error, /no one.*may not be a member of this chat/);
  assert.equal(by("e3").ok, false); assert.match(by("e3").error, /matches 2 people/);
  const posted = await fx(`state()`);
  assert.equal(posted.chats.find((c) => c.id === "19:aaa@thread.v2").n, before, "failed sends must not post anything");
  assert.equal(await evalPage(`document.getElementById("editor").textContent`), "", "a failed send must clear what it typed");
});

test("an item that is not a send with text is refused with an error and nothing is typed", async () => {
  stub.queue({ id: "k1", chat_id: "19:aaa@thread.v2", text: "no kind given", mentions: [] });
  stub.queue({ id: "k2", kind: "send", chat_id: "19:aaa@thread.v2", text: "", mentions: [] });
  for (const id of ["k1", "k2"]) await until(() => stub.results.find((x) => x.id === id), 15000, "result " + id);
  const by = (id) => stub.results.find((x) => x.id === id);
  assert.equal(by("k1").ok, false); assert.match(by("k1").error, /unsupported outbox item \(kind undefined, with text\)/);
  assert.equal(by("k2").ok, false); assert.match(by("k2").error, /unsupported outbox item \(kind "send", no text\)/);
  assert.equal(await evalPage(`document.getElementById("editor").textContent`), "", "nothing may be typed");
});

test("a failure after typing leaves the compose box empty", async () => {
  const box = () => evalPage(`document.getElementById("editor").textContent`);
  await fx("noPost = true");
  try {
    stub.queue({ id: "d1", kind: "send", chat_id: "19:aaa@thread.v2", text: "this never posts @Allwin N", mentions: ["Allwin N"], post_wait_ms: 2000 });
    const r = await until(() => stub.results.find((x) => x.id === "d1"), 20000, "result d1");
    assert.equal(r.ok, false); assert.match(r.error, /^Enter was pressed but the message didn.t appear within 2 s; it may still be posted. Check with teams_read before sending again\./);
    assert.equal(await box(), "", "Enter that doesn't post must not leave a draft");
  } finally { await fx("noPost = false"); }
});

test("Teams emptied the compose box but no bubble shows: reported as sent (no id), not as a failure", async () => {
  await fx("clearNoPost = true");
  try {
    stub.queue({ id: "cn1", kind: "send", chat_id: "19:aaa@thread.v2", text: "accepted but invisible", post_wait_ms: 2000 });
    const r = await until(() => stub.results.find((x) => x.id === "cn1"), 20000, "result cn1");
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(!r.message_id);
  } finally { await fx("clearNoPost = false"); }
});

test("a long message with two mentions and URLs posts even when there is no send button", async () => {
  const urls = "https://example.com/a/very/long/path/one?x=1&y=2 https://example.org/second/link https://github.com/org/repo/pull/53";
  const text = "@Allwin N and @Priya Shah please look: " + "lorem ipsum dolor sit amet ".repeat(12) + urls + " " + urls;
  await evalPage(`document.getElementById("send").removeAttribute("data-tid")`);
  try {
    stub.queue({ id: "L1", kind: "send", chat_id: "19:aaa@thread.v2", text, mentions: ["Allwin N", "Priya Shah"] });
    const r = await until(() => stub.results.find((x) => x.id === "L1"), 30000, "result L1");
    assert.equal(r.ok, true, JSON.stringify(r));
    const last = await fx(`lastMessage("19:aaa@thread.v2")`);
    assert.equal(last.mid, r.message_id);
    assert.ok(last.html.includes("https://github.com/org/repo/pull/53"));
    assert.equal(await evalPage(`document.getElementById("editor").textContent`), "");
  } finally { await evalPage(`document.getElementById("send").setAttribute("data-tid", "sendMessageCommands-send")`); }
});

test("a leftover draft is cleared (and reported) before typing, and the message posts once", async () => {
  await evalPage(`document.getElementById("editor").textContent = "left over from before"`);
  const n = (await fx(`state()`)).chats.find((c) => c.id === "19:aaa@thread.v2").n;
  stub.queue({ id: "c1", kind: "send", chat_id: "19:aaa@thread.v2", text: "fresh message after a draft", mentions: [] });
  const r = await until(() => stub.results.find((x) => x.id === "c1"), 15000, "result c1");
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.cleared_draft, "left over from before");
  const last = await fx(`lastMessage("19:aaa@thread.v2")`);
  assert.equal(last.mid, r.message_id);
  assert.ok(last.html.includes("fresh message after a draft") && !last.html.includes("left over"), last.html);
  assert.equal((await fx(`state()`)).chats.find((c) => c.id === "19:aaa@thread.v2").n, n + 1);
  assert.equal(await evalPage(`document.getElementById("editor").textContent`), "");
});

test("a slow post (3 s, a busy computer) inside the send budget still returns ok with its message id", async () => {
  await fx("postDelay = 3000");
  try {
    stub.queue({ id: "sl1", kind: "send", chat_id: "19:aaa@thread.v2", text: "slow but fine", mentions: [] });
    const r = await until(() => stub.results.find((x) => x.id === "sl1"), 30000, "result sl1");
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(r.message_id);
  } finally { await fx("postDelay = 0"); }
});

test("one send at a time: a slow send past the hard stop is aborted and cleaned up before the next one types", async () => {
  await fx("postDelay = 9000");
  let r1, r2;
  try {
    stub.queue({ id: "s1", kind: "send", chat_id: "19:aaa@thread.v2", text: "slow one", mentions: [] });
    stub.queue({ id: "s2", kind: "send", chat_id: "19:aaa@thread.v2", text: "quick two", mentions: [] });
    r1 = await until(() => stub.results.find((x) => x.id === "s1"), 30000, "result s1");
    await fx("postDelay = 0");
    r2 = await until(() => stub.results.find((x) => x.id === "s2"), 30000, "result s2");
  } finally { await fx("postDelay = 0"); }
  assert.equal(r1.ok, false); assert.match(r1.error, /took too long|aborted|may still be posted/);
  assert.equal(r2.ok, true, JSON.stringify(r2));
  const log = await fx("log");
  const typedTwo = log.map((l) => l.split(" ")).find((l) => l.slice(1).join(" ").includes("quick"));
  assert.ok(typedTwo, "the second send typed");
  assert.ok(Number(typedTwo[0]) >= r1.at - 50, "the second send started typing only after the first one's result");
  assert.equal(await evalPage(`document.getElementById("editor").textContent`), "");
});

test("two sends queued back to back never overlap", async () => {
  stub.queue({ id: "b1", kind: "send", chat_id: "19:aaa@thread.v2", text: "back to back one", mentions: [] });
  stub.queue({ id: "b2", kind: "send", chat_id: "19:aaa@thread.v2", text: "back to back two", mentions: [] });
  const r1 = await until(() => stub.results.find((x) => x.id === "b1"), 20000, "result b1");
  const r2 = await until(() => stub.results.find((x) => x.id === "b2"), 20000, "result b2");
  assert.equal(r1.ok, true); assert.equal(r2.ok, true);
  const log = (await fx("log")).map((l) => l.split(" "));
  const two = log.find((l) => l.slice(1).join(" ").includes("back to back two"));
  assert.ok(Number(two[0]) >= r1.at - 50, "the second typed only after the first's result");
  const html = (await evalPage(`document.getElementById("editor").textContent`));
  assert.equal(html, "");
});

// ---- history (teams_read loads past messages on demand) ----
test("a history request scrolls back to `since`, reports the messages as history events, and puts the open chat back", async () => {
  await fx(`addHistoryChat(120)`);
  await until(async () => (await fx("state()")).chats.length === 4, 5000, "the history chat");
  const sinceIso = new Date(now - 24 * 3600000 - 70 * 3600000 - 1000).toISOString(); // 70 messages back
  const n0 = stub.events.length;
  stub.queue({ id: "hist-h1", kind: "history", chat_id: "19:hist@thread.v2", chat_title: "History Chat", since: sinceIso, max: 500 });
  const r = await until(() => stub.results.find((x) => x.id === "hist-h1"), 40000, "the history result");
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.reached, "since");
  assert.ok(Date.parse(r.oldest_ts) <= Date.parse(sinceIso));
  const ev = stub.events.slice(n0).filter((e) => e.chat_id === "19:hist@thread.v2");
  assert.ok(ev.length >= 70 && ev.length <= 120, "got " + ev.length);
  assert.ok(ev.every((e) => e.history === true), "history events are flagged");
  assert.ok(ev.some((e) => e.text === "hist message 120") && ev.some((e) => Date.parse(e.ts) <= Date.parse(sinceIso)));
  assert.equal(r.count, ev.length);
  assert.ok((await fx("loads")) >= 3, "it scrolled up repeatedly");
  assert.ok(stub.events.slice(0, n0).concat(stub.events.slice(n0)).filter((e) => e.history).every((e) => e.chat_id === "19:hist@thread.v2"));
  assert.equal((await fx("state()")).open, "19:aaa@thread.v2", "the previously open chat is back");
  assert.equal(await evalPage(`document.getElementById("editor").textContent`), "", "it never types");
});

test("history stops at the cap and says so; asking again for older than the chat's start says 'start'", async () => {
  stub.queue({ id: "hist-h2", kind: "history", chat_id: "19:hist@thread.v2", chat_title: "History Chat", since: "2000-01-01T00:00:00Z", max: 30 });
  const r = await until(() => stub.results.find((x) => x.id === "hist-h2"), 40000, "the capped result");
  assert.equal(r.ok, true); assert.equal(r.reached, "cap"); assert.ok(r.count >= 30);
  stub.queue({ id: "hist-h3", kind: "history", chat_id: "19:hist@thread.v2", chat_title: "History Chat", since: "2000-01-01T00:00:00Z", max: 500 });
  const r3 = await until(() => stub.results.find((x) => x.id === "hist-h3"), 40000, "the full result");
  assert.equal(r3.reached, "start"); assert.equal(r3.count, 120);
  assert.equal((await fx("state()")).open, "19:aaa@thread.v2");
});

test("a history request waits behind a send in the same queue: the send's result comes first, history events after it", async () => {
  const n0 = stub.events.length;
  stub.queue({ id: "hist-s9", kind: "send", chat_id: "19:bbb@thread.v2", chat_title: "Other Group", text: "queue order test", mentions: [] });
  stub.queue({ id: "hist-h4", kind: "history", chat_id: "19:hist@thread.v2", chat_title: "History Chat", since: new Date(now - 30 * 3600000).toISOString(), max: 500 });
  const h = await until(() => stub.results.find((x) => x.id === "hist-h4"), 40000, "the history result");
  const s = stub.results.find((x) => x.id === "hist-s9");
  assert.ok(s && s.ok, JSON.stringify(s));
  assert.ok(s.at <= h.at);
  const firstHist = stub.events.slice(n0).find((e) => e.history);
  assert.ok(!firstHist || firstHist.at >= s.at, "no history event before the send finished");
  assert.equal(stub.results.filter((x) => x.id === "hist-h4" || x.id === "hist-s9").length, 2);
});

test("history for an unknown chat fails cleanly", async () => {
  stub.queue({ id: "hist-h5", kind: "history", chat_title: "No Such Chat", since: new Date(now - 1e6).toISOString(), max: 10 });
  const r = await until(() => stub.results.find((x) => x.id === "hist-h5"), 15000, "the result");
  assert.equal(r.ok, false); assert.match(r.error, /unknown chat/);
});

// ---- the Teams window is a popup; stray tabs are moved out; an old normal-window Teams tab migrates ----
const sw = async (expr) => {
  const ts = (await cdp("Target.getTargets")).targetInfos.filter((x) => x.type === "service_worker" && x.url.endsWith("/background.js"));
  for (const t of ts) {
    const sid = (await cdp("Target.attachToTarget", { targetId: t.targetId, flatten: true })).sessionId;
    try {
      const me = await cdp("Runtime.evaluate", { expression: `chrome.runtime.getManifest().name`, returnByValue: true }, sid);
      if (me.result.value !== "agentbox Teams bridge") continue;
      const r = await cdp("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, sid);
      if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 300));
      return r.result.value;
    } finally { await cdp("Target.detachFromTarget", { sessionId: sid }).catch(() => {}); }
  }
  throw new Error("the extension's service worker was not found");
};
const wins = () => sw(`chrome.tabs.query({}).then(async (ts) => { const ws = await chrome.windows.getAll(); return ws.map((w) => ({ id: w.id, type: w.type, focused: w.focused, tabs: ts.filter((t) => t.windowId === w.id).map((t) => ({ id: t.id, url: t.url || t.pendingUrl || "", active: t.active })) })); })`);
const teamsWin = (ws) => { const w = ws.find((x) => x.tabs.some((t) => t.url.includes(`:${port}/v2/`))); if (!w && process.env.DBG) console.log(JSON.stringify(ws)); return w; };

test("the Teams window is a popup holding only Teams", async () => {
  const w = teamsWin(await wins());
  assert.equal(w.type, "popup");
  assert.equal(w.tabs.length, 1);
  assert.equal(w.tabs[0].active, true);
});

test("a stray tab opened in the Teams window is moved to a normal window; Teams stays active, nothing is focused", async () => {
  const before = await wins();
  const tw = teamsWin(before);
  const focusedBefore = before.find((w) => w.focused)?.id;
  const stray = await sw(`chrome.tabs.create({ windowId: ${tw.id}, url: "about:blank#stray", active: true }).then((t) => t.id)`);
  const after = await until(async () => { const ws = await wins(); const w = teamsWin(ws); return w.tabs.length === 1 && ws; }, 8000, "the stray tab to be moved");
  const now = teamsWin(after);
  assert.equal(now.id, tw.id, "same Teams window");
  assert.equal(now.tabs[0].active, true, "Teams is the active tab again");
  const home = after.find((w) => w.tabs.some((t) => t.id === stray));
  assert.ok(home && home.type === "normal", "the stray tab is in a normal window");
  assert.equal(after.find((w) => w.focused)?.id, focusedBefore, "the focused window did not change");
});

test("with no normal window, a stray tab gets its own unfocused normal window", async () => {
  const ws = await wins();
  const tw = teamsWin(ws);
  for (const w of ws.filter((x) => x.type === "normal")) await sw(`chrome.windows.remove(${w.id})`);
  const stray = await sw(`chrome.tabs.create({ windowId: ${tw.id}, url: "about:blank#stray2" }).then((t) => t.id)`);
  const after = await until(async () => { const l = await wins(); return l.find((w) => w.type === "normal" && w.tabs.some((t) => t.id === stray)) && l; }, 8000, "a new normal window");
  assert.equal(teamsWin(after).tabs.length, 1);
  // (headless Chromium reports a fresh window as focused whatever is asked; the live check covers focus)
  assert.equal(teamsWin(after).focused, false, "the Teams window took no focus");
});

test("an old Teams tab in a normal window is moved into a popup, with no duplicate", async () => {
  // simulate the old version: pull the Teams tab out into a normal window; the extension must bring it back as a popup
  const tw = teamsWin(await wins());
  await sw(`chrome.windows.create({ tabId: ${tw.tabs[0].id}, type: "normal", focused: false })`);
  const after = await until(async () => { const l = await wins(); const w = teamsWin(l); return w && w.type === "popup" && l; }, 15000, "the migration to a popup");
  const teamsTabs = after.flatMap((w) => w.tabs).filter((t) => t.url.includes(`:${port}/v2/`));
  assert.equal(teamsTabs.length, 1, "exactly one Teams tab");
  assert.equal(teamsTabs[0].id, tw.tabs[0].id, "the same tab moved; nothing reloaded");
});

test("watchdog: a stray tab that is active in the Teams window is moved out by the beat (no tab event needed)", async () => {
  const tw = teamsWin(await wins());
  // park the listener-driven eviction: create the stray, then check the beat's own sweep finds anything left
  await sw(`chrome.tabs.create({ windowId: ${tw.id}, url: "about:blank#beat", active: true })`);
  const after = await until(async () => { const l = await wins(); return teamsWin(l).tabs.length === 1 && l; }, 40000, "the stray to leave");
  assert.equal(teamsWin(after).tabs[0].active, true);
});

test("watchdog: the heartbeat reports visible and the Teams tab is never discardable", async () => {
  const hb = await until(() => stub.heartbeats.slice(-3).find((h) => h.signed_in === true && h.visible === true), 40000, "a visible heartbeat");
  assert.equal(hb.unhealthy, undefined);
  assert.equal(await sw(`chrome.tabs.get(state.tabId).then((t) => t.autoDiscardable)`), false);
});

test("watchdog: a hidden tab fails a send at once and the heartbeat says hidden", async () => {
  const tw = teamsWin(await wins());
  await sw(`chrome.windows.update(${tw.id}, { state: "minimized" })`);
  const hb = await until(() => stub.heartbeats.slice(-3).find((h) => h.unhealthy === "hidden" && h.visible === false), 45000, "a hidden heartbeat");
  assert.equal(hb.visible, false);
  const t0 = Date.now();
  stub.queue({ id: "h1", kind: "send", chat_id: "19:aaa@thread.v2", text: "x", mentions: [] });
  const r = await until(() => stub.results.find((x) => x.id === "h1"), 10000, "result h1");
  assert.equal(r.ok, false); assert.match(r.error, /^not sent: the Teams tab is hidden/);
  assert.ok(Date.now() - t0 < 8000, "fails fast");
  await sw(`chrome.windows.update(${tw.id}, { state: "normal" })`);
  const n = stub.heartbeats.length;
  await until(() => stub.heartbeats.slice(n).find((h) => h.visible === true && !h.unhealthy), 70000, "visible again");
});

test("a broken selector shows up in the heartbeat's self-test", async () => {
  await fx("breakSelector()");
  const hb = await until(() => stub.heartbeats.find((h) => h.selftest && !h.selftest.ok), 50000, "a failing self-test");
  const f = hb.selftest.failed.find((x) => x.name === "send button");
  assert.ok(f && f.detail.includes("sendMessageCommands-send"), JSON.stringify(hb.selftest));
});

test("after sign-out the heartbeat says signed_in:false", async () => {
  await fx("signOut()");
  const hb = await until(() => stub.heartbeats.slice(-3).find((h) => h.signed_in === false), 40000, "signed_in:false");
  assert.equal(hb.signed_in, false);
});

test("watchdog: three missed answers in a row reload the tab in place", async () => {
  // make the page deaf: drop the content script's listener by navigating the tab to a same-origin page the manifest doesn't match
  const before = await sw(`chrome.tabs.get(state.tabId).then((t) => t.id)`);
  await sw(`state.navAt = 0; 0`); // past the post-navigation grace period
  await sw(`globalThis.__realSend = chrome.tabs.sendMessage; chrome.tabs.sendMessage = (id, m) => m.type === "state" ? Promise.reject(new Error("no answer")) : globalThis.__realSend(id, m); 0`);
  const reloaded = await until(() => stub.heartbeats.slice(-4).find((h) => h.unhealthy === "reloading"), 120000, "a reload after 3 misses");
  assert.ok(reloaded);
  await sw(`chrome.tabs.sendMessage = globalThis.__realSend; 0`);
  assert.equal(await sw(`state.tabId`), before, "reloaded in place: same tab");
  await until(() => stub.heartbeats.slice(-2).every((h) => !h.unhealthy), 60000, "healthy again");
});

test("watchdog: no reload within 5 min of the last navigation however many beats are missed (a slow cold Teams load must not loop); after it, the third miss reloads", async () => {
  const r = await sw(`(async () => { state.misses = 0; state.navAt = Date.now() - 60000; const t = await chrome.tabs.get(state.tabId); const done = { id: t.id, status: "complete" }; const out = [];
    for (let i = 0; i < 8; i++) out.push(await missed(done));
    state.navAt = Date.now() - 6 * 60000; state.misses = 0;
    for (let i = 0; i < 3; i++) out.push(await missed(done)); return { out, misses: state.misses }; })()`);
  assert.deepEqual(r.out, [...Array(8).fill("not answering"), "not answering", "not answering", "reloading"]);
  assert.equal(r.misses, 0);
  await until(() => stub.heartbeats.slice(-2).every((h) => !h.unhealthy), 90000, "healthy again after the reload");
});

test("watchdog: a navigation of the Teams tab restarts the grace period", async () => {
  const r = await sw(`(async () => { state.navAt = 0; await chrome.tabs.reload(state.tabId); await sleep(1500); return Date.now() - state.navAt; })()`);
  assert.ok(r < 10000, `navAt was not refreshed by the reload (${r} ms ago)`);
  await until(() => stub.heartbeats.slice(-2).every((h) => !h.unhealthy), 90000, "healthy again after the reload");
});

test("a send result the server couldn't take is kept in chrome.storage.local and delivered once it can, never re-sent", async () => {
  stub.failResults = true;
  stub.queue({ id: "r1", kind: "send", chat_title: "No Such Chat", text: "x", mentions: [] });
  const kept = await until(async () => (await sw(`chrome.storage.local.get("results").then((s) => s.results || [])`)).find((r) => r.id === "r1"), 15000, "the result to be stored");
  assert.equal(kept.body.ok, false);
  assert.equal(stub.results.find((x) => x.id === "r1"), undefined, "the stub refused it");
  stub.failResults = false;
  await sw(`heartbeat()`);
  await until(() => stub.results.find((x) => x.id === "r1"), 10000, "the stored result to arrive on the next beat");
  await until(async () => !(await sw(`chrome.storage.local.get("results").then((s) => s.results || [])`)).length, 5000, "the store to be emptied once acknowledged");
  assert.equal(stub.results.filter((x) => x.id === "r1").length, 1);
});

test("the heartbeat carries the build id", async () => {
  const hb = await until(() => stub.heartbeats.slice(-1).find((h) => h.version), 40000, "a heartbeat");
  assert.ok("build" in hb);
  assert.equal(teamsWin(await wins()).type, "popup");
});

test("the secret never appears in anything the extension sent", () => {
  const all = JSON.stringify([stub.events, stub.heartbeats, stub.results]);
  assert.ok(!all.includes(SECRET));
});
