import { createFlowIssueError } from '../../error/utils'
import { SessionManager } from '../../session/SessionManager'
import log from '../../logger'
import { handleErrorCreatingWorkspace, workspaceCreator, workspaceExists } from './create'
import { createWorkspacesClient } from '../../clients/IOClients/infra/Workspaces'
import workspaceReset from './reset'
import { Messages } from '../../../lib/constants/Messages'

interface WorkspaceUseOptions {
  production: boolean
  reset: boolean
}

export default async (name: string, options?: WorkspaceUseOptions) => {
  const session = SessionManager.getSingleton()
  const production = options?.production
  const reset = options?.reset ?? false

  if (name === '-') {
    name = session.lastUsedWorkspace
    if (name == null) {
      throw createFlowIssueError('No last used workspace was found')
    }
  }

  if (await leftPinnedWorkspaceBehind(session, name)) {
    return
  }

  const result = await session.workspaceSwitch({
    targetWorkspace: name,
    workspaceCreation: {
      production,
      promptCreation: true,
      creator: workspaceCreator,
      onError: handleErrorCreatingWorkspace,
    },
  })

  if (reset && result !== 'created') {
    await workspaceReset(name, { production })
  }

  const { account, workspace } = session
  log.info(Messages.USE_SUCCESS(workspace, account))
}

/**
 * `vtex workspace promote` and `vtex workspace delete --force` remove the
 * current workspace and then move to master. A pinned process cannot move, so
 * when the pinned workspace is gone it warns and stops here, and the command
 * that removed it still exits with success. A pinned workspace that still
 * exists goes on to the usual refusal in SessionManager.
 */
const leftPinnedWorkspaceBehind = async (session: SessionManager, target: string) => {
  const pinned = session.pinnedContext
  if (!pinned || target !== 'master' || session.workspace === 'master') {
    return false
  }

  const { account, workspace, token } = session
  const workspaces = createWorkspacesClient({ account, workspace: 'master', authToken: token })
  if (await workspaceExists(account, workspace, workspaces)) {
    return false
  }

  log.warn(
    `Workspace ${workspace} no longer exists and ${pinned.source} still points to it. ` +
      `Set VTEX_WORKSPACE=master, or another workspace, for the next commands.`
  )
  return true
}
