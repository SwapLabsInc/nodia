import { createHash } from 'node:crypto'
import { LuxorSandbox, SessionNotFoundError, type Session } from '@tenkicloud/sandbox'
import { hourly } from '../../policy'
import type { Provider, Reading } from './provider'

const states: Partial<Record<Session['state'], Reading['state']>> = {
  RUNNING: 'running',
  PAUSED: 'paused',
  TERMINATED: 'terminated',
  PAUSING: 'transition',
  RESUMING: 'transition'
}

// Not yet verified against the live service. `serve` refuses to use it without an explicit flag.
export function luxorProvider(authToken: string): Provider {
  async function withSession<T>(instance: string, task: (session: Session) => Promise<T>) {
    const sandbox = instance.split('.')[1]
    const client = new LuxorSandbox({
      authToken,
      baseUrl: 'https://api.luxor.ai',
      warningHandler: null
    })
    try {
      const session = await client.get(sandbox)
      try {
        if (session.id !== sandbox) throw new Error('Another machine answered')
        return await task(session)
      } finally {
        // Lets go of the handle. close() would end the machine.
        session.release()
      }
    } finally {
      client.close()
    }
  }
  return {
    boundedResume: {
      supported: false,
      reason:
        'Luxor cannot yet be shown to stop a workspace that was started without a computer watching. Resume it from your computer.'
    },
    async read(instance) {
      try {
        return await withSession(instance, async (session) => ({
          state: states[session.state] ?? 'unknown',
          // A sticky session ignores its deadline, so it has none.
          deadline: session.sticky ? undefined : session.timeoutAt?.getTime() || undefined,
          hourlyUsd: hourly(session.cpuCores, session.memoryMb / 1024, session.diskSizeGb ?? 0),
          retentionUntil: session.pauseExpiresAt?.getTime() || undefined,
          account: session.workspaceId
            ? createHash('sha256').update(session.workspaceId).digest('hex')
            : undefined
        }))
      } catch (error) {
        if (error instanceof SessionNotFoundError) return { state: 'terminated', hourlyUsd: 0 }
        throw error
      }
    },
    setDeadline: (instance, at) =>
      withSession(instance, async (session) => {
        // Replaces the deadline. extend() adds to it, so a lost reply could not be repeated safely.
        await session.update({ sticky: false, maxDurationMs: Math.max(1000, at - Date.now()) })
      }),
    pause: (instance) => withSession(instance, (session) => session.pause().then(() => {})),
    resume: async () => {
      throw new Error('Unattended resume is not enabled for Luxor')
    }
  }
}
