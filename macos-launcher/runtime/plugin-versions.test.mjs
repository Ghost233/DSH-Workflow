import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { readStagedIndex } from './plugin-staging.mjs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { checkPluginVersions, compareVersions, declaredDshVersions, latestDeclaredDsh } from './plugin-versions.mjs'

test('readonly version inspection uses packaged pins and actual installation without npm latest or historical overrides', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-readonly-versions-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const resources = join(root, 'resources'), workflow = join(resources, 'workflow'), home = join(root, 'home')
  const profile = join(home, 'profiles/desktop'), name = 'dsh-workflow-version-fixture'
  await mkdir(workflow, { recursive: true })
  await mkdir(join(home, 'workflow'), { recursive: true })
  await mkdir(join(profile, 'node_modules', name), { recursive: true })
  const config = { registry: 'https://registry.npmjs.org/', plugins: [{ package: name, version: '1.1.0' }] }
  const bytes = JSON.stringify(config)
  await writeFile(join(workflow, 'project-plugins.json'), bytes)
  await writeFile(join(workflow, 'dsh-runtime.json'), JSON.stringify({ version: '0.2.1-alpha.5' }))
  await writeFile(join(workflow, 'project-plugins.lock.json'), JSON.stringify({ schema: 1, harnessVersion: '0.2.1-alpha.5',
    registry: config.registry, manifestSha256: createHash('sha256').update(bytes).digest('hex'),
    plugins: [{ package: name, version: '1.1.0', metadata: { name, version: '1.1.0' } }],
  }))
  const historical = join(home, 'workflow/project-plugins.json')
  await writeFile(historical, JSON.stringify({ ...config, plugins: [{ package: name, version: '9.9.9' }] }))
  await writeFile(join(profile, 'package.json'), JSON.stringify({ dependencies: { [name]: '1.0.0' }, dsh: { profile: { bundles: [name] } } }))
  await writeFile(join(profile, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: '1.0.0' }))
  const before = await readFile(historical), requests = []
  const report = await checkPluginVersions({ resourcesRoot: resources, home, profileName: 'desktop',
    fetchLatest: async value => { requests.push(value); return '9.9.9' },
  })
  assert.deepEqual(requests, [], 'local inventory must not request npm latest')
  const installed = report.rows.find(row => row.source === 'DSH 当前配置' && row.name === name)
  assert.equal(installed.current, '1.0.0')
  assert.equal(installed.expected, '1.1.0')
  assert.equal(installed.status, 'drift')
  assert.equal(installed.updatable, false)
  assert.match(installed.note, /仓库固定 1\.1\.0/)
  const expected = report.rows.find(row => row.source === '项目插件锁定清单（打包快照）' && row.name === name)
  assert.equal(expected.current, null, 'a repository pin is not an observed installation')
  assert.equal(expected.expected, '1.1.0')
  assert.deepEqual(await readFile(historical), before)
  await rm(join(profile, 'node_modules', name, 'package.json'))
  const missing = (await checkPluginVersions({ resourcesRoot: resources, home, profileName: 'desktop' })).rows.find(row => row.source === 'DSH 当前配置' && row.name === name)
  assert.equal(missing.current, null, 'an absent installation must not inherit the dependency or lock version')
  assert.equal(missing.expected, '1.1.0')
  assert.equal(missing.status, 'unknown')
  assert.deepEqual(await readFile(historical), before)
})

test('verified snapshots distinguish Git pins from npm registry sources without a deployed profile', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-snapshot-sources-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  t.mock.method(globalThis, 'fetch', () => assert.fail('Readonly inspection must not query a registry or Git repository'))
  const resources = join(root, 'resources'), workflow = join(resources, 'workflow'), home = join(root, 'home')
  await mkdir(workflow, { recursive: true })
  const config = { registry: 'https://registry.npmjs.org/', plugins: [
    { package: 'dsh-source-npm-fixture', version: '2.3.4', source: 'npm', repository: 'https://github.com/owned/npm-fixture' },
    { package: 'dsh-source-git-fixture', version: '1.3.0', source: 'git', repository: 'https://github.com/owned/git-fixture',
      commit: '0123456789abcdef0123456789abcdef01234567' },
  ] }
  const bytes = JSON.stringify(config)
  const lock = { schema: 1, harnessVersion: '0.2.1-alpha.5', registry: config.registry,
    manifestSha256: createHash('sha256').update(bytes).digest('hex'),
    plugins: config.plugins.map(item => ({ package: item.package, version: item.version,
      ...(item.source === 'git' ? { commit: item.commit } : {}), metadata: { name: item.package, version: item.version } })),
  }
  const manifestPath = join(workflow, 'project-plugins.json'), lockPath = join(workflow, 'project-plugins.lock.json')
  const runtimePath = join(workflow, 'dsh-runtime.json'), paths = [manifestPath, lockPath, runtimePath]
  await writeFile(manifestPath, bytes)
  await writeFile(lockPath, JSON.stringify(lock))
  await writeFile(runtimePath, JSON.stringify({ version: '0.2.1-alpha.5' }))
  const before = await Promise.all(paths.map(path => readFile(path)))
  const report = await checkPluginVersions({ resourcesRoot: resources, home, profileName: 'desktop' })
  assert.deepEqual(report.rows.map(row => ({ name: row.name, current: row.current, expected: row.expected,
    latest: row.latest, status: row.status, updatable: row.updatable, source: row.source })), [
    { name: 'dsh-source-npm-fixture', current: null, expected: '2.3.4', latest: null, status: 'expected', updatable: false,
      source: '项目插件锁定清单（打包快照）' },
    { name: 'dsh-source-git-fixture', current: null, expected: '1.3.0', latest: null, status: 'expected', updatable: false,
      source: '项目插件锁定清单（打包快照）' },
  ])
  assert.ok(report.rows[1].note.includes('https://github.com/owned/git-fixture'), report.rows[1].note)
  assert.ok(report.rows[1].note.includes('0123456789abcdef0123456789abcdef01234567'), report.rows[1].note)
  assert.equal(report.rows[1].note.includes(config.registry), false)
  assert.ok(report.rows[0].note.includes(config.registry))
  assert.equal(report.rows[0].note.includes('https://github.com/owned/npm-fixture'), false)
  for (const row of report.rows) assert.match(row.note, /不代表已安装或已加载.*DMG/)
  assert.equal(report.actualScope, 'installed-files')
  assert.match(report.policy, /DMG.*不代表已经在 Host 加载/)
  assert.deepEqual(await Promise.all(paths.map(path => readFile(path))), before)
  await assert.rejects(readFile(join(home, 'profiles/desktop/package.json')), { code: 'ENOENT' })
  lock.plugins[1].commit = 'b'.repeat(40)
  await writeFile(lockPath, JSON.stringify(lock))
  const invalidBefore = await readFile(lockPath)
  const invalid = await checkPluginVersions({ resourcesRoot: resources, home, profileName: 'desktop' })
  for (const row of invalid.rows) {
    assert.equal(row.current, null)
    assert.equal(row.expected, null)
    assert.equal(row.status, 'error')
    assert.equal(row.updatable, false)
    assert.match(row.note, /锁定清单无法验证/)
  }
  assert.deepEqual(await readFile(lockPath), invalidBefore)
})

test('an independently installed GitHub skill Bundle appears once with its actual version', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-independent-skills-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const resources = join(root, 'resources'), home = join(root, 'home')
  const profile = join(home, 'profiles/desktop'), name = 'dsh-ghost-matt-skills'
  await mkdir(resources, { recursive: true })
  await mkdir(join(profile, 'node_modules', name), { recursive: true })
  await writeFile(join(profile, 'package.json'), JSON.stringify({ dependencies: {
    [name]: 'https://github.com/Ghost233/ghost-agent-market/releases/download/dsh-ghost-matt-skills-v0.2.0/dsh-ghost-matt-skills-0.2.0.tgz',
  }, dsh: { profile: { bundles: [name] } } }))
  await writeFile(join(profile, 'node_modules', name, 'package.json'), JSON.stringify({
    name, version: '0.2.0', dsh: { bundle: { patch: 'cordis.patch.yml' } },
  }))
  const report = await checkPluginVersions({ resourcesRoot: resources, home, profileName: 'desktop',
    fetchLatest: () => assert.fail('GitHub Bundles are not npm registry packages') })
  const rows = report.rows.filter(row => row.name === name)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].current, '0.2.0')
  assert.equal(rows[0].expected, null)
  assert.equal(rows[0].source, 'DSH 当前配置')
})

test('version report compares SemVer without treating a prerelease as newer than stable', () => {
  assert.equal(compareVersions('1.2.3-rc.2', '1.2.3'), -1)
  assert.equal(compareVersions('1.2.3', '1.2.3-rc.2'), 1)
  assert.equal(compareVersions('1.2.3', '1.2.3'), 0)
  assert.equal(compareVersions('1.2.3', '2.0.0'), -1)
  assert.equal(compareVersions('link:../source', '2.0.0'), null)
})

test('profile versions report registry latest separately from installed and packaged versions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-profile-versions-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const resources = join(root, 'resources'), workflow = join(resources, 'workflow'), home = join(root, 'home')
  const profile = join(home, 'profiles/desktop')
  const tracked = '@example/tracked', optional = 'external-plugin', missing = 'missing-plugin', source = 'source-plugin'
  const version = '1.1.0', runtime = '0.2.2-rc.1', registry = 'https://registry.example.test/npm/'
  const plugins = [
    { package: tracked, version, startup: true }, { package: missing, version, startup: true },
    { package: source, version, source: 'git', repository: 'https://github.com/example/source', commit: 'a'.repeat(40) },
  ]
  const manifest = JSON.stringify({ registry, npmStartup: 'profile', plugins })
  await mkdir(workflow, { recursive: true })
  await writeFile(join(workflow, 'project-plugins.json'), manifest)
  await writeFile(join(workflow, 'dsh-runtime.json'), JSON.stringify({ version: runtime }))
  await writeFile(join(workflow, 'project-plugins.lock.json'), JSON.stringify({ schema: 1, harnessVersion: runtime, registry,
    manifestSha256: createHash('sha256').update(manifest).digest('hex'), plugins: plugins.map(item => ({ ...item,
      metadata: { name: item.package, version },
    })) }))
  const codex = '@deepseek-ai/dsh-subagent-codex', liveCompact = 'dsh-live-compact'
  const installed = { [tracked]: '3.0.0-beta.1', [optional]: '2.0.0', 'linked-plugin': '1.0.0',
    [codex]: runtime, [liveCompact]: '1.1.12' }
  for (const [name, version] of Object.entries(installed)) {
    const directory = join(profile, 'node_modules', name)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'package.json'), JSON.stringify({ name, version, dsh: { bundle: {} } }))
  }
  const profilePath = join(profile, 'package.json')
  const profileBytes = JSON.stringify({ dependencies: {
    [tracked]: '3.0.0-beta.1', [optional]: '^2.0.0', 'linked-plugin': 'link:/linked/plugin', [codex]: runtime,
    [liveCompact]: installed[liveCompact],
  }, dsh: { profile: { bundles: [liveCompact] } } })
  await writeFile(profilePath, profileBytes)
  const requested = []
  t.mock.method(globalThis, 'fetch', async url => {
    requested.push(url.href)
    if (url.pathname.includes(optional)) throw new Error('registry temporarily unavailable')
    const name = url.pathname.includes(missing) ? missing : url.pathname.includes(liveCompact) ? liveCompact : tracked
    return Response.json({ name, 'dist-tags': { latest: '2.3.4' }, versions: { '2.3.4': { name, version: '2.3.4' } },
      time: { '2.3.4': '2020-01-01T00:00:00.000Z' } })
  })
  const report = await checkPluginVersions({ resourcesRoot: resources, home })
  const byName = Object.fromEntries(report.rows.map(row => [row.name, row]))
  assert.equal(byName[liveCompact].current, '1.1.12')
  assert.equal(byName[liveCompact].source, 'DSH 当前配置')
  assert.equal(byName[liveCompact].updatable, true)
  assert.deepEqual(requested.sort(), [tracked, missing, optional, liveCompact].map(name => `${registry}${encodeURIComponent(name)}`).sort())
  assert.equal(byName[tracked].current, installed[tracked])
  assert.equal(byName[tracked].expected, null)
  assert.equal(byName[tracked].latest, '2.3.4', 'latest is the npm tag, even if the installed prerelease is newer')
  assert.equal(byName[tracked].status, 'installed')
  assert.equal(byName[optional].current, installed[optional])
  assert.equal(byName[optional].latest, null)
  assert.equal(byName[optional].latestStatus, 'unavailable')
  assert.equal(byName[codex].source, 'DSH 当前配置')
  assert.equal(byName[codex].status, 'coupled')
  assert.equal(byName[codex].expected, runtime)
  assert.equal(byName[codex].latest, null)
  assert.match(byName[codex].note, /安装在 DSH profile.*版本需与 Station 内置的 DSH/)
  assert.doesNotMatch(byName[codex].note, /DMG/)
  assert.equal(byName[missing].current, null)
  assert.equal(byName[missing].latest, '2.3.4')
  assert.equal(byName['linked-plugin'].latest, null)
  assert.equal(byName[source].latest, null)
  assert.equal(byName[source].expected, version)
  assert.deepEqual(report.rows.filter(row => row.updatable).map(row => row.name), [liveCompact])
  assert.equal(await readFile(profilePath, 'utf8'), profileBytes)

  const dataRoot = join(root, 'data')
  await mkdir(dataRoot)
  await writeFile(join(dataRoot, 'startup-plugins.json'), '["user-checklist-plugin"]')
  const localReport = await checkPluginVersions({ resourcesRoot: resources, home, dataRoot, fetchLatest: async () => '2.3.4' })
  assert.equal(localReport.rows.some(row => row.name === missing), false)
  assert.equal(localReport.rows.find(row => row.name === tracked).current, installed[tracked])
  assert.equal(localReport.rows.find(row => row.name === optional).updatable, true)
  assert.equal(localReport.rows.find(row => row.name === 'user-checklist-plugin').latest, '2.3.4')
})

test('npm latest skips releases newer than pnpm minimumReleaseAge or without a usable time', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-release-age-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const resources = join(root, 'resources'), workflow = join(resources, 'workflow'), home = join(root, 'home')
  const profile = join(home, 'profiles/desktop'), name = 'release-age-plugin'
  const registry = 'https://registry.example.test/npm/', checkedAt = new Date('2026-12-24T12:00:00.000Z')
  await mkdir(workflow, { recursive: true })
  await mkdir(join(profile, 'node_modules', name), { recursive: true })
  const configBytes = JSON.stringify({ registry, npmStartup: 'profile', plugins: [] })
  await writeFile(join(workflow, 'project-plugins.json'), configBytes)
  await writeFile(join(workflow, 'project-plugins.lock.json'), JSON.stringify({ schema: 1, harnessVersion: '0.3.0-rc.5', registry,
    manifestSha256: createHash('sha256').update(configBytes).digest('hex'), plugins: [] }))
  await writeFile(join(workflow, 'dsh-runtime.json'), JSON.stringify({ version: '0.3.0-rc.5' }))
  await writeFile(join(profile, 'package.json'), JSON.stringify({ dependencies: { [name]: '^1.0.0' },
    dsh: { profile: { bundles: [name] } } }))
  await writeFile(join(profile, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: '1.0.0', dsh: { bundle: {} } }))
  const policyPath = join(profile, 'pnpm-workspace.yaml')
  const at = ms => new Date(checkedAt.getTime() - ms).toISOString()
  let times = { '2.0.0': at(30 * 60_000), '1.4.0': at(2 * 60 * 60_000), '1.2.0': at(6 * 60 * 60_000) }
  const requests = []
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url.href)
    return Response.json({ name, 'dist-tags': { latest: '2.0.0' },
      versions: Object.fromEntries(['1.2.0', '1.3.0', '1.4.0', '2.0.0'].map(version => [version, { name, version }])), time: times })
  })
  const report = async (options = {}) => checkPluginVersions({ resourcesRoot: resources, home, now: () => checkedAt, ...options })
  const row = async () => (await report()).rows.find(item => item.name === name)
  await writeFile(policyPath, 'minimumReleaseAge: 60 # minutes\nminimumReleaseAgeExclude:\n  - release-age-plugin@2.0.0\n')
  let current = await row()
  assert.equal(current.latest, null, 'a restricted latest must not trigger an older update offer')
  assert.equal(current.updatable, false)
  assert.deepEqual(requests.at(-1), registry + encodeURIComponent(name), 'the registry packument carries the time map')

  const dataRoot = join(root, 'data')
  const stagedIndex = join(dataRoot, 'plugin-staging', 'index.json')
  await mkdir(join(dataRoot, 'plugin-staging', 'archives'), { recursive: true })
  const staged = version => writeFile(stagedIndex, JSON.stringify({ schema: 1, records: { [name]: { name, version,
    archive: `archives/${version}.tgz`, bytes: 1, sha256: 'a'.repeat(64), source: { kind: 'npm', registry }, stagedAt: checkedAt.toISOString() } } }))
  await staged('2.0.0')
  let stagedRow = (await report({ dataRoot })).rows.find(item => item.name === name)
  assert.equal(stagedRow.stagedReleaseAllowed, false, 'a historical stage newer than the policy is not eligible before apply')
  assert.equal(stagedRow.latest, null)
  await staged('1.4.0')
  stagedRow = (await report({ dataRoot })).rows.find(item => item.name === name)
  assert.equal(stagedRow.stagedReleaseAllowed, true)

  times = { '2.0.0': at(30 * 60_000), '1.2.0': at(6 * 60 * 60_000) }
  current = await row()
  assert.equal(current.latest, null)
  times = {}
  assert.equal((await row()).latest, null, 'missing publish time hides latest')
  await writeFile(policyPath, 'minimumReleaseAge: 60\n')
  times = { '2.0.0': at(60 * 60_000), '1.4.0': at(2 * 60 * 60_000), '1.2.0': at(6 * 60 * 60_000) }
  current = await row()
  assert.equal(current.latest, '2.0.0', 'a release exactly at the age boundary is allowed, matching pnpm')

  await rm(policyPath)
  times = { '2.0.0': at(60 * 60_000), '1.4.0': at(2 * 60 * 60_000), '1.2.0': at(6 * 60 * 60_000) }
  current = await row()
  assert.equal(current.latest, null, 'without an explicit setting pnpm defaults to 1440 minutes')
  assert.equal(current.latestStatus, undefined, 'age filtering is a silent skip, not a registry error')
  assert.equal(current.updatable, false)

  await writeFile(policyPath, 'minimumReleaseAge: 0\n')
  times = {}
  current = await row()
  assert.equal(current.latest, '2.0.0', 'an explicit zero preserves the tagged latest even without time metadata')
  assert.equal(current.updatable, true)
})

test('DSH support text uses only compatibility declared by the package', () => {
  assert.equal(declaredDshVersions({ dsh: { compatibility: { dsh: '>=0.1.5-rc.1' } } }), '>=0.1.5-rc.1')
  assert.equal(declaredDshVersions({ dsh: { compatibility: { dshReleases: {
    '0.1.7-rc.2': 'compatible', '0.1.3-alpha.1': 'unknown', '0.1.5-rc.1': 'compatible',
  } } } }), '0.1.5-rc.1、0.1.7-rc.2（明确标注）')
  assert.equal(declaredDshVersions({ dsh: { client: { platform: 'web' } } }), '未声明')
  assert.equal(declaredDshVersions(undefined), '无法读取')
  assert.equal(latestDeclaredDsh({ dsh: { compatibility: { dshReleases: {
    '0.1.7-rc.2': 'compatible', '0.1.3-alpha.1': 'unknown', '0.1.5-rc.1': 'compatible',
  } } } }), '0.1.7-rc.2（逐版标注）')
  assert.equal(latestDeclaredDsh({ dsh: { compatibility: { dsh: '>=0.1.0-rc.5',
    dshReleases: { '0.1.5-alpha.1': 'compatible' } } } }), '未给精确最高版；逐版标注至 0.1.5-alpha.1')
  assert.equal(latestDeclaredDsh({ dsh: { compatibility: { dsh: '>=0.1.0-rc.5' } } }), '未给精确最高版')
  assert.equal(latestDeclaredDsh({ dsh: { client: { platform: 'web' } } }), '未声明')
  assert.equal(latestDeclaredDsh(undefined), '无法读取')
})

test('one check covers profile, project lock and bundled plugins without writing or installing', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-plugin-versions-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const resources = join(root, 'resources'), workflow = join(resources, 'workflow'), home = join(root, 'home')
  const profile = join(home, 'profiles', 'web')
  await mkdir(join(profile, 'node_modules', 'external-plugin'), { recursive: true })
  await mkdir(join(profile, 'node_modules', 'bundle-only'), { recursive: true })
  await mkdir(join(profile, 'node_modules', 'disabled-plugin'), { recursive: true })
  await mkdir(join(resources, 'node_modules', '@deepseek-ai', 'dsh-base'), { recursive: true })
  await mkdir(workflow, { recursive: true })
  const panel = join(workflow, 'matt-skills-panel-plugin')
  await mkdir(join(panel, 'package'), { recursive: true })
  await writeFile(join(panel, 'package/package.json'), JSON.stringify({ name: 'dsh-workflow-matt-panel', version: '1.7.39-workflow.1' }))
  await writeFile(join(panel, 'upstream.json'), JSON.stringify({ version: '1.7.39' }))
  const mattZh = join(workflow, 'vendor/mattpocock-skills-zh/.codex-plugin')
  await mkdir(mattZh, { recursive: true })
  await writeFile(join(mattZh, 'plugin.json'), JSON.stringify({ name: 'mattpocock-skills-zh', version: '0.1.4' }))
  await writeFile(join(profile, 'package.json'), JSON.stringify({ dependencies: {
    'external-plugin': '1.0.0', 'local-plugin': 'link:/local/plugin', 'disabled-plugin': '1.0.0',
  }, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'bundle-only', 'external-plugin'] } } }))
  await writeFile(join(profile, 'node_modules', 'external-plugin', 'package.json'), JSON.stringify({ name: 'external-plugin', version: '1.0.0', dsh: { compatibility: { dsh: '>=0.1.5-rc.1' } } }))
  await writeFile(join(profile, 'node_modules', 'bundle-only', 'package.json'), JSON.stringify({ name: 'bundle-only', version: '1.2.0', dsh: { compatibility: { dshReleases: { '0.1.7-rc.2': 'compatible' } } } }))
  await writeFile(join(profile, 'node_modules', 'disabled-plugin', 'package.json'), JSON.stringify({ name: 'disabled-plugin', version: '1.0.0' }))
  await writeFile(join(resources, 'node_modules', '@deepseek-ai', 'dsh-base', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-base', version: '0.1.0' }))
  await writeFile(join(workflow, 'package.json'), JSON.stringify({ name: 'dsh-station-bridge', version: '0.1.0' }))
  const manifest = JSON.stringify({ registry: 'https://registry.npmjs.org/', plugins: [{ package: 'third-party', version: '2.0.0' }] })
  await writeFile(join(workflow, 'project-plugins.json'), manifest)
  await writeFile(join(workflow, 'dsh-runtime.json'), JSON.stringify({ version: '0.1.7-rc.2' }))
  await writeFile(join(workflow, 'project-plugins.lock.json'), JSON.stringify({
    schema: 1, harnessVersion: '0.1.7-rc.2', registry: 'https://registry.npmjs.org/',
    manifestSha256: createHash('sha256').update(manifest).digest('hex'),
    plugins: [{ package: 'third-party', version: '2.0.0', metadata: { name: 'third-party', version: '2.0.0', dsh: { compatibility: { dshReleases: { '0.1.7-rc.2': 'compatible' } } } } }],
  }))
  const before = await readFile(join(workflow, 'project-plugins.lock.json'))
  const queried = []
  const report = await checkPluginVersions({ resourcesRoot: resources, home, fetchLatest: async name => {
    queried.push(name)
    if (name === 'external-plugin') return '1.1.0'
    if (name === 'bundle-only') return '1.3.0'
    if (name === 'third-party') return '2.0.0'
    if (name === 'disabled-plugin') return '2.0.0'
    throw new Error('unexpected query')
  } })
  assert.deepEqual(queried, [], 'local inventory never queries a registry')
  const byName = Object.fromEntries(report.rows.map(row => [row.name, row]))
  assert.equal(byName['external-plugin'].status, 'untracked')
  assert.equal(byName['third-party'].status, 'expected')
  assert.equal(byName['external-plugin'].supportedDsh, '>=0.1.5-rc.1')
  assert.equal(byName['bundle-only'].supportedDsh, '0.1.7-rc.2（明确标注）')
  assert.equal(byName['third-party'].supportedDsh, '0.1.7-rc.2（明确标注）')
  assert.equal(byName['disabled-plugin'].supportedDsh, '未声明')
  assert.equal(byName['local-plugin'].supportedDsh, '无法读取')
  assert.equal(byName['external-plugin'].latestSupportedDsh, '未给精确最高版')
  assert.equal(byName['bundle-only'].latestSupportedDsh, '0.1.7-rc.2（逐版标注）')
  assert.equal(byName['third-party'].latestSupportedDsh, '0.1.7-rc.2（逐版标注）')
  assert.equal(byName['disabled-plugin'].latestSupportedDsh, '未声明')
  assert.equal(byName['local-plugin'].latestSupportedDsh, '无法读取')
  assert.equal(byName['local-plugin'].status, 'local')
  assert.equal(byName['bundle-only'].status, 'untracked')
  assert.equal(byName['disabled-plugin'].status, 'untracked')
  assert.equal(byName['@deepseek-ai/dsh-base'].status, 'drift')
  assert.equal(byName['@deepseek-ai/dsh-base'].current, '0.1.0')
  assert.equal(byName['@deepseek-ai/dsh-base'].expected, '0.1.7-rc.2')
  assert.equal(byName['dsh-station-bridge'].status, 'bundled')
  assert.equal(byName['dsh-workflow'], undefined)
  assert.equal(byName['dsh-workflow-browser-harness'], undefined)
  assert.equal(byName['dsh-workflow-matt-panel'], undefined)
  assert.equal(queried.includes('dsh-workflow-matt-panel'), false)
  assert.equal(byName['mattpocock-skills-zh'], undefined, 'old App vendor copies are not installed profile plugins')
  assert.equal(byName['external-plugin'].updatable, false)
  assert.equal(byName['disabled-plugin'].updatable, false, 'a dependency outside the enabled bundles is not updatable')
  assert.equal(byName['bundle-only'].updatable, false, 'bundle-only plugins are not npm-managed dependencies')
  assert.equal(byName['third-party'].updatable, false)
  assert.equal(byName['local-plugin'].updatable, false)
  assert.equal(byName['@deepseek-ai/dsh-base'].updatable, false)
  assert.equal(byName['dsh-station-bridge'].updatable, false)
  assert.deepEqual(await readFile(join(workflow, 'project-plugins.lock.json')), before)
})


test('a malformed self-owned plugin remains a failed row without discarding completed plugin checks', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-t08-plugin-check-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const resources = join(root, 'resources'), home = join(root, 'home')
  const profile = join(home, 'profiles/desktop')
  const healthy = 'dsh-t08-healthy', damaged = 'dsh-t08-damaged'
  await mkdir(join(resources, 'workflow'), { recursive: true })
  await mkdir(join(profile, 'node_modules', healthy), { recursive: true })
  await mkdir(join(profile, 'node_modules', damaged), { recursive: true })
  await writeFile(join(profile, 'package.json'), JSON.stringify({
    dependencies: { [healthy]: '1.0.0', [damaged]: '1.0.0' },
    dsh: { profile: { bundles: [healthy, damaged] } },
  }))
  await writeFile(join(profile, 'node_modules', healthy, 'package.json'),
    JSON.stringify({ name: healthy, version: '1.0.0' }))
  const damagedManifest = join(profile, 'node_modules', damaged, 'package.json')
  await writeFile(damagedManifest, '{"name":"dsh-t08-damaged", invalid')
  const original = await readFile(damagedManifest)
  const report = await checkPluginVersions({ resourcesRoot: resources, home, profileName: 'desktop',
    fetchLatest: async name => {
      assert.equal(name, healthy, 'the unreadable plugin is not advertised as checked')
      return '1.1.0'
    },
  })
  const byName = Object.fromEntries(report.rows.map(row => [row.name, row]))
  assert.equal(byName[healthy].status, 'untracked')
  assert.equal(byName[healthy].current, '1.0.0')
  assert.equal(byName[healthy].latest, null)
  assert.equal(byName[damaged].status, 'error')
  assert.equal(byName[damaged].current, null)
  assert.equal(byName[damaged].latest, null)
  assert.equal(byName[damaged].updatable, false)
  assert.match(byName[damaged].note, /无法读取已安装插件/u)
  assert.equal(byName[damaged].supportedDsh, '无法读取')
  assert.deepEqual(await readFile(damagedManifest), original, 'checking does not repair package sources')
})

test('the optional GitHub Bundle appears once and offers only a newer tracked release', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-github-profile-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const resources = join(root, 'resources'), workflow = join(resources, 'workflow'), home = join(root, 'home')
  const profile = join(home, 'profiles/desktop'), name = 'dsh-ghost-home-repo'
  const repository = 'Ghost233/ghost-agent-market'
  const config = { npmStartup: 'profile', registry: 'https://registry.npmjs.org/', plugins: [] }
  const manifest = JSON.stringify(config)
  await mkdir(workflow, { recursive: true })
  await writeFile(join(workflow, 'project-plugins.json'), manifest)
  await writeFile(join(workflow, 'dsh-runtime.json'), JSON.stringify({ version: '0.2.2-rc.4' }))
  await writeFile(join(workflow, 'project-plugins.lock.json'), JSON.stringify({ schema: 1, harnessVersion: '0.2.2-rc.4',
    manifestSha256: createHash('sha256').update(manifest).digest('hex'), registry: config.registry, plugins: [] }))
  await writeFile(join(workflow, 'profile-github-plugins.json'), JSON.stringify([{ package: name, repository }]))
  const options = { resourcesRoot: resources, home,
    fetchLatest: () => assert.fail('The GitHub bundle is never queried from npm'),
    fetchGitHubLatest: async item => {
      assert.equal(item.package, name)
      return { version: '0.1.2', size: 1024, digest: 'sha256:' + 'a'.repeat(64) }
    },
  }
  const plugin = async (extra = {}) => {
    const { rows } = await checkPluginVersions({ ...options, ...extra })
    assert.equal(rows.filter(row => row.name === name).length, 1)
    return rows.find(row => row.name === name)
  }
  const missing = await plugin()
  assert.equal(missing.current, null)
  assert.equal(missing.latest, '0.1.2')
  assert.equal(missing.updatable, false)

  await mkdir(join(profile, 'node_modules', name), { recursive: true })
  const packagePath = join(profile, 'package.json')
  const install = spec => writeFile(packagePath, JSON.stringify({ dependencies: { [name]: spec }, dsh: { profile: { bundles: [] } } }))
  await writeFile(join(profile, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: '0.1.1',
    dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  await install('https://github.com/' + repository + '/releases/download/' + name + '-v0.1.1/' + name + '-0.1.1.tgz')
  const tracked = await plugin()
  assert.equal(tracked.current, '0.1.1')
  assert.equal(tracked.latest, '0.1.2')
  assert.equal(tracked.updatable, true)
  assert.deepEqual(JSON.parse(await readFile(packagePath, 'utf8')).dsh.profile.bundles, [])

  const limited = await plugin({ fetchGitHubLatest: () => { throw new Error('rate limited') } })
  assert.equal(limited.current, '0.1.1')
  assert.equal(limited.latestStatus, 'unavailable')
  assert.equal(limited.updatable, false)
  await install('file:./development-build.tgz')
  assert.equal((await plugin()).updatable, false)
})

test('a Station-managed file archive keeps npm provenance and the next updatable version', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-provenance-versions-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const resources = join(root, 'resources'), workflow = join(resources, 'workflow'), home = join(root, 'home')
  const profile = join(home, 'profiles/desktop'), dataRoot = join(root, 'data'), name = 'npm-provenance-plugin'
  const registry = 'https://registry.example.test/npm/'
  await mkdir(workflow, { recursive: true })
  await mkdir(join(profile, 'node_modules', name), { recursive: true })
  await mkdir(join(dataRoot, 'plugin-staging', 'archives'), { recursive: true })
  const archive = join(dataRoot, 'plugin-staging', 'archives', '1.0.0.tgz')
  await writeFile(archive, 'archive-bytes')
  const manifest = JSON.stringify({ registry, npmStartup: 'profile', plugins: [{ package: name, version: '1.0.0' }] })
  await writeFile(join(workflow, 'project-plugins.json'), manifest)
  await writeFile(join(workflow, 'project-plugins.lock.json'), JSON.stringify({ schema: 1, harnessVersion: '0.3.0-rc.5', registry,
    manifestSha256: createHash('sha256').update(manifest).digest('hex'), plugins: [{ package: name, version: '1.0.0', metadata: { name, version: '1.0.0' } }] }))
  await writeFile(join(workflow, 'dsh-runtime.json'), JSON.stringify({ version: '0.3.0-rc.5' }))
  await writeFile(join(profile, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: '1.0.0', dsh: { bundle: {} } }))
  await writeFile(join(profile, 'package.json'), JSON.stringify({ dependencies: { [name]: 'file:' + archive }, dsh: { profile: { bundles: [name] } } }))
  await writeFile(join(dataRoot, 'plugin-staging', 'index.json'), JSON.stringify({ schema: 1, records: { [name]: {
    name, version: '1.0.0', archive: 'archives/1.0.0.tgz', bytes: 13, sha256: 'a'.repeat(64),
    source: { kind: 'npm', registry }, stagedAt: '2026-12-24T00:00:00.000Z', installedAt: '2026-12-24T00:01:00.000Z' } } }))
  const report = await checkPluginVersions({ resourcesRoot: resources, home, dataRoot, fetchLatest: async () => '2.0.0' })
  const row = report.rows.find(item => item.name === name)
  assert.equal(row.status, 'installed')
  assert.equal(row.provenance, 'npm')
  assert.equal(row.current, '1.0.0')
  assert.equal(row.latest, '2.0.0')
  assert.equal(row.updatable, true)
  assert.equal(row.declared, 'file 归档（原 npm Registry 来源）')
  assert.match(row.note, /可在 Station 更新/)
  assert.equal((await readStagedIndex(dataRoot)).records[name].installedAt, '2026-12-24T00:01:00.000Z')
})
