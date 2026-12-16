# Sourced by teams/install.sh and setup/lib/deploy-app.sh: put the bridge extension in place.
#   teams_ext_stage <src-ext-dir> <new-dir> <user>   copy the four files into <new-dir> and stamp the build id
#   teams_ext_swap  <new-dir> <ext-dir>              replace <ext-dir> by <new-dir> (the old one is gone before the next step)
# The build id is a hash of the source files, written to manifest.json as version_name. The extension reports it in
# every heartbeat; the portal compares it with the one on disk and the one staged.
TEAMS_EXT_FILES="manifest.json selectors.js content.js background.js"

teams_ext_build() {
  local d="$1" f
  for f in $TEAMS_EXT_FILES; do printf '%s\n' "$f"; cat "$d/$f"; done | sha256sum | cut -c1-12
}

teams_ext_stage() {
  local src="$1" new="$2" user="$3" f build
  rm -rf "$new"
  install -d -m 0700 -o "$user" -g "$user" "$new"
  for f in $TEAMS_EXT_FILES; do install -m 0644 -o "$user" -g "$user" "$src/$f" "$new/$f"; done
  build="$(teams_ext_build "$src")"
  # The version changes with the build (0.1.<first 4 hex digits as a number>), so Chromium sees a new extension and reloads its worker.
  sed -i "s/^  \"version\": \"[^\"]*\",\$/  \"version\": \"0.1.$((16#${build:0:4}))\",\n  \"version_name\": \"$build\",/" "$new/manifest.json"
  grep -q "\"version_name\": \"$build\"" "$new/manifest.json" || { echo "error: couldn't stamp the extension build" >&2; return 1; }
}

teams_ext_swap() {
  local new="$1" dest="$2"
  rm -rf "$dest.old"
  [ ! -e "$dest" ] || mv "$dest" "$dest.old"
  mv "$new" "$dest"
  rm -rf "$dest.old"
}
