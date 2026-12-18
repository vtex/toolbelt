import workspaceUse from './use'
import { workspaceExists } from './create'
import log from '../../logger'
import { SessionManager } from '../../session/SessionManager'

jest.mock('../../logger', () => ({
  __esModule: true,
  default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

jest.mock('../../clients/IOClients/infra/Workspaces', () => ({ createWorkspacesClient: jest.fn(() => ({})) }))

jest.mock('./create', () => ({
  handleErrorCreatingWorkspace: jest.fn(),
  workspaceCreator: jest.fn(),
  workspaceExists: jest.fn(),
}))

jest.mock('./reset', () => ({ __esModule: true, default: jest.fn() }))

jest.mock('../../session/SessionManager', () => ({ SessionManager: { getSingleton: jest.fn() } }))

const existsMock = workspaceExists as jest.MockedFunction<typeof workspaceExists>
const getSingleton = SessionManager.getSingleton as jest.Mock

const session = (pinned: boolean, workspace: string) => {
  const sm = {
    account: 'acme',
    workspace,
    token: 'token',
    pinnedContext: pinned ? { account: 'acme', workspace, source: 'VTEX_ACCOUNT, VTEX_WORKSPACE' } : null,
    workspaceSwitch: jest.fn(async () => 'changed'),
  }
  getSingleton.mockReturnValue(sm)
  return sm
}

describe('workspaceUse with a pinned context', () => {
  beforeEach(() => jest.clearAllMocks())

  it('warns and stops when the pinned workspace was removed and the caller moves to master', async () => {
    const sm = session(true, 'feature')
    existsMock.mockResolvedValue(false)

    await workspaceUse('master')

    expect(sm.workspaceSwitch).not.toHaveBeenCalled()
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('no longer exists'))
  })

  it('leaves the refusal to the session when the pinned workspace still exists', async () => {
    const sm = session(true, 'feature')
    existsMock.mockResolvedValue(true)

    await workspaceUse('master')

    expect(sm.workspaceSwitch).toHaveBeenCalledWith(expect.objectContaining({ targetWorkspace: 'master' }))
  })

  it('does not look the workspace up without a pinned context', async () => {
    const sm = session(false, 'feature')

    await workspaceUse('master')

    expect(existsMock).not.toHaveBeenCalled()
    expect(sm.workspaceSwitch).toHaveBeenCalled()
  })
})
