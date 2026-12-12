import http from 'node:http'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { networkInterfaces } from 'node:os'

const COOKIE_NAME = 'dsh-workflow-gate'
const BOTS_COOKIE = 'dsh-workflow-bots-gate'
const SETTINGS_WRITES = new Set(['/api/settings/update', '/api/settings/replace', '/api/settings/mutate',
  '/api/credentials/set', '/api/credentials/unset'])
const MAX_BODY_BYTES = 16 * 1024
const SESSION_MS = 12 * 60 * 60 * 1000
const LOCKOUT_MS = 60 * 1000

const digest = value => createHash('sha256').update(value, 'utf8').digest()
const secretMatches = (a, b) => timingSafeEqual(digest(a), digest(b))

export function localAddresses() {
  const addresses = new Set(['127.0.0.1', 'localhost'])
  for (const rows of Object.values(networkInterfaces())) {
    for (const row of rows ?? []) if (row.family === 'IPv4') addresses.add(row.address)
  }
  return addresses
}

export function isPrivateIPv4(address) {
  const [a, b] = address.split('.').map(Number)
  return a === 10 || a === 192 && b === 168 || a === 172 && b >= 16 && b <= 31
    || a === 100 && b >= 64 && b <= 127 || a === 169 && b === 254
}

function secureHeaders(type = 'text/html; charset=utf-8') {
  return {
    'cache-control': 'no-store',
    'content-type': type,
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  }
}

function loginPage(error = '') {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ghost DSH Station 登录</title><style>
body{font:16px -apple-system,BlinkMacSystemFont,sans-serif;min-height:100vh;margin:0;display:grid;place-items:center;background:#f5f6f8;color:#202124}
main{box-sizing:border-box;width:min(380px,calc(100vw - 40px));padding:32px;border-radius:16px;background:white;box-shadow:0 12px 36px #0002}
h1{font-size:22px;margin:0 0 12px}p{color:#555}input,button{box-sizing:border-box;width:100%;padding:12px;margin-top:12px;font:inherit;border-radius:8px}input{border:1px solid #aaa}button{border:0;background:#2563eb;color:#fff;cursor:pointer}.error{color:#b42318}
</style></head><body><main><h1>Ghost DSH Station</h1><p>输入访问密码，打开当前运行的 DSH。</p>${error ? `<p class="error">${error}</p>` : ''}<form method="post" action="/login"><input aria-label="访问密码" name="password" type="password" autocomplete="current-password" required autofocus><button type="submit">登录</button></form></main></body></html>`
}

async function readBody(request) {
  let size = 0
  const chunks = []
  for await (const chunk of request) {
    size += chunk.byteLength
    if (size > MAX_BODY_BYTES) return undefined
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function cookieValue(request, nameToRead) {
  for (const part of (request.headers.cookie ?? '').split(';')) {
    const [name, value] = part.trim().split('=', 2)
    if (name === nameToRead) return value
  }
  return undefined
}

function upstreamHeaders(request, upstreamPort, backendCookie = '') {
  const headers = { ...request.headers, host: `127.0.0.1:${upstreamPort}` }
  if (headers.origin !== undefined) headers.origin = `http://127.0.0.1:${upstreamPort}`
  if (headers.cookie !== undefined) {
    headers.cookie = headers.cookie.split(';').filter(part => ![COOKIE_NAME, BOTS_COOKIE].includes(part.trim().split('=', 1)[0])).join('; ')
  }
  if (backendCookie) {
    const names = new Set(backendCookie.split(';').map(part => part.trim().split('=', 1)[0]))
    const existing = (headers.cookie ?? '').split(';').filter(part => part.trim() && !names.has(part.trim().split('=', 1)[0]))
    headers.cookie = [...existing, backendCookie].join('; ')
  }
  delete headers['x-forwarded-for']
  delete headers['x-forwarded-host']
  delete headers['x-forwarded-proto']
  return headers
}

/** HTTP/WebSocket bridge with automatic loopback access and password-authenticated LAN access. */
export async function startLanGateway({ port = 3081, host, upstreamPort, password, authenticatedUrl, sessions: sharedSessions,
  allowLanSettings = false, available = () => true, bots = false }) {
  const cookieName = bots ? BOTS_COOKIE : COOKIE_NAME
  host ??= '0.0.0.0'
  if (host !== '0.0.0.0' && (!localAddresses().has(host) || host !== '127.0.0.1' && !isPrivateIPv4(host))) {
    throw new Error('LAN gateway must bind all IPv4 interfaces or an owned private IPv4 address')
  }
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535 || upstreamPort !== null &&
    (!Number.isSafeInteger(upstreamPort) || upstreamPort < 1 || upstreamPort > 65535 || port === upstreamPort)) throw new Error('Invalid LAN gateway ports')
  if (typeof password !== 'string' || password.length === 0 || typeof authenticatedUrl !== 'function') throw new Error('LAN gateway requires a password and DSH URL source')
  let currentPassword = password
  let passwordRevision = 0
  let upstreamRevision = 0
  let localAuthentication
  const sessions = sharedSessions ?? new Map()
  const backendCookies = new Map()
  const failures = new Map()
  const upgradedSockets = new Map()
  const pendingUpgrades = new Set()
  const upstreamRequests = new Set()
  const trackRequest = target => {
    upstreamRequests.add(target)
    target.once('close', () => upstreamRequests.delete(target))
    return target
  }
  // The same port also answers on loopback so the Mac can open host Settings locally.
  const acceptedHosts = new Set([host, '127.0.0.1', 'localhost'])
  let listeningPort = port

  const validHost = request => {
    try {
      const authority = new URL(`http://${request.headers.host}`)
      return authority.host === request.headers.host?.toLowerCase()
        && authority.port === String(listeningPort) && (host === '0.0.0.0'
          ? localAddresses().has(authority.hostname) && (authority.hostname === '127.0.0.1' || authority.hostname === 'localhost' || isPrivateIPv4(authority.hostname))
          : acceptedHosts.has(authority.hostname))
    } catch { return false }
  }
  const sameOrigin = request => {
    if (request.headers['sec-fetch-site'] === 'cross-site') return false
    // WebKit webviews and privacy modes submit same-origin forms with the opaque origin "null".
    if (request.headers.origin === undefined || request.headers.origin === 'null') return true
    try { return new URL(request.headers.origin).origin === `http://${request.headers.host}` }
    catch { return false }
  }
  const directLoopback = request => {
    const site = request.headers['sec-fetch-site']
    return request.headers.host === `127.0.0.1:${listeningPort}`
      && request.socket.localAddress === '127.0.0.1'
      && request.socket.remoteAddress?.startsWith('127.')
      && request.headers.origin !== 'null'
      && (site === undefined || site === 'none' || site === 'same-origin')
      && request.headers.forwarded === undefined
      && request.headers['x-forwarded-for'] === undefined
      && request.headers['x-forwarded-host'] === undefined
      && request.headers['x-forwarded-proto'] === undefined
  }
  const sessionCookie = request => {
    const key = cookieValue(request, cookieName)
    if (!key) return undefined
    const expiry = sessions.get(key)
    const cookie = backendCookies.get(key)
    if (expiry === undefined || expiry <= Date.now() || !cookie) {
      sessions.delete(key)
      backendCookies.delete(key)
      return undefined
    }
    return cookie
  }
  const exchangeHostCookie = async () => {
    const revision = upstreamRevision
    const url = new URL(authenticatedUrl())
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.port !== String(upstreamPort)
      || url.pathname !== '/' || !url.searchParams.has('token') || url.username || url.password) throw new Error('Invalid DSH URL')
    const exchange = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) })
    const cookies = exchange.headers.getSetCookie()
    await exchange.body?.cancel()
    if (revision !== upstreamRevision || ![200, 303].includes(exchange.status) || cookies.length === 0) {
      throw new Error('DSH authentication unavailable')
    }
    return cookies.map(cookie => cookie.split(';', 1)[0]).join('; ')
  }
  const localHostCookie = () => {
    if (localAuthentication?.expiresAt > Date.now()) return localAuthentication.cookie
    const entry = { expiresAt: Date.now() + SESSION_MS, cookie: exchangeHostCookie().catch(error => {
      if (localAuthentication === entry) localAuthentication = undefined
      throw error
    }) }
    localAuthentication = entry
    return entry.cookie
  }
  const hostCookie = async request => directLoopback(request) ? localHostCookie() : sessionCookie(request)
  const reject = (response, code) => {
    response.writeHead(code, secureHeaders('text/plain; charset=utf-8'))
    response.end(code === 403 ? 'forbidden\n' : code === 503 ? 'DSH 服务不可用（service unavailable）。请在启动器检查服务状态后重连 Web。\n' : 'authentication required\n')
  }

  const proxy = (request, response, backendCookie) => {
    if (response.destroyed) return
    const proxyHeaders = upstreamHeaders(request, upstreamPort, backendCookie)
    const target = trackRequest(http.request({ hostname: '127.0.0.1', port: upstreamPort, method: request.method,
      path: request.url, headers: proxyHeaders }, upstream => {
      response.writeHead(upstream.statusCode ?? 502, upstream.headers)
      upstream.pipe(response)
    }))
    response.once('close', () => { if (!response.writableFinished) target.destroy() })
    target.on('error', () => {
      if (!response.headersSent) reject(response, 503); else response.destroy()
    })
    request.pipe(target)
  }

  const onRequest = async (request, response) => {
    if (!validHost(request) || !sameOrigin(request)) { reject(response, 403); return }
    if (request.method === 'GET' && request.url === '/login') {
      if (directLoopback(request)) {
        response.writeHead(303, { ...secureHeaders(), location: '/' })
        response.end()
        return
      }
      response.writeHead(200, secureHeaders())
      response.end(loginPage())
      return
    }
    if (request.method === 'POST' && request.url === '/login') {
      const address = request.socket.remoteAddress ?? 'unknown'
      const failure = failures.get(address)
      if (failure?.until > Date.now()) { reject(response, 429); return }
      if (!request.headers['content-type']?.startsWith('application/x-www-form-urlencoded')) { reject(response, 415); return }
      const body = await readBody(request)
      const submitted = body === undefined ? undefined : new URLSearchParams(body).get('password')
      if (typeof submitted !== 'string' || !secretMatches(submitted, currentPassword)) {
        const count = (failure?.count ?? 0) + 1
        failures.set(address, { count, until: count >= 5 ? Date.now() + LOCKOUT_MS : 0 })
        response.writeHead(body === undefined ? 413 : 401, secureHeaders())
        response.end(loginPage(body === undefined ? '请求过大' : '密码错误'))
        return
      }
      const revision = passwordRevision
      let backendCookie
      try {
        if (!await available() || upstreamPort === null) { reject(response, 503); return }
        backendCookie = await exchangeHostCookie()
      } catch { reject(response, 503); return }
      if (revision !== passwordRevision) { reject(response, 401); return }
      failures.delete(address)
      const session = randomBytes(32).toString('base64url')
      sessions.set(session, Date.now() + SESSION_MS)
      backendCookies.set(session, backendCookie)
      response.writeHead(303, { ...secureHeaders('text/plain; charset=utf-8'),
        'set-cookie': `${cookieName}=${session}; Max-Age=${SESSION_MS / 1000}; HttpOnly; SameSite=Strict; Path=/`,
        location: '/' })
      response.end('redirecting\n')
      return
    }
    if (!await available() || upstreamPort === null) { reject(response, 503); return }
    let backendCookie
    try { backendCookie = await hostCookie(request) }
    catch { reject(response, 503); return }
    if (!backendCookie) {
      if (request.method === 'GET' && (request.url?.split('?', 1)[0] === '/' || request.headers.accept?.includes('text/html'))) {
        response.writeHead(200, secureHeaders())
        response.end(loginPage())
      } else reject(response, 401)
      return
    }
    const address = request.socket.remoteAddress ?? ''
    const loopback = address === '::1' || address.startsWith('127.') || address.startsWith('::ffff:127.')
    const path = new URL(request.url ?? '/', 'http://gateway.invalid').pathname
    if (!loopback && path.startsWith('/api/station-codex-auth/')) { reject(response, 403); return }
    if (!allowLanSettings && !loopback && request.method === 'POST' && SETTINGS_WRITES.has(path)) {
      reject(response, 403); return
    }
    proxy(request, response, backendCookie)
  }

  const onUpgrade = async (request, socket, head) => {
    pendingUpgrades.add(socket)
    socket.once('close', () => pendingUpgrades.delete(socket))
    if (!validHost(request) || !sameOrigin(request)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      return
    }
    if (!await available() || upstreamPort === null) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
      return
    }
    let backendCookie
    try { backendCookie = await hostCookie(request) }
    catch {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
      return
    }
    if (!backendCookie) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      return
    }
    if (socket.destroyed) return
    const target = trackRequest(http.request({ hostname: '127.0.0.1', port: upstreamPort, path: request.url,
      headers: upstreamHeaders(request, upstreamPort, backendCookie) }))
    socket.once('close', () => target.destroy())
    target.on('upgrade', (upstream, upstreamSocket, upstreamHead) => {
      pendingUpgrades.delete(socket)
      if (socket.destroyed) { upstreamSocket.destroy(); return }
      const lines = [`HTTP/1.1 ${upstream.statusCode} ${upstream.statusMessage}`]
      for (let i = 0; i < upstream.rawHeaders.length; i += 2) lines.push(`${upstream.rawHeaders[i]}: ${upstream.rawHeaders[i + 1]}`)
      socket.write(`${lines.join('\r\n')}\r\n\r\n`)
      if (head.length) upstreamSocket.write(head)
      if (upstreamHead.length) socket.write(upstreamHead)
      upgradedSockets.set(socket, upstreamSocket)
      socket.once('close', () => { upgradedSockets.delete(socket); upstreamSocket.destroy() })
      upstreamSocket.once('close', () => socket.destroy())
      socket.on('error', () => upstreamSocket.destroy())
      upstreamSocket.on('error', () => socket.destroy())
      socket.pipe(upstreamSocket).pipe(socket)
    })
    target.on('response', () => socket.destroy())
    target.on('error', () => socket.destroy())
    target.end()
  }

  const listenOnce = (instance, bindHost, bindPort) => new Promise((resolve, reject) => {
    instance.once('error', reject)
    instance.listen(bindPort, bindHost, () => { instance.off('error', reject); resolve() })
  })
  const servers = [http.createServer(onRequest)]
  servers[0].on('upgrade', onUpgrade)
  await listenOnce(servers[0], host, port)
  listeningPort = servers[0].address().port
  if (host !== '127.0.0.1' && host !== '0.0.0.0') {
    const loopback = http.createServer(onRequest)
    loopback.on('upgrade', onUpgrade)
    try {
      await listenOnce(loopback, '127.0.0.1', listeningPort)
      servers.push(loopback)
    } catch (error) {
      await new Promise(resolve => { servers[0].closeAllConnections(); servers[0].close(resolve) })
      throw error
    }
  }
  return {
    port: listeningPort,
    localUrl: `http://127.0.0.1:${listeningPort}/`,
    setUpstreamPort(next) {
      if (!Number.isSafeInteger(next) || next < 1 || next > 65535 || next === listeningPort) throw new Error('Invalid LAN gateway upstream port')
      upstreamPort = next
      upstreamRevision++
      localAuthentication = undefined
      backendCookies.clear()
    },
    get lanUrls() {
      const addresses = host === '0.0.0.0' ? [...localAddresses()].filter(isPrivateIPv4) : host === '127.0.0.1' ? [] : [host]
      return addresses.map(address => `http://${address}:${listeningPort}/`)
    },
    setPassword(next) {
      if (typeof next !== 'string' || next.length === 0) throw new Error('Password must not be empty')
      currentPassword = next
      passwordRevision++
      sessions.clear()
      backendCookies.clear()
      failures.clear()
      for (const [socket, upstream] of upgradedSockets) { socket.destroy(); upstream.destroy() }
    },
    close: () => new Promise(resolve => {
      for (const target of upstreamRequests) target.destroy()
      for (const socket of pendingUpgrades) socket.destroy()
      for (const [socket, upstream] of upgradedSockets) { socket.destroy(); upstream.destroy() }
      let pending = servers.length
      for (const instance of servers) {
        instance.close(() => { if (--pending === 0) resolve() })
        instance.closeAllConnections()
      }
    }),
  }
}

/** Keep the Host private. Only a configured Station password enables LAN access. */
export async function startBotsGateway({ port, password, allowLanSettings }, admission) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 33080) throw new Error('bots 端口无效或与主 Web 冲突')
  const url = new URL(admission.url)
  url.hostname = '127.0.0.1'
  return startLanGateway({ bots: true, port, upstreamPort: Number(url.port),
    host: password ? '0.0.0.0' : '127.0.0.1', password: password || randomBytes(32).toString('hex'),
    allowLanSettings, authenticatedUrl: () => url.href, available: () => !admission.locked })
}
