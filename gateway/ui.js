// Theme switcher (system / light / dark)
const THEME_KEY = 'dsh-workstation-theme'
const themeSwitchers = document.querySelectorAll('[data-theme-switch]')
if (themeSwitchers.length > 0) {
  const currentTheme = () => {
    const attr = document.documentElement.dataset.theme
    return attr === 'light' || attr === 'dark' ? attr : 'system'
  }
  const syncThemeUI = value => {
    for (const group of themeSwitchers) {
      group.hidden = false
      for (const btn of group.querySelectorAll('[data-theme-value]')) {
        btn.setAttribute('aria-pressed', String(btn.dataset.themeValue === value))
      }
    }
  }
  const applyTheme = value => {
    if (value === 'light' || value === 'dark') {
      document.documentElement.dataset.theme = value
      try { localStorage.setItem(THEME_KEY, value) } catch {}
    } else {
      delete document.documentElement.dataset.theme
      try { localStorage.removeItem(THEME_KEY) } catch {}
    }
    syncThemeUI(currentTheme())
  }
  syncThemeUI(currentTheme())
  for (const group of themeSwitchers) {
    group.addEventListener('click', event => {
      const btn = event.target.closest('[data-theme-value]')
      if (!btn) return
      applyTheme(btn.dataset.themeValue)
    })
  }
  window.addEventListener('storage', event => {
    if (event.key !== THEME_KEY) return
    if (event.newValue === 'light' || event.newValue === 'dark') {
      document.documentElement.dataset.theme = event.newValue
    } else {
      delete document.documentElement.dataset.theme
    }
    syncThemeUI(currentTheme())
  })
}

// Dismiss open hint bubbles on outside click or Escape
document.addEventListener('click', event => {
  for (const hint of document.querySelectorAll('details.hint[open]')) {
    if (!hint.contains(event.target)) hint.open = false
  }
})
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return
  for (const hint of document.querySelectorAll('details.hint[open]')) {
    hint.open = false
  }
})

for (const button of document.querySelectorAll('[data-reveal]')) {
  const input = document.getElementById(button.getAttribute('aria-controls'))
  button.hidden = false
  button.addEventListener('click', () => {
    const reveal = input.type === 'password'
    input.type = reveal ? 'text' : 'password'
    button.setAttribute('aria-pressed', String(reveal))
  })
}

const upgrade = document.querySelector('[data-upgrade]')
if (upgrade) {
  const message = upgrade.querySelector('[data-upgrade-message]')
  const version = upgrade.querySelector('[data-upgrade-version]')
  const backup = upgrade.querySelector('[data-upgrade-backup]')
  const blockers = upgrade.querySelector('[data-upgrade-blockers]')
  const details = upgrade.querySelector('[data-upgrade-details]')
  const progress = upgrade.querySelector('[data-upgrade-progress]')
  const active = document.querySelector('[data-active-version]')
  const activeBadge = document.querySelector('[data-active-badge]')
  const versions = document.querySelector('[data-installed-versions]')
  const list = versions.querySelector('ul')
  const empty = versions.querySelector('.empty')
  const opener = document.querySelector('[data-upgrade-open]')
  const dialog = document.querySelector('[data-upgrade-dialog]')
  if (typeof dialog?.showModal === 'function') {
    opener.addEventListener('click', event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || upgrade.dataset.result === 'running') return
      event.preventDefault()
      dialog.showModal()
    })
    dialog.querySelector('[data-dialog-cancel]').addEventListener('click', () => dialog.close())
  }
  const updateAction = () => {
    const running = upgrade.dataset.result === 'running'
    opener.textContent = running ? '查看升级进度' : '升级 DSH'
    opener.href = running ? '#upgrade-message' : '/mgmt/upgrade'
  }
  updateAction()
  let statusKey
  let inventoryKey
  function updateInventory(runtime) {
    const key = JSON.stringify(runtime)
    if (key === inventoryKey) return
    active.textContent = runtime.active || (runtime.readError ? '状态不可用' : '未选择')
    if (activeBadge) {
      activeBadge.className = runtime.active ? 'status success' : runtime.readError ? 'status warning' : 'status muted'
      activeBadge.textContent = runtime.active ? '运行中' : runtime.readError ? '不可用' : '未选择'
    }
    const focused = list.contains(document.activeElement) ? document.activeElement.getAttribute('href') : null
    let restoreFocus
    const rows = runtime.installed.map(installed => {
      const row = document.createElement('li')
      const label = document.createElement('code')
      label.textContent = installed
      const entry = document.createElement('span')
      entry.className = 'version-entry'
      entry.append(label)
      row.append(entry)
      if (installed === runtime.active || installed === runtime.previous) {
        const state = document.createElement('span')
        const current = installed === runtime.active
        state.className = current ? 'status success' : 'status muted'
        state.textContent = current ? '使用中' : '上一个版本'
        entry.append(state)
      }
      if (installed !== runtime.active) {
        const action = document.createElement('a')
        action.className = 'text-action'
        action.href = '/mgmt/upgrade?version=' + encodeURIComponent(installed)
        action.textContent = '切换'
        if (action.getAttribute('href') === focused) restoreFocus = action
        row.append(action)
      }
      return row
    })
    list.replaceChildren(...rows)
    list.hidden = rows.length === 0
    empty.hidden = !list.hidden
    restoreFocus?.focus({ preventScroll: true })
    inventoryKey = key
  }
  const update = async () => {
    try {
      if (document.hidden) return
      const reply = await fetch('/mgmt/upgrade-status', { signal: AbortSignal.timeout(5000) })
      if (reply.status === 401) {
        if (!upgrade.hidden) message.textContent = '会话已过期，请刷新页面。'
        return false
      }
      if (!reply.ok) return
      const { message: next, status, progress: step, runtime } = await reply.json()
      updateInventory(runtime)
      const key = JSON.stringify(status)
      if (key === statusKey) return
      statusKey = key
      upgrade.hidden = !status
      upgrade.dataset.result = status?.result ?? ''
      updateAction()
      if (!status) return
      progress.hidden = status.result !== 'running'
      if (status.phase === 'restore') progress.removeAttribute('value')
      else progress.value = step
      if (message.textContent !== next) message.textContent = next
      version.textContent = `${status.from} → ${status.to}`
      backup.hidden = !status.backup
      if (status.backup) {
        const code = document.createElement('code')
        code.textContent = status.backup
        backup.replaceChildren('备份 ID ', code)
      } else {
        backup.textContent = ''
      }
      const reasons = status.blockers ?? []
      details.hidden = reasons.length === 0
      blockers.textContent = reasons.join('\n')
    } catch {
      // A transient network error leaves the last observed phase visible.
    }
  }
  const poll = async () => {
    if (await update() !== false) setTimeout(poll, 3000)
  }
  poll()
}

const browserControls = document.querySelector('[data-browser-controls]')
if (browserControls) {
  const announcement = document.querySelector('[data-browser-announcement]')
  const stateText = node => [node.querySelector('[data-browser-state]')?.textContent.trim(),
    node.querySelector('[data-browser-owner]')?.textContent.trim()].filter(Boolean).join(' · ')
  let markup = browserControls.innerHTML
  function renderControls(next) {
    const focused = document.activeElement
    let focusTarget
    if (browserControls.contains(focused)) {
      if (focused.id) focusTarget = next.getElementById(focused.id)
      else for (const attribute of ['value', 'href', 'aria-label']) {
        const value = focused.getAttribute(attribute)
        if (!value) continue
        focusTarget = next.querySelector(`${focused.localName}[${attribute}="${CSS.escape(value)}"]`)
        break
      }
    }
    for (const id of ['peer', 'seconds']) {
      const field = next.getElementById(id)
      const value = browserControls.querySelector('#' + id)?.value
      if (field && value !== undefined && (id === 'seconds' || [...field.options].some(option => option.value === value))) {
        field.value = value
      }
    }
    for (const summary of browserControls.querySelectorAll('details[open] > summary[aria-label]')) {
      const label = CSS.escape(summary.getAttribute('aria-label'))
      const hint = next.querySelector(`summary[aria-label="${label}"]`)
      if (hint) hint.parentElement.open = true
    }
    const before = stateText(browserControls)
    const after = stateText(next)
    const recording = Boolean(next.querySelector('[data-browser-recording]'))
    const wasRecording = Boolean(browserControls.querySelector('[data-browser-recording]'))
    browserControls.replaceChildren(next)
    focusTarget?.focus({ preventScroll: true })
    if (before !== after || recording !== wasRecording) {
      announcement.textContent = [after, recording ? '录制中' : wasRecording ? '录制已停止' : ''].filter(Boolean).join(' · ')
    }
  }
  async function pollBrowser() {
    try {
      if (!document.hidden) {
        const reply = await fetch('/_auth/control/state?format=html', { signal: AbortSignal.timeout(8000) })
        if (reply.status === 401) {
          browserControls.hidden = true
          announcement.className = 'feedback error'
          const login = document.createElement('a')
          login.href = '/_auth/login?next=%2Fmgmt%2Fbrowser'
          login.textContent = '重新登录'
          announcement.replaceChildren('会话已过期。 ', login)
          return
        }
        if (reply.ok && reply.headers.get('Content-Type')?.startsWith('text/html')) {
          const template = document.createElement('template')
          template.innerHTML = await reply.text()
          if (template.innerHTML !== markup) {
            markup = template.innerHTML
            renderControls(template.content)
          }
        }
      }
    } catch {
      // Keep the current controls across transient network errors.
    }
    setTimeout(pollBrowser, 3000)
  }
  void pollBrowser()
}

for (const form of document.querySelectorAll('[data-upgrade-form], [data-submit-once]')) {
  const picker = form.querySelector('[data-version-picker]')
  if (picker) {
    picker.hidden = false
    const select = picker.querySelector('select')
    const version = form.elements.version
    select.addEventListener('change', () => { if (select.value) version.value = select.value })
    version.addEventListener('input', () => { select.value = version.value })
  }
  const submit = form.querySelector('[type=submit]')
  form.addEventListener('submit', () => { submit.disabled = true })
  window.addEventListener('pageshow', () => { submit.disabled = false })
}

const restore = document.querySelector('[data-restore]')
if (restore) {
  const message = restore.querySelector('[data-restore-message]')
  const progress = restore.querySelector('[data-restore-progress]')
  const id = restore.querySelector('[data-restore-id]')
  const safety = restore.querySelector('[data-restore-safety]')
  const safetyRow = restore.querySelector('[data-restore-safety-row]')
  async function pollRestore() {
    try {
      if (!document.hidden) {
        const response = await fetch('/mgmt/restore-status', { signal: AbortSignal.timeout(5000) })
        if (response.status === 401) {
          if (!restore.hidden) message.textContent = '会话已过期，请刷新页面。'
          return
        }
        if (response.status === 404) {
          restore.hidden = true
          restore.dataset.result = ''
        } else if (response.ok) {
          const data = await response.json()
          restore.hidden = false
          restore.dataset.result = data.status.result
          progress.hidden = data.status.result !== 'running'
          if (message.textContent !== data.message) message.textContent = data.message
          id.textContent = data.status.id
          safety.textContent = data.status.safety
          safetyRow.hidden = !data.status.safety
        }
      }
    } catch {
      // Keep the last phase visible across transient network failures.
    }
    setTimeout(pollRestore, 3000)
  }
  void pollRestore()
}
