import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { readHostV8 } from './host-v8.mjs'

const exec = promisify(execFile)
const defaults = { oldSpaceGiB: 16, semiSpaceMiB: 0, poolSize: 4, initialOldSpaceMiB: 0,
  heapGrowingPercent: 0, stackTraceLimit: 10, concurrentMarkingWorkers: 7 }

async function fixture(t) {
  const root = await mkdtemp(join(process.cwd(), '.host-v8-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('V8 configuration is reread per launch and isolated by profile', async t => {
  const root = await fixture(t)
  const host = join(root, 'host-v8.json'), bots = join(root, 'bots-v8.json')
  assert.deepEqual(await readHostV8(root), { args: ['--max-old-space-size=16384'], values: defaults })
  await writeFile(host, JSON.stringify({ oldSpaceGiB: 20, semiSpaceMiB: 128, poolSize: null }))
  const botsValues = { oldSpaceGiB: 8, semiSpaceMiB: 16, poolSize: 18, initialOldSpaceMiB: 1024,
    heapGrowingPercent: 25, stackTraceLimit: 0, concurrentMarkingWorkers: 0 }
  await writeFile(bots, JSON.stringify(botsValues))
  assert.deepEqual((await readHostV8(root)).args, ['--max-old-space-size=20480', '--max-semi-space-size=128'])
  const botConfig = await readHostV8(root, { bots: true })
  assert.deepEqual(botConfig.values, botsValues)
  assert.deepEqual(botConfig.args, ['--max-old-space-size=8192', '--max-semi-space-size=16', '--v8-pool-size=18',
    '--initial-old-space-size=1024', '--heap-growing-percent=25', '--stack-trace-limit=0', '--concurrent-marking-max-worker-num=0'])
  const { stdout } = await exec(process.execPath, [...botConfig.args, '-e', 'process.stdout.write(JSON.stringify([process.execArgv.slice(0, -2), Error.stackTraceLimit]))'])
  assert.deepEqual(JSON.parse(stdout), [botConfig.args, 0])
  await writeFile(host, JSON.stringify({ oldSpaceGiB: 32, semiSpaceMiB: 0, initialOldSpaceMiB: 0, heapGrowingPercent: 0 }))
  assert.deepEqual(await readHostV8(root), { args: ['--max-old-space-size=32768'], values: { ...defaults, oldSpaceGiB: 32 } })
  assert.deepEqual(await readHostV8(root, { bots: true }), botConfig)
})

test('invalid fields and malformed JSON fall back without forwarding arbitrary switches', async t => {
  const root = await fixture(t)
  const host = join(root, 'host-v8.json'), messages = []
  const read = () => readHostV8(root, { report: message => messages.push(message) })
  await writeFile(host, '{')
  assert.deepEqual((await read()).values, defaults)
  await writeFile(host, JSON.stringify({ oldSpaceGiB: '20', semiSpaceMiB: 32, poolSize: 19, execArgv: ['--inspect'],
    initialOldSpaceMiB: 16385, heapGrowingPercent: 1001, stackTraceLimit: -1, concurrentMarkingWorkers: 19 }))
  assert.deepEqual(await read(), { args: ['--max-old-space-size=16384', '--max-semi-space-size=32'],
    values: { ...defaults, semiSpaceMiB: 32 } })
  assert.equal(messages.length, 2)
})

test('values potentially supplied by NODE_OPTIONS are not reported as defaults', async t => {
  const root = await fixture(t)
  const result = await readHostV8(root, { nodeOptions: '--max_semi_space_size=32 --stack-trace-limit=20' })
  assert.deepEqual(result.args, ['--max-old-space-size=16384'])
  assert.equal('semiSpaceMiB' in result.values, false)
  assert.equal('stackTraceLimit' in result.values, false)
  assert.equal(result.values.oldSpaceGiB, 16)
})
