import type { Route } from '../protocol/schema'
import { sign } from '../protocol/signed'
import type { Routing, State } from './state'

export async function ticketsFor(
  peer: string,
  role: 'device' | 'node' | 'authority' | 'owner',
  relay: string | undefined,
  routing: Routing[],
  state: State,
  expiresAt: number
): Promise<Route[]> {
  return Promise.all(
    routing.map(async ({ me, route }) => ({
      relay,
      ticket: await sign(
        'route-ticket',
        { route, peer, role, issuedAt: Date.now(), expiresAt },
        me
      ),
      denials:
        role === 'device' || !state.revoked.length
          ? undefined
          : await sign(
              'route-denials',
              { route, revision: state.denials, peers: state.revoked.map((r) => r.key) },
              me
            )
    }))
  )
}
