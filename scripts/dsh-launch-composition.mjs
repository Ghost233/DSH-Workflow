import { resolve, join } from 'node:path'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { blocksPackageMutation, isUnavailablePluginModule } from './dsh-delivery-policy.mjs'

const flatten = rows => rows.flatMap(row => [row, ...(row.group && Array.isArray(row.config) ? flatten(row.config) : [])])

/** Project launch overlay; saved user settings are never changed here. */
export function composeDshLaunch(entries, { projectRoot, billionContextDelivered = false, profilePlugins = false }) {
  const root = resolve(projectRoot), all = flatten(entries)
  const patches = []
  const retiredIds = new Set(['workflow-jev-center', 'workflow-agent-monitor', 'workflow-project-coordination',
    'preset-deepseekbot', 'matt-skills-board', 'matt-panel-tools', 'workflow-delivery-inventory',
    'workflow-desktop-bridge', 'workflow-browser-harness', 'workflow-browser-harness-skills',
    'mattpocock-skills-zh', 'dsh-workflow-skills'])
  const retired = row => retiredIds.has(row.id) || /^(?:@botharness\/|(?:deepseekbot|dsh-workflow(?:-matt-panel|-browser-harness)?)(?:\/|$))/.test(row.name ?? '')
  const disabledModule = name => blocksPackageMutation(name, profilePlugins)
    || isUnavailablePluginModule(name, { billionContextDelivered })
  const addressable = (row, purpose = 'Managed readonly package policy') => {
    if (typeof row.id !== 'string' || !row.id || all.filter(item => item.id === row.id).length !== 1) {
      throw new Error(`${purpose} requires an unambiguous entry id`)
    }
  }
  const gitAccountAdapters = new Map([
    ['@deepseek-ai/dsh-bash-sandbox', 'station-gh-bash.mjs'],
    ['@deepseek-ai/dsh-subprocess-local', 'station-gh-subprocess.mjs'],
  ])
  for (const row of all.filter(row => gitAccountAdapters.has(row.name) && row.disabled !== true)) {
    addressable(row, 'Station GitHub account injection')
    const parent = all.find(item => item.group && Array.isArray(item.config) && item.config.includes(row))
    if (parent) addressable(parent, 'Station GitHub account injection')
    const id = `station-gh-${row.id}`
    if (all.some(item => item.id === id)) throw new Error(`Project entry conflicts: ${id}`)
    patches.push({ id: row.id, disabled: true }, {
      ...(parent && { id: parent.id }),
      insert: [{ ...row, id, name: join(root, 'macos-launcher/runtime', gitAccountAdapters.get(row.name)) }],
    })
  }
  for (const row of all.filter(row => disabledModule(row.name) || retired(row))) {
    addressable(row)
    patches.push({ id: row.id, disabled: true })
  }
  if (profilePlugins) {
    for (const row of all.filter(row => row.name === 'dshmarket' && row.disabled !== true)) {
      addressable(row)
      // Station serves the desktop profile through Web. The market must use the Host manager for that profile.
      patches.push({ id: row.id, config: { ...structuredClone(row.config ?? {}), profile: 'desktop' } })
    }
  }
  const readonlyPreset = rows => {
    let changed = false
    const result = rows.map(row => {
      if ((disabledModule(row?.name) || row && retired(row)) && row.disabled !== true) {
        changed = true
        return { ...row, disabled: true }
      }
      if (row?.group && Array.isArray(row.config)) {
        const nested = readonlyPreset(row.config)
        if (nested.changed) { changed = true; return { ...row, config: nested.rows } }
      }
      return row
    })
    return { changed, rows: result }
  }
  for (const row of all.filter(row => row.name === '@deepseek-ai/dsh-agent-preset')) {
    if (!Array.isArray(row.config?.plugins)) throw new Error('Managed readonly package policy cannot read the agent preset composition')
    const preset = readonlyPreset(row.config.plugins)
    if (preset.changed) {
      addressable(row)
      patches.push({ id: row.id, config: { ...row.config, plugins: preset.rows } })
    }
  }
  // The supervisor receives the official authenticated URL through its private
  // host log, even when the saved profile suppresses interactive URL printing.
  for (const row of all.filter(row => row.name === '@deepseek-ai/dsh-web-app' && row.disabled !== true)) {
    patches.push({ id: row.id, config: { ...structuredClone(row.config ?? {}), printUrl: true } })
  }
  const mcpEntries = JSON.parse(readFileSync(join(root, 'project-mcp.json'), 'utf8'))
  const definitions = [
    { id: 'station-github-account', name: join(root, 'macos-launcher/runtime/station-github-account.mjs') },
    { id: 'dsh-workflow-gh-account', name: '@deepseek-ai/dsh-skill-filesystem', config: { providerName: 'dsh-workflow-gh-account', includeDefaultRoots: false, customSkillDirs: [join(root, 'skills')] } },
    ...mcpEntries.filter(row => !all.some(item => item.name === row.name && item.config?.serverName === row.config.serverName)),
  ]
  const missing = []
  for (const row of definitions) {
    const matches = all.filter(item => item.id === row.id)
    if (matches.length > 1 || matches.some(item => item.group)) throw new Error(`Project entry conflicts: ${row.id}`)
    if (!matches.length) missing.push(row)
    else if (matches[0].name !== (row.name.startsWith('/') ? pathToFileURL(row.name).href : row.name) && matches[0].name !== row.name) throw new Error(`Persist the project entry name before composition: ${row.id}`)
  }
  if (missing.length) patches.push({ insert: missing })
  return patches
}
