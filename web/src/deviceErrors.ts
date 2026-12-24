/** Electron wraps a handler's error as "Error invoking remote method '…': Error: msg"; keep just the msg. */
export function ipcMessage(e: any): string {
  return String(e?.message ?? e).replace(/^Error invoking remote method '[^']*': (Error: )?/, "");
}

/** What the desktop app's bridge says went wrong, in words the owner can act on (null: show it as is). */
export function explain(detail: string | null): { text: string; link?: boolean; retrying?: boolean } | null {
  const d = detail ?? "";
  // A down agentbox ("connect ECONNREFUSED") is a connection problem, so test that first.
  if (/ENOTFOUND|ECONN|ETIMEDOUT|unreachable|fetch failed|timed out/i.test(d)) return { text: "Can't reach the agentbox from this computer. Check your connection; it retries by itself.", retrying: true };
  if (/\b401\b|token|rejected/i.test(d)) return { text: "The agentbox refused this computer. Reconnect the Device bridge in Integrations.", link: true };
  if (/EACCES|permission denied/i.test(d)) {
    const port = /\/dev\/[^\s'"]+|COM\d+/.exec(d)?.[0] ?? "the port";
    return { text: `This computer won't let the app open ${port}. On Linux, add yourself to the dialout group and sign in again.` };
  }
  return null;
}
