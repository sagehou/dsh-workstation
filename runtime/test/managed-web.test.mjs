import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { manageWeb } from '../managed-web.mjs'

const from = '0.2.2-rc.1'
const to = '0.2.2-rc.5'
const backup = '20261127T120000Z.aabbccddeeff'

for (const scenario of ['verified', 'rejected', 'rolled-back', 'interrupted after switch', 'interrupted during verification']) {
  test('managed Web upgrade ' + scenario, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'managed-dsh-'))
    const selected = join(dir, 'selection')
    const report = join(dir, 'upgrade-status.json')
    const launcher = join(dir, 'fixture.mjs')
    const steps = []
    const status = () => JSON.parse(readFileSync(report, 'utf8'))
    const announce = (phase, result, details = {}) => {
      writeFileSync(report, JSON.stringify({ from, to, backup, phase, result, managed: true, ...details }))
    }
    const interrupted = scenario.startsWith('interrupted')
    const available = ['rolled-back', 'interrupted during verification'].includes(scenario) ? from : 'all'
    writeFileSync(launcher, `
      if (${JSON.stringify(available)} === 'all' || process.argv[3].includes('/${from}/')) {
        process.send('ready')
        const keepAlive = setInterval(() => {}, 1000)
        process.on('SIGTERM', () => clearInterval(keepAlive))
      } else {
        process.exit(1)
      }
    `)
    writeFileSync(selected, from + '\n')
    if (interrupted) {
      writeFileSync(selected, to + '\n')
      announce(scenario === 'interrupted during verification' ? 'verify' : 'restart', 'running')
    }
    const supervisor = manageWeb(dir, launcher, async ([action, value], managed) => {
      assert.equal(managed, true)
      steps.push(action)
      if (action === 'upgrade' && scenario === 'rejected') {
        announce('compatibility', 'running', { backup: '', blockers: ['test-bundle'] })
        return { code: 1 }
      }
      if (action === 'upgrade') {
        assert.equal(value, to)
        writeFileSync(selected, to + '\n')
        announce('switch', 'running')
      } else if (action === 'verify') {
        assert.equal(status().phase, 'verify')
        announce('switch', 'verified')
      } else {
        assert.equal(action, 'restore')
        assert.equal(value, backup)
        writeFileSync(selected, from + '\n')
      }
      return { code: 0 }
    }, code => assert.fail('supervisor exited with ' + code))
    try {
      await supervisor.start()
      if (!interrupted) {
        assert.equal(supervisor.queue(from), 'VERSION_ACTIVE')
        assert.equal(supervisor.queue(to), '')
        assert.equal(status().phase, 'stop')
        assert.equal(supervisor.queue(to), 'UPGRADE_BUSY')
        for (let i = 0; i < 100 && supervisor.busy; i++) await setTimeout(30)
        assert.equal(supervisor.busy, false)
      }
      if (scenario === 'verified') {
        assert.deepEqual(steps, ['upgrade', 'verify'])
        assert.equal(status().result, 'verified')
        assert.equal(readFileSync(selected, 'utf8').trim(), to)
      } else {
        assert.equal(readFileSync(selected, 'utf8').trim(), from)
        if (scenario === 'rejected') {
          assert.deepEqual(steps, ['upgrade'])
          assert.equal(status().result, 'failed')
          assert.deepEqual(status().blockers, ['test-bundle'])
        } else {
          assert.equal(steps.at(-1), 'restore')
          assert.equal(status().result, 'rolled-back')
        }
      }
    } finally {
      await supervisor.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

for (const scenario of ['restored', 'corrupt archive', 'missing version', 'failed boot', 'interrupted swap', 'failed recovery']) {
  test('managed Web restore: ' + scenario, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'managed-restore-'))
    const selected = join(dir, 'selection')
    const report = join(dir, 'restore-status.json')
    const journal = join(dir, '.restore-pending')
    const upgradeReport = join(dir, 'upgrade-status.json')
    const launcher = join(dir, 'fixture.mjs')
    const requested = '20261128T120000Z.010101010101'
    const status = () => JSON.parse(readFileSync(report, 'utf8'))
    const steps = []
    let exits = 0
    const interrupted = scenario === 'interrupted swap' || scenario === 'failed recovery'
    writeFileSync(selected, (interrupted ? to : from) + '\n')
    if (scenario === 'restored') {
      writeFileSync(upgradeReport, JSON.stringify({ from, to, phase: 'compatibility', result: 'failed', managed: true }))
    }
    if (interrupted) {
      writeFileSync(journal, '')
      writeFileSync(report, JSON.stringify({ id: requested, from, to, safety: backup, phase: 'restore', result: 'running' }))
    }
    writeFileSync(launcher, ''
      + "import { appendFileSync } from 'node:fs'\n"
      + "appendFileSync(new URL('./boots', import.meta.url), process.argv[3] + '\\n')\n"
      + (scenario === 'failed boot' ? "if (process.argv[3].includes('/0.2.2-rc.5/')) process.exit(1)\n" : '')
      + "const timer = setInterval(() => {}, 1000)\n"
      + "process.on('SIGTERM', () => clearInterval(timer))\n"
      + "process.send('ready')\n")
    const supervisor = manageWeb(dir, launcher, async ([action, value], supervised) => {
      steps.push(action)
      if (action === 'restore-check') {
        assert.equal(value, requested)
        assert.equal(Boolean(supervised), false)
        if (scenario === 'corrupt archive') return { code: 1, stderr: 'RESTORE_CHECKSUM\n' }
        if (scenario === 'missing version') return { code: 1, stderr: 'RESTORE_VERSION\n' }
        return { code: 0, stdout: to + '\n' }
      }
      assert.equal(supervised, true)
      if (action === 'backup') {
        assert.equal(status().phase, 'backup')
        return { code: 0, stdout: 'Backup id: ' + backup + '\n' }
      }
      assert.equal(action, 'restore')
      assert.equal(status().safety, backup)
      if (value === backup) {
        if (scenario === 'failed recovery') return { code: 1 }
        writeFileSync(selected, from + '\n')
        rmSync(journal, { force: true })
      } else {
        assert.equal(value, requested)
        writeFileSync(selected, to + '\n')
      }
      return { code: 0 }
    }, code => { exits++; assert.equal(code, 1) })
    try {
      if (scenario === 'failed recovery') {
        await assert.rejects(supervisor.start(), /could not recover/)
        assert.equal(status().result, 'recovery-failed')
        assert.deepEqual(steps, ['restore'])
        assert.throws(() => readFileSync(join(dir, 'boots')), { code: 'ENOENT' })
      } else {
        await supervisor.start()
        if (!interrupted) {
          assert.equal(supervisor.queueRestore(requested), '')
          assert.equal(supervisor.queue(to), 'UPGRADE_BUSY')
          assert.equal(supervisor.queueRestore(requested), 'UPGRADE_BUSY')
          for (let i = 0; i < 100 && supervisor.busy; i++) await setTimeout(30)
          assert.equal(supervisor.busy, false)
        }
        const restored = scenario === 'restored'
        assert.equal(readFileSync(selected, 'utf8').trim(), restored ? to : from)
        if (restored) {
          assert.equal(status().result, 'restored')
          assert.deepEqual(steps, ['restore-check', 'backup', 'restore'])
          await supervisor.stop()
          const restarted = manageWeb(dir, launcher, args => assert.fail('unexpected recovery: ' + args.join(' ')),
            code => assert.fail('supervisor exited with ' + code))
          try {
            await restarted.start()
            assert.equal(readFileSync(selected, 'utf8').trim(), to)
            assert.equal(status().result, 'restored')
          } finally {
            await restarted.stop()
          }
        } else if (scenario === 'corrupt archive' || scenario === 'missing version') {
          assert.equal(status().result, 'failed')
          assert.equal(status().error, scenario === 'corrupt archive' ? 'CHECKSUM' : 'VERSION')
          assert.deepEqual(steps, ['restore-check'])
        } else {
          assert.equal(status().result, 'rolled-back')
          assert.equal(steps.at(-1), 'restore')
          if (scenario === 'failed boot') assert.deepEqual(steps, ['restore-check', 'backup', 'restore', 'restore'])
        }
      }
      assert.equal(exits, 0)
    } finally {
      await supervisor.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })
}
