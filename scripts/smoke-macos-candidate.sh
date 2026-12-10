#!/usr/bin/env bash
# Bounded, non-GUI smoke for the exact macOS candidate archive.
set -euo pipefail

if [ "$#" -ne 1 ]; then
  echo "Usage: smoke-macos-candidate.sh <app.zip>" >&2
  exit 2
fi
archive="$1"
work="$(mktemp -d "${TMPDIR:-/tmp}/re-v010-macos-XXXXXX")"
trap 'rm -rf "$work"' EXIT
unzip -t "$archive" >"$work/unzip.log"
ditto -x -k "$archive" "$work/extracted"
app="$(find "$work/extracted" -maxdepth 1 -type d -name '*.app' -print -quit)"
if [ -z "$app" ]; then echo 'No .app bundle found in the candidate archive' >&2; exit 1; fi
executable="$app/Contents/MacOS/Reverse Everything"
if [ ! -x "$executable" ]; then
  executable="$(find "$app/Contents/MacOS" -maxdepth 1 -type f -perm +111 -print -quit)"
fi
if [ -z "$executable" ] || [ ! -x "$executable" ]; then echo 'macOS app executable not found' >&2; exit 1; fi
lipo -info "$executable" >"$work/lipo.log"
grep -q 'arm64' "$work/lipo.log"
test -s "$app/Contents/Resources/app.asar"
echo "macOS archive integrity, app layout and arm64 slice verified"
