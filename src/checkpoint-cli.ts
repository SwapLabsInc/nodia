import { Fault } from './errors'

export const checkpointUsage = `nodia checkpoint list | create | restore REF | delete REF [--name NAME | --workspace ID]
         Create with --accept-snapshot. Restore with --accept-charges. Delete with --confirm.`

export async function checkpointCli(_args: string[]): Promise<void> {
  throw new Fault('failed')
}
