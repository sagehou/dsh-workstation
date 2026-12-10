#!/usr/bin/env bash
# Tests for deploy/public/dr-backup.sh.
#
# The script archives six stores and restores them, which needs Docker and a real
# deployment. What can be tested without either is the part that decides whether
# an operation is allowed at all: refusing to run against a live stack, refusing
# to restore over existing data, and refusing an archive whose digest moved.
# Those are the failures that turn a restore into a second outage, so they are
# asserted here with a stub docker.
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."

script=deploy/public/dr-backup.sh
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

failures=0
pass() { printf 'ok   %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1" >&2; failures=$((failures + 1)); }
contains() {
  case $3 in *"$2"*) pass "$1" ;; *) fail "$1: missing [$2] in: $3" ;; esac
}
not_contains() {
  case $3 in *"$2"*) fail "$1: unexpected [$2]" ;; *) pass "$1" ;; esac
}

# --- a stub docker that records what it was asked to do ----------------------
mkdir -p "$work/bin"
cat > "$work/bin/docker" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
log=${STUB_LOG:-/dev/null}
printf '%s\n' "$*" >> "$log"
case ${1:-} in
  compose)
    # The real call is `compose --env-file … -f … ps --services …`, so the
    # subcommand is not $1. Find it rather than assuming a position.
    shift
    sub=
    for arg in "$@"; do
      case $arg in
        ps|exec|run|stop|logs) sub=$arg; break ;;
      esac
    done
    case $sub in
      ps) cat "${STUB_RUNNING_FILE:-/dev/null}" 2>/dev/null || true ;;
      exec) exit "${STUB_EXEC_STATUS:-0}" ;;
      *) exit 0 ;;
    esac
    ;;
  volume)
    shift
    case ${1:-} in
      inspect) exit "${STUB_VOLUME_STATUS:-0}" ;;
      create) exit 0 ;;
    esac
    ;;
  run)
    # The script uses `run` for two things: tar (which must produce output) and
    # `sh -c ls -A` to test whether a volume is empty. STUB_VOLUME_EMPTY says
    # which answer the emptiness probe gives.
    case "$*" in
      *'--entrypoint sh'*)
        [[ ${STUB_VOLUME_EMPTY:-1} == 1 ]] || printf 'something\n'
        ;;
      *) printf 'STUBBED-ARCHIVE-CONTENT\n' ;;
    esac
    ;;
  *) exit 0 ;;
esac
STUB
chmod +x "$work/bin/docker"

# A deployment-shaped directory: .env.public, a state dir with secrets, and the
# script at the same relative path it expects.
setup_deployment() {
  local root=$1
  mkdir -p "$root/deploy/public" "$root/.workstation/secrets" "$root/backups"
  cp "$script" "$root/deploy/public/dr-backup.sh"
  printf 'WORKSTATION_STATE=.workstation\nWORKSTATION_DOMAIN=workstation.test\nWORKSTATION_RUNTIME_IMAGE=dsh-workstation-runtime:test\n' \
    > "$root/.env.public"
  printf 'secret\n' > "$root/.workstation/secrets/auth-key"
}

run_script() {
  local root=$1
  shift
  local code_file="$work/code"
  # The stub's answer for "is the stack running" comes from a file rather than
  # the environment: a `VAR=value run_script` prefix is not reliably visible
  # inside the command substitution that performs the run.
  printf '%s' "${STUB_RUNNING:-}" > "$work/.stub-running"
  out=$(cd "$root" && PATH="$work/bin:$PATH" STUB_LOG="${STUB_LOG:-/dev/null}" \
    STUB_RUNNING_FILE="$work/.stub-running" \
    STUB_VOLUME_STATUS="${STUB_VOLUME_STATUS:-0}" \
    STUB_EXEC_STATUS="${STUB_EXEC_STATUS:-0}" STUB_VOLUME_EMPTY="${STUB_VOLUME_EMPTY:-1}" \
    bash deploy/public/dr-backup.sh "$@" 2>&1; printf '%s' $? > "$code_file")
  status=$(cat "$code_file")
  rm -f "$code_file"
}

# --- 1. backup refuses while the stack is running ---------------------------
root="$work/running"
setup_deployment "$root"
STUB_RUNNING='gateway runtime browser' run_script "$root" backup --to "$root/backups"
contains 'backup refuses a running stack' 'still running' "$out"
if [[ $status != 0 ]]; then pass 'a running stack exits non-zero'; else fail 'a running stack exited zero'; fi

# --- 2. backup requires --to ------------------------------------------------
root="$work/noarg"
setup_deployment "$root"
run_script "$root" backup
contains 'backup names the missing --to' 'usage: dr-backup.sh backup --to DIR' "$out"

# --- 3. backup requires .env.public ----------------------------------------
root="$work/noenv"
mkdir -p "$root/deploy/public"
cp "$script" "$root/deploy/public/dr-backup.sh"
run_script "$root" backup --to "$root/backups"
contains 'backup refuses without .env.public' 'no .env.public' "$out"

# --- 4. a store with no volume is refused, not skipped ---------------------
root="$work/novolume"
setup_deployment "$root"
STUB_VOLUME_STATUS=1 run_script "$root" backup --to "$root/backups"
contains 'a missing volume is reported' 'no volume named' "$out"
if [[ $status != 0 ]]; then pass 'a missing volume exits non-zero'; else fail 'a missing volume exited zero'; fi

# --- 5. restore refuses over existing data --------------------------------
root="$work/occupied"
setup_deployment "$root"
printf 'existing\n' > "$root/.workstation/secrets/password"
# Build a plausible backup directory so restore reaches the occupancy check.
# The archives must be real tarballs: `verify` lists each one, so a placeholder
# would be reported as unreadable and hide the assertion being tested.
mkdir -p "$root/backups/dr-x" "$work/tar-src"
printf 'placeholder\n' > "$work/tar-src/entry"
for store in secrets auth-data dsh-home workspace browser-profile provider-state; do
  tar -C "$work/tar-src" -cf "$root/backups/dr-x/$store.tar" .
done
{
  printf '{"format":1,"created":"20260101T000000Z","domain":"workstation.test","runtimeImage":"x","dshVersion":"0.2.2-rc.5","archives":{'
  sep=
  for store in secrets auth-data dsh-home workspace browser-profile provider-state; do
    printf '%s"%s":{"sha256":"%s","bytes":1}' "$sep" "$store" "$(sha256sum "$root/backups/dr-x/$store.tar" | awk '{print $1}')"
    sep=,
  done
  printf '}}\n'
} > "$root/backups/dr-x/manifest.json"

run_script "$root" restore --from "$root/backups/dr-x"
contains 'restore refuses existing secrets' 'already holds files' "$out"
if [[ $status != 0 ]]; then pass 'restore over data exits non-zero'; else fail 'restore over data exited zero'; fi

# --- 6. verify catches a tampered archive ---------------------------------
root="$work/tampered"
setup_deployment "$root"
cp -r "$work/occupied/backups/dr-x" "$root/backups/"
rm -f "$root/.workstation/secrets/password"
printf 'tampered' >> "$root/backups/dr-x/auth-data.tar"
run_script "$root" verify --from "$root/backups/dr-x"
contains 'a changed archive is reported' 'does not match its recorded digest' "$out"
if [[ $status != 0 ]]; then pass 'a tampered archive exits non-zero'; else fail 'a tampered archive exited zero'; fi

# --- 7. verify accepts an intact backup ----------------------------------
root="$work/intact"
setup_deployment "$root"
cp -r "$work/occupied/backups/dr-x" "$root/backups/"
rm -f "$root/.workstation/secrets/password"
run_script "$root" verify --from "$root/backups/dr-x"
contains 'an intact backup verifies' 'Every archive matches the manifest' "$out"

# --- 8. list reports what is there ---------------------------------------
root="$work/listing"
setup_deployment "$root"
cp -r "$work/occupied/backups/dr-x" "$root/backups/"
run_script "$root" list --to "$root/backups"
contains 'list names the backup' 'dr-x' "$out"

# --- 9. the script never prints a secret ---------------------------------
# It archives the secrets directory and must not echo its contents.
root="$work/nosecret"
setup_deployment "$root"
printf 'totp-encryption-key-VALUE\n' > "$root/.workstation/secrets/totp"
STUB_RUNNING='' run_script "$root" backup --to "$root/backups"
not_contains 'the backup output does not print secret contents' 'totp-encryption-key-VALUE' "$out"

# --- result --------------------------------------------------------------
if (( failures )); then
  printf '\n%s dr-backup assertion(s) failed\n' "$failures" >&2
  exit 1
fi
printf '\ndr-backup: all assertions passed\n'
