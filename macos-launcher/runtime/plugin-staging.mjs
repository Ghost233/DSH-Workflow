import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'

const packageName = value => typeof value === 'string' && /^(?:@[a-z0-9_][a-z0-9._-]*\/)?[a-z0-9_][a-z0-9._-]*$/i.test(value)
const exactVersion = value => typeof value === 'string' && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(value)
const queues = new Map()

export const stagedRoot = dataRoot => join(dataRoot, 'plugin-staging')
const indexPath = dataRoot => join(stagedRoot(dataRoot), 'index.json')
const serialize = (dataRoot, work) => {
  const root = stagedRoot(dataRoot), previous = queues.get(root) ?? Promise.resolve()
  const next = previous.catch(() => {}).then(work)
  queues.set(root, next)
  return next.finally(() => { if (queues.get(root) === next) queues.delete(root) })
}

/** Resolve only an archive inside Station's private staging tree, never an arbitrary profile path. */
export function stagedArchivePath(dataRoot, record) {
  if (!record || typeof record.archive !== 'string' || !record.archive || record.archive.length > 1024) return undefined
  const root = stagedRoot(dataRoot)
  const path = resolve(root, record.archive)
  const rel = relative(root, path)
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || !path.endsWith('.tgz')) return undefined
  return path
}

/** Resolve a profile dependency's file: spec only when it points at a real .tgz archive inside Station's private staging tree. */
export async function stagedFileSpecPath(dataRoot, profileDir, spec) {
  if (!dataRoot || typeof profileDir !== 'string' || typeof spec !== 'string' || !spec.startsWith('file:') || spec.length > 4096) return undefined
  const candidate = resolve(profileDir, spec.slice(5))
  if (!candidate.endsWith('.tgz')) return undefined
  let root, path
  try { [root, path] = await Promise.all([realpath(stagedRoot(dataRoot)), realpath(candidate)]) } catch { return undefined }
  const rel = relative(root, path)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined
  try { if (!(await stat(path)).isFile()) return undefined } catch { return undefined }
  return path
}

/** The original npm/GitHub provenance for a Station-managed profile whose saved dependency is a staged file archive or rollback backup. */
export async function stationProvenance({ dataRoot, profileDir, declared, record }) {
  if (!record || !record.source || !['npm', 'github'].includes(record.source.kind)) return undefined
  if (!(await stagedFileSpecPath(dataRoot, profileDir, declared))) return undefined
  return record.source
}

/** Read the durable index of verified, staged-only archives. An absent index is empty. */
export async function readStagedIndex(dataRoot) {
  let raw
  try { raw = await readFile(indexPath(dataRoot), 'utf8') }
  catch (error) { if (error.code === 'ENOENT') return { schema: 1, records: {} }; throw error }
  let parsed
  try { parsed = JSON.parse(raw) } catch { throw new Error('暂存安装包索引损坏') }
  if (!parsed || parsed.schema !== 1 || !parsed.records || typeof parsed.records !== 'object' || Array.isArray(parsed.records)) {
    throw new Error('暂存安装包索引无效')
  }
  return { schema: 1, records: parsed.records }
}

function validRecord(record) {
  return record && packageName(record.name) && exactVersion(record.version)
    && typeof record.archive === 'string' && record.archive.endsWith('.tgz')
    && Number.isSafeInteger(record.bytes) && record.bytes > 0
    && typeof record.sha256 === 'string' && /^[a-f\d]{64}$/.test(record.sha256)
    && record.source && ['npm', 'github'].includes(record.source.kind)
}

async function writeIndex(dataRoot, records) {
  const root = stagedRoot(dataRoot)
  await mkdir(root, { recursive: true, mode: 0o700 })
  const temp = join(root, `.index-${process.pid}-${randomUUID()}.tmp`)
  try {
    await writeFile(temp, JSON.stringify({ schema: 1, records }, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    await rename(temp, join(root, 'index.json'))
  } finally { await unlink(temp).catch(() => {}) }
}

/** Record one fully downloaded/verified archive atomically, preserving other pending plugins. */
export async function writeStagedRecord(dataRoot, record) {
  if (!validRecord(record) || !stagedArchivePath(dataRoot, record)) throw new Error('暂存安装包记录无效')
  return serialize(dataRoot, async () => {
    const index = await readStagedIndex(dataRoot)
    const clean = { name: record.name, version: record.version, archive: record.archive, bytes: record.bytes,
      sha256: record.sha256, source: record.source, stagedAt: record.stagedAt,
      ...(typeof record.installedAt === 'string' && !Number.isNaN(Date.parse(record.installedAt)) ? { installedAt: record.installedAt } : {}) }
    await writeIndex(dataRoot, { ...index.records, [record.name]: clean })
    return clean
  })
}

/** Remove an applied/cancelled pending entry, retaining archives that may be a profile dependency. */
export async function removeStagedRecord(dataRoot, name) {
  if (!packageName(name)) return false
  return serialize(dataRoot, async () => {
    const index = await readStagedIndex(dataRoot)
    if (!Object.hasOwn(index.records, name)) return false
    const records = { ...index.records }
    delete records[name]
    await writeIndex(dataRoot, records)
    return true
  })
}

/** Remove partial downloads and interrupted index writes left by an earlier process. */
export async function cleanupDownloadPartials(dataRoot) {
  const root = stagedRoot(dataRoot), removed = []
  for (const directory of [root, join(root, 'archives')]) {
    let entries
    try { entries = await readdir(directory, { withFileTypes: true }) }
    catch (error) { if (error.code === 'ENOENT') continue; throw error }
    for (const entry of entries) {
      if (!entry.isFile() || !(entry.name.startsWith('.part-') || /^\.index-.*\.tmp$/.test(entry.name))) continue
      await unlink(join(directory, entry.name)).catch(error => { if (error.code !== 'ENOENT') throw error })
      removed.push(join(directory, entry.name))
    }
  }
  return removed
}