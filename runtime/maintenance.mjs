// This private listener stays up while the supervised DSH Web process restarts.
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BACKUP_ID, VERSION, manageWeb } from './managed-web.mjs'

const ADDR = process.env.MAINTENANCE_ADDR ?? '127.0.0.1:8099'
// A fresh DSH_HOME has no selected version. The image names none, so the
// operator chooses one on the console; until then this listener is the only
// thing running and the marker tells `dsh-runtime health` to report ready.
const RUN_DIR = process.env.DSH_RUNTIME_RUN ?? '/run/dsh-runtime'
const SETUP_MARKER = join(RUN_DIR, 'setup-pending')
const SELECTION = join(process.env.DSH_HOME ?? '/dsh-home', 'runtime', 'selection')

function hasSelection () {
  try { return VERSION.test(readFileSync(SELECTION, 'utf8').trim().split(/\s+/)[0]) } catch { return false }
}

let setup = !hasSelection()
const SECRET_FILE = process.env.MAINTENANCE_SECRET ?? '/run/secrets/maintenance'
const RUNTIME = process.env.DSH_RUNTIME_BIN ?? "/usr/local/bin/dsh-runtime"
const TIMEOUT_MS = Number(process.env.MAINTENANCE_TIMEOUT_MS ?? 600_000)

let secret = ''
try {
  secret = readFileSync(SECRET_FILE, 'utf8').trim()
} catch {
  console.error('maintenance: no secret at ' + SECRET_FILE + '; refusing to serve')
}

const equal = (a, b) => {
  const left = Buffer.from(String(a))
  const right = Buffer.from(String(b))
  return left.length === right.length && timingSafeEqual(left, right)
}

function respond (res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

function argvFor (action, args) {
  switch (action) {
    case 'verify': {
      const id = String(args?.id ?? '')
      if (!BACKUP_ID.test(id)) throw Error('invalid backup id')
      return ['check', id]
    }
    case 'components':
    case 'versions':
    case 'dist-tags':
    case 'backup': return [action]
    default: throw Error('unknown action')
  }
}

const commands = new Set()

function run (argv, supervised = false) {
  return new Promise(resolve => {
    const stdio = ['ignore', 'pipe', 'pipe']
    // Fill descriptors 3–7 so Node passes the serving lock at descriptor 8.
    if (supervised) stdio.push('ignore', 'ignore', 'ignore', 'ignore', 'ignore', 8)
    const env = supervised ? { ...process.env, DSH_RUNTIME_MANAGED_UPGRADE: '1' } : process.env
    const child = spawn(RUNTIME, argv, { stdio, env, detached: true })
    let out = ''
    let err = ''
    let forced
    const signal = name => {
      if (child.pid) {
        try { process.kill(-child.pid, name) } catch (error) {
          if (error.code !== 'ESRCH') console.error('maintenance: could not stop a command')
        }
      }
    }
    const stop = () => {
      signal('SIGTERM')
      forced ??= setTimeout(() => signal('SIGKILL'), 5000)
    }
    commands.add(stop)
    const timer = setTimeout(stop, TIMEOUT_MS)
    child.stdout.on('data', chunk => { if (out.length < 64 * 1024) out += chunk })
    child.stderr.on('data', chunk => { if (err.length < 16 * 1024) err += chunk })
    function done(code) {
      clearTimeout(timer)
      clearTimeout(forced)
      commands.delete(stop)
      resolve({ code, stdout: out.slice(0, 64 * 1024), stderr: err.slice(0, 16 * 1024) })
    }
    child.once('close', done)
    child.once('error', error => {
      // Record why the spawn failed. Without this the caller only sees a zero
      // exit code and cannot tell a missing descriptor from a refused command.
      const reason = String(error?.code ?? error?.message ?? error)
      console.error('maintenance: could not start dsh-runtime ' + argv.join(' ') + ': ' + reason)
      err = 'could not start the Runtime command: ' + reason
      done(-1)
    })
  })
}

// The launcher is passed by `dsh-runtime serve`. Defaulting it to the Web module
// beside this file keeps a supervised start working when the listener is the
// only thing running, which is exactly the first-run case.
const launcher = process.argv[2] ?? new URL('./web.mjs', import.meta.url).pathname
const managed = launcher ? manageWeb(join(process.env.DSH_HOME, 'runtime'), launcher, run, shutdown) : null
let backups = 0
let stopping = false

const server = createServer(async (req, res) => {
  if (secret === '') return respond(res, 503, { error: 'MAINTENANCE_DISABLED' })
  if (req.method !== 'POST') return respond(res, 405, { error: 'METHOD' })
  if (!equal(req.headers.authorization ?? '', 'Bearer ' + secret)) {
    return respond(res, 401, { error: 'UNAUTHORIZED' })
  }
  let body = ''
  try {
    for await (const chunk of req) {
      body += chunk
      if (body.length > 8192) return respond(res, 413, { error: 'TOO_LARGE' })
    }
  } catch {
    return
  }
  let parsed = {}
  try { parsed = body === '' ? {} : JSON.parse(body) } catch { return respond(res, 400, { error: 'BAD_JSON' }) }
  const action = String(parsed?.action ?? '')
  // First run: install the chosen version, make it active, start DSH.
  if (action === 'provision') {
    const version = parsed.args?.version
    if (typeof version !== 'string' || version.length > 96 || !VERSION.test(version)) {
      return respond(res, 400, { error: 'INVALID_VERSION' })
    }
    if (!setup) return respond(res, 409, { error: 'VERSION_ACTIVE' })
    if (!managed || stopping) return respond(res, 503, { error: 'PROVISION_UNAVAILABLE' })
    if (backups) return respond(res, 409, { error: 'UPGRADE_BUSY' })
    // Unsupervised on purpose: supervised runs exist to hand the serving lock to
    // a child, and a volume that has never served holds none. Upgrade keeps that
    // form because it runs while Web is up.
    const installed = await run(['install', version], false)
    if (installed.code !== 0) return respond(res, 200, { action, argv: ['install', version], ok: false, ...installed })
    const selected = await run(['select', version], false)
    if (selected.code !== 0) return respond(res, 200, { action, argv: ['select', version], ok: false, ...selected })
    // The marker means "no version chosen yet". It goes as soon as one is, before
    // DSH starts, so a health check during the startup window reports not-ready
    // rather than calling a still-booting Runtime healthy.
    setup = false
    rmSync(SETUP_MARKER, { force: true })
    try {
      await managed.start()
    } catch {
      return respond(res, 200, { action, ok: false, stderr: 'DSH did not start after the version was chosen' })
    }
    return respond(res, 200, { action, argv: ['install', version], ok: true, stdout: selected.stdout })
  }
  if (action === 'upgrade' || action === 'restore') {
    const version = parsed.args?.version
    if (action === 'upgrade' && (typeof version !== 'string' || version.length > 96 || !VERSION.test(version))) {
      return respond(res, 400, { error: 'INVALID_VERSION' })
    }
    const id = parsed.args?.id
    if (action === 'restore' && (typeof id !== 'string' || !BACKUP_ID.test(id))) {
      return respond(res, 400, { error: 'INVALID_BACKUP' })
    }
    if (!managed || stopping) return respond(res, 503, { error: 'UPGRADE_UNAVAILABLE' })
    if (backups) return respond(res, 409, { error: 'UPGRADE_BUSY' })
    try {
      const refused = action === 'restore' ? managed.queueRestore(id) : managed.queue(version)
      if (refused) return respond(res, refused === 'UPGRADE_UNAVAILABLE' ? 503 : 409, { error: refused })
      return respond(res, 202, { action, ok: true })
    } catch {
      return respond(res, 503, { error: 'UPGRADE_UNAVAILABLE' })
    }
  }
  let argv
  try { argv = argvFor(action, parsed?.args) } catch (error) {
    return respond(res, 400, { error: String(error.message) })
  }
  if (action === 'backup') {
    if (stopping || managed?.busy) return respond(res, 409, { error: 'UPGRADE_BUSY' })
    backups++
  }
  const result = await run(argv).finally(() => { if (action === 'backup') backups-- })
  // A non-zero exit is a result, not a server error: the CLI prints why it
  // refused, and that text is what the operator needs to see.
  respond(res, 200, { action, argv, ok: result.code === 0, managedUpgrade: Boolean(managed), ...result })
})

function shutdown(code) {
  if (stopping) return
  stopping = true
  rmSync(SETUP_MARKER, { force: true })
  if (server.listening) server.close()
  for (const stop of commands) stop()
  void managed?.stop()
  process.exitCode = code
}

process.on('SIGTERM', () => shutdown(0))
process.on('SIGINT', () => shutdown(0))
if (setup) {
  try { mkdirSync(RUN_DIR, { recursive: true }) } catch {}
  writeFileSync(SETUP_MARKER, '1\n')
  console.log('maintenance: setup pending; no DSH version is selected')
} else {
  await managed?.start().catch(() => {
    console.error('maintenance: DSH could not start')
    shutdown(1)
  })
  rmSync(SETUP_MARKER, { force: true })
}
const [host, port] = ADDR.split(':')
if (!stopping) {
  server.listen(Number(port), host, () => {
    console.log('maintenance: listening on ' + ADDR + (secret === '' ? ' (disabled)' : ''))
  })
}
