import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, readFile, readdir, rename, unlink, writeFile, link } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { isProfilePlugin } from './delivery-manifest.mjs'
import { readPluginConfiguration } from './plugin-configuration.mjs'
import { readGitHubPluginCatalog } from './github-release-plugins.mjs'

const run = promisify(execFile)
export const bindableName = name => typeof name === 'string' && name.length <= 214
  && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name)
  && !name.startsWith('@deepseek-ai/dsh-') && !['dsh-station-bridge', 'dsh-live-compact'].includes(name)
const validRepository = repository => typeof repository === 'string'
  && /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}$/i.test(repository)
  && !['.', '..'].includes(repository.split('/')[1])
const bindingsDir = dataRoot => join(dataRoot, 'github-plugin-bindings')
const filename = name => encodeURIComponent(name) + '.json'
const valid = item => bindableName(item?.package) && validRepository(item.repository)
  && (item.tagPrefix === undefined || item.tagPrefix === 'v')
const maxAssetBytes = 32 * 1024 * 1024

export async function githubSources(resources, dataRoot) {
  const packaged = await readGitHubPluginCatalog(resources)
  if (!dataRoot) return packaged
  const dir = bindingsDir(dataRoot)
  let files
  try { files = await readdir(dir, { withFileTypes: true }) }
  catch (error) { if (error.code === 'ENOENT') return packaged; throw error }
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith('.json')) continue
    const item = JSON.parse(await readFile(join(dir, file.name), 'utf8'))
    if (!valid(item) || file.name !== filename(item.package)) throw new Error('本机 GitHub 插件绑定无效')
    if (!packaged.some(source => source.package === item.package)) packaged.push({ ...item, localBinding: true })
  }
  return packaged
}

export function canBindGithubPlugin(config, name, installed, packaged) {
  if (config?.npmStartup !== 'profile' || !bindableName(name) ||
      installed?.name !== name || typeof installed.version !== 'string' || !installed.dsh?.bundle ||
      packaged || !installed.version) return false
  const pin = config.plugins.find(item => item.package === name)
  return !pin || isProfilePlugin(config, pin)
}

export async function writeGithubBinding({ resources, dataRoot, home, name, repository, tagPrefix }) {
  if (!bindableName(name) || (repository !== '' && !valid({ package: name, repository, tagPrefix }))) {
    throw new Error('请输入 GitHub 的 owner/repo（不含链接，也不含令牌）')
  }
  const dir = bindingsDir(dataRoot)
  const path = join(dir, filename(name))
  if (!repository) {
    await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error })
    return
  }
  const config = await readPluginConfiguration(resources)
  const packaged = (await readGitHubPluginCatalog(resources)).some(item => item.package === name)
  const profile = join(home, 'profiles/desktop')
  const manifest = JSON.parse(await readFile(join(profile, 'package.json'), 'utf8'))
  if (typeof manifest.dependencies?.[name] !== 'string') throw new Error('插件不在当前 DSH profile 的依赖中')
  const installed = JSON.parse(await readFile(join(profile, 'node_modules', name, 'package.json'), 'utf8'))
  if (!canBindGithubPlugin(config, name, installed, packaged)) throw new Error('仅可绑定当前 profile 的可更新插件 Bundle')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const temp = join(dir, randomUUID() + '.tmp')
  try {
    await writeFile(temp, JSON.stringify({ package: name, repository, tagPrefix }) + '\n', { flag: 'wx', mode: 0o600 })
    await rename(temp, path)
  } finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error }) }
}

/** Install the same bytes whose digest and package manifest were checked. Never extract into the profile here. */
export async function stageVerifiedGithubPlugin(dataRoot, item, release, request = fetch) {
  const { version, url, digest, size } = release
  if (!/^sha256:[a-f\d]{64}$/.test(digest ?? '') || !Number.isSafeInteger(size) || size <= 0 || size > maxAssetBytes) {
    throw new Error('GitHub 安装包缺少有效 SHA-256，或超出 32 MiB 上限')
  }
  const signal = AbortSignal.timeout(30_000)
  let address = url, response
  for (let i = 0; i < 4; i++) {
    response = await request(address, { signal, redirect: 'manual' })
    if (![301, 302, 303, 307, 308].includes(response.status)) break
    const location = response.headers.get('location')
    if (!location) throw new Error('GitHub 安装包下载跳转无效')
    const next = new URL(location, address)
    if (next.protocol !== 'https:' || !['release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(next.hostname)
      || next.username || next.password || next.port) throw new Error('GitHub 安装包下载跳转无效')
    await response.body?.cancel()
    address = next.href
  }
  if (!response?.ok || !response.body) throw new Error('GitHub 安装包下载失败')
  const chunks = []
  let bytes = 0
  for await (const chunk of response.body) {
    bytes += chunk.length
    if (bytes > size) throw new Error('GitHub 安装包大小不一致')
    chunks.push(chunk)
  }
  const content = Buffer.concat(chunks, bytes)
  const sha = createHash('sha256').update(content).digest('hex')
  if (bytes !== size || 'sha256:' + sha !== digest) throw new Error('GitHub 安装包校验不一致')
  const dir = join(dataRoot, 'github-plugin-assets')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, sha + '.tgz')
  const temp = join(dir, randomUUID() + '.tgz')
  try {
    await writeFile(temp, content, { flag: 'wx', mode: 0o600 })
    let manifests
    try {
      const { stdout } = await run('/usr/bin/tar', ['-xOzf', temp, 'package/package.json'],
        { timeout: 4000, maxBuffer: 256 * 1024, encoding: 'utf8' })
      manifests = JSON.parse(stdout)
    } catch { throw new Error('无法读取 GitHub 安装包的 package.json') }
    if (manifests.name !== item.package || manifests.version !== version || !manifests.dsh?.bundle) {
      throw new Error('GitHub 安装包的包名、版本或 Bundle 声明与绑定不符')
    }
    try { await link(temp, path) }
    catch (error) {
      if (error.code !== 'EEXIST') throw error
      if (!(await readFile(path)).equals(content)) throw new Error('本机 GitHub 插件缓存校验不一致')
    }
  } finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error }) }
  return path
}

if (import.meta.main) {
  try {
    const [resources, dataRoot, name, repository, tagPrefix] = process.argv.slice(2)
    if (!resources || !dataRoot || repository === undefined) throw new Error('Missing GitHub plugin binding arguments')
    await writeGithubBinding({ resources, dataRoot, home: process.env.DSH_HOME || join(homedir(), '.dsh'),
      name, repository, tagPrefix: tagPrefix || undefined })
    process.stdout.write('{}\n')
  } catch (error) {
    process.stderr.write(error.message + '\n')
    process.exitCode = 1
  }
}
