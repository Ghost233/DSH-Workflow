import SandboxBashExecutor from '@deepseek-ai/dsh-bash-sandbox'

/** Select the session repository's gh profile for the built-in Bash tool. */
export default class StationGhBashExecutor extends SandboxBashExecutor {
  static inject = [...SandboxBashExecutor.inject, 'agents', 'stationGitHubAccount']

  resolve(request) {
    const sessionId = request.dshEnv?.DSH_SESSION_ID
    if (request.dshEnv?.DSH_SHELL !== '1' || !sessionId) return super.resolve(request)
    const directory = this.ctx.agents.get(sessionId)?.session.header.cwd
    const env = this.ctx.stationGitHubAccount.environment(directory, request.env)
    return super.resolve(env === request.env ? request : { ...request, env })
  }
}
