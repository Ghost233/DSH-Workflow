import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { checkPluginVersions } from './plugin-versions.mjs'
import { updateProfilePlugins } from './profile-plugin-update.mjs'

const feishu = '@deepseek-ai/dsh-feishu'
const sidechat = '@deepseek-ai/dsh-client-ui-sidechat'
const unrelated = '@deepseek-ai/dsh-subagent-codex'
const old = '0.3.0-rc.3', target = '0.3.0-rc.4'
const state = async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-official-companions-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const resources = join(root, 'resources'), home = join(root, 'home'), dataRoot = join(root, 'station')
  const profile = join(home, 'profiles/desktop')
  const put = async (p, contents) => {
    await mkdir(dirname(p), { recursive: true })
    await writeFile(p, contents)
  }
  const registry = 'https://registry.npmjs.org/'
  const config = JSON.stringify({ npmStartup: 'profile', registry, plugins: [] })
  await put(join(resources, 'workflow/project-plugins.json'), config)
  await put(join(resources, 'workflow/project-plugins.lock.json'), JSON.stringify({
    schema: 1, harnessVersion: target, registry,
    manifestSha256: createHash('sha256').update(config).digest('hex'), plugins: [],
  }))
  await put(join(resources, 'workflow/dsh-runtime.json'), JSON.stringify({ version: target }))
  await put(join(profile, 'package.json'), JSON.stringify({
    dependencies: { [feishu]: old, [sidechat]: old, [unrelated]: old },
    dsh: { profile: { bundles: [sidechat, unrelated] } }, // Feishu deliberately disabled.
  }))
  for (const name of [feishu, sidechat, unrelated]) {
    await put(join(profile, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: old, dsh: { bundle: {} } }))
  }
  return { resources, resourcesRoot: resources, home, dataRoot, profile, put }
}

test('offers only verified Host-matching updates for the two profile companions', async t => {
  const s = await state(t)
  const seen = []
  const report = await checkPluginVersions({ ...s, fetchLatest: () => assert.fail('must not request latest'),
    fetchOfficial: async (name, version, registry) => {
      seen.push(name)
      assert.equal(version, target)
      assert.equal(registry, 'https://registry.npmjs.org/')
      if (name === sidechat) throw new Error('not published')
    } })
  const byName = Object.fromEntries(report.rows.map(row => [row.name, row]))
  assert.deepEqual(seen.sort(), [feishu, sidechat].sort())
  assert.equal(byName[feishu].updatable, true)
  assert.equal(byName[feishu].latest, target)
  assert.deepEqual(byName[feishu].profiles, ['default'])
  assert.equal(byName[sidechat].updatable, false)
  assert.equal(byName[sidechat].latestStatus, 'unavailable')
  assert.equal(byName[unrelated].updatable, false)
})

test('update refuses other versions and packages; installing a companion does not enable it', async t => {
  const s = await state(t)
  await s.put(join(s.resources, 'node_modules/@deepseek-ai/dsh/package.json'), '{}')
  await s.put(join(s.resources, 'node_modules/@deepseek-ai/dsh-atomic-write/index.js'),
    'exports.withFileLock = async (path, callback) => callback()')
  await s.put(join(s.resources, 'node_modules/@deepseek-ai/dsh-plugin-manager/operations.js'), `
    const { writeFile } = require('node:fs/promises')
    const { join } = require('node:path')
    exports.runProfilePnpm = async ({dir}, args, options) => {
      if (options.activateNewBundles !== false || args[1] !== options.expected.name + '@' + options.expected.version ||
          !args.includes('--ignore-scripts')) throw Error('unsafe update')
      const { name, version } = options.expected
      await writeFile(join(dir, 'node_modules', name, 'package.json'), JSON.stringify({name, version}))
      return {exitCode: 0}
    }
  `)
  const checked = []
  const before = await readFile(join(s.profile, 'package.json'), 'utf8')
  const results = await updateProfilePlugins({ ...s, targets: [
    { name: feishu, version: target },
    { name: sidechat, version: '0.3.0-rc.5' },
    { name: unrelated, version: target },
  ], fetchOfficial: async (name, version) => checked.push([name, version]) })
  assert.deepEqual(results.map(x => x.status), ['updated', 'failed', 'failed'])
  assert.deepEqual(checked, [[feishu, target]])
  assert.equal(await readFile(join(s.profile, 'package.json'), 'utf8'), before)
})
