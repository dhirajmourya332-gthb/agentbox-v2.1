// A fake Teams page for the extension test: the same DOM landmarks the real Teams v2 page has (selectors.js),
// with a compose box, a send button, an @-picker and a few chats. The test drives it through window.__fx.
export const PEOPLE = ["Allwin N", "Priya Shah", "Sam Lee", "Sam Lee"]; // two Sam Lee: ambiguous on purpose
export const ME = "Dhiraj  Kumar Mourya";

export function page({ now }) {
  return `<!doctype html><html><head><meta charset="utf-8"></head><body>
<div data-tid="title-bar"><input data-tid="AUTOSUGGEST_INPUT"><span data-tid="me-control-avatar" aria-label="Profile picture of ${ME}."></span></div>
<div data-tid="simple-collab-dnd-rail" role="tree" id="rail"></div>
<div id="main">
  <div data-tid="chat-title" id="title"></div>
  <div data-tid="chat-pane-message-list" id="list" style="overflow-y:auto;height:240px"></div>
  <div data-tid="chat-pane-compose-message-footer">
    <div data-tid="ckeditor" id="editor" contenteditable="true" aria-label="Type a message" tabindex="0" style="min-height:30px;border:1px solid #888"></div>
    <button data-tid="sendMessageCommands-send" id="send">Send</button>
  </div>
</div>
<div id="picker" role="listbox" style="display:none"></div>
<script>
const NOW = ${now};
const PEOPLE = ${JSON.stringify(PEOPLE)};
const chats = [
  { id: "19:aaa@thread.v2", title: "Test Chat", group: true, unread: false, msgs: [] },
  { id: "19:bbb@thread.v2", title: "Other Group", group: true, unread: false, msgs: [] },
  { id: "19:ccc_ddd@unq.gbl.spaces", title: "Allwin N", group: false, unread: false, msgs: [] },
];
// old messages that existed before the extension's first run: must NOT be reported
chats[0].msgs.push({ mid: String(NOW - 3600000), author: "Allwin N", html: "an old message" });
let open = null, seq = 0, listVersion = 0;
const $ = (s) => document.querySelector(s);
function renderRail() {
  const rail = $("#rail"); rail.innerHTML = "";
  for (const c of chats) {
    const it = document.createElement("div");
    it.setAttribute("role", "treeitem"); it.setAttribute("data-item-type", "chat"); it.setAttribute("data-testid", "list-item");
    it.setAttribute("aria-labelledby", (c.group ? "chat-group-support-text" : "one-on-one-chat-support-text") + " title-chat-list-item_" + c.id);
    it.setAttribute("tabindex", open === c.id ? "0" : "-1");
    it.innerHTML = '<span role="text" id="title-chat-list-item_' + c.id + '">' + c.title + '</span>' + (c.unread ? '<div data-tid="unread">Unread</div>' : "");
    it.onclick = () => openChat(c.id);
    rail.appendChild(it);
  }
}
function renderList() {
  const c = chats.find((x) => x.id === open); const list = $("#list"); list.innerHTML = "";
  if (!c) return;
  let last = "";
  for (const m of c.msgs) {
    const w = document.createElement("div"); w.setAttribute("data-tid", "chat-pane-item");
    if (m.author !== last) { w.innerHTML += '<div role="heading"><span data-tid="message-author-name">' + m.author + '</span></div>'; last = m.author; }
    w.innerHTML += '<time datetime="' + new Date(Number(m.mid)).toISOString() + '"></time><div data-tid="chat-pane-message" data-mid="' + m.mid + '" role="group"><div id="content-' + m.mid + '"><div>' + m.html + '</div></div>' + (m.extra || "") + '</div>';
    list.appendChild(w);
  }
  list.scrollTop = list.scrollHeight;
}
// Older messages load a moment after the list is scrolled to its top, like Teams does (only chats with a .hidden backlog).
$("#list").addEventListener("scroll", () => {
  const c = chats.find((x) => x.id === open); const list = $("#list");
  if (!c || !c.hidden || !c.hidden.length || list.scrollTop > 5 || c.loading) return;
  c.loading = true;
  setTimeout(() => {
    const before = list.scrollHeight;
    c.msgs.unshift(...c.hidden.splice(-20));
    const keep = list.scrollTop; renderList(); list.scrollTop = list.scrollHeight - before + keep; c.loading = false;
    window.__fx.loads = (window.__fx.loads || 0) + 1;
  }, 250);
});
function openChat(id) { open = id; const c = chats.find((x) => x.id === id); c.unread = false; $("#title").textContent = c.title; renderRail(); renderList(); }
function mentionHtml(n, me) { return '<span itemtype="http://schema.skype.com/Mention" data-mention-type="person"' + (me ? ' data-at-mention="me"' : "") + ">" + n + "</span>"; }
window.__fx = {
  incoming(chatId, author, html, opts = {}) {
    const c = chats.find((x) => x.id === chatId);
    c.msgs.push({ mid: String(Date.now()) + (seq++ % 10), author, html, extra: opts.extra }); // distinct ids even in the same ms
    if (open === chatId) renderList(); else { c.unread = true; renderRail(); }
  },
  // A blob: URL of a small PNG, like the thumbnails Teams shows for attached images.
  blobUrl: () => new Promise((res) => { const c = document.createElement("canvas"); c.width = 40; c.height = 30; const g = c.getContext("2d"); g.fillStyle = "#c33"; g.fillRect(0, 0, 40, 30); c.toBlob((b) => res(URL.createObjectURL(b))); }),
  // The attachment grid of a message: files are [name, img src or ""] ("" = no thumbnail, a plain file).
  grid: (files) => '<div data-tid="file-attachment-grid" aria-label="The message has ' + files.length + ' attachments.">' + files.map(([n, src]) => '<div aria-label="' + n + '">' + (src ? '<button aria-label="Thumbnail Preview"><img src="' + src + '"></button>' : "") + '</div>').join("") + "</div>",
  // The last message's extra markup is replaced (a thumbnail that finished loading).
  setExtra(chatId, extra) { const c = chats.find((x) => x.id === chatId); c.msgs[c.msgs.length - 1].extra = extra; if (open === chatId) renderList(); },
  mention: (n, me) => mentionHtml(n, me),
  // A chat with \`total\` messages, one per hour, the newest 20 loaded and the rest loading 20 at a time as the list is scrolled up.
  addHistoryChat(total) {
    const all = [];
    for (let i = total; i >= 1; i--) all.push({ mid: String(NOW - i * 3600000 - 86400000), author: i % 2 ? "Priya Shah" : "Allwin N", html: "hist message " + (total - i + 1) });
    chats.push({ id: "19:hist@thread.v2", title: "History Chat", group: true, unread: false, msgs: all.slice(-20), hidden: all.slice(0, -20) });
    renderRail();
  },
  rerender() { renderRail(); renderList(); },           // the same messages, new DOM nodes
  signOut() { document.querySelector('[data-tid="me-control-avatar"]').remove(); },
  breakSelector() { document.getElementById("send").removeAttribute("data-tid"); },
  state: () => ({ open, chats: chats.map((c) => ({ id: c.id, n: c.msgs.length, unread: c.unread })) }),
  lastMessage: (id) => { const m = chats.find((c) => c.id === id).msgs.slice(-1)[0]; return m && { mid: m.mid, html: m.html, author: m.author }; },
  clicks: 0,
};
// compose + @-picker
const ed = $("#editor"), picker = $("#picker");
window.__fx.log = [];
ed.addEventListener("input", () => {
  window.__fx.log.push(Date.now() + " " + ed.innerHTML.slice(0, 200) + " | open=" + open);
  const m = /@([^@\\n]*)$/.exec(ed.lastChild && ed.lastChild.nodeType === 3 ? ed.lastChild.textContent : "");
  picker.innerHTML = "";
  if (!m) { picker.style.display = "none"; return; }
  const q = m[1].replace(/\u00a0/g, " ").trim().toLowerCase();
  for (const p of PEOPLE.filter((p) => p.toLowerCase().startsWith(q))) {
    const o = document.createElement("div"); o.setAttribute("role", "option"); o.textContent = p;
    o.onclick = () => { const t = ed.lastChild; t.textContent = t.textContent.replace(/@[^@\\n]*$/, ""); const s = document.createElement("span"); s.setAttribute("itemtype", "http://schema.skype.com/Mention"); s.textContent = p; const tn = document.createTextNode("\u00a0"); ed.appendChild(s); ed.appendChild(tn); picker.style.display = "none"; ed.focus(); getSelection().collapse(tn, 1); };
    picker.appendChild(o);
  }
  picker.style.display = picker.children.length ? "block" : "none";
});
ed.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && picker.style.display !== "block") { e.preventDefault(); $("#send").onclick(); } });
$("#send").onclick = () => {
  if (window.__fx.noPost) return; // a send that never posts: Enter does nothing
  if (window.__fx.clearNoPost) { ed.innerHTML = ""; return; } // Teams took it (the box empties) but the bubble never shows
  const c = chats.find((x) => x.id === open); if (!c || !ed.textContent.trim()) return;
  const html = ed.innerHTML.replace(/<span itemtype="http:\\/\\/schema.skype.com\\/Mention"[^>]*>/g, (s) => s);
  setTimeout(() => { c.msgs.push({ mid: String(Date.now()), author: ${JSON.stringify(ME)}, html }); ed.innerHTML = ""; renderList(); }, window.__fx.postDelay || 300);
};
openChat("19:aaa@thread.v2");
</script></body></html>`;
}
