import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const inRange = (value, min, max) => Number.isInteger(value) && value >= min && value <= max

export async function readHostV8(stationRoot, { bots = false, nodeOptions = '', report = () => {} } = {}) {
  const filename = bots ? 'bots-v8.json' : 'host-v8.json'
  let settings
  try {
    settings = JSON.parse(await readFile(join(stationRoot, filename), 'utf8'))
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('预期 JSON 对象')
  } catch (error) {
    if (error.code !== 'ENOENT') report(`${filename} 无法读取，使用默认 V8 参数。`)
    settings = {}
  }

  const oldSpace = inRange(settings.oldSpaceGiB, 8, 32) ? settings.oldSpaceGiB : 16
  const rules = [
    ['oldSpaceGiB', 'max-old-space-size', oldSpace, value => inRange(value, 8, 32)],
    ['semiSpaceMiB', 'max-semi-space-size', 0, value => [0, 16, 32, 64, 128, 256].includes(value)],
    ['poolSize', 'v8-pool-size', 4, value => inRange(value, 1, 18)],
    ['initialOldSpaceMiB', 'initial-old-space-size', 0, value => inRange(value, 0, oldSpace * 1024)],
    ['heapGrowingPercent', 'heap-growing-percent', 0, value => inRange(value, 0, 1000)],
    ['stackTraceLimit', 'stack-trace-limit', 10, value => inRange(value, 0, 1000)],
    ['concurrentMarkingWorkers', 'concurrent-marking-max-worker-num', 7, value => inRange(value, 0, 18)],
  ]
  const args = []
  const values = {}
  const invalid = []
  const inheritedFlags = new Set(nodeOptions.match(/--[a-z_-]+/g)?.map(flag => flag.slice(2).replaceAll('_', '-')))
  for (const [key, flag, fallback, valid] of rules) {
    const value = settings[key]
    const accepted = valid(value)
    if (value != null && !accepted) invalid.push(key)
    values[key] = accepted ? value : fallback
    if (key === 'oldSpaceGiB') args.push(`--${flag}=${oldSpace * 1024}`)
    else if (accepted && (value !== 0 || fallback !== 0)) args.push(`--${flag}=${value}`)
    else if (inheritedFlags.has(flag)) delete values[key]
  }
  if (inheritedFlags.has('max-old-space-size-percentage')) delete values.oldSpaceGiB
  if (invalid.length) report(`${filename} 含无效的 V8 参数（${invalid.join(', ')}），相关字段使用默认值。`)
  return { args, values }
}
