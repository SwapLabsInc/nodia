import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Replaces a file so that a crash leaves either the old or the new content, never a mixture.
export function durable(path: string, content: string) {
  const temp = `${path}.${process.pid}.tmp`
  const file = openSync(temp, 'w', 0o600)
  try {
    // Keeps writing until everything is out, or throws. A short write must not replace a good file.
    writeFileSync(file, content)
    fsyncSync(file)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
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
