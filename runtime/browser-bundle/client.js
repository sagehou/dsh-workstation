window.__ModuleLoader__.load({
  id: 'dsh-workstation-browser',
  factory(require) {
    const { createElement: h, useState, useSyncExternalStore } = require('react')
    const id = 'workstation-browser'
    const title = () => '浏览器'
    const entry = '/_auth/browser'
    const labels = {
      AGENT: 'Agent 正在操作', HUMAN: '操作者控制', HANDOVER: '正在交接', DISCONNECTED: '浏览器未连接',
    }

    return {
      name: 'workstation-browser-client',
      inject: ['sidebarRightTabs', 'sidebarRight', 'slots'],
      async apply(ctx) {
        const capability = await fetch('/_auth/browser-available', { signal: AbortSignal.timeout(4000) }).catch(() => null)
        if (capability?.status !== 204) return
        const listeners = new Set()
        const subscribe = listener => { listeners.add(listener); return () => listeners.delete(listener) }
        const snapshot = () => state
        const expired = { state: 'EXPIRED' }
        let state = {}, latest, openedGeneration, requestRevision = 0
        function update(next) {
          const key = JSON.stringify(next)
          if (key !== latest) {
            latest = key
            state = next
            for (const listener of listeners) listener()
          }
          const owner = next.state === 'AGENT' ? next.owner : undefined
          if (!owner?.generation || openedGeneration === owner.generation) return
          // Target the foreground conversation even when keyboard focus is in a floating pane.
          const target = ctx.sidebarRight.commandTarget(null)
          if (target?.sessionId !== owner.sessionId) return
          try {
            ctx.sidebarRight.openTab(id)
            openedGeneration = owner.generation
          } catch {
            // Conversation layouts can be replaced while a status request is in flight.
          }
        }

        function BrowserPane() {
          const current = useSyncExternalStore(subscribe, snapshot)
          const [busy, setBusy] = useState(false)
          const [feedback, setFeedback] = useState('')
          const agent = current.state === 'AGENT'
          const controlled = current.state === 'HUMAN' || agent
          const recording = current.record?.active
          const owner = agent && (current.owner?.title || '未命名会话')
          const label = current.state === 'EXPIRED' ? '登录已过期' : labels[current.state] || '正在连接'
          const human = current.state === 'HUMAN'
          const held = human && current.humanHold && current.agentEnabled
          const operatorLabel = held ? '已锁定人工控制' : label

          async function action(name, value) {
            if (!state.csrf) return
            requestRevision++
            setBusy(true)
            setFeedback('')
            try {
              const data = new URLSearchParams({ csrf: state.csrf })
              if (value) data.set('action', value)
              const response = await fetch('/_auth/control/' + name, {
                method: 'POST', body: data, signal: AbortSignal.timeout(28_000),
              })
              if (response.status === 401) {
                requestRevision++
                update(expired)
              }
              if (!response.ok) throw Error('Browser operation refused')
              const next = await response.json()
              requestRevision++
              update(next)
            } catch {
              setFeedback('操作未完成，请重试。')
            } finally {
              setBusy(false)
            }
          }

          return h('div', { className: 'workstation-pane', 'data-agent': agent, 'data-state': current.state || '', 'data-workstation-pane': '' },
            h('div', { className: 'workstation-pane-toolbar' },
              h('div', { className: 'workstation-pane-owner', role: 'status' },
                h('span', { className: 'workstation-pane-dot', 'aria-hidden': true }),
                h('div', null, h('span', { className: 'workstation-pane-state' }, operatorLabel),
                  owner && h('strong', { className: 'workstation-pane-title', title: owner }, owner))),
              h('div', { className: 'workstation-pane-actions' },
                agent && h('button', { type: 'button', disabled: busy, onClick: () => action('takeover') }, '接管浏览器'),
                human && current.agentEnabled && !held && h('button', { type: 'button', disabled: busy, onClick: () => action('takeover') }, '锁定人工控制'),
                held && h('button', { type: 'button', disabled: busy, onClick: () => action('release') }, '交还给 Agent'),
                h('button', {
                  type: 'button', disabled: busy || !current.csrf || (!controlled && !recording),
                  'data-recording': Boolean(recording), onClick: () => action('record', recording ? 'stop' : 'start'),
                }, recording ? '停止录制' : '录制步骤'),
                h('a', { href: '/mgmt/browser', target: '_blank', rel: 'noopener' }, '浏览器控制 ↗'))),
            (feedback || current.record?.error) && h('p', { className: 'workstation-pane-feedback', role: 'status' },
              feedback || (current.record.error === 'RECORDING_FULL' ? '录制已达到大小上限。' : '录制已中断。')),
            current.state === 'EXPIRED'
              ? h('a', { href: '/_auth/login', className: 'workstation-pane-signin' }, '重新登录')
              : h('iframe', { src: entry, title: '共享 Chromium 桌面', allow: 'fullscreen' }))
        }

        ctx.effect(() => ctx.sidebarRightTabs.register({
          id, kind: id, title, keepMounted: true, guide: [{ id, title, order: 50 }],
        }), 'Workstation browser tab')
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
          { name: 'sidebar.right.pane.tab', key: id }, BrowserPane,
        )), 'Workstation browser pane')
        ctx.effect(() => {
          const css = document.createElement('link')
          css.rel = 'stylesheet'
          css.href = '/_auth/browser-pane.css'
          document.head.append(css)
          const stop = new AbortController()
          let timer
          async function poll() {
            if (stop.signal.aborted) return
            const revision = requestRevision
            try {
              if (!document.hidden) {
                const response = await fetch('/_auth/control/state', {
                  signal: AbortSignal.any([stop.signal, AbortSignal.timeout(4000)]),
                })
                const next = response.status === 401 ? expired : response.ok ? await response.json() : { state: 'DISCONNECTED' }
                if (revision === requestRevision && !stop.signal.aborted) update(next)
              }
            } catch {
              if (revision === requestRevision && !stop.signal.aborted) update({ state: 'DISCONNECTED' })
            }
            if (!stop.signal.aborted && state !== expired) timer = setTimeout(poll, 2000)
          }
          void poll()
          return () => { stop.abort(); clearTimeout(timer); css.remove() }
        }, 'Workstation browser status')
      },
    }
  },
})
