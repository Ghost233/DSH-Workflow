import { createRequire } from 'node:module'
import { lstat, readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

// Darwin libproc. Use only PID, parent PID or an owned process group, never PROC_ALL_PIDS.
const require = createRequire(import.meta.url)
const ffi = require('koffi')
const proc = ffi.load('/usr/lib/libproc.dylib')
const pidInfo = proc.func('int proc_pidinfo(int, int, uint64_t, void *, int)')
const listPids = proc.func('int proc_listpids(uint32_t, uint32_t, void *, int)')
const sysctl = ffi.load(null).func('int sysctl(void *, unsigned int, void *, void *, void *, size_t)')
const PROC_PGRP_ONLY = 2, PROC_PPID_ONLY = 6, PROC_PIDTBSDINFO = 3

export function stationIdentity(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff) return null
  // Darwin arm64 proc_bsdinfo: status, pid, ppid, uid, pgid and timeval.
  const info = Buffer.alloc(136)
  if (pidInfo(pid, PROC_PIDTBSDINFO, 0, info, info.length) !== info.length) {
    const errno = ffi.errno()
    if (errno === ffi.os.errno.ESRCH) return null
    throw new Error(`无法确认受管进程 ${pid} 的身份 (errno ${errno})`)
  }
  if (info.readUInt32LE(12) !== pid || info.readUInt32LE(4) === 5 || info.readUInt32LE(20) !== process.getuid()) return null
  return { pid, parent: info.readUInt32LE(16), uid: info.readUInt32LE(20), group: info.readUInt32LE(100),
    start: `${info.readBigUInt64LE(120)}.${info.readBigUInt64LE(128)}` }
}
export const sameStationProcess = (a, b) => Boolean(a && b && a.pid === b.pid && a.uid === b.uid && a.start === b.start)

// Read only the argument vector of a specific same-user process to verify its role.
export function stationArguments(row) {
  if (!row || !sameStationProcess(row, stationIdentity(row.pid))) return []
  const mib = Buffer.from(new Int32Array([1, 49, row.pid]).buffer) // CTL_KERN, KERN_PROCARGS2
  const data = Buffer.alloc(1024 * 1024), size = Buffer.alloc(8)
  size.writeBigUInt64LE(BigInt(data.length))
  try {
    if (sysctl(mib, 3, data, size, null, 0) !== 0) return []
    const bytes = data.subarray(0, Number(size.readBigUInt64LE()))
    const argc = bytes.readInt32LE(0)
    let offset = bytes.indexOf(0, 4)
    if (offset < 0) return []
    while (bytes[offset] === 0) offset++
    const args = []
    for (let i = 0; i < argc; i++) {
      const end = bytes.indexOf(0, offset)
      if (end < 0) return []
      args.push(bytes.toString('utf8', offset, end)); offset = end + 1
    }
    return sameStationProcess(row, stationIdentity(row.pid)) ? args : []
  } finally { data.fill(0) }
}

function members(type, id) {
  if (!Number.isSafeInteger(id) || id <= 1) return []
  for (let capacity = 64; capacity <= 131072; capacity *= 2) {
    const ids = new Int32Array(capacity)
    const bytes = listPids(type, id, ids, ids.byteLength)
    if (bytes < 0) throw new Error('无法列出受管子进程')
    if (bytes < ids.byteLength) return ids.subarray(0, bytes / 4)
  }
  throw new Error('受管进程数量超过限制')
}

export function stationProcessTable(roots, groups = []) {
  const table = new Map()
  const add = (pid, field, owner) => {
    if (table.has(pid)) return
    const row = stationIdentity(pid)
    if (row && row[field] === owner) table.set(pid, row)
  }
  for (const row of roots) {
    if (sameStationProcess(row, stationIdentity(row?.pid))) table.set(row.pid, row)
  }
  for (const group of groups) for (const pid of members(PROC_PGRP_ONLY, group)) add(pid, 'group', group)
  for (const row of table.values()) {
    if (!sameStationProcess(row, stationIdentity(row.pid))) continue
    for (const pid of members(PROC_PPID_ONLY, row.pid)) add(pid, 'parent', row.pid)
  }
  return table
}

export async function stationManager(directory, marker, dataRoot) {
  const path = join(directory, 'manager.json')
  let info
  try { info = await lstat(path) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid() || info.mode & 0o077) throw new Error('后台管理记录不安全，未终止进程。')
  const record = JSON.parse(await readFile(path, 'utf8'))
  const current = stationIdentity(record.pid)
  if (!current) return null
  const args = stationArguments(current)
  if (current.pid === process.pid || basename(args[1] ?? '') !== marker || args[2] !== dataRoot) {
    throw new Error('后台进程身份不匹配，未终止进程。')
  }
  return current
}

export function stationDescendants(roots, table) {
  const found = new Map()
  let parents = new Set(roots)
  while (parents.size) {
    const children = [...table.values()].filter(row => parents.has(row.parent) && row.uid === process.getuid() && !found.has(row.pid) && row.pid !== process.pid)
    for (const row of children) found.set(row.pid, row)
    parents = new Set(children.map(row => row.pid))
  }
  return [...found.values()].reverse()
}
