import { createHmac, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import * as McpClient from '@deepseek-ai/dsh-mcp-client'

export const inject = ['tools']

export function apply(ctx) {
  // Validate the selected DSH client's config during Profile startup, including offline upgrade probes.
  const endpoint = 'http://gateway:8080/mcp'
  const config = McpClient.Config({
    serverName: 'browser',
    transport: 'streamable-http',
    url: endpoint,
    failOnStartupError: true,
    toolCallTimeoutMs: 20_000,
    reconnect: { enabled: false },
  })
  if (process.env.WORKSTATION_BROWSER_MCP !== '1') return
  const key = readFileSync('/run/secrets/browser_enroll', 'utf8').trim()
  if (!/^[0-9a-f]{64}$/.test(key)) throw Error('Invalid workstation MCP admission key')
  const clients = new Map()
  const sessions = new Map()

  function publishTitle(client) {
    if (!client.ready || !client.title || client.title === client.sentTitle) return
    const title = client.title
    client.titleQueue = client.titleQueue.then(async () => {
      if (!client.ready || title !== client.title || title === client.sentTitle) return
      const result = await fetch(endpoint + '/session-title', {
        method: 'POST', signal: AbortSignal.timeout(2000),
        headers: { Authorization: client.authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title }),
      })
      await result.body?.cancel()
      if (result.ok) client.sentTitle = title
    }).catch(() => {})
  }
  ctx.on('session/event', (session, event) => {
    const client = sessions.get(session)
    if (client && event.type === 'session/title') {
      client.title = event.data.title.slice(0, 256)
      publishTitle(client)
    }
  })
  const report = stage => {
    if (process.env.WORKSTATION_MCP_DIAGNOSTICS === '1') console.error('Workstation MCP: ' + stage)
  }
  let stopping = false

  ctx.tools.guard(exec => {
    if (exec.name.startsWith('mcp__browser__') && !clients.get(exec.agent)?.ready) {
      return 'This session has no active browser MCP connection'
    }
  })
  ctx.effect(() => async () => {
    stopping = true
    const mounted = [...clients.values()]
    clients.clear()
    sessions.clear()
    for (const client of mounted) client.ready = false
    await Promise.all(mounted.map(async ({ fiber }) => fiber.dispose()))
  })
  // Agent disposal has already unwound registrations in agent.ctx at this event.
  ctx.on('agent/disposed', ({ agent }) => {
    const client = clients.get(agent)
    if (client) client.ready = false
    clients.delete(agent)
    sessions.delete(agent.session)
  })
  ctx.on('agent/created', async ({ agent, signal }) => {
    if (stopping || signal?.aborted || clients.has(agent) || agent.session.header.parentSession !== undefined ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(agent.id)) {
      report('skipped')
      return
    }
    const claim = 'v1.' + agent.id + '.' + randomBytes(24).toString('hex') + '.' + (Date.now() + 60_000)
    const ticket = claim + '.' + createHmac('sha256', key).update(claim).digest('hex')
    let fiber
    const abort = () => {
      const client = clients.get(agent)
      if (client) client.ready = false
      clients.delete(agent)
      sessions.delete(agent.session)
      void Promise.resolve().then(() => fiber?.dispose()).catch(() => {})
    }
    try {
      const headers = { Authorization: 'Bearer ' + ticket }
      agent.ctx.on('tools/execute', (exec, next) => {
        if (exec.name.startsWith('mcp__browser__') && exec.agent !== agent) {
          throw Error('This browser tool belongs to another session')
        }
        if (exec.name.startsWith('mcp__browser__')) {
          const client = clients.get(agent)
          if (client) publishTitle(client)
        }
        return next()
      })
      fiber = agent.ctx.plugin(McpClient, { ...config, headers })
      const client = { fiber, ready: false, authorization: headers.Authorization, titleQueue: Promise.resolve() }
      client.title = ctx.get('sessionTitle', false)?.get(agent.session)?.title?.slice(0, 256)
      clients.set(agent, client)
      sessions.set(agent.session, client)
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
      await fiber
      if (stopping || signal?.aborted || clients.get(agent) !== client) return
      client.ready = true
      publishTitle(client)
      report(ctx.tools.get('mcp__browser__lease_status', agent) ? 'ready' : 'missing')
    } catch (error) {
      abort()
      const detail = [error, error?.cause, error?.cause?.cause].map(part => part?.message ?? '').join(' ')
      const reason = /40[0134]/.test(detail) ? 'http-denied'
        : /schema/i.test(detail) ? 'schema'
          : /already in use/.test(detail) ? 'duplicate' : 'unknown'
      report('plugin ' + reason)
      ctx.logger.warn('Workstation browser connection unavailable for this session')
    } finally {
      signal?.removeEventListener('abort', abort)
    }
  }, { prepend: true })
}
