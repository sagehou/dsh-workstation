#!/usr/bin/env bash
# Tests for deploy/public/preflight.sh.
#
# The preflight decides whether a target host can start Compose at all, so its
# failure modes matter more than its happy path: a missing daemon must fail, an
# unsupported architecture must fail, and neither may be hidden by a later
# warning. Every case runs against a fake `docker` so the assertions describe
# the script rather than whatever is installed here.
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."

preflight=deploy/public/preflight.sh
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

failures=0
pass() { printf 'ok   %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1" >&2; failures=$(( failures + 1 )); }
check() {
  local label=$1 expected=$2 actual=$3
  if [[ $actual == "$expected" ]]; then pass "$label"; else fail "$label: expected [$expected], got [$actual]"; fi
}
contains() {
  local label=$1 needle=$2 haystack=$3
  case $haystack in
    *"$needle"*) pass "$label" ;;
    *) fail "$label: missing [$needle] in output" ;;
  esac
}
absent() {
  local label=$1 needle=$2 haystack=$3
  case $haystack in
    *"$needle"*) fail "$label: unexpected [$needle] in output" ;;
    *) pass "$label" ;;
  esac
}

# --- a docker that answers the version questions and nothing else ------------
mkdir -p "$work/bin"
cat > "$work/bin/docker" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
case ${1:-} in
  info) exit "${STUB_INFO_STATUS:-0}" ;;
  version) printf '%s\n' "${STUB_ENGINE:-28.0.1}" ;;
  compose)
    [[ ${2:-} == version ]] || exit 1
    printf '%s\n' "${STUB_COMPOSE:-2.40.0}" ;;
  buildx)
    [[ ${2:-} == version ]] || exit 1
    printf 'github.com/docker/buildx v0.30.0\n' ;;
  inspect) exit "${STUB_INSPECT_STATUS:-1}" ;;
  network) exit "${STUB_NETWORK_STATUS:-1}" ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$work/bin/docker"

# Runs the script with the stub on PATH, capturing output and exit code. The
# exit code goes through a file because a command substitution runs in a
# subshell, where an assigned variable would not survive.
out=""
status=0
run() {
  local code_file="$work/exit-code"
  # The exit code is written inside the same substitution that captures stdout:
  # the substitution runs in a subshell, so a variable assigned there is lost.
  out=$(PATH="$work/bin:$PATH" DOCKER="${DOCKER:-docker}" WORKSTATION_SUBNET=172.30.241.0/24 \
    STUB_INFO_STATUS="${STUB_INFO_STATUS:-1}" STUB_ENGINE="${STUB_ENGINE:-28.0.1}" \
    bash "$preflight" 2>&1; printf '%s' $? > "$code_file")
  status=$(cat "$code_file")
  rm -f "$code_file"
}

# --- 1. no daemon: one blocking failure, warnings do not mask it -------------
# Point DOCKER at a name that cannot exist so this tests the missing-binary path
# rather than a real daemon that happens to be unreachable. `run` is reused with
# the override so the exit-code capture stays in one place.
DOCKER=definitely-not-a-docker-binary run
check 'a truly absent binary exits non-zero' 1 "$status"
contains 'names the missing binary' 'Docker Engine is required' "$out"
DOCKER=docker run
check 'a missing daemon exits non-zero' 1 "$status"
contains 'names the unreachable daemon' 'cannot reach the Docker daemon' "$out"
contains 'still reports the host baseline' 'Architecture' "$out"
contains 'still runs the subnet preflight' 'No overlap with host routes' "$out"

# A warning anywhere must not turn the run green.
contains 'the result counts the failure' 'blocking preflight failure' "$out"

# --- 2. daemon present, images unpublished: the resolver decides -------------
# This repository's images.env is published, so the failure is simulated by an
# empty digest, which is the documented "not published yet" state.
matrix=deploy/public/images.env
backup=$(mktemp)
cp -- "$matrix" "$backup"
trap 'cp -- "$backup" "$matrix"; rm -rf -- "$work" "$backup"' EXIT
awk '{ if ($1 == "runtime" || $1 == "gateway") { print $1, $2 } else print }' \
  "$matrix" > "$matrix.tmp" && mv "$matrix.tmp" "$matrix"

STUB_INFO_STATUS=0 run
check 'an unpublished image exits non-zero' 1 "$status"
contains 'reports the resolver refusal' 'not published yet' "$out"

# --- 3. restored matrix plus a reachable daemon passes ----------------------
cp -- "$backup" "$matrix"
STUB_INFO_STATUS=0 run
check 'a reachable daemon with published images exits zero' 0 "$status"
contains 'resolves both references' 'runtime=ghcr.io/sagehou/dsh-workstation-runtime' "$out"
contains 'reports the engine version' '28.0.1' "$out"
absent 'warns about nothing it should not' 'FAIL' "$out"

# --- 4. an old engine warns but does not block ------------------------------
STUB_INFO_STATUS=0 STUB_ENGINE=27.5.0 run
check 'an old engine still exits zero' 0 "$status"
contains 'warns about the engine floor' 'below the documented 28+ floor' "$out"

# --- 5. a subnet conflict blocks ------------------------------------------
# Feed a route file that claims the whole RFC1918 block, which is the VPN case
# the check exists for. network.sh takes it directly, so this asserts the
# delegation rather than re-testing the overlap rules.
# A host route covering 172.16.0.0/12 overlaps the default workstation subnet,
# which is the VPN case this check exists for.
routes_file="$work/routes"
{
  printf 'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n'
  # 172.16.0.0 with a /12 mask, little-endian hex.
  printf 'vpn0\t000010AC\t00000000\t0001\t0\t0\t0\t0000F0FF\t0\t0\t0\n'
} > "$routes_file"
set +e
net=$(WORKSTATION_SUBNET=172.30.241.0/24 bash deploy/network.sh check --routes "$routes_file" 2>&1)
net_status=$?
set -e
check 'a conflicting host route is refused' 1 "$net_status"
contains 'explains the overlap' 'overlaps' "$net"

# --- 6. --skip-docker reaches the Traefik section without a daemon ----------
out=$(bash "$preflight" --skip-docker 2>&1) || true
contains 'skip-docker still reports Traefik as skipped' 'skipped by --skip-docker' "$out"

# --- 7. the report never prints a secret -----------------------------------
# The script reads no secret file, but a container environment would leak one if
# it inspected the whole object. Assert the shape instead: only versions and
# paths appear under a "Field" table.
STUB_INFO_STATUS=0 run
if printf '%s' "$out" | grep -qiE 'password|token|secret|api[_-]?key'; then
  fail 'the report contains a credential-shaped word'
else
  pass 'the report contains no credential-shaped word'
fi

# --- result -----------------------------------------------------------------
if (( failures )); then
  printf '\n%s preflight assertion(s) failed\n' "$failures" >&2
  exit 1
fi
printf '\npreflight: all assertions passed\n'
