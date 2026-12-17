import { canBindGithubPlugin, githubSources, stageVerifiedGithubPlugin } from './github-plugin-bindings.mjs'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isProfilePlugin } from './delivery-manifest.mjs'
import { readPluginConfiguration } from './plugin-configuration.mjs'
import { compareVersions, exactVersion, fetchOfficialProfileCompanion, isOfficialProfileCompanion, isRegistryDependency } from './plugin-versions.mjs'
import { redact } from './service-control.mjs'
import { BOTS_PACKAGE, installBots, installedBots, isBotsPackage } from './bots-profile.mjs'
import { fetchGitHubPluginLatest, isGitHubReleaseDependency } from './github-release-plugins.mjs'

export function validatePluginUpdates(targets) {
  if (!Array.isArray(targets) || !targets.length || targets.length > 100
    || targets.some(target => !isRegistryDependency(target?.name, '') || !exactVersion(target.version))
    || new Set(targets.map(target => target.name)).size !== targets.length) {
    throw new Error('请选择有效的插件更新版本')
  }
}

export async function updateProfilePlugins({ resources, home, dataRoot, targets, bots = false, fetchGitHubLatest = fetchGitHubPluginLatest, stageGithub = stageVerifiedGithubPlugin, fetchOfficial = fetchOfficialProfileCompanion }) {
  validatePluginUpdates(targets)
  const config = await readPluginConfiguration(resources)
  if (config?.npmStartup !== 'profile') throw new Error('当前应用未启用 DSH profile 插件管理')
  if (bots) {
    const [{ name, version }] = targets
    if (targets.length !== 1 || name !== BOTS_PACKAGE) throw new Error('bots profile 只能更新其专属插件')
    const installed = await installedBots(join(home, 'profiles/bots/node_modules', name))
    if (!installed) throw new Error('请先启动 bots 安装插件')
    if (compareVersions(version, installed) !== 1) {
      return [{ name, version: installed, status: 'skipped', message: '已安装相同或更新的版本' }]
    }
    return [{ name, version: await installBots(home, config.registry, version), status: 'updated' }]
  }
  if (targets.some(({ name }) => isBotsPackage(name))) throw new Error('请在 bots profile 更新其专属插件')
  const installAnchor = join(resources, 'node_modules/@deepseek-ai/dsh/package.json')
  const require = createRequire(installAnchor)
  const { runProfilePnpm } = require('@deepseek-ai/dsh-plugin-manager/operations')
  const { withFileLock } = require('@deepseek-ai/dsh-atomic-write')
  const dir = join(home, 'profiles/desktop')
  const profilePath = join(dir, 'package.json')
  return withFileLock(profilePath, async () => {
    const github = await githubSources(resources, dataRoot)
    const results = []
    for (const { name, version, githubRepository, githubTagPrefix } of targets) {
      try {
        const profile = JSON.parse(await readFile(profilePath, 'utf8'))
        const pinned = config.plugins.find(item => item.package === name)
        const packagePath = join(dir, 'node_modules', name, 'package.json')
        const installed = JSON.parse(await readFile(packagePath, 'utf8'))
        const declared = profile.dependencies?.[name]
        const releaseSource = github.find(item => item.package === name)
        if ((releaseSource?.localBinding || githubRepository !== undefined) &&
          (!releaseSource?.localBinding || githubRepository !== releaseSource.repository ||
            (githubTagPrefix ?? null) !== (releaseSource.tagPrefix ?? null))) {
          throw new Error('GitHub 绑定已变化，请刷新插件版本后重试')
        }
        const githubDependency = releaseSource && (releaseSource.localBinding
          ? typeof declared === 'string' && canBindGithubPlugin(config, name, installed, false)
          : isGitHubReleaseDependency(releaseSource, declared, installed.version))
        const official = isOfficialProfileCompanion(name)
        if (pinned && !isProfilePlugin(config, pinned) || (name.startsWith('@deepseek-ai/dsh-') && !official)
          || !(isRegistryDependency(name, declared) || githubDependency) || installed.name !== name || !installed.dsh?.bundle) {
          throw new Error('仅可更新当前 DSH profile 里的 npm 插件或已登记的 GitHub Release Bundle')
        }
        if (releaseSource?.localBinding && !githubDependency) throw new Error('GitHub 绑定的安装状态已改变，请刷新后重试')
        if (official) {
          const runtime = JSON.parse(await readFile(join(resources, 'workflow/dsh-runtime.json'), 'utf8'))
          if (pinned || releaseSource || !isRegistryDependency(name, declared) || version !== runtime.version) {
            throw new Error('此官方插件只能通过官方 npm 更新到当前 Station 内置的 DSH 版本')
          }
          if (compareVersions(version, installed.version) === 1) await fetchOfficial(name, version, config.registry)
        }
        if (compareVersions(version, installed.version) !== 1) {
          results.push({ name, version: installed.version, status: 'skipped', message: '已安装相同或更新的版本' })
          continue
        }
        let spec = name + '@' + version
        if (githubDependency) {
          const latest = await fetchGitHubLatest(releaseSource)
          if (latest.version !== version || !isGitHubReleaseDependency(releaseSource, latest.url, version)) {
            throw new Error('GitHub 最新发布已变化，请刷新插件版本后重试')
          }
          spec = name + '@' + (releaseSource.localBinding ? 'file:' + await stageGithub(dataRoot, releaseSource, latest) : latest.url)
        }
        const result = await runProfilePnpm({ profile: 'desktop', dir, home, cwd: dir, installAnchor },
          ['add', spec, '--save-exact', '--ignore-scripts', '--registry=' + config.registry], {
            command: join(resources, 'bin/pnpm'), execution: 'service', env: { CI: 'true', DSH_HOME: home },
            activateNewBundles: false, expected: { name, version }, outputBytes: 4096,
            idleTimeoutMs: 90_000, lookupTimeoutMs: 60_000,
          })
        if (result.exitCode !== 0 || result.timedOut) {
          throw new Error(redact(result.output?.trim().slice(-750) || 'DSH 包管理更新失败'))
        }
        const after = JSON.parse(await readFile(packagePath, 'utf8'))
        if (after.name !== name || after.version !== version) throw new Error('更新后的安装版本与请求不一致')
        results.push({ name, version, status: 'updated' })
      } catch (error) {
        results.push({ name, version, status: 'failed', message: redact(error.message) })
      }
    }
    return results
  }, { waitMs: 120_000 })
}
