import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// Only the generic provider install plan is allowed here. prepareTenki also uploads host settings.
const agents = '@anthropic-ai/claude-code@2.1.358 @openai/codex@0.180.0 opencode-ai@1.19.6'
/** @param {{name: string, command: string}[]} extraSteps */
export function recipe(plugin, modules, extraSteps = []) {
  const assets = plugin.PREPARE_ASSETS.map(({ shared }) => {
    if (!/^[\w.-]+$/.test(shared)) throw new Error('Invalid asset')
    const path = join(modules, '@madarco/agentbox/runtime/_shared', shared)
    return {
      path,
      remote: plugin.stagedAssetPath(shared),
      hash: createHash('sha256').update(readFileSync(path)).digest('hex')
    }
  })
  const steps = plugin
    .buildInstallPlan()
    .map((step) =>
      step.name !== 'coding-agents'
        ? step
        : { ...step, command: 'set -euo pipefail\nnpm install -g ' + agents }
    )
  steps.push(...extraSteps)
  const version = createHash('sha256')
    .update(JSON.stringify(['v1', assets.map((a) => [a.remote, a.hash]), steps]))
    .digest('hex')
    .slice(0, 16)
  return { assets, steps, tag: 'agentbox-038-' + version }
}
