#!/usr/bin/env bash
# teams off: take the extension out of Chromium and restart it without. The profile and every login stay;
# the bridge secret file stays too (a later "on" reuses it; `revoke` says how to drop it).
source "$(dirname "$0")/../../lib/common.sh"
need_root
EXT_DIR="${TEAMS_EXT_DIR:-$AGENT_HOME/.agentbox/teams-bridge-ext}"
rm -rf "$EXT_DIR" "$EXT_DIR.next"
[ "${TEAMS_SKIP_RESTART:-}" = 1 ] && exit 0
has_systemd || exit 0
if systemctl is-active --quiet agentbox-chromium && pgrep -af "[-]-load-extension=" >/dev/null; then
  log "restarting agentbox-chromium without the extension"
  systemctl restart agentbox-chromium
fi
true
