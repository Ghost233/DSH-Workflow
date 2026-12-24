import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, symlink, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from './index.mjs'
import { environment } from './station-github-account.mjs'

test('inject the session account directly without Git or repository setup', async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-gh-'))
  const original = process.env.PATH
  t.after(async () => {
    process.env.PATH = original
    await rm(root, { recursive: true, force: true })
  })
  process.env.PATH = root
  const declaration = join(root, '.ghswitch')
  const env = { GH_TOKEN: 'fixture', GITHUB_TOKEN: 'fixture', KEEP: 'yes' }
  assert.equal(environment(root, env), env)
  await writeFile(declaration, 'MainAccount\n')
  const injected = environment(root, env)
  assert.match(injected.GH_CONFIG_DIR, /\/MainAccount$/)
  assert.equal(injected.GH_TOKEN, '')
  assert.equal(injected.GITHUB_TOKEN, '')
  assert.equal(injected.KEEP, 'yes')
  await writeFile(declaration, 'OtherAccount\n')
  assert.match(environment(root, env).GH_CONFIG_DIR, /\/OtherAccount$/)
  await writeFile(declaration, '../invalid')
  assert.equal(environment(root, env), env)
  await unlink(declaration)
  await symlink('missing', declaration)
  assert.equal(environment(root, env), env)
})

test('older Station keeps its own adapters and regains its resolver on unload', () => {
  const previous = () => ({})
  const account = { environment: previous }
  let unload
  apply({ get: key => key === 'stationGitHubAccount' && account, effect: start => { unload = start() } })
  assert.equal(account.environment, environment)
  unload()
  assert.equal(account.environment, previous)
})

test('only session Bash and owned terminals use the plugin, and unloading restores inherited methods', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'station-gh-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  await writeFile(join(cwd, '.ghswitch'), 'Fixture')
  const effects = []
  const shell = Object.create({ resolve: request => request })
  const subprocess = Object.create({ spawnTerminal: spec => spec })
  const agents = new Map([['known', { session: { header: { cwd } } }]])
  apply({ shell, subprocess, agents, get: () => undefined, effect: start => effects.push(start()),
    provide(key, service) {
      assert.equal(key, 'stationGitHubAccount')
      assert.equal(service.environment, environment)
    },
  })
  const request = { dshEnv: { DSH_SESSION_ID: 'known', DSH_SHELL: '1' } }
  const terminal = { env: { DSH_SESSION_ID: 'known' } }
  assert.match(shell.resolve(request).env.GH_CONFIG_DIR, /\/Fixture$/)
  assert.match(subprocess.spawnTerminal(terminal).env.GH_CONFIG_DIR, /\/Fixture$/)
  const other = { dshEnv: { DSH_SESSION_ID: 'known' } }
  assert.equal(shell.resolve(other), other)
  for (const dispose of effects.reverse()) dispose()
  assert.equal(shell.resolve(request), request)
  assert.equal(subprocess.spawnTerminal(terminal), terminal)
})
