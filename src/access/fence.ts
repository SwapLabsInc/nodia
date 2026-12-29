// An instance whose lease an independent authority currently holds. Every local path that can pause,
// resume, extend, replace or destroy an instance asks first, so that there is one writer at a time.
export type Delegation = { instance: string; epoch: number; authority: string }

export function delegation(_instance: string): Delegation | undefined {
  return undefined
}
