import { useEffect, useState } from "react";
import { FlatList, Pressable, View } from "react-native";
import { api, type Todo, type TodoScope } from "../lib/api";
import { useStore } from "../lib/store";
import { Button, Card, ErrorBox, T } from "./kit";
import { relTime, usePalette } from "./theme";
import { useFetch } from "./useFetch";

/**
 * Admin Todos (server todos.ts): what waits on the owner in this room or group. Read-only for setup requests, plans and
 * approvals (the phone can't act on those cards yet: "Answer in the web portal"); a question can be answered here, by
 * Reply (the chat opens with the reply armed) or Mark answered. The segment shows only while something waits.
 */

const KIND: Record<Todo["kind"], string> = { setup: "Setup request", plan: "Plan", approval: "Approval", question: "Question" };

/** The place's pending cards, live from the server's `todos.changed`. */
export function useTodos(scope: TodoScope) {
  const { subscribe } = useStore();
  const key = `${scope.room ?? ""}|${scope.group ?? ""}|${scope.agent ?? ""}`;
  const f = useFetch(() => api.todos(scope));
  const { refresh } = f;
  useEffect(() => { refresh(); }, [key, refresh]);
  useEffect(() => subscribe((e) => { if (e.type === "todos.changed") refresh(); }), [subscribe, refresh]);
  return { ...f, todos: f.data?.todos ?? [] };
}

/** The Segmented option: null while nothing waits (five segments don't fit for nothing). */
export function todosTab(n: number): { label: string; a11y: string } | null {
  return n ? { label: `Todos ${n}`, a11y: `Admin Todos, ${n} waiting` } : null;
}

export function TodosPanel({ todos, onShow, onReply }: { todos: Todo[]; onShow: (t: Todo) => void; onReply: (t: Todo) => void }) {
  return (
    <FlatList
      data={todos}
      keyExtractor={(t) => `${t.kind}:${t.id}`}
      contentContainerStyle={{ padding: 16, gap: 12 }}
      ListEmptyComponent={<T muted>Nothing waits on you here.</T>}
      renderItem={({ item: t }) => <TodoRow todo={t} onShow={onShow} onReply={onReply} />}
    />
  );
}

function TodoRow({ todo: t, onShow, onReply }: { todo: Todo; onShow: (t: Todo) => void; onReply: (t: Todo) => void }) {
  const p = usePalette();
  const from = t.requested_by?.name ?? "An agent";
  const text = t.kind === "question" ? t.title.replace(/^.*? asks: /s, "") : t.title;
  const age = relTime(t.created_at);
  const a11y = `${KIND[t.kind]}: ${text}, from ${from}, ${age}.${t.kind === "question" ? "" : " Answer in the web portal."}`;
  return (
    <Card>
      <Pressable accessibilityRole={t.kind === "question" ? undefined : "button"} accessibilityLabel={a11y} disabled={t.kind === "question"} onPress={() => onShow(t)}
        style={{ gap: 4, minHeight: 44 }}>
        <T size={12} weight="600" style={{ color: p.accent, textTransform: "uppercase" }}>{t.kind === "question" ? "Asks you" : KIND[t.kind]}</T>
        <T weight="600">{text}</T>
        <T muted size={13}>{from}{t.workspace ? ` · ${t.workspace.title}` : ""} · {age}</T>
        {t.kind !== "question" && <T muted size={13}>Answer in the web portal</T>}
      </Pressable>
      {t.kind === "question" && <QuestionActions todo={t} onReply={onReply} />}
    </Card>
  );
}

function QuestionActions({ todo, onReply }: { todo: Todo; onReply: (t: Todo) => void }) {
  const [busy, error, setBusy] = useBusy();
  return (
    <View style={{ marginTop: 8, gap: 8 }}>
      {error && <ErrorBox text={error} />}
      <View style={{ flexDirection: "row", gap: 8 }}>
        <Button small variant="primary" label="Reply" onPress={() => onReply(todo)} />
        <Button small label="Mark answered" busy={busy} onPress={() => setBusy(() => api.attentionAnswered(todo.id))} />
      </View>
    </View>
  );
}
function useBusy() {
  const [busy, set] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return [busy, error, (fn: () => Promise<unknown>) => {
    set(true); setError(null);
    fn().catch((e: unknown) => setError(e instanceof Error ? e.message : "Couldn't mark it answered")).finally(() => set(false));
  }] as const;
}
