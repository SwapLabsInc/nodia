const remedies = {
  plan_changed: 'Luxor setup changed. Select Luxor again to review the updated setup.',
  quota:
    'Insufficient Luxor capacity. Choose a smaller size, pause a VM or check workspace limits.',
  base: 'The AgentBox provider requires Luxor base v1. Check workspace image permissions.',
  packages: 'The image installer failed. Check Luxor network access and AgentBox package logs.',
  baking: 'Image creation is still pending. Check AgentBox jobs before retrying.',
  invalid_request: 'Check the request fields.',
  unsupported_version: 'Use protocol version 1.',
  platform: 'Use a supported host platform.',
  browser: 'Retry browser login or use a token.',
  key: 'Check credentials and connectivity.',
  vault: 'Unlock the system credential store.',
  hub: 'Check the local AgentBox hub.',
  node_version:
    'AgentBox requires Node.js 22.15 or newer. Install Node.js 24 and restart the client.',
  provider: 'Check AgentBox for a conflicting Luxor or Tenki plugin.',
  install: 'Check npm access and the provider installation.',
  image: 'Check the provider for an existing build before retrying.',
  login_unverified:
    'Could not verify the selected login. Sign in on the host and reconnect the account.',
  login: 'Sign in inside the VM or renew a login previously shared with this VM.',
  unsaved_work:
    'Uncommitted changes, stashes or unpushed commits detected. Save and push your work or take a checkpoint before discarding it.',
  pause_first: 'Pause the current VM before restoring a checkpoint.',
  not_running: 'Resume the VM to inspect its work before continuing.',
  inspection_failed: 'Could not verify the guest checkout. Check Git and every linked worktree.',
  checkpoint: 'Check the AgentBox checkpoint and its project. The source VM is retained.',
  stale_instance: 'Refresh the workspace inventory.',
  charges_required: 'Luxor can incur charges. Pass --accept-charges to proceed.',
  approval_required: 'Review nodia.yaml before passing --trust, or use --ignore-config to skip it.',
  incomplete:
    'Creation or setup was interrupted. Inspect the workspace before cleanup. Setup will not be replayed.',
  pending: 'Check AgentBox jobs and Luxor before retrying.',
  access: 'Phone access is unavailable. Run nodia access status.',
  needs_app: 'Phone access has no app address yet. Pass --app once, or set NODIA_APP_URL.',
  needs_workspace: 'Start a workspace that your phone can reach first. Pairing goes through it.',
  invitation: 'This invitation expired or was already used. Start pairing again.',
  verification: 'The codes do not match. Cancel, then start pairing again.',
  delegated:
    'Your lifecycle authority manages this VM and cannot be reached, so nothing was changed. It keeps its current deadline.',
  power: 'The running time saved on this computer cannot be read. Run nodia away to see why.',
  busy: 'Wait for the current workspace operation to finish.',
  failed: 'Check setup status and workspace inventory before retrying.'
}

export class Fault extends Error {
  constructor(
    readonly code: keyof typeof remedies,
    message = remedies[code]
  ) {
    super(message)
  }
}

export function failure(error: unknown, readOnly: boolean) {
  const code = error instanceof Fault ? error.code : 'failed'
  return {
    code,
    // Access faults are written for the person reading them, and never quote a key or a path.
    remediation: error instanceof Fault && code === 'access' ? error.message : remedies[code],
    retryable: code === 'busy' || (readOnly && code === 'failed')
  }
}
