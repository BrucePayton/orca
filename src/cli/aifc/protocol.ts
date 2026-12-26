export type AgentDialectId = 'openclaw' | 'claude-code' | 'codex' | 'gemini' | 'deepseek-harness'
export type AgentEffortLevel = 'low' | 'medium' | 'high' | 'xhigh'
export type DispatchPriority = 'idle' | 'normal' | 'urgent'
export type WorkerLivenessState = 'verified_alive' | 'confirmed_exited' | 'unverifiable'
export type WorktreeIsolationMode = 'current' | 'new-child' | 'new-top-level'
export type McpTransportType = 'stdio' | 'sse' | 'http'
export const MCP_TRANSPORT_TYPES = ['stdio', 'sse', 'http'] as const

type AssetIdent = { id: string; namespace: string; name: string; version: string }
type McpEndpoint = { transport: McpTransportType; command?: string; args?: string[]; url?: string }
export type MountedMcpAsset = AssetIdent & McpEndpoint & { envRefs: string[] }
export type MountedSkillAsset = AssetIdent & { description?: string; contentMd: string }
export type MountedDispatchAssets = { mcpServers: MountedMcpAsset[]; skills: MountedSkillAsset[] }
export type MountedExperienceItem = {
  id: string
  title: string
  rootCause: string
  solution: string
  pitfalls: string[]
  tags: string[]
  score?: number
}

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

export type NodeHostType = 'aifc-node' | 'openclaw' | 'local-cli' | 'cloud-runner'
export const NODE_HOST_TYPES = ['aifc-node', 'openclaw', 'local-cli', 'cloud-runner'] as const
export type SandboxBackend = 'seatbelt' | 'docker' | 'ephemeral-vm' | 'process-guarded'
export const SANDBOX_BACKENDS = ['seatbelt', 'docker', 'ephemeral-vm', 'process-guarded'] as const

export function normalizeNodeHostType(raw: unknown): NodeHostType {
  const n = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  return isNodeHostType(n) ? n : 'aifc-node'
}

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
const AVAIL_A = ['idle_ready', 'user_active_busy', 'slot_full'] as const
const AVAIL_B = ['outside_window', 'draining', 'offline'] as const
export const NODE_AVAILABILITIES = [...AVAIL_A, ...AVAIL_B] as const
export type NodeAvailability = (typeof NODE_AVAILABILITIES)[number]

type IdleMetrics = { hidIdleSec: number; cpuLoad1m: number; memoryFreePct: number }
type IdleFlags = { userActive: boolean; inAllowedWindow: boolean; preemptCount?: number }
export type NodeIdleTelemetry = IdleMetrics & IdleFlags
type TelemetryFields = { availability?: NodeAvailability; telemetry?: NodeIdleTelemetry }

type ReadyPayload = { message: string; heartbeatIntervalMs: number; heartbeatTimeoutMs: number }
export type NodeBridgeReadyFrame = { type: 'event'; event: 'node.bridge.ready'; data: ReadyPayload }

type NodeCoreMeta = { hostType: NodeHostType; hostname: string; repoRoots: string[] }
type NodeHostMeta = TelemetryFields & NodeCoreMeta & { capabilities: NodeCapabilities }
type RegisterFields = { type: 'node.register'; token: string; nodeId: string; tenantId?: string }
export type NodeRegisterFrame = NodeHostMeta & RegisterFields
type RegOkHead = { type: 'node.register_ok'; nodeId: string; tenantId: string }
export type NodeRegisterOkFrame = RegOkHead & { registeredAt: number; heartbeatIntervalMs: number }
export type NodeRegisterErrorFrame = { type: 'node.register_error'; code?: string; error: string }

type SlotCounts = { nodeId: string; activeSlots: number; maxSlots: number }
type HeartbeatTail = { type: 'node.heartbeat'; status: NodeActiveStatus; timestamp: number }
export type NodeHeartbeatFrame = SlotCounts & TelemetryFields & HeartbeatTail
type SummaryState = { tenantId: string; status: NodeStatus; lastHeartbeatAt: number }
type SummaryConn = { connected?: boolean; updatedAt?: number }
export type NodeSummary = NodeHostMeta & SlotCounts & SummaryState & SummaryConn
export type ListNodesResponse = { ok: true; nodes: NodeSummary[] }

const RPC_WT = ['worktree.provision', 'worktree.merge', 'worktree.cleanup'] as const
const RPC_DSP = ['dispatch.execute', 'dispatch.cancel', 'dispatch.probe'] as const
export const NODE_RPC_METHODS = [...RPC_WT, ...RPC_DSP] as const
export type NodeRpcMethod = (typeof NODE_RPC_METHODS)[number]

type BranchTarget = { repoRoot: string; branchName: string }
type ProvisionTail = { dispatchId: string; baseRef: string; mode: WorktreeIsolationMode }
export type WorktreeProvisionParams = BranchTarget & ProvisionTail
export type WorktreeProvisionResult = { worktreePath: string; branchName: string; headSha: string }

type DispatchTarget = { dispatchId: string; runId: string; taskId: string }
type ExecCmdOpts = { command?: string; gateCommand?: string; effort?: AgentEffortLevel }
type ExecSchedOpts = {
  priority?: DispatchPriority
  mountedAssets?: MountedDispatchAssets
  mountedExperiences?: MountedExperienceItem[]
}
type ExecCore = { worktreePath: string; dialect: AgentDialectId; prompt: string }
type ExecRequired = ExecCore & { sandboxPolicy: SandboxPolicy }
export type DispatchExecuteParams = DispatchTarget & ExecCmdOpts & ExecSchedOpts & ExecRequired
export type DispatchExecuteResult = { accepted: true; sessionId: string }
export type DispatchCancelParams = { dispatchId: string; reason: string }
export type DispatchCancelResult = { cancelled: boolean }
export type DispatchProbeParams = { dispatchId: string }
export type DispatchProbeResult = { liveness: WorkerLivenessState }

export type WorktreeMergeStrategy = 'ff-only' | 'squash'
type MergeOpts = { strategy?: WorktreeMergeStrategy; commitMessage?: string }
type MergeTarget = { worktreePath: string; baseRef: string }
export type WorktreeMergeParams = BranchTarget & MergeOpts & MergeTarget
type MergeDiag = { mergeCommitSha?: string; conflictFiles?: string[] }
export type WorktreeMergeResult = MergeDiag & { merged: boolean }
export type WorktreeCleanupParams = BranchTarget & { worktreePath: string; force?: boolean }
export type WorktreeCleanupResult = { cleaned: boolean }

export type NodeRpcParamsMap = {
  'worktree.provision': WorktreeProvisionParams
  'dispatch.execute': DispatchExecuteParams
  'dispatch.cancel': DispatchCancelParams
  'dispatch.probe': DispatchProbeParams
  'worktree.merge': WorktreeMergeParams
  'worktree.cleanup': WorktreeCleanupParams
}
export type NodeRpcResultMap = {
  'worktree.provision': WorktreeProvisionResult
  'dispatch.execute': DispatchExecuteResult
  'dispatch.cancel': DispatchCancelResult
  'dispatch.probe': DispatchProbeResult
  'worktree.merge': WorktreeMergeResult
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
type LogSlice = { stream: DispatchLogStream; chunk: string; seq: number; ts: number }
export type DispatchLogEventData = LogIdentity & LogSlice
type NeedsYouBody = { question: string; options?: string[]; title?: string }
export type DispatchNeedsYouEventData = DispatchTarget & NeedsYouBody
type GateOut = { commitSha: string; changedFiles: string[]; gateCommand: string }
type CompletedGate = GateOut & { gatePassed: boolean }
type CompletedSummary = { sandboxBackend: SandboxBackend; summary: string; exitCode: number }
type CompletedMeta = CompletedSummary & { memoryRuleExtracted?: string }
export type DispatchCompletedEventData = DispatchTarget & CompletedGate & CompletedMeta

type FailCore = 'sandbox_blocked' | 'worktree_error' | 'process_exited' | 'timeout'
export type DispatchFailureReason =
  | FailCore
  | 'cancelled'
  | 'preempted'
  | 'internal_error'
  | (string & {})
type FailedBase = { reason: DispatchFailureReason; detail: string }
type FailedMeta = FailedBase & { exitCode?: number; sandboxBackend?: SandboxBackend }
export type DispatchFailedEventData = DispatchTarget & FailedMeta

type PreemptCore = 'user_active' | 'user_activity_detected' | 'outside_allowed_window'
export type NodePreemptReason = PreemptCore | 'resource_pressure' | 'node_draining' | (string & {})
type PreemptMeta = { nodeId: string; reason: NodePreemptReason; hidIdleSec: number; ts: number }
export type NodePreemptedEventData = DispatchTarget & PreemptMeta

const EVT_A = ['dispatch.log', 'dispatch.needs_you'] as const
const EVT_B = ['dispatch.completed', 'dispatch.failed', 'node.preempted'] as const
export const NODE_EVENT_NAMES = [...EVT_A, ...EVT_B] as const
export type NodeEventName = (typeof NODE_EVENT_NAMES)[number]
export type NodeEventDataMap = {
  'dispatch.log': DispatchLogEventData
  'dispatch.needs_you': DispatchNeedsYouEventData
  'dispatch.completed': DispatchCompletedEventData
  'dispatch.failed': DispatchFailedEventData
  'node.preempted': NodePreemptedEventData
}
export type NodeEventFrame<E extends NodeEventName = NodeEventName> = {
  [K in E]: { type: 'event'; event: K; data: NodeEventDataMap[K] }
}[E]

type NodeOutA = NodeRegisterFrame | NodeHeartbeatFrame
export type NodeToGatewayFrame = NodeOutA | NodeRpcResponseFrame | NodeEventFrame
type GwOutA = NodeBridgeReadyFrame | NodeRegisterOkFrame
export type GatewayToNodeFrame = GwOutA | NodeRegisterErrorFrame | NodeRpcRequestFrame
export type NodeBridgeFrame = NodeToGatewayFrame | GatewayToNodeFrame

type TypeTag = 'string' | 'number' | 'boolean'
const isRec = (v: unknown): v is Record<string, unknown> =>
  Boolean(v && typeof v === 'object' && !Array.isArray(v))
const inList = (list: readonly string[], v: unknown): v is string =>
  typeof v === 'string' && list.includes(v)
const hasTypes = (r: Record<string, unknown>, s: Record<string, TypeTag>): boolean =>
  Object.entries(s).every(([k, t]) => typeof r[k] === t)

export const isMcpTransportType = (v: unknown): v is McpTransportType =>
  inList(MCP_TRANSPORT_TYPES, v)
export const isNodeHostType = (v: unknown): v is NodeHostType => inList(NODE_HOST_TYPES, v)
export const isNodeAvailability = (v: unknown): v is NodeAvailability =>
  inList(NODE_AVAILABILITIES, v)
export const isSandboxBackend = (v: unknown): v is SandboxBackend => inList(SANDBOX_BACKENDS, v)
export const isNodeRpcMethod = (v: unknown): v is NodeRpcMethod => inList(NODE_RPC_METHODS, v)
export const isNodeEventName = (v: unknown): v is NodeEventName => inList(NODE_EVENT_NAMES, v)

const T_NUMS: Record<string, TypeTag> = {
  hidIdleSec: 'number',
  cpuLoad1m: 'number',
  memoryFreePct: 'number'
}
const T_FLAGS: Record<string, TypeTag> = { userActive: 'boolean', inAllowedWindow: 'boolean' }
export const isNodeIdleTelemetry = (v: unknown): v is NodeIdleTelemetry =>
  isRec(v) &&
  hasTypes(v, T_NUMS) &&
  hasTypes(v, T_FLAGS) &&
  (v.preemptCount === undefined || typeof v.preemptCount === 'number')

const okTelem = (f: Record<string, unknown>): boolean =>
  (f.availability === undefined || isNodeAvailability(f.availability)) &&
  (f.telemetry === undefined || isNodeIdleTelemetry(f.telemetry))

export function isNodeRegisterFrame(f: unknown): f is NodeRegisterFrame {
  if (!isRec(f) || f.type !== 'node.register' || !isRec(f.capabilities)) {
    return false
  }
  const c = f.capabilities
  const okId = hasTypes(f, { token: 'string', nodeId: 'string', hostname: 'string' })
  const okNode = okId && String(f.nodeId).length > 0
  const okTenant = f.tenantId === undefined || typeof f.tenantId === 'string'
  const okRepos = Array.isArray(f.repoRoots) && f.repoRoots.every((r) => typeof r === 'string')
  const capShape: Record<string, TypeTag> = {
    supportsWorktree: 'boolean',
    maxConcurrentSlots: 'number'
  }
  const okCaps = Array.isArray(c.dialects) && hasTypes(c, capShape)
  const okSb = Array.isArray(c.sandboxBackends) && c.sandboxBackends.every(isSandboxBackend)
  return okNode && okTenant && isNodeHostType(f.hostType) && okRepos && okCaps && okSb && okTelem(f)
}

const REG_OK_A: Record<string, TypeTag> = { nodeId: 'string', tenantId: 'string' }
const REG_OK_B: Record<string, TypeTag> = { registeredAt: 'number', heartbeatIntervalMs: 'number' }
export const isNodeRegisterOkFrame = (f: unknown): f is NodeRegisterOkFrame =>
  isRec(f) && f.type === 'node.register_ok' && hasTypes(f, REG_OK_A) && hasTypes(f, REG_OK_B)

export const isNodeRegisterErrorFrame = (f: unknown): f is NodeRegisterErrorFrame =>
  isRec(f) &&
  f.type === 'node.register_error' &&
  typeof f.error === 'string' &&
  (f.code === undefined || typeof f.code === 'string')

const HB_A: Record<string, TypeTag> = { nodeId: 'string', activeSlots: 'number' }
const HB_B: Record<string, TypeTag> = { maxSlots: 'number', timestamp: 'number' }
export const isNodeHeartbeatFrame = (f: unknown): f is NodeHeartbeatFrame =>
  isRec(f) &&
  f.type === 'node.heartbeat' &&
  hasTypes(f, HB_A) &&
  hasTypes(f, HB_B) &&
  inList(['idle', 'busy', 'draining'], f.status) &&
  okTelem(f)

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
