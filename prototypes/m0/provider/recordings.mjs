import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { appendFile, lstat, mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const idPattern = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{12}$/
const events = new Set(['click', 'dblclick', 'input', 'change', 'submit', 'keydown', 'scroll'])
const keys = new Set(['Enter', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Backspace', 'Delete'])
const maxSize = 5 * 1024 * 1024
const world = 'dsh-workstation-recorder'
const binding = '__workstationRecord'

export function webOrigin(raw) {
  try {
    const url = new URL(raw)
    if (['http:', 'https:'].includes(url.protocol) && url.origin.length <= 280) return url.origin
  } catch {}
}

export function recordings(directory, isHuman) {
  const path = id => join(directory, 'steps-' + id + '.jsonl')
  let current, last, error = '', pending = 0
  let queue = Promise.resolve()

  function serial(operation) {
    const task = queue.then(operation)
    queue = task.catch(() => {})
    return task
  }

  const status = () => ({ active: Boolean(current), id: current?.id ?? last, error })
  async function log(file, data) {
    const line = JSON.stringify({ at: new Date().toISOString(), ...data }) + '\n'
    const bytes = Buffer.byteLength(line)
    if (file.bytes + bytes > maxSize) throw Error('RECORDING_FULL')
    await appendFile(path(file.id), line)
    file.bytes += bytes
  }
  function record(data) {
    const file = current
    if (!file) return
    if (pending >= 256) {
      error = 'RECORDING_BUSY'
      current = undefined
      return
    }
    const entry = { ...data, at: new Date().toISOString() }
    pending++
    void serial(async () => {
      try {
        if (!file.failed && !file.stopped) await log(file, entry)
      } catch (cause) {
        file.failed = true
        error = cause.message === 'RECORDING_FULL' ? 'RECORDING_FULL' : 'RECORDING_WRITE_FAILED'
        if (current === file) current = undefined
      } finally {
        pending--
      }
    })
  }

  async function attachTarget(context, target, source, topLevel) {
    const session = await context.newCDPSession(target)
    const contexts = new Set()
    session.on('Runtime.executionContextCreated', ({ context }) => {
      if (context.name === world) contexts.add(context.id)
    })
    session.on('Runtime.executionContextDestroyed', ({ executionContextId }) => contexts.delete(executionContextId))
    session.on('Runtime.executionContextsCleared', () => contexts.clear())
    session.on('Runtime.bindingCalled', ({ name, payload, executionContextId }) => {
      if (!current || !isHuman() || name !== binding || !contexts.has(executionContextId) || payload.length > 1400) return
      let data
      try { data = JSON.parse(payload) } catch { return }
      const origin = webOrigin(data?.origin)
      if (!origin || !events.has(data.event) || typeof data.selector !== 'string' || data.selector.length > 420) return
      const selector = /^(?:[a-z][a-z0-9-]{0,31}:nth-child\(\d{1,7}\)(?: > |$)){0,8}$/.test(data.selector) ? data.selector : ''
      record({ source: 'human', event: data.event, origin, selector, key: keys.has(data.key) ? data.key : undefined })
    })
    let mainFrame
    if (topLevel) {
      function navigation(rawURL) {
        if (!current || !isHuman()) return
        const origin = webOrigin(rawURL)
        if (origin) record({ source: 'human', event: 'navigation', origin })
      }
      session.on('Page.frameNavigated', ({ frame }) => {
        if (frame.parentId) return
        mainFrame = frame.id
        navigation(frame.url)
      })
      session.on('Page.navigatedWithinDocument', ({ frameId, url }) => {
        if (frameId === mainFrame) navigation(url)
      })
    }
    try {
      await session.send('Runtime.enable')
      if (topLevel) {
        await session.send('Page.enable')
        mainFrame = (await session.send('Page.getFrameTree')).frameTree.frame.id
      }
      await session.send('Runtime.addBinding', { name: binding, executionContextName: world })
      await session.send('Page.addScriptToEvaluateOnNewDocument', { source, worldName: world, runImmediately: true })
    } catch (error) {
      await session.detach().catch(() => {})
      throw error
    }
    return session
  }

  return {
    status,
    start: () => serial(async () => {
      if (current) return status()
      const id = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomBytes(6).toString('hex')
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const first = JSON.stringify({ at: new Date().toISOString(), source: 'recorder', event: 'started' }) + '\n'
      await writeFile(path(id), first, { flag: 'wx', mode: 0o600 })
      current = { id, bytes: Buffer.byteLength(first) }
      last = id
      error = ''
      return status()
    }),
    stop: () => serial(async () => {
      const file = current
      if (!file) return status()
      current = undefined
      file.stopped = true
      try {
        await log(file, { source: 'recorder', event: 'stopped' })
      } catch {
        error = 'RECORDING_WRITE_FAILED'
        throw Error(error)
      }
      return status()
    }),
    async list() {
      const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
        if (error.code === 'ENOENT') return []
        throw error
      })
      return entries.filter(entry => entry.isFile() && entry.name.startsWith('steps-') && entry.name.endsWith('.jsonl'))
        .map(entry => entry.name.slice(6, -6)).filter(id => idPattern.test(id)).sort().reverse().slice(0, 40)
    },
    open: id => serial(async () => {
      if (!idPattern.test(id)) return null
      const file = path(id)
      const stat = await lstat(file).catch(error => {
        if (error.code === 'ENOENT') return null
        throw error
      })
      if (!stat?.isFile() || stat.size > maxSize || id === current?.id) return null
      return createReadStream(file)
    }),
    capture() {
      const file = current
      return data => {
        if (file && current === file) record(data)
      }
    },
    async attach(page, source) {
      const context = page.context()
      const frames = new WeakMap()
      function attachFrame(frame) {
        if (frame === page.mainFrame()) return
        // Chromium can change process while Playwright keeps the same Frame.
        const previous = frames.get(frame)
        const pending = (async () => {
          const session = await previous
          await session?.detach().catch(() => {})
          if (frames.get(frame) !== pending || frame.isDetached() || page.isClosed()) return
          // In-process frames already receive the script from their parent target.
          return await attachTarget(context, frame, source, false).catch(() => undefined)
        })()
        frames.set(frame, pending)
        return pending
      }
      await attachTarget(context, page, source, true)
      page.on('framenavigated', attachFrame)
      await Promise.all(page.frames().map(attachFrame))
    },
  }
}
