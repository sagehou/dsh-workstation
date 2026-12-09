#!/usr/bin/env bash
# Transactional upgrade and matched-data-restore drill.
#
# The unit tests and runtime/test/e2e-upgrade.sh already prove the transaction
# logic in isolation. This drill proves the parts that only a real container
# can: that the Runtime image boots candidates, that volumes survive the
# switch, that a restored DSH_HOME serves again after recreation, and that a
# previous Runtime image can be brought back with the restored data.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
cd -- "$(dirname -- "$0")/.."
compose_file=( -f compose.preview.yml )
compose() { docker compose "${compose_file[@]}" "$@"; }
tool() { compose run --rm --no-deps -T maintenance "$@"; }
# The Runtime image ships bash, and these snippets use bash conditionals.
in_image() { compose run --rm --no-deps -T --entrypoint bash maintenance -ec "$1"; }
active() { tool status | sed -n 's/^Active: //p'; }
override=
trap 'compose down --volumes --remove-orphans; rm -f -- "$override"' EXIT

pass() { printf 'upgrade-drill %s: %s\n' "$1" "$2"; }
fail() { printf 'upgrade-drill %s FAILED: %s\n' "$1" "$2" >&2; exit 1; }
expect() { [[ $2 == "$3" ]] || fail "$1" "expected $3, got $2"; }

# FROM and TO are resolved from the running Runtime instead of being
# hardcoded: a drill that asserted literals would stop testing the switch
# the moment the image's initial version changed.
FROM=
TO=
INTERNAL=/dsh-home/profiles/web
# A synthetic Profile for the gate cases. DSH scans every directory under
# profiles/, so a separate one is enough to exercise the gate.
DSH_GATE_PROFILE=/dsh-home/profiles/drill-gate

# A hosted runner can still hold a previous run's project, and Docker then
# fails the static-IP attach with "Address already in use". That is host state,
# not the drill's subject, so clean first and retry the initial bring-up.
compose down --volumes --remove-orphans >/dev/null 2>&1 || true
attempt=1
until compose up -d --build --wait --wait-timeout 360; do
  attempt=$(( attempt + 1 ))
  (( attempt <= 3 )) || fail initial 'the preview did not come up after 3 attempts'
  printf 'upgrade-drill initial: retrying the stack bring-up (%s/3)\n' "$attempt" >&2
  compose down --volumes --remove-orphans >/dev/null 2>&1 || true
  sleep 5
done
node deploy/check-preview.mjs || fail initial 'the preview did not become ready'
first_image="$(docker inspect --format '{{.Image}}' "$(compose ps -q runtime)")"
first_container="$(compose ps -q runtime)"
FRESH_VERSION="$(active)"
[[ -n $FRESH_VERSION ]] || fail initial 'the Runtime reported no active version after bring-up'
FROM="$FRESH_VERSION"
case "$FROM" in
  0.2.2-rc.1) TO=0.2.2-rc.5 ;;
  *) TO=0.2.2-rc.1 ;;
esac
# Freeze the exact image so an image rollback can recreate without a rebuild.
docker tag "$first_image" dsh-workstation-runtime:rollback-drill
compose exec -T runtime sh -ec 'printf workspace-v1 > /workspace/.persistence'
pass initial 'preview ready; Runtime image captured for the image-rollback step'

# Use the M0 Bundle through the same Plugin Manager a user uses. Its harmless
# activation marker lives in /tmp, so each new container must activate it again.
compose stop runtime
compose run --rm --no-deps -T --entrypoint bash \
  -v "$PWD/prototypes/m0/runtime/fixture:/fixture:ro" maintenance -ec '
    source=/dsh-home/runtime/versions/'"$FROM"'/node_modules/.bin/dsh
    mkdir -p /dsh-home/local-bundles/dsh-m0-persistence-probe
    cp /fixture/* /dsh-home/local-bundles/dsh-m0-persistence-probe/
    "$source" plugin --profile web add --save-exact --ignore-scripts --ignore-workspace-root-check \
      link:/dsh-home/local-bundles/dsh-m0-persistence-probe
    printf "# workstation config witness\n[]\n" > /dsh-home/cordis.patch.yml
    user_skill=/dsh-home/skills/workstation-test-user
    shared_skill=/home/node/.agents/skills/workstation-test-shared
    project_skill=/workspace/.agents/skills/workstation-test-project
    for dir in "$user_skill" "$shared_skill" "$project_skill"; do
      mkdir -p "$dir"
      printf "%s\n" "---" "name: ${dir##*/}" "description: Disposable persistence fixture" "---" "Read the fixture." > "$dir/SKILL.md"
    done
  '
override="$(mktemp)"
cat > "$override" <<'YAML'
services:
  runtime:
    environment:
      M0_MOUNT_LOG: /tmp/ci-bundle-mounted
YAML
# Use the same project while adding an activation witness just for this drill.
compose_file+=(-f "$override")
compose up -d --no-build --wait --wait-timeout 360 runtime
compose exec -T runtime test -s /tmp/ci-bundle-mounted
workspace_out="$(node deploy/check-preview.mjs persistence)"
workspace_id="$(sed -n 's/^Workspace registration: //p' <<<"$workspace_out")"
[[ -n $workspace_id ]] || fail persistence 'no workspace was registered'
pass persistence 'registered the default workspace, mounted a Profile Bundle and read user/shared/project skills'

# 1. An installed Profile bundle that declares another DSH version is reported
#    but no longer blocks the switch: compatibility is advisory, so this step
#    proves the warning is emitted and the upgrade still completes.
#
#    The synthetic bundle goes in its own Profile so the real one is never
#    mutated: the readiness probe runs against live Profile data, and corrupting
#    it would make a failing probe look like a candidate defect.
GATE=$DSH_GATE_PROFILE
in_image '
  mkdir -p '"$GATE"'/node_modules/dsh-drill-pin
  printf %s "{\"name\":\"drill-gate\",\"version\":\"1.0.0\",\"private\":true,\"dependencies\":{\"dsh-drill-pin\":\"1.0.0\"}}" \
    > '"$GATE"'/package.json
  printf %s "lockfileVersion: 9" > '"$GATE"'/pnpm-lock.yaml
  printf %s "{\"name\":\"dsh-drill-pin\",\"version\":\"1.0.0\",\"engines\":{\"dsh\":\"'"$FROM"'\"}}" \
    > '"$GATE"'/node_modules/dsh-drill-pin/package.json
'
# Remove the candidate if an earlier drill left it installed, so this step starts
# from "active FROM, TO not installed".
in_image 'rm -rf /dsh-home/runtime/versions/'"$TO"
compose stop runtime
tool upgrade "$TO" >/tmp/pinned.log 2>&1 ||
  fail compat "a bundle pinning another DSH still blocked the upgrade: $(cat /tmp/pinned.log)"
grep -q "requires DSH $FROM" /tmp/pinned.log || fail compat "the mismatch was not reported: $(cat /tmp/pinned.log)"
grep -q 'warning:' /tmp/pinned.log || fail compat "the mismatch was not a warning: $(cat /tmp/pinned.log)"
expect compat "$(active)" "$TO"
# Return to FROM so the remaining steps start from the documented state.
tool rollback >/tmp/warn-rollback.log 2>&1 || fail compat "the pointer rollback failed: $(cat /tmp/warn-rollback.log)"
expect compat "$(active)" "$FROM"
pass compat "a bundle pinning $FROM warned but no longer blocked $TO"

# 2. Unapproved Profile lifecycle scripts block by exact package identity.
in_image '
  rm -rf '"$GATE"'/node_modules/dsh-drill-pin
  printf %s "{\"name\":\"drill-gate\",\"version\":\"1.0.0\",\"private\":true,\"dependencies\":{\"native-drill\":\"1.0.0\"}}" \
    > '"$GATE"'/package.json
  mkdir -p '"$GATE"'/node_modules/native-drill
  printf %s "{\"name\":\"native-drill\",\"version\":\"1.0.0\",\"scripts\":{\"postinstall\":\"node-gyp rebuild\"}}" \
    > '"$GATE"'/node_modules/native-drill/package.json
'
tool upgrade "$TO" >/tmp/scripts.log 2>&1 && fail scripts 'an unapproved postinstall did not block the upgrade'
grep -q 'native-drill@1.0.0 declares postinstall' /tmp/scripts.log || fail scripts "unexpected refusal: $(cat /tmp/scripts.log)"
expect scripts "$(active)" "$FROM"
pass scripts 'an unapproved postinstall blocked the switch by package name'

# 3. Approving exactly that package version clears the gate. The synthetic
#    Profile is then removed, so the real upgrade and its readiness probe run
#    against the real Profile only.
tool approve native-drill@1.0.0 >/tmp/approve.log 2>&1 || fail approve "approval failed: $(cat /tmp/approve.log)"
if tool approve 'native-drill@^1.0.0' >/dev/null 2>&1; then
  fail approve 'a semver range was accepted as an approval'
fi
if tool approve 'native-drill@1.0.0extra' >/dev/null 2>&1; then
  fail approve 'a suffixed version was accepted as an approval'
fi
tool compat "$TO" >/tmp/compat.log 2>&1 || fail approve "the approval did not clear the gate: $(cat /tmp/compat.log)"
grep -q '0 unapproved' /tmp/compat.log || fail approve 'the gate still reported an unapproved script'
in_image 'rm -rf '"$GATE"
pass approve 'an exact package@version approval cleared the gate; a range and a suffix were refused'

# 3b. The real upgrade runs against the real Profile.
upgrade_out="$(tool upgrade "$TO" 2>&1)" || fail upgrade "the approved upgrade failed: $upgrade_out"
expect upgrade "$(active)" "$TO"
backup_id="$(printf '%s\n' "$upgrade_out" | sed -n 's/^Backup id: //p')"
[[ -n $backup_id ]] || fail upgrade "no backup id was recorded: $upgrade_out"
printf '%s\n' "$upgrade_out" | grep -q '^Manifest: .*\.json' || fail upgrade 'no manifest was written'
pass upgrade "switched to $TO with backup $backup_id"

# 4. The backup carries matched metadata: Runtime image, DSH version, checksum.
tool backups | grep -q "$backup_id" || fail backup 'the backup is not listed'
in_image '
  node -e "
    const m = JSON.parse(require(\"node:fs\").readFileSync(\"/backup/dsh-home.'"$backup_id"'.json\", \"utf8\"))
    if (!m.runtime.image || m.runtime.image === \"unpinned\") throw Error(\"no runtime image\")
    if (!m.runtime.manager || !m.runtime.web) throw Error(\"no runtime file digests\")
    if (m.runtime.uid !== 1000) throw Error(\"unexpected runtime uid \" + m.runtime.uid)
    if (m.dsh.active !== \"'"$FROM"'\") throw Error(\"wrong pre-upgrade version: \" + m.dsh.active)
    if (!m.archiveSha256 || !m.archiveSize) throw Error(\"no archive checksum\")
    if (m.format !== 1) throw Error(\"unexpected format\")
  "
' || fail backup 'the manifest is missing the image, the pre-upgrade version or the checksum'
# 4a. The archive must exclude the reinstallable caches. Measured on a real
#     install the pnpm store was 869 MB and inflated the archive to 223 MB,
#     while the actual Profile data was 40 KB.
in_image '
  tar -tzf /backup/dsh-home.'"$backup_id"'.tgz > /tmp/contents
  ! grep -qx "./runtime/" /tmp/contents || { echo "./runtime must be excluded" >&2; exit 1; }
  ! grep -q "^./pnpm/" /tmp/contents || { echo "./pnpm must be excluded" >&2; exit 1; }
  grep -q "^./profiles/" /tmp/contents || { echo "./profiles must be included" >&2; exit 1; }
' || fail backup 'the archive does not contain exactly the restorable state'
pass backup 'the archive keeps Profile data and excludes installed versions and the pnpm store'

# 4b. `check` must prove usability without restoring anything.
tool check "$backup_id" >/tmp/check.log 2>&1 || fail backup "check failed: $(cat /tmp/check.log)"
grep -q '"ok": true' /tmp/check.log || fail backup 'check did not confirm the archive'
grep -q "restores DSH $FROM" /tmp/check.log || fail backup 'check did not report the recorded DSH version'
pass backup 'check verified the archive and named the recorded DSH version without restoring'

# 5. The new version must actually boot and serve, then report whether it
#    migrated Profile state.
compose up -d --no-build --force-recreate --wait --wait-timeout 360 runtime || fail restart "$TO did not become ready"
node deploy/check-preview.mjs persistence "$workspace_id" || fail restart "$TO did not serve the persisted workspace and skills"
compose exec -T runtime test -s /tmp/ci-bundle-mounted
expect restart "$(compose exec -T runtime cat /workspace/.persistence)" workspace-v1
compose stop runtime
verify_out="$(tool verify 2>&1)" || fail verify "verify failed: $verify_out"
if printf '%s\n' "$verify_out" | grep -q MIGRATED; then observed=migrated; else observed=unchanged; fi
printf '%s\n' "$verify_out"
pass verify "$FROM -> $TO left Profile state $observed (observed, not assumed)"

# 6. A changed Profile lockfile must be detected and point at the backup.
#    Synthetic: it proves detection and restore, not that DSH migrates.
compose up -d --no-build --wait --wait-timeout 360 runtime
compose exec -T runtime sh -ec '
  printf "# drill migration\n" >> /dsh-home/profiles/web/pnpm-lock.yaml
  printf "# changed config\n" >> /dsh-home/cordis.patch.yml
  mv /dsh-home/.agents/skills/workstation-test-shared /dsh-home/.agents/skills/hidden-probe
'
compose stop runtime
after="$(tool verify 2>&1)"
printf '%s\n' "$after" | grep -q MIGRATED || fail detect "a changed lockfile was not reported as migrated: $after"
printf '%s\n' "$after" | grep -q "dsh-runtime restore $backup_id" || fail detect 'verify did not name the matched backup'
pass detect 'a changed Profile lockfile was reported as MIGRATED with the matched backup'

# 7. Pointer rollback changes the executable only, never the data.
tool rollback >/tmp/rollback.log 2>&1 || fail pointer "rollback failed: $(cat /tmp/rollback.log)"
grep -qi 'changes only the selected executable' /tmp/rollback.log || fail pointer 'the pointer rollback did not state its scope'
expect pointer "$(active)" "$FROM"
in_image 'grep -q "# drill migration" '"$INTERNAL"'/pnpm-lock.yaml' ||
  fail pointer 'the pointer rollback silently reverted data'
pass pointer "active returned to $FROM while the migrated data stayed in place"

# 8. A matched data restore returns the pre-migration Profile state.
tool restore "$backup_id" >/tmp/restore.log 2>&1 || fail restore "restore failed: $(cat /tmp/restore.log)"
expect restore "$(active)" "$FROM"
# Installing the Bundle created a real lockfile. Verify restored contents,
# including the user-level settings and skills that sit outside the Profile.
in_image '
  test -s /dsh-home/profiles/web/pnpm-lock.yaml
  ! grep -q "# drill migration" /dsh-home/profiles/web/pnpm-lock.yaml
  test -s /dsh-home/profiles/web/node_modules/dsh-m0-persistence-probe/package.json
  grep -qx "# workstation config witness" /dsh-home/cordis.patch.yml
  ! grep -q "# changed config" /dsh-home/cordis.patch.yml
  test -s /dsh-home/.agents/skills/workstation-test-shared/SKILL.md
  test ! -e /dsh-home/.agents/skills/hidden-probe
' || fail restore 'the matched restore did not restore Profile, config and shared skills'
pass restore "restored $backup_id and removed the simulated migration"

# 8b. The restore must not delete what the archive never contained: the
#     installed versions, the pnpm store, and the audit log under runtime.
in_image 'test -d /dsh-home/pnpm/store && test -s /dsh-home/runtime/audit.jsonl &&
  test -x /dsh-home/runtime/versions/'"$FROM"'/node_modules/.bin/dsh' ||
  fail restore 'the restore removed a reinstallable cache or the audit log'
pass restore 'the restore kept the pnpm store, installed versions and audit log'

# 9. A tampered archive and an unknown id are refused without touching state.
# Backups are written read-only, so tampering means granting write access
# first. That is also why a real archive cannot be edited by accident.
in_image '
  cp /backup/dsh-home.'"$backup_id"'.tgz /backup/dsh-home.20261128T120000Z.000000000001.tgz
  chmod u+w /backup/dsh-home.20261128T120000Z.000000000001.tgz
  printf x >> /backup/dsh-home.20261128T120000Z.000000000001.tgz
  cp /backup/dsh-home.'"$backup_id"'.json /backup/dsh-home.20261128T120000Z.000000000001.json
'
tool restore 20261128T120000Z.000000000001 >/tmp/tampered.log 2>&1 && fail refuse 'a tampered archive was restored'
grep -q 'failed verification' /tmp/tampered.log || fail refuse "unexpected refusal: $(cat /tmp/tampered.log)"
tool restore 20261128T120000Z.000000000002 >/tmp/missing.log 2>&1 && fail refuse 'an unknown backup id was accepted'
grep -q 'no backup archive' /tmp/missing.log || fail refuse "unexpected refusal: $(cat /tmp/missing.log)"
pass refuse 'a tampered archive and an unknown backup id were both refused'

# 10. The restored state serves after recreation, on the same Runtime image.
compose up -d --no-build --force-recreate --wait --wait-timeout 360 runtime ||
  fail serve 'the restored state did not become ready'
node deploy/check-preview.mjs persistence "$workspace_id" || fail serve 'the restored workspace and skills did not serve'
compose exec -T runtime test -s /tmp/ci-bundle-mounted
expect serve "$(compose exec -T runtime cat /workspace/.persistence)" workspace-v1
[[ $(compose ps -q runtime) != "$first_container" ]] || fail serve 'the runtime container was not recreated'
pass serve 'restored DSH_HOME served again after recreation'

# 11. The previous Runtime image plus the restored data and selection.
compose stop runtime
WORKSTATION_RUNTIME_IMAGE=dsh-workstation-runtime:rollback-drill \
  compose up -d --no-build --force-recreate --wait --wait-timeout 360 runtime ||
  fail combined 'the captured image did not restart'
node deploy/check-preview.mjs persistence "$workspace_id" || fail combined 'the captured image did not serve the restored data'
compose exec -T runtime test -s /tmp/ci-bundle-mounted
expect combined "$(active)" "$FROM"
expect combined "$(docker inspect --format '{{.Image}}' "$(compose ps -q runtime)")" "$first_image"
pass combined 'image recreation kept the restored data and the restored selection'

# 12. The audit trail must describe the transaction without credentials.
phases="$(in_image 'cat /dsh-home/runtime/audit.jsonl 2>/dev/null || true')"
for phase in start switched verified pointer-rollback restored script-approved; do
  printf '%s\n' "$phases" | grep -q "\"phase\":\"$phase\"" || fail audit "no $phase record"
done
printf '%s\n' "$phases" | grep -qiE 'password|totp|secret|api[_-]?key' && fail audit 'credential-like fields in the audit log'
pass audit 'start, switch, verify, pointer rollback, restore and approval are recorded without credentials'

# Collect the evidence before the EXIT trap tears the stack down, because the
# archive and audit trail only exist inside the volumes.
mkdir -p evidence
in_image 'cat /dsh-home/runtime/audit.jsonl 2>/dev/null || true' > evidence/upgrade-audit.jsonl || true
in_image 'cat /backup/dsh-home.*.json 2>/dev/null || true' > evidence/upgrade-manifests.json || true
in_image 'dsh-runtime status; dsh-runtime backups' > evidence/upgrade-final-status.txt || true

printf 'upgrade-drill OK: compatibility gate, backup manifest, migration detection, pointer vs data rollback, restore, recreation and image rollback\n'
