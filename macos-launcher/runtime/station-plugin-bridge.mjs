import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const packageName = value => typeof value === 'string' && /^(?:@[a-z0-9_][a-z0-9._-]*\/)?[a-z0-9_][a-z0-9._-]*$/i.test(value)
const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const messageOf = error => String(error?.message ?? error).replace(/token=[^&\s"<>]+/g, '[credential redacted]').slice(0, 1000)

const bundleView = row => ({ name: row.name, version: row.version ?? null, enabled: row.enabled === true,
  installed: row.installed === true, availability: row.availability ?? null, error: row.error?.code ?? row.error ?? null,
  ...(Array.isArray(row.rows) ? { rows: row.rows.map(item => ({ id: item.id ?? null, name: item.name ?? null })) } : {}) })

/** Host-side staged bundle switcher. It uses the Host's own HMR-enclosed bundle operations and never starts/stops DSH. */
export function createPluginHostController(ctx, { preserveDataRoot } = {}) {
  const manager = ctx.get?.('pluginManager') ?? ctx.pluginManager
  if (!manager || typeof manager.setBundleEnabled !== 'function' || typeof manager.installBundle !== 'function' || typeof manager.removeBundle !== 'function') {
    throw new Error('Host 插件管理服务不可用')
  }
  const profileDir = () => manager.profile?.dir ?? ctx.get?.('profileContext')?.dir
  async function bundles(names) {
    const rows = await manager.listBundles(names ? { names } : undefined)
    return (Array.isArray(rows) ? rows : []).map(bundleView)
  }
  async function inventory() {
    const service = ctx.get?.('pluginInventory')
    if (!service || typeof service.list !== 'function') return null
    try {
      const listed = await service.list()
      return (listed?.entries ?? []).map(entry => ({ entryId: entry.entryId ?? null, moduleName: entry.moduleName ?? null,
        enabled: entry.enabled === true, fiberPhase: entry.fiberPhase ?? null, diagnostic: entry.diagnostic ? messageOf(entry.diagnostic) : null }))
    } catch (error) { return { error: messageOf(error) } }
  }
  async function state() {
    const [listed, entries] = await Promise.all([bundles(), inventory()])
    return { instanceId: ctx.workflowHostInstance?.instanceId ?? null, bundles: listed, entries: Array.isArray(entries) ? entries : [],
      inventoryAvailable: Array.isArray(entries) }
  }
  async function current(name) {
    return (await bundles([name])).find(row => row.name === name)
  }
  function failureOf(result, label) {
    const error = result?.error
    const diagnostic = typeof error === 'string' ? error : error?.diagnostic ?? error?.message ?? (error ? JSON.stringify(error) : '')
    const packageInfo = result?.packageResult ? ` [${result.packageResult.kind ?? 'pnpm'}] ${messageOf(result.packageResult.output ?? '')}` : ''
    return `${label}失败${diagnostic ? '：' + messageOf(diagnostic) : ''}${packageInfo}`.trim()
  }
  const failedResult = result => !result || typeof result !== 'object' || ['failed', 'overridden', 'cancelled'].includes(result.application) || result.error
  function ensureChange(result, label) {
    if (failedResult(result)) throw new Error(failureOf(result, label))
    // restart-required is a successful save of the selection/package that the Host will apply at its next start.
    if (result.changed === false && !['applied', 'restart-required'].includes(result.application)) throw new Error(`${label}未生效`)
    return result
  }
  const changeView = result => ({ application: result.application ?? null,
    ...(result.restartReason === undefined ? {} : { restartReason: result.restartReason }),
    restartRequired: result.application === 'restart-required' })
  async function verify(name, version, enabled, application = 'applied') {
    const row = await current(name)
    if (!row || row.installed !== true || row.error) throw new Error(`插件安装状态校验失败${row?.error ? '：' + row.error : ''}`)
    if (row.version !== version) throw new Error(`插件版本校验失败：期望 ${version}，实际 ${row.version ?? '未知'}`)
    if (row.enabled !== enabled) throw new Error(`插件启用状态校验失败：期望${enabled ? '开启' : '关闭'}`)
    // With restart-required the saved selection is already true/false, but the running fibers still belong to the previous choice.
    if (enabled && application === 'applied') {
      const entries = await inventory()
      if (Array.isArray(entries)) {
        const expected = new Set([name, ...(row.rows ?? []).flatMap(item => [item.id, item.name]).filter(Boolean)])
        const matches = entries.filter(entry => expected.has(entry.moduleName) || entry.moduleName?.startsWith(name + '/'))
        if (matches.length && matches.some(entry => entry.enabled === false || entry.fiberPhase === 'failed' || entry.fiberPhase === 'disposed' || entry.diagnostic)) {
          const diagnostic = matches.find(entry => entry.diagnostic)?.diagnostic
          throw new Error(`插件加载校验失败${diagnostic ? '：' + diagnostic : ''}`)
        }
      }
    }
    return row
  }
  async function backup(name, backupPath, dir) {
    const source = await realpath(join(dir, 'node_modules', ...name.split('/')))
    const area = await mkdtemp(join(dirname(backupPath), 'backup-'))
    try {
      await cp(source, join(area, 'package'), { recursive: true, dereference: false, verbatimSymlinks: true })
      await run('/usr/bin/tar', ['-czf', backupPath, '-C', area, 'package'], { timeout: 30_000, maxBuffer: 1024 * 1024 })
    } finally { await rm(area, { recursive: true, force: true }) }
  }
  async function restoreNpm(name, oldVersion, wasEnabled, label) {
    // A registry rollback is a native DSH install of name@version, never a copied backup archive.
    let now = await current(name)
    if (now?.installed && now.version !== oldVersion) {
      if (now.enabled) ensureChange(await manager.setBundleEnabled(name, false), label + '关闭新插件')
      ensureChange(await manager.removeBundle(name), label + '移除新插件')
    }
    const installed = ensureChange(await manager.installBundle(`${name}@${oldVersion}`, { enabled: wasEnabled, expected: { name, version: oldVersion } }), label + '安装旧插件')
    const application = installed.application ?? 'applied'
    await verify(name, oldVersion, wasEnabled, application)
    return { application, ...(installed.restartReason === undefined ? {} : { restartReason: installed.restartReason }) }
  }
  async function applyNpm({ name, version }, before, wasEnabled, targetEnabled, input) {
    const oldVersion = before.version
    let update
    try {
      if (typeof manager.updateBundle !== 'function') throw new Error('Host 不支持原生 Registry 更新')
      update = await manager.updateBundle(name, version, { ...(typeof input.registry === 'string' && input.registry ? { registry: input.registry } : {}) })
    } catch (error) {
      return { ok: false, name, fromVersion: oldVersion, toVersion: version, enabled: wasEnabled, rollbackAttempted: false, error: messageOf(error) }
    }
    const result = update?.result
    if (!failedResult(result)) {
      let change = result
      try {
        if (targetEnabled && !wasEnabled) {
          const opened = ensureChange(await manager.setBundleEnabled(name, true), '开启新版插件')
          if (change.application !== 'restart-required') change = opened
        }
        await verify(name, version, targetEnabled, change.application)
      } catch (error) {
        try {
          const restored = await restoreNpm(name, oldVersion, wasEnabled, '回滚')
          return { ok: false, rollbackAttempted: true, restored: true, restoredApplication: restored.application, restoredRestartReason: restored.restartReason, error: messageOf(error) }
        } catch (rollbackError) {
          return { ok: false, rollbackAttempted: true, restored: false, error: messageOf(error), rollbackError: messageOf(rollbackError) }
        }
      }
      return { ok: true, name, fromVersion: oldVersion, toVersion: version, enabled: targetEnabled,
        ...changeView(change),
        rollbackAttempted: false, installedFrom: null, step: update.step ?? null }
    }
    const error = failureOf(result, '更新插件')
    // updateBundle restores a failed target itself; removal refusals leave the old plugin selected as before.
    if (update.restore) {
      const restore = update.restore
      let restored = !failedResult(restore)
      let restoredApplication = restore?.application ?? null
      if (restored && restoredApplication === 'restart-required') {
        const now = await current(name)
        restored = now?.installed === true && now.version === oldVersion && now.enabled === wasEnabled
      }
      if (!restored) {
        try { const fallback = await restoreNpm(name, oldVersion, wasEnabled, '回滚'); restored = true; restoredApplication = fallback.application } catch (rollbackError) {
          return { ok: false, name, fromVersion: oldVersion, toVersion: version, enabled: wasEnabled, rollbackAttempted: true, restored: false,
            error, rollbackError: messageOf(rollbackError), backupPath: input.backupPath }
        }
      }
      return { ok: false, name, fromVersion: oldVersion, toVersion: version, enabled: wasEnabled, rollbackAttempted: true, restored: true,
        restoredVersion: oldVersion, restoredApplication, error, rollbackError: null, backupPath: input.backupPath }
    }
    if (update.step === 'install') {
      try { const fallback = await restoreNpm(name, oldVersion, wasEnabled, '回滚'); return { ok: false, name, fromVersion: oldVersion, toVersion: version, enabled: wasEnabled,
        rollbackAttempted: true, restored: true, restoredVersion: oldVersion, restoredApplication: fallback.application, error, rollbackError: null, backupPath: input.backupPath } } catch (rollbackError) {
        return { ok: false, name, fromVersion: oldVersion, toVersion: version, enabled: wasEnabled, rollbackAttempted: true, restored: false, error, rollbackError: messageOf(rollbackError), backupPath: input.backupPath }
      }
    }
    // check or remove refusal: nothing was replaced, so do not remove or disable the old plugin again.
    return { ok: false, name, fromVersion: oldVersion, toVersion: version, enabled: wasEnabled, rollbackAttempted: false, error }
  }
  async function applyArchive(input, before, wasEnabled, targetEnabled, dir) {
    const { name, version, archivePath } = input
    const oldVersion = before.version
    let removed = false, closed = false
    await mkdir(dirname(input.backupPath), { recursive: true, mode: 0o700 })
    await backup(name, input.backupPath, dir)
    const rollback = async () => {
      const notes = []
      try {
        const now = await current(name)
        if (!removed) {
          // Removal was refused (for example a dependent plugin); only restore the selection changed before it.
          let application = 'applied'
          if (closed && wasEnabled && now?.installed) {
            const reopened = ensureChange(await manager.setBundleEnabled(name, true), '恢复原开关')
            application = reopened.application ?? 'applied'
            await verify(name, oldVersion, true, application)
          }
          return { ok: true, notes, application, ...(application === 'restart-required' ? { restartReason: null } : {}) }
        }
        if (now?.enabled) ensureChange(await manager.setBundleEnabled(name, false), '回滚时关闭新插件')
        if (now?.installed) ensureChange(await manager.removeBundle(name), '回滚时移除新插件')
        const restored = ensureChange(await manager.installBundle(input.backupPath, { enabled: false, expected: { name, version: oldVersion } }), '重新安装旧插件')
        let enabled = restored
        if (wasEnabled) {
          enabled = ensureChange(await manager.setBundleEnabled(name, true), '重新开启旧插件')
          const application = enabled.application === 'restart-required' ? 'restart-required' : 'applied'
          await verify(name, oldVersion, true, application)
        } else await verify(name, oldVersion, false)
        return { ok: true, notes, ...changeView(enabled) }
      } catch (error) {
        notes.push(messageOf(error))
        return { ok: false, notes, error: notes.at(-1) }
      }
    }
    try {
      // GitHub releases are already digest-checked archives; DSH pnpm writes the real file: spec and lock.
      let deferred
      if (wasEnabled) {
        closed = true
        const closedResult = ensureChange(await manager.setBundleEnabled(name, false), '关闭待更新插件')
        if (closedResult.application === 'restart-required') deferred = closedResult
        await verify(name, oldVersion, false, closedResult.application === 'restart-required' ? 'restart-required' : 'applied')
      }
      const removal = ensureChange(await manager.removeBundle(name), '移除旧版插件')
      if (removal.application === 'restart-required') deferred = removal
      removed = true
      // A 1.2.4 rollback may leave a registry plugin installed from a backup. Re-enter through the registry so age checks still apply.
      const spec = input.legacyNpm ? `${name}@${version}` : archivePath
      const installed = ensureChange(await manager.installBundle(spec, { enabled: false, expected: { name, version },
        ...(input.legacyNpm ? { saveExact: true, registry: input.registry } : {}) }), '安装暂存插件')
      await verify(name, version, false)
      let enabled = { application: 'disabled' }
      if (targetEnabled) {
        enabled = ensureChange(await manager.setBundleEnabled(name, true), '开启新版插件')
        await verify(name, version, true, enabled.application === 'restart-required' ? 'restart-required' : 'applied')
      }
      await rm(input.backupPath, { force: true }).catch(() => {})
      const change = changeView(deferred ?? (installed.application === 'restart-required' ? installed : enabled))
      return { ok: true, name, fromVersion: oldVersion, toVersion: version, enabled: targetEnabled, rollbackAttempted: false,
        ...change, installedFrom: installed.stage ?? null }
    } catch (error) {
      const original = messageOf(error)
      const restored = await rollback()
      return { ok: false, name, fromVersion: oldVersion, toVersion: version, enabled: wasEnabled, rollbackAttempted: true,
        restored: restored.ok, restoredVersion: restored.ok ? oldVersion : (await current(name).catch(() => null))?.version ?? null,
        ...(restored.ok ? { restoredApplication: restored.application ?? 'applied', ...(restored.restartReason === undefined ? {} : { restoredRestartReason: restored.restartReason }) } : {}),
        error: original, rollbackError: restored.ok ? null : restored.error ?? restored.notes.join('; '), backupPath: input.backupPath }
    }
  }
  async function apply(input) {
    const { name, version, archivePath } = input ?? {}
    if (!packageName(name) || !versionPattern.test(version ?? '') || typeof archivePath !== 'string' || !archivePath.startsWith('/') || !archivePath.endsWith('.tgz')) {
      throw new Error('暂存插件更新参数无效')
    }
    const dir = profileDir()
    if (!dir) throw new Error('无法定位 DSH profile')
    if (!input.backupPath || typeof input.backupPath !== 'string' || !input.backupPath.startsWith('/') || !input.backupPath.endsWith('.tgz')) throw new Error('缺少插件回滚备份路径')
    const before = await current(name)
    if (!before?.installed || before.version === version) throw new Error('插件当前安装状态不适用该暂存版本')
    const wasEnabled = before.enabled
    const targetEnabled = input.enableAfter === true ? true : wasEnabled
    if (input.sourceKind === 'npm' && !input.legacyNpm) return applyNpm(input, before, wasEnabled, targetEnabled, input)
    return applyArchive(input, before, wasEnabled, targetEnabled, dir)
  }
  async function setEnabled(input) {
    const { name, enabled } = input ?? {}
    if (!packageName(name) || typeof enabled !== 'boolean') throw new Error('插件开关参数无效')
    const before = await current(name)
    if (!before?.installed) throw new Error('未找到该 DSH profile 插件')
    if (before.enabled === enabled) throw new Error(enabled ? '该插件已开启' : '该插件已关闭')
    const result = ensureChange(await manager.setBundleEnabled(name, enabled), enabled ? '开启插件' : '关闭插件')
    const application = result.application === 'restart-required' ? 'restart-required' : 'applied'
    const row = await verify(name, before.version, enabled, application)
    return { ok: true, name, version: row.version, enabled, ...changeView(result) }
  }
  return { state, apply, setEnabled }
}

export const name = 'dsh-station-plugin-control'
export const inject = ['pluginManager', 'workflowHostInstance']
export function apply(ctx) {
  const controller = createPluginHostController(ctx)
  const respond = async input => {
    const reply = { type: input.type, requestId: input.requestId, instanceId: ctx.workflowHostInstance?.instanceId ?? null }
    try {
      if (input.type === 'workflow-plugin-state') return { ...reply, value: await controller.state() }
      if (input.type === 'workflow-plugin-apply-staged') return { ...reply, value: await controller.apply(input) }
      if (input.type === 'workflow-plugin-set-enabled') return { ...reply, value: await controller.setEnabled(input) }
      return null
    } catch (error) { return { ...reply, error: messageOf(error) } }
  }
  const listener = input => {
    if (!['workflow-plugin-state', 'workflow-plugin-apply-staged', 'workflow-plugin-set-enabled'].includes(input?.type)) return
    void respond(input).then(result => { if (result && process.connected) process.send(result, () => {}) })
  }
  process.on('message', listener)
  ctx.effect(() => () => process.removeListener('message', listener))
}