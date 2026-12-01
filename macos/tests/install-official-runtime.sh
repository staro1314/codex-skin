#!/bin/bash
# Hosted-CI prerequisite only. Never modify the signed official application.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
TMP="$(/usr/bin/mktemp -d /tmp/dreamskin-official-runtime.XXXXXX)"
MOUNT="$TMP/mount"
cleanup() {
  /usr/bin/hdiutil detach "$MOUNT" -quiet >/dev/null 2>&1 || true
  /bin/rm -rf "$TMP"
}
trap cleanup EXIT
[ "$(/usr/bin/uname -m)" = x86_64 ] || { printf 'This CI prerequisite requires an Intel runner.\n' >&2; exit 1; }
[ ! -e /Applications/ChatGPT.app ] || { printf 'Refusing to replace an existing official application.\n' >&2; exit 1; }
/usr/bin/curl --fail --location --proto '=https' --proto-redir '=https' \
  --tlsv1.2 --retry 3 --max-time 300 --max-filesize 734003200 \
  https://persistent.oaistatic.com/codex-app-prod/Codex-latest-x64.dmg \
  --output "$TMP/official.dmg"
/usr/bin/shasum -a 256 "$TMP/official.dmg"
/bin/mkdir "$MOUNT"
/usr/bin/hdiutil attach -readonly -nobrowse -mountpoint "$MOUNT" "$TMP/official.dmg" >/dev/null
APPS=()
while IFS= read -r app; do APPS+=("$app"); done < <(/usr/bin/find "$MOUNT" -maxdepth 1 -type d -name '*.app')
[ "${#APPS[@]}" -eq 1 ] || { printf 'Expected exactly one official app bundle.\n' >&2; exit 1; }
APP="${APPS[0]}"
/usr/bin/codesign --verify --deep --strict \
  --test-requirement '=anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2"' "$APP"
[ "$(/usr/bin/plutil -extract CFBundleIdentifier raw -o - "$APP/Contents/Info.plist")" = com.openai.codex ] \
  || { printf 'Unexpected official bundle identity.\n' >&2; exit 1; }
/usr/bin/sudo /usr/bin/ditto "$APP" /Applications/ChatGPT.app
. "$ROOT/scripts/common-macos.sh"
discover_codex_app
verify_macos_app_signature deep
require_signed_node_runtime
/usr/bin/plutil -extract CFBundleShortVersionString raw -o - /Applications/ChatGPT.app/Contents/Info.plist
printf 'Verified official CI runtime: %s\n' "$NODE_VERSION"
