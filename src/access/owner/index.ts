import { Fault } from '../../errors'
import type { AccessRequest } from '../contract'

export const accessUsage = `nodia pair [--relay URL]
nodia devices [revoke DEVICE]
nodia access status | enroll | sync | disable --confirm
nodia agent [--name NAME] [claude | codex | shell]`

export async function access(_request: AccessRequest): Promise<unknown> {
  throw new Fault('access')
}
export async function accessCli(_mode: string, _args: string[]): Promise<void> {
  throw new Fault('access')
}
