import { fork } from 'node:child_process'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?$/
export const BACKUP_ID = /^[0-9]{8}T[0-9]{6}Z\.[0-9a-f]{12}$/

export function manageWeb(dir, launcher, command, onExit) {
  const statusFile = join(dir, 'upgrade-status.json')
  const restoreFile = join(dir, 'restore-status.json')
  const pendingRestore = join(dir, '.restore-pending')
  let web, operation, shuttingDown = false

  const selection = () => readFileSync(join(dir, 'selection'), 'utf8').trim().split(/\s+/)[0]
  function lastStatus(path = statusFile) {
    try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
  }
  function record(status, phase, result, path = statusFile) {
    writeFileSync(path + '.new', JSON.stringify({ ...status, phase, result, managed: true }) + '\n', { mode: 0o600 })
    renameSync(path + '.new', path)
  }
  const recordRestore = (status, phase, result) => record(status, phase, result, restoreFile)

  async function startWeb(requireProfile = false) {
    if (existsSync(pendingRestore)) throw Error('DSH_HOME restore is incomplete')
    if (process.env.WORKSTATION_BROWSER_UI === '1' || process.env.WORKSTATION_BROWSER_MCP === '1') {
      const prepared = await command(['prepare-browser'], true)
      if (prepared.code !== 0) throw Error('could not prepare the Browser Bundle')
    }
    if (shuttingDown) throw Error('supervisor is stopping')
    const version = selection()
    if (!VERSION.test(version)) throw Error('invalid active DSH version')
    const bin = join(dir, 'versions', version, 'node_modules/.bin/dsh')
    const args = requireProfile ? ['serve', bin, '--require-profile'] : ['serve', bin]
    const child = fork(launcher, args, { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
    const closed = new Promise(resolve => child.once('close', resolve))
    const instance = { child, closed }
    web = instance
    await new Promise((resolve, reject) => {
      let ready = false
      child.once('error', reject)
      child.on('message', message => {
        if (message !== 'ready') return
        ready = true
        resolve()
      })
      closed.then(code => {
        if (!ready) reject(Error('DSH did not start'))
        if (web !== instance) return
        web = undefined
        if (ready && !operation && !shuttingDown) onExit(code ?? 1)
      })
    })
  }

  async function stopWeb() {
    if (!web) return
    const { child, closed } = web
    web = undefined
    child.kill('SIGTERM')
    await closed
  }

  async function restore(status) {
    record(status, 'restore', 'running')
    if (!BACKUP_ID.test(status.backup ?? '')) throw Error('missing matched upgrade backup')
    const restored = await command(['restore', status.backup], true)
    if (restored.code !== 0 || selection() !== status.from) throw Error('could not restore the matched backup')
  }

  async function upgrade(status) {
    try {
      await stopWeb()
      if (shuttingDown) return
      const result = await command(['upgrade', status.to], true)
      const transaction = lastStatus()
      if (transaction?.from === status.from && transaction.to === status.to) status = transaction
      // Leave the durable transaction for start() when the container is stopping.
      if (shuttingDown) return
      if (result.code !== 0 || status.phase !== 'switch' || !BACKUP_ID.test(status.backup ?? '') || selection() !== status.to) {
        throw Error('upgrade transaction failed')
      }
      record(status, 'restart', 'running')
      await startWeb(true)
      if (shuttingDown) return
      record(status, 'verify', 'running')
      const verified = await command(['verify'], true)
      if (shuttingDown) return
      if (!web) throw Error('upgraded DSH stopped during verification')
      if (verified.code !== 0) record(status, 'verify', 'verification-failed')
    } catch {
      if (shuttingDown) return
      await stopWeb()
      try {
        if (selection() === status.to) {
          await restore(status)
          await startWeb()
          record(status, 'restart', 'rolled-back')
        } else {
          record(status, 'restart', 'running')
          await startWeb()
          record(status, status.phase, 'failed')
        }
      } catch {
        record(status, 'restore', 'recovery-failed')
      }
    }
  }

  async function recoverRestore(status) {
    recordRestore(status, 'recover', 'running')
    try {
      if (!BACKUP_ID.test(status.safety ?? '')) throw Error('missing safety backup')
      const result = await command(['restore', status.safety], true)
      if (shuttingDown) return
      if (result.code !== 0 || selection() !== status.from) throw Error('could not restore the safety backup')
      await startWeb()
      if (!shuttingDown) recordRestore(status, 'recover', 'rolled-back')
    } catch {
      if (!shuttingDown) recordRestore(status, 'recover', 'recovery-failed')
      throw Error('could not recover the original DSH state')
    }
  }

  async function restoreBackup(status) {
    let phase = 'validate'
    try {
      const check = await command(['restore-check', status.id])
      if (shuttingDown) return
      const version = check.stdout?.trim() ?? ''
      if (check.code !== 0 || !VERSION.test(version)) {
        status.error = /^RESTORE_(MISSING|MANIFEST|CHECKSUM|OWNER|VERSION)$/m.exec(check.stderr)?.[1] ?? 'CHECK'
        recordRestore(status, phase, 'failed')
        return
      }
      status.to = version
      phase = 'backup'
      recordRestore(status, phase, 'running')
      await stopWeb()
      if (shuttingDown) return
      const snapshot = await command(['backup'], true)
      if (shuttingDown) return
      const safety = /^Backup id: (\S+)$/m.exec(snapshot.stdout)?.[1]
      if (snapshot.code !== 0 || !BACKUP_ID.test(safety ?? '')) throw Error('safety backup failed')
      status.safety = safety
      phase = 'restore'
      recordRestore(status, phase, 'running')
      const restored = await command(['restore', status.id], true)
      if (shuttingDown) return
      if (restored.code !== 0 || selection() !== version) throw Error('restore transaction failed')
      phase = 'restart'
      recordRestore(status, phase, 'running')
      await startWeb(true)
      if (!shuttingDown) recordRestore(status, phase, 'restored')
    } catch {
      if (shuttingDown) return
      if (phase === 'validate') {
        recordRestore({ ...status, error: 'CHECK' }, phase, 'failed')
        return
      }
      await stopWeb()
      if (status.safety) {
        status.error = phase === 'restart' ? 'BOOT' : 'WRITE'
        await recoverRestore(status)
        return
      }
      try {
        await startWeb()
        recordRestore({ ...status, error: 'BACKUP' }, phase, 'failed')
      } catch {
        recordRestore({ ...status, error: 'BOOT' }, phase, 'recovery-failed')
      }
    }
  }

  function enqueue(work) {
    operation = work.catch(() => {
      console.error('maintenance: could not finalize managed operation')
      onExit(1)
    }).finally(() => { operation = undefined })
    return ''
  }

  return {
    async start() {
      const recovery = lastStatus(restoreFile)
      if (['running', 'recovery-failed'].includes(recovery?.result)) {
        if (BACKUP_ID.test(recovery.safety ?? '')) {
          await recoverRestore(recovery)
          return
        }
        recordRestore(recovery, recovery.phase, 'interrupted')
      }
      const status = lastStatus()
      let restored
      if (status?.managed && ['running', 'selected', 'failed', 'recovery-failed'].includes(status.result)) {
        if (selection() === status.to || (status.phase === 'restore' && existsSync(pendingRestore))) {
          if (status.phase === 'verify' && await startWeb(true).then(() => true, () => false)) {
            record(status, 'verify', 'verification-failed')
            return
          }
          await restore(status)
          restored = status
        } else if (status.result === 'running') {
          record(status, status.phase, 'interrupted')
        }
      }
      await startWeb()
      if (restored) record(restored, 'restart', 'rolled-back')
    },
    async stop() {
      shuttingDown = true
      await stopWeb()
      await operation
    },
    get busy() { return operation !== undefined },
    queueRestore(id) {
      if (operation || shuttingDown) return 'UPGRADE_BUSY'
      if (!web) return 'UPGRADE_UNAVAILABLE'
      const status = { id, from: selection() }
      recordRestore(status, 'validate', 'running')
      return enqueue(restoreBackup(status))
    },
    queue(to) {
      if (operation || shuttingDown) return 'UPGRADE_BUSY'
      if (!web) return 'UPGRADE_UNAVAILABLE'
      const from = selection()
      if (from === to) return 'VERSION_ACTIVE'
      const status = { from, to, phase: 'stop', result: 'running' }
      record(status, 'stop', 'running')
      return enqueue(upgrade(status))
    },
  }
}
