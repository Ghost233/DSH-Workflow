import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { chmod, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { copyProjectIntegration } from '../project-resources.mjs'
import { isProfilePlugin } from './delivery-manifest.mjs'
import { readStartupChecklist, startupChecklistPath } from './plugin-configuration.mjs'
import { startGlobalSupervisor } from './global-supervisor.mjs'
import { serveManager } from './service-manager.mjs'
import { serviceRequest, serviceSocket } from './service-control.mjs'

test('Station runs the packaged Web Host without Desktop and preserves an existing profile', { timeout: 60_000 }, async t => {
  const artifact = process.env.DSH_SERVICE_TEST_RESOURCES
  if (!artifact) throw new Error('DSH_SERVICE_TEST_RESOURCES must identify the packaged Web runtime')
  const root = await mkdtemp(join(tmpdir(), 'station-web-integration-'))
  const resources = join(root, 'resources'), dataRoot = join(root, 'data'), home = join(root, 'home')
  const helperFile = join(root, 'owned-helper.pid')
  await mkdir(resources); await mkdir(dataRoot, { mode: 0o700 })
  await copyProjectIntegration(resolve('.'), join(resources, 'workflow'), join(artifact, 'workflow'))
  for (const name of ['node', 'node_modules', 'plugins', 'plugin-payload.json']) await symlink(join(artifact, name), join(resources, name))
  await cp(join(artifact, 'package.json'), join(resources, 'package.json'))
  const anchor = join(resources, 'node_modules/@deepseek-ai/dsh/package.json'), require = createRequire(anchor)
  const boot = require('@deepseek-ai/dsh-app-boot')
  const templates = boot.PROFILE_TEMPLATES ?? require('@deepseek-ai/dsh-official-bundles').PROFILE_TEMPLATES
  const profile = join(home, 'profiles/desktop')
  await mkdir(profile, { recursive: true }); boot.initProfile(profile, templates.web.bundles)
  const userPatch = JSON.stringify([
    { id: 'workflow-mcp-codegraph', disabled: true },
    { id: 'workspace-controller', config: { documentsDirectory: join(root, 'documents') } },
    { id: 'session-telemetry-otel', disabled: true }, { id: 'desktop-product-telemetry', disabled: true },
    { id: 'product-analytics', disabled: true }, { id: 'web-runtime', config: { openBrowser: false, printUrl: false } },
  ])
  await writeFile(join(profile, 'cordis.patch.yml'), userPatch)
  const shell = join(root, 'fixture-shell')
  await writeFile(shell, '#!/bin/sh\nexec /bin/sh -c "$2"\n'); await chmod(shell, 0o700)
  const updates = []
  const manager = await serveManager({ dataRoot, resources, home, loginShells: [shell], updatePlugins: async ({ targets }) => {
    await assert.rejects(readFile(join(dataRoot, 'global/.dsh-workflow/desktop/desktop-host.json')), { code: 'ENOENT' })
    updates.push(...targets)
    return targets.map(target => ({ ...target, status: 'failed', message: 'fixture registry failure' }))
  }, loginEnvironment: {
    HOME: root, ZDOTDIR: root, DSH_AGENTS_HOME: join(root, 'agents'), DSH_TELEMETRY_DISABLED: '1',
    TMPDIR: tmpdir(), PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
  } })
  t.after(async () => {
    try { await manager?.close() }
    finally {
      const pid = Number(await readFile(helperFile, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error
        return '0'
      }))
      if (pid > 1) {
        try { process.kill(pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error }
      }
      await rm(root, { recursive: true, force: true, maxRetries: 5 })
    }
  })
  assert.ok(manager)
  const socket = serviceSocket(dataRoot)
  const configured = JSON.parse(await readFile(join(resources, 'workflow/project-plugins.json'), 'utf8'))
  const required = await readStartupChecklist(undefined, configured, resources)
  const local = startupChecklistPath(dataRoot)
  const userPlugin = 'station-owned-checklist-fixture'
  if (configured.npmStartup === 'profile') {
    await assert.rejects(serviceRequest(socket, { type: 'start-service', permissionMode: 'workspace-write' }, 45_000),
      error => required.every(name => error.message.includes(name)))
    assert.equal((await serviceRequest(socket, { type: 'status' })).service.ready, false)
    assert.deepEqual(JSON.parse(await readFile(local, 'utf8')), required)
    await writeFile(local, JSON.stringify([userPlugin]))
    const directory = join(profile, 'node_modules', userPlugin)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'package.json'), JSON.stringify({ name: userPlugin, version: '99.1.0' }))
  }
  const started = await serviceRequest(socket, { type: 'start-service', permissionMode: 'workspace-write' }, 45_000)
  assert.equal(started.service.ready, true)
  const runtime = JSON.parse(await readFile(join(resources, 'workflow/dsh-runtime.json'), 'utf8'))
  const connected = await serviceRequest(socket, { type: 'connect-web', runtimeVersion: runtime.version })
  assert.equal(connected.connection.runtimeVersion, runtime.version)
  const gateway = await startGlobalSupervisor({ dataRoot, port: 0, password: 'station-web-fixture' })
  t.after(() => gateway.close())
  const localPage = await fetch(gateway.localUrl)
  assert.equal(localPage.status, 200)
  assert.equal(localPage.headers.get('set-cookie'), null)
  assert.match(await localPage.text(), /__DSH_BOOT__/)
  const inventoryUrl = new URL('/api/pluginInventory/list', gateway.localUrl)
  const inventory = () => fetch(inventoryUrl, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'station-local-inventory', method: 'pluginInventory/list', payload: { args: {} } }) })
  const localInventory = await inventory()
  assert.equal(localInventory.status, 200)
  assert.equal((await localInventory.json()).result.ok, true)
  inventoryUrl.hostname = 'localhost'
  const denied = await inventory()
  assert.equal(denied.status, 401)
  await denied.body.cancel()
  await gateway.close()
  const desktop = (await serviceRequest(socket, { type: 'connect-desktop', runtimeVersion: runtime.version })).connection
  assert.equal(desktop.instanceId, connected.connection.instanceId)
  assert.equal(desktop.pid, connected.connection.pid)
  assert.equal(new URL(desktop.url).search, '')
  assert.ok(desktop.injections.some(row => row.kind === 'global' && row.name === '__DSH_BOOT__'))
  const desktopResponse = await fetch(desktop.url, { headers: { cookie: desktop.authenticationCookie } })
  assert.equal(desktopResponse.status, 200)
  await desktopResponse.body.cancel()
  const pause = (await serviceRequest(socket, { type: 'inspect-stop', action: 'stop' })).stop
  const suspendedDesktop = await fetch(desktop.url, { headers: { cookie: desktop.authenticationCookie } })
  assert.equal(suspendedDesktop.status, 503, 'Desktop must honor the same stop confirmation as Web')
  await suspendedDesktop.body.cancel()
  await serviceRequest(socket, { type: 'cancel-stop', operationId: pause.operationId })
  const resumedDesktop = await fetch(desktop.url, { headers: { cookie: desktop.authenticationCookie } })
  assert.equal(resumedDesktop.status, 200)
  await resumedDesktop.body.cancel()
  await assert.rejects(serviceRequest(socket, { type: 'connect-desktop', runtimeVersion: '0.0.0' }), /版本不兼容/)
  assert.equal(await readFile(join(profile, 'cordis.patch.yml'), 'utf8'), userPatch)
  const loaded = started.logs.filter(row => row.text.startsWith('项目启动插件：')).map(row => JSON.parse(row.text.slice('项目启动插件：'.length)))
  const fixed = configured.plugins.filter(row => row.startup === true && !isProfilePlugin(configured, row))
  assert.deepEqual(loaded.map(row => row.package), [...fixed.map(item => item.package),
    ...(configured.npmStartup === 'profile' ? [userPlugin] : [])])
  if (configured.npmStartup === 'profile') {
    const outcome = loaded.find(row => row.package === userPlugin)
    assert.equal(outcome.state, 'skipped', 'The checklist does not enable the installed package')
    assert.match(outcome.reason, /未装配/)
  }
  const targets = [{ name: 'dshmarket', version: '2.0.0' }, { name: 'dsh-better-sidebar', version: '2.0.0' }]
  await assert.rejects(serviceRequest(socket, { type: 'update-plugins', targets }), /停止检查/)
  assert.equal(updates.length, 0)
  const approved = (await serviceRequest(socket, { type: 'inspect-stop', action: 'stop' })).stop
  const updated = await serviceRequest(socket, { type: 'update-plugins', operationId: approved.operationId, targets }, 45000)
  assert.deepEqual(updates, targets)
  assert.ok(updated.pluginUpdates.every(row => row.status === 'failed'))
  assert.equal(updated.service.ready, true, 'Station restores the running service even after update failure')
  assert.notEqual(updated.service.instanceId, started.service.instanceId)
  const inspection = (await serviceRequest(socket, { type: 'inspect-stop', action: 'stop' })).stop
  assert.ok(inspection.operationId)
  const stopped = await serviceRequest(socket, { type: 'stop-service', operationId: inspection.operationId, confirmed: true }, 30_000)
  assert.equal(stopped.service.state, 'stopped')

  // Fixture the managed Host accepting a stop but never completing its shutdown.
  const hostEntry = join(resources, 'workflow/macos-launcher/runtime/web-host.mjs')
  const hostSource = await readFile(hostEntry, 'utf8')
  const v8File = join(dataRoot, 'host-v8.json')
  const observedFlags = join(root, 'host-flags.json')
  await writeFile(v8File, JSON.stringify({ oldSpaceGiB: 20, semiSpaceMiB: 128 }))
  await writeFile(hostEntry, `import { spawn } from 'node:child_process'
    import { existsSync, writeFileSync } from 'node:fs'
    writeFileSync(${JSON.stringify(observedFlags)}, JSON.stringify(process.execArgv))
    const helperFile = ${JSON.stringify(helperFile)}
    const emit = process.emit
    process.emit = function(event, ...args) {
      if (event === 'message' && args[0]?.type === 'shutdown' && !existsSync(helperFile)) {
        const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
        writeFileSync(helperFile, String(helper.pid))
        return true
      }
      return emit.call(this, event, ...args)
    }
    ${hostSource}`)
  const stuck = (await serviceRequest(socket, { type: 'start-service', permissionMode: 'workspace-write' })).service
  const flags = async () => JSON.parse(await readFile(observedFlags, 'utf8'))
  assert.deepEqual(await flags(), ['--expose-internals', '--max-old-space-size=20480', '--max-semi-space-size=128'])
  await writeFile(v8File, JSON.stringify({ oldSpaceGiB: 16, poolSize: 2 }))
  assert.equal((await serviceRequest(socket, { type: 'status' })).service.v8.oldSpaceGiB, 20)
  const restart = (await serviceRequest(socket, { type: 'inspect-stop', action: 'restart' })).stop
  const confirmedAt = Date.now()
  const restarted = await serviceRequest(socket, { type: 'restart-service', operationId: restart.operationId,
    confirmed: true, permissionMode: 'workspace-write' })
  assert.equal(restarted.service.ready, true)
  assert.deepEqual(await flags(), ['--expose-internals', '--max-old-space-size=16384', '--v8-pool-size=2'])
  assert.equal(restarted.service.v8.oldSpaceGiB, 16)
  assert.equal(restarted.service.v8.poolSize, 2)
  assert.notEqual(restarted.service.instanceId, stuck.instanceId)
  assert.throws(() => process.kill(stuck.pid, 0), { code: 'ESRCH' })
  const helperPid = Number(await readFile(helperFile, 'utf8'))
  const alive = pid => { try { process.kill(pid, 0); return true } catch (error) { if (error.code === 'ESRCH') return false; throw error } }
  for (let attempt = 0; attempt < 20 && alive(helperPid); attempt++) await delay(25)
  assert.equal(alive(helperPid), false, 'the forced stop also reaps work spawned by the stuck Host')
  const forced = restarted.logs.find(row => row.text.includes('已强制停止'))
  assert.ok(forced)
  assert.ok(Date.parse(forced.observedAt) - confirmedAt >= 10_000, 'the Host gets the production grace period')
  assert.ok(!restarted.logs.some(row => row.text.includes('DSH 服务故障：')))
})
