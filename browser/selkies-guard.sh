#!/usr/bin/with-contenv bash
set -Eeuo pipefail

# Verify that direct access to the Selkies control plane is refused, then exit.
#
# Selkies 2.3 replaced the Python server with a single Rust executable that
# binds its own port: the image's Nginx is no longer in front of it, so the old
# approach of injecting a `return 403` into the Nginx site had nothing to
# rewrite and silently stopped applying. The protection moved into Selkies
# itself, and this script proves that it is actually in force rather than
# assuming it.
#
# What must hold, with the master token present in the container:
#
#   POST /api/tokens       -> 401 without the master token, 200/2xx with it
#   GET  /api/websockets   -> 401 without a session token
#
# The check runs inside the container against its own loopback, so it measures
# the process that will serve traffic, not a proxy in front of it. It fails the
# container start if any probe answers as though the caller were authorised:
# a deployment that cannot refuse an unauthenticated control request must not
# come up healthy.
#
# This is a startup assertion, not the enforcement mechanism. Enforcement is
# Selkies' route table (crates/selkies/src/http/routes.rs registers
# `/api/tokens` as Access::Master) plus the fact that the master token exists
# only in this container's secret file.

port=${SELKIES_PORT:-3000}
subfolder=${SUBFOLDER:-}
base="http://127.0.0.1:${port}"
if [[ -n $subfolder ]]; then
  base="${base}/${subfolder#/}"
  base="${base%/}"
fi

master_file=${FILE__SELKIES_MASTER_TOKEN:-}
probe() {
  # Prints the status code only. -o /dev/null: the body of a token-set call is
  # the live token table, which must never reach a log.
  curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "$@" 2>/dev/null || printf '000'
}

wait_ready() {
  local attempt
  for ((attempt = 1; attempt <= 60; attempt++)); do
    if [[ $(probe "${base}/api/health") == 2* ]]; then return 0; fi
    sleep 1
  done
  return 1
}

fail() {
  printf 'selkies-guard: %s\n' "$1" >&2
  exit 1
}

[[ -n $master_file && -r $master_file ]] ||
  fail "no readable master token at ${master_file:-<unset>}; secure mode cannot be proven"
[[ -s $master_file ]] || fail "the master token file ${master_file} is empty"

wait_ready || fail "Selkies did not answer ${base}/api/health within 60s"

# 1. Without any credential, replacing the token table must be refused. A 2xx
#    here would mean any container on the shared network could hand itself a
#    controller token and drive the desktop.
anonymous=$(probe -X POST "${base}/api/tokens" -d '{}')
case $anonymous in
  401) : ;;
  2*) fail "POST ${base}/api/tokens accepted an unauthenticated caller (${anonymous})" ;;
  *) fail "POST ${base}/api/tokens answered ${anonymous}; expected 401" ;;
esac

# 2. The data socket must refuse a handshake that offers no token.
socket=$(probe -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: d29ya3N0YXRpb24tcHJvYmU=' \
  "${base}/api/websockets")
case $socket in
  401|426) : ;;
  2*) fail "GET ${base}/api/websockets accepted an unauthenticated handshake (${socket})" ;;
  *) fail "GET ${base}/api/websockets answered ${socket}; expected 401" ;;
esac

# 3. The master token must still work, or every legitimate token provisioning
#    would fail and the browser would be permanently view-only. The body is an
#    empty table: this revokes anything a previous run left behind and asserts
#    the credential path in one request.
authorised=$(probe -X POST "${base}/api/tokens" \
  -H "Authorization: Bearer $(tr -d '\r\n' < "$master_file")" \
  -H 'Content-Type: application/json' -d '{}')
case $authorised in
  2*) : ;;
  *) fail "POST ${base}/api/tokens refused the master token (${authorised})" ;;
esac

printf 'selkies-guard: control plane refuses unauthenticated token and socket requests; master token accepted\n'
