import type { TeamsBridgeState, TeamsStatus, TeamsSubscription } from "./api.ts";

/** Pure wording for the Teams card and page (docs: the #40 ux spec). No React here so the tests can import it. */

export type TeamsHealth = { state: TeamsBridgeState; step: "pending" | "running" | "human" | "done" | "failed"; label: string; line: string; detail?: string; tone: "ok" | "warn" | "bad" | "" };

/** "5 min ago" style, for the health line and the match column. */
export function agoText(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return "—";
  const m = Math.max(0, Math.round((nowMs - new Date(iso).getTime()) / 60000));
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} h ago` : `${Math.floor(h / 24)} d ago`;
}

/** The one derived state shown on the card and the page: icon step, badge word, one sentence. */
export function teamsHealth(st: TeamsStatus, nowMs = Date.now()): TeamsHealth {
  const last = st.last_event_at ? `last message ${agoText(st.last_event_at, nowMs)}` : "no messages yet";
  switch (st.state) {
    case "off": return { state: "off", step: "pending", label: "Not connected", line: "Teams is off.", tone: "", };
    case "connecting": return { state: "connecting", step: "running", label: "Connecting", line: "Setting up. Sign in to Teams in the Teams window when asked.", tone: "warn" };
    case "offline": return {
      state: "offline", step: "failed", label: "Needs attention", tone: "bad",
      line: "The Teams window is closed or not responding. Agents can't read or send.",
      detail: st.last_heartbeat_at ? `Last seen ${agoText(st.last_heartbeat_at, nowMs)}. Use Reconnect to bring it back.` : "Use Reconnect to bring it back.",
    };
    case "signed_out": return { state: "signed_out", step: "human", label: "Your turn", tone: "warn", line: "Teams is signed out. Sign in in the Teams window on the shared screen." };
    case "selftest_failing": return {
      state: "selftest_failing", step: "failed", label: "Needs attention", tone: "bad",
      line: "Teams changed its page, so agents may miss or fail to send messages.",
      detail: st.selftest?.failed?.length ? `Failed: ${st.selftest.failed.map((f) => f.name).join(", ")}` : undefined,
    };
    default: return { state: "healthy", step: "done", label: "Connected", tone: "ok", line: `Working · ${last}` };
  }
}

/** Only the filters given, joined by " · ". */
export function filterSummary(s: Pick<TeamsSubscription, "filters">): string {
  const f = s.filters;
  const parts = [f.chat ? f.chat : "any chat"];
  if (f.from) parts.push(`from ${f.from}`);
  if (f.mentions) parts.push(f.mentions === "owner" ? "@you" : `@${f.mentions}`);
  if (f.contains) parts.push(`contains "${f.contains}"`);
  return parts.join(" · ");
}

export function endReasonText(reason: string | null | undefined): string {
  switch (reason) {
    case "cancelled": return "Cancelled by you";
    case "ttl": return "Expired";
    case "unsubscribed": return "Agent stopped listening";
    case "retired": case "done": return "Task ended";
    case "group_deleted": return "Group deleted";
    case "disconnected": return "Teams was turned off";
    default: return "Ended";
  }
}

/** Plain words for a failed send's error. */
export function sendErrorText(error: string | null | undefined): string {
  const e = error ?? "";
  if (/bridge offline/i.test(e)) return "Teams window was offline";
  if (/mention/i.test(e) && /not found/i.test(e)) { const m = e.match(/["“']([^"”']+)["”']/); return m ? `couldn't find @${m[1]}` : "couldn't find the @mention"; }
  if (/chat/i.test(e) && /not found|no chat|unknown/i.test(e)) return "chat not found";
  if (/timeout/i.test(e)) return "Teams didn't confirm in 2 min";
  return e.split("\n")[0].slice(0, 160) || "send failed";
}

export const pausedText = (s: Pick<TeamsSubscription, "paused_by">) =>
  !s.paused_by ? "Paused" : s.paused_by === "agentbox" ? "Paused with agentbox" : `Paused with #${s.paused_by.name}`;

/** A subscription note's first line, cut at a word boundary with "…" when long; `full` is for the tooltip. */
export function noteTitle(note: string, max = 120): { short: string; full: string } {
  const full = note.split("\n")[0].trim();
  if (full.length <= max) return { short: full, full };
  const cut = full.slice(0, max);
  const sp = cut.lastIndexOf(" ");
  return { short: `${(sp > max / 2 ? cut.slice(0, sp) : cut).replace(/[\s,.;:]+$/, "")}…`, full };
}
