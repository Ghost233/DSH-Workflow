import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { privateDirectory } from './service-control.mjs'

export const BOTS_PACKAGE = '@kadaliao/dsh-bots'
export const BOTS_VERSION = '0.24.2'
const integrity = 'emkILX8OU/hffZkCTJva6K3qVuj2fRp6/IntbkY4J78ID0r+keQc51Bh3yQyD3gomHfej9rIuh5VvGwL4oAhLA=='
export const isBotsPackage = name => name === BOTS_PACKAGE || name === 'dsh-bots'
export const DEFAULT_ONLY_PLUGIN = 'dsh-hub-bot'
export const botsDataRoot = dataRoot => join(dataRoot, 'bots')
export const botsHome = dataRoot => join(dataRoot, 'home')

async function installedBots(directory) {
  const metadata = await readFile(join(directory, 'package.json'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!metadata) return false
  const manifest = JSON.parse(metadata)
  if (manifest.name !== BOTS_PACKAGE || manifest.version !== BOTS_VERSION || !manifest.dsh?.bundle?.patch) {
    throw new Error('bots profile 的插件目录与固定版本不符。')
  }
  return true
}

async function installBots(home) {
  const destination = join(home, 'packages', `dsh-bots-${BOTS_VERSION}`)
  if (await installedBots(destination)) return destination
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
  const staging = await mkdtemp(join(dirname(destination), '.dsh-bots-'))
  try {
    const url = `https://registry.npmjs.org/${BOTS_PACKAGE}/-/dsh-bots-${BOTS_VERSION}.tgz`
    const response = await fetch(url, { signal: AbortSignal.timeout(20_000) })
    if (!response.ok) throw new Error(`无法下载 ${BOTS_PACKAGE}@${BOTS_VERSION}（HTTP ${response.status}）。`)
    const bytes = Buffer.from(await response.arrayBuffer())
    if (createHash('sha512').update(bytes).digest('base64') !== integrity) {
      throw new Error(`无法校验 ${BOTS_PACKAGE}@${BOTS_VERSION} 的完整性。`)
    }
    const archive = join(staging, 'package.tgz'), unpacked = join(staging, 'unpacked')
    await writeFile(archive, bytes, { mode: 0o600 })
    await mkdir(unpacked)
    await promisify(execFile)('/usr/bin/tar', ['-xzf', archive, '-C', unpacked, '--strip-components=1'])
    if (!await installedBots(unpacked)) throw new Error('Bot 插件发布包缺少清单。')
    await rename(unpacked, destination)
    return destination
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
export async function prepareBotsProfile({ home, sharedHome, sharedProfile, manifest }) {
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
  const bot = await installBots(home)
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
  await linkSharedPath(join(profile, 'node_modules', BOTS_PACKAGE), bot)
  await writeFile(join(profile, 'package.json'), JSON.stringify({ private: true,
    dependencies: { ...dependencies, [BOTS_PACKAGE]: BOTS_VERSION },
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
