import { MOBILE_RELAY_CLOSE_CODE } from '../relay/mobile-relay-close-codes'
import { RemoteRuntimeClientError } from '../remote-runtime-client-error'

const HOST_FULL_RETRY_MIN_MS = 5_000
const HOST_FULL_RETRY_MAX_MS = 5 * 60_000

/**
 * A host at Relay's connection limit (4429) is there, but has no room: redialing it soon only adds
 * load, and it keeps its other devices out no less. Each refusal in a row doubles the wait, jittered
 * down to half so computers it refused together don't return together. Only being admitted resets it.
 */
export class RelayHostFullBackoff {
  private refusals = 0
  private until = 0

  constructor(
    private readonly now: () => number = Date.now,
    private readonly random: () => number = Math.random
  ) {}

  refused(): void {
    this.refusals += 1
    const capMs = Math.min(
      HOST_FULL_RETRY_MIN_MS * 2 ** (this.refusals - 1),
      HOST_FULL_RETRY_MAX_MS
    )
    this.until = this.now() + Math.floor(capMs * (0.5 + 0.5 * this.random()))
  }

  admitted(): void {
    this.refusals = 0
    this.until = 0
  }

  /** The user asked to connect, or the network came back: one dial now, and the next wait still grows. */
  lift(): void {
    this.until = 0
  }

  remainingMs(): number {
    return Math.max(0, this.until - this.now())
  }

  /** Relay refused the last dial for want of room, and none has been admitted since. */
  isFull(): boolean {
    return this.refusals > 0
  }
}

export function relayHostFullError(): RemoteRuntimeClientError {
  return new RemoteRuntimeClientError(
    'remote_runtime_unavailable',
    'That computer already has as many connections as it can take. Orca will try again.',
    { closeCode: MOBILE_RELAY_CLOSE_CODE.LIMIT_EXCEEDED }
  )
}
