// Every Teams DOM selector the bridge relies on lives here, and nowhere else.
// Teams changes its markup now and then: when the hourly self-test (content.js › selfTest) reports a
// name from this file in the heartbeat's selftest.failed, fix it here only.
// Found on the Teams v2 web app (teams.cloud.microsoft/v2/); `verified` says how it was checked.
//   scope: "always"  must match on any signed-in Teams page
//          "chat"    must match while a conversation is open
//          "demand"  only exists mid-action (the @-picker); never self-tested, a failure when used is reported instead
// `css` may list alternatives (comma); the first match wins in content.js.
var TEAMS_SELECTORS = {
  signedInMarker: { label: "account avatar", css: '[data-tid="me-control-avatar"]', scope: "always", verified: "live DOM" },
  chatTree:       { label: "chat list", css: '[data-tid="simple-collab-dnd-rail"], [role="tree"]', scope: "always", verified: "live DOM" },
  // A chat row. The chat id is the suffix of the id of its title span: title-chat-list-item_<chat id>.
  chatItem:       { label: "chat rows", css: '[role="treeitem"][data-item-type="chat"], [role="treeitem"][data-item-type="muted-chat"]', scope: "always", verified: "live DOM" },
  chatItemTitle:  { label: "chat titles", css: '[id^="title-chat-list-item_"]', scope: "always", verified: "live DOM" },
  chatItemUnread: { label: "unread marker", css: '[data-tid="unread"]', scope: "demand", verified: "live DOM" },
  searchInput:    { label: "search box", css: '[data-tid="AUTOSUGGEST_INPUT"]', scope: "always", verified: "live DOM" },
  openChatTitle:  { label: "chat header", css: '[data-tid="chat-title"]', scope: "chat", verified: "live DOM" },
  messageList:    { label: "message list", css: '[data-tid="chat-pane-message-list"]', scope: "chat", verified: "live DOM" },
  // One message body: data-mid is the message id (epoch ms); its text is in [id^="content-"].
  message:        { label: "messages", css: '[data-tid="chat-pane-message"]', scope: "chat", verified: "live DOM" },
  messageContent: { label: "message text", css: '[id^="content-"]', scope: "chat", verified: "live DOM" },
  // Shown only on the first message of a run by the same person.
  messageAuthor:  { label: "message author", css: '[data-tid="message-author-name"]', scope: "chat", verified: "live DOM" },
  messageTime:    { label: "message time", css: 'time[datetime]', scope: "demand", verified: "live DOM" },
  mention:        { label: "mentions", css: '[itemtype="http://schema.skype.com/Mention"]', scope: "demand", verified: "live DOM" },
  mentionsMe:     { label: "own mentions", css: '[data-at-mention="me"]', scope: "demand", verified: "live DOM" },
  quotedReply:    { label: "quoted reply", css: '[data-tid="quoted-reply-card"]', scope: "demand", verified: "live DOM" },
  quotedPreview:  { label: "quoted reply text", css: '[data-tid="quoted-reply-preview-content"]', scope: "demand", verified: "live DOM" },
  // Attached files: a grid inside the message; each file is a DIV whose aria-label is its name. An image file shows a thumbnail
  // button holding an IMG (blob: once loaded; until then a placeholder icon from res.cdn.office.net, which is never captured).
  attachmentGrid: { label: "attachment grid", css: '[data-tid="file-attachment-grid"]', scope: "demand", verified: "live DOM" },
  attachmentFile: { label: "attached file", css: 'div[aria-label]', scope: "demand", verified: "live DOM" },
  attachmentThumb: { label: "attachment thumbnail", css: 'button[aria-label="Thumbnail Preview"] img', scope: "demand", verified: "live DOM" },
  // An image pasted into the message body (emoji are IMGs too and are left out).
  inlineImage:    { label: "inline image", css: 'img:not([itemtype*="Emoji"]):not([data-tid*="emoji" i])', scope: "demand", verified: "not seen live: from the Teams markup of pasted images" },
  // An emoji in a message: an element (usually an IMG) whose alt / aria-label / title is the emoji or its name. It carries no text node.
  emoji:          { label: "emoji", css: '[itemtype*="Emoji"], img[data-tid*="emoji" i]', scope: "demand", verified: "not seen live: from the Teams markup of emoji" },
  composeEditor:  { label: "compose box", css: '[data-tid="ckeditor"]', scope: "chat", verified: "live DOM" },
  // Seen live (2026-12-16): the send button is in the DOM from the moment the chat opens, empty box or not, so its presence proves
  // nothing about a message; the send path doesn't use it (Enter + "the message appeared" is the proof). Kept for the self-test only.
  // The box also carries a link-preview area (url-preview*) and a formatting toolbar (seen live next to the button; not shown to affect Enter).
  sendButton:     { label: "send button", css: '[data-tid="sendMessageCommands-send"]', scope: "chat", verified: "live DOM" },
  // The @-picker that opens when "@Name" is typed in the compose box (not yet seen live: first live
  // test in the owner's test chat confirms it).
  mentionPicker:  { label: "people picker", css: '[data-tid="mentions-suggestions"], [role="listbox"]', scope: "demand", verified: "live DOM" },
  mentionOption:  { label: "people picker", css: '[role="listbox"] [role="option"], [data-tid="mentions-suggestions"] [role="option"]', scope: "demand", verified: "live DOM" }
};
// `label` is the readable name the heartbeat's self-test reports.
// The owner's display name (the heartbeat's `account`): the avatar's label, "Profile picture of <name>."
var TEAMS_SELF_NAME_RE = /^Profile picture of (.+?)\.?$/;
// Titles Teams uses for sign-in pages (the content script isn't loaded there; the worker checks the URL).
var TEAMS_LOGIN_HOSTS = ["login.microsoftonline.com", "login.live.com", "login.microsoft.com"];
