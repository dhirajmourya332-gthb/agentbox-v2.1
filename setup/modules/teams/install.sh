#!/usr/bin/env bash
# teams: put the bridge extension where the shared Chromium loads it, and give it the bridge secret.
#   <home>/.agentbox/teams-bridge-ext/   the extension (+ config.json: agentbox's address and the secret, 0600)
#   <secrets>/teams-bridge.secret        the secret, 0600 (the server checks it); kept across re-runs
# It never touches the browser profile or any login. Chromium picks the extension up on its next start
# (configure.sh restarts it).
source "$(dirname "$0")/../../lib/common.sh"
need_root

EXT_DIR="${TEAMS_EXT_DIR:-$AGENT_HOME/.agentbox/teams-bridge-ext}"
SECRETS="${TEAMS_SECRETS_DIR:-$(cfg paths.secrets)}"
PORT="${TEAMS_PORTAL_PORT:-$(cfg ports.portal)}"
[ -n "$SECRETS" ] || die "paths.secrets isn't set in the config"
[ -n "$PORT" ] || die "ports.portal isn't set in the config"
# The server reads the same file (AGENTBOX_TEAMS_BRIDGE_SECRET_FILE overrides the default path).
SECRET_FILE="${AGENTBOX_TEAMS_BRIDGE_SECRET_FILE:-$SECRETS/teams-bridge.secret}"
mkdir -p "$(dirname "$SECRET_FILE")"

[ -d "$SECRETS" ] || user_dir "$SECRETS" 0700
if [ ! -s "$SECRET_FILE" ]; then
  log "generating the bridge secret"
  ( umask 077; head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$SECRET_FILE" )
fi
chown "$AGENT_USER:$AGENT_USER" "$SECRET_FILE"
chmod 0600 "$SECRET_FILE"

log "installing the extension into $EXT_DIR"
user_dir "$(dirname "$EXT_DIR")" 0700
rm -rf "$EXT_DIR.new"
install -d -m 0700 -o "$AGENT_USER" -g "$AGENT_USER" "$EXT_DIR.new"
for f in manifest.json selectors.js content.js background.js; do
  install -m 0644 -o "$AGENT_USER" -g "$AGENT_USER" "$MODULE_DIR/extension/$f" "$EXT_DIR.new/$f"
done
# config.json: the only file with the secret; readable only by the Chromium user.
( umask 077; printf '{"url":"http://127.0.0.1:%s","secret":"%s"}\n' "$PORT" "$(cat "$SECRET_FILE")" > "$EXT_DIR.new/config.json" )
chown "$AGENT_USER:$AGENT_USER" "$EXT_DIR.new/config.json"
chmod 0600 "$EXT_DIR.new/config.json"
rm -rf "$EXT_DIR"
mv "$EXT_DIR.new" "$EXT_DIR"

# The launcher that adds --load-extension (the display module owns it; this refreshes the copy in /usr/local/bin).
BIN="${TEAMS_BIN_DIR:-/usr/local/bin}"
install -m 0755 "$MODULE_DIR/../display/bin/agentbox-chromium" "$BIN/agentbox-chromium"
install -m 0755 "$MODULE_DIR/bin/agentbox-teams-check" "$BIN/agentbox-teams-check"
echo "teams: extension installed in $EXT_DIR; Chromium loads it at its next start"
