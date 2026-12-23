import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'

const MAX_REDIRECTS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const BUILTIN_REDIRECT_HOSTS = ['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'registry.npmjs.org']
const PROGRESS_INTERVAL_MS = 100
const MAX_MANIFEST_BYTES = 256 * 1024
const TAR_TIMEOUT_MS = 4000
const MAX_STDERR_BYTES = 8192

export class DownloadError extends Error {
  constructor(code, message, options) {
    super(message || code, options)
    this.name = 'DownloadError'
    this.code = code
  }
}

const errorMessage = value => value && value.message ? value.message : String(value)
const cancelledError = reason => new DownloadError('cancelled', '下载已取消', reason === undefined ? undefined : { cause: reason })
const invalidRedirect = message => new DownloadError('invalid-redirect', message)

function normalizeHost(host) {
  return String(host || '').trim().toLowerCase().replace(/\.$/, '')
}

function invalidOptions(message) {
  return new DownloadError('invalid-options', message)
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function decodeSri(encoded, expectedBytes) {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.length !== expectedBytes) return null
  if (bytes.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')) return null
  return bytes.toString('hex')
}

// Accepts "sha256:<hex>", "sha512:<hex>" and npm SRI tokens, possibly with several
// whitespace-separated entries. The strongest supported algorithm is authoritative.
function parseExpectedDigest(value) {
  if (typeof value !== 'string' || !value.trim()) throw new DownloadError('invalid-digest', '安装包摘要格式无效')
  const lengths = { sha256: 64, sha512: 128 }
  const sizes = { sha256: 32, sha512: 64 }
  const digests = { sha256: [], sha512: [] }
  for (const token of value.trim().split(/\s+/)) {
    let match = /^sha(256|512):([0-9a-f]+)$/i.exec(token)
    if (match) {
      const algorithm = 'sha' + match[1]
      const hex = match[2].toLowerCase()
      if (hex.length === lengths[algorithm]) digests[algorithm].push(hex)
      continue
    }
    match = /^sha(256|512)-([A-Za-z0-9+/]+={0,2})(?:\?[^\s]*)?$/i.exec(token)
    if (match) {
      const algorithm = 'sha' + match[1]
      const hex = decodeSri(match[2], sizes[algorithm])
      if (hex) digests[algorithm].push(hex)
    }
  }
  if (digests.sha512.length) return { algorithm: 'sha512', digests: digests.sha512 }
  if (digests.sha256.length) return { algorithm: 'sha256', digests: digests.sha256 }
  throw new DownloadError('invalid-digest', '不支持的安装包摘要格式（仅支持 sha256 / sha512）')
}

function buildAllowedHosts(initialHost, allowedRedirectHosts) {
  const exact = new Set(BUILTIN_REDIRECT_HOSTS.map(normalizeHost))
  exact.add(initialHost)
  const suffixes = []
  if (initialHost === 'npmjs.org' || initialHost.endsWith('.npmjs.org')) suffixes.push('.npmjs.org')
  if (allowedRedirectHosts !== undefined) {
    if (!Array.isArray(allowedRedirectHosts)) throw invalidOptions('allowedRedirectHosts 必须是字符串数组')
    for (const raw of allowedRedirectHosts) {
      if (typeof raw !== 'string' || !raw.trim()) throw invalidOptions('allowedRedirectHosts 包含无效主机名')
      const host = normalizeHost(raw)
      if (host.startsWith('*.')) {
        const suffix = host.slice(1)
        if (suffix.length < 2) throw invalidOptions('allowedRedirectHosts 通配主机无效')
        suffixes.push(suffix)
      } else {
        if (host.includes('/') || host.includes(':') || host.startsWith('.')) throw invalidOptions('allowedRedirectHosts 只接受主机名')
        exact.add(host)
      }
    }
  }
  return { exact, suffixes }
}

function isAllowedHost(host, allowed) {
  return allowed.exact.has(host) || allowed.suffixes.some(suffix => host.endsWith(suffix) && host.length > suffix.length)
}

function validateDestination(url) {
  if (!url || url.protocol !== 'https:') throw invalidRedirect('重定向目标必须使用 HTTPS')
  if (url.username || url.password) throw invalidRedirect('重定向目标不能包含凭据')
  if (!url.hostname) throw invalidRedirect('重定向目标缺少主机名')
  if (url.port) throw invalidRedirect('重定向目标不能指定非默认端口')
}

function validateOptions(options) {
  if (!isPlainObject(options)) throw invalidOptions('options 必须是对象')
  if (typeof options.destinationDirectory !== 'string' || !options.destinationDirectory) throw invalidOptions('destinationDirectory 必须是非空路径')
  if (typeof options.expectedName !== 'string' || !options.expectedName) throw invalidOptions('expectedName 必须是非空字符串')
  if (typeof options.expectedVersion !== 'string' || !options.expectedVersion) throw invalidOptions('expectedVersion 必须是非空字符串')
  if (options.expectedSize !== undefined && (!Number.isSafeInteger(options.expectedSize) || options.expectedSize < 0)) throw invalidOptions('expectedSize 必须是非负安全整数')
  const idleTimeoutMs = options.idleTimeoutMs === undefined ? 30000 : options.idleTimeoutMs
  if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) throw invalidOptions('idleTimeoutMs 必须是正数')
  if (options.onProgress !== undefined && typeof options.onProgress !== 'function') throw invalidOptions('onProgress 必须是函数')
  const request = options.request === undefined ? globalThis.fetch : options.request
  if (typeof request !== 'function') throw invalidOptions('request 必须是 fetch 兼容函数')
  const externalSignal = options.signal === undefined ? new AbortController().signal : options.signal
  if (!externalSignal || typeof externalSignal.aborted !== 'boolean' || typeof externalSignal.addEventListener !== 'function') throw invalidOptions('signal 必须是 AbortSignal')
  let startUrl
  try {
    startUrl = new URL(options.url)
  } catch {
    throw new DownloadError('invalid-url', '下载地址无效')
  }
  if (startUrl.protocol !== 'https:') throw new DownloadError('invalid-url', '下载地址必须使用 HTTPS')
  if (startUrl.username || startUrl.password) throw new DownloadError('invalid-url', '下载地址不能包含凭据')
  const expectedDigest = options.expectedDigest === undefined ? null : parseExpectedDigest(options.expectedDigest)
  const allowed = buildAllowedHosts(normalizeHost(startUrl.hostname), options.allowedRedirectHosts)
  if (externalSignal.aborted) throw cancelledError(externalSignal.reason)
  return { options, request, externalSignal, idleTimeoutMs, startUrl, allowed, expectedDigest, expectedSize: options.expectedSize, onProgress: options.onProgress }
}

function getHeader(response, name) {
  const headers = response && response.headers
  if (!headers) return null
  if (typeof headers.get === 'function') {
    try { return headers.get(name) } catch { return null }
  }
  if (typeof headers === 'object') {
    for (const key of Object.keys(headers)) if (key.toLowerCase() === name) return headers[key]
  }
  return null
}

function getStatus(response) {
  if (Number.isInteger(response && response.status)) return response.status
  return response && response.ok === true ? 200 : 0
}

function responseIsOk(response, status) {
  if (typeof (response && response.ok) === 'boolean') return response.ok
  return status >= 200 && status < 300
}

function cancelResponse(response) {
  try {
    const pending = response && response.body && response.body.cancel && response.body.cancel()
    if (pending && typeof pending.catch === 'function') pending.catch(() => {})
  } catch { /* best effort; teardown must not wait for a stubborn body */ }
}

function readContentLength(response) {
  const raw = getHeader(response, 'content-length')
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return null
  const value = Number(raw.trim())
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function responseIsPlain(response) {
  const raw = getHeader(response, 'content-encoding')
  if (typeof raw !== 'string') return true
  const value = raw.trim().toLowerCase()
  return value === '' || value === 'identity'
}

function chunkBuffer(value) {
  if (typeof value === 'string') return Buffer.from(value)
  if (value instanceof ArrayBuffer) return Buffer.from(value)
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  return null
}

async function writeAll(handle, bytes) {
  let offset = 0
  while (offset < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset)
    if (!bytesWritten) throw new Error('写入安装包失败：写入长度为 0')
    offset += bytesWritten
  }
}

class DownloadWatchdog {
  constructor({ externalSignal, controller, idleTimeoutMs }) {
    this.externalSignal = externalSignal
    this.controller = controller
    this.idleTimeoutMs = idleTimeoutMs
    this.pending = null
    this.timer = null
    this.idleError = null
    this.disposed = false
    this.onExternalAbort = () => {
      if (this.disposed) return
      this.clearTimer()
      const error = cancelledError(this.externalSignal.reason)
      this.failPending(error)
      try { this.controller.abort(this.externalSignal.reason === undefined ? error : this.externalSignal.reason) } catch { /* ignore */ }
    }
  }

  start() {
    this.externalSignal.addEventListener('abort', this.onExternalAbort, { once: true })
    if (this.externalSignal.aborted) {
      this.onExternalAbort()
      return
    }
    this.resetTimer()
  }

  clearTimer() {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  resetTimer() {
    this.clearTimer()
    if (this.disposed || this.externalSignal.aborted || this.idleError) return
    this.timer = setTimeout(() => this.onIdle(), this.idleTimeoutMs)
  }

  disarm() {
    this.clearTimer()
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.clearTimer()
    this.externalSignal.removeEventListener('abort', this.onExternalAbort)
  }

  onIdle() {
    this.timer = null
    if (this.disposed || this.externalSignal.aborted || this.idleError) return
    const error = new DownloadError('idle-timeout', '下载连续 ' + this.idleTimeoutMs + ' 毫秒没有收到有效数据')
    this.idleError = error
    this.failPending(error)
    try { this.controller.abort(error) } catch { /* ignore */ }
  }

  failPending(error) {
    const pending = this.pending
    if (!pending) return
    this.pending = null
    pending.reject(error)
  }

  hasFailed() {
    return this.disposed || this.externalSignal.aborted || Boolean(this.idleError)
  }

  assertHealthy() {
    if (this.externalSignal.aborted) throw cancelledError(this.externalSignal.reason)
    if (this.idleError) throw this.idleError
    if (this.controller.signal.aborted) throw cancelledError(this.controller.signal.reason)
  }

  wait(promise) {
    try { this.assertHealthy() } catch (error) { return Promise.reject(error) }
    return new Promise((resolve, reject) => {
      if (this.pending) {
        reject(new DownloadError('internal-error', '下载器内部已有等待中的读取'))
        return
      }
      const entry = { resolve, reject }
      this.pending = entry
      Promise.resolve(promise).then(value => {
        if (this.pending !== entry) return
        this.pending = null
        resolve(value)
      }, error => {
        if (this.pending !== entry) return
        this.pending = null
        if (this.externalSignal.aborted) reject(cancelledError(this.externalSignal.reason))
        else if (this.idleError) reject(this.idleError)
        else if (error instanceof DownloadError) reject(error)
        else reject(new DownloadError('network', '下载网络错误：' + errorMessage(error), { cause: error }))
      })
    })
  }
}

function verifyPackageArchive(archivePath, expectedName, expectedVersion, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(cancelledError(signal.reason))
      return
    }
    let child
    try {
      child = spawn('/usr/bin/tar', ['-xOzf', archivePath, 'package/package.json'], { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      reject(new DownloadError('invalid-package', '无法读取安装包元数据：' + errorMessage(error), { cause: error }))
      return
    }
    let settled = false
    let outputBytes = 0
    let stderr = ''
    const output = []
    const cleanup = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
    const fail = error => {
      if (settled) return
      settled = true
      cleanup()
      try { child.kill('SIGKILL') } catch { /* already gone */ }
      reject(error)
    }
    const succeed = value => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }
    const onAbort = () => fail(cancelledError(signal.reason))
    signal.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => fail(new DownloadError('invalid-package', '读取安装包元数据超时（' + TAR_TIMEOUT_MS + ' 毫秒）')), TAR_TIMEOUT_MS)
    child.stdout.on('data', chunk => {
      if (settled) return
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      outputBytes += buffer.length
      if (outputBytes > MAX_MANIFEST_BYTES) {
        fail(new DownloadError('invalid-package', '安装包元数据超过 ' + MAX_MANIFEST_BYTES + ' 字节限制'))
        return
      }
      output.push(buffer)
    })
    child.stderr.on('data', chunk => {
      if (stderr.length >= MAX_STDERR_BYTES) return
      stderr = (stderr + chunk.toString('utf8')).slice(0, MAX_STDERR_BYTES)
    })
    child.on('error', error => fail(new DownloadError('invalid-package', '无法校验安装包归档：' + errorMessage(error), { cause: error })))
    child.on('close', (exitCode, exitSignal) => {
      if (settled) return
      if (signal.aborted) return fail(cancelledError(signal.reason))
      if (exitSignal || exitCode !== 0) {
        return fail(new DownloadError('invalid-package', '安装包不是有效的 tar.gz 归档' + (stderr ? '：' + stderr.slice(0, 300) : '')))
      }
      if (!outputBytes) return fail(new DownloadError('invalid-package', '安装包缺少 package/package.json'))
      let manifest
      try {
        manifest = JSON.parse(Buffer.concat(output, outputBytes).toString('utf8'))
      } catch (error) {
        return fail(new DownloadError('invalid-package', '安装包 package/package.json 不是有效 JSON', { cause: error }))
      }
      if (!isPlainObject(manifest)) return fail(new DownloadError('invalid-package', '安装包 package/package.json 不是对象'))
      if (manifest.name !== expectedName) return fail(new DownloadError('invalid-package', '安装包名称与预期不符'))
      if (manifest.version !== expectedVersion) return fail(new DownloadError('invalid-package', '安装包版本与预期不符'))
      const dsh = manifest.dsh
      if (!isPlainObject(dsh) || !Object.prototype.hasOwnProperty.call(dsh, 'bundle') || dsh.bundle === null || dsh.bundle === false) {
        return fail(new DownloadError('invalid-package', '安装包缺少 dsh.bundle 声明'))
      }
      succeed(manifest)
    })
  })
}

function digestMatches(expected, actual) {
  if (!expected) return true
  const actualBytes = Buffer.from(actual[expected.algorithm], 'hex')
  return expected.digests.some(hex => {
    const candidate = Buffer.from(hex, 'hex')
    return candidate.length === actualBytes.length && timingSafeEqual(candidate, actualBytes)
  })
}

export async function downloadVerifiedArchive(options) {
  const config = validateOptions(options)
  const { request, externalSignal, idleTimeoutMs, startUrl, allowed, expectedDigest, expectedSize, onProgress } = config
  const destinationDirectory = options.destinationDirectory
  const partPath = join(destinationDirectory, randomUUID() + '.part')
  const controller = new AbortController()
  let handle = null
  let reader = null
  let watchdog = null
  let received = 0
  let total = expectedSize === undefined ? null : expectedSize
  let lastProgressAt = -Infinity
  let lastReceived = -1
  let lastTotal = null
  let lastPhase = null

  const reportProgress = (bytes, reportedTotal, phase, force = false) => {
    const now = Date.now()
    const changed = bytes !== lastReceived || reportedTotal !== lastTotal || phase !== lastPhase
    const leadingChunk = phase === 'downloading' && lastPhase === 'downloading' && lastReceived === 0 && bytes > 0
    if (!changed) return
    if (!force && !leadingChunk && now - lastProgressAt < PROGRESS_INTERVAL_MS) return
    lastProgressAt = now
    lastReceived = bytes
    lastTotal = reportedTotal
    lastPhase = phase
    const event = { received: bytes, total: reportedTotal === null || reportedTotal === undefined ? null : reportedTotal, phase }
    try {
      const pending = onProgress ? onProgress(event) : undefined
      if (pending && typeof pending.then === 'function') pending.then(undefined, () => {})
    } catch { /* observer errors must not break a download */ }
  }

  const closePartHandle = async () => {
    if (!handle) return
    const closing = handle
    handle = null
    await closing.close()
  }

  try {
    await mkdir(destinationDirectory, { recursive: true, mode: 0o700 })
    handle = await open(partPath, 'wx', 0o600)
    watchdog = new DownloadWatchdog({ externalSignal, controller, idleTimeoutMs })
    watchdog.start()

    let currentUrl = startUrl
    let redirects = 0
    let response
    while (true) {
      watchdog.assertHealthy()
      let lateAbandoned = false
      const requestPromise = Promise.resolve().then(() => request(currentUrl.href, {
        redirect: 'manual',
        signal: controller.signal,
        headers: { accept: 'application/octet-stream, application/gzip, */*' },
      }))
      requestPromise.then(result => {
        if (lateAbandoned || watchdog.hasFailed()) cancelResponse(result)
      }, () => {})
      try {
        response = await watchdog.wait(requestPromise)
      } catch (error) {
        lateAbandoned = true
        throw error
      }
      try { watchdog.assertHealthy() } catch (error) { cancelResponse(response); throw error }
      if (!response || typeof response !== 'object') throw new DownloadError('network', '下载请求未返回有效响应')
      watchdog.resetTimer()
      const status = getStatus(response)
      if (REDIRECT_STATUSES.has(status)) {
        const location = getHeader(response, 'location')
        cancelResponse(response)
        if (redirects >= MAX_REDIRECTS) throw invalidRedirect('下载重定向超过 ' + MAX_REDIRECTS + ' 次限制')
        if (typeof location !== 'string' || !location.trim()) throw invalidRedirect('下载重定向缺少 Location')
        let nextUrl
        try { nextUrl = new URL(location.trim(), currentUrl) } catch { throw invalidRedirect('下载重定向地址无效') }
        validateDestination(nextUrl)
        const host = normalizeHost(nextUrl.hostname)
        if (!isAllowedHost(host, allowed)) throw invalidRedirect('下载重定向目标主机不在允许列表：' + host)
        redirects += 1
        currentUrl = nextUrl
        response = null
        continue
      }
      if (!responseIsOk(response, status)) {
        cancelResponse(response)
        const error = new DownloadError('http', '下载服务器返回 HTTP ' + status)
        error.status = status
        throw error
      }
      break
    }

    watchdog.assertHealthy()
    const plain = responseIsPlain(response)
    const contentLength = readContentLength(response)
    if (plain && expectedSize !== undefined && contentLength !== null && contentLength > expectedSize) {
      cancelResponse(response)
      throw new DownloadError('too-large', '安装包响应大小超过预期 ' + expectedSize + ' 字节')
    }
    total = expectedSize !== undefined ? expectedSize : (plain ? contentLength : null)
    reportProgress(0, total, 'downloading', true)
    watchdog.resetTimer()

    const body = response.body
    if (!body) { cancelResponse(response); throw new DownloadError('network', '下载响应没有正文') }
    if (body) {
      if (typeof body.getReader !== 'function') {
        cancelResponse(response)
        throw new DownloadError('network', '下载响应正文不可读取')
      }
      reader = body.getReader()
      const sha256 = createHash('sha256')
      const sha512 = createHash('sha512')
      while (true) {
        watchdog.assertHealthy()
        const chunk = await watchdog.wait(reader.read())
        if (chunk && chunk.done) break
        const bytes = chunkBuffer(chunk ? chunk.value : null)
        if (bytes === null) {
          if (chunk && chunk.value == null) continue
          throw new DownloadError('network', '下载响应包含无效数据块')
        }
        if (!bytes.length) continue
        watchdog.assertHealthy()
        if (expectedSize !== undefined && received + bytes.length > expectedSize) {
          throw new DownloadError('too-large', '安装包大小超过预期 ' + expectedSize + ' 字节')
        }
        try {
          await writeAll(handle, bytes)
        } catch (error) {
          throw new DownloadError('write-failed', '写入安装包临时文件失败：' + errorMessage(error), { cause: error })
        }
        received += bytes.length
        sha256.update(bytes)
        sha512.update(bytes)
        watchdog.resetTimer()
        reportProgress(received, total, 'downloading')
      }
      watchdog.disarm()
      watchdog.assertHealthy()
      reportProgress(received, total, 'downloading', true)
      try {
        await closePartHandle()
      } catch (error) {
        throw new DownloadError('write-failed', '关闭安装包临时文件失败：' + errorMessage(error), { cause: error })
      }
      watchdog.assertHealthy()
      reportProgress(received, received, 'verifying', true)
      if (expectedSize !== undefined && received !== expectedSize) {
        throw new DownloadError('size-mismatch', '安装包大小不符：预期 ' + expectedSize + ' 字节，实际 ' + received + ' 字节')
      }
      const actual = { sha256: sha256.digest('hex'), sha512: sha512.digest('hex') }
      if (expectedDigest && !digestMatches(expectedDigest, actual)) {
        throw new DownloadError('digest-mismatch', '安装包 ' + expectedDigest.algorithm.toUpperCase() + ' 摘要与预期不一致')
      }
      await verifyPackageArchive(partPath, options.expectedName, options.expectedVersion, controller.signal)
      watchdog.assertHealthy()
      const archivePath = join(destinationDirectory, actual.sha256 + '.tgz')
      watchdog.assertHealthy()
      try { await rename(partPath, archivePath) }
      catch (error) { throw new DownloadError('write-failed', '保存已校验安装包失败：' + errorMessage(error), { cause: error }) }
      return { archivePath, bytes: received, sha256: actual.sha256, sha512: actual.sha512 }
    }

  } finally {
    try {
      if (reader) {
        const pending = reader.cancel()
        if (pending && typeof pending.catch === 'function') pending.catch(() => {})
      }
    } catch { /* cancellation must not wait for pending reads */ }
    if (watchdog) watchdog.dispose()
    if (handle) {
      try { await handle.close() } catch { /* best effort */ }
      handle = null
    }
    try { await rm(partPath, { force: true }) } catch { /* best effort */ }
  }
}