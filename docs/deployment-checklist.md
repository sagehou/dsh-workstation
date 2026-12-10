# Target-host deployment checklist

English · [简体中文](deployment-checklist.zh-CN.md)

Issue #6 asks for a deployment on a real host and for the evidence that goes
with it. This file is that checklist: each item names the command, what a pass
looks like, and where the evidence goes.

Run it from the deployment checkout, on the target host, in order. The first two
sections need only the host; the rest need the stack running.

Everything here is either a command this repository ships or a read-only
inspection. Nothing in the verification sections writes to the deployment.

---

## 0. Preconditions

```bash
read -r deployment_ref < deploy/public/release-commit
git fetch --quiet origin "$deployment_ref" && git checkout --quiet FETCH_HEAD
git status --porcelain    # must print nothing
```

A checkout that is not the recorded release has no bearing on what the digests
describe. Record `deployment_ref`.

---

## 1. Host baseline and preflight

```bash
WORKSTATION_TRAEFIK_DYNAMIC=/srv/traefik/dynamic \
  bash deploy/public/preflight.sh \
    --domain <domain> --proxy <proxy network> --traefik <traefik container> \
    --output preflight.md
```

| Pass looks like | Evidence |
| --- | --- |
| exit 0, no `FAIL` line, warnings read and accepted | `preflight.md` |

The report covers the OS, architecture, Engine, Compose, disk, memory, the two
resolved image references, the subnet check, and the Traefik preconditions. It
changes nothing.

Covers work items: *host baseline*, *Traefik and subnet preflight*.

---

## 2. Install

```bash
WORKSTATION_TRAEFIK_ENTRYPOINT=websecure WORKSTATION_TRAEFIK_RESOLVER=letsencrypt \
  bash deploy/public/init.sh "$domain" "$proxy" "$traefik" --release
docker compose --env-file .env.public up -d --wait --wait-timeout 600
docker compose --env-file .env.public run --rm --no-deps gateway-admin bootstrap
```

Keep the bootstrap output: it holds the recovery codes and is shown once.

```bash
docker compose --env-file .env.public ps
```

| Pass looks like | Evidence |
| --- | --- |
| every service `healthy` | `compose ps` output |
| `.env.public` records two `@sha256:` references | `grep IMAGE .env.public` |

---

## 3. HTTPS, authentication, and the browser

Replace `<domain>` throughout. These are the checks a person can perform; the
automated equivalents run in `deploy/public/ci.sh` and are not a substitute for
seeing the real host answer.

| Check | Command | Pass |
| --- | --- | --- |
| HTTP redirects | `curl -sI http://<domain>/ \| head -1` | `30x` to `https://` |
| Every valid endpoint needs auth | `curl -sI https://<domain>/mgmt \| head -1` | `303` to the login path |
| ForwardAuth rejects an API call without a session | `curl -s -o /dev/null -w '%{http_code}' -H 'Accept: application/json' https://<domain>/api/remote.mux` | `401` |
| The direct token route is not routed | `curl -s -o /dev/null -w '%{http_code}' -X POST https://<domain>/browser/api/tokens` | not `2xx` |
| Certificate is the one Traefik serves | `curl -sv https://<domain>/ 2>&1 \| grep -E 'subject\|issuer\|expire'` | the expected issuer, an expiry you accept |

Then in a browser:

1. Sign in with the password, then the TOTP code on its own screen.
2. Register a Passkey from `/mgmt/account`.
3. Open `/browser/`: the shared desktop loads and accepts input.
4. Sign out, sign in with the Passkey instead.

| Pass looks like | Evidence |
| --- | --- |
| all four steps succeed | screenshot of the desktop and of the account page |

Covers work items: *DNS, HTTPS, ACME or existing certificate, ForwardAuth,
WebSocket and /browser/*.

---

## 4. Non-root operation, ownership, and recreation

```bash
id -un                                   # not root
docker compose --env-file .env.public exec -T runtime id
docker compose --env-file .env.public exec -T runtime ls -ld /dsh-home /workspace /backup
```

The Runtime must report `uid=1000`. The directories must be owned by that user.

Secrets stay on the host and out of the images:

```bash
ls -l .workstation/secrets                # mode 0700, owned by the operator
git status --porcelain                    # must print nothing
git grep -l 'BEGIN.*PRIVATE KEY' -- .    # must print nothing
```

Recreation must not lose state:

```bash
docker compose --env-file .env.public up -d --force-recreate --wait
docker compose --env-file .env.public ps
```

| Pass looks like | Evidence |
| --- | --- |
| containers recreated, all healthy, session still valid | the two `ps` outputs |

Covers work items: *non-root operation, secret permissions, volume ownership,
recreation*.

---

## 5. Backup and restore drill

This is the part with no second chance. Do it before the deployment matters.

### 5a. Take a backup

```bash
docker compose --env-file .env.public stop
bash deploy/public/dr-backup.sh backup --to /var/backups/workstation
```

### 5b. Verify it, then move a copy off the host

```bash
bash deploy/public/dr-backup.sh verify --from /var/backups/workstation/dr-<stamp>
ls -l /var/backups/workstation/dr-<stamp>          # mode 0700
```

Copy it somewhere else. The archive holds the TOTP encryption key, the Gateway
database and the Provider credential: whoever has it can sign in.

### 5c. Restore it over a fresh deployment

The point of a drill is that the restore path is exercised, not that the data
survived. Restore into a deployment that holds nothing:

```bash
docker compose --env-file .env.public down --volumes    # destroys the test data
docker volume rm dsh-workstation_auth-data 2>/dev/null || true
bash deploy/public/dr-backup.sh restore --from /var/backups/workstation/dr-<stamp>
docker compose --env-file .env.public up -d --wait --wait-timeout 600
```

Then sign in with TOTP **and** with the Passkey. Both must work on restored
data. A restore that leaves the account reachable but the Passkey broken is a
failed drill, not a partial success.

```bash
docker compose --env-file .env.public exec -T runtime dsh-runtime status
```

| Pass looks like | Evidence |
| --- | --- |
| `verify` reports every archive matching | `verify` output |
| TOTP and Passkey both sign in | screenshot of `/mgmt/account` after the Passkey sign-in |
| the recorded DSH version is selected again | `dsh-runtime status` |

Covers work items: *backup and restore of DSH_HOME, workspace, Chromium profile,
Auth SQLite, Provider state and keys*.

### 5d. The Runtime's own backup is a different thing

`dsh-runtime backup` covers `DSH_HOME` only, for a version rollback. It
deliberately excludes the pnpm store and installed versions. It does **not**
cover the four other stores, and it is not a substitute for 5a.

```bash
docker compose --env-file .env.public run --rm --no-deps maintenance backup
```

---

## 6. Upgrade, rollback, and recovery

| Step | Command | Pass |
| --- | --- | --- |
| Upgrade to a newer DSH | `... maintenance upgrade <version>` | progress reaches `verified`; DSH serves |
| Roll the pointer back | `... run --rm --no-deps -T maintenance rollback` after stopping the stack | the previous version is active, data untouched |
| Restore the matched data | stop the stack, then `... run --rm --no-deps -T maintenance restore <backup id>` | Profile state matches the backup |
| Recreate Traefik | restart the Traefik container, reload its file provider | `/browser/` and DSH still answer |
| Browser recovery | `docker compose … restart browser` | the Gateway reattaches; the desktop loads |

`upgrade` and `restore` are accepted by the maintenance listener because the
supervisor owns the transaction. `rollback` is not: it runs while the stack is
stopped, through `dsh-runtime` directly.

Chromium's address can change when the workstation network changes. If
`/browser/` stops loading after a subnet change, re-run the preflight and
recreate the browser container so the Gateway's upstream address is re-derived.

Covers work items: *upgrade, rollback, Traefik recreation and IP change,
Chromium and relay recovery*.

---

## 7. Single-operator model

There is no `list` subcommand: the store's schema is what enforces this.

```bash
docker compose --env-file .env.public exec -T gateway \
  sh -c 'command -v sqlite3 >/dev/null && sqlite3 /data/auth.sqlite \
    "select count(*) from account" || echo "no sqlite3 in the image"'
```

`account` is declared `id INTEGER PRIMARY KEY CHECK(id=1)`, so the table can
hold one row and no more. A second account is not a setting to turn off; it is
not representable.

Confirm the same on the page: `/mgmt/account` shows one administrator with any
number of Passkeys, and no invitation, role, or shared-user control.

Covers work items: *single administrator, no second account*.

---

## 8. Browser settings and the input gate

Record what this deployment actually runs:

```bash
docker compose --env-file .env.public config | grep -E 'BROWSER_|SELKIES_' | sort
```

| Property | Where it is enforced |
| --- | --- |
| Unauthenticated `/browser/api/tokens` and `/browser/api/websockets` are refused | Selkies route table, asserted at startup by `browser/selkies-guard.sh` and on every health interval |
| The desktop is reachable only behind the login | Traefik ForwardAuth on the `/browser/` router |
| Held input is released before the Agent takes over | `browser-gate`, proven by the `public-compose` leg |

The gate is a server-side WebSocket peer, not a page toggle. Its evidence is the
`public-compose` log lines `Held pointer and key:` and `Held pointer: a client
that vanished`.

Covers work items: *browser settings under ADR-0006, server-side session
binding, Selkies input gate*.

---

## 9. Closing the Issue

Attach to the Issue:

- `preflight.md`
- the `compose ps` output from §2 and §4
- the four sign-in observations from §3
- the `verify` output and the TOTP-plus-Passkey result from §5
- `dsh-runtime status` after the restore

Redact: the domain if you consider it sensitive, the bootstrap recovery codes,
any TOTP code, and the contents of `.workstation/secrets`.

The Issue stays open until these are attached. A green CI run on a different
host is not this evidence.
