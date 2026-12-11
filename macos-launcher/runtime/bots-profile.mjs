import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { privateDirectory } from './service-control.mjs'

export const BOTS_PACKAGE = '@kadaliao/dsh-bots'
export const isBotsPackage = name => name === BOTS_PACKAGE || name === 'dsh-bots'
export const DEFAULT_ONLY_PLUGIN = 'dsh-hub-bot'
export const botsDataRoot = dataRoot => join(dataRoot, 'bots')
export const botsHome = dataRoot => join(dataRoot, 'home')

export async function installedBots(directory) {
  const metadata = await readFile(join(directory, 'package.json'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!metadata) return undefined
  const manifest = JSON.parse(metadata)
  if (manifest.name !== BOTS_PACKAGE || typeof manifest.version !== 'string' || !packageVersion.test(manifest.version)
    || !manifest.dsh?.bundle?.patch) {
    throw new Error('bots profile 的插件包无效。')
  }
  return manifest.version
}

const packageVersion = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const botsPackageLink = home => join(home, 'profiles/bots/node_modules', BOTS_PACKAGE)

export async function installBots(home, registry, requested = 'latest') {
  await privateDirectory(home)
  const base = new URL(registry.endsWith('/') ? registry : registry + '/')
  const metadata = await fetch(new URL(`${encodeURIComponent(BOTS_PACKAGE)}/${requested}`, base),
    { signal: AbortSignal.timeout(20_000) })
  if (!metadata.ok) throw new Error(`无法查询 ${BOTS_PACKAGE}@${requested}（HTTP ${metadata.status}）。`)
  const { name, version, dist } = await metadata.json()
  if (name !== BOTS_PACKAGE || typeof version !== 'string' || !packageVersion.test(version)
    || requested !== 'latest' && requested !== version || !/^sha512-[A-Za-z0-9+/=]+$/.test(dist?.integrity)) {
    throw new Error('Bot 插件的 npm 版本或完整性信息无效。')
  }
  const destination = join(home, 'packages', `dsh-bots-${version}`)
  const link = botsPackageLink(home)
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
  const staging = await mkdtemp(join(dirname(destination), '.dsh-bots-'))
  try {
    if (await installedBots(destination) !== version) {
      const url = new URL(`${BOTS_PACKAGE}/-/dsh-bots-${version}.tgz`, base)
      const response = await fetch(url, { signal: AbortSignal.timeout(20_000) })
      if (!response.ok) throw new Error(`无法下载 ${BOTS_PACKAGE}@${version}（HTTP ${response.status}）。`)
      const bytes = Buffer.from(await response.arrayBuffer())
      if ('sha512-' + createHash('sha512').update(bytes).digest('base64') !== dist.integrity) {
        throw new Error(`无法校验 ${BOTS_PACKAGE}@${version} 的完整性。`)
      }
      const archive = join(staging, 'package.tgz'), unpacked = join(staging, 'unpacked')
      await writeFile(archive, bytes, { mode: 0o600 })
      await mkdir(unpacked)
      await promisify(execFile)('/usr/bin/tar', ['-xzf', archive, '-C', unpacked, '--strip-components=1'])
      if (await installedBots(unpacked) !== version) throw new Error('Bot 插件发布包版本与 npm 元数据不一致。')
      await rename(unpacked, destination)
    }
    await mkdir(dirname(link), { recursive: true, mode: 0o700 })
    const next = join(staging, 'current')
    await symlink(destination, next)
    await rename(next, link)
    return version
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

async function linkSharedPath(path, target) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await symlink(target, path).catch(async error => {
    if (error.code !== 'EEXIST') throw error
    if (await readlink(path) !== target) throw new Error(`bots profile 的共享路径冲突：${path}`)
  })
}

/** Keep a separate manifest and user layer for the Bot. Reuse the existing package files and config layers. */
export async function prepareBotsProfile({ home, sharedHome, sharedProfile, manifest, registry = 'https://registry.npmjs.org/' }) {
  const bundles = manifest.dsh?.profile?.bundles ?? []
  const names = [...new Set([...bundles, ...Object.keys(manifest.dependencies ?? {})])]
  if (names.some(isBotsPackage)) {
    throw new Error('请先从日常 desktop profile 移除 dsh-bots，再启动 bots profile。')
  }
  await privateDirectory(home)
  const profile = join(home, 'profiles/bots')
  await privateDirectory(profile)
  for (const [destination, source] of [[home, sharedHome], [profile, sharedProfile]]) {
    const path = join(source, '.env')
    if (existsSync(path)) await linkSharedPath(join(destination, '.env'), path)
  }
  const botVersion = await installedBots(botsPackageLink(home)) ?? await installBots(home, registry)
  for (const name of names) {
    if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name) || name.split('/').some(part => ['.', '..'].includes(part))) {
      throw new Error(`无效的共享包名称：${name}`)
    }
  }
  const dependencies = {}
  for (const name of names) {
    const target = join(sharedProfile, 'node_modules', name)
    if (!existsSync(target)) continue
    await linkSharedPath(join(profile, 'node_modules', name), target)
    // The package path is shared. Do not declare link: roots that DSH may rewrite.
    dependencies[name] = '*'
  }
  await writeFile(join(profile, 'package.json'), JSON.stringify({ private: true,
    dependencies: { ...dependencies, [BOTS_PACKAGE]: botVersion },
    dsh: { profile: { bundles: [...bundles, BOTS_PACKAGE] } },
  }, null, 2) + '\n', { mode: 0o600 })
  const sharedPatches = [join(sharedProfile, 'cordis.patch.yml'), join(sharedHome, 'cordis.patch.yml')].filter(existsSync)
  return { profile, sharedPatches }
}

export function botsRuntimePatches(entries, sharedHome) {
  if (entries.some(row => isBotsPackage(row.name))) {
    throw new Error('请从日常 desktop profile 的共享配置中移除 dsh-bots 条目。')
  }
  const credentials = entries.find(row => row.name === '@deepseek-ai/dsh-credentials-local' && row.disabled !== true)
  const patches = entries.filter(row => row.name === DEFAULT_ONLY_PLUGIN).map(row => ({ id: row.id, disabled: true }))
  if (credentials && !credentials.config?.path) {
    patches.push({ id: credentials.id, config: { ...credentials.config, path: join(sharedHome, '.credentials.yaml') } })
  }
  const webCredentials = { credentials: 'bots-web-auth' }
  patches.push({ insert: [{ id: 'bots-web-credentials', name: '@deepseek-ai/dsh-credentials-local', isolate: webCredentials }] })
  for (const row of entries.filter(row => ['@deepseek-ai/dsh-host-authentication-token', '@deepseek-ai/dsh-client-remote-connection'].includes(row.name))) {
    patches.push({ id: row.id, isolate: { ...row.isolate, ...webCredentials } })
  }
  return patches
}
