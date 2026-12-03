import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'

/** Apply the session repository's gh profile to new user and agent terminals. */
export default class StationGhSubprocess extends LocalSubprocessRuntime {
  static inject = [...(LocalSubprocessRuntime.inject ?? []), 'stationGitHubAccount']

  spawnTerminal(spec) {
    const sessionId = spec.env?.DSH_SESSION_ID
    if (!sessionId) return super.spawnTerminal(spec)
    const directory = this.ctx.get('agents')?.get(sessionId)?.session.header.cwd
    const env = this.ctx.stationGitHubAccount.environment(directory, spec.env)
    return super.spawnTerminal(env === spec.env ? spec : { ...spec, env })
  }
}
