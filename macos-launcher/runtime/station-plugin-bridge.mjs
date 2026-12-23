import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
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
  const atomic = () => {
    const anchor = manager.profile?.installAnchor ?? ctx.get?.('profileContext')?.installAnchor
    return createRequire(anchor)
  }
  async function normalizeDependency(name, spec, resolvedVersion) {
    if (typeof spec !== 'string' || !spec || spec.length > 4096) throw new Error('插件依赖声明无效')
    const dir = profileDir()
    if (!dir) throw new Error('无法定位 DSH profile')
    const path = join(dir, 'package.json'), lockPath = join(dir, 'pnpm-lock.yaml')
    const requireAnchor = atomic()
    const { withFileLock } = requireAnchor('@deepseek-ai/dsh-atomic-write')
    const YAML = requireAnchor('yaml')
    let kind, ref
    if (versionPattern.test(spec)) { kind = 'registry'; ref = spec }
    else if (/^https:\/\//.test(spec)) { kind = 'url'; ref = spec }
    else if (spec.startsWith('file:')) {
      const absolute = spec.slice(5).startsWith('/') ? spec.slice(5) : resolve(dir, spec.slice(5))
      kind = 'file'; ref = 'file:' + relative(dir, absolute).split('\\').join('/')
    } else if (typeof resolvedVersion === 'string' && versionPattern.test(resolvedVersion)) { kind = 'registry'; ref = resolvedVersion }
    else throw new Error('插件依赖声明无法同步到 pnpm 锁文件')
    await withFileLock(path, async () => {
      const manifestText = await readFile(path, 'utf8'), previousLock = await readFile(lockPath, 'utf8').catch(error => { if (error.code === 'ENOENT') return undefined; throw error })
      const manifest = JSON.parse(manifestText)
      manifest.dependencies = { ...(manifest.dependencies ?? {}), [name]: spec }
      const nextManifest = JSON.stringify(manifest, null, 2) + '\n'
      let nextLock = previousLock
      if (previousLock !== undefined) {
        const lock = YAML.parse(previousLock)
        const importer = lock?.importers?.['.']?.dependencies?.[name]
        if (!importer || typeof importer.version !== 'string') throw new Error('pnpm 锁文件不包含当前插件，无法安全同步')
        const oldRef = importer.version, oldKey = `${name}@${oldRef}`, newKey = `${name}@${ref}`
        if (oldRef !== ref) {
          if (!lock.packages?.[oldKey]) throw new Error('pnpm 锁文件安装项不一致，无法安全同步')
          lock.packages[newKey] = lock.packages[oldKey]
          delete lock.packages[oldKey]
          lock.snapshots = lock.snapshots ?? {}
          if (Object.hasOwn(lock.snapshots, oldKey)) { lock.snapshots[newKey] = lock.snapshots[oldKey]; delete lock.snapshots[oldKey] }
          for (const entry of [...Object.values(lock.packages), ...Object.values(lock.snapshots)]) {
            if (entry && typeof entry === 'object' && entry.dependencies && typeof entry.dependencies === 'object') {
              for (const [dependency, value] of Object.entries(entry.dependencies)) if (value === oldKey) entry.dependencies[dependency] = newKey
            }
          }
        }
        const installed = lock.packages[newKey]
        if (installed?.resolution && typeof installed.resolution === 'object') {
          if (kind === 'registry') delete installed.resolution.tarball
          else installed.resolution.tarball = ref
        }
        importer.specifier = spec
        importer.version = ref
        nextLock = YAML.stringify(lock)
      }
      const manifestTemp = join(dir, `.station-plugin-dependency-${randomUUID()}.tmp`)
      const lockTemp = join(dir, `.station-plugin-lock-${randomUUID()}.tmp`)
      let wroteManifest = false, wroteLock = false
      try {
        await writeFile(manifestTemp, nextManifest, { flag: 'wx', mode: 0o600 })
        if (nextLock !== undefined) await writeFile(lockTemp, nextLock, { flag: 'wx', mode: 0o600 })
        await rename(manifestTemp, path); wroteManifest = true
        if (nextLock !== undefined) { await rename(lockTemp, lockPath); wroteLock = true }
      } catch (error) {
        if (wroteLock && previousLock === undefined) await rm(lockPath, { force: true })
        else if (wroteLock) await writeFile(lockPath, previousLock, { mode: 0o600 })
        if (wroteManifest) await writeFile(path, manifestText, { mode: 0o600 })
        throw error
      } finally { await rm(manifestTemp, { force: true }); await rm(lockTemp, { force: true }) }
    }, { waitMs: 120_000 })
  }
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
  function ensureChange(result, label) {
    if (!result || typeof result !== 'object' || result.application === 'failed' || result.application === 'overridden' || result.error) {
      const detail = result?.error ? (typeof result.error === 'string' ? result.error : result.error.message ?? JSON.stringify(result.error)) : ''
      throw new Error(`${label}失败${detail ? '：' + messageOf(detail) : ''}`)
    }
    if (result.changed === false && result.application !== 'applied') throw new Error(`${label}未生效`)
    return result
  }
  async function verify(name, version, enabled) {
    const row = await current(name)
    if (!row || row.installed !== true || row.error) throw new Error(`插件安装状态校验失败${row?.error ? '：' + row.error : ''}`)
    if (row.version !== version) throw new Error(`插件版本校验失败：期望 ${version}，实际 ${row.version ?? '未知'}`)
    if (row.enabled !== enabled) throw new Error(`插件启用状态校验失败：期望${enabled ? '开启' : '关闭'}`)
    if (enabled) {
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
    const source = join(dir, 'node_modules', ...name.split('/'))
    const area = await mkdtemp(join(dirname(backupPath), 'backup-'))
    try {
      await cp(source, join(area, 'package'), { recursive: true, dereference: false, verbatimSymlinks: true })
      await run('/usr/bin/tar', ['-czf', backupPath, '-C', area, 'package'], { timeout: 30_000, maxBuffer: 1024 * 1024 })
    } finally { await rm(area, { recursive: true, force: true }) }
  }
  async function apply(input) {
    const { name, version, archivePath, dependencySpec, previousSpec } = input ?? {}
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
    const oldVersion = before.version
    let mutated = false, applied = false
    await mkdir(dirname(input.backupPath), { recursive: true, mode: 0o700 })
    await backup(name, input.backupPath, dir)
    const rollback = async cause => {
      const notes = []
      try {
        const now = await current(name)
        if (now?.enabled) ensureChange(await manager.setBundleEnabled(name, false), '回滚时关闭新插件')
        if (now?.installed) ensureChange(await manager.removeBundle(name), '回滚时移除新插件')
        ensureChange(await manager.installBundle(input.backupPath, { enabled: false, expected: { name, version: oldVersion } }), '重新安装旧插件')
        await normalizeDependency(name, previousSpec ?? (typeof before.source === 'string' ? before.source : oldVersion), oldVersion)
        if (wasEnabled) ensureChange(await manager.setBundleEnabled(name, true), '重新开启旧插件')
        await verify(name, oldVersion, wasEnabled)
        return { ok: true, notes }
      } catch (error) {
        notes.push(messageOf(error))
        return { ok: false, notes, error: notes.at(-1) }
      }
    }
    try {
      // Host pnpm remove/install perform policy lookups against the manifest/lock. Temporarily point both at the verified backup archive so removal never depends on a registry lookup; restore the durable spec only after Host operations succeed.
      await normalizeDependency(name, 'file:' + input.backupPath, oldVersion)
      mutated = true
      if (targetEnabled) {
        ensureChange(await manager.setBundleEnabled(name, false), '关闭待更新插件')
        await verify(name, oldVersion, false)
      }
      ensureChange(await manager.removeBundle(name), '移除旧版插件')
      const installed = ensureChange(await manager.installBundle(archivePath,
        { enabled: false, expected: { name, version } }), '安装暂存插件')
      await verify(name, version, false)
      if (targetEnabled) {
        const enabled = ensureChange(await manager.setBundleEnabled(name, true), '开启新版插件')
        if (enabled.application !== 'applied') throw new Error(`开启新版插件未热加载生效：${enabled.application}`)
        await verify(name, version, true)
      }
      await normalizeDependency(name, typeof dependencySpec === 'string' && dependencySpec ? dependencySpec : version, version)
      applied = true
      await rm(input.backupPath, { force: true })
      return { ok: true, name, fromVersion: oldVersion, toVersion: version, enabled: targetEnabled, rollbackAttempted: false,
        application: targetEnabled ? 'applied' : 'disabled', installedFrom: installed.stage ?? null }
    } catch (error) {
      const original = messageOf(error)
      if (!mutated) return { ok: false, name, fromVersion: oldVersion, toVersion: version, enabled: wasEnabled, rollbackAttempted: false, error: original }
      const restored = await rollback(error)
      return { ok: false, name, fromVersion: oldVersion, toVersion: version, enabled: wasEnabled, rollbackAttempted: true,
        restored: restored.ok, restoredVersion: restored.ok ? oldVersion : (await current(name).catch(() => null))?.version ?? null,
        error: original, rollbackError: restored.ok ? null : restored.error ?? restored.notes.join('; '), backupPath: input.backupPath }
    }
  }
  async function setEnabled(input) {
    const { name, enabled } = input ?? {}
    if (!packageName(name) || typeof enabled !== 'boolean') throw new Error('插件开关参数无效')
    const before = await current(name)
    if (!before?.installed) throw new Error('未找到该 DSH profile 插件')
    if (before.enabled === enabled) throw new Error(enabled ? '该插件已开启' : '该插件已关闭')
    const result = ensureChange(await manager.setBundleEnabled(name, enabled), enabled ? '开启插件' : '关闭插件')
    const row = await verify(name, before.version, enabled)
    if (enabled && result.application !== 'applied') throw new Error(`开启插件未热加载生效：${result.application}`)
    return { ok: true, name, version: row.version, enabled, application: result.application }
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