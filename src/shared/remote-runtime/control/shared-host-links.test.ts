// How the shares of one computer dial it between them, with their own links stood in.
import { describe, expect, it } from 'vitest'
import type { PairedRuntimeConnection } from '../pairing/paired-runtime-connection'
import type { RelayClientPlatform } from '../relay/client/relay-client-platform'
import { RemoteRuntimeClientError } from '../remote-runtime-client-error'
import type {
  AuthenticatedRuntimeChannelEvents,
  AuthenticatedRuntimeChannelOpener
} from './remote-runtime-authenticated-channel'
import { SharedHostLinks } from './shared-host-links'

const SECOND = 1_000

function computerWithShares(names: readonly string[]) {
  const clock = { now: 0 }
  const dials: { share: string; events: AuthenticatedRuntimeChannelEvents }[] = []
  const links = new SharedHostLinks({ on: () => true, now: () => clock.now, random: () => 1 })
  const closed: string[] = []
  const shares = names.map((share) => {
    const connection: PairedRuntimeConnection = {
      endpoint: 'orca-relay:test',
      hostPublicKeyB64: 'host-key',
      pairedDeviceId: share,
      credential: { kind: 'device-key', deviceId: share, sign: async () => new Uint8Array(64) }
    }
    const member = links.member({
      connection,
      relayHostId: 'host',
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: no lane opens here, so no platform call is made.
      platform: {} as RelayClientPlatform,
      entry: () => undefined,
      noteDialFailed: () => {}
    })
    const own: AuthenticatedRuntimeChannelOpener = (events) => {
      dials.push({ share, events })
      return {
        ok: true,
        channel: {
          state: () => 'connecting',
          sendText: () => true,
          sendBinary: () => true,
          close: () => {}
        }
      }
    }
    const open = () =>
      member.opener(
        own,
        []
      )({
        onTransportOpen: () => {},
        onAuthenticating: () => {},
        onAuthenticated: () => {},
        onText: () => {},
        onBinary: () => {},
        onAnswer: () => {},
        onClosed: (_error, _reason, close) => void closed.push(`${share} ${close?.code}`)
      })
    return { member, open }
  })
  const answer = (code: number) =>
    dials
      .at(-1)!
      .events.onClosed(
        new RemoteRuntimeClientError('remote_runtime_unavailable', 'closed'),
        'socket_close',
        { code, reason: '' }
      )
  return { clock, dials, shares, answer, closed }
}

describe('the shares of one computer', () => {
  it('dials a full computer once for all of them, each wait twice the last, up to five minutes', () => {
    const { clock, dials, shares, answer, closed } = computerWithShares(['a', 'b', 'c'])
    const waits: number[] = []
    for (let refusal = 0; refusal < 8; refusal += 1) {
      const before = dials.length
      shares.forEach((share) => share.open())
      expect(dials.length).toBe(before + 1)
      answer(4429)
      waits.push(shares[1]!.member.heldMs() / SECOND)
      // As the share list's read does every 30 s: none of them dials before the wait is over.
      clock.now += shares[1]!.member.heldMs() - 1
      expect(shares.map((share) => share.open().ok)).toEqual([false, false, false])
      expect(dials.length).toBe(before + 1)
      clock.now += 1
    }
    expect(waits).toEqual([5, 10, 20, 40, 80, 160, 300, 300])
    expect(closed.slice(0, 3).toSorted()).toEqual(['a 4429', 'b 4429', 'c 4429'])
  })

  it('dials at once when asked to, and keeps the wait growing until it is let in', () => {
    const { shares, dials, answer } = computerWithShares(['a'])
    const [share] = shares
    share!.open()
    answer(4429)
    share!.member.liftHold()
    expect(share!.member.heldMs()).toBe(0)
    expect(share!.member.hostFull()).toBe(true)
    share!.open()
    answer(4429)
    expect(share!.member.heldMs()).toBe(10 * SECOND)
    share!.member.liftHold()
    share!.open()
    dials.at(-1)!.events.onAuthenticated()
    expect(share!.member.hostFull()).toBe(false)
    answer(1006)
    share!.open()
    answer(4429)
    expect(share!.member.heldMs()).toBe(5 * SECOND)
  })
})
