import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createPluginHostController } from './station-plugin-bridge.mjs'

function harness(t, { removeFailure } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'station-bridge-unit-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const profileDir = join(home, 'profile'), pkgDir = join(profileDir, 'node_modules', '@probe', 'bundle')
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@probe/bundle', version: '1.0.0' }))
  const calls = [], state = { installed: true, version: '1.0.0', enabled: true }
  const row = () => ({ name: '@probe/bundle', version: state.version, enabled: state.enabled, installed: state.installed, rows: [{ id: 'probe', name: '@probe/bundle' }] })
  const manager = {
    profile: { dir: profileDir },
    listBundles: async () => [row()],
    setBundleEnabled: async (name, enabled) => { calls.push(['enabled', enabled]); state.enabled = enabled; return { changed: true, application: 'applied' } },
    removeBundle: async name => {
      calls.push(['remove'])
      if (removeFailure) return removeFailure()
      state.installed = false; return { changed: true, application: 'applied' }
    },
    installBundle: async (spec, options) => { calls.push(['install', spec, options.enabled]); state.installed = true; state.version = options.expected.version; state.enabled = options.enabled; return { changed: true, application: 'applied', stage: 'enable' } },
  }
  return { home, profileDir, calls, state, manager, controller: createPluginHostController({ get: name => name === 'pluginManager' ? manager : undefined }) }
}

test('registry updates use DSH native updateBundle and keep restart-required as a saved success', async t => {
  const h = harness(t)
  const calls = []
  h.manager.updateBundle = async (name, version, options) => {
    calls.push(['update', name, version, options])
    h.state.version = version; h.state.enabled = true
    return { from: '1.0.0', to: version, step: 'install', result: { changed: true, application: 'restart-required', restartReason: 'host-module' } }
  }
  h.controller = createPluginHostController({ get: name => name === 'pluginManager' ? h.manager : undefined })
  const result = await h.controller.apply({ name: '@probe/bundle', version: '2.0.0', archivePath: '/tmp/archive.tgz',
    sourceKind: 'npm', registry: 'https://registry.example/', backupPath: join(h.home, 'backup.tgz') })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.application, 'restart-required'); assert.equal(result.restartReason, 'host-module'); assert.equal(result.restartRequired, true)
  assert.deepEqual(calls, [['update', '@probe/bundle', '2.0.0', { registry: 'https://registry.example/' }]])
  assert.equal(h.calls.some(call => call[0] === 'remove' || call[0] === 'install'), false, 'npm update never degrades into a file: archive install')
})

test('a refused removal reports the sanitized pnpm cause and restores only the original selection without removing again', async t => {
  const h = harness(t, { removeFailure: () => ({ changed: false, application: 'failed', error: { code: 'operation-error', diagnostic: 'blocked by dependent' },
    packageResult: { kind: 'blocked-dependency', output: 'token=secret-token ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL peer missing' } }) })
  const result = await h.controller.apply({ name: '@probe/bundle', version: '2.0.0', archivePath: '/tmp/archive.tgz',
    sourceKind: 'github', backupPath: join(h.home, 'backup.tgz') })
  assert.equal(result.ok, false); assert.equal(result.rollbackAttempted, true); assert.equal(result.restored, true, JSON.stringify(result))
  assert.match(result.error, /blocked by dependent/); assert.match(result.error, /blocked-dependency/); assert.match(result.error, /peer missing/)
  assert.doesNotMatch(result.error, /secret-token/)
  assert.deepEqual(h.calls, [['enabled', false], ['remove'], ['enabled', true]], 'old plugin is not removed twice and is reopened')
  assert.equal(h.state.installed, true); assert.equal(h.state.version, '1.0.0'); assert.equal(h.state.enabled, true)
})

test('a failed registry target restores the historical Station backup with native name@version, not the backup file', async t => {
  const h = harness(t)
  let restoreTried = 0
  h.manager.updateBundle = async (name, version) => {
    h.state.version = version; h.state.enabled = true
    return { from: '1.0.0', to: version, step: 'install',
      result: { changed: false, application: 'failed', error: { code: 'operation-error', diagnostic: 'new plugin failed' },
        packageResult: { kind: 'lifecycle', output: 'new plugin threw token=hidden' } },
      restore: { changed: false, application: 'failed', error: { code: 'operation-error', diagnostic: 'restore failed' } } }
  }
  h.manager.removeBundle = async () => { restoreTried++; h.state.installed = false; return { changed: true, application: 'applied' } }
  h.controller = createPluginHostController({ get: name => name === 'pluginManager' ? h.manager : undefined })
  const result = await h.controller.apply({ name: '@probe/bundle', version: '2.0.0', archivePath: '/tmp/archive.tgz',
    sourceKind: 'npm', registry: 'https://registry.example/', backupPath: join(h.home, 'backup.tgz') })
  assert.equal(result.ok, false); assert.equal(result.rollbackAttempted, true); assert.equal(result.restored, true, JSON.stringify(result))
  assert.match(result.error, /new plugin threw/); assert.match(result.error, /lifecycle/); assert.doesNotMatch(result.error, /hidden/)
  assert.equal(restoreTried, 1)
  assert.ok(h.calls.some(call => call[0] === 'install' && call[1] === '@probe/bundle@1.0.0' && call[2] === true), JSON.stringify(h.calls))
  assert.equal(h.state.version, '1.0.0'); assert.equal(h.state.enabled, true)
})

test('a disabled registry bundle is enabled once after native update preserves its disabled selection', async t => {
  const h = harness(t)
  h.state.enabled = false
  h.manager.updateBundle = async (_, version) => {
    h.state.version = version
    return { step: 'install', result: { changed: true, application: 'applied' } }
  }
  const result = await h.controller.apply({ name: '@probe/bundle', version: '2.0.0', archivePath: '/tmp/archive.tgz',
    sourceKind: 'npm', enableAfter: true, backupPath: join(h.home, 'backup.tgz') })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.deepEqual(h.calls, [['enabled', true]])
})

test('turning on or off can save a choice requiring a Host restart', async t => {
  const h = harness(t)
  h.manager.setBundleEnabled = async (_, enabled) => {
    h.state.enabled = enabled
    return { changed: true, application: 'restart-required', restartReason: 'host-module' }
  }
  for (const enabled of [false, true]) {
    const result = await h.controller.setEnabled({ name: '@probe/bundle', enabled })
    assert.equal(result.ok && result.restartRequired, true)
    assert.equal(result.restartReason, 'host-module')
  }
})

test('legacy npm backup returns to a registry spec and preserves deferred Host changes', async t => {
  const h = harness(t)
  h.manager.removeBundle = async () => { h.state.installed = false; return { changed: true, application: 'restart-required', restartReason: 'package-moved' } }
  const result = await h.controller.apply({ name: '@probe/bundle', version: '2.0.0', archivePath: '/tmp/staged.tgz',
    sourceKind: 'npm', legacyNpm: true, registry: 'https://registry.example/', backupPath: join(h.home, 'old.tgz') })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.restartReason, 'package-moved')
  assert.deepEqual(h.calls, [['enabled', false], ['install', '@probe/bundle@2.0.0', false], ['enabled', true]])
})
