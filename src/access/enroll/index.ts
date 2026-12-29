import type { Snapshot, Target, Version } from '../protocol/schema'

// Runs one script inside an already verified workspace over noninteractive stdio.
// The caller owns the identity check: container label, SSH owner marker, or Luxor instance.
export type Guest = {
  run: (script: string, input?: Uint8Array, timeoutMs?: number) => Promise<string>
}
export type Installed = { node: string; seal: string; software: string }
export type RuntimeStatus = {
  installed: boolean
  running: boolean
  node?: string
  target?: Target
  version?: Version
  software?: string
}

declare const NODIA_RUNTIME: string
export const runtimeBundle = () => NODIA_RUNTIME

// Installs the runtime outside the checkout and creates its keys there. No private key leaves it.
export async function install(
  _guest: Guest,
  _input: {
    network: string
    owner: string
    target: Target
    // Serves this one runtime at an address the operator already exposes over TLS.
    direct?: { listen: { host: string; port: number }; url: string; origins: string[] }
  }
): Promise<Installed> {
  throw new Error('Not implemented')
}
// Writes a revision to disk, starts the supervised process if needed, and returns what is stored.
export async function deliver(
  _guest: Guest,
  _target: Target,
  _snapshot: Snapshot
): Promise<Version> {
  throw new Error('Not implemented')
}
export async function status(_guest: Guest, _target: Target): Promise<RuntimeStatus> {
  throw new Error('Not implemented')
}
// Stops only the processes and removes only the files that this runtime created.
export async function remove(_guest: Guest, _target: Target): Promise<void> {
  throw new Error('Not implemented')
}
