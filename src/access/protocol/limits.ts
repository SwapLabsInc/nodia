const minute = 60_000
const day = 24 * 60 * minute

export const limits = {
  devices: 32,
  nodes: 256,
  rows: 256,
  revoked: 512,
  tombstones: 256,
  envelopeBytes: 256 * 1024,
  snapshotBytes: 4 * 1024 * 1024,
  // One application message inside the encrypted channel.
  messageBytes: 6 * 1024 * 1024,
  // One frame a relay forwards.
  frameBytes: 64 * 1024,
  handshakeMs: 10_000,
  callMs: 30_000,
  // How long an approved device keeps access while the owner stays offline.
  offlineWindowMs: 7 * day,
  maxOfflineWindowMs: 30 * day,
  // A live attachment is checked against current membership at least this often.
  attachLeaseMs: 5 * minute,
  invitationMs: 10 * minute,
  invitationAttempts: 5,
  peersPerReply: 16
} as const

export const backoff = { baseMs: 500, capMs: 30_000 }

// Full jitter, so that peers returning after an outage do not arrive together.
export function retryDelay(attempt: number, random = Math.random()) {
  return Math.round(random * Math.min(backoff.capMs, backoff.baseMs * 2 ** Math.min(attempt, 10)))
}
