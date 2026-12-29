const remedies = {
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
  stale_instance: 'Refresh the workspace inventory.',
  pending: 'Check AgentBox jobs and Luxor before retrying.',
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
    remediation: remedies[code],
    retryable: code === 'busy' || (readOnly && code === 'failed')
  }
}
