import { relayUrl } from './protocol/schema'
import site from '../../apps/mobile/site.json'

// Where SwapLabs publishes the phone app. Null until it has an origin of its own, and then nothing
// offers phone access unless the person names another address.
export const publishedApp = (): string | undefined => {
  const origin: string | null = site.origin
  return origin === null ? undefined : relayUrl.parse(origin)
}
