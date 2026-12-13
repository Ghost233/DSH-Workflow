import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { stationManager, stationIdentity, stationArguments, stationProcessTable, sameStationProcess } from '../../runtime/station-processes.mjs'

const [root, role, action] = process.argv.slice(2)
const marker = role === 'web' ? 'global-supervisor.mjs' : 'service-manager.mjs'
const directory = join(root, 'global/.dsh-workflow', role)
const owner = await stationManager(directory, marker, root)
if (!owner) throw new Error('Fixture manager missing')
const table = stationProcessTable([owner])
const hosts = []
for (const row of table.values()) {
  if (row.parent !== owner.pid) continue
  const args = stationArguments(row)
  if (args.includes(join(root, 'resources/workflow/macos-launcher/runtime/web-host.mjs')) &&
      args.includes(join(root, 'home/profiles/desktop'))) hosts.push(row.pid)
}
if (action === 'stop') {
  if (!sameStationProcess(owner, stationIdentity(owner.pid))) throw new Error('Fixture manager changed')
  process.kill(owner.pid, 'SIGTERM')
  const deadline = Date.now() + 15000
  const signalled = new Set()
  for (;;) {
    const live = [...table.values()].filter(row => sameStationProcess(row, stationIdentity(row.pid)))
    if (!live.length) break
    if (Date.now() > deadline) throw new Error(`Fixture processes still running: ${live.map(row => row.pid)}`)
    if (!live.includes(owner)) {
      for (const row of live) {
        if (signalled.has(row) || !sameStationProcess(row, stationIdentity(row.pid))) continue
        try { process.kill(row.pid, 'SIGTERM') } catch (e) { if (e.code !== 'ESRCH') throw e }
        signalled.add(row)
      }
    }
    await delay(50)
  }
}
console.log(JSON.stringify({pid: owner.pid, hosts}))
