import { freemem, loadavg, totalmem } from 'node:os'
import { runProcess } from '@orca/process-host'
import type {
  AgentDialectId,
  NodeActiveStatus,
  NodeAvailability,
  NodeHeartbeatFrame,
  NodeIdleTelemetry,
  NodeRegisterFrame,
  SandboxBackend
} from './protocol'

export const DEFAULT_IDLE_THRESHOLD_SEC = 180 as const
export const USER_ACTIVE_PREEMPT_THRESHOLD_SEC = 15 as const

export type ActiveTimeWindow = { startMinute: number; endMinute: number; raw: string }
export type IdleSystemMetrics = { cpuLoad1m: number; memoryFreePct: number }

export type IdleSensorOptions = {
  idleThresholdSec?: number
  activeWindow?: string
  preemptOnUserActive?: boolean
  platform?: NodeJS.Platform
  sampleHidIdleSec?: () => Promise<number | null> | number | null
  sampleSystemMetrics?: () => IdleSystemMetrics
  now?: () => Date
}

export type IdleEvaluationContext = { activeSlots: number; maxSlots: number; draining?: boolean }
export type IdleSensorSnapshot = {
  availability: NodeAvailability
  telemetry: NodeIdleTelemetry
  shouldPreemptIdleTasks: boolean
}

const HID_IDLE_RE = /"HIDIdleTime"\s*=\s*(0x[0-9a-fA-F]+|\d+)/
const ACTIVE_WINDOW_RE = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/
const NS_PER_SECOND = 1_000_000_000n

export function parseIoregHidIdleSec(stdout: string): number | null {
  const match = HID_IDLE_RE.exec(stdout)
  if (!match?.[1]) {
    return null
  }
  try {
    const ns = BigInt(match[1])
    return ns >= 0n ? Number(ns / NS_PER_SECOND) : null
  } catch {
    return null
  }
}

export async function queryMacOsHidIdleSec(timeoutMs = 3_000): Promise<number | null> {
  try {
    const res = await runProcess({ program: 'ioreg', args: ['-c', 'IOHIDSystem'], timeoutMs })
    return res.code === 0 ? parseIoregHidIdleSec(res.stdout) : null
  } catch {
    return null
  }
}

function parseClockMinutes(hourText: string, minText: string, allow24End: boolean): number | null {
  const h = Number.parseInt(hourText, 10)
  const m = Number.parseInt(minText, 10)
  if (!Number.isInteger(h) || !Number.isInteger(m) || m < 0 || m > 59) {
    return null
  }
  if (allow24End && h === 24 && m === 0) {
    return 1440
  }
  return h >= 0 && h <= 23 ? h * 60 + m : null
}

export function parseActiveWindow(spec: string): ActiveTimeWindow {
  const trimmed = spec.trim()
  const match = ACTIVE_WINDOW_RE.exec(trimmed)
  if (!match) {
    throw new Error(`Invalid --active-window "${spec}". Expected HH:MM-HH:MM (e.g. 22:00-08:00).`)
  }
  const startMinute = parseClockMinutes(match[1] ?? '', match[2] ?? '', false)
  const endMinute = parseClockMinutes(match[3] ?? '', match[4] ?? '', true)
  if (startMinute === null || endMinute === null) {
    throw new Error(`Out-of-range time in --active-window "${spec}". Expected 00:00-23:59.`)
  }
  return { startMinute, endMinute, raw: trimmed }
}

export function isTimeInActiveWindow(window: ActiveTimeWindow | null, date: Date): boolean {
  if (!window || window.startMinute === window.endMinute) {
    return true
  }
  const current = date.getHours() * 60 + date.getMinutes()
  return window.startMinute < window.endMinute
    ? current >= window.startMinute && current < window.endMinute
    : current >= window.startMinute || current < window.endMinute
}

export function readDefaultSystemMetrics(): IdleSystemMetrics {
  const load1m = loadavg()[0] ?? 0
  const cpuLoad1m = Number.isFinite(load1m) && load1m >= 0 ? Math.round(load1m * 100) / 100 : 0
  const total = totalmem()
  const free = freemem()
  const rawPct = total > 0 ? Math.round((free / total) * 100) : 0
  return { cpuLoad1m, memoryFreePct: Math.min(100, Math.max(0, rawPct)) }
}

export function computeNodeAvailability(params: {
  draining: boolean
  activeSlots: number
  maxSlots: number
  inAllowedWindow: boolean
  hidIdleSec: number
  idleThresholdSec: number
  userActive: boolean
}): NodeAvailability {
  if (params.draining) {
    return 'draining'
  }
  if (params.activeSlots >= params.maxSlots) {
    return 'slot_full'
  }
  if (!params.inAllowedWindow) {
    return 'outside_window'
  }
  if (params.userActive || params.hidIdleSec < params.idleThresholdSec) {
    return 'user_active_busy'
  }
  return 'idle_ready'
}

const NODE_DIALECTS: AgentDialectId[] = [
  'gemini',
  'codex',
  'claude-code',
  'openclaw',
  'deepseek-harness'
]

export function buildNodeRegisterPayload(
  meta: {
    token: string
    nodeId: string
    tenantId?: string
    hostname: string
    repoRoots: string[]
    maxSlots: number
    defaultSb: 'seatbelt' | 'process-guarded'
  },
  snap: IdleSensorSnapshot
): NodeRegisterFrame {
  const sandboxBackends: SandboxBackend[] =
    meta.defaultSb === 'seatbelt' ? ['seatbelt', 'process-guarded'] : ['process-guarded']
  return {
    type: 'node.register',
    token: meta.token,
    nodeId: meta.nodeId,
    ...(meta.tenantId ? { tenantId: meta.tenantId } : {}),
    hostType: 'aifc-node',
    hostname: meta.hostname,
    repoRoots: meta.repoRoots,
    capabilities: {
      dialects: [...NODE_DIALECTS],
      supportsWorktree: true,
      sandboxBackends,
      maxConcurrentSlots: meta.maxSlots
    },
    availability: snap.availability,
    telemetry: snap.telemetry
  }
}

export function buildNodeHeartbeatPayload(
  nodeId: string,
  activeSlots: number,
  maxSlots: number,
  snap: IdleSensorSnapshot
): NodeHeartbeatFrame {
  const status: NodeActiveStatus = activeSlots > 0 ? 'busy' : 'idle'
  return {
    type: 'node.heartbeat',
    nodeId,
    activeSlots,
    maxSlots,
    status,
    availability: snap.availability,
    telemetry: snap.telemetry,
    timestamp: Date.now()
  }
}

export class AifcIdleSensor {
  readonly idleThresholdSec: number
  readonly activeWindow: ActiveTimeWindow | null
  readonly preemptOnUserActive: boolean

  private readonly platform: NodeJS.Platform
  private readonly sampleHidIdleFn?: () => Promise<number | null> | number | null
  private readonly sampleMetricsFn: () => IdleSystemMetrics
  private readonly nowFn: () => Date
  private preemptCount = 0
  private watchTimer?: ReturnType<typeof setTimeout>

  constructor(opts: IdleSensorOptions = {}) {
    const threshold = opts.idleThresholdSec ?? DEFAULT_IDLE_THRESHOLD_SEC
    if (!Number.isFinite(threshold) || threshold < 0) {
      throw new Error(`idleThresholdSec must be a non-negative number, got: ${threshold}`)
    }
    this.idleThresholdSec = threshold
    this.activeWindow = opts.activeWindow ? parseActiveWindow(opts.activeWindow) : null
    this.preemptOnUserActive = opts.preemptOnUserActive ?? true
    this.platform = opts.platform ?? process.platform
    this.sampleHidIdleFn = opts.sampleHidIdleSec
    this.sampleMetricsFn = opts.sampleSystemMetrics ?? readDefaultSystemMetrics
    this.nowFn = opts.now ?? (() => new Date())
  }

  getPreemptCount(): number {
    return this.preemptCount
  }

  recordPreemption(): number {
    this.preemptCount += 1
    return this.preemptCount
  }

  stopPreemptWatch(): void {
    clearTimeout(this.watchTimer)
    this.watchTimer = undefined
  }

  syncPreemptWatch(opts: {
    pollIntervalMs: number
    shouldWatch: () => boolean
    getContext: () => IdleEvaluationContext
    onSnapshot: (snap: IdleSensorSnapshot) => Promise<void>
  }): void {
    this.stopPreemptWatch()
    if (!this.preemptOnUserActive || !opts.shouldWatch()) {
      return
    }
    this.watchTimer = setTimeout(() => {
      void this.sample(opts.getContext())
        .then((snap) => opts.onSnapshot(snap))
        .finally(() => this.syncPreemptWatch(opts))
    }, opts.pollIntervalMs)
    this.watchTimer.unref()
  }

  async sample(ctx: IdleEvaluationContext): Promise<IdleSensorSnapshot> {
    const rawHid = this.sampleHidIdleFn
      ? await this.sampleHidIdleFn()
      : this.platform === 'darwin'
        ? await queryMacOsHidIdleSec()
        : null
    const fallbackSec = Math.max(this.idleThresholdSec, USER_ACTIVE_PREEMPT_THRESHOLD_SEC)
    const hidIdleSec =
      typeof rawHid === 'number' && Number.isFinite(rawHid) && rawHid >= 0
        ? Math.floor(rawHid)
        : fallbackSec
    const activeCutoff =
      this.idleThresholdSec > 0
        ? Math.min(USER_ACTIVE_PREEMPT_THRESHOLD_SEC, this.idleThresholdSec)
        : 0
    const userActive = hidIdleSec < activeCutoff
    const inAllowedWindow = isTimeInActiveWindow(this.activeWindow, this.nowFn())
    const sys = this.sampleMetricsFn()
    const telemetry: NodeIdleTelemetry = {
      hidIdleSec,
      cpuLoad1m: sys.cpuLoad1m,
      memoryFreePct: sys.memoryFreePct,
      userActive,
      inAllowedWindow,
      preemptCount: this.preemptCount
    }
    const availability = computeNodeAvailability({
      draining: Boolean(ctx.draining),
      activeSlots: ctx.activeSlots,
      maxSlots: ctx.maxSlots,
      inAllowedWindow,
      hidIdleSec,
      idleThresholdSec: this.idleThresholdSec,
      userActive
    })
    return {
      availability,
      telemetry,
      shouldPreemptIdleTasks: this.preemptOnUserActive && userActive
    }
  }
}
