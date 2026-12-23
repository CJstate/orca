// The shares of one computer, and the one Relay link between them.
import type { PairedRuntimeConnection } from '../pairing/paired-runtime-connection'
import type { RelayClientPlatform } from '../relay/client/relay-client-platform'
import type { RelayLinkLanesClient } from '../relay/client/relay-link-lanes-client'
import type { SharedHostLinkEntry } from '../relay/client/shared-host-relay-link'
import { RelayHostFullBackoff } from './relay-host-full-backoff'
import type { AuthenticatedRuntimeChannelEvents } from './remote-runtime-authenticated-channel'

// Relay ends a resume credential 30 days after its last renewal, and only its own link renews it.
const RENEW_OWN_CREDENTIAL_AFTER_MS = 10 * 24 * 60 * 60 * 1000

export type ChannelClosed = Parameters<AuthenticatedRuntimeChannelEvents['onClosed']>

/** Whether shares may ride one link, asked per dial; the clock and jitter are a test's. */
export type SharedHostLinksDeps = {
  on: () => boolean
  now?: () => number
  random?: () => number
}

export type SharedHostLinkArgs = {
  connection: PairedRuntimeConnection
  relayHostId: string
  platform: RelayClientPlatform
  /** This share's own Relay credential. */
  entry: () => SharedHostLinkEntry | undefined
  /** The host went away behind another share's link: paces this one's next dial too. */
  noteDialFailed: (error: Error) => void
}

/** A share's opening that waits to hear whether the host's link carries it. */
export type LinkWaiter = {
  proceed: () => void
  failWithCarrier: (closed: ChannelClosed) => void
}

/** The link other shares of the same host ride: whichever of them dialed first. */
export type LinkCarrier = {
  state: 'opening' | 'lanes' | 'plain'
  waiters: Set<LinkWaiter>
  lanes: RelayLinkLanesClient | null
}

export class LinkGroup {
  carrier: LinkCarrier | null = null
  /** What the host last said; null until it did. */
  takesLanes: boolean | null = null
  readonly full: RelayHostFullBackoff
  // Shares about to dial on their own only to keep their credential: the first has its turn.
  private readonly renewals: { renew: () => void }[] = []

  constructor(readonly deps: SharedHostLinksDeps) {
    this.full = this.newBackoff()
  }

  newBackoff(): RelayHostFullBackoff {
    return new RelayHostFullBackoff(this.deps.now, this.deps.random)
  }

  now(): number {
    return (this.deps.now ?? Date.now)()
  }

  /**
   * Runs `renew` once no other share of the host is dialing to keep its credential, so together they
   * take one connection beyond the link's. The answer ends its turn, or its wait for one.
   */
  renewInTurn(renew: () => void): () => void {
    const turn = { renew }
    if (this.renewals.push(turn) === 1) {
      this.runFirstRenewal()
    }
    return () => {
      const at = this.renewals.indexOf(turn)
      if (at !== -1) {
        this.renewals.splice(at, 1)
      }
      if (at === 0) {
        this.runFirstRenewal()
      }
    }
  }

  /** After the caller holds the answer above: a dial refused at once ends its turn too. */
  private runFirstRenewal(): void {
    const [turn] = this.renewals
    queueMicrotask(() => {
      if (turn && this.renewals[0] === turn) {
        turn.renew()
      }
    })
  }

  /** `carrier` ended, with why when the host or network ended it (null: only its own share did). */
  release(carrier: LinkCarrier, hostWide: ChannelClosed | null): void {
    if (this.carrier !== carrier) {
      return
    }
    this.carrier = null
    const close = hostWide?.[2]
    carrier.lanes?.closeAll(close?.code ?? 1006, close?.reason ?? 'shared link closed')
    const waiters = Array.from(carrier.waiters)
    carrier.waiters.clear()
    for (const waiter of waiters) {
      if (hostWide) {
        waiter.failWithCarrier(hostWide)
      } else {
        waiter.proceed()
      }
    }
  }
}

/** One share's place on its host's link. */
export class LinkMember {
  // This share's own wait on a host with a link per share, where one admitted says nothing of another.
  private readonly ownFull: RelayHostFullBackoff
  /** The host refused this share's sign-in on a lane: its own link says why. */
  laneRefused = false

  constructor(
    readonly group: LinkGroup,
    readonly args: SharedHostLinkArgs
  ) {
    this.ownFull = group.newBackoff()
  }

  heldMs(): number {
    return this.ridesCarrier() ? 0 : this.full().remainingMs()
  }

  hostFull(): boolean {
    return !this.ridesCarrier() && this.full().isFull()
  }

  liftHold(): void {
    this.group.full.lift()
    this.ownFull.lift()
  }

  full(): RelayHostFullBackoff {
    return this.group.takesLanes === false || !this.group.deps.on() ? this.ownFull : this.group.full
  }

  ridesCarrier(): boolean {
    const { carrier, deps } = this.group
    return deps.on() && carrier !== null && carrier.state !== 'plain' && !this.laneRefused
  }

  needsOwnLink(): boolean {
    const entry = this.args.entry()
    const renewedAt = entry?.resume?.renewedAt ?? 0
    return !entry?.resume || this.group.now() - renewedAt > RENEW_OWN_CREDENTIAL_AFTER_MS
  }
}
