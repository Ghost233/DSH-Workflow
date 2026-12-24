import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

const loginPattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/

// Only a missing declaration permits inheritance from a linked worktree's main checkout.
function readLine(path, limit) {
  let file
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    if (!fstatSync(file).isFile()) return null
    const buffer = Buffer.alloc(limit)
    const length = readSync(file, buffer, 0, limit, 0)
    if (length === limit) return null
    return buffer.toString('utf8', 0, length).replace(/\r?\n$/, '')
  } catch (error) {
    return error.code === 'ENOENT' ? undefined : null
  } finally {
    if (file !== undefined) closeSync(file)
  }
}

export function environment(directory, env) {
  if (!directory || !isAbsolute(directory)) return env
  let login = readLine(join(directory, '.ghswitch'), 128)
  if (login === undefined) {
    const link = readLine(join(directory, '.git'), 4096)
    const main = link?.match(/^gitdir: (.+)\/\.git\/worktrees\/[^/]+$/)?.[1]
    if (main) login = readLine(resolve(directory, main, '.ghswitch'), 128)
  }
  if (!login || !loginPattern.test(login)) return env
  const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
  const profile = resolve(configHome, 'gh-profiles', login)
  return { ...env, GH_CONFIG_DIR: profile, GH_TOKEN: '', GITHUB_TOKEN: '' }
}

export const name = 'station-github-account'

export function apply(ctx) {
  ctx.provide('stationGitHubAccount', { environment })
}
