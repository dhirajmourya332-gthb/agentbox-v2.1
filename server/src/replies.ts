// "Reply to a message": an owner (or guest) message can point at an earlier message. The link is stored in
// messages.reply_to; the agent's prompt gets the quoted original, the stored content stays the sender's own text.
import { all, get } from "./db.ts";
import { getAgent, rootOf, instanceTree, type Agent } from "./agents.ts";

const QUOTE_MAX = 2000;

/** Who wrote a message, as the UI names them. */
export function authorName(author: string): string {
  if (author === "user") return "the owner";
  if (author === "system") return "agentbox";
  if (author.startsWith("guest:")) return `${author.slice(6)} (guest)`;
  return getAgent(author)?.name ?? "someone";
}

/** Threads a reply may point into: the thread itself, plus every thread of its task room. */
function replyScope(threadId: string): string[] {
  const t = get<{ agent_id: string | null }>(`SELECT agent_id FROM threads WHERE id = ?`, threadId);
  const a = t?.agent_id ? getAgent(t.agent_id) : undefined;
  if (!a?.base_agent_id) return [threadId];
  const ids = instanceTree(rootOf(a).id).map((x) => x.id);
  const rows = all<{ id: string }>(
    `SELECT id FROM threads WHERE agent_id IN (${ids.map(() => "?").join(",")}) AND kind IN ('dm', 'handoff', 'routine')`, ...ids);
  return [...new Set([threadId, ...rows.map((r) => r.id)])];
}

/** The id to store, or throws (message starts "reply_to") when it isn't a message of this thread / room. */
export function checkReplyTo(replyTo: unknown, threadId: string, scope?: Iterable<string>): string | null {
  if (replyTo === undefined || replyTo === null || replyTo === "") return null;
  if (typeof replyTo !== "string") throw new Error("reply_to must be a message id");
  const m = get<{ thread_id: string }>(`SELECT thread_id FROM messages WHERE id = ?`, replyTo);
  if (!m) throw new Error("reply_to: no such message");
  if (!(scope ? new Set(scope) : new Set(replyScope(threadId))).has(m.thread_id)) throw new Error("reply_to: that message is in another conversation");
  return replyTo;
}

function nice(iso: string) {
  return iso.replace("T", " ").replace(/\.\d+Z?$|Z$/, "") + " UTC";
}

/** The quote block put in front of a reply in the agent's input ("" when it isn't a reply). */
export function quoteFor(replyTo: string | null | undefined): string {
  if (!replyTo) return "";
  const m = get<{ author: string; content: string; created_at: string }>(`SELECT author, content, created_at FROM messages WHERE id = ?`, replyTo);
  if (!m) return "";
  const body = m.content.length > QUOTE_MAX ? m.content.slice(0, QUOTE_MAX) + "… (cut)" : m.content;
  return `[Replying to ${authorName(m.author)}'s message of ${nice(m.created_at)}:]\n${body.split("\n").map((l) => `> ${l}`).join("\n")}\n\n`;
}

/** One line of a message for a chip: first non-empty line, markdown stripped, ~120 chars ("Image" for an attachment only). */
export function excerptOf(content: string): string {
  const line = content.split("\n").map((l) => l.replace(/^\[Attached by[^\]]*\].*$/i, "").trim()).find(Boolean) ?? "";
  const plain = line.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/^#{1,6}\s+/, "").replace(/^>\s*/, "").replace(/[*_`]/g, "").replace(/\s+/g, " ").trim();
  if (!plain) return /attach|\.(png|jpe?g|gif|webp)/i.test(content) ? "Image" : "Message";
  return plain.length > 120 ? plain.slice(0, 119) + "…" : plain;
}

/** {author, excerpt} for the message a reply points at; null when it's gone. */
export function previewOf(replyTo: string | null | undefined): { author: string; excerpt: string } | null {
  if (!replyTo) return null;
  const m = get<{ author: string; content: string }>(`SELECT author, content FROM messages WHERE id = ?`, replyTo);
  if (!m) return null;
  return { author: m.author === "user" ? "You" : authorName(m.author), excerpt: excerptOf(m.content) };
}

/** A message payload with its reply_preview filled in (unchanged when it isn't a reply). */
export function withPreview<T extends { reply_to?: string | null }>(m: T): T & { reply_preview?: { author: string; excerpt: string } | null } {
  return m.reply_to ? { ...m, reply_preview: previewOf(m.reply_to) } : m;
}

/** The group member (a role id) whose message `replyTo` points at; null for the owner, a guest, the system or a non-member. */
export function replyMemberOf(replyTo: string | null | undefined, members: string[]): string | null {
  if (!replyTo) return null;
  const m = get<{ author: string }>(`SELECT author FROM messages WHERE id = ?`, replyTo);
  if (!m || m.author === "user" || m.author === "system" || m.author.startsWith("guest:")) return null;
  const a = getAgent(m.author);
  const role = a?.base_agent_id ?? a?.id;
  return role && members.includes(role) ? role : null;
}

/**
 * Where the owner's reply in a task room goes: the instance of the room (other than the root) whose message
 * it quotes. `retired` is set when that instance is finished (the root takes it, with a note).
 */
export function replyInstanceOf(replyTo: string | null | undefined, rootId: string): { agent: Agent; retired: boolean } | null {
  if (!replyTo) return null;
  const m = get<{ author: string }>(`SELECT author FROM messages WHERE id = ?`, replyTo);
  if (!m || m.author === rootId) return null;
  const a = getAgent(m.author);
  if (!a?.base_agent_id || !instanceTree(rootId).some((x) => x.id === a.id)) return null;
  return { agent: a, retired: !!a.retired_at };
}
