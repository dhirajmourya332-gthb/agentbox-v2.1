// agentbox Teams bridge: content script. DOM only: it reads what the page shows and clicks/types like a person.
// It never calls Teams' own APIs and never touches its tokens. All selectors come from selectors.js.
// The service worker (background.js) owns the network: this script only talks to it.
(() => {
  if (window.__agentboxTeamsBridge) return;
  window.__agentboxTeamsBridge = true;

  const S = TEAMS_SELECTORS;
  const q = (name, root = document) => root.querySelector(S[name].css);
  const qa = (name, root = document) => Array.from(root.querySelectorAll(S[name].css));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const norm = (t) => (t || "").replace(/\s+/g, " ").trim();
  const bg = (msg) => chrome.runtime.sendMessage(msg).catch(() => null);

  async function waitFor(fn, timeout = 4000, step = 100) {
    const end = Date.now() + timeout;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > end) return null;
      await sleep(step);
    }
  }

  // ---------- who am I, the chat list, the open chat ----------
  function selfName() {
    const m = TEAMS_SELF_NAME_RE.exec(q("signedInMarker")?.getAttribute("aria-label") || "");
    return m ? norm(m[1]) : "";
  }

  const chatIdOf = (item) => (item.querySelector(S.chatItemTitle.css)?.id || "").replace(/^title-chat-list-item_/, "");
  const chatTitleOf = (item) => norm(item.querySelector(S.chatItemTitle.css)?.textContent);
  function chatKindOf(item) {
    return /chat-group-support-text/.test(item.getAttribute("aria-labelledby") || "") ? "chat" : "dm";
  }

  function chatList() {
    return qa("chatItem").map((el) => ({
      el,
      chat_id: chatIdOf(el),
      chat_title: chatTitleOf(el),
      chat_kind: chatKindOf(el),
      unread: !!el.querySelector(S.chatItemUnread.css),
    })).filter((c) => c.chat_id);
  }

  // The open chat: the list row whose title is the conversation header's (the row Teams keeps focusable,
  // tabindex=0, wins when two chats share a title).
  function openChat() {
    const title = norm(q("openChatTitle")?.textContent);
    if (!title || !q("messageList")) return null;
    const rows = chatList().filter((c) => c.chat_title === title);
    return rows.find((c) => c.el.getAttribute("tabindex") === "0") || rows[0] || { chat_id: "", chat_title: title, chat_kind: "chat", el: null };
  }

  // ---------- reading messages ----------
  const tsOf = (mid) => new Date(Number(mid)).toISOString();

  // ---------- attachments ----------
  // Images the page has loaded (never the placeholder icon). Nothing is scrolled, clicked or opened to make one load.
  const IMAGE_NAME_RE = /\.(png|jpe?g|gif|bmp|webp|heic)$/i;
  const loaded = (img) => !!img && img.complete && img.naturalWidth > 1 && /^(blob:|https?:)/.test(img.src) && !/res\.cdn\.office\.net/.test(img.src);
  // [{name, kind}] for a message, plus (non-enumerable, so it never reaches an event) `images`: the loaded IMG element or null for each.
  function attachmentsOf(body, msgEl) {
    const out = [], imgs = [];
    const grid = msgEl.querySelector(S.attachmentGrid.css);
    if (grid) {
      const files = qa("attachmentFile", grid).filter((f) => { const up = f.parentElement?.closest(S.attachmentFile.css); return !up || up === grid || !grid.contains(up); });
      for (const f of files) {
        const name = norm(f.getAttribute("aria-label"));
        if (!name || /^the message has \d+ attachments?/i.test(name)) continue;
        const thumb = f.querySelector(S.attachmentThumb.css);
        const image = !!thumb || IMAGE_NAME_RE.test(name);
        out.push({ name, kind: image ? "image" : "file" });
        imgs.push(loaded(thumb) ? thumb : null);
      }
    }
    for (const img of body.querySelectorAll(S.inlineImage.css)) {
      if (img.closest(S.quotedReply.css) || (grid && grid.contains(img))) continue;
      out.push({ name: norm(img.getAttribute("alt")) || "pasted image", kind: "image" });
      imgs.push(loaded(img) ? img : null);
    }
    return { out, imgs };
  }

  // A loaded image as base64 PNG bytes, at most `max` bytes (scaled down when bigger); null when it can't be read or fits no size.
  const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
  function pngOf(img, max = MAX_IMAGE_BYTES) {
    try {
      for (const scale of [1, 0.7, 0.5, 0.35]) {
        const c = document.createElement("canvas");
        c.width = Math.max(1, Math.round(img.naturalWidth * scale));
        c.height = Math.max(1, Math.round(img.naturalHeight * scale));
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        const b64 = c.toDataURL("image/png").replace(/^data:image\/png;base64,/, "");
        if (b64.length * 0.75 <= max) return b64;
      }
    } catch { /* a tainted canvas or a vanished image: left for a later scan */ }
    return null;
  }

  // Messages of the open chat, in order, with the author carried over from the run's first message.
  function readMessages(chat) {
    const list = q("messageList");
    if (!list) return [];
    const out = [];
    let author = "";
    const walk = list.querySelectorAll(`${S.messageAuthor.css}, ${S.message.css}`);
    for (const el of walk) {
      if (el.matches(S.messageAuthor.css)) { author = norm(el.textContent); continue; }
      const mid = el.getAttribute("data-mid");
      const body = el.querySelector(S.messageContent.css);
      if (!mid || !body) continue;
      const mentionEls = qa("mention", body);
      const quoted = body.querySelector(S.quotedReply.css);
      const quotedText = norm(quoted?.querySelector(S.quotedPreview.css)?.textContent);
      let text;
      if (quoted) {
        const c = body.cloneNode(true);
        c.querySelectorAll(S.quotedReply.css).forEach((n) => n.remove());
        text = norm(c.textContent);
      } else text = norm(body.innerText || body.textContent);
      const att = attachmentsOf(body, el);
      const msg = {
        id: mid,
        chat_id: chat.chat_id,
        chat_title: chat.chat_title,
        chat_kind: chat.chat_kind,
        sender: author,
        text,
        mentions: [...new Set(mentionEls.map((m) => norm(m.textContent)).filter(Boolean))],
        mentions_me: !!body.querySelector(S.mentionsMe.css),
        quoted: quotedText,
        ts: tsOf(mid),
        ...(att.out.length ? { attachments: att.out } : {}),
      };
      Object.defineProperty(msg, "images", { value: att.imgs, enumerable: false });
      out.push(msg);
    }
    // reply_to_id: the earlier message in this view whose text the quote shows.
    for (const m of out) {
      if (!m.quoted) continue;
      const hit = out.find((o) => o.id !== m.id && o.ts < m.ts && o.text && (o.text.startsWith(m.quoted.slice(0, 40)) || m.quoted.startsWith(o.text.slice(0, 40))));
      if (hit) m.reply_to_id = hit.id;
    }
    return out;
  }

  // ---------- reporting new messages ----------
  // First sight of a chat: nothing before the extension's first run is "new" (the worker keeps `since`).
  const seen = new Set();
  const sentByUs = new Set(); // message ids the bridge itself posted (they'd wake agents in a loop)
  const announced = new Set(); // chat/message keys reported as new: only those get their images uploaded
  const uploaded = new Set();  // chat/message#index keys whose image the server has (or refused for good)
  const holdSince = new Map(); // chat/message key -> when an empty or image-not-yet-loaded message was first seen
  const HOLD_MS = 30000;
  let since = 0;
  const sinceReady = bg({ type: "since" }).then((r) => { since = r?.since || Date.now(); });

  // Send the images of announced messages that have loaded since the last scan (at most 5 per message); the rest wait for a later scan.
  async function uploadImages(msgs) {
    for (const m of msgs) {
      if (!m.attachments || !announced.has(m.chat_id + "/" + m.id)) continue;
      let sent = 0;
      for (let i = 0; i < m.attachments.length && sent < 5; i++) {
        const key = m.chat_id + "/" + m.id + "#" + i;
        if (uploaded.has(key)) { sent++; continue; }
        const img = m.images[i];
        if (!img) continue;
        const data = pngOf(img);
        if (!data) { uploaded.add(key); continue; }
        const r = await bg({ type: "attachment", message_id: m.id, index: i, data });
        // a 404 means the message isn't stored yet and a missing answer means agentbox is away: both retry later
        if (r?.ok || (r?.status >= 400 && r.status < 500 && r.status !== 404)) uploaded.add(key);
        if (r?.ok) sent++;
      }
    }
  }

  async function reportOpenChat() {
    await sinceReady;
    const chat = openChat();
    if (!chat) return 0;
    const fresh = [];
    const msgs = readMessages(chat);
    for (const m of msgs) {
      const key = m.chat_id + "/" + m.id;
      if (seen.has(key)) continue;
      const stale = sentByUs.has(m.id) || Number(m.id) < since;
      // An image-only message is often announced before Teams has rendered or loaded its image: hold it back (unseen, so
      // every scan looks again) until the image shows or HOLD_MS runs out, so it is delivered once, with its attachment.
      if (!stale && !m.text && (!m.attachments || m.images.some((img, i) => !img && m.attachments[i].kind === "image"))) {
        if (!holdSince.has(key)) holdSince.set(key, Date.now());
        if (Date.now() - holdSince.get(key) < HOLD_MS) continue;
        if (!m.attachments) m.attachments = [{ name: "Media", kind: "image" }]; // never delivered empty
      }
      holdSince.delete(key);
      seen.add(key);
      if (stale) continue;
      const { mentions_me, quoted, ...ev } = m;
      void mentions_me; void quoted;
      fresh.push(ev);
      announced.add(key);
    }
    if (fresh.length) await bg({ type: "events", events: fresh });
    await uploadImages(msgs);
    return fresh.length;
  }

  // ---------- one thing at a time: scanning other chats and sending share the page ----------
  let busy = Promise.resolve();
  const exclusive = (fn) => {
    const run = busy.then(fn, fn);
    busy = run.catch(() => {});
    return run;
  };

  // Open a chat from the list; resolves with it once it's showing (and, when reading, once its messages are).
  async function openRow(row, { reading = false } = {}) {
    const target = row.chat_id;
    row.el.click();
    const c = await waitFor(() => {
      const o = openChat();
      return o && (o.chat_id === target || (!o.chat_id && o.chat_title === row.chat_title)) ? o : null;
    }, 5000, 150);
    if (c && reading) await waitFor(() => readMessages(openChat() || c).length, 2000, 150);
    return c;
  }

  // A hidden or unfocused Teams window doesn't mark chats read, so a chat stays "unread" after the visit:
  // revisit it only when its list row (preview, time) changed, and let a waiting send go first.
  const visited = new Map();
  let sendsWaiting = 0;
  async function scanUnread() {
    const rows = chatList().filter((c) => c.unread);
    if (!rows.length) return;
    const home = openChat();
    for (const row of rows) {
      if (sendsWaiting) return;
      if (home && row.chat_id === home.chat_id) continue;
      const sig = norm(row.el.textContent);
      if (visited.get(row.chat_id) === sig) continue;
      visited.set(row.chat_id, sig);
      if (await openRow(row, { reading: true })) await reportOpenChat();
    }
    if (home?.chat_id) {
      const back = chatList().find((c) => c.chat_id === home.chat_id);
      if (back && openChat()?.chat_id !== home.chat_id) await openRow(back);
    }
  }

  let timer = null;
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      exclusive(async () => { await reportOpenChat(); await scanUnread(); }).catch(() => {});
    }, 300);
  }
  new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true, characterData: true });
  setInterval(schedule, 5000); // a safety net for changes the observer can't see (e.g. the page was backgrounded)
  schedule();

  // ---------- state for the heartbeat and the self-test ----------
  function state() {
    const signedIn = !!q("signedInMarker") && !!q("chatTree");
    return {
      signed_in: signedIn,
      ...(selfName() ? { account: selfName() } : {}),
      url: location.origin + location.pathname,
      chats: signedIn ? chatList().map((c) => ({ chat_id: c.chat_id, chat_title: c.chat_title, chat_kind: c.chat_kind, unread: c.unread })) : [],
    };
  }

  const lastDemandFail = {}; // selector name -> detail, set when a send needed it and it wasn't there
  function selfTest() {
    const failed = [];
    const add = (key, detail) => failed.push({ name: S[key]?.label || key, detail });
    const chatOpen = !!q("messageList");
    for (const [key, def] of Object.entries(S)) {
      if (def.scope === "demand") continue;
      if (def.scope === "chat" && !chatOpen) continue;
      if (!document.querySelector(def.css)) add(key, `nothing matches ${def.css}`);
    }
    if (chatOpen) {
      // The parts of a message the reader needs, on the messages actually showing.
      const msgs = qa("message");
      if (msgs.length && !msgs.some((m) => m.getAttribute("data-mid") && m.querySelector(S.messageContent.css))) add("message", "no message has a data-mid and a text body");
    }
    if (q("signedInMarker") && !selfName()) add("signedInMarker", "the avatar has no readable name label");
    for (const [key, detail] of Object.entries(lastDemandFail)) add(key, detail);
    const seenNames = new Set();
    return { ok: failed.length === 0, at: new Date().toISOString(), failed: failed.filter((f) => !seenNames.has(f.name) && seenNames.add(f.name)) };
  }

  // ---------- sending ----------
  const visible = (el) => !!el && el.getClientRects().length > 0;

  function composeText() { return norm(q("composeEditor")?.textContent); }

  // Real keystrokes, from the service worker (see trustedInput there): the page ignores events a script makes.
  // A send the service worker gave up on (its hard stop) is aborted: it types nothing more, clears its draft and ends.
  const abortedSends = new Set();
  let sendingId = null;
  async function input(op, arg) {
    if (sendingId != null && abortedSends.has(sendingId) && op !== "clear") throw new Error("not sent: aborted (the send took too long)");
    let r = await bg({ type: "input", op, arg });
    if (!r?.ok) { await sleep(400); r = await bg({ type: "input", op, arg }); } // the first call after a page load can lose the race with the debugger attach
    if (!r?.ok) throw new Error("typing failed: " + (r?.error || "no answer from the service worker"));
  }

  async function typeText(editor, text) {
    for (const [i, line] of String(text).split("\n").entries()) {
      if (i) await input("newline");
      if (line) await input("text", line);
    }
  }

  // "@Name" in the text marks where each mention goes; a mention not in the text is put first.
  function planSegments(text, mentions) {
    const parts = [];
    let rest = String(text);
    const missing = [];
    for (const name of mentions) {
      const at = "@" + name;
      const i = rest.indexOf(at);
      if (i < 0) { missing.push(name); continue; }
      if (i) parts.push({ text: rest.slice(0, i) });
      parts.push({ mention: name });
      rest = rest.slice(i + at.length);
    }
    const lead = missing.map((n) => ({ mention: n }));
    // Mentions found in order come first in `parts`; the ones the text didn't carry lead the message.
    if (rest) parts.push({ text: rest });
    return [...lead.flatMap((m) => [m, { text: " " }]), ...parts];
  }

  async function pickMention(editor, name) {
    await input("text", "@" + name);
    const options = await waitFor(() => {
      const o = qa("mentionOption").filter(visible);
      return o.length ? o : null;
    }, 4000, 150);
    if (!options) { lastDemandFail.mentionOption = `no picker option appeared for "${name}"`; throw new Error(`mention: no one matches "${name}"; they may not be a member of this chat`); }
    delete lastDemandFail.mentionOption;
    // Exact person: the option's name is the wanted one (a job title or e-mail may follow it).
    const want = name.toLowerCase();
    const label = (o) => norm(o.getAttribute("aria-label") || o.textContent).toLowerCase();
    const exact = options.filter((o) => label(o) === want || label(o).startsWith(want + " ") || label(o).startsWith(want + ","));
    if (exact.length === 0) throw new Error(`mention: no one named exactly "${name}" in the picker; they may not be a member of this chat`);
    if (exact.length > 1) throw new Error(`mention: "${name}" matches ${exact.length} people`);
    exact[0].click();
    const ok = await waitFor(() => editor.querySelector(S.mention.css), 3000, 100);
    if (!ok) throw new Error(`mention: picking "${name}" didn't insert a mention`);
  }

  async function resolveChat(item) {
    const rows = chatList();
    if (item.chat_id) {
      const row = rows.find((r) => r.chat_id === item.chat_id);
      if (row) return row;
      if (!item.chat_title) throw new Error(`unknown chat id ${item.chat_id}`);
    }
    const want = norm(item.chat_title).toLowerCase();
    const hits = rows.filter((r) => r.chat_title.toLowerCase() === want);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) throw new Error(`chat title "${item.chat_title}" is ambiguous (${hits.length} chats)`);
    throw new Error(`unknown chat "${item.chat_title || item.chat_id}"`);
  }

  async function sendItem(item) {
    sendingId = item.id;
    try { return await sendItemNow(item); } finally { sendingId = null; abortedSends.delete(item.id); }
  }

  const POST_WAIT_MS = 100_000, BUDGET_MS = 120_000, BUDGET_MARGIN_MS = 8000;
  async function sendItemNow(item) {
    if (item?.kind !== "send" || typeof item.text !== "string" || !item.text) throw new Error("not sent: not a message to send (kind " + JSON.stringify(item?.kind) + ")");
    if (abortedSends.has(item.id)) throw new Error("not sent: aborted before it started");
    if (document.visibilityState !== "visible") throw new Error("not sent: the Teams tab is hidden");
    if (!q("signedInMarker")) throw new Error("not signed in to Teams");
    const sendStart = Date.now();
    const row = await resolveChat(item);
    const cur = openChat();
    if (!cur || cur.chat_id !== row.chat_id) {
      if (!(await openRow(row))) {
        const now = openChat();
        throw new Error(`couldn't open chat "${row.chat_title}" (showing "${now?.chat_title || "nothing"}", ${now ? readMessages(now).length : 0} messages)`);
      }
    }
    const editor = await waitFor(() => q("composeEditor"), 4000);
    if (!editor) throw new Error("compose box not found");
    // Only one send runs at a time, so text already in the box is a leftover: clear it (and report it, in case the owner typed it).
    let clearedDraft = "";
    if (composeText()) {
      clearedDraft = composeText().slice(0, 2000);
      editor.focus();
      for (let i = 0; i < 3 && composeText(); i++) { await input("clear"); await sleep(200); }
      if (composeText()) throw Object.assign(new Error("the compose box has a draft that couldn't be cleared"), { cleared_draft: clearedDraft });
    }
    const before = new Set(qa("message").map((m) => m.getAttribute("data-mid")));
    const startedAt = Date.now();
    editor.focus();
    // The box was empty when we started, so whatever is in it after a failure is ours: it must not stay as a draft
    // (it would block every later send to this chat).
    const clearDraft = async () => {
      for (let i = 0; i < 2 && composeText(); i++) { editor.focus(); await input("clear").catch(() => {}); await sleep(200); }
    };
    let posted;
    try {
      for (const part of planSegments(item.text, item.mentions || [])) {
        if (part.mention) await pickMention(editor, part.mention);
        else await typeText(editor, part.text);
      }
      if (!composeText()) throw new Error("typing into the compose box failed (the Teams window may need focus)");
      await input("enter");
      // Wait for the bubble for whatever is left of the send's budget (the service worker's hard stop), minus a margin to answer in:
      // slow typing on a busy computer shortens the wait instead of pushing the send past the stop.
      const left = (Number(item.budget_ms) || BUDGET_MS) - (Date.now() - sendStart) - BUDGET_MARGIN_MS;
      const postWaitMs = Math.min(Number(item.post_wait_ms) || POST_WAIT_MS, Math.max(5000, left));
      const squash = (t) => String(t || "").replace(/[@\s]/g, ""); // a mention adds spaces the typed text hasn't
      const head = squash(item.text).slice(0, 30);
      posted = await waitFor(() => abortedSends.has(item.id) || qa("message").find((m) => {
        const mid = m.getAttribute("data-mid");
        // data-mid is the post time in ms: an older message with the same words (a repeat) isn't ours.
        return mid && !before.has(mid) && Number(mid) >= startedAt - 10000 && squash(m.querySelector(S.messageContent.css)?.textContent).includes(head);
      }), postWaitMs, 150);
      if (posted === true) throw new Error("not sent: aborted (the send took too long); it may still show up in the chat");
      // Teams empties the compose box when it accepts a message. If it did but the bubble is still not there, count it as posted.
      if (!posted && !composeText()) return { message_id: null, unconfirmed: true, ...(clearedDraft ? { cleared_draft: clearedDraft } : {}) };
      if (!posted) throw new Error(`Enter was pressed but the message didn't appear within ${postWaitMs / 1000} s; it may still be posted. Check with teams_read before sending again.`);
    } catch (e) {
      await clearDraft();
      throw Object.assign(e, clearedDraft ? { cleared_draft: clearedDraft } : {});
    }
    const id = posted.getAttribute("data-mid");
    sentByUs.add(id);
    return { message_id: id, ...(clearedDraft ? { cleared_draft: clearedDraft } : {}) };
  }

  // ---------- reading history (teams_read on demand) ----------
  // Opens the chat, scrolls the message list up until it is past `item.since` (or the start, 500 messages, 60 s) and reports what it
  // read as history events (stored, never waking anyone). Never types. Leaves the previously open chat open.
  const HISTORY_MS = 60_000;
  function scrollerOf(list) {
    for (let el = list; el && el !== document.documentElement; el = el.parentElement) {
      const o = getComputedStyle(el).overflowY;
      if ((o === "auto" || o === "scroll") && el.scrollHeight > el.clientHeight) return el;
    }
    return list;
  }

  async function historyItem(item) {
    if (document.visibilityState !== "visible") throw new Error("history not loaded: the Teams tab is hidden");
    if (!q("signedInMarker")) throw new Error("not signed in to Teams");
    const row = await resolveChat(item);
    const home = openChat();
    if (!home || home.chat_id !== row.chat_id) {
      if (!(await openRow(row, { reading: true }))) throw new Error(`couldn't open chat "${row.chat_title}"`);
    }
    try {
      const chat = openChat();
      const sinceMs = Date.parse(item.since) || 0;
      const max = Math.min(Number(item.max) || 500, 500);
      const end = Date.now() + HISTORY_MS;
      const got = new Map();
      const collect = () => { for (const m of readMessages(chat)) got.set(m.id, m); };
      const oldest = () => { let o = Infinity; for (const m of got.values()) o = Math.min(o, Number(m.id)); return o; };
      collect();
      let reached = null, still = 0;
      for (;;) {
        if (got.size && oldest() <= sinceMs) { reached = "since"; break; }
        if (got.size >= max) { reached = "cap"; break; }
        if (Date.now() > end) { reached = "time"; break; }
        if (still >= 3) { reached = "start"; break; }
        const list = q("messageList");
        if (!list) throw new Error("the message list went away");
        const before = got.size, top = oldest();
        const sc = scrollerOf(list);
        sc.scrollTop = 0;
        list.firstElementChild?.scrollIntoView?.({ block: "start" });
        // older messages load a moment after the scroll: wait for the list to grow (or for 3 quiet rounds = the start of the chat)
        await waitFor(() => { collect(); return got.size > before || oldest() < top; }, 2500, 150);
        collect();
        still = got.size > before || oldest() < top ? 0 : still + 1;
      }
      const all = [...got.values()].sort((a, b) => Number(a.id) - Number(b.id));
      const events = all.map((m) => {
        const { mentions_me, quoted, ...ev } = m;
        void mentions_me; void quoted;
        seen.add(ev.chat_id + "/" + ev.id);
        return { ...ev, history: true };
      });
      for (let i = 0; i < events.length; i += 100) await bg({ type: "events", events: events.slice(i, i + 100) });
      return { oldest_ts: got.size ? tsOf(oldest()) : undefined, reached, count: got.size };
    } finally {
      // put the view back where it was
      if (home?.chat_id && openChat()?.chat_id !== home.chat_id) {
        const back = chatList().find((c) => c.chat_id === home.chat_id);
        if (back) await openRow(back).catch(() => {});
      }
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (msg?.type === "state") { reply({ ...state(), visible: document.visibilityState === "visible", selftest: selfTest() }); return false; }
    if (msg?.type === "selftest") { reply(selfTest()); return false; }
    if (msg?.type === "abort") { abortedSends.add(msg.id); return false; }
    if (msg?.type === "send") {
      sendsWaiting++;
      exclusive(() => sendItem(msg.item))
        .finally(() => { sendsWaiting--; })
        .then((r) => reply({ ok: true, ...r }), (e) => reply({ ok: false, error: String(e?.message || e).slice(0, 300), ...(e?.cleared_draft ? { cleared_draft: e.cleared_draft } : {}) }));
      return true; // async reply
    }
    if (msg?.type === "history") {
      exclusive(() => historyItem(msg.item))
        .then((r) => reply({ ok: true, ...r }), (e) => reply({ ok: false, error: String(e?.message || e).slice(0, 300) }));
      return true; // async reply
    }
    return false;
  });
})();
