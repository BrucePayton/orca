import { randomUUID } from 'node:crypto'
import { createConnection, type Socket } from 'node:net'
import { runProcess } from '@orca/process-host'
import {
  SCREEN_READ_BYTES,
  SCREEN_WRITE_BYTES,
  type MacPermissionScreenParams,
  type MacPermissionScreenReply
} from '../../shared/remote-runtime/relay/mobile-mac-permission-contract'
import type { MacPermissionMonitor } from './mobile-mac-permission-monitor'

const ARD_AUTH = 30
const MAX_SESSION_MS = 120_000
const IDLE_MS = 15_000
const CLOSED = { kind: 'closed' } as const

async function appleScreenSharingEnabled(): Promise<boolean> {
  if (process.platform !== 'darwin') {
    return false
  }
  try {
    const result = await runProcess({
      program: '/bin/launchctl',
      args: ['print', 'system/com.apple.screensharing'],
      timeoutMs: 3_000,
      maxOutputBytes: 128 * 1024
    })
    return (
      result.code === 0 &&
      !result.timedOut &&
      result.stdout.includes('/System/Library/LaunchDaemons/com.apple.screensharing.plist')
    )
  } catch {
    return false
  }
}

export type ScreenOwner = {
  connection: string
  device: string
  onDisconnect: (id: string, close: () => void) => () => void
}

type ScreenFrame = Exclude<MacPermissionScreenParams, { action: 'open' }>

// One outstanding read and one ordered writer. A lost frame ends the session; never replay a click.
class ScreenSession {
  readonly id = randomUUID()
  private readSequence = 0
  private writeSequence = 0
  private stage: 'greeting' | 'version' | 'methods' | 'selection' | 'stream' = 'greeting'
  private buffer: Buffer = Buffer.alloc(0)
  private waiting?: () => void
  private closed = false
  private idle?: ReturnType<typeof setTimeout>
  private readonly limit: ReturnType<typeof setTimeout>
  private readonly unwatch: () => void
  private readonly unregister: () => void

  constructor(
    readonly owner: ScreenOwner,
    private readonly socket: Socket,
    private readonly monitor: Pick<MacPermissionMonitor, 'pending' | 'subscribe'>,
    private readonly noticeId: string,
    private readonly release: () => void
  ) {
    this.limit = setTimeout(this.close, MAX_SESSION_MS)
    this.touch()
    this.unwatch = monitor.subscribe(() => {
      if (!monitor.pending(noticeId)) {
        this.close()
      }
    })
    this.unregister = owner.onDisconnect(this.id, this.close)
    socket.on('error', this.close)
    socket.on('end', this.close)
    socket.on('close', this.close)
    socket.on('data', (chunk: Buffer) => {
      if (this.closed) {
        return
      }
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk
      if (this.buffer.length >= SCREEN_READ_BYTES) {
        socket.pause()
      }
      this.waiting?.()
    })
  }

  private touch(): void {
    clearTimeout(this.idle)
    this.idle = setTimeout(this.close, IDLE_MS)
  }

  readonly close = (): void => {
    if (this.closed) {
      return
    }
    this.closed = true
    clearTimeout(this.limit)
    clearTimeout(this.idle)
    this.socket.destroy()
    this.buffer = Buffer.alloc(0)
    this.waiting?.()
    this.unwatch()
    this.release()
    this.unregister()
  }

  private take(): Buffer | null {
    const data = this.buffer
    if (!data.length) {
      return null
    }
    if (this.stage === 'greeting') {
      if (data.length < 12) {
        return null
      }
      if (!data.equals(Buffer.from('RFB 003.889\n'))) {
        this.close()
        return null
      }
      this.stage = 'version'
    } else if (this.stage === 'methods') {
      if (data.length < data[0] + 1) {
        return null
      }
      // Offer only Apple account authentication. Never fall back to no auth or legacy VNC passwords.
      if (data.length !== data[0] + 1 || !data.subarray(1).includes(ARD_AUTH)) {
        this.close()
        return null
      }
      this.stage = 'selection'
      this.buffer = Buffer.alloc(0)
      return Buffer.from([1, ARD_AUTH])
    } else if (this.stage !== 'stream') {
      this.close()
      return null
    }
    this.buffer = data.subarray(SCREEN_READ_BYTES)
    this.socket.resume()
    return data.subarray(0, SCREEN_READ_BYTES)
  }

  private async read(): Promise<MacPermissionScreenReply> {
    let data = this.take()
    if (!data && !this.closed) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer)
          this.waiting = undefined
          resolve()
        }
        const timer = setTimeout(done, 4_000)
        this.waiting = done
      })
      data = this.take()
    }
    return this.closed || !this.monitor.pending(this.noticeId)
      ? CLOSED
      : { kind: 'data', bytes: data?.toString('base64') ?? '' }
  }

  async exchange(frame: ScreenFrame): Promise<MacPermissionScreenReply> {
    if (this.closed || !this.monitor.pending(this.noticeId) || frame.action === 'close') {
      this.close()
      return CLOSED
    }
    this.touch()
    if (frame.action === 'read') {
      if (this.waiting || frame.sequence !== this.readSequence++) {
        this.close()
        return CLOSED
      }
      return this.read()
    }
    const bytes = Buffer.from(frame.bytes, 'base64')
    if (
      frame.sequence !== this.writeSequence++ ||
      bytes.length > SCREEN_WRITE_BYTES ||
      this.socket.writableLength > SCREEN_WRITE_BYTES * 2
    ) {
      this.close()
      return CLOSED
    }
    if (this.stage === 'version' && bytes.equals(Buffer.from('RFB 003.008\n'))) {
      this.stage = 'methods'
    } else if (this.stage === 'selection' && bytes.equals(Buffer.from([ARD_AUTH]))) {
      this.stage = 'stream'
    } else if (this.stage !== 'stream') {
      this.close()
      return CLOSED
    }
    this.socket.write(bytes)
    return { kind: 'ok' }
  }
}

export class MacPermissionScreen {
  private active?: ScreenSession
  private opening = false
  private lastAttempt = 0

  constructor(
    private readonly monitor: Pick<MacPermissionMonitor, 'pending' | 'subscribe'>,
    private readonly enabled = appleScreenSharingEnabled,
    private readonly dial = () => createConnection({ host: '127.0.0.1', port: 5900 })
  ) {}

  async exchange(
    owner: ScreenOwner,
    frame: MacPermissionScreenParams,
    signal?: AbortSignal
  ): Promise<MacPermissionScreenReply> {
    if (signal?.aborted) {
      return CLOSED
    }
    if (frame.action !== 'open') {
      const session = this.active
      return session &&
        session.id === frame.sessionId &&
        session.owner.connection === owner.connection &&
        session.owner.device === owner.device
        ? session.exchange(frame)
        : CLOSED
    }
    if (!this.monitor.pending(frame.noticeId)) {
      return CLOSED
    }
    if (this.active || this.opening || Date.now() - this.lastAttempt < 2_000) {
      return { kind: 'busy' }
    }
    this.lastAttempt = Date.now()
    this.opening = true
    try {
      if (!(await this.enabled())) {
        return { kind: 'sharing-off' }
      }
      if (signal?.aborted || !this.monitor.pending(frame.noticeId)) {
        return CLOSED
      }
      const session = new ScreenSession(owner, this.dial(), this.monitor, frame.noticeId, () => {
        this.active = undefined
      })
      this.active = session
      return { kind: 'open', sessionId: session.id }
    } finally {
      this.opening = false
    }
  }
}
