#!/usr/bin/env bash
# First run on a fresh DSH_HOME.
#
# The image names no DSH version, so a fresh volume must wait for the operator's
# choice instead of installing one. This harness proves the parts that make that
# usable: the Runtime reports healthy while it waits, the console's provision
# request installs and starts DSH, and DSH_INITIAL_VERSION still short-circuits
# the wait for an unattended deployment.
#
# It runs the real `dsh-runtime` and the real maintenance supervisor. Only the
# DSH Web launcher is replaced, through the DSH_RUNTIME_LIB seam the Runtime
# already uses to locate its helper modules: a real DSH boot needs a container,
# and managed-web forks that module with an IPC channel.
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
repo="$(cd -- .. && pwd)"
work="$(mktemp -d /tmp/dsh-runtime-first-run.XXXXXXXX)"
pid=
cleanup() {
  if [[ -n $pid ]]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT

stubs="$work/bin"
mkdir -p "$stubs"
printf 'fixture\n' > "$work/maintenance-secret"
chmod 0600 "$work/maintenance-secret"
port=18$(( (RANDOM % 900) + 100 ))

# The Runtime loads its helper modules from here. The real ones are copied so
# import.meta.url resolves inside this directory, and web.mjs is replaced with a
# supervisor-compatible stand-in.
librt="$work/librt"
mkdir -p "$librt"
cp "$repo/runtime/compat.mjs" "$repo/runtime/state.mjs" \
  "$repo/runtime/maintenance.mjs" "$repo/runtime/managed-web.mjs" "$librt/"
cat > "$librt/web.mjs" <<'LAUNCHER'
// Stand-in for web.mjs. managed-web forks this module with an IPC channel and
// waits for "ready"; the readiness probe is skipped because it needs a real DSH.
import { writeFileSync } from 'node:fs'

if (process.argv[2] === 'probe') process.exit(0)
if (process.argv[2] === 'health') process.exit(0)
if (process.env.DSH_TEST_WEB_READY) {
  writeFileSync(process.env.DSH_TEST_WEB_READY, '1\n')
}
if (typeof process.send === 'function') process.send('ready')
setInterval(() => {}, 1000)
LAUNCHER

pass() { printf 'first-run %s: %s\n' "$1" "$2"; }
fail() { printf 'first-run %s FAILED: %s\n' "$1" "$2" >&2; exit 1; }

fresh_home() {
  local home=$1
  mkdir -p "$home/runtime/versions" "$home/profiles/web" "$work/run"
  printf '%s\n' "$home"
}

await() {
  local path=$1 attempt
  for ((attempt = 0; attempt < 150; attempt++)); do
    [[ -e $path ]] && return 0
    sleep 0.1
  done
  return 1
}

# A stub pnpm materialises plausible version directories, so the transaction
# logic runs without downloading DSH.
cat > "$stubs/pnpm" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
if [[ ${1:-} == --version ]]; then printf '11.29.0\n'; exit 0; fi
if [[ ${1:-} == view ]]; then
  if [[ ${*: -1} == dist-tags ]]; then printf '{"latest":"0.2.2-rc.5"}\n'; else printf '["0.2.2-rc.1","0.2.2-rc.5"]\n'; fi
  exit 0
fi
dir=
pkg=
while [[ $# -gt 0 ]]; do
  case $1 in
    --dir) dir=$2; shift 2 ;;
    @deepseek-ai/dsh@*) pkg=${1#@deepseek-ai/dsh@}; shift ;;
    *) shift ;;
  esac
done
[[ -n $dir && -n $pkg ]] || exit 2
mkdir -p "$dir/node_modules/.bin" "$dir/node_modules/@deepseek-ai/dsh"
printf '{"name":"@deepseek-ai/dsh","version":"%s","engines":{"node":">=24.9.0"}}\n' "$pkg" \
  > "$dir/node_modules/@deepseek-ai/dsh/package.json"
printf '{"name":"dsh-workstation-runtime","private":true,"dependencies":{"@deepseek-ai/dsh":"%s"}}\n' "$pkg" > "$dir/package.json"
cat > "$dir/node_modules/.bin/dsh" <<CLI
#!/usr/bin/env bash
if [[ \${1:-} == --version ]]; then printf '%s\n' '$pkg'; else printf 'dsh $pkg\n'; fi
CLI
chmod +x "$dir/node_modules/.bin/dsh"
STUB
chmod +x "$stubs/pnpm"

runtime="$repo/runtime/dsh-runtime"
# usage: run_cmd HOME [ENV=VAL ...] -- ARGS...
run_cmd() {
  local home=$1
  shift
  local envs=()
  while [[ $# -gt 0 && $1 != -- ]]; do envs+=("$1"); shift; done
  [[ ${1:-} == -- ]] && shift
  DSH_HOME="$home" DSH_RUNTIME_LIB="$librt" DSH_RUNTIME_RUN="$work/run" \
  DSH_RUNTIME_BIN="$runtime" DSH_BACKUP_DIR="$work/backup" \
  WORKSTATION_RUNTIME_IMAGE="sha256:drill-local" \
  MAINTENANCE_ADDR="127.0.0.1:$port" MAINTENANCE_SECRET="$work/maintenance-secret" \
  npm_config_store_dir="$home/pnpm/store" \
  DSH_BIND_IP=127.0.0.1 DSH_BIND_PORT="$((port + 1000))" \
  DSH_PUBLIC_ORIGIN="http://127.0.0.1:$((port + 1000))" \
  PATH="$stubs:$PATH" env "${envs[@]}" "$@"
}

# --- 1. no version anywhere: the Runtime waits and stays healthy -------------
one="$(fresh_home "$work/home-one")"
ready="$work/web-ready"
run_cmd "$one" DSH_TEST_WEB_READY="$ready" -- bash "$runtime" serve > "$work/serve.log" 2>&1 &
pid=$!
await "$work/run/setup-pending" || fail serve "the setup marker was never written: $(cat "$work/serve.log")"
run_cmd "$one" -- bash "$runtime" health > "$work/health.log" 2>&1 ||
  fail health "health failed while waiting for a version: $(cat "$work/health.log")"
grep -q 'setup pending' "$work/health.log" || fail health 'health did not report the setup state'
[[ ! -s $one/runtime/selection ]] || fail serve 'a version was selected without an operator choice'
[[ -z $(ls -A "$one/runtime/versions" 2>/dev/null) ]] || fail serve 'a version was installed without an operator choice'
pass serve 'a fresh volume waits for a choice and reports healthy while it waits'

# --- 2. the console's provision request installs and starts DSH --------------
secret="$(cat "$work/maintenance-secret")"
provision() {
  curl -sS --max-time 120 -X POST -H "Authorization: Bearer $secret" -H 'Content-Type: application/json' \
    -d "{\"action\":\"provision\",\"args\":{\"version\":\"$1\"}}" "http://127.0.0.1:$port/"
}
response="$(provision 0.2.2-rc.5)"
grep -q '"ok":true' <<<"$response" ||
  fail start "the console could not provision a version: $response
--- supervisor output ---
$(tail -40 "$work/serve.log" 2>/dev/null)"
await "$ready" || fail start "DSH Web did not start after the version was chosen
--- supervisor output ---
$(tail -40 "$work/serve.log" 2>/dev/null)"
[[ ! -e $work/run/setup-pending ]] || fail start 'the setup marker survived the choice'
[[ $(run_cmd "$one" -- bash "$runtime" status | sed -n 's/^Active: //p') == 0.2.2-rc.5 ]] ||
  fail start 'the chosen version did not become active'
# The choice is made once; a second provision must be refused rather than
# silently switching a running deployment.
second="$(provision 0.2.2-rc.1)"
grep -q 'VERSION_ACTIVE' <<<"$second" || fail start "a second provision was accepted: $second"
# A value that is not an exact version is refused at the listener boundary.
response="$(provision '^0.2.2-rc.1')"
grep -q 'INVALID_VERSION' <<<"$response" || fail start "a range was not refused: $response"
pass start 'the console installed the chosen version, started DSH and refused a second choice'

kill "$pid" 2>/dev/null || true
wait "$pid" 2>/dev/null || true
pid=

# --- 3. DSH_INITIAL_VERSION still short-circuits the wait --------------------
# An unattended deployment must not depend on someone opening the console.
two="$(fresh_home "$work/home-two")"
ready2="$work/web-ready-2"
run_cmd "$two" DSH_INITIAL_VERSION=0.2.2-rc.1 DSH_TEST_WEB_READY="$ready2" -- \
  bash "$runtime" serve > "$work/serve3.log" 2>&1 &
pid=$!
await "$ready2" || fail unattended "an initial version did not start DSH: $(tail -20 "$work/serve3.log")"
[[ ! -e $work/run/setup-pending ]] || fail unattended 'DSH_INITIAL_VERSION still waited for a choice'
[[ $(run_cmd "$two" -- bash "$runtime" status | sed -n 's/^Active: //p') == 0.2.2-rc.1 ]] ||
  fail unattended 'DSH_INITIAL_VERSION did not leave the requested version active'
pass unattended 'DSH_INITIAL_VERSION installs a version without waiting for a choice'

printf 'first-run OK: fresh volumes wait, health stays ready, a provision starts DSH, and DSH_INITIAL_VERSION still works\n'
