#!/usr/bin/env bash
# Clean-install smoke for the exact Linux candidate packages produced by the evidence collector.
set -euo pipefail

if [ "$#" -ne 3 ]; then
  echo "Usage: smoke-linux-candidate.sh <cli.tgz> <server.tar.gz> <skill.zip>" >&2
  exit 2
fi
cli="$1"
server="$2"
skill="$3"
version="$(node scripts/release-atomic.mjs version --root .)"
work="$(mktemp -d "${TMPDIR:-/tmp}/re-v010-linux-XXXXXX")"
server_pid=""
cleanup() {
  if [ -n "$server_pid" ]; then kill -- -"$server_pid" 2>/dev/null || true; fi
  rm -rf "$work"
}
trap cleanup EXIT

npm install -g "$cli" --no-audit --no-fund
cli_version="$(reverse-everything --version)"
node -e 'const value=JSON.parse(process.argv[1]);if(value.version!==process.argv[2])process.exit(1)' "$cli_version" "$version"
reverse-everything --help >/dev/null

mkdir -p "$work/server" "$work/skill" "$work/data"
tar -xzf "$server" -C "$work/server"
test -s "$work/server/server/scripts/ghidra-analyze-headless.mjs"
cmp scripts/ghidra-analyze-headless.mjs "$work/server/server/scripts/ghidra-analyze-headless.mjs"
unzip -q "$skill" -d "$work/skill"
(
  cd "$work/server/server"
  npm ci --omit=dev --no-audit --no-fund
)
setsid env RE_DATA_DIR="$work/data" npm start >"$work/server.log" 2>&1 &
server_pid=$!
ready=0
for _ in $(seq 1 60); do
  if curl -fsS http://127.0.0.1:4173/api/health >/dev/null; then ready=1; break; fi
  sleep 1
done
if [ "$ready" != 1 ]; then cat "$work/server.log"; exit 1; fi
token="$(cat "$work/data/local-token")"
curl -fsS -H "Authorization: Bearer $token" http://127.0.0.1:4173/api/openapi.json \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const value=JSON.parse(s);if(value.info.version!==process.argv[1])process.exit(1)})' "$version"
curl -fsS -H "Authorization: Bearer $token" http://127.0.0.1:4173/api/demo/trace >/dev/null
RE_API_URL=http://127.0.0.1:4173 node "$work/skill/reverse-everything/scripts/check-environment.mjs" \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const value=JSON.parse(s);if(value.api?.ok!==true)process.exit(1)})'
RE_API_URL=http://127.0.0.1:4173 RE_DATA_DIR="$work/data" reverse-everything capabilities >/dev/null
echo "Linux clean CLI/server/Skill smoke passed for $version"
