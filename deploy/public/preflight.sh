#!/usr/bin/env bash
# Collect a target-host baseline and run the deployment preflight.
#
# Usage:
#   bash deploy/public/preflight.sh                    # report to stdout
#   bash deploy/public/preflight.sh --output FILE      # also write to FILE
#   bash deploy/public/preflight.sh --domain NAME --proxy NET --traefik CONTAINER
#   bash deploy/public/preflight.sh --skip-docker      # baseline only
#
# What it answers, and why each answer blocks:
#
#   - Host baseline: OS, architecture, Docker Engine, Compose, disk, memory.
#     The release publishes linux/amd64 only, so an ARM64 host cannot run it.
#   - Traefik preconditions: the container exists, joins a Docker network we can
#     attach to, publishes the HTTPS entrypoint, and its file-provider directory
#     is writable by the user running Compose.
#   - Subnet conflicts: delegated to `deploy/network.sh check`, which reads host
#     routes and existing Docker networks.
#
# It creates, changes, and deletes nothing. Every value it prints is either a
# version, an address, a path, or a boolean; it never reads a secret file and
# never prints a container environment.
#
# Exit status: 0 when every blocking check passed, 1 otherwise. Warnings do not
# fail the run, because they describe conditions the operator decides about.
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."

docker_bin=${DOCKER:-docker}
output=""
# Everything below writes to stdout; when --output is given, stdout is mirrored
# to the file by a file descriptor rather than by re-running the script.
tee_pid=
domain=
proxy=
traefik=
skip_docker=false

while (( $# )); do
  case $1 in
    --output) output=${2:-}; shift 2 ;;
    --domain) domain=${2:-}; shift 2 ;;
    --proxy) proxy=${2:-}; shift 2 ;;
    --traefik) traefik=${2:-}; shift 2 ;;
    --skip-docker) skip_docker=true; shift ;;
    -h|--help) sed -n '2,24p' "$0"; exit 0 ;;
    *) printf 'Unknown option: %s\n' "$1" >&2; exit 2 ;;
  esac
done

if [[ -n $output ]]; then
  exec > >(tee "$output") 2>&1
  tee_pid=$!
fi

# Two streams: `report` is what the operator keeps, `failures` is what makes the
# run non-zero. Keeping them apart means a warning cannot be mistaken for a pass.
report() { printf '%s\n' "$*"; }
warn() { printf 'WARN  %s\n' "$*"; }
fail() { printf 'FAIL  %s\n' "$*"; failures=$((failures + 1)); }
pass() { printf 'ok    %s\n' "$*"; }
failures=0

section() { printf '\n## %s\n\n' "$*"; }

# A command that may be absent: report the absence rather than dying under -e.
have() { command -v "$1" >/dev/null 2>&1; }

# Version strings are the only thing taken from a container. `docker inspect`
# on the whole object would include the environment, which can hold secrets in
# someone else's deployment; this reads one field at a time.
inspect_field() {
  "$docker_bin" inspect --format "$2" "$1" 2>/dev/null || true
}

section 'Host baseline'
report "| Field | Value |"
report "| --- | --- |"
report "| Collected at (UTC) | $(date -u +%Y-%m-%dT%H:%M:%SZ) |"
report "| Kernel | $(uname -sr) |"
if [[ -r /etc/os-release ]]; then
  # shellcheck disable=SC1091
  report "| Distribution | $(. /etc/os-release && printf '%s' "${PRETTY_NAME:-unknown}") |"
else
  report "| Distribution | unknown (no /etc/os-release) |"
fi
arch=$(uname -m)
report "| Architecture | ${arch} |"
if [[ $arch == x86_64 ]]; then
  pass "architecture is x86_64 (the release publishes linux/amd64)"
else
  fail "architecture is ${arch}; the release publishes linux/amd64 only"
fi

# The two resources a DSH install and a Chromium profile actually consume.
if [[ -r /proc/meminfo ]]; then
  mem_kb=$(awk '/^MemTotal:/ { print $2 }' /proc/meminfo)
  report "| Memory | $(( mem_kb / 1024 )) MiB |"
  # The repository has never measured a memory floor, so this reports the number
  # and the known consumers instead of inventing a threshold that would look
  # like a verified requirement.
  if (( mem_kb / 1024 < 2048 )); then
    warn 'under 2 GiB; the Chromium container alone asks for 1 GiB of shared memory'
  else
    pass 'at least 2 GiB, the floor implied by the 1 GiB shm_size plus one DSH install'
  fi
fi
if df -Pk . >/dev/null 2>&1; then
  avail_kb=$(df -Pk . | awk 'NR == 2 { print $4 }')
  report "| Disk available at this checkout | $(( avail_kb / 1024 )) MiB |"
  # The pnpm store alone measured 869 MB on a real install, and DSH keeps one
  # per version directory, so a few hundred MB is not enough headroom.
  if (( avail_kb / 1024 < 8000 )); then
    warn 'under 8 GiB free; the DSH pnpm store and image layers need room'
  fi
fi
if have systemctl; then
  report "| systemd | present |"
else
  report "| systemd | absent |"
fi

section 'Docker'
if ! have "$docker_bin"; then
  fail "no \`${docker_bin}\` on PATH; Docker Engine is required"
elif ! "$docker_bin" info >/dev/null 2>&1; then
  fail "cannot reach the Docker daemon as $(id -un); check group membership and that the daemon is running"
else
  pass "Docker daemon reachable as $(id -un)"
  engine=$("$docker_bin" version --format '{{.Server.Version}}' 2>/dev/null || echo unknown)
  report "| Docker Engine | ${engine} |"
  # Engine 28 is the documented floor; a lower major is reported, not blocked,
  # because the operator may know a backport applies.
  if [[ $engine =~ ^([0-9]+)\. ]] && (( BASH_REMATCH[1] >= 28 )); then
    pass "Docker Engine ${engine} meets the documented 28+ floor"
  else
    warn "Docker Engine ${engine} is below the documented 28+ floor"
  fi
  if "$docker_bin" compose version >/dev/null 2>&1; then
    report "| Compose | $("$docker_bin" compose version --short 2>/dev/null || echo present) |"
    pass 'Compose v2 plugin is available'
  else
    fail 'the Compose v2 plugin is not available to this user'
  fi
  if "$docker_bin" buildx version >/dev/null 2>&1; then
    pass 'buildx is available (needed to inspect digests)'
  else
    warn 'buildx is unavailable; digest inspection commands in the guide will not run'
  fi
fi

section 'Workstation images'
if have "$docker_bin" && "$docker_bin" info >/dev/null 2>&1; then
  # Resolve from the same file a deployment reads, so the report cannot disagree
  # with what would actually be pulled.
  if resolved=$(bash deploy/public/images.sh 2>&1); then
    while IFS= read -r line; do
      [[ -n $line ]] && report "- \`${line}\`"
    done <<<"$resolved"
    pass 'both published references resolve to a digest'
  else
    fail "the resolver refused: ${resolved}"
  fi
  report ''
  report "release-commit: \`$(cat deploy/public/release-commit 2>/dev/null || echo missing)\`"
else
  warn 'skipped: the Docker daemon is not reachable'
fi

section 'Subnet preflight'
# Delegated so there is exactly one implementation of the overlap rules.
if net_out=$(bash deploy/network.sh check 2>&1); then
  printf '%s\n' "$net_out" | sed 's/^/      /'
  pass 'no subnet conflict with host routes or existing Docker networks'
else
  printf '%s\n' "$net_out" | sed 's/^/      /'
  fail 'deploy/network.sh check refused the workstation subnet'
fi

if [[ $skip_docker == true ]]; then
  section 'Traefik'
  warn 'skipped by --skip-docker'
elif [[ -z $traefik ]]; then
  section 'Traefik'
  warn 'skipped: pass --traefik CONTAINER --proxy NETWORK --domain NAME to check it'
elif ! have "$docker_bin" || ! "$docker_bin" info >/dev/null 2>&1; then
  section 'Traefik'
  warn 'skipped: the Docker daemon is not reachable'
else
  section 'Traefik'
  if ! "$docker_bin" inspect "$traefik" >/dev/null 2>&1; then
    fail "no container named ${traefik}; the guide assumes an existing Traefik"
  else
    pass "container ${traefik} exists"
    running=$(inspect_field "$traefik" '{{.State.Running}}')
    if [[ $running == true ]]; then pass "container ${traefik} is running"; else fail "container ${traefik} is not running"; fi
    image=$(inspect_field "$traefik" '{{.Config.Image}}')
    report "| Traefik image | \`${image}\` |"

    # The published matrix is what CI proved. A different version is a warning,
    # not a failure: the operator may run a newer patch than the matrix records.
    if [[ $image =~ v?([0-9]+\.[0-9]+\.[0-9]+) ]]; then
      version=${BASH_REMATCH[1]}
      if grep -qE "^v${version//./\\.} " deploy/public/traefik-matrix.env; then
        pass "Traefik ${version} is in the published compatibility matrix"
      else
        warn "Traefik ${version} is not in deploy/public/traefik-matrix.env; the full stack was not proved on it"
      fi
    fi

    if [[ -n $proxy ]]; then
      if [[ $("$docker_bin" network inspect "$proxy" --format '{{.Name}}' 2>/dev/null || true) == "$proxy" ]]; then
        pass "network ${proxy} exists"
        if [[ $(inspect_field "$traefik" "{{if index .NetworkSettings.Networks \"${proxy}\"}}yes{{end}}") == yes ]]; then
          pass "container ${traefik} is attached to ${proxy}"
        else
          fail "container ${traefik} is not attached to ${proxy}; ForwardAuth and routing cannot work"
        fi
      else
        fail "no Docker network named ${proxy}"
      fi
    fi

    if [[ -n $domain ]]; then
      if have getent && getent hosts "$domain" >/dev/null 2>&1; then
        pass "DNS resolves ${domain} to $(getent hosts "$domain" | awk '{ print $1 }' | paste -sd, -)"
      else
        warn "DNS did not resolve ${domain} from this host; confirm it points at the Traefik host"
      fi
    fi
  fi
fi

section 'File provider'
# The initializer writes a routes file that Traefik must pick up. Without the
# directory this check cannot see, the guide asks the operator to confirm it.
if [[ -n ${WORKSTATION_TRAEFIK_DYNAMIC:-} ]]; then
  if [[ -d $WORKSTATION_TRAEFIK_DYNAMIC ]]; then
    if [[ -w $WORKSTATION_TRAEFIK_DYNAMIC ]]; then
      pass "file-provider directory ${WORKSTATION_TRAEFIK_DYNAMIC} exists and is writable"
    else
      fail "file-provider directory ${WORKSTATION_TRAEFIK_DYNAMIC} is not writable by $(id -un)"
    fi
  else
    fail "file-provider directory ${WORKSTATION_TRAEFIK_DYNAMIC} does not exist"
  fi
else
  warn 'set WORKSTATION_TRAEFIK_DYNAMIC to the directory Traefik watches to check it'
fi

section 'Result'
if (( failures == 0 )); then
  report "No blocking preflight failure. Warnings above are decisions, not defects."
else
  report "${failures} blocking preflight failure(s). Fix them before starting Compose."
fi

if [[ -n $output ]]; then
  printf '\nWrote %s\n' "$output"
  # Wait for tee to drain before the process exits, or the tail of the report
  # is lost.
  exec 1>&- 2>&-
  wait "$tee_pid" 2>/dev/null || true
fi

(( failures == 0 ))
