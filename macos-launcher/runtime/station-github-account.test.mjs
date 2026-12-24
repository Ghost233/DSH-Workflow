import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, symlink, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from './station-github-account.mjs'

test('inject the session account directly without Git or repository setup', async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-gh-'))
  const original = process.env.PATH
  t.after(async () => {
    process.env.PATH = original
    await rm(root, { recursive: true, force: true })
  })
  process.env.PATH = root
  const declaration = join(root, '.ghswitch')
  let service
  apply({ provide(_, value) { service = value } })
  const env = { GH_TOKEN: 'fixture', GITHUB_TOKEN: 'fixture', KEEP: 'yes' }
  assert.equal(service.environment(root, env), env)
  await writeFile(declaration, 'MainAccount\n')
  const injected = service.environment(root, env)
  assert.match(injected.GH_CONFIG_DIR, /\/MainAccount$/)
  assert.equal(injected.GH_TOKEN, '')
  assert.equal(injected.GITHUB_TOKEN, '')
  assert.equal(injected.KEEP, 'yes')
  await writeFile(declaration, 'OtherAccount\n')
  assert.match(service.environment(root, env).GH_CONFIG_DIR, /\/OtherAccount$/)
  await writeFile(declaration, '../invalid')
  assert.equal(service.environment(root, env), env)
  await unlink(declaration)
  await symlink('missing', declaration)
  assert.equal(service.environment(root, env), env)
})
