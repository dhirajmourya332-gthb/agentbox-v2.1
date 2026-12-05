import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Pressable, StyleSheet, View } from "react-native";
import { api } from "../lib/api";
import { useStore } from "../lib/store";
import type { Roadmap, RoadmapItem, RoadmapStatus } from "../lib/types";
import { Badge, Button, Card, Dot, ErrorBox, T } from "./kit";
import { PulseDot } from "./Pulse";
import { relTime, usePalette, type Palette } from "./theme";
import { NOT_AVAILABLE, useFetch } from "./useFetch";

/**
 * A task's roadmaps (the portal's Roadmap panel): the plan an agent keeps for long work, by phase,
 * each item with its status. Read-only, live as agents update it.
 */

const LABEL: Record<RoadmapStatus, string> = { todo: "To do", doing: "Doing", done: "Done", blocked: "Blocked", skipped: "Skipped" };
const color = (p: Palette, s: RoadmapStatus) =>
  s === "done" ? p.ok : s === "doing" ? p.accent : s === "blocked" ? p.bad : p.muted;

/** Every roadmap of the work (archived too), live from events. Shared by the panel and the tab's badge. */
export function useRoadmapList(instanceId: string) {
  const { subscribe } = useStore();
  // Nothing to load until there's an id (a group's lead arrives late); load again when it changes.
  const f = useFetch(() => (instanceId ? api.taskRoadmaps(instanceId, { archived: true }) : Promise.resolve({ root_id: "", roadmaps: [] as Roadmap[] })));
  const { refresh } = f;
  useEffect(() => { if (instanceId) refresh(); }, [instanceId, refresh]);
  const rootId = f.data?.root_id;
  useEffect(() => subscribe((e) => {
    if (e.type === "roadmap.updated" && (!rootId || e.roadmap?.root_id === rootId)) f.refresh();
  }), [subscribe, rootId, f.refresh]);
  return f;
}

/** The tab label: "Roadmaps 4" (active ones) and a red ● when one is blocked; null while there are no roadmaps at all. */
export function useRoadmapsTab(instanceId: string | null | undefined): { label: string; a11y: string } | null {
  const f = useRoadmapList(instanceId ?? "");
  const list = instanceId ? f.data?.roadmaps ?? [] : [];
  if (!list.length) return null;
  const active = list.filter((r) => r.status === "active");
  const blocked = active.filter((r) => r.counts.blocked > 0).length;
  return {
    label: `Roadmaps${active.length ? ` ${active.length}` : ""}${blocked ? " ●" : ""}`,
    a11y: `Roadmaps${active.length ? `, ${active.length} active` : ""}${blocked ? `, ${blocked} blocked on you` : ""}`,
  };
}

const byAttention = (a: Roadmap, b: Roadmap) => Number(b.counts.blocked > 0) - Number(a.counts.blocked > 0) || b.updated_at.localeCompare(a.updated_at);

/** The Roadmaps tab: Active, Hidden from strip, Completed and Archived. Hide / Show moves a roadmap on and off the web's strip. */
export function RoadmapPanel({ instanceId }: { instanceId: string }) {
  const p = usePalette();
  const f = useRoadmapList(instanceId);
  const [undo, setUndo] = useState<{ id: string; title: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  if (f.missing) return <View style={{ padding: 16 }}><ErrorBox text={NOT_AVAILABLE} /></View>;
  if (!f.data) return <View style={{ padding: 16 }}>{f.error ? <ErrorBox text={f.error} /> : <ActivityIndicator style={{ marginTop: 32 }} color={p.muted} />}</View>;
  const all = f.data.roadmaps;
  const live = all.filter((r) => r.status === "active").sort(byAttention);
  const done = all.filter((r) => r.status === "done").sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  const archived = all.filter((r) => r.status === "archived").sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  const sections: { key: string; title: string; rows: Roadmap[]; open: boolean }[] = [
    { key: "active", title: "Active", rows: live.filter((r) => !r.hidden), open: true },
    { key: "hidden", title: "Hidden from strip", rows: live.filter((r) => r.hidden), open: true },
    { key: "done", title: "Completed", rows: showAll ? done : done.slice(0, 10), open: false },
    { key: "archived", title: "Archived", rows: archived, open: false },
  ];
  const set = async (r: Roadmap, hidden: boolean, withUndo: boolean) => {
    setError(null);
    clearTimeout(timer.current);
    try {
      await api.hideRoadmap(r.id, hidden);
      f.refresh();
      if (withUndo) {
        setUndo({ id: r.id, title: r.title });
        timer.current = setTimeout(() => setUndo(null), 8000);
      } else setUndo(null);
    } catch { setError("Couldn't change it. Try again."); }
  };
  return (
    <FlatList
      data={sections.filter((x) => x.rows.length)}
      keyExtractor={(x) => x.key}
      contentContainerStyle={{ padding: 16, gap: 16, paddingBottom: 48 }}
      refreshing={f.refreshing}
      onRefresh={f.pull}
      ListHeaderComponent={error ? <ErrorBox text={error} /> : undo ? (
        <View style={st.row} accessibilityLiveRegion="polite">
          <T muted size={13} style={{ flex: 1 }}>Hidden “{undo.title}” from the strip on the web.</T>
          <Button small variant="ghost" label="Undo" onPress={() => set(all.find((r) => r.id === undo.id)!, false, false)} />
        </View>
      ) : null}
      ListEmptyComponent={<T muted style={{ textAlign: "center", marginTop: 32 }}>No roadmap yet. Agents keep one for long, multi-step work.</T>}
      renderItem={({ item: sec }) => (
        <View style={{ gap: 8 }}>
          <T muted weight="600" size={12}>{sec.title.toUpperCase()} · {sec.key === "done" ? done.length : sec.rows.length}</T>
          {sec.rows.map((r) => (
            <View key={r.id} style={{ gap: 6 }}>
              <RoadmapCard r={r} defaultOpen={sec.open && live.length === 1} />
              {(sec.key === "active" || sec.key === "hidden") && (
                <Button small variant="ghost" label={sec.key === "active" ? "Hide from strip" : "Show in strip"}
                  accessibilityLabel={`${sec.key === "active" ? "Hide" : "Show"} ${r.title} ${sec.key === "active" ? "from" : "in"} the strip`}
                  style={{ minHeight: 44, alignSelf: "flex-start" }} onPress={() => set(r, sec.key === "active", sec.key === "active")} />
              )}
            </View>
          ))}
          {sec.key === "done" && done.length > sec.rows.length && <Button small variant="ghost" label={`Show all ${done.length}`} onPress={() => setShowAll(true)} />}
        </View>
      )}
    />
  );
}

function RoadmapCard({ r, defaultOpen }: { r: Roadmap; defaultOpen: boolean }) {
  const p = usePalette();
  const [open, setOpen] = useState(defaultOpen);
  const total = r.counts.total || r.items.length;
  const done = (r.counts.done ?? 0) + (r.counts.skipped ?? 0);
  const pct = total ? Math.round((done / total) * 100) : 0;
  const phases: { name: string; items: RoadmapItem[] }[] = [];
  for (const it of r.items) {
    const name = it.phase || "Items";
    let ph = phases.find((x) => x.name === name);
    if (!ph) phases.push((ph = { name, items: [] }));
    ph.items.push(it);
  }
  return (
    <Card style={{ gap: 10 }}>
      <Pressable onPress={() => setOpen(!open)} accessibilityRole="button" accessibilityState={{ expanded: open }} style={{ gap: 6 }}>
        <View style={st.row}>
          <T weight="700" style={{ flex: 1 }} numberOfLines={2}>{r.title}</T>
          {r.status !== "active" && <Badge label={r.status} color={r.status === "done" ? p.ok : p.muted} />}
          <T muted>{open ? "▾" : "▸"}</T>
        </View>
        <View style={[st.track, { backgroundColor: p.surface2 }]}>
          <View style={{ width: `${pct}%`, height: "100%", backgroundColor: p.ok, borderRadius: 4 }} />
        </View>
        <View style={[st.row, { flexWrap: "wrap" }]}>
          <T muted size={12}>{done}/{total} done</T>
          {!!r.counts.doing && <T size={12} style={{ color: p.accent }}>· {r.counts.doing} doing</T>}
          {!!r.counts.blocked && <T size={12} style={{ color: p.bad }}>· {r.counts.blocked} blocked</T>}
          <T muted size={12}>· {r.created_by_name ?? "agent"} · {relTime(r.updated_at)}</T>
        </View>
      </Pressable>
      {open && phases.map((ph) => (
        <View key={ph.name} style={{ gap: 4 }}>
          <T muted weight="600" size={12}>{ph.name.toUpperCase()}</T>
          {ph.items.map((it) => (
            <View key={it.id} style={[st.item, { borderColor: p.border }]}>
              <View style={{ paddingTop: 3 }}>
                {it.status === "doing" ? <PulseDot color={color(p, it.status)} size={8} pulse /> : <Dot color={color(p, it.status)} size={8} />}
              </View>
              <View style={{ flex: 1, gap: 1 }}>
                <T size={14} style={it.status === "done" || it.status === "skipped" ? { color: p.muted, textDecorationLine: it.status === "skipped" ? "line-through" : "none" } : undefined}>
                  {it.title}
                </T>
                <T muted size={12} numberOfLines={3}>
                  {[LABEL[it.status], it.owner, it.note].filter(Boolean).join(" · ")}
                </T>
              </View>
            </View>
          ))}
        </View>
      ))}
    </Card>
  );
}

const st = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: 6 },
  track: { height: 6, borderRadius: 4, overflow: "hidden" },
  item: { flexDirection: "row", gap: 8, paddingVertical: 6, borderTopWidth: StyleSheet.hairlineWidth },
});
