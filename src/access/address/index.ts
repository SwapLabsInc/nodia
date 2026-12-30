import type { Guest } from '../enroll'
import { here, there } from './command'
import { publish, rehome } from './luxor'
import { read, serve } from './tailscale'

export { TailscaleBlocked } from './tailscale'

// An HTTPS address of its own for one workspace runtime, and where that runtime has to listen for it.
export type Address = { url: string; listen: { host: string; port: number } }

// Everything here is safe to repeat: `ensure` returns the address that already exists, and `withdraw`
// removes only what Nodia added.
export type Publisher = { ensure: () => Promise<Address>; withdraw: () => Promise<void> }

// `slug` is a long random name the owner keeps, so that the address cannot be guessed.
export function luxorAddress(input: { instance: string; slug: string; port: number }): Publisher {
  return publish(input)
}
// Points one well-known address at this workspace. Undefined when Luxor would not keep it the same.
export async function moveHome(input: {
  instance: string
  slug: string
  port: number
  previous?: { instance: string; url: string }
}): Promise<string | undefined> {
  return rehome(input)
}

export type Tailscale =
  | { state: 'ready'; host: string; account?: string }
  | { state: 'missing' }
  | { state: 'stopped' }
  // Signed in, and the network wants somebody who runs it to approve the machine.
  | { state: 'approval' }
  // A person has to open `url` once: to sign this machine in, or to allow HTTPS for the network.
  | { state: 'login' | 'consent'; url?: string }

// Tailscale on an SSH machine, through the same verified channel as everything else there.
export async function tailscaleThere(guest: Guest): Promise<Tailscale> {
  return read(there(guest), 'that machine')
}
export function serveThere(guest: Guest, port: number): Publisher {
  return serve(there(guest), port, 'that machine')
}
// Tailscale on the owner's own computer, used only while a phone is being paired.
export async function tailscaleHere(): Promise<Tailscale> {
  return read(here, 'this computer')
}
export function serveHere(port: number): Publisher {
  return serve(here, port, 'this computer')
}
