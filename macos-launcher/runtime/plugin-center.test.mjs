import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createPluginCenter } from './plugin-center.mjs'
import { cleanupDownloadPartials, readStagedIndex, stagedArchivePath, stagedRoot } from './plugin-staging.mjs'

function archive(name, version) {
  const root = mkdtempSync(join(tmpdir(), 'station-center-fixture-')), dir = join(root, 'build'), pkg = join(dir, 'package')
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name, version, dsh: { bundle: { patch: './cordis.patch.yml' } }, filler: 'z'.repeat(900) }))
  writeFileSync(join(pkg, 'cordis.patch.yml'), '[]\n')
  const tgz = join(root, 'out.tgz'); execFileSync('/usr/bin/tar', ['-czf', tgz, '-C', dir, 'package'])
  const bytes = readFileSync(tgz); rmSync(root, { recursive: true, force: true })
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex'), sri: 'sha512-' + createHash('sha512').update(bytes).digest('base64') }
}
async function server(t, routes) {
  const http = createServer((req, res) => {
    const route = routes[new URL(req.url, 'http://x').pathname]
    if (!route) { res.writeHead(404); res.end(); return }
    if (route.json) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(route.json)); return }
    res.writeHead(200, { 'content-type': 'application/octet-stream' })
    const { bytes, interval = 25, parts = 12, hang = false } = route, step = Math.ceil(bytes.length / parts)
    if (hang) { res.write(bytes.subarray(0, Math.max(1, Math.floor(bytes.length / 4)))); return }
    let index = 0, timer; const send = () => { if (index >= parts) { res.end(); return } const start = Math.min(bytes.length, index * step), end = Math.min(bytes.length, start + step); if (end > start) res.write(bytes.subarray(start, end)); index += 1; timer = setTimeout(send, interval) }
    res.on('close', () => clearTimeout(timer)); timer = setTimeout(send, interval)
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve)); t.after(() => { http.closeAllConnections(); http.close() })
  const base = 'http://127.0.0.1:' + http.address().port
  return (url, options = {}) => fetch(base + new URL(url).pathname, options)
}
function setup(t, { alphaRoute, hang = false, idleTimeoutMs = 300, checkVersions } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'station-center-')), profileDir = join(root, 'profiles/desktop'), dataRoot = join(root, 'data')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const alpha = archive('alpha', '2.0.0'), beta = archive('beta', '1.2.0')
  mkdirSync(profileDir, { recursive: true })
  const canonicalBeta = 'https://github.com/acme/beta/releases/download/v1.0.0/beta-1.0.0.tgz'
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ dependencies: { alpha: '1.0.0', beta: canonicalBeta }, dsh: { profile: { bundles: ['alpha', 'beta'] } } }))
  const routes = {
    '/alpha/2.0.0': { json: { name: 'alpha', version: '2.0.0', dist: { tarball: 'https://registry.test/' + (hang ? 'hang-alpha.tgz' : 'alpha.tgz'), integrity: alpha.sri } } },
    '/alpha.tgz': { bytes: alpha.bytes, ...(alphaRoute ?? {}) }, '/hang-alpha.tgz': { bytes: alpha.bytes, hang: true },
    '/acme/beta/releases/download/v1.2.0/beta-1.2.0.tgz': { bytes: beta.bytes, interval: 20 } }
  const snapshots = []
  let available = true, host = { available: true, bundles: [
    { name: 'alpha', version: '1.0.0', enabled: true, installed: true, rows: [] },
    { name: 'beta', version: '1.0.0', enabled: true, installed: true, rows: [] }] }
  let request
  const ready = (async () => { request = await server(t, routes) })()
  const rows = () => [
    available && { source: 'DSH 当前配置', name: 'alpha', current: '1.0.0', latest: '2.0.0', updatable: true, status: 'installed', note: '', expected: null, githubBindable: false },
    available && { source: 'GitHub Release · acme/beta', name: 'beta', current: '1.0.0', latest: '1.2.0', updatable: true, status: 'installed', note: '', expected: null, githubBindable: false },
  ].filter(Boolean)
  let applyCalls = 0, center
  const create = async () => {
    await ready
    center = createPluginCenter({ resources: root, home: root, dataRoot, profileDir, idleTimeoutMs, request,
      checkVersions: checkVersions ?? (async () => ({ checkedAt: new Date().toISOString(), rows: rows() })),
      readConfig: async () => ({ npmStartup: 'profile', registry: 'https://registry.test/', plugins: [] }),
      readSources: async () => [{ package: 'beta', repository: 'acme/beta', localBinding: false }],
      fetchGithub: async () => ({ version: '1.2.0', url: 'https://github.com/acme/beta/releases/download/v1.2.0/beta-1.2.0.tgz', size: beta.bytes.length, digest: 'sha256:' + beta.sha256 }),
      probeHost: async () => host,
      applyHost: async fields => { applyCalls += 1; await delay(45); return { ok: true, version: fields.version, toVersion: fields.version, enableAfter: fields.enableAfter } },
      enableHost: async (name, enabled) => ({ ok: true, name, enabled, version: '1.0.0' }), onUpdate: snapshot => snapshots.push(snapshot) })
    await center.refresh(); return center
  }
  const waitFor = async predicate => { const end = Date.now() + 5000; while (Date.now() < end) { const value = predicate(center.view()); if (value) return value; await delay(15) } throw new Error('timed out waiting for center state: ' + JSON.stringify(center.view())) }
  t.after(async () => { if (center) await center.close() })
  return { root, profileDir, dataRoot, alpha, beta, create, waitFor, snapshots, setHost: value => { host = value }, getCenter: () => center, getApplyCalls: () => applyCalls }
}

test('one center downloads both npm and GitHub archives with live progress and durable records', async t => {
  const f = setup(t); const center = await f.create()
  await center.startDownloads([{ name: 'alpha', version: '2.0.0', source: 'npm' }, { name: 'beta', version: '1.2.0', source: 'github' }])
  await f.waitFor(view => view.rows.every(row => row.download?.phase === 'ready' && row.pending === true))
  for (const name of ['alpha', 'beta']) {
    const row = center.view().rows.find(item => item.name === name)
    assert.equal(row.pending, true); assert.equal(row.action, 'restart')
    assert.equal(row.download.percent, 100); assert.equal(row.download.error, null)
  }
  const index = await readStagedIndex(f.dataRoot)
  assert.deepEqual(Object.keys(index.records).sort(), ['alpha', 'beta'])
  assert.equal(index.records.alpha.source.kind, 'npm'); assert.equal(index.records.beta.source.kind, 'github')
  assert.equal(index.records.beta.sha256, f.beta.sha256); assert.equal(index.records.beta.bytes, f.beta.bytes.length)
  for (const record of Object.values(index.records)) assert.equal(existsSync(stagedArchivePath(f.dataRoot, record)), true)
  const progress = f.snapshots.flatMap(snapshot => snapshot.rows.map(row => ({ name: row.name, ...(row.download ?? {}) }))).filter(row => row.phase === 'downloading')
  assert.ok(progress.some(row => row.name === 'alpha' && row.received > 0 && row.total === null), 'npm chunked response exposes received bytes without inventing total')
  assert.ok(progress.some(row => row.name === 'beta' && row.received > 0 && row.total === f.beta.bytes.length), 'GitHub known byte size drives percentage')
})

test('cancel releases a downloading slot without waiting for slow transfer, then retry succeeds; invalid batches start nothing', async t => {
  const f = setup(t, { alphaRoute: { interval: 25, parts: 160 } }); const center = await f.create()
  await assert.rejects(center.startDownloads([{ name: 'alpha', version: '2.0.0', source: 'npm' }, { name: 'beta', version: '1.2.0', source: 'npm' }]), /npm Registry/)
  assert.equal(center.view().rows.every(row => row.download === null), true, 'invalid later target does not leave earlier job running')
  await center.startDownloads([{ name: 'alpha', version: '2.0.0', source: 'npm' }])
  await f.waitFor(view => view.rows[0].download?.phase === 'downloading' && view.rows[0].download.received > 0)
  const started = Date.now(); const cancelled = await center.cancelDownload('alpha')
  assert.equal(cancelled.cancelled, true); assert.ok(Date.now() - started < 1000, 'cancel command is not blocked behind the slow response')
  assert.equal(center.view().rows[0].download.phase, 'cancelled')
  assert.deepEqual(existsSync(join(stagedRoot(f.dataRoot), 'archives')) ? readdirSync(join(stagedRoot(f.dataRoot), 'archives')).filter(name => name.endsWith('.part') || name.includes('.part-')) : [], [])
  await center.startDownloads([{ name: 'alpha', version: '2.0.0', source: 'npm' }])
  await f.waitFor(view => view.rows[0].download?.phase === 'ready' && view.rows[0].pending === true)
})

test('concurrent starts register exactly one cancellable job and no-progress download fails cleanly', async t => {
  const f = setup(t, { alphaRoute: { interval: 25, parts: 120 }, hang: true, idleTimeoutMs: 90 }); const center = await f.create()
  const results = await Promise.allSettled([
    center.startDownloads([{ name: 'alpha', version: '2.0.0', source: 'npm' }]),
    center.startDownloads([{ name: 'alpha', version: '2.0.0', source: 'npm' }]),
  ])
  assert.deepEqual(results.map(item => item.status).sort(), ['fulfilled', 'rejected'])
  assert.match(String(results.find(item => item.status === 'rejected').reason), /正在下载/)
  await f.waitFor(view => view.rows[0].download?.phase === 'failed')
  assert.equal(center.view().rows[0].download.code, 'idle-timeout')
  assert.match(center.view().rows[0].download.error, /没有收到新数据/)
  assert.deepEqual((await cleanupDownloadPartials(f.dataRoot)), [])
})

test('action reservations are synchronous, busy clears before returned snapshot, and batch keeps enable intent', async t => {
  const f = setup(t); const center = await f.create()
  await center.startDownloads([{ name: 'alpha', version: '2.0.0', source: 'npm' }]); await f.waitFor(view => view.rows[0].download?.phase === 'ready' && view.rows[0].pending === true)
  const first = center.act('alpha', 'restart')
  await assert.rejects(center.act('alpha', 'disable'), /正在切换插件/)
  const result = await first
  assert.equal(result.ok, true); assert.equal(result.plugins.busy, false); assert.equal(result.plugins.operation.ok, true)
  assert.equal(f.getApplyCalls(), 1)
  const batch = center.restartPending()
  await assert.rejects(center.act('alpha', 'disable'), /正在切换插件/)
  const many = await batch; assert.equal(many.ok, true); assert.equal(many.plugins.busy, false); assert.equal(many.plugins.operation.kind, 'batch')
})

test('staged npm updates stay hidden and are rechecked before the Host may stop the plugin', async t => {
  let allowed = true
  const f = setup(t, { checkVersions: async () => ({ checkedAt: new Date().toISOString(), rows: [
    { source: 'DSH 当前配置', name: 'alpha', current: '1.0.0', latest: '2.0.0', updatable: true, status: 'installed',
      note: '', expected: null, githubBindable: false, stagedReleaseAllowed: allowed } ] }) })
  const center = await f.create()
  await center.startDownloads([{ name: 'alpha', version: '2.0.0', source: 'npm' }])
  await f.waitFor(view => view.rows[0].download?.phase === 'ready' && view.rows[0].pending === true)

  allowed = false
  const denied = await center.act('alpha', 'restart')
  assert.equal(denied.ok, false)
  assert.match(denied.error, /暂存版本已不满足更新条件/)
  assert.equal(f.getApplyCalls(), 0, 'the fresh release-age recheck rejects before applyHost can stop the plugin')
  let row = center.view().rows.find(item => item.name === 'alpha')
  assert.equal(row.pending, false, 'an aged-out historical stage is not advertised as a pending restart')
  assert.equal(row.stagedVersion, null)
  assert.equal(row.action, 'disable')

  allowed = true
  await center.refresh()
  row = center.view().rows.find(item => item.name === 'alpha')
  assert.equal(row.pending, true); assert.equal(row.stagedVersion, '2.0.0')
  const applied = await center.act('alpha', 'restart')
  assert.equal(applied.ok, true, JSON.stringify(applied))
  assert.equal(f.getApplyCalls(), 1)
})