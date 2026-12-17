export type AgentDialectId = 'openclaw' | 'claude-code' | 'codex' | 'gemini' | 'deepseek-harness'
export type AgentEffortLevel = 'low' | 'medium' | 'high' | 'xhigh'
export type WorkerLivenessState = 'verified_alive' | 'confirmed_exited' | 'unverifiable'
export type WorktreeIsolationMode = 'current' | 'new-child' | 'new-top-level'

export const NODE_BRIDGE_WS_PATH = '/ws/node-bridge' as const
export const LEGACY_OPENCLAW_INBOUND_WS_PATH = '/ws/openclaw-inbound' as const
export const NODE_HEARTBEAT_INTERVAL_MS = 30_000 as const
export const NODE_HEARTBEAT_SWEEP_INTERVAL_MS = 15_000 as const
export const NODE_HEARTBEAT_TIMEOUT_MS = 60_000 as const
export const DEFAULT_SANDBOX_MAX_EXECUTION_MS = 900_000 as const

export const DEFAULT_DENIED_READ_PATHS = ['~/.ssh', '~/.aws', '~/.gnupg', '~/.kube'] as const
export const DEFAULT_BLOCKED_COMMAND_PATTERNS: readonly string[] = [
  '\\brm\\s+-(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r|--recursive|--force)\\b[^;&|\\n]*\\s+\\/(?:\\*|\\s|$|[;&|])',
  '\\b(?:curl|wget)\\b[^|\\n]*\\|\\s*(?:sudo\\s+)?(?:ba|z|da|k)?sh\\b',
  '\\bgit\\s+push\\b[^;&|\\n]*\\s+(?:--force(?:-with-lease)?|-f)\\b',
  '\\b(?:mkfs(?:\\.[a-z0-9]+)?|fdisk|diskutil\\s+eraseDisk)\\b',
  '\\bdd\\b[^;&|\\n]*\\bof=\\/dev\\/',
  ':\\(\\)\\s*\\{\\s*:\\s*\\|\\s*:\\s*&\\s*\\}\\s*;\\s*:'
]

export type NodeHostType = 'orca' | 'openclaw' | 'local-cli' | 'cloud-runner'
export const NODE_HOST_TYPES = ['orca', 'openclaw', 'local-cli', 'cloud-runner'] as const
export type SandboxBackend = 'seatbelt' | 'docker' | 'ephemeral-vm' | 'process-guarded'
export const SANDBOX_BACKENDS = ['seatbelt', 'docker', 'ephemeral-vm', 'process-guarded'] as const

export type SandboxPolicy = {
  backend: SandboxBackend
  allowedWriteRoots: string[]
  deniedReadPaths: string[]
  blockedCommandPatterns: string[]
  maxExecutionMs: number
}

export function createDefaultSandboxPolicy(wt: string, o?: Partial<SandboxPolicy>): SandboxPolicy {
  return {
    backend: o?.backend ?? 'seatbelt',
    allowedWriteRoots: o?.allowedWriteRoots ?? [wt, '/tmp'],
    deniedReadPaths: o?.deniedReadPaths ?? [...DEFAULT_DENIED_READ_PATHS],
    blockedCommandPatterns: o?.blockedCommandPatterns ?? [...DEFAULT_BLOCKED_COMMAND_PATTERNS],
    maxExecutionMs: o?.maxExecutionMs ?? DEFAULT_SANDBOX_MAX_EXECUTION_MS
  }
}

export type NodeCapabilities = {
  dialects: AgentDialectId[]
  supportsWorktree: boolean
  sandboxBackends: SandboxBackend[]
  maxConcurrentSlots: number
}

export type NodeActiveStatus = 'idle' | 'busy' | 'draining'
export type NodeStatus = NodeActiveStatus | 'offline'

type ReadyPayload = { message: string; heartbeatIntervalMs: number; heartbeatTimeoutMs: number }
export type NodeBridgeReadyFrame = { type: 'event'; event: 'node.bridge.ready'; data: ReadyPayload }

type NodeHostMeta = {
  hostType: NodeHostType
  hostname: string
  repoRoots: string[]
  capabilities: NodeCapabilities
}
type RegisterFields = { type: 'node.register'; token: string; nodeId: string; tenantId?: string }
export type NodeRegisterFrame = NodeHostMeta & RegisterFields

type RegisterOkHead = { type: 'node.register_ok'; nodeId: string; tenantId: string }
type RegisterOkTail = { registeredAt: number; heartbeatIntervalMs: number }
export type NodeRegisterOkFrame = RegisterOkHead & RegisterOkTail
export type NodeRegisterErrorFrame = { type: 'node.register_error'; code?: string; error: string }

type SlotCounts = { nodeId: string; activeSlots: number; maxSlots: number }
type HeartbeatTail = { type: 'node.heartbeat'; status: NodeActiveStatus; timestamp: number }
export type NodeHeartbeatFrame = SlotCounts & HeartbeatTail
type SummaryState = { tenantId: string; status: NodeStatus; lastHeartbeatAt: number }
export type NodeSummary = NodeHostMeta &
  SlotCounts &
  SummaryState & { connected?: boolean; updatedAt?: number }
export type ListNodesResponse = { ok: true; nodes: NodeSummary[] }

export type NodeRpcMethod =
  | 'worktree.provision'
  | 'dispatch.execute'
  | 'dispatch.cancel'
  | 'dispatch.probe'
  | 'worktree.cleanup'
export const NODE_RPC_METHODS: readonly NodeRpcMethod[] = [
  'worktree.provision',
  'dispatch.execute',
  'dispatch.cancel',
  'dispatch.probe',
  'worktree.cleanup'
]

type BranchTarget = { repoRoot: string; branchName: string }
type ProvisionTail = { dispatchId: string; baseRef: string; mode: WorktreeIsolationMode }
export type WorktreeProvisionParams = BranchTarget & ProvisionTail
export type WorktreeProvisionResult = { worktreePath: string; branchName: string; headSha: string }

type DispatchTarget = { dispatchId: string; runId: string; taskId: string }
type ExecOptional = { command?: string; gateCommand?: string; effort?: AgentEffortLevel }
type ExecRequired = {
  worktreePath: string
  dialect: AgentDialectId
  prompt: string
  sandboxPolicy: SandboxPolicy
}
export type DispatchExecuteParams = DispatchTarget & ExecOptional & ExecRequired
export type DispatchExecuteResult = { accepted: true; sessionId: string }
export type DispatchCancelParams = { dispatchId: string; reason: string }
export type DispatchCancelResult = { cancelled: boolean }
export type DispatchProbeParams = { dispatchId: string }
export type DispatchProbeResult = { liveness: WorkerLivenessState }
export type WorktreeCleanupParams = BranchTarget & { worktreePath: string; force?: boolean }
export type WorktreeCleanupResult = { cleaned: boolean }

export type NodeRpcParamsMap = {
  'worktree.provision': WorktreeProvisionParams
  'dispatch.execute': DispatchExecuteParams
  'dispatch.cancel': DispatchCancelParams
  'dispatch.probe': DispatchProbeParams
  'worktree.cleanup': WorktreeCleanupParams
}
export type NodeRpcResultMap = {
  'worktree.provision': WorktreeProvisionResult
  'dispatch.execute': DispatchExecuteResult
  'dispatch.cancel': DispatchCancelResult
  'dispatch.probe': DispatchProbeResult
  'worktree.cleanup': WorktreeCleanupResult
}
export type NodeRpcRequestFrame<M extends NodeRpcMethod = NodeRpcMethod> = {
  [K in M]: { type: 'req'; id: string; method: K; params: NodeRpcParamsMap[K] }
}[M]
export type NodeRpcErrorPayload = { code: string; message: string; details?: unknown }
export type NodeRpcResponseFrame<M extends NodeRpcMethod = NodeRpcMethod> =
  | { type: 'res'; id: string; ok: true; result: NodeRpcResultMap[M] }
  | { type: 'res'; id: string; ok: false; error: NodeRpcErrorPayload }

export type DispatchLogStream = 'stdout' | 'stderr'
type LogIdentity = { dispatchId: string; runId: string; taskId?: string; nodeId?: string }
export type DispatchLogEventData = LogIdentity & {
  stream: DispatchLogStream
  chunk: string
  seq: number
  ts: number
}
export type DispatchNeedsYouEventData = DispatchTarget & {
  question: string
  options?: string[]
  title?: string
}
type CompletedGate = {
  commitSha: string
  changedFiles: string[]
  gateCommand: string
  gatePassed: boolean
}
type CompletedMeta = {
  sandboxBackend: SandboxBackend
  summary: string
  exitCode: number
  memoryRuleExtracted?: string
}
export type DispatchCompletedEventData = DispatchTarget & CompletedGate & CompletedMeta

export type DispatchFailureReason =
  | 'sandbox_blocked'
  | 'worktree_error'
  | 'process_exited'
  | 'timeout'
  | 'cancelled'
  | 'internal_error'
  | (string & {})
type FailedMeta = {
  reason: DispatchFailureReason
  detail: string
  exitCode?: number
  sandboxBackend?: SandboxBackend
}
export type DispatchFailedEventData = DispatchTarget & FailedMeta

export type NodeEventName =
  | 'dispatch.log'
  | 'dispatch.needs_you'
  | 'dispatch.completed'
  | 'dispatch.failed'
export const NODE_EVENT_NAMES = [
  'dispatch.log',
  'dispatch.needs_you',
  'dispatch.completed',
  'dispatch.failed'
] as const
export type NodeEventDataMap = {
  'dispatch.log': DispatchLogEventData
  'dispatch.needs_you': DispatchNeedsYouEventData
  'dispatch.completed': DispatchCompletedEventData
  'dispatch.failed': DispatchFailedEventData
}
export type NodeEventFrame<E extends NodeEventName = NodeEventName> = {
  [K in E]: { type: 'event'; event: K; data: NodeEventDataMap[K] }
}[E]

export type NodeToGatewayFrame =
  | NodeRegisterFrame
  | NodeHeartbeatFrame
  | NodeRpcResponseFrame
  | NodeEventFrame
export type GatewayToNodeFrame =
  | NodeBridgeReadyFrame
  | NodeRegisterOkFrame
  | NodeRegisterErrorFrame
  | NodeRpcRequestFrame
export type NodeBridgeFrame = NodeToGatewayFrame | GatewayToNodeFrame

type TypeTag = 'string' | 'number' | 'boolean'
const isRec = (v: unknown): v is Record<string, unknown> =>
  Boolean(v && typeof v === 'object' && !Array.isArray(v))
const inList = (list: readonly string[], v: unknown): v is string =>
  typeof v === 'string' && list.includes(v)
const hasTypes = (r: Record<string, unknown>, s: Record<string, TypeTag>): boolean =>
  Object.entries(s).every(([k, t]) => typeof r[k] === t)

export const isNodeHostType = (v: unknown): v is NodeHostType => inList(NODE_HOST_TYPES, v)
export const isSandboxBackend = (v: unknown): v is SandboxBackend => inList(SANDBOX_BACKENDS, v)
export const isNodeRpcMethod = (v: unknown): v is NodeRpcMethod => inList(NODE_RPC_METHODS, v)
export const isNodeEventName = (v: unknown): v is NodeEventName => inList(NODE_EVENT_NAMES, v)

export function isNodeRegisterFrame(f: unknown): f is NodeRegisterFrame {
  if (!isRec(f) || f.type !== 'node.register' || !isRec(f.capabilities)) {
    return false
  }
  const c = f.capabilities
  const okNode =
    hasTypes(f, { token: 'string', nodeId: 'string', hostname: 'string' }) &&
    String(f.nodeId).length > 0
  const okTenant = f.tenantId === undefined || typeof f.tenantId === 'string'
  const okRepos = Array.isArray(f.repoRoots) && f.repoRoots.every((r) => typeof r === 'string')
  const okCaps =
    Array.isArray(c.dialects) &&
    hasTypes(c, { supportsWorktree: 'boolean', maxConcurrentSlots: 'number' })
  const okSb = Array.isArray(c.sandboxBackends) && c.sandboxBackends.every(isSandboxBackend)
  return okNode && okTenant && isNodeHostType(f.hostType) && okRepos && okCaps && okSb
}

const REG_OK_SHAPE: Record<string, TypeTag> = {
  nodeId: 'string',
  tenantId: 'string',
  registeredAt: 'number',
  heartbeatIntervalMs: 'number'
}
export const isNodeRegisterOkFrame = (f: unknown): f is NodeRegisterOkFrame =>
  isRec(f) && f.type === 'node.register_ok' && hasTypes(f, REG_OK_SHAPE)

export const isNodeRegisterErrorFrame = (f: unknown): f is NodeRegisterErrorFrame =>
  isRec(f) &&
  f.type === 'node.register_error' &&
  typeof f.error === 'string' &&
  (f.code === undefined || typeof f.code === 'string')

const HB_SHAPE: Record<string, TypeTag> = {
  nodeId: 'string',
  activeSlots: 'number',
  maxSlots: 'number',
  timestamp: 'number'
}
export const isNodeHeartbeatFrame = (f: unknown): f is NodeHeartbeatFrame =>
  isRec(f) &&
  f.type === 'node.heartbeat' &&
  hasTypes(f, HB_SHAPE) &&
  inList(['idle', 'busy', 'draining'], f.status)

export const isNodeRpcRequestFrame = (f: unknown): f is NodeRpcRequestFrame =>
  isRec(f) &&
  f.type === 'req' &&
  typeof f.id === 'string' &&
  isNodeRpcMethod(f.method) &&
  isRec(f.params)

export function isNodeRpcResponseFrame(f: unknown): f is NodeRpcResponseFrame {
  if (!isRec(f) || f.type !== 'res' || !hasTypes(f, { id: 'string', ok: 'boolean' })) {
    return false
  }
  return f.ok
    ? f.result !== undefined
    : isRec(f.error) && hasTypes(f.error, { code: 'string', message: 'string' })
}

export const isNodeEventFrame = (f: unknown): f is NodeEventFrame =>
  isRec(f) && f.type === 'event' && isNodeEventName(f.event) && isRec(f.data)
