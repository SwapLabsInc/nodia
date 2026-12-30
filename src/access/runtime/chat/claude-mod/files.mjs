import { readFileSync } from 'node:fs'

// The mod as the runtime program carries it: every file that Claude Code loads, by its place in the
// mod's folder. `build.mjs` and the tests' build both embed it under this name.
const names = ['.claude-plugin/plugin.json', 'hooks/hooks.json', 'hooks/register.js']
export const claudeMod = () => ({
  NODIA_CLAUDE_MOD: JSON.stringify(
    Object.fromEntries(
      names.map((name) => [name, readFileSync(new URL(name, import.meta.url), 'utf8')])
    )
  )
})
