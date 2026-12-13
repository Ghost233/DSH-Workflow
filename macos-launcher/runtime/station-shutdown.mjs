import { setTimeout as delay } from 'node:timers/promises'
import { serviceDirectory, redact } from './service-control.mjs'
import { webDirectory } from './web-control.mjs'
import { sameStationProcess, stationManager, stationIdentity, stationProcessTable } from './station-processes.mjs'
import { botsDataRoot } from './bots-profile.mjs'

export const STATION_SHUTDOWN_MS = 10_000

/** Graceful shutdown of all owners starts together; every survivor shares one deadline. */
export async function shutdownStation({ dataRoot, deadline = Date.now() + STATION_SHUTDOWN_MS,
  stationPid, progress = () => {}, report = () => {} }) {
  const timeBudget = Number.isFinite(deadline) ? deadline - Date.now() : STATION_SHUTDOWN_MS
  const end = performance.now() + Math.max(0, Math.min(STATION_SHUTDOWN_MS, timeBudget))
  const tracked = new Map(), managers = new Map(), signalled = new Map()
  const signal = (row, name) => {
    if (!sameStationProcess(row, stationIdentity(row.pid))) return
    try { process.kill(row.pid, name) }
    catch (error) { if (error.code !== 'ESRCH') report(error) }
  }
  const roles = [[serviceDirectory(dataRoot), 'service-manager.mjs', dataRoot],
    [webDirectory(dataRoot), 'global-supervisor.mjs', dataRoot],
    [serviceDirectory(botsDataRoot(dataRoot)), 'service-manager.mjs', botsDataRoot(dataRoot)]]
  progress('正在停止 Station 服务…')
  let readManagers = true
  for (;;) {
    if (readManagers) {
      readManagers = false
      // Releases before Station owned its managers left independently running processes.
      const records = await Promise.allSettled(roles.map(([directory, marker, root]) => stationManager(directory, marker, root)))
      for (const record of records) {
        if (record.status === 'rejected') report(record.reason)
        else if (record.value) managers.set(record.value.pid, record.value)
      }
    }
    const roots = [process.pid]
    if (stationPid > 1 && stationPid === process.ppid) roots.push(stationPid)
    const owners = roots.map(stationIdentity).filter(Boolean)
    const groups = new Set()
    for (const row of owners) {
      if (row.group === process.pid || (stationPid > 1 && row.group === stationPid)) groups.add(row.group)
    }
    for (const row of managers.values()) {
      if (sameStationProcess(row, stationIdentity(row.pid))) {
        roots.push(row.pid)
        tracked.set(row.pid, row)
        if (row.group === row.pid) groups.add(row.group)
      }
    }
    const table = stationProcessTable([...owners, ...tracked.values()], groups)
    // Keep identities across reparenting. The scoped table already includes their subtrees.
    for (const row of table.values()) {
      if (row.pid !== process.pid && row.pid !== stationPid) tracked.set(row.pid, row)
    }
    const live = [...tracked.values()].filter(row => sameStationProcess(row, table.get(row.pid)))
    if (!live.length) return true
    const timeLeft = end - performance.now()
    if (timeLeft <= 0) {
      progress('已到退出期限，正在强制结束剩余进程…')
      for (const row of live) signal(row, 'SIGKILL')
      return true
    }
    for (const row of live) {
      if (managers.has(row.pid) || roots.includes(row.parent) || !sameStationProcess(tracked.get(row.parent), table.get(row.parent))) {
        if (!sameStationProcess(signalled.get(row.pid), row)) {
          signalled.set(row.pid, row)
          signal(row, 'SIGTERM')
        }
      }
    }
    await delay(Math.min(100, timeLeft))
  }
}

if (import.meta.main) {
  const [dataRoot, deadline, ownParent] = process.argv.slice(2)
  try {
    await shutdownStation({ dataRoot, deadline: deadline ? Number(deadline) : undefined,
      stationPid: ownParent === 'station-parent' ? process.ppid : undefined,
      progress: message => console.log(JSON.stringify({ type: 'progress', message })),
      report: error => console.error(redact(error.message)) })
    console.log(JSON.stringify({ type: 'result', stopped: true }))
  } catch (error) {
    console.error(redact(error.message))
    process.exitCode = 1
  }
}
