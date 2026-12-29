import type { Row } from '../protocol/schema'

export type Reading = {
  state: Row['observed']['value']
  // When the provider itself stops the machine. Absent means nothing bounds it.
  deadline?: number
  hourlyUsd: number
  // After this a paused machine is gone.
  retentionUntil?: number
  account?: string
}
export type Provider = {
  read: (instance: string) => Promise<Reading>
  // Replaces the deadline. Repeating it is harmless, unlike adding time to one.
  setDeadline: (instance: string, at: number) => Promise<void>
  pause: (instance: string) => Promise<void>
  resume: (instance: string, deadline: number) => Promise<void>
  // Whether a machine started by `resume` is sure to stop again if every one of our processes dies
  // straight afterwards. Without that proof nothing is ever started unattended.
  boundedResume: { supported: true } | { supported: false; reason: string }
}
