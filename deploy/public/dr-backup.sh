#!/usr/bin/env bash
# Back up and restore everything a deployment cannot rebuild.
#
# Usage:
#   bash deploy/public/dr-backup.sh backup  --to DIR
#   bash deploy/public/dr-backup.sh restore --from DIR
#   bash deploy/public/dr-backup.sh verify  --from DIR
#   bash deploy/public/dr-backup.sh list    --to DIR
#
# The Runtime has its own `dsh-runtime backup`, which covers DSH_HOME only: it
# archives profiles, bundles and the selection, and deliberately excludes the
# pnpm store and installed versions because those are reinstallable. It knows
# nothing about the workspace, the Chromium profile, the Gateway's SQLite data,
# the Provider state, or the secrets directory, and those are the parts a
# deployment cannot recreate from the registry.
#
# This script is the deployment-level counterpart. It stops the stack, archives
# each of the six stores, and writes a manifest that a restore can check itself
# against. It is deliberately boring: tar, sha256sum, and a JSON manifest.
#
# What it will not do:
#
#   - It will not run while the stack is up. SQLite and Chromium both tolerate a
#     copy badly: a torn database passes a checksum and fails a login.
#   - It will not restore over a non-empty target. Restoring onto live data is
#     how a rollback becomes a second outage.
#   - It will not touch Traefik, DNS, or the Compose files. Those come from the
#     deployment checkout, not from this archive.
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."

compose_files=(-f compose.yml)
if [[ -f deploy/public/compose.core.yml && ${WORKSTATION_SHAPE:-full} == core ]]; then
  compose_files+=(-f deploy/public/compose.core.yml)
fi
compose() { docker compose --env-file .env.public "${compose_files[@]}" "$@"; }

die() { printf 'dr-backup: %s\n' "$*" >&2; exit 1; }
note() { printf '%s\n' "$*"; }

# The six stores, in the order a restore wants them: secrets first, because a
# restored database is useless without the key that decrypts the TOTP seed.
#
#   secrets        .workstation/secrets  (host directory, not a volume)
#   auth-data      Gateway SQLite: account, passkeys, sessions, audit
#   dsh-home       DSH profiles, bundles, selection, approved scripts
#   workspace      the operator's files and registered workspaces
#   browser-profile Chromium's persistent profile
#   provider-state Provider leases and recordings
stores=(secrets auth-data dsh-home workspace browser-profile provider-state)

# Volume names carry the Compose project prefix, which is the directory name
# unless `name:` overrides it. `compose.yml` sets `name: dsh-workstation`, so the
# volumes are stable regardless of where the checkout lives.
volume_for() {
  case $1 in
    secrets) printf '' ;;                       # a bind mount, handled separately
    *) printf 'dsh-workstation_%s' "$1" ;;
  esac
}

need_stack_stopped() {
  local running
  running="$(compose ps --services --status running 2>/dev/null | sort | paste -sd' ' - || true)"
  [[ -z $running ]] || die "the stack is still running (${running}); stop it first with: docker compose --env-file .env.public stop"
}

state_dir() { sed -n 's/^WORKSTATION_STATE=//p' .env.public 2>/dev/null | tail -1; }

# A single image to run tar in. Any image the deployment already has works; the
# Runtime is the one guaranteed to be pinned and present.
helper_image() {
  local image
  image="$(sed -n 's/^WORKSTATION_RUNTIME_IMAGE=//p' .env.public 2>/dev/null | tail -1)"
  [[ -n $image ]] || image=dsh-workstation-runtime:0.2.6
  printf '%s' "$image"
}

# Archives a named volume as uid/gid-preserving tar on stdout. `--numeric-owner`
# matters: the Runtime runs as uid 1000 and the restored files must come back as
# uid 1000, not as whoever happened to run the restore.
archive_volume() {
  local volume=$1 image=$2
  docker run --rm --network none --user 0:0 --entrypoint tar \
    -v "${volume}:/data:ro" "$image" --numeric-owner -C /data -cf - . 
}

archive_dir() {
  local dir=$1 image=$2
  docker run --rm --network none --user 0:0 --entrypoint tar \
    -v "${dir}:/data:ro" "$image" --numeric-owner -C /data -cf - .
}

sha256_of() { sha256sum "$1" | awk '{ print $1 }'; }

cmd_backup() {
  local to=
  while (( $# )); do
    case $1 in
      --to) to=${2:-}; shift 2 ;;
      *) die "unknown option: $1" ;;
    esac
  done
  [[ -n $to ]] || die 'usage: dr-backup.sh backup --to DIR'
  [[ -f .env.public ]] || die 'no .env.public; run deploy/public/init.sh first'
  need_stack_stopped

  local image stamp
  image="$(helper_image)"
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  mkdir -p "$to"
  local work
  work="$(mktemp -d "$to/.dr.XXXXXXXX")"
  trap 'rm -rf -- "$work"' EXIT

  local state
  state="$(state_dir)"
  [[ -n $state ]] || die 'WORKSTATION_STATE is not recorded in .env.public'

  local -a entries=()
  for store in "${stores[@]}"; do
    local out="$work/${store}.tar"
    if [[ $store == secrets ]]; then
      [[ -d $state/secrets ]] || die "no secrets directory at ${state}/secrets"
      archive_dir "$PWD/$state/secrets" "$image" > "$out" || die "could not archive ${state}/secrets"
    else
      local volume
      volume="$(volume_for "$store")"
      docker volume inspect "$volume" >/dev/null 2>&1 || die "no volume named ${volume}"
      archive_volume "$volume" "$image" > "$out" || die "could not archive ${volume}"
    fi
    entries+=("$store")
    note "archived ${store} ($(du -h "$out" | awk '{ print $1 }'))"
  done

  # The manifest is what makes a restore self-checking: it records the digest of
  # each archive and the versions that produced them, so a mismatched restore is
  # refused instead of half-applied.
  {
    printf '{\n'
    printf '  "format": 1,\n'
    printf '  "created": "%s",\n' "$stamp"
    printf '  "domain": "%s",\n' "$(sed -n 's/^WORKSTATION_DOMAIN=//p' .env.public | tail -1)"
    printf '  "runtimeImage": "%s",\n' "$image"
    printf '  "dshVersion": "%s",\n' "$(compose exec -T runtime dsh-runtime status 2>/dev/null | sed -n 's/^Active: //p' || true)"
    printf '  "archives": {\n'
    local sep=
    for store in "${entries[@]}"; do
      printf '%s    "%s": {"sha256": "%s", "bytes": %s}' \
        "$sep" "$store" "$(sha256_of "$work/${store}.tar")" "$(stat -c %s "$work/${store}.tar")"
      sep=$',\n'
    done
    printf '\n  }\n}\n'
  } > "$work/manifest.json"

  local final="$to/dr-$stamp"
  mv -- "$work" "$final"
  trap - EXIT
  chmod -R go-rwx "$final"
  note ''
  note "Backup written to $final"
  note "Move it off this host. It contains the TOTP encryption key, the Gateway"
  note "database, and the Provider credential: anyone holding it can sign in."
}

cmd_verify() {
  local from=
  while (( $# )); do
    case $1 in
      --from) from=${2:-}; shift 2 ;;
      *) die "unknown option: $1" ;;
    esac
  done
  [[ -n $from ]] || die 'usage: dr-backup.sh verify --from DIR'
  [[ -f $from/manifest.json ]] || die "no manifest at $from/manifest.json"

  local failures=0
  local store digest
  while read -r store digest; do
    local file="$from/${store}.tar"
    if [[ ! -f $file ]]; then
      printf 'FAIL  %s is missing\n' "$store" >&2
      failures=$((failures + 1))
      continue
    fi
    if [[ $(sha256_of "$file") == "$digest" ]]; then
      printf 'ok    %s\n' "$store"
    else
      printf 'FAIL  %s does not match its recorded digest\n' "$store" >&2
      failures=$((failures + 1))
    fi
  done < <(node -e '
    const m = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))
    for (const [name, entry] of Object.entries(m.archives)) console.log(name, entry.sha256)
  ' "$from/manifest.json")

  # A tarball can match its digest and still be unusable, so list each one too.
  for store in $(node -e '
    const m = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))
    console.log(Object.keys(m.archives).join(" "))
  ' "$from/manifest.json"); do
    if tar -tf "$from/${store}.tar" >/dev/null 2>&1; then
      printf 'ok    %s is a readable archive\n' "$store"
    else
      printf 'FAIL  %s is not a readable archive\n' "$store" >&2
      failures=$((failures + 1))
    fi
  done

  (( failures == 0 )) || die "${failures} verification failure(s)"
  note ''
  note 'Every archive matches the manifest.'
}

cmd_restore() {
  local from=
  while (( $# )); do
    case $1 in
      --from) from=${2:-}; shift 2 ;;
      *) die "unknown option: $1" ;;
    esac
  done
  [[ -n $from ]] || die 'usage: dr-backup.sh restore --from DIR'
  [[ -f .env.public ]] || die 'no .env.public; run deploy/public/init.sh first'
  need_stack_stopped

  cmd_verify --from "$from"

  local image state
  image="$(helper_image)"
  state="$(state_dir)"

  # Refuse to write into a target that already holds data. Overwriting live
  # state is how a rollback turns into a second outage; an operator who really
  # means it can move the old directory aside first.
  local volume
  volume="$(volume_for auth-data)"
  if docker volume inspect "$volume" >/dev/null 2>&1; then
    local existing
    existing="$(docker run --rm --network none --user 0:0 --entrypoint sh \
      -v "${volume}:/data:ro" "$image" -c 'ls -A /data 2>/dev/null | head -1' || true)"
    [[ -z $existing ]] || die "the auth-data volume is not empty; move it aside before restoring"
  fi

  # The secrets directory is a host path, so the operator has to decide about it.
  if [[ -d $state/secrets ]] && [[ -n $(ls -A "$state/secrets" 2>/dev/null | head -1) ]]; then
    die "${state}/secrets already holds files; move it aside before restoring"
  fi

  for store in "${stores[@]}"; do
    if [[ $store == secrets ]]; then
      mkdir -p "$state/secrets"
      tar --numeric-owner -xpf "$from/${store}.tar" -C "$state/secrets" ||
        die "could not restore ${state}/secrets"
      chmod 0700 "$state/secrets"
    else
      volume="$(volume_for "$store")"
      docker volume create "$volume" >/dev/null
      docker run --rm --network none --user 0:0 --entrypoint tar \
        -v "${volume}:/data" -v "$from/${store}.tar:/archive.tar:ro" "$image" \
        --numeric-owner -C /data -xpf /archive.tar || die "could not restore ${volume}"
    fi
    note "restored ${store}"
  done

  note ''
  note 'Restore complete. Before starting the stack:'
  note '  - confirm .env.public holds the same WORKSTATION_DOMAIN the backup was taken with;'
  note '    Passkeys are bound to it and will not work under a different one'
  note '  - start the stack and check the Runtime selects the recorded DSH version'
  note '  - sign in with TOTP and with a Passkey; both must work on the restored data'
}

cmd_list() {
  local to=
  while (( $# )); do
    case $1 in
      --to) to=${2:-}; shift 2 ;;
      *) die "unknown option: $1" ;;
    esac
  done
  [[ -n $to ]] || die 'usage: dr-backup.sh list --to DIR'
  [[ -d $to ]] || die "no such directory: $to"
  local found=0 dir
  for dir in "$to"/dr-*; do
    [[ -d $dir ]] || continue
    found=1
    printf '%s  %s\n' "$(basename "$dir")" \
      "$(node -e 'const m=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"));console.log(m.created+"  dsh "+m.dshVersion+"  "+Object.keys(m.archives).length+" stores")' "$dir/manifest.json" 2>/dev/null || echo 'unreadable manifest')"
  done
  (( found )) || note 'no backups in this directory'
}

command=${1:-}
[[ -n $command ]] || die 'usage: dr-backup.sh {backup --to DIR | restore --from DIR | verify --from DIR | list --to DIR}'
shift
case $command in
  backup) cmd_backup "$@" ;;
  restore) cmd_restore "$@" ;;
  verify) cmd_verify "$@" ;;
  list) cmd_list "$@" ;;
  *) die "unknown command: $command" ;;
esac
