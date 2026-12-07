// Same as web/src/roomLive.ts (the two apps share no code); keep them in step.
import type { Message, RoomView, Step, Task } from "./types";

/** Messages are ordered by (created_at, id), as the server pages them. */
const msgBefore = (a: Message, b: Message) => a.created_at < b.created_at || (a.created_at === b.created_at && a.id < b.id);

/** Insert or merge an item by id; `before` keeps a list ordered (messages arrive in order, so this is usually an append). */
function put<T extends { id: string }>(list: T[], item: T, before?: (a: T, b: T) => boolean): T[] {
  const i = list.findIndex((x) => x.id === item.id);
  if (i !== -1) return list.map((x, j) => (j === i ? { ...x, ...item } : x));
  const next = [...list, item];
  if (before) for (let j = next.length - 1; j > 0 && before(next[j], next[j - 1]); j--) [next[j], next[j - 1]] = [next[j - 1], next[j]];
  return next;
}

/**
 * Apply one live event to a loaded room instead of refetching it: a new message, a task that
 * changed, a step. Events about other rooms come back unchanged (same object).
 */
export function applyRoomEvent(v: RoomView, e: any): RoomView {
  const inRoom = (threadId: string | undefined) => !!threadId && v.threads.some((t) => t.id === threadId);
  if (e.type === "message.created" && inRoom(e.message?.thread_id)) {
    return { ...v, messages: put<Message>(v.messages, e.message, msgBefore) };
  }
  if (e.type === "task.updated" && inRoom(e.task?.thread_id)) {
    return { ...v, tasks: put<Task>(v.tasks, e.task, (a, b) => a.created_at < b.created_at) };
  }
  if (e.type === "step.updated" && e.step && v.tasks.some((t) => t.id === e.step.task_id)) {
    return { ...v, steps: put<Step>(v.steps, e.step, (a, b) => a.task_id === b.task_id && a.seq < b.seq) };
  }
  return v;
}

/** An older page loaded above the messages on screen (a repeat of a message already held is dropped). */
export function prependOlder(v: RoomView, page: { messages: Message[]; has_more: boolean; cursor: string | null }): RoomView {
  const held = new Set(v.messages.map((m) => m.id));
  const older = page.messages.filter((m) => !held.has(m.id));
  return { ...v, messages: [...older, ...v.messages], has_more: page.has_more, cursor: page.cursor ?? v.cursor };
}

/**
 * A room fetched again (membership changed, page came back) while older messages are loaded: the fresh newest
 * page replaces the newest part, the older ones loaded above it stay, so scrolling back isn't undone.
 */
export function refetched(prev: RoomView | null, next: RoomView): RoomView {
  const first = next.messages[0];
  if (!prev || !first || prev.root.id !== next.root.id) return next;
  const older = prev.messages.filter((m) => msgBefore(m, first));
  // No overlap with what we held means messages in between were missed: start over from the newest page.
  if (!older.length || older.length === prev.messages.length) return next;
  return { ...next, messages: [...older, ...next.messages], has_more: prev.has_more, cursor: prev.cursor ?? next.cursor };
}
