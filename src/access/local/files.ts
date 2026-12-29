import { closeSync, fsyncSync, openSync, renameSync, writeSync } from 'node:fs'
import { join } from 'node:path'

// Replaces a file so that a crash leaves either the old or the new content, never a mixture.
export function durable(path: string, content: string) {
  const temp = `${path}.${process.pid}.tmp`
  const file = openSync(temp, 'w', 0o600)
  try {
    writeSync(file, content)
    fsyncSync(file)
  } finally {
    closeSync(file)
  }
  renameSync(temp, path)
  const parent = openSync(join(path, '..'), 'r')
  try {
    fsyncSync(parent)
  } finally {
    closeSync(parent)
  }
}
