import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { seedRoot, project, git, plainRepo, trackedBranch } from './seed-plan'

const preference = join(seedRoot, 'acceleration.json')
type Choice = { workspace: string; enabled: boolean; nonce: string }
export type Launch = {
  workspace: string
  revision: string
  trusted: boolean
  commit: string
  key: string
  base: string
}

function digest(fields: string[]) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}
export function readChoice(): Choice | undefined {
  if (!existsSync(preference)) return
  const value = JSON.parse(readFileSync(preference, 'utf8'))
  if (
    typeof value?.workspace !== 'string' ||
    !value.workspace ||
    typeof value.enabled !== 'boolean' ||
    typeof value.nonce !== 'string'
  )
    throw new Error('Invalid acceleration preference')
  return value
}

// What was chosen for a workspace. A file that cannot be read counts as no choice, because
// nothing is shared or stored without one. It has a revision of its own, so that choosing again
// replaces exactly that file, and whoever shows the choice can say that it was damaged.
export function acceleration(workspace: string) {
  let choice: Choice | undefined
  let damaged = false
  try {
    choice = readChoice()
  } catch {
    damaged = true
  }
  return {
    enabled: choice?.workspace === workspace ? choice.enabled : null,
    revision: digest([workspace, damaged ? 'damaged' : (choice?.nonce ?? '')]),
    damaged
  }
}

export function atomic(path: string, value: unknown) {
  const tmp = path + '.' + randomUUID()
  try {
    writeFileSync(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
    renameSync(tmp, path)
  } finally {
    rmSync(tmp, { force: true })
  }
}
export function setChoice(workspace: string, enabled: boolean) {
  mkdirSync(seedRoot, { recursive: true, mode: 0o700 })
  atomic(preference, { workspace, enabled, nonce: randomUUID() })
}

export function authorized(launch: Launch) {
  const current = acceleration(launch.workspace)
  return current.enabled === true && current.revision === launch.revision
}

export function repository(path: string, workspace: string) {
  const local = project(path)
  if (!local.github || local.github.includes('..')) throw new Error('Invalid GitHub repository')
  const key = digest([workspace, local.github.toLowerCase()])
  return { ...local, key, file: join(seedRoot, key) }
}

export function candidate(
  path: string,
  base: string | undefined,
  trusted: boolean
): Launch | undefined {
  const choice = readChoice()
  if (!choice?.enabled || !base) return
  const { workspace } = choice
  const repo = repository(path, workspace)
  const commit = git(path, 'rev-parse', 'HEAD')
  if (
    !/^[a-f0-9]{40}$/.test(commit) ||
    !trackedBranch(path, commit) ||
    !plainRepo(path) ||
    git(path, 'status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none')
  )
    return
  return {
    workspace,
    revision: acceleration(workspace).revision,
    commit,
    base,
    key: repo.key,
    trusted
  }
}
