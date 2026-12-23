import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, relative, basename } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { checkPluginVersions, compareVersions, exactVersion, isOfficialProfileCompanion, isRegistryDependency } from './plugin-versions.mjs'
import { githubSources } from './github-plugin-bindings.mjs'
import { fetchGitHubPluginLatest } from './github-release-plugins.mjs'
import { readPluginConfiguration } from './plugin-configuration.mjs'
import { downloadVerifiedArchive } from './plugin-download.mjs'
import { cleanupDownloadPartials, readStagedIndex, removeStagedRecord, stagedArchivePath, stagedRoot, writeStagedRecord } from './plugin-staging.mjs'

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
  const downloads = new Map()
  let rows = [], checkedAt = null, hostAvailable = false, hostReason = null, applying = null, operation = null
  let refreshSerial = 0, refreshing
  const readyCleanup = cleanupDownloadPartials(dataRoot).catch(() => {})

  const emit = () => { try { onUpdate(view()) } catch { /* observer must not break downloads */ } }
  const viewJob = job => job && ({ phase: job.phase, received: job.received, total: job.total,
    percent: job.percent, error: job.error, code: job.code, version: job.version, source: job.source })
  function view() {
    const recordAt = checkedAt
    return { rows: rows.map(row => ({ ...row, download: viewJob(downloads.get(row.name)) ?? null })),
      busy: applying !== null, applying, operation, checkedAt: recordAt, hostAvailable, hostReason }
  }
  const matchesHost = (row, host) => !!host?.available && host.bundles?.some(bundle => bundle.name === row.name)
  const enabledIn = (row, host, selected) => matchesHost(row, host) ? host.bundles.find(bundle => bundle.name === row.name).enabled === true : selected.has(row.name)

  async function decorate({ hostState, config, manifest, sources, records, checkedRows, at }) {
    const selected = new Set(manifest?.dsh?.profile?.bundles ?? [])
    return checkedRows.map(row => {
      const declared = manifest?.dependencies?.[row.name]
      const github = sources.find(item => item.package === row.name)
      const managed = Boolean(typeof declared === 'string' && row.current && row.status === 'installed'
        && !isOfficialProfileCompanion(row.name) && (isRegistryDependency(row.name, declared) || github))
      const staged = records[row.name]
      const pending = Boolean(managed && staged && exactVersion(staged.version) && compareVersions(staged.version, row.current) === 1
        && staged.archive && ((staged.source?.kind === 'npm' && isRegistryDependency(row.name, declared))
          || (staged.source?.kind === 'github' && github && (!staged.source.repository || staged.source.repository === github.repository))))
      const enabled = managed ? enabledIn(row, hostState, selected) : false
      const job = downloads.get(row.name)
      const downloading = job && active(job.phase)
      const latestNewer = exactVersion(row.latest) && compareVersions(row.latest, row.current) === 1
      const downloadAvailable = Boolean(managed && !pending && !downloading && row.updatable && latestNewer
        && (isRegistryDependency(row.name, declared) || github))
      const action = !managed ? null : !enabled ? 'enable' : pending ? 'restart' : 'disable'
      return { ...row, enabled, managed, pending, stagedVersion: pending ? staged.version : null,
        stagedAt: pending ? staged.stagedAt ?? null : null, stagedSource: pending ? staged.source?.kind ?? null : null,
        stagedRestartRequired: pending ? enabled : false, action, downloadAvailable,
        downloadBlockedReason: managed && latestNewer && !downloadAvailable && !pending && !downloading && github && !row.updatable
          ? '该 GitHub Release 缺少可核验的 SHA-256 或大小，不能暂存更新' : null }
    })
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

  async function resolveDownload(target, manifest, config, sources, signal) {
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
    if (github?.localBinding || !isRegistryDependency(name, spec)) throw new Error('仅可暂存 profile 里的 npm 插件或已登记的 GitHub Release Bundle')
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
      const resolved = await resolveDownload({ name, version, source }, manifest, config, sources, job.controller.signal)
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
      if (row.stagedVersion === target.version) throw new Error(`插件已暂存 ${target.version}，等待开启或重启`)
      if (!row.updatable || row.latest !== target.version) throw new Error('插件更新版本已变化，请刷新后重试')
      if (target.source === 'github' && !sources.some(item => item.package === target.name)) throw new Error('该插件没有登记 GitHub Release 来源')
      if (target.source === 'npm' && !isRegistryDependency(target.name, manifest?.dependencies?.[target.name])) throw new Error('该插件当前不是 npm Registry 安装来源')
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
      const row = rows.find(item => item.name === name)
      if (!row?.managed) throw new Error('仅可切换当前 DSH profile 里由 Station 管理的插件')
      const selected = new Set((await jsonFile(join(profileDir, 'package.json')))?.dsh?.profile?.bundles ?? [])
      const enabled = enabledIn(row, host, selected)
      if (action === 'enable' && enabled) throw new Error('该插件已开启')
      if (action === 'disable' && !enabled) throw new Error('该插件已关闭')
      if (action === 'restart' && (!enabled || !row.pending)) throw new Error('只有已开启且有待生效新版的插件才需要重启')
      operation = { kind: 'action', action, name, ok: null, at: now().toISOString() }; emit()
      let result
      if (action === 'disable') {
        result = await enableHost(name, false)
        if (!result?.ok) throw new Error(result?.error || '关闭插件失败')
      } else if (row.pending) {
        const records = (await readStagedIndex(dataRoot)).records ?? {}
        const record = records[name]
        const archivePath = stagedArchivePath(dataRoot, record)
        if (typeof archivePath !== 'string') throw new Error('暂存安装包索引无效，请重新下载')
        const previousSpec = (await jsonFile(join(profileDir, 'package.json')))?.dependencies?.[name] ?? row.current
        const dependencySpec = record.source?.kind === 'npm' ? record.version
          : record.source?.localBinding ? 'file:' + archivePath : record.source?.url
        result = await applyHost({ name, version: record.version, archivePath, dependencySpec, previousSpec,
          ...(action === 'enable' ? { enableAfter: true } : {}),
          backupPath: join(stagedRoot(dataRoot), 'backups', `${randomUUID()}-${record.version}.tgz`) })
        if (!result?.ok) {
          const suffix = result?.rollbackAttempted ? result.restored ? '；已恢复原版本' : `；回滚未确认：${result.rollbackError || '请检查插件状态'}` : '；安装状态未改变'
          throw new Error((result?.error || '切换暂存插件失败') + suffix)
        }
        await removeStagedRecord(dataRoot, name).catch(() => {})
      } else {
        result = await enableHost(name, true)
        if (!result?.ok) throw new Error(result?.error || '开启插件失败')
      }
      operation = { kind: 'action', action, name, ok: true, at: now().toISOString(), fromVersion: row.current,
        toVersion: result?.toVersion ?? result?.version ?? row.version }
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
        results.push({ name, ok: result.ok, ...(result.ok ? {} : { error: result.error }) })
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
