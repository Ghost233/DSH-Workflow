import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, mkdir, writeFile, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { checkPluginVersions } from './plugin-versions.mjs'
import { updateProfilePlugins } from './profile-plugin-update.mjs'
import { githubSources, stageVerifiedGithubPlugin, writeGithubBinding } from './github-plugin-bindings.mjs'

const cmd = promisify(execFile)
const name = 'dsh-user-owned', version = '1.1.0', repository = 'Owner/Project'
const bundle = (packageName = name) => ({ name: packageName, version, dsh: { bundle: { patch: './cordis.patch.yml' } } })
const json = (file, value) => writeFile(file, JSON.stringify(value))
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'station-plugin-bindings-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const resources = join(root, 'resources'), home = join(root, 'home'), dataRoot = join(root, 'data')
  const profile = join(home, 'profiles/desktop'), installed = join(profile, 'node_modules', name, 'package.json')
  const manifest = join(profile, 'package.json')
  const workflow = join(resources, 'workflow')
  await mkdir(workflow, { recursive: true })
  await mkdir(join(profile, 'node_modules', name), { recursive: true })
  await json(join(workflow, 'project-plugins.json'), { npmStartup: 'profile', registry: 'https://registry.npmjs.org/', plugins: [] })
  await json(join(workflow, 'dsh-runtime.json'), { version: '0.2.3-alpha.4' })
  const manifestSha256 = createHash('sha256').update(await readFile(join(workflow, 'project-plugins.json'))).digest('hex')
  await json(join(workflow, 'project-plugins.lock.json'), { schema: 1, harnessVersion: '0.2.3-alpha.4',
    manifestSha256, registry: 'https://registry.npmjs.org/', plugins: [] })
  await json(manifest, { dependencies: { [name]: 'file:./local-test.tgz' }, dsh: { profile: { bundles: [name] } } })
  await json(installed, { ...bundle(), version: '1.0.0' })
  const options = { resources, home, dataRoot, name, repository }
  const archive = async (packageName, archiveVersion = version) => {
    const dir = await mkdtemp(join(root, 'fixture-'))
    await mkdir(join(dir, 'package'))
    await json(join(dir, 'package/package.json'), { ...bundle(packageName), version: archiveVersion })
    await writeFile(join(dir, 'package/cordis.patch.yml'), '[]\n')
    const target = join(dir, 'fixture.tgz')
    await cmd('/usr/bin/tar', ['-czf', target, '-C', dir, 'package/package.json', 'package/cordis.patch.yml'])
    const bytes = await readFile(target)
    const release = { version, url: 'https://github.com/' + repository + '/releases/download/v' + version + '/' + name + '-' + version + '.tgz',
      digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'), size: bytes.length }
    return { release, bytes }
  }
  return { ...options, options, profile, manifest, installed, archive }
}

test('Station binds an existing local bundle and one-click scope ignores npm, preserving profile state', async t => {
  const f = await fixture(t)
  const previous = await readFile(f.manifest)
  await writeGithubBinding({ ...f.options, tagPrefix: 'v' })
  const { rows } = await checkPluginVersions({ resourcesRoot: f.resources, home: f.home, dataRoot: f.dataRoot,
    fetchLatest: () => assert.fail('bound plugin must not use npm'),
    fetchGitHubLatest: async item => {
      assert.deepEqual(item, { package: name, repository, tagPrefix: 'v', localBinding: true })
      return (await f.archive()).release
    },
  })
  assert.equal(rows.filter(x => x.name === name).length, 1)
  assert.deepEqual(rows.filter(x => x.name === name).map(x => [x.githubBindable, x.githubRepository, x.latest, x.updatable]),
    [[true, repository, version, true]])
  assert.deepEqual(await readFile(f.manifest), previous)
  await assert.rejects(writeGithubBinding({ ...f.options, repository: 'https://github.com/Owner/Project' }), /owner\/repo/)
  await writeGithubBinding({ ...f.options, repository: '' })
  assert.deepEqual(await githubSources(f.resources, f.dataRoot), [])
  assert.deepEqual(await readFile(f.manifest), previous)
})

test('download checks digest, identity, exact version and GitHub CDN redirect before giving any file to pnpm', async t => {
  const f = await fixture(t)
  const { release, bytes } = await f.archive()
  const path = await stageVerifiedGithubPlugin(f.dataRoot, { package: name }, release, async () => new Response(bytes))
  assert.deepEqual(await readFile(path), bytes)
  await assert.rejects(stageVerifiedGithubPlugin(f.dataRoot, { package: name }, { ...release, digest: 'sha256:' + '0'.repeat(64) },
    async () => new Response(bytes)), /校验不一致/)
  await assert.rejects(stageVerifiedGithubPlugin(f.dataRoot, { package: name }, { ...release, version: '2.0.0' },
    async () => new Response(bytes)), /与绑定不符/)
  const wrong = await f.archive('another-bundle')
  await assert.rejects(stageVerifiedGithubPlugin(f.dataRoot, { package: name }, wrong.release, async () => new Response(wrong.bytes)), /与绑定不符/)
  await assert.rejects(stageVerifiedGithubPlugin(f.dataRoot, { package: name }, release,
    async () => Response.redirect('https://example.com/package.tgz')), /跳转无效/)
})

test('normal one-click backend passes verified local bytes to the existing profile updater, never changing selected bundles', async t => {
  const f = await fixture(t)
  const nodeModules = join(f.resources, 'node_modules/@deepseek-ai')
  for (const module of ['dsh', 'dsh-plugin-manager', 'dsh-atomic-write']) await mkdir(join(nodeModules, module), { recursive: true })
  await writeFile(join(nodeModules, 'dsh-plugin-manager/operations.js'), `
    exports.runProfilePnpm = async ({dir}, args, options) => {
      const fs = require('node:fs/promises'), path = require('node:path');
      if (args[0] !== 'add' || !args[1].startsWith('${name}@file:') ||
          !args.includes('--ignore-scripts') || options.activateNewBundles !== false ||
          options.expected.name !== '${name}') throw new Error('Wrong update arguments');
      await fs.access(args[1].split('@file:')[1]);
      await fs.writeFile(path.join(dir, 'node_modules', '${name}', 'package.json'),
        JSON.stringify(${JSON.stringify(bundle())}));
      return { exitCode: 0 };
    };`)
  await writeFile(join(nodeModules, 'dsh-atomic-write/index.js'), 'exports.withFileLock = async (p, fn) => fn();')
  const target = { name, version, githubRepository: repository, githubTagPrefix: 'v' }
  await writeGithubBinding({ ...f.options, tagPrefix: 'v' })
  const { release, bytes } = await f.archive()
  const opts = { resources: f.resources, home: f.home, dataRoot: f.dataRoot, targets: [target],
    fetchGitHubLatest: async () => release,
    stageGithub: (root, item, selected) => stageVerifiedGithubPlugin(root, item, selected, async () => new Response(bytes)),
  }
  const stale = await updateProfilePlugins({ ...opts, targets: [{ ...target, githubRepository: 'Owner/Old' }] })
  assert.match(stale[0].message, /绑定已变化/)
  assert.deepEqual(await updateProfilePlugins(opts), [{ name, version, status: 'updated' }])
  assert.deepEqual(JSON.parse(await readFile(f.manifest, 'utf8')).dsh.profile.bundles, [name])
})


// Opt in to an isolated real install using an already assembled Station runtime.
test('verified bytes install via packaged DSH pnpm into an isolated desktop profile',
  { skip: !process.env.STATION_TEST_PACKAGED_RESOURCES }, async t => {
    const f = await fixture(t)
    const packaged = process.env.STATION_TEST_PACKAGED_RESOURCES
    for (const leaf of ['node_modules', 'bin', 'node', 'DSH Desktop.app']) {
      await symlink(join(packaged, leaf), join(f.resources, leaf))
    }
    // A realistic direct dependency can be updated without replacing the list of activated bundles.
    await writeFile(join(f.profile, '.npmrc'), 'store-dir=' + join(f.dataRoot, 'isolated-pnpm-store') + '\n')
    const oldBytes = (await f.archive(name, '1.0.0')).bytes
    const oldPath = join(f.profile, 'local-test.tgz')
    await writeFile(oldPath, oldBytes)
    await writeGithubBinding({ ...f.options, tagPrefix: 'v' })
    const { release, bytes } = await f.archive()
    const result = await updateProfilePlugins({
      resources: f.resources, home: f.home, dataRoot: f.dataRoot,
      targets: [{ name, version, githubRepository: repository, githubTagPrefix: 'v' }],
      fetchGitHubLatest: async () => release,
      stageGithub: (root, item, selected) => stageVerifiedGithubPlugin(root, item, selected, async () => new Response(bytes)),
    })
    assert.deepEqual(result, [{ name, version, status: 'updated' }])
    const profile = JSON.parse(await readFile(f.manifest, 'utf8'))
    assert.deepEqual(profile.dsh.profile.bundles, [name])
    assert.match(profile.dependencies[name], /^file:.*github-plugin-assets\/[^/]+\.tgz$/)
    assert.equal(JSON.parse(await readFile(f.installed, 'utf8')).version, version)
  })
