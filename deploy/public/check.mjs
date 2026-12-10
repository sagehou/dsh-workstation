import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { chromium } from 'playwright'
import { code, password } from './otp.mjs'

const root = 'https://workstation.test'
const browser = await chromium.launch({ args: ['--ignore-certificate-errors-spki-list=' + process.env.CI_EDGE_SPKI] })
const phase = process.argv[2]
if (phase === 'upgrade' && !process.env.CI_UPGRADE_TARGET) {
  throw Error('set CI_UPGRADE_TARGET for the upgrade phase')
}
const restore = phase === 'restore'
let sidebarStep = ''
// A first run has no saved session yet: it must log in like a new operator.
const anonymous = ['gateway', 'first-run'].includes(phase)
const context = await browser.newContext(anonymous ? { locale: 'en-US' } : { storageState: '/ci-state/browser.json', locale: 'en-US' })
const wait = (ms = 300) => new Promise(resolve => setTimeout(resolve, ms))
async function until(description, attempt, ms = 28_000) {
  const limit = Date.now() + ms
  while (Date.now() < limit) {
    const result = await attempt()
    if (result) return result
    await wait()
  }
  throw Error('Timed out: ' + description)
}

async function submit(page, label, path, status = 303) {
  const result = page.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === 'POST')
  await page.getByRole('button', { name: label, exact: true }).click()
  const response = await result
  const origin = await response.request().headerValue('origin')
  assert.equal(response.status(), status, path + ' (Origin: ' + (origin === root ? 'same origin' : origin ? 'other' : 'missing') + ')')
}

async function rpc(endpoint, request) {
  const id = randomUUID()
  const response = await context.request.post(root + '/api/' + endpoint, {
    headers: { Origin: root, 'Sec-Fetch-Site': 'same-origin' },
    data: { type: 'client-request', rpcId: id, method: endpoint, payload: { args: { request } } },
  })
  assert.equal(response.status(), 200, endpoint + ' transport')
  const result = await response.json()
  if (!result.result?.ok) {
    const error = result.result?.error
    const detail = String(error?.message ?? '').replace(/https?:\/\/[^\s"']+/gi, '[url]').slice(0, 220)
    throw Error(endpoint + ' rejected: ' + (error?.code ?? 'bad envelope') + ' ' + detail)
  }
  return result.result.value
}
async function send(sessionId, label, operation, args = {}) {
  await rpc('session/prompt', { sessionId, requestId: randomUUID(), mode: 'queue',
    content: [{ type: 'text', text: 'compose-ci ' + JSON.stringify({ label, operation, args }) }] })
  return until(label + ' result', async () => {
    const result = await rpc('session/page', { address: { kind: 'session', sessionId }, maxMessages: 20 })
    const match = JSON.stringify(result).match(new RegExp('CI_RESULT_' + label + '=([A-Za-z0-9_:-]+)'))
    if (!match) return
    const value = match[1]
    console.log('DSH MCP ' + label + ': ' + (/^[a-f0-9-]{36}:\d+$/.test(value) ? 'GENERATION' : value))
    return value
  })
}

async function browserState() {
  const response = await context.request.get(root + '/_auth/control/state')
  assert.equal(response.status(), 200)
  return response.json()
}

async function stepUp(page, destination) {
  if (new URL(page.url()).pathname !== '/_auth/stepup') return
  const factor = page.getByLabel('动态验证码', { exact: true })
  await factor.fill(code(1))
  await submit(page, '验证动态验证码', '/_auth/stepup')
  await page.waitForURL(destination)
}

try {
  const page = await context.newPage()
  const cdp = await context.newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
      isUserVerified: true, automaticPresenceSimulation: true },
  })
  if (restore) {
    const credential = JSON.parse(await readFile('/ci-state/passkey.json', 'utf8'))
    await cdp.send('WebAuthn.addCredential', { authenticatorId, credential })
    await page.goto(root + '/_auth/account')
    await page.getByRole('heading', { name: '账户', exact: true }).waitFor()
    const dshPage = await context.newPage()
    await dshPage.goto(root + '/')
    await dshPage.evaluate(() => new Promise((resolve, reject) => {
      const socket = new WebSocket('wss://' + location.host + '/api/remote.mux')
      window.ciGatewaySocket = socket
      socket.onopen = resolve
      socket.onerror = () => reject(Error('DSH WebSocket was not admitted'))
    }))
    const desktop = await context.newPage()
    let browserSocket, received = false
    desktop.on('websocket', socket => {
      if (new URL(socket.url()).pathname !== '/browser/api/websockets') return
      socket.on('framereceived', () => {
        if (!browserSocket) browserSocket = socket
        received = true
      })
    })
    await desktop.goto(root + '/_auth/browser')
    await until('restored login admitted Selkies stream', () => received && !browserSocket.isClosed(), 40_000)
    const stolen = await context.cookies()
    assert.equal(await page.locator('form[action="/_auth/sessions/revoke-all"]').count(), 1)
    await page.getByRole('button', { name: '退出所有会话' }).click()
    await page.waitForURL('**/_auth/login')
    await until('revocation closed the established DSH WebSocket',
      () => dshPage.evaluate(() => window.ciGatewaySocket.readyState === WebSocket.CLOSED), 8000)
    await until('revocation closed the established Selkies WebSocket', () => browserSocket.isClosed(), 8000)
    await desktop.close()
    await dshPage.close()
    const revoked = await browser.newContext()
    await revoked.addCookies(stolen)
    assert.equal((await revoked.request.get(root + '/api/remote.mux')).status(), 401)
    await revoked.close()
    await page.goto(root + '/_auth/login?next=%2F_auth%2Faccount')
    await page.getByRole('button', { name: '用 Passkey 登录' }).click()
    await page.waitForURL('**/_auth/account')
    assert.equal(await page.getByRole('button', { name: '移除此 Passkey' }).count(), 1)
    await page.goto(root + '/_auth/login?next=%2F_auth%2Faccount')
    assert.equal(await page.locator('[name=username]').count(), 0)
    await page.getByLabel('密码', { exact: true }).fill(password())
    await submit(page, '验证密码', '/_auth/password')
    await page.getByLabel('动态验证码').fill(code(1))
    await submit(page, '登录', '/_auth/totp')
    await page.waitForURL('**/_auth/account')
    await context.storageState({ path: '/ci-state/browser.json' })
    console.log('Auth backup restored to a fresh volume: session persisted; revoke-all closed DSH and Selkies sockets; Passkey and password/TOTP logins both passed')
  } else if (phase === 'gateway') {
    await page.goto(root + '/')
    await page.waitForURL('**/_auth/login?*')
    await page.screenshot({ path: '/ci-ui/sign-in.png' })
    assert.equal(await page.locator('[name=username]').count(), 0)
    await page.getByLabel('密码', { exact: true }).fill(password())
    const reveal = page.getByRole('button', { name: '显示密码' })
    await reveal.click()
    assert.equal(await page.locator('#password').getAttribute('type'), 'text')
    await reveal.click()
    assert.equal(await page.locator('#password').getAttribute('type'), 'password')
    await submit(page, '验证密码', '/_auth/password')
    await page.waitForURL('**/_auth/totp?*')
    assert.equal(await page.locator('[name=password]').count(), 0)
    assert.ok(!(await context.cookies()).some(c => c.name === '__Host-dsh_session'))
    await page.getByLabel('动态验证码').fill(code())
    await submit(page, '登录', '/_auth/totp')
    await page.waitForURL(root + '/')
    const cookies = await context.cookies()
    for (const name of ['__Host-dsh_session', 'dsh-auth-']) {
      const c = cookies.find(cookie => cookie.name.startsWith(name))
      assert.ok(c?.secure && c?.httpOnly && c?.path === '/', 'expected both Secure, HttpOnly cookies')
    }
    assert.equal(new URL(page.url()).search, '', 'DSH launch token appeared in the browser URL')
    const sessionDoc = await context.request.get(root + '/')
    assert.ok((await sessionDoc.text()).includes('__DSH_BOOT__'))
    console.log('HTTPS: separate password and TOTP screens; both Secure cookies; official DSH boots with no launch token in the browser URL')

    await page.goto(root + '/_auth/account')
    await page.getByRole('button', { name: '添加 Passkey' }).click()
    await page.getByRole('button', { name: '移除此 Passkey' }).waitFor()
    const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId })
    assert.equal(credentials.length, 1)
    await writeFile('/ci-state/passkey.json', JSON.stringify(credentials[0]), { mode: 0o600 })
    await context.storageState({ path: '/ci-state/browser.json' })
    console.log('WebAuthn: native browser registration with a resident, user-verified credential')

    await page.goto(root + '/mgmt')
    // The console keeps the URL it was opened at and renders the overview there,
    // so the assertion must not depend on a redirect back to /mgmt.
    await page.getByRole('heading', { name: '概览', exact: true }).waitFor()
    await page.getByRole('rowheader', { name: 'Gateway', exact: true }).waitFor()
    await page.getByRole('heading', { name: '已安装的版本', exact: true }).waitFor()
    await page.getByRole('link', { name: '升级 DSH', exact: true }).focus()
    await page.keyboard.press('Enter')
    const dialog = page.getByRole('dialog', { name: '升级 DSH' })
    await dialog.waitFor()
    assert.equal(await page.evaluate(() => document.activeElement.textContent), '取消')
    await page.screenshot({ path: '/ci-ui/upgrade-dialog.png' })
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    assert.equal(await page.evaluate(() => document.activeElement.textContent), '升级 DSH')
    await page.screenshot({ path: '/ci-ui/overview.png' })
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.setViewportSize({ width: 390, height: 844 })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'overview overflows on mobile')
    await page.screenshot({ path: '/ci-ui/overview-mobile-dark.png', fullPage: true })
    await page.emulateMedia({ colorScheme: 'light' })
    await page.setViewportSize({ width: 1280, height: 720 })
    await page.getByRole('link', { name: '备份', exact: true }).click()
    await submit(page, '创建备份', '/mgmt/runtime')
    await page.waitForURL('**/mgmt/backup')
    const archive = page.getByRole('row').nth(1)
    const id = await archive.getByRole('cell').first().innerText()
    assert.match(id, /^[0-9]{8}T[0-9]{6}Z\.[0-9a-f]{12}$/)
    // The archive row records whatever version the Runtime had selected. Read it
    // from the row itself instead of naming one: a literal here breaks as soon
    // as the deployment's version changes, which is exactly what it just did.
    const archiveVersion = (await archive.getByRole('cell').nth(1).innerText()).trim()
    assert.match(archiveVersion, /^\d+\.\d+\.\d+/, 'the archive row showed no DSH version')
    await archive.getByRole('cell', { name: archiveVersion, exact: true }).waitFor()
    await page.getByLabel('备份 ID').selectOption(id)
    await submit(page, '校验备份', '/mgmt/runtime', 200)
    assert.equal(await page.getByRole('status').innerText(), '备份校验通过。')
    const wideViewport = page.viewportSize()
    await page.setViewportSize({ width: 390, height: 844 })
    assert.equal(await page.locator('nav [aria-current="page"]').innerText(), '备份')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'backup page overflows on mobile')
    const restoreLink = archive.getByRole('link', { name: '恢复 ' + id, exact: true })
    assert.ok(await restoreLink.evaluate(link => link.getBoundingClientRect().right <= innerWidth), 'archive actions scroll out of the viewport')
    await page.setViewportSize(wideViewport)
    await page.getByRole('link', { name: '浏览器', exact: true }).click()
    await page.getByRole('heading', { name: '浏览器控制', exact: true }).waitFor()
    console.log('Gateway: authenticated management routes, online backup, archive verification and browser controls')
  }

  // The first-run path. This is the only place the shipped default is exercised:
  // a fresh DSH_HOME has no version, the console offers one, and choosing it
  // installs and starts DSH without the image naming a release.
  if (phase === 'first-run') {
    // The caller waits for the console route with its own client, and the
    // browser resolves the name through a different path: a successful curl
    // does not mean this request has a route yet, and Traefik can answer one
    // navigation with chrome-error before its provider settles. Retry the
    // navigation, not the assertion — the phase still fails if the login screen
    // never appears.
    await until('the console to answer this client', async () => {
      try {
        await page.goto(root + '/mgmt', { timeout: 15_000 })
      } catch {
        await wait(2000)
        return false
      }
      return page.url().includes('/_auth/login') ||
        (await page.getByLabel('密码', { exact: true }).count()) > 0
    }, 90_000).catch(async error => {
      const heading = await page.locator('h1, h2').first().innerText().catch(() => 'no heading')
      // chrome-error means the request never reached the edge at all, which is
      // a routing or TLS problem rather than a console one.
      const why = page.url().startsWith('chrome-error') ? 'the request never reached the edge' : heading
      throw Error('not at the login screen: settled at ' + page.url() + ' showing ' + why + ' (' + error.message.split('\n')[0] + ')')
    })
    await page.waitForURL('**/_auth/login?*', { timeout: 30_000 }).catch(() => {})
    await page.getByLabel('密码', { exact: true }).fill(password())
    await submit(page, '验证密码', '/_auth/password')
    await page.waitForURL('**/_auth/totp?*')
    await page.getByLabel('动态验证码').fill(code())
    await submit(page, '登录', '/_auth/totp')
    await page.waitForURL('**/mgmt')

    await page.getByRole('heading', { name: '首次运行：选择 DSH 版本', exact: true })
      .waitFor({ timeout: 30_000 })
    assert.equal((await page.locator('.active-version').innerText()).trim(), '未选择',
      'a fresh volume already reported an active version')
    const offered = await page.locator('#setup-version option').count()
    assert.ok(offered > 0, 'the setup page offered no version')
    const preselected = (await page.locator('#setup-version option:checked').innerText()).trim()
    assert.match(preselected, /^\d+\.\d+\.\d+/, 'the setup page preselected no version')
    console.log('First run: the console asked for a version instead of assuming one, offering ' + offered + ', preselecting ' + preselected)

    // A cold install downloads DSH from npm, so allow minutes rather than the
    // default thirty seconds.
    // Record the request itself as well as the response: a button that never
    // submits and a request that never answers look identical otherwise.
    page.on('request', request => {
      if (new URL(request.url()).pathname === '/mgmt/runtime' && request.method() === 'POST') {
        console.log('First run: submitted the setup form')
      }
    })
    const submitted = page.waitForResponse(
      response => new URL(response.url()).pathname === '/mgmt/runtime' && response.request().method() === 'POST',
      { timeout: 600_000 })
    await page.getByRole('button', { name: '安装并启用', exact: true }).click()
    const provisioned = await submitted
    // The console reports a Runtime refusal on its own page, so the response body
    // is what names an error code such as PROVISION_UNAVAILABLE.
    const provisionBody = await provisioned.text().catch(() => '')
    const detail = /(PROVISION_UNAVAILABLE|INVALID_VERSION|VERSION_ACTIVE|UPGRADE_BUSY|无法安装并启用[^<]*)/.exec(provisionBody)?.[0] ?? ''
    assert.equal(provisioned.status(), 303,
      'the console refused to provision the chosen version (' + provisioned.status() + ' ' + detail + ')')

    // Go through the same entry point every other phase uses. Plain `/` is the
    // DSH app, not the Gateway's launch handshake, so it answers before the
    // session cookie exists.
    await until('DSH to serve after the first-run choice', async () => {
      await page.goto(root + '/_auth/dsh', { waitUntil: 'domcontentloaded' }).catch(() => {})
      const html = await page.content().catch(() => '')
      return html.includes('__DSH_BOOT__')
    }, 300_000)
    assert.ok((await page.content()).includes('__DSH_BOOT__'), 'DSH did not serve after the version was chosen')
    console.log('First run: choosing a version started official DSH with no image-level default')
  }

  if (phase === 'upgrade') {
    const path = '/mgmt/upgrade'
    await page.goto(root + '/mgmt')
    await page.getByRole('link', { name: '升级 DSH', exact: true }).click()
    const version = page.getByLabel('目标版本', { exact: true })
    const factor = page.getByLabel('动态验证码', { exact: true })
    await version.or(factor).waitFor()
    if (await factor.isVisible()) {
      await factor.fill(code())
      await submit(page, '验证动态验证码', '/_auth/stepup')
    }
    await version.fill(process.env.CI_UPGRADE_TARGET)
    await submit(page, '开始升级', path)
    await page.waitForURL(root + '/mgmt')
    const status = page.locator('[data-upgrade]')
    await status.locator('[data-upgrade-progress]').waitFor()
    assert.match(await status.locator('[role=status]').innerText(), /进行中/)
    await status.and(page.locator('[data-result="verified"],[data-result="migrated"]'))
      .waitFor({ timeout: 180_000 })
    assert.equal(await page.locator('[data-active-version]').innerText(), process.env.CI_UPGRADE_TARGET)
    assert.match(await page.locator('[data-upgrade-backup]').innerText(), /\d{8}T\d{6}Z\.[0-9a-f]{12}/)
    const open = await context.request.get(root + '/_auth/dsh')
    assert.ok(open.ok() && (await open.text()).includes('__DSH_BOOT__'))
    await context.storageState({ path: '/ci-state/browser.json' })
    await page.screenshot({ path: '/ci-ui/' + phase + '.png' })
    console.log('Gateway upgrade phase ' + phase + ': ' + await status.locator('[role=status]').innerText())
  }

  if (phase === 'sidebar-initial' || phase === 'sidebar-upgraded') {
    await page.setViewportSize({ width: 1680, height: 950 })
    let video = false
    page.on('websocket', socket => {
      if (new URL(socket.url()).pathname !== '/browser/api/websockets') return
      socket.on('framereceived', ({ payload }) => {
        if (Buffer.isBuffer(payload) && [0x03, 0x04].includes(payload[0])) video = true
      })
    })
    sidebarStep = 'open DSH and finish onboarding'
    const notice = page.getByRole('button', { name: 'Continue', exact: true })
    const addKey = page.getByRole('button', { name: 'Add API Key', exact: true })
    const addWorkspace = page.getByRole('button', { name: 'Add workspace', exact: true })
    const drawer = page.locator('[data-sidebar-toggle]').and(page.getByRole('button', { name: 'Open sidebar', exact: true }))
    await page.addLocatorHandler(notice, () => notice.click(), { times: 1 })
    await page.goto(root + '/_auth/dsh')
    await addKey.or(addWorkspace).or(drawer).first().waitFor()
    if (await addKey.isVisible()) {
      await addKey.click()
      await page.getByRole('button', { name: 'Configure later', exact: true }).click()
    }
    if (await drawer.isVisible()) await drawer.click()
    sidebarStep = 'open the workspace picker'
    await addWorkspace.click()
    const workspace = page.getByRole('dialog', { name: 'Select Workspace Directory' })
    const open = workspace.getByRole('button', { name: 'Open', exact: true })
    await open.waitFor()
    await until('initial workspace directory listing', () => open.isEnabled())
    sidebarStep = 'enter the workspace path'
    await workspace.getByRole('button', { name: 'Edit path' }).click()
    const path = workspace.getByRole('textbox', { name: 'Edit path' })
    await path.fill('/workspace/' + phase)
    await page.keyboard.press('Enter')
    sidebarStep = 'confirm the workspace path'
    await workspace.getByRole('navigation').getByRole('button', { name: phase, exact: true }).waitFor()
    await open.click()
    await workspace.waitFor({ state: 'hidden' })
    sidebarStep = 'open a conversation and acquire the browser'
    await until('browser control available', async () => (await browserState()).state === 'HUMAN')
    // workspace/create returns the existing entry for a registered path.
    const registered = await rpc('workspace/create', { path: '/workspace/' + phase })
    assert.equal(registered.created, false, 'the directory picker did not register this workspace')
    const { sessionId } = await rpc('session/create', { workspaceId: registered.workspace.workspaceId })
    const initialTitle = 'Browser session · ' + phase
    await rpc('session/prompt', { sessionId, requestId: randomUUID(), mode: 'queue',
      content: [{ type: 'text', text: 'Prepare the browser sidebar fixture.' }] })
    await rpc('session/rename', { sessionId, title: initialTitle })
    await page.getByRole('treeitem').filter({ hasText: initialTitle }).click()
    await page.locator('[data-composer-input][contenteditable="true"]:visible').first().waitFor()
    assert.match(await send(sessionId, 'sidebar', 'lease_status'), /^[a-f0-9-]{36}:\d+$/)
    const owner = (await browserState()).owner
    assert.equal(owner?.sessionId, sessionId)
    const title = 'Chromium fixture · ' + phase
    await rpc('session/rename', { sessionId, title })
    sidebarStep = 'auto-open and display the DSH conversation title'
    const pane = page.locator('[data-workstation-pane][data-agent="true"]')
    await pane.getByText(title, { exact: true }).waitFor({ timeout: 9000 })
    assert.match(await pane.evaluate(el => getComputedStyle(el).backgroundImage), /linear-gradient.*linear-gradient/)
    await page.screenshot({ path: '/ci-ui/' + phase + '-agent.png' })
    const iframe = page.locator('iframe[title="共享 Chromium 桌面"]')
    const expand = page.locator('[data-sidebar-right-expand]')
    await iframe.waitFor()
    sidebarStep = 'wait for embedded Selkies video'
    await until('authenticated Selkies video within DSH', () => video, 40_000)
    const frame = await (await iframe.elementHandle()).contentFrame()
    assert.ok(frame && new URL(frame.url()).pathname === '/browser/')
    sidebarStep = 'collapse and reopen the docked sidebar'
    await page.getByRole('button', { name: 'Collapse right sidebar' }).click()
    await iframe.waitFor({ state: 'hidden' })
    assert.equal(await iframe.count(), 1)
    await expand.click()
    await iframe.waitFor()
    assert.equal(await (await iframe.elementHandle()).contentFrame(), frame)
    await page.screenshot({ path: '/ci-ui/' + phase + '.png' })
    console.log('DSH Browser tab: first workspace, automatic opening, real session title, gradient, authenticated Selkies video and docked retention passed')
    await until('the idle browser lease to expire before the next drill', async () => (await browserState()).state === 'HUMAN', 20_000)
  }

  if (phase === 'browser') {
    const dsh = await context.request.get(root + '/_auth/dsh')
    assert.ok(dsh.ok() && (await dsh.text()).includes('__DSH_BOOT__'), 'DSH did not open before the browser checks')
    const desktop = await context.newPage()
    let video = false
    desktop.on('websocket', ws => {
      if (new URL(ws.url()).pathname !== '/browser/api/websockets') return
      ws.on('framereceived', ({ payload }) => {
        if (Buffer.isBuffer(payload) && [0x03, 0x04].includes(payload[0])) video = true
      })
    })
    const response = await desktop.goto(root + '/_auth/browser')
    assert.ok(response?.ok(), 'Selkies page failed')
    assert.equal(new URL(desktop.url()).pathname, '/browser/')
    assert.ok(new URL(desktop.url()).hash.startsWith('#token='))
    const frame = response.headers()
    assert.match(frame['content-security-policy'] ?? '', /frame-ancestors 'self'/, 'browser CSP from the edge')
    assert.equal(frame['x-frame-options'], 'SAMEORIGIN', 'browser X-Frame-Options from the edge')
    await until('Selkies video on the authenticated WebSocket', () => video, 40_000)
    console.log('Same origin: authenticated /browser/ receives Selkies WebSocket video with a same-origin frame policy')
    await desktop.close()

    const control = await context.newPage()
    async function action(name, session) {
      sidebarStep = name
      const id = session && await until('live peer for ' + session, async () =>
        (await browserState()).peers?.find(peer => peer.label === session)?.id)
      await control.goto(root + '/mgmt/browser')
      if (id) await control.getByLabel('DSH 会话', { exact: true }).selectOption(id)
      await submit(control, name, '/_auth/control')
      await control.waitForURL(root + '/mgmt/browser')
    }
    await until('Provider ready after browser restart', async () => (await browserState()).state === 'HUMAN')
    await action('录制步骤')
    const recording = (await browserState()).record
    assert.ok(recording.active && recording.id)
    assert.equal((await context.request.get(root + '/mgmt/browser/recordings/' + recording.id)).status(), 404)
    const first = (await rpc('session/create', { cwd: '/workspace' })).sessionId
    const second = (await rpc('session/create', { cwd: '/workspace' })).sessionId
    assert.ok(first && second && first !== second)
    assert.equal(await send(first, 'without', 'navigate', { generation: 'expired', url: 'https://fixture.test/alpha' }), 'NO_LEASE')
    const generation = await send(first, 'lease1', 'lease_status')
    assert.match(generation, /^[a-f0-9-]{36}:\d+$/, 'the Agent did not obtain a lease on its own')
    assert.equal(await send(first, 'open1', 'navigate', { generation, url: 'https://fixture.test/alpha' }), 'OK')
    assert.equal(await send(second, 'other', 'navigate', { generation, url: 'https://fixture.test/beta' }), 'NOT_OWNER')
    assert.equal(await send(second, 'lease-blocked', 'lease_status'), 'NOT_OWNER')
    assert.equal(await send(first, 'blocked', 'navigate', { generation, url: 'http://127.0.0.1:9223/json/version' }), 'ORIGIN_NOT_ALLOWED')
    assert.equal(await send(first, 'read1', 'read', { generation }), 'WTAB_ALPHA')

    // A human holds a pointer button and a key during automatic acquisition.
    //
    // The desk below is the operator's own Selkies session reached through the
    // input gate, authorised by the real token table. The press is a real
    // protocol frame on that socket, and the witness is the page the desktop is
    // actually driving -- the Agent's own tab. The events come from Chromium.
    await action('接管浏览器')
    assert.equal(await send(first, 'operator-hold', 'lease_status'), 'HUMAN_CONTROL')
    const heldRedirect = await context.request.get(root + '/_auth/browser', { maxRedirects: 0 })
    assert.equal(heldRedirect.status(), 303, 'the desk entry point did not redirect')
    const heldToken = decodeURIComponent((heldRedirect.headers().location ?? '').split('#token=')[1] ?? '')
    assert.match(heldToken, /^[0-9a-f]{32,}$/, 'the desk entry point carried no session token')
    const desk = await context.newPage()
    // An authenticated same-origin document with no WebSocket of its own, so the
    // socket below is the only one and does not fight the page's own session.
    await desk.goto(root + '/_auth/account')
    // Selkies takes the token from the `selkies.token.<base64url>` subprotocol
    // (stream_server.py:1321-1346), which is what the real page offers.
    const heldProtocol = 'selkies.token.' + Buffer.from(heldToken, 'utf8').toString('base64url')
    await desk.evaluate(protocol => {
      // Speak the data protocol directly, which is how the page drives the
      // desktop and what makes a client-side toggle irrelevant here.
      const ws = new WebSocket('wss://' + location.host + '/browser/api/websockets/', ['selkies', protocol])
      window.ciDesk = { ws, mk: null }
      ws.addEventListener('open', () => ws.send('SETTINGS,' + JSON.stringify({
        displayId: 'primary', tabId: 'ci-hold', encoder: 'jpeg',
        initialClientWidth: 1024, initialClientHeight: 768,
      })))
      ws.addEventListener('message', ({ data }) => {
        if (data === 'MK_ACCESS,1' || data === 'MK_ACCESS,0') window.ciDesk.mk = data.at(-1)
      })
    }, heldProtocol)
    await until('the desk socket to be granted input authority', async () =>
      desk.evaluate(() => window.ciDesk.mk === '1'), 30_000)
    // Complete a click while the operator owns the browser, then type into the
    // focused fixture field. A second press is left held across the handover.
    await desk.evaluate(() => window.ciDesk.ws.send('m,320,240,0,0'))
    await wait(300)
    await desk.evaluate(() => {
      const { ws } = window.ciDesk
      ws.send('m,320,240,1,0')
      ws.send('m,320,240,0,0')
      ws.send('kd,97')
      ws.send('ku,97')
    })
    await wait(500)
    await action('交还给 Agent')
    // Press and hold, and leave it down: this is the state M0 recorded
    // surviving the whole Agent lease. The motion first is what M0's own pulse
    // does; Selkies needs a pointer position before it will act on a button.
    await desk.evaluate(() => window.ciDesk.ws.send('m,320,240,0,0'))
    await wait(300)
    await desk.evaluate(() => {
      window.ciDesk.ws.send('m,320,240,1,0')
      window.ciDesk.ws.send('kd,97')
    })
    await wait(700)

    // The Provider grants the lease only after the gate confirms release.
    const heldGeneration = await send(first, 'lease-held', 'lease_status')
    assert.match(heldGeneration, /^[a-f0-9-]{36}:\d+$/,
      'the grant was refused over a socket holding a button, so no release was proven')
    const held = await send(first, 'hold-witness', 'read', { generation: heldGeneration })
    const counts = /HOLD:(\d+):(\d+):(\d+):(\d+)/.exec(held ?? '')
    assert.ok(counts, 'the held-input witness was not readable: ' + held)
    const downs = Number(counts[1])
    const ups = Number(counts[2])
    const keyDowns = Number(counts[3])
    const keyUps = Number(counts[4])
    // Positive control: without a press that actually landed, "released" would
    // prove nothing at all.
    assert.ok(downs >= 1, 'the press never reached the Agent tab, so this proves nothing: ' + held)
    assert.ok(ups >= downs, 'the desktop was left mid-press by the handover: ' + held)
    assert.ok(keyDowns >= 2, 'the second key press never reached Chromium: ' + held)
    assert.ok(keyUps >= keyDowns, 'the handover left a key held: ' + held)
    console.log('Held pointer and key: automatic acquisition released both real Selkies presses before the Agent took the tab')
    await desk.close()

    // The other direction: a client that disappears while still holding the
    // button, with no handover at all. Nothing tells Selkies to release except
    // its own departure path, so this is what proves the disconnect case is
    // closed rather than merely argued from the source.
    await action('接管浏览器')
    // The witness is cumulative, so the disconnect case is read as a delta from
    // the counts the handover case just recorded.
    const baseDowns = downs
    const baseUps = ups
    const abrupt = await context.newPage()
    await abrupt.goto(root + '/_auth/account')
    await abrupt.evaluate(protocol => {
      const ws = new WebSocket('wss://' + location.host + '/browser/api/websockets', ['selkies', protocol])
      window.ciDesk = { ws, mk: null }
      ws.addEventListener('open', () => ws.send('SETTINGS,' + JSON.stringify({
        displayId: 'primary', tabId: 'ci-abrupt', encoder: 'jpeg',
        initialClientWidth: 1024, initialClientHeight: 768,
      })))
      ws.addEventListener('message', ({ data }) => {
        if (data === 'MK_ACCESS,1' || data === 'MK_ACCESS,0') window.ciDesk.mk = data.at(-1)
      })
    }, heldProtocol)
    await until('the disconnecting desk to be granted input authority', async () =>
      abrupt.evaluate(() => window.ciDesk.mk === '1'), 30_000)
    await abrupt.evaluate(() => window.ciDesk.ws.send('m,320,240,0,0'))
    await wait(300)
    await abrupt.evaluate(() => window.ciDesk.ws.send('m,320,240,1,0'))
    await wait(300)
    // Vanish mid-press: no handover, no release frame of its own. The release
    // then comes from Selkies' own departure path, which runs before the
    // deferred display teardown, so this is short but not instant.
    await abrupt.evaluate(() => window.ciDesk.ws.close())
    await abrupt.close()
    await wait(2000)
    // Read the same tab back through a fresh grant; the witness is cumulative,
    // so the deltas are what this case contributed.
    await action('将标签页交给 Agent', first)
    const disconnectGeneration = await send(first, 'lease-disconnect', 'lease_status')
    const after = await send(first, 'hold-disconnect', 'read', { generation: disconnectGeneration })
    const counts1 = /HOLD:(\d+):(\d+)/.exec(after ?? '')
    assert.ok(counts1, 'the witness was not readable after the disconnect: ' + after)
    const pressDelta = Number(counts1[1]) - baseDowns
    const releaseDelta = Number(counts1[2]) - baseUps
    assert.ok(pressDelta >= 1, 'the press never reached the desktop, so this proves nothing: ' + after)
    assert.ok(releaseDelta >= pressDelta,
      'a client disconnecting mid-press left the desktop holding the button: ' + after)
    console.log('Held pointer: a client that vanished while holding a button left no press behind')
    await action('接管浏览器')
    await action('将标签页交给 Agent', second)
    const other = await send(second, 'lease2', 'lease_status')
    assert.notEqual(other, generation)
    assert.equal(await send(second, 'stale', 'navigate', { generation, url: 'https://fixture.test/alpha' }), 'STALE_GENERATION')
    assert.equal(await send(second, 'open2', 'navigate', { generation: other, url: 'https://fixture.test/beta' }), 'OK')
    assert.equal(await send(second, 'read2', 'read', { generation: other }), 'WTAB_BETA')
    await action('接管浏览器')
    await action('将标签页交给 Agent', first)
    const again = await send(first, 'lease3', 'lease_status')
    assert.equal(await send(first, 'readagain', 'read', { generation: again }), 'WTAB_ALPHA')
    await action('接管浏览器')
    await action('停止录制')
    await action('交还给 Agent')
    const recordURL = root + '/mgmt/browser/recordings/' + recording.id
    const download = await context.request.get(recordURL)
    assert.ok(download.ok(), 'finished recording download')
    assert.match(download.headers()['content-disposition'], /^attachment; filename="steps-/)
    const timeline = await download.text()
    const events = timeline.trim().split('\n').map(line => JSON.parse(line))
    assert.ok(events.some(step => step.source === 'human' && step.event === 'click'))
    assert.ok(events.some(step => step.source === 'human' && step.event === 'input'))
    assert.ok(events.some(step => step.source === 'agent' && step.event === 'navigate' && step.outcome === 'OK'))
    assert.ok(events.every(step => !step.origin || step.origin === 'https://fixture.test'))
    assert.doesNotMatch(timeline, /WTAB_ALPHA|WTAB_BETA|fixture\.test\//)
    const anonymous = await browser.newContext()
    const denied = await anonymous.request.get(recordURL, { maxRedirects: 0 })
    assert.ok([401, 303].includes(denied.status()))
    await anonymous.close()
    await writeFile('/ci-state/recording-id', recording.id + '\n')
    await control.screenshot({ path: '/ci-ui/browser-recording.png' })
    console.log('Browser recording: authenticated download contains human click and input and Agent navigation, without URL paths or page text')
    console.log('Official Web RPC + MCP: two live sessions, two tabs, cross-session and stale-generation calls rejected, first tab retained')
  }

  if (phase === 'browser-handover') {
    const { sessionId } = await rpc('session/create', { cwd: '/workspace' })
    await page.goto(root + '/mgmt/browser')
    await submit(page, '锁定人工控制', '/_auth/control')
    await page.getByText('已锁定人工控制', { exact: true }).waitFor()
    assert.equal(await send(sessionId, 'idle-hold', 'lease_status'), 'HUMAN_CONTROL')

    const title = 'Browser handover fixture'
    const peer = await until('the browser peer registration', async () =>
      (await browserState()).peers.find(peer => peer.label === sessionId))
    const picker = page.getByLabel('DSH 会话', { exact: true })
    await picker.selectOption(peer.id)
    const seconds = page.getByLabel('授权时长（秒）')
    await seconds.fill('60')
    await rpc('session/rename', { sessionId, title })
    await picker.locator('option').filter({ hasText: title }).waitFor({ state: 'attached' })
    assert.equal(await picker.inputValue(), peer.id)
    assert.equal(await seconds.inputValue(), '60')
    assert.equal(await seconds.evaluate(el => document.activeElement === el), true)
    await submit(page, '交还给 Agent', '/_auth/control')
    await page.getByRole('button', { name: '锁定人工控制', exact: true }).waitFor()

    const generation = await send(sessionId, 'lease-slow', 'lease_status')
    assert.match(generation, /^[a-f0-9-]{36}:\d+$/)
    const owner = page.locator('[data-browser-owner]').filter({ hasText: title })
    await owner.waitFor()
    assert.equal(await owner.innerText(), title)
    const csrf = (await browserState()).csrf
    async function browserAction(path, form = {}) {
      const res = await context.request.post(root + '/_auth/control/' + path, {
        headers: { Origin: root }, form: { csrf, ...form },
      })
      assert.equal(res.status(), 200, path)
      return res.json()
    }
    const first = (await browserAction('record', { action: 'start' })).record.id
    await page.locator('[data-browser-recording]').waitFor()
    let second
    const [result] = await Promise.all([
      send(sessionId, 'slow', 'navigate', { generation, url: 'https://fixture.test/slow' }),
      (async () => {
        await until('the slow navigation to start', async () => (await browserState()).inFlight)
        await browserAction('record', { action: 'stop' })
        second = (await browserAction('record', { action: 'start' })).record.id
        assert.notEqual(first, second)
        assert.equal((await browserState()).inFlight, true)
        const handover = await browserAction('takeover')
        assert.equal(handover.state, 'HUMAN')
        assert.equal(handover.humanHold, true)
      })(),
    ])
    assert.equal(result, 'OK')
    await browserAction('record', { action: 'stop' })
    for (const id of [first, second]) {
      const response = await context.request.get(root + '/mgmt/browser/recordings/' + id)
      assert.ok(response.ok())
      const events = (await response.text()).trim().split('\n').map(line => JSON.parse(line))
      assert.deepEqual(events.map(step => step.event), ['started', 'stopped'])
    }
    await page.getByText('已锁定人工控制', { exact: true }).waitFor()
    await page.locator('[data-browser-recording]').waitFor({ state: 'hidden' })
    await context.clearCookies({ name: '__Host-dsh_session' })
    await page.getByRole('link', { name: '重新登录', exact: true }).waitFor()
    assert.equal(await page.locator('[data-browser-controls]').isVisible(), false)
    console.log('Browser control updated in place, preserved form input and focus, and handled expiry. A slow Agent action drained before takeover and crossed neither recording boundary.')
  }

  if (phase === 'recording-persistence') {
    const id = (await readFile('/ci-state/recording-id', 'utf8')).trim()
    await page.goto(root + '/mgmt/browser')
    const download = page.locator('a[download][href="/mgmt/browser/recordings/' + id + '"]')
    await download.waitFor()
    const response = await context.request.get(root + await download.getAttribute('href'))
    assert.ok(response.ok() && (await response.text()).includes('"source":"human"'))
    await page.getByText('已锁定人工控制', { exact: true }).waitFor()
    const { sessionId } = await rpc('session/create', { cwd: '/workspace' })
    assert.equal(await send(sessionId, 'recreated-hold', 'lease_status'), 'HUMAN_CONTROL')
    console.log('Completed recording and manual control lock survive Gateway recreation')
  }

  if (phase === 'dsh-restore') {
    await page.goto(root + '/mgmt')
    const id = (await page.locator('[data-upgrade-backup]').innerText()).match(/\d{8}T\d{6}Z\.[0-9a-f]{12}/)?.[0]
    assert.ok(id, 'the upgrade did not name a matched backup')
    const destination = root + '/mgmt/backup/restore?id=' + id
    await page.goto(destination)
    await stepUp(page, destination)
    const confirm = page.getByLabel('输入备份 ID 确认', { exact: true })
    await confirm.fill('incorrect')
    await submit(page, '确认恢复', '/mgmt/backup/restore', 400)
    await confirm.fill(id)
    await page.screenshot({ path: '/ci-ui/restore-confirm.png' })
    await submit(page, '确认恢复', '/mgmt/backup/restore')
    await page.waitForURL(root + '/mgmt/backup')
    const restored = page.locator('[data-restore][data-result="restored"]')
    await restored.waitFor({ timeout: 180_000 })
    assert.equal(await restored.locator('[data-restore-id]').innerText(), id)
    assert.match(await restored.locator('[data-restore-safety]').innerText(), /\d{8}T\d{6}Z\.[0-9a-f]{12}/)
    await page.screenshot({ path: '/ci-ui/restore-success.png' })
    const application = await context.request.get(root + '/_auth/dsh')
    assert.ok(application.ok() && (await application.text()).includes('__DSH_BOOT__'))
    await context.storageState({ path: '/ci-state/browser.json' })
    console.log('Gateway restored the matched archive through TOTP-protected confirmation and restarted DSH Web')
    // An offline recovery clears the status file. The Runtime drill tests that
    // transition on disk, and this probe tests what an open backup page shows.
    await page.route('**/mgmt/restore-status', route => route.fulfill({ status: 404 }))
    await page.locator('[data-restore]').waitFor({ state: 'hidden' })
    console.log('The backup page drops the obsolete restore status after offline recovery')
  }
} catch (error) {
  // Screenshot the failure, so the artifact shows the page the assertion was
  // looking at instead of only naming a selector.
  try {
    await context.pages()[0]?.screenshot({ path: '/ci-ui/' + phase + '-failure.png', fullPage: true })
    console.error(phase + ': URL at failure ' + (context.pages()[0]?.url() ?? 'none'))
  } catch {}
  // Playwright's request call log can contain Cookie or Authorization headers.
  const message = String(error?.message).split('\n', 1)[0]
  console.error(phase + (sidebarStep ? ' (' + sidebarStep + ')' : '') + ': ' + message.replace(/([?#]token=)[^\s"']+/gi, '$1[redacted]'))
  process.exitCode = 1
} finally {
  await browser.close()
}
