import { z } from 'zod'

const minute = 60_000
const hour = 60 * minute
// How long a Luxor VM may keep running after this computer was last seen, whatever it is doing.
export const awayChoices = [15 * minute, hour, 2 * hour, 4 * hour, 8 * hour, 12 * hour] as const
export const defaultAwayMs = 4 * hour
const awayMs = z.literal([...awayChoices])

export const powerRequests = [
  z.strictObject({ method: z.literal('power.get') }),
  z.strictObject({ method: z.literal('power.set'), awayMs })
] as const
export type PowerRequest = z.infer<(typeof powerRequests)[number]>
const result = z.strictObject({ awayMs, choices: z.array(awayMs).min(1) })
export const powerResults = { 'power.get': result, 'power.set': result }
export type PowerResult = z.infer<typeof result>
