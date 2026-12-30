import type { Provider, Reading } from './provider'

// A provider for fixtures and local trials. It bills, keeps its own clock and enforces its own
// deadlines, so it carries on when every other process is gone.
type Machine = {
  state: 'running' | 'paused' | 'terminated'
  deadline?: number
  hourlyUsd: number
  retentionUntil?: number
  account?: string
  ranMs: number
  since: number
}
type Call = 'read' | 'setDeadline' | 'pause' | 'resume'
export type Trouble = { call: Call; how: 'lose-reply' | 'refuse' | 'hang'; times: number }

export class FakeCloud {
  readonly calls: Record<Call, number> = { read: 0, setDeadline: 0, pause: 0, resume: 0 }
  trouble: Trouble[] = []
  // False models a provider whose resume carries no time limit at all.
  bounded = true
  onchange?: (instance: string, state: Machine['state']) => void
  private machines = new Map<string, Machine>()
  constructor(private now: () => number = Date.now) {}

  add(instance: string, machine: Partial<Machine> = {}) {
    this.machines.set(instance, {
      state: 'running',
      hourlyUsd: 0.5,
      ranMs: 0,
      since: this.now(),
      ...machine
    })
  }
  private move(instance: string, machine: Machine, state: Machine['state'], at = this.now()) {
    if (machine.state === 'running') machine.ranMs += at - machine.since
    machine.since = at
    if (machine.state === state) return
    machine.state = state
    this.onchange?.(instance, state)
  }
  // Applies the machine's own deadline, whether or not anybody asks about it.
  enforce() {
    for (const [instance, machine] of this.machines)
      if (
        machine.state === 'running' &&
        machine.deadline !== undefined &&
        this.now() >= machine.deadline
      )
        this.move(instance, machine, 'paused', machine.deadline)
  }
  machine(instance: string) {
    this.enforce()
    const machine = this.machines.get(instance)
    if (!machine) throw new Error('Unknown machine')
    return machine
  }
  ranMs(instance: string) {
    const machine = this.machine(instance)
    return machine.ranMs + (machine.state === 'running' ? this.now() - machine.since : 0)
  }
  async call(call: Call, instance: string, at?: number): Promise<Reading | undefined> {
    this.calls[call]++
    const trouble = this.trouble.find((t) => t.call === call && t.times > 0)
    if (trouble) trouble.times--
    if (trouble?.how === 'refuse') throw new Error('Refused')
    const machine = this.machine(instance)
    if (call === 'pause' && machine.state === 'running') this.move(instance, machine, 'paused')
    if (call === 'setDeadline') {
      if (machine.state !== 'running') throw new Error('Not running')
      machine.deadline = at
    }
    if (call === 'resume' && machine.state === 'paused') {
      if (machine.retentionUntil !== undefined && machine.retentionUntil <= this.now()) {
        machine.state = 'terminated'
        throw new Error('Expired')
      }
      machine.deadline = this.bounded ? at : undefined
      this.move(instance, machine, 'running')
    }
    if (trouble?.how === 'hang') await new Promise(() => {})
    // The effect happened. Only the news of it got lost.
    if (trouble) throw new Error('Connection reset')
    if (call !== 'read') return
    const { state, deadline, hourlyUsd, retentionUntil, account } = machine
    return {
      state,
      deadline: state === 'running' ? deadline : undefined,
      hourlyUsd,
      retentionUntil,
      account
    }
  }
}
type Send = (call: Call, instance: string, at?: number) => Promise<Reading | undefined>
export function fakeProvider(send: Send, bounded = true): Provider {
  return {
    boundedResume: bounded
      ? { supported: true }
      : {
          supported: false,
          reason: 'This provider cannot guarantee that a started workspace stops.'
        },
    read: async (instance) => (await send('read', instance))!,
    setDeadline: async (instance, at) => void (await send('setDeadline', instance, at)),
    pause: async (instance) => void (await send('pause', instance)),
    resume: async (instance, at) => void (await send('resume', instance, at))
  }
}
export function fakeOverHttp(url: string, bounded: boolean): Provider {
  return fakeProvider(async (call, instance, at) => {
    const response = await fetch(url, {
      method: 'POST',
      body: JSON.stringify({ call, instance, at }),
      signal: AbortSignal.timeout(5000)
    })
    if (!response.ok) throw new Error('Refused')
    return ((await response.json()) as { reading?: Reading }).reading
  }, bounded)
}
