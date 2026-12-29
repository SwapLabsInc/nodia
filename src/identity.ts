import { createHash } from 'node:crypto'
import { id, isNodiaName } from './hub'
import { Fault } from './errors'

export function machineName(name: string) {
  return 'nodia-' + createHash('sha256').update(id(name)).digest('hex').slice(0, 24)
}

// The legacy local directory is already keyed by the client name, independent of compute.
export function workspaceId(machine: string) {
  if (!isNodiaName(machine)) throw new Fault('invalid_request')
  return 'ws-' + machine.slice(6)
}

export function machineFor(workspace: string) {
  if (!/^ws-[a-f0-9]{24}$/.test(workspace)) throw new Fault('invalid_request')
  return 'nodia-' + workspace.slice(3)
}

export function quote(value: string) {
  if (/[\r\n]/.test(value)) throw new Fault('invalid_request')
  return "'" + value.replaceAll("'", "'\\''") + "'"
}
