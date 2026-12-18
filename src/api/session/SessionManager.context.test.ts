import jwt from 'jsonwebtoken'
import { mkdtempSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { AuthProviderBase } from '../../lib/auth/AuthProviders'
import { resolveContextOverride } from './ContextOverride'
import { withFileLock } from './fileLock'
import { SessionManager } from './SessionManager'
import { SessionsPersisterBase } from './SessionsPersister'
import { VTEXID } from '../clients/IOClients/external/VTEXID'

jest.mock('../clients/IOClients/external/VTEXID', () => ({
  VTEXID: { createClient: jest.fn(), invalidateBrowserAuthCookie: jest.fn() },
}))

jest.mock('../logger', () => ({
  __esModule: true,
  default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

const createClientMock = VTEXID.createClient as jest.MockedFunction<typeof VTEXID.createClient>

const signJwt = (expOffsetSeconds: number) =>
  jwt.sign({ sub: 'user@vtex.com', exp: Math.floor(Date.now() / 1000) + expOffsetSeconds }, 'test-secret')

const GLOBAL_SAVES = ['saveAccount', 'saveLastAccount', 'saveWorkspace', 'saveLastWorkspace', 'saveToken', 'saveLogin']

/** A persister holding a machine-wide session on `globalaccount/globalws` plus a per-account token cache. */
function createPersister(tokens: Record<string, string> = {}, overrides: Record<string, jest.Mock> = {}) {
  const cache = { ...tokens }
  const base = {
    clearData: jest.fn(),
    getAccount: jest.fn(() => 'globalaccount'),
    saveAccount: jest.fn(),
    getLastAccount: jest.fn(() => ''),
    saveLastAccount: jest.fn(),
    getWorkspace: jest.fn(() => 'globalws'),
    saveWorkspace: jest.fn(),
    getLastWorkspace: jest.fn(() => ''),
    saveLastWorkspace: jest.fn(),
    getToken: jest.fn(() => cache.globalaccount ?? ''),
    saveToken: jest.fn(),
    getLogin: jest.fn(() => ''),
    saveLogin: jest.fn(),
    getAccountToken: jest.fn((account: string) => cache[account] ?? ''),
    saveAccountToken: jest.fn((account: string, token: string) => {
      cache[account] = token
    }),
    getAccountRefreshToken: jest.fn((account: string) => cache[`${account}_refresh_token`] ?? ''),
    saveAccountRefreshToken: jest.fn((account: string, token: string) => {
      cache[`${account}_refresh_token`] = token
    }),
  }
  return ({ ...base, ...overrides } as unknown) as SessionsPersisterBase & Record<string, jest.Mock>
}

const expectGlobalSessionUntouched = (persister: Record<string, jest.Mock>) => {
  GLOBAL_SAVES.forEach(method => expect(persister[method]).not.toHaveBeenCalled())
}

const oauth = (login = jest.fn()) => ({ oauth: ({ login } as unknown) as AuthProviderBase })

const workspaceCreation = (result: string) => ({
  promptCreation: false,
  creator: jest.fn().mockResolvedValue(result),
  onError: jest.fn(),
})

describe('resolveContextOverride', () => {
  it('returns null when nothing is set', () => {
    expect(resolveContextOverride({})).toBeNull()
    expect(resolveContextOverride({ VTEX_ACCOUNT: '  ' })).toBeNull()
  })

  it('reads account, workspace and token', () => {
    expect(resolveContextOverride({ VTEX_ACCOUNT: 'acme', VTEX_WORKSPACE: 'taskx', VTEX_AUTH_TOKEN: 't' })).toEqual({
      account: 'acme',
      workspace: 'taskx',
      token: 't',
      source: 'VTEX_ACCOUNT, VTEX_WORKSPACE, VTEX_AUTH_TOKEN',
    })
  })

  it('ignores a token without an account', () => {
    expect(resolveContextOverride({ VTEX_WORKSPACE: 'taskx', VTEX_AUTH_TOKEN: 't' })).toEqual({
      account: undefined,
      workspace: 'taskx',
      token: undefined,
      source: 'VTEX_WORKSPACE',
    })
  })
})

describe('SessionManager with a pinned context', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    createClientMock.mockReturnValue({ refreshToken: jest.fn() } as any)
  })

  it('uses the pinned account and workspace with that account cached token', () => {
    const acmeToken = signJwt(3600)
    const persister = createPersister({ globalaccount: signJwt(3600), acme: acmeToken })
    const sm = new SessionManager({
      sessionsPersister: persister,
      authProviders: oauth(),
      contextOverride: { account: 'acme', workspace: 'taskx', source: 'VTEX_ACCOUNT, VTEX_WORKSPACE' },
    })

    expect(sm.account).toBe('acme')
    expect(sm.workspace).toBe('taskx')
    expect(sm.token).toBe(acmeToken)
    expect(sm.checkValidCredentials()).toBe(true)
  })

  it('defaults a pinned account to master instead of the machine-wide workspace', () => {
    const sm = new SessionManager({
      sessionsPersister: createPersister({ acme: signJwt(3600) }),
      authProviders: oauth(),
      contextOverride: { account: 'acme', source: 'VTEX_ACCOUNT' },
    })

    expect(sm.workspace).toBe('master')
  })

  it('two managers on the same files resolve different contexts', () => {
    const persister = createPersister({ acme: signJwt(3600), other: signJwt(3600) })
    const a = new SessionManager({
      sessionsPersister: persister,
      authProviders: oauth(),
      contextOverride: { account: 'acme', workspace: 'taskx', source: 'env' },
    })
    const b = new SessionManager({
      sessionsPersister: persister,
      authProviders: oauth(),
      contextOverride: { account: 'other', workspace: 'tasky', source: 'env' },
    })
    const unpinned = new SessionManager({ sessionsPersister: persister, authProviders: oauth(), contextOverride: null })

    expect([a.account, a.workspace]).toEqual(['acme', 'taskx'])
    expect([b.account, b.workspace]).toEqual(['other', 'tasky'])
    expect([unpinned.account, unpinned.workspace]).toEqual(['globalaccount', 'globalws'])
  })

  it('renews an expired token without touching the machine-wide session', async () => {
    const renewed = signJwt(7200)
    const persister = createPersister({ acme: signJwt(-3600), acme_refresh_token: 'stored-refresh' })
    const refreshToken = jest.fn().mockResolvedValue({ token: renewed, refreshToken: 'new-refresh' })
    createClientMock.mockReturnValue({ refreshToken } as any)
    const oauthLogin = jest.fn()
    const sm = new SessionManager({
      sessionsPersister: persister,
      authProviders: oauth(oauthLogin),
      contextOverride: { account: 'acme', workspace: 'taskx', source: 'env' },
    })
    expect(sm.checkValidCredentials()).toBe(false)

    await sm.login('acme', { workspaceCreation: workspaceCreation('exists') })

    expect(sm.token).toBe(renewed)
    expect(sm.workspace).toBe('taskx')
    expect(oauthLogin).not.toHaveBeenCalled()
    expect(persister.saveAccountToken).toHaveBeenCalledWith('acme', renewed)
    expectGlobalSessionUntouched(persister)
  })

  it('refuses to log into another account', async () => {
    const persister = createPersister({ acme: signJwt(3600) })
    const sm = new SessionManager({
      sessionsPersister: persister,
      authProviders: oauth(),
      contextOverride: { account: 'acme', workspace: 'taskx', source: 'VTEX_ACCOUNT, VTEX_WORKSPACE' },
    })

    await expect(sm.login('other', { workspaceCreation: workspaceCreation('exists') })).rejects.toMatchObject({
      message: expect.stringContaining('pinned to account acme'),
    })
    expectGlobalSessionUntouched(persister)
  })

  it('refuses to switch to another workspace', async () => {
    const persister = createPersister({ acme: signJwt(3600) })
    const sm = new SessionManager({
      sessionsPersister: persister,
      authProviders: oauth(),
      contextOverride: { account: 'acme', workspace: 'taskx', source: 'VTEX_ACCOUNT, VTEX_WORKSPACE' },
    })

    await expect(
      sm.workspaceSwitch({ targetWorkspace: 'tasky', workspaceCreation: workspaceCreation('exists') })
    ).rejects.toMatchObject({ message: expect.stringContaining('VTEX_WORKSPACE=tasky') })
    expect(sm.workspace).toBe('taskx')
    expectGlobalSessionUntouched(persister)
  })

  it('creates the pinned workspace when asked to use it', async () => {
    const persister = createPersister({ acme: signJwt(3600) })
    const creation = workspaceCreation('created')
    const sm = new SessionManager({
      sessionsPersister: persister,
      authProviders: oauth(),
      contextOverride: { account: 'acme', workspace: 'taskx', source: 'env' },
    })

    const result = await sm.workspaceSwitch({ targetWorkspace: 'taskx', workspaceCreation: creation })

    expect(result).toBe('created')
    expect(creation.creator).toHaveBeenCalledWith(
      expect.objectContaining({ targetWorkspace: 'taskx', clientContext: expect.objectContaining({ account: 'acme' }) })
    )
    expectGlobalSessionUntouched(persister)
  })

  it('uses VTEX_AUTH_TOKEN and rejects it when expired', async () => {
    const envToken = signJwt(3600)
    const ok = new SessionManager({
      sessionsPersister: createPersister(),
      authProviders: oauth(),
      contextOverride: { account: 'acme', token: envToken, source: 'env' },
    })
    expect(ok.token).toBe(envToken)
    expect(ok.checkValidCredentials()).toBe(true)

    const oauthLogin = jest.fn()
    const expired = new SessionManager({
      sessionsPersister: createPersister(),
      authProviders: oauth(oauthLogin),
      contextOverride: { account: 'acme', token: signJwt(-10), source: 'env' },
    })
    await expect(expired.login('acme', { workspaceCreation: workspaceCreation('exists') })).rejects.toMatchObject({
      message: expect.stringContaining('VTEX_AUTH_TOKEN'),
    })
    expect(oauthLogin).not.toHaveBeenCalled()
  })

  it('refuses to log out', async () => {
    const persister = createPersister({ acme: signJwt(3600) })
    const sm = new SessionManager({
      sessionsPersister: persister,
      authProviders: oauth(),
      contextOverride: { account: 'acme', source: 'VTEX_ACCOUNT' },
    })

    await expect(sm.logout()).rejects.toMatchObject({ message: expect.stringContaining('pinned') })
    expect(persister.clearData).not.toHaveBeenCalled()
  })

  it('refuses the setters that replace the machine-wide account and token', () => {
    const persister = createPersister({ acme: signJwt(3600) })
    const sm = new SessionManager({
      sessionsPersister: persister,
      authProviders: oauth(),
      contextOverride: { account: 'acme', source: 'VTEX_ACCOUNT' },
    })

    expect(() => sm.DEPRECATEDchangeAccount('other')).toThrow(/pinned/)
    expect(() => sm.DEPRECATEDchangeToken(signJwt(3600))).toThrow(/pinned/)
    expect(sm.account).toBe('acme')
    expectGlobalSessionUntouched(persister)
  })
})

describe('token renewal across processes', () => {
  beforeEach(() => jest.clearAllMocks())

  it('takes the token another process renewed while this one waited for the lock', async () => {
    const renewedElsewhere = signJwt(7200)
    const refreshToken = jest.fn()
    createClientMock.mockReturnValue({ refreshToken } as any)
    const persister = createPersister({ acme: signJwt(-3600), acme_refresh_token: 'old-refresh' })
    // While "waiting" for the lock, another process renews and stores new tokens.
    persister.withAccountTokenLock = jest.fn(async (_account: string, fn: () => Promise<boolean>) => {
      persister.saveAccountToken('acme', renewedElsewhere)
      persister.saveAccountRefreshToken('acme', 'new-refresh')
      return fn()
    }) as any
    const sm = new SessionManager({
      sessionsPersister: persister,
      authProviders: oauth(),
      contextOverride: { account: 'acme', source: 'env' },
    })

    await sm.login('acme', { workspaceCreation: workspaceCreation('exists') })

    expect(refreshToken).not.toHaveBeenCalled()
    expect(sm.token).toBe(renewedElsewhere)
  })

  it('withFileLock runs holders one at a time and releases the lock', async () => {
    const lockPath = join(mkdtempSync(join(tmpdir(), 'vtex-lock-')), 'refresh.lock')
    const events: string[] = []
    const holder = (name: string) =>
      withFileLock(
        lockPath,
        async () => {
          events.push(`${name}:start`)
          await new Promise(resolve => setTimeout(resolve, 60))
          events.push(`${name}:end`)
        },
        { pollMs: 5 }
      )

    await Promise.all([holder('a'), holder('b')])

    expect(events).toEqual(['a:start', 'a:end', 'b:start', 'b:end'])
    expect(existsSync(lockPath)).toBe(false)
  })
})
