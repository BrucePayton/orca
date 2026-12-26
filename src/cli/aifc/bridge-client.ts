import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { hostname as osHostname } from 'node:os'
import { WebSocket, type RawData } from 'ws'
import * as mounter from './asset-mounter'
import * as idle from './idle-sensor'
import * as proto from './protocol'
import { resolveCanonicalPath, resolveEffectiveSandboxBackend } from './sandbox'
import * as wtOps from './worktree-ops'

type LogFn = (level: 'info' | 'warn' | 'error', message: string) => void
type OptTimers = { reconnectInitialDelayMs?: number; reconnectMaxDelayMs?: number }
type OptRuntime = { heartbeatIntervalMs?: number; idlePollIntervalMs?: number; onLog?: LogFn }
type OptSb = { sandboxBackend?: 'seatbelt' | 'process-guarded'; worktreeBaseDir?: string }
type OptAuth = { gatewayUrl: string; token: string; nodeId?: string; tenantId?: string }
type OptHost = { hostname?: string; repoRoots: readonly string[]; cwd?: string; maxSlots?: number }
type OptIdleA = { idleThresholdSec?: number; activeWindow?: string; preemptOnUserActive?: boolean }
type OptIdle = OptIdleA & { idleSensor?: idle.AifcIdleSensor }
export type AifcBridgeOptions = OptAuth & OptHost & OptSb & OptTimers & OptRuntime & OptIdle

type SessionStop = 'cancelled' | 'timeout' | 'preempted'
type SessionHead = { id: string; wt: string; params: proto.DispatchExecuteParams }
type SessionTail = { child: ChildProcess | null; stop: SessionStop | null }
type ActiveSession = SessionHead & SessionTail & { priority: proto.DispatchPriority }
type TimerHandle = ReturnType<typeof setTimeout>
type ValidPlan = mounter.ValidDispatchPlan
type FailTuple = [proto.DispatchFailureReason, string, proto.SandboxBackend, (number | null)?]

const DEF_CMD = 'printf "%s\\n" "[aifc-bridge] executed dispatch $AIFC_DISPATCH_ID ($AIFC_DIALECT)"'
const isObj = (v: unknown): v is Record<string, unknown> =>
  Boolean(v && typeof v === 'object' && !Array.isArray(v))
const rpcErr = (code: string, msg: string) => new wtOps.WorktreeOperationError(code, msg)

export class AifcNodeBridgeClient {
  readonly nodeId: string
  readonly hostname: string
  readonly maxSlots: number
  readonly repoRoots: string[]
  readonly idleSensor: idle.AifcIdleSensor
  private readonly opts: AifcBridgeOptions
  private readonly defSb: 'seatbelt' | 'process-guarded'
  private readonly worktrees: wtOps.AifcWorktreeManager
  private ws: WebSocket | null = null
  private st = { stop: false, reg: false, tries: 0, hbMs: 30_000 }
  private timers: { hb?: TimerHandle; rc?: TimerHandle } = {}
  private readonly active = new Map<string, ActiveSession>()
  private readonly exited = new Map<string, proto.WorkerLivenessState>()

  constructor(opts: AifcBridgeOptions) {
    this.opts = opts
    this.hostname = opts.hostname ?? osHostname()
    this.nodeId = opts.nodeId?.trim() || `aifc-node-${this.hostname}`
    this.maxSlots = opts.maxSlots ?? 4
    this.repoRoots = wtOps.normalizeRepoWhitelist(opts.repoRoots, opts.cwd)
    this.defSb = resolveEffectiveSandboxBackend(opts.sandboxBackend ?? 'seatbelt')
    this.st.hbMs = opts.heartbeatIntervalMs ?? proto.NODE_HEARTBEAT_INTERVAL_MS
    this.idleSensor = opts.idleSensor ?? new idle.AifcIdleSensor(opts)
    const wtA = { allowedRepoRoots: this.repoRoots, nodeId: this.nodeId }
    this.worktrees = new wtOps.AifcWorktreeManager({
      ...wtA,
      worktreeBaseDir: opts.worktreeBaseDir
    })
  }

  start(): void {
    this.st.stop = false
    this.connect()
  }

  async stop(): Promise<void> {
    this.st = { ...this.st, stop: true, reg: false }
    clearTimeout(this.timers.hb)
    clearTimeout(this.timers.rc)
    this.idleSensor.stopPreemptWatch()
    await Promise.all([...this.active.values()].map((s) => this.killSession(s, 'cancelled')))
    const socket = this.ws
    this.ws = null
    if (socket && socket.readyState !== WebSocket.CLOSED) {
      await new Promise<void>((resolve) => {
        socket.once('close', () => resolve())
        socket.close(1000, 'aifc_bridge_shutdown')
        setTimeout(() => (socket.terminate(), resolve()), 1_000).unref()
      })
    }
  }

  private idleCtx(): idle.IdleEvaluationContext {
    return { activeSlots: this.active.size, maxSlots: this.maxSlots, draining: this.st.stop }
  }

  private async sendRegisterFrame(socket: WebSocket): Promise<void> {
    const snap = await this.idleSensor.sample(this.idleCtx())
    if (!this.st.stop && socket.readyState === WebSocket.OPEN) {
      const a = { token: this.opts.token, nodeId: this.nodeId, tenantId: this.opts.tenantId }
      const b = { hostname: this.hostname, repoRoots: this.repoRoots, maxSlots: this.maxSlots }
      const reg = idle.buildNodeRegisterPayload({ ...a, ...b, defaultSb: this.defSb }, snap)
      this.sendRaw(socket, reg)
    }
  }

  private connect(): void {
    if (this.st.stop) {
      return
    }
    const socket = new WebSocket(this.opts.gatewayUrl)
    this.ws = socket
    let sent = false
    const regOnce = (): void => {
      if (!sent && socket.readyState === WebSocket.OPEN) {
        sent = true
        void this.sendRegisterFrame(socket)
      }
    }
    socket.on('open', () => (this.opts.onLog?.('info', `Connected ${this.nodeId}`), regOnce()))
    socket.on('message', (data: RawData) => this.onMessage(socket, data, regOnce))
    socket.on('error', (e: Error) => this.opts.onLog?.('warn', `WS (${this.nodeId}): ${e.message}`))
    socket.on('close', () => {
      if (this.ws === socket) {
        this.ws = null
      }
      this.st.reg = false
      clearTimeout(this.timers.hb)
      if (!this.st.stop) {
        const base = (this.opts.reconnectInitialDelayMs ?? 1_000) * 2 ** this.st.tries++
        const delay = Math.min(this.opts.reconnectMaxDelayMs ?? 30_000, base)
        this.timers.rc = setTimeout(() => this.connect(), delay)
      }
    })
  }

  private scheduleHeartbeat(): void {
    clearTimeout(this.timers.hb)
    if (!this.st.stop && this.st.reg) {
      this.timers.hb = setTimeout(() => void this.emitHeartbeat(), this.st.hbMs)
    }
  }

  private async emitHeartbeat(): Promise<void> {
    if (this.st.stop || !this.st.reg || this.ws?.readyState !== WebSocket.OPEN) {
      return
    }
    const snap = await this.idleSensor.sample(this.idleCtx())
    await this.preemptIdleSessions(snap)
    if (!this.st.stop && this.st.reg && this.ws?.readyState === WebSocket.OPEN) {
      const hb = idle.buildNodeHeartbeatPayload(this.nodeId, this.active.size, this.maxSlots, snap)
      this.sendRaw(this.ws, hb)
      this.scheduleHeartbeat()
    }
  }

  private syncPreemptWatch(): void {
    const shouldWatch = () =>
      !this.st.stop && [...this.active.values()].some((s) => s.priority === 'idle' && !s.stop)
    const pollIntervalMs = this.opts.idlePollIntervalMs ?? 2_000
    const getContext = () => this.idleCtx()
    const onSnapshot = (snap: idle.IdleSensorSnapshot) => this.preemptIdleSessions(snap)
    this.idleSensor.syncPreemptWatch({ pollIntervalMs, shouldWatch, getContext, onSnapshot })
  }

  private async preemptIdleSessions(snap: idle.IdleSensorSnapshot): Promise<void> {
    if (!snap.shouldPreemptIdleTasks) {
      return
    }
    for (const s of this.active.values()) {
      if (s.priority === 'idle' && s.stop === null) {
        this.idleSensor.recordPreemption()
        await this.killSession(s, 'preempted')
        const p = s.params
        const ids = { dispatchId: p.dispatchId, runId: p.runId, taskId: p.taskId }
        const reason = 'user_active' as const
        const meta = { nodeId: this.nodeId, reason, hidIdleSec: snap.telemetry.hidIdleSec }
        this.sendEvt('node.preempted', { ...ids, ...meta, ts: Date.now() })
      }
    }
  }

  private onMessage(socket: WebSocket, raw: RawData, regOnce: () => void): void {
    let f: unknown = null
    try {
      f = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'))
    } catch {}
    if (!isObj(f)) {
      return
    }
    if (f.type === 'event' && (f.event === 'node.bridge.ready' || f.event === 'inbound.ready')) {
      const hb = isObj(f.data) ? f.data.heartbeatIntervalMs : 0
      if (typeof hb === 'number' && hb > 0) {
        this.st.hbMs = hb
      }
      regOnce()
    } else if (proto.isNodeRegisterOkFrame(f)) {
      const hbMs = f.heartbeatIntervalMs > 0 ? f.heartbeatIntervalMs : this.st.hbMs
      this.st = { ...this.st, reg: true, tries: 0, hbMs }
      this.scheduleHeartbeat()
    } else if (proto.isNodeRegisterErrorFrame(f)) {
      this.opts.onLog?.('error', `Node registration rejected: ${f.error}`)
    } else if (proto.isNodeRpcRequestFrame(f)) {
      void this.onRpc(socket, f)
    }
  }

  private async onRpc(socket: WebSocket, req: proto.NodeRpcRequestFrame): Promise<void> {
    try {
      const result = await this.dispatchRpc(req)
      this.sendRaw(socket, { type: 'res', id: req.id, ok: true, result })
    } catch (err) {
      const code = err instanceof wtOps.WorktreeOperationError ? err.code : 'INTERNAL_ERROR'
      const message = err instanceof Error ? err.message : String(err)
      this.sendRaw(socket, { type: 'res', id: req.id, ok: false, error: { code, message } })
    }
  }

  private async dispatchRpc(req: proto.NodeRpcRequestFrame): Promise<unknown> {
    switch (req.method) {
      case 'worktree.provision':
        return this.worktrees.provision(req.params)
      case 'dispatch.execute':
        return this.startDispatch(req.params)
      case 'dispatch.cancel': {
        const s = this.active.get(req.params.dispatchId)
        const ok = Boolean(s && (await this.killSession(s, 'cancelled'), true))
        return { cancelled: ok }
      }
      case 'dispatch.probe': {
        const child = this.active.get(req.params.dispatchId)?.child ?? null
        const fb = this.exited.get(req.params.dispatchId) ?? 'confirmed_exited'
        return { liveness: wtOps.isWorktreeProcessAlive(child) ? 'verified_alive' : fb }
      }
      case 'worktree.merge':
        return this.worktrees.merge(req.params)
      case 'worktree.cleanup': {
        const wt = resolveCanonicalPath(req.params.worktreePath)
        const onWt = [...this.active.values()].filter((s) => s.wt === wt)
        await Promise.all(onWt.map((s) => this.killSession(s, 'cancelled')))
        return this.worktrees.cleanup(req.params)
      }
    }
  }

  private startDispatch(p: proto.DispatchExecuteParams): proto.DispatchExecuteResult {
    const id = p.dispatchId
    const preErr: [string, string] | false =
      (this.st.stop && ['NODE_DRAINING', 'Node is shutting down']) ||
      (this.active.has(id) && ['DUPLICATE_DISPATCH', `Dispatch already running: ${id}`]) ||
      (this.active.size >= this.maxSlots && ['MAX_SLOTS_EXCEEDED', `Max slots (${this.maxSlots})`])
    if (preErr) {
      throw rpcErr(preErr[0], preErr[1])
    }
    const envCmd = process.env.AIFC_AGENT_COMMAND || DEF_CMD
    const auth = (wt: string) => this.worktrees.isAuthorizedWorktreeOrRepo(wt)
    const plan = mounter.prepareDispatchExecutionPlan(p, this.defSb, auth, envCmd)
    if (!plan.ok) {
      this.emitFail(p, ['sandbox_blocked', plan.detail, plan.sb])
      throw rpcErr('SANDBOX_BLOCKED', plan.detail)
    }
    const head = { id: p.dispatchId, wt: plan.wt, params: p }
    const s: ActiveSession = { ...head, priority: p.priority ?? 'normal', child: null, stop: null }
    this.active.set(p.dispatchId, s)
    this.syncPreemptWatch()
    void this.runSession(s, p, plan)
    return { accepted: true, sessionId: `ses_${randomUUID()}` }
  }

  private async runSession(s: ActiveSession, p: proto.DispatchExecuteParams, pl: ValidPlan) {
    const onChild = (c: ChildProcess): void => void (s.child = c)
    const onLog = (d: proto.DispatchLogEventData): void => this.sendEvt('dispatch.log', d)
    const onTimeout = (): void => void this.killSession(s, 'timeout')
    const isStopped = (): boolean => s.stop !== null
    const base = { params: p, plan: pl, nodeId: this.nodeId, onChild, onLog, onTimeout, isStopped }
    try {
      const out = await mounter.runMountedDispatchSteps(base)
      if (s.stop === 'preempted') {
        return
      }
      const m = out.main
      if (s.stop) {
        const msg = s.stop === 'cancelled' ? 'Cancelled by gateway' : `Timed out (${out.maxMs}ms)`
        this.emitFail(p, [s.stop, msg, pl.sb, m.code])
      } else if (m.err || m.code !== 0) {
        const detail = m.err || m.stderr || `Exit ${m.code}`
        this.emitFail(p, ['process_exited', detail, pl.sb, m.code ?? 1])
      } else {
        const baseSha = this.worktrees.getManagedRecord(pl.wt)?.baseHeadSha
        const git = await wtOps.collectWorktreeGitState(pl.wt, baseSha)
        const ids = { dispatchId: p.dispatchId, runId: p.runId, taskId: p.taskId }
        const { gatePassed, exitCode } = out
        const g1 = { commitSha: git.commitSha, changedFiles: git.changedFiles, gatePassed }
        const g2 = { gateCommand: p.gateCommand ?? pl.cmd, sandboxBackend: pl.sb, exitCode }
        const summary = `Completed ${p.dispatchId} (${git.changedFiles.length} changed file(s))`
        this.sendEvt('dispatch.completed', { ...ids, ...g1, ...g2, summary })
      }
    } finally {
      this.active.delete(p.dispatchId)
      this.exited.set(p.dispatchId, 'confirmed_exited')
      this.syncPreemptWatch()
    }
  }

  private async killSession(s: ActiveSession, reason: SessionStop): Promise<void> {
    s.stop ??= reason
    this.active.delete(s.id)
    this.exited.set(s.id, 'confirmed_exited')
    await wtOps.terminateWorktreeProcess(s.child)
    mounter.unmountDispatchAssets(s.wt)
  }

  private emitFail(p: proto.DispatchExecuteParams, [reason, detail, sb, c]: FailTuple): void {
    const ids = { dispatchId: p.dispatchId, runId: p.runId, taskId: p.taskId }
    const exit = typeof c === 'number' ? { exitCode: c } : {}
    this.sendEvt('dispatch.failed', { ...ids, reason, detail, ...exit, sandboxBackend: sb })
  }

  private sendEvt<E extends proto.NodeEventName>(event: E, data: proto.NodeEventDataMap[E]): void {
    this.sendRaw(this.ws, { type: 'event', event, data })
  }

  private sendRaw(socket: WebSocket | null, frame: unknown): void {
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(frame))
    }
  }
}
