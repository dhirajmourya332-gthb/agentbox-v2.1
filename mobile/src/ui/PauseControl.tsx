import { useState } from "react";
import { showDialog } from "./dialog";
import { api } from "../lib/api";
import { useStore } from "../lib/store";
import type { Group } from "../lib/types";
import { Button } from "./kit";

/** Header control: Pause all (with the portal's two options) or Resume; with `group`, the same for one group. */
export function PauseControl({ group }: { group?: Group }) {
  const { paused: allPaused } = useStore();
  const [busy, setBusy] = useState(false);
  const paused = group ? !!group.pausedAt : allPaused;
  const run = async (f: () => Promise<unknown>) => {
    setBusy(true);
    try { await f(); } catch (e) { showDialog("Couldn't do that", e instanceof Error ? e.message : ""); } finally { setBusy(false); }
  };
  const pause = (stop: boolean) => run(() => (group ? api.pauseGroup(group.id, stop) : api.pauseAll(stop)));

  if (paused) return <Button small label="Resume" busy={busy} onPress={() => run(() => (group ? api.resumeGroup(group.id) : api.resumeAll()))} />;

  const ask = async () => {
    setBusy(true);
    let running = 0;
    try { running = group ? (await api.group(group.id)).runningTurns : (await api.control()).running; } catch { /* still offer to pause */ }
    setBusy(false);
    const n = running > 0 ? `${running} turn${running > 1 ? "s are" : " is"} running right now.` : "Nothing is running right now.";
    const body = group
      ? `Nothing in this group runs until you resume: no replies, workspace work, routines or wake-ups. Messages you send are kept and answered after you resume. ${n}`
      : `Nothing new starts until you resume: queued work waits and routines skip. ${n}`;
    showDialog(group ? `Pause #${group.name}?` : "Pause every agent?", body, running > 0
      ? [
          { text: "Cancel", style: "cancel" },
          { text: "Let them finish", onPress: () => pause(false) },
          { text: "Stop and pause", style: "destructive", onPress: () => pause(true) },
        ]
      : [
          { text: "Cancel", style: "cancel" },
          { text: "Pause", style: "destructive", onPress: () => pause(true) },
        ]);
  };
  return <Button small variant={group ? undefined : "danger"} label={group ? "Pause" : "Pause all"} busy={busy} onPress={ask} />;
}
