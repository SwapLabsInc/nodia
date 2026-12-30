import assert from 'node:assert/strict'
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { after, before, describe, test, type TestContext } from 'node:test'
import { imageOf, local, remote, sshd, stage, up, type Stage } from './container-host'
import { sweep } from './guest'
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

  test(
    'a docker outside the PATH that another account could have put there is not run',
    { skip: sshd ? false : 'No sshd here' },
    async (t) => {
      const { pc, undo } = owner(t)
      const place = await remote(pc, { outside: true, pretend: true })
      undo.push(async () => {
        await place.host.stop()
        sweep(place.host.home)
      })
      if (place.bin !== join(place.host.home, '.docker', 'bin'))
        return t.skip('This machine has a docker in a place that is looked in first')
      // Writes down every time it is run.
      const ran = join(pc.root, 'ran')
      writeFileSync(ran, '')
      copyFileSync(join(place.bin, 'docker'), join(place.bin, 'docker-engine'))
      chmodSync(join(place.bin, 'docker-engine'), 0o755)
      writeFileSync(
        join(place.bin, 'docker'),
        `#!/bin/sh\necho ran >> "${ran}"\nexec "${place.bin}/docker-engine" "$@"\n`
      )
      const times = () => readFileSync(ran, 'utf8').length
      await up(place, 'shop', imageOf(world))
      const run = () => pc.nodia(['run', '--name', 'shop', '--', 'echo', 'inside'])
      assert.equal((await run()).stdout, 'inside\n')

      // Somebody else may write to the folder, or to the file, or neither is this account's. The
      // last is shown by an account that is told it is another: nothing here can change an owner.
      const id = join(pc.root, 'tools', 'id')
      const doubts: [() => void, () => void][] = [
        [() => chmodSync(place.bin, 0o757), () => chmodSync(place.bin, 0o755)],
        [
          () => chmodSync(join(place.bin, 'docker'), 0o775),
          () => chmodSync(join(place.bin, 'docker'), 0o755)
        ],
        [
          () => {
            renameSync(id, id + '-real')
            writeFileSync(id, `#!/bin/sh\n[ "$1" = -u ] && echo 4242 || exec "${id}-real" "$@"\n`)
            chmodSync(id, 0o755)
          },
          () => renameSync(id + '-real', id)
        ]
      ]
      for (const [doubt, settle] of doubts) {
        doubt()
        const before = times()
        const refused = await run()
        settle()
        assert.notEqual(refused.code, 0)
        assert.equal(times(), before)
      }
      assert.equal((await run()).stdout, 'inside\n')
    }
  )
})
