import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, relative, basename } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { checkPluginVersions, compareVersions, exactVersion, isOfficialProfileCompanion, isRegistryDependency } from './plugin-versions.mjs'
import { githubSources } from './github-plugin-bindings.mjs'
import { fetchGitHubPluginLatest } from './github-release-plugins.mjs'
import { readPluginConfiguration } from './plugin-configuration.mjs'
import { downloadVerifiedArchive } from './plugin-download.mjs'
import { cleanupDownloadPartials, readStagedIndex, stagedArchivePath, stagedRoot, stationProvenance, writeStagedRecord } from './plugin-staging.mjs'

const active = phase => ['preparing', 'downloading', 'verifying'].includes(phase)
const cleanError = value => String(value?.message ?? value).replace(/token=[^&\s"<>]+/g, '[credential redacted]').slice(0, 500)
const jsonFile = async path => { try { return JSON.parse(await readFile(path, 'utf8')) } catch (error) { if (error.code === 'ENOENT') return undefined; throw error } }
const timeoutSignal = (parent, ms) => {
  const timer = AbortSignal.timeout(ms)
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([parent, timer]) : parent
}

/** Station-owned staging/build centre. Downloads never touch the profile; Host only sees a fully verified archive. */
export function createPluginCenter({ resources, home, dataRoot, profileDir, idleTimeoutMs = 30_000,
  probeHost = async () => ({ available: false, reason: 'DSH 服务未启动' }), applyHost = async () => { throw new Error('Host 插件操作不可用') },
  enableHost = async () => { throw new Error('Host 插件操作不可用') }, checkVersions = checkPluginVersions,
  readSources = githubSources, readConfig = readPluginConfiguration, request = fetch, fetchGithub = fetchGitHubPluginLatest,
  downloadArchive = downloadVerifiedArchive, onUpdate = () => {}, now = () => new Date() } = {}) {
  profileDir = profileDir ?? join(home, 'profiles/desktop')
  const downloads = new Map(), restartRequired = new Map()
  let rows = [], checkedAt = null, hostAvailable = false, hostReason = null, applying = null, operation = null
  let hostInstance = null
  let refreshSerial = 0, refreshing
  const readyCleanup = cleanupDownloadPartials(dataRoot).catch(() => {})

  const emit = () => { try { onUpdate(view()) } catch { /* observer must not break downloads */ } }
  const viewJob = job => job && ({ phase: job.phase, received: job.received, total: job.total,
    percent: job.percent, error: job.error, code: job.code, version: job.version, source: job.source })
  function view() {
    const recordAt = checkedAt
    return { rows: rows.map(row => ({ ...row, ...(restartRequired.has(row.name) ? { restartRequired: true, restartReason: restartRequired.get(row.name) } : {}),
      download: viewJob(downloads.get(row.name)) ?? null })),
      busy: applying !== null, applying, operation, checkedAt: recordAt, hostAvailable, hostReason }
  }
  const matchesHost = (row, host) => !!host?.available && host.bundles?.some(bundle => bundle.name === row.name)
  const enabledIn = (row, host, selected) => matchesHost(row, host) ? host.bundles.find(bundle => bundle.name === row.name).enabled === true : selected.has(row.name)

  async function decorate({ hostState, config, manifest, sources, records, checkedRows, at }) {
    const selected = new Set(manifest?.dsh?.profile?.bundles ?? [])
    return Promise.all(checkedRows.map(async row => {
      const declared = manifest?.dependencies?.[row.name]
      const github = sources.find(item => item.package === row.name)
      const record = records[row.name]
      // A Station install is saved by pnpm as a file: archive (or rollback backup) inside stagedRoot. The staged record carries the package's original npm/GitHub provenance.
      const provenance = await stationProvenance({ dataRoot, profileDir, declared, record }).catch(() => undefined)
      const githubProvenance = provenance?.kind === 'github' && github
        && (!provenance.repository || provenance.repository === github.repository)
      const installSource = github && (github.localBinding || githubProvenance || !declared?.startsWith('file:'))
        ? 'github' : !github && (isRegistryDependency(row.name, declared) || provenance?.kind === 'npm') ? 'npm' : null
      const managed = Boolean(installSource && typeof declared === 'string' && row.current && row.status === 'installed'
        && !isOfficialProfileCompanion(row.name))
      const pendingSource = record?.source?.kind === installSource && (installSource !== 'github' || record.source.repository === github.repository)
      const npmPendingAllowed = installSource !== 'npm' || row.stagedReleaseAllowed === true
        || (row.stagedReleaseAllowed === undefined && record && exactVersion(record.version)
          && exactVersion(row.latest) && compareVersions(record.version, row.latest) <= 0)
      const pending = Boolean(managed && record && exactVersion(record.version) && compareVersions(record.version, row.current) === 1
        && record.archive && pendingSource && npmPendingAllowed)
      const enabled = managed ? enabledIn(row, hostState, selected) : false
      const job = downloads.get(row.name)
      const downloading = job && active(job.phase)
      const latestNewer = exactVersion(row.latest) && compareVersions(row.latest, row.current) === 1
      const downloadAvailable = Boolean(managed && !pending && !downloading && row.updatable && latestNewer && installSource)
      const action = !managed ? null : !enabled ? 'enable' : pending ? 'restart' : 'disable'
      return { ...row, enabled, managed, provenance: installSource, pending, stagedVersion: pending ? record.version : null,
        stagedAt: pending ? record.stagedAt ?? null : null, stagedSource: pending ? record.source?.kind ?? null : null,
        stagedRestartRequired: pending ? enabled : false, installedAt: managed && !pending && record?.installedAt ? record.installedAt : null,
        action, downloadAvailable,
        downloadBlockedReason: managed && latestNewer && !downloadAvailable && !pending && !downloading && github && !row.updatable
          ? '该 GitHub Release 缺少可核验的 SHA-256 或大小，不能暂存更新' : null }
    }))
  }

  async function refresh({ hostState } = {}) {
    await readyCleanup
    const serial = ++refreshSerial
    const run = (async () => {
      const [checked, config, manifest, sources, records] = await Promise.all([
        checkVersions({ resourcesRoot: resources, dataRoot, home, profileName: basename(profileDir), fetchGitHubLatest: fetchGithub }),
        readConfig(resources), jsonFile(join(profileDir, 'package.json')), readSources(resources, dataRoot), readStagedIndex(dataRoot)])
      const host = !hostState ? await probeHost() : hostState
      const at = now().toISOString()
      if (typeof host?.instanceId === 'string') {
        if (hostInstance !== null && hostInstance !== host.instanceId) restartRequired.clear()
        hostInstance = host.instanceId
      }
      const decorated = await decorate({ hostState: host, config, manifest, sources, records: records.records ?? {},
        checkedRows: checked.rows ?? [], at })
      if (serial >= refreshSerial || !rows.length) {
        rows = decorated; checkedAt = checked.checkedAt ?? at
        hostAvailable = host?.available === true; hostReason = host?.available === true ? null : host?.reason ?? 'DSH 服务未启动'
      }
      return view()
    })()
    refreshing = run
    try { return await run } finally { if (refreshing === run) refreshing = undefined }
  }

  async function resolveDownload(target, manifest, config, sources, signal, row) {
    const { name } = target
    const spec = manifest?.dependencies?.[name]
    const github = sources.find(item => item.package === name)
    if (target.source === 'github') {
      if (!github) throw new Error('该插件没有登记 GitHub Release 来源')
      const release = await fetchGithub(github)
      if (release?.version !== target.version) throw new Error('GitHub 最新发布已变化，请刷新插件版本后重试')
      if (!/^sha256:[a-f\d]{64}$/.test(release.digest ?? '') || !Number.isSafeInteger(release.size) || release.size <= 0 || release.size > 32 * 1024 * 1024) {
        throw new Error('GitHub 发布缺少有效 SHA-256 或大小，不能暂存更新')
      }
      return { url: release.url, expectedSize: release.size, expectedDigest: release.digest, allowedRedirectHosts: ['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'],
        source: { kind: 'github', repository: github.repository, localBinding: github.localBinding === true, url: release.url } }
    }
    if (github?.localBinding || !(row?.provenance === 'npm' || isRegistryDependency(name, spec))) throw new Error('仅可暂存 profile 里的 npm 插件或已登记的 GitHub Release Bundle')
    const registry = config?.registry
    if (typeof registry !== 'string' || !registry) throw new Error('未配置 npm Registry')
    const address = new URL(`${encodeURIComponent(name)}/${encodeURIComponent(target.version)}`, registry.endsWith('/') ? registry : registry + '/')
    const response = await request(address.href, { signal: timeoutSignal(signal, 15_000), headers: { accept: 'application/json' } })
    if (!response.ok) throw new Error(`npm Registry HTTP ${response.status}`)
    const metadata = await response.json()
    if (metadata?.name !== name || metadata?.version !== target.version || !exactVersion(metadata.version)) throw new Error('npm 版本元数据与目标不符')
    const tarball = new URL(metadata.dist?.tarball ?? '')
    if (tarball.protocol !== 'https:' || tarball.username || tarball.password) throw new Error('npm 安装包地址无效')
    const integrity = typeof metadata.dist?.integrity === 'string' ? metadata.dist.integrity : ''
    if (!/(?:sha512|sha256)-/.test(integrity)) throw new Error('npm 发布缺少完整性校验值，不能暂存更新')
    return { url: tarball.href, expectedSize: undefined, expectedDigest: integrity, allowedRedirectHosts: [tarball.hostname, 'registry.npmjs.org'],
      source: { kind: 'npm', registry } }
  }

  async function runDownload(job, target, config, manifest, sources) {
    const { name, version, source } = target
    try {
      const resolved = await resolveDownload({ name, version, source }, manifest, config, sources, job.controller.signal, rows.find(item => item.name === name))
      if (job.controller.signal.aborted) throw Object.assign(new Error('已取消下载'), { code: 'cancelled' })
      job.phase = 'downloading'; job.updatedAt = now().toISOString(); emit()
      let lastEmit = 0
      const result = await downloadArchive({ url: resolved.url, destinationDirectory: join(stagedRoot(dataRoot), 'archives'),
        expectedName: name, expectedVersion: version, expectedSize: resolved.expectedSize, expectedDigest: resolved.expectedDigest,
        idleTimeoutMs, request: (url, options = {}) => request(url, { ...options,
          signal: options.signal && options.signal !== job.controller.signal
            ? AbortSignal.any([job.controller.signal, options.signal]) : job.controller.signal }), signal: job.controller.signal,
        allowedRedirectHosts: resolved.allowedRedirectHosts, onProgress: progress => {
          if (job.phase === 'cancelled' || job.phase === 'failed') return
          if (progress.phase) job.phase = progress.phase
          if (Number.isSafeInteger(progress.received)) job.received = progress.received
          job.total = Number.isSafeInteger(progress.total) && progress.total > 0 ? progress.total : null
          job.percent = job.total ? Math.min(100, Math.floor(job.received * 100 / job.total)) : null
          job.updatedAt = now().toISOString()
          const millis = Date.now()
          if (millis - lastEmit >= 100 || progress.phase === 'verifying') { lastEmit = millis; emit() }
        } })
      if (job.controller.signal.aborted) throw Object.assign(new Error('已取消下载'), { code: 'cancelled' })
      const archive = relative(stagedRoot(dataRoot), result.archivePath)
      await writeStagedRecord(dataRoot, { name, version, source: resolved.source, archive, bytes: result.bytes, sha256: result.sha256, stagedAt: now().toISOString() })
      job.phase = 'ready'; job.received = result.bytes; job.total = resolved.expectedSize ?? result.bytes; job.percent = 100; job.updatedAt = now().toISOString()
      await refresh().catch(() => {})
    } catch (error) {
      const code = job.controller.signal.aborted || error?.code === 'cancelled' ? 'cancelled' : error?.code ?? 'download-failed'
      job.code = code; job.phase = code === 'cancelled' ? 'cancelled' : 'failed'
      job.error = code === 'cancelled' ? '已取消下载。' : code === 'idle-timeout' ? `下载超过 ${idleTimeoutMs >= 1000 ? (idleTimeoutMs / 1000) + ' 秒' : idleTimeoutMs + ' 毫秒'}没有收到新数据，已停止。` : `下载失败：${cleanError(error)}`
      job.updatedAt = now().toISOString()
    } finally { emit() }
  }

  async function startDownloads(targets) {
    await readyCleanup
    if (!Array.isArray(targets) || !targets.length || targets.length > 100
      || targets.some(target => !isRegistryDependency(target?.name, '') || !exactVersion(target.version) || !['npm', 'github'].includes(target.source))
      || new Set(targets.map(target => target.name)).size !== targets.length) throw new Error('请选择有效的插件下载目标')
    const [config, manifest, sources] = await Promise.all([readConfig(resources), jsonFile(join(profileDir, 'package.json')), readSources(resources, dataRoot)])
    if (config?.npmStartup !== 'profile') throw new Error('当前应用未启用 DSH profile 插件管理')
    // Validate the whole batch before registering any job. No await occurs between these checks and downloads.set below.
    const prepared = []
    for (const target of targets) {
      const job = downloads.get(target.name)
      if (job && active(job.phase)) throw new Error(`${target.name} 正在下载，请等待完成或先取消`)
      const row = rows.find(item => item.name === target.name)
      if (!row?.managed) throw new Error('仅可下载当前 DSH profile 里由 Station 管理的插件更新')
      if (row.provenance !== target.source) throw new Error(target.source === 'npm' ? '该插件当前不是 npm Registry 安装来源' : '该插件不是已登记的 GitHub Release 安装来源')
      if (row.stagedVersion === target.version) throw new Error(`插件已暂存 ${target.version}，等待开启或重启`)
      if (!row.updatable || row.latest !== target.version) throw new Error('插件更新版本已变化，请刷新后重试')
      if (target.source === 'github' && !sources.some(item => item.package === target.name)) throw new Error('该插件没有登记 GitHub Release 来源')
      prepared.push({ target, job: { name: target.name, version: target.version, source: target.source, phase: 'preparing', received: 0, total: null,
        percent: null, error: null, code: null, startedAt: now().toISOString(), updatedAt: now().toISOString(), controller: new AbortController() } })
    }
    for (const { target, job } of prepared) {
      job.promise = Promise.resolve().then(() => runDownload(job, target, config, manifest, sources))
      downloads.set(target.name, job)
    }
    emit()
    return view()
  }

  async function cancelDownload(name) {
    const job = downloads.get(name)
    if (!job || !active(job.phase)) return { cancelled: false, plugins: view() }
    job.controller.abort()
    // Marking cancelled synchronously releases the slot immediately even if a lower network layer is slow to close.
    job.phase = 'cancelled'; job.code = 'cancelled'; job.error = '已取消下载。'; job.updatedAt = now().toISOString(); emit()
    await Promise.race([job.promise.catch(() => {}), delay(3000)])
    emit()
    return { cancelled: true, plugins: view() }
  }

  async function refreshHostOrThrow() {
    const host = await probeHost()
    if (!host?.available) throw new Error(host?.reason || '请先启动 DSH 服务，再切换插件')
    return host
  }

  // Caller owns the applying reservation for the whole operation. It never clears or reserves again here.
  async function performAct(name, action) {
    try {
      const host = await refreshHostOrThrow()
      let row = rows.find(item => item.name === name)
      if (!row?.managed) throw new Error('仅可切换当前 DSH profile 里由 Station 管理的插件')
      const manifest = await jsonFile(join(profileDir, 'package.json'))
      const selected = new Set(manifest?.dsh?.profile?.bundles ?? [])
      const enabled = enabledIn(row, host, selected)
      if (action === 'enable' && enabled) throw new Error('该插件已开启')
      if (action === 'disable' && !enabled) throw new Error('该插件已关闭')
      if (action === 'restart' && (!enabled || !row.pending)) throw new Error('只有已开启且有待生效新版的插件才需要重启')
      operation = { kind: 'action', action, name, ok: null, at: now().toISOString() }; emit()
      let result
      if (action !== 'disable' && row.pending && row.provenance === 'npm') {
        // Re-read the registry age policy before the Host may stop the plugin for a staged version.
        await refresh({ hostState: host })
        row = rows.find(item => item.name === name)
        if (!row?.managed) throw new Error('仅可切换当前 DSH profile 里由 Station 管理的插件')
        if (action === 'restart' && !row.pending) throw new Error('暂存版本已不满足更新条件，请刷新后重试')
      }
      if (action === 'disable') {
        result = await enableHost(name, false)
        if (!result?.ok) throw new Error(result?.error || '关闭插件失败')
      } else if (row.pending) {
        const records = (await readStagedIndex(dataRoot)).records ?? {}
        const record = records[name]
        const archivePath = stagedArchivePath(dataRoot, record)
        if (typeof archivePath !== 'string') throw new Error('暂存安装包索引无效，请重新下载')
        if (record.version !== row.stagedVersion || record.source?.kind !== row.provenance) throw new Error('暂存来源或版本已变化，请刷新后重试')
        if (row.provenance === 'github') {
          const source = (await readSources(resources, dataRoot)).find(item => item.package === name)
          if (!source || source.repository !== record.source.repository) throw new Error('GitHub 绑定已改变，请刷新后重试')
          const bytes = await readFile(archivePath)
          if (bytes.length !== record.bytes || createHash('sha256').update(bytes).digest('hex') !== record.sha256) throw new Error('暂存归档校验失败，已停止切换')
        }
        const legacyNpm = row.provenance === 'npm' && !isRegistryDependency(name, manifest?.dependencies?.[name])
        if (legacyNpm && !(await stationProvenance({ dataRoot, profileDir, declared: manifest?.dependencies?.[name], record }))) throw new Error('安装来源已改变，请刷新后重试')
        result = await applyHost({ name, version: record.version, archivePath, legacyNpm,
          sourceKind: record.source?.kind ?? null, registry: record.source?.registry ?? null,
          ...(action === 'enable' ? { enableAfter: true } : {}),
          backupPath: join(stagedRoot(dataRoot), 'backups', `${randomUUID()}-${record.version}.tgz`) })
        if (!result?.ok) {
          const savedRestart = result?.restoredApplication === 'restart-required'
          if (savedRestart) restartRequired.set(name, result.restoredRestartReason ?? null)
          const suffix = result?.rollbackAttempted ? result.restored
            ? `；已恢复原版本${savedRestart ? '（已保存，需重启 DSH 生效）' : ''}`
            : `；回滚未确认：${result.rollbackError || '请检查插件状态'}` : '；安装状态未改变'
          throw new Error((result?.error || '切换暂存插件失败') + suffix)
        }
        // Keep the archive and its record as the installed provenance; installedAt marks the version now in the profile.
        await writeStagedRecord(dataRoot, { ...record, installedAt: now().toISOString() })
      } else {
        result = await enableHost(name, true)
        if (!result?.ok) throw new Error(result?.error || '开启插件失败')
      }
      const application = result?.application ?? null
      if (application === 'restart-required') restartRequired.set(name, result?.restartReason ?? null)
      else if (application === 'applied' || application === 'disabled') restartRequired.delete(name)
      operation = { kind: 'action', action, name, ok: true, at: now().toISOString(), fromVersion: row.current,
        toVersion: result?.toVersion ?? result?.version ?? row.version, application,
        ...(result?.restartReason === undefined ? {} : { restartReason: result.restartReason }),
        restartRequired: application === 'restart-required',
        message: application === 'restart-required' ? '已保存，需重启 DSH 生效' : null }
      await refresh({ hostState: await probeHost().catch(() => null) }).catch(() => {})
      return { ok: true, result }
    } catch (error) {
      operation = { kind: 'action', action, name, ok: false, error: cleanError(error), at: now().toISOString() }
      await refresh({ hostState: await probeHost().catch(() => null) }).catch(() => {})
      return { ok: false, error: operation.error, name, action }
    }
  }

  async function act(name, action) {
    if (applying) throw new Error(`正在切换插件 ${applying}，请等待完成`)
    if (!['enable', 'restart', 'disable'].includes(action)) throw new Error('无效的插件操作')
    // Reserve synchronously before any await so concurrent commands cannot both enter Host apply.
    applying = name
    operation = { kind: 'action', action, name, ok: null, at: now().toISOString() }; emit()
    let result
    try { result = await performAct(name, action) }
    finally { applying = null; emit() }
    return { ...result, plugins: view(), operation }
  }

  async function restartPending() {
    if (applying) throw new Error(`正在切换插件 ${applying}，请等待完成`)
    applying = '批量重启'
    operation = { kind: 'batch', results: [], skipped: [], ok: null, at: now().toISOString() }; emit()
    let outcome
    try {
      const host = await refreshHostOrThrow()
      const selected = new Set((await jsonFile(join(profileDir, 'package.json')))?.dsh?.profile?.bundles ?? [])
      const targets = rows.filter(row => row.managed && row.pending && enabledIn(row, host, selected)).map(row => row.name)
      if (!targets.length) {
        operation = { kind: 'batch', results: [], skipped: [], ok: true, at: now().toISOString() }; emit()
        outcome = { ok: true, results: [], skipped: [] }
        return outcome
      }
      const results = [], skipped = []
      for (const name of targets) {
        const result = await performAct(name, 'restart')
        const applied = result.result ?? {}
        results.push({ name, ok: result.ok, ...(result.ok ? {} : { error: result.error }),
          ...(applied.application === undefined ? {} : { application: applied.application }),
          ...(applied.restartReason === undefined ? {} : { restartReason: applied.restartReason }),
          ...(applied.restartRequired === true ? { restartRequired: true, message: '已保存，需重启 DSH 生效' } : {}) })
        if (!result.ok) skipped.push(name)
      }
      const ok = results.every(item => item.ok)
      operation = { kind: 'batch', results: results.map(item => ({ ...item })), skipped, ok, at: now().toISOString() }
      outcome = { ok, results, skipped }
      return outcome
    } catch (error) {
      operation = { kind: 'batch', results: [], skipped: [], ok: false, error: cleanError(error), at: now().toISOString() }
      outcome = { ok: false, error: operation.error, results: [], skipped: [] }
      return outcome
    } finally {
      applying = null; emit()
      if (outcome) { outcome.plugins = view(); outcome.operation = operation }
    }
  }

  function activeJobs() { return [...downloads.values()].filter(job => active(job.phase)) }
  async function close() {
    const jobs = activeJobs()
    for (const job of jobs) job.controller.abort()
    await Promise.race([Promise.allSettled(jobs.map(job => job.promise)), delay(5000)])
    await cleanupDownloadPartials(dataRoot).catch(() => {})
  }
  return { refresh, view, startDownloads, cancelDownload, act, restartPending, activeJobs, close }
}
