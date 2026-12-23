// The host half of link lanes: a teammate's Orca holds one Relay link for every agent shared with it,
// and each lane of that link is a socket of its own to everything below, with its own handshake, key
// auth, grant and close. Which device may sign in on one is decided in mobile-socket-device-key.ts.
import { EventEmitter } from 'node:events'
import type { WebSocket } from 'ws'
import {
  decodeLaneFrame,
  encodeLaneClose,
  encodeLaneMessage,
  isLaneKind,
  LaneMessageAssembler,
  LaneOpcode,
  MAX_LANES_PER_LINK,
  type LaneFrame
} from '../../../../shared/remote-runtime/protocol/relay-link-lanes'
import { REMOTE_RUNTIME_MAX_INBOUND_FRAME_BYTES } from '../../../../shared/remote-runtime/remote-runtime-memory-limits'
import type {
  AuthenticatedMobileSocket,
  MobileSocketTransport,
  MobileSocketTransportMetadata
} from './mobile-socket-transport'

type RelayMetadata = Extract<MobileSocketTransportMetadata, { transport: 'relay' }>
type SendFrame = (frame: Uint8Array) => boolean

/** What a lane's channel uses of a `ws` socket. */
class LaneSocket extends EventEmitter {
  readonly OPEN = 1
  readonly CLOSED = 3
  readyState = 1
  readonly assembler = new LaneMessageAssembler(REMOTE_RUNTIME_MAX_INBOUND_FRAME_BYTES)

  constructor(
    private readonly lane: number,
    private readonly link: WebSocket,
    private readonly sendFrame: SendFrame,
    readonly metadata: RelayMetadata,
    private readonly onEnd: () => void
  ) {
    super()
  }

  /** The link's: a lane's queue waits for the wire exactly when the link's does. */
  get bufferedAmount(): number {
    return this.link.bufferedAmount
  }

  send(message: string | Uint8Array): void {
    if (this.readyState !== this.OPEN) {
      return
    }
    if (!encodeLaneMessage(this.lane, message).every((frame) => this.sendFrame(frame))) {
      this.terminate()
    }
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === this.OPEN) {
      this.sendFrame(encodeLaneClose(this.lane, code, reason))
      this.end(code, reason)
    }
  }

  terminate(): void {
    this.close(1006)
  }

  /** The client or the link closed it: nothing is left to tell. */
  end(code: number, reason: string): void {
    if (this.readyState === this.OPEN) {
      this.readyState = this.CLOSED
      this.onEnd()
      this.emit('close', code, Buffer.from(reason))
    }
  }
}

export class RelayLinkLanes implements MobileSocketTransport {
  private readonly byLink = new Map<WebSocket, Map<number, LaneSocket>>()
  private readonly clientIds = new Map<WebSocket, string>()
  private messageHandler: Parameters<MobileSocketTransport['onMessage']>[0] | null = null
  private closeHandler: Parameters<MobileSocketTransport['onConnectionClose']>[0] | null = null

  onMessage(handler: Parameters<MobileSocketTransport['onMessage']>[0]): void {
    this.messageHandler = handler
  }

  onConnectionClose(handler: Parameters<MobileSocketTransport['onConnectionClose']>[0]): void {
    this.closeHandler = handler
  }

  setClientId(ws: WebSocket, clientId: string): void {
    this.clientIds.set(ws, clientId)
  }

  /** Ends the device's lanes and nothing else on their links. */
  terminateClientConnections(clientId: string): number {
    const sockets = Array.from(this.clientIds).filter(([, id]) => id === clientId)
    sockets.forEach(([ws]) => ws.terminate())
    return sockets.length
  }

  metadataFor(ws: WebSocket): MobileSocketTransportMetadata {
    for (const lanes of this.byLink.values()) {
      for (const lane of lanes.values()) {
        if (asWebSocket(lane) === ws) {
          return lane.metadata
        }
      }
    }
    throw new Error('unknown_lane')
  }

  /** Takes a lane frame off a signed-in link; false for bytes that aren't one, or a link that carries none. */
  route(link: AuthenticatedMobileSocket, bytes: Uint8Array, sendFrame: SendFrame): boolean {
    const metadata = laneMetadata(link)
    if (!metadata || !isLaneKind(bytes)) {
      return false
    }
    const frame = decodeLaneFrame(bytes)
    if (!frame) {
      return true
    }
    if (frame.opcode === LaneOpcode.Open) {
      this.open(link.ws, frame.lane, metadata, sendFrame)
      return true
    }
    const lane = this.byLink.get(link.ws)?.get(frame.lane)
    if (lane) {
      this.deliver(lane, frame)
    }
    return true
  }

  /** The link closed, so every lane on it did. */
  closeLink(ws: WebSocket): void {
    for (const lane of Array.from(this.byLink.get(ws)?.values() ?? [])) {
      lane.end(1006, '')
    }
    this.byLink.delete(ws)
  }

  private open(
    link: WebSocket,
    number: number,
    metadata: RelayMetadata,
    sendFrame: SendFrame
  ): void {
    const lanes = this.byLink.get(link) ?? new Map<number, LaneSocket>()
    if (lanes.has(number)) {
      return
    }
    if (lanes.size >= MAX_LANES_PER_LINK) {
      sendFrame(encodeLaneClose(number, 1013, 'Too many lanes'))
      return
    }
    this.byLink.set(link, lanes)
    const lane: LaneSocket = new LaneSocket(number, link, sendFrame, metadata, () => {
      lanes.delete(number)
      const ws = asWebSocket(lane)
      const clientId = this.clientIds.get(ws) ?? null
      this.clientIds.delete(ws)
      const others = clientId !== null && Array.from(this.clientIds.values()).includes(clientId)
      this.closeHandler?.(clientId, ws, others)
    })
    lanes.set(number, lane)
  }

  private deliver(lane: LaneSocket, frame: LaneFrame): void {
    if (frame.opcode === LaneOpcode.Close) {
      lane.end(1000, '')
      return
    }
    const read = lane.assembler.add(frame)
    if (read.kind === 'message') {
      this.messageHandler?.(read.message, (reply) => lane.send(reply), asWebSocket(lane))
    } else if (read.kind === 'invalid') {
      lane.close(1009)
    }
  }
}

/** Only a teammate's own desktop, on its own Relay connection, carries lanes: never a lane itself. */
function laneMetadata(link: AuthenticatedMobileSocket): RelayMetadata | null {
  const { device, transport } = link
  return transport.transport === 'relay' &&
    !transport.carrier &&
    device.botShare &&
    device.scope === 'runtime'
    ? { ...transport, carrier: { deviceId: device.deviceId, share: device.botShare } }
    : null
}

function asWebSocket(lane: LaneSocket): WebSocket {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: LaneSocket implements every member the socket's channel and close paths use.
  return lane as unknown as WebSocket
}
