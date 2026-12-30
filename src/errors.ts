const remedies = {
  plan_changed: 'What was shown is no longer current. Check again and review it before continuing.',
  quota:
    'Insufficient Luxor capacity. Choose a smaller size, pause a VM or check workspace limits.',
  base: 'This Luxor account does not offer the base image that VMs are built from. Check the image permissions of your Luxor workspace.',
  packages:
    'Software could not be installed into the image. Check that Luxor VMs can reach the internet, then try again.',
  baking:
    'The image is still being built, or its build was lost. Wait a few minutes, then try again.',
  invalid_request: 'Check the request fields.',
  unsupported_version: 'Use protocol version 1.',
  platform: 'Use a supported host platform.',
  browser: 'Retry browser login or use a token.',
  key: 'Check credentials and connectivity.',
  vault: 'Unlock the system credential store.',
  hub: 'The local service that Luxor needs on this computer is not working. Check the Luxor setup, then try again.',
  node_version:
    'Nodia needs Node.js 22.15 or newer on this computer. Install Node.js 24, then restart this app.',
  crashed:
    'Nodia stopped unexpectedly. Try again. If it happens again, install the current Node.js 24 and restart this app.',
  provider:
    'The Luxor tools on this computer could not be set up. If you also use AgentBox here, remove any other Luxor plugin from it, then try again.',
  install:
    'The Luxor tools could not be installed. Check that npm works and is online, then try again.',
  image:
    'The image for new VMs could not be confirmed. Check in Luxor whether a build is still running before trying again.',
  login_unverified:
    'Could not verify the selected login. Sign in on the host and reconnect the account.',
  login: 'Sign in inside the VM or renew a login previously shared with this VM.',
  unsaved_work:
    'Uncommitted changes, stashes or unpushed commits detected. Save and push your work or take a checkpoint before discarding it.',
  pause_first: 'Pause the current VM before restoring a checkpoint.',
  not_running: 'Resume the VM to inspect its work before continuing.',
  inspection_failed: 'Could not verify the guest checkout. Check Git and every linked worktree.',
  checkpoint:
    'The checkpoint could not be confirmed. Check that it still exists in Luxor. The VM it was taken from is kept.',
  stale_instance: 'Refresh the workspace inventory.',
  charges_required: 'Luxor can incur charges. Pass --accept-charges to proceed.',
  approval_required: 'Review nodia.yaml before passing --trust, or use --ignore-config to skip it.',
  incomplete:
    'Creation or setup was interrupted. Inspect the workspace before cleanup. Setup will not be replayed.',
  pending:
    'An earlier attempt may still be starting a VM. Check your VMs in Luxor before trying again.',
  access: 'Phone access is unavailable. Run nodia access status.',
  needs_app: 'Phone access has no app address yet. Pass --app once, or set NODIA_APP_URL.',
  needs_workspace: 'Start a workspace that your phone can reach first. Pairing goes through it.',
  invitation: 'This invitation expired or was already used. Start pairing again.',
  verification: 'The codes do not match. Cancel, then start pairing again.',
  delegated:
    'Your lifecycle authority manages this VM and cannot be reached, so nothing was changed. It keeps its current deadline.',
  delegations:
    'The record of VMs that a lifecycle authority manages cannot be read, so nothing was changed. If a newer Nodia wrote it, update. If you never set up an authority, move ~/.nodia/access/delegations.json away.',
  power:
    'The running time saved on this computer cannot be read. Choose it again in the settings, or with nodia away 4h. If a newer version of this app saved it, update the app instead.',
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
