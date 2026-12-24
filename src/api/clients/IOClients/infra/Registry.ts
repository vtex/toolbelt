import { InstanceOptions, IOContext, Registry, RequestTracingConfig } from '@vtex/api'
import { IOClientFactory } from '../IOClientFactory'

interface AppQueryString {
  name: string
  value: unknown
}

export class ToolbeltRegistry extends Registry {
  // @vtex/api 7.x turned validateApp's 3rd argument into tracingConfig, but
  // @vtex/cli-plugin-deploy still passes the query string there (`deploy --force`).
  public validateApp = (app: string, version: string, options?: RequestTracingConfig | AppQueryString) => {
    const metric = 'registry-validate'
    const query = options && 'name' in options ? options : undefined
    const tracingConfig = options && 'tracing' in options ? options : undefined

    return this.http.patch(
      `/registry/${app}/${version}`,
      { patchState: 'validate' },
      {
        metric,
        params: query && { [query.name]: query.value },
        tracing: { requestSpanNameSuffix: metric, ...tracingConfig?.tracing },
      }
    )
  }
}

export const createRegistryClient = (
  customContext: Partial<IOContext> = {},
  customOptions: Partial<InstanceOptions> = {}
) => {
  return IOClientFactory.createClient<ToolbeltRegistry>(ToolbeltRegistry, customContext, customOptions)
}
