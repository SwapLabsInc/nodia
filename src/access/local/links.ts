import { retryDelay } from '../protocol/limits'
import type { Identity } from '../protocol/keys'
import type { Pipe } from '../protocol/pipe'
import { connectRelay, type RelayLink } from '../protocol/relay-client'
import type { Bodies, Endpoint, Route } from '../protocol/schema'

type Dialled = { route: Endpoint; link?: RelayLink; attempt: number; stopped: boolean }
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
export const ticketOf = (route: Route) => JSON.parse(route.ticket.body) as Bodies['route-ticket']
export const routeOf = (route: Route) => ticketOf(route).route

// Keeps a host registered on every route it was given, for as long as it runs.
export class Links {
  private routes = new Map<string, Dialled>()
  constructor(
    private me: Identity,
    private incoming: (pipe: Pipe) => void,
    private connected: () => void
  ) {}

  live(): RelayLink[] {
    return [...this.routes.values()].flatMap((d) => d.link ?? [])
  }
  get total() {
    return this.routes.size
  }
  set(routes: Endpoint[]) {
    const wanted = new Map(routes.map((r) => [r.relay + ' ' + routeOf(r), r]))
    for (const [id, dialled] of this.routes)
      if (!wanted.has(id)) {
        this.stop(dialled)
        this.routes.delete(id)
      }
    for (const [id, route] of wanted) {
      const existing = this.routes.get(id)
      if (!existing) {
        const dialled: Dialled = { route, attempt: 0, stopped: false }
        this.routes.set(id, dialled)
        void this.keep(dialled)
      } else if (JSON.stringify(existing.route) !== JSON.stringify(route)) {
        existing.route = route
        existing.link?.renew(route.ticket, route.denials)
      }
    }
  }
  private async keep(dialled: Dialled) {
    while (!dialled.stopped) {
      try {
        const { relay, ticket, denials } = dialled.route
        const link = await connectRelay({
          url: relay,
          identity: this.me,
          ticket,
          denials,
          incoming: this.incoming
        })
        const closed = Promise.withResolvers<void>()
        link.onclose = () => closed.resolve()
        if (dialled.stopped || link.reason !== undefined) link.close()
        else {
          dialled.link = link
          dialled.attempt = 0
          this.connected()
          await closed.promise
        }
        dialled.link = undefined
      } catch {
        dialled.attempt++
      }
      if (!dialled.stopped) await pause(retryDelay(dialled.attempt))
    }
  }
  private stop(dialled: Dialled) {
    dialled.stopped = true
    dialled.link?.close()
  }
  // Drops every connection. Each one is dialled again from the start.
  reconnect(reason: string) {
    for (const link of this.live()) link.close(reason)
  }
  close() {
    for (const dialled of this.routes.values()) this.stop(dialled)
    this.routes.clear()
  }
}
