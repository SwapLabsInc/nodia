import { join } from 'node:path'
import { importKeys, identity, type Identity, type Keys } from '../protocol/keys'
import { AccessFault, type Payloads, type Snapshot, type Version } from '../protocol/schema'
import {
  forReader,
  openEnvelope,
  supersedes,
  verifySnapshot,
  versionOf,
  type Verified
} from '../protocol/snapshot'
import { durable } from '../local/files'
import { Clock, readDirectory, type Saved } from './store'

// This runtime's copy of the directory. Only the owner's signature can change it.
export class Replica {
  current?: Verified
  mine?: Payloads['node']
  retired = false
  private queue: Promise<unknown> = Promise.resolve()
  private constructor(
    private dir: string,
    readonly saved: Saved,
    readonly me: Identity,
    private keys: Keys,
    readonly clock: Clock
  ) {}

  static async open(dir: string, saved: Saved) {
    const keys = await importKeys(saved.keys)
    const replica = new Replica(
      dir,
      saved,
      await identity(keys.sign),
      keys,
      new Clock(join(dir, 'clock'))
    )
    const stored = readDirectory(dir)
    // A damaged copy stops the runtime. Starting empty would let an older directory back in.
    if (stored) await replica.use(await verifySnapshot(stored, saved.owner))
    return replica
  }
  get version(): Version {
    if (!this.current) throw new AccessFault('unavailable', 'No directory yet')
    return versionOf(this.current.manifest)
  }
  private async use(next: Verified) {
    const listed = next.manifest.nodes.includes(this.me.key)
    const mine = listed ? await openEnvelope('node', next, this.me.key, this.keys.seal) : undefined
    this.current = next
    this.mine = mine
    this.retired = !mine || JSON.stringify(mine.target) !== JSON.stringify(this.saved.target)
  }
  // Applies revisions one at a time. Returns true when something newer was written to disk.
  store(value: Snapshot): Promise<boolean> {
    const run = this.queue.then(async () => {
      const next = await verifySnapshot(value, this.saved.owner)
      if (!supersedes(this.current, next)) return false
      durable(join(this.dir, 'directory.json'), JSON.stringify(next.snapshot))
      this.clock.save()
      await this.use(next)
      return true
    })
    this.queue = run.catch(() => {})
    return run
  }
  share(reader?: string): Snapshot | undefined {
    if (!this.current) return
    return reader === undefined ? this.current.snapshot : forReader(this.current.snapshot, reader)
  }
}
