import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { hostname as osHostname } from 'node:os'
import { WebSocket, type RawData } from 'ws'
import * as proto from './protocol'
import * as sandbox from './sandbox'
import * as wtOps from './worktree-ops'

type LogFn = (level: 'info' | 'warn' | 'error', message: string) => void
type OptTimers = { reconnectInitialDelayMs?: number; reconnectMaxDelayMs?: number }
type OptRuntime = { heartbeatIntervalMs?: number; onLog?: LogFn }
type OptSb = { sandboxBackend?: 'seatbelt' | 'process-guarded'; worktreeBaseDir?: string }
type OptAuth = { gatewayUrl: string; token: string; nodeId?: string; tenantId?: string }
type OptHost = { hostname?: string; repoRoots: readonly string[]; cwd?: string; maxSlots?: number }
export type AifcBridgeOptions = OptAuth & OptHost & OptSb & OptTimers & OptRuntime

type ActiveSession = {
  id: string
  child: ChildProcess | null
  stop: 'cancelled' | 'timeout' | null
}
type ExecPlan = { wt: string; policy: proto.SandboxPolicy; sb: proto.SandboxBackend; cmd: string }

const D_BASE: proto.AgentDialectId[] = ['gemini', 'codex', 'claude-code']
const ALL_DIALECTS: proto.AgentDialectId[] = [...D_BASE, 'openclaw', 'deepseek-harness']
const DEF_CMD = 'printf "%s\\n" "[orca-aifc] executed dispatch $AIFC_DISPATCH_ID ($AIFC_DIALECT)"'
const isObj = (v: unknown): v is Record<string, unknown> =>
  Boolean(v && typeof v === 'object' && !Array.isArray(v))

class BridgeRpcError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export class AifcNodeBridgeClient {
  readonly nodeId: string
  readonly hostname: string
  readonly maxSlots: number
  readonly repoRoots: string[]

  private readonly opts: AifcBridgeOptions
  private readonly defSb: 'seatbelt' | 'process-guarded'
  private readonly worktrees: wtOps.AifcWorktreeManager
  private ws: WebSocket | null = null
  private st = { stop: false, reg: false, tries: 0, hbMs: 30_000 }
  private timers: { hb?: ReturnType<typeof setTimeout>; rc?: ReturnType<typeof setTimeout> } = {}
  private readonly active = new Map<string, ActiveSession>()
  private readonly exited = new Map<string, proto.WorkerLivenessState>()

  constructor(opts: AifcBridgeOptions) {
    this.opts = opts
    this.hostname = opts.hostname ?? osHostname()
    this.nodeId = opts.nodeId?.trim() || `orca-${this.hostname}`
    this.maxSlots = opts.maxSlots ?? 4
    this.repoRoots = wtOps.normalizeRepoWhitelist(opts.repoRoots, opts.cwd)
    this.defSb = sandbox.resolveEffectiveSandboxBackend(opts.sandboxBackend ?? 'seatbelt')
    this.st.hbMs = opts.heartbeatIntervalMs ?? proto.NODE_HEARTBEAT_INTERVAL_MS
    const base = opts.worktreeBaseDir
    const wtCfg = { allowedRepoRoots: this.repoRoots, nodeId: this.nodeId, worktreeBaseDir: base }
    this.worktrees = new wtOps.AifcWorktreeManager(wtCfg)
  }

  start(): void {
    this.st.stop = false
    this.connect()
  }

  async stop(): Promise<void> {
    this.st = { ...this.st, stop: true, reg: false }
    clearTimeout(this.timers.hb)
    clearTimeout(this.timers.rc)
    await Promise.all([...this.active.values()].map((s) => this.killSession(s, 'cancelled')))
    const socket = this.ws
    this.ws = null
    if (socket && socket.readyState !== WebSocket.CLOSED) {
      await new Promise<void>((resolve) => {
        socket.once('close', () => resolve())
        socket.close(1000, 'orca_bridge_shutdown')
        setTimeout(() => (socket.terminate(), resolve()), 1_000).unref()
      })
    }
  }

  private buildRegisterFrame(): proto.NodeRegisterFrame {
    const sbs: proto.SandboxBackend[] =
      this.defSb === 'seatbelt' ? ['seatbelt', 'process-guarded'] : ['process-guarded']
    const cHead = { dialects: [...ALL_DIALECTS], supportsWorktree: true }
    const capabilities = { ...cHead, sandboxBackends: sbs, maxConcurrentSlots: this.maxSlots }
    const tenant = this.opts.tenantId ? { tenantId: this.opts.tenantId } : {}
    const id = { token: this.opts.token, nodeId: this.nodeId, ...tenant }
    const host = { hostType: 'orca' as const, hostname: this.hostname, repoRoots: this.repoRoots }
    return { type: 'node.register', ...id, ...host, capabilities }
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
        this.sendRaw(socket, this.buildRegisterFrame())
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
    if (this.st.stop || !this.st.reg) {
      return
    }
    this.timers.hb = setTimeout(() => {
      if (!this.st.stop && this.st.reg && this.ws?.readyState === WebSocket.OPEN) {
        const n = this.active.size
        const slots = { nodeId: this.nodeId, activeSlots: n, maxSlots: this.maxSlots }
        const status: proto.NodeActiveStatus = n > 0 ? 'busy' : 'idle'
        this.sendRaw(this.ws, { type: 'node.heartbeat', ...slots, status, timestamp: Date.now() })
        this.scheduleHeartbeat()
      }
    }, this.st.hbMs)
  }

  private onMessage(socket: WebSocket, raw: RawData, regOnce: () => void): void {
    let f: unknown
    try {
      f = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'))
    } catch {
      return
    }
    if (!isObj(f)) {
      return
    }
    if (f.type === 'event' && (f.event === 'node.bridge.ready' || f.event === 'inbound.ready')) {
      const d = isObj(f.data) ? f.data : null
      if (d && typeof d.heartbeatIntervalMs === 'number' && d.heartbeatIntervalMs > 0) {
        this.st.hbMs = d.heartbeatIntervalMs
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
      const known = err instanceof BridgeRpcError || err instanceof wtOps.WorktreeOperationError
      const code = known ? err.code : 'INTERNAL_ERROR'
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
        if (s) {
          await this.killSession(s, 'cancelled')
        }
        return { cancelled: Boolean(s) }
      }
      case 'dispatch.probe': {
        const child = this.active.get(req.params.dispatchId)?.child ?? null
        const fb = this.exited.get(req.params.dispatchId) ?? 'confirmed_exited'
        return { liveness: wtOps.isWorktreeProcessAlive(child) ? 'verified_alive' : fb }
      }
      case 'worktree.cleanup':
        return this.worktrees.cleanup(req.params)
    }
  }

  private startDispatch(p: proto.DispatchExecuteParams): proto.DispatchExecuteResult {
    if (this.st.stop) {
      throw new BridgeRpcError('NODE_DRAINING', 'Node is shutting down')
    }
    if (this.active.has(p.dispatchId)) {
      throw new BridgeRpcError('DUPLICATE_DISPATCH', `Dispatch already running: ${p.dispatchId}`)
    }
    if (this.active.size >= this.maxSlots) {
      throw new BridgeRpcError('MAX_SLOTS_EXCEEDED', `Max slots reached (${this.maxSlots})`)
    }
    const reqSb = p.sandboxPolicy?.backend
    const rawSb = proto.isSandboxBackend(reqSb) ? reqSb : this.defSb
    const backend: proto.SandboxBackend =
      this.defSb === 'process-guarded' ? 'process-guarded' : rawSb
    const wt = sandbox.resolveCanonicalPath(p.worktreePath)
    const policy = proto.createDefaultSandboxPolicy(wt, { ...p.sandboxPolicy, backend })
    const sb = sandbox.resolveEffectiveSandboxBackend(policy.backend)
    const block = (detail: string): never => {
      this.emitFail(p, ['sandbox_blocked', detail, sb])
      throw new BridgeRpcError('SANDBOX_BLOCKED', detail)
    }
    if (!this.worktrees.isAuthorizedWorktreeOrRepo(wt)) {
      block(`Unauthorized worktreePath outside whitelist: ${p.worktreePath}`)
    }
    const hasCmd = typeof p.command === 'string'
    const mainChk = sandbox.validateCommandPolicy(hasCmd ? (p.command ?? '') : p.prompt, wt, policy)
    if (!mainChk.allowed) {
      block(mainChk.reason)
    }
    if (p.gateCommand) {
      const gateChk = sandbox.validateCommandPolicy(p.gateCommand, wt, policy)
      if (!gateChk.allowed) {
        block(gateChk.reason)
      }
    }
    const cmd = hasCmd ? (p.command ?? '') : process.env.ORCA_AIFC_AGENT_COMMAND || DEF_CMD
    const s: ActiveSession = { id: p.dispatchId, child: null, stop: null }
    this.active.set(p.dispatchId, s)
    void this.runSession(s, p, { wt, policy, sb, cmd })
    return { accepted: true, sessionId: `ses_${randomUUID()}` }
  }

  private async runSession(s: ActiveSession, p: proto.DispatchExecuteParams, pl: ExecPlan) {
    const ids = { dispatchId: p.dispatchId, runId: p.runId, taskId: p.taskId }
    const e1 = { ORCA_BACKGROUND_LAUNCH: '1', AIFC_DISPATCH_ID: p.dispatchId, AIFC_RUN_ID: p.runId }
    const e2 = { AIFC_TASK_ID: p.taskId, AIFC_DIALECT: p.dialect, AIFC_PROMPT: p.prompt }
    const env: NodeJS.ProcessEnv = { ...process.env, ...e1, ...e2 }
    let seq = 0
    const logHead = { ...ids, nodeId: this.nodeId }
    const onChunk = (stream: proto.DispatchLogStream, chunk: string): void =>
      this.sendEvt('dispatch.log', { ...logHead, stream, chunk, seq: ++seq, ts: Date.now() })
    const maxMs = pl.policy.maxExecutionMs > 0 ? pl.policy.maxExecutionMs : 900_000
    const timer = setTimeout(() => void this.killSession(s, 'timeout'), maxMs)
    timer.unref()
    const setC = (c: ChildProcess): void => {
      s.child = c
    }
    const step = (c: string) =>
      wtOps.execWorktreeSandboxedStep(c, pl.wt, pl.policy, env, setC, onChunk)
    try {
      const m = await step(pl.cmd)
      if (s.stop) {
        const msg = s.stop === 'cancelled' ? 'Cancelled by gateway' : `Timed out (${maxMs}ms)`
        this.emitFail(p, [s.stop, msg, pl.sb, m.code])
      } else if (m.err || m.code !== 0) {
        const msg = m.err || m.stderr || `Exit ${m.code}`
        this.emitFail(p, ['process_exited', msg, pl.sb, m.code ?? 1])
      } else {
        const gatePassed = p.gateCommand ? (await step(p.gateCommand)).code === 0 : true
        const baseSha = this.worktrees.getManagedRecord(pl.wt)?.baseHeadSha
        const git = await wtOps.collectWorktreeGitState(pl.wt, baseSha)
        const g1 = { commitSha: git.commitSha, changedFiles: git.changedFiles, gatePassed }
        const g2 = { gateCommand: p.gateCommand ?? pl.cmd, sandboxBackend: pl.sb, exitCode: 0 }
        const summary = `Completed ${p.dispatchId} (${git.changedFiles.length} changed file(s))`
        this.sendEvt('dispatch.completed', { ...ids, ...g1, ...g2, summary })
      }
    } finally {
      clearTimeout(timer)
      this.active.delete(p.dispatchId)
      this.exited.set(p.dispatchId, 'confirmed_exited')
    }
  }

  private async killSession(s: ActiveSession, reason: 'cancelled' | 'timeout'): Promise<void> {
    s.stop ??= reason
    this.active.delete(s.id)
    this.exited.set(s.id, 'confirmed_exited')
    await wtOps.terminateWorktreeProcess(s.child)
  }

  private emitFail(
    p: proto.DispatchExecuteParams,
    [reason, detail, sb, c]: [
      proto.DispatchFailureReason,
      string,
      proto.SandboxBackend,
      (number | null)?
    ]
  ): void {
    const ids = { dispatchId: p.dispatchId, runId: p.runId, taskId: p.taskId }
    const exit = typeof c === 'number' ? { exitCode: c } : {}
    this.sendEvt('dispatch.failed', { ...ids, reason, detail, ...exit, sandboxBackend: sb })
  }

  private sendEvt<E extends proto.NodeEventName>(event: E, data: proto.NodeEventDataMap[E]): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.sendRaw(this.ws, { type: 'event', event, data })
    }
  }

  private sendRaw(socket: WebSocket, frame: unknown): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(frame))
    }
  }
}
