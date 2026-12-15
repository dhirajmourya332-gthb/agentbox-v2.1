#!/usr/bin/env bash
# teams on: restart the shared Chromium (only if it isn't running with the extension yet) so it loads the extension.
# The profile and every login stay exactly as they are: only the browser process restarts, and Chromium
# reopens the owner's tabs. Set TEAMS_SKIP_RESTART=1 to skip it (tests).
source "$(dirname "$0")/../../lib/common.sh"
need_root
EXT_DIR="${TEAMS_EXT_DIR:-$AGENT_HOME/.agentbox/teams-bridge-ext}"
[ -f "$EXT_DIR/manifest.json" ] || die "the extension isn't installed (run install first)"
[ "${TEAMS_SKIP_RESTART:-}" = 1 ] && exit 0
has_systemd || { log "no systemd: start agentbox-chromium yourself to load the extension"; exit 0; }
if systemctl is-active --quiet agentbox-chromium && pgrep -af "[-]-load-extension=$EXT_DIR" >/dev/null; then
  log "agentbox-chromium already runs with the extension"; exit 0
fi
log "restarting agentbox-chromium so it loads the extension"
systemctl restart agentbox-chromium
