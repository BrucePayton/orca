import { SCREEN_WRITE_BYTES } from '../../../src/shared/remote-runtime/relay/mobile-mac-permission-contract'
import type { RpcClient } from '../transport/rpc/rpc-client-contract'
import { screenFrame } from './mac-permission-rpc'

// noVNC's raw channel runs over the paired RPC client. The WebView never opens a network socket.
export class MacScreenChannel {
  readyState: 'open' | 'closed' = 'open'
  protocol = ''
  binaryType = 'arraybuffer'
  onopen: (() => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  onerror: (() => void) | null = null
  private readonly stop = new AbortController()
  private queued = 0
  private writes = Promise.resolve()
  private outgoing = 0

  constructor(
    private readonly client: RpcClient,
    private readonly sessionId: string
  ) {}

  async receive(): Promise<void> {
    const { signal } = this.stop
    let sequence = 0
    try {
      while (!signal.aborted) {
        const reply = await screenFrame(
          this.client,
          {
            action: 'read',
            sessionId: this.sessionId,
            sequence: sequence++
          },
          signal
        )
        if (signal.aborted || reply.kind !== 'data') {
          break
        }
        if (reply.bytes) {
          const raw = atob(reply.bytes)
          const data = new Uint8Array(raw.length)
          for (let i = 0; i < data.length; i++) {
            data[i] = raw.charCodeAt(i)
          }
          this.onmessage?.(new MessageEvent('message', { data: data.buffer }))
        }
      }
    } catch {
      // Switching connections invalidates the session and every input in flight.
    }
    this.close()
  }

  send(bytes: Uint8Array): void {
    const { signal } = this.stop
    if (signal.aborted || bytes.length > SCREEN_WRITE_BYTES || this.queued >= 128) {
      this.close()
      return
    }
    // noVNC reuses its send buffer as soon as send returns.
    const encoded = btoa(String.fromCharCode(...bytes))
    this.queued++
    this.writes = this.writes
      .then(async () => {
        this.queued--
        if (signal.aborted) {
          return
        }
        const reply = await screenFrame(
          this.client,
          {
            action: 'write',
            sessionId: this.sessionId,
            sequence: this.outgoing++,
            bytes: encoded
          },
          signal
        )
        if (reply.kind !== 'ok') {
          this.close()
        }
      })
      .catch(() => this.close())
  }

  close(): void {
    if (this.stop.signal.aborted) {
      return
    }
    this.readyState = 'closed'
    this.stop.abort()
    void screenFrame(this.client, { action: 'close', sessionId: this.sessionId }).catch(() => {})
    queueMicrotask(() => this.onclose?.(new CloseEvent('close')))
  }
}
