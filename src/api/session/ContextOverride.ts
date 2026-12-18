/**
 * Context pinned for this process only. When present, the account and
 * workspace come from here instead of the machine-wide session files, and
 * nothing the process does may rewrite those files.
 */
export interface ContextOverride {
  account?: string
  workspace?: string
  token?: string
  /** Where the override came from, for messages (e.g. "VTEX_ACCOUNT, VTEX_WORKSPACE") */
  source: string
}

export const ContextEnvVars = {
  ACCOUNT: 'VTEX_ACCOUNT',
  WORKSPACE: 'VTEX_WORKSPACE',
  TOKEN: 'VTEX_AUTH_TOKEN',
} as const

const read = (env: NodeJS.ProcessEnv, name: string) => {
  const value = env[name]?.trim()
  return value || undefined
}

export function resolveContextOverride(env: NodeJS.ProcessEnv = process.env): ContextOverride | null {
  const account = read(env, ContextEnvVars.ACCOUNT)
  const workspace = read(env, ContextEnvVars.WORKSPACE)
  // A token only makes sense for a known account: without VTEX_ACCOUNT it is ignored.
  const token = account ? read(env, ContextEnvVars.TOKEN) : undefined

  if (!account && !workspace) {
    return null
  }

  const source = [
    account && ContextEnvVars.ACCOUNT,
    workspace && ContextEnvVars.WORKSPACE,
    token && ContextEnvVars.TOKEN,
  ]
    .filter(Boolean)
    .join(', ')

  return { account, workspace, token, source }
}
