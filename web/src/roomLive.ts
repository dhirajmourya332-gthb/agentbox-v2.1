import type { Message, RoomView, Step, Task } from "./api.ts";

/** Insert or merge an item by id; `sort` keeps a list ordered (messages arrive in order, so this is usually an append). */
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
    return { ...v, messages: put<Message>(v.messages, e.message, (a, b) => a.created_at < b.created_at) };
  }
  if (e.type === "task.updated" && inRoom(e.task?.thread_id)) {
    return { ...v, tasks: put<Task>(v.tasks, e.task, (a, b) => a.created_at < b.created_at) };
  }
  if (e.type === "step.updated" && e.step && v.tasks.some((t) => t.id === e.step.task_id)) {
    return { ...v, steps: put<Step>(v.steps, e.step, (a, b) => a.task_id === b.task_id && a.seq < b.seq) };
  }
  return v;
}
