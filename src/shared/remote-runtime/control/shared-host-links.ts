import type { AuthenticatedRuntimeChannelOpener } from './remote-runtime-authenticated-channel'
import {
  LinkGroup,
  LinkMember,
  type SharedHostLinkArgs,
  type SharedHostLinksDeps
} from './shared-host-link-group'
import { LinkOpening } from './shared-host-link-opening'

export type SharedHostLinkMember = {
  /** Opens this share's channel: on the host's one link when it takes lanes, else by `own`. */
  opener: (
    own: AuthenticatedRuntimeChannelOpener,
    clientCapabilities: readonly string[]
  ) => AuthenticatedRuntimeChannelOpener
  /** How long until this share may dial a host that was full; 0 when it may now. */
  heldMs: () => number
  /** Its host refused the last dial for want of room. */
  hostFull: () => boolean
  liftHold: () => void
}

/**
 * One Relay link per computer for every agent it shares with this one. The first share to open dials;
 * the rest wait for it, then each signs in with its own key on a lane of that link, so the host still
 * checks and ends each share apart. A host without lanes gets a link per share, as before.
 */
export class SharedHostLinks {
  private readonly groups = new Map<string, LinkGroup>()

  constructor(private readonly deps: SharedHostLinksDeps = { on: () => true }) {}

  member(args: SharedHostLinkArgs): SharedHostLinkMember {
    const key = `${args.relayHostId}\n${args.connection.hostPublicKeyB64}`
    let group = this.groups.get(key)
    if (!group) {
      group = new LinkGroup(this.deps)
      this.groups.set(key, group)
    }
    const member = new LinkMember(group, args)
    return {
      opener: (own, clientCapabilities) => (events) =>
        new LinkOpening(member, own, clientCapabilities, events).start(),
      heldMs: () => member.heldMs(),
      hostFull: () => member.hostFull(),
      liftHold: () => member.liftHold()
    }
  }
}
