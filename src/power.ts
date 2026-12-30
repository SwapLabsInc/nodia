import { Fault } from './errors'
import type { PowerRequest, PowerResult } from './power-contract'

export const powerUsage = 'nodia away [15m | 1h | 2h | 4h | 8h | 12h]'

export async function power(_request: PowerRequest): Promise<PowerResult> {
  throw new Fault('failed')
}
export async function powerCli(_args: string[]): Promise<void> {
  throw new Fault('failed')
}
