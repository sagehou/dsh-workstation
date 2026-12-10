#!/usr/bin/env bash
# Tests for browser/selkies-guard.sh.
#
# Selkies 2.3 moved the direct-access refusal from the image's Nginx into its
# own route table, so the guard no longer rewrites configuration: it asserts
# that refusal at startup. These tests run it against a stub server that answers
# the two control routes, so each verdict is exercised without a container.
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."

guard=browser/selkies-guard.sh
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

failures=0
pass() { printf 'ok   %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1" >&2; failures=$((failures + 1)); }
contains() {
  case $3 in *"$2"*) pass "$1" ;; *) fail "$1: missing [$2]" ;; esac
}

# A stub that answers like Selkies 2.3 in secure mode. TOKENS_STATUS and
# SOCKET_STATUS let a case describe a weakened server without editing the stub.
cat > "$work/selkies.mjs" <<'STUB'
import { createServer } from 'node:http'
const tokensStatus = Number(process.env.TOKENS_STATUS)
const socketStatus = Number(process.env.SOCKET_STATUS)
const master = process.env.EXPECTED_MASTER
const server = createServer((req, res) => {
  if (req.url === '/api/health') { res.writeHead(200); res.end('ok'); return }
  let body = ''
  req.on('data', chunk => { body += chunk })
  req.on('end', () => {
    if (req.url === '/api/tokens' && req.method === 'POST') {
      const authorized = req.headers.authorization === 'Bearer ' + master
      // A correct server refuses without the master token and accepts with it.
      res.writeHead(authorized ? 200 : tokensStatus); res.end('{}'); return
    }
    if (req.url === '/api/websockets') { res.writeHead(socketStatus); res.end(''); return }
    res.writeHead(404); res.end()
  })
})
server.listen(Number(process.env.PORT), '127.0.0.1')
STUB

# Runs the guard against a stub with the given behaviour. `status` is set for
# the caller; the exit code cannot cross a command substitution, so it goes
# through a file.
out=""
status=0
run_guard() {
  local tokens=$1 socket=$2 master=$3 port=$4 code_file="$work/code"
  printf '%s\n' "${guard_master:-$master}" > "$work/master"
  PORT="$port" TOKENS_STATUS="$tokens" SOCKET_STATUS="$socket" EXPECTED_MASTER="$master" \
    node "$work/selkies.mjs" &
  local stub=$!
  sleep 0.6
  out=$(SELKIES_PORT="$port" FILE__SELKIES_MASTER_TOKEN="$work/master" \
    bash "$guard" 2>&1; printf '%s' $? > "$code_file")
  status=$(cat "$code_file")
  kill "$stub" 2>/dev/null || true
  wait "$stub" 2>/dev/null || true
}

master='ci-master-token-value'

# 1. A correct server: anonymous token POST 401, socket 401, master accepted.
run_guard 401 401 "$master" 18101
contains 'a correct server passes' 'control plane refuses unauthenticated' "$out"
if [[ $status == 0 ]]; then pass 'exit status is zero'; else fail "exit status is $status"; fi

# 2. An open control plane must fail the guard, not warn.
run_guard 200 401 "$master" 18102
contains 'an open token route is refused' 'accepted an unauthenticated caller' "$out"
if [[ $status != 0 ]]; then pass 'an open token route exits non-zero'; else fail 'an open token route exited zero'; fi

# 3. An open data socket must fail the guard.
run_guard 401 200 "$master" 18103
contains 'an open data socket is refused' 'accepted an unauthenticated handshake' "$out"
if [[ $status != 0 ]]; then pass 'an open data socket exits non-zero'; else fail 'an open data socket exited zero'; fi

# 4. A master token the server does not accept would make the browser
#    permanently view-only, so it must fail loudly. The stub answers 401 for any
#    token that is not the one it expects, which is what Selkies does with a
#    mismatched master token.
guard_master='a-different-token' run_guard 401 401 "$master" 18104
contains 'a rejected master token is reported' 'refused the master token' "$out"
if [[ $status != 0 ]]; then pass 'a rejected master token exits non-zero'; else fail 'a rejected master token exited zero'; fi

# 5. No master token at all: secure mode cannot be claimed.
out=$(FILE__SELKIES_MASTER_TOKEN= bash "$guard" 2>&1) || status=$?
contains 'a missing master token is reported' 'no readable master token' "$out"

# 6. The guard never prints the token it read.
out=$(SELKIES_PORT=18101 FILE__SELKIES_MASTER_TOKEN="$work/master" bash "$guard" 2>&1 || true)
case $out in
  *"$master"*) fail 'the guard printed the master token' ;;
  *) pass 'the guard does not print the master token' ;;
esac

if (( failures )); then
  printf '\n%s guard assertion(s) failed\n' "$failures" >&2
  exit 1
fi
printf '\nselkies-guard: all assertions passed\n'
