import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { runProcess } from '@orca/process-host'
import type { MacPermissionSnapshot } from '../../shared/remote-runtime/relay/mobile-mac-permission-contract'
import { LOOKBACK_MINUTES, MacPermissionLedger } from './mobile-mac-permission-ledger'
import { spawnTccLogStream, type LogStreamChild } from './macos-tcc-prompt-watch'

const FILTER =
  'subsystem == "com.apple.TCC" AND process == "tccd" AND (eventMessage BEGINSWITH "AUTHREQ_RESULT:" OR (eventMessage BEGINSWITH "AUTHREQ_PROMPTING:" AND eventMessage CONTAINS "com.stablyai.orca"))'

// The desktop's one-time Full Disk Access hint stops listening when dismissed. A phone needs every occurrence.
export class MacPermissionMonitor {
  private stream?: LogStreamChild
  private ready?: Promise<void>
  private ledger?: MacPermissionLedger
  private version = randomUUID()
  private idle?: ReturnType<typeof setTimeout>
  private readonly listeners = new Set<() => void>()

  subscribe(callback: () => void): () => void {
    this.listeners.add(callback)
    return () => this.listeners.delete(callback)
  }

  private changed(): void {
    this.version = randomUUID()
    for (const callback of this.listeners) {
      callback()
    }
  }

  pending(id: string): boolean {
    return this.ledger?.pending(id, Date.now()) === true
  }

  stop(): void {
    const child = this.stream
    this.stream = undefined
    this.ledger = undefined
    this.ready = undefined
    clearTimeout(this.idle)
    child?.stdin.destroy()
    child?.kill('SIGTERM')
    this.changed()
  }

  private async start(uid: number): Promise<void> {
    const child = spawnTccLogStream(FILTER, 'ndjson')
    this.stream = child
    const lost = () => {
      if (child === this.stream) {
        this.stop()
      }
    }
    child.on('error', lost)
    child.on('exit', lost)
    child.stderr.resume()
    const reader = createInterface({ input: child.stdout })
    reader.on('close', lost)
    const ledger = new MacPermissionLedger(uid)
    // Start live first. Replay includes prompts that opened while the phone was disconnected.
    const duringReplay: string[] = []
    reader.on('line', (line) => {
      if (this.stream !== child) {
        return
      }
      if (this.ledger) {
        if (ledger.consume(line)) {
          this.changed()
        }
      } else if (duringReplay.length < 4096) {
        duringReplay.push(line)
      } else {
        lost()
      }
    })
    try {
      const result = await runProcess({
        program: '/usr/bin/log',
        args: [
          'show',
          '--last',
          `${LOOKBACK_MINUTES}m`,
          '--style',
          'ndjson',
          '--predicate',
          FILTER
        ],
        maxOutputBytes: 8 * 1024 * 1024,
        timeoutMs: 6_000
      })
      if (this.stream !== child) {
        return
      }
      if (result.code === 0 && !result.timedOut && !result.outputTruncated) {
        for (const line of result.stdout.split('\n')) {
          ledger.consume(line)
        }
      }
    } catch {
      // A restricted history read need not prevent live observation.
    }
    if (this.stream === child) {
      for (const line of duringReplay) {
        ledger.consume(line)
      }
      duringReplay.length = 0
      ledger.expire(Date.now())
      this.ledger = ledger
      this.changed()
    }
  }

  async watch(after?: string, signal?: AbortSignal): Promise<MacPermissionSnapshot> {
    const uid = process.getuid?.()
    if (process.platform !== 'darwin' || uid === undefined) {
      return { version: this.version, status: 'unsupported', notices: [] }
    }
    clearTimeout(this.idle)
    this.idle = setTimeout(() => this.stop(), 60_000)
    this.idle.unref()
    this.ready ??= this.start(uid).catch(() => this.stop())
    await this.ready
    if (this.ledger && after === this.version && !signal?.aborted) {
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer)
          unsubscribe()
          signal?.removeEventListener('abort', finish)
          resolve()
        }
        const timer = setTimeout(finish, 12_000)
        const unsubscribe = this.subscribe(finish)
        signal?.addEventListener('abort', finish, { once: true })
      })
    }
    if (this.ledger?.expire(Date.now())) {
      this.changed()
    }
    return {
      version: this.version,
      status: this.ledger ? 'watching' : 'unavailable',
      notices: this.ledger?.list() ?? []
    }
  }
}
