import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { connect, type Channel } from '../protocol/channel'
import type { RelayLink } from '../protocol/relay-client'
import type { Pipe } from '../protocol/pipe'
import { AccessFault, type Params } from '../protocol/schema'
import type { HostInfo } from './host'
import type { LocalPeer } from '../local/peer'
import type { Replica } from './replica'
import { durable } from '../local/files'
import type { Terminals } from './terminals'

type Report = Pick<Params<'authority', 'activity'>, 'kind' | 'terminal' | 'at'>
type Watched = { peer: LocalPeer; info: HostInfo; inputSent: number; workedAt: number }
export const activityIntervals = { input: 30_000, working: 60_000 }

// Tells the lifecycle authority about work, and about nothing else. Output, viewers coming and
// going, resizing and polling are not work, so they never leave this process.
export class ActivityReporter {
  private watched = new Map<string, Watched>()
  // The newest state of each terminal waits here while the authority cannot be reached.
  private pending = new Map<string, Report>()
  private channel?: Channel<'authority'>
  private sequence: number
  private busy = false
  constructor(
    private dir: string,
    private replica: Replica,
    private terminals: Terminals,
    private links: () => RelayLink[],
    private intervals = activityIntervals
  ) {
    const path = join(dir, 'sequence')
    this.sequence = existsSync(path) ? Number(readFileSync(path, 'utf8')) : 0
  }
  private note(watched: Watched, kind: Report['kind']) {
    const { terminal } = watched.info
    this.pending.set(terminal, { kind, terminal, at: Date.now() })
  }
  private observe(watched: Watched, next: HostInfo) {
    const before = watched.info
    watched.info = next
    const now = Date.now()
    if (next.activity === 'active') {
      if (now - watched.workedAt >= this.intervals.working || before.activity !== 'active') {
        watched.workedAt = now
        this.note(watched, 'working')
      }
    } else if (before.activity === 'active') this.note(watched, 'finished')
    else if (next.inputAt && next.inputAt - watched.inputSent >= this.intervals.input) {
      watched.inputSent = next.inputAt
      this.note(watched, 'input')
    }
  }
  async tick() {
    if (this.busy || !this.replica.mine?.authority) return
    this.busy = true
    try {
      await this.discover()
      for (const watched of this.watched.values()) this.observe(watched, watched.info)
      await this.flush()
    } catch {
      this.channel?.close()
      this.channel = undefined
    } finally {
      this.busy = false
    }
  }
  private async discover() {
    for (const name of readdirSync('t').filter((n) => n.endsWith('.sock'))) {
      const terminal = 'tm-' + name.slice(0, 16)
      if (this.watched.has(terminal)) continue
      const peer = await this.terminals.open(terminal).catch(() => undefined)
      if (!peer) continue
      const { info } = await peer.ask<{ info: HostInfo }>({ do: 'info' }).catch((error) => {
        peer.close()
        throw error
      })
      const watched: Watched = {
        peer,
        info: { ...info, activity: 'unknown' },
        inputSent: 0,
        workedAt: 0
      }
      this.watched.set(terminal, watched)
      peer.onmessage = (message) => {
        if (message.info) this.observe(watched, message.info as HostInfo)
      }
      peer.onclose = () => {
        this.watched.delete(terminal)
        // A terminal that vanished while busy did not report finishing.
        if (watched.info.activity === 'active') this.note(watched, 'unknown')
      }
      this.observe(watched, info)
    }
  }
  private async flush() {
    if (!this.pending.size) return
    const key = this.replica.mine?.authority
    if (!key) return
    if (this.channel?.open && this.channel.remote !== key) this.channel.close()
    if (!this.channel?.open) {
      // The authority is not at every address this runtime is registered at, and never at its own.
      let pipe: Pipe | undefined
      for (const link of this.links())
        if ((pipe = await link.open(key).catch(() => undefined))) break
      if (!pipe) return
      this.channel = await connect(pipe, this.replica.me, {
        surface: 'authority',
        audience: key,
        network: this.replica.saved.network
      })
    }
    for (const [terminal, report] of [...this.pending]) {
      this.sequence = Math.max(this.sequence + 1, Date.now())
      durable(join(this.dir, 'sequence'), String(this.sequence))
      try {
        await this.channel.call('activity', {
          ...this.replica.saved.target,
          ...report,
          sequence: this.sequence
        })
      } catch (error) {
        // An authority that does not keep this workspace refuses its reports, and always will.
        if (!(error instanceof AccessFault) || error.code === 'unavailable') throw error
      }
      if (this.pending.get(terminal) === report) this.pending.delete(terminal)
    }
  }
  close() {
    this.channel?.close()
    for (const { peer } of this.watched.values()) peer.close()
  }
}
