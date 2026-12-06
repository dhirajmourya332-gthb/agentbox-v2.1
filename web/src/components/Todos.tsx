import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, type Todo, type TodoKind, type TodoScope } from "../api.ts";
import { useStore } from "../store.tsx";
import { CardMessage } from "./CardMessage.tsx";
import { armReply, excerptOf } from "./Reply.tsx";
import { relTime } from "./ui.tsx";

/**
 * Admin Todos (server todos.ts): every card still waiting on the owner for one place, as the real card, with where it
 * came from and Show in chat. One query gives the list and the count; the server's `todos.changed` refreshes it.
 */

export const TAB_LABEL = "Admin Todos";
const ORDER: TodoKind[] = ["setup", "plan", "approval", "question"];
const CARD_AUTHOR = { setup: "setup_request", plan: "plan", approval: "approval" } as const;
const NOUN: Record<TodoKind, [string, string]> = { setup: ["setup request", "setup requests"], plan: ["plan", "plans"], approval: ["approval", "approvals"], question: ["question", "questions"] };
/** How long a card stays up after it's decided, so the owner sees the result. */
const HOLD_MS = 10_000;

const sortTodos = (a: Todo, b: Todo) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id);
const scopeKey = (s: TodoScope) => `${s.room ?? ""}|${s.group ?? ""}|${s.agent ?? ""}`;

/** The place's pending cards (null while loading). The count of the badge and header button is `todos.length`. */
export function useTodos(scope: TodoScope) {
  const { onEvent } = useStore();
  const [todos, setTodos] = useState<Todo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [n, setN] = useState(0);
  const key = scopeKey(scope);
  useEffect(() => {
    let alive = true;
    setTodos(null);
    const load = () => api.todos(scope).then((r) => { if (alive) { setTodos(r.todos); setError(null); } }).catch((e) => { if (alive) setError(e.message); });
    load();
    const off = onEvent((e) => { if (e.type === "todos.changed") load(); });
    return () => { alive = false; off(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, n, onEvent]);
  const retry = useCallback(() => setN((x) => x + 1), []);
  return { todos, error, retry };
}

export const todoLabel = (n: number) => `${n} admin todo${n === 1 ? "" : "s"}`;

/** Tab label count: accent, because it means the owner is blocking something. */
export function TodosCount({ n }: { n: number | undefined }) {
  return n ? <span className="tab-count attn" aria-hidden="true">{n}</span> : null;
}
export const todosTabName = (n: number | undefined) => n === undefined ? TAB_LABEL : `${TAB_LABEL}, ${n ? `${n} waiting` : "nothing waiting"}`;

/** The header button ("3 admin todos"): shown only when something waits. */
export function TodosButton({ n, onClick }: { n: number | undefined; onClick: () => void }) {
  if (!n) return null;
  return <button className="btn sm attn" aria-label={`${n} thing${n === 1 ? "" : "s"} need${n === 1 ? "s" : ""} you. Open ${TAB_LABEL}`} onClick={onClick}>{todoLabel(n)}</button>;
}

function QuestionCard({ todo, resolved, onAnswer }: { todo: Todo; resolved: boolean; onAnswer: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const text = todo.title.replace(/^.*? asks: /s, "");
  const mark = async () => {
    setBusy(true); setError(null);
    try { await api.attentionAnswered(todo.id); } catch (e: any) { setError(e.message); }
    setBusy(false);
  };
  return (
    <div className={`approval-card ${resolved ? "approved" : ""}`} aria-label="Question for you">
      <div className="approval-head"><span className="approval-kicker">{resolved ? "Answered" : "Asks you"}</span></div>
      <div className="approval-body" style={{ whiteSpace: "pre-wrap" }}>{text}</div>
      {error && <div className="error-box">{error}</div>}
      {!resolved && (
        <div className="approval-actions">
          <button className="btn sm primary" onClick={onAnswer}>Answer in chat</button>
          <button className="btn sm" disabled={busy} onClick={mark}>{busy ? "Marking…" : "Mark answered"}</button>
        </div>
      )}
    </div>
  );
}
/**
 * The tab. `onShow` jumps to the card's message in the open chat; "Answer in chat" arms a Reply to the agent's message
 * (so the answer reaches that agent and resolves the question) and jumps to it. A task's place is its room, so a card
 * names a source only when it came from a workspace.
 */
export function TodosTab({ todos, error, retry, noun, here = [], onShow }: {
  todos: Todo[] | null; error: string | null; retry: () => void; noun: "room" | "group" | "task";
  /** Task ids this panel is already about (a card from any other task names it, and opens it when it has no message). */
  here?: string[];
  onShow: (t: Todo) => void;
}) {
  // A card that was just decided stays up (showing its own resolved state) for HOLD_MS, then goes.
  const [held, setHeld] = useState<Record<string, Todo>>({});
  const prev = useRef<Todo[]>([]);
  const timers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const listRef = useRef<HTMLDivElement>(null);
  const emptyRef = useRef<HTMLParagraphElement>(null);
  const focusNext = useRef<string | null>(null);
  const focusNow = useRef<string | null>(null);
  const [said, setSaid] = useState("");
  useEffect(() => () => { Object.values(timers.current).forEach(clearTimeout); }, []);
  useEffect(() => {
    if (!todos) return;
    const ids = new Set(todos.map((t) => t.id));
    for (const old of prev.current) {
      if (ids.has(old.id) || timers.current[old.id]) continue;
      setHeld((h) => ({ ...h, [old.id]: old }));
      // Its buttons are gone: keep the keyboard's place on this card's Show in chat during the hold.
      const here = document.getElementById(`todo-${old.id}`);
      if (here && (here.contains(document.activeElement) || document.activeElement === document.body)) focusNow.current = old.id;
      timers.current[old.id] = setTimeout(() => {
        const el = document.getElementById(`todo-${old.id}`);
        if (el && (el.contains(document.activeElement) || document.activeElement === document.body)) {
          const rest = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-todo]") ?? [])].filter((x) => x !== el);
          focusNext.current = rest.length ? rest[0].dataset.todo! : "";
        }
        delete timers.current[old.id];
        setHeld((h) => { const { [old.id]: _, ...r } = h; return r; });
      }, HOLD_MS);
    }
    for (const t of todos) if (timers.current[t.id]) { clearTimeout(timers.current[t.id]); delete timers.current[t.id]; setHeld((h) => { const { [t.id]: _, ...r } = h; return r; }); }
    prev.current = todos;
  }, [todos]);
  useEffect(() => { if (todos) setSaid(`${todos.length} waiting`); }, [todos?.length]); // eslint-disable-line react-hooks/exhaustive-deps
  // While a card is held its own response re-renders it and focus can fall to the page body again: put it back on the
  // held card's Show in chat (only when it was last inside that card).
  const lastIn = useRef<string | null>(null);
  const holding = Object.keys(held).length > 0;
  useEffect(() => {
    const onIn = (e: FocusEvent) => { lastIn.current = (e.target as HTMLElement).closest?.<HTMLElement>("[data-todo]")?.dataset.todo ?? lastIn.current; };
    document.addEventListener("focusin", onIn);
    return () => document.removeEventListener("focusin", onIn);
  }, []);
  useEffect(() => {
    const list = listRef.current;
    if (!holding || !list) return;
    const restore = () => {
      const a = document.activeElement;
      if ((a && a !== document.body) || !lastIn.current || !heldRef.current[lastIn.current]) return;
      document.querySelector<HTMLElement>(`[data-show="${CSS.escape(lastIn.current)}"]`)?.focus();
    };
    const mo = new MutationObserver(restore);
    mo.observe(list, { childList: true, subtree: true, attributes: true });
    return () => mo.disconnect();
  }, [holding]);
  const heldRef = useRef(held);
  heldRef.current = held;
  useLayoutEffect(() => {
    if (focusNow.current) {
      document.querySelector<HTMLElement>(`[data-show="${CSS.escape(focusNow.current)}"]`)?.focus();
      focusNow.current = null;
    }
    if (focusNext.current === null) return;
    const id = focusNext.current; focusNext.current = null;
    if (id) document.querySelector<HTMLElement>(`[data-show="${CSS.escape(id)}"]`)?.focus();
    else emptyRef.current?.focus();
  });
  // Where a card's own message isn't in this chat (an approval from "Setup: Figma"): open its task or workspace instead.
  const elsewhere = (t: Todo) => t.workspace && !here.includes(t.workspace.root_id) ? `#/work/${t.workspace.root_id}` : t.task && !here.includes(t.task.id) ? `#/work/${t.task.id}` : null;
  const show = (t: Todo) => {
    if (t.message_id) onShow(t);
    else { const to = elsewhere(t); if (to) location.hash = to; }
  };
  const answer = (t: Todo) => {
    if (!t.message_id) return show(t);
    armReply({ id: t.message_id, author: t.requested_by?.name ?? "agent", excerpt: excerptOf(t.title.replace(/^.*? asks: /s, "")) });
    onShow(t);
  };

  if (error && !todos) return <div className="error-box">Couldn't load what's waiting on you. <button className="link-button" onClick={retry}>Retry</button></div>;
  if (!todos) return <p className="hint" style={{ margin: 0 }}>Loading…</p>;
  const heldList = Object.values(held).filter((h) => !todos.some((t) => t.id === h.id));
  const shown = [...todos, ...heldList].sort(sortTodos);
  const counts = ORDER.map((k) => [k, todos.filter((t) => t.kind === k).length] as const).filter(([, n]) => n);
  return (
    <>
      <div role="status" className="sr-only">{said}</div>
      {shown.length === 0 && (
        <div>
          <p ref={emptyRef} tabIndex={-1} style={{ margin: 0 }}>Nothing waits on you here.</p>
          <p className="hint" style={{ margin: "4px 0 0" }}>Setup requests, plans and approvals for this {noun} show up here.</p>
        </div>
      )}
      {counts.length > 1 && <p className="hint" style={{ margin: 0 }}>{counts.map(([k, n]) => `${n} ${NOUN[k][n === 1 ? 0 : 1]}`).join(" · ")}</p>}
      <div ref={listRef} className="todo-list">
        {shown.map((t) => {
          const resolved = !todos.some((x) => x.id === t.id);
          const labelId = `todo-label-${t.id}`;
          return (
            <section key={t.id} id={`todo-${t.id}`} data-todo={t.id} className="todo" aria-labelledby={labelId}>
              <div className="todo-source hint">
                <span id={labelId}>
                  {t.requested_by?.name ?? "An agent"}
                  {t.workspace && !here.includes(t.workspace.root_id) ? <> · in workspace <a href={`#/work/${t.workspace.root_id}`}>{t.workspace.title}</a></>
                    : t.task && !here.includes(t.task.id) ? <> · in <a href={`#/work/${t.task.id}`}>{t.task.label}</a></> : null}
                  {" · "}{relTime(t.created_at)}
                </span>
                {(t.message_id || elsewhere(t)) && <button className="btn sm ghost" data-show={t.id} onClick={() => show(t)}>Show in chat ↗</button>}
              </div>
              {t.kind === "question" ? <QuestionCard todo={t} resolved={resolved} onAnswer={() => answer(t)} /> : <CardMessage bare author={CARD_AUTHOR[t.kind]} id={t.id} />}
            </section>
          );
        })}
      </div>
    </>
  );
}
