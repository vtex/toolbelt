import { createRegistryClient } from './Registry'

const createClientWithFakeHttp = () => {
  const client = createRegistryClient({ account: 'acme', authToken: 'token' })
  const patch = jest.fn()
  ;(client as any).http = { patch }

  return { client, patch }
}

describe('createRegistryClient().validateApp', () => {
  it('sends the query string passed by the deploy plugin', async () => {
    const { client, patch } = createClientWithFakeHttp()

    await (client.validateApp as any)('acme.app', '1.0.0', { name: 'ignoreWaitPeriod', value: true })

    expect(patch).toHaveBeenCalledWith(
      '/registry/acme.app/1.0.0',
      { patchState: 'validate' },
      expect.objectContaining({ params: { ignoreWaitPeriod: true } })
    )
  })

  it('sends no query string when there is no third argument', async () => {
    const { client, patch } = createClientWithFakeHttp()

    await client.validateApp('acme.app', '1.0.0')

    expect(patch.mock.calls[0][2].params).toBeUndefined()
  })
})
