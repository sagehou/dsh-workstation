#!/usr/bin/env bash
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
cd -- "$(dirname -- "$0")/../.."

proxy=dsh-workstation-ci-proxy
edge=dsh-workstation-ci-traefik
# Derive every address from the same configuration the initializer uses, so CI
# exercises the real derivation instead of asserting copies of the defaults.
derived="$(bash deploy/network.sh derive)"
eval "$derived"
edge_dir="$(mktemp -d)"
state="$PWD/.workstation"
# The version matrix lives in deploy/public/traefik-matrix.env. This script
# refuses versions that are not pinned there, so a CI job cannot test a
# floating tag by accident.
traefik_version="${WORKSTATION_CI_TRAEFIK_VERSION:-$(bash deploy/public/traefik-image.sh --default)}"
traefik_image="$(bash deploy/public/traefik-image.sh "$traefik_version")"
echo "Traefik under test: $traefik_version ($traefik_image)"
# `--first-run` runs the same bootstrap and edge, then stops after proving the
# console's first-run path: a fresh DSH_HOME asks for a version and starts DSH
# once one is chosen. An empty initial version is what makes the Runtime wait.
first_run=false
case ${1:-} in
  --first-run) first_run=true ;;
  '') ;;
  *) echo "usage: bash deploy/public/ci.sh [--first-run]" >&2; exit 2 ;;
esac
if [[ $first_run == true ]]; then
  export CI_DSH_INITIAL_VERSION=''
else
  unset CI_DSH_INITIAL_VERSION
fi
compose_files=(-f compose.yml -f deploy/public/compose.ci.yml)
compose() { docker compose --env-file .env.public "${compose_files[@]}" "$@"; }
check() {
  # CI_UPGRADE_TARGET carries the version the upgrade phases must move to, so the
  # expected result is the pair this run actually installed rather than a literal
  # in the browser probe.
  docker run --rm --ipc=host --network host --add-host workstation.test:127.0.0.1 \
    -e CI_EDGE_SPKI -e NODE_EXTRA_CA_CERTS=/ci-edge.pem -e CI_UPGRADE_TARGET \
    -v "$edge_dir/cert.pem:/ci-edge.pem:ro" \
    -v "$PWD/deploy/public:/m0/public:ro" -v "$state/ci-state:/ci-state" \
    -v "$PWD/evidence/ui:/ci-ui" \
    workstation-ci-viewer node /m0/public/check.mjs "$1"
}
# The browser image changed base (Selkies 2.3 is a Rust binary and the image no
# longer carries Nginx). Two things this repository mounts into it depend on
# that layout, so assert them by name rather than discovering it as a mysterious
# downstream failure: the custom init/service directories must exist, and the
# CDP relay's interpreter must be present.
browser_layout() {
  compose exec -T browser sh -ec '
    for dir in /custom-cont-init.d /custom-services.d; do
      test -d "$dir" || { echo "missing $dir" >&2; exit 1; }
    done
    command -v python3 >/dev/null || { echo "missing python3 for the CDP relay" >&2; exit 1; }
    command -v curl >/dev/null || { echo "missing curl for the healthcheck" >&2; exit 1; }
  '
}
curlhere() { curl -sS --max-time 10 --resolve workstation.test:443:127.0.0.1 --cacert "$edge_dir/cert.pem" "$@"; }
expect_status() {
  local wanted="$1" observed
  shift
  observed="$(curlhere -o /dev/null -w '%{http_code}' "$@")"
  if [[ $observed != "$wanted" ]]; then
    printf 'Expected HTTPS %s, received %s for %s\n' "$wanted" "$observed" "${@: -1}" >&2
    return 1
  fi
}
cleanup() {
  if (( $? != 0 )); then
    docker logs --tail=30 "$edge" 2>&1 || true
    if [[ -f .env.public ]]; then
      compose logs --no-color --tail=25 gateway runtime browser || true
    fi
  fi
  docker rm -f "$edge" >/dev/null 2>&1 || true
  if [[ -f .env.public ]]; then compose down --volumes --remove-orphans || true; fi
  if [[ -n ${restore_volume:-} ]]; then
    docker volume rm "$restore_volume" dsh-workstation_auth-data >/dev/null 2>&1 || true
  fi
  docker network rm "$proxy" >/dev/null 2>&1 || true
  rm -rf -- "$edge_dir"
}
trap cleanup EXIT

# The CI proxy network must leave room for the edge's static address, or Docker
# can hand it out first and the edge fails with "Address already in use". Both
# values come from the derivation so this fixture cannot collide with a custom
# workstation plan.
docker network create --subnet "$WORKSTATION_CI_PROXY_SUBNET" \
  --ip-range "$WORKSTATION_CI_PROXY_IP_RANGE" "$proxy" >/dev/null
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -subj '/CN=workstation.test' \
  -addext 'subjectAltName=DNS:workstation.test' -keyout "$edge_dir/key.pem" -out "$edge_dir/cert.pem" 2>/dev/null
chmod 0444 "$edge_dir/cert.pem"
cat > "$edge_dir/test-certificate.yml" <<'TLS'
tls:
  certificates:
    - certFile: /dynamic/cert.pem
      keyFile: /dynamic/key.pem
TLS
docker run -d --name "$edge" --network "$proxy" --ip "$WORKSTATION_CI_PROXY_EDGE_IP" \
  --user "$(id -u):$(id -g)" --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  -p 127.0.0.1:80:8080 -p 127.0.0.1:443:8443 \
  --mount "type=bind,src=$edge_dir,dst=/dynamic,readonly" \
  "$traefik_image" \
  --entrypoints.http.address=:8080 \
  --entrypoints.http.http.redirections.entrypoint.to=:443 \
  --entrypoints.http.http.redirections.entrypoint.scheme=https \
  --entrypoints.websecure.address=:8443 \
  --providers.file.directory=/dynamic >/dev/null
# CI mode selects how the Workstation images are obtained.
#
#   build   (default) build them from this checkout. Proves the source builds.
#   release pull the digests recorded in deploy/public/images.env. Proves the
#           published references actually pull and run the full stack, which is
#           the claim #10 makes and cannot be checked by building locally.
ci_image_mode="${WORKSTATION_CI_IMAGE_MODE:-build}"
case $ci_image_mode in
  build) WORKSTATION_TRAEFIK_RESOLVER='' bash deploy/public/init.sh workstation.test "$proxy" "$edge" ;;
  release)
    WORKSTATION_TRAEFIK_RESOLVER='' bash deploy/public/init.sh workstation.test "$proxy" "$edge" --release ||
      { echo 'the release initializer refused the recorded digests' >&2; exit 1; }
    # Refuse to continue if any reference is not pinned: a tag here would mean
    # the experiment proves nothing about immutable deployment.
    while IFS='=' read -r name reference; do
      [[ $reference == *'@sha256:'* ]] || { echo "$name is not pinned: $reference" >&2; exit 1; }
    done < <(for key in RUNTIME GATEWAY; do
      printf '%s=%s\n' "$key" "$(sed -n "s/^WORKSTATION_${key}_IMAGE=//p" .env.public)"
    done)
    echo "Pulling published digests:"
    compose pull --quiet gateway runtime browser
    ;;
  *) echo "Unknown WORKSTATION_CI_IMAGE_MODE: $ci_image_mode" >&2; exit 1 ;;
esac
mkdir -m 0700 "$state/ci-state" "$state/fixture"
chmod 0755 "$state/fixture"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -subj '/CN=fixture.test' \
  -addext 'subjectAltName=DNS:fixture.test' -keyout "$state/fixture/key.pem" -out "$state/fixture/cert.pem" 2>/dev/null
chmod 0444 "$state"/fixture/*.pem
spki() { openssl x509 -in "$1" -pubkey -noout | openssl pkey -pubin -outform DER | openssl dgst -sha256 -binary | openssl base64 -A; }
export CI_EDGE_SPKI="$(spki "$edge_dir/cert.pem")"
export CI_FIXTURE_SPKI="$(spki "$state/fixture/cert.pem")"
# Pin this test's browser origin to its own fixture. Release checkouts may
# still need an explicit MCP opt-in.
if [[ $ci_image_mode == release ]]; then export WORKSTATION_BROWSER_MCP=1; fi
export BROWSER_TOOL_ORIGINS=https://fixture.test
export WORKSTATION_CI_STATE="$state/ci-state"

compose config -q
services="$(docker compose --env-file .env.public -f compose.yml config --services | sort | paste -sd ' ')"
[[ $services == 'browser gateway runtime' ]] || { echo "Unexpected full service set: $services" >&2; exit 1; }
if [[ $ci_image_mode == build ]]; then
  compose build gateway runtime
else
  echo 'Skipping the image build: this leg runs the published digests.'
fi
# A COPY whose destination ends in `/` applies --chmod to the directory as well
# as to the files. A 0644 there made /usr/local/lib/dsh-runtime unenterable, so
# the published image could not find its own modules while a locally built one
# sometimes appeared to work. Assert the runtime can reach them as its own user,
# in both modes, before the stack is started.
runtime_image="$(sed -n 's/^WORKSTATION_RUNTIME_IMAGE=//p' .env.public)"
[[ -n $runtime_image ]] || { echo 'the initializer wrote no runtime image' >&2; exit 1; }
docker run --rm --entrypoint sh "$runtime_image" -c '
  for path in /usr/local/lib/dsh-runtime /usr/local/lib/dsh-runtime/compat.mjs \
              /usr/local/lib/dsh-runtime/state.mjs /usr/local/lib/dsh-runtime/web.mjs; do
    test -e "$path" || { echo "missing: $path" >&2; exit 1; }
  done
  test -x /usr/local/lib/dsh-runtime ||
    { echo "/usr/local/lib/dsh-runtime is not enterable by $(id -un)" >&2; exit 1; }
  test -r /usr/local/lib/dsh-runtime/compat.mjs ||
    { echo "compat.mjs is not readable by $(id -un)" >&2; exit 1; }
' || { echo "the runtime image $runtime_image cannot read its own modules" >&2; exit 1; }
echo "Runtime image can read its modules as its own user: $runtime_image"

docker build --target probe -t workstation-ci-viewer -f prototypes/m0/browser/Dockerfile prototypes/m0/browser
node deploy/public/otp.mjs password > "$state/ci-state/password"
# Keep the bootstrap code valid for the short container startup.
if (( $(date +%s) % 30 > 20 )); then sleep "$((30 - $(date +%s) % 30 + 1))"; fi
node deploy/public/otp.mjs bootstrap | compose run --rm -T --no-deps gateway-admin bootstrap operator > "$state/ci-state/recovery"
viewer_user="$(docker run --rm --entrypoint sh workstation-ci-viewer -c 'printf "%s:%s" "$(id -u)" "$(id -g)"')"
sudo chown -R "$viewer_user" "$state/ci-state"
mkdir -p evidence/ui
sudo chown "$viewer_user" evidence/ui
# Bring the browser up first and check the layout the mounts depend on. Doing it
# before the full `--wait` means a missing directory is reported as itself
# rather than as whichever service happened to time out because of it.
compose up -d --no-build --wait --wait-timeout 180 browser
browser_layout
compose exec -T browser sh -ec 'test -S /run/workstation-cdp/cdp.sock' ||
  { echo 'the CDP relay did not create /run/workstation-cdp/cdp.sock; the Gateway cannot attach' >&2
    compose logs --no-color --tail=60 browser >&2 || true
    exit 1; }
# The socket existing is not the same as it answering: the relay proxies to
# 127.0.0.1:9222, and a Selkies release that changes when Chromium starts its
# DevTools listener leaves an open socket in front of nothing. Ask through it.
compose exec -T browser sh -ec '
  code=$(curl -sS -o /dev/null -w "%{http_code}" --max-time 5 \
    --unix-socket /run/workstation-cdp/cdp.sock http://localhost/json/version 2>&1 || true)
  test "$code" = "200" || {
    echo "the CDP socket answered [$code] instead of 200" >&2
    echo "--- does Chromium listen on 9222 directly? ---" >&2
    curl -sS -o /dev/null -w "direct 9222: %{http_code}\n" --max-time 5 http://127.0.0.1:9222/json/version 2>&1 || echo "direct 9222: refused" >&2
    exit 1
  }
'
compose up -d --no-build --wait --wait-timeout 360
docker network connect dsh-workstation_workstation "$edge"
install -m 0600 "$state/edge/routes.yml" "$edge_dir/.routes.tmp"
mv "$edge_dir/.routes.tmp" "$edge_dir/routes.yml"

if [[ $first_run == true ]]; then
  # Nothing has chosen a version, so the Runtime must be up and healthy but
  # serving no DSH. Both halves matter: without the health state the stack would
  # never finish starting, and without the missing launch URL the assertion
  # would pass on a stack that silently installed something anyway.
  compose exec -T runtime dsh-runtime health | grep -q 'setup pending' ||
    { echo 'the Runtime did not report the first-run setup state' >&2; exit 1; }
  if compose exec -T runtime sh -ec 'test -e /run/dsh-runtime/launch-url'; then
    echo 'DSH started on a fresh volume before any version was chosen' >&2
    exit 1
  fi
  if compose exec -T runtime sh -ec 'test -d /dsh-home/runtime/versions && test -n "$(ls -A /dsh-home/runtime/versions)"'; then
    echo 'a version was installed before any version was chosen' >&2
    exit 1
  fi
  echo 'First run: fresh volume waits, the Runtime stays healthy, and no DSH is serving'
  # Traefik reloads its file provider asynchronously, so the console route can
  # answer 404 for a moment after the routes file lands. Wait for it here, where
  # a timeout names the observed status, instead of retrying inside the browser
  # probe where the only symptom is an empty page.
  console_status=
  for _ in $(seq 1 30); do
    console_status="$(curlhere -o /dev/null -w '%{http_code}' -H 'Accept: text/html' https://workstation.test/mgmt || true)"
    [[ $console_status == 303 ]] && break
    sleep 2
  done
  [[ $console_status == 303 ]] ||
    { echo "the console route never redirected an anonymous visit (last status: ${console_status:-none})" >&2; exit 1; }
  echo 'First run: the edge redirects an anonymous console visit to the login page'
  if ! check first-run; then
    # Capture after the failure and before exiting: the cleanup trap runs on exit
    # and removes the containers that hold this evidence. Each capture tolerates
    # its own failure so set -e cannot skip the others.
    printf '%s\n' '--- runtime log after the first-run attempt ---' >&2
    compose logs --no-color --tail=200 runtime >&2 || true
    printf '%s\n' '--- runtime files after the first-run attempt ---' >&2
    compose exec -T runtime sh -c 'ls -la /dsh-home/runtime/versions 2>&1; echo "selection: $(cat /dsh-home/runtime/selection 2>/dev/null || echo none)"; test -e /run/dsh-runtime/launch-url && echo "launch: present" || echo "launch: absent"' >&2 || true
    exit 1
  fi
  compose exec -T runtime sh -ec 'test -s /run/dsh-runtime/launch-url' ||
    { echo 'no DSH launch URL after the first-run choice' >&2; exit 1; }
  echo 'First run: the console offered a version, installing it started DSH'
  exit 0
fi

running="$(compose ps --services --status running | sort | paste -sd ' ')"
[[ $running == 'browser fixture gateway runtime' ]] || { echo "Unexpected running services: $running" >&2; exit 1; }
echo "Full stack running: browser, gateway, runtime (+ CI fixture)"
for service in gateway runtime browser; do
  test -z "$(docker port "$(compose ps -q "$service")")"
done
networks="$(docker network ls --filter label=com.docker.compose.project=dsh-workstation --format '{{.Name}}' | sort)"
test "$networks" = dsh-workstation_workstation
docker inspect "$edge" "$(compose ps -q gateway)" "$(compose ps -q runtime)" \
  "$(compose ps -q browser)" |
  node --input-type=module -e '
    import assert from "node:assert/strict"
    import { readFileSync } from "node:fs"
    const containers = JSON.parse(readFileSync(0, "utf8"))
    const mounts = containers.flatMap(container =>
      container.Mounts.filter(mount => mount.Name === "dsh-workstation_cdp-socket")
        .map(mount => [container.Config.Labels["com.docker.compose.service"], mount.Destination, mount.RW])
    )
    assert.equal(mounts.length, 2)
    assert.deepEqual(Object.fromEntries(mounts.map(([service, path, writable]) => [service, [path, writable]])), {
      gateway: ["/run/workstation-cdp", false],
      browser: ["/run/workstation-cdp", true],
    })
    const workstation = "dsh-workstation_workstation"
    const proxy = process.argv[1]
    const networks = containers.map(container => Object.keys(container.NetworkSettings.Networks).sort())
    assert.deepEqual(networks, [[proxy, workstation], [proxy, workstation], [workstation], [workstation]])
    const oldAliases = ["provider", "dsh-workstation-runtime", "dsh-workstation-chromium"]
    for (const [index, container] of containers.slice(1).entries()) {
      const aliases = container.NetworkSettings.Networks[workstation].Aliases ?? []
      assert.ok(!aliases.includes(oldAliases[index]), `retired workstation alias ${oldAliases[index]}`)
    }
  ' "$proxy"
network_ip() { docker inspect --format "{{(index .NetworkSettings.Networks \"$2\").IPAddress}}" "$1"; }
browser_ip="$(network_ip "$(compose ps -q browser)" dsh-workstation_workstation)"
gateway_ip="$(network_ip "$(compose ps -q gateway)" "$proxy")"
compose exec -T runtime node - "$browser_ip" "$gateway_ip" "$WORKSTATION_PROVIDER_IP" <<'NET'
const assert = require('node:assert/strict')
const { lookup } = require('node:dns/promises')
const { request } = require('node:https')
const [browser, gateway, gatewayPeer] = process.argv.slice(2)
;(async () => {
  assert.equal((await lookup('browser')).address, browser)
  assert.equal((await lookup('gateway')).address, gatewayPeer)
  const origin = 'http://browser:3000'
  const document = await fetch(origin + '/browser/', { signal: AbortSignal.timeout(2000) })
  assert.equal(document.status, 200, 'Selkies HTML is reachable on the shared network')
  await document.body.cancel()
  // Selkies 2.3 enforces this itself: /api/tokens is registered as
  // Access::Master and the data socket requires a session token, so an
  // unauthenticated caller gets 401 whether or not anything sits in front of
  // it. A 403 with a proxy body would mean the old Nginx rule were still in
  // play; 2xx would mean the control plane is open.
  for (const [path, method] of [
    ['/browser/api/websockets', 'GET'], ['/browser/api/websockets/', 'GET'], ['/browser/api/tokens', 'POST'],
  ]) {
    const headers = { 'X-Forwarded-For': gatewayPeer }
    const response = await fetch(origin + path, { method, headers, signal: AbortSignal.timeout(2000) })
    assert.equal(response.status, 401, path + ' must refuse an unauthenticated caller')
    await response.body?.cancel()
  }
  for (const url of [
    `http://${browser}:8082/`,
    `http://${browser}:9222/json/version`,
    `http://${browser}:9223/json/version`,
    'http://gateway:9223/json/version',
    'http://gateway:8081/status',
    'http://gateway:8082/health',
    'http://gateway:8081/verify',
    `http://${gateway}:8081/verify`,
  ]) {
    await assert.rejects(fetch(url, { signal: AbortSignal.timeout(1200) }), url)
  }
  assert.equal((await fetch('http://gateway:8080/mcp')).status, 401)
  assert.equal((await fetch('http://gateway:8080/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover' }),
  })).status, 401, 'unauthenticated MCP version probe')
  console.log('Shared-network Selkies HTML works. HTTP and HTTPS reject direct input and token administration.')
})().catch(error => { console.error('Workstation network check failed:', error.message); process.exitCode = 1 })
NET
compose exec -T browser python3 - "$WORKSTATION_PROVIDER_IP" <<'NET'
import http.client
import socket
import sys

for port in (8081, 8082, 9223):
    try:
        connection = socket.create_connection((sys.argv[1], port), timeout=1)
    except OSError:
        continue
    with connection:
        raise SystemExit(f"Browser reached a private Gateway listener on port {port}")

connection = http.client.HTTPConnection("runtime", 8099, timeout=2)
try:
    connection.request("POST", "/", body="{}")
    response = connection.getresponse()
    if response.status != 401:
        raise SystemExit(f"Runtime maintenance answered {response.status} without a credential")
finally:
    connection.close()
NET
for address in "$browser_ip" "$gateway_ip" "$WORKSTATION_PROVIDER_IP"; do
  for port in 9222 9223; do
    if curl -s --noproxy '*' --connect-timeout 1 --max-time 2 -o /dev/null "http://$address:$port/json/version"; then
      echo 'Host reached a CDP listener' >&2
      exit 1
    fi
  done
done
echo 'CDP socket shared only by Browser and Gateway. CDP and control listeners stay private.'

test "$(curl -sS --max-time 10 --resolve workstation.test:80:127.0.0.1 -o /dev/null -w '%{redirect_url}' http://workstation.test/)" = 'https://workstation.test/'
expect_status 303 -H 'Accept: text/html' https://workstation.test/
expect_status 401 -H 'Accept: application/json' https://workstation.test/api/remote.mux
expect_status 401 --http1.1 -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' https://workstation.test/browser/api/websockets
expect_status 404 -X POST https://workstation.test/browser/api/tokens
echo 'TLS and ForwardAuth: HTTP redirects to HTTPS, documents to login, unauthenticated API/WebSocket denied, Selkies token API unrouted'
# The edge reaches DSH over verified internal TLS. DSH binds the concrete
# container IPv4 (DSH_BIND_IP), not loopback, so probe that address. Plain HTTP
# on the same port must fail, and the HTTPS chain must verify against the pinned
# Runtime CA.
compose exec -T runtime node --input-type=module -e '
  import assert from "node:assert/strict"
  import { readFileSync } from "node:fs"
  import { request } from "node:https"
  const bind = process.env.DSH_BIND_IP
  const port = Number(process.env.DSH_BIND_PORT ?? 3080)
  assert.match(bind ?? "", /^\d+\.\d+\.\d+\.\d+$/, "DSH_BIND_IP must be a concrete IPv4 address")
  const ca = readFileSync("/run/secrets/runtime_ca")

  // A plaintext request must not be served. A refused connection or a TLS
  // handshake error both count as refusal; what must not happen is a plain HTTP
  // response, so record any answer and assert on it below.
  let plaintext = null
  try {
    const response = await fetch(`http://${bind}:${port}/`, { redirect: "manual", signal: AbortSignal.timeout(4000) })
    await response.body?.cancel()
    plaintext = `HTTP ${response.status}`
  } catch {}
  assert.equal(plaintext, null, `plaintext HTTP was answered with ${plaintext} on the DSH listener`)

  const status = await new Promise((resolve, reject) => {
    request({ host: bind, port, path: "/", ca }, response => { response.resume(); resolve(response.statusCode) })
      .on("error", reject).end()
  })
  assert.equal(status, 401, "DSH must challenge unauthenticated requests over internal TLS")
  console.log(`DSH serves HTTPS with the pinned Runtime CA on ${bind}:${port} and does not answer plaintext`)
'
node deploy/public/edge-probe.mjs "$traefik_version" "$edge_dir/cert.pem" workstation.test:443


check gateway
console_drill=0
if [[ $ci_image_mode == release || ( $traefik_version == "$(bash deploy/public/traefik-image.sh --default)" && ${WORKSTATION_CI_SUBNETS:-default} == default ) ]]; then
  console_drill=1
  compose exec -T runtime mkdir -p /workspace/sidebar-initial /workspace/sidebar-upgraded
  check sidebar-initial
fi
compose stop gateway
restore_volume=dsh-workstation_ci-auth-restore
docker volume create "$restore_volume" >/dev/null
cat > "$state/gateway-restore.yml" <<'YAML'
volumes:
  auth-data:
    name: dsh-workstation_ci-auth-restore
    external: true
YAML
# The archive is created only while SQLite is stopped, and stays on the runner.
docker run --rm --network none --user 0:0 --entrypoint sh \
  -v dsh-workstation_auth-data:/source:ro -v "$restore_volume":/target \
  "$runtime_image" -ec '
    tar -C /source -cf /tmp/auth.tar .
    tar -C /target -xpf /tmp/auth.tar
  '
compose_files+=(-f "$state/gateway-restore.yml")
compose up -d --no-build --wait --wait-timeout 60 --force-recreate gateway
check restore

browser_id() {
  compose exec -T gateway node --input-type=module -e '
    const response = await fetch("http://127.0.0.1:9223/json/version", { signal: AbortSignal.timeout(2000) })
    if (!response.ok) process.exit(1)
    console.log(new URL((await response.json()).webSocketDebuggerUrl).pathname)
  '
}
profile_lock() {
  compose exec -T browser sh -c 'hostname; readlink /config/chromium/SingletonLock || true'
}
previous="$(browser_id)"
echo 'Chromium host and profile lock before replacement'
profile_lock
compose exec -T -u 1000:1000 browser touch /config/.ci-profile-witness
compose kill -s SIGKILL browser
compose up -d --no-build --force-recreate browser
current=''
started=$(date +%s)
for attempt in {1..90}; do
  current="$(browser_id 2>/dev/null || true)"
  if [[ -n $current && $current != "$previous" ]]; then break; fi
  sleep 2
done
printf 'New CDP instance after %ss (previous %s, current %s)\n' \
  "$(( $(date +%s) - started ))" "${previous:-none}" "${current:-none}"
if [[ -z $current || $current == "$previous" ]]; then
  echo 'No new CDP instance after recreation. Chromium host and profile lock:' >&2
  profile_lock >&2 || true
  browser_id >&2 || true
  # The version payload is what `browser_id` parses; print it whole so a Selkies
  # or Chromium change to its shape is visible instead of looking like a timeout.
  compose exec -T gateway sh -ec 'curl -sS --max-time 3 http://127.0.0.1:9223/json/version || true' >&2 || true
  compose exec -T browser sh -ec 'curl -sS --max-time 3 --unix-socket /run/workstation-cdp/cdp.sock http://localhost/json/version || true' >&2 || true
  exit 1
fi
compose exec -T browser test -f /config/.ci-profile-witness
# Chromium is reachable well before the Gateway can attach: Selkies 2.3 starts a
# compositor and a desktop first, and the Provider then has to reconnect through
# the relay. Waiting on both at once turns that ordering into a healthcheck
# timeout on the Gateway, so bring the browser up, wait for the socket to answer
# again, and only then start the Gateway.
compose up -d --no-build --wait --wait-timeout 180 browser
for attempt in {1..60}; do
  if compose exec -T gateway sh -ec 'curl -sS -o /dev/null --max-time 3 http://127.0.0.1:9223/json/version' 2>/dev/null; then break; fi
  sleep 2
done
compose up -d --no-build --wait --wait-timeout 180 gateway
echo 'Browser recreated. Gateway reached the new Chromium instance through the reused CDP socket volume.'
check browser

# The exclusive-handoff requirement (#4) at the real Selkies boundary. This is
# the case M0 recorded as Gate C: a pointer button pressed while HUMAN holds
# control, then authority moved to the Agent. Before the input gate, the
# release frame the page sent afterwards was dropped along with every other
# input frame, so the desktop spent the whole lease mid-drag.
gate_release() {
  compose exec -T -e PHASE="$1" gateway node --input-type=module -e '
    import assert from "node:assert/strict"
    import { readFile } from "node:fs/promises"
    const secret = (await readFile("/run/secrets/gate_control", "utf8")).trim()
    const gate = process.env.GATEWAY_BROWSER_UPSTREAM
    const call = (path, method = "POST") => fetch(gate + path, {
      method, headers: { Authorization: "Bearer " + secret }, signal: AbortSignal.timeout(8000),
    })
    if (process.env.PHASE === "status") {
      const response = await call("/status", "GET")
      assert.equal(response.status, 200, "the gate status endpoint is unreachable")
      const body = await response.json()
      assert.ok(["CLOSED", "OPEN", "RELEASING"].includes(body.state), "unexpected gate state " + body.state)
      // The shape must not depend on whether a page is attached: a probe that
    // reads .authority should get false, not undefined.
    assert.equal(typeof body.authority, "boolean", "gate status omitted authority")
    assert.equal(typeof body.permitted, "boolean", "gate status omitted permitted")
    console.log("gate state:", body.state, "authority:", body.authority, "permitted:", body.permitted)
      process.exit(0)
    }
    // No operator connection is live in CI, so the handover has nothing held to
    // release. What this proves is the control path the Provider depends on:
    // an authenticated handover succeeds and reports that it released, and an
    // unauthenticated one is refused. The held-input proof itself runs in
    // browser-gate/test against a fake Selkies that enforces the real ordering.
    const ok = await call("/handover")
    assert.equal(ok.status, 200, "authenticated handover was refused")
    assert.equal((await ok.json()).released, true, "handover did not report a release")
    const denied = await fetch(gate + "/handover", {
      method: "POST", headers: { Authorization: "Bearer " + "0".repeat(64) },
    })
    assert.equal(denied.status, 401, "the gate accepted an unauthenticated handover")
    console.log("input gate handover is authenticated and reports a completed release")
  '
}
gate_release status
gate_release handover
# The gate must be healthy after the handover it just performed.
compose up -d --no-build --wait --wait-timeout 60 gateway
check browser
echo 'Input gate verified: authenticated handover, refusal of unauthenticated, stack healthy after'

# Exercise the Browser Bundle after a Web upgrade on the default source leg
# and on the published images using their matching deployment checkout.
if [[ $console_drill == 1 ]]; then
  # The pair comes from the running Runtime, not from literals: the image's
  # initial version is what decides which upgrade this run actually performs.
  CI_DSH_FROM="$(compose exec -T runtime dsh-runtime status | sed -n 's/^Active: //p')"
  test -n "$CI_DSH_FROM"
  case "$CI_DSH_FROM" in
    0.2.2-rc.1) CI_UPGRADE_TARGET=0.2.2-rc.5 ;;
    *) CI_UPGRADE_TARGET=0.2.2-rc.1 ;;
  esac
  export CI_DSH_FROM CI_UPGRADE_TARGET
  echo "Upgrade drill pair: $CI_DSH_FROM -> $CI_UPGRADE_TARGET"
  # A disposable Profile pin states an engines range the candidate does not
  # satisfy. Compatibility is advisory now, so this must NOT block the upgrade:
  # the same probe that used to prove a refusal proves the switch still happens
  # and that the mismatch is reported rather than silently ignored.
  compose exec -T runtime sh -ec '
    dir=/dsh-home/profiles/drill-gate
    mkdir -p "$dir/node_modules/dsh-drill-pin"
    printf "%s" "{\"name\":\"drill-gate\",\"dependencies\":{\"dsh-drill-pin\":\"1.0.0\"}}" > "$dir/package.json"
    printf "%s" "lockfileVersion: 9" > "$dir/pnpm-lock.yaml"
    printf "%s" "{\"name\":\"dsh-drill-pin\",\"version\":\"1.0.0\",\"engines\":{\"dsh\":\"'"$CI_DSH_FROM"'\"}}" \
      > "$dir/node_modules/dsh-drill-pin/package.json"
  '
  # The compatibility report names the mismatch. `dsh-runtime compat` would take
  # the state lock the serving process holds, so call the module it wraps: same
  # check, no lock, and the stack keeps running for the console probe below.
  # A mismatch makes the check exit non-zero, which under pipefail would fail the
  # pipeline even when grep matched. Capture first, then assert on the text.
  compat_report="$(compose exec -T runtime node /usr/local/lib/dsh-runtime/compat.mjs check \
    --dsh-home /dsh-home --candidate "$CI_UPGRADE_TARGET" 2>&1 || true)"
  grep -q 'requires DSH' <<<"$compat_report" ||
    { printf 'the pinned engines range was not reported as a mismatch:\n%s\n' "$compat_report" >&2; exit 1; }
  compose exec -T runtime rm -rf /dsh-home/profiles/drill-gate
  compose exec -T runtime sh -ec '
    cd /dsh-home
    mkdir -p .agents/skills/restore-proof
    printf "%s\n" "---" "name: restore-proof" "description: Disposable restore fixture." "---" "Before upgrade." > .agents/skills/restore-proof/SKILL.md
    printf "\n# Compose restore fixture\n" >> profiles/web/cordis.patch.yml
    if ! grep -q "^[^#[:space:]]" profiles/web/cordis.patch.yml; then
      printf "[]\n" >> profiles/web/cordis.patch.yml
    fi
  '
  state_paths=(profiles/web/package.json profiles/web/pnpm-lock.yaml profiles/web/cordis.patch.yml .agents/skills/restore-proof/SKILL.md)
  compose exec -T -w /dsh-home runtime sha256sum "${state_paths[@]}" > "$edge_dir/before.sha256"
  runtime_id="$(compose ps -q runtime)"
  check upgrade
  test "$(compose ps -q runtime)" = "$runtime_id"
  compose exec -T runtime dsh-runtime status | grep -Fx "Active: $CI_UPGRADE_TARGET"
  check browser
  check sidebar-upgraded
  echo "Gateway upgraded DSH from $CI_DSH_FROM to $CI_UPGRADE_TARGET and the installed Browser Bundle served real MCP tools"
  check browser-handover
  compose up -d --no-build --force-recreate --wait --wait-timeout 60 gateway
  check recording-persistence
  compose exec -T runtime sh -ec '
    cd /dsh-home
    test "$(cat .agents/skills/restore-proof/SKILL.md | tail -n 1)" = "Before upgrade."
    printf "# Changed after upgrade\n" >> profiles/web/cordis.patch.yml
    rm .agents/skills/restore-proof/SKILL.md
  '
  check dsh-restore
  # The restore returned the pre-upgrade selection, which is the pair's FROM.
  compose exec -T runtime dsh-runtime status | grep -Fx "Active: $CI_DSH_FROM"
  compose exec -T -w /dsh-home runtime sha256sum -c < "$edge_dir/before.sha256"
  test "$(compose ps -q runtime)" = "$runtime_id"
  echo 'Runtime restored the recorded version, plugin manifest, lockfile, Cordis configuration and shared Skill in the same container'
fi
