import { createHash } from 'node:crypto'
import { Fault } from './errors'

export const cloudModule = 'chunk-UGJ3WK7P.js'

// AgentBox 0.38 resolves the branch in the registered root, even when ctl sent a linked tree.
// Keep host repository selection, push approvals and the bundle protocol in AgentBox.
export function cloudGitModule(source: string) {
  if (
    createHash('sha256').update(source).digest('hex') !==
    '24abc7f4f98a4dd2ab6ca96acee31bcf0f2cf2468ea9bb9cfd5a2338a970d7a3'
  )
    throw new Fault('hub', 'Unexpected AgentBox cloud Git runtime.')
  return source
    .replace(
      '  const target = resolveCloudGitTarget({',
      `  const nodia = deps.backendName === "tenki" && /^nodia-[a-f0-9]{24}$/.test(deps.boxName);
  const linked = nodia && action.method === "git.push" && !params.hostOnly && requestedPath !== "/workspace" && !registered?.some(w => w.containerPath === requestedPath);
  if (linked) {
    if (!rootRegistered || !requestedPath.startsWith("/") || requestedPath !== probe?.top || probe.exitCode !== 0)
      return {exitCode: 64, stdout: "", stderr: "Nodia: invalid linked checkout."};
    const check = await backend.exec(handle,
      'cd ' + shellQuote3(requestedPath) +
      ' && test "$(readlink -f -- "$(/usr/bin/git rev-parse --git-common-dir)")" = /workspace/.git' +
      ' && /usr/bin/git -C /workspace worktree list --porcelain -z | grep -Fzx -- ' + shellQuote3("worktree " + requestedPath) + ' >/dev/null');
    if (check.exitCode !== 0)
      return {exitCode: 64, stdout: "", stderr: "Nodia: unrelated Git checkout."};
    probe = {exitCode: 0, top: "/workspace"};
  }
  const target = resolveCloudGitTarget({`
    )
    .replace(
      '  const { containerPath, hostRepoDir } = target;',
      `  if (linked) target.containerPath = requestedPath;
  const { containerPath, hostRepoDir } = target;`
    )
    .replace(
      '  const destructiveWhy = pushDestructiveReason(sanitizeGitArgs(params.args), branch);',
      `  if (linked) {
    if (!Array.isArray(params.args) || params.args[0] !== "--nodia-branch=" + branch ||
        !/^[A-Za-z0-9_][A-Za-z0-9./_-]*$/.test(branch) || (params.remote && params.remote !== "origin"))
      return {exitCode: 64, stdout: "", stderr: "Nodia: linked branch changed or unsupported."};
    params.args = params.args.slice(1);
  }
  const destructiveWhy = pushDestructiveReason(sanitizeGitArgs(params.args), branch);`
    )
    .replace(
      '    const flags = parseFetchFlags(params.args ?? []);',
      `    if (nodia && remoteName === "origin" && Array.isArray(params.args) && params.args[0] === "--nodia-refs") {
      const flags = [], refs = [];
      for (const value of params.args.slice(1)) {
        if (["--heads", "--tags", "--refs", "--symref", "--exit-code"].includes(value)) flags.push(value);
        else if (typeof value === "string" && value.length && !value.startsWith("-")) refs.push(value);
        else return {exitCode: 64, stdout: "", stderr: "Nodia: unsupported reference query."};
      }
      const result = await execa(realGit(), ["-C", repo.dir, "ls-remote", ...flags, "--", repo.remote, ...refs],
        {reject: false, env: gitEnv, timeout: 20000});
      return {exitCode: result.exitCode ?? 1, stdout: result.stdout ? result.stdout + "\\n" : "", stderr: result.stderr ?? ""};
    }
    const flags = parseFetchFlags(params.args ?? []);`
    )
}

// Redirect only this private hub's module load. Leave other AgentBox installations untouched.
export const launcherCode = `import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
const base = './node_modules/@madarco/agentbox/runtime/hub/apps/hub/'
const original = new URL(base + '${cloudModule}', import.meta.url).href
registerHooks({load(url, context, next) {
  if (url !== original) return next(url, context)
  return {format: 'module', source: readFileSync(new URL('./nodia-cloud.js', import.meta.url)), shortCircuit: true}
}})
process.env.AGENTBOX_HUB_HOST = '127.0.0.1'
await import(base + 'server.js')
`
