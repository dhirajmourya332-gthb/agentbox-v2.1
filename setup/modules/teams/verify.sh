#!/usr/bin/env bash
# teams: the extension is installed, Chromium runs with it, and it has reported in recently.
source "$(dirname "$0")/../../lib/common.sh"
EXT_DIR="${TEAMS_EXT_DIR:-$AGENT_HOME/.agentbox/teams-bridge-ext}"
[ -f "$EXT_DIR/manifest.json" ] || die "the extension isn't installed in $EXT_DIR"
perm="$(stat -c %a "$EXT_DIR/config.json" 2>/dev/null || true)"
[ "$perm" = 600 ] || die "$EXT_DIR/config.json must be mode 600 (it is '$perm')"
pgrep -af "[-]-load-extension=$EXT_DIR" >/dev/null || die "Chromium isn't running with the extension (sudo agentbox integration connect teams)"
agentbox-teams-check || die "the extension hasn't reported a signed-in Teams in the last 5 minutes"
echo "teams ok: the bridge is connected and Teams is signed in"
