import { AuthProviderBase, AuthProviders } from '../../lib/auth/AuthProviders'
import { Token } from '../../lib/auth/Token'
import { VTEXID } from '../clients/IOClients/external/VTEXID'
import { ErrorKinds } from '../error/ErrorKinds'
import { ErrorReport } from '../error/ErrorReport'
import { createFlowIssueError } from '../error/utils'
import logger from '../logger'
import { ContextOverride, resolveContextOverride } from './ContextOverride'
import { SessionsPersister, SessionsPersisterBase } from './SessionsPersister'
import { WorkspaceCreateResult, WorkspaceCreator } from './WorkspaceCreator'

interface WorkspaceCreation {
  production?: boolean
  promptCreation: boolean
  creator: WorkspaceCreator
  onError: (targetWorkspace: string, err: Error | any) => void
}

export interface LoginInput {
  targetWorkspace?: string
  authMethod?: string
  useCachedToken?: boolean
  workspaceCreation: WorkspaceCreation
}

export interface WorkspaceSwitchInput {
  targetWorkspace: string
  workspaceCreation: WorkspaceCreation
}

interface WorkspaceSwitchMasterInput {
  targetWorkspace: 'master'
}

export type WorkspaceSwitchResult = WorkspaceCreateResult | 'not-changed'

function isWorkspaceSwitchMaster(
  el: WorkspaceSwitchInput | WorkspaceSwitchMasterInput
): el is WorkspaceSwitchMasterInput {
  return el.targetWorkspace === 'master'
}

export interface ISessionManager {
  account: string
  token: string
  tokenObj: Token
  workspace: string
  userLogged: string
  lastUsedAccount: string
  lastUsedWorkspace: string
  pinnedContext?: ContextOverride | null
  checkValidCredentials: () => boolean
  checkAndGetToken: (exitOnInvalid?: boolean) => string
  login: (newAccount: string, opts: LoginInput) => Promise<void>
  logout: (logoutOptions?: LogoutOptions) => Promise<void>
  workspaceSwitch: (input: WorkspaceSwitchInput) => Promise<WorkspaceSwitchResult>
}

interface SessionManagerArguments {
  sessionsPersister: SessionsPersisterBase
  authProviders: Record<string, AuthProviderBase>
  /** Defaults to what the environment variables say. Pass null to ignore them. */
  contextOverride?: ContextOverride | null
}

interface SessionState {
  account: string
  tokenObj: Token
  workspace: string
  lastAccount: string
  lastWorkspace: string
}

interface LogoutOptions {
  /**
   * Open browser on URL to invalidate browser's auth cookie on the current account
   * @default false
   */
  invalidateBrowserAuthCookie: boolean
}

export class SessionManager implements ISessionManager {
  private static singleton: SessionManager

  public static getSingleton(): SessionManager {
    if (SessionManager.singleton) {
      return SessionManager.singleton
    }

    const sessionsPersister = SessionsPersister.getSingleton()
    const authProviders = AuthProviders.getAuthProviders()
    SessionManager.singleton = new SessionManager({ sessionsPersister, authProviders })
    return SessionManager.singleton
  }

  private state: SessionState

  private sessionPersister: SessionManagerArguments['sessionsPersister']
  private authProviders: SessionManagerArguments['authProviders']

  private pinned: ContextOverride | null

  constructor({ sessionsPersister, authProviders, contextOverride }: SessionManagerArguments) {
    this.sessionPersister = sessionsPersister
    this.authProviders = authProviders
    this.pinned = contextOverride === undefined ? resolveContextOverride() : contextOverride

    const pinned = this.pinned
    const account = pinned?.account ?? this.sessionPersister.getAccount()
    // A pinned account never inherits the machine-wide workspace: that one belongs to another account.
    const workspace = pinned?.workspace ?? (pinned?.account ? 'master' : this.sessionPersister.getWorkspace())
    const token = pinned?.account
      ? pinned.token ?? this.sessionPersister.getAccountToken(account)
      : this.sessionPersister.getToken()

    this.state = {
      account,
      lastAccount: this.sessionPersister.getLastAccount(),
      workspace,
      lastWorkspace: this.sessionPersister.getLastWorkspace(),
      tokenObj: new Token(token),
    }
  }

  /** The per-process context override in effect, or null when the machine-wide session is used. */
  get pinnedContext() {
    return this.pinned
  }

  get account() {
    return this.state.account
  }

  get token() {
    return this.state.tokenObj.token
  }

  get tokenObj() {
    return this.state.tokenObj
  }

  get workspace() {
    return this.state.workspace
  }

  get userLogged() {
    return this.state.tokenObj.login
  }

  get lastUsedAccount() {
    return this.state.lastAccount
  }

  get lastUsedWorkspace() {
    return this.state.lastWorkspace
  }

  public checkAndGetToken(exitOnInvalid = false) {
    if (this.state.tokenObj.isValid()) {
      return this.state.tokenObj.token
    }

    const errMsg = 'Auth token is invalid or expired.'

    if (exitOnInvalid) {
      logger.error(errMsg)
      process.exit(1)
    }

    throw ErrorReport.create({
      kind: ErrorKinds.INVALID_OR_EXPIRED_TOKEN_ERROR,
      originalError: new Error(errMsg),
    })
  }

  public async login(
    newAccount: string,
    { targetWorkspace = 'master', authMethod = 'oauth', useCachedToken = true, workspaceCreation }: LoginInput
  ) {
    if (this.pinned) {
      await this.pinnedLogin(newAccount, authMethod)
      return
    }

    if (this.account !== newAccount) {
      this.state.lastAccount = this.account
      this.state.lastWorkspace = null
    }

    const usedCached = useCachedToken && this.tryCachedToken(newAccount)
    const refreshed = !usedCached && (await this.tryRefreshToken(newAccount))
    if (!usedCached && !refreshed) await this.authProviderLogin(authMethod, newAccount)

    this.state.account = newAccount
    this.state.workspace = 'master'
    this.saveState()
    await this.workspaceSwitch({ targetWorkspace, workspaceCreation })
  }

  /**
   * With a pinned context, logging in only guarantees a valid token for the
   * pinned account. It never moves the machine-wide account or workspace.
   */
  private async pinnedLogin(newAccount: string, authMethod: string) {
    if (newAccount !== this.account) {
      throw createFlowIssueError(
        `The context is pinned to account ${this.account} by ${this.pinned.source}. ` +
          `Unset it to log into ${newAccount}, or run the command with VTEX_ACCOUNT=${newAccount}.`
      )
    }

    if (this.pinned.token) {
      if (this.state.tokenObj.isValid()) return
      throw createFlowIssueError('The token in VTEX_AUTH_TOKEN is invalid or expired.')
    }

    // Always look at the cache first: another process may have just renewed the token.
    if (this.tryCachedToken(newAccount)) return
    if (await this.tryRefreshToken(newAccount)) return
    await this.authProviderLogin(authMethod, newAccount)
  }

  public async logout(logoutOptions?: LogoutOptions) {
    if (this.pinned) {
      throw createFlowIssueError(
        `The context is pinned by ${this.pinned.source}. Unset it to log out of the machine-wide session.`
      )
    }

    const opts: LogoutOptions = { invalidateBrowserAuthCookie: false, ...logoutOptions }
    if (this.token) {
      await this.invalidateTokens(opts)
    }

    this.sessionPersister.clearData()
  }

  public checkValidCredentials(): boolean {
    return this.tokenObj.isValid() && !!this.state.account && !!this.state.workspace
  }

  public async workspaceSwitch(
    input: WorkspaceSwitchInput | WorkspaceSwitchMasterInput
  ): Promise<WorkspaceSwitchResult> {
    const { targetWorkspace } = input
    if (this.pinned) {
      return this.pinnedWorkspaceSwitch(input)
    }

    if (this.state.workspace === targetWorkspace) {
      return 'not-changed'
    }

    let result: WorkspaceCreateResult
    if (!isWorkspaceSwitchMaster(input)) {
      try {
        result = await input.workspaceCreation.creator({
          targetWorkspace,
          productionWorkspace: input.workspaceCreation.production,
          promptCreation: input.workspaceCreation.promptCreation,
          logIfAlreadyExists: false,
          clientContext: {
            account: this.account,
            token: this.token,
            workspace: this.workspace,
          },
        })
      } catch (err) {
        input.workspaceCreation.onError(targetWorkspace, err)
        result = 'error'
      }
    } else {
      result = 'exists'
    }

    if (result === 'created' || result === 'exists') {
      this.state.lastWorkspace = this.state.workspace
      this.state.workspace = targetWorkspace
      this.saveWorkspaceData()
    }

    return result
  }

  /**
   * With a pinned context the workspace cannot change. Asking for the pinned
   * workspace itself is allowed and makes sure it exists, so a process can
   * create the workspace it was pinned to.
   */
  private async pinnedWorkspaceSwitch(
    input: WorkspaceSwitchInput | WorkspaceSwitchMasterInput
  ): Promise<WorkspaceSwitchResult> {
    const { targetWorkspace } = input
    if (targetWorkspace !== this.state.workspace) {
      throw createFlowIssueError(
        `The context is pinned to ${this.account}/${this.workspace} by ${this.pinned.source}. ` +
          `To use workspace ${targetWorkspace}, run the command with VTEX_WORKSPACE=${targetWorkspace}.`
      )
    }

    if (isWorkspaceSwitchMaster(input)) {
      return 'not-changed'
    }

    try {
      const result = await input.workspaceCreation.creator({
        targetWorkspace,
        productionWorkspace: input.workspaceCreation.production,
        promptCreation: input.workspaceCreation.promptCreation,
        logIfAlreadyExists: false,
        clientContext: { account: this.account, token: this.token, workspace: 'master' },
      })
      return result === 'exists' ? 'not-changed' : result
    } catch (err) {
      input.workspaceCreation.onError(targetWorkspace, err)
      return 'error'
    }
  }

  /* This should not be used - implement another login method instead */
  public DEPRECATEDchangeAccount(account: string) {
    this.refuseSessionRewriteWhenPinned()
    this.state.lastAccount = this.state.account
    this.state.account = account
    this.saveState()
  }

  /* This should not be used - implement another login method instead */
  public DEPRECATEDchangeToken(token: string) {
    this.refuseSessionRewriteWhenPinned()
    this.state.tokenObj = new Token(token)
    this.saveState()
  }

  /**
   * Commands such as `vtex support` replace the account and the token of the
   * machine-wide session. A pinned process never writes that session, so the
   * change would be lost when the process exits. Fail before it happens.
   */
  private refuseSessionRewriteWhenPinned() {
    if (!this.pinned) return
    throw createFlowIssueError(
      `The context is pinned to ${this.account}/${this.workspace} by ${this.pinned.source}. ` +
        `This command replaces the machine-wide session. Unset ${this.pinned.source} to run it.`
    )
  }

  private saveState() {
    if (this.pinned) return
    this.saveAccountData()
    this.saveWorkspaceData()
    this.sessionPersister.saveLogin(this.state.tokenObj.login)
    this.sessionPersister.saveToken(this.state.tokenObj.token)
  }

  private saveWorkspaceData() {
    if (this.pinned) return
    this.sessionPersister.saveWorkspace(this.state.workspace)
    this.sessionPersister.saveLastWorkspace(this.state.lastWorkspace)
  }

  private saveAccountData() {
    if (this.pinned) return
    this.sessionPersister.saveAccount(this.state.account)
    this.sessionPersister.saveLastAccount(this.state.lastAccount)
  }

  private async tryRefreshToken(account: string): Promise<boolean> {
    const seenRefreshToken = this.sessionPersister.getAccountRefreshToken(account)
    if (!seenRefreshToken) {
      return false
    }

    const refresh = () => this.refreshUnderLock(account, seenRefreshToken)
    return this.sessionPersister.withAccountTokenLock
      ? this.sessionPersister.withAccountTokenLock(account, refresh)
      : refresh()
  }

  private async refreshUnderLock(account: string, seenRefreshToken: string): Promise<boolean> {
    // A refresh token is single use. If it changed while this process waited for
    // the lock, another process already renewed: take its token instead of
    // spending a refresh token that no longer works.
    const storedRefreshToken = this.sessionPersister.getAccountRefreshToken(account)
    if (storedRefreshToken !== seenRefreshToken && this.tryCachedToken(account)) {
      return true
    }

    try {
      const vtexId = VTEXID.createClient({ account })
      const { token, refreshToken } = await vtexId.refreshToken(storedRefreshToken)
      this.saveTokens(account, token, refreshToken)
      return true
    } catch (err) {
      logger.debug(`Refresh token failed, falling back to OAuth: ${(err as Error).message}`)
      return false
    }
  }

  private tryCachedToken(account: string): boolean {
    const cachedToken = new Token(this.sessionPersister.getAccountToken(account))
    if (cachedToken.isValid()) {
      this.state.tokenObj = cachedToken
      return true
    }
    return false
  }

  private async authProviderLogin(authMethod: string, account: string): Promise<void> {
    // Tokens are scoped by workspace - logging into master will grant cacheability
    const { token, refreshToken } = await this.authProviders[authMethod].login(account, 'master')
    this.saveTokens(account, token, refreshToken)
  }

  private saveTokens(account: string, token: string, refreshToken?: string): void {
    this.state.tokenObj = new Token(token)
    this.sessionPersister.saveAccountToken(account, token)
    if (refreshToken) {
      this.sessionPersister.saveAccountRefreshToken(account, refreshToken)
    }
  }

  private async invalidateTokens({ invalidateBrowserAuthCookie }: LogoutOptions) {
    const vtexId = VTEXID.createClient()
    try {
      await vtexId.invalidateToolbeltToken(this.token)
      logger.info('Invalidated local token')
    } catch (err) {
      const errReport = ErrorReport.createAndMaybeRegisterOnTelemetry({ originalError: err as Error })
      logger.error('Unable to invalidate local token')
      errReport.logErrorForUser({
        coreLogLevelDefault: 'debug',
        logLevels: { core: { errorMessage: 'error', errorId: 'error' } },
      })
      return
    }

    if (invalidateBrowserAuthCookie && this.account) {
      VTEXID.invalidateBrowserAuthCookie(this.account)
    }
  }
}
