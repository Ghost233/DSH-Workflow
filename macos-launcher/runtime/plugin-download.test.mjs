import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { DownloadError, downloadVerifiedArchive } from './plugin-download.mjs'

const name = 'station-stream-probe', version = '1.0.0'
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'station-download-')), dir = join(root, 'build'), pkg = join(dir, 'package')
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name, version, dsh: { bundle: { patch: './cordis.patch.yml' } }, filler: 'x'.repeat(700) }))
  writeFileSync(join(pkg, 'cordis.patch.yml'), '[]\n')
  const tgz = join(root, 'fixture.tgz')
  execFileSync('/usr/bin/tar', ['-czf', tgz, '-C', dir, 'package'])
  const bytes = readFileSync(tgz)
  return { root, destination: join(root, 'staging'), bytes, sha256: createHash('sha256').update(bytes).digest('hex'),
    sha512: createHash('sha512').update(bytes).digest('hex'), digest: 'sha512-' + createHash('sha512').update(bytes).digest('base64') }
}
async function serve(t, bytes, kind) {
  const server = createServer((request, response) => {
    if (kind === 'stall') return
    if (kind === 'hang') { response.writeHead(200, { 'content-type': 'application/octet-stream' }); response.write(bytes.subarray(0, Math.max(1, Math.floor(bytes.length / 4)))); return }
    response.writeHead(200, { 'content-type': 'application/octet-stream' })
    const parts = kind === 'cancel' ? 120 : 12, step = Math.ceil(bytes.length / parts), interval = kind === 'cancel' ? 20 : 25
    let index = 0, timer
    const send = () => {
      if (index >= parts) { response.end(); return }
      const start = Math.min(bytes.length, index * step), end = Math.min(bytes.length, start + step)
      if (end > start) response.write(bytes.subarray(start, end))
      index += 1
      timer = setTimeout(send, interval)
    }
    response.on('close', () => clearTimeout(timer))
    timer = setTimeout(send, interval)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const base = `http://127.0.0.1:${server.address().port}`
  return (url, options = {}) => fetch(base + new URL(url).pathname, options)
}
function options(f, request, extra = {}) {
  return { url: 'https://registry.npmjs.org/' + name + '/-/' + name + '-' + version + '.tgz', destinationDirectory: f.destination,
    expectedName: name, expectedVersion: version, expectedDigest: f.digest, idleTimeoutMs: 100, request,
    allowedRedirectHosts: ['registry.npmjs.org'], ...extra }
}
function artifacts(directory) { return existsSync(directory) ? readdirSync(directory) : [] }

test('slow but progressing chunks reset idle timeout and unknown length reports received bytes', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, { recursive: true, force: true }))
  const request = await serve(t, f.bytes, 'slow')
  const events = []
  const started = Date.now()
  const result = await downloadVerifiedArchive(options(f, request, { onProgress: event => events.push(event) }))
  assert.ok(Date.now() - started > 100, 'whole transfer exceeds the no-progress bound while each chunk keeps making progress')
  assert.equal(result.bytes, f.bytes.length)
  assert.equal(result.sha256, f.sha256)
  assert.equal(result.sha512, f.sha512)
  assert.equal(readFileSync(result.archivePath).equals(f.bytes), true)
  const downloads = events.filter(event => event.phase === 'downloading')
  assert.ok(downloads.length >= 2 && downloads.at(-1).received === f.bytes.length)
  assert.ok(downloads.every(event => event.total === null), 'chunked HTTP response has unknown total length')
  assert.equal(events.at(-1).phase, 'verifying')
  assert.deepEqual(readdirSync(f.destination), [f.sha256 + '.tgz'], 'no half-download remains after success')
})

test('fully hung response is stopped by idle timeout and half-package is removed', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, { recursive: true, force: true }))
  const request = await serve(t, f.bytes, 'hang')
  const started = Date.now()
  await assert.rejects(downloadVerifiedArchive(options(f, request)), error => error instanceof DownloadError && error.code === 'idle-timeout')
  assert.ok(Date.now() - started < 900)
  assert.deepEqual(artifacts(f.destination), [])
})

test('cancel interrupts continuous slow progress promptly and removes the partial file', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, { recursive: true, force: true }))
  const request = await serve(t, f.bytes, 'cancel')
  const controller = new AbortController()
  let received = 0, abortedAt = 0
  const pending = downloadVerifiedArchive(options(f, request, { signal: controller.signal, idleTimeoutMs: 500, onProgress: event => {
    if (event.phase === 'downloading' && event.received > 0 && !abortedAt) { received = event.received; abortedAt = Date.now(); controller.abort() }
  } }))
  await assert.rejects(pending, error => error instanceof DownloadError && error.code === 'cancelled')
  assert.ok(received > 0)
  assert.ok(Date.now() - abortedAt < 1000, 'abort does not wait for the full slow response or another queued command')
  assert.deepEqual(artifacts(f.destination), [])
})

test('cancel interrupts a request waiting for headers and cleans up', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, { recursive: true, force: true }))
  const request = await serve(t, f.bytes, 'stall')
  const controller = new AbortController()
  const started = Date.now()
  const pending = downloadVerifiedArchive(options(f, request, { signal: controller.signal, idleTimeoutMs: 30_000 }))
  await delay(30); controller.abort()
  await assert.rejects(pending, error => error instanceof DownloadError && error.code === 'cancelled')
  assert.ok(Date.now() - started < 800)
  assert.deepEqual(artifacts(f.destination), [])
})

test('digest and package identity failures never leave staging bytes behind', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, { recursive: true, force: true }))
  const request = await serve(t, f.bytes, 'slow')
  await assert.rejects(downloadVerifiedArchive(options(f, request, { expectedDigest: 'sha256:' + '0'.repeat(64) })), error => error.code === 'digest-mismatch')
  assert.deepEqual(artifacts(f.destination), [])
  await assert.rejects(downloadVerifiedArchive(options(f, request, { expectedVersion: '2.0.0' })), error => error.code === 'invalid-package')
  assert.deepEqual(artifacts(f.destination), [])
})
test('redirects outside the allowed HTTPS release hosts are rejected before following', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, { recursive: true, force: true }))
  const visited = []
  const request = async url => { visited.push(url); return { status: 302, headers: new Headers({ location: 'https://evil.example/steal.tgz' }), body: { cancel() {} } } }
  await assert.rejects(downloadVerifiedArchive(options(f, request)), error => error instanceof DownloadError && error.code === 'invalid-redirect')
  assert.deepEqual(visited.length, 1)
  assert.deepEqual(artifacts(f.destination), [])
  await assert.rejects(downloadVerifiedArchive(options(f, async url => { visited.push(url); return { status: 302, headers: new Headers({ location: 'http://registry.npmjs.org/plain.tgz' }), body: { cancel() {} } } })), error => error.code === 'invalid-redirect')
})