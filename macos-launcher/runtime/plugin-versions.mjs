import { canBindGithubPlugin, githubSources } from './github-plugin-bindings.mjs'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { readPluginConfiguration, readStartupChecklist } from './plugin-configuration.mjs'
import { pluginDependencySpec, isProfilePlugin } from './delivery-manifest.mjs'
import { fetchGitHubPluginLatest, isGitHubReleaseDependency } from './github-release-plugins.mjs'
import { readStagedIndex, stationProvenance } from './plugin-staging.mjs'
const packageName = value => typeof value === 'string' && /^(?:@[a-z0-9_][a-z0-9._-]*\/)?[a-z0-9_][a-z0-9._-]*$/i.test(value)
export const exactVersion = value => typeof value === 'string' && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(value)
export const isRegistryDependency = (name, spec) => packageName(name) && typeof spec === 'string' && !/[:/#]/.test(spec)

async function jsonFile(path) {
  try { return JSON.parse(await readFile(path, 'utf8')) }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error }
}

/** Compare versions without changing the profile. */
export function compareVersions(current, latest) {
  const parse = value => {
    if (!exactVersion(value)) return undefined
    const clean = value.split('+', 1)[0]
    const hyphen = clean.indexOf('-')
    const core = hyphen < 0 ? clean : clean.slice(0, hyphen)
    const prerelease = hyphen < 0 ? undefined : clean.slice(hyphen + 1)
    return { core: core.split('.').map(Number), prerelease: prerelease?.split('.') }
  }
  const a = parse(current), b = parse(latest)
  if (!a || !b) return null
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return Math.sign(a.core[i] - b.core[i])
  if (!a.prerelease && !b.prerelease) return 0
  if (!a.prerelease) return 1
  if (!b.prerelease) return -1
  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i++) {
    if (a.prerelease[i] === undefined) return -1
    if (b.prerelease[i] === undefined) return 1
    const x = a.prerelease[i], y = b.prerelease[i]
    if (x === y) continue
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y)
    if (nx && ny) return Math.sign(Number(x) - Number(y))
    if (nx !== ny) return nx ? -1 : 1
    return x < y ? -1 : 1
  }
  return 0
}

function compatibleDshReleases(compatibility) {
  return Object.entries(compatibility?.dshReleases ?? {})
    .filter(([version, status]) => status === 'compatible' && exactVersion(version))
    .map(([version]) => version)
    .sort((a, b) => compareVersions(a, b) ?? 0)
}

export function declaredDshVersions(manifest) {
  if (!manifest) return '无法读取'
  const compatibility = manifest.dsh?.compatibility
  const range = compatibility?.dsh
  if (typeof range === 'string' && range.trim()) return range.trim()
  const releases = compatibleDshReleases(compatibility)
  return releases.length ? `${releases.join('、')}（明确标注）` : '未声明'
}

export const DEFAULT_MINIMUM_RELEASE_AGE_MINUTES = 1440
const releaseAgeMinutes = value => {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined
  const text = String(value).trim()
  if (!text || text.startsWith('#')) return undefined
  const minutes = Number(text)
  return Number.isFinite(minutes) && minutes >= 0 ? minutes : undefined
}

/** The numeric pnpm release-age setting from the profile, or its default. */
export async function readMinimumReleaseAge(profileDir, env = process.env) {
  let workspace
  try { workspace = await readFile(join(profileDir, 'pnpm-workspace.yaml'), 'utf8') }
  catch (error) { if (error.code !== 'ENOENT') throw error }
  if (workspace !== undefined) {
    const setting = workspace.split(/\r?\n/).find(line => /^minimumReleaseAge\s*:/.test(line))
    if (setting) {
      const raw = setting.replace(/^minimumReleaseAge\s*:/, '').trim()
      let value = raw
      if (raw.startsWith('"') || raw.startsWith("'")) {
        const end = raw.indexOf(raw[0], 1)
        if (end > 0) value = raw.slice(1, end)
      } else value = raw.replace(/\s+#.*$/, '').trim()
      const configured = releaseAgeMinutes(value)
      if (configured !== undefined) return configured
    }
  }
  const fromEnv = Object.entries(env).find(([key]) => key.toLowerCase() === 'pnpm_config_minimum_release_age')?.[1]
  return releaseAgeMinutes(fromEnv) ?? DEFAULT_MINIMUM_RELEASE_AGE_MINUTES
}

// Only the numeric policy pre-filters hints; pnpm's per-package exclusions never make an earlier offer here.
export function npmReleaseAllowed(time, version, { minimumReleaseAge = DEFAULT_MINIMUM_RELEASE_AGE_MINUTES, now = new Date() } = {}) {
  if (!exactVersion(version)) return false
  const minutes = releaseAgeMinutes(minimumReleaseAge)
  if (minutes === undefined) return false
  if (minutes === 0) return true
  const published = typeof time?.[version] === 'string' ? Date.parse(time[version]) : NaN
  const checkedAt = now instanceof Date ? now.getTime() : new Date(now).getTime()
  return Number.isFinite(published) && Number.isFinite(checkedAt) && published <= checkedAt - minutes * 60_000
}

export function latestDeclaredDsh(manifest) {
  if (!manifest) return '无法读取'
  const compatibility = manifest.dsh?.compatibility
  const latest = compatibleDshReleases(compatibility).at(-1)
  if (typeof compatibility?.dsh === 'string' && compatibility.dsh.trim()) {
    return latest ? `未给精确最高版；逐版标注至 ${latest}` : '未给精确最高版'
  }
  return latest ? `${latest}（逐版标注）` : '未声明'
}

async function installedPackage(profile, name) {
  const manifest = await jsonFile(join(profile, 'node_modules', ...name.split('/'), 'package.json'))
  return manifest?.name === name && typeof manifest.version === 'string' ? manifest : undefined
}

async function fetchNpmLatest(name, registry, policy = {}) {
  const response = await fetch(new URL(encodeURIComponent(name), registry.endsWith('/') ? registry : `${registry}/`), {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(5000),
  })
  if (!response.ok) throw new Error(`Registry HTTP ${response.status}`)
  const packument = await response.json()
  const latest = packument?.['dist-tags']?.latest
  if (packument?.name !== name || !packument.versions || typeof packument.versions !== 'object' || Array.isArray(packument.versions)
    || typeof latest !== 'string' || !exactVersion(latest)) throw new Error('Invalid npm registry metadata')
  const allows = version => exactVersion(version) && Object.hasOwn(packument.versions, version)
    && npmReleaseAllowed(packument.time, version, policy)
  return { version: allows(latest) ? latest : null, allows }
}

// These two optional official bundles are installed in the profile, but
// depend on exact DSH peers. Never offer an arbitrary npm latest for them.
export const isOfficialProfileCompanion = name =>
  name === '@deepseek-ai/dsh-feishu' || name === '@deepseek-ai/dsh-client-ui-sidechat'

export async function fetchOfficialProfileCompanion(name, version, registry) {
  if (!isOfficialProfileCompanion(name) || !exactVersion(version)) throw new Error('无效的官方插件版本')
  const response = await fetch(new URL(`${encodeURIComponent(name)}/${encodeURIComponent(version)}`,
    registry.endsWith('/') ? registry : `${registry}/`), { signal: AbortSignal.timeout(5000) })
  if (!response.ok) throw new Error(`Registry HTTP ${response.status}`)
  const manifest = await response.json()
  if (manifest?.name !== name || manifest.version !== version || !manifest.dsh?.bundle) {
    throw new Error('官方插件包名、版本或 Bundle 声明不匹配')
  }
}

/** Read installed versions and query the configured release channel. */
export async function checkPluginVersions({ resourcesRoot, dataRoot, home = process.env.DSH_HOME || join(homedir(), '.dsh'),
  profileName, fetchLatest = fetchNpmLatest, fetchGitHubLatest = fetchGitHubPluginLatest,
  fetchOfficial = fetchOfficialProfileCompanion, now = () => new Date() } = {}) {
  const resources = resolve(resourcesRoot)
  const workflow = join(resources, 'workflow')
  const rows = []
  const npmRows = []
  const installedBundles = new Set()
  let configuration, configurationError
  try { configuration = await readPluginConfiguration(resources) }
  catch (error) { configurationError = error.message }
  const required = new Set(await readStartupChecklist(dataRoot, configuration, resources))
  const profile = join(home, 'profiles', profileName ?? (configuration?.npmStartup === 'profile'
    || existsSync(join(home, 'profiles/desktop/package.json')) ? 'desktop' : 'web'))
  const at = now()
  const releasePolicy = { minimumReleaseAge: await readMinimumReleaseAge(profile), now: at }
  const profileSource = 'DSH 当前配置'
  const profileManifest = await jsonFile(join(profile, 'package.json'))
  const stagedRecords = dataRoot ? (await readStagedIndex(dataRoot).catch(() => ({ records: {} }))).records ?? {} : {}
  const provenanceOf = new Map()
  const githubCatalog = configuration?.npmStartup === 'profile' ? await githubSources(resources, dataRoot) : []
  for (const [name, spec] of Object.entries(profileManifest?.dependencies ?? {})) {
    if (!packageName(name) || typeof spec !== 'string') continue
    let installed
    try { installed = await installedPackage(profile, name) }
    catch (error) {
      rows.push({ source: profileSource, name, current: null, latest: null, status: 'error',
        supportedDsh: '无法读取', latestSupportedDsh: '无法读取',
        note: `无法读取已安装插件：${String(error.message).slice(0, 180)}` })
      continue
    }
    const current = installed?.version
    if (installed?.dsh?.bundle) installedBundles.add(name)
    const source = githubCatalog.find(item => item.package === name)
    const githubBindable = profile === join(home, 'profiles/desktop') && canBindGithubPlugin(configuration, name, installed, source && !source.localBinding)
    const provenance = await stationProvenance({ dataRoot, profileDir: profile, declared: spec, record: stagedRecords[name] }).catch(() => undefined)
    if (provenance) provenanceOf.set(name, provenance)
    const local = !provenance && /[:/#]|^git\+/.test(spec)
    rows.push({ source: profileSource, name, githubBindable, current: current ?? null,
      latest: null, status: local ? 'local' : current ? 'installed' : 'unknown',
      supportedDsh: declaredDshVersions(installed),
      latestSupportedDsh: latestDeclaredDsh(installed),
      ...(provenance ? { provenance: provenance.kind } : {}),
      note: local ? '本地或 Git 依赖；在 DSH 插件页面管理'
        : provenance ? `实际安装版本；由 Station 以 file 归档保存（原 ${provenance.kind === 'npm' ? 'npm Registry' : 'GitHub Release'} 来源）`
        : current ? '实际安装版本；不查询 npm latest' : '未找到实际安装包；不把依赖声明当成实际版本' })
  }
  for (const name of profileManifest?.dsh?.profile?.bundles ?? []) {
    if (typeof name !== 'string' || rows.some(row => row.name === name)) continue
    if (!packageName(name)) {
      rows.push({ source: `${profileSource} Bundle`, name, current: null, latest: null,
        status: 'local', note: '路径型 Bundle；不按 npm latest 判断' })
      continue
    }
    const bundled = name.startsWith('@deepseek-ai/dsh-')
    const manifest = bundled ? await jsonFile(join(resources, 'node_modules', ...name.split('/'), 'package.json'))
      : await installedPackage(profile, name)
    const current = manifest?.name === name ? manifest.version : undefined
    rows.push({ source: bundled ? 'DSH 内置 Bundle' : `${profileSource} Bundle`, name,
      current: current ?? null, latest: null, status: bundled ? 'coupled' : current ? 'untracked' : 'unknown',
      ...(bundled ? {} : { supportedDsh: declaredDshVersions(manifest), latestSupportedDsh: latestDeclaredDsh(manifest) }),
      note: bundled ? '随打包的 DSH 更新，不能单独升级' : 'profile Bundle；未在 dependencies 声明' })
  }

  const githubNames = new Set(githubCatalog.map(item => item.package))
  for (const name of required) {
    const actual = rows.find(row => row.source.startsWith(profileSource) && row.name === name)
    if (actual) continue
    try {
      const installed = await installedPackage(profile, name)
      const row = { source: '启动检查', name, current: installed?.version ?? null, expected: null, latest: null,
        status: installed ? 'installed' : 'unknown',
        note: installed ? '已在 DSH profile 安装；在 DSH 插件页面管理' : '请在 DSH profile 安装，或从本地启动检查名单移除' }
      rows.push(row)
      npmRows.push(row)
    } catch (error) {
      rows.push({ source: '启动检查', name, current: null, status: 'error', note: `无法读取已安装插件：${error.message}` })
    }
  }

  const projectManifestPath = join(workflow, 'project-plugins.json')
  const projectManifestBytes = existsSync(projectManifestPath) ? await readFile(projectManifestPath) : undefined
  const projectManifest = projectManifestBytes ? JSON.parse(projectManifestBytes) : undefined
  const projectLock = await jsonFile(join(workflow, 'project-plugins.lock.json'))
  const lockMatches = projectManifestBytes && projectLock?.manifestSha256 === createHash('sha256').update(projectManifestBytes).digest('hex')
  const verifiedLock = lockMatches && configuration !== undefined
  const runtime = await jsonFile(join(workflow, 'dsh-runtime.json'))
  for (const item of projectManifest?.plugins ?? []) {
    if (!packageName(item.package)) continue
    const pinned = projectLock?.plugins?.find(row => row.package === item.package)
    if (verifiedLock && isProfilePlugin(configuration, item)) continue
    rows.push({ source: '项目插件锁定清单（打包快照）', name: item.package,
      current: null, expected: verifiedLock && typeof pinned?.version === 'string' ? pinned.version : null, latest: null,
      supportedDsh: declaredDshVersions(verifiedLock ? pinned?.metadata : undefined),
      latestSupportedDsh: latestDeclaredDsh(verifiedLock ? pinned?.metadata : undefined),
      status: verifiedLock ? 'expected' : 'error',
      note: verifiedLock ? `仓库固定清单；来源 ${item.source === 'git' ? pluginDependencySpec(item) : projectManifest.registry}；不代表已安装或已加载，随本仓库 DMG 更新`
        : `锁定清单无法验证：${configurationError ?? '与打包配置不一致'}` })
  }

  const bridge = await jsonFile(join(workflow, 'package.json'))
  if (bridge?.name === 'dsh-station-bridge') {
    rows.push({ source: 'App 内置桥接', name: bridge.name, current: bridge.version,
      expected: bridge.version, latest: null, status: 'bundled', note: '随 App 构建更新' })
  }
  for (const row of rows) {
    row.updatable = false
    row.latest = null
    if (row.expected === undefined) row.expected = row.source === 'DSH 内置 Bundle' ? runtime?.version ?? null : null
    if (row.source !== profileSource) {
      if (row.current !== null && row.expected !== null && row.current !== row.expected) {
        row.status = 'drift'; row.note = `仓库固定 ${row.expected}，实际打包 ${row.current}；随本仓库 DMG 更新`
      }
      continue
    }
    const configuredPlugin = configuration?.plugins?.find(item => item.package === row.name)
    if (configuredPlugin && isProfilePlugin(configuration, configuredPlugin)) {
      if (row.status !== 'error') {
        row.status = row.current === null ? 'unknown' : 'installed'
        row.note = row.current === null ? '未找到 DSH profile 安装包' : '使用 DSH profile 当前版本；在 DSH 插件页面更新'
      }
      const original = provenanceOf.get(row.name)
      if (original) row.declared = `file 归档（原 ${original.kind === 'npm' ? 'npm Registry' : 'GitHub Release'} 来源）`
      const declared = profileManifest?.dependencies?.[row.name]
      if (isRegistryDependency(row.name, declared) || provenanceOf.get(row.name)?.kind === 'npm') npmRows.push(row)
      continue
    }
    const configuredTarget = configuredPlugin?.version
    const bundledTarget = rows.find(item => item.name === row.name && item.status === 'bundled')?.expected
    const runtimeTarget = row.name.startsWith('@deepseek-ai/dsh-') ? runtime?.version : undefined
    const target = configuredTarget ?? bundledTarget ?? runtimeTarget
    row.expected = exactVersion(target) ? target : null
    const declared = profileManifest?.dependencies?.[row.name] ?? null
    const expectedDeclaration = configuredPlugin ? pluginDependencySpec(configuredPlugin) : row.expected
    const original = provenanceOf.get(row.name)
    row.declared = original ? `file 归档（原 ${original.kind === 'npm' ? 'npm Registry' : 'GitHub Release'} 来源）`
      : configuredPlugin?.source === 'git' && declared === expectedDeclaration ? 'GitHub 固定提交'
      : exactVersion(declared) ? declared : declared === null ? null
      : /^(?:file:|link:|workspace:)/.test(declared) ? '本地引用' : '非精确版本引用'
    if (row.status === 'error') continue
    if (isOfficialProfileCompanion(row.name) && configuration?.npmStartup === 'profile' &&
      profile === join(home, 'profiles/desktop') && !configuredPlugin && !githubNames.has(row.name) &&
      installedBundles.has(row.name) && isRegistryDependency(row.name, declared) && exactVersion(runtime?.version)) {
      row.expected = runtime.version
      row.status = row.current === runtime.version ? 'coupled' : 'drift'
      row.note = `官方插件需与当前 Station 的 DSH ${runtime.version} 同版本，不随应用交付`
      if (compareVersions(runtime.version, row.current) === 1) {
        try {
          await fetchOfficial(row.name, runtime.version, configuration.registry)
          row.latest = runtime.version
          row.updatable = true
          row.note = '可在 Station 更新至与当前 DSH 匹配的版本'
        } catch {
          row.latestStatus = 'unavailable'
          row.note = `尚无法核验与 DSH ${runtime.version} 匹配的官方插件包`
        }
      }
      continue
    }
    if (row.expected) {
      const declarationMismatch = configuredTarget ? declared !== expectedDeclaration : exactVersion(declared) && declared !== row.expected
      const followsRuntime = configuredTarget === undefined && bundledTarget === undefined && runtimeTarget !== undefined
      row.status = row.current === null ? 'unknown' : row.current !== row.expected || declarationMismatch ? 'drift' : followsRuntime ? 'coupled' : 'fixed'
      row.note = followsRuntime
        ? `安装在 DSH profile，版本需与 Station 内置的 DSH ${row.expected} 一致；在 DSH 插件页管理`
        : `仓库固定 ${row.expected}，依赖声明 ${row.declared ?? '缺失'}，实际安装 ${row.current ?? '未知'}；随本仓库 DMG 更新`
    } else if (configurationError) {
      row.status = 'unknown'; row.note = `实际安装 ${row.current ?? '未知'}；仓库固定值无法验证：${configurationError}`
    } else if (row.status === 'installed' && configuration?.npmStartup === 'profile') {
      row.note = '使用 DSH profile 当前版本；在 DSH 插件页面更新'
      npmRows.push(row)
    } else if (row.status === 'installed') {
      row.status = 'untracked'; row.note = '实际安装包未列入仓库固定清单；不查询 npm latest，不在运行端替换'
    }
  }
  await Promise.all(npmRows.filter(row => !githubNames.has(row.name)).map(async row => {
    try {
      const release = await fetchLatest(row.name, configuration.registry, releasePolicy)
      const info = release && typeof release === 'object' ? release : { version: release }
      row.latest = typeof info.version === 'string' ? info.version : null
      const staged = stagedRecords[row.name]
      if (staged && typeof info.allows === 'function') row.stagedReleaseAllowed = Boolean(exactVersion(staged.version) && info.allows(staged.version))
      const spec = profileManifest?.dependencies?.[row.name]
      if (configuration.npmStartup === 'profile' && row.source === profileSource && row.status === 'installed'
        && installedBundles.has(row.name) && !row.name.startsWith('@deepseek-ai/dsh-') && (isRegistryDependency(row.name, spec) || provenanceOf.get(row.name)?.kind === 'npm')
        && compareVersions(row.latest, row.current) === 1) {
        row.updatable = true
        row.note = '可在 Station 更新，更新后由 DSH 加载'
      }
    }
    catch { row.latestStatus = 'unavailable'; if (stagedRecords[row.name]) row.stagedReleaseAllowed = false }
  }))
  if (githubCatalog.length) {
    await Promise.all(githubCatalog.map(async item => {
      const existing = rows.find(row => row.source.startsWith(profileSource) && row.name === item.package)
      const row = existing ?? { name: item.package, current: null, expected: null, latest: null, status: 'unknown', updatable: false }
      if (!existing) rows.push(row)
      row.source = 'GitHub Release · ' + item.repository
      const original = provenanceOf.get(item.package)
      const provenanceGithub = original?.kind === 'github' && (!original.repository || original.repository === item.repository)
      const tracked = installedBundles.has(item.package)
        && (provenanceGithub || (item.localBinding ? row.githubBindable : isGitHubReleaseDependency(item, profileManifest?.dependencies?.[item.package], row.current)))
      if (item.localBinding && row.githubBindable) {
        row.githubRepository = item.repository
        row.githubTagPrefix = item.tagPrefix ?? null
      }
      if (row.status !== 'error') {
        row.status = tracked ? 'installed' : row.current ? 'local' : 'unknown'
        row.note = tracked ? '使用 DSH profile 已安装的 GitHub Release Bundle'
          : row.current ? '在 DSH 插件页管理当前安装来源' : '可在 DSH 插件页添加该 GitHub Release Bundle'
      }
      try {
        const release = await fetchGitHubLatest(item)
        row.latest = release.version
        if (!/^sha256:[a-f\d]{64}$/.test(release.digest ?? '') || !Number.isSafeInteger(release.size) || release.size <= 0) {
          row.note = 'GitHub 安装包没有 SHA-256，不能更新'
          return
        }
        if (tracked && compareVersions(release.version, row.current) === 1) {
          row.updatable = true
          row.note = '可在 Station 更新到该插件最新的稳定发布'
        }
      } catch { row.latestStatus = 'unavailable' }
    }))
  }
  return { checkedAt: at.toISOString(), rows, actualScope: 'installed-files', policy: configuration?.npmStartup === 'profile'
    ? '插件通过 DSH profile 管理；最新版本来自 npm latest（已按 pnpm minimumReleaseAge 跳过过新或时间不明的版本）或指定插件的 GitHub 稳定发布。本地盘点不代表已经在 Host 加载。'
    : '随本仓库 DMG 统一更新；本地盘点不代表已经在 Host 加载' }
}

if (import.meta.main) {
  try {
    if (!process.argv[2]) throw new Error('Usage: plugin-versions.mjs RESOURCES')
    process.stdout.write(JSON.stringify(await checkPluginVersions({ resourcesRoot: process.argv[2], dataRoot: process.argv[3] })) + '\n')
  } catch (error) {
    process.stderr.write(`${error.stack ?? error}\n`)
    process.exitCode = 1
  }
}
