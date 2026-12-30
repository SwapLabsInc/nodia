import type { Guest } from '../enroll'

// An HTTPS address of its own for one workspace runtime, and where that runtime has to listen for it.
export type Address = { url: string; listen: { host: string; port: number } }

// Everything here is safe to repeat: `ensure` returns the address that already exists, and `withdraw`
// removes only what Nodia added.
export type Publisher = { ensure: () => Promise<Address>; withdraw: () => Promise<void> }

// `slug` is a long random name the owner keeps, so that the address cannot be guessed.
export function luxorAddress(_input: { instance: string; slug: string; port: number }): Publisher {
  throw new Error('Not implemented')
}
// Points one well-known address at this workspace. Undefined when Luxor would not keep it the same.
export async function moveHome(_input: {
  instance: string
  slug: string
  port: number
  previous?: { instance: string; url: string }
}): Promise<string | undefined> {
  throw new Error('Not implemented')
}

export type Tailscale =
  | { state: 'ready'; host: string; account?: string }
  | { state: 'missing' }
  | { state: 'stopped' }
  // A person has to open `url` once: to sign this machine in, or to allow HTTPS for the network.
  | { state: 'login' | 'consent'; url?: string }

// Tailscale on an SSH machine, through the same verified channel as everything else there.
export async function tailscaleThere(_guest: Guest): Promise<Tailscale> {
  throw new Error('Not implemented')
}
export function serveThere(_guest: Guest, _port: number): Publisher {
  throw new Error('Not implemented')
}
// Tailscale on the owner's own computer, used only while a phone is being paired.
export async function tailscaleHere(): Promise<Tailscale> {
  throw new Error('Not implemented')
}
export function serveHere(_port: number): Publisher {
  throw new Error('Not implemented')
}
