import { environment } from './station-github-account.mjs'

export const name = 'dsh-station-github-account'
export const inject = ['stationGitHubAccount']

export function apply(ctx) {
  const account = ctx.stationGitHubAccount
  const previous = account.environment
  ctx.effect(() => {
    account.environment = environment
    return () => {
      if (account.environment === environment) account.environment = previous
    }
  })
}
