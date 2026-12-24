import { environment } from './station-github-account.mjs'

export const name = 'dsh-station-github-account'
export const inject = ['agents', 'shell', 'subprocess']

// Restore the exact own property (or reveal the original prototype method) on unload.
function replace(ctx, service, key, value) {
  const original = Object.getOwnPropertyDescriptor(service, key)
  ctx.effect(() => {
    service[key] = value
    return () => {
      if (Object.getOwnPropertyDescriptor(service, key)?.value !== value) return
      if (original) Object.defineProperty(service, key, original)
      else delete service[key]
    }
  })
}

export function apply(ctx) {
  // Older Station versions already route both entry points through this service.
  const builtin = ctx.get('stationGitHubAccount')
  if (builtin) {
    replace(ctx, builtin, 'environment', environment)
    return
  }
  ctx.provide('stationGitHubAccount', { environment })
  function injectAccount(request, sessionId) {
    if (!sessionId) return request
    const cwd = ctx.agents.get(sessionId)?.session.header.cwd
    const env = environment(cwd, request.env)
    return env === request.env ? request : { ...request, env }
  }
  const { shell, subprocess } = ctx
  const resolve = shell.resolve
  const spawnTerminal = subprocess.spawnTerminal
  replace(ctx, shell, 'resolve', function (request) {
    const vars = request.dshEnv
    return resolve.call(this, vars?.DSH_SHELL === '1' ? injectAccount(request, vars.DSH_SESSION_ID) : request)
  })
  replace(ctx, subprocess, 'spawnTerminal', function (spec) {
    return spawnTerminal.call(this, injectAccount(spec, spec.env?.DSH_SESSION_ID))
  })
}
