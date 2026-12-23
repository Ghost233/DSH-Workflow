import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createPluginHostController } from './station-plugin-bridge.mjs'
import { createPluginCenter } from './plugin-center.mjs'
import { stagedRoot, writeStagedRecord } from './plugin-staging.mjs'

const anchor = '/Applications/Ghost DSH Station.app/Contents/Resources/node_modules/@deepseek-ai/dsh/package.json'

// Real rc.5 Host: installs local tarballs through its own plugin manager, preserves disabled state and rolls back.
test('staged archive updates hot reload the same Host, preserve disabled state, and restore on failure', { skip: !existsSync(anchor), timeout: 120_000 }, async t => {
  const scratch = mkdtempSync(join(tmpdir(), 'station-plugin-host-'))
  const home = realpathSync(scratch)
  const saved = { home: process.env.DSH_HOME, telemetry: process.env.DSH_TELEMETRY_DISABLED }
  process.env.DSH_HOME = home
  process.env.DSH_TELEMETRY_DISABLED = '1'
  const require = createRequire(anchor)
  const app = require('@deepseek-ai/dsh-app-boot')
  const Timer = require('@deepseek-ai/cordis-plugin-timer').default
  const Hmr = require('@deepseek-ai/dsh-hmr').default
  const Manager = require('@deepseek-ai/dsh-plugin-manager').default
  const name = 'station-toggle-probe'
  const profileDir = join(home, 'profiles', 'probe')
  const packageDir = join(profileDir, 'node_modules', name)
  const marker = join(home, 'trace')
  const manifestPath = join(profileDir, 'package.json')
  const write = (path, object) => writeFileSync(path, JSON.stringify(object) + '\n')
  const newline = 'String.fromCharCode(10)'
  const indexSource = version => [
    "import { appendFileSync } from 'node:fs'",
    'export const name = ' + JSON.stringify(name),
    'export function apply(ctx) {',
    '  appendFileSync(' + JSON.stringify(marker) + ', \'start ' + version + '\' + ' + newline + ')',
    '  ctx.effect(() => () => appendFileSync(' + JSON.stringify(marker) + ', \'stop ' + version + '\' + ' + newline + '))',
    '}',
  ].join('\n')
  const trace = () => readFileSync(marker, 'utf8').split('\n').filter(Boolean)
  const manifestFor = version => ({ name, version, type: 'module', main: './index.mjs', dsh: { bundle: { patch: './cordis.patch.yml' } } })
  const archive = (version, { broken = false } = {}) => {
    const dir = join(home, 'build-' + version), pkg = join(dir, 'package')
    mkdirSync(pkg, { recursive: true })
    write(join(pkg, 'package.json'), manifestFor(version))
    writeFileSync(join(pkg, 'index.mjs'), broken ? 'export const name = ' + JSON.stringify(name) + '\nexport function apply(ctx) { throw new Error("broken update") }\n' : indexSource(version))
    writeFileSync(join(pkg, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: name, name }] }]))
    const target = join(home, name + '-' + version + '.tgz')
    execFileSync('/usr/bin/tar', ['-czf', target, '-C', dir, 'package'])
    return target
  }
  const readyListeners = new Set()
  let ctx, center
  try {
    app.initProfile(profileDir, [name])
    mkdirSync(packageDir, { recursive: true })
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = { ...manifest.dependencies, [name]: '1.0.0' }
    write(manifestPath, manifest)
    write(join(packageDir, 'package.json'), manifestFor('1.0.0'))
    writeFileSync(join(packageDir, 'index.mjs'), indexSource('1.0.0'))
    writeFileSync(join(packageDir, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: name, name }] }]))
    writeFileSync(marker, '')
    write(join(profileDir, 'cordis.yml'), [])
    write(join(profileDir, 'cordis.patch.yml'), [{ insert: [
      { id: 'timer', name: 'cordis:probe-timer' },
      { id: 'hmr', name: 'cordis:probe-hmr', config: { root: [] } },
      { id: 'plugin-manager', name: 'cordis:probe-manager' },
    ] }])
    const profile = app.loadProfileDirectory('probe', profileDir, anchor)
    const profileContext = { name: 'probe', dir: profileDir, patchPath: profile.patchPath, installAnchor: anchor,
      cwd: home, home, startedBundles: [name], overlayPaths: [], telemetryDisabledEnv: '1' }
    const resolution = await app.createRuntimeResolution({ installAnchor: anchor, home, profile })
    ctx = await app.boot('probe', join(profileDir, 'cordis.yml'), app.readProfilePatches('probe', profileContext), async host => {
      host.provide('profileContext', profileContext)
      host.provide('appReady', { onReady(listener) { readyListeners.add(listener); return () => readyListeners.delete(listener) } })
      host.loader.builtins['probe-timer'] = Timer
      host.loader.builtins['probe-hmr'] = Hmr
      host.loader.builtins['probe-manager'] = Manager
      await host.plugin(app.PluginPackages, { resolution })
    })
    for (const listener of readyListeners) listener()
    readyListeners.clear()
    const controller = createPluginHostController(ctx)
    const yaml = require('yaml')
    const assertLock = version => {
      const lock = yaml.parse(readFileSync(join(profileDir, 'pnpm-lock.yaml'), 'utf8'))
      const entry = lock.importers['.'].dependencies[name]
      assert.equal(entry.specifier, version)
      assert.equal(entry.version, version)
      assert.ok(lock.packages[`${name}@${version}`], 'lock package resolves the durable version')
      assert.equal(lock.packages[`${name}@${version}`].resolution.tarball, undefined)
      assert.equal(lock.snapshots[`${name}@${version}`] !== undefined, true)
    }
    const started = process.pid
    assert.deepEqual(trace(), ['start 1.0.0'])
    const dependency = () => JSON.parse(readFileSync(manifestPath, 'utf8')).dependencies[name]
    const backup = label => join(home, 'backups', label + '.tgz')

    const to2 = await controller.apply({ name, version: '2.0.0', archivePath: archive('2.0.0'),
      previousSpec: '1.0.0', dependencySpec: '2.0.0', backupPath: backup('one') })
    assert.equal(to2.ok, true, JSON.stringify(to2))
    assert.deepEqual(trace(), ['start 1.0.0', 'stop 1.0.0', 'start 2.0.0'])
    assert.equal(dependency(), '2.0.0')
    assertLock('2.0.0')

    const to3 = await controller.apply({ name, version: '3.0.0', archivePath: archive('3.0.0'),
      previousSpec: '2.0.0', dependencySpec: '3.0.0', backupPath: backup('two') })
    assert.equal(to3.ok, true, JSON.stringify(to3))
    assert.deepEqual(trace(), ['start 1.0.0', 'stop 1.0.0', 'start 2.0.0', 'stop 2.0.0', 'start 3.0.0'])
    assert.equal(dependency(), '3.0.0')
    assertLock('3.0.0')
    assert.equal(process.pid, started, 'updates stay in the same Host process')

    const off = await controller.setEnabled({ name, enabled: false })
    assert.equal(off.enabled, false)
    assert.deepEqual(trace().slice(-1), ['stop 3.0.0'])
    const disabledUpdate = await controller.apply({ name, version: '4.0.0', archivePath: archive('4.0.0'),
      previousSpec: '3.0.0', dependencySpec: '4.0.0', backupPath: backup('three') })
    assert.equal(disabledUpdate.ok, true, JSON.stringify(disabledUpdate))
    assert.equal(disabledUpdate.enabled, false)
    assert.equal((await controller.state()).bundles.find(row => row.name === name).enabled, false)
    assert.equal(dependency(), '4.0.0')
    assertLock('4.0.0')
    assert.equal(trace().some(line => line === 'start 4.0.0'), false, 'a disabled plugin stays stopped after staging apply')
    const on = await controller.setEnabled({ name, enabled: true })
    assert.equal(on.enabled, true)
    assert.deepEqual(trace().slice(-1), ['start 4.0.0'])
    assert.equal(process.pid, started)

    const beforeFailure = trace()
    const failed = await controller.apply({ name, version: '5.0.0', archivePath: archive('5.0.0', { broken: true }),
      previousSpec: '4.0.0', dependencySpec: '5.0.0', backupPath: backup('four') })
    assert.equal(failed.ok, false, JSON.stringify(failed))
    assert.equal(failed.rollbackAttempted, true)
    assert.equal(failed.restored, true, JSON.stringify(failed))
    assert.equal(failed.error.length > 0, true)
    const restored = await controller.state()
    assert.equal(restored.bundles.find(row => row.name === name).version, '4.0.0')
    assert.equal(restored.bundles.find(row => row.name === name).enabled, true)
    assert.equal(dependency(), '4.0.0')
    const afterFailure = trace()
    assert.deepEqual(afterFailure, [...beforeFailure, 'stop 4.0.0', 'start 4.0.0'], 'old plugin restarts after failed new plugin')
    assert.equal(process.pid, started)
    assertLock('4.0.0')

    // Exercise the Station center's one-click enable of a disabled plugin with a staged newer archive.
    const dataRoot = join(home, 'data')
    const packageConfig = { npmStartup: 'profile', registry: 'https://registry.npmjs.org/', plugins: [] }
    const stage = (version, { broken = false, source = { kind: 'npm', registry: 'https://registry.npmjs.org/' } } = {}) => {
      const built = archive(version, { broken }), dir = join(stagedRoot(dataRoot), 'archives')
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const archivePath = join(dir, `${version}.tgz`)
      copyFileSync(built, archivePath)
      return writeStagedRecord(dataRoot, { name, version, archive: `archives/${version}.tgz`, bytes: readFileSync(archivePath).length,
        sha256: require('node:crypto').createHash('sha256').update(readFileSync(archivePath)).digest('hex'),
        source, stagedAt: new Date().toISOString() })
    }
    center = createPluginCenter({ resources: home, home, dataRoot, profileDir,
      probeHost: async () => ({ available: true, ...(await controller.state()) }),
      applyHost: fields => controller.apply(fields),
      enableHost: (packageName, enabled) => controller.setEnabled({ name: packageName, enabled }),
      readConfig: async () => packageConfig, readSources: async () => [{ package: name, repository: 'acme/repo', localBinding: false }], checkVersions: async () => ({ checkedAt: new Date().toISOString(), rows: [
        { source: 'DSH 当前配置', name, current: (await controller.state()).bundles.find(row => row.name === name).version,
          latest: '8.0.0', updatable: false, status: 'installed', note: '', expected: null } ] }) })
    await center.refresh()
    await center.act(name, 'disable')
    assert.equal((await controller.state()).bundles.find(row => row.name === name).enabled, false)
    await stage('6.0.0')
    await center.refresh()
    const enabledPending = await center.act(name, 'enable')
    assert.equal(enabledPending.ok, true, JSON.stringify(enabledPending))
    assert.equal(enabledPending.plugins.busy, false)
    assert.equal(enabledPending.plugins.operation.ok, true)
    const enabledState = (await controller.state()).bundles.find(row => row.name === name)
    assert.equal(enabledState.version, '6.0.0')
    assert.equal(enabledState.enabled, true)
    assert.equal(trace().at(-1), 'start 6.0.0')
    assertLock('6.0.0')

    // Failure of an explicitly requested enable must restore the original disabled state and durable dependency.
    await center.act(name, 'disable')
    await stage('7.0.0', { broken: true })
    await center.refresh()
    const failedEnable = await center.act(name, 'enable')
    assert.equal(failedEnable.ok, false, JSON.stringify(failedEnable))
    assert.equal(failedEnable.plugins.busy, false)
    assert.equal(failedEnable.plugins.operation.ok, false)
    assert.match(failedEnable.error, /已恢复原版本/)
    const rollbackState = (await controller.state()).bundles.find(row => row.name === name)
    assert.equal(rollbackState.version, '6.0.0')
    assert.equal(rollbackState.enabled, false)
    assert.equal(trace().some(line => line === 'start 7.0.0'), false)
    assert.equal(dependency(), '6.0.0')
    assertLock('6.0.0')

    // Same real Host and same center: apply an archive whose staged source is a GitHub Release.
    const releaseUrl = 'https://github.com/acme/repo/releases/download/v8.0.0/' + name + '-8.0.0.tgz'
    await stage('8.0.0', { source: { kind: 'github', repository: 'acme/repo', localBinding: false, url: releaseUrl } })
    await center.refresh()
    const githubPending = center.view().rows.find(row => row.name === name)
    assert.equal(githubPending.pending, true); assert.equal(githubPending.stagedSource, 'github')
    const enabledGithub = await center.act(name, 'enable')
    assert.equal(enabledGithub.ok, true, JSON.stringify(enabledGithub))
    assert.equal(enabledGithub.plugins.busy, false)
    const githubState = (await controller.state()).bundles.find(row => row.name === name)
    assert.equal(githubState.version, '8.0.0'); assert.equal(githubState.enabled, true)
    assert.equal(trace().at(-1), 'start 8.0.0')
    assert.equal(dependency(), releaseUrl)
    const githubLock = yaml.parse(readFileSync(join(profileDir, 'pnpm-lock.yaml'), 'utf8'))
    assert.equal(githubLock.importers['.'].dependencies[name].specifier, releaseUrl)
    assert.equal(githubLock.importers['.'].dependencies[name].version, releaseUrl)
    assert.match(githubLock.packages[`${name}@${releaseUrl}`].resolution.integrity, /^sha512-/)
    assert.equal(githubLock.packages[`${name}@${releaseUrl}`].resolution.tarball, releaseUrl)
    assert.equal(githubLock.snapshots[`${name}@${releaseUrl}`] !== undefined, true)
    assert.equal(process.pid, started)
  } finally {
    if (center) await center.close()
    if (ctx) await ctx.fiber.dispose()
    if (saved.home === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = saved.home
    if (saved.telemetry === undefined) delete process.env.DSH_TELEMETRY_DISABLED; else process.env.DSH_TELEMETRY_DISABLED = saved.telemetry
    rmSync(scratch, { recursive: true, force: true })
  }
})