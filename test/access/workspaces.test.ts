import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, describe, test, type TestContext } from 'node:test'
import { imageOf, local, stage, up, type Stage } from './container-host'
import { computer, type Computer } from './owner-computer'

// Undone in reverse, so that what a step needs is still there when it is undone.
function undoing(t: TestContext) {
  const undo: (() => unknown)[] = []
  t.after(async () => {
    for (const step of undo.reverse()) await step()
  })
  return undo
}
const registry = (pc: Computer) => {
  const dir = join(pc.home, '.nodia', 'workspaces')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

// Everything here runs with the stand-in for Docker, whatever engine the machine has.
describe('workspaces', { concurrency: true }, () => {
  let world: Stage
  before(async () => {
    world = await stage(false)
  })
  after(() => world.close())
  function owner(t: TestContext, relay?: string) {
    const undo = undoing(t)
    const pc = computer(relay)
    undo.push(() => pc.close())
    return { pc, undo }
  }
  const onMachine = (pc: Computer, name: string, more: string[] = []) =>
    pc.nodia(['up', '--name', name, '--provider', 'ssh', '--host', 'one', ...more], {
      cwd: pc.project(name)
    })

  test("a machine gets its first workspace past another workspace's record that cannot be read", async (t) => {
    const { pc } = owner(t)
    writeFileSync(join(registry(pc), 'torn.json'), '{"version":1,"name":"torn"', { mode: 0o600 })
    writeFileSync(join(registry(pc), 'later.json'), '{"version":2,"name":"later","target":[]}', {
      mode: 0o600
    })
    const made = await onMachine(pc, 'shop', ['--json'])
    assert.equal(made.code, 0, made.stderr)
    assert.equal(JSON.parse(made.stdout).state, 'running')
    // Asked for by name, such a record is an error still: one sentence that names the workspace,
    // and nothing of a parser's own.
    for (const name of ['torn', 'later']) {
      const refused = await onMachine(pc, name)
      assert.notEqual(refused.code, 0, name)
      assert.match(
        refused.stderr,
        new RegExp(`^Nodia: [^\\n{}\\[\\]]*\\b${name}\\b[^\\n{}\\[\\]]*\\n$`)
      )
    }
  })

  test('what Docker on a machine amounts to is said also when its first workspace fails in setup', async (t) => {
    const { pc } = owner(t)
    const cwd = pc.project('shop')
    writeFileSync(join(cwd, 'nodia.yaml'), 'version: 1\nsetup:\n  - exit 3\n')
    const command = ['up', '--name', 'shop', '--trust', '--provider', 'ssh', '--host', 'one']
    const failed = await pc.nodia(command, { cwd })
    assert.notEqual(failed.code, 0)
    assert.match(failed.stderr, /Setup step 1/)
    assert.match(failed.stderr, /full control/)
    // Once for a machine is enough.
    assert.doesNotMatch((await pc.nodia(command, { cwd })).stderr, /full control/)
  })

  test('a long script made mostly of quotes runs in a workspace on this computer', async (t) => {
    const { pc } = owner(t)
    await up(local(pc, true), 'shop', imageOf(world))
    const script = `printf %s "${"'".repeat(90_000)}" | wc -c`
    const ran = await pc.nodia(['run', '--name', 'shop', '--', script])
    assert.deepEqual([ran.code, ran.stdout.trim()], [0, '90000'], ran.stderr)
  })
})
