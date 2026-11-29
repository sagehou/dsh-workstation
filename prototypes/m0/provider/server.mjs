import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js'
import { chromium } from 'playwright'
import { z } from 'zod'
import { recordings, webOrigin } from './recordings.mjs'

const [master, controller, sentinel, admin] = await Promise.all(
  ['m0_master', 'm0_controller', 'm0_sentinel', 'm0_admin'].map(name => readFile('/run/secrets/' + name, 'utf8')),
)
const publicMode = process.env.WORKSTATION_PROVIDER === '1'
const agentEnabled = publicMode && process.env.WORKSTATION_BROWSER_MCP === '1'
const enroll = publicMode ? (await readFile('/run/secrets/browser_enroll', 'utf8')).trim() : ''
if (publicMode && !/^[0-9a-f]{64}$/.test(enroll)) throw Error('Invalid workstation MCP admission key')
// The allowlist is optional. `BROWSER_TOOL_ORIGINS` names origins the Agent may
// drive; leaving it empty means every HTTPS origin is allowed.
//
// Default-open is a deliberate product decision, recorded in ADR-0006 and issue
// #30: the Agent is the default owner of the browser and may reach any HTTPS
// origin. This single-operator deployment does not require an SSRF or egress
// policy. The allowlist still works when it is set, so a deployment that wants a
// narrower surface can restrict it without a code change.
//
// What this does NOT change: `allowed()` still rejects a non-HTTPS scheme and any
// URL carrying credentials. Neither of those is a browsing case, and both were
// rejected before the allowlist existed.
const rawOrigins = (process.env.BROWSER_TOOL_ORIGINS ?? '').split(',').map(value => value.trim()).filter(Boolean)
// A literal `*` is accepted as "no restriction" so an operator can be explicit
// rather than relying on an unset variable.
const allowAllOrigins = rawOrigins.length === 0 || rawOrigins.includes('*')
const origins = new Set(allowAllOrigins ? [] : rawOrigins)
for (const origin of origins) {
  if (!origin.startsWith('https://') || new URL(origin).origin !== origin) throw Error('Expected bare HTTPS browser tool origins')
}
const cdp = publicMode ? 'http://127.0.0.1:9223' : 'http://172.30.231.2:9223'
const selkies = publicMode ? 'http://browser:3000' : 'http://172.30.231.2:3000'
// The gate's address and control credential come from the environment so a
// custom subnet moves them too. The prototype path has no gate; the input
// helpers below keep the non-public behaviour unchanged.
const gate = process.env.PROVIDER_GATE_URL ?? 'http://dsh-workstation-browser-gate:8082'
const gateControl = publicMode ? (await readFile('/run/secrets/gate_control', 'utf8')).trim() : ''
if (publicMode && !/^[0-9a-f]{64}$/.test(gateControl)) throw Error('Invalid gate control credential')
const fixture = 'http://witness:8081/'
const fencePath = '/state/browser-fence'
const holdPath = '/state/browser-human-hold'
const boot = randomUUID()
const digest = text => createHash('sha256').update(text ?? '').digest('hex')
const tickets = new Map()
const usedTickets = new Map()
const webTicketLifetime = 5 * 60_000
let state = 'DISCONNECTED', reason = 'BOOT', nextGeneration = 0
let browser, browserId, page, lease, expiry, flight, recovering
let humanHold = publicMode && existsSync(holdPath)
let recoveryError

function setHumanHold(held) {
  if (humanHold === held) return
  // Persist the operator's choice before another request can acquire a lease.
  if (held) writeFileSync(holdPath, '', { mode: 0o600 })
  else rmSync(holdPath, { force: true })
  humanHold = held
}

class Denied extends Error {
  constructor(code, status = 409) {
    super(code)
    this.status = status
  }
}
function check(condition, code, status) {
  if (!condition) throw new Denied(code, status)
}
async function input(locked) {
  const table = { [controller]: { role: 'controller', slot: null } }
  if (locked) table[sentinel] = { role: 'viewer', slot: null, mk_control: true }
  // The gate has to release held input *before* the table changes: authority is
  // evaluated per frame against the live table, and provision_tokens installs
  // the new table before it announces the change. A release sent after the flip
  // is dropped, which is how a human's held button used to survive an Agent
  // lease. Locking therefore means: prove the release, then take authority.
  if (locked && publicMode) {
    const released = await fetch(gate + '/handover', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + gateControl },
      signal: AbortSignal.timeout(5000),
    }).catch(() => null)
    // No release, no lease. Failing closed here is the whole point.
    check(released?.ok === true, 'INPUT_GATE_UNAVAILABLE')
    const body = await released.json().catch(() => ({}))
    check(body.released === true, 'INPUT_GATE_UNAVAILABLE')
  }
  const response = await fetch(selkies + '/browser/api/tokens', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + master, 'Content-Type': 'application/json' },
    body: JSON.stringify(table),
    signal: AbortSignal.timeout(3000),
  })
  await response.body?.cancel()
  check(response.ok, 'INPUT_GATE_UNAVAILABLE')
  // Handing control back is the reverse order: restore the table, then tell the
  // gate the operator may drive again.
  if (!locked && publicMode) {
    const resumed = await fetch(gate + '/resume', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + gateControl },
      signal: AbortSignal.timeout(3000),
    }).catch(() => null)
    // A failed resume is not silent: the operator would be locked out, which is
    // the closed direction but still has to be reported.
    check(resumed?.ok === true, 'INPUT_RESUME_FAILED')
  }
}
function fault(code) {
  state = 'DISCONNECTED'
  reason = code
  recoveryError = undefined
  lease = undefined
  clearTimeout(expiry)
}
async function recover() {
  check(state === 'DISCONNECTED' && !recovering && !flight, 'RECOVERY_UNAVAILABLE')
  recovering = true
  try {
    const response = await fetch(cdp + '/json/version', { signal: AbortSignal.timeout(1500) })
    check(response.ok, 'CDP_UNAVAILABLE')
    const info = await response.json()
    const id = new URL(info.webSocketDebuggerUrl).pathname
    const fence = await readFile(fencePath, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    check(id !== fence, 'RESET_NEEDS_NEW_BROWSER')
    await input(true)
    if (!browser?.isConnected() || browserId !== id) {
      const attached = await chromium.connectOverCDP(cdp, { timeout: 4000 })
      browser = attached
      browserId = id
      attached.on('disconnected', () => {
        if (browser === attached) fault('BROWSER_LOST')
      })
      for (const context of attached.contexts()) {
        const install = page => recorder.attach(page, recorderSource).catch(() => {})
        await Promise.all(context.pages().map(install))
        context.on('page', install)
      }

      // Chromium exits when its last tab closes, which tears down the shared
      // profile mid-task (#29). It has no --keep-alive flag, so the context is
      // watched instead.
      //
      // The listener runs synchronously on every page event: by the time a
      // deferred callback fired, the browser had already begun shutting down and
      // `newPage()` failed with EPIPE. `pages()` still reports the closing tab at
      // that instant, so the count is taken after filtering closed ones rather
      // than trusting the length alone.
      // Only restore a page that *was* there. A context with no page at all is the
      // normal state right after Chromium starts, and creating one there raced the
      // fixture the tests install — the attachment then failed for a reason that
      // had nothing to do with the browser being gone.
      let sawPage = false
      const keepOnePage = context => {
        const live = context.pages().filter(page => !page.isClosed())
        if (live.length > 0) { sawPage = true; return }
        if (!sawPage) return
        context.newPage().catch(() => { /* the browser is going away anyway */ })
      }
      // A tab closing is what empties the browser, so the close has to be the
      // trigger. `context.on('page')` only fires on creation and would never see
      // the last tab go. Each page is watched when it appears, and the watcher is
      // re-attached to whatever the replacement page is.
      const watch = context => {
        keepOnePage(context)
        for (const page of context.pages()) {
          page.once('close', () => keepOnePage(context))
        }
        context.on('page', page => page.once('close', () => keepOnePage(context)))
      }
      for (const context of attached.contexts()) watch(context)
      attached.on('targetcreated', () => {
        for (const context of attached.contexts()) {
          for (const page of context.pages()) {
            if (page.listenerCount('close') === 0) page.once('close', () => keepOnePage(context))
          }
        }
      })
    }
    if (!publicMode) {
      const context = browser.contexts()[0]
      const reserved = new Set([...tickets.values()].map(peer => peer.binding?.page))
      page = context.pages().find(tab => !reserved.has(tab) && tab.url() === fixture) ?? await context.newPage()
      if (page.url() !== fixture) await page.goto(fixture, { timeout: 5000 })
      await page.bringToFront()
    }
    await input(false)
    await rm(fencePath, { force: true })
    check(browser.isConnected(), 'BROWSER_LOST')
    state = 'HUMAN'
    reason = 'RECOVERED'
    recoveryError = undefined
    return { state, browser: info.Browser, protocol: info['Protocol-Version'] }
  } catch (error) {
    recoveryError = error instanceof Denied ? error.message : undefined
    throw error
  } finally {
    recovering = false
  }
}
const recorderSource = await readFile(new URL('./recorder.js', import.meta.url), 'utf8')
const recorder = recordings(process.env.WORKSTATION_RECORD_DIR ?? '/state/recordings', () => state === 'HUMAN')
if (process.env.WORKSTATION_RECORD === '1') {
  await recorder.start().catch(() => console.warn('Could not start recording'))
}

const liveBinding = binding => binding && binding.browserId === browserId && !binding.page.isClosed()

// Does an open tab look like the thing this call is about?
//
// Deliberately shallow: a URL host comparison and a title substring. A deeper
// match (full URL, page content) would bind to a stale tab after a navigation and
// then act on the wrong page, which is worse than opening a new one. Returning
// `undefined` is the safe answer.
async function matchTab(pages, intent) {
  const want = intent?.trim().toLowerCase()
  if (!want) return
  let host
  try { host = new URL(want.includes('://') ? want : 'https://' + want).hostname.replace(/^www\./, '') } catch {}
  for (const page of pages) {
    const origin = webOrigin(page.url())
    if (!origin) continue
    const pageHost = new URL(origin).hostname.replace(/^www\./, '')
    if (host && (pageHost === host || pageHost.endsWith('.' + host))) return page
  }
  const tabs = pages.filter(page => webOrigin(page.url()))
  const lookUp = Promise.all(tabs.map(async tab => {
    const title = await tab.title().catch(() => '')
    return title.toLowerCase().includes(want) ? tab : undefined
  }))
  return (await Promise.race([lookUp, delay(750, [])])).find(Boolean)
}

async function bindTab(peer, intent) {
  if (liveBinding(peer.binding)) {
    await peer.binding.page.bringToFront()
    return peer.binding
  }
  const id = browserId
  const context = browser.contexts()[0]
  const reserved = new Set([...tickets.values()].filter(other => liveBinding(other.binding)).map(other => other.binding.page))
  const pages = context.pages().filter(page => !page.isClosed() && !reserved.has(page))
  const tab = await matchTab(pages, intent) ?? await context.newPage()
  await tab.bringToFront()
  check(state === 'HANDOVER' && browserId === id && browser.isConnected() && peer.stream, 'OWNER_LOST_DURING_GRANT')
  const onClose = () => {
    if (peer.binding?.page === tab) peer.binding = undefined
    if (state === 'AGENT' && lease?.peer === peer) void handover('TAB_CLOSED').catch(() => {})
  }
  peer.binding = { browserId: id, page: tab, onClose }
  tab.once('close', onClose)
  if (!publicMode) await tab.goto(fixture, { timeout: 5000 })
  return peer.binding
}

async function grant(peerId, ttl, { automatic = false, intent } = {}) {
  const peer = [...tickets.values()].find(candidate => candidate.id === peerId)
  check(peer?.stream, 'NO_LIVE_MCP_CONNECTION')
  check(Number.isSafeInteger(ttl) && ttl >= 500 && ttl <= 120_000, 'BAD_TTL', 400)
  check(state === 'HUMAN', 'NOT_HUMAN')
  check(!automatic || !humanHold, 'HUMAN_CONTROL')
  state = 'HANDOVER'
  try {
    await input(true)
    await writeFile(fencePath + '.new', browserId, { mode: 0o600 })
    await rename(fencePath + '.new', fencePath)
    check(state === 'HANDOVER' && browser.isConnected() && peer.stream, 'OWNER_LOST_DURING_GRANT')
    const binding = peer.tab ? await bindTab(peer, intent) : { browserId, page }
    check(state === 'HANDOVER' && browser.isConnected() && peer.stream, 'OWNER_LOST_DURING_GRANT')
    check(liveBinding(binding), 'TAB_UNAVAILABLE')
    const generation = boot + ':' + ++nextGeneration
    setHumanHold(false)
    lease = { peer, binding, generation, automatic, expires: performance.now() + ttl }
    state = 'AGENT'
    reason = 'GRANTED'
    armExpiry(ttl)
    return { generation, mcpSession: peer.transport.sessionId, protocol: peer.protocol }
  } catch (error) {
    fault('GRANT_FAILED')
    throw error
  }
}
async function handover(cause) {
  check(state === 'AGENT', 'NO_AGENT')
  if (publicMode && cause === 'TAKEOVER') setHumanHold(true)
  state = 'HANDOVER'
  reason = cause
  clearTimeout(expiry)
  try {
    await flight
    check(state === 'HANDOVER' && browser.isConnected(), 'ACTION_UNCERTAIN')
    lease = undefined
    await input(false)
    await rm(fencePath, { force: true })
    check(state === 'HANDOVER' && browser.isConnected(), 'BROWSER_LOST')
    state = 'HUMAN'
    return { state }
  } catch (error) {
    fault('DRAIN_UNCERTAIN')
    throw error
  }
}
function retire(peer) {
  peer.stream = false
  tickets.delete(peer.key)
  if (peer.binding) peer.binding.page.off('close', peer.binding.onClose)
  if (state === 'AGENT' && lease.peer === peer) void handover('MCP_LOST').catch(() => {})
  void peer.transport.close().catch(() => {})
}
function toolResult(code) {
  return { isError: code !== 'M0_OK', content: [{ type: 'text', text: code }] }
}
// Idle automatic leases return to the operator. Explicit grants keep their TTL.
const AUTO_LEASE_MS = 10_000

// Arm the expiry at `ms`. Split out so every re-arm path uses the same callback.
function armExpiry (ms) {
  clearTimeout(expiry)
  expiry = setTimeout(() => { void handover('EXPIRED').catch(() => {}) }, ms)
}

function leaseDenied(peer) {
  if (state === 'HANDOVER' || state === 'DISCONNECTED') return state
  if (!lease) return 'NO_LEASE'
  if (lease.peer !== peer || !peer.stream) return 'NOT_OWNER'
  if (performance.now() >= lease.expires) return 'EXPIRED'
  if (!liveBinding(lease.binding)) return 'TAB_UNAVAILABLE'
}
async function mark(peer, args) {
  const denied = leaseDenied(peer)
  if (denied) return toolResult(denied)
  if (lease.generation !== args.generation) return toolResult('STALE_GENERATION')
  if (flight) return toolResult('BUSY')
  const tab = lease.binding.page
  if (tab.url() !== fixture) return toolResult('FIXTURE_UNAVAILABLE')
  // Keep the CDP promise through MCP cancellation; the renderer may still have work.
  const work = tab.evaluate(({ marker, hold, fixture }) => {
    if (location.href !== fixture) return 'wrong page'
    return window.m0Mark(marker, hold)
  }, { ...args, fixture })
  flight = work
  try {
    if (await work !== 'done') throw new Error('marker not confirmed')
    return toolResult('M0_OK')
  } catch {
    fault('ACTION_UNCERTAIN')
    return toolResult('ACTION_UNCERTAIN')
  } finally {
    flight = undefined
  }
}
function cleanTickets() {
  const now = Date.now()
  for (const [key, until] of usedTickets) if (until <= now) usedTickets.delete(key)
  for (const peer of tickets.values()) {
    if (peer.label && !peer.stream && peer.deadline <= now) {
      tickets.delete(peer.key)
      if (peer.transport) void peer.transport.close().catch(() => {})
    }
  }
}

function admit(authorization, key, initialize) {
  const match = /^Bearer (v1\.([a-zA-Z0-9_-]{1,128})\.[a-f0-9]{48}\.([0-9]{13}))\.([a-f0-9]{64})$/.exec(authorization ?? '')
  check(match, 'MCP_CREDENTIAL_REVOKED', 401)
  const [, claim, label, expiry, signature] = match
  const now = Date.now()
  check(Number(expiry) > now && Number(expiry) <= now + 65_000, 'MCP_CREDENTIAL_REVOKED', 401)
  const expected = createHmac('sha256', enroll).update(claim).digest()
  check(timingSafeEqual(expected, Buffer.from(signature, 'hex')), 'MCP_CREDENTIAL_REVOKED', 401)
  check(!usedTickets.has(key), 'MCP_CREDENTIAL_REVOKED', 401)
  // The official client probes first; a verified legacy response lets it initialize without spending the ticket.
  check(initialize, 'USE_MCP_INITIALIZE', 400)
  check(tickets.size < 32 && usedTickets.size < 128, 'TOO_MANY_MCP_CONNECTIONS', 429)
  const peer = { id: randomUUID(), label, key, deadline: Number(expiry), tab: true, stream: false }
  usedTickets.set(key, Number(expiry))
  tickets.set(key, peer)
  return peer
}

function allowed(raw) {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.username || url.password) return false
    return allowAllOrigins || origins.has(url.origin)
  } catch { return false }
}
const textResult = text => ({ content: [{ type: 'text', text }] })
async function browserAction(peer, args, operation) {
  const denied = leaseDenied(peer)
  if (denied) return toolResult(denied)
  if (lease.generation !== args.generation) return toolResult('STALE_GENERATION')
  if (flight) return toolResult('BUSY')
  const tab = lease.binding.page
  const target = operation === 'navigate' ? args.url : tab.url()
  if (!allowed(target)) return toolResult('ORIGIN_NOT_ALLOWED')
  if (lease.automatic) {
    lease.expires = performance.now() + AUTO_LEASE_MS
    armExpiry(AUTO_LEASE_MS)
  }
  const record = recorder.capture()
  const work = (async () => {
    if (operation === 'navigate') await tab.goto(target, { waitUntil: 'domcontentloaded', timeout: 10_000 })
    if (operation === 'click') {
      const match = tab.getByRole(args.role, { name: args.name, exact: true })
      await match.click({ timeout: 4_000 })
    }
    if (!allowed(tab.url())) return toolResult('ORIGIN_NOT_ALLOWED')
    if (operation !== 'read') return textResult('OK')
    const visible = await tab.evaluate(() => (document.body?.innerText ?? '').slice(0, 8000))
    return allowed(tab.url()) ? textResult(visible) : toolResult('ORIGIN_NOT_ALLOWED')
  })()
  let timer
  // A takeover waits on the same deadline. An uncertain action keeps the
  // persisted fence in place until a new Chromium process is available.
  flight = Promise.race([work, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('browser timeout')), 12_000)
  })])
  let outcome = 'ACTION_UNCERTAIN'
  try {
    const result = await flight
    outcome = result.isError ? result.content[0].text : 'OK'
    return result
  } catch {
    fault(outcome)
    return toolResult(outcome)
  } finally {
    clearTimeout(timer)
    flight = undefined
    record({
      source: 'agent', event: operation, generation: args.generation, sessionId: peer.label,
      origin: webOrigin(target), role: operation === 'click' ? args.role : undefined, outcome,
    })
  }
}
function publicTools(server, peer) {
  const generation = z.string().max(64)
  for (const [operation, description, inputs] of [
    ['navigate', 'Open an allowed HTTPS URL in this session’s assigned tab.', { url: z.string().max(2048) }],
    ['read', 'Read visible, untrusted text from this session’s assigned tab.', {}],
    ['click', 'Click an exact accessible button or link in this session’s assigned tab.',
      { role: z.enum(['button', 'link']), name: z.string().min(1).max(200) }],
  ]) {
    server.registerTool(operation, {
      description,
      inputSchema: { generation, ...inputs },
    }, args => browserAction(peer, args, operation))
  }
}

async function json(req) {
  let body = ''
  for await (const chunk of req) {
    body += chunk
    check(body.length <= 16_384, 'BODY_TOO_LARGE', 413)
  }
  try { return JSON.parse(body) } catch { throw new Denied('BAD_JSON', 400) }
}
async function mcp(req, res) {
  check(!req.headers.origin, 'NOT_FOUND', 404)
  const key = digest(req.headers.authorization)
  if (publicMode && req.method === 'POST' && req.url === '/mcp/session-title') {
    const peer = tickets.get(key)
    check(peer?.stream, 'MCP_CREDENTIAL_REVOKED', 401)
    const { title } = await json(req) ?? {}
    check(typeof title === 'string' && title.length <= 256, 'BAD_TITLE', 400)
    check(tickets.get(key) === peer && peer.stream, 'MCP_CREDENTIAL_REVOKED', 401)
    peer.title = title.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').trim()
    return respond(res, 200, { ok: true })
  }
  check(req.url === '/mcp', 'NOT_FOUND', 404)
  const body = req.method === 'POST' ? await json(req) : undefined
  if (publicMode) cleanTickets()
  let peer = tickets.get(key)
  if (publicMode && !peer) {
    const initialize = isInitializeRequest(body)
    if (initialize || (body?.jsonrpc === '2.0' && body.method === 'server/discover')) {
      peer = admit(req.headers.authorization, key, initialize)
    }
  }
  check(peer, 'MCP_CREDENTIAL_REVOKED', 401)
  if (!peer.transport) {
    if (peer.acceptUntil !== undefined && Date.now() >= peer.acceptUntil) {
      tickets.delete(peer.key)
      throw new Denied('MCP_CREDENTIAL_REVOKED', 401)
    }
    check(isInitializeRequest(body), 'USE_MCP_INITIALIZE', 400)
    const server = new McpServer({ name: 'm0-browser-provider', version: '0.0.1' })
    if (publicMode) publicTools(server, peer)
    else server.registerTool('mark', {
      description: 'Write a marker in the M0 browser fixture under the current generation.',
      inputSchema: {
        generation: z.string().max(64),
        marker: z.string().regex(/^[a-z0-9-]{1,40}$/),
        hold: z.boolean(),
      },
    }, args => mark(peer, args))
    if (peer.tab) server.registerTool('lease_status', {
      description: publicMode
        ? 'Get this session’s lease generation, acquiring control when free. Pass a URL host as intent to reuse a matching tab.'
        : 'Get this session’s active lease generation before using browser tools.',
      inputSchema: publicMode ? { intent: z.string().max(200).optional() } : {},
    }, async ({ intent } = {}) => {
      if (publicMode && state === 'HUMAN' && humanHold) return toolResult('HUMAN_CONTROL')
      if (publicMode && state === 'HUMAN' && !lease) {
        try {
          await grant(peer.id, AUTO_LEASE_MS, { automatic: true, intent })
        } catch (error) {
          return toolResult(error instanceof Denied ? error.message : 'AUTO_LEASE_FAILED')
        }
      }
      const denied = leaseDenied(peer)
      return denied ? toolResult(denied) : { content: [{ type: 'text', text: lease.generation }] }
    })
    peer.transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID, enableJsonResponse: true, keepAliveMs: 500,
    })
    await server.connect(peer.transport)
  } else {
    check(peer.transport.sessionId && peer.transport.sessionId === req.headers['mcp-session-id'], 'MCP_SESSION_REVOKED', 404)
  }
  const abort = new AbortController()
  res.once('close', () => abort.abort())
  const request = new Request('http://gateway:8080/mcp', {
    method: req.method, headers: req.headers, signal: abort.signal,
  })
  const reply = await peer.transport.handleRequest(request, { parsedBody: body })
  const observing = req.method === 'GET' && reply.ok
  if (observing) {
    peer.stream = true
    peer.protocol = req.headers['mcp-protocol-version']
    res.once('close', () => retire(peer))
  }
  if (req.method === 'DELETE' && reply.ok) retire(peer)
  res.writeHead(reply.status, Object.fromEntries(reply.headers))
  if (reply.body) await pipeline(Readable.fromWeb(reply.body), res)
  else res.end()
}

const respond = (res, code, body) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
async function control(req, res) {
  const want = Buffer.from(digest('Bearer ' + admin), 'hex')
  check(timingSafeEqual(want, Buffer.from(digest(req.headers.authorization), 'hex')), 'UNAUTHORIZED', 401)
  if (req.method === 'GET' && req.url === '/status') {
    const peers = publicMode ? [...tickets.values()].filter(peer => peer.label && peer.stream)
      .map(peer => ({ id: peer.id, label: peer.label, title: peer.title, tab: Boolean(liveBinding(peer.binding)) })) : undefined
    const owner = lease?.peer.label ? { sessionId: lease.peer.label, title: lease.peer.title, generation: lease.generation } : undefined
    return respond(res, 200, { state, reason: recoveryError ?? reason, inFlight: Boolean(flight),
      lease: Boolean(lease), mcpProtocol: lease?.peer.protocol, peers, owner, humanHold, agentEnabled, record: recorder.status() })
  }
  if (req.method === 'GET' && req.url === '/recordings') return respond(res, 200, await recorder.list())
  if (req.method === 'GET' && req.url.startsWith('/recordings/')) {
    const file = await recorder.open(req.url.slice('/recordings/'.length))
    check(file, 'NOT_FOUND', 404)
    res.setHeader('Content-Type', 'application/x-ndjson')
    return await pipeline(file, res)
  }
  check(req.method === 'POST', 'NOT_FOUND', 404)
  const args = await json(req)
  let result
  switch (req.url) {
    case '/recover': result = await recover(); break
    case '/issue': {
      check(!publicMode, 'NOT_FOUND', 404)
      const now = Date.now()
      for (const [key, peer] of tickets) {
        if (!peer.transport && peer.acceptUntil !== undefined && peer.acceptUntil <= now) tickets.delete(key)
      }
      check(tickets.size < 32, 'TOO_MANY_MCP_CONNECTIONS')
      const credential = randomBytes(32).toString('hex')
      const key = digest('Bearer ' + credential)
      const id = randomUUID()
      const tab = args?.tab === true
      const acceptUntil = tab ? now + webTicketLifetime : undefined
      tickets.set(key, { id, key, stream: false, tab, acceptUntil })
      result = { id, credential, acceptUntil }
      break
    }
    case '/record/start':
      check(state === 'HUMAN' || state === 'AGENT', 'BROWSER_UNAVAILABLE')
      result = await recorder.start()
      break
    case '/record/stop': result = await recorder.stop(); break
    case '/release':
      check(state === 'HUMAN', 'NOT_HUMAN')
      setHumanHold(false)
      result = { state, humanHold }
      break
    case '/grant': result = await grant(args.peer, args.ttl); break
    case '/takeover':
      if (publicMode && state === 'HUMAN') {
        setHumanHold(true)
        result = { state, humanHold }
      } else {
        result = await handover('TAKEOVER')
      }
      break
    default: throw new Denied('NOT_FOUND', 404)
  }
  respond(res, 200, result)
}
function listen(handler, host, port) {
  createServer((req, res) => {
    handler(req, res).catch(error => {
      if (res.destroyed || res.headersSent) return res.destroy()
      respond(res, error.status ?? 503, { error: error instanceof Denied ? error.message : 'UPSTREAM_UNAVAILABLE' })
    })
  }).listen(port, host)
}
// Gateway exposes credential-protected MCP only on the workstation network.
// The prototype uses its own fixture addresses and keeps its MCP listener.
const providerHost = process.env.PROVIDER_IP ??
  (publicMode ? '172.30.241.3' : '172.30.232.2')
const controlHost = process.env.PROVIDER_CONTROL_IP ?? '172.30.233.2'
if (!publicMode || agentEnabled) listen(mcp, providerHost, 8080)
listen(control, controlHost, 8081)

if (publicMode) {
  let lastProblem
  const retry = () => {
    if (state === 'DISCONNECTED' && ['BOOT', 'BROWSER_LOST'].includes(reason) && !recovering && !flight) {
      void recover().then(() => { lastProblem = undefined }, error => {
        const problem = error instanceof Denied ? error.message : error?.code === 'EROFS' ? 'SCRATCH_READ_ONLY' : 'ATTACH_FAILED'
        if (problem !== lastProblem) {
          // The generic label hid the cause for several rounds: every non-Denied
          // failure printed ATTACH_FAILED, so a missing Playwright API and a dead
          // CDP socket looked identical. The message is kept beside it.
          console.warn('Provider attachment unavailable:', problem, '-', error?.message ?? String(error))
        }
        lastProblem = problem
      })
    }
  }
  retry()
  setInterval(retry, 3000).unref()
}
